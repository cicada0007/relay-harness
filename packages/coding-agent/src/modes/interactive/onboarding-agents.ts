/**
 * CONNECT YOUR AGENTS (O05, O06; 30 Oct 2026).
 *
 * First run's second stage looks for the claude and codex CLIs (on PATH, and Relay's own Claude runtime), and for each
 * says whether it is installed and signed in:
 *
 *     claude   ✓ installed 2.1.3   ✗ not signed in      → sign in with claude's own login
 *     codex    ✗ not installed                          → install it: npm i -g @openai/codex (asks first)
 *
 * Then, one agent at a time, what to do about one that is not ready: its plan (the vendor's own login, run in this
 * terminal: Relay hands the terminal over and only waits for it to finish, so it never sees the login), an API key
 * when one is in the environment, or skip. A missing agent is installed with npm first, after asking. When every agent
 * is settled, a quick check sends each one tiny prompt to read its model and how long it took, with its plan usage as
 * a % of the 5-hour window and the week (PlanUsage, from the plan meter, D-107: what this machine's Relay last read
 * of the plan, or Codex's own session files; when it knows nothing yet the % is left out rather than guessed).
 *
 * Every outside call goes through OnboardingAgentsPorts, so the whole step is tested with stand-in CLIs.
 *
 * Amended 18 Nov 2026 (D-119, zero setup): when Relay's models are offered to the signed-in account (or
 * `RELAY_MODELS=1`), they are already ready: one row says so, nothing is asked, installed or pasted, and claude and codex
 * stay optional ("add later: relay agents"). Enter goes on, and the first task runs on auto with no question about
 * models.
 *
 * Amended 20 Nov 2026 (no Node.js): Relay's native build needs neither Node.js nor npm, so a machine may have no npm at
 * all. npm is looked for before installing is offered: without it, a missing agent's plan row says it needs Node.js
 * (nodejs.org) and cannot be picked, nothing is attempted, and skipping is offered whatever else is connected. A failed
 * install never shows npm's or the shell's raw words when the cause is that npm is not there (`installFailureMessage`).
 *
 * Amended 20 Nov 2026 (no credits): Relay's models on for the account with a balance of $0 are neither ready nor
 * hidden. The step asks about claude and codex as it does without Relay's models, and says, beside them, that Relay's
 * models need no key and only credits: "Relay's models  ✗ no credits yet  → no key needed · add credits: relay topup".
 */

import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { APP_NAME } from "../../config.js";
import {
	ClaudePlanAuthError,
	describeSubscription,
	findClaudePlanExecutable,
	isClaudeAccountLogin,
	readClaudeAuthStatus,
	sourceOf,
} from "../../core/claude-plan/auth.js";
import type { ClaudeCodeSource } from "../../core/claude-plan/errors.js";
import { codexLoginExists } from "../../core/found-ai.js";
import { findOnPath } from "../../core/meta/router/harnesses.js";
import { latestCodexReading } from "../../core/plan-usage/codex.js";
import { planUsageFromEnv } from "../../core/plan-usage/readings.js";
import { PlanUsageStore } from "../../core/plan-usage/store.js";
import { type PlanReading, type PlanUsage, toPlanUsage } from "../../core/plan-usage/types.js";
import { cachedCredits } from "../../core/relay-credits/credits.js";
import {
	type RelayModelsReadiness,
	refreshRelayRoster,
	relayModelsReadiness,
	relayModelsState,
} from "../../core/relay-models/roster.js";

export type AgentName = "claude" | "codex";
export const AGENT_NAMES: readonly AgentName[] = ["claude", "codex"];

/** One plan's usage, as the plan meter says it (D-107): the % of the 5-hour window and of the week used. */
export type { PlanUsage };

export interface AgentStatus {
	name: AgentName;
	installed: boolean;
	version?: string;
	signedIn: boolean;
	/** The plan as people say it: "Claude Max", "ChatGPT". */
	plan?: string;
	/** claude only: signed in with something other than a Claude account (a key, a cloud login). */
	notAccount?: boolean;
	/**
	 * claude only: Claude Code refused to run because it is older than Anthropic's minimum. The one fix in words ("Your
	 * Claude Code needs an update: run `claude update`."); whether it is signed in is then unknown, never "signed out".
	 */
	updateRequired?: string;
	/** With updateRequired: the command that updates it ("claude update", or "relay update" for Relay's own Claude). */
	updateCommand?: string;
}

export interface AgentCheck {
	ok: boolean;
	/** "opus-5.5", "gpt-6.1-sol". */
	model?: string;
	ms: number;
	error?: string;
}

export interface OnboardingAgentsPorts {
	detect(name: AgentName): Promise<AgentStatus>;
	/** `npm i -g <package>`: whether it worked, how long it took, and npm's last lines when it did not. */
	install(name: AgentName): Promise<{ ok: boolean; ms: number; tail?: string }>;
	/** The vendor's own login, in this terminal. Resolves when it ends, however it ended. */
	login(name: AgentName): Promise<void>;
	/** One tiny prompt, to read the model and the time it took. */
	check(name: AgentName): Promise<AgentCheck>;
	/** The plan's usage, when the meter knows it. */
	planUsage?(name: AgentName): Promise<PlanUsage | undefined>;
	/** The API key variable set for this agent ("ANTHROPIC_API_KEY"), when one is. Never its value. */
	envKey(name: AgentName): string | undefined;
	/**
	 * D-119: whether Relay's models are ready for this account: then nothing else needs connecting. "needs-credits": on
	 * for the account, but the balance is $0 (20 Nov 2026). A boolean is read as "ready" or "off".
	 */
	relayModels?(): Promise<boolean | RelayModelsReadiness>;
	/** Whether npm can be run here, to install a missing agent. Absent: assumed to be there. */
	npmFound?(): Promise<boolean>;
}

/** The npm package each agent installs from. */
export const AGENT_PACKAGES: Record<AgentName, string> = {
	claude: "@anthropic-ai/claude-code",
	codex: "@openai/codex",
};

/** What each vendor calls its plan, for the sign-in choice. */
const PLAN_WORDS: Record<AgentName, { plan: string; examples: string; key: string }> = {
	claude: { plan: "Your Claude plan", examples: "Pro/Max", key: "ANTHROPIC_API_KEY" },
	codex: { plan: "Your ChatGPT plan", examples: "Plus/Pro", key: "OPENAI_API_KEY" },
};

/** Where one agent is in this step. */
export type AgentPhase =
	| { kind: "looking" }
	| { kind: "ready"; via: "plan" | "api-key"; note?: string }
	| { kind: "ask" }
	| { kind: "confirm-install" }
	| { kind: "installing" }
	| { kind: "installed"; ms: number }
	| { kind: "signing-in" }
	| { kind: "failed"; message: string }
	| { kind: "skipped" }
	/** D-119: not connected and not asked about, since Relay's models are ready: it can be added later. */
	| { kind: "optional" };

export interface AgentRow {
	status?: AgentStatus;
	phase: AgentPhase;
	/** The sign-in choice picked, kept so the screen can say it after. */
	picked?: string;
	installed?: { ms: number };
	check?: AgentCheck & { usage?: PlanUsage };
}

export type AgentsStage = "looking" | "asking" | "checking" | "done";

export interface AgentsState {
	stage: AgentsStage;
	rows: Record<AgentName, AgentRow>;
	/** The agent the question is about, while asking. */
	current?: AgentName;
	selected: number;
	/** D-119: Relay's models are ready for this account, so tasks run with nothing else connected. */
	relayReady?: boolean;
	/** npm is not on this machine, so a missing agent cannot be installed here (20 Nov 2026). */
	npmMissing?: boolean;
	/** Relay's models are on for this account but there are no credits yet: offered, with `relay topup` (20 Nov 2026). */
	relayNeedsCredits?: boolean;
}

export interface AgentChoice {
	id: "plan" | "api-key" | "skip" | "retry";
	label: string;
	detail: string;
	disabled?: boolean;
}

/**
 * The choices for an agent that is not ready (O05). "Skip <agent> for now" only once another agent is connected, as
 * drawn (claude's question has two rows, codex's three after claude signed in): it says Relay still works with one.
 * The keys row's `s skip` skips either way.
 */
export function agentChoices(
	name: AgentName,
	row: AgentRow,
	envKey: string | undefined,
	otherReady = true,
	machine: { npmMissing?: boolean; relayReady?: boolean; relayNeedsCredits?: boolean } = {},
): AgentChoice[] {
	const words = PLAN_WORDS[name];
	const installed = row.status?.installed === true;
	// No npm here: installing is not offered, so the plan row says what it needs and cannot be picked.
	const cannotInstall = !installed && machine.npmMissing === true;
	const choices: AgentChoice[] = [
		{
			id: "plan",
			label: `${words.plan} (${words.examples})`,
			detail: installed
				? `runs ${name}'s own sign-in in this terminal · it's ${name === "claude" ? "Anthropic" : "OpenAI"}'s page; Relay never sees it`
				: cannotInstall
					? `needs Node.js to install ${name} · npm isn't on this machine · get it from nodejs.org, then ${APP_NAME} agents add ${name}`
					: `installs ${name} first (npm i -g ${AGENT_PACKAGES[name]}, asks first), then runs ${name}'s own login`,
			...(cannotInstall ? { disabled: true } : {}),
		},
		{
			id: "api-key",
			label: "API key",
			detail: envKey
				? `${envKey} found in your environment · uses API billing, not your plan`
				: `${words.key} not found in your environment · set it, then pick this`,
			...(envKey && installed ? {} : { disabled: true }),
		},
	];
	if (cannotInstall) {
		// Skipping is the way on here, whatever else is connected.
		choices.push({
			id: "skip",
			label: `Skip ${name} for now`,
			detail: machine.relayReady
				? `Relay's own models need no agent · add ${name} later: ${APP_NAME} agents add ${name}`
				: machine.relayNeedsCredits
					? `Relay's own models need no agent, only credits: ${APP_NAME} topup`
					: `add it later, once Node.js is installed: ${APP_NAME} agents add ${name}`,
		});
	} else if (otherReady) {
		choices.push({
			id: "skip",
			label: `Skip ${name} for now`,
			detail: `Relay still works with one agent · add it later: ${APP_NAME} agents`,
		});
	}
	return choices;
}

/** The words for a missing agent npm cannot install because npm is not on this machine. */
export function needsNodeMessage(name: AgentName): string {
	return `${name} needs Node.js to install, and npm isn't on this machine · get Node.js from nodejs.org, then ${APP_NAME} agents add ${name}`;
}

/** Whether what a failed install said means npm itself could not be found (Node's ENOENT, Bun's or a shell's words). */
export function npmNotFound(said: string | undefined): boolean {
	if (!said) return false;
	return /ENOENT|Executable not found|command not found|not found in \$PATH|No such file or directory/iu.test(said);
}

/**
 * What a failed install says: "needs Node.js" when npm itself was not there, never the raw "Executable not found"; else
 * npm's last line and the command to run by hand.
 */
export function installFailureMessage(name: AgentName, tail: string | undefined): string {
	if (npmNotFound(tail)) return needsNodeMessage(name);
	return `npm couldn't install ${name}${tail ? `: ${lastLine(tail)}` : ""} · install it yourself: npm i -g ${AGENT_PACKAGES[name]}`;
}

/** "✓ installed 2.1.3   ✗ not signed in      → sign in with claude's own login": one agent's detected row (O05). */
export function formatDetectedRow(
	name: AgentName,
	status: AgentStatus,
	npmMissing = false,
): { cells: string[]; next: string } {
	const installed = status.installed ? `✓ installed ${status.version ?? ""}`.trimEnd() : "✗ not installed";
	const signed = !status.installed
		? ""
		: status.signedIn && !status.notAccount
			? `✓ signed in${status.plan ? ` · ${status.plan}` : ""}`
			: status.updateRequired
				? "✗ needs an update"
				: status.notAccount
					? "✗ not a plan login"
					: "✗ not signed in";
	const next = !status.installed
		? npmMissing
			? "→ needs Node.js first (nodejs.org)"
			: `→ install it: npm i -g ${AGENT_PACKAGES[name]} (asks first)`
		: status.signedIn && !status.notAccount
			? "→ ready"
			: status.updateRequired
				? `→ run ${status.updateCommand ?? `${name} update`}`
				: `→ sign in with ${name}'s own login`;
	return { cells: [name.padEnd(8), installed, signed], next };
}

/** The quick check's line (O06): "✓ claude · opus-5.5 · Claude Max · 5h 12% · wk 30% · answered in 1.2s". */
export function formatCheckLine(name: AgentName, row: AgentRow): string {
	const check = row.check;
	if (!check) return `${name} · not checked`;
	if (!check.ok) return `✗ ${name} · the check didn't answer${check.error ? `: ${check.error}` : ""}`;
	const parts = [`✓ ${name.padEnd(6)}`];
	if (check.model) parts.push(check.model);
	if (row.status?.plan) parts.push(row.status.plan);
	const usage = [
		check.usage?.fiveHourPct === undefined ? undefined : `5h ${Math.round(check.usage.fiveHourPct)}%`,
		check.usage?.weekPct === undefined ? undefined : `wk ${Math.round(check.usage.weekPct)}%`,
	].filter((part) => part !== undefined);
	if (usage.length > 0) parts.push(usage.join(" · "));
	parts.push(`answered in ${(check.ms / 1000).toFixed(1)}s`);
	return parts.join(" · ");
}

/** "opus-5.5" for "claude-opus-5-5", "sonnet-5.5" for "claude-sonnet-5-5-20261001"; other names as they are. */
export function shortModelName(model: string): string {
	const trimmed = model
		.trim()
		.replace(/^claude-/u, "")
		.replace(/-\d{8}$/u, "");
	return trimmed.replace(/-(\d+)-(\d+)$/u, "-$1.$2");
}

/** The agents that ended connected: ready by plan or key. */
export function connectedAgents(state: AgentsState): AgentName[] {
	return AGENT_NAMES.filter((name) => state.rows[name].phase.kind === "ready");
}

/* ── the flow ───────────────────────────────────────────────────────────── */

export interface AgentsFlowEvents {
	onChange(): void;
	/** Every agent is settled and checked; Enter on the summary calls onContinue. */
	onDone?(state: AgentsState): void;
}

/**
 * The step's state machine. `start` detects both agents; each one that is not ready is asked about in turn; `choose`,
 * `confirmInstall` and `skipCurrent` answer the question; then every connected agent is checked once.
 */
export class OnboardingAgentsFlow {
	readonly state: AgentsState = {
		stage: "looking",
		rows: { claude: { phase: { kind: "looking" } }, codex: { phase: { kind: "looking" } } },
		selected: 0,
	};
	private busy = false;
	private disposed = false;

	constructor(
		private readonly ports: OnboardingAgentsPorts,
		private readonly events: AgentsFlowEvents,
	) {}

	dispose(): void {
		this.disposed = true;
	}

	async start(): Promise<void> {
		const [statuses, relayAnswer, npmFound] = await Promise.all([
			Promise.all(
				AGENT_NAMES.map((name) =>
					this.ports.detect(name).catch((): AgentStatus => ({ name, installed: false, signedIn: false })),
				),
			),
			this.ports.relayModels
				? this.ports.relayModels().catch((): RelayModelsReadiness => "off")
				: Promise.resolve<RelayModelsReadiness>("off"),
			this.ports.npmFound ? this.ports.npmFound().catch(() => true) : Promise.resolve(true),
		]);
		if (this.disposed) return;
		const relay: RelayModelsReadiness =
			relayAnswer === true ? "ready" : relayAnswer === false ? "off" : (relayAnswer ?? "off");
		const relayReady = relay === "ready";
		if (relayReady) this.state.relayReady = true;
		if (relay === "needs-credits") this.state.relayNeedsCredits = true;
		if (!npmFound) this.state.npmMissing = true;
		for (const status of statuses) {
			const row = this.state.rows[status.name];
			row.status = status;
			// D-119: with Relay's models ready, an agent that is not ready is an optional extra, never a question.
			row.phase =
				status.installed && status.signedIn && !status.notAccount
					? { kind: "ready", via: "plan" }
					: status.updateRequired
						? // Too old to run: a sign-in would not help, so none is offered; the row says the update.
							{ kind: "failed", message: status.updateRequired }
						: relayReady
							? { kind: "optional" }
							: { kind: "ask" };
		}
		this.next();
	}

	/** The choices for the agent being asked about. */
	choices(): AgentChoice[] {
		const current = this.state.current;
		if (!current) return [];
		const row = this.state.rows[current];
		const otherReady =
			this.state.relayReady === true ||
			AGENT_NAMES.some((name) => name !== current && this.state.rows[name].phase.kind === "ready");
		const choices = agentChoices(current, row, this.ports.envKey(current), otherReady, {
			npmMissing: this.state.npmMissing === true,
			relayReady: this.state.relayReady === true,
			relayNeedsCredits: this.state.relayNeedsCredits === true,
		});
		// Trying again is offered only where it could go differently: never for an install there is no npm for.
		const cannotInstall = this.state.npmMissing === true && row.status?.installed !== true;
		if (row.phase.kind === "failed" && !cannotInstall)
			return [{ id: "retry", label: "Try again", detail: row.phase.message }, ...choices.slice(1)];
		return choices;
	}

	move(delta: number): void {
		const choices = this.choices();
		if (choices.length === 0) return;
		this.state.selected = Math.max(0, Math.min(choices.length - 1, this.state.selected + delta));
		this.events.onChange();
	}

	/** Picks the selected choice, or the numbered one. */
	async choose(index = this.state.selected): Promise<void> {
		const current = this.state.current;
		if (!current || this.busy) return;
		const row = this.state.rows[current];
		if (row.phase.kind === "confirm-install") return;
		const choice = this.choices()[index];
		if (!choice || choice.disabled) return;
		row.picked = choice.label;
		if (choice.id === "skip") {
			this.skipCurrent();
			return;
		}
		if (choice.id === "api-key") {
			row.phase = { kind: "ready", via: "api-key", note: `${this.ports.envKey(current)} · API billing` };
			this.next();
			return;
		}
		if (!row.status?.installed) {
			if (this.state.npmMissing) {
				// Never attempted: there is no npm to run.
				row.phase = { kind: "failed", message: needsNodeMessage(current) };
				this.state.selected = this.firstEnabled();
				this.events.onChange();
				return;
			}
			row.phase = { kind: "confirm-install" };
			this.events.onChange();
			return;
		}
		await this.signIn(current);
	}

	/** "Install codex with npm i -g @openai/codex?" answered. */
	async confirmInstall(yes: boolean): Promise<void> {
		const current = this.state.current;
		if (!current || this.busy) return;
		const row = this.state.rows[current];
		if (row.phase.kind !== "confirm-install") return;
		if (yes && this.state.npmMissing) {
			row.phase = { kind: "failed", message: needsNodeMessage(current) };
			this.state.selected = this.firstEnabled();
			this.events.onChange();
			return;
		}
		if (!yes) {
			row.phase = { kind: "ask" };
			this.events.onChange();
			return;
		}
		this.busy = true;
		row.phase = { kind: "installing" };
		this.events.onChange();
		const result = await this.ports.install(current).catch((error: unknown) => ({
			ok: false,
			ms: 0,
			tail: error instanceof Error ? error.message : String(error),
		}));
		this.busy = false;
		if (this.disposed) return;
		if (!result.ok) {
			// npm itself was not there after all: say so, and offer nothing that would try it again.
			if (npmNotFound(result.tail)) this.state.npmMissing = true;
			row.phase = { kind: "failed", message: installFailureMessage(current, result.tail) };
			this.state.selected = this.firstEnabled();
			this.events.onChange();
			return;
		}
		row.installed = { ms: result.ms };
		row.status = await this.ports.detect(current).catch(() => ({ ...(row.status as AgentStatus), installed: true }));
		if (row.status.signedIn && !row.status.notAccount) {
			row.phase = { kind: "ready", via: "plan" };
			this.next();
			return;
		}
		await this.signIn(current);
	}

	skipCurrent(): void {
		const current = this.state.current;
		if (!current || this.busy) return;
		this.state.rows[current].phase = { kind: "skipped" };
		this.next();
	}

	private async signIn(name: AgentName): Promise<void> {
		const row = this.state.rows[name];
		this.busy = true;
		row.phase = { kind: "signing-in" };
		this.events.onChange();
		try {
			await this.ports.login(name);
		} catch {
			// What the login said is on the terminal; whether it worked is read next.
		}
		const status = await this.ports.detect(name).catch(() => row.status);
		this.busy = false;
		if (this.disposed) return;
		if (status) row.status = status;
		if (status?.signedIn && !status.notAccount) {
			row.phase = { kind: "ready", via: "plan" };
			this.next();
			return;
		}
		row.phase = {
			kind: "failed",
			message: status?.notAccount
				? `${name} is signed in with a key or a cloud login, not your plan`
				: `${name}'s sign-in didn't finish`,
		};
		this.state.selected = 0;
		this.events.onChange();
	}

	/** The first choice that can be picked, so Enter never lands on one that cannot. */
	private firstEnabled(): number {
		return Math.max(
			0,
			this.choices().findIndex((choice) => !choice.disabled),
		);
	}

	/** The next agent to ask about, or the check when there is none. */
	private next(): void {
		const waiting = AGENT_NAMES.find((name) => this.state.rows[name].phase.kind === "ask");
		if (waiting) {
			this.state.stage = "asking";
			this.state.current = waiting;
			this.state.selected = this.firstEnabled();
			this.events.onChange();
			return;
		}
		this.state.current = undefined;
		void this.check();
	}

	private async check(): Promise<void> {
		this.state.stage = "checking";
		this.events.onChange();
		const ready = connectedAgents(this.state);
		await Promise.all(
			ready.map(async (name) => {
				const [check, usage] = await Promise.all([
					this.ports.check(name).catch(
						(error: unknown): AgentCheck => ({
							ok: false,
							ms: 0,
							error: error instanceof Error ? error.message : String(error),
						}),
					),
					this.ports.planUsage?.(name).catch(() => undefined),
				]);
				this.state.rows[name].check = { ...check, ...(usage ? { usage } : {}) };
				if (!this.disposed) this.events.onChange();
			}),
		);
		if (this.disposed) return;
		this.state.stage = "done";
		this.events.onChange();
		this.events.onDone?.(this.state);
	}
}

function lastLine(text: string): string {
	return (
		text
			.trim()
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.at(-1) ?? text.trim()
	);
}

/* ── the real ports ─────────────────────────────────────────────────────── */

interface RunResult {
	code: number | null;
	stdout: string;
	stderr: string;
	ms: number;
}

/** Runs a program with no terminal, a timeout, and its output kept. Never throws. */
export function runQuietly(
	file: string,
	args: readonly string[],
	options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<RunResult> {
	const started = Date.now();
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(file, [...args], {
				cwd: options.cwd,
				env: options.env ?? process.env,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			resolve({ code: null, stdout, stderr: error instanceof Error ? error.message : String(error), ms: 0 });
			return;
		}
		const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout = (stdout + chunk.toString("utf8")).slice(-64_000);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-16_000);
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			resolve({ code: null, stdout, stderr: `${stderr}${error.message}`, ms: Date.now() - started });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr, ms: Date.now() - started });
		});
	});
}

/** The model a check's output names: claude's JSON `modelUsage` keys, else the first `"model": "…"` anywhere. */
export function modelFromCheckOutput(output: string): string | undefined {
	for (const line of output.split("\n")) {
		const text = line.trim();
		if (!text.startsWith("{")) continue;
		try {
			const parsed = JSON.parse(text) as { modelUsage?: Record<string, unknown> };
			const first = parsed.modelUsage ? Object.keys(parsed.modelUsage)[0] : undefined;
			if (first) return shortModelName(first);
		} catch {
			// Not one JSON object on this line.
		}
	}
	const match = /"model"\s*:\s*"([^"]+)"/u.exec(output);
	return match?.[1] ? shortModelName(match[1]) : undefined;
}

export interface DefaultAgentsPortsOptions {
	env?: NodeJS.ProcessEnv;
	agentDir: string;
	/** The npm to run (settings' npmCommand), as argv. */
	npmCommand?: string[];
	/** Hands the terminal to a program and gives it back (interactive-mode's runWithTerminalHandedOver). */
	runInTerminal: (run: () => Promise<number | null>) => Promise<number | null>;
	/** Runs a program on the real terminal; resolves its exit code. */
	runOnTerminal: (file: string, args: string[]) => Promise<number | null>;
}

/** The binary for an agent: the person's own on PATH; for claude, else the runtime Relay installed. */
async function agentBinary(
	name: AgentName,
	options: DefaultAgentsPortsOptions,
): Promise<{ path: string; source: ClaudeCodeSource } | undefined> {
	const env = options.env ?? process.env;
	const own = findOnPath(name, env);
	if (own || name === "codex") return own ? { path: own, source: "own" } : undefined;
	const found = await findClaudePlanExecutable({ env, agentDir: options.agentDir }).catch(() => undefined);
	return found ? { path: found.executable.path, source: sourceOf(found.executable) } : undefined;
}

/** The stand-in's plan usage (RELAY_PLAN_USAGE_FAKE): one source with the status line (`core/plan-usage/readings.ts`). */
export { planUsageFromEnv };

/**
 * What the plan meter knows of an agent's plan (D-107): the latest reading any Relay process on this machine kept in
 * `<agent dir>/plan-usage.json`, or for Codex the newest one in its own session files. Undefined when neither says a %.
 */
async function meterUsage(name: AgentName, agentDir: string, env: NodeJS.ProcessEnv): Promise<PlanUsage | undefined> {
	let reading: PlanReading | undefined;
	try {
		reading = new PlanUsageStore(agentDir).latest(name);
	} catch {
		reading = undefined;
	}
	if (!reading && name === "codex") reading = await latestCodexReading(env).catch(() => undefined);
	if (!reading || (reading.fiveHourPct === undefined && reading.weekPct === undefined)) return undefined;
	return toPlanUsage(reading);
}

/** Whether the npm to run (a name looked for on PATH, or a path) is there to be run. */
export function npmOnMachine(npm: string, env: NodeJS.ProcessEnv): boolean {
	if (isAbsolute(npm) || npm.includes("/")) {
		try {
			accessSync(npm, constants.X_OK);
			return true;
		} catch {
			return false;
		}
	}
	return findOnPath(npm, env) !== undefined;
}

/** The ports first run uses: the real CLIs, their own logins on this terminal, npm for installing. */
export function defaultAgentsPorts(options: DefaultAgentsPortsOptions): OnboardingAgentsPorts {
	const env = options.env ?? process.env;
	return {
		async relayModels() {
			// D-119: the account was signed in a moment ago: ask Relay's model service now, then read what it said.
			await refreshRelayRoster({ agentDir: options.agentDir, env, refresh: true }).catch(() => undefined);
			const state = relayModelsState({ agentDir: options.agentDir, env });
			// "no-answer" when the service did not answer: never the same as Relay's models being off (25 Nov 2026).
			if (!state.on) return relayModelsReadiness(state);
			// The roster carries the balance (20 Nov 2026: `balance_cents`); a site that leaves it out is read from the
			// credits this machine last kept, with no second request.
			if (state.balance !== undefined) return relayModelsReadiness(state);
			return relayModelsReadiness(state, cachedCredits(options.agentDir)?.credits.balance);
		},
		async detect(name) {
			const found = await agentBinary(name, options);
			if (!found) return { name, installed: false, signedIn: false };
			const binary = found.path;
			const versionRun = await runQuietly(binary, ["--version"], { env, timeoutMs: 10_000 });
			const version = /\d+\.\d+(?:\.\d+)?/u.exec(versionRun.stdout)?.[0];
			if (name === "claude") {
				let updateRequired: string | undefined;
				const status = await readClaudeAuthStatus(binary, {
					env,
					agentDir: options.agentDir,
					source: found.source,
				}).catch((error: unknown) => {
					// Too old to run says nothing about the sign-in: the row says "needs an update", never "not signed in".
					if (error instanceof ClaudePlanAuthError && error.code === "update_required")
						updateRequired = error.message;
					return undefined;
				});
				if (updateRequired) {
					return {
						name,
						installed: true,
						...(version ? { version } : {}),
						signedIn: false,
						updateRequired,
						updateCommand: found.source === "own" ? "claude update" : `${APP_NAME} update`,
					};
				}
				const plan = describeSubscription(status?.subscriptionType);
				return {
					name,
					installed: true,
					...(version ? { version } : {}),
					signedIn: status?.loggedIn === true,
					...(status?.loggedIn && !isClaudeAccountLogin(status) ? { notAccount: true } : {}),
					...(plan ? { plan: `Claude ${plan}` } : {}),
				};
			}
			const loginRun = await runQuietly(binary, ["login", "status"], { env, timeoutMs: 10_000 });
			const said = `${loginRun.stdout}\n${loginRun.stderr}`;
			const signedIn = loginRun.code === 0 ? !/not logged in/iu.test(said) : codexLoginExists(env);
			return {
				name,
				installed: true,
				...(version ? { version } : {}),
				signedIn,
				...(signedIn && /api key/iu.test(said) ? { notAccount: true } : {}),
				...(signedIn && !/api key/iu.test(said) ? { plan: "ChatGPT" } : {}),
			};
		},
		async npmFound() {
			const [npm] = options.npmCommand?.length ? options.npmCommand : ["npm"];
			return npmOnMachine(npm as string, env);
		},
		async install(name) {
			const [npm, ...npmArgs] = options.npmCommand?.length ? options.npmCommand : ["npm"];
			const run = await runQuietly(
				npm as string,
				[...npmArgs, "install", "-g", AGENT_PACKAGES[name], "--no-fund", "--no-audit"],
				{
					env,
					timeoutMs: 5 * 60_000,
				},
			);
			return { ok: run.code === 0, ms: run.ms, ...(run.code === 0 ? {} : { tail: `${run.stdout}\n${run.stderr}` }) };
		},
		async login(name) {
			const binary = (await agentBinary(name, options))?.path;
			if (!binary) throw new Error(`${name} is not installed`);
			await options.runInTerminal(() =>
				options.runOnTerminal(binary, name === "claude" ? ["auth", "login", "--claudeai"] : ["login"]),
			);
		},
		async check(name) {
			const binary = (await agentBinary(name, options))?.path;
			if (!binary) return { ok: false, ms: 0, error: "not installed" };
			// Outside any repository, so the check reads nothing of the person's.
			const cwd = mkdtempSync(join(tmpdir(), "relay-check-"));
			try {
				const prompt = "Reply with the single word: ok";
				const run =
					name === "claude"
						? await runQuietly(binary, ["-p", prompt, "--output-format", "json", "--max-turns", "1"], {
								cwd,
								env,
								timeoutMs: 60_000,
							})
						: await runQuietly(
								binary,
								["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", prompt],
								{ cwd, env, timeoutMs: 60_000 },
							);
				const model = modelFromCheckOutput(run.stdout);
				return run.code === 0
					? { ok: true, ms: run.ms, ...(model ? { model } : {}) }
					: { ok: false, ms: run.ms, error: lastLine(run.stderr || run.stdout || `exit ${run.code}`) };
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		},
		async planUsage(name) {
			return planUsageFromEnv(name, env) ?? (await meterUsage(name, options.agentDir, env));
		},
		envKey(name) {
			const key = PLAN_WORDS[name].key;
			return env[key]?.trim() ? key : undefined;
		},
	};
}
