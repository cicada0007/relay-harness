/**
 * WHAT RELAY LEARNED (C12; wave 2 C-h, 30 Oct 2026). After a task's pull request is merged (`/merge`, which records
 * the outcome and proposes lessons, D-108), one card goes into the chat:
 *
 *     Relay learned · from upload-limits
 *     Outcome     merged after your edits · PR #231 · 0 existing tests changed · used codex 11% · claude 9% of 5h
 *                 recorded in .relay/outcomes.jsonl · one line per agent · stays on this machine
 *
 *     Router · hard features · this repo                proven
 *       codex                                     5/6 → 6/7
 *       claude                                    5/8 → 5/9
 *     Next hard feature here: codex + claude, on your plans.
 *
 *     Lesson proposed · from your edit to PR #231 · src/middleware/rateLimit.ts:16
 *       "Put numeric limits in config/limits.ts, not inline."
 *       Both agents would see this in AGENTS.md on every task in scriptonia. Remove it any time with /lessons.
 *
 *     Keep this lesson?
 *     ❯ 1. Yes
 *       2. Yes, but let me reword it
 *       3. No — that edit was a one-off
 *
 * - **Outcome** is the picked agent's last line in `.relay/outcomes.jsonl` (`taskLearned`), with what the board says
 *   about its proof and plan usage. Never dollars.
 * - **Router** is each agent's proven count on this kind of task in this repository, before this task and with it,
 *   from the same file (the router's own lines, said for a person). The "Next" line is the router's learned table
 *   (`<queue>/meta/router.json`) when it has chosen a set for this kind and difficulty; otherwise it is left out.
 * - **Lessons** are the ones proposed from this task, one at a time. 1 accepts it (`acceptLesson`: written to
 *   AGENTS.md, CLAUDE.md kept in sync), 2 opens a one-line field with its words to change and accepts those, 3 drops
 *   it (`dropLesson`; nothing changes). Esc leaves it proposed: it waits in /lessons. A wording the lesson checks refuse
 *   says why, and the field stays open.
 * - The card follows the files while it is the last thing in the chat: lessons the model writes a moment after the
 *   merge appear on it. Once anything is said after it, it stops taking keys; what it showed stays.
 *
 * It finds merges itself: on each board it reads the repository's outcome lines, and a task newly merged since the
 * chat started (or with new lessons proposed from it) gets its card. Lessons only exist while lessons for arms are on
 * (`RELAY_META`), so with them off there is nothing to read and no card.
 */

import { join } from "node:path";
import { queueDirFor, type RepoIdentity, resolveRepoIdentity } from "@relay/supervisor";
import { type Component, type Focusable, Input, matchesKey, truncateToWidth, visibleWidth } from "@relay/tui";
import type { TaskBoard } from "../../../cli/task-verbs.js";
import { usageWords } from "../../../cli/task-words.js";
import { getAgentDir } from "../../../config.js";
import {
	acceptLesson,
	agentName,
	dropLesson,
	lessonSourceWords,
	listLessons,
	type RepoLesson,
	type RepoOutcome,
	readRepoOutcomes,
	taskLearned,
} from "../../../core/meta/lessons/index.js";
import { readRouterTable } from "../../../core/meta/router/learn.js";
import { cellWords } from "../../../core/meta/router/table.js";
import type { TaskDifficulty, TaskKind } from "../../../core/meta/types.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatSurface, ChatSurfaceHost, ChatSurfacePart } from "./chat-surface.js";

/** The outcome words that mean the person merged it. */
const MERGED = new Set<RepoOutcome["outcome"]>(["merged", "merged after edits"]);
/** The files are read at most this often while the chat runs. */
const READ_EVERY_MS = 2_000;
const LABEL = 12;

/** Everything the card reads and changes. Real ones are the lessons API and the router's table; tests give fakes. */
export interface LearnedPorts {
	/** The repository's root here, or undefined outside one. */
	repoDir(): Promise<string | undefined>;
	outcomes(repoDir: string): RepoOutcome[];
	proposed(repoDir: string): RepoLesson[];
	learned(repoDir: string, taskId: string): { outcomes: RepoOutcome[]; proposed: RepoLesson[] };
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
		return {
			agent,
			before,
			after: { proven: before.proven + now.filter((line) => line.proven).length, of: before.of + now.length },
		};
	});
}

/** "merged after your edits · PR #231 · 0 existing tests changed · used codex 11% · claude 9% of 5h". */
export function outcomeWords(lines: readonly RepoOutcome[], view: TaskView | undefined): string {
	const picked = lines.find((line) => line.picked) ?? lines[0];
	const parts: string[] = [];
	if (picked) {
		parts.push(picked.outcome === "merged after edits" ? "merged after your edits" : picked.outcome);
		parts.push(`${picked.agent}'s attempt`);
		const pr = picked.pr ?? view?.pullRequest?.number;
		if (pr !== undefined) parts.push(`PR #${pr}`);
		if (picked.requirements) parts.push(`${picked.requirements.met} of ${picked.requirements.of} requirements`);
	}
	const touched = view?.proof?.testsTouched;
	if (touched !== undefined) parts.push(`${touched} existing ${touched === 1 ? "test" : "tests"} changed`);
	const usage = view ? usageWords(view.arms) : "";
	if (usage) parts.push(`used ${usage}`);
	return parts.join(" · ");
}

function cutTo(text: string, width: number): string {
	if (width <= 0) return "";
	return visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
}

function padTo(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

function joinNames(names: readonly string[]): string {
	return names.join(" + ");
}

type Mode = "choose" | "reword" | "done";

/** The card for one merged task. */
export class LearnedCard implements Component, Focusable {
	focused = false;
	private outcomes: RepoOutcome[] = [];
	private all: RepoOutcome[] = [];
	private proposed: RepoLesson[] = [];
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

	render(width: number): string[] {
		this.isOpen();
		this.input.focused = this.focused && this.mode === "reword";
		const wide = width >= 100;
		const lines: string[] = [
			"",
			theme.bold(theme.fg("text", `Relay learned · from ${this.view?.name ?? this.taskId}`)),
		];
		const outcome = outcomeWords(this.outcomes, this.view);
		const label = (word: string) => theme.fg("muted", padTo(word, LABEL));
		if (outcome) lines.push(`${label("Outcome")}${theme.fg("text", outcome)}`);
		lines.push(
			`${" ".repeat(LABEL)}${theme.fg("dim", "recorded in .relay/outcomes.jsonl · one line per agent · stays on this machine")}`,
		);
		const rows = routerRows(this.all, this.taskId);
		const first = this.outcomes[0];
		if (first && rows.length > 0) {
			const column = wide ? 40 : 26;
			lines.push(
				"",
				`${theme.fg("text", padTo(`Router · ${cellWords(first.kind, first.difficulty)} · this repo`, column + 2))}${theme.fg("muted", "proven")}`,
			);
			for (const row of rows) {
				const change = `${row.before.proven}/${row.before.of} → ${row.after.proven}/${row.after.of}`;
				lines.push(`  ${theme.fg("text", padTo(row.agent, column))}${theme.fg("text", change)}`);
			}
			if (this.next && this.next.length > 0) {
				lines.push(
					theme.fg("dim", `Next ${cellWords(first.kind, first.difficulty, "one")} here: ${joinNames(this.next)}.`),
				);
			}
		}
		for (const answer of this.answered) lines.push("", answer);
		const lesson = this.current();
		if (lesson && this.mode !== "done") {
			const of = this.proposed.length > 1 ? ` · 1 of ${this.proposed.length}` : "";
			const agents = [...new Set(this.outcomes.map((line) => line.agent))];
			const who = agents.length === 2 ? "Both agents" : agents.length > 2 ? "Every agent" : "The agents";
			lines.push(
				"",
				`${theme.bold(theme.fg("text", "Lesson proposed"))}${theme.fg("muted", ` · ${lessonSourceWords(lesson)}${of}`)}`,
				`  ${theme.fg("text", `"${lesson.text}"`)}`,
				`  ${theme.fg("dim", `${who} would see this in AGENTS.md on every task in ${this.repoName}. Remove it any time with /lessons.`)}`,
			);
			if (this.frozen) {
				lines.push(`  ${theme.fg("dim", "It waits in /lessons.")}`);
			} else if (this.mode === "reword") {
				lines.push("", theme.fg("text", "Your words, one sentence:"));
				const field = this.input.render(Math.max(10, width - 4));
				lines.push(...field.map((line) => `  ${line}`));
				if (this.problem) lines.push(`  ${theme.fg("error", this.problem)}`);
				lines.push(`  ${theme.fg("dim", "enter keep it in these words · esc back")}`);
			} else {
				const one = lesson.source.kind === "edit" ? "No — that edit was a one-off" : "No — that was a one-off";
				const choices = ["Yes", "Yes, but let me reword it", one];
				lines.push("", theme.fg("text", "Keep this lesson?"));
				for (const [index, choice] of choices.entries()) {
					const mark = index === this.selected ? theme.fg("accent", "❯") : " ";
					const text = `${index + 1}. ${choice}`;
					lines.push(`${mark} ${index === this.selected ? theme.fg("accent", text) : theme.fg("text", text)}`);
				}
				if (this.problem) lines.push(`  ${theme.fg("error", this.problem)}`);
				lines.push(`  ${theme.fg("dim", "↑↓ choose · enter confirm · esc later (it waits in /lessons)")}`);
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
				`${theme.fg("success", "✓")} ${theme.fg("text", `Kept "${kept.text}"`)}${theme.fg("dim", " · written to AGENTS.md, CLAUDE.md kept in sync · every later task here sees it")}`,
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
			this.answered.push(theme.fg("dim", `· Dropped "${dropped.text}" · nothing changes`));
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
 * again; their lessons wait in /lessons.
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
			const stopKeys = surface.addKeyHandler({
				id: "learned.choices",
				handle(data, context) {
					if (!card || !context.editorEmpty) return false;
					return card.handleKey(data);
				},
			});
			return () => {
				stopped = true;
				stopKeys();
				stopBoard();
			};
		},
	};
}
