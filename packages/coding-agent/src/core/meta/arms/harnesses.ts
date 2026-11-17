/**
 * CLAUDE CODE AND CODEX AS ARMS (D-98): how each is started for an unattended run in an arm's own worktree, how its
 * output is read into steps and a cost, and how Relay asks the person's install whether they are signed in. Both run on
 * the person's own install and login; Relay never ships, signs in to or updates either.
 *
 * - **Claude Code**: `claude -p <prompt> --output-format stream-json --verbose`, with `--permission-mode acceptEdits`
 *   and `--allowedTools Bash`: edits inside the worktree are accepted and commands run without asking, and anything
 *   else that would ask (a write outside the worktree, a web fetch) is refused, since nobody is there to answer.
 *   `--max-budget-usd` holds it to the arm's budget, and `--no-session-persistence` leaves no session behind. Its cost
 *   is what its own stream says: each message's usage at Relay's prices as it comes, then its result's total.
 * - **Codex**: `codex exec --json --cd <worktree> --sandbox workspace-write --ephemeral <prompt>`, with network access
 *   for the workspace off unless the person turned it on (amended 30 Oct 2026, E8), read from the installed version's `exec --help` (0.146). Its cost
 *   is its tokens at Relay's price for its model (the arm's, else the one in the person's `~/.codex/config.toml`).
 *   Codex says its tokens only when a turn ends: the events 0.146's `exec --json` writes are `thread.started`,
 *   `turn.started`, `turn.completed` (the only one with `usage`), `turn.failed`, `item.started`, `item.updated`,
 *   `item.completed` and `error`, as read from the installed binary's own names for them. So on this machine a turn
 *   is stopped on time instead (amended 25 Oct 2026): after as long as its budget lasts at `CODEX_MINUTE`'s tokens a
 *   minute at its model's price, and its cost is then counted as that budget.
 *
 * Amended 30 Oct 2026 (D-107, the founder's decision 4): on a Claude or ChatGPT plan a task's budget is a share of the
 * plan, not dollars. `billing` asks the install how it pays; an arm on a plan gets no `--max-budget-usd` (its budget is
 * passed as unbounded) and Codex then runs without `--ephemeral` (`HarnessRun.keepSession`), so the session file it
 * writes says the plan's windows (`core/plan-usage/codex.ts`). With an API key both run exactly as before.
 *
 * Amended 30 Oct 2026 (E8, `sandbox.ts`): Claude Code also gets `--disallowedTools WebFetch WebSearch` and
 * `--settings` with its own sandbox on (its commands write only in its copy, reach no domain, may listen on their own
 * port) and the person's credential files and any `.env` refused to read; Codex's
 * `sandbox_workspace_write.network_access` is `false` and its web search tool off (`web_search="disabled"`) unless the
 * person's `meta.armNetwork` says otherwise (`HarnessRun.network`).
 *
 * Amended 30 Oct 2026 (E7, D-108): each stream also reads a question for the person out of the harness's output: a
 * permission Claude Code was refused, or an approval Codex asked for (`HarnessStream.question`, `questions.ts`).
 *
 * In E2B (`cli-arm.ts`), each is installed from npm at the version installed here and runs behind the model proxy with
 * a stand-in key; the sandbox is the run's isolation, so there it asks for no permission (`bypassPermissions`, and
 * `--dangerously-bypass-approvals-and-sandbox` with a model provider of Relay's for Codex).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Billing } from "../../plan-usage/budget.js";
import type { PlanProvider } from "../../plan-usage/types.js";
import type { ArmSpec, ArmStep, HarnessId } from "../types.js";
import { runCliOnce } from "./cli-process.js";
import { PROXY_ADDRESS, PROXY_PLACEHOLDER_KEY, type ProxyUpstream } from "./model-proxy.js";
import { anthropicUsage, openaiUsage, type PricedProvider, type TokenUsage, usageCostUsd } from "./pricing.js";
import { type ArmQuestion, ClaudeQuestionReader, codexApprovalQuestion } from "./questions.js";
import { CLAUDE_DENIED_TOOLS, claudeSandboxSettings } from "./sandbox.js";
import { ClaudeStepReader, codexStep, isRecord, parseJsonLine } from "./steps.js";

/** What an arm learns from a harness's output, line by line. */
export interface HarnessStream {
	add(line: string): void;
	readonly steps: ArmStep[];
	/** What its model calls cost so far, in US dollars. */
	readonly costUsd: number;
	/** The harness said it stopped at its own budget. */
	readonly atBudget: boolean;
	/** The harness said it failed, in its words. */
	readonly failure: string | undefined;
	/** The harness said it was done (its result, or the end of its turn). */
	readonly ended: boolean;
	/** Added 29 Oct 2026. The model it ran on, `provider/id`, as its output names it; undefined when it names none. */
	readonly model?: string | undefined;
	/** Added 29 Oct 2026. The turns it took, as its output says them; undefined when it does not. */
	readonly turns?: number | undefined;
	/**
	 * Added 30 Oct 2026 (E7, D-108). A question its output asked the person: a permission Claude Code was refused, or an
	 * approval Codex asked for (`questions.ts`). The arm is stopped there and the question parked.
	 */
	readonly question?: ArmQuestion | undefined;
}

export interface HarnessRun {
	prompt: string;
	cwd: string;
	/** The model as the harness names it, or undefined for its own choice. */
	model?: string;
	budgetUsd: number;
	/** Added 30 Oct 2026 (E8). The person let arms here reach the network (`meta.armNetwork`). Default: no network. */
	network?: boolean;
	/**
	 * Added 30 Oct 2026 (D-107). Keep the harness's own session file, which says the plan's usage (Codex): an arm on a
	 * plan. Claude Code says its usage in its output, so it never needs one.
	 */
	keepSession?: boolean;
	/** Added 6 Nov 2026 (auto model). How hard the harness thinks, for one that takes it (Codex). Unset: its own. */
	effort?: "low" | "medium" | "high";
}

export interface CliHarness {
	id: Exclude<HarnessId, "relay">;
	/** As a person reads it. */
	name: string;
	/** The command the person's install answers to. */
	command: string;
	provider: PricedProvider;
	/** How to sign in, as one command. */
	signIn: string;
	/** Asks the install whether the person is signed in. Why not, in plain words; undefined when they are or it cannot tell. */
	signedIn(path: string, env: NodeJS.ProcessEnv, cwd: string): Promise<string | undefined>;
	/** Added 30 Oct 2026 (D-107). The plan its usage counts against, as the plan meter names it. */
	planProvider: PlanProvider;
	/**
	 * Added 30 Oct 2026 (D-107). How the install pays for a run: the person's plan or an API key, as it says itself;
	 * undefined when it cannot tell, and the arm then runs on dollars as before.
	 */
	billing(path: string, env: NodeJS.ProcessEnv, cwd: string): Promise<Billing | undefined>;
	/** The arguments of an unattended run on this machine. */
	args(run: HarnessRun): string[];
	/** Reads its output. */
	stream(model: string | undefined, env: NodeJS.ProcessEnv): HarnessStream;
	/**
	 * Added 25 Oct 2026. What a minute of its work costs, in US dollars, for a harness that says what it spent only when
	 * a turn ends (Codex): it is then stopped on time, after as long as its budget lasts at this rate. Undefined for a
	 * harness whose output says its spend as it goes (Claude Code, each message's usage).
	 */
	minuteUsd?(model: string | undefined, env: NodeJS.ProcessEnv): number;
	/** How it runs in an E2B sandbox, behind the model proxy (`model-proxy.ts`). */
	sandbox: {
		/** Its npm package, installed in the sandbox at the version the person has here. */
		package: string;
		/** The arguments there: the sandbox is the run's isolation, so the harness asks for no permission. */
		args(run: HarnessRun): string[];
		/** Variables set there: the proxy's address (`{proxy}`) and a stand-in key, never a real one. */
		env: Record<string, string>;
		/** Variables cleared there, so no other credential is used. */
		unset: string[];
		/** The variable on this machine whose key the proxy adds to each call. */
		keyName: string;
		/** The provider, with the person's key, as the proxy calls it. */
		upstream(key: string): ProxyUpstream;
	};
}

/** The model as a harness names it: `anthropic/claude-x` is `claude-x`; "default" is the harness's own choice. */
export function harnessModel(model: string): string | undefined {
	if (!model || model === "default") return undefined;
	const slash = model.indexOf("/");
	return slash >= 0 ? model.slice(slash + 1) : model;
}

/**
 * The model an arm runs on (6 Nov 2026): the router's own model for it when it named one, else the one the person set
 * with /model, else the router's pick for the task's difficulty (`router/auto-model.ts`), else the agent's own. The
 * router's effort goes with its pick only: a model the person chose runs as they set it.
 */
export function armModel(
	arm: Pick<ArmSpec, "model" | "auto">,
	pinned: string | undefined,
): { model?: string; effort?: "low" | "medium" | "high" } {
	const chosen = harnessModel(arm.model) ?? pinned;
	if (chosen) return { model: chosen };
	return {
		...(arm.auto?.model ? { model: arm.auto.model } : {}),
		...(arm.auto?.effort ? { effort: arm.auto.effort } : {}),
	};
}

/** A budget as a flag takes it: cents, never below one. */
export function budgetFlag(budgetUsd: number): string {
	return Math.max(0.01, Math.floor(budgetUsd * 100) / 100).toFixed(2);
}

export const CLAUDE_CODE: CliHarness = {
	id: "claude-code",
	name: "Claude Code",
	command: "claude",
	provider: "anthropic",
	signIn: "claude auth login",
	async signedIn(path, env, cwd) {
		const status = await runCliOnce(path, ["auth", "status", "--json"], { cwd, env, timeoutMs: 20_000 });
		const parsed = parseJsonLine(status.stdout.replace(/\s+/gu, " "));
		if (parsed && parsed.loggedIn === false) {
			return "Claude Code is installed but not signed in on this machine: run `claude auth login`";
		}
		return undefined;
	},
	planProvider: "claude",
	async billing(path, env, cwd) {
		// Claude Code in print mode pays with ANTHROPIC_API_KEY whenever it is set, whatever login there is.
		if (env.ANTHROPIC_API_KEY?.trim()) return "api-key";
		const status = await runCliOnce(path, ["auth", "status", "--json"], { cwd, env, timeoutMs: 20_000 });
		const parsed = parseJsonLine(status.stdout.replace(/\s+/gu, " "));
		if (!parsed) return undefined;
		if (typeof parsed.apiKeySource === "string" && parsed.apiKeySource && parsed.apiKeySource !== "none") {
			return "api-key";
		}
		if (parsed.authMethod === "claude.ai") return "plan";
		if (parsed.authMethod === "api_key") return "api-key";
		return undefined;
	},
	args(run) {
		return [
			"-p",
			run.prompt,
			"--output-format",
			"stream-json",
			"--verbose",
			"--permission-mode",
			"acceptEdits",
			"--allowedTools",
			"Bash",
			// E8: nothing of the web, and its commands in its own sandbox (`sandbox.ts`).
			"--disallowedTools",
			...CLAUDE_DENIED_TOOLS,
			"--settings",
			JSON.stringify(claudeSandboxSettings()),
			"--no-session-persistence",
			...(run.model ? ["--model", run.model] : []),
			...(Number.isFinite(run.budgetUsd) ? ["--max-budget-usd", budgetFlag(run.budgetUsd)] : []),
		];
	},
	stream: () => new ClaudeStream(),
	sandbox: {
		package: "@anthropic-ai/claude-code",
		args: (run) => [
			"-p",
			run.prompt,
			"--output-format",
			"stream-json",
			"--verbose",
			"--permission-mode",
			"bypassPermissions",
			"--no-session-persistence",
			...(run.model ? ["--model", run.model] : []),
			...(Number.isFinite(run.budgetUsd) ? ["--max-budget-usd", budgetFlag(run.budgetUsd)] : []),
		],
		env: {
			ANTHROPIC_BASE_URL: PROXY_ADDRESS,
			ANTHROPIC_API_KEY: PROXY_PLACEHOLDER_KEY,
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			DISABLE_AUTOUPDATER: "1",
			IS_SANDBOX: "1",
		},
		unset: ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
		keyName: "ANTHROPIC_API_KEY",
		upstream: (key) => ({
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			headers: { "x-api-key": key },
		}),
	},
};

export const CODEX: CliHarness = {
	id: "codex",
	name: "Codex",
	command: "codex",
	provider: "openai",
	signIn: "codex login",
	async signedIn(path, env, cwd) {
		const status = await runCliOnce(path, ["login", "status"], { cwd, env, timeoutMs: 20_000 });
		if (status.code !== 0 && /not logged in|not signed in/iu.test(`${status.stdout}\n${status.stderr}`)) {
			return "Codex is installed but not signed in on this machine: run `codex login`";
		}
		return undefined;
	},
	planProvider: "codex",
	async billing(path, env, cwd) {
		if (env.CODEX_API_KEY?.trim()) return "api-key";
		const status = await runCliOnce(path, ["login", "status"], { cwd, env, timeoutMs: 20_000 });
		// 0.146's own words: "Logged in using ChatGPT", or "Logged in using an API key - …".
		const said = `${status.stdout}\n${status.stderr}`;
		if (/logged in using chatgpt/iu.test(said)) return "plan";
		if (/logged in using an api key|bedrock api key/iu.test(said)) return "api-key";
		return undefined;
	},
	args(run) {
		return [
			"exec",
			"--json",
			"--cd",
			run.cwd,
			// A machine that is already a sandbox says so: on some Linux hosts Codex's own sandbox refuses a program starting
			// another (spawn EPERM), so a repository's tests cannot run inside it. Codex's flag is for exactly this.
			...(process.env.RELAY_EXTERNAL_SANDBOX === "1"
				? ["--dangerously-bypass-approvals-and-sandbox"]
				: [
						"--sandbox",
						"workspace-write",
						"-c",
						// E8: no network unless the person's own setting says so, and then no web search either.
						`sandbox_workspace_write.network_access=${run.network === true}`,
						...(run.network === true ? [] : ["-c", 'web_search="disabled"']),
					]),
			// D-107: an arm on the person's plan keeps its session file, which says the plan's windows.
			...(run.keepSession ? [] : ["--ephemeral"]),
			...(run.model ? ["-m", run.model] : []),
			...(run.effort ? ["-c", `model_reasoning_effort="${run.effort}"`] : []),
			run.prompt,
		];
	},
	stream: (model, env) => new CodexStream(model ?? codexConfiguredModel(env)),
	minuteUsd: (model, env) => usageCostUsd("openai", model ?? codexConfiguredModel(env), CODEX_MINUTE),
	sandbox: {
		package: "@openai/codex",
		args: (run) => [
			"exec",
			"--json",
			"--cd",
			run.cwd,
			"--dangerously-bypass-approvals-and-sandbox",
			"--ephemeral",
			"-c",
			'model_provider="relay"',
			"-c",
			'model_providers.relay.name="Relay"',
			"-c",
			`model_providers.relay.base_url="${PROXY_ADDRESS}/v1"`,
			"-c",
			'model_providers.relay.env_key="OPENAI_API_KEY"',
			"-c",
			'model_providers.relay.wire_api="responses"',
			...(run.model ? ["-m", run.model] : []),
			...(run.effort ? ["-c", `model_reasoning_effort="${run.effort}"`] : []),
			run.prompt,
		],
		env: { OPENAI_API_KEY: PROXY_PLACEHOLDER_KEY },
		unset: ["OPENAI_BASE_URL", "CODEX_API_KEY"],
		keyName: "OPENAI_API_KEY",
		upstream: (key) => ({
			provider: "openai",
			baseUrl: "https://api.openai.com",
			headers: { authorization: `Bearer ${key}` },
		}),
	},
};

/**
 * The tokens a minute of Codex's work is taken to use, to stop a turn on time when it says nothing of its spend until
 * the turn ends: each model call sends the whole conversation, mostly read from the prompt cache, and writes its
 * reasoning and its answer. A starting estimate, not a measured one: a little over 4 minutes for $1 on gpt-5.6-sol.
 */
export const CODEX_MINUTE: TokenUsage = { input: 20_000, cacheRead: 180_000, output: 4_000, cacheWrite: 0 };

export const CLI_HARNESSES: Readonly<Record<CliHarness["id"], CliHarness>> = {
	"claude-code": CLAUDE_CODE,
	codex: CODEX,
};

/** Claude Code's stream-json: steps from its tool calls, cost from its messages and then its result. */
export class ClaudeStream implements HarnessStream {
	private readonly reader = new ClaudeStepReader();
	/** E7: a permission it was refused, as a question. */
	private readonly asks = new ClaudeQuestionReader();
	private readonly messageCosts = new Map<string, number>();
	private reported: number | undefined;
	private ranOn: string | undefined;
	atBudget = false;
	failure: string | undefined;
	ended = false;
	turns: number | undefined;

	get steps(): ArmStep[] {
		return this.reader.steps;
	}

	get question(): ArmQuestion | undefined {
		return this.asks.question;
	}

	/** The model its replies came from, else the one its start named. */
	get model(): string | undefined {
		return this.ranOn ? `anthropic/${this.ranOn}` : undefined;
	}

	get costUsd(): number {
		if (this.reported !== undefined) return this.reported;
		let total = 0;
		for (const cost of this.messageCosts.values()) total += cost;
		return total;
	}

	add(line: string): void {
		const entry = parseJsonLine(line);
		if (!entry) return;
		this.reader.add(entry);
		this.asks.add(entry);
		const message = entry.message;
		if (entry.type === "system" && typeof entry.model === "string" && entry.model && !this.ranOn) {
			this.ranOn = entry.model;
		}
		if (entry.type === "assistant" && isRecord(message) && typeof message.model === "string" && message.model) {
			this.ranOn = message.model;
		}
		if (entry.type === "assistant" && isRecord(message) && typeof message.id === "string") {
			const usage = anthropicUsage(message.usage);
			if (usage) {
				const model = typeof message.model === "string" ? message.model : undefined;
				const cost = usageCostUsd("anthropic", model, usage);
				this.messageCosts.set(message.id, Math.max(cost, this.messageCosts.get(message.id) ?? 0));
			}
		}
		if (entry.type === "result") {
			this.ended = true;
			if (typeof entry.num_turns === "number" && Number.isInteger(entry.num_turns) && entry.num_turns >= 0) {
				this.turns = entry.num_turns;
			}
			if (typeof entry.total_cost_usd === "number" && Number.isFinite(entry.total_cost_usd)) {
				this.reported = Math.max(0, entry.total_cost_usd);
			}
			const subtype = typeof entry.subtype === "string" ? entry.subtype : "";
			if (/budget/iu.test(subtype)) {
				this.atBudget = true;
			} else if (entry.is_error === true || (subtype && subtype !== "success")) {
				const said = typeof entry.result === "string" && entry.result.trim() ? entry.result.trim() : subtype;
				this.failure = `Claude Code said: ${said || "it failed"}`;
			}
		}
	}
}

/** Codex's `exec --json` events: steps from completed items, cost from each turn's usage. */
export class CodexStream implements HarnessStream {
	readonly steps: ArmStep[] = [];
	costUsd = 0;
	readonly atBudget = false;
	ended = false;
	private turnFailure: string | undefined;
	private lastError: string | undefined;
	private said: string | undefined;
	turns: number | undefined;
	/** E7: an approval it asked for, as a question. */
	question: ArmQuestion | undefined;

	constructor(private readonly configured: string | undefined) {}

	/** The model an event names, else the one it was started with or the person's config names: what it runs on. */
	get model(): string | undefined {
		const model = this.said ?? this.configured;
		return model ? `openai/${model}` : undefined;
	}

	get failure(): string | undefined {
		if (this.turnFailure) return `Codex said: ${this.turnFailure}`;
		return this.ended || !this.lastError ? undefined : `Codex said: ${this.lastError}`;
	}

	add(line: string): void {
		const entry = parseJsonLine(line);
		if (!entry) return;
		const step = codexStep(entry);
		if (step) this.steps.push(step);
		this.question ??= codexApprovalQuestion(entry);
		if (typeof entry.model === "string" && entry.model) this.said = entry.model;
		if (entry.type === "turn.completed") {
			this.ended = true;
			this.turns = (this.turns ?? 0) + 1;
			const usage = openaiUsage(entry.usage);
			if (usage) this.costUsd += usageCostUsd("openai", this.said ?? this.configured, usage);
		} else if (entry.type === "turn.failed") {
			const error = isRecord(entry.error) ? entry.error.message : entry.error;
			this.turnFailure = typeof error === "string" && error ? error : "its turn failed";
		} else if (entry.type === "error" && typeof entry.message === "string") {
			this.lastError = entry.message;
		}
	}
}

/** The model the person's Codex uses by default: `model = "..."` at the top of its config, when there is one. */
export function codexConfiguredModel(env: NodeJS.ProcessEnv): string | undefined {
	const home = env.CODEX_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".codex");
	try {
		const text = readFileSync(join(home, "config.toml"), "utf8");
		const top = text.split(/^\s*\[/mu)[0] ?? "";
		return /^\s*model\s*=\s*"([^"]+)"/mu.exec(top)?.[1];
	} catch {
		return undefined;
	}
}
