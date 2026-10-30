/**
 * Queue checks in Relay's E2B sandboxes (D-50). The broker, holding Relay's key, hands out one sandbox at a time; this
 * runner drives it with that sandbox's token. A repository's template is a snapshot with `initialize` done, built on
 * first use; each check starts a fresh sandbox from it, brings it to the commit, runs `maintenance` and the gates, and
 * brings back JUnit files and browser results (D-51). Anything that goes wrong sends the check to this machine, labelled
 * "local, not sandboxed" with the reason.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import {
	browserFileKind,
	type CheckFile,
	type CheckRequest,
	type CheckResult,
	type CheckRunner,
	capFiles,
	type DockerRunner,
	type GateRun,
	gatesNeedServices,
	LOCKFILES,
	LocalCheckRunner,
	MAX_CHECK_FILE_BYTES,
	type QueueCommands,
	runInOrder,
	type Task,
} from "@relay/supervisor";
import { BrokerError, type SandboxQuota, type TemplatePreparation, type TemplateRef } from "./broker.js";
import { EnvdClient, type FetchLike, type SandboxCommandRun, type SandboxConnection, SandboxError } from "./envd.js";

const execFileAsync = promisify(execFile);

/** Where the repository sits in a sandbox. */
export const SANDBOX_REPO_DIR = "/home/user/repo";
/** The image templates are built from (D-50). */
export const TEMPLATE_BASE = "base";
/** Bumped when the way a template is built changes, so old snapshots stop matching. */
export const TEMPLATE_RECIPE = 1;

/**
 * Runs first in every sandbox, as root through sudo. E2B's base sandbox has about 500 MB and no swap, and under the
 * kernel's heuristic overcommit Chromium's V8 cannot reserve its code range, so every browser page crashes (D-50).
 */
export const SANDBOX_SETUP =
	"if [ -e /proc/sys/vm/overcommit_memory ]; then sudo -n sysctl -q -w vm.overcommit_memory=1; fi";

/**
 * Files whose contents decide what `initialize` installs (D-50). The list lives with the dependency cache, which keys
 * its entries by the same files (REPO-10), so a changed lockfile misses both.
 */
export { LOCKFILES };

/** Said when a run starts building the repository's template in the background (LOGIN_PLAN §3 P3, REPO-10). */
export const SANDBOX_IMAGE_NOTICE =
	"Building this repository's sandbox image in the background; checks run on this machine until it is ready";

/** Why a check runs on this machine while that build goes on, as the check's report gives it. */
export const BUILDING_IN_BACKGROUND = "this repository's sandbox image is still being built in the background";

const SETUP_TIMEOUT_MS = 5 * 60_000;
const BROWSER_INSTALL_TIMEOUT_MS = 20 * 60_000;
const LISTING_TIMEOUT_MS = 60_000;
const MAX_LISTING_CHARS = 200_000;
const MAX_GIT_BYTES = 512 * 1024 * 1024;

/**
 * One of the repository's own `initialize` commands failed while its template was built: the project's setup failed,
 * not the sandbox. Understand reads which command and its output to repair the setup once (D-100).
 */
export class TemplateCommandError extends SandboxError {
	constructor(
		readonly command: string,
		readonly run: SandboxCommandRun,
	) {
		super(`\`${command}\` failed while building the template: ${describeRun(run)}`);
	}
}

/** A sandbox handed out for one check. */
export interface StartedCheck {
	id: string;
	sandbox: SandboxConnection;
	timeoutMs: number;
	/** The account's sandbox minutes, when the service counts them (Relay's broker does, D-50). */
	quota?: SandboxQuota;
}

/** A check's sandbox, once it is gone. */
export interface FinishedSandboxCheck {
	minutes: number;
	quota?: SandboxQuota;
	/** What it cost, when the sandbox ran in the person's own E2B account (D-89). */
	usd?: number;
	/**
	 * True when `usd` assumed E2B's base size because E2B did not say the sandbox's size; otherwise it is the size E2B
	 * reported, for as long as the sandbox ran, at E2B's published prices (D-100).
	 */
	estimated?: boolean;
}

/**
 * Who makes the sandboxes: Relay's broker, with Relay's key on relayevals.com (D-50), or E2B itself with the person's
 * own key (D-89, `e2b-control.ts`). The runner drives each sandbox the same way whichever made it.
 */
export interface SandboxControl {
	prepareTemplate(body: { repo: string; key: string }, signal?: AbortSignal): Promise<TemplatePreparation>;
	templateReady(buildId: string, commit: string, signal?: AbortSignal): Promise<TemplateRef>;
	templateFailed(buildId: string, reason: string, signal?: AbortSignal): Promise<void>;
	startCheck(body: { repo: string; task: string; template: string }, signal?: AbortSignal): Promise<StartedCheck>;
	finishCheck(checkId: string, signal?: AbortSignal): Promise<FinishedSandboxCheck>;
}

/**
 * Relay's Python runtime, installed into a template so a queue task's kernel can run in sandboxes made from it (D-89).
 * Its identity is part of the template's key, so a template is rebuilt when the runtime changes.
 */
export interface KernelLayer {
	identity: string;
	/** A gzipped tar of relay-runtime's directory: its pyproject, its hash-pinned lock and `src/rlm`. */
	tarball(): Promise<Uint8Array>;
}

/** Where the kernel layer puts its Python, and the venv a task's kernel runs on. */
export const SANDBOX_KERNEL_DIR = "/home/user/.relay-kernel";
export const SANDBOX_KERNEL_PYTHON = `${SANDBOX_KERNEL_DIR}/venv/bin/python`;
/** The Python version the kernel layer installs, the one Relay's own kernel runs (bootstrap.ts). */
const KERNEL_PYTHON_VERSION = "3.11";

/**
 * Installs the kernel layer from its unpacked tarball: uv, Python, the lock's hash-pinned packages and the runtime
 * itself with no dependencies, as Relay's own bootstrap does on this machine (bootstrap.ts).
 */
export const KERNEL_LAYER_SCRIPT = [
	"set -e",
	`cd ${SANDBOX_KERNEL_DIR}`,
	'UV="$(command -v uv || true)"',
	'if [ -z "$UV" ]; then curl -LsSf https://astral.sh/uv/install.sh | sh >/dev/null; UV="$HOME/.local/bin/uv"; fi',
	`"$UV" python install ${KERNEL_PYTHON_VERSION}`,
	`"$UV" venv ${SANDBOX_KERNEL_DIR}/venv --python ${KERNEL_PYTHON_VERSION} --seed`,
	`"$UV" pip install --python ${SANDBOX_KERNEL_PYTHON} --require-hashes -r ${SANDBOX_KERNEL_DIR}/runtime/requirements.lock.txt`,
	`"$UV" pip install --python ${SANDBOX_KERNEL_PYTHON} --no-deps ${SANDBOX_KERNEL_DIR}/runtime`,
].join("\n");

const KERNEL_LAYER_TIMEOUT_MS = 15 * 60_000;

export interface SandboxCheckRunnerOptions {
	/** The main checkout, which holds every commit a check needs. */
	repo: string;
	worktreesDir: string;
	/** A hash that names the repository to the service. */
	repoKey: string;
	/** Relay's broker (D-50), or E2B with the person's key (D-89). */
	broker: SandboxControl;
	/** Relay's Python runtime, added to the template so queue tasks can run their kernel in it (D-89). */
	kernel?: KernelLayer;
	/** The blueprint's runtime, part of the template's key. */
	runtime?: string;
	/** The secret names the blueprint declares. Their values are never sent to a sandbox. */
	secrets: readonly string[];
	/** For the sandbox's own requests; tests replace it. */
	fetch?: FetchLike;
	log?: (line: string) => void;
	/** Receives each finished check's minutes, for `/account` reporting. */
	onMinutes?: (task: Task, minutes: number, durationMs: number) => void;
	/** Starts the blueprint's services for a check that falls back to this machine (REPO-08). Tests replace it. */
	docker?: DockerRunner;
}

/** What a template build needs of a check: the commit, the commands, and the time and signal it runs under. */
export type TemplateRequest = Pick<CheckRequest, "head" | "commands" | "timeoutMs" | "signal">;

/** How a build started in the background ended. `built` is false when the template was ready already. */
export type BackgroundBuild =
	| { state: "ready"; template: TemplateRef; built: boolean }
	| { state: "failed"; reason: string };

export class SandboxCheckRunner implements CheckRunner {
	private readonly local: LocalCheckRunner;
	/** The build started in the background, once per runner: a run starts it at most once. */
	private background?: Promise<BackgroundBuild>;
	/** True while that build is going. Checks run on this machine meanwhile. */
	private buildingInBackground = false;
	/** The broker handed that build a sandbox: there was no template yet. */
	private builtInBackground = false;
	/** Templates being built in this process, so tasks starting together build once (D-89). */
	private readonly building = new Map<string, Promise<TemplateRef>>();

	constructor(private readonly options: SandboxCheckRunnerOptions) {
		this.local = new LocalCheckRunner({
			repo: options.repo,
			worktreesDir: options.worktreesDir,
			...(options.docker ? { docker: options.docker } : {}),
			...(options.log ? { log: options.log } : {}),
		});
	}

	async check(request: CheckRequest): Promise<CheckResult> {
		const result = await this.checkWith(request, () => this.templateFor(request));
		return "startFailed" in result ? this.fallbackFor(request, result.startFailed) : result;
	}

	/**
	 * A check in a fresh sandbox from `template` rather than the queue's own template for the commit: the repository's
	 * runnable snapshot (D-100), which has the setup done in place of `initialize` (round 3, D-98). When E2B cannot start
	 * a sandbox from it, the check runs as `check` runs it, and the log says why.
	 */
	async checkFrom(request: CheckRequest, template: TemplateRef): Promise<CheckResult> {
		const result = await this.checkWith(request, async () => template);
		if (!("startFailed" in result)) return result;
		request.signal?.throwIfAborted();
		this.options.log?.(
			`${request.task.id}'s check starts from the queue's own template: E2B could not start one from the repository's snapshot ${template.snapshotId} (${messageOf(result.startFailed)})`,
		);
		return this.check(request);
	}

	/** A check from the template `templateOf` gives, or why its sandbox could not be had (the caller decides then). */
	private async checkWith(
		request: CheckRequest,
		templateOf: () => Promise<TemplateRef>,
	): Promise<CheckResult | { startFailed: unknown }> {
		const { broker, repoKey, secrets } = this.options;
		if (secrets.length > 0) {
			return this.fallback(
				request,
				`the blueprint names secrets (${secrets.join(", ")}), and secret values are never sent to a sandbox`,
			);
		}
		const extra = Object.keys(request.env ?? {});
		if (extra.length > 0) {
			return this.fallback(
				request,
				`the run gives its commands extra environment (${extra.join(", ")}), and environment values are never sent to a sandbox`,
			);
		}
		if (gatesNeedServices(request.commands)) {
			// REPO-08: the services start with Docker on this machine, beside the checkout; a sandbox has no Docker.
			const names = (request.commands.services ?? []).map((service) => service.name).join(", ");
			return this.fallback(
				request,
				`the test commands need the blueprint's services (${names}), which start with Docker on this machine`,
			);
		}
		if (this.buildingInBackground) {
			return this.fallback(request, BUILDING_IN_BACKGROUND);
		}
		let template: TemplateRef;
		let started: StartedCheck;
		try {
			template = await templateOf();
			started = await broker.startCheck(
				{ repo: repoKey, task: request.task.id, template: template.id },
				request.signal,
			);
		} catch (error) {
			return { startFailed: error };
		}
		const startedAt = Date.now();
		let result: CheckResult | undefined;
		let failure: unknown;
		try {
			result = await this.checkIn(started, template, request);
		} catch (error) {
			failure = error;
		}
		let finished: FinishedSandboxCheck | undefined;
		try {
			finished = await broker.finishCheck(started.id);
			this.options.onMinutes?.(request.task, finished.minutes, Date.now() - startedAt);
		} catch (error) {
			this.options.log?.(`could not close sandbox check ${started.id}: ${messageOf(error)}`);
		}
		if (!result) {
			request.signal?.throwIfAborted();
			return this.fallback(request, `the sandbox check failed: ${messageOf(failure)}`);
		}
		return {
			...result,
			sandbox: {
				id: started.sandbox.sandboxId,
				template: template.snapshotId,
				minutes: finished?.minutes ?? 0,
				...((finished?.quota ?? started.quota) ? { quota: finished?.quota ?? started.quota } : {}),
				...(finished?.usd === undefined ? {} : { usd: finished.usd }),
			},
		};
	}

	/**
	 * STARTS THE TEMPLATE EARLY (LOGIN_PLAN §3 P3, REPO-10). The same build the first check would do, begun when the run
	 * starts rather than when its first task is ready, and not waited for: until it is done, each check runs on this
	 * machine, saying why. Started once per runner; asking again returns the first build. Resolves when the build ends,
	 * never rejects: a build that fails leaves checks to the path they always had, which builds again at the next
	 * check.
	 */
	buildInBackground(request: TemplateRequest): Promise<BackgroundBuild> {
		if (this.background) {
			return this.background;
		}
		const { secrets } = this.options;
		if (secrets.length > 0) {
			// Every check will run on this machine (see check), so a template would cost minutes and serve nothing.
			this.background = Promise.resolve({
				state: "failed",
				reason: `the blueprint names secrets (${secrets.join(", ")}), and secret values are never sent to a sandbox`,
			});
			return this.background;
		}
		this.buildingInBackground = true;
		this.background = this.templateFor(request, true).then(
			(template): BackgroundBuild => ({ state: "ready", template, built: this.builtInBackground }),
			(error: unknown): BackgroundBuild => ({ state: "failed", reason: messageOf(error) }),
		);
		void this.background.then(() => {
			this.buildingInBackground = false;
		});
		return this.background;
	}

	/**
	 * The repository's template for `request.head`: ready, or built now in a sandbox the broker hands out. A queue task's
	 * sandbox starts from it too (D-89).
	 */
	async templateFor(request: TemplateRequest, inBackground = false): Promise<TemplateRef> {
		const key = await templateKey(
			this.options.repo,
			request.head,
			request.commands,
			this.options.runtime,
			this.options.kernel?.identity,
		);
		const pending = this.building.get(key);
		if (pending) {
			return pending;
		}
		const built = this.prepare(key, request, inBackground).finally(() => this.building.delete(key));
		this.building.set(key, built);
		return built;
	}

	private async prepare(key: string, request: TemplateRequest, inBackground: boolean): Promise<TemplateRef> {
		const { broker, repoKey, log } = this.options;
		const prepared = await broker.prepareTemplate({ repo: repoKey, key }, request.signal);
		if (prepared.state === "ready") {
			return prepared.template;
		}
		if (prepared.state === "building") {
			throw new SandboxError("the repository's sandbox template is still being built by another run");
		}
		if (inBackground) {
			this.builtInBackground = true;
			log?.(`${SANDBOX_IMAGE_NOTICE.charAt(0).toLowerCase()}${SANDBOX_IMAGE_NOTICE.slice(1)}`);
		}
		log?.(`building the sandbox template ${key.slice(0, 12)} in sandbox ${prepared.sandbox.sandboxId}`);
		try {
			await this.build(prepared.sandbox, request, prepared.timeoutMs);
			const template = await broker.templateReady(prepared.buildId, request.head, request.signal);
			log?.(`sandbox template ${key.slice(0, 12)} is snapshot ${template.snapshotId}`);
			return template;
		} catch (error) {
			await broker.templateFailed(prepared.buildId, messageOf(error)).catch(() => undefined);
			throw error;
		}
	}

	/** Unpacks the commit, runs `initialize`, and installs Playwright's Chromium when the repository uses it. */
	private async build(connection: SandboxConnection, request: TemplateRequest, timeoutMs: number): Promise<void> {
		const envd = new EnvdClient(connection, this.options.fetch);
		const { signal } = request;
		await this.setUp(envd, request);
		await envd.upload("/home/user/relay-tree.tar.gz", await gitArchive(this.options.repo, request.head), signal);
		const unpacked = await envd.run(
			[
				`mkdir -p ${SANDBOX_REPO_DIR}`,
				`tar -xzf /home/user/relay-tree.tar.gz -C ${SANDBOX_REPO_DIR}`,
				"rm -f /home/user/relay-tree.tar.gz",
				`cd ${SANDBOX_REPO_DIR}`,
				"git init -q",
				"git add -A",
				'git -c user.name=relay -c user.email=relay@localhost commit -q --allow-empty -m "relay template"',
			].join(" && "),
			{ cwd: "/home/user", timeoutMs: SETUP_TIMEOUT_MS, ...(signal ? { signal } : {}) },
		);
		if (unpacked.exitCode !== 0) {
			throw new SandboxError(`unpacking the repository failed: ${describeRun(unpacked)}`);
		}
		const workDir = workDirOf(request.commands);
		const commandTimeout = Math.min(request.timeoutMs, timeoutMs);
		for (const command of request.commands.initialize) {
			const run = await envd.run(command, {
				cwd: workDir,
				timeoutMs: commandTimeout,
				...(signal ? { signal } : {}),
			});
			if (run.exitCode !== 0) {
				throw new TemplateCommandError(command, run);
			}
		}
		const browsers = await envd.run(
			"if [ -f package.json ] && grep -qE '\"(@playwright/test|playwright)\"' package.json; then npx --yes playwright install --with-deps chromium; fi",
			{
				cwd: workDir,
				timeoutMs: Math.min(BROWSER_INSTALL_TIMEOUT_MS, timeoutMs),
				...(signal ? { signal } : {}),
			},
		);
		if (browsers.exitCode !== 0) {
			this.options.log?.(
				`installing Playwright's Chromium in the template failed, so browser tests may fail in sandboxes: ${describeRun(browsers)}`,
			);
		}
		const kernel = this.options.kernel;
		if (kernel) {
			// D-89: a task's kernel runs on this layer, so a template without it serves no task.
			await envd.upload("/home/user/relay-kernel.tar.gz", await kernel.tarball(), signal);
			const installed = await envd.run(
				[
					`mkdir -p ${SANDBOX_KERNEL_DIR}/runtime`,
					`tar -xzf /home/user/relay-kernel.tar.gz -C ${SANDBOX_KERNEL_DIR}/runtime`,
					"rm -f /home/user/relay-kernel.tar.gz",
					`bash -c ${shellQuote(KERNEL_LAYER_SCRIPT)}`,
				].join(" && "),
				{
					cwd: "/home/user",
					timeoutMs: Math.min(KERNEL_LAYER_TIMEOUT_MS, timeoutMs),
					...(signal ? { signal } : {}),
				},
			);
			if (installed.exitCode !== 0) {
				throw new SandboxError(
					`installing Relay's Python runtime in the template failed: ${describeRun(installed)}`,
				);
			}
		}
	}

	/** Brings a fresh sandbox to the commit, then runs `maintenance` and the gates there. */
	private async checkIn(started: StartedCheck, template: TemplateRef, request: CheckRequest): Promise<CheckResult> {
		const envd = new EnvdClient(started.sandbox, this.options.fetch);
		const id = started.sandbox.sandboxId;
		const where = `sandbox ${id}`;
		const place = `a fresh sandbox (${id}) at commit ${request.head.slice(0, 12)}`;
		await this.setUp(envd, request);
		await this.bringToCommit(envd, template, request);
		const workDir = workDirOf(request.commands);
		const timeoutMs = Math.min(request.timeoutMs, started.timeoutMs);
		const { signal } = request;
		const runHere = async (command: string): Promise<GateRun> => {
			const run = await envd.run(command, { cwd: workDir, timeoutMs, ...(signal ? { signal } : {}) });
			return {
				command,
				exitCode: run.exitCode,
				timedOut: run.timedOut,
				durationMs: run.durationMs,
				output: run.output,
			};
		};
		// `initialize` ran when the template was built (D-50).
		const maintenance = await runInOrder(request.commands.maintenance, runHere);
		if (!maintenance.passed) {
			return { where, place, failedStage: "maintenance", report: maintenance, files: [] };
		}
		const files: CheckFile[] = [];
		const seen = new Set<string>();
		const report = await runInOrder(
			request.commands.gates,
			async (command) => {
				const run = await runHere(command);
				files.push(...(await this.collect(envd, workDir, command, request, seen)));
				return run;
			},
			request.commands.allowedFailures,
		);
		return { where, place, report, files: capFiles(files) };
	}

	/** Lets browsers run (see SANDBOX_SETUP). A sandbox that refuses is still used; only browser tests suffer. */
	private async setUp(envd: EnvdClient, request: Pick<CheckRequest, "signal">): Promise<void> {
		const run = await envd.run(SANDBOX_SETUP, {
			cwd: "/home/user",
			timeoutMs: LISTING_TIMEOUT_MS,
			...(request.signal ? { signal: request.signal } : {}),
		});
		if (run.exitCode !== 0) {
			this.options.log?.(`preparing the sandbox for browsers failed: ${describeRun(run)}`);
		}
	}

	/** The diff from the template's commit when this repository has it, otherwise the whole tree. */
	private async bringToCommit(envd: EnvdClient, template: TemplateRef, request: CheckRequest): Promise<void> {
		await bringToTree(envd, this.options.repo, template, request.head, request.signal, this.options.log);
	}

	/** The gate's JUnit output and new browser results, brought back from the sandbox (D-45, D-51). */
	private async collect(
		envd: EnvdClient,
		workDir: string,
		command: string,
		request: CheckRequest,
		seen: Set<string>,
	): Promise<CheckFile[]> {
		const declared = request.commands.junit?.[command];
		const listing = await envd.run(LISTING_SCRIPT, {
			cwd: workDir,
			timeoutMs: LISTING_TIMEOUT_MS,
			envs: { RELAY_JUNIT: declared ?? "" },
			outputLimit: MAX_LISTING_CHARS,
			...(request.signal ? { signal: request.signal } : {}),
		});
		const files: CheckFile[] = [];
		for (const line of listing.output.split("\n")) {
			const [source = "", size = "", path = ""] = line.split("\t");
			if (!path || Number(size) > MAX_CHECK_FILE_BYTES) {
				continue;
			}
			const kind = source === "junit" ? "junit" : source === "browser" ? browserFileKind(path) : undefined;
			if (!kind || (kind !== "junit" && seen.has(path))) {
				continue;
			}
			if (kind !== "junit") {
				seen.add(path);
			}
			const relative = path.replace(/^\.\//u, "");
			files.push({
				command,
				kind,
				path: relative,
				content: await envd.download(
					relative.startsWith("/") ? relative : `${workDir}/${relative}`,
					request.signal,
				),
			});
		}
		return files;
	}

	private async fallback(request: CheckRequest, reason: string, quotaExhausted = false): Promise<CheckResult> {
		this.options.log?.(`${request.task.id} checks run locally: ${reason}`);
		const result = await this.local.check(request);
		return { ...result, fallback: reason, ...(quotaExhausted ? { quotaExhausted: true } : {}) };
	}

	private fallbackFor(request: CheckRequest, error: unknown): Promise<CheckResult> {
		request.signal?.throwIfAborted();
		if (error instanceof BrokerError && error.kind === "quota_exhausted") {
			return this.fallback(request, error.message, true);
		}
		return this.fallback(request, messageOf(error));
	}
}

/** Lists the gate's JUnit files and every browser result as `source<TAB>bytes<TAB>path` lines, in POSIX shell. */
const LISTING_SCRIPT = [
	'list() { while IFS= read -r file; do if [ -f "$file" ]; then printf "%s\\t%s\\t%s\\n" "$1" "$(wc -c < "$file" | tr -d " ")" "$file"; fi; done; }',
	'if [ -n "$RELAY_JUNIT" ]; then',
	'  if [ -f "$RELAY_JUNIT" ]; then printf "%s\\n" "$RELAY_JUNIT" | list junit;',
	'  elif [ -d "$RELAY_JUNIT" ]; then find "$RELAY_JUNIT" -maxdepth 1 -type f -name "*.xml" | sort | list junit; fi',
	"fi",
	"if [ -d .relay/browser/results ]; then find .relay/browser/results -type f | sort | list browser; fi",
	"exit 0",
].join("\n");

/**
 * Brings a sandbox made from `template` to `treeish` (a commit, or the tree of a worktree's files, D-89): the diff from
 * the template's commit when this repository has it, otherwise the whole tree.
 */
export async function bringToTree(
	envd: EnvdClient,
	repo: string,
	template: TemplateRef,
	treeish: string,
	signal: AbortSignal | undefined,
	log?: (line: string) => void,
): Promise<void> {
	if (template.commit === treeish) {
		return;
	}
	const options = { cwd: SANDBOX_REPO_DIR, timeoutMs: SETUP_TIMEOUT_MS, ...(signal ? { signal } : {}) };
	if (await hasCommit(repo, template.commit)) {
		const diff = await gitDiff(repo, template.commit, treeish);
		if (diff.byteLength === 0) {
			return;
		}
		await envd.upload("/home/user/relay.patch", diff, signal);
		const applied = await envd.run("git apply --whitespace=nowarn /home/user/relay.patch", options);
		if (applied.exitCode === 0) {
			return;
		}
		log?.(`the diff from ${template.commit.slice(0, 12)} did not apply; sending the whole tree`);
	}
	await envd.upload("/home/user/relay-tree.tar.gz", await gitArchive(repo, treeish), signal);
	const replaced = await envd.run(
		`git ls-files -z | xargs -0 -r rm -f -- && tar -xzf /home/user/relay-tree.tar.gz -C ${SANDBOX_REPO_DIR}`,
		options,
	);
	if (replaced.exitCode !== 0) {
		throw new SandboxError(`unpacking ${treeish.slice(0, 12)} failed: ${describeRun(replaced)}`);
	}
}

/**
 * The SHA-256 that names a template: its recipe, `initialize`, and the lockfiles at the commit (D-50). A template with
 * Relay's Python runtime (D-89) also names the runtime, so the two never share a key.
 */
export async function templateKey(
	repo: string,
	commit: string,
	commands: QueueCommands,
	runtime?: string,
	kernel?: string,
): Promise<string> {
	const hash = createHash("sha256");
	hash.update(
		JSON.stringify({
			recipe: TEMPLATE_RECIPE,
			base: TEMPLATE_BASE,
			runtime: runtime ?? "",
			initialize: commands.initialize,
			workingDirectory: commands.workingDirectory ?? "",
			...(kernel ? { kernel } : {}),
		}),
	);
	const prefix = commands.workingDirectory ? `${commands.workingDirectory.replace(/\/+$/u, "")}/` : "";
	const paths = [...new Set(LOCKFILES.flatMap((name) => [name, `${prefix}${name}`]))];
	let found = false;
	for (const path of paths) {
		const content = await gitShow(repo, commit, path);
		if (content !== undefined) {
			found = true;
			hash.update(`\n${path}\n`).update(content);
		}
	}
	if (!found) {
		// Without a lockfile, what gets installed follows the manifest.
		for (const path of [...new Set(["package.json", `${prefix}package.json`, "pyproject.toml"])]) {
			const content = await gitShow(repo, commit, path);
			if (content !== undefined) {
				hash.update(`\n${path}\n`).update(content);
			}
		}
	}
	return hash.digest("hex");
}

function workDirOf(commands: QueueCommands): string {
	return commands.workingDirectory
		? `${SANDBOX_REPO_DIR}/${commands.workingDirectory.replace(/^\/+|\/+$/gu, "")}`
		: SANDBOX_REPO_DIR;
}

export function describeRun(run: SandboxCommandRun): string {
	const how = run.timedOut ? "timed out" : `exited ${run.exitCode ?? "without a code"}`;
	const output = run.output.trim();
	return `${how}${output ? `\n${output.slice(-2000)}` : ""}`;
}

/** One single-quoted POSIX shell word. */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function gitBytes(repo: string, args: string[]): Promise<Buffer> {
	const { stdout } = await execFileAsync("git", args, {
		cwd: repo,
		encoding: "buffer",
		maxBuffer: MAX_GIT_BYTES,
	});
	return stdout;
}

async function gitArchive(repo: string, commit: string): Promise<Uint8Array> {
	return new Uint8Array(await gitBytes(repo, ["archive", "--format=tar.gz", commit]));
}

async function gitDiff(repo: string, from: string, to: string): Promise<Uint8Array> {
	return new Uint8Array(await gitBytes(repo, ["diff", "--binary", "--no-color", from, to]));
}

async function gitShow(repo: string, commit: string, path: string): Promise<Buffer | undefined> {
	return gitBytes(repo, ["show", `${commit}:${path}`]).catch(() => undefined);
}

async function hasCommit(repo: string, commit: string): Promise<boolean> {
	return gitBytes(repo, ["cat-file", "-e", `${commit}^{commit}`]).then(
		() => true,
		() => false,
	);
}
