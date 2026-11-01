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
 *   .relay/config.toml yet. The screen writes it with first run's defaults, starts the snapshot (install, test, build
 *   once in a clean copy, in the background) and asks the GitHub question where there is one.
 *
 * Each returns the folder the chat should open in. Nothing here runs without a person at a terminal.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	addDetachedWorktree,
	defaultBaseBranch,
	detectProject,
	removeWorktree,
	resolveRepoIdentity,
	runCommand,
} from "@relay/supervisor";
import { VERSION } from "../config.js";
import { probeDeclaredHarness, readDeclaredHarnesses } from "../core/meta/arms/declared.js";
import {
	displayPath,
	type NotARepoData,
	notARepoKey,
	readRecentRepos,
	renderNotARepo,
} from "../modes/interactive/components/not-a-repo.js";
import {
	type RepoFirstRunData,
	renderRepoFirstRun,
	repoFirstRunKey,
	type SnapshotStep,
	type SnapshotStepLabel,
	type SnapshotView,
	spinnerAt,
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
import { type ProofCommand, readProofCommands, readTestOutput } from "../modes/interactive/onboarding-repo.js";
import { motionFromEnv } from "../modes/interactive/onboarding-stepper.js";
import { initTheme } from "../modes/interactive/theme/theme.js";
import { isHomeFolder } from "../utils/git.js";
import { openUrl } from "../utils/open-url.js";
import { supervisorHome } from "./queue-command.js";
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

export type NotARepoOutcome = { open: string } | { exit: true } | undefined;

/** T01: undefined when there is no recent repo to offer (the chat opens here, as before). */
export async function runNotARepo(options: {
	cwd: string;
	ports: RepoScreenPorts;
	write: (text: string) => void;
	keys: TerminalKeys;
	size: () => { columns: number; rows: number };
	home?: string;
}): Promise<NotARepoOutcome> {
	const repos = readRecentRepos(supervisorHome(), branchOf);
	if (repos.length === 0) return undefined;
	const [agents, usage] = await Promise.all([readScreenAgents(options.ports, false), readUsage(options.ports)]);
	const data: NotARepoData = {
		version: VERSION,
		where: displayPath(options.cwd, options.home),
		agents,
		repos,
		usage,
		...(options.home ? { home: options.home } : {}),
		...(isHomeFolder(options.cwd, options.home) ? { atHome: true } : {}),
	};
	const screen = new InlineScreen(options.write, () => options.size().rows);
	let state = { selected: 0, leaving: false };
	const render = () => {
		const { columns, rows } = options.size();
		return renderNotARepo(data, state, columns, rows);
	};
	screen.draw(render());
	return new Promise((resolve) => {
		const stop = options.keys.listen((key) => {
			const next = notARepoKey(state, key, repos, { atHome: data.atHome === true });
			state = next.state;
			if (!next.action) {
				screen.draw(render());
				return;
			}
			stop();
			// The list goes; the chat (or the shell) starts on a clean screen under the command.
			screen.end([]);
			if (next.action.kind === "exit") resolve({ exit: true });
			else if (next.action.kind === "open") resolve({ open: next.action.path });
			else {
				git(options.cwd, ["init", "-q"]);
				resolve({ open: options.cwd });
			}
		});
	});
}

/* ── T02 ─────────────────────────────────────────────────────────────────── */

const STEP_OF_KIND: Partial<Record<string, SnapshotStepLabel>> = { setup: "install", test: "test", build: "build" };

/**
 * The snapshot (T02 section 5): the repository's install, test and build, once each in that order, in a clean copy
 * at the default branch, never in the working tree. Stops at the first that fails; the rest stay queued.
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
	const steps: SnapshotStep[] = order.map((label) => ({ label, state: "queued" }));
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
			steps[index] = { label, state: "running" };
			tell();
			let output = "";
			const run = await runCommand(chosen.get(label) as string, copy, {
				timeoutMs: 15 * 60_000,
				signal,
				env: { CI: "1", FORCE_COLOR: "0" },
				...(label === "test"
					? {
							onOutput: (chunk: string) => {
								output += chunk;
								const read = readTestOutput(output);
								if (read.passed !== undefined) {
									steps[index] = { label, state: "running", passed: read.passed, failed: read.failed ?? 0 };
									tell();
								}
							},
						}
					: {}),
			});
			const read = label === "test" ? readTestOutput(run.output) : undefined;
			const ok = run.exitCode === 0 && !run.timedOut;
			steps[index] = {
				label,
				state: ok ? "passed" : "failed",
				ms: run.durationMs,
				exitCode: run.exitCode,
				...(read?.passed !== undefined ? { passed: read.passed, failed: read.failed ?? 0 } : {}),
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

/** T02, for the repository at `top`. Resolves when the person goes on; the snapshot keeps running after. */
export async function runRepoFirstRun(options: {
	top: string;
	ports: RepoScreenPorts;
	write: (text: string) => void;
	keys: TerminalKeys;
	size: () => { columns: number; rows: number };
	open?: (url: string) => void;
}): Promise<"continue" | "quit"> {
	const { top, ports } = options;
	const [agents, usage, proof, identity] = await Promise.all([
		readScreenAgents(ports, true),
		readUsage(ports),
		readProofCommands(top).catch((): { commands: ProofCommand[]; source?: string } => ({ commands: [] })),
		resolveRepoIdentity(top).catch(() => undefined),
	]);
	const repoName = basename(top);
	const written = await writeRelayConfig(
		top,
		renderRelayConfig({
			repoName,
			proof: proof.commands.map((command) => command.command),
			knownFailures: [],
			prefs: { ...DEFAULT_PREFS, motion: motionFromEnv(ports.env) },
		}),
	).catch(() => ({ written: false }));
	const installUrl = githubAppInstallUrl(ports.env, identity?.github);
	const motion = motionFromEnv(ports.env);
	const data: RepoFirstRunData = {
		version: VERSION,
		repoName,
		branch: branchOf(top) ?? "main",
		agents,
		proof: {
			commands: proof.commands.map((command) => command.command),
			...(proof.source ? { source: proof.source } : {}),
		},
		github: installUrl !== undefined,
		saved: written.written,
		usage,
	};
	const screen = new InlineScreen(options.write, () => options.size().rows);
	const started = Date.now();
	let closed = false;
	const render = () => {
		const { columns, rows } = options.size();
		const now = Date.now();
		if (data.snapshot && !data.snapshot.done) data.snapshot = { ...data.snapshot, elapsedMs: now - started };
		return renderRepoFirstRun(
			{ ...data, spinner: motion === "full" ? spinnerAt(now - started) : "●" },
			columns,
			rows,
		);
	};
	const redraw = () => {
		if (!closed) screen.draw(render());
	};
	screen.draw(render());

	// Each agent's quick check fills in its model.
	for (const [index, agent] of agents.entries()) {
		if (agent.declared || !agent.installed || !agent.signedIn) continue;
		void ports.agents
			.check(agent.name as AgentName)
			.then((check) => {
				if (check.ok && check.model) {
					data.agents = data.agents.map((each, at) => (at === index ? { ...each, model: check.model } : each));
					redraw();
				}
			})
			.catch(() => undefined);
	}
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
	).catch(() => undefined);
	const ticker = motion === "full" ? setInterval(redraw, 100) : undefined;

	return new Promise((resolve) => {
		const stop = options.keys.listen((key) => {
			const answer = repoFirstRunKey(key, data.github);
			if (!answer) return;
			stop();
			closed = true;
			if (ticker) clearInterval(ticker);
			if (answer === "install-app" && installUrl) (options.open ?? openUrl)(installUrl);
			const kept = withoutFoot(render());
			screen.end(kept);
			resolve(answer === "quit" ? "quit" : "continue");
		});
	});
}

/* ── at startup ─────────────────────────────────────────────────────────── */

/** Whether a repository still needs its first run here: first run is done and it has no .relay/config.toml. */
export function needsRepoFirstRun(top: string, firstRunSettled: boolean): boolean {
	return firstRunSettled && !existsSync(join(top, RELAY_CONFIG_FILE));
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
	let cwd = options.cwd;
	let top = repoTop(cwd);
	if (!top) {
		const outcome = await runNotARepo({ cwd, ports, write, keys, size });
		if (!outcome) return cwd;
		if ("exit" in outcome) return "exit";
		cwd = outcome.open;
		process.chdir(cwd);
		top = repoTop(cwd);
	}
	if (top && needsRepoFirstRun(top, options.firstRunSettled)) {
		const end = await runRepoFirstRun({ top, ports, write, keys, size });
		if (end === "quit") return "exit";
	}
	return cwd;
}
