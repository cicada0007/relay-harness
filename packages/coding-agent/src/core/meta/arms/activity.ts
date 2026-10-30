/**
 * WHAT AN AGENT IS DOING, AS IT DOES IT (E1, D-104's amendment of 30 Oct 2026). Each arm's harness output is read line
 * by line as it comes, into events for the run's log: every command it ran with its exit code, every file it changed,
 * where it is in its own plan, the tokens it has used, a stall (no output for `STALL_AFTER_MS`, M02's 90 s) and its
 * end, with "said done" when it ended saying it was finished. The run's log writes each task's own log from them
 * (`TaskLogWriter`, `@relay/supervisor`), which every redesigned screen reads (Main §05, "One log, many views").
 *
 * What it reads, by harness:
 * - Claude Code's stream-json: `tool_use` and its `tool_result` (Bash, Edit, MultiEdit, Write, TodoWrite), and each
 *   message's usage.
 * - Codex's `exec --json`: completed `command_execution` (with `exit_code`) and `file_change` items, `todo_list` items,
 *   and each turn's usage.
 * - Relay's own worker reports its tool calls itself at the end of each turn (`relayToolEvents`, used by the queue's
 *   task runner), so a Relay arm needs nothing read here.
 *
 * It never changes what an arm does: it only listens. Nothing it reads is what the agent said about its work; a
 * command's own test count ("419 passing") is kept as a claim, and Relay's proof stays the verifier's.
 */

import { harnessActor } from "@relay/supervisor";
import { SANDBOX_REPO_DIR } from "../../sandbox/check-runner.js";
import type { ArmSpec, FinishedAttempt, PickResult, VerifierCheck } from "../types.js";
import type { ArmEvent } from "./run-arms.js";
import { isRecord, parseJsonLine, textOf } from "./steps.js";

/** No output for this long and the agent is stalled (M02 `stall_after`): its spinner stops, its timer keeps counting. */
export const STALL_AFTER_MS = 90_000;

/** What a harness driver tells the arm runner as its harness works. */
export interface ArmReport {
	/** One line of the harness's own output, as it came. */
	line(line: string): void;
	/** The harness showed it is working without a line to read (Relay's worker finished a turn). */
	alive(): void;
}

/**
 * Silence, timed: `stalled` once nothing came for `afterMs`, `active` on the next output. Each is said once per
 * change. Its timer never holds the process open.
 */
export class StallWatch {
	private last: number;
	private stalled = false;
	private timer: NodeJS.Timeout | undefined;
	private running = false;

	constructor(
		private readonly on: { stalled(quietMs: number): void; active(quietMs: number): void },
		private readonly afterMs = STALL_AFTER_MS,
		private readonly now: () => number = Date.now,
	) {
		this.last = now();
	}

	start(): void {
		this.running = true;
		this.last = this.now();
		this.schedule();
	}

	/** Output came. */
	output(): void {
		if (!this.running) return;
		const at = this.now();
		if (this.stalled) {
			this.stalled = false;
			this.on.active(at - this.last);
		}
		this.last = at;
		this.schedule();
	}

	stop(): void {
		this.running = false;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}

	private schedule(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (!this.running || this.stalled) return;
			this.stalled = true;
			this.on.stalled(this.now() - this.last);
		}, this.afterMs);
		this.timer.unref?.();
	}
}

export interface ArmActivityOptions {
	arm: ArmSpec;
	/** Its sandbox letter, by start order: "a", "b", … */
	sandbox: string;
	/** Its copy of the repository, so a changed file is named from the repository's root. */
	worktree: string;
	emit: (event: ArmEvent) => void;
	/**
	 * Added 30 Oct 2026 (the audit's fixes). The model a "default" arm will run on, when its driver knows it before the
	 * harness starts (`ArmDriver.modelFor`). Without it, a Claude Code arm's start waits for the stream's first line,
	 * which names the model Claude Code chose; any other arm's start says "default".
	 */
	model?: string;
	/** Whether its harness's lines come through `line`, so its silence means something. Relay's worker reports itself. */
	watchSilence: boolean;
	now?: () => number;
	stallAfterMs?: number;
}

/** A tool call Claude Code made, until its result comes. */
interface PendingCall {
	name: string;
	input: Record<string, unknown>;
	/** Added 30 Oct 2026 (C04): the agent's own words just before the call, its one-line reason for an edit. */
	note?: string;
}

/** One arm's activity, from its start to its end. */
export class ArmActivity implements ArmReport {
	readonly actor: string;
	private readonly now: () => number;
	private readonly pending = new Map<string, PendingCall>();
	private readonly messageTokens = new Map<string, number>();
	private turnTokens = 0;
	private plan: string | undefined;
	private readonly stall: StallWatch | undefined;
	private readonly roots: string[];
	/** A Claude Code arm's start, held until its stream says the model it runs on. */
	private startHeld = false;

	constructor(private readonly options: ArmActivityOptions) {
		this.actor = harnessActor(options.arm.harness);
		this.now = options.now ?? Date.now;
		this.roots = [options.worktree, SANDBOX_REPO_DIR].map((root) => root.replace(/\/+$/u, ""));
		this.stall = options.watchSilence
			? new StallWatch(
					{
						stalled: (quietMs) => this.emit({ type: "arm.stalled", quietMs }),
						active: (quietMs) => this.emit({ type: "arm.active", quietMs }),
					},
					options.stallAfterMs ?? STALL_AFTER_MS,
					this.now,
				)
			: undefined;
	}

	/** The arm started on its copy. A later round (a person's message, the repair try) does not start it again. */
	started(): void {
		const model = this.options.model ?? this.options.arm.model;
		// Claude Code says the model it chose on its stream's first line (`system` `init`), a moment after it starts.
		if (model === "default" && this.options.arm.harness === "claude-code" && this.options.watchSilence) {
			this.startHeld = true;
		} else this.sayStarted(model);
		this.stall?.start();
	}

	private sayStarted(model: string): void {
		this.startHeld = false;
		this.emit({
			type: "arm.started",
			model: modelOf(model),
			sandbox: this.options.sandbox,
			harness: this.options.arm.harness,
		});
	}

	/** Watching for silence again, for a later round. */
	resumed(): void {
		this.stall?.start();
	}

	alive(): void {
		this.stall?.output();
	}

	line(line: string): void {
		this.stall?.output();
		const entry = parseJsonLine(line);
		if (!entry) return;
		if (this.startHeld) {
			const message = isRecord(entry.message) ? entry.message : undefined;
			const said = typeof entry.model === "string" ? entry.model : message?.model;
			if (typeof said === "string" && said) this.sayStarted(said);
		}
		if (this.options.arm.harness === "codex") this.codexLine(entry);
		else this.claudeLine(entry);
	}

	/**
	 * The arm ended: its last token count, "said done" when it finished saying so, and how it ended, with its change.
	 * `round` is true for a later round of an arm that already ended once (its claim and end are said again).
	 */
	finished(attempt: Pick<FinishedAttempt, "ending" | "error" | "durationMs" | "diff">): void {
		this.stall?.stop();
		const tokens = this.tokens;
		if (tokens > 0) this.emit({ type: "arm.usage", tokens, final: true });
		const change = changeOfDiff(attempt.diff);
		if (attempt.ending === "finished") this.emit({ type: "arm.said", ...(change ? { change } : {}) });
		this.emit({
			type: "arm.ended",
			ending: attempt.ending,
			...(attempt.error ? { why: attempt.error } : {}),
			durationMs: attempt.durationMs,
			...(change ? { change } : {}),
		});
	}

	/** Stops watching for silence, without saying anything more than a start still held. */
	stop(): void {
		if (this.startHeld) this.sayStarted(this.options.arm.model);
		this.stall?.stop();
	}

	/** The fresh tokens it used so far: input and output, and prompt-cache writes; not prompt-cache reads. */
	get tokens(): number {
		let total = this.turnTokens;
		for (const tokens of this.messageTokens.values()) total += tokens;
		return total;
	}

	private emit(event: { type: string; [key: string]: unknown }): void {
		// Anything else it did comes after its start: a start still held says the model it was given.
		if (this.startHeld && event.type !== "arm.started") this.sayStarted(this.options.arm.model);
		this.options.emit({ ...event, arm: this.options.arm.id, actor: this.actor, at: this.now() });
	}

	private claudeLine(entry: Record<string, unknown>): void {
		const message = entry.message;
		if (!isRecord(message)) return;
		if (entry.type === "assistant") {
			if (typeof message.id === "string" && isRecord(message.usage)) {
				const usage = message.usage;
				const tokens =
					count(usage.input_tokens) + count(usage.output_tokens) + count(usage.cache_creation_input_tokens);
				if (tokens > (this.messageTokens.get(message.id) ?? 0)) {
					this.messageTokens.set(message.id, tokens);
					this.emit({ type: "arm.usage", tokens: this.tokens });
				}
			}
			let said: string | undefined;
			for (const part of Array.isArray(message.content) ? message.content : []) {
				if (!isRecord(part)) continue;
				// C04, C05, T09: what it says it is thinking, and the words it says before a call.
				if (part.type === "thinking" && typeof part.thinking === "string") this.thought(part.thinking);
				if (part.type === "text" && typeof part.text === "string") said = firstLine(part.text);
				if (part.type !== "tool_use" || typeof part.name !== "string") continue;
				const input = isRecord(part.input) ? part.input : {};
				if (part.name === "TodoWrite") this.planned(planOfTodos(input.todos));
				if (typeof part.id === "string") {
					this.pending.set(part.id, { name: part.name, input, ...(said ? { note: said } : {}) });
					const live = liveToolOf(part.name, input);
					if (live) {
						const lines =
							part.name === "Write" && typeof input.content === "string"
								? splitLines(input.content).length
								: undefined;
						this.emit({
							type: "arm.tool",
							verb: live.verb,
							target: this.relativeText(live.target),
							...(lines === undefined ? {} : { lines }),
						});
					}
				}
				said = undefined;
			}
			return;
		}
		if (entry.type !== "user") return;
		// One turn's reads are one line (T09 "Read a, b +3"), said once its results are in.
		const reads: Array<{ path: string; lines?: number }> = [];
		for (const part of Array.isArray(message.content) ? message.content : []) {
			if (!isRecord(part) || part.type !== "tool_result" || typeof part.tool_use_id !== "string") continue;
			const call = this.pending.get(part.tool_use_id);
			if (!call) continue;
			this.pending.delete(part.tool_use_id);
			const failed = part.is_error === true;
			const output = textOf(part.content);
			if (call.name === "Bash" && typeof call.input.command === "string") {
				this.command(call.input.command, failed ? exitCodeIn(output) : 0, output);
			} else if (failed) {
			} else if (call.name === "Read") {
				const path = call.input.file_path ?? call.input.path;
				if (typeof path === "string") reads.push({ path: this.relative(path), lines: numberedLines(output) });
			} else if (call.name === "Grep" || call.name === "Glob") {
				const pattern = call.input.pattern;
				if (typeof pattern === "string") {
					const where = typeof call.input.path === "string" ? [this.relative(call.input.path)] : [];
					this.emit({
						type: "arm.search",
						pattern,
						...(where.length > 0 ? { paths: where } : {}),
						matches: output.split("\n").filter((line) => line.trim()).length,
					});
				}
			} else {
				for (const edit of claudeEdits(call, output)) this.edited(edit);
			}
		}
		if (reads.length === 1) this.emit({ type: "arm.read", path: reads[0]!.path, lines: reads[0]!.lines });
		else if (reads.length > 1) this.emit({ type: "arm.read", paths: reads.map((read) => read.path) });
	}

	private codexLine(entry: Record<string, unknown>): void {
		if (entry.type === "turn.completed" && isRecord(entry.usage)) {
			const usage = entry.usage;
			const input = count(usage.input_tokens);
			const fresh = Math.max(0, input - count(usage.cached_input_tokens)) + count(usage.output_tokens);
			if (fresh > 0) {
				this.turnTokens += fresh;
				this.emit({ type: "arm.usage", tokens: this.tokens });
			}
			return;
		}
		const item = entry.item;
		if (!isRecord(item)) return;
		if (item.type === "todo_list") {
			this.planned(planOfChecklist(item.items));
			return;
		}
		// C04, T08: a command it started, until it finishes.
		if (entry.type === "item.started" && item.type === "command_execution") {
			const command = codexCommand(item.command);
			if (command) this.emit({ type: "arm.tool", verb: "Bash", target: unwrapShell(command) });
			return;
		}
		if (entry.type !== "item.completed") return;
		if (item.type === "reasoning" && typeof item.text === "string") {
			this.thought(item.text);
			return;
		}
		if (item.type === "command_execution") {
			const command = codexCommand(item.command);
			if (!command) return;
			const exitCode =
				typeof item.exit_code === "number" && Number.isInteger(item.exit_code) ? item.exit_code : null;
			this.command(
				unwrapShell(command),
				exitCode,
				typeof item.aggregated_output === "string" ? item.aggregated_output : "",
			);
		} else if (item.type === "file_change" && Array.isArray(item.changes)) {
			for (const change of item.changes) {
				if (!isRecord(change) || typeof change.path !== "string") continue;
				this.edited({
					path: change.path,
					...(change.kind === "add" ? { write: true } : {}),
					...(change.kind === "delete" ? { deleted: true } : {}),
				});
			}
		}
	}

	private command(command: string, exitCode: number | null, output: string): void {
		const summary = testSummary(output);
		const said = lastSaying(output);
		this.emit({
			type: "arm.command",
			command,
			exitCode,
			...(summary ? { summary } : {}),
			...(said ? { output: said } : {}),
		});
	}

	/** What it says it is thinking: its first sentence or two, as it said them. */
	private thought(text: string): void {
		const words = text.trim();
		if (words) this.emit({ type: "arm.think", text: words });
	}

	/** A path inside a command or pattern, named from the repository's root. */
	private relativeText(text: string): string {
		let out = text;
		for (const root of this.roots) if (root) out = out.split(`${root}/`).join("");
		return out;
	}

	private edited(edit: FileEdit): void {
		this.emit({ type: "arm.edit", ...edit, path: this.relative(edit.path) });
	}

	private planned(step: { index: number; of: number; text: string } | undefined): void {
		if (!step) return;
		const key = `${step.index}/${step.of} ${step.text}`;
		if (key === this.plan) return;
		this.plan = key;
		this.emit({ type: "arm.plan", ...step });
	}

	private relative(path: string): string {
		for (const root of this.roots) {
			if (root && path.startsWith(`${root}/`)) return path.slice(root.length + 1);
		}
		return path;
	}
}

/** One file an agent changed. */
export interface FileEdit {
	path: string;
	write?: boolean;
	deleted?: boolean;
	added?: number;
	removed?: number;
	/** Added 30 Oct 2026 (C04): the agent's one-line reason, said just before the edit. */
	note?: string;
	/** Added 30 Oct 2026 (C05, T09): the changed lines, from the line they start at. */
	hunk?: { start: number; lines: string[] };
}

/** At most this many lines of a hunk are kept (`TASK_LOG_HUNK_LINES` in the task log). */
const HUNK_LINES = 40;

/** The files a successful Claude Code edit tool changed, with the lines it added and removed, and the hunk. */
function claudeEdits(call: PendingCall, output = ""): FileEdit[] {
	const path = call.input.file_path ?? call.input.path ?? call.input.notebook_path;
	if (typeof path !== "string") return [];
	const note = call.note ? { note: call.note } : {};
	if (call.name === "Write" && typeof call.input.content === "string") {
		const lines = splitLines(call.input.content);
		return [
			{
				path,
				write: true,
				added: lines.length,
				...note,
				...(lines.length > 0
					? { hunk: { start: 1, lines: lines.slice(0, HUNK_LINES).map((line) => `+${line}`) } }
					: {}),
			},
		];
	}
	if (call.name === "Edit") {
		const hunk = editHunk(call.input.old_string, call.input.new_string, output);
		return [
			{ path, ...lineDelta([[call.input.old_string, call.input.new_string]]), ...note, ...(hunk ? { hunk } : {}) },
		];
	}
	if (call.name === "MultiEdit" && Array.isArray(call.input.edits)) {
		const pairs = call.input.edits.filter(isRecord).map((edit) => [edit.old_string, edit.new_string] as const);
		return [{ path, ...lineDelta(pairs), ...note }];
	}
	if (call.name === "NotebookEdit") return [{ path }];
	return [];
}

/** The tool call a row shows while it runs: "Bash pnpm test tests/api", "Edit src/lib/ratelimit.ts". */
function liveToolOf(name: string, input: Record<string, unknown>): { verb: string; target: string } | undefined {
	const text = (value: unknown) => (typeof value === "string" ? value : undefined);
	switch (name) {
		case "Bash":
			return text(input.command) === undefined ? undefined : { verb: "Bash", target: text(input.command)! };
		case "Edit":
		case "MultiEdit":
		case "Write":
		case "Read":
		case "NotebookEdit": {
			const path = text(input.file_path) ?? text(input.path) ?? text(input.notebook_path);
			return path === undefined ? undefined : { verb: name === "MultiEdit" ? "Edit" : name, target: path };
		}
		case "Grep":
		case "Glob":
			return text(input.pattern) === undefined ? undefined : { verb: name, target: `"${text(input.pattern)}"` };
		default:
			return undefined;
	}
}

/**
 * An Edit's hunk: the lines both texts share at the start and end as context, the old ones removed and the new ones
 * added between. It starts at the line Claude Code's own `cat -n` snippet of the edited file gives the new text's
 * first line ("    12→export function …"); without it there is no start, so no hunk.
 */
export function editHunk(oldText: unknown, newText: unknown, output: string): FileEdit["hunk"] {
	if (typeof oldText !== "string" || typeof newText !== "string") return undefined;
	const before = splitLines(oldText);
	const after = splitLines(newText);
	const first = after[0] ?? before[0];
	if (first === undefined) return undefined;
	let start: number | undefined;
	for (const line of output.split("\n")) {
		const match = line.match(/^\s*(\d+)(?:→|\t)(.*)$/u);
		if (match && match[2] === first) {
			start = Number(match[1]);
			break;
		}
	}
	if (start === undefined) return undefined;
	let head = 0;
	while (head < before.length && head < after.length && before[head] === after[head]) head++;
	let tail = 0;
	while (
		tail < before.length - head &&
		tail < after.length - head &&
		before[before.length - 1 - tail] === after[after.length - 1 - tail]
	)
		tail++;
	const lines = [
		...after.slice(0, head).map((line) => ` ${line}`),
		...before.slice(head, before.length - tail).map((line) => `-${line}`),
		...after.slice(head, after.length - tail).map((line) => `+${line}`),
		...after.slice(after.length - tail).map((line) => ` ${line}`),
	];
	return lines.length > 0 ? { start, lines: lines.slice(0, HUNK_LINES) } : undefined;
}

/** A text's lines, without the empty one after a last newline. */
function splitLines(text: string): string[] {
	if (!text) return [];
	const lines = text.split("\n");
	return lines.at(-1) === "" ? lines.slice(0, -1) : lines;
}

/** How many numbered lines a Read printed (Claude Code's `cat -n` form), or undefined when it printed none. */
function numberedLines(output: string): number | undefined {
	const count = output.split("\n").filter((line) => /^\s*\d+(?:→|\t)/u.test(line)).length;
	return count > 0 ? count : undefined;
}

/** The first line of what an agent said, when it says something. */
function firstLine(text: string): string | undefined {
	const line = text
		.split("\n")
		.map((each) => each.trim())
		.find((each) => each.length > 0);
	return line || undefined;
}

/** A command's output's last line that says something ("PASS tests/api/upload.test.ts (14 tests) 2.1s"). */
function lastSaying(output: string): string | undefined {
	const lines = output
		.replace(/\x1b\[[0-9;]*m/gu, "")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	return lines.find((line) => /^(PASS|FAIL|ok|✓|✗)\b/u.test(line)) ?? lines.at(-1);
}

/** The command a Codex `command_execution` item ran, joined. */
function codexCommand(command: unknown): string {
	if (Array.isArray(command)) return command.filter((part): part is string => typeof part === "string").join(" ");
	return typeof command === "string" ? command : "";
}

/**
 * The tool calls of one turn of Relay's own worker as events for the run's log (E1): each `bash` with its exit code,
 * and each `edit` with the lines it changed. The queue's task runner sends them as each turn ends, for the queue's own
 * attempts and for Relay's arms, whose runner adds the arm.
 */
export function relayToolEvents(
	toolCalls: readonly { id: string; name: string; arguments: Record<string, unknown> }[],
	results: readonly { toolCallId: string; isError: boolean; content: unknown }[],
	worktree: string,
): ArmEvent[] {
	const events: ArmEvent[] = [];
	const root = worktree.replace(/\/+$/u, "");
	const relative = (path: string) => (path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path);
	for (const call of toolCalls) {
		const result = results.find((each) => each.toolCallId === call.id);
		if (!result) continue;
		const output = textOf(result.content);
		if (call.name === "bash" && typeof call.arguments.command === "string") {
			const summary = testSummary(output);
			events.push({
				type: "arm.command",
				actor: "relay",
				command: call.arguments.command,
				exitCode: result.isError ? exitCodeIn(output) : 0,
				...(summary ? { summary } : {}),
			});
		} else if (call.name === "edit" && typeof call.arguments.path === "string" && !result.isError) {
			const edits = Array.isArray(call.arguments.edits) ? call.arguments.edits.filter(isRecord) : [];
			events.push({
				type: "arm.edit",
				actor: "relay",
				path: relative(call.arguments.path),
				...lineDelta(edits.map((edit) => [edit.oldText, edit.newText] as const)),
			});
		}
	}
	return events;
}

/** The exit code a failed command's output names ("Exit code 2", "Command exited with code 1"), or null. */
export function exitCodeIn(output: string): number | null {
	const match = output.match(/\b(?:exit(?:ed)?(?: with)? code|exit status)\s+(\d+)/iu);
	return match ? Number(match[1]) : null;
}

/**
 * What a command's own output says of its tests, from its last lines: "419 passing", "2 failed". Undefined when it
 * printed no test count. The agent's own count is a claim; Relay's proof runs the tests again on a clean copy.
 */
export function testSummary(output: string): string | undefined {
	const tail = output.slice(-4000);
	const last = (pattern: RegExp): { count: number; word: string } | undefined => {
		let found: { count: number; word: string } | undefined;
		for (const match of tail.matchAll(pattern)) found = { count: Number(match[1]), word: match[2] ?? "" };
		return found;
	};
	const failed = last(/(\d+)\s+(failing|failed)\b/giu);
	const passed = last(/(\d+)\s+(passing|passed)\b/giu);
	if (failed && failed.count > 0) return `${failed.count} ${failed.word.toLowerCase()}`;
	if (passed) return `${passed.count} ${passed.word.toLowerCase()}`;
	return undefined;
}

/** "bash -lc 'pnpm test'" is "pnpm test": the command Codex ran, as a person reads it. */
export function unwrapShell(command: string): string {
	const match = command.match(/^(?:\/\S*\/)?(?:ba|z)?sh\s+-l?c\s+([\s\S]+)$/u);
	if (!match?.[1]) return command;
	const inner = match[1].trim();
	if (inner.length >= 2 && inner.startsWith("'") && inner.endsWith("'"))
		return inner.slice(1, -1).replace(/'\\''/gu, "'");
	if (inner.length >= 2 && inner.startsWith('"') && inner.endsWith('"')) return inner.slice(1, -1);
	return inner;
}

/** A unified diff's size: files, lines added and removed. Undefined for an empty diff. */
export function changeOfDiff(diff: string): { files: number; added: number; removed: number } | undefined {
	if (!diff.trim()) return undefined;
	let files = 0;
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) files++;
		else if (line.startsWith("+++") || line.startsWith("---")) continue;
		else if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return { files, added, removed };
}

/**
 * What the verdict on a pick says beyond `meta.pick`'s rows, for the task's log: each checked arm's failed checks
 * (requirements as "R1", "R2" in order), and the requirements the picked attempt proves ("R1–R4").
 */
export function verdictFields(pick: Pick<PickResult, "picked" | "checks">): {
	failed: Record<string, string[]>;
	requirements?: string;
} {
	const failed: Record<string, string[]> = {};
	for (const [arm, checks] of Object.entries(pick.checks)) {
		const names = failedChecks(checks);
		if (names.length > 0 && arm !== pick.picked) failed[arm] = names;
	}
	const picked = pick.picked ? (pick.checks[pick.picked] ?? []) : [];
	const requirements = picked.filter((check) => check.kind === "requirement").length;
	return {
		failed,
		...(requirements === 0 ? {} : { requirements: requirements === 1 ? "R1" : `R1–R${requirements}` }),
	};
}

function failedChecks(checks: readonly VerifierCheck[]): string[] {
	let requirement = 0;
	const names: string[] = [];
	for (const check of checks) {
		if (check.kind === "requirement") requirement++;
		if (check.passed !== false) continue;
		names.push(check.kind === "requirement" ? `R${requirement}` : check.name);
	}
	return names;
}

/** The model as rows show it: "openai/gpt-6.1-sol" is "gpt-6.1-sol"; "default" stays. */
function modelOf(model: string): string {
	const slash = model.lastIndexOf("/");
	return slash >= 0 ? model.slice(slash + 1) : model;
}

/** Where Claude Code is in its todo list: the one in progress, else the next one, of all of them. */
function planOfTodos(todos: unknown): { index: number; of: number; text: string } | undefined {
	if (!Array.isArray(todos)) return undefined;
	const items = todos.filter(isRecord).map((todo) => ({
		text:
			typeof todo.activeForm === "string" && todo.status === "in_progress"
				? todo.activeForm
				: String(todo.content ?? ""),
		status: String(todo.status ?? "pending"),
	}));
	return stepOf(
		items.map((item) => ({ text: item.text, done: item.status === "completed", now: item.status === "in_progress" })),
	);
}

/** Where Codex is in its todo list: its first item not done. */
function planOfChecklist(items: unknown): { index: number; of: number; text: string } | undefined {
	if (!Array.isArray(items)) return undefined;
	return stepOf(
		items
			.filter(isRecord)
			.map((item) => ({ text: String(item.text ?? ""), done: item.completed === true, now: false })),
	);
}

function stepOf(
	items: { text: string; done: boolean; now: boolean }[],
): { index: number; of: number; text: string } | undefined {
	if (items.length === 0) return undefined;
	let at = items.findIndex((item) => item.now);
	if (at < 0) at = items.findIndex((item) => !item.done);
	if (at < 0) at = items.length - 1;
	const item = items[at];
	return item && item.text ? { index: at + 1, of: items.length, text: item.text } : undefined;
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The lines a set of replacements added and removed: lines of the new text not in the old, and the other way. */
function lineDelta(pairs: readonly (readonly [unknown, unknown])[]): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const [oldText, newText] of pairs) {
		const before = typeof oldText === "string" ? oldText.split("\n") : [];
		const after = typeof newText === "string" ? newText.split("\n") : [];
		const left = new Map<string, number>();
		for (const line of before) left.set(line, (left.get(line) ?? 0) + 1);
		for (const line of after) {
			const seen = left.get(line) ?? 0;
			if (seen > 0) left.set(line, seen - 1);
			else added++;
		}
		for (const seen of left.values()) removed += seen;
	}
	return { added, removed };
}
