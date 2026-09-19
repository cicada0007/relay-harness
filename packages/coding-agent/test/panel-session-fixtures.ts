/**
 * DASH-11: task sessions for the panel's tests, made in the test rather than committed. Each entry has the shape
 * `SessionManager` writes (`core/session-manager.ts`): a header, then one JSON entry per line with its id, parent and
 * time; the queue's own records go in as `relay.queue` custom entries, as `QueueTaskRunner.recordTaskEvent` writes
 * them. Nothing is random and no clock is read.
 */

import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { QueueStore } from "@relay/supervisor";
import type { PanelEvent } from "../src/panel/api-types.js";

export const SESSION_START = Date.UTC(2026, 8, 19, 9, 0, 0);
export const SESSION_QUEUE = "local/tiny-1234abcd";

/** Builds a session's entries, one second apart. */
export class SessionWriter {
	readonly entries: Array<Record<string, unknown>> = [];
	private next = 0;
	private call = 0;

	constructor(cwd = "/work/tiny", extra: Record<string, unknown> = {}) {
		this.entries.push({ type: "session", version: 3, id: "s-1", timestamp: this.time(), cwd, ...extra });
	}

	private time(): string {
		return new Date(SESSION_START + this.next++ * 1000).toISOString();
	}

	entry(type: string, fields: Record<string, unknown>): this {
		this.entries.push({ type, id: `e${this.entries.length}`, parentId: null, timestamp: this.time(), ...fields });
		return this;
	}

	message(message: Record<string, unknown>): this {
		return this.entry("message", { message: { timestamp: SESSION_START, ...message } });
	}

	user(text: string): this {
		return this.message({ role: "user", content: text });
	}

	/** A reply: its text, its tool calls, and a thinking block the panel must never read. */
	reply(options: { text?: string; calls?: Array<{ name: string; arguments: unknown }>; stop?: string } = {}): this {
		const calls = (options.calls ?? []).map((call) => ({
			type: "toolCall",
			id: `c${++this.call}`,
			name: call.name,
			arguments: call.arguments,
		}));
		return this.message({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "SECRET-THINKING never shown", thinkingSignature: "sig" },
				...(options.text ? [{ type: "text", text: options.text }] : []),
				...calls,
			],
			provider: "p",
			model: "worker-1",
			usage: {
				input: 1200,
				output: 300,
				cacheRead: 8000,
				cacheWrite: 500,
				totalTokens: 10_000,
				cost: { input: 0.001, output: 0.002, cacheRead: 0.0005, cacheWrite: 0.0005, total: 0.004 },
			},
			stopReason: options.stop ?? (calls.length > 0 ? "toolUse" : "stop"),
		});
	}

	result(tool: string, text: string, isError = false): this {
		return this.message({
			role: "toolResult",
			toolCallId: `c${this.call}`,
			toolName: tool,
			content: [{ type: "text", text }],
			isError,
		});
	}

	/** A queue record, as the supervisor writes it into the task's session. */
	queue(data: Record<string, unknown>): this {
		return this.entry("custom", { customType: "relay.queue", data });
	}

	/** A turn: a reply with one call, and its result. */
	turn(n: number, output = `ok ${n}`): this {
		return this.reply({
			text: `Step ${n}.`,
			calls: [{ name: "bash", arguments: { command: `npm test -- --step ${n}` } }],
		}).result("bash", output);
	}

	text(): string {
		return `${this.entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
	}

	write(file: string): string {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, this.text());
		return file;
	}
}

/** A long task session: attempt 1 of `first` turns, then attempt 2 of `second`, whose last output is long. */
export function longSession(first: number, second: number): SessionWriter {
	const writer = new SessionWriter().queue({
		type: "attempt.started",
		taskId: "t0001",
		attempt: 1,
		branch: "relay/a",
	});
	writer.user("Add a health route.\n\nDone when npm test passes.");
	for (let turn = 1; turn <= first; turn++) writer.turn(turn);
	writer.queue({
		type: "attempt.finished",
		taskId: "t0001",
		attempt: 1,
		outcome: "gates_failed",
		turns: first,
		costUsd: 0.4,
		commit: "0123456789abcdef0123456789abcdef01234567",
		gates: [{ command: "npm test", exitCode: 1, durationMs: 4000 }],
	});
	writer.queue({ type: "attempt.started", taskId: "t0001", attempt: 2, branch: "relay/a", sessionFile: "/x.jsonl" });
	writer.user("Try again: npm test failed.");
	for (let turn = 1; turn <= second; turn++) {
		writer.turn(turn, turn === second ? `LONG-OUTPUT ${"x".repeat(5_000)} END-OF-OUTPUT` : `ok ${turn}`);
	}
	return writer;
}

/** A run log's records, as `RunEventLog` writes them. */
export function writeRunEvents(dir: string, runId: string, events: readonly PanelEvent[]): void {
	mkdirSync(join(dir, "runs", runId), { recursive: true });
	writeFileSync(
		join(dir, "runs", runId, "events.jsonl"),
		`${events.map((event) => JSON.stringify({ ...event, run: runId })).join("\n")}\n`,
	);
}

export interface SessionScene {
	home: string;
	dir: string;
	sessionsDir: string;
	/** A finished run whose attempts link to their sessions, good and refused. */
	linkedRun: string;
	/** An older run whose log predates the link. */
	oldRun: string;
	/** The queue's latest run, working now when `live` was asked for. */
	liveRun: string;
	files: Record<"first" | "fresh" | "old" | "live" | "mine", string>;
	/** Session paths the panel must refuse, one per attempt of t0004, in order. */
	refused: string[];
}

/**
 * A queue with three runs over `root/agent/supervisor`:
 * - `linkedRun`: t0001's two attempts (the second went on with the first's session, then a fresh one), t0004's six
 *   attempts, each naming a path the panel must refuse, and t0005's one in the configured sessions folder;
 * - `oldRun`: t0002 and t0003, with no link: t0002's task still names its session, t0003's none;
 * - `liveRun`: t0006's attempt, still working when `live` (the queue's lock names this process).
 */
export async function writeSessionScene(
	root: string,
	runs: { linked: string; old: string; live: string },
	options: { first?: number; second?: number; live?: boolean } = {},
): Promise<SessionScene> {
	const agentDir = join(root, "agent");
	const home = join(agentDir, "supervisor");
	const dir = join(home, SESSION_QUEUE);
	const sessionsDir = join(dir, "sessions");
	const store = await QueueStore.init(dir, {
		repo: { owner: "local", name: "tiny-1234abcd", path: join(root, "tiny") },
		baseBranch: "main",
	});
	for (const title of ["Add a health route", "Fix the parser", "Tidy the docs", "Refused paths", "Mine", "Live one"]) {
		await store.addTask({ title, brief: title });
	}
	const files = {
		first: longSession(options.first ?? 300, options.second ?? 150).write(join(sessionsDir, "first.jsonl")),
		fresh: new SessionWriter()
			.user("A fresh start after the session before it was stuck.")
			.reply({ text: "Reading the output.", calls: [{ name: "read", arguments: { path: "src/health.ts" } }] })
			.result("read", `HUGE ${"y".repeat(1_500_000)}`)
			.turn(2)
			.write(join(sessionsDir, "fresh.jsonl")),
		old: new SessionWriter().user("Fix the parser.").turn(1).write(join(sessionsDir, "old.jsonl")),
		live: new SessionWriter()
			.queue({ type: "attempt.started", taskId: "t0006", attempt: 1, branch: "relay/live" })
			.user("Live one.")
			.turn(1)
			.write(join(sessionsDir, "live.jsonl")),
		mine: new SessionWriter()
			.user("From the configured folder.")
			.turn(1)
			.write(join(agentDir, "sessions", "mine.jsonl")),
	};
	await store.update("t0001", (task) => {
		task.sessionFile = files.fresh;
	});
	await store.update("t0002", (task) => {
		task.sessionFile = files.old;
	});
	await store.update("t0006", (task) => {
		task.sessionFile = files.live;
		task.status = "running";
	});

	// What the panel must refuse: outside the folder, a link, `..`, another queue's session, a folder linked out of
	// it, and a relative path. Each exists, so only the check stands between it and the page.
	const elsewhere = new SessionWriter().user("SECRET-ELSEWHERE").write(join(root, "elsewhere", "x.jsonl"));
	symlinkSync(files.first, join(sessionsDir, "link.jsonl"));
	const theirs = new SessionWriter()
		.user("SECRET-THEIRS")
		.write(join(home, "local", "other-5678abcd", "sessions", "theirs.jsonl"));
	symlinkSync(join(root, "elsewhere"), join(sessionsDir, "sub"));
	const refused = [
		elsewhere,
		join(sessionsDir, "link.jsonl"),
		`${sessionsDir}/../sessions/first.jsonl`,
		theirs,
		join(sessionsDir, "sub", "x.jsonl"),
		"sessions/first.jsonl",
	];

	const at = (minute: number) => new Date(SESSION_START + minute * 60_000).toISOString();
	const attempt = (taskId: string, n: number, minute: number, extra: Record<string, unknown> = {}): PanelEvent => ({
		ts: at(minute),
		type: "attempt.started",
		taskId,
		attempt: n,
		branch: `relay/${taskId}`,
		base: "main",
		...extra,
	});
	const linked = (taskId: string, n: number, minute: number, sessionFile: string): PanelEvent => ({
		ts: at(minute),
		type: "attempt.session",
		taskId,
		attempt: n,
		sessionFile,
	});
	const finished = (taskId: string, n: number, minute: number, outcome: string): PanelEvent => ({
		ts: at(minute),
		type: "attempt.finished",
		taskId,
		attempt: n,
		outcome,
		turns: 3,
		costUsd: 0.2,
	});
	writeRunEvents(dir, runs.old, [
		{ ts: at(0), type: "run.started", model: "p/worker", base: "main" },
		attempt("t0002", 1, 1),
		finished("t0002", 1, 2, "verified"),
		attempt("t0003", 1, 3),
		finished("t0003", 1, 4, "verified"),
		{ ts: at(5), type: "run.finished", verified: 2, parked: 0, costUsd: 0.4, stopReason: "drained" },
	]);
	writeRunEvents(dir, runs.linked, [
		{ ts: at(10), type: "run.started", model: "p/worker", base: "main" },
		attempt("t0001", 1, 11),
		linked("t0001", 1, 11, files.first),
		{ ts: at(12), type: "attempt.progress", taskId: "t0001", attempt: 1, turn: 3, costUsd: 0.1 },
		finished("t0001", 1, 13, "gates_failed"),
		attempt("t0001", 2, 14, { sessionFile: files.first }),
		linked("t0001", 2, 15, files.fresh),
		finished("t0001", 2, 16, "verified"),
		...refused.flatMap((path, index) => [
			attempt("t0004", index + 1, 17 + index),
			linked("t0004", index + 1, 17 + index, path),
			finished("t0004", index + 1, 17 + index, "error"),
		]),
		attempt("t0005", 1, 30),
		linked("t0005", 1, 30, files.mine),
		finished("t0005", 1, 31, "verified"),
		{ ts: at(32), type: "run.finished", verified: 2, parked: 1, costUsd: 1, stopReason: "drained" },
	]);
	writeRunEvents(dir, runs.live, [
		{ ts: at(40), type: "run.started", model: "p/worker", base: "main" },
		attempt("t0006", 1, 41),
		linked("t0006", 1, 41, files.live),
		{ ts: at(42), type: "attempt.progress", taskId: "t0006", attempt: 1, turn: 1, costUsd: 0.01 },
	]);
	if (options.live) writeFileSync(join(dir, "supervisor.pid"), `${process.pid}\n`);
	return { home, dir, sessionsDir, linkedRun: runs.linked, oldRun: runs.old, liveRun: runs.live, files, refused };
}
