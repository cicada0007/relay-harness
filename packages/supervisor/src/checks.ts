/**
 * Where a task's checks run (Step 4c, D-50). A runner puts the commit to verify somewhere clean, runs the blueprint's
 * preparation and gates there, and hands back what the gates wrote for the report: JUnit files (D-45) and the traces,
 * screenshots, videos and console logs browser tests leave (D-51). The local runner uses a detached worktree beside the queue; the
 * harness adds a runner that uses an E2B sandbox and falls back to this one, and runners.ts adds the person's own runners
 * (D-69).
 */

import { readdir, readFile, rm, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { onlyAllowedFailures } from "./failing-tests.js";
import { type CommandOptions, commandSucceeded, type GateReport, type GateRun, runCommand } from "./gates.js";
import { addDetachedWorktree, removeWorktree } from "./git.js";
import { type DockerRunner, ServiceSession } from "./services.js";
import type { QueueCommands } from "./supervisor.js";
import type { Task } from "./types.js";

/** How the report names checks that ran on this machine (D-44). */
export const LOCAL_CHECKS = "local, not sandboxed";

/** Where browser tests under Relay's profile write traces, screenshots and videos (D-51). Never committed. */
export const BROWSER_RESULTS_DIR = ".relay/browser/results";

/** A single file larger than this is left out of what a check hands back. */
export const MAX_CHECK_FILE_BYTES = 50 * 1024 * 1024;
/** What one check hands back in all. */
export const MAX_CHECK_FILES_BYTES = 200 * 1024 * 1024;

export type CheckFileKind = "junit" | "trace" | "screenshot" | "video" | "console";

/** A file a gate wrote, as a check hands it back. */
export interface CheckFile {
	/** The gate command that wrote it. */
	command: string;
	kind: CheckFileKind;
	/** Where it was, relative to the working directory. */
	path: string;
	content: Uint8Array;
}

export interface CheckRequest {
	task: Task;
	attempt: number;
	/** The commit to verify. */
	head: string;
	/** The branch the task started from. */
	base: string;
	commands: QueueCommands;
	/** Per command. */
	timeoutMs: number;
	signal?: AbortSignal;
	env?: Record<string, string>;
}

/** The sandbox a check ran in (Step 4c). */
export interface SandboxUse {
	id: string;
	/** The snapshot or template the sandbox started from. */
	template: string;
	/** Minutes the sandbox ran, as the service booked them. */
	minutes: number;
	/** The account's sandbox minutes after this check, when the service said. */
	quota?: { taskMinutes: number; taskLimit: number; dayMinutes: number; dayLimit: number };
	/** What the sandbox cost in US dollars, when it ran in the person's own E2B account (D-89). */
	usd?: number;
}

/** The kinds of runner a blueprint can name (D-69, D-70). */
export type RunnerKind = "ssh" | "command" | "github_actions";

/** The person's own runner a check ran on (D-69). */
export interface RunnerUse {
	kind: RunnerKind;
	/** The ssh host as the blueprint names it, the command's first word, or the workflow file. */
	target: string;
	durationMs: number;
	/** The GitHub Actions run's page (D-70). */
	url?: string;
}

export interface CheckResult {
	/**
	 * Where the checks ran, as the report shows it: `local, not sandboxed`, `sandbox <id>`, `on <host> (ssh)`,
	 * `by your command (<command>)` or `on GitHub Actions (<workflow>, run #<n>)`.
	 */
	where: string;
	/** Where the checks ran, in a sentence's words: `a clean checkout of commit abc123`. */
	place: string;
	/**
	 * The preparation stage that failed, when one did. Its runs are in `report`. `services` is the blueprint's services
	 * not coming up for the test commands (REPO-08): no gate runs without what it needs.
	 */
	failedStage?: "initialize" | "maintenance" | "services";
	/** What did not come up, in one line, when the services did not: `postgres did not start: exit 1 (...)`. */
	servicesFailure?: string;
	report: GateReport;
	files: CheckFile[];
	sandbox?: SandboxUse;
	/** The person's own runner the checks ran on (D-69). It books no sandbox minutes. */
	runner?: RunnerUse;
	/** Why the checks ran on this machine when a sandbox or a runner was wanted. */
	fallback?: string;
	/** The runner the blueprint names, when the checks ran on this machine instead of on it (D-69). */
	fallbackFrom?: RunnerKind;
	/** The sandbox minutes are used up: the fallback happened because of the quota. */
	quotaExhausted?: boolean;
}

/** Runs the blueprint's preparation and gates on a commit, somewhere clean (D-50). */
export interface CheckRunner {
	check(request: CheckRequest): Promise<CheckResult>;
}

/**
 * Whether a check's gates need the blueprint's services (REPO-08): the services are named and one of the gates is a
 * test command. Without the list of test commands, every gate is taken to need them.
 */
export function gatesNeedServices(commands: QueueCommands): boolean {
	const services = commands.services ?? [];
	if (services.length === 0) return false;
	const tests = commands.tests;
	return tests === undefined || commands.gates.some((gate) => tests.includes(gate));
}

/** Checks in a detached worktree of the commit, beside the queue: files git ignores are not there (D-33). */
export class LocalCheckRunner implements CheckRunner {
	constructor(
		private readonly options: {
			repo: string;
			worktreesDir: string;
			/** Starts and stops the blueprint's services (REPO-08). Tests replace it, so they never run Docker. */
			docker?: DockerRunner;
			/** Receives the services' lines, each after the task's id. */
			log?: (line: string) => void;
		},
	) {}

	async check(request: CheckRequest): Promise<CheckResult> {
		const { repo, worktreesDir } = this.options;
		const { task, head, commands } = request;
		const dir = join(worktreesDir, `${task.id}.verify`);
		const place = `a clean checkout of commit ${head.slice(0, 12)}`;
		await discardWorktree(repo, dir);
		await addDetachedWorktree(repo, dir, head);
		let services: ServiceSession | undefined;
		try {
			const workDir = commands.workingDirectory ? join(dir, commands.workingDirectory) : dir;
			const commandOptions: CommandOptions = {
				timeoutMs: request.timeoutMs,
				...(request.signal ? { signal: request.signal } : {}),
				...(request.env ? { env: request.env } : {}),
			};
			for (const [stage, list] of [
				["initialize", commands.initialize],
				["maintenance", commands.maintenance],
			] as const) {
				const report = await runInOrder(list, (command) => runCommand(command, workDir, commandOptions));
				if (!report.passed) {
					return { where: LOCAL_CHECKS, place, failedStage: stage, report, files: [] };
				}
			}
			// REPO-08: the services come up after the preparation, which needs none, and before the test commands. They run
			// from the checkout's root, where compose files sit, whatever the working directory.
			let gateOptions = commandOptions;
			if (gatesNeedServices(commands)) {
				const log = this.options.log;
				services = new ServiceSession({
					services: commands.services ?? [],
					cwd: dir,
					...(this.options.docker ? { runner: this.options.docker } : {}),
					...(request.env ? { env: request.env } : {}),
					...(request.signal ? { signal: request.signal } : {}),
					...(log ? { log: (line: string) => log(`${task.id} ${line}`) } : {}),
				});
				const up = await services.start();
				if (!up.ok) {
					return {
						where: LOCAL_CHECKS,
						place,
						failedStage: "services",
						...(up.failure ? { servicesFailure: up.failure } : {}),
						report: { passed: false, runs: up.runs },
						files: [],
					};
				}
				gateOptions = { ...commandOptions, env: services.env };
			}
			const files: CheckFile[] = [];
			const seen = new Set<string>();
			const report = await runInOrder(
				commands.gates,
				async (command) => {
					const run = await runCommand(command, workDir, gateOptions);
					files.push(...(await collectCheckFiles(workDir, run.command, commands.junit ?? {}, seen)));
					return run;
				},
				commands.allowedFailures,
			);
			return { where: LOCAL_CHECKS, place, report, files: capFiles(files) };
		} finally {
			// Down before the checkout goes, since compose reads its files from there, whether the gates passed, failed or
			// were stopped.
			await services?.stop();
			await discardWorktree(repo, dir);
		}
	}
}

/**
 * Runs commands in order, and stops at the first that fails. With `allowed` (the blueprint's `allowed_failures`, E6), a
 * command whose every failed test is allowed does not stop them: its run says which (`GateRun.allowed`) and the next
 * one runs.
 */
export async function runInOrder(
	commands: readonly string[],
	run: (command: string) => Promise<GateRun>,
	allowed?: readonly string[],
): Promise<GateReport> {
	const runs: GateRun[] = [];
	for (const command of commands) {
		const result = await run(command);
		if (!commandSucceeded(result)) {
			const only = onlyAllowedFailures(result, allowed);
			if (only) {
				runs.push({ ...result, allowed: only });
				continue;
			}
			runs.push(result);
			return { passed: false, runs };
		}
		runs.push(result);
	}
	return { passed: true, runs };
}

/**
 * What a gate left in the working directory: the JUnit file or folder the blueprint names for it (D-45), and browser
 * results that are new since the gates before it (D-51). `seen` holds the browser results already handed back.
 * `browserDir` is where the browser results are, relative to the working directory.
 */
export async function collectCheckFiles(
	workDir: string,
	command: string,
	junit: Readonly<Record<string, string>>,
	seen: Set<string>,
	browserDir: string = BROWSER_RESULTS_DIR,
): Promise<CheckFile[]> {
	const files: CheckFile[] = [];
	const declared = junit[command];
	if (declared) {
		for (const path of await junitXmlFiles(join(workDir, declared))) {
			files.push({ command, kind: "junit", path: relative(workDir, path), content: await readFile(path) });
		}
	}
	for (const path of await listFiles(join(workDir, browserDir))) {
		const kind = browserFileKind(path);
		if (!kind || seen.has(path)) {
			continue;
		}
		seen.add(path);
		const size = (await stat(path)).size;
		if (size > MAX_CHECK_FILE_BYTES) {
			continue;
		}
		files.push({ command, kind, path: relative(workDir, path), content: await readFile(path) });
	}
	return files;
}

/** What kind of browser result a file is, by its extension, or undefined for anything else. */
export function browserFileKind(path: string): CheckFileKind | undefined {
	switch (extname(path).toLowerCase()) {
		case ".zip":
			return "trace";
		case ".png":
		case ".jpg":
		case ".jpeg":
			return "screenshot";
		case ".webm":
		case ".mp4":
			return "video";
		case ".log":
			return "console";
		default:
			return undefined;
	}
}

/** Keeps JUnit files first, then browser results, until the total reaches its cap. */
export function capFiles(files: readonly CheckFile[]): CheckFile[] {
	const ordered = [...files.filter((file) => file.kind === "junit"), ...files.filter((file) => file.kind !== "junit")];
	const kept: CheckFile[] = [];
	let total = 0;
	for (const file of ordered) {
		if (total + file.content.byteLength > MAX_CHECK_FILES_BYTES) {
			continue;
		}
		total += file.content.byteLength;
		kept.push(file);
	}
	return kept;
}

/** The JUnit files at a blueprint's `junit` path: the file itself, or the XML files in the folder, sorted (D-45). */
export async function junitXmlFiles(path: string): Promise<string[]> {
	const info = await stat(path).catch(() => undefined);
	if (info?.isFile()) {
		return [path];
	}
	if (!info?.isDirectory()) {
		return [];
	}
	return (await readdir(path))
		.filter((name) => name.endsWith(".xml"))
		.sort()
		.map((name) => join(path, name));
}

async function listFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
	return entries
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.sort();
}

/** Removes a clean checkout and its folder, whatever state it is in. */
export async function discardWorktree(repo: string, dir: string): Promise<void> {
	await removeWorktree(repo, dir).catch(() => undefined);
	await rm(dir, { recursive: true, force: true });
}
