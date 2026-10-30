/**
 * THE TASK CARD AND ITS GATE (C03, T06, T07, T20; wave 2 C-b, 30 Oct 2026). When a chat message reads as a task, the
 * chat does not send it to its own agent: it reads it the way Relay will test it and shows the card, inline, in the
 * chat:
 *
 *     ● That's a task. Here's how I read it — Relay itself will test exactly these 4 things, on a clean copy.
 *
 *     Task upload-limits
 *       Kind          feature
 *       Difficulty    hard           ~4 files
 *       History       2 similar tasks in this repo · 1 proven
 *       Lesson        Redis only through lib/redis, never a client per request
 *
 *       Requirements  Relay runs tests for each of these itself, on a clean copy · the agent's word doesn't count
 *         R1  11th POST /api/upload in 60s from one user returns 429
 *         R4  anonymous uploads are limited by IP                      inferred · src/api/upload.ts:31
 *       Assumed       store is Redis (already a dependency)
 *       Route         codex     ~10% of 5h   ChatGPT Pro
 *                     claude    ~15% of 5h   Claude Max
 *                     up to 25% of a 5-hour window each, then it pauses · the first proven stops the other
 *
 *     ? Start 2 agents with these requirements?   Y yes   n keep chatting   e edit requirements   r change route   q queue it
 *
 * - **Never auto-start** (T20). Nothing is added to the queue until the person says Y or q. `n` sends the message to the
 *   chat as it was, so asking was never a cost; Esc puts it back in the prompt, as a draft.
 * - **e edits the requirements inline** (T07): the selected line takes typing, ↑↓ move, ⌫ on an empty line removes it,
 *   the last row adds one, ↵ saves and starts, Esc goes back to the question with the edits kept. A changed list is the
 *   person's: no line of it is inferred unless it is word for word what Relay inferred.
 * - **r** says how the route is chosen: the router picks at the start, from what was proven here (`relay router`).
 * - **Starting** goes through the queue (`task-card-ports.ts`): Y adds the task and starts the queue's run, attached to
 *   this chat; q only adds it. Home and the status line show it from the next board.
 * - Once answered the card stays in the scrollback as it was, with the answer in place of the question.
 * - **80×24**: labels narrow, requirement lines wrap under their number rather than being cut (they are what the person
 *   says yes to), every other row is cut, and the question spells shorter keys.
 */

import {
	type Component,
	decodeKittyPrintable,
	type Focusable,
	matchesKey,
	motionClock,
	runningGlyph,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@relay/tui";
import { APP_NAME } from "../../../config.js";
import { PLAN_TASK_SHARE_PCT, PLAN_WEEK_RESERVE_PCT } from "../../../core/plan-usage/budget.js";
import {
	editDraft,
	looksLikeTask,
	requirementChanges,
	type TaskDraft,
	understandRequest,
} from "../../../core/tasks/draft.js";
import type { TaskRequirement } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatSurface, ChatSurfaceHost, ChatSurfacePart } from "./chat-surface.js";
import type { TaskStartPorts } from "./task-card-ports.js";

/** From this width the card has its wide label column and inferred marks on the right. */
export const CARD_WIDE = 100;

type Phase =
	| { kind: "understanding" }
	| { kind: "gate"; note?: string }
	| { kind: "editing"; texts: string[]; index: number }
	| { kind: "starting"; how: "start" | "queue" }
	| { kind: "settled"; line: string }
	| { kind: "failed"; line: string };

export interface TaskCardDeps {
	/** Reads the request the way Relay will test it. */
	understand(request: string): Promise<TaskDraft>;
	start: TaskStartPorts;
	/** Sends the message to the chat's own agent as it was typed (`n keep chatting`). */
	sendToChat(text: string): void;
}

/** One task card in the chat. */
export class TaskCard implements Component, Focusable {
	focused = false;
	private phase: Phase = { kind: "understanding" };
	private draft: TaskDraft | undefined;
	/** The list before the person's edit, for T07's "changed R4 …" lines. */
	private original: TaskRequirement[] | undefined;
	private tick = 0;
	private stopClock: (() => void) | undefined;
	private readonly startedAt: number;

	constructor(
		private readonly host: ChatSurfaceHost,
		readonly request: string,
		private readonly deps: TaskCardDeps,
	) {
		this.startedAt = host.now();
	}

	/** Reads the request, then asks. */
	async open(): Promise<void> {
		this.stopClock = motionClock.subscribe((tick) => {
			this.tick = tick.tick;
			if (tick.mode === "full" || tick.timers) this.host.requestRender();
		});
		try {
			this.draft = await this.deps.understand(this.request);
			this.phase = { kind: "gate" };
		} catch (error) {
			this.phase = {
				kind: "failed",
				line: `I couldn't read that as a task: ${messageOf(error)}. It's back in the prompt.`,
			};
			this.host.setEditorText(this.request);
		} finally {
			this.stopClock?.();
			this.stopClock = undefined;
		}
		this.host.requestRender();
	}

	/** The draft as it stands, once read. */
	current(): TaskDraft | undefined {
		return this.draft;
	}

	state(): Phase["kind"] {
		return this.phase.kind;
	}

	/** True while the card waits for the person: it has the keyboard then. */
	isOpen(): boolean {
		return this.phase.kind === "understanding" || this.phase.kind === "gate" || this.phase.kind === "editing";
	}

	handleInput(data: string): void {
		if (this.phase.kind === "gate") this.gateKey(data);
		else if (this.phase.kind === "editing") this.editKey(data, this.phase);
		else if (this.phase.kind === "understanding" && (matchesKey(data, "escape") || matchesKey(data, "ctrl+c"))) {
			this.back();
		}
	}

	render(width: number): string[] {
		const lines: string[] = ["", cut(`${theme.fg("muted", "›")} ${theme.fg("text", this.request)}`, width), ""];
		const draft = this.draft;
		if (this.phase.kind === "understanding") {
			const seconds = Math.floor((this.host.now() - this.startedAt) / 1000);
			const glyph = theme.fg("working", runningGlyph(this.tick));
			lines.push(
				cut(
					`${glyph} ${theme.fg("text", "That reads as a task.")} ${theme.fg("dim", `Reading it the way Relay will test it · ${seconds}s · esc back to chat`)}`,
					width,
				),
			);
			return lines;
		}
		if (!draft) {
			if (this.phase.kind === "failed") lines.push(cut(theme.fg("warning", this.phase.line), width));
			return lines;
		}
		lines.push(...this.cardLines(draft, width));
		lines.push("");
		switch (this.phase.kind) {
			case "gate":
				lines.push(cut(this.question(draft, width), width));
				if (this.phase.note) {
					for (const line of wrapTextWithAnsi(theme.fg("dim", this.phase.note), Math.max(10, width - 2))) {
						lines.push(cut(`  ${line}`, width));
					}
				}
				break;
			case "editing":
				lines.push(...this.editLines(this.phase, width));
				break;
			case "starting":
				lines.push(
					cut(
						theme.fg("dim", this.phase.how === "start" ? `Starting ${draft.name}…` : `Queueing ${draft.name}…`),
						width,
					),
				);
				break;
			case "settled":
				lines.push(cut(this.phase.line, width));
				break;
			case "failed":
				lines.push(cut(theme.fg("warning", this.phase.line), width));
				break;
		}
		return lines.map((line) => truncateToWidth(line, width, ""));
	}

	invalidate(): void {}

	dispose(): void {
		this.stopClock?.();
		this.stopClock = undefined;
	}

	/** The card's body: T06's fields, C03's wording. */
	private cardLines(draft: TaskDraft, width: number): string[] {
		const wide = width >= CARD_WIDE;
		const label = 14;
		const indent = "  ";
		const lines: string[] = [];
		const field = (name: string, value: string, aside?: string) => {
			const head = `${indent}${theme.fg("muted", pad(name, label))}`;
			const text = aside
				? `${theme.fg("text", pad(value, wide ? 15 : 10))}${theme.fg("dim", aside)}`
				: theme.fg("text", value);
			lines.push(cut(`${head}${text}`, width));
		};
		const count = draft.requirements.length;
		const heading = draft.understanding.edited
			? `● Your requirements. Relay itself will test exactly ${count === 1 ? "this one thing" : `these ${count} things`}, on a clean copy.`
			: `● That's a task. Here's how I read it — Relay itself will test exactly ${count === 1 ? "this one thing" : `these ${count} things`}, on a clean copy.`;
		for (const line of wrapTextWithAnsi(theme.fg("text", heading), Math.max(20, width))) lines.push(line);
		const read = this.readLine(draft);
		if (read) lines.push(cut(theme.fg("dim", read), width));
		lines.push("");
		lines.push(cut(`${theme.bold(theme.fg("text", "Task"))} ${theme.fg("accent", draft.name)}`, width));
		field("Kind", draft.profile.kind);
		field("Difficulty", draft.profile.difficulty, draft.size);
		const similar = draft.understanding.similar;
		if (similar) {
			field(
				"History",
				`${similar.count} similar ${similar.count === 1 ? "task" : "tasks"} in this repo${similar.proven > 0 ? ` · ${similar.proven} proven` : ""}`,
			);
		}
		for (const lesson of draft.understanding.lessons.slice(0, 2)) field("Lesson", lesson);
		lines.push("");
		lines.push(
			cut(
				`${indent}${theme.fg("muted", pad("Requirements", label))}${theme.fg("dim", wide ? "Relay runs tests for each of these itself, on a clean copy · the agent's word doesn't count" : "Relay tests each one itself, on a clean copy")}`,
				width,
			),
		);
		// Inferred marks line up three cells after the longest requirement (T06), not at the far edge.
		const markAt = 8 + Math.max(0, ...draft.requirements.map((each) => visibleWidth(each.text))) + 3;
		for (const requirement of draft.requirements) {
			lines.push(...requirementLines(requirement, width, wide, markAt));
		}
		if (draft.understanding.assumptions.length > 0) {
			lines.push("");
			for (const [index, assumption] of draft.understanding.assumptions.entries()) {
				field(index === 0 ? "Assumed" : "", assumption);
			}
		}
		lines.push("");
		lines.push(...this.routeLines(draft, width, label, wide));
		field(
			"Scope",
			wide
				? `works on its own branch relay/${draft.name}, never on your main branch`
				: "its own branch, never your main branch",
		);
		lines.push(
			cut(
				`${indent}${" ".repeat(label)}${theme.fg("dim", wide ? "proven when Relay's own run of these passes; until then it is not verified" : "proven only when Relay's own run passes")}`,
				width,
			),
		);
		if (this.original && draft.understanding.edited) {
			const changes = requirementChanges(this.original, draft.requirements);
			if (changes.length > 0) lines.push("");
			for (const change of changes) {
				const words =
					change.change === "removed"
						? `${change.id}  removed: ${change.text}`
						: `${change.id}  ${change.change === "added" ? "added" : "now"}: ${change.text}`;
				lines.push(cut(`${indent}${theme.fg("muted", pad("changed", label))}${theme.fg("text", words)}`, width));
			}
		}
		return lines;
	}

	/** "Understood in 6s · Read src/api/upload.ts, src/lib/redis.ts +3" when a model wrote the list; else whose words. */
	private readLine(draft: TaskDraft): string | undefined {
		if (draft.writtenBy === "criteria") {
			return "  from your own words · no model wrote these, so none is inferred from the code";
		}
		if (draft.read.length === 0) return undefined;
		const seconds = Math.max(1, Math.round(draft.tookMs / 1000));
		const shown = draft.read.slice(0, 2).join(", ");
		const more = draft.read.length > 2 ? ` +${draft.read.length - 2}` : "";
		return `  Understood in ${seconds}s · Read ${shown}${more}`;
	}

	private routeLines(draft: TaskDraft, width: number, label: number, wide: boolean): string[] {
		const indent = "  ";
		const lines: string[] = [];
		const rows = draft.route;
		const agentWidth = Math.max(8, ...rows.map((row) => row.agent.length + 2));
		for (const [index, row] of rows.entries()) {
			const name = index === 0 ? "Route" : "";
			const share = row.estimatePct === undefined ? "" : `~${row.estimatePct}% of 5h`;
			const plan =
				row.agent === "relay"
					? "Relay's own agent, on the AI this chat uses"
					: row.plan?.name
						? row.plan.name
						: `your ${row.plan?.provider === "codex" ? "ChatGPT" : "Claude"} plan`;
			lines.push(
				cut(
					`${indent}${theme.fg("muted", pad(name, label))}${theme.fg("text", pad(row.agent, agentWidth))}${theme.fg("text", pad(share, share ? 13 : 0))}${theme.fg("dim", plan)}`,
					width,
				),
			);
		}
		if (rows.some((row) => row.estimatePct !== undefined)) {
			const each = rows.length > 1 ? " each" : "";
			const first = rows.length > 1 ? " · the first proven stops the other" : "";
			lines.push(
				cut(
					`${indent}${" ".repeat(label)}${theme.fg("dim", wide ? `up to ${PLAN_TASK_SHARE_PCT}% of a 5-hour window${each}, then it pauses${first}` : `up to ${PLAN_TASK_SHARE_PCT}% of a 5h window${each}, then it pauses`)}`,
					width,
				),
			);
			lines.push(
				cut(
					`${indent}${" ".repeat(label)}${theme.fg("dim", wide ? `keeps ${PLAN_WEEK_RESERVE_PCT}% of each weekly limit for you · estimates for ${draft.profile.difficulty === "easy" ? "an" : "a"} ${draft.profile.difficulty} task, ~${draft.minutes} min` : `keeps ${PLAN_WEEK_RESERVE_PCT}% of each week for you · ~${draft.minutes} min, estimated`)}`,
					width,
				),
			);
		}
		return lines;
	}

	/** T06's one question, with spelled keys; shorter words when the full ones do not fit. */
	private question(draft: TaskDraft, width: number): string {
		const agents = draft.route.length;
		const ask = agents > 1 ? `Start ${agents} agents with these requirements?` : "Start it with these requirements?";
		const keys = (pairs: Array<[string, string]>) =>
			pairs.map(([key, verb]) => `${theme.bold(theme.fg("text", key))} ${theme.fg("dim", verb)}`).join("   ");
		const full = keys([
			["Y", "yes"],
			["n", "keep chatting"],
			["e", "edit requirements"],
			["r", "change route"],
			["q", "queue it"],
		]);
		const lead = `${theme.inverse("?")} ${theme.fg("text", ask)}   `;
		if (visibleWidth(lead) + visibleWidth(full) <= width) return `${lead}${full}`;
		const short = keys([
			["Y", "yes"],
			["n", "no"],
			["e", "edit"],
			["r", "route"],
			["q", "queue"],
		]);
		if (visibleWidth(lead) + visibleWidth(short) <= width) return `${lead}${short}`;
		return `${theme.inverse("?")} ${theme.fg("text", agents > 1 ? `Start ${agents} agents?` : "Start it?")}  ${short}`;
	}

	private editLines(phase: Extract<Phase, { kind: "editing" }>, width: number): string[] {
		const lines: string[] = [
			cut(
				`${theme.inverse("?")} ${theme.fg("text", "Requirements")}  ${theme.fg("dim", width >= CARD_WIDE ? "editing · each line is one thing Relay will test itself, on a clean copy" : "editing · one line, one thing Relay tests")}`,
				width,
			),
			"",
		];
		for (const [index, text] of phase.texts.entries()) {
			const selected = index === phase.index;
			const lead = selected ? theme.fg("accent", "› ") : "  ";
			const id = theme.fg("muted", pad(`R${index + 1}`, 4));
			const body = selected ? `${theme.fg("text", text)}${theme.inverse(" ")}` : theme.fg("text", text);
			lines.push(cut(`  ${lead}${id}${body}`, width));
		}
		const onAdd = phase.index === phase.texts.length;
		lines.push(
			cut(
				`  ${onAdd ? theme.fg("accent", "› ") : "  "}${theme.fg("muted", pad("+", 4))}${theme.fg(onAdd ? "text" : "dim", "add a requirement")}${onAdd ? theme.inverse(" ") : ""}`,
				width,
			),
		);
		lines.push("");
		lines.push(cut(`  ${theme.fg("dim", "Agents haven't started. None of your plan has gone to code yet.")}`, width));
		lines.push("");
		const wide = width >= CARD_WIDE;
		lines.push(
			cut(
				theme.fg(
					"dim",
					wide
						? "↵ save and start   ↑↓ move   ⌫ on an empty line removes it   esc back, edits kept as a draft"
						: "↵ save and start · ↑↓ move · ⌫ empty line removes · esc back, edits kept",
				),
				width,
			),
		);
		return lines;
	}

	private gateKey(data: string): void {
		const draft = this.draft;
		if (!draft) return;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.back();
			return;
		}
		const key = matchesKey(data, "enter") ? "y" : (decodeKittyPrintable(data) ?? data);
		switch (key) {
			case "y":
			case "Y":
				void this.go("start");
				return;
			case "q":
			case "Q":
				void this.go("queue");
				return;
			case "n":
			case "N":
				this.settle(theme.fg("dim", "Not a task, then. Sent to the chat as you wrote it."));
				this.deps.sendToChat(this.request);
				return;
			case "e":
			case "E":
				this.phase = { kind: "editing", texts: draft.requirements.map((each) => each.text), index: 0 };
				this.host.requestRender();
				return;
			case "r":
			case "R":
				this.phase = { kind: "gate", note: routeNote(draft) };
				this.host.requestRender();
				return;
		}
	}

	private editKey(data: string, phase: Extract<Phase, { kind: "editing" }>): void {
		const draft = this.draft;
		if (!draft) return;
		const texts = [...phase.texts];
		let index = phase.index;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.keepEdits(texts);
			this.phase = { kind: "gate" };
			this.host.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			this.keepEdits(texts);
			if (this.draft && this.draft.requirements.length === 0) {
				this.phase = { kind: "editing", texts: [], index: 0 };
				this.host.showStatus("A task needs at least one requirement for Relay to test.");
				this.host.requestRender();
				return;
			}
			void this.go("start");
			return;
		}
		if (matchesKey(data, "up")) index = Math.max(0, index - 1);
		else if (matchesKey(data, "down")) index = Math.min(texts.length, index + 1);
		else if (matchesKey(data, "backspace")) {
			const text = texts[index];
			if (text === undefined) {
				// On "+ add": nothing to delete.
			} else if (text.length === 0) {
				texts.splice(index, 1);
				index = Math.max(0, index - 1);
			} else {
				texts[index] = [...text].slice(0, -1).join("");
			}
		} else {
			const typed = typedText(data);
			if (typed) {
				if (index === texts.length) texts.push(typed);
				else texts[index] = `${texts[index] ?? ""}${typed}`;
			}
		}
		this.phase = { kind: "editing", texts, index };
		this.host.requestRender();
	}

	private keepEdits(texts: readonly string[]): void {
		if (!this.draft) return;
		const edited = editDraft(this.draft, texts);
		if (edited !== this.draft) {
			this.original ??= this.draft.requirements;
			this.draft = edited;
		}
	}

	private async go(how: "start" | "queue"): Promise<void> {
		const draft = this.draft;
		if (!draft) return;
		this.phase = { kind: "starting", how };
		this.host.focusEditor();
		this.host.requestRender();
		try {
			const added = await this.deps.start.add(draft);
			if (how === "queue") {
				this.settle(
					`${theme.fg("dim", "○")} ${theme.fg("text", `Queued ${added.name}, not started.`)} ${theme.fg("dim", `/status shows it · ${APP_NAME} queue run starts it`)}`,
				);
			} else {
				const run = await this.deps.start.run();
				const who =
					draft.route.length > 1
						? `${draft.route.length} agents`
						: draft.route[0]?.agent === "relay"
							? "Relay's own agent"
							: (draft.route[0]?.agent ?? "one agent");
				const where =
					run === "already-running"
						? "the run already working this repo's queue took it"
						: "attached to this chat";
				this.settle(
					`${theme.fg("working", "●")} ${theme.fg("text", `Started ${added.name}`)} ${theme.fg("dim", `· ${who} · ${where} · /watch ${added.name}`)}`,
				);
			}
			void this.host.refreshBoard();
		} catch (error) {
			this.phase = {
				kind: "failed",
				line: `I couldn't ${how === "start" ? "start" : "queue"} it: ${messageOf(error)}`,
			};
			this.host.requestRender();
		}
	}

	/** Esc: the card closes, the message goes back in the prompt as a draft. */
	private back(): void {
		this.settle(theme.fg("dim", "Back to the chat. Your message is in the prompt."));
		this.host.setEditorText(this.request);
	}

	private settle(line: string): void {
		this.phase = { kind: "settled", line };
		this.dispose();
		if (this.focused) this.host.focusEditor();
		this.host.requestRender();
	}
}

/** What `r` says: the route is the router's, chosen at the start. */
function routeNote(draft: TaskDraft): string {
	if (draft.route.every((row) => row.agent === "relay")) {
		return `Relay's own agent works queue tasks while the meta-harness is off. With RELAY_META=1 the router picks claude, codex or Relay for each task, from what was proven here.`;
	}
	return `The router picks the agents when the task starts, from what was proven on tasks like it here; this is its likely pick. ${APP_NAME} router shows its table, and ${APP_NAME} router allow codex or deny claude changes it for every task.`;
}

/** A requirement's row: its number, its words (wrapped under the number when narrow), and where an inferred one came from. */
function requirementLines(requirement: TaskRequirement, width: number, wide: boolean, markAt: number): string[] {
	const lead = `    ${theme.fg("muted", pad(requirement.id, 4))}`;
	const leadWidth = 8;
	const mark = requirement.inferred ? `inferred · ${requirement.inferred.source}` : "";
	if (wide) {
		const room = width - leadWidth - (mark ? visibleWidth(mark) + 3 : 0) - 1;
		if (visibleWidth(requirement.text) <= room) {
			const text = theme.fg("text", requirement.text);
			if (!mark) return [cut(`${lead}${text}`, width)];
			const at = markAt + visibleWidth(mark) < width ? markAt : width - 1 - visibleWidth(mark);
			const gap = Math.max(3, at - leadWidth - visibleWidth(requirement.text));
			return [cut(`${lead}${text}${" ".repeat(gap)}${theme.fg("dim", mark)}`, width)];
		}
	}
	const wrapped = wrapTextWithAnsi(requirement.text, Math.max(10, width - leadWidth - 1));
	const lines = wrapped.map((line, index) =>
		cut(`${index === 0 ? lead : " ".repeat(leadWidth)}${theme.fg("text", line)}`, width),
	);
	if (mark) lines.push(cut(`${" ".repeat(leadWidth)}${theme.fg("dim", mark)}`, width));
	return lines;
}

/** Printable text a key or a paste carries, newlines and controls dropped. */
function typedText(data: string): string | undefined {
	const kitty = decodeKittyPrintable(data);
	if (kitty) return kitty;
	const pasted = data.replace(/\x1b\[200~|\x1b\[201~/gu, "");
	if (pasted.includes("\x1b")) return undefined;
	const text = pasted.replace(/[\r\n\t]+/gu, " ").replace(/\p{Cc}/gu, "");
	return text.length > 0 ? text : undefined;
}

function pad(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

function cut(text: string, width: number): string {
	return visibleWidth(text) <= width ? text : truncateToWidth(text, width, "…");
}

function messageOf(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).replace(/\.$/u, "");
}

export interface TaskCardPartOptions {
	/** How a request is read; the chat's real ports unless given. */
	understand?: (request: string, host: ChatSurfaceHost) => Promise<TaskDraft>;
	/** How a task is added and started; the queue's own unless given. */
	start?: (host: ChatSurfaceHost) => TaskStartPorts;
}

/**
 * The part that turns a chat message into a task card (T20): ↵ on a message that reads as a task (`looksLikeTask`),
 * while the chat's own agent is not answering, opens the card instead of sending it. Never while an @ file name is
 * still being completed, never for a command. One card at a time.
 */
export function taskCardPart(options: TaskCardPartOptions = {}): ChatSurfacePart {
	return {
		id: "task-card",
		install(surface: ChatSurface, host: ChatSurfaceHost) {
			let open: TaskCard | undefined;
			const understand =
				options.understand ??
				(async (request: string, chat: ChatSurfaceHost) => {
					const { chatDraftPorts } = await import("./task-card-ports.js");
					return understandRequest(request, await chatDraftPorts(chat.cwd()));
				});
			const start = (chat: ChatSurfaceHost): TaskStartPorts => {
				if (options.start) return options.start(chat);
				let ports: Promise<TaskStartPorts> | undefined;
				const real = () => {
					ports ??= import("./task-card-ports.js").then(({ queueStartPorts }) => queueStartPorts(chat.cwd()));
					return ports;
				};
				return {
					add: async (draft) => (await real()).add(draft),
					run: async () => (await real()).run(),
				};
			};
			// T06/T07: the status line's left side says the task waits on the person while the card asks.
			const stopSegment = surface.addStatusSegment({
				id: "task-card.state",
				side: "left",
				order: 40,
				render: () => {
					const state = open?.state();
					if (state === "gate") return theme.fg("text", "not started, your call");
					if (state === "editing") return theme.fg("text", "editing requirements");
					return undefined;
				},
			});
			const stopKeys = surface.addKeyHandler({
				id: "task-card.detect",
				handle(data, context) {
					if (!context.editorFocused || context.streaming || !matchesKey(data, "enter")) return false;
					if (open?.isOpen()) return false;
					const text = host.editorText();
					if (!looksLikeTask(text) || completingFileName(text)) return false;
					const card = new TaskCard(host, text.trim(), {
						understand: (request) => understand(request, host),
						start: start(host),
						sendToChat: (message) => {
							host.setEditorText(message);
							host.typeIntoEditor("\r");
						},
					});
					open = card;
					host.setEditorText("");
					host.appendToChat(card);
					host.focus(card);
					void card.open();
					return true;
				},
			});
			return () => {
				stopKeys();
				stopSegment();
				open?.dispose();
			};
		},
	};
}

/** True while the prompt ends in an @ file name being completed, where ↵ picks the file rather than sending. */
function completingFileName(text: string): boolean {
	return /(?:^|\s)@[^\s]*$/u.test(text);
}
