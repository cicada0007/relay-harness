/**
 * A CLAUDE CODE OR CODEX ARM (D-98), on this machine or in E2B.
 *
 * On this machine: the person's own install, found on their PATH, signed in with their own login, run in the arm's
 * worktree (`harnesses.ts` says how), read line by line, and stopped when it has spent the arm's budget or the task is
 * stopped. A missing install or login ends the arm `failed`, in plain words, before anything runs.
 *
 * In E2B: a sandbox brought to the arm's worktree (D-89), the same version of the harness as the person's installed
 * there from npm, and the harness run under the model proxy (`model-proxy.ts`): its calls come back to this machine
 * over the sandbox's process stream and are made here with the person's key from this machine's environment, so no key
 * enters the sandbox, and each call counts against the arm's budget. Its login here is not used there, so it is not
 * asked for; a missing key here ends the arm `failed`, saying which. When the harness ends, its work comes back to the
 * arm's worktree here and the sandbox is killed.
 *
 * Amended 25 Oct 2026: a person's lowered budget reaches the arm while it works (`ArmRunInput.control`), and one that
 * has already spent it is stopped; Codex on this machine, which says what it spent only when a turn ends, is stopped on
 * time scaled to its budget (`CliHarness.minuteUsd`); and an arm's E2B sandbox goes back with its output, so what it
 * cost is counted in the arm's cost.
 *
 * Amended 30 Oct 2026 (E8, `sandbox.ts`): on this machine the harness, its version and its sign-in check run with the
 * arm's clean environment (an allow-list, never Relay's whole environment), its own port (`ArmRunInput.ports`), and
 * the network only when the person's `meta.armNetwork` lets it.
 *
 * Amended in round 3 on 25 Oct 2026: an arm in E2B starts from the repository's runnable snapshot (D-100) when its
 * profile has a current one (`Runnable.snapshotId`), its setup done there, and falls back to the queue's own template,
 * saying why, when it cannot (`E2BTasks.openAt`); and each of its model calls takes a slot of its provider's pool
 * (`core/meta/limits.ts`), waiting when every one is in use.
 *
 * Amended 30 Oct 2026 (E7, D-108): a question for the person in the harness's output (a permission Claude Code was
 * refused, an approval Codex asked for) stops the harness at once, and the arm ends with it (`ArmRunOutput.question`)
 * for the arm runner to park.
 *
 * Amended 30 Oct 2026 (D-107, the founder's decision 4): with the plan meter given (`CliArmOptions.plan`), an arm on this
 * machine whose harness is signed in with a Claude or ChatGPT plan runs on the plan (`core/plan-usage/plan-arm.ts`): no
 * dollar cap, stopped at the task's share of the 5-hour window or the week's reserve, and paused at a plan limit with
 * its work checkpointed, going on after the reset. An API key, an arm in E2B, or no meter: dollars, exactly as before.
 */

import type { Slots } from "../../../utils/slot-pool.js";
import { type PlanArmOptions, runArmOnPlan } from "../../plan-usage/plan-arm.js";
import { SANDBOX_KERNEL_PYTHON, SANDBOX_REPO_DIR, shellQuote } from "../../sandbox/check-runner.js";
import { usdText } from "../../sandbox/e2b-pricing.js";
import type { EnvdProcess, FetchLike, SandboxCommandRun } from "../../sandbox/envd.js";
import type { HarnessId } from "../types.js";
import { findOnPath, runCliOnce, startCli } from "./cli-process.js";
import { armModel, type CliHarness, type HarnessStream } from "./harnesses.js";
import { ARM_PROXY_SCRIPT, ModelProxyHost, type ProxyUpstream } from "./model-proxy.js";
import type { PricedProvider } from "./pricing.js";
import type { ArmDriver, ArmRunInput, ArmRunOutput, ArmSandboxUse } from "./run-arms.js";
import { ARM_ENV_HARNESS, armEnvironment } from "./sandbox.js";

/** What an arm in E2B needs of its sandbox: what `E2BTaskSandbox` gives (D-89). */
export interface ArmSandbox {
	readonly id: string;
	runCommand(
		command: string,
		options: { cwd?: string; timeoutMs: number; signal?: AbortSignal; outputLimit?: number },
	): Promise<SandboxCommandRun>;
	upload(path: string, content: Uint8Array, signal?: AbortSignal): Promise<void>;
	startProcess(
		command: string,
		args: string[],
		options: { cwd?: string; envs?: Record<string, string>; signal?: AbortSignal },
		handlers: { onStdout: (chunk: Buffer) => void; onStderr: (chunk: Buffer) => void },
	): Promise<EnvdProcess>;
	/** Brings the work back once more and kills the sandbox. */
	close(): Promise<{ seconds: number; usd: number; synced: boolean; failure?: string }>;
}

/**
 * Opens a sandbox brought to an arm's worktree, whose work comes back there: from the repository's runnable snapshot
 * when `snapshotId` is given and it can (round 3, D-98), else from the queue's own template.
 */
export type OpenArmSandbox = (input: {
	worktree: string;
	taskId: string;
	signal: AbortSignal;
	snapshotId?: string;
}) => Promise<ArmSandbox>;

/** How a harness gets into a sandbox: a command run there, and where the harness then is. */
export interface HarnessInstall {
	command: string;
	binary: string;
}

export interface CliArmOptions {
	harness: CliHarness;
	/**
	 * The environment the person's harness is given its own from here: their PATH, HOME and login. Default: this
	 * process's. Amended 30 Oct 2026 (E8): only its allow-listed names reach the harness (`sandbox.ts`).
	 */
	env?: NodeJS.ProcessEnv;
	/** Added 30 Oct 2026 (E8). More names the person allowed in an arm's environment (`meta.armEnv`). */
	allowEnv?: readonly string[];
	/** Added 30 Oct 2026 (E8). The person let arms here reach the network (`meta.armNetwork`). Default: no network. */
	network?: boolean;
	/** For arms in E2B. Without it, an arm the router sends to E2B ends `failed`, saying so. */
	e2b?: {
		open: OpenArmSandbox;
		/** How the harness is installed there. Default: its npm package, at the version installed here. */
		install?: (harness: CliHarness, version: string | undefined) => HarnessInstall;
		/** The Python the proxy runs on there. Default: Relay's runtime in the template (D-89). */
		python?: string;
		/** How the proxy reaches the provider. Tests replace it. */
		fetch?: FetchLike;
		/** Added in round 3 (D-98): each provider's pool of model calls at once, for every arm on this machine. */
		callSlots?: (provider: PricedProvider) => Slots | undefined;
	};
	log?: (line: string) => void;
	/**
	 * Added 30 Oct 2026 (D-107). The plan meter and the tasks' shares: an arm here whose harness pays with the person's
	 * plan runs on it. Without it, every arm runs on dollars.
	 */
	plan?: PlanArmOptions;
	/**
	 * Added 1 Nov 2026 (decision 20, /model). The model a "default" arm of this harness runs on, as the person set it
	 * with /model ("opus"). Unset: the harness's own setting.
	 */
	defaultModel?: string;
}

const SIGN_IN_CHECK_MS = 20_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** Where the model proxy and its settings are written in the sandbox. */
const PROXY_DIR = "/home/user/.relay-task/arm-proxy";
const STDERR_LINES = 5;

/** A driver for one CLI harness. */
export function cliArmDriver(options: CliArmOptions): ArmDriver {
	return {
		run: (input) => (input.arm.where === "e2b" ? runInE2B(options, input) : runHere(options, input)),
		// E1: every line the harness prints goes to the arm runner as it comes (`ArmRunInput.report`).
		reportsLines: true,
	};
}

async function runHere(options: CliArmOptions, input: ArmRunInput): Promise<ArmRunOutput> {
	const { harness } = options;
	const env = hereEnvironment(options, input);
	const ready = await installed(harness, env, input.worktree);
	if (typeof ready === "object") return ready;
	// Round 3 (D-98's amendment): the version it ran at goes with the attempt, for the router's evidence.
	const version = await installedVersion(ready, env, input.worktree).catch(() => undefined);
	// D-107: on the person's plan, the arm's budget is a share of the plan, and a plan limit pauses it.
	if (options.plan) {
		const billing = await settleWithin(harness.billing(ready, env, input.worktree), SIGN_IN_CHECK_MS);
		if (billing === "plan") {
			// The plan's run takes the model this arm resolves to, the person's /model setting included (6 Nov 2026).
			const resolved = armModel(input.arm, options.defaultModel);
			const output = await runArmOnPlan(
				{ ...input, arm: { ...input.arm, auto: resolved } },
				harness,
				ready,
				env,
				options.plan,
				(stream, exit) => ended(harness, stream, stream.costUsd, exit),
				options.log,
				options.network === true,
			);
			return withVersion(harness, version, output);
		}
	}
	return withVersion(harness, version, await runInstalled({ ...options, env }, input, ready));
}

/** The arm's environment on this machine (E8): the allow-list's names, the person's own and its port. */
function hereEnvironment(options: CliArmOptions, input: ArmRunInput): NodeJS.ProcessEnv {
	return armEnvironment({
		from: options.env ?? process.env,
		harness: ARM_ENV_HARNESS[options.harness.id] ?? [],
		...(options.allowEnv ? { allowed: options.allowEnv } : {}),
		...(input.ports ? { ports: input.ports } : {}),
	});
}

/** The arm's output with the harness's version as it ran: `claude-code@2.1.300`. */
function withVersion(harness: CliHarness, version: string | undefined, output: ArmRunOutput): ArmRunOutput {
	return version ? { ...output, version: `${harness.id}@${version}` } : output;
}

async function runInstalled(options: CliArmOptions, input: ArmRunInput, ready: string): Promise<ArmRunOutput> {
	const { harness } = options;
	const env = options.env ?? process.env;
	const { model, effort } = armModel(input.arm, options.defaultModel);
	const stream = harness.stream(model, env);
	const budget = input.arm.budgetUsd;
	// What the arm may spend now: its budget, or less once a person lowers the task's (D-98's amendment).
	let limit = input.control?.limitUsd(budget) ?? budget;
	let atBudget = false;
	let timeLimited = false;
	const stderr: string[] = [];
	let stop: (() => void) | undefined;
	let asking = false;
	const atLimit = () => {
		if (atBudget) return;
		atBudget = true;
		stop?.();
	};
	// A harness that says what it spent only when a turn ends is stopped on time: after as long as what is left of its
	// budget lasts at what a minute of its work costs, counted again from each turn it says it spent.
	const minuteUsd = harness.minuteUsd?.(model, env) ?? 0;
	let turnStartedAt = Date.now();
	let knownUsd = 0;
	let timer: NodeJS.Timeout | undefined;
	const schedule = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
		if (!(minuteUsd > 0) || !Number.isFinite(limit) || atBudget) return;
		const ms = ((limit - knownUsd) / minuteUsd) * 60_000 - (Date.now() - turnStartedAt);
		const outOfTime = () => {
			timeLimited = true;
			atLimit();
		};
		if (ms <= 0) {
			outOfTime();
			return;
		}
		timer = setTimeout(outOfTime, ms);
		timer.unref?.();
	};
	const run = startCli({
		command: ready,
		args: harness.args({
			prompt: input.prompt,
			cwd: input.worktree,
			...(model ? { model } : {}),
			...(effort ? { effort } : {}),
			budgetUsd: budget,
			...(options.network ? { network: true } : {}),
		}),
		cwd: input.worktree,
		env,
		onLine: (line) => {
			stream.add(line);
			input.report?.line(line);
			// E7: a question for the person stops the harness there; the arm runner parks it.
			if (stream.question && !asking) {
				asking = true;
				stop?.();
			}
			if (stream.costUsd >= limit) atLimit();
			else if (minuteUsd > 0 && stream.costUsd !== knownUsd) {
				knownUsd = stream.costUsd;
				turnStartedAt = Date.now();
				schedule();
			}
		},
	});
	stop = run.stop;
	if (minuteUsd > 0 && Number.isFinite(limit)) {
		options.log?.(
			`${input.task.id} arm ${input.arm.id}: ${harness.name} says what it spent only when its turn ends, so it is stopped after about ${minutesText((limit / minuteUsd) * 60_000)}, what its ${usdText(limit)} lasts at about ${usdText(minuteUsd)} a minute`,
		);
	}
	schedule();
	const unlisten = input.control?.onBudget(() => {
		limit = input.control?.limitUsd(budget) ?? budget;
		if (stream.costUsd >= limit) {
			options.log?.(
				`${input.task.id} arm ${input.arm.id} (${harness.name}) is stopped: a person set the task's budget to ${usdText(limit)}, and it has spent ${usdText(stream.costUsd)}`,
			);
			atLimit();
		} else schedule();
	});
	const onAbort = () => run.stop();
	input.signal.addEventListener("abort", onAbort, { once: true });
	if (input.signal.aborted) run.stop();
	const exit = await run.done.finally(() => {
		input.signal.removeEventListener("abort", onAbort);
		unlisten?.();
		if (timer) clearTimeout(timer);
	});
	stderr.push(...exit.stderr.split("\n"));
	if (exit.error) {
		return {
			steps: stream.steps,
			costUsd: stream.costUsd,
			ending: "failed",
			error: `${harness.name} could not be started: ${exit.error}`,
		};
	}
	// Stopped on time, its cost is what its budget allowed: what it really spent on the turn cut short is never said.
	const costUsd = timeLimited ? Math.max(stream.costUsd, limit) : stream.costUsd;
	if (timeLimited) {
		options.log?.(
			`${input.task.id} arm ${input.arm.id} (${harness.name}) was stopped on time, at its budget of ${usdText(limit)}: it says what it spent only when its turn ends, so its cost is counted as that budget`,
		);
	}
	return ended(harness, stream, costUsd, {
		code: exit.code,
		stderr,
		atBudget,
		aborted: input.signal.aborted,
	});
}

async function runInE2B(options: CliArmOptions, input: ArmRunInput): Promise<ArmRunOutput> {
	const { harness } = options;
	const e2b = options.e2b;
	if (!e2b) {
		return failed(
			`${harness.name} cannot work in E2B in this queue run: E2B is on for queue tasks only with RELAY_E2B_TASKS=1 and an E2B key in E2B_API_KEY`,
		);
	}
	const env = options.env ?? process.env;
	const key = env[harness.sandbox.keyName]?.trim();
	if (!key) {
		return failed(
			`${harness.name} in E2B needs ${harness.sandbox.keyName} set on this machine: its model calls are made from here, so no key goes into the sandbox`,
		);
	}
	// Its version is the one installed here. Its login here is not needed: its calls there are made with the key.
	const ready = await installed(harness, env, input.worktree, false);
	if (typeof ready === "object") return ready;
	const version = await installedVersion(ready, env, input.worktree);
	const install = (e2b.install ?? npmInstall)(harness, version);
	let sandbox: ArmSandbox;
	try {
		const snapshotId = input.profile.runnable.snapshotId;
		sandbox = await e2b.open({
			worktree: input.worktree,
			taskId: `${input.task.id}-${input.arm.id}`,
			signal: input.signal,
			...(snapshotId ? { snapshotId } : {}),
		});
	} catch (error) {
		input.signal.throwIfAborted();
		return failed(`E2B could not start this arm's sandbox: ${messageOf(error)}`);
	}
	let output: ArmRunOutput;
	try {
		output = await runInSandbox(
			options,
			input,
			sandbox,
			install,
			key,
			e2b.python ?? SANDBOX_KERNEL_PYTHON,
			e2b.fetch,
			e2b.callSlots,
		);
	} catch (error) {
		output = {
			steps: [],
			costUsd: 0,
			ending: input.signal.aborted ? "timed-out" : "failed",
			error: `${harness.name} could not run in its E2B sandbox: ${messageOf(error)}`,
		};
	}
	const closed = await sandbox.close().catch((error: unknown) => ({
		seconds: 0,
		usd: 0,
		synced: false,
		failure: messageOf(error),
	}));
	const minutes = Math.max(1, Math.round(closed.seconds / 60));
	options.log?.(
		`${input.task.id} arm ${input.arm.id}'s E2B sandbox ${sandbox.id} ran ${minutes} min, about ${usdText(closed.usd)} at E2B's prices`,
	);
	// D-98's amendment: what the sandbox cost goes with the arm, into its cost and the task's report.
	const used: ArmSandboxUse = { id: sandbox.id, seconds: closed.seconds, usd: closed.usd };
	if (!closed.synced) {
		return withVersion(harness, version, {
			...output,
			ending: "failed",
			error: `the work in its E2B sandbox could not all be brought back: ${closed.failure ?? "the last bring-back failed"}`,
			sandbox: used,
		});
	}
	return withVersion(harness, version, { ...output, sandbox: used });
}

async function runInSandbox(
	options: CliArmOptions,
	input: ArmRunInput,
	sandbox: ArmSandbox,
	install: HarnessInstall,
	key: string,
	python: string,
	fetchImpl: FetchLike | undefined,
	callSlots: ((provider: PricedProvider) => Slots | undefined) | undefined,
): Promise<ArmRunOutput> {
	const { harness } = options;
	const { signal } = input;
	const installedThere = await sandbox.runCommand(install.command, {
		cwd: "/home/user",
		timeoutMs: INSTALL_TIMEOUT_MS,
		signal,
	});
	if (installedThere.exitCode !== 0) {
		return failed(
			`${harness.name} could not be installed in the sandbox: ${lastLines(installedThere.output) || `exit ${installedThere.exitCode ?? "without a code"}`}`,
		);
	}
	const { model, effort } = armModel(input.arm, options.defaultModel);
	// The proxy starts in the arm's copy of the repository there, and the harness under it starts where the proxy did.
	const settings = {
		cmd: [
			install.binary,
			...harness.sandbox.args({
				prompt: input.prompt,
				cwd: ".",
				...(model ? { model } : {}),
				...(effort ? { effort } : {}),
				budgetUsd: input.arm.budgetUsd,
			}),
		],
		env: harness.sandbox.env,
		unset: harness.sandbox.unset,
	};
	const encoder = new TextEncoder();
	await sandbox.upload(`${PROXY_DIR}/proxy.py`, encoder.encode(ARM_PROXY_SCRIPT), signal);
	await sandbox.upload(`${PROXY_DIR}/settings.json`, encoder.encode(JSON.stringify(settings)), signal);
	const stream = harness.stream(model, options.env ?? process.env);
	const stderr: string[] = [];
	let atBudget = false;
	let child: EnvdProcess | undefined;
	const stopHarness = () => {
		void child?.kill("SIGNAL_SIGTERM").catch(() => undefined);
	};
	const upstream: ProxyUpstream = harness.sandbox.upstream(key);
	const slots = callSlots?.(upstream.provider);
	const host = new ModelProxyHost({
		upstream,
		budgetUsd: input.control?.limitUsd(input.arm.budgetUsd) ?? input.arm.budgetUsd,
		...(fetchImpl ? { fetch: fetchImpl } : {}),
		signal,
		...(slots ? { slots, what: `${input.task.id}'s arm ${input.arm.id}` } : {}),
		onLine: (line) => {
			stream.add(line);
			input.report?.line(line);
			// E7: a question for the person stops the harness there; the arm runner parks it.
			if (stream.question) stopHarness();
		},
		onStderr: (line) => {
			stderr.push(line);
			if (stderr.length > 50) stderr.shift();
		},
		onOverBudget: () => {
			atBudget = true;
			stopHarness();
		},
	});
	child = await sandbox.startProcess(
		"/bin/bash",
		[
			"-l",
			"-c",
			`exec ${shellQuote(python)} ${shellQuote(`${PROXY_DIR}/proxy.py`)} ${shellQuote(`${PROXY_DIR}/settings.json`)}`,
		],
		{ cwd: SANDBOX_REPO_DIR },
		{
			onStdout: (chunk) => host.stdout(chunk),
			onStderr: (chunk) => {
				for (const line of chunk.toString("utf8").split("\n")) if (line.trim()) stderr.push(line);
			},
		},
	);
	host.attach(child);
	void child.done.then((done) => host.ended(done.error));
	// A person's lowered budget reaches the proxy: a call over it is refused, and an arm already over it is stopped.
	const unlisten = input.control?.onBudget(() => host.setBudget(input.control?.limitUsd(input.arm.budgetUsd) ?? 0));
	signal.addEventListener("abort", stopHarness, { once: true });
	if (signal.aborted) stopHarness();
	const exit = await host.exited.finally(() => {
		signal.removeEventListener("abort", stopHarness);
		unlisten?.();
	});
	if (exit.error && exit.code === null && !signal.aborted && !atBudget) {
		return {
			steps: stream.steps,
			costUsd: host.costUsd,
			ending: "failed",
			error: `${harness.name} in its E2B sandbox: ${exit.error}`,
		};
	}
	if (exit.error && exit.code === 127) {
		return {
			steps: stream.steps,
			costUsd: host.costUsd,
			ending: "failed",
			error: `${harness.name} could not be started in the sandbox: ${exit.error}`,
		};
	}
	if (host.failure && !stream.ended) {
		return { steps: stream.steps, costUsd: host.costUsd, ending: "failed", error: host.failure };
	}
	// What the arm spent is what passed through the proxy: every call it made, at Relay's prices.
	return ended(harness, stream, host.costUsd, { code: exit.code, stderr, atBudget, aborted: signal.aborted });
}

/** Where the person's install is, or the arm's ending when it is not installed or they are not signed in. */
async function installed(
	harness: CliHarness,
	env: NodeJS.ProcessEnv,
	cwd: string,
	signIn = true,
): Promise<string | ArmRunOutput> {
	const path = findOnPath(harness.command, env);
	if (!path) {
		return failed(`${harness.name} is not installed on this machine: no \`${harness.command}\` command was found`);
	}
	if (!signIn) return path;
	const notSignedIn = await settleWithin(harness.signedIn(path, env, cwd), SIGN_IN_CHECK_MS);
	return notSignedIn ? failed(notSignedIn) : path;
}

/** How the arm ended, from the harness's own words, its exit and why it was stopped. */
function ended(
	harness: CliHarness,
	stream: HarnessStream,
	costUsd: number,
	exit: { code: number | null; stderr: string[]; atBudget: boolean; aborted: boolean },
): ArmRunOutput {
	// Amended 29 Oct 2026: the model the harness ran on and the turns it took, as its own output says them.
	const base = { steps: stream.steps, costUsd, ...ranWith(stream) };
	if (exit.aborted) {
		return { ...base, ending: "timed-out", error: "the task was stopped before this arm finished" };
	}
	// E7: stopped at a question for the person, which the arm runner parks; its work so far is in its copy.
	if (stream.question) {
		return { ...base, ending: "finished", question: stream.question };
	}
	if (exit.atBudget || stream.atBudget) {
		return { ...base, ending: "stopped-at-budget" };
	}
	if (stream.failure) {
		return { ...base, ending: "failed", error: stream.failure };
	}
	if (exit.code !== 0) {
		const said = lastLines(exit.stderr.join("\n"));
		return {
			...base,
			ending: "failed",
			error: `${harness.name} exited with ${exit.code === null ? "a signal" : `code ${exit.code}`}${said ? `: ${said}` : ""}`,
		};
	}
	return { ...base, ending: "finished" };
}

/** The model and turns a harness's output named, for its attempt. */
function ranWith(stream: HarnessStream): Pick<ArmRunOutput, "model" | "turns"> {
	return {
		...(stream.model ? { model: stream.model } : {}),
		...(stream.turns !== undefined ? { turns: stream.turns } : {}),
	};
}

/** The harness's npm package, at the version the person has here, in a folder of its own in the sandbox. */
export function npmInstall(harness: CliHarness, version: string | undefined): HarnessInstall {
	const dir = `/home/user/.relay-arms/${harness.id}`;
	const spec = `${harness.sandbox.package}@${version ?? "latest"}`;
	return {
		command: [
			`command -v npm >/dev/null 2>&1 || { echo "the sandbox has no npm to install ${harness.name} with" >&2; exit 3; }`,
			`mkdir -p ${shellQuote(dir)}`,
			`cd ${shellQuote(dir)}`,
			`npm install --no-audit --no-fund --loglevel=error ${shellQuote(spec)}`,
		].join(" && "),
		binary: `${dir}/node_modules/.bin/${harness.command}`,
	};
}

/** The version of the person's install: `2.1.303 (Claude Code)` is `2.1.303`. */
export async function installedVersion(path: string, env: NodeJS.ProcessEnv, cwd: string): Promise<string | undefined> {
	const run = await runCliOnce(path, ["--version"], { cwd, env, timeoutMs: SIGN_IN_CHECK_MS });
	return /\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/u.exec(run.stdout)?.[0];
}

/** The harnesses this module works, by id. */
export function isCliHarness(id: HarnessId): id is CliHarness["id"] {
	return id === "claude-code" || id === "codex";
}

/** `4 min`, `45 s`. */
function minutesText(ms: number): string {
	const seconds = Math.max(1, Math.round(ms / 1000));
	return seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

function failed(error: string): ArmRunOutput {
	return { steps: [], costUsd: 0, ending: "failed", error };
}

function lastLines(text: string): string {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(-STDERR_LINES)
		.join(" / ")
		.slice(0, 1000);
}

/** The promise's value, or undefined when it takes longer than `ms` or fails: a check that cannot tell lets the run say. */
async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise.catch(() => undefined),
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
