/**
 * T24 · CONFIG (`/config`; match the canvas, 30 Oct 2026). This repository's settings, printed into the chat under the
 * command, with the keyboard on them until Esc:
 *
 *     › /config
 *
 *     Config · scriptonia  saved to .relay/config.toml · commit it to share with your team
 *
 *     AGENTS  the official CLIs on this machine, signed in as you · Relay never reads, stores or proxies your logins
 *       › codex            on     gpt-6.1-sol        Codex CLI · your ChatGPT Pro plan       6 of 7 proven here
 *     BUDGETS  now: claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%
 *         per task         up to 25% of a 5-hour window per agent, then it pauses
 *     TASKS · GITHUB · TERMINAL · LEARNING …
 *
 *     ↑↓ move   space on / off   ↵ change   m choose model   esc back · changes are saved as you go
 *
 * - **Every value is real state**: the agent CLIs found on this machine (first run's detection, and the CLIs the person
 *   declared), the model each last ran on here, the plan each runs on, how often each was proven in this repository
 *   (the router's outcomes), the plan meter, `.relay/config.toml`, the lessons, the diff colours and the leader key.
 *   Labels, order and words are the canvas's.
 * - **Changes are saved as you go**, one line of `.relay/config.toml` at a time (`setConfigValue`), so the file's
 *   comments and order stay as the team wrote them; a setting the file does not have yet is added under its section.
 *   ↑↓ moves between the settings that change here, ←→ or ↵ steps a share, space or ↵ changes a choice. A motion change
 *   applies to this session at once as well. With no file yet it says so and writes nothing.
 * - Budgets are plan % (decision 4), never dollars. "notify" lists the bell and the desktop; the phone appears once
 *   phone push exists (decision 11).
 * - It is a block in the chat, not an overlay (the canvas draws it so). While it has the keyboard its key row stands in
 *   the prompt's place, between the prompt's two rules (T24's bottom group; design spec 09b, 1 Nov 2026), so no prompt
 *   shows that typing would not reach; a chat that can't replace the prompt gets the key row as the block's last row.
 *   Esc gives the keyboard back to the prompt and the block stays in the chat as it was, without the key row.
 *
 * Amended 30 Oct 2026 (match the canvas): it was an Esc overlay over the raw file's sections; the canvas draws the
 * sections AGENTS, BUDGETS, TASKS, GITHUB, TERMINAL and LEARNING.
 */

import { type Component, type Focusable, getKeybindings, matchesKey, setMotionMode, truncateToWidth } from "@relay/tui";
import { repoOutcomes } from "../../../cli/task-ports.js";
import { planUsageLine } from "../../../cli/task-words.js";
import type { WhyRole } from "../../../cli/why-words.js";
import { APP_NAME, getAgentDir } from "../../../config.js";
import { probeDeclaredHarness, readDeclaredHarnesses } from "../../../core/meta/arms/declared.js";
import { githubTasksEnabled } from "../../../core/meta/github/switch.js";
import { armProvenIn } from "../../../core/meta/router/store.js";
import type { ArmOutcome } from "../../../core/meta/types.js";
import { PLAN_TASK_SHARE_PCT, PLAN_WEEK_RESERVE_PCT } from "../../../core/plan-usage/budget.js";
import { isRelayAccountLinked, loadRelayAccount } from "../../../core/relay-account/store.js";
import { SettingsManager } from "../../../core/settings-manager.js";
import { armName } from "../../../core/tasks/from-records.js";
import type { PlanUsage, TaskView } from "../../../core/tasks/view.js";
import { AGENT_NAMES, defaultAgentsPorts } from "../onboarding-agents.js";
import { theme } from "../theme/theme.js";
import { ASK_TO_START_CHOICES, ASK_TO_START_DEFAULT, askToStartOf } from "./ask-to-start.js";
import { keyChar } from "./overlay-frame.js";
import type { ChatViewContext } from "./overlay-ports.js";
import { paintWhy } from "./why-overlay.js";

/** One `key = value` line of the file. */
export interface ConfigRow {
	section: string;
	key: string;
	/** The value as written: `true`, `25`, `"auto"`, `["a", "b"]`. */
	raw: string;
	/** Which line of the file it is on. */
	line: number;
}

/** The values a known string setting cycles through. */
export const CONFIG_CHOICES: Record<string, readonly string[]> = {
	"look.motion": ["full", "reduced", "off"],
	"look.theme": ["auto", "light", "dark"],
	"look.screen": ["inline", "fullscreen"],
};

/** The numbers ←→ change, and by how much, within 5–100. */
const NUMBER_STEP = 5;

/** The file's `key = value` lines, each with its section. Comments and blank lines are not rows. */
export function parseConfig(text: string): ConfigRow[] {
	const rows: ConfigRow[] = [];
	let section = "";
	text.split("\n").forEach((raw, line) => {
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith("#")) return;
		const header = /^\[([^\]]+)\]$/u.exec(trimmed);
		if (header) {
			section = header[1]!.trim();
			return;
		}
		const pair = /^([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*$/u.exec(trimmed);
		if (pair) rows.push({ section, key: pair[1]!, raw: pair[2]!, line });
	});
	return rows;
}

/** The file with one row's value replaced, everything else as it was. */
export function setConfigValue(text: string, row: ConfigRow, raw: string): string {
	const lines = text.split("\n");
	const old = lines[row.line] ?? "";
	const indent = /^\s*/u.exec(old)?.[0] ?? "";
	lines[row.line] = `${indent}${row.key} = ${raw}`;
	return lines.join("\n");
}

/**
 * The file with `section.key` set to `raw`: its line changed when it has one, else a line added at the end of its
 * section, else the section added at the end. Nothing else moves.
 */
export function setOrAddConfigValue(text: string, section: string, key: string, raw: string): string {
	const row = parseConfig(text).find((each) => each.section === section && each.key === key);
	if (row) return setConfigValue(text, row, raw);
	const lines = text.split("\n");
	const header = lines.findIndex((line) => line.trim() === `[${section}]`);
	if (header < 0) {
		const body = text.replace(/\n*$/u, "");
		return `${body}${body ? "\n\n" : ""}[${section}]\n${key} = ${raw}\n`;
	}
	let end = header + 1;
	while (end < lines.length && !/^\s*\[/u.test(lines[end]!)) end++;
	while (end > header + 1 && lines[end - 1]!.trim() === "") end--;
	lines.splice(end, 0, `${key} = ${raw}`);
	return lines.join("\n");
}

/** What a value becomes on space or enter: a flipped boolean, the next choice; undefined when it does not change so. */
export function nextValue(row: ConfigRow): string | undefined {
	if (row.raw === "true") return "false";
	if (row.raw === "false") return "true";
	const choices = CONFIG_CHOICES[`${row.section}.${row.key}`];
	if (choices) {
		const current = row.raw.replace(/^"|"$/gu, "");
		const next = choices[(choices.indexOf(current) + 1) % choices.length]!;
		return JSON.stringify(next);
	}
	return undefined;
}

/** A number one step up or down, within 5–100; undefined for anything that is not a number. */
export function steppedValue(row: ConfigRow, direction: 1 | -1): string | undefined {
	if (!/^\d+$/u.test(row.raw)) return undefined;
	return String(Math.max(NUMBER_STEP, Math.min(100, Number(row.raw) + direction * NUMBER_STEP)));
}

/** A value as it reads: on/off, a bare word, a list joined with " · ". */
export function shownValue(raw: string): string {
	if (raw === "true") return "on";
	if (raw === "false") return "off";
	if (raw.startsWith("[")) {
		try {
			const list = JSON.parse(raw) as unknown;
			if (Array.isArray(list)) return list.length > 0 ? list.join(" · ") : "none";
		} catch {
			return raw;
		}
	}
	return raw.replace(/^"|"$/gu, "");
}

// ── What /config shows besides the file ─────────────────────────────────────────────────────────────────────────────

/** One agent CLI on this machine. */
export interface ConfigAgent {
	/** As rows name it: "codex", "claude", a declared CLI's name. */
	name: string;
	/** "Codex CLI", "Claude Code", a declared CLI's label. */
	label: string;
	/** Installed and signed in here. */
	on: boolean;
	/** Not installed (else: installed, not signed in). */
	missing?: boolean;
	/** The model it last ran on in this repository. */
	model?: string;
	/** The plan it runs on: "ChatGPT Pro". */
	plan?: string;
	/** How often Relay proved its work in this repository, and how often it ran. */
	record?: { proven: number; runs: number };
	/** What connects it: "relay agents add gemini-cli". */
	add?: string;
}

/** Everything /config shows that is not in `.relay/config.toml`. */
export interface ConfigFacts {
	agents: ConfigAgent[];
	/** A pay-per-use API key is used on top of the plans. Off unless the person turned it on. */
	apiKey: boolean;
	planUsage?: readonly PlanUsage[];
	lessons?: { active: number; proposed: number };
	diffColours: "default" | "colour-blind";
	/** The leader key while attached to an agent: "ctrl+]". */
	leader: string;
	/** Relay's GitHub app works the repository's issues. */
	github: boolean;
	/** Added 1 Nov 2026 (decision 20, /settings). The chat's own model, "model · provider", when one is set. */
	chat?: string;
	/** Added 1 Nov 2026 (same). The model each official agent was set to with /model, which wins over the last one seen. */
	agentModels?: { claude?: string; codex?: string };
	/** Added 1 Nov 2026 (same). The Relay account signed in here: "@relayevals", or "" when signed in with no name. */
	relayAccount?: string;
}

/** How the official CLIs are named (T24). A declared CLI is named by its own label. */
const AGENT_LABELS: Record<string, string> = { claude: "Claude Code", codex: "Codex CLI" };

/** How often each agent's work was proven here, from the router's outcomes. A run a person stopped does not count. */
export function agentRecords(outcomes: readonly ArmOutcome[]): Map<string, { proven: number; runs: number }> {
	const records = new Map<string, { proven: number; runs: number }>();
	for (const outcome of outcomes) {
		if (outcome.ending === "cancelled" || outcome.ending === "paused") continue;
		const name = armName(outcome.arm.harness);
		const record = records.get(name) ?? { proven: 0, runs: 0 };
		record.runs++;
		if (armProvenIn(outcome)) record.proven++;
		records.set(name, record);
	}
	return records;
}

/** The model an agent last ran on, from the board's tasks (newest first). */
function lastModel(views: readonly TaskView[], name: string): string | undefined {
	const newest = [...views].sort((left, right) => right.times.updatedAt - left.times.updatedAt);
	for (const view of newest) {
		const arm = view.arms.find((each) => each.name === name && each.model && each.model !== "default");
		if (arm) return arm.model;
	}
	return undefined;
}

/** Reads the facts from this machine and repository. Never throws; what it cannot read it leaves out. */
export async function readConfigFacts(context: ChatViewContext): Promise<ConfigFacts> {
	const { host, ports } = context;
	const agentDir = getAgentDir();
	const board = host.board();
	const views = board?.views ?? [];
	let settings: SettingsManager | undefined;
	try {
		settings = SettingsManager.create(host.cwd(), agentDir);
	} catch {
		settings = undefined;
	}
	const agentPorts = defaultAgentsPorts({
		agentDir,
		// /config only looks: nothing here installs an agent or runs its login.
		runInTerminal: async () => null,
		runOnTerminal: async () => null,
	});
	const [found, declared, outcomes, lessons] = await Promise.all([
		Promise.all(AGENT_NAMES.map((name) => agentPorts.detect(name).catch(() => undefined))),
		(async () => {
			const { harnesses } = readDeclaredHarnesses({ agentDir, settings: settings?.getMetaHarnesses() ?? [] });
			return Promise.all(
				harnesses.map(async (harness) => ({
					harness,
					probe: await probeDeclaredHarness(harness, process.env).catch(() => ({
						installed: false,
						signedIn: false,
					})),
				})),
			);
		})().catch(() => []),
		repoOutcomes(host.cwd()),
		ports.lessons().catch(() => undefined),
	]);
	const records = agentRecords(outcomes);
	const usage = board?.planUsage;
	const agents: ConfigAgent[] = [];
	for (const status of found) {
		if (!status) continue;
		const plan = usage?.find((each) => each.provider === status.name)?.plan ?? status.plan;
		const model = settings?.getAgentModels()[status.name as "claude" | "codex"] ?? lastModel(views, status.name);
		const record = records.get(status.name);
		agents.push({
			name: status.name,
			label: AGENT_LABELS[status.name] ?? status.name,
			on: status.installed && status.signedIn,
			...(status.installed ? {} : { missing: true }),
			...(model ? { model } : {}),
			...(plan ? { plan } : {}),
			...(record ? { record } : {}),
			add: `${APP_NAME} agents add ${status.name}`,
		});
	}
	for (const { harness, probe } of declared) {
		const record = records.get(harness.name);
		agents.push({
			name: harness.name,
			label: harness.label,
			on: probe.installed && probe.signedIn,
			...(probe.installed ? {} : { missing: true }),
			...(record ? { record } : {}),
			add: `${APP_NAME} agents add ${harness.name}`,
		});
	}
	let leader = "ctrl+]";
	try {
		leader = getKeybindings().getKeys("app.leader" as never)[0] ?? leader;
	} catch {
		// The default leader.
	}
	const chatModel = settings?.getDefaultModel();
	const chatProvider = settings?.getDefaultProvider();
	const account = loadRelayAccount();
	return {
		agents,
		...(chatModel ? { chat: `${chatModel}${chatProvider ? ` · ${chatProvider}` : ""}` } : {}),
		...(isRelayAccountLinked() ? { relayAccount: account?.githubLogin ? `@${account.githubLogin}` : "" } : {}),
		apiKey: false,
		...(usage && usage.length > 0 ? { planUsage: usage } : {}),
		...(lessons ? { lessons: { active: lessons.active.length, proposed: lessons.proposed.length } } : {}),
		diffColours: settings?.getDiffColors() ?? "default",
		leader,
		github: githubTasksEnabled(),
	};
}

// ── The rows ─────────────────────────────────────────────────────────────────────────────────────────────────────────

interface Run {
	text: string;
	role: WhyRole;
}

/** A setting /config changes, and how. */
export type ConfigItem =
	| { kind: "agent"; name: string }
	| { kind: "number"; section: string; key: string; value: number }
	| { kind: "choice"; section: string; key: string; value: string; choices: readonly string[] }
	| { kind: "notify"; bell: boolean; desktop: boolean }
	/** Added 1 Nov 2026 (decision 20): a row whose Enter runs a command of the set (/model chat, /login, /settings all). */
	| { kind: "command"; command: string };

export interface ConfigLine {
	runs: Run[];
	/** The settings on this row, in reading order. */
	items: ConfigItem[];
	/** A section's heading, at the left edge; every other row is indented under it. */
	heading?: boolean;
}

const LABEL = 17;
const AGENT_ON = 7;
const AGENT_MODEL = 19;
const AGENT_PLAN = 40;
/** TERMINAL's three columns: label and value widths. */
const TERMINAL = { firstValue: 27, label: 8, secondValue: 26, thirdLabel: 14 } as const;

const r = (text: string, role: WhyRole = "text"): Run => ({ text, role });

/** The file's value for `section.key`, or `fallback` when the file does not say. */
function settingOf(rows: readonly ConfigRow[], section: string, key: string, fallback: string): string {
	const row = rows.find((each) => each.section === section && each.key === key);
	return row ? shownValue(row.raw) : fallback;
}

function numberOf(rows: readonly ConfigRow[], section: string, key: string, fallback: number): number {
	const value = Number(settingOf(rows, section, key, String(fallback)));
	return Number.isFinite(value) ? value : fallback;
}

/** The agents in the order /config lists them: the ones on first, the best proven here first, then the rest. */
export function agentOrder(agents: readonly ConfigAgent[]): ConfigAgent[] {
	const rate = (agent: ConfigAgent) =>
		agent.record && agent.record.runs > 0 ? agent.record.proven / agent.record.runs : -1;
	return agents
		.map((agent, index) => ({ agent, index }))
		.sort(
			(left, right) =>
				Number(right.agent.on) - Number(left.agent.on) ||
				rate(right.agent) - rate(left.agent) ||
				left.index - right.index,
		)
		.map((each) => each.agent);
}

function agentLine(agent: ConfigAgent, first: boolean): ConfigLine {
	const name = agent.name.padEnd(LABEL);
	if (!agent.on) {
		const why = agent.missing ? "not installed" : "not signed in";
		return {
			runs: [r(name), r(`${"off".padEnd(AGENT_ON)}${why.padEnd(AGENT_MODEL)}${agent.add ?? ""}`, "dim")],
			items: [{ kind: "agent", name: agent.name }],
		};
	}
	const plan = agent.plan ? `${agent.label} · your ${agent.plan} plan` : agent.label;
	const record = agent.record ? `${agent.record.proven} of ${agent.record.runs}${first ? " proven here" : ""}` : "";
	return {
		runs: [
			r(
				`${name}${"on".padEnd(AGENT_ON)}${(agent.model ?? "default").padEnd(AGENT_MODEL)}${record ? plan.padEnd(AGENT_PLAN) : plan}${record}`,
			),
		],
		items: [{ kind: "agent", name: agent.name }],
	};
}

/** TERMINAL's three settings on one row. */
function terminalLine(cells: ReadonlyArray<readonly [string, string]>, items: ConfigItem[]): ConfigLine {
	const [first, second, third] = cells;
	return {
		runs: [
			r(
				`${first![0].padEnd(LABEL)}${first![1].padEnd(TERMINAL.firstValue)}${second![0].padEnd(TERMINAL.label)}${second![1].padEnd(TERMINAL.secondValue)}${third![0].padEnd(TERMINAL.thirdLabel)}${third![1]}`,
			),
		],
		items,
	};
}

function heading(...runs: Run[]): ConfigLine {
	return { runs, items: [], heading: true };
}

/** Every row of /config under its title, from the file's text (undefined: there is none) and the facts. */
export function configLines(text: string | undefined, facts: ConfigFacts | undefined): ConfigLine[] {
	const rows = text === undefined ? [] : parseConfig(text);
	const out: ConfigLine[] = [];
	const blank = (): ConfigLine => ({ runs: [], items: [] });
	const labelled = (label: string, ...runs: Run[]): ConfigLine => ({
		runs: [r(label.padEnd(LABEL)), ...runs],
		items: [],
	});

	// THIS MACHINE (decision 20): what /settings holds beside the repository's file. Each row's Enter runs its command.
	const signedIn = facts
		? [
				facts.relayAccount !== undefined
					? `Relay ✓${facts.relayAccount ? ` ${facts.relayAccount}` : ""}`
					: "Relay ✗",
				...facts.agents
					.filter((agent) => agent.name === "claude" || agent.name === "codex")
					.map((agent) => `${agent.name} ${agent.on ? "✓" : "✗"}`),
			].join(" · ")
		: "looking…";
	out.push(
		heading(r("THIS MACHINE  every repo on this computer", "dim")),
		{
			runs: [r("chat model".padEnd(LABEL)), r(facts?.chat ?? "none yet"), r("   ↵ /model chat", "dim")],
			items: [{ kind: "command", command: "/model chat" }],
		},
		{
			runs: [r("sign-ins".padEnd(LABEL)), r(signedIn), r("   ↵ /login", "dim")],
			items: [{ kind: "command", command: "/login" }],
		},
		{
			runs: [
				r("everything else".padEnd(LABEL)),
				r("editor, images, skills, transport …", "dim"),
				r("   ↵ /settings all", "dim"),
			],
			items: [{ kind: "command", command: "/settings all" }],
		},
		blank(),
	);

	// AGENTS
	out.push(
		heading(
			r(
				"AGENTS  the official CLIs on this machine, signed in as you · Relay never reads, stores or proxies your logins",
				"dim",
			),
		),
	);
	if (!facts) out.push({ runs: [r("looking for the agent CLIs on this machine…", "dim")], items: [] });
	else {
		let first = true;
		for (const agent of agentOrder(facts.agents)) {
			out.push(agentLine(agent, first && agent.record !== undefined));
			if (agent.record) first = false;
		}
		out.push({
			runs: [
				r("API key".padEnd(LABEL)),
				r(
					facts.apiKey
						? `${"on".padEnd(AGENT_ON)}pay-per-use on top of your plans`
						: `${"off".padEnd(AGENT_ON)}not used by default · turn on only if you want pay-per-use on top of your plans`,
					"dim",
				),
			],
			items: [],
		});
	}

	// BUDGETS
	const share = numberOf(rows, "budget", "task_five_hour_pct", PLAN_TASK_SHARE_PCT);
	const reserve = numberOf(rows, "budget", "weekly_reserve_pct", PLAN_WEEK_RESERVE_PCT);
	const neverBuys =
		settingOf(rows, "budget", "buy_extra_usage", "off") === "off" &&
		settingOf(rows, "budget", "weaker_model_fallback", "off") === "off";
	const now = facts?.planUsage && facts.planUsage.length > 0 ? `  now: ${planUsageLine(facts.planUsage)}` : "";
	out.push(
		blank(),
		heading(r(`BUDGETS${now}`, "dim")),
		{
			...labelled(
				"per task",
				r("up to "),
				r(`${share}%`, "white"),
				r(" of a 5-hour window per agent, then it pauses"),
			),
			items: [{ kind: "number", section: "budget", key: "task_five_hour_pct", value: share }],
		},
		{
			...labelled(
				"weekly reserve",
				r("keep "),
				r(`${reserve}%`, "white"),
				r(" of each weekly limit for your own work"),
			),
			items: [{ kind: "number", section: "budget", key: "weekly_reserve_pct", value: reserve }],
		},
		labelled(
			"limit runs out",
			r("save the work, pause, resume after the reset"),
			...(neverBuys ? [r(" · never buy extra usage or use a weaker model without asking", "dim")] : []),
		),
	);

	// TASKS
	const racing = facts ? facts.agents.filter((agent) => agent.on).length : 0;
	const ask = askToStartOf(settingOf(rows, "tasks", "ask_to_start", ASK_TO_START_DEFAULT));
	const failures = settingOf(rows, "proof", "known_failures", "none");
	out.push(
		blank(),
		heading(r("TASKS", "dim")),
		labelled("sandboxes", r("each agent in its own copy of the repo · own port and env · no internet, no ~ or .env")),
		labelled(
			"at once",
			r(`${racing} agent${racing === 1 ? "" : "s"}`),
			r(" · on this machine · keep it plugged in, Relay keeps it awake", "dim"),
		),
		{
			...labelled(
				"ask to start",
				...(ask === "every"
					? [r("every task", "white"), r("     each task waits for your yes", "dim")]
					: ask === "hard"
						? [r("hard tasks only", "white"), r("     small and medium tasks start without the question", "dim")]
						: [r("never", "white"), r("     tasks start once their requirements are written", "dim")]),
			),
			items: [{ kind: "choice", section: "tasks", key: "ask_to_start", value: ask, choices: ASK_TO_START_CHOICES }],
		},
		labelled("questions", r("parked, you're notified, other work continues · nothing waits on you mid-run", "dim")),
		labelled("allowed failures", r(failures)),
	);

	// GITHUB
	out.push(
		blank(),
		heading(r("GITHUB", "dim")),
		labelled("app", r(facts?.github ? "installed · @relay on issues · assign to Relay" : "off")),
		labelled(
			"pull requests",
			r("draft until you mark ready · proof in the body · L1 Relay's tests, L2 your CI, L3 your approval"),
		),
	);

	// TERMINAL
	const screen = settingOf(rows, "look", "screen", "inline");
	const motion = settingOf(rows, "look", "motion", "full");
	const look = settingOf(rows, "look", "theme", "auto");
	const bell = settingOf(rows, "notify", "bell", "on") === "on";
	const desktop = settingOf(rows, "notify", "desktop", "on") === "on";
	// Decision 11: the bell and the desktop; the phone appears once phone push exists.
	const notify = [...(bell ? ["bell"] : []), ...(desktop ? ["desktop"] : [])].join(" · ") || "off";
	out.push(
		blank(),
		heading(r("TERMINAL  notify fires only when a task is proven, stops, has a question, or hits a limit", "dim")),
		terminalLine(
			[
				["screen", screen === "inline" ? "inline (fullscreen off)" : screen],
				["motion", motion],
				["theme", look === "auto" ? "auto (follows terminal background)" : look],
			],
			[
				{ kind: "choice", section: "look", key: "screen", value: screen, choices: CONFIG_CHOICES["look.screen"]! },
				{ kind: "choice", section: "look", key: "motion", value: motion, choices: CONFIG_CHOICES["look.motion"]! },
				{ kind: "choice", section: "look", key: "theme", value: look, choices: CONFIG_CHOICES["look.theme"]! },
			],
		),
		terminalLine(
			[
				["status words", "neutral"],
				["title", "counts"],
				["diff colours", facts?.diffColours === "colour-blind" ? "colour-blind safe" : "default"],
			],
			[],
		),
		terminalLine(
			[
				["leader", `${facts?.leader ?? "ctrl+]"}  when attached`],
				["notify", notify],
				["colour", "terminal palette · NO_COLOR honoured"],
			],
			[{ kind: "notify", bell, desktop }],
		),
	);

	// LEARNING
	const lessons = facts?.lessons;
	const counts = `${lessons?.active ?? 0} active · ${lessons?.proposed ?? 0} proposed`;
	out.push(blank(), heading(r("LEARNING", "dim")), {
		runs: [
			r("lessons".padEnd(LABEL)),
			r(counts),
			r("  "),
			r("/lessons", "dim"),
			r(" ".repeat(Math.max(2, 37 - counts.length - 2 - "/lessons".length))),
			r("share evidence  off  "),
			r("helps Relay's weekly router; never includes code", "dim"),
		],
		items: [],
	});
	return out;
}

/** The key row while /config has the keyboard: keys bright, verbs dim. */
export function configKeys(): string {
	const pairs: Array<readonly [string, string]> = [
		["↑↓", "move"],
		["space", "on / off"],
		["↵", "change"],
		["m", "model"],
	];
	return `${pairs.map(([key, verb]) => `${paintWhy(key, "white")} ${paintWhy(verb, "dim")}`).join("   ")}   ${paintWhy("esc", "white")} ${paintWhy("back · changes are saved as you go", "dim")}`;
}

// ── The block ────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ConfigBlockOptions {
	/** Stands in for `readConfigFacts` in tests. */
	facts?: (context: ChatViewContext) => Promise<ConfigFacts>;
}

/** The block `/config` puts in the chat. It has the keyboard until Esc. */
export class ConfigBlock implements Component, Focusable {
	focused = false;
	private text: string | undefined;
	private facts: ConfigFacts | undefined;
	private failure: string | undefined;
	private selected = 0;
	private live = true;
	/** T24: the key row in the prompt's place, while it holds that place. */
	private inPrompt: ConfigKeysRow | undefined;

	constructor(
		private readonly context: ChatViewContext,
		private readonly options: ConfigBlockOptions = {},
	) {}

	/** Reads the file and the facts; draws again when each arrives. */
	async load(): Promise<void> {
		const { ports, host } = this.context;
		const reading = (this.options.facts ?? readConfigFacts)(this.context)
			.then((facts) => {
				this.facts = facts;
			})
			.catch(() => undefined)
			.finally(() => host.requestRender());
		try {
			this.text = await ports.readConfig();
		} catch (error) {
			this.failure = error instanceof Error ? error.message : String(error);
		}
		host.requestRender();
		await reading;
	}

	get isLive(): boolean {
		return this.live;
	}

	/** The settings that change here, in reading order. */
	items(): ConfigItem[] {
		return configLines(this.text, this.facts).flatMap((line) => line.items);
	}

	handleInput(data: string): void {
		if (!this.live) return;
		const items = this.items();
		const item = items[this.selected];
		if (matchesKey(data, "escape")) {
			this.close();
		} else if (matchesKey(data, "up")) {
			this.selected = Math.max(0, this.selected - 1);
		} else if (matchesKey(data, "down")) {
			this.selected = Math.min(Math.max(0, items.length - 1), this.selected + 1);
		} else if (item && (matchesKey(data, "left") || matchesKey(data, "right"))) {
			if (item.kind === "number") void this.step(item, matchesKey(data, "right") ? 1 : -1);
		} else if (item && (matchesKey(data, "enter") || matchesKey(data, "space") || keyChar(data) === " ")) {
			void this.change(item, matchesKey(data, "enter"));
		} else if (item && keyChar(data) === "m") {
			// Decision 20: m picks the agent's model with /model, saved for its next task (no more "change it there").
			if (item.kind === "agent") {
				if (item.name === "claude" || item.name === "codex") this.runCommand(`/model ${item.name}`);
				else this.context.host.showStatus(`${item.name} runs on the model its own settings name.`);
			}
		}
		this.context.host.requestRender();
	}

	/**
	 * Puts the key row in the prompt's place, with the keyboard, when the chat can and no other part holds the place;
	 * false when it can't (the block then has the keyboard and draws the key row itself).
	 */
	takePrompt(): boolean {
		const host = this.context.host;
		if (!host.replacePrompt || this.inPrompt) return false;
		if (host.promptReplacement?.() !== undefined || host.editorText() !== "") return false;
		this.inPrompt = new ConfigKeysRow(this);
		host.replacePrompt(this.inPrompt);
		return true;
	}

	private close(): void {
		this.live = false;
		const host = this.context.host;
		const row = this.inPrompt;
		this.inPrompt = undefined;
		if (row && (host.promptReplacement?.() === undefined || host.promptReplacement?.() === row)) {
			host.replacePrompt?.(undefined);
		} else {
			host.focusEditor();
		}
		host.requestRender();
	}

	private async step(item: Extract<ConfigItem, { kind: "number" }>, direction: 1 | -1): Promise<void> {
		const next = Math.max(NUMBER_STEP, Math.min(100, item.value + direction * NUMBER_STEP));
		await this.save(item.section, item.key, String(next), `${item.key.replace(/_/gu, " ")} is ${next}%`);
	}

	private async change(item: ConfigItem, enter: boolean): Promise<void> {
		switch (item.kind) {
			case "number":
				await this.step(item, 1);
				return;
			case "choice": {
				const next = item.choices[(item.choices.indexOf(item.value) + 1) % item.choices.length]!;
				await this.save(item.section, item.key, JSON.stringify(next), `${item.key.replace(/_/gu, " ")} is ${next}`);
				if (
					item.section === "look" &&
					item.key === "motion" &&
					(next === "full" || next === "reduced" || next === "off")
				)
					setMotionMode(next);
				return;
			}
			case "notify": {
				// Space turns the bell on or off; enter the desktop notification.
				if (enter)
					await this.save("notify", "desktop", String(!item.desktop), `desktop is ${item.desktop ? "off" : "on"}`);
				else await this.save("notify", "bell", String(!item.bell), `bell is ${item.bell ? "off" : "on"}`);
				return;
			}
			case "agent": {
				const agent = this.facts?.agents.find((each) => each.name === item.name);
				const official = item.name === "claude" || item.name === "codex";
				// Decision 20: an agent that is off is connected with /login; one that is on picks its model.
				if (agent && !agent.on) {
					if (official) this.runCommand(`/login ${item.name}`);
					else if (agent.add) this.context.host.showStatus(`${agent.add} connects it.`);
				} else if (official) this.runCommand(`/model ${item.name}`);
				return;
			}
			case "command":
				this.runCommand(item.command);
				return;
		}
	}

	/** Closes the block and runs a command of the set, as if typed. */
	private runCommand(command: string): void {
		this.close();
		const host = this.context.host;
		host.setEditorText(command);
		host.typeIntoEditor("\r");
	}

	/** Writes one value now, and says so. Never writes a file that is not there. */
	private async save(section: string, key: string, raw: string, said: string): Promise<void> {
		const { ports, host } = this.context;
		if (this.text === undefined) {
			host.showStatus(`This folder has no .relay/config.toml yet: ${APP_NAME} init here sets it up.`);
			return;
		}
		const text = setOrAddConfigValue(this.text, section, key, raw);
		try {
			await ports.writeConfig(text);
			this.text = text;
			host.showStatus(`${said} · saved`);
		} catch (error) {
			host.showStatus(error instanceof Error ? error.message : String(error));
		}
		host.requestRender();
	}

	render(width: number): string[] {
		const repo = this.context.host.board()?.repo;
		const out: string[] = [
			paintWhy("› /settings", "white"),
			"",
			`${paintWhy(`Settings${repo ? ` · ${repo}` : ""}`, "white")}  ${paintWhy("saved as you go · this repo's to .relay/config.toml, commit it to share with your team", "dim")}`,
			"",
		];
		if (this.failure) out.push(paintWhy(this.failure, "red"), "");
		else if (this.text === undefined) {
			out.push(
				paintWhy(
					`This folder has no .relay/config.toml yet, so only THIS MACHINE changes here. ${APP_NAME} init sets this repo up.`,
					"dim",
				),
				"",
			);
		}
		const lines = configLines(this.text, this.facts);
		const chosen = this.live ? lines.flatMap((line) => line.items)[this.selected] : undefined;
		for (const line of lines) {
			if (line.runs.length === 0) {
				out.push("");
				continue;
			}
			if (line.heading) {
				out.push(line.runs.map((run) => paintWhy(run.text, run.role)).join(""));
				continue;
			}
			const selected = chosen !== undefined && line.items.includes(chosen);
			if (selected) {
				const plain = `  › ${line.runs.map((run) => run.text).join("")}     `;
				out.push(theme.bg("selectedBg", theme.fg("text", plain)));
			} else {
				out.push(`    ${line.runs.map((run) => paintWhy(run.text, run.role)).join("")}`);
			}
		}
		if (this.live && !this.inPrompt) out.push("", configKeys());
		return out.map((line) => truncateToWidth(line, width, "…"));
	}

	invalidate(): void {}
}

/** T24's key row in the prompt's place: it draws the keys and hands every key to the block. */
class ConfigKeysRow implements Component, Focusable {
	focused = false;

	constructor(private readonly block: ConfigBlock) {}

	handleInput(data: string): void {
		this.block.handleInput(data);
	}

	render(width: number): string[] {
		return [truncateToWidth(configKeys(), width, "…")];
	}

	invalidate(): void {}
}

/** Prints `/config` into the chat and gives it the keyboard (the overlays part, and any other part that offers it). */
export function openConfig(context: ChatViewContext, options: ConfigBlockOptions = {}): ConfigBlock {
	const block = new ConfigBlock(context, options);
	// Printed once the file and the facts are read (1 Nov 2026, decision 20): the block is taller than most terminals,
	// and a first frame drawn before the read leaves its top in the scrollback, where it is never redrawn ("no
	// .relay/config.toml yet" stayed on screen in a repository that has one).
	context.host.showStatus("Reading settings…");
	void block.load().then(() => {
		context.host.appendToChat(block);
		if (!block.takePrompt()) context.host.focus(block);
		context.host.requestRender();
	});
	return block;
}
