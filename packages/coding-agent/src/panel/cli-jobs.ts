/**
 * `relay` commands run for the panel, as the CLI runs them, with their output followed by the page. Used for planning
 * a request and importing issues, by label or by number, so the panel and `relay queue` are one code path (D-54, D-56).
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskPriority } from "@relay/supervisor";
import stripAnsi from "strip-ansi";
import { createCliSubprocessLaunchSpec } from "../cli/subprocess-launch.js";
import { isBunBinary } from "../config.js";

export interface CliJobView {
	id: string;
	label: string;
	phase: "working" | "done" | "failed";
	lines: string[];
	exitCode?: number;
}

/**
 * Runs `relay <args>` in `cwd`, hands each line it prints to `line`, and resolves with its exit code. It throws, rather
 * than rejects, when the command cannot be started at all, so no job is created for it.
 */
export type RelayCommandRunner = (
	args: readonly string[],
	cwd: string,
	line: (text: string) => void,
) => Promise<number>;

const MAX_LINES = 400;

/** The panel's own entry point, in a child process with this process's environment: the same agent folder and sign-ins. */
export function spawnRelay(
	entrypoint: string | undefined = process.argv[1],
	execArgv: readonly string[] = process.execArgv,
): RelayCommandRunner {
	return (args, cwd, line) => {
		if (!entrypoint && !isBunBinary) {
			throw new Error("Cannot find the relay entry point to run the command.");
		}
		// Through the one launch helper: a native build is started without its virtual entry path (3 Nov 2026).
		const launch = createCliSubprocessLaunchSpec(args, process.execPath, execArgv, entrypoint);
		const child = spawn(launch.command, launch.args, {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: process.env,
		});
		const collect = (chunk: Buffer) => {
			for (const text of chunk.toString("utf8").split("\n")) line(text);
		};
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		return new Promise<number>((resolve, reject) => {
			child.on("error", reject);
			child.on("close", (code) => resolve(code ?? 1));
		});
	};
}

export class CliJobs {
	private readonly jobs = new Map<string, CliJobView>();

	/** Tests run the command in their own process instead. */
	constructor(private readonly command: RelayCommandRunner = spawnRelay()) {}

	/** Runs `relay queue plan --file <request>` in the repository. */
	async plan(repoPath: string, request: string): Promise<CliJobView> {
		const text = request.trim();
		if (!text) {
			throw new Error("Describe the request to plan.");
		}
		const dir = await mkdtemp(join(tmpdir(), "relay-panel-plan-"));
		const file = join(dir, "request.md");
		await writeFile(file, `${text}\n`, { mode: 0o600 });
		return this.run("Plan the request", repoPath, ["queue", "plan", "--file", file], () =>
			rm(dir, { recursive: true, force: true }),
		);
	}

	/** Runs `relay queue add --from-label <label>` in the repository: every open issue with the label becomes a task. */
	importLabel(repoPath: string, label: string): CliJobView {
		const name = label.trim();
		if (!name || name.includes("\n")) {
			throw new Error("Give the label to import issues by.");
		}
		return this.run(
			`Import issues labelled ${name}`,
			repoPath,
			["queue", "add", `--from-label=${name}`],
			async () => {},
		);
	}

	/**
	 * Runs `relay queue add '#<number>'` in the repository: the issue becomes a task with its title, body and link (D-28),
	 * and a priority from its labels unless one is given.
	 */
	importIssue(
		repoPath: string,
		number: number,
		options: { priority?: TaskPriority; turns?: number; usd?: number } = {},
	): CliJobView {
		if (!Number.isSafeInteger(number) || number < 1) {
			throw new Error("Give the issue as # and its number, for example #123.");
		}
		return this.run(
			`Import issue #${number}`,
			repoPath,
			[
				"queue",
				"add",
				`#${number}`,
				...(options.priority ? [`--priority=${options.priority}`] : []),
				...(options.turns === undefined ? [] : [`--turns=${options.turns}`]),
				...(options.usd === undefined ? [] : [`--usd=${options.usd}`]),
			],
			async () => {},
		);
	}

	/**
	 * Runs `relay init --repo <owner/name> --yes` (REPO-04): clones a public GitHub repository into the agent directory's
	 * `repos/<owner>/<name>`, or finds the clone already there, and opens its queue. It asks nothing and sets nothing up:
	 * once it is done, the page adds the clone as a folder, which is the setup screen. `repo` is `owner/name` as the
	 * route read it from what was typed, and the command reads it again.
	 */
	cloneRepository(repo: string, cwd: string): CliJobView {
		return this.run(`Clone ${repo}`, cwd, ["init", `--repo=${repo}`, "--yes"], async () => {});
	}

	current(id: string): CliJobView | undefined {
		const job = this.jobs.get(id);
		return job ? { ...job, lines: [...job.lines] } : undefined;
	}

	private run(label: string, cwd: string, args: string[], cleanup: () => Promise<void>): CliJobView {
		const id = randomBytes(9).toString("base64url");
		const job: CliJobView = { id, label, phase: "working", lines: [] };
		const collect = (line: string) => {
			if (line.trim()) job.lines.push(stripAnsi(line));
			if (job.lines.length > MAX_LINES) job.lines.splice(0, job.lines.length - MAX_LINES);
		};
		const finished = this.command(args, cwd, collect);
		this.jobs.set(id, job);
		void finished
			.then(
				(code) => {
					job.exitCode = code;
					job.phase = code === 0 ? "done" : "failed";
				},
				(error: unknown) => {
					job.phase = "failed";
					job.lines.push(error instanceof Error ? error.message : String(error));
				},
			)
			.then(cleanup)
			.catch(() => {
				// A temporary request file that could not be removed is left for the system's temp cleaning.
			});
		return { ...job, lines: [...job.lines] };
	}
}
