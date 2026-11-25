/**
 * THE TASK CARD'S FOUR DRAWINGS (the canvas, 30 Oct 2026). One task before it starts is drawn four ways on the canvas,
 * and each is drawn here exactly, row for row, from a `TaskDraft`:
 *
 * - **C03, the card** (`cardView`): "● That's a task. Here's how I read it — …", a green box "Task upload-limits" with
 *   kind, difficulty, history, Requirements, assumed, proof, sandbox, scope, route (one row per agent: its model, its
 *   share of a 5-hour window, how it did here, whose plan) and budget; then the numbered question in a box of its own:
 *   "❯ 1. Yes, start both", "2. Edit the requirements first", "3. Just codex", "4. Queue it and keep chatting".
 * - **T06, the fields** (`fieldsView`): "Understood in 6s · Read …", the same facts as labelled rows, and the one-line
 *   question with spelled keys "Y yes   n no   c send as chat   e edit requirements   r change route   q queue it".
 * - **P1, the hand-off** (`handoffView`): "● Done means all four pass …", R1–Rn, "2 agents, one at a time · … the
 *   second only if the first fails Relay's checks" (D-116; the canvas's "try it separately · … the better proven result
 *   wins" with `meta.race`), each agent's 5-hour and weekly bars with this task's share and its reset, the rules in
 *   two lines, and "❯ 1. Go — I'll be away" / "2. Change what "done" means" in a green box.
 * - **T07, editing the requirements** (`editingView`): the card folds to one line, the answered question, the list with
 *   the selected line taking typing, "+ add a requirement", what changed and that the changed line is still testable,
 *   and the keys "↵ save and start   ↑↓ move   ⌫ on an empty line removes it   ctrl+g editor   esc back, …".
 *
 * Which one the chat shows is `task-card.ts`'s `chooseLayout`. Every word here is the canvas's; the data words (the
 * task's name, its requirements, the numbers) are the draft's. Colours by role (T00): green is the card's own frame and
 * Relay's proof, quiet is labels and hints, the agents are told apart by name and their own colour (codex blue, claude
 * amber), and the selected row is the selection tint.
 */

import { truncateToWidth, visibleWidth } from "@relay/tui";
import { resetClock } from "../../../core/plan-usage/status.js";
import {
	planName,
	planShareShortWords,
	planSharesShortWords,
	planShareWords,
	planTaskRuleWords,
	weeklyReserveWords,
	windowShareShortWords,
} from "../../../core/plan-usage/words.js";
import type { DraftRoute, TaskDraft } from "../../../core/tasks/draft.js";
import type { PlanProvider, PlanUsage, TaskRequirement } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";

/** The card's box is drawn on terminals at least this wide (C03 is 140 columns); narrower ones get T06's fields. */
export const CARD_BOX_MIN_WIDTH = 140;
/** The hand-off is drawn at P1's own 139 columns and up; narrower ones (T06 is drawn at 137) get T06's fields. */
export const HANDOFF_MIN_WIDTH = 139;

/** What a numbered choice does. */
export type CardChoice = "start" | "edit" | "start-first" | "queue";

export interface CardMenuItem {
	choice: CardChoice;
	words: string;
	hint?: string;
}

const NUMBER_WORDS = [
	"no",
	"one",
	"two",
	"three",
	"four",
	"five",
	"six",
	"seven",
	"eight",
	"nine",
	"ten",
	"eleven",
	"twelve",
];

/** "four" for 4; the digits past twelve. */
export function numberWord(count: number): string {
	return NUMBER_WORDS[count] ?? String(count);
}

/**
 * The route rows the card draws (20 Nov 2026): a row that says the same agent on the same model as one above it is said
 * once. On Relay's models the second row is the model that tries again only if a check fails; when it is the same model
 * there is nothing new to say, so "Start 2 agents" never stands on two identical lines.
 */
export function shownRoute(draft: TaskDraft): DraftRoute[] {
	const seen = new Set<string>();
	return draft.route.filter((row) => {
		const key = `${row.agent}\0${row.model ?? ""}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** How many agents a task starts (20 Nov 2026): agents by name, so Relay's own agent trying again is still one. */
export function agentCount(draft: TaskDraft): number {
	return new Set(draft.route.map((row) => row.agent)).size;
}

/**
 * Relay's own agent's route row words: on Relay's models, the model that writes it ("Relay's own agent, on GLM-4.7"),
 * then the one that tries again ("Kimi K2 tries again only if a check fails"); else the chat's own AI.
 */
function relayRouteWords(row: DraftRoute, index: number): string {
	if (!row.model) return "Relay's own agent, on the AI this chat uses";
	return index === 0 ? `Relay's own agent, on ${row.model}` : `${row.model} tries again only if a check fails`;
}

const KIND_MANY: Record<string, string> = {
	bug: "bug fixes",
	feature: "features",
	refactor: "refactors",
	test: "test tasks",
	docs: "docs changes",
	chore: "chores",
	other: "tasks",
};

/** "Claude" or "ChatGPT": whose plan, as the canvas names it (a route row with no plan is Claude's). */
function planWord(provider: PlanProvider | undefined): string {
	return planName(provider ?? "claude");
}

/** "A task pauses at 25% of a 5-hour window": the plan's rule as a sentence. */
function pauseRuleSentence(): string {
	const rule = planTaskRuleWords();
	return `${rule.charAt(0).toUpperCase()}${rule.slice(1)}`;
}

function providerOf(row: DraftRoute): PlanProvider | undefined {
	return row.plan?.provider ?? (row.agent === "claude" || row.agent === "codex" ? row.agent : undefined);
}

const text = (words: string) => theme.fg("text", words);
const quiet = (words: string) => theme.fg("muted", words);
const faint = (words: string) => theme.fg("dim", words);
const green = (words: string) => theme.fg("success", words);
const strong = (words: string) => theme.bold(theme.fg("text", words));
/** The cursor cell: reverse video, written directly so it shows whatever colour support chalk detected. */
const cursor = (words: string) => `\x1b[7m${words}\x1b[27m`;

/** An agent's name in its own colour: codex blue, claude amber, Relay's own plain. */
export function agentName(agent: string): string {
	if (agent === "codex") return theme.fg("mdLink", agent);
	if (agent === "claude") return theme.fg("warning", agent);
	return text(agent);
}

function pad(words: string, width: number): string {
	return words + " ".repeat(Math.max(0, width - visibleWidth(words)));
}

/** Cut to the width with an ellipsis; nothing wraps (T00 rule 7). */
export function cutLine(line: string, width: number): string {
	return visibleWidth(line) <= width ? line : truncateToWidth(line, width, "…");
}

/** "store is Redis (already a dependency)": the plain part as text, the bracket quiet. */
function withAside(words: string): string {
	const at = words.indexOf(" (");
	if (at <= 0 || !words.endsWith(")")) return text(words);
	return `${text(words.slice(0, at))} ${quiet(words.slice(at + 1))}`;
}

/** The person's message as the chat shows it once sent: on the selected tint across the whole row (C03, P1). */
export function requestRow(request: string, width: number): string {
	const body = cutLine(` ${request}`, Math.max(1, width - 1));
	const fill = " ".repeat(Math.max(0, width - 1 - visibleWidth(body)));
	return theme.bg("selectedBg", `${quiet("›")}${text(body)}${fill}`);
}

/** A rounded box: `title` in its top rule, every row padded to the width, the frame in `frame`'s colour. */
export function box(
	rows: readonly string[],
	width: number,
	frame: (words: string) => string,
	title?: string,
): string[] {
	const inner = Math.max(1, width - 4);
	const top = title
		? `${frame("╭─")}${title}${frame(`${"─".repeat(Math.max(0, width - 3 - visibleWidth(title)))}╮`)}`
		: frame(`╭${"─".repeat(Math.max(0, width - 2))}╮`);
	const body = rows.map((row) => `${frame("│")} ${pad(cutLine(row, inner), inner)} ${frame("│")}`);
	return [top, ...body, frame(`╰${"─".repeat(Math.max(0, width - 2))}╯`)];
}

/** Where an inferred mark starts: column `at` when the line's own words end three short of it, else three after them. */
function markAfter(lead: number, words: string, at: number): number {
	const end = lead + visibleWidth(words);
	return end + 3 <= at ? at : end + 3;
}

function heading(draft: TaskDraft): string {
	const count = numberWord(draft.requirements.length);
	const things = draft.requirements.length === 1 ? "this one thing" : `these ${count} things`;
	return draft.understanding.edited
		? `Your requirements. Relay itself will test exactly ${things}, on a clean copy.`
		: `That's a task. Here's how I read it — Relay itself will test exactly ${things}, on a clean copy.`;
}

/** The first clause of a lesson: C03 shows "Redis only through lib/redis" where T06 shows the whole sentence. */
function firstClause(words: string): string {
	return words.split(/,\s|;\s/u)[0] ?? words;
}

// ── C03 ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * How a hard task's two agents work (D-116, 17 Nov 2026): one at a time, the second only if the first fails Relay's
 * checks; at once, the first proven stopping the other, only with `meta.race`. `short` is T06's fields form.
 */
export function raceWords(draft: TaskDraft, short = false): string {
	if (draft.race) return short ? "the first to pass stops the other" : "the first agent to pass stops the other";
	return short ? "the second only if the first fails" : "one agent first, the other only if it fails Relay's checks";
}

/** C03's numbered question: start both, edit first, just the first agent, queue it. */
export function cardMenu(draft: TaskDraft): CardMenuItem[] {
	const agents = draft.route.filter((row) => row.agent !== "relay");
	const items: CardMenuItem[] = [];
	if (agents.length >= 2) {
		const minutes = Math.max(...agents.map((row) => row.minutes ?? draft.minutes));
		const shares = planSharesShortWords(
			[...agents]
				.sort((left, right) => (providerOf(left) === "claude" ? -1 : providerOf(right) === "claude" ? 1 : 0))
				.filter((row) => row.estimatePct !== undefined)
				.map((row) => [providerOf(row) ?? "claude", row.estimatePct ?? 0] as const),
			{ about: true },
		);
		items.push({
			choice: "start",
			words: agents.length === 2 ? "Yes, start both" : `Yes, start all ${numberWord(agents.length)}`,
			hint: `~${minutes} min${shares ? ` · ${shares}` : ""}`,
		});
		items.push({ choice: "edit", words: "Edit the requirements first" });
		const first = agents[0];
		if (first) items.push({ choice: "start-first", words: `Just ${first.agent}`, hint: oneAgentHint(first, draft) });
	} else {
		const only = agents[0];
		items.push({ choice: "start", words: "Yes, start it", ...(only ? { hint: oneAgentHint(only, draft) } : {}) });
		items.push({ choice: "edit", words: "Edit the requirements first" });
	}
	items.push({ choice: "queue", words: "Queue it and keep chatting" });
	return items;
}

function oneAgentHint(row: DraftRoute, draft: TaskDraft): string {
	const minutes = `~${row.minutes ?? draft.minutes} min`;
	return row.estimatePct === undefined
		? minutes
		: `${minutes} · ${planShareWords(providerOf(row) ?? "claude", row.estimatePct, { about: true })}`;
}

/** "Start 2 agents on upload-limits?" */
function startQuestion(draft: TaskDraft): string {
	const count = agentCount(draft);
	return `Start ${count} ${count === 1 ? "agent" : "agents"} on ${draft.name}?`;
}

/** C03: the heading, the green card, and the numbered question in its own box (`selected` is the ❯ row). */
export function cardView(draft: TaskDraft, width: number, selected: number): string[] {
	const label = (name: string) => quiet(pad(name, 12));
	const rows: string[] = [];
	const difficulty = [draft.size, draft.touches].filter((each): each is string => Boolean(each));
	rows.push(
		`${label("kind")}${text(pad(draft.profile.kind, 19))}${label("difficulty")}${text(draft.profile.difficulty)}${difficulty.length > 0 ? ` ${quiet(`· ${difficulty.join(" · ")}`)}` : ""}`,
	);
	const similar = draft.understanding.similar;
	const lesson = draft.understanding.lessons[0];
	if (similar || lesson) {
		const tasks = similar
			? text(`${similar.count} similar ${similar.count === 1 ? "task" : "tasks"} here`)
			: undefined;
		const lessonWords = lesson ? `${quiet(tasks ? "· lesson:" : "lesson:")} ${text(firstClause(lesson))}` : undefined;
		rows.push(`${label("history")}${[tasks, lessonWords].filter(Boolean).join(" ")}`);
	}
	rows.push("");
	rows.push(strong("Requirements"));
	for (const requirement of draft.requirements) {
		const lead = `  ${green(pad(requirement.id, 4))}`;
		if (!requirement.inferred) {
			rows.push(`${lead}${text(requirement.text)}`);
			continue;
		}
		const at = markAfter(8, requirement.text, 60);
		rows.push(
			`${lead}${text(requirement.text)}${" ".repeat(at - 8 - visibleWidth(requirement.text))}${quiet(`from ${requirement.inferred.source}`)}`,
		);
	}
	rows.push("");
	for (const [index, assumption] of draft.understanding.assumptions.entries()) {
		rows.push(`${label(index === 0 ? "assumed" : "")}${withAside(assumption)}`);
	}
	const proof = draft.proof && draft.proof.length > 0 ? draft.proof.join(" · ") : "your tests";
	rows.push(
		`${label("checks")}${text(`Relay runs ${proof} on the final commit`)} ${quiet("· not the agent · in a clean copy")}`,
	);
	const base = draft.baseBranch ?? "main";
	rows.push(
		`${label("where")}${text(`one copy of ${base} per agent`)} ${quiet(`· own port and env · no internet, no ~ or .env${draft.snapshot?.green ? ` · tests pass on ${base}` : ""}`)}`,
	);
	rows.push(
		`${label("scope")}${text("edit code and tests")} ${quiet("· never:")} ${text(`add packages, push to ${base}`)} ${quiet("· anything else → it asks you")}`,
	);
	for (const [index, row] of shownRoute(draft).entries()) {
		rows.push(`${label(index === 0 ? "route" : "")}${routeRow(row, index, draft)}`);
	}
	const planned = draft.route.filter((row) => row.estimatePct !== undefined);
	if (planned.length > 0) {
		const many = draft.route.length > 1;
		rows.push(`${label("budget")}${text(pauseRuleSentence())} ${quiet(`· ${weeklyReserveWords()}`)}`);
		rows.push(
			`${label("")}${quiet(`${many ? `${raceWords(draft)} · ` : ""}no extra usage, no weaker model without asking`)}`,
		);
	}
	const lines = [`${green("●")} ${text(heading(draft))}`];
	lines.push(...box(rows, width, green, `${theme.bold(green("Task"))} ${theme.fg("text", draft.name)}`));
	const menu = cardMenu(draft).map((item, index) => {
		const words = `${index + 1}. ${item.words}`;
		const hint = item.hint ? quiet(item.hint) : "";
		if (index === selected) return `${pad(green(`❯ ${words}`), 45)}${hint}`;
		return `${pad(`  ${text(words)}`, 45)}${hint}`;
	});
	lines.push(...box([strong(startQuestion(draft)), ...menu], width, faint));
	return lines.map((line) => cutLine(line, width));
}

/** C03's route row: " codex  gpt-6.1-sol    ~10% of 5h   5 of 6 proven on features here · your ChatGPT plan". */
function routeRow(row: DraftRoute, index: number, draft: TaskDraft): string {
	if (row.agent === "relay") return ` ${agentName("relay")}  ${quiet(relayRouteWords(row, index))}`;
	// The name is a chip one cell in from the label column; the model starts two after it, the share at one column.
	const model = pad(row.model ?? "", Math.max(1, 20 - row.agent.length));
	const share = pad(row.estimatePct === undefined ? "" : windowShareShortWords(row.estimatePct, { about: true }), 13);
	const said: string[] = [];
	if (row.record) {
		said.push(
			index === 0
				? `${row.record.proven} of ${row.record.of} passed on ${KIND_MANY[draft.profile.kind] ?? "tasks"} here`
				: `${row.record.proven} of ${row.record.of}`,
		);
	}
	if (index === 1 && draft.profile.difficulty === "hard") said.push("second agent for hard tasks");
	said.push(`your ${planWord(providerOf(row))} plan`);
	return ` ${agentName(row.agent)}  ${text(`${model}${share}`)}${quiet(said.join(" · "))}`;
}

// ── T06 ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** "Understood in 6s · Read src/api/upload.ts, src/lib/redis.ts +3 · Claude under 1% of 5h". */
function understoodWords(draft: TaskDraft, withRead: boolean, full: boolean): string {
	const seconds = Math.max(1, Math.round(draft.tookMs / 1000));
	const parts = [`Understood in ${seconds}s`];
	if (withRead && draft.read.length > 0) {
		const shown = full ? draft.read : draft.read.slice(0, 2);
		const more = !full && draft.read.length > 2 ? ` +${draft.read.length - 2}` : "";
		parts.push(`Read ${shown.join(", ")}${more}`);
	}
	if (draft.readShare) {
		parts.push(planShareShortWords(draft.readShare.provider, draft.readShare.pct, { underOne: true }));
	}
	return parts.join(" · ");
}

/** The person's message as T06 and T07 show it: one bright row. */
function plainRequestRow(request: string, width: number): string {
	return cutLine(theme.bold(text(`› ${request}`)), width);
}

/** T06's one question with its spelled keys. */
export function fieldsQuestion(draft: TaskDraft, width: number): string {
	const count = agentCount(draft);
	const ask = `? Start ${count > 1 ? `${count} agents` : "it"} with these requirements?`;
	const keys = (pairs: Array<[string, string]>) =>
		pairs.map(([key, verb]) => `${strong(key)} ${quiet(verb)}`).join("   ");
	const full = keys([
		["Y", "yes"],
		["n", "no"],
		["c", "send as chat"],
		["e", "edit requirements"],
		["r", "change route"],
		["q", "queue it"],
	]);
	const line = `${strong(ask)}   ${full}${cursor(" ")}`;
	if (visibleWidth(line) <= width) return line;
	const short = keys([
		["Y", "yes"],
		["n", "no"],
		["c", "chat"],
		["e", "edit"],
		["r", "route"],
		["q", "queue"],
	]);
	const shortLine = `${strong(ask)}  ${short}`;
	if (visibleWidth(shortLine) <= width) return shortLine;
	// Narrower still (80 columns), r goes unsaid before the no or the chat would; it still works, as `r` says.
	const shortest = keys([
		["Y", "yes"],
		["n", "no"],
		["c", "chat"],
		["e", "edit"],
		["q", "queue"],
	]);
	return cutLine(`${strong(ask)}  ${shortest}`, width);
}

/** T06: the understood line, the labelled fields, and (when `question`) the one question. */
export function fieldsView(
	draft: TaskDraft,
	width: number,
	options: { request?: boolean; question?: boolean; fullRead?: boolean } = {},
): string[] {
	const lines: string[] = [];
	if (options.request !== false) lines.push(plainRequestRow(draft.request, width), "");
	lines.push(
		quiet(
			`${understoodWords(draft, true, options.fullRead === true)}${draft.read.length > 0 ? " · ctrl+o full transcript" : ""}`,
		),
	);
	lines.push("");
	const label = (name: string) => `  ${quiet(pad(name, 14))}`;
	lines.push(`${label("Kind")}${text(draft.profile.kind)}`);
	const aside = [draft.size, draft.touches].filter((each): each is string => Boolean(each)).join(" · ");
	lines.push(
		`${label("Difficulty")}${text(pad(draft.profile.difficulty, aside ? 15 : 0))}${aside ? quiet(aside) : ""}`,
	);
	const similar = draft.understanding.similar;
	if (similar) {
		lines.push(
			`${label("History")}${text(`${similar.count} similar ${similar.count === 1 ? "task" : "tasks"} in this repo`)}`,
		);
	}
	for (const lesson of draft.understanding.lessons.slice(0, 2)) lines.push(`${label("Lesson")}${text(lesson)}`);
	lines.push("");
	lines.push(
		`  ${strong(pad("Requirements", 14))}${quiet("Relay runs tests for each of these itself, on a clean copy · the agent's word doesn't count")}`,
	);
	const markAt = 8 + Math.max(0, ...draft.requirements.map((each) => visibleWidth(each.text))) + 3;
	for (const requirement of draft.requirements) {
		const words = `    ${pad(requirement.id, 4)}${requirement.text}`;
		if (!requirement.inferred) {
			lines.push(text(words));
			continue;
		}
		lines.push(`${text(pad(words, markAt))}${quiet(`inferred · ${requirement.inferred.source}`)}`);
	}
	if (draft.understanding.assumptions.length > 0) {
		lines.push("");
		for (const [index, assumption] of draft.understanding.assumptions.entries()) {
			lines.push(`${label(index === 0 ? "Assumed" : "")}${withAside(assumption)}`);
		}
	}
	lines.push("");
	const base = draft.baseBranch ?? "main";
	if (draft.snapshot) {
		const said = `ready${draft.snapshot.green ? ` · tests pass on ${base}` : ""}`;
		lines.push(`${label("Setup")}${text(said)}${draft.snapshot.cached ? ` ${quiet("· cached")}` : ""}`);
	}
	for (const [index, row] of shownRoute(draft).entries()) {
		lines.push(`${label(index === 0 ? "Route" : "")}${fieldsRouteRow(row, index, draft)}`);
	}
	if (draft.route.some((row) => row.estimatePct !== undefined)) {
		const many = draft.route.length > 1;
		lines.push(`${label("")}${quiet(`${planTaskRuleWords()}${many ? ` · ${raceWords(draft, true)}` : ""}`)}`);
	}
	lines.push(
		`${label("Scope")}${text("edit code and tests")} ${quiet(`· never ${base}, ~, .env, new packages or the internet`)}`,
	);
	lines.push(`${label("")}${quiet("anything else becomes a question for you; it won't stop and wait mid-run")}`);
	if (options.question !== false) lines.push("", fieldsQuestion(draft, width));
	return lines.map((line) => cutLine(line, width));
}

/** T06's route row: "codex          gpt-6.1-sol    ~10% of 5h   ChatGPT Pro · 5 of 6 proven on features here". */
function fieldsRouteRow(row: DraftRoute, index: number, draft: TaskDraft): string {
	if (row.agent === "relay") return `${text(pad("relay", 15))}${quiet(relayRouteWords(row, index))}`;
	const share = row.estimatePct === undefined ? "" : windowShareShortWords(row.estimatePct, { about: true });
	const said = [row.plan?.name ?? `your ${planWord(providerOf(row))} plan`];
	if (row.record) {
		said.push(
			index === 0
				? `${row.record.proven} of ${row.record.of} passed on ${KIND_MANY[draft.profile.kind] ?? "tasks"} here`
				: `${row.record.proven} of ${row.record.of}`,
		);
	}
	return `${text(`${pad(row.agent, 15)}${pad(row.model ?? "", 15)}${pad(share, 13)}`)}${quiet(said.join(" · "))}`;
}

// ── P1 ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A bar of `cells` cells, filled to `pct` (rounding up from six tenths of a cell, as the canvas draws 34% and 18%). */
export function usageBar(pct: number, cells: number): string {
	const filled = Math.max(0, Math.min(cells, Math.floor((pct / 100) * cells + 0.4)));
	return `${quiet("█".repeat(filled))}${faint("░".repeat(cells - filled))}`;
}

/** P1's choices. */
export const HANDOFF_MENU: readonly CardMenuItem[] = [
	{ choice: "start", words: "Go — I'll be away" },
	{ choice: "edit", words: 'Change what "done" means' },
];

/** P1: what done means, who tries it, what of each plan it may use, the rules, and the two choices. */
export function handoffView(draft: TaskDraft, width: number, selected: number, now: number): string[] {
	const lines: string[] = [requestRow(draft.request, width), ""];
	const count = numberWord(draft.requirements.length);
	const all =
		draft.requirements.length === 1
			? "it passes"
			: draft.requirements.length === 2
				? "both pass"
				: `all ${count} pass`;
	lines.push(`${green("●")} ${text(`Done means ${all} in tests that Relay runs itself, on a clean copy:`)}`);
	lines.push("");
	for (const requirement of draft.requirements) {
		const lead = `    ${strong(pad(requirement.id, 4))}`;
		if (!requirement.inferred) {
			lines.push(`${lead}${text(requirement.text)}`);
			continue;
		}
		const at = markAfter(8, requirement.text, 60);
		lines.push(
			`${lead}${text(requirement.text)}${" ".repeat(at - 8 - visibleWidth(requirement.text))}${quiet(`inferred from ${requirement.inferred.source}`)}`,
		);
	}
	lines.push("");
	const agents = draft.route.filter((row) => row.agent !== "relay");
	const minutes = Math.max(draft.minutes, ...agents.map((row) => row.minutes ?? 0));
	const who =
		agents.length > 1
			? draft.race
				? `${agents.length} agents try it separately · about ${minutes} minutes · the better result that passes wins`
				: // D-116: one attempt first; the second only if it fails Relay's checks.
					`${agents.length} agents, one at a time · about ${minutes} minutes · the second only if the first fails Relay's checks`
			: agents.length === 1
				? `${agents[0]?.agent} tries it · about ${minutes} minutes · only work that passes Relay's checks counts`
				: `Relay's own agent tries it · about ${minutes} minutes · only work that passes Relay's checks counts`;
	lines.push(`  ${quiet(who)}`);
	if (agents.length > 0) {
		lines.push("");
		const ordered = [...agents].sort((left, right) =>
			providerOf(left) === "claude" ? -1 : providerOf(right) === "claude" ? 1 : 0,
		);
		for (const row of ordered) {
			const usage = draft.usage?.find((each) => each.provider === providerOf(row));
			lines.push(`  ${strong(pad(row.agent, 9))}${usageRow(usage, row, now)}`);
		}
		lines.push(
			`  ${quiet(`${pauseRuleSentence()}. If a limit runs out, work is saved and it resumes after the reset.`)}`,
		);
	}
	lines.push("");
	const base = draft.baseBranch ?? "main";
	lines.push(
		`  ${quiet(`Same rules as always: its own copy · branch and draft PR · never ${base}, secrets, packages, internet.`)}`,
	);
	lines.push(`  ${quiet("If it has a question, it asks you. It won't guess, and it won't wait on you.")}`);
	lines.push("");
	const menu = HANDOFF_MENU.map((item, index) =>
		index === selected ? green(`❯ ${index + 1}. ${item.words}`) : `  ${text(`${index + 1}. ${item.words}`)}`,
	);
	lines.push(...box(menu, width, green));
	return lines.map((line) => cutLine(line, width));
}

/** "5-hour █████░░░░░░░░░ 34%   weekly ███████░░░░░░ 52%   this task ~15% · resets 21:00". */
function usageRow(usage: PlanUsage | undefined, row: DraftRoute, now: number): string {
	const five = usage?.fiveHourPct;
	const week = usage?.weekPct;
	const fiveWords =
		five === undefined
			? `${faint("░".repeat(14))} ${text(pad("?", 3))}`
			: `${usageBar(five, 14)} ${text(pad(`${Math.round(five)}%`, 3))}`;
	const weekWords =
		week === undefined
			? `${faint("░".repeat(13))} ${text(pad("?", 3))}`
			: `${usageBar(week, 13)} ${text(pad(`${Math.round(week)}%`, 3))}`;
	const tail = [
		row.estimatePct === undefined ? undefined : `this task ~${row.estimatePct}%`,
		usage?.resetsAt && usage.resetsAt > now ? `resets ${resetClock(usage.resetsAt)}` : undefined,
	].filter(Boolean);
	return `${text("5-hour")} ${fiveWords}   ${text("weekly")} ${weekWords}   ${quiet(tail.join(" · "))}`;
}

// ── T07 ───────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface EditingState {
	texts: string[];
	/** The selected line; `texts.length` is "+ add a requirement". */
	index: number;
	/** What changed against the list before the edit: "R4  now limits anonymous uploads to 5 per minute". */
	changed: string[];
	/** The changed lines restated as tests: "R4 is still testable: 6th anonymous upload in 60s from one IP returns 429". */
	checked: string[];
}

/** T07's keys, in the input slot. */
export function editingKeys(width: number): string {
	const keys = (pairs: Array<[string, string]>) =>
		pairs.map(([key, verb]) => `${strong(key)} ${quiet(verb)}`).join("   ");
	const full = keys([
		["↵", "save and start"],
		["↑↓", "move"],
		["⌫", "on an empty line removes it"],
		["ctrl+g", "editor"],
		["esc", "back, edits kept as a draft"],
	]);
	if (visibleWidth(full) <= width) return full;
	return cutLine(
		keys([
			["↵", "save, start"],
			["↑↓", "move"],
			["⌫", "empty line removes"],
			["esc", "back"],
		]),
		width,
	);
}

/** T07: the card folded to one line, the answered question, and the list being edited. */
export function editingView(draft: TaskDraft, state: EditingState, width: number): string[] {
	const lines: string[] = [plainRequestRow(draft.request, width), ""];
	lines.push(quiet(`${understoodWords(draft, false, false)} · ${draft.profile.kind} · ${draft.profile.difficulty}`));
	lines.push("");
	const count = agentCount(draft);
	lines.push(`${strong(`? Start ${count > 1 ? `${count} agents` : "it"} with these requirements?`)} ${quiet("e")}`);
	lines.push("");
	lines.push(
		`${strong(pad("Requirements", 14))}${quiet("editing · each line is one thing Relay will test itself, on a clean copy")}`,
	);
	lines.push("");
	for (const [index, words] of state.texts.entries()) {
		const id = `R${index + 1}`;
		if (index === state.index) {
			lines.push(
				`${theme.bg("selectedBg", text(`  › ${pad(id, 4)}${words}`))}${cursor(" ")}${theme.bg("selectedBg", " ")}`,
			);
		} else {
			lines.push(text(`    ${pad(id, 4)}${words}`));
		}
	}
	const onAdd = state.index === state.texts.length;
	lines.push(
		onAdd
			? `${theme.bg("selectedBg", text(`  › ${pad("+", 4)}`))}${cursor(" ")}${theme.bg("selectedBg", " ")}`
			: `    ${quiet(`${pad("+", 4)}add a requirement`)}`,
	);
	if (state.changed.length > 0 || state.checked.length > 0) {
		lines.push("");
		for (const each of state.changed) lines.push(`  ${quiet(pad("changed", 10))}${text(each)}`);
		for (const each of state.checked) lines.push(`  ${quiet(pad("checked", 10))}${text(each)}`);
	}
	lines.push("");
	lines.push(`  ${quiet("Agents haven't started. None of your plan has gone to code yet.")}`);
	lines.push("", editingKeys(width));
	return lines.map((line) => cutLine(line, width));
}

/** The requirements as the person last left them, for T07's "changed" lines, by position. */
export function changedWords(before: readonly TaskRequirement[], texts: readonly string[]): string[] {
	const out: string[] = [];
	const count = Math.max(before.length, texts.length);
	for (let index = 0; index < count; index++) {
		const old = before[index]?.text;
		const now = texts[index]?.replace(/\s+/gu, " ").trim();
		const id = `R${index + 1}`;
		if (old !== undefined && now !== undefined && now.length > 0 && old !== now) out.push(`${pad(id, 4)}now ${now}`);
		else if (old === undefined && now) out.push(`${pad(id, 4)}added: ${now}`);
		else if (old !== undefined && !now) out.push(`${pad(id, 4)}removed: ${old}`);
	}
	return out;
}
