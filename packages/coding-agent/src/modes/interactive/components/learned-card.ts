/**
 * WHAT RELAY LEARNED (C12; wave 2 C-h, drawn as the canvas draws it 30 Oct 2026). After a task is merged (`/merge`: its
 * pull request on GitHub, or with no GitHub its branch on this machine; either records the outcome and proposes lessons,
 * D-109), one card goes into the chat:
 *
 *     ╭─Relay learned · from upload-limits──────────────────────────────────────────────────────────────────────╮
 *     │ Outcome     merged after 1 edit you asked for (60 → LIMITS.uploadWindowSec) · 0 existing tests changed · … │
 *     │ recorded in .relay/outcomes.jsonl · one line per agent · stays on this machine                           │
 *     │ ──────────────────────────────────────────────────────────────────────────────────────────────────────── │
 *     │ Router · features · TypeScript · this repo               Lesson proposed · from your edit               │
 *     │                                                                                                          │
 *     │                        proven       usage per proven     "Put numeric limits in config/limits.ts,       │
 *     │  codex    ██████████░  5/6 → 6/7    ~9% of 5h             not inline."                                   │
 *     │  claude   ███████░░░░  5/8 → 5/9    ~14% of 5h  ✗ stopped                                               │
 *     │                                                          Both agents would see this in AGENTS.md on every │
 *     │ Next hard feature here: still codex + claude, on your plans. task in scriptonia. Remove it any time …    │
 *     ╰──────────────────────────────────────────────────────────────────────────────────────────────────────────╯
 *     ╭──────────────────────────────────────────────────────────────────────────────────────────────────────────╮
 *     │ Keep this lesson?                                                                                        │
 *     │ ❯ 1. Yes                                                                                                 │
 *     │   2. Yes, but let me reword it                                                                           │
 *     │   3. No — that edit was a one-off                                                                        │
 *     ╰──────────────────────────────────────────────────────────────────────────────────────────────────────────╯
 *
 * with "↑↓ choose · enter confirm · esc later (it waits in /lessons)" on the status line while it asks.
 *
 * - **Outcome** is the picked agent's last line in `.relay/outcomes.jsonl` (`taskLearned`): "merged after N edits you
 *   asked for" when the person asked for changes on the task (their follow-ups and their own edit, as its evidence
 *   records them), with the change a proposed lesson came from; then what the board says about its proof and plan
 *   usage. Never dollars.
 * - **Router** is each agent's proven count on this kind of task in this repository, before this task and with it,
 *   from the same file, as a bar of 11 cells (the share proven with it, rounded up) and "5/6 → 6/7", and its plan usage
 *   per proven task where the lines carry it. The "Next" line is the router's learned table (`<queue>/meta/router.json`)
 *   when it has chosen a set for this kind and difficulty: "still" when that set is the one that ran, "on your plans"
 *   when every agent ran on a plan; otherwise it is left out.
 * - **Lessons** are the ones proposed from this task, one at a time. 1 accepts it (`acceptLesson`: written to
 *   AGENTS.md, CLAUDE.md kept in sync), 2 opens a one-line field with its words to change and accepts those, 3 drops
 *   it (`dropLesson`; nothing changes). Esc leaves it proposed: it waits in /lessons. A wording the lesson checks refuse
 *   says why, and the field stays open.
 * - The card follows the files while it is the last thing in the chat: lessons the model writes a moment after the
 *   merge appear on it. Once anything is said after it, it stops taking keys; what it showed stays.
 * - From 110 columns the router and the lesson sit side by side, as drawn; narrower, the lesson goes under the router.
 *
 * It finds merges itself: on each board it reads the repository's outcome lines, and a task newly merged since the
 * chat started (or with new lessons proposed from it) gets its card. Lessons only exist while lessons for arms are on
 * (`RELAY_META`), so with them off there is nothing to read and no card.
 */

import { join } from "node:path";
import { queueDirFor, type RepoIdentity, resolveRepoIdentity } from "@relay/supervisor";
import {
	type Component,
	type Focusable,
	Input,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@relay/tui";
import type { TaskBoard } from "../../../cli/task-verbs.js";
import { getAgentDir } from "../../../config.js";
import {
	acceptLesson,
	agentName,
	dropLesson,
	lessonSourceShort,
	listLessons,
	type RepoLesson,
	type RepoOutcome,
	readRepoOutcomes,
	taskLearned,
} from "../../../core/meta/lessons/index.js";
import { readRouterTable } from "../../../core/meta/router/learn.js";
import { cellWords } from "../../../core/meta/router/table.js";
import type { TaskDifficulty, TaskKind } from "../../../core/meta/types.js";
import { windowShareShortWords } from "../../../core/plan-usage/words.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { type ThemeColor, theme } from "../theme/theme.js";
import type { ChatSurface, ChatSurfaceHost, ChatSurfacePart } from "./chat-surface.js";

/** The outcome words that mean the person merged it. */
const MERGED = new Set<RepoOutcome["outcome"]>(["merged", "merged after edits"]);
/** The files are read at most this often while the chat runs. */
const READ_EVERY_MS = 2_000;
/** "Outcome" and its value (C12). */
const LABEL = 12;
/** A router bar's cells (C12: "██████████░"). */
const BAR = 11;
/** The canvas wraps a proposed lesson's words at this many columns (C12: `"Put numeric limits in config/limits.ts,`). */
const QUOTE_WIDTH = 42;
/** From this width the router and the lesson sit side by side (C12); narrower, one under the other. */
const SIDE_BY_SIDE = 110;
/** The status line's words while the card asks (C12). */
export const LEARNED_KEYS = "↑↓ choose · enter confirm · esc later (it waits in /lessons)";

/** Everything the card reads and changes. Real ones are the lessons API and the router's table; tests give fakes. */
export interface LearnedPorts {
	/** The repository's root here, or undefined outside one. */
	repoDir(): Promise<string | undefined>;
	outcomes(repoDir: string): RepoOutcome[];
	proposed(repoDir: string): RepoLesson[];
	/** The task's lines and proposed lessons, and how many changes the person asked for on it (`taskLearned`). */
	learned(repoDir: string, taskId: string): { outcomes: RepoOutcome[]; proposed: RepoLesson[]; asked?: number };
	accept(repoDir: string, id: string, text?: string): RepoLesson;
	drop(repoDir: string, id: string): RepoLesson;
	/** The agents the router's learned table now starts for this kind and difficulty, when it has chosen. */
	routerNext?(kind: TaskKind, difficulty: TaskDifficulty): Promise<string[] | undefined>;
}

/** The real ports for the repository at `cwd`. */
export function lessonsPorts(cwd: () => string): LearnedPorts {
	let identity: Promise<RepoIdentity | undefined> | undefined;
	const here = () => {
		identity ??= resolveRepoIdentity(cwd()).catch(() => undefined);
		return identity;
	};
	return {
		repoDir: async () => (await here())?.path,
		outcomes: (repoDir) => readRepoOutcomes(repoDir),
		proposed: (repoDir) => listLessons(repoDir).proposed,
		learned: (repoDir, taskId) => taskLearned(repoDir, taskId),
		accept: (repoDir, id, text) => acceptLesson(repoDir, id, text === undefined ? {} : { text }).lesson,
		drop: (repoDir, id) => dropLesson(repoDir, id).lesson,
		async routerNext(kind, difficulty) {
			const found = await here();
			if (!found) return undefined;
			// The same folder `relay queue` and the task verbs use for this repository's queue.
			const table = readRouterTable(queueDirFor(join(getAgentDir(), "supervisor"), found));
			const cell = table?.cells.find((each) => each.kind === kind && each.difficulty === difficulty);
			const set = cell?.sets.find((each) => each.key === cell.best);
			return set ? set.arms.map((arm) => agentName(arm.harness)) : undefined;
		},
	};
}

/** One agent's proven count on this kind of task here: before the task, and with it. */
export interface RouterRow {
	agent: string;
	before: { proven: number; of: number };
	after: { proven: number; of: number };
	/** Its plan usage per proven task here, with this one, where the lines carry usage (C12 "~9% of 5h"). */
	usagePerProven?: number;
	/** Its attempt on this task was stopped (C12 "✗ stopped"). */
	stopped?: boolean;
	/** Its attempt is the task's (picked). */
	picked?: boolean;
}

/** C12's router table, from the repository's outcome lines. Empty when the task has none. */
export function routerRows(all: readonly RepoOutcome[], taskId: string): RouterRow[] {
	const mine = all.filter((line) => line.task === taskId);
	const kind = mine[0]?.kind;
	if (!kind) return [];
	const others = all.filter((line) => line.task !== taskId && line.kind === kind);
	const agents = [...new Set(mine.map((line) => line.agent))];
	return agents.map((agent) => {
		const theirs = others.filter((line) => line.agent === agent);
		const before = { proven: theirs.filter((line) => line.proven).length, of: theirs.length };
		const now = mine.filter((line) => line.agent === agent);
		const after = { proven: before.proven + now.filter((line) => line.proven).length, of: before.of + now.length };
		const used = [...theirs, ...now].filter((line) => line.usage5hPct !== undefined);
		const usage = used.reduce((sum, line) => sum + (line.usage5hPct ?? 0), 0);
		return {
			agent,
			before,
			after,
			...(used.length > 0 && after.proven > 0 ? { usagePerProven: Math.round(usage / after.proven) } : {}),
			...(now.some((line) => line.outcome === "stopped") ? { stopped: true } : {}),
			...(now.some((line) => line.picked) ? { picked: true } : {}),
		};
	});
}

/** How the canvas names an agent in usage words: "codex 13% · Claude 9%". */
function usageName(agent: string): string {
	return agent === "claude" ? "Claude" : agent;
}

/** "used codex 13% · Claude 9%" (C12), from the task's agents, else from the outcome lines. */
function usedWords(lines: readonly RepoOutcome[], view: TaskView | undefined): string {
	const fromView = (view?.arms ?? []).filter((arm) => arm.usage5hPct !== undefined);
	const parts =
		fromView.length > 0
			? fromView.map((arm) => `${usageName(arm.name)} ${arm.usage5hPct}%`)
			: lines
					.filter((line) => line.usage5hPct !== undefined)
					.map((line) => `${usageName(line.agent)} ${line.usage5hPct}%`);
	return parts.length > 0 ? `used ${parts.join(" · ")}` : "";
}

/** The change a proposed lesson came from, for the outcome line: "60 → LIMITS.uploadWindowSec". */
function changeOf(proposed: readonly RepoLesson[]): string | undefined {
	for (const lesson of proposed) {
		const part = lesson.source.detail?.split(" · ").find((each) => each.includes("→"));
		if (part) return part.trim();
	}
	return undefined;
}

/**
 * C12's Outcome, in two parts: what happened ("merged after 1 edit you asked for"), and the rest, said quieter
 * ("(60 → LIMITS.uploadWindowSec) · 0 existing tests changed · used codex 13% · Claude 9%").
 */
export function outcomeParts(
	lines: readonly RepoOutcome[],
	view: TaskView | undefined,
	options: { asked?: number; proposed?: readonly RepoLesson[] } = {},
): { head: string; rest: string } {
	const picked = lines.find((line) => line.picked) ?? lines[0];
	const asked = options.asked ?? 0;
	let head = "";
	const rest: string[] = [];
	if (picked) {
		if (MERGED.has(picked.outcome) && asked > 0) {
			head = `merged after ${asked} ${asked === 1 ? "edit" : "edits"} you asked for`;
			const change = changeOf(options.proposed ?? []);
			if (change) rest.push(`(${change})`);
		} else {
			head = picked.outcome === "merged after edits" ? "merged after your edits" : picked.outcome;
		}
	}
	const touched = view?.proof?.testsTouched;
	const tail: string[] = [];
	if (touched !== undefined) tail.push(`${touched} existing ${touched === 1 ? "test" : "tests"} changed`);
	const used = usedWords(lines, view);
	if (used) tail.push(used);
	const quiet = [rest.join(" "), tail.join(" · ")].filter(Boolean);
	return { head, rest: quiet.length === 2 ? `${quiet[0]} · ${quiet[1]}` : (quiet[0] ?? "") };
}

/** The outcome as one line of words, for anything that says it plainly. */
export function outcomeWords(
	lines: readonly RepoOutcome[],
	view: TaskView | undefined,
	options: { asked?: number; proposed?: readonly RepoLesson[] } = {},
): string {
	const { head, rest } = outcomeParts(lines, view, options);
	if (!head) return rest;
	return rest ? `${head}${rest.startsWith("(") ? " " : " · "}${rest}` : head;
}

/** The colour an agent is drawn in on the card (C12: codex blue, claude amber); any other agent quiet. */
export function agentColour(agent: string): ThemeColor {
	if (agent === "codex") return "mdLink";
	if (agent === "claude") return "warning";
	return "muted";
}

function cutTo(text: string, width: number): string {
	if (width <= 0) return "";
	return visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
}

function padTo(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

const white = (text: string) => theme.bold(theme.fg("text", text));
const dim = (text: string) => theme.fg("muted", text);

/** The plural noun for a kind of task: "features" (C12's router heading). */
function kindNoun(kind: TaskKind, difficulty: TaskDifficulty): string {
	return cellWords(kind, difficulty).slice(difficulty.length + 1);
}

/** Lines in a box: `╭─title───╮`, `│ line │`, `╰───╯`, at exactly `width`. */
function boxed(width: number, colour: ThemeColor, lines: readonly string[], title?: string): string[] {
	const inner = Math.max(1, width - 4);
	const edge = (text: string) => theme.fg(colour, text);
	const head = title ?? "";
	const top = `${edge("╭─")}${head}${edge(`${"─".repeat(Math.max(0, width - 3 - visibleWidth(head)))}╮`)}`;
	return [
		top,
		...lines.map((line) => `${edge("│")} ${padTo(cutTo(line, inner), inner)} ${edge("│")}`),
		edge(`╰${"─".repeat(Math.max(0, width - 2))}╯`),
	];
}

/** A lesson's words wrapped at `width`, the second line under the first word (C12). */
function quoteLines(text: string, width: number): string[] {
	const wrapped = wrapTextWithAnsi(`"${text}"`, Math.max(10, width - 1));
	return wrapped.map((line, index) => white(index === 0 ? line : ` ${line.trimStart()}`));
}

type Mode = "choose" | "reword" | "done";

/** The card for one merged task. */
export class LearnedCard implements Component, Focusable {
	focused = false;
	private outcomes: RepoOutcome[] = [];
	private all: RepoOutcome[] = [];
	private proposed: RepoLesson[] = [];
	private asked = 0;
	private answered: string[] = [];
	private next: string[] | undefined;
	private selected = 0;
	private mode: Mode = "choose";
	private problem: string | undefined;
	private frozen = false;
	private readonly input = new Input();

	constructor(
		private readonly host: ChatSurfaceHost,
		private readonly ports: LearnedPorts,
		private readonly repoDir: string,
		readonly taskId: string,
		private readonly repoName: string,
		private view: TaskView | undefined,
	) {
		this.input.onSubmit = (value) => this.accept(value);
		this.input.onEscape = () => this.backToChoices();
		this.reload();
	}

	/** Reads the task's lines and proposed lessons again, while it is live. */
	reload(view?: TaskView): void {
		if (this.frozen) return;
		if (view) this.view = view;
		try {
			const learned = this.ports.learned(this.repoDir, this.taskId);
			this.outcomes = learned.outcomes;
			this.proposed = learned.proposed;
			this.asked = learned.asked ?? 0;
			this.all = this.ports.outcomes(this.repoDir);
		} catch {
			// A file that cannot be read leaves the card as it was.
		}
		if (this.mode === "done" && this.proposed.length > 0) this.mode = "choose";
		if (this.mode !== "reword" && this.proposed.length === 0 && this.answered.length > 0) this.mode = "done";
		this.host.requestRender();
	}

	/** Asks the router's table once for the "Next" line. */
	async loadRouterNext(): Promise<void> {
		const line = this.outcomes[0];
		if (!line || !this.ports.routerNext) return;
		this.next = await this.ports.routerNext(line.kind, line.difficulty).catch(() => undefined);
		this.host.requestRender();
	}

	current(): RepoLesson | undefined {
		return this.proposed[0];
	}

	/** Takes keys while a lesson waits for an answer and nothing came after it in the chat. */
	isOpen(): boolean {
		if (!this.frozen && !this.host.isLatestInChat(this)) this.freeze();
		return !this.frozen && this.mode !== "done" && this.current() !== undefined;
	}

	freeze(): void {
		if (this.frozen) return;
		this.frozen = true;
		if (this.focused) this.host.focusEditor();
	}

	/** True while "Keep this lesson?" waits for 1, 2 or 3. */
	asksChoice(): boolean {
		return this.isOpen() && this.mode === "choose";
	}

	/** A key from the chat while the prompt is empty. True when the card took it. */
	handleKey(data: string): boolean {
		if (!this.isOpen() || this.mode !== "choose") return false;
		if (matchesKey(data, "escape")) {
			this.later();
			return true;
		}
		if (matchesKey(data, "up")) {
			this.selected = (this.selected + 2) % 3;
			this.host.requestRender();
			return true;
		}
		if (matchesKey(data, "down")) {
			this.selected = (this.selected + 1) % 3;
			this.host.requestRender();
			return true;
		}
		const pick = matchesKey(data, "enter") ? this.selected : /^[1-3]$/u.test(data) ? Number(data) - 1 : -1;
		if (pick < 0) return false;
		this.selected = pick;
		if (pick === 0) this.accept();
		else if (pick === 1) this.reword();
		else this.drop();
		return true;
	}

	/** While rewording, the field has the keyboard. */
	handleInput(data: string): void {
		if (this.mode !== "reword") {
			this.host.focusEditor();
			return;
		}
		this.input.handleInput(data);
		this.host.requestRender();
	}

	/** The router's side: heading, column names, one row per agent, the "Next" line. */
	private routerLines(): string[] {
		const first = this.outcomes[0];
		const rows = routerRows(this.all, this.taskId);
		if (!first || rows.length === 0) return [];
		const language = this.all.find((line) => line.task === this.taskId && line.language)?.language;
		const heading = [kindNoun(first.kind, first.difficulty), ...(language ? [language] : []), "this repo"].join(
			" · ",
		);
		const lines = [
			`${white("Router")} ${dim(`· ${heading}`)}`,
			"",
			dim(`${" ".repeat(23)}${padTo("proven", 13)}usage per proven`),
		];
		for (const row of rows) {
			const colour = agentColour(row.agent);
			const filled = row.after.of > 0 ? Math.min(BAR, Math.ceil((row.after.proven / row.after.of) * BAR)) : 0;
			const bars = `${theme.fg(colour, "█".repeat(filled))}${theme.fg("dim", "░".repeat(BAR - filled))}`;
			const after = `${row.after.proven}/${row.after.of}`;
			const usage =
				row.usagePerProven !== undefined ? windowShareShortWords(row.usagePerProven, { about: true }) : "";
			lines.push(
				[
					" ",
					theme.bold(theme.fg(colour, padTo(row.agent, 9))),
					bars,
					"  ",
					theme.fg("text", `${row.before.proven}/${row.before.of} →`),
					" ",
					row.picked ? white(after) : theme.fg("text", after),
					" ".repeat(Math.max(1, 7 - after.length)),
					row.picked ? white(usage) : theme.fg("text", usage),
					row.stopped ? `  ${dim("✗ stopped")}` : "",
				].join(""),
			);
		}
		if (this.next && this.next.length > 0) {
			const ran = new Set(this.outcomes.map((line) => line.agent));
			const same = this.next.length === ran.size && this.next.every((name) => ran.has(name));
			const arms = this.view?.arms ?? [];
			const onPlans = arms.length > 0 && arms.every((arm) => arm.plan !== undefined);
			lines.push(
				"",
				dim(
					`Next ${cellWords(first.kind, first.difficulty, "one")} here: ${same ? "still " : ""}${this.next.join(" + ")}${onPlans ? ", on your plans" : ""}.`,
				),
			);
		}
		return lines;
	}

	/** The lesson's side: heading, its words, and who would see it. */
	private lessonLines(width: number): string[] {
		const lesson = this.current();
		if (!lesson || this.mode === "done") return [];
		const of = this.proposed.length > 1 ? ` · 1 of ${this.proposed.length}` : "";
		const agents = [...new Set(this.outcomes.map((line) => line.agent))];
		const who = agents.length === 2 ? "Both agents" : agents.length > 2 ? "Every agent" : "The agents";
		const first = `${who} would see this in AGENTS.md on every`;
		const second = `task in ${this.repoName}. Remove it any time with /lessons.`;
		const note =
			visibleWidth(first) <= width && visibleWidth(second) <= width
				? [first, second]
				: wrapTextWithAnsi(`${first} ${second}`, width);
		return [
			`${white("Lesson proposed")}${dim(` · ${lessonSourceShort(lesson)}${of}`)}`,
			"",
			...quoteLines(lesson.text, Math.min(QUOTE_WIDTH, width)),
			"",
			...note.map((line) => dim(line)),
		];
	}

	render(width: number): string[] {
		this.isOpen();
		this.input.focused = this.focused && this.mode === "reword";
		const inner = Math.max(1, width - 4);
		const { head, rest } = outcomeParts(this.outcomes, this.view, { asked: this.asked, proposed: this.proposed });
		const body: string[] = [];
		if (head || rest) {
			const gap = head ? (rest.startsWith("(") ? " " : " · ") : "";
			body.push(`${white(padTo("Outcome", LABEL))}${theme.fg("text", head)}${rest ? dim(`${gap}${rest}`) : ""}`);
		}
		body.push(dim("recorded in .relay/outcomes.jsonl · one line per agent · stays on this machine"));
		const router = this.routerLines();
		const sideBySide = width >= SIDE_BY_SIDE;
		const left = Math.floor(inner / 2);
		const lesson = this.lessonLines(sideBySide ? inner - left - 2 : inner);
		if (router.length > 0 || lesson.length > 0) {
			body.push(theme.fg("dim", "─".repeat(inner)));
			if (sideBySide) {
				const rows = Math.max(router.length, lesson.length);
				for (let index = 0; index < rows; index++) {
					body.push(`${padTo(cutTo(router[index] ?? "", left), left)}  ${lesson[index] ?? ""}`);
				}
			} else {
				body.push(...router);
				if (router.length > 0 && lesson.length > 0) body.push("");
				body.push(...lesson);
			}
		}
		for (const answer of this.answered) body.push("", answer);
		const title = `${theme.bold(theme.fg("success", "Relay learned"))}${dim(` · from ${this.view?.name ?? this.taskId}`)}`;
		const lines = boxed(width, "success", body, title);
		if (this.current() && this.mode !== "done") {
			if (this.frozen) {
				lines.push(`  ${dim("It waits in /lessons.")}`);
			} else if (this.mode === "reword") {
				const field = this.input.render(Math.max(10, inner));
				lines.push(
					...boxed(width, "dim", [
						white("Your words, one sentence:"),
						...field,
						...(this.problem ? [theme.fg("error", this.problem)] : []),
						dim("enter keep it in these words · esc back"),
					]),
				);
			} else {
				const lessonNow = this.current()!;
				const one = lessonNow.source.kind === "edit" ? "No — that edit was a one-off" : "No — that was a one-off";
				const choices = ["Yes", "Yes, but let me reword it", one];
				lines.push(
					...boxed(width, "dim", [
						white("Keep this lesson?"),
						...choices.map((choice, index) =>
							index === this.selected
								? theme.fg("success", `❯ ${index + 1}. ${choice}`)
								: `  ${theme.fg("text", `${index + 1}. ${choice}`)}`,
						),
						...(this.problem ? [theme.fg("error", this.problem)] : []),
					]),
				);
			}
		}
		return lines.map((line) => cutTo(line, width));
	}

	invalidate(): void {}

	private accept(text?: string): void {
		const lesson = this.current();
		if (!lesson) return;
		try {
			const kept = this.ports.accept(this.repoDir, lesson.id, text);
			this.problem = undefined;
			this.answered.push(
				`${theme.fg("success", "✓")} ${theme.fg("text", `Kept "${kept.text}"`)}${dim(" · written to AGENTS.md, CLAUDE.md kept in sync")}`,
			);
			this.afterAnswer();
		} catch (error) {
			this.problem = error instanceof Error ? error.message : String(error);
			this.host.requestRender();
		}
	}

	private drop(): void {
		const lesson = this.current();
		if (!lesson) return;
		try {
			const dropped = this.ports.drop(this.repoDir, lesson.id);
			this.problem = undefined;
			this.answered.push(dim(`· Dropped "${dropped.text}" · nothing changes`));
			this.afterAnswer();
		} catch (error) {
			this.problem = error instanceof Error ? error.message : String(error);
			this.host.requestRender();
		}
	}

	private reword(): void {
		const lesson = this.current();
		if (!lesson) return;
		this.mode = "reword";
		this.problem = undefined;
		this.input.setValue(lesson.text);
		this.input.handleInput("\x05");
		this.host.focus(this);
		this.host.requestRender();
	}

	private backToChoices(): void {
		this.mode = "choose";
		this.problem = undefined;
		this.host.focusEditor();
		this.host.requestRender();
	}

	private later(): void {
		this.freeze();
		this.host.requestRender();
	}

	private afterAnswer(): void {
		const wasRewording = this.mode === "reword";
		this.selected = 0;
		this.mode = "choose";
		this.reload();
		if (this.proposed.length === 0) this.mode = "done";
		if (wasRewording) this.host.focusEditor();
		this.host.requestRender();
	}
}

/** Tasks the card is for: merged (by the outcome lines), or with lessons proposed from them. */
export function learnedTaskIds(outcomes: readonly RepoOutcome[], proposed: readonly RepoLesson[]): string[] {
	const ids = new Set<string>();
	for (const line of outcomes) if (MERGED.has(line.outcome)) ids.add(line.task);
	for (const lesson of proposed) if (lesson.source.taskId) ids.add(lesson.source.taskId);
	return [...ids];
}

/**
 * The part: on each board (at most every `READ_EVERY_MS`), reads the outcome lines and proposed lessons, and puts a
 * card into the chat for each task newly merged since the chat started. Those merged before it started are not shown
 * again; their lessons wait in /lessons. While the latest card asks, the status line says its keys.
 */
export function learnedPart(options: { ports?: (host: ChatSurfaceHost) => LearnedPorts } = {}): ChatSurfacePart {
	return {
		id: "learned",
		install(surface: ChatSurface, host: ChatSurfaceHost) {
			const ports = (options.ports ?? ((each: ChatSurfaceHost) => lessonsPorts(() => each.cwd())))(host);
			let repoDir: string | undefined;
			let seen: Set<string> | undefined;
			let readAt = Number.NEGATIVE_INFINITY;
			let card: LearnedCard | undefined;
			let stopped = false;
			const ready = ports
				.repoDir()
				.catch(() => undefined)
				.then((dir) => {
					repoDir = dir;
					if (!dir) return;
					try {
						seen = new Set(learnedTaskIds(ports.outcomes(dir), ports.proposed(dir)));
					} catch {
						seen = new Set();
					}
				});
			const look = (board: TaskBoard | undefined) => {
				if (stopped || !repoDir || !seen) return;
				const now = host.now();
				if (now - readAt < READ_EVERY_MS) return;
				readAt = now;
				const viewOf = (taskId: string) => board?.views.find((view) => view.id === taskId);
				if (card) card.reload(viewOf(card.taskId));
				let fresh: string[];
				try {
					fresh = learnedTaskIds(ports.outcomes(repoDir), ports.proposed(repoDir)).filter((id) => !seen?.has(id));
				} catch {
					return;
				}
				for (const taskId of fresh) {
					seen.add(taskId);
					card?.freeze();
					card = new LearnedCard(host, ports, repoDir, taskId, board?.repo ?? "this repository", viewOf(taskId));
					host.appendToChat(card);
					void card.loadRouterNext();
				}
			};
			void ready.then(() => look(host.board()));
			const stopBoard = surface.onBoard(look);
			// "Keep this lesson?" answers to "yes", "no" and its digits typed into the prompt (1 Nov 2026).
			let cardAt = 0;
			let asked: LearnedCard | undefined;
			const stopPrompt = surface.addPrompt({
				id: "learned",
				asking: () => card?.asksChoice() === true,
				askedAt: () => {
					if (card && asked !== card) {
						asked = card;
						cardAt = host.now();
					}
					return cardAt;
				},
				keys: () => [
					{ key: "1", yes: true, words: ["keep"] },
					{ key: "2", words: ["reword"] },
					{ key: "3", no: true, words: ["drop"] },
				],
				answer: (key) => {
					card?.handleKey(key);
				},
				state: () => (card ? `${card.asksChoice()}` : "none"),
			});
			const stopKeys = surface.addKeyHandler({
				id: "learned.choices",
				handle(data, context) {
					if (!card || !context.editorEmpty) return false;
					return card.handleKey(data);
				},
			});
			const stopStatus = surface.addStatusSegment({
				id: "learned.keys",
				side: "keys",
				order: 40,
				render: () => (card?.isOpen() ? dim(LEARNED_KEYS) : undefined),
			});
			return () => {
				stopped = true;
				stopPrompt();
				stopKeys();
				stopBoard();
				stopStatus();
			};
		},
	};
}
