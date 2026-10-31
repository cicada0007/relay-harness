/**
 * T14 / C09 · REVIEWING THE DIFF HERE (`/diff`, `d`; wave 2 of the redesign, C-f, 30 Oct 2026; drawn as the canvas
 * draws T14 on 31 Oct 2026). Full screen (decision 12), a task's change against its base, one file and one hunk at a
 * time, read through `relay diff`'s port:
 *
 *     PR #231  relay/upload-limits → main · 4 files +74 −2                       ✓ proven L1 · Relay's tests on a clean copy · R1–R4 · by codex
 *     ─────────────────────────────────────────────────────────────────────────────────────────────────────────
 *     files                                   src/middleware/rateLimit.ts  +24 −1  modified · hunk 1 of 2 · lines 1–20
 *     › src/middleware/rateLimit.ts  +24 −1   unified · side-by-side at 160+ columns (this one is 137) · t toggle · z unfold context
 *       src/lib/ratelimit.ts        +36        1  import { redis } from '../lib/redis'
 *       tests/api/upload.limit…     +11           ⋯ 9 unchanged lines
 *     proves                                  14 −    const id = req.user.id
 *       R1 R2 R3 R4 via                       14 +    const id = req.session?.userId ?? `ip:${req.ip}`
 *       upload.limit.test.ts                      ⋯ 18 unchanged lines · hunk 2 at line 39
 *     not verified
 *       production Redis · your CI            you on 16  move 60 into config/limits.ts
 *     review note                             enter send as a follow-up to codex on this branch · re-proven before the PR updates · esc cancel
 *
 * - **The file column** (from 110 columns): the files with their size, the selected one on the selected tint (a file
 *   is "viewed ✓" once opened); what it proves and via which test; scope; what was not verified; the review note and
 *   the line it is about. Below 110 columns the file's own lines take the width.
 * - **The file's lines**: one number (the new line's, or the old one's for a removed line), the sign, the text. A run
 *   of more than `FOLD_RUN` unchanged lines inside a hunk shows its first and last two around "⋯ N unchanged lines";
 *   `z` unfolds them all and folds them again. The change the selection is in sits on the selected tint, with the words
 *   that changed in each removed/added pair on their own tint. The next hunk is one row: how many unchanged lines lie
 *   before it and where it starts.
 * - **Keys** (C09, T14): j/k a line, ]/[ a hunk, n/p a file, c a comment on the selected line, e ask the chat about it,
 *   m merge (the `/merge` verb, which refuses anything not proven), o open the pull request, l the task's log (T09), q
 *   or esc back. `t` toggles side-by-side only from 160 columns, which is not built yet, so it does nothing.
 * - **A comment is a follow-up that is proven again** (C09): written under its hunk, enter sends it through
 *   `task-follow-up.ts`. A proven task's pull request gets a follow-up task on its branch, so the pull request only
 *   updates after Relay proves the follow-up; a task still being worked is told at the end of its agents' turns; a
 *   stopped one runs again with it.
 * - Nothing wraps; long lines are cut.
 */

import { matchesKey, visibleWidth } from "@relay/tui";
import type { FollowUpWhere } from "../../../cli/task-follow-up.js";
import type { TaskDiff } from "../../../cli/task-verbs.js";
import { matchTask } from "../../../cli/task-verbs.js";
import { boardOrder } from "../../../cli/task-words.js";
import type { TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatSurfaceHost } from "./chat-surface.js";
import { statusRow } from "./full-view.js";
import {
	bodyRows,
	EscOverlay,
	fitLine,
	frame,
	hints,
	keyChar,
	LineDraft,
	overlayHeight,
	rule,
	scrollTop,
} from "./overlay-frame.js";
import type { OverlayPorts } from "./overlay-ports.js";
import { needYouWords } from "./status-line.js";

/** One row of a file's diff. */
export interface DiffRow {
	kind: "hunk" | "context" | "add" | "del" | "meta";
	/** The line's number in the base and in the change, where it has one. */
	old?: number;
	new?: number;
	text: string;
	/** Which hunk it is in, from 0. */
	hunk: number;
}

export interface DiffFile {
	path: string;
	status: "modified" | "new" | "deleted" | "renamed";
	added: number;
	removed: number;
	rows: DiffRow[];
	hunks: number;
}

/** A unified diff as `git diff` prints it, file by file. Binary files keep one meta row. */
export function parsePatch(patch: string): DiffFile[] {
	const files: DiffFile[] = [];
	let file: DiffFile | undefined;
	let oldNo = 0;
	let newNo = 0;
	for (const raw of patch.split("\n")) {
		if (raw.startsWith("diff --git ")) {
			const match = / b\/(.+)$/u.exec(raw);
			file = { path: match?.[1] ?? raw.slice(11), status: "modified", added: 0, removed: 0, rows: [], hunks: 0 };
			files.push(file);
			continue;
		}
		if (!file) continue;
		if (raw.startsWith("new file mode")) file.status = "new";
		else if (raw.startsWith("deleted file mode")) file.status = "deleted";
		else if (raw.startsWith("rename to ")) {
			file.status = "renamed";
			file.path = raw.slice("rename to ".length);
		} else if (raw.startsWith("@@")) {
			const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/u.exec(raw);
			oldNo = Number(match?.[1] ?? 1);
			newNo = Number(match?.[2] ?? 1);
			file.rows.push({ kind: "hunk", text: match?.[3] ?? "", hunk: file.hunks, old: oldNo, new: newNo });
			file.hunks += 1;
		} else if (file.hunks === 0) {
			if (raw.startsWith("Binary files")) file.rows.push({ kind: "meta", text: "binary file", hunk: 0 });
		} else if (raw.startsWith("+")) {
			file.rows.push({ kind: "add", new: newNo++, text: raw.slice(1), hunk: file.hunks - 1 });
			file.added += 1;
		} else if (raw.startsWith("-")) {
			file.rows.push({ kind: "del", old: oldNo++, text: raw.slice(1), hunk: file.hunks - 1 });
			file.removed += 1;
		} else if (raw.startsWith(" ")) {
			file.rows.push({ kind: "context", old: oldNo++, new: newNo++, text: raw.slice(1), hunk: file.hunks - 1 });
		} else if (raw.startsWith("\\")) {
			file.rows.push({ kind: "meta", text: raw.slice(1).trim(), hunk: file.hunks - 1 });
		}
	}
	return files;
}

/** The task `/diff` opens with no task named: the first proven one, else the most urgent with work on a branch. */
export function defaultDiffTask(views: readonly TaskView[]): TaskView | undefined {
	const ordered = boardOrder(views);
	return (
		ordered.find((view) => view.state === "proven") ??
		ordered.find((view) => view.state === "stopped" && view.stop?.branch) ??
		ordered.find((view) => view.arms.some((arm) => arm.change !== undefined))
	);
}

/** A comment the person left, and what happened to it. */
interface ReviewComment {
	file: string;
	line: number;
	text: string;
	/** What sending it did, or why it was not sent. */
	result?: { ok: boolean; said: string };
}

/** Below this width the left column folds away (T23: columns drop from the right; here the side panel goes). */
export const REVIEW_SIDE_MIN_WIDTH = 110;
/** T14: the left column is 40 wide; the file's own lines start at column 40. */
const SIDE_WIDTH = 40;
/** T14: a file's size starts at this column of the left column, or two after a longer name. */
const SIDE_SIZE_COLUMN = 30;
/** A run of unchanged lines inside a hunk longer than this folds to its first and last two (T14 "⋯ 9 unchanged lines"). */
const FOLD_RUN = 6;
const FOLD_KEEP = 2;

/** One row of the file column: a diff row by its index, or a run of unchanged lines folded to one. */
type ShownRow = { kind: "row"; index: number } | { kind: "fold"; index: number; count: number };

export interface DiffReviewOptions {
	host: ChatSurfaceHost;
	ports: OverlayPorts;
	taskId: string;
	/** `l`: the task's log (T09). */
	openLog?: (taskId: string) => void;
}

export class DiffReviewOverlay extends EscOverlay {
	private readonly ports: OverlayPorts;
	private readonly taskId: string;
	private readonly openLog: ((taskId: string) => void) | undefined;
	private diff: TaskDiff | undefined;
	private files: DiffFile[] = [];
	private failure: string | undefined;
	private loaded = false;
	private fileIndex = 0;
	private selected = 0;
	private top = 0;
	private readonly viewed = new Set<number>();
	private readonly comments: ReviewComment[] = [];
	private composing: LineDraft | undefined;
	private sending = false;
	/** `z`: unchanged lines inside a hunk shown in full rather than folded. */
	private unfolded = false;

	constructor(options: DiffReviewOptions) {
		super(options.host);
		this.ports = options.ports;
		this.taskId = options.taskId;
		this.openLog = options.openLog;
	}

	view(): TaskView | undefined {
		const board = this.ports.board();
		return board ? matchTask(board.views, this.taskId) : undefined;
	}

	/** Reads the change once; the review is of what was there when it opened. */
	async load(): Promise<void> {
		const view = this.view();
		try {
			if (!view) throw new Error("This task is no longer on the board.");
			this.diff = await this.ports.diff(view);
			if (!this.diff)
				throw new Error(`${view.name} has no work to show yet: ${view.branch} has no commits of its own.`);
			this.files = parsePatch(this.diff.patch);
			this.openFile(0);
		} catch (error) {
			this.failure = error instanceof Error ? error.message : String(error);
		}
		this.loaded = true;
		this.host.requestRender();
	}

	protected override onOpen(): void {
		void this.load();
	}

	private file(): DiffFile | undefined {
		return this.files[this.fileIndex];
	}

	private openFile(index: number): void {
		if (this.files.length === 0) return;
		this.fileIndex = Math.max(0, Math.min(this.files.length - 1, index));
		this.viewed.add(this.fileIndex);
		const rows = this.file()?.rows ?? [];
		// The first change, else the first line.
		const change = rows.findIndex((row) => row.kind === "add" || row.kind === "del");
		const first = change >= 0 ? change : rows.findIndex((row) => row.kind !== "hunk" && row.kind !== "meta");
		this.selected = first < 0 ? 0 : first;
		this.top = 0;
	}

	/** The line the selection is on, for a comment: its number in the change (or the base, for a removed line). */
	private where(): FollowUpWhere | undefined {
		const file = this.file();
		const row = file?.rows[this.selected];
		if (!file || !row || row.kind === "hunk" || row.kind === "meta") return undefined;
		const line = row.new ?? row.old;
		return line === undefined ? undefined : { file: file.path, line, text: row.text };
	}

	protected handleKey(data: string): boolean {
		if (this.composing) return this.composeKey(data);
		const file = this.file();
		const rows = file?.rows ?? [];
		const char = keyChar(data);
		const moveTo = (index: number) => {
			this.selected = Math.max(0, Math.min(rows.length - 1, index));
		};
		// j and k move over the lines shown: a folded run and a hunk's own row are stepped over.
		const lines = file ? this.lineRows(file) : [];
		const step = (by: 1 | -1) => {
			const at = lines.indexOf(this.selected);
			const next =
				at < 0 ? lines.find((index) => (by > 0 ? index > this.selected : index < this.selected)) : lines[at + by];
			if (next !== undefined) this.selected = next;
		};
		if (char === "j" || matchesKey(data, "down")) {
			step(1);
			return true;
		}
		if (char === "k" || matchesKey(data, "up")) {
			step(-1);
			return true;
		}
		if (char === "z") {
			this.unfolded = !this.unfolded;
			return true;
		}
		if (char === "t") {
			// Side-by-side needs 160 columns (T14); at this width the review stays unified.
			return true;
		}
		if (char === "]" || char === "[") {
			const headers = rows.flatMap((row, index) => (row.kind === "hunk" ? [index] : []));
			const current = [...headers].reverse().find((index) => index <= this.selected);
			const target =
				char === "]"
					? headers.find((index) => index > this.selected)
					: current !== undefined && this.selected > current + 1
						? current
						: [...headers].reverse().find((index) => index < (current ?? 0));
			if (target !== undefined) moveTo(target + 1);
			return true;
		}
		if (char === "n") {
			this.openFile(this.fileIndex + 1);
			return true;
		}
		if (char === "p") {
			this.openFile(this.fileIndex - 1);
			return true;
		}
		if (char === "c") {
			if (this.where()) this.composing = new LineDraft();
			return true;
		}
		if (char === "o") {
			const url = this.view()?.pullRequest?.url;
			if (url) this.host.openUrl(url);
			return true;
		}
		if (char === "m") {
			const view = this.view();
			if (!view) return true;
			this.close();
			void this.host.runTaskVerb("merge", view.id);
			return true;
		}
		if (char === "e") {
			const where = this.where();
			const view = this.view();
			if (!where || !view) return true;
			this.close();
			this.host.setEditorText(`Explain the change at ${where.file}:${where.line} on ${view.branch}`);
			return true;
		}
		if (char === "l") {
			if (!this.openLog) return true;
			this.close();
			this.openLog(this.taskId);
			return true;
		}
		if (char === "q") {
			this.close();
			return true;
		}
		return false;
	}

	private composeKey(data: string): boolean {
		const draft = this.composing!;
		if (matchesKey(data, "escape")) {
			this.composing = undefined;
			return true;
		}
		if (matchesKey(data, "enter")) {
			void this.sendComment(draft.text);
			return true;
		}
		draft.handle(data);
		return true;
	}

	/** Sends the comment as a follow-up (`task-follow-up.ts`) and keeps it under its line with what happened. */
	async sendComment(text: string): Promise<void> {
		const where = this.where();
		const view = this.view();
		if (!text.trim() || !where || !view || this.sending) return;
		this.composing = undefined;
		const comment: ReviewComment = { file: where.file, line: where.line, text: text.trim() };
		this.comments.push(comment);
		this.sending = true;
		try {
			const sent = await this.ports.send(view, text, where);
			comment.result = { ok: true, said: sent.said };
		} catch (error) {
			comment.result = { ok: false, said: error instanceof Error ? error.message : String(error) };
		} finally {
			this.sending = false;
			this.host.requestRender();
		}
	}

	render(width: number): string[] {
		const height = overlayHeight(this.host);
		// Decision 12 (T14): full screen, with the status line as drawn under a rule of its own.
		const rows = bodyRows(height, 2);
		const view = this.view();
		const side = width >= REVIEW_SIDE_MIN_WIDTH;
		const mainWidth = side ? width - SIDE_WIDTH : width;
		const main = this.mainLines(rows, mainWidth);
		const sideRows = side ? this.sideLines(view) : [];
		const body = side ? main.map((line, index) => `${fitLine(sideRows[index] ?? "", SIDE_WIDTH)}${line}`) : main;
		const framed = frame({
			width,
			title: this.title(view, width),
			body,
			keys: this.keys(width),
		});
		// T14 draws the rule under the title four columns short of the right edge.
		framed[1] = fitLine(rule(width - 4), width);
		return framed
			.concat([fitLine(theme.fg("dim", "─".repeat(width)), width), fitLine(this.statusLine(view, width), width)])
			.slice(0, height);
	}

	/**
	 * T14's status line: "scriptonia main · reviewing PR #231 · file 1 of 4 ·  1  needs you", the meter, "? keys". The
	 * task under review is left out of the count: the person is already looking at it (T14 counts one, the other task's
	 * question, though the status line's own count holds proven tasks too).
	 */
	private statusLine(view: TaskView | undefined, width: number): string {
		const board = this.host.board();
		const others = board ? { ...board, views: board.views.filter((other) => other.id !== this.taskId) } : undefined;
		// "1 needs you", "3 need you", its number inverse; hidden at 0 (design spec K17, 1 Nov 2026).
		const needs = needYouWords(others);
		const name = view?.pullRequest ? `PR #${view.pullRequest.number}` : (view?.name ?? this.taskId);
		const where = [
			this.host.branch?.(),
			`reviewing ${name}`,
			this.files.length > 0 ? `file ${this.fileIndex + 1} of ${this.files.length}` : "",
		]
			.filter(Boolean)
			.join(" · ");
		const left = `${theme.fg("text", board?.repo ?? "")} ${theme.fg("muted", where)}${needs ? `${theme.fg("muted", " · ")}${needs}` : ""}`;
		return statusRow(this.host, left, width, { suffix: theme.fg("muted", "    ? keys") });
	}

	private title(view: TaskView | undefined, width: number): string {
		const files = this.files.length;
		const added = this.files.reduce((sum, file) => sum + file.added, 0);
		const removed = this.files.reduce((sum, file) => sum + file.removed, 0);
		const name = view?.pullRequest ? `PR #${view.pullRequest.number}` : (view?.name ?? this.taskId);
		const range = this.diff ? `${this.diff.branch} → ${this.diff.base}` : (view?.branch ?? "");
		const size =
			this.loaded && !this.failure
				? `${theme.fg("muted", ` · ${files} file${files === 1 ? "" : "s"} `)}${theme.fg("success", `+${added}`)} ${theme.fg("error", `−${removed}`)}`
				: "";
		const left = `${theme.bold(name)}  ${theme.fg("muted", range)}${size}`;
		const proof = view?.state === "proven" ? provenWords(view) : view ? theme.fg("dim", stateWord(view)) : "";
		// The proof ends at the right edge (T14), at least two spaces after the change.
		const room = width - visibleWidth(left) - visibleWidth(proof);
		return room >= 2 ? `${left}${" ".repeat(room)}${proof}` : left;
	}

	private mainLines(rows: number, width: number): string[] {
		const out: string[] = [];
		if (!this.loaded) out.push(theme.fg("dim", "Reading the change…"));
		else if (this.failure) out.push(theme.fg("warning", this.failure));
		else if (this.files.length === 0) out.push(theme.fg("dim", "No changes against the base yet."));
		const file = this.file();
		if (!file || this.failure) {
			while (out.length < rows) out.push("");
			return out.map((line) => fitLine(line, width));
		}
		const hunk = file.rows[this.selected]?.hunk ?? 0;
		const span = hunkSpan(file, hunk);
		out.push(
			`${theme.bold(theme.fg("text", file.path))}  ${theme.fg("success", `+${file.added}`)} ${theme.fg("error", `−${file.removed}`)}  ${theme.fg(
				"muted",
				[
					file.status,
					`hunk ${Math.min(hunk + 1, Math.max(1, file.hunks))} of ${Math.max(1, file.hunks)}`,
					span ? `lines ${span.from}–${span.to}` : "",
				]
					.filter(Boolean)
					.join(" · "),
			)}`,
		);
		const key = (label: string, verb: string) => `${theme.fg("text", label)} ${theme.fg("muted", verb)}`;
		out.push(
			`${theme.fg("muted", `unified · side-by-side at 160+ columns (this one is ${this.host.columns()}) · `)}${key("t", "toggle · ")}${key("z", "unfold context")}`,
		);
		const gutter = Math.max(2, ...file.rows.map((row) => String(row.new ?? row.old ?? "").length));
		const block = changeBlock(file, this.selected);
		const words = wordSpans(file, block);
		const indent = " ".repeat(gutter + 2);
		const drawn: Array<{ text: string; row: number }> = [];
		// One hunk at a time (T14 "hunk 1 of 2"): its own row and lines, then the next one's row, which says where it is.
		const inView = (shown: ShownRow) => {
			const row = file.rows[shown.index];
			return row?.hunk === hunk || (row?.kind === "hunk" && row.hunk === hunk + 1);
		};
		for (const shown of this.shownRows(file).filter(inView)) {
			if (shown.kind === "fold") {
				drawn.push({ text: `${indent}${theme.fg("muted", `⋯ ${shown.count} unchanged lines`)}`, row: shown.index });
				continue;
			}
			const index = shown.index;
			const row = file.rows[index]!;
			if (row.kind === "hunk") {
				const gap = hunkGapWords(file, row);
				if (gap) drawn.push({ text: `${indent}${theme.fg("muted", gap)}`, row: index });
				continue;
			}
			drawn.push({ text: this.diffLine(row, gutter, block.has(index), words.get(index), width), row: index });
			// Each comment left on the line, right under it.
			const line = row.new ?? row.old;
			for (const comment of this.comments) {
				if (comment.file !== file.path || comment.line !== line) continue;
				drawn.push({
					text: `${indent}${theme.fg("accent", `you on ${comment.line}`)}  ${theme.fg("text", comment.text)}`,
					row: index,
				});
				const said = comment.result
					? theme.fg(comment.result.ok ? "muted" : "warning", comment.result.said)
					: theme.fg("dim", "sending…");
				drawn.push({ text: `${indent}${said}`, row: index });
			}
		}
		if (this.composing) {
			// T14: the comment is written under the hunk it is about, after the row that ends it.
			let last = drawn.length - 1;
			while (last > 0 && (file.rows[drawn[last]!.row]?.hunk ?? -1) !== hunk) last--;
			const next = drawn[last + 1];
			const after =
				next && file.rows[next.row]?.kind === "hunk" && file.rows[next.row]?.hunk === hunk + 1
					? last + 2
					: last + 1;
			const composer = this.composerLines(width).map((text) => ({ text, row: this.selected }));
			drawn.splice(after, 0, { text: "", row: this.selected }, ...composer);
		}
		const room = rows - out.length;
		const at = drawn.findIndex((each) => each.row === this.selected);
		this.top = scrollTop(this.top, Math.max(0, at), room, drawn.length);
		out.push(...drawn.slice(this.top, this.top + room).map((each) => each.text));
		while (out.length < rows) out.push("");
		return out.map((line) => fitLine(line, width));
	}

	/** The file's rows as shown: a hunk's own row where it says something, and long unchanged runs folded (`z`). */
	private shownRows(file: DiffFile): ShownRow[] {
		const shown: ShownRow[] = [];
		let run: number[] = [];
		const flush = () => {
			if (!this.unfolded && run.length > FOLD_RUN) {
				for (const index of run.slice(0, FOLD_KEEP)) shown.push({ kind: "row", index });
				shown.push({ kind: "fold", index: run[FOLD_KEEP]!, count: run.length - 2 * FOLD_KEEP });
				for (const index of run.slice(-FOLD_KEEP)) shown.push({ kind: "row", index });
			} else for (const index of run) shown.push({ kind: "row", index });
			run = [];
		};
		file.rows.forEach((row, index) => {
			if (row.kind === "context") {
				run.push(index);
				return;
			}
			flush();
			shown.push({ kind: "row", index });
		});
		flush();
		return shown;
	}

	/** The rows j and k stop on: every line shown, never a hunk's own row or a folded one. */
	private lineRows(file: DiffFile): number[] {
		return this.shownRows(file).flatMap((shown) =>
			shown.kind === "row" && file.rows[shown.index]?.kind !== "hunk" ? [shown.index] : [],
		);
	}

	/**
	 * One line of the file: its number, its sign, its text. The change the selection is in is on the selected tint,
	 * with the words that changed on the add or remove tint (T14); other changes are coloured by their sign.
	 */
	private diffLine(
		row: DiffRow,
		gutter: number,
		selected: boolean,
		changed: { from: number; to: number } | undefined,
		width: number,
	): string {
		const num = theme.fg("muted", String(row.new ?? row.old ?? "").padStart(gutter));
		if (row.kind === "meta") return `${" ".repeat(gutter + 2)}${theme.fg("muted", row.text)}`;
		const side = row.kind === "add" ? "added" : row.kind === "del" ? "removed" : undefined;
		const sign = row.kind === "add" ? "+" : row.kind === "del" ? "−" : " ";
		const signText = side ? theme.fg(side === "added" ? "toolDiffAdded" : "toolDiffRemoved", sign) : sign;
		const head = `${num} ${signText}`;
		if (!side) return `${head}${theme.fg("text", row.text)}`;
		if (!selected) return `${head}${theme.diffLine(side, row.text)}`;
		// On the selected tint across the row; the changed words on their own tint, the selected one around them again.
		const chars = [...row.text];
		const span = changed ?? { from: chars.length, to: chars.length };
		const before = `${head}${theme.fg("text", chars.slice(0, span.from).join(""))}`;
		const middle = chars.slice(span.from, span.to).join("");
		const after = theme.fg("text", chars.slice(span.to).join(""));
		const used = visibleWidth(before) + visibleWidth(middle) + visibleWidth(after);
		return `${theme.bg("selectedBg", before)}${middle ? theme.diffWordTint(side, theme.fg("text", middle)) : ""}${theme.bg("selectedBg", `${after}${" ".repeat(Math.max(0, width - used))}`)}`;
	}
	private sideLines(view: TaskView | undefined): string[] {
		const head = (text: string) => theme.fg("muted", text);
		const lines = [head("files")];
		this.files.forEach((file, index) => {
			const current = index === this.fileIndex;
			const seen = this.viewed.has(index) && !current ? theme.fg("dim", " ✓") : "";
			// A name too long for its column is cut well short of the size (T14 "tests/api/upload.limit…").
			const name =
				file.path.length > SIDE_SIZE_COLUMN - 3 ? `${file.path.slice(0, SIDE_SIZE_COLUMN - 8)}…` : file.path;
			const pad = " ".repeat(Math.max(2, SIDE_SIZE_COLUMN - 2 - visibleWidth(name)));
			const size = `${theme.fg("success", `+${file.added}`)}${file.removed ? ` ${theme.fg("error", `−${file.removed}`)}` : ""}`;
			const row = `${current ? "›" : " "} ${theme.fg("text", name)}${pad}${size}${seen}`;
			lines.push(current ? theme.bg("selectedBg", fitLine(row, SIDE_WIDTH)) : row);
		});
		const proof = view?.proof;
		const proves = (proof?.checks ?? []).filter((check) => check.kind === "requirement" && check.passed === true);
		if (proves.length > 0 || (view?.requirements.length ?? 0) > 0) {
			lines.push("", head("proves"));
			const ids =
				proves.length > 0
					? proves.map((check) => check.requirement ?? check.name)
					: (view?.requirements ?? []).map((r) => r.id);
			// "R1 R2 R3 R4 via upload.limit.test.ts": the one test file every requirement was proven by, when there is one.
			const tests = [...new Set(proves.map((check) => check.test?.split(/[\\/]/u).at(-1) ?? ""))];
			const via = proves.length > 0 && tests.length === 1 && tests[0] ? tests[0] : undefined;
			lines.push(
				`  ${theme.fg("text", ids.join(" "))}${proves.length > 0 ? (via ? theme.fg("muted", " via") : "") : theme.fg("dim", " · not proven yet")}`,
			);
			if (via) lines.push(`  ${theme.fg("text", via)}`);
			if (proof?.testsTouched !== undefined) {
				lines.push(
					theme.fg("muted", `  ${proof.testsTouched} existing tests changed,`),
					theme.fg("muted", "  skipped or deleted"),
				);
			}
		}
		if (proof?.scope) {
			lines.push("", head("scope"));
			lines.push(
				theme.fg("text", `  ${proof.scope.files} files${proof.scope.allInPlan ? ", all in the plan" : ""}`),
			);
			if (proof.scope.newPackages !== undefined) {
				lines.push(
					theme.fg(
						"text",
						`  ${proof.scope.newPackages === 0 ? "no new packages" : `${proof.scope.newPackages} new packages`}`,
					),
				);
			}
		}
		if ((proof?.notVerified.length ?? 0) > 0) {
			lines.push("", head("not verified"));
			lines.push(theme.fg("text", `  ${proof!.notVerified.join(" · ")}`));
		}
		if (proof?.review) {
			const line = proof.review.line === undefined ? "" : `line ${proof.review.line} · `;
			lines.push(
				"",
				head("review note"),
				theme.fg("text", `  "${proof.review.quote}"`),
				theme.fg("muted", `  ${line}${proof.review.by}`),
			);
		}
		return lines.map((line) => fitLine(line, SIDE_WIDTH));
	}

	/** T14's composer under the hunk: "you on 16  move 60 into config/limits.ts", and what enter does. */
	private composerLines(width: number): string[] {
		const where = this.where();
		const view = this.view();
		const by = view?.proof?.by ?? view?.arms.find((arm) => arm.ended?.picked)?.name;
		const after =
			view?.state === "proven" && view.pullRequest
				? `send as a follow-up${by ? ` to ${by}` : ""} on this branch · re-proven before the PR updates · esc cancel`
				: view?.state === "stopped"
					? "send · the task runs again with it and is proven again · esc cancel"
					: "send · its agents read it when their turn ends · esc cancel";
		const text = this.composing!.text;
		return [
			fitLine(
				`${theme.inverse(theme.fg("dim", "you "))}${theme.fg("muted", `on ${where?.line ?? "?"}`)}  ${text ? theme.fg("text", text) : theme.fg("dim", "say what to change on this line")}${theme.inverse(" ")}`,
				width,
			),
			// Under "you on 16" (the canvas indents it 7, which runs it past a 137-column terminal).
			fitLine(`${theme.fg("text", "enter")} ${theme.fg("muted", after)}`, width),
		];
	}
	private keys(width: number): string {
		const view = this.view();
		const all: Array<readonly [string, string]> = [
			["j k", "line"],
			["] [", "hunk"],
			["n p", "file"],
			["c", "comment"],
			["e", "explain this hunk"],
			...(view?.state === "proven" && view.pullRequest ? ([["m", "merge when CI passes"]] as const) : []),
			...(view?.pullRequest ? ([["o", "open on GitHub"]] as const) : []),
			...(this.openLog ? ([["l", "log"]] as const) : []),
			["esc", "back"],
		];
		let line = hints(all);
		const kept = [...all];
		while (visibleWidth(line) > width && kept.length > 3) {
			kept.splice(kept.length - 2, 1);
			line = hints(kept);
		}
		return line;
	}
}

/** T14: "✓ proven L1 · Relay's tests on a clean copy · R1–R4 · by codex". */
function provenWords(view: TaskView): string {
	const level = view.proof?.level ? ` ${view.proof.level}` : "";
	const ids = view.requirements.map((requirement) => requirement.id);
	const range = ids.length > 1 ? `${ids[0]}–${ids.at(-1)}` : ids[0];
	const words = ["Relay's tests on a clean copy", range, view.proof?.by ? `by ${view.proof.by}` : ""].filter(Boolean);
	return `${theme.fg("success", "✓")} ${theme.fg("muted", `proven${level} · ${words.join(" · ")}`)}`;
}

function stateWord(view: TaskView): string {
	switch (view.state) {
		case "stopped":
			return "✗ stopped · its closest work";
		case "running":
			return "working · not verified yet";
		default:
			return view.state;
	}
}

/** The new-side lines a hunk covers: T14's "lines 1–20". */
function hunkSpan(file: DiffFile, hunk: number): { from: number; to: number } | undefined {
	const numbers = file.rows.filter((row) => row.hunk === hunk && row.kind !== "hunk" && row.new !== undefined);
	const from = numbers[0]?.new;
	const to = numbers.at(-1)?.new;
	return from === undefined || to === undefined ? undefined : { from, to };
}

/**
 * What a hunk's own row says: the unchanged lines before it ("⋯ 18 unchanged lines · hunk 2 at line 39"), or nothing
 * for a first hunk that starts the file.
 */
function hunkGapWords(file: DiffFile, row: DiffRow): string | undefined {
	const start = row.new ?? row.old ?? 1;
	const before = file.rows.filter(
		(each) => each.hunk === row.hunk - 1 && each.kind !== "hunk" && each.new !== undefined,
	);
	const end = before.at(-1)?.new ?? 0;
	const gap = start - end - 1;
	const lines = gap > 0 ? `⋯ ${gap} unchanged line${gap === 1 ? "" : "s"}` : "";
	if (row.hunk === 0) return lines || undefined;
	return [lines, `hunk ${row.hunk + 1} at line ${start}`].filter(Boolean).join(" · ");
}

/** The rows of the change the selection is in: its run of removed and added lines, or the selected line alone. */
function changeBlock(file: DiffFile, selected: number): Set<number> {
	const changed = (index: number) => {
		const kind = file.rows[index]?.kind;
		return kind === "add" || kind === "del";
	};
	if (!changed(selected)) return new Set([selected]);
	let from = selected;
	let to = selected;
	while (changed(from - 1)) from--;
	while (changed(to + 1)) to++;
	return new Set(Array.from({ length: to - from + 1 }, (_, offset) => from + offset));
}

/**
 * Inside a change, each removed line and the added line in its place (the first removed with the first added, and so
 * on): the words that changed, what is left once the text they share at both ends is taken off (T14 "req.user.id" →
 * "req.session?.userId ?? …"). Added lines beyond the pairs are new, with no words to mark.
 */
function wordSpans(file: DiffFile, block: Set<number>): Map<number, { from: number; to: number }> {
	const spans = new Map<number, { from: number; to: number }>();
	const indexes = [...block].sort((left, right) => left - right);
	const removed = indexes.filter((index) => file.rows[index]?.kind === "del");
	const added = indexes.filter((index) => file.rows[index]?.kind === "add");
	removed.slice(0, added.length).forEach((oldIndex, pair) => {
		const newIndex = added[pair]!;
		const before = [...file.rows[oldIndex]!.text];
		const after = [...file.rows[newIndex]!.text];
		let head = 0;
		while (head < before.length && head < after.length && before[head] === after[head]) head++;
		let tail = 0;
		while (
			tail < before.length - head &&
			tail < after.length - head &&
			before[before.length - 1 - tail] === after[after.length - 1 - tail]
		)
			tail++;
		spans.set(oldIndex, { from: head, to: before.length - tail });
		spans.set(newIndex, { from: head, to: after.length - tail });
	});
	return spans;
}
