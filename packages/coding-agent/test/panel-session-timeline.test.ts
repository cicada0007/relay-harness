/**
 * DASH-11: the session-level timeline (DASHBOARD §4 Runs, §7 Run detail, §8 Timeline, §12.2 Timeline).
 *
 * - Renderers: every entry type the session manager writes, found in its own source, becomes lines in the spec's words
 *   (context built, model call, action, observation, commit, check, compaction, checkpoint, subagent), whole, bare or
 *   malformed, without throwing and without "undefined"; anything it does not know gets a line of its own; a model's
 *   thinking is never read.
 * - The route: an attempt's sessions come from its run's log, or, in a log older than the link, from the task; a path
 *   outside the queue's sessions folder, a link, `..`, another queue's session, a folder linked out and a relative
 *   path are all refused; a long session pages 200 lines at a time with its kinds counted and its turns found; a
 *   growing session is read only for what it gained; Show more reads one record whole; every route needs the cookie.
 * - The page, the committed bundle in the headless harness: the run page's attempt lines and the Runs page's task
 *   sessions open the Session view, and a working attempt's session is followed without reading again what it holds.
 */

import {
	appendFileSync,
	closeSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENV_LEGACY_SESSION_DIR, ENV_SESSION_DIR } from "../src/config.js";
import type {
	PanelAttemptSession,
	PanelEvent,
	PanelRunsIndex,
	PanelSessionEvents,
	PanelSessionRecord,
	PanelSessionText,
} from "../src/panel/api-types.js";
import { containedSessionFile, SESSION_TEXT_CHARS, SessionLogTail } from "../src/panel/session-log.js";
import { type SessionReading, sessionRecords } from "../src/panel/session-records.js";
import { SESSION_KINDS } from "../src/panel/session-timeline.js";
import { SESSION_LARGE_RECORD_BYTES } from "../src/panel/sessions-view.js";
import { describeEvent, eventDetails, type TimelineDetail } from "../src/panel/timeline.js";
import { openPanel } from "./panel-headless.js";
import { SESSION_QUEUE, type SessionScene, SessionWriter, writeSessionScene } from "./panel-session-fixtures.js";
import { get, getJson, startPanel, type TestPanel } from "./panel-test-server.js";

const LIMITS = { text: SESSION_TEXT_CHARS, large: SESSION_LARGE_RECORD_BYTES };
const BROKEN = /undefined|NaN|\[object Object\]|\bnull\b/u;

/** The lines a session's entries make, read in order as the panel reads them. */
function linesOf(entries: readonly unknown[], limits = LIMITS): PanelSessionRecord[] {
	const reading: SessionReading = { turn: 0 };
	let at = 0;
	return entries.flatMap((entry) => {
		const line = Buffer.from(typeof entry === "string" ? entry : JSON.stringify(entry));
		const records = sessionRecords(line, line.length, at, reading, limits);
		at += line.length + 1;
		return records;
	});
}

function detailText(blocks: TimelineDetail[]): string[] {
	return blocks.flatMap((block) => {
		switch (block.kind) {
			case "gates":
				return block.gates.flatMap((gate) => [gate.command, gate.took]);
			case "log":
			case "text":
			case "output":
				return [block.text];
			case "list":
				return [block.title, ...block.items];
			case "changes":
				return [block.title, ...block.items.flatMap((item) => [item.path, item.note])];
			default:
				return [];
		}
	});
}

function expectWords(line: string, what: string): void {
	expect(typeof line, what).toBe("string");
	expect(line.trim().length, what).toBeGreaterThan(0);
	expect(line, what).not.toMatch(BROKEN);
	expect(line, what).not.toMatch(/\(\)|:\s*$| {2}/u);
}

/** Every entry type `SessionManager` writes: the header, and each `type:` of the entry union in its own source. */
function writtenEntryTypes(): string[] {
	const source = readFileSync(fileURLToPath(new URL("../src/core/session-manager.ts", import.meta.url)), "utf8");
	const types = [...source.matchAll(/extends SessionEntryBase \{\n\ttype: "([a-z_]+)";/gu)].flatMap(
		(match) => match[1] ?? [],
	);
	return ["session", ...types];
}

/** One entry of every type the session manager writes, and the other shapes of each, with the lines they make. */
const ENTRIES: Array<{ entry: Record<string, unknown>; types: string[]; words: RegExp }> = [
	{
		entry: { type: "session", version: 3, id: "s", timestamp: "2026-09-19T09:00:00.000Z", cwd: "/work/tiny" },
		types: ["session.context"],
		words: /^Session started in \/work\/tiny$/u,
	},
	{
		entry: {
			type: "session",
			id: "s",
			timestamp: "2026-09-19T09:00:00.000Z",
			cwd: "/w",
			parentSession: "p",
			rlmDepth: 1,
		},
		types: ["session.context"],
		words: /a subagent's own session/u,
	},
	{
		entry: { type: "message", message: { role: "user", content: "Fix the parser.\nMore." } },
		types: ["session.context"],
		words: /^Prompt: Fix the parser\.$/u,
	},
	{
		entry: {
			type: "message",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Look at this" },
					{ type: "image", data: "AAAA", mimeType: "image/png" },
				],
			},
		},
		types: ["session.context"],
		words: /^Prompt: Look at this · 1 image not shown$/u,
	},
	{
		entry: {
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "SECRET-THINKING" },
					{ type: "text", text: "Running the tests." },
					{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } },
					{
						type: "toolCall",
						id: "c2",
						name: "edit",
						arguments: { path: "src/a.ts", oldText: "a", newText: "b" },
					},
				],
				provider: "p",
				model: "worker-1",
				usage: {
					input: 1200,
					output: 300,
					cacheRead: 8000,
					cacheWrite: 500,
					totalTokens: 10000,
					cost: { total: 0.004 },
				},
				stopReason: "toolUse",
			},
		},
		types: ["session.model", "session.action", "session.action"],
		words: /^Turn 1 · worker-1 · 10k tokens · <\$0\.01 · 2 tool calls$/u,
	},
	{
		entry: {
			type: "message",
			message: {
				role: "assistant",
				content: [],
				provider: "p",
				model: "worker-1",
				stopReason: "error",
				errorMessage: "Overloaded",
			},
		},
		types: ["session.model"],
		words: /failed: Overloaded$/u,
	},
	{
		entry: {
			type: "message",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "c3",
						name: "ipython",
						arguments: { code: "h = await rlm('Review the API for breaking changes', name='api-reviewer')" },
					},
				],
			},
		},
		types: ["session.model", "session.subagent"],
		words: /^Turn 1 · 1 tool call$/u,
	},
	{
		entry: {
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c4", name: "bash", arguments: { command: 'git commit -am "Fix the parser"' } },
				],
			},
		},
		types: ["session.model", "session.commit"],
		words: /^Turn 1 · 1 tool call$/u,
	},
	{
		entry: {
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "bash",
				content: [{ type: "text", text: "3 passed" }],
			},
		},
		types: ["session.observation"],
		words: /^bash returned 8 B: 3 passed$/u,
	},
	{
		entry: {
			type: "message",
			message: {
				role: "toolResult",
				toolName: "bash",
				content: [{ type: "text", text: "FAIL a.test.ts" }],
				isError: true,
			},
		},
		types: ["session.observation"],
		words: /^bash failed with 14 B: FAIL a\.test\.ts$/u,
	},
	{
		entry: { type: "message", message: { role: "bashExecution", command: "ls -la", output: "a\nb", exitCode: 2 } },
		types: ["session.action"],
		words: /^A person ran \$ ls -la · exit 2$/u,
	},
	{
		entry: { type: "message", message: { role: "compactionSummary", summary: "Earlier: read the parser." } },
		types: ["session.compaction"],
		words: /^Earlier turns were summarised/u,
	},
	{
		entry: { type: "message", message: { role: "branchSummary", summary: "Tried another fix." } },
		types: ["session.checkpoint"],
		words: /^Went back to an earlier point/u,
	},
	{
		entry: {
			type: "message",
			message: { role: "custom", customType: "agent_message", content: "done", display: true },
		},
		types: ["session.subagent"],
		words: /^A message between agents: done$/u,
	},
	{
		entry: {
			type: "message",
			message: {
				role: "custom",
				customType: "rlm_child_failure",
				content: "RLM child api-reviewer (sub-1) failed: timeout",
				display: true,
			},
		},
		types: ["session.subagent"],
		words: /^RLM child api-reviewer \(sub-1\) failed: timeout$/u,
	},
	{
		entry: {
			type: "message",
			message: { role: "custom", customType: "compaction_outcome", content: "Saved 40k tokens", display: true },
		},
		types: ["session.compaction"],
		words: /^Compaction: Saved 40k tokens$/u,
	},
	{
		entry: { type: "message", message: { role: "custom", customType: "note", content: "Heads up", display: true } },
		types: ["session.context"],
		words: /^Note: Heads up$/u,
	},
	{
		entry: {
			type: "message",
			message: { role: "custom", customType: "heartbeat_prompt", content: "tick", display: false },
		},
		types: [],
		words: /^$/u,
	},
	{
		entry: { type: "message", message: { role: "robot", content: "?" } },
		types: ["session.other"],
		words: /^A robot message this page does not know$/u,
	},
	{
		entry: { type: "thinking_level_change", thinkingLevel: "high" },
		types: ["session.context"],
		words: /^Thinking level set to high$/u,
	},
	{
		entry: { type: "service_tier_change", serviceTier: "priority" },
		types: ["session.context"],
		words: /^Service tier set to priority$/u,
	},
	{
		entry: { type: "model_change", provider: "p", modelId: "worker-2" },
		types: ["session.context"],
		words: /^Model set to worker-2$/u,
	},
	{
		entry: {
			type: "compaction",
			summary: "Read the parser and its tests.",
			firstKeptEntryId: "e9",
			tokensBefore: 120_000,
		},
		types: ["session.compaction"],
		words: /^Compacted: 120k tokens of earlier turns summarised to save room$/u,
	},
	{
		entry: { type: "branch_summary", fromId: "e3", summary: "Tried a regex first." },
		types: ["session.checkpoint"],
		words: /^Went back to an earlier point; the branch left was summarised$/u,
	},
	{
		entry: { type: "custom", customType: "goal_state", data: { goal: "x" } },
		types: ["session.other"],
		words: /^A goal state record$/u,
	},
	{
		entry: { type: "custom", customType: "relay.refinement", data: { kind: "memory" } },
		types: ["session.context"],
		words: /^Refine recorded what it learned$/u,
	},
	{
		entry: {
			type: "custom",
			customType: "relay.queue",
			data: {
				type: "attempt.finished",
				taskId: "t0001",
				attempt: 1,
				outcome: "gates_failed",
				turns: 3,
				costUsd: 0.3,
				commit: "0123456789abcdef",
				gates: [{ command: "npm test", exitCode: 1, durationMs: 4000 }],
			},
		},
		types: ["session.commit", "session.check"],
		words: /^Committed 0123456789 at the end of attempt 1$/u,
	},
	{
		entry: { type: "custom", customType: "relay.queue", data: { type: "task.paused", taskId: "t0001" } },
		types: ["session.checkpoint"],
		words: /^Paused; back in the queue, and the next run resumes its session$/u,
	},
	{
		entry: {
			type: "custom",
			customType: "relay.queue",
			data: { type: "control.applied", action: "message", taskId: "t0001" },
		},
		types: ["session.context"],
		words: /^Received a person's message$/u,
	},
	{
		entry: {
			type: "custom",
			customType: "relay.queue",
			data: { type: "check.tests", command: "npm test", tests: 12, failed: 1, skipped: 1 },
		},
		types: ["session.check"],
		words: /^npm test: 10 passed, 1 failed, 1 skipped$/u,
	},
	{
		entry: {
			type: "child_usage_attributed",
			targetId: "e4",
			childUsage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { total: 0.02 } },
			aggregateUsage: {},
			origin: "spawn_task",
		},
		types: ["session.subagent"],
		words: /^A subagent's model call: 150 tokens, \$0\.02, counted in this session's spend$/u,
	},
	{
		entry: {
			type: "custom_message",
			customType: "rlm_child_terminal_notice",
			content: "RLM child w (sub-2) was cancelled",
			display: true,
		},
		types: ["session.subagent"],
		words: /was cancelled$/u,
	},
	{
		entry: { type: "custom_message", customType: "autonomous_status", content: "Working", display: true },
		types: ["session.context"],
		words: /^Note: Working$/u,
	},
	{
		entry: { type: "label", targetId: "e3", label: "before the refactor" },
		types: ["session.checkpoint"],
		words: /^Marked “before the refactor”$/u,
	},
	{
		entry: { type: "label", targetId: "e3" },
		types: ["session.checkpoint"],
		words: /^A mark was taken off$/u,
	},
	{
		entry: { type: "session_info", name: "Parser work" },
		types: ["session.context"],
		words: /^Named “Parser work”$/u,
	},
	{ entry: { type: "session_state", state: { status: "archived" } }, types: ["session.context"], words: /archived$/u },
	{
		entry: { type: "agent_status", status: { summary: "Tests pass; writing docs", basedOnMessageCount: 4 } },
		types: ["session.context"],
		words: /^Status: Tests pass; writing docs$/u,
	},
	{
		entry: {
			type: "git_state",
			git: { repoUrl: "https://SECRET-TOKEN@github.com/acme/app", branch: "relay/a", commit: "abcdef0123456789" },
		},
		types: ["session.context"],
		words: /^Git: relay\/a at abcdef0123$/u,
	},
	{ entry: { type: "something_new", payload: 1 }, types: ["session.other"], words: /^A something new record/u },
	{ entry: { id: "no type" }, types: ["session.other"], words: /^A record this page does not know$/u },
];

describe("session renderers on every entry type the session manager writes", () => {
	it("has an entry of every type the session manager writes, and each makes lines of the spec's kinds", () => {
		const written = writtenEntryTypes();
		// About fifteen types: if this finds far fewer, the search has stopped finding them.
		expect(written.length).toBeGreaterThanOrEqual(15);
		const sampled = new Set(ENTRIES.map(({ entry }) => entry.type));
		expect(written.filter((type) => !sampled.has(type))).toEqual([]);
		const kinds = new Set(ENTRIES.flatMap(({ types }) => types));
		expect(SESSION_KINDS.filter((kind) => !kinds.has(kind))).toEqual([]);
	});

	for (const { entry, types, words } of ENTRIES) {
		it(`words ${String(entry.type)} ${JSON.stringify(entry).slice(0, 60)}`, () => {
			const lines = linesOf([{ id: "e1", parentId: null, timestamp: "2026-09-19T09:00:01.000Z", ...entry }]);
			expect(lines.map((line) => line.type)).toEqual(types);
			for (const line of lines) {
				expectWords(describeEvent(line), `${line.type} line`);
				for (const text of detailText(eventDetails(line))) expect(text, `${line.type} details`).not.toMatch(BROKEN);
			}
			if (lines[0]) expect(describeEvent(lines[0])).toMatch(words);
		});
	}

	it("words a tool call by its name and a short summary of its arguments, and a subagent by its name and task", () => {
		const [, bash, edit] = linesOf([ENTRIES[4]?.entry]);
		expect(describeEvent(bash as PanelEvent)).toBe("bash: npm test");
		expect(describeEvent(edit as PanelEvent)).toBe("edit: src/a.ts");
		const args = JSON.stringify({ path: "src/a.ts", oldText: "a", newText: "b" }, null, 2);
		expect(eventDetails(edit as PanelEvent)).toEqual([
			{ kind: "output", text: args, cut: false, bytes: Buffer.byteLength(args) },
		]);
		const [, spawn] = linesOf([ENTRIES[6]?.entry]);
		expect(describeEvent(spawn as PanelEvent)).toBe(
			"Started a subagent “api-reviewer”: Review the API for breaking changes",
		);
		const [, commit] = linesOf([ENTRIES[7]?.entry]);
		expect(describeEvent(commit as PanelEvent)).toBe("Committed with bash: Fix the parser");
		const [model] = linesOf([ENTRIES[4]?.entry]);
		expect(eventDetails(model as PanelEvent)).toEqual([
			{ kind: "list", title: "Tokens", items: ["1.2k input", "300 output", "8k cache read", "500 cache write"] },
			{ kind: "output", text: "Running the tests.", cut: false, bytes: 18 },
		]);
	});

	it("words a queue record in the session as the run page does, and opens its gates under it", () => {
		const [, check] = linesOf([ENTRIES.find(({ types }) => types.join() === "session.commit,session.check")?.entry]);
		expect(describeEvent(check as PanelEvent)).toBe(
			"Attempt 1 ended: gates failed, 3 turns, $0.30; commit 0123456789",
		);
		expect(eventDetails(check as PanelEvent)).toEqual([
			{ kind: "gates", gates: [{ command: "npm test", passed: false, took: "4s" }] },
		]);
	});

	it("never reads a model's thinking, a remote's address, or the path of the session into a line", () => {
		const lines = linesOf([
			...ENTRIES.map(({ entry }) => entry),
			{
				type: "custom",
				customType: "relay.queue",
				data: { type: "attempt.started", attempt: 2, sessionFile: "/SECRET/s.jsonl" },
			},
		]);
		const text = JSON.stringify(lines);
		expect(text).not.toContain("SECRET");
		expect(text).not.toContain("thinkingSignature");
		expect(describeEvent({ ts: "", type: "attempt.session", sessionFile: "/SECRET/s.jsonl" })).not.toContain(
			"SECRET",
		);
	});

	it("counts turns by model call from each attempt's start, and counts on when the same attempt resumes", () => {
		const writer = new SessionWriter()
			.queue({ type: "attempt.started", attempt: 1 })
			.turn(1)
			.turn(2)
			.queue({ type: "attempt.started", attempt: 2 })
			.turn(1)
			.queue({ type: "task.interrupted" })
			// The same attempt, resumed by a later run (D-40).
			.queue({ type: "attempt.started", attempt: 2 })
			.turn(2);
		const models = linesOf(writer.entries).filter((line) => line.type === "session.model");
		expect(models.map((line) => [line.attempt, line.turn])).toEqual([
			[1, 1],
			[1, 2],
			[2, 1],
			[2, 2],
		]);
	});

	it("cuts a long text to fit with its whole size, and names a record too big to read by what its start says", () => {
		const [long] = linesOf([
			{
				type: "message",
				message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "é".repeat(3_000) }] },
			},
		]);
		expect(long).toMatchObject({ type: "session.observation", cut: true, bytes: 6_000 });
		expect((long?.text as string).length).toBe(SESSION_TEXT_CHARS);
		expect(describeEvent(long as PanelEvent)).toMatch(/^bash returned 5\.9 KB: é+…$/u);
		const small = { text: 100, large: 200 };
		const big = (message: Record<string, unknown>) =>
			JSON.stringify({
				type: "message",
				id: "e",
				parentId: null,
				timestamp: "2026-09-19T09:00:00.000Z",
				message: { ...message, content: "z".repeat(500) },
			});
		const lines = linesOf(
			[
				big({ role: "assistant" }),
				big({ role: "toolResult", toolName: "read" }),
				big({ role: "user" }),
				JSON.stringify({ type: "compaction", summary: "s".repeat(500) }),
				JSON.stringify({ type: "custom", data: "d".repeat(500) }),
			],
			small,
		);
		expect(lines.map((line) => [line.type, line.large])).toEqual([
			["session.model", true],
			["session.observation", true],
			["session.context", true],
			["session.compaction", true],
			["session.other", true],
		]);
		expect(lines[0]?.turn).toBe(1);
		expect(describeEvent(lines[1] as PanelEvent)).toMatch(/^read output of \d+ B, too big to read here$/u);
		for (const line of lines) {
			expectWords(describeEvent(line), `${line.type} large`);
			expect(eventDetails(line).at(-1)).toMatchObject({ kind: "output", cut: true });
		}
	});

	it("gives a line that is not a record one of its own, and words every kind bare or malformed", () => {
		expect(linesOf(["{not json", "[1,2]", "42"]).map((line) => [line.type, line.what])).toEqual([
			["session.other", "unreadable"],
			["session.other", "unreadable"],
			["session.other", "unreadable"],
		]);
		const odd: unknown[] = [null, 42, { nested: true }, [null, 1], "", true, Number.NaN];
		for (const type of [...SESSION_KINDS, "session.unknown"]) {
			const bare: PanelEvent = { ts: "", type };
			expectWords(describeEvent(bare), `${type} bare`);
			expect(eventDetails(bare)).toEqual([]);
			const fields = [
				"what",
				"text",
				"tokens",
				"tool",
				"bytes",
				"turn",
				"queue",
				"model",
				"costUsd",
				"large",
				"cut",
			];
			for (let shift = 0; shift < odd.length; shift++) {
				const malformed = {
					ts: "x",
					type,
					...Object.fromEntries(fields.map((field, index) => [field, odd[(index + shift) % odd.length]])),
				} as PanelEvent;
				expect(describeEvent(malformed), `${type} malformed`).not.toMatch(BROKEN);
				for (const text of detailText(eventDetails(malformed))) expect(text).not.toMatch(BROKEN);
			}
			for (const what of [
				"start",
				"prompt",
				"model",
				"thinking",
				"tier",
				"name",
				"state",
				"status",
				"git",
				"note",
				"refine",
				"spawn",
				"usage",
				"message",
				"notice",
				"label",
				"branch",
				"outcome",
				"summary",
				"shell",
				"unreadable",
				"custom",
				"entry",
			]) {
				expectWords(describeEvent({ ts: "", type, what }), `${type} ${what}`);
			}
		}
		// A queue record whose type is a session line's is not followed round: it is worded as the line it is in.
		expect(describeEvent({ ts: "", type: "session.check", queue: { type: "session.check", queue: {} } })).toBe(
			"A check ran",
		);
	});
});

// THE ROUTE AND THE PAGE

const RUNS = { old: "20260919T090000Z-0001", linked: "20260919T091000Z-0002", live: "20260919T094000Z-0003" };

describe("an attempt's session in the panel", () => {
	let root: string;
	let scene: SessionScene;
	let server: TestPanel;
	const previousEnv: Record<string, string | undefined> = {};
	const base = (runId: string, taskId: string, attempt: number) =>
		`/api/queues/${SESSION_QUEUE}/runs/${runId}/sessions/${taskId}/${attempt}`;
	const api = <T>(path: string) => getJson<T>(server.port, server.cookie, path);
	const status = async (path: string, cookie = server.cookie) => (await get(server.port, cookie, path)).status;

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-dash11-")));
		for (const name of [ENV_SESSION_DIR, ENV_LEGACY_SESSION_DIR]) {
			previousEnv[name] = process.env[name];
			delete process.env[name];
		}
		scene = await writeSessionScene(root, RUNS, { live: true });
		server = await startPanel(root, scene.home);
	}, 60_000);

	afterAll(async () => {
		await server?.panel.close();
		for (const [name, value] of Object.entries(previousEnv)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});

	it("lists the sessions an attempt's run log names, oldest first, by name and never by path", async () => {
		const first = await api<PanelAttemptSession>(base(RUNS.linked, "t0001", 1));
		expect(first).toMatchObject({
			taskId: "t0001",
			title: "Add a health route",
			attempt: 1,
			state: "finished",
			outcome: "gates_failed",
			source: "log",
			files: [{ n: 0, name: "first.jsonl", readable: true }],
		});
		const second = await api<PanelAttemptSession>(base(RUNS.linked, "t0001", 2));
		// It went on with the first attempt's session, then a stuck session made it start a fresh one (D-43).
		expect(second.files.map((file) => [file.name, file.readable])).toEqual([
			["first.jsonl", true],
			["fresh.jsonl", true],
		]);
		expect(JSON.stringify([first, second])).not.toContain(root);
		// The configured sessions folder is the other place a session may be.
		const mine = await api<PanelAttemptSession>(base(RUNS.linked, "t0005", 1));
		expect(mine.files).toEqual([expect.objectContaining({ name: "mine.jsonl", readable: true })]);
		expect((await api<PanelSessionEvents>(`${base(RUNS.linked, "t0005", 1)}/events`)).records.length).toBeGreaterThan(
			0,
		);
	});

	it("opens the task's latest session for a log older than the link, and says so; with neither, none", async () => {
		const old = await api<PanelAttemptSession>(base(RUNS.old, "t0002", 1));
		expect(old).toMatchObject({ source: "task", files: [{ name: "old.jsonl", readable: true }] });
		const page = await api<PanelSessionEvents>(`${base(RUNS.old, "t0002", 1)}/events`);
		expect(page.records.map((record) => describeEvent(record.event))).toContain("Prompt: Fix the parser.");
		expect(await api<PanelAttemptSession>(base(RUNS.old, "t0003", 1))).toMatchObject({ source: "none", files: [] });
		expect(await status(`${base(RUNS.old, "t0003", 1)}/events`)).toBe(404);
		// The rest of the panel reads the old log as before: its task sessions, and its timeline.
		const index = await api<PanelRunsIndex>("/api/runs?view=sessions");
		expect(index.taskSessions?.filter((row) => row.runId === RUNS.old).map((row) => row.taskId)).toEqual([
			"t0002",
			"t0003",
		]);
		expect(JSON.stringify(index)).not.toContain(".jsonl");
		const events = await api<{ records: Array<{ event: PanelEvent }> }>(
			`/api/queues/${SESSION_QUEUE}/runs/${RUNS.old}/events`,
		);
		expect(events.records.map((record) => describeEvent(record.event))).toContain("Attempt 1 started on relay/t0002");
	});

	it("refuses a path outside the queue's sessions folder, a link, `..`, another queue's session, a folder linked out and a relative path", async () => {
		const folders = [scene.sessionsDir, join(root, "agent", "sessions")];
		for (const [index, path] of scene.refused.entries()) {
			const about = await api<PanelAttemptSession>(base(RUNS.linked, "t0004", index + 1));
			expect(about.files, path).toEqual([expect.objectContaining({ n: 0, readable: false })]);
			expect(about.files[0]?.note, path).toMatch(/does not open it|not a session file/u);
			const events = await get(server.port, server.cookie, `${base(RUNS.linked, "t0004", index + 1)}/events`);
			expect(events.status, path).toBe(403);
			expect(events.text).not.toContain("SECRET");
			const more = await get(server.port, server.cookie, `${base(RUNS.linked, "t0004", index + 1)}/record?at=0`);
			expect(more.status, path).toBe(403);
			await expect(containedSessionFile(path, folders), path).rejects.toMatchObject({ status: 403 });
		}
		await expect(containedSessionFile(scene.files.first, folders)).resolves.toBe(scene.files.first);
		await expect(containedSessionFile(join(scene.sessionsDir, "gone.jsonl"), folders)).rejects.toMatchObject({
			status: 404,
		});
	});

	it("pages a long session 200 lines at a time, newest first, with every kind counted and a turn found", async () => {
		const path = `${base(RUNS.linked, "t0001", 2)}/events?file=0`;
		const newest = await api<PanelSessionEvents>(path);
		// 300 and 150 turns of three lines, two prompts, the queue's records and the header.
		const total = 450 * 3 + 2 + 4 + 1;
		expect(newest.next).toBe(total);
		expect(newest.records).toHaveLength(200);
		expect(newest.earlier).toBe(total - 200);
		expect(Object.values(newest.types).reduce((sum, count) => sum + count, 0)).toBe(total);
		expect(newest.types["session.model"]).toBe(450);
		expect(newest.live).toBe(false);
		expect(newest.starts).toEqual([
			{ attempt: 1, index: 1 },
			{ attempt: 2, index: 905 },
		]);
		expect(describeEvent(newest.records.at(-1)?.event as PanelEvent)).toMatch(/^bash returned 4\.9 KB: LONG-OUTPUT/u);
		// Every older page, down to the header, with nothing missed or twice.
		const seen = newest.records.map((record) => record.index);
		let before = newest.records[0]?.index ?? 0;
		while (before > 0) {
			const page = await api<PanelSessionEvents>(`${path}&before=${before}`);
			seen.unshift(...page.records.map((record) => record.index));
			before = page.records[0]?.index ?? 0;
			expect(page.earlier).toBe(before);
		}
		expect(seen).toEqual(Array.from({ length: total }, (_, index) => index));
		// Kinds and words narrow on the server, as the run timeline's do.
		const models = await api<PanelSessionEvents>(`${path}&type=session.model&limit=50`);
		expect(models.records.every((record) => record.event.type === "session.model")).toBe(true);
		expect(models.earlier + models.records.length).toBe(450);
		const searched = await api<PanelSessionEvents>(`${path}&q=${encodeURIComponent("--step 299")}`);
		expect(searched.records.map((record) => describeEvent(record.event))).toEqual(["bash: npm test -- --step 299"]);
		// Turn 5 of the attempt shown, not the other attempt's turn 5.
		const turn = await api<PanelSessionEvents>(`${path}&turn=5`);
		expect(turn.turnIndex).toBeDefined();
		const firstAttempt = await api<PanelSessionEvents>(`${base(RUNS.linked, "t0001", 1)}/events?turn=5`);
		expect(firstAttempt.turnIndex).toBeLessThan(turn.turnIndex ?? 0);
		const all = await api<PanelSessionEvents>(`${path}&after=${(turn.turnIndex ?? 0) - 1}&limit=1`);
		expect(all.records[0]?.event).toMatchObject({ type: "session.model", turn: 5, attempt: 2 });
	});

	it("reads a growing session only for what it gained, and a replaced one again from the start", async () => {
		const path = `${base(RUNS.live, "t0006", 1)}/events`;
		const first = await api<PanelSessionEvents>(path);
		expect(first.live).toBe(true);
		const next = first.next;
		// Words changed in place in a line already read, keeping the file's size: were it read again, they would show.
		const bytes = readFileSync(scene.files.live, "utf8");
		const at = bytes.indexOf("npm test -- --step 1");
		const handle = openSync(scene.files.live, "r+");
		writeSync(handle, "bun", at);
		closeSync(handle);
		appendFileSync(scene.files.live, new SessionWriter().turn(2).text().split("\n").slice(1).join("\n"));
		const grown = await api<PanelSessionEvents>(`${path}?after=${next - 1}`);
		expect(grown.generation).toBe(first.generation);
		expect(grown.records.map((record) => record.index)).toEqual([next, next + 1, next + 2]);
		expect(grown.records.map((record) => describeEvent(record.event))).toEqual([
			"Turn 2 · worker-1 · 10k tokens · <$0.01 · 1 tool call",
			"bash: npm test -- --step 2",
			"bash returned 4 B: ok 2",
		]);
		const whole = await api<PanelSessionEvents>(path);
		expect(whole.records.map((record) => describeEvent(record.event))).toContain("bash: npm test -- --step 1");
		// A line still being written is left until its newline arrives.
		appendFileSync(scene.files.live, '{"type":"message","message":{"role":"user","content":"half');
		expect((await api<PanelSessionEvents>(path)).next).toBe(next + 3);
		// Truncated: read again from the start, under a new generation, so a page following it starts over.
		truncateSync(scene.files.live, statSync(scene.files.live).size - 200);
		const again = await api<PanelSessionEvents>(path);
		expect(again.generation).not.toBe(first.generation);
		expect(again.records.map((record) => describeEvent(record.event))).toContain("bash: bun test -- --step 1");
		// A finished attempt's session is not followed.
		expect((await api<PanelSessionEvents>(`${base(RUNS.linked, "t0001", 2)}/events`)).live).toBe(false);
	});

	it("reads the rest of a line cut to fit, whole, from the record it is in", async () => {
		const path = base(RUNS.linked, "t0001", 2);
		const page = await api<PanelSessionEvents>(`${path}/events?file=1`);
		const huge = page.records.find((record) => record.event.large === true)?.event;
		expect(huge).toMatchObject({ type: "session.observation", tool: "read" });
		expect(huge?.bytes).toBeGreaterThan(1_500_000);
		const read = await api<PanelSessionText>(`${path}/record?file=1&at=${huge?.at}&part=0`);
		expect(read.text.startsWith("HUGE yyy")).toBe(true);
		expect(read.text.length).toBe(256 * 1024);
		expect(read).toMatchObject({ cut: true, bytes: 1_500_005 });
		const call = page.records.find((record) => record.event.type === "session.action")?.event;
		const args = JSON.stringify({ path: "src/health.ts" }, null, 2);
		expect(await api<PanelSessionText>(`${path}/record?file=1&at=${call?.at}&part=${call?.part}`)).toEqual({
			text: args,
			bytes: Buffer.byteLength(args),
			cut: false,
		});
		const long = (await api<PanelSessionEvents>(`${path}/events?file=0`)).records.at(-1)?.event;
		expect(long).toMatchObject({ cut: true, bytes: 5_026 });
		const whole = await api<PanelSessionText>(`${path}/record?file=0&at=${long?.at}&part=0`);
		expect(whole).toMatchObject({ cut: false, bytes: 5_026 });
		expect(whole.text.endsWith("END-OF-OUTPUT")).toBe(true);
		// Only where a record starts, and only a line it has.
		expect(await status(`${path}/record?file=0&at=${(long?.at as number) + 1}&part=0`)).toBe(409);
		expect(await status(`${path}/record?file=0&at=999999999&part=0`)).toBe(400);
		expect(await status(`${path}/record?file=0&at=${long?.at}&part=7`)).toBe(404);
		expect(await status(`${path}/record?file=0&at=x`)).toBe(400);
	});

	it("says a record over 16 MB is too big to open, rather than reading it", async () => {
		const file = join(root, "agent", "sessions", "mine.jsonl");
		const start = statSync(file).size;
		appendFileSync(
			file,
			`${JSON.stringify({ type: "message", message: { role: "toolResult", toolName: "cat", content: "q".repeat(17 * 1024 * 1024) } })}\n`,
		);
		const path = base(RUNS.linked, "t0005", 1);
		const page = await api<PanelSessionEvents>(`${path}/events`);
		expect(page.records.at(-1)?.event).toMatchObject({ type: "session.observation", large: true, at: start });
		const reply = await get(server.port, server.cookie, `${path}/record?at=${start}&part=0`);
		expect(reply.status).toBe(413);
		expect(reply.text).toContain("too big to open here");
	});

	it("answers only an attempt the run has, and a file it names", async () => {
		expect(await status(base(RUNS.linked, "t0001", 9))).toBe(404);
		expect(await status(base(RUNS.linked, "t0999", 1))).toBe(404);
		expect(await status(`/api/queues/${SESSION_QUEUE}/runs/${RUNS.linked}/sessions/t0001/x`)).toBe(404);
		expect(await status(`${base(RUNS.linked, "t0001", 2)}/events?file=2`)).toBe(404);
		expect(await status(`${base(RUNS.linked, "t0001", 2)}/events?file=-1`)).toBe(404);
		expect(await status(`${base(RUNS.linked, "t0001", 2)}/other`)).toBe(404);
	});

	it("asks for the panel's sign-in on every route, as every route does", async () => {
		const path = base(RUNS.linked, "t0001", 2);
		for (const route of [path, `${path}/events`, `${path}/events?file=0&before=10`, `${path}/record?at=0&part=0`]) {
			expect(await status(route, ""), route).toBe(401);
			expect(await status(route, "relay_panel=forged"), route).toBe(401);
			expect(await status(route), route).not.toBe(401);
		}
	});

	it("links the run page's attempt lines and the Runs page's task sessions to the Session view", async () => {
		const page = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash: `#/queues/${SESSION_QUEUE}/runs/${RUNS.linked}`,
			ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
		});
		try {
			await page.idle();
			const links = page.view.findAll(
				(element) => element.tagName === "A" && element.textContent === "Open session",
			);
			expect(links.map((link) => link.getAttribute("href"))).toContain(
				`#/queues/${SESSION_QUEUE}/runs/${RUNS.linked}/sessions/t0001/2`,
			);
		} finally {
			page.close();
		}
		const runs = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash: "#/runs?view=sessions&window=all",
			ready: (view) => view.textContent.includes("task session"),
		});
		try {
			await runs.idle();
			const links = runs.view.findAll(
				(element) => element.tagName === "A" && element.textContent === "Open session",
			);
			expect(links.map((link) => link.getAttribute("href"))).toContain(
				`#/queues/${SESSION_QUEUE}/runs/${RUNS.old}/sessions/t0002/1`,
			);
		} finally {
			runs.close();
		}
	});

	it("follows a working attempt's session, asking only for the lines after the ones it holds", async () => {
		const file = scene.files.live;
		// A new file in its place, as a replaced session is: the page starts from what it holds now.
		writeFileSync(
			`${file}.new`,
			new SessionWriter().queue({ type: "attempt.started", attempt: 1 }).user("Live one.").turn(1).text(),
		);
		renameSync(`${file}.new`, file);
		const page = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash: `#/queues/${SESSION_QUEUE}/runs/${RUNS.live}/sessions/t0006/1`,
			ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
		});
		try {
			await page.idle();
			const lines = () =>
				page.view.findAll((element) => element.tagName === "LI" && element.className.startsWith("event"));
			expect(lines().at(-1)?.textContent).toContain("bash returned 4 B: ok 1");
			expect(page.view.textContent).toContain("working, followed");
			const asked = page.requests.length;
			appendFileSync(file, new SessionWriter().turn(2).text().split("\n").slice(1).join("\n"));
			await new Promise((resolve) => setTimeout(resolve, 2_500));
			await page.idle();
			expect(lines().at(-1)?.textContent).toContain("bash returned 4 B: ok 2");
			const since = page.requests.slice(asked).filter((request) => request.includes("/events"));
			expect(since.length).toBeGreaterThan(0);
			// Each asks from where the page's lines end, never from the start again.
			for (const request of since) expect(request).toMatch(/after=[1-9]\d*/u);
			// The attempt ends: the run's log says so first, then the queue writes its end into the session. The page
			// looks once more after it stops following, so the end is not missed, and says how the attempt ended.
			appendFileSync(
				join(scene.dir, "runs", RUNS.live, "events.jsonl"),
				`${JSON.stringify({ ts: "2026-09-19T09:50:00.000Z", run: RUNS.live, type: "attempt.finished", taskId: "t0006", attempt: 1, outcome: "verified", turns: 2, costUsd: 0.02 })}\n`,
			);
			await new Promise((resolve) => setTimeout(resolve, 2_500));
			await page.idle();
			appendFileSync(
				file,
				`${JSON.stringify({ type: "custom", id: "q", parentId: null, timestamp: "2026-09-19T09:50:01.000Z", customType: "relay.queue", data: { type: "task.verified", taskId: "t0006" } })}\n`,
			);
			await new Promise((resolve) => setTimeout(resolve, 2_500));
			await page.idle();
			expect(lines().at(-1)?.textContent).toContain("Verified");
			expect(page.view.textContent).not.toContain("working, followed");
			expect(page.view.textContent).toContain("verified");
			const after = page.requests.length;
			await new Promise((resolve) => setTimeout(resolve, 2_500));
			await page.idle();
			// And then it stops asking.
			expect(page.requests.slice(after).filter((request) => request.includes("/events"))).toEqual([]);
		} finally {
			page.close();
		}
	}, 30_000);
});

describe("the sessions the panel holds", () => {
	it("reads one file once at a time, however many ask, and lets go of the sessions opened longest ago", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-dash11-held-")));
		try {
			const tail = new SessionLogTail();
			const files = Array.from({ length: 10 }, (_, n) =>
				new SessionWriter()
					.user(`Session ${n}`)
					.turn(1)
					.write(join(root, `s${n}.jsonl`)),
			);
			// Asked side by side, a file is read once: both answers are the same read, under one generation.
			const [one, two] = await Promise.all([tail.read(files[0] ?? ""), tail.read(files[0] ?? "")]);
			expect(two.generation).toBe(one.generation);
			expect(two.events).toBe(one.events);
			for (const file of files) await tail.read(file);
			expect(tail.size).toBe(8);
			// The first was let go of, so it is read again from the start, under a new generation.
			expect((await tail.read(files[0] ?? "")).generation).toBeGreaterThan(one.generation);
			// A session too big for the rest is held alone, since it is the one being read.
			const big = new SessionWriter();
			for (let turn = 1; turn <= 2_000; turn++) big.turn(turn, "o".repeat(3_000));
			big.write(join(root, "big.jsonl"));
			for (let n = 0; n < 4; n++) {
				const copy = join(root, `big-${n}.jsonl`);
				writeFileSync(copy, readFileSync(join(root, "big.jsonl")));
				await tail.read(copy);
			}
			expect(tail.size).toBeLessThan(4);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 60_000);
});
