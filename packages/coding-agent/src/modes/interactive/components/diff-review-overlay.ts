/**
 * T14 / C09 · REVIEWING THE DIFF HERE (`/diff`, `d`; wave 2 of the redesign, C-f, 30 Oct 2026). An Esc overlay over
 * the chat with a task's change against its base, one file at a time, read through `relay diff`'s port:
 *
 *     PR #231  relay/upload-limits → main · 4 files +74 −2                       ✓ proven L1 · by codex
 *     ──────────────────────────────────────────────────────────────────────────────────────────────────────
 *     files                         src/middleware/rateLimit.ts  +24 −1  modified · hunk 1 of 2 · file 1 of 4
 *     › src/middleware/rateLimit…      12  12    export function rateLimit(opts: Opts) {
 *       src/lib/ratelimit.ts  ✓        14     −    const id = req.user.id
 *     proves                        ›      14 +    const id = req.session?.userId ?? `ip:${req.ip}`
 *       R1 R2 R3 R4                    you on 16  move 60 into config/limits.ts
 *     not verified                         Queued … · Relay re-runs the proof before PR #231 updates
 *     ──────────────────────────────────────────────────────────────────────────────────────────────────────
 *     j k line   ] [ hunk   n p file   c comment   e explain   m merge   o open on GitHub   l log   esc back
 *
 * - **Keys** (C09, T14): j/k a line, ]/[ a hunk, n/p a file (a file is "viewed ✓" once opened), c a comment on the
 *   selected line, e ask the chat about it, m merge (the `/merge` verb, which refuses anything not proven), o open the
 *   pull request, l the task's log (T09), q or esc back.
 * - **A comment is a follow-up that is proven again** (C09): enter sends it through `task-follow-up.ts`. A proven
 *   task's pull request gets a follow-up task on its branch, so the pull request only updates after Relay proves the
 *   follow-up; a task still being worked is told at the end of its agents' turns; a stopped one runs again with it.
 * - The left column (files, what it proves, scope, what was not verified, the review note) shows from 110 columns;
 *   below that the file's own lines take the width. Nothing wraps; long lines are cut.
 * - Unified only. Side-by-side at 160+ columns (t) and unfolding context (z) are not built.
 */

import { matchesKey, visibleWidth } from "@relay/tui";
import type { FollowUpWhere } from "../../../cli/task-follow-up.js";
import type { TaskDiff } from "../../../cli/task-verbs.js";
import { matchTask } from "../../../cli/task-verbs.js";
import { boardOrder, cut } from "../../../cli/task-words.js";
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
	scrollTop,
} from "./overlay-frame.js";
import type { OverlayPorts } from "./overlay-ports.js";
import { taskCounts } from "./status-line.js";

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
const SIDE_WIDTH = 30;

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
		const first = rows.findIndex((row) => row.kind !== "hunk" && row.kind !== "meta");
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
		if (char === "j" || matchesKey(data, "down")) {
			moveTo(this.selected + 1);
			return true;
		}
		if (char === "k" || matchesKey(data, "up")) {
			moveTo(this.selected - 1);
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
		const footer = this.composing ? 2 : 0;
		// Decision 12 (T14): full screen, with the status line as drawn under a rule of its own.
		const rows = bodyRows(height, footer + 2);
		const view = this.view();
		const side = width >= REVIEW_SIDE_MIN_WIDTH;
		const mainWidth = side ? width - SIDE_WIDTH - 2 : width;
		const main = this.mainLines(rows, mainWidth);
		const body = side
			? main.map((line, index) => `${fitLine(this.sideLines(view)[index] ?? "", SIDE_WIDTH)}  ${line}`)
			: main;
		return frame({
			width,
			title: this.title(view, width),
			body,
			footer: this.composing ? this.composerLines(width) : [],
			keys: this.keys(width),
		})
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
		const needYou = board ? taskCounts(board.views.filter((other) => other.id !== this.taskId)).needYou : 0;
		const name = view?.pullRequest ? `PR #${view.pullRequest.number}` : (view?.name ?? this.taskId);
		const where = [
			this.host.branch?.(),
			`reviewing ${name}`,
			this.files.length > 0 ? `file ${this.fileIndex + 1} of ${this.files.length}` : "",
		]
			.filter(Boolean)
			.join(" · ");
		const left = `${theme.fg("text", board?.repo ?? "")} ${theme.fg("muted", `${where} · `)}${theme.inverse(` ${needYou} `)} ${theme.fg("muted", "needs you")}`;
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
		const hunk = (file.rows[this.selected]?.hunk ?? 0) + 1;
		out.push(
			`${theme.bold(theme.fg("text", file.path))}  ${theme.fg("muted", `+${file.added} −${file.removed}`)}  ${theme.fg(
				"dim",
				`${file.status} · hunk ${Math.min(hunk, Math.max(1, file.hunks))} of ${Math.max(1, file.hunks)} · file ${this.fileIndex + 1} of ${this.files.length}`,
			)}`,
		);
		// Each diff row, then any comment left on it right under it.
		const drawn: Array<{ text: string; row: number }> = [];
		file.rows.forEach((row, index) => {
			drawn.push({ text: this.diffLine(row, index === this.selected), row: index });
			const line = row.new ?? row.old;
			for (const comment of this.comments) {
				if (comment.file !== file.path || comment.line !== line || row.kind === "hunk") continue;
				drawn.push({
					text: `           ${theme.fg("accent", `you on ${comment.line}`)}  ${theme.fg("text", comment.text)}`,
					row: index,
				});
				const said = comment.result
					? theme.fg(comment.result.ok ? "muted" : "warning", comment.result.said)
					: theme.fg("dim", "sending…");
				drawn.push({ text: `           ${said}`, row: index });
			}
		});
		const room = rows - 1;
		const at = drawn.findIndex((each) => each.row === this.selected);
		this.top = scrollTop(this.top, Math.max(0, at), room, drawn.length);
		out.push(...drawn.slice(this.top, this.top + room).map((each) => each.text));
		while (out.length < rows) out.push("");
		return out.map((line) => fitLine(line, width));
	}

	private diffLine(row: DiffRow, selected: boolean): string {
		const mark = selected ? theme.fg("accent", "›") : " ";
		const num = (value: number | undefined) =>
			theme.fg("dim", (value === undefined ? "" : String(value)).padStart(4));
		switch (row.kind) {
			case "hunk":
				return `${mark} ${theme.fg("dim", `     ⋯ hunk ${row.hunk + 1} · line ${row.new ?? row.old ?? 1}`)}${row.text ? theme.fg("dim", ` · ${row.text}`) : ""}`;
			case "add":
				return `${mark} ${num(undefined)} ${num(row.new)} ${theme.fg("toolDiffAdded", `+ ${row.text}`)}`;
			case "del":
				return `${mark} ${num(row.old)} ${num(undefined)} ${theme.fg("toolDiffRemoved", `− ${row.text}`)}`;
			case "context":
				return `${mark} ${num(row.old)} ${num(row.new)} ${theme.fg("toolDiffContext", `  ${row.text}`)}`;
			case "meta":
				return `${mark} ${theme.fg("dim", `          ${row.text}`)}`;
		}
	}

	private sideLines(view: TaskView | undefined): string[] {
		const head = (text: string) => theme.fg("muted", text);
		const lines = [head("files")];
		this.files.forEach((file, index) => {
			const mark = index === this.fileIndex ? theme.fg("accent", "›") : " ";
			const seen = this.viewed.has(index) && index !== this.fileIndex ? theme.fg("dim", " ✓") : "";
			const size = `+${file.added}${file.removed ? ` −${file.removed}` : ""}`;
			lines.push(
				`${mark} ${theme.fg("text", cut(file.path, SIDE_WIDTH - size.length - 5))} ${theme.fg("dim", size)}${seen}`,
			);
		});
		const proof = view?.proof;
		const proves = (proof?.checks ?? []).filter((check) => check.kind === "requirement" && check.passed === true);
		if (proves.length > 0 || (view?.requirements.length ?? 0) > 0) {
			lines.push("", head("proves"));
			const ids =
				proves.length > 0
					? proves.map((check) => check.requirement ?? check.name)
					: (view?.requirements ?? []).map((r) => r.id);
			lines.push(
				`  ${theme.fg("text", ids.join(" "))}${proves.length > 0 ? "" : theme.fg("dim", " · not proven yet")}`,
			);
			if (proof?.testsTouched !== undefined) {
				lines.push(
					theme.fg("dim", `  ${proof.testsTouched} existing tests changed,`),
					theme.fg("dim", "  skipped or deleted"),
				);
			}
		}
		if (proof?.scope) {
			lines.push("", head("scope"));
			lines.push(theme.fg("dim", `  ${proof.scope.files} files${proof.scope.allInPlan ? ", all in the plan" : ""}`));
			if (proof.scope.newPackages !== undefined) {
				lines.push(
					theme.fg(
						"dim",
						`  ${proof.scope.newPackages === 0 ? "no new packages" : `${proof.scope.newPackages} new packages`}`,
					),
				);
			}
		}
		if ((proof?.notVerified.length ?? 0) > 0) {
			lines.push("", head("not verified"));
			for (const item of proof!.notVerified) lines.push(theme.fg("dim", `  ${item}`));
		}
		if (proof?.review) {
			lines.push(
				"",
				head("review note"),
				theme.fg("text", `  "${proof.review.quote}"`),
				theme.fg("dim", `  ${proof.review.by}`),
			);
		}
		return lines;
	}

	private composerLines(width: number): string[] {
		const where = this.where();
		const prompt = `${theme.fg("accent", `you on ${where?.line ?? "?"}`)}  `;
		const view = this.view();
		const after =
			view?.state === "proven" && view.pullRequest
				? `enter send as a follow-up on ${view.branch} · re-proven before PR #${view.pullRequest.number} updates · esc cancel`
				: view?.state === "stopped"
					? "enter send · the task runs again with it and is proven again · esc cancel"
					: "enter send · its agents read it when their turn ends · esc cancel";
		return [
			this.composing!.render(prompt, "say what to change on this line", width, true),
			theme.fg("dim", `       ${after}`),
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
