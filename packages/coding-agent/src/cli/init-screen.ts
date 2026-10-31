/**
 * SET UP ONCE (P0; 30 Oct 2026, "match the canvas exactly"): what `relay init` shows in a repository before it saves.
 *
 *     ● Relay drives the coding agents you already use, signed in as you. Set this up once.
 *
 *       Agents    ✓ claude   your installed Claude Code · signed in · Claude Max
 *                 ✓ codex    your installed Codex CLI · signed in · ChatGPT Pro
 *                 Relay never reads or stores your logins. These runs use the same limits as
 *                 Claude Code, claude.ai and ChatGPT. No API bill unless you turn one on.
 *
 *       Proof     pnpm test · pnpm lint · pnpm typecheck   found in package.json · Relay runs them, not the agent
 *       Rules     AGENTS.md   one file for both agents · CLAUDE.md kept in sync
 *
 *       Allowed   edit code and tests · run the proof commands
 *       Never     push to main · read ~ or .env · add packages · reach the internet
 *       Budget    a task may use up to 25% of a 5-hour window, then it pauses …
 *       Tell me   when a task is proven, stopped, has a question, or hits a limit → bell + desktop
 *       Screen    inline (your scrollback stays) · motion full (one spinner; /motion reduced or off) · theme auto …
 *
 *     ╭──────────────────────────────────────────────────────────────────────────────╮
 *     │ ❯ 1. Looks right, save to .relay/config   commit it to share with your team  │
 *     │   2. Change something                                                        │
 *     ╰──────────────────────────────────────────────────────────────────────────────╯
 *     scriptonia main · enter save · esc cancel            claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%
 *
 * Every row is what is real here: the agents as first run's Connect agents step finds them, the proof commands the
 * repository's own files declare, the rules and budget first run writes (onboarding-prefs.ts), and the plan meter.
 * The Rules row shows only where the repository has an AGENTS.md; "CLAUDE.md kept in sync" only where saving keeps
 * it so (CLAUDE.md is missing, so saving writes one that imports AGENTS.md, or it does that already).
 *
 * Decision 11 (bell only, until phone exists): "→ bell + desktop + phone" says the ways that are on, which are the
 * terminal bell and the desktop until phone push is built.
 */

import { truncateToWidth, visibleWidth } from "@relay/tui";
import {
	agentDescription,
	budgetLines,
	hanging,
	ink,
	meterLine,
	rewrap,
	type ScreenAgent,
	splitRow,
} from "../modes/interactive/components/repo-screen-parts.js";
import type { PlanUsage } from "../modes/interactive/onboarding-agents.js";
import { RULES_ALLOWED, RULES_NEVER } from "../modes/interactive/onboarding-prefs.js";
import type { MotionMode } from "../modes/interactive/onboarding-stepper.js";

/** How the repository's AGENTS.md and CLAUDE.md stand: "synced" when saving keeps CLAUDE.md following AGENTS.md. */
export type AgentRulesFiles = { agentsMd: false } | { agentsMd: true; claudeMd: "missing" | "imports" | "own" };

export interface InitScreenData {
	repoName: string;
	branch: string;
	agents: readonly ScreenAgent[];
	proof: { commands: readonly string[]; source?: string };
	rules: AgentRulesFiles;
	notify: { bell: boolean; desktop: boolean };
	motion: MotionMode;
	usage: ReadonlyArray<PlanUsage | undefined>;
}

export const INIT_CHOICES = [
	{ label: "1. Looks right, save to .relay/config", detail: "commit it to share with your team" },
	{ label: "2. Change something" },
] as const;

const LABEL = 10;
const INDENT = 12;

function labelled(label: string, body: string): string {
	return `  ${ink.dim(label.padEnd(LABEL))}${body}`;
}

/** The agents' row of marks and names: "✓ claude   your installed Claude Code · signed in · Claude Max". */
function agentLine(agent: ScreenAgent): string {
	const ready = agent.installed && agent.signedIn;
	const mark = ready ? ink.green("✓") : agent.installed ? ink.red("✗") : ink.dim("·");
	return `${mark} ${ink.text(agent.name.padEnd(9))}${ink.dim(agentDescription(agent))}`;
}

/** The ways a person is told, as decision 11 has them: the bell and the desktop, never a phone not yet built. */
export function notifyWays(notify: { bell: boolean; desktop: boolean }): string {
	const ways = [notify.bell ? "bell" : undefined, notify.desktop ? "desktop" : undefined].filter(Boolean);
	return ways.length === 0 ? "" : `→ ${ways.join(" + ")}`;
}

/** The screen's lines above the choice, at `width`. */
export function initSummaryLines(data: InitScreenData, width: number): string[] {
	const room = width - INDENT;
	const wrapIn = (text: string, paint: (text: string) => string) => hanging(text, room, 0, paint);
	const under = (lines: string[]) => lines.map((line) => `${" ".repeat(INDENT)}${line}`);
	const lines: string[] = [
		"",
		`${ink.green("●")} ${ink.text("Relay drives the coding agents you already use, signed in as you. Set this up once.")}`,
		"",
	];
	data.agents.forEach((agent, index) => {
		const line = agentLine(agent);
		lines.push(index === 0 ? labelled("Agents", line) : `${" ".repeat(INDENT)}${line}`);
	});
	const logins =
		room >= 74
			? [
					"Relay never reads or stores your logins. These runs use the same limits as",
					"Claude Code, claude.ai and ChatGPT. No API bill unless you turn one on.",
				].map((line) => ink.dim(line))
			: wrapIn(
					"Relay never reads or stores your logins. These runs use the same limits as Claude Code, claude.ai and ChatGPT. No API bill unless you turn one on.",
					ink.dim,
				);
	lines.push(...under(logins), "");
	const proof =
		data.proof.commands.length > 0
			? `${ink.text(data.proof.commands.join(" · "))}${ink.dim(
					`   ${data.proof.source ? `found in ${data.proof.source} · ` : ""}Relay runs them, not the agent`,
				)}`
			: ink.dim("none found · Relay runs them, not the agent");
	lines.push(labelled("Proof", proof));
	if (data.rules.agentsMd) {
		const synced = data.rules.claudeMd !== "own";
		lines.push(
			labelled(
				"Rules",
				`${ink.text("AGENTS.md")}   ${ink.dim(`one file for both agents${synced ? " · CLAUDE.md kept in sync" : ""}`)}`,
			),
		);
	}
	lines.push(
		"",
		labelled("Allowed", ink.text(RULES_ALLOWED.join(" · "))),
		labelled("Never", ink.text(RULES_NEVER.join(" · "))),
		...under(wrapIn("each agent works in its own sandboxed copy, with its own port and env", ink.dim)),
		"",
	);
	const budget = budgetLines();
	lines.push(labelled("Budget", budget.share), ...under([budget.reserve, budget.never]), "");
	const ways = notifyWays(data.notify);
	lines.push(
		labelled(
			"Tell me",
			`${ink.text("when a task is proven, stopped, has a question, or hits a limit")}${ways ? ` ${ink.dim(ways)}` : ""}`,
		),
		...under(
			wrapIn(
				`each names the task and agent, e.g. relay · #230 needs your answer (claude): "UTC or the viewer's timezone?"`,
				ink.dim,
			),
		),
	);
	const motionNote =
		data.motion === "full"
			? "(one spinner; /motion reduced or off)"
			: `(/motion ${data.motion === "off" ? "full or reduced" : "full or off"})`;
	lines.push(
		labelled(
			"Screen",
			`${ink.text("inline")} ${ink.dim("(your scrollback stays)")} ${ink.text(`· motion ${data.motion}`)} ${ink.dim(motionNote)} ${ink.text("· theme auto")} ${ink.dim("(follows your terminal)")}`,
		),
		"",
	);
	// A row wider than the screen goes on under its label column; nothing is cut.
	return lines.flatMap((line, index) => rewrap(line, width, index < 2 ? 2 : INDENT));
}

/** The boxed choice, `selected` green with ❯. */
export function initChoiceBox(selected: number, width: number): string[] {
	const inner = Math.max(10, width - 2);
	const row = (index: number) => {
		const choice = INIT_CHOICES[index];
		const on = index === selected;
		const head = `${on ? "❯" : " "} ${choice.label}`;
		const detail = "detail" in choice ? `   ${choice.detail}` : "";
		const used = 1 + visibleWidth(head) + visibleWidth(detail);
		const pad = " ".repeat(Math.max(0, inner - used));
		const text = on ? ink.green(head) : ink.text(head);
		return truncateToWidth(`${ink.green("│")} ${text}${ink.dim(detail)}${pad}${ink.green("│")}`, width, "");
	};
	return [ink.green(`╭${"─".repeat(inner)}╮`), row(0), row(1), ink.green(`╰${"─".repeat(inner)}╯`)];
}

/**
 * The row under the box: where, the keys, and the plan meter on the right. Decision 13: the T pages' form of the
 * status line, "scriptonia main · …", the repository bright and the branch after one space.
 */
export function initFootRow(data: InitScreenData, width: number): string {
	return splitRow(
		`${ink.white(data.repoName)} ${ink.dim(`${data.branch} · enter save · esc cancel`)}`,
		[ink.dim(meterLine(data.usage))],
		width,
	);
}

/** The whole screen below the command line. */
export function renderInitScreen(data: InitScreenData, selected: number, width: number): string[] {
	return [...initSummaryLines(data, width), ...initChoiceBox(selected, width), initFootRow(data, width)];
}

export type InitChoice = "save" | "change" | "cancel";

/** A key on the screen: the new selection, and the choice when the key makes one. */
export function initScreenKey(selected: number, key: string): { selected: number; choice?: InitChoice } {
	if (key === "\u001b" || key === "\u0003" || key === "q") return { selected, choice: "cancel" };
	if (key === "\u001b[A" || key === "k" || key === "\u001b[B" || key === "j")
		return { selected: selected === 0 ? 1 : 0 };
	if (key === "1") return { selected: 0, choice: "save" };
	if (key === "2") return { selected: 1, choice: "change" };
	if (key === "\r" || key === "\n") return { selected, choice: selected === 0 ? "save" : "change" };
	return { selected };
}
