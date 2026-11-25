import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	TASK_LOG_HUNK_LINES,
	TASK_LOG_TEXT_MAX,
	type TaskEvent,
	type TaskLogBase,
	type TaskLogChange,
	type TaskLogEntry,
	type TaskLogHunk,
	type TaskLogLine,
	type TaskLogState,
	type TaskStop,
	type TaskStopWhose,
} from "./types.js";

/** Sortable and unique enough for one machine: the start time, then four random hex digits. */
export function newRunId(now = Date.now()): string {
	const stamp = new Date(now)
		.toISOString()
		.replace(/[-:]/gu, "")
		.replace(/\.\d+Z$/u, "Z");
	return `${stamp}-${randomBytes(2).toString("hex")}`;
}

export function runDirFor(queueDir: string, runId: string): string {
	return join(queueDir, "runs", runId);
}

/**
 * One queue run's event log. Every state change of the run and its tasks is one JSON line.
 *
 * E1 (D-104's amendment of 30 Oct 2026): given the queue's folder (`taskLogs`), it also writes each task's own log,
 * `<queue>/tasks/<id>/log.jsonl`, from the same events (`TaskLogWriter`). Both the queue's own runner and the
 * meta-harness's runner already send every event here, so neither writes a task's log itself.
 */
export class RunEventLog {
	readonly file: string;
	private readonly taskLogs: TaskLogWriter | undefined;

	constructor(
		readonly dir: string,
		readonly runId: string,
		private readonly now: () => number = Date.now,
		taskLogs?: { queueDir: string },
	) {
		this.file = join(dir, "events.jsonl");
		this.taskLogs = taskLogs ? new TaskLogWriter(taskLogs.queueDir, now) : undefined;
	}

	async append(event: TaskEvent): Promise<void> {
		await mkdir(this.dir, { recursive: true });
		const line = { ts: new Date(this.now()).toISOString(), run: this.runId, ...event };
		await appendFile(this.file, `${JSON.stringify(line)}\n`);
		await this.taskLogs?.write(event);
	}

	/**
	 * E1: an event for the tasks' own logs only, which the run's log does not keep: the queue's worker saying it is done
	 * (`attempt.said`), a line the run's log never had. Nothing is written when the task logs are off.
	 */
	async note(event: TaskEvent): Promise<void> {
		await this.taskLogs?.write(event);
	}
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* THE PER-TASK LOG (E1)                                                                                            */
/* ---------------------------------------------------------------------------------------------------------------- */

/** Where a task's log is: `<queue>/tasks/<id>/log.jsonl`. */
export function taskLogFile(queueDir: string, taskId: string): string {
	if (!taskId || /[/\\]/u.test(taskId) || taskId === "." || taskId === "..") {
		throw new Error(`not a task id: ${JSON.stringify(taskId)}`);
	}
	return join(queueDir, "tasks", taskId, "log.jsonl");
}

/** A line before the log numbers it: `at` defaults to the time it is written. */
export type TaskLogDraft = Omit<TaskLogBase, "seq" | "taskId" | "at"> & { at?: number } & TaskLogLine;

/**
 * One task's log, appended to and never edited. Lines are numbered on from the last one already in the file, so the
 * numbering runs on across runs; appends from one process are written one at a time, in the order they were made.
 */
export class TaskLog {
	readonly file: string;
	private next: number | undefined;
	private writing: Promise<unknown> = Promise.resolve();

	constructor(
		queueDir: string,
		readonly taskId: string,
		private readonly now: () => number = Date.now,
	) {
		this.file = taskLogFile(queueDir, taskId);
	}

	append(draft: TaskLogDraft): Promise<TaskLogEntry> {
		const written = this.writing.then(() => this.write(draft));
		this.writing = written.catch(() => undefined);
		return written;
	}

	private async write(draft: TaskLogDraft): Promise<TaskLogEntry> {
		if (this.next === undefined) {
			const existing = await readTaskLogFile(this.file);
			this.next = existing.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1;
		}
		const { at, ...rest } = draft;
		const entry = { seq: this.next, at: at ?? this.now(), taskId: this.taskId, ...rest } as TaskLogEntry;
		await mkdir(join(this.file, ".."), { recursive: true });
		await appendFile(this.file, `${JSON.stringify(entry)}\n`);
		this.next++;
		return entry;
	}
}

/** Every line of a task's log, oldest first. A missing file is an empty log; a line that is not an entry is skipped. */
export async function readTaskLog(queueDir: string, taskId: string): Promise<TaskLogEntry[]> {
	return readTaskLogFile(taskLogFile(queueDir, taskId));
}

export async function readTaskLogFile(file: string): Promise<TaskLogEntry[]> {
	const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return "";
		throw error;
	});
	return [...parseTaskLog(text)];
}

/** The entries of a log's text. */
export function* parseTaskLog(text: string): Generator<TaskLogEntry> {
	for (const line of text.split("\n")) {
		const entry = parseTaskLogLine(line);
		if (entry) yield entry;
	}
}

/** One line of a task's log, or undefined when it is not an entry. */
export function parseTaskLogLine(line: string): TaskLogEntry | undefined {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return undefined;
	try {
		const value: unknown = JSON.parse(trimmed);
		if (!isRecord(value)) return undefined;
		if (typeof value.seq !== "number" || typeof value.at !== "number") return undefined;
		if (typeof value.kind !== "string" || typeof value.actor !== "string" || typeof value.taskId !== "string") {
			return undefined;
		}
		return value as unknown as TaskLogEntry;
	} catch {
		return undefined;
	}
}

/** A task's log as a stream, line by line, so a long log is never read whole. A missing file yields nothing. */
export async function* streamTaskLog(queueDir: string, taskId: string): AsyncGenerator<TaskLogEntry> {
	const file = taskLogFile(queueDir, taskId);
	const input = createReadStream(file, { encoding: "utf8" });
	const opened = await new Promise<boolean>((resolve, reject) => {
		input.once("open", () => resolve(true));
		input.once("error", (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? resolve(false) : reject(error)));
	});
	if (!opened) return;
	const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
	try {
		for await (const line of lines) {
			const entry = parseTaskLogLine(line);
			if (entry) yield entry;
		}
	} finally {
		lines.close();
		input.destroy();
	}
}

/** How rows name an agent's harness (decision 5): "claude-code" is "claude", "cli:aider" is "aider". */
export function harnessActor(harness: string): string {
	if (harness === "claude-code") return "claude";
	if (harness.startsWith("cli:")) return harness.slice("cli:".length);
	return harness;
}

/** Tokens an agent must use past the last line before another tokens line is written. Its last count always is. */
export const TASK_LOG_TOKEN_STEP = 5_000;

/** What the log remembers of a task between events, for the attempt under way. */
interface TaskMemory {
	attempt?: number;
	/** Arm id to the agent's name, from the route and each arm's start. */
	arms: Map<string, string>;
	/** The meta-harness worked this attempt: its arms said done, and its verdicts name them. */
	meta: boolean;
	/** Arm ids already given a proven verdict this attempt. */
	proven: Set<string>;
	/** The agent whose attempt was picked this attempt. */
	picked?: string;
	/** The last tokens line, by agent. */
	tokens: Map<string, number>;
}

/**
 * Writes each task's log from the run's events. It remembers, for each task, the arms of the attempt under way, so a
 * verdict names the agent rather than its arm id; and it writes a tokens line only every `TASK_LOG_TOKEN_STEP` tokens.
 */
export class TaskLogWriter {
	private readonly logs = new Map<string, TaskLog>();
	private readonly memory = new Map<string, TaskMemory>();

	constructor(
		readonly queueDir: string,
		private readonly now: () => number = Date.now,
	) {}

	/** Writes the lines an event makes in its task's log, if any. */
	async write(event: TaskEvent): Promise<TaskLogEntry[]> {
		const taskId = event.taskId;
		if (typeof taskId !== "string" || !taskId) return [];
		let memory = this.memory.get(taskId);
		if (!memory) {
			memory = { arms: new Map(), meta: false, proven: new Set(), tokens: new Map() };
			this.memory.set(taskId, memory);
		}
		const drafts = taskLogLinesOf(event, memory);
		if (drafts.length === 0) return [];
		let log = this.logs.get(taskId);
		if (!log) {
			log = new TaskLog(this.queueDir, taskId, this.now);
			this.logs.set(taskId, log);
		}
		const written: TaskLogEntry[] = [];
		for (const draft of drafts) written.push(await log.append(draft));
		return written;
	}
}

/**
 * The lines one run-log event makes in its task's log. The events, by who sends them:
 * - the supervisor: `attempt.started` (running), `attempt.said` (its worker said done), `attempt.finished` (its checks
 *   on a clean checkout, each a run with its exit code), `task.verified` (proven), `task.parked` (stopped),
 *   `task.retry`, `task.requeued` (queued, or waiting at a plan limit), `task.paused`, `task.interrupted`,
 *   `task.cancelled`;
 * - every agent's runner (`meta/arms/activity.ts`, and the queue's own worker): `arm.started`, `arm.command`,
 *   `arm.edit`, `arm.plan`, `arm.usage`, `arm.stalled`, `arm.active`, `arm.said`, `arm.ended`; the worker's
 *   `attempt.progress` gives its tokens, and its `models.failing` and `models.answering` say when its model calls keep
 *   failing and when they answer again;
 * - the meta-harness's runner: `meta.route` (the arms), `meta.proven`, `meta.checks` and `meta.pick` (verdicts);
 * - the meta-harness's question desk (E7, D-108): `task.question`, `task.answered` and `task.question.closed`.
 * Anything else makes no line.
 */
function taskLogLinesOf(event: TaskEvent, memory: TaskMemory): TaskLogDraft[] {
	const attempt = num(event.attempt);
	const at = num(event.at);
	const armId = str(event.arm);
	const actorOf = (id: string | undefined, fallback = "relay") =>
		(id ? memory.arms.get(id) : undefined) ?? str(event.actor) ?? fallback;
	const base = (actor: string): Omit<TaskLogBase, "seq" | "taskId" | "at"> & { at?: number } => ({
		actor,
		...(at === undefined ? {} : { at }),
		...(attempt === undefined ? {} : { attempt }),
		...(armId ? { arm: armId } : {}),
	});
	const relay = (line: TaskLogLine, about?: string): TaskLogDraft =>
		({ ...base("relay"), ...(about ? { about } : {}), ...line }) as TaskLogDraft;
	const agent = (line: TaskLogLine): TaskLogDraft => ({ ...base(actorOf(armId)), ...line }) as TaskLogDraft;
	const state = (to: TaskLogState, extra: Partial<Extract<TaskLogLine, { kind: "state" }>> = {}): TaskLogDraft =>
		relay({ kind: "state", state: to, ...extra });

	switch (event.type) {
		case "attempt.started": {
			// A new attempt: what the last one knew of its arms and verdicts is not this one's.
			memory.attempt = attempt;
			memory.arms.clear();
			memory.meta = false;
			memory.proven.clear();
			memory.picked = undefined;
			return [state("running", attempt && attempt > 1 ? { reason: `attempt ${attempt}` } : {})];
		}
		case "meta.route": {
			memory.meta = true;
			for (const arm of Array.isArray(event.arms) ? event.arms : []) {
				if (isRecord(arm) && typeof arm.id === "string" && typeof arm.harness === "string") {
					memory.arms.set(arm.id, harnessActor(arm.harness));
				}
			}
			return [];
		}
		case "arm.started": {
			const actor = str(event.actor);
			if (armId && actor) memory.arms.set(armId, actor);
			return [
				agent({
					kind: "start",
					model: str(event.model) ?? "default",
					...(str(event.sandbox) ? { sandbox: str(event.sandbox) } : {}),
					...(str(event.harness) ? { harness: str(event.harness) } : {}),
				}),
			];
		}
		case "arm.command": {
			const command = str(event.command);
			if (!command) return [];
			const summary = str(event.summary);
			const output = textCut(event.output);
			return [
				agent({
					kind: "run",
					command,
					exitCode: exitCodeOf(event.exitCode),
					...(event.timedOut === true ? { timedOut: true } : {}),
					...(summary ? { summary, claim: true } : {}),
					...(output ? { output } : {}),
				}),
			];
		}
		case "arm.edit": {
			const path = str(event.path);
			if (!path) return [];
			const note = textCut(event.note);
			const hunk = hunkOf(event.hunk);
			return [
				agent({
					kind: "edit",
					path,
					...(event.write === true ? { write: true } : {}),
					...(event.deleted === true ? { deleted: true } : {}),
					...(num(event.added) === undefined ? {} : { added: num(event.added) }),
					...(num(event.removed) === undefined ? {} : { removed: num(event.removed) }),
					...(note ? { note } : {}),
					...(hunk ? { hunk } : {}),
				}),
			];
		}
		case "arm.read": {
			const paths = Array.isArray(event.paths)
				? event.paths.filter((each): each is string => typeof each === "string" && each.length > 0)
				: [];
			const path = str(event.path) ?? paths[0];
			if (!path) return [];
			return [
				agent({
					kind: "read",
					path,
					...(paths.length > 1 ? { paths } : {}),
					...(num(event.lines) === undefined ? {} : { lines: num(event.lines) }),
				}),
			];
		}
		case "arm.search": {
			const pattern = str(event.pattern);
			if (!pattern) return [];
			const paths = Array.isArray(event.paths)
				? event.paths.filter((path): path is string => typeof path === "string")
				: [];
			return [
				agent({
					kind: "search",
					pattern,
					...(paths.length > 0 ? { paths } : {}),
					...(num(event.matches) === undefined ? {} : { matches: num(event.matches) }),
				}),
			];
		}
		case "arm.think": {
			const text = textCut(event.text, true);
			return text ? [agent({ kind: "think", text })] : [];
		}
		case "arm.tool": {
			const verb = str(event.verb);
			const target = str(event.target);
			const lines = num(event.lines);
			return verb && target !== undefined
				? [agent({ kind: "tool", verb, target, ...(lines === undefined ? {} : { lines }) })]
				: [];
		}
		case "arm.plan": {
			const index = num(event.index);
			const of = num(event.of);
			const text = str(event.text);
			if (index === undefined || of === undefined || text === undefined) return [];
			return [agent({ kind: "plan", index, of, text })];
		}
		case "arm.usage":
		case "attempt.progress": {
			const tokens = event.type === "arm.usage" ? num(event.tokens) : freshTokens(event.tokens);
			if (tokens === undefined) return [];
			const actor = actorOf(armId);
			const key = armId ?? actor;
			const last = memory.tokens.get(key) ?? 0;
			if (event.final !== true && tokens - last < TASK_LOG_TOKEN_STEP) return [];
			if (tokens === last) return [];
			memory.tokens.set(key, tokens);
			return [{ ...base(actor), kind: "tokens", tokens }];
		}
		case "arm.stalled":
			return [agent({ kind: "stall", quietMs: num(event.quietMs) ?? 0 })];
		case "arm.active":
			return [agent({ kind: "active", quietMs: num(event.quietMs) ?? 0 })];
		case "models.failing":
			return [
				agent({
					kind: "models-failing",
					who: str(event.who) ?? "The models",
					reason: str(event.reason) ?? "the calls fail",
				}),
			];
		case "models.answering":
			return [agent({ kind: "models-answering", failedMs: num(event.failedMs) ?? 0 })];
		case "arm.said": {
			const change = changeOf(event.change);
			return [
				agent({
					kind: "said",
					claim: "done",
					...(change ? { change } : {}),
					...(str(event.commit) ? { commit: str(event.commit) } : {}),
				}),
			];
		}
		case "attempt.said": {
			// The queue's own worker said it is done. Under the meta-harness each arm said so itself.
			if (memory.meta) return [];
			const change = changeOf(event.diff);
			return [
				{
					...base("relay"),
					kind: "said",
					claim: "done",
					...(change ? { change } : {}),
					...(str(event.commit) ? { commit: str(event.commit) } : {}),
				},
			];
		}
		case "arm.ended": {
			const change = changeOf(event.change);
			return [
				agent({
					kind: "ended",
					ending: str(event.ending) ?? "finished",
					...(str(event.why) ? { why: str(event.why) } : {}),
					...(num(event.durationMs) === undefined ? {} : { durationMs: num(event.durationMs) }),
					...(change ? { change } : {}),
				}),
			];
		}
		case "meta.proven": {
			if (!armId) return [];
			memory.proven.add(armId);
			const stopped = Array.isArray(event.stopped)
				? event.stopped.filter((id): id is string => typeof id === "string").map((id) => actorOf(id, id))
				: [];
			return [
				relay(
					{
						kind: "verdict",
						verdict: "proven",
						level: "L1",
						early: true,
						...(stopped.length > 0 ? { stopped } : {}),
						...(str(event.reason) ? { reason: str(event.reason) } : {}),
					},
					actorOf(armId),
				),
			];
		}
		case "meta.checks": {
			const lines: TaskLogDraft[] = [];
			const checks = isRecord(event.checks) ? event.checks : {};
			const commits = isRecord(event.commits) ? event.commits : {};
			for (const [id, list] of Object.entries(checks)) {
				const about = actorOf(id, id);
				const commit = str(commits[id]);
				for (const check of Array.isArray(list) ? list : []) {
					if (!isRecord(check) || typeof check.name !== "string") continue;
					const passed = check.passed === true ? true : check.passed === false ? false : null;
					const detail = str(check.detail);
					const exit = detail?.match(/\bexit (\d+)\b/u);
					const line: TaskLogLine =
						check.kind === "project" && exit
							? {
									kind: "run",
									command: check.name,
									exitCode: Number(exit[1]),
									clean: true,
									...(commit ? { commit } : {}),
								}
							: {
									kind: "check",
									name: check.name,
									check: str(check.kind) ?? "check",
									passed,
									...(detail ? { detail } : {}),
								};
					lines.push({ ...relay(line, about), arm: id } as TaskLogDraft);
				}
			}
			return lines;
		}
		case "meta.pick": {
			const lines: TaskLogDraft[] = [];
			const picked = str(event.picked);
			const rows = Array.isArray(event.attempts) ? event.attempts.filter(isRecord) : [];
			const failed = isRecord(event.failed) ? event.failed : {};
			if (picked) {
				memory.picked = actorOf(picked, picked);
				if (!memory.proven.has(picked)) {
					memory.proven.add(picked);
					const testsTouched = num(event.testsTouched);
					const requirements = str(event.requirements);
					lines.push({
						...relay(
							{
								kind: "verdict",
								verdict: "proven",
								level: "L1",
								...(requirements ? { requirements } : {}),
								...(testsTouched === undefined ? {} : { testsTouched }),
							},
							memory.picked,
						),
						arm: picked,
					} as TaskLogDraft);
				}
			}
			for (const row of rows) {
				const id = str(row.arm);
				if (!id || id === picked) continue;
				const names = Array.isArray(failed[id])
					? (failed[id] as unknown[]).filter((name): name is string => typeof name === "string")
					: [];
				// Only an attempt Relay checked gets a verdict: one stopped early, or that failed to run, was not checked.
				if (names.length === 0) continue;
				lines.push({
					...relay({ kind: "verdict", verdict: "failed", failed: names }, actorOf(id, id)),
					arm: id,
				} as TaskLogDraft);
			}
			if (!picked) {
				lines.push(
					relay({
						kind: "verdict",
						verdict: "failed",
						...(str(event.reason) ? { reason: str(event.reason) } : {}),
					}),
				);
			}
			return lines;
		}
		case "attempt.finished": {
			const commit = str(event.commit);
			const gates = Array.isArray(event.gates) ? event.gates.filter(isRecord) : [];
			return gates
				.filter((gate) => typeof gate.command === "string")
				.map((gate) =>
					relay(
						{
							kind: "run",
							command: gate.command as string,
							exitCode: exitCodeOf(gate.exitCode),
							clean: true,
							...(gate.timedOut === true ? { timedOut: true } : {}),
							...(commit ? { commit: commit.slice(0, 7) } : {}),
						},
						memory.picked,
					),
				);
		}
		case "task.verified": {
			const lines: TaskLogDraft[] = [];
			const commit = str(event.commit)?.slice(0, 7);
			// The queue's own worker is proven by the supervisor's checks; a meta-harness attempt already has its verdict.
			if (!memory.picked) {
				lines.push(relay({ kind: "verdict", verdict: "proven", level: "L1" }, memory.meta ? undefined : "relay"));
			}
			const url = str(event.pullRequest);
			const number = url ? pullNumber(url) : undefined;
			lines.push(
				state("proven", {
					...(commit ? { commit } : {}),
					...(url && number !== undefined ? { pullRequest: { number, url } } : {}),
				}),
			);
			return lines;
		}
		case "task.parked": {
			// E6: the structured stop, when the attempt's runner gave one, goes on the line as it is.
			const stop = taskStopOf(event.stop);
			return [
				state("stopped", {
					...(str(event.reason) ? { reason: firstLine(str(event.reason) as string) } : {}),
					...(stop ? { stop } : {}),
				}),
			];
		}
		case "task.retry":
			return [state("queued", { reason: `another attempt after ${str(event.outcome) ?? "a failed one"}` })];
		case "task.requeued": {
			const reason = str(event.reason);
			if (event.waiting === true) {
				const resumesAt = num(event.resumesAt);
				const provider = str(event.provider);
				return [
					state("waiting", {
						...(reason ? { reason } : {}),
						...(resumesAt === undefined ? {} : { resumesAt }),
						...(provider ? { provider } : {}),
					}),
				];
			}
			return [state("queued", reason ? { reason } : {})];
		}
		case "task.paused":
			return [
				state("queued", { reason: str(event.reason) ? `paused: ${str(event.reason)}` : "paused by a person" }),
			];
		case "task.interrupted":
			return [state("queued", { reason: "the run stopped mid-attempt" })];
		case "task.cancelled":
			return [
				state("stopped", { reason: str(event.note) ? `cancelled: ${str(event.note)}` : "cancelled by a person" }),
			];
		case "task.question": {
			const text = str(event.text);
			if (!text) return [];
			const choices = Array.isArray(event.choices)
				? event.choices.filter((choice): choice is string => typeof choice === "string")
				: undefined;
			const recommended = num(event.recommended);
			const command = str(event.command);
			const why = str(event.why);
			const blockedBy = str(event.blockedBy);
			return [
				agent({
					kind: "question",
					text,
					...(choices && choices.length > 0 ? { choices } : {}),
					...(recommended === undefined ? {} : { recommended }),
					...(command ? { command } : {}),
					...(why ? { why } : {}),
					...(blockedBy ? { blockedBy } : {}),
				}),
				state("needs-answer"),
			];
		}
		case "task.answered": {
			const text = str(event.answer);
			const choice = num(event.choice);
			return [
				{ ...base("you"), kind: "answer", text: text ?? "", ...(choice === undefined ? {} : { choice }) },
				state("running"),
			];
		}
		case "task.question.closed":
			// E7: it closed itself; the task's next line says where it went (running, proven, stopped).
			return [relay({ kind: "closed", reason: str(event.reason) ?? "it closed" })];
		default:
			return [];
	}
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* THE LOG AS TEXT (Main §05)                                                                                       */
/* ---------------------------------------------------------------------------------------------------------------- */

/** Options for `formatTaskLogLine`. */
export interface TaskLogTextOptions {
	/** The time zone the clock column is in. Default: this machine's. */
	timeZone?: string;
}

/**
 * One line of a task's log as plain text, in Main §05's columns: number, time, who, what, on what, and what came of it.
 *   0039  07:01  codex   run    pnpm test                       419 passing · claim
 *   0041  07:02  relay   run    pnpm test · clean · a4c9e12     exit 0
 * The redesign's `relay log` and `relay watch` print it; nothing in it is coloured, so it reads the same piped.
 */
export function formatTaskLogLine(entry: TaskLogEntry, options: TaskLogTextOptions = {}): string {
	const [kind, target, detail] = columnsOf(entry, options);
	const head = `${String(entry.seq).padStart(4, "0")}  ${clock(entry.at, options)}  ${entry.actor.padEnd(7)} ${kind.padEnd(6)} `;
	return detail ? `${head}${target.padEnd(31)} ${detail}` : `${head}${target}`.trimEnd();
}

/** Every line, as `formatTaskLogLine` writes each. */
export function formatTaskLog(entries: Iterable<TaskLogEntry>, options: TaskLogTextOptions = {}): string[] {
	return [...entries].map((entry) => formatTaskLogLine(entry, options));
}

function columnsOf(entry: TaskLogEntry, options: TaskLogTextOptions): [string, string, string] {
	const about = entry.about;
	switch (entry.kind) {
		case "state": {
			const target = entry.phase ? `${entry.state} · ${entry.phase}` : entry.state;
			const parts = [
				entry.commit,
				entry.pullRequest ? `PR #${entry.pullRequest.number}` : undefined,
				entry.resumesAt === undefined ? undefined : `resumes ${clock(entry.resumesAt, options)}`,
				entry.reason,
			];
			return ["state", target, joined(parts)];
		}
		case "start":
			return ["start", entry.model, entry.sandbox ? `sandbox ${entry.sandbox}` : ""];
		case "run": {
			const target = entry.clean
				? joined([entry.command, "clean", entry.commit?.slice(0, 7)])
				: about
					? `${entry.command} · ${about}`
					: entry.command;
			const outcome = entry.timedOut
				? "timed out"
				: entry.exitCode === null
					? "no exit code"
					: `exit ${entry.exitCode}`;
			const detail = entry.summary ? joined([entry.summary, entry.claim ? "claim" : undefined]) : outcome;
			return ["run", target, detail];
		}
		case "edit": {
			if (entry.deleted) return ["delete", entry.path, ""];
			const counts = [
				entry.added === undefined ? undefined : `+${entry.added}`,
				entry.removed ? `−${entry.removed}` : undefined,
			]
				.filter(Boolean)
				.join(" ");
			return [entry.write ? "write" : "edit", entry.path, counts];
		}
		case "plan":
			return ["plan", `${entry.index}/${entry.of}`, entry.text];
		case "read":
			return ["read", entry.path, entry.lines === undefined ? "" : `${entry.lines} lines`];
		case "search":
			return [
				"search",
				`"${entry.pattern}"${entry.paths?.length ? ` in ${entry.paths.join(", ")}` : ""}`,
				entry.matches === undefined ? "" : `${entry.matches} matches`,
			];
		case "think":
			return ["think", `"${entry.text}"`, ""];
		case "tool":
			return ["tool", `${entry.verb} ${entry.target}`.trim(), "running"];
		case "tokens":
			return ["tokens", tokensText(entry.tokens), ""];
		case "stall":
			return ["quiet", `no output for ${durationText(entry.quietMs)}`, ""];
		case "active":
			return ["active", `output again after ${durationText(entry.quietMs)}`, ""];
		case "models-failing":
			return ["wait", `${entry.who} ${notAnswering(entry.who)}`, `${entry.reason} · trying again`];
		case "models-answering":
			return ["active", `answering again after ${durationText(entry.failedMs)}`, ""];
		case "said":
			return ["said", "done", ""];
		case "check": {
			const mark = entry.passed === true ? "✓" : entry.passed === false ? "✗" : "○";
			return ["check", about ? `${entry.name} · ${about}` : entry.name, joined([mark, entry.detail])];
		}
		case "verdict": {
			if (entry.verdict === "proven") {
				const parts = [
					`✓ ${about ?? "attempt"}`,
					entry.level,
					entry.requirements,
					entry.testsTouched === undefined ? undefined : `${entry.testsTouched} tests touched`,
					entry.early ? "as it ended" : undefined,
					entry.stopped && entry.stopped.length > 0 ? `stopped ${entry.stopped.join(", ")}` : undefined,
					entry.reason,
				];
				return ["proven", joined(parts), ""];
			}
			const parts = [`✗ ${about ?? "no attempt proven"}`, ...(entry.failed ?? []), entry.reason];
			return ["failed", joined(parts), ""];
		}
		case "ended":
			return [
				"ended",
				entry.ending,
				joined([entry.why, entry.durationMs === undefined ? undefined : durationText(entry.durationMs)]),
			];
		case "question":
			return ["asked", `"${entry.text}"`, joined([entry.command, entry.blockedBy])];
		case "answer":
			return ["answer", `"${entry.text}"`, ""];
		case "closed":
			return ["closed", "question", entry.reason];
	}
}

/** "aren't answering" after "Relay's models", "isn't answering" after one provider's name. */
export function notAnswering(who: string): string {
	return /models$/u.test(who) ? "aren't answering" : "isn't answering";
}

/** "06:58", in the given time zone. */
function clock(at: number, options: TaskLogTextOptions): string {
	return new Intl.DateTimeFormat("en-GB", {
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
		...(options.timeZone ? { timeZone: options.timeZone } : {}),
	}).format(new Date(at));
}

/** "1m30s", "45s", "2h05m". */
export function durationText(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** "18.4k tok", "950 tok". */
function tokensText(tokens: number): string {
	return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k tok` : `${tokens} tok`;
}

function joined(parts: readonly (string | undefined)[]): string {
	return parts.filter((part): part is string => typeof part === "string" && part.length > 0).join(" · ");
}

/* ---------------------------------------------------------------------------------------------------------------- */

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A one-line text for the log: whitespace folded, cut at `TASK_LOG_TEXT_MAX` characters. */
function textCut(value: unknown, keepLines = false): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = keepLines
		? value
				.split("\n")
				.map((line) => line.replace(/\s+/gu, " ").trim())
				.filter((line) => line.length > 0)
				.join("\n")
		: value.replace(/\s+/gu, " ").trim();
	if (!text) return undefined;
	const chars = [...text];
	return chars.length > TASK_LOG_TEXT_MAX ? `${chars.slice(0, TASK_LOG_TEXT_MAX - 1).join("")}…` : text;
}

/** An edit's hunk, when it is well formed: a start line and at most `TASK_LOG_HUNK_LINES` diff lines. */
function hunkOf(value: unknown): TaskLogHunk | undefined {
	if (!isRecord(value) || !Array.isArray(value.lines)) return undefined;
	const start = num(value.start);
	const lines = value.lines
		.filter((line): line is string => typeof line === "string" && /^[+\- ]/u.test(line))
		.slice(0, TASK_LOG_HUNK_LINES);
	if (start === undefined || start < 1 || lines.length === 0) return undefined;
	return { start: Math.floor(start), lines };
}

function exitCodeOf(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) ? value : null;
}

const STOP_WHOSE: ReadonlySet<string> = new Set<TaskStopWhose>(["relay", "agents", "provider", "repo", "you"]);

/** A `task.parked` event's structured stop (E6), when it is well formed. */
function taskStopOf(value: unknown): TaskStop | undefined {
	if (!isRecord(value) || typeof value.cause !== "string" || typeof value.whose !== "string") return undefined;
	if (!STOP_WHOSE.has(value.whose)) return undefined;
	return structuredClone(value) as unknown as TaskStop;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstLine(text: string): string {
	return text.split("\n", 1)[0] ?? text;
}

function pullNumber(url: string): number | undefined {
	const match = url.match(/\/pull\/(\d+)/u);
	return match ? Number(match[1]) : undefined;
}

/** A change's size from a `DiffSize` (`deleted`) or a `TaskLogChange` (`removed`). */
function changeOf(value: unknown): TaskLogChange | undefined {
	if (!isRecord(value)) return undefined;
	const files = num(value.files);
	const added = num(value.added);
	const removed = num(value.removed) ?? num(value.deleted);
	if (files === undefined || added === undefined || removed === undefined) return undefined;
	return { files, added, removed };
}

/** The fresh tokens of a turn's buckets: what was read new and written, not what came from the prompt cache. */
function freshTokens(value: unknown): number | undefined {
	if (!isRecord(value)) return undefined;
	const input = num(value.input) ?? 0;
	const output = num(value.output) ?? 0;
	const cacheWrite = num(value.cacheWrite) ?? 0;
	const total = input + output + cacheWrite;
	return total > 0 ? total : undefined;
}
