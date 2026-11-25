/**
 * THE SCREENS BEFORE THE CHAT (T01, T02; 30 Oct 2026, "match the canvas exactly").
 *
 * `relay`, typed alone at a terminal, opens the chat in the folder it was started in. Two folders are not ready for
 * that, and get a screen of their own first, drawn inline under the command (nothing above it is cleared):
 *
 * - not a git repository (T01, components/not-a-repo.ts): the recent repos, ↵ opens the chat in one, i makes this
 *   folder a repository, Ctrl+C twice leaves. With no recent repo there is nothing to offer and the chat opens as
 *   before.
 * - a repository this machine has not set up (T02, components/repo-first-run.ts), once first run is done: no
 *   .relay/config.toml yet, and no "not now" for it on this machine. The screen says what Relay found, starts the
 *   snapshot (install, test, build once in a clean copy, in the background), asks before it writes .relay/config.toml
 *   (25 Nov 2026), then asks the GitHub question where there is one.
 *
 * Each returns the folder the chat should open in. Nothing here runs without a person at a terminal.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	addDetachedWorktree,
	commandSucceeded,
	defaultBaseBranch,
	detectProject,
	removeWorktree,
	resolveRepoIdentity,
	runCommand,
} from "@relay/supervisor";
import { probeDeclaredHarness, readDeclaredHarnesses } from "../core/meta/arms/declared.js";
import {
	type RepoFirstRunData,
	renderRepoFirstRun,
	repoFirstRunKey,
	type SnapshotStep,
	type SnapshotStepLabel,
	type SnapshotView,
} from "../modes/interactive/components/repo-first-run.js";
import { type ScreenAgent, screenAgent } from "../modes/interactive/components/repo-screen-parts.js";
import {
	AGENT_NAMES,
	type AgentName,
	defaultAgentsPorts,
	type OnboardingAgentsPorts,
	type PlanUsage,
} from "../modes/interactive/onboarding-agents.js";
import {
	DEFAULT_PREFS,
	RELAY_CONFIG_FILE,
	renderRelayConfig,
	writeRelayConfig,
} from "../modes/interactive/onboarding-prefs.js";
import {
	type ProofCommand,
	readMissingTool,
	readProofCommands,
	readTestOutput,
} from "../modes/interactive/onboarding-repo.js";
import { motionFromEnv } from "../modes/interactive/onboarding-stepper.js";
import { initTheme } from "../modes/interactive/theme/theme.js";
import { isHomeFolder } from "../utils/git.js";
import { openUrl } from "../utils/open-url.js";
import { stdinKeys, type TerminalKeys } from "./relay-sign-in-terminal.js";

/* ── drawing inline ─────────────────────────────────────────────────────── */

/**
 * Lines drawn under the command and redrawn in place: up to the first, cleared to the end, written again. Only what is
 * still on the screen can be redrawn: on a terminal shorter than the lines, the ones that scrolled off stay as they
 * were drawn, and the rest is redrawn under them.
 */
export class InlineScreen {
	private drawn = 0;
	private frozen = 0;
	constructor(
		private readonly write: (text: string) => void,
		/** The terminal's height. */
		private readonly rows: () => number = () => Number.POSITIVE_INFINITY,
	) {}

	draw(lines: readonly string[]): void {
		// The cursor's own row is the one under the last line.
		const room = Math.max(1, this.rows() - 1);
		const first = this.drawn === 0 && this.frozen === 0;
		const region = lines.slice(Math.min(this.frozen, lines.length));
		const up = first ? "\u001b[?25l" : this.drawn > 0 ? `\u001b[${this.drawn}A\r\u001b[J` : "\r\u001b[J";
		this.write(`${up}${region.join("\n")}\n`);
		const scrolled = Math.max(0, region.length - room);
		this.frozen += scrolled;
		this.drawn = region.length - scrolled;
	}

	/** Draws `lines` one last time (the screen without its bottom rows, say) and gives the cursor back. */
	end(lines: readonly string[]): void {
		this.draw(lines);
		this.write("\u001b[?25h");
	}
}

/** The lines above a screen's rule: what stays in the scrollback once it closes. */
export function withoutFoot(lines: readonly string[]): string[] {
	const kept = lines.slice(0, Math.max(0, lines.length - 2));
	while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
	return kept;
}

/* ── what both screens read ─────────────────────────────────────────────── */

export interface RepoScreenPorts {
	agents: OnboardingAgentsPorts;
	env: NodeJS.ProcessEnv;
	agentDir: string;
}

function noTerminal(): Promise<number | null> {
	return Promise.resolve(null);
}

export function defaultRepoScreenPorts(agentDir: string, env: NodeJS.ProcessEnv = process.env): RepoScreenPorts {
	return {
		agents: defaultAgentsPorts({ agentDir, env, runInTerminal: noTerminal, runOnTerminal: noTerminal }),
		env,
		agentDir,
	};
}

/** claude and codex as detection finds them, then the CLIs the person declared. */
export async function readScreenAgents(ports: RepoScreenPorts, withDeclared: boolean): Promise<ScreenAgent[]> {
	const own = await Promise.all(
		AGENT_NAMES.map(async (name) =>
			screenAgent(await ports.agents.detect(name).catch(() => ({ name, installed: false, signedIn: false }))),
		),
	);
	if (!withDeclared) return own;
	let declared: ScreenAgent[] = [];
	try {
		const { harnesses } = readDeclaredHarnesses({ agentDir: ports.agentDir });
		declared = await Promise.all(
			harnesses.map(async (harness) => {
				const probe = await probeDeclaredHarness(harness, ports.env).catch(() => ({
					installed: false,
					signedIn: false,
				}));
				return { name: harness.name, installed: probe.installed, signedIn: probe.signedIn, declared: true };
			}),
		);
	} catch {
		declared = [];
	}
	return [...own, ...declared];
}

export async function readUsage(ports: RepoScreenPorts): Promise<Array<PlanUsage | undefined>> {
	return Promise.all(AGENT_NAMES.map((name) => ports.agents.planUsage?.(name).catch(() => undefined)));
}

function git(cwd: string, args: string[]): string | undefined {
	try {
		return execFileSync("git", ["-C", cwd, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
			timeout: 5_000,
		}).trim();
	} catch {
		return undefined;
	}
}

/**
 * The repository `cwd` is in, or undefined outside one. The home folder is never one (`isHomeFolder`, 1 Nov 2026): a
 * home folder that is a git repository gets T01, as a plain home folder does, not "first run in <your name>".
 */
export function repoTop(cwd: string): string | undefined {
	const top = git(cwd, ["rev-parse", "--show-toplevel"]) || undefined;
	return top && !isHomeFolder(top) ? top : undefined;
}

function branchOf(path: string): string | undefined {
	const branch = git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
	return branch && branch !== "HEAD" ? branch : undefined;
}

/* ── T01 ─────────────────────────────────────────────────────────────────── */

/* ── T02 ─────────────────────────────────────────────────────────────────── */

const STEP_OF_KIND: Partial<Record<string, SnapshotStepLabel>> = { setup: "install", test: "test", build: "build" };

/**
 * The snapshot (T02's tests row): the repository's install, test and build, once each in that order, in a clean copy
 * at the default branch, never in the working tree. Stops at the first that fails; the rest stay queued. A step that
 * could not run because a tool is missing says which tool (spec §2 rule 8), and main is not called red for it.
 */
export async function runSnapshot(
	repo: string,
	onChange: (view: Omit<SnapshotView, "elapsedMs">) => void,
	signal: AbortSignal,
): Promise<{ green: boolean } | undefined> {
	const detection = await detectProject(repo);
	const chosen = new Map<SnapshotStepLabel, string>();
	for (const candidate of detection.candidates) {
		const label = STEP_OF_KIND[candidate.kind];
		if (label && !chosen.has(label)) chosen.set(label, candidate.command);
	}
	const order = (["install", "test", "build"] as const).filter((label) => chosen.has(label));
	if (order.length === 0) return undefined;
	const steps: SnapshotStep[] = order.map((label) => ({ label, state: "queued", command: chosen.get(label) }));
	let commit: string | undefined;
	const tell = (done?: { green: boolean }) =>
		onChange({ steps: steps.map((step) => ({ ...step })), ...(commit ? { commit } : {}), ...(done ? { done } : {}) });
	tell();
	const base = await defaultBaseBranch(repo).catch(() => "main");
	const scratch = mkdtempSync(join(tmpdir(), "relay-snapshot-"));
	const copy = join(scratch, "copy");
	try {
		await addDetachedWorktree(repo, copy, base);
		commit = git(copy, ["rev-parse", "--short=6", "HEAD"]);
		tell();
		let green = true;
		for (const [index, label] of order.entries()) {
			if (signal.aborted) return undefined;
			const command = chosen.get(label) as string;
			steps[index] = { label, command, state: "running" };
			tell();
			let output = "";
			const run = await runCommand(command, copy, {
				timeoutMs: 15 * 60_000,
				signal,
				env: { CI: "1", FORCE_COLOR: "0" },
				...(label === "test"
					? {
							onOutput: (chunk: string) => {
								output += chunk;
								const read = readTestOutput(output);
								if (read.passed !== undefined) {
									steps[index] = {
										label,
										command,
										state: "running",
										passed: read.passed,
										failed: read.failed ?? 0,
									};
									tell();
								}
							},
						}
					: {}),
			});
			const read = label === "test" ? readTestOutput(run.output) : undefined;
			const ok = commandSucceeded(run);
			const missing = ok ? undefined : readMissingTool(command, run);
			steps[index] = {
				label,
				command,
				state: ok ? "passed" : "failed",
				ms: run.durationMs,
				exitCode: run.exitCode,
				...(run.timedOut ? { timedOut: true } : {}),
				...(read?.passed !== undefined ? { passed: read.passed, failed: read.failed ?? 0 } : {}),
				...(missing ? { missing } : {}),
			};
			if (!ok) {
				green = false;
				break;
			}
		}
		tell({ green });
		return { green };
	} finally {
		await removeWorktree(repo, copy).catch(() => undefined);
		rmSync(scratch, { recursive: true, force: true });
	}
}

/**
 * The page that installs the Relay GitHub App on a repository, from RELAY_GITHUB_APP_URL (`{repo}` becomes
 * owner/name). Undefined until there is one: the app is not published yet, so no screen asks to install it.
 */
export function githubAppInstallUrl(env: NodeJS.ProcessEnv, github: string | undefined): string | undefined {
	const template = env.RELAY_GITHUB_APP_URL?.trim();
	if (!template || !github) return undefined;
	return template.replace("{repo}", github);
}

/* ── "not now", remembered on this machine ──────────────────────────────── */

/**
 * The repositories whose person said "not now" to saving .relay/config.toml, kept in the agent folder (never in the
 * repository), so the screen does not come back on every launch.
 */
export const NOT_NOW_FILE = "repo-config-not-now.json";

function repoKey(top: string): string {
	try {
		return realpathSync(top);
	} catch {
		return top;
	}
}

function readNotNow(agentDir: string): string[] {
	try {
		const parsed = JSON.parse(readFileSync(join(agentDir, NOT_NOW_FILE), "utf8")) as { repos?: unknown };
		return Array.isArray(parsed.repos) ? parsed.repos.filter((each): each is string => typeof each === "string") : [];
	} catch {
		return [];
	}
}

/** Whether the person said "not now" to saving this repository's config, on this machine. */
export function saidNotNow(agentDir: string, top: string): boolean {
	return readNotNow(agentDir).includes(repoKey(top));
}

/** Remembers "not now" for this repository, on this machine. A failure to remember only means the question returns. */
export function rememberNotNow(agentDir: string, top: string): void {
	const repos = readNotNow(agentDir);
	const key = repoKey(top);
	if (repos.includes(key)) return;
	try {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, NOT_NOW_FILE), `${JSON.stringify({ repos: [...repos, key] }, null, "\t")}\n`);
	} catch {
		// Asked again next time.
	}
}

/**
 * T02, for the repository at `top`. Asks before writing .relay/config.toml: y writes it, n and Esc write nothing and
 * are remembered on this machine. Resolves when the person goes on; the snapshot keeps running after.
 */
export async function runRepoFirstRun(options: {
	top: string;
	ports: RepoScreenPorts;
	write: (text: string) => void;
	keys: TerminalKeys;
	size: () => { columns: number; rows: number };
	open?: (url: string) => void;
}): Promise<"continue" | "quit"> {
	const { top, ports } = options;
	const [agents, proof, identity] = await Promise.all([
		readScreenAgents(ports, true),
		readProofCommands(top).catch((): { commands: ProofCommand[]; source?: string } => ({ commands: [] })),
		resolveRepoIdentity(top).catch(() => undefined),
	]);
	const repoName = basename(top);
	const installUrl = githubAppInstallUrl(ports.env, identity?.github);
	const data: RepoFirstRunData = {
		repoName,
		branch: branchOf(top) ?? "main",
		agents,
		proof: {
			commands: proof.commands.map((command) => command.command),
			...(proof.source ? { source: proof.source } : {}),
		},
		github: installUrl !== undefined,
		question: "save",
		// Neither claude nor codex is signed in: Relay's own agent works on Relay's models (24 Nov 2026).
		relayModels: !agents.some((agent) => agent.installed && agent.signedIn),
		keepsAwake: process.platform === "darwin",
	};
	const screen = new InlineScreen(options.write, () => options.size().rows);
	const started = Date.now();
	let closed = false;
	const render = () => renderRepoFirstRun(data, options.size().columns);
	const redraw = () => {
		if (!closed) screen.draw(render());
	};
	screen.draw(render());

	// The snapshot, in the background: it goes on once the chat opens, and stops when Relay does.
	const controller = new AbortController();
	process.once("exit", () => controller.abort());
	void runSnapshot(
		top,
		(view) => {
			data.snapshot = { ...view, elapsedMs: Date.now() - started };
			redraw();
		},
		controller.signal,
	)
		.then((result) => {
			// Nothing to run: the row stops saying it is checking.
			if (result === undefined && !data.snapshot) {
				data.snapshot = { steps: [], elapsedMs: Date.now() - started, done: { green: true } };
				redraw();
			}
		})
		.catch(() => undefined);

	const save = async () => {
		try {
			const written = await writeRelayConfig(
				top,
				renderRelayConfig({
					repoName,
					proof: data.proof.commands,
					knownFailures: [],
					prefs: { ...DEFAULT_PREFS, motion: motionFromEnv(ports.env) },
				}),
			);
			return written.written ? "saved" : "kept";
		} catch {
			return "failed";
		}
	};

	return new Promise((resolve) => {
		let busy = false;
		/** Keys pressed while the file is written, answered once it is. */
		const pending: string[] = [];
		const close = (end: "continue" | "quit") => {
			stop();
			closed = true;
			data.question = undefined;
			screen.end(render());
			resolve(end);
		};
		const onKey = (key: string): void => {
			if (closed || !data.question) return;
			if (busy) {
				pending.push(key);
				return;
			}
			const answer = repoFirstRunKey(key, data.question);
			if (!answer) return;
			if (answer === "quit") {
				close("quit");
				return;
			}
			if (data.question === "github") {
				if (answer === "install-app" && installUrl) (options.open ?? openUrl)(installUrl);
				close("continue");
				return;
			}
			if (answer === "save") {
				busy = true;
				void save().then((saved) => {
					busy = false;
					data.saved = saved;
					if (data.github) {
						data.question = "github";
						redraw();
						for (const next of pending.splice(0)) onKey(next);
					} else close("continue");
				});
				return;
			}
			rememberNotNow(ports.agentDir, top);
			data.saved = "not-now";
			// Esc skips the rest; n goes on to the GitHub question where there is one.
			if (data.github && key !== "\u001b") {
				data.question = "github";
				redraw();
			} else close("continue");
		};
		const stop = options.keys.listen(onKey);
	});
}

/* ── at startup ─────────────────────────────────────────────────────────── */

/**
 * Whether a repository still needs its first screen here: first run is done, it has no .relay/config.toml, and the
 * person has not said "not now" to it on this machine (`agentDir`).
 */
export function needsRepoFirstRun(top: string, firstRunSettled: boolean, agentDir?: string): boolean {
	if (!firstRunSettled || existsSync(join(top, RELAY_CONFIG_FILE))) return false;
	return !(agentDir && saidNotNow(agentDir, top));
}

/**
 * The screens `relay` typed alone shows before the chat. Returns the folder the chat opens in, or "exit".
 */
export async function openRepoScreens(options: {
	cwd: string;
	agentDir: string;
	firstRunSettled: boolean;
	/** The person's theme; the chat sets it again as it starts. */
	theme?: string;
}): Promise<string | "exit"> {
	if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return options.cwd;
	initTheme(options.theme);
	const ports = defaultRepoScreenPorts(options.agentDir);
	const write = (text: string) => process.stdout.write(text);
	const keys = stdinKeys();
	const size = () => ({ columns: process.stdout.columns || 80, rows: process.stdout.rows || 24 });
	// 9 Nov 2026 (founder): Relay opens where it was started, always: no picker, and no jump to the repo used last.
	const cwd = options.cwd;
	const top = repoTop(cwd);
	if (top && needsRepoFirstRun(top, options.firstRunSettled, options.agentDir)) {
		const end = await runRepoFirstRun({ top, ports, write, keys, size });
		if (end === "quit") return "exit";
	}
	return cwd;
}
