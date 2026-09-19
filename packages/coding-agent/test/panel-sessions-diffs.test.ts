/**
 * DASH-09: the Runs page's task sessions (one row per attempt, from the run's own attempt records), the person's own
 * interactive sessions opened read-only, and one commit's diff on a run's task branch. The panel runs for real on a
 * loopback port against a scratch queue, a scratch git repository and a scratch sessions folder; nothing here touches
 * this machine's config.
 */

import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newRunId, QueueStore } from "@relay/supervisor";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR, ENV_LEGACY_SESSION_DIR, ENV_SESSION_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess } from "../src/panel/access.js";
import type {
	PanelCommitDiff,
	PanelEvent,
	PanelRunCommits,
	PanelRunsIndex,
	PanelSavedSessions,
	PanelSessionPage,
	PanelTaskSessionRow,
} from "../src/panel/api-types.js";
import { FleetReader } from "../src/panel/fleet.js";
import { MAX_COMMIT_DIFF_BYTES } from "../src/panel/run-changes.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { SESSION_LARGE_RECORD_BYTES, SESSION_PAGE_ITEMS } from "../src/panel/sessions-view.js";
import { PanelState } from "../src/panel/state.js";
import { attemptSessions, attemptStates } from "../src/panel/task-sessions.js";
import { paintPanel } from "./panel-headless.js";

const QUEUE_KEY = "local/tiny-1234abcd";
const HEALTH_BRANCH = "relay/add-a-health-route";
const PARSER_BRANCH = "relay/fix-the-parser";
const SESSION_ID = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const OLD_SESSION_ID = "0199a1b2-0000-7e5f-8a9b-0c1d2e3f4a5b";
const LONG_SESSION_ID = "0199a1b2-1111-7e5f-8a9b-0c1d2e3f4a5b";
const LARGE_SESSION_ID = "0199a1b2-2222-7e5f-8a9b-0c1d2e3f4a5b";

interface Reply {
	status: number;
	text: string;
	cookie: string;
}

function send(
	port: number,
	method: string,
	path: string,
	headers: Record<string, string> = {},
	body?: unknown,
): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const text = body === undefined ? undefined : JSON.stringify(body);
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method,
				path,
				headers: {
					host: `127.0.0.1:${port}`,
					...(text === undefined ? {} : { "content-type": "application/json" }),
					...headers,
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					const setCookie = res.headers["set-cookie"];
					resolve({
						status: res.statusCode ?? 0,
						text: Buffer.concat(chunks).toString("utf8"),
						cookie: setCookie ? (String(setCookie[0]).split(";")[0] ?? "") : "",
					});
				});
			},
		);
		req.on("error", reject);
		if (text !== undefined) req.write(text);
		req.end();
	});
}

function writeLog(dir: string, runId: string, events: PanelEvent[]): void {
	mkdirSync(join(dir, "runs", runId), { recursive: true });
	writeFileSync(
		join(dir, "runs", runId, "events.jsonl"),
		`${events.map((event) => JSON.stringify({ ...event, run: runId })).join("\n")}\n`,
	);
}

function jsonl(entries: readonly unknown[]): string {
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

describe("the panel's task sessions, interactive sessions and commit diffs (DASH-09)", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let sessionsDir: string;
	let panel: PanelServer;
	let port: number;
	let cookie: string;
	const previousEnv: Record<string, string | undefined> = {};
	const commits: Record<"base" | "tried" | "verified" | "huge" | "parser" | "elsewhere", string> = {
		base: "",
		tried: "",
		verified: "",
		huge: "",
		parser: "",
		elsewhere: "",
	};
	const now = Date.now();
	const at = (minutes: number) => new Date(now - 60 * 60_000 + minutes * 60_000).toISOString();
	const finishedRun = newRunId(now - 60 * 60_000);
	const stoppedRun = newRunId(now - 30 * 60_000);
	const runPath = (runId: string) => `queues/${QUEUE_KEY}/runs/${runId}`;
	const finishedEvents: PanelEvent[] = [
		{ ts: at(0), type: "run.started", model: "p/default", base: "main" },
		{
			ts: at(1),
			type: "attempt.started",
			taskId: "t0001",
			attempt: 1,
			branch: HEALTH_BRANCH,
			base: "main",
			model: "p/strong",
		},
		{ ts: at(2), type: "attempt.progress", taskId: "t0001", attempt: 1, turn: 1, costUsd: 0.1 },
		{ ts: at(3), type: "attempt.progress", taskId: "t0001", attempt: 1, turn: 2, costUsd: 0.25 },
		{
			ts: at(4),
			type: "attempt.finished",
			taskId: "t0001",
			attempt: 1,
			outcome: "gates_failed",
			turns: 3,
			costUsd: 0.3,
			startedAt: Date.parse(at(1)),
			finishedAt: Date.parse(at(4)),
		},
		{
			ts: at(5),
			type: "attempt.started",
			taskId: "t0001",
			attempt: 2,
			branch: HEALTH_BRANCH,
			base: "main",
			model: "p/strong",
		},
		{ ts: at(6), type: "attempt.progress", taskId: "t0001", attempt: 2, turn: 5, costUsd: 0.5 },
		{
			ts: at(7),
			type: "attempt.finished",
			taskId: "t0001",
			attempt: 2,
			outcome: "verified",
			turns: 5,
			costUsd: 0.5,
			startedAt: Date.parse(at(5)),
			finishedAt: Date.parse(at(7)),
		},
		{ ts: at(8), type: "task.verified", taskId: "t0001" },
		// Routed after its attempt started, as the engine does: the attempt is paid to the routed model.
		{ ts: at(9), type: "attempt.started", taskId: "t0002", attempt: 1, branch: PARSER_BRANCH, base: "main" },
		{ ts: at(10), type: "route.assigned", taskId: "t0002", model: "p/fast", tier: "fast", costUsd: 0.02 },
		{ ts: at(11), type: "attempt.progress", taskId: "t0002", attempt: 1, turn: 4, costUsd: 0.4 },
		{
			ts: at(12),
			type: "attempt.finished",
			taskId: "t0002",
			attempt: 1,
			outcome: "error",
			turns: 4,
			costUsd: 0.45,
			budget: "turns",
			startedAt: Date.parse(at(9)),
			finishedAt: Date.parse(at(12)),
		},
		{ ts: at(13), type: "task.parked", taskId: "t0002", reason: "used its turns" },
		{ ts: at(14), type: "run.finished", verified: 1, parked: 1, costUsd: 1.27, stopReason: "drained" },
	];

	const api = async <T>(path: string): Promise<T> => {
		const reply = await send(port, "GET", `/api/${path}`, { cookie });
		if (reply.status !== 200) throw new Error(`GET ${path}: ${reply.status} ${reply.text}`);
		return JSON.parse(reply.text) as T;
	};
	const status = async (path: string, headers: Record<string, string> = { cookie }) =>
		(await send(port, "GET", `/api/${path}`, headers)).status;

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-dash09-")));
		for (const name of [ENV_AGENT_DIR, ENV_SESSION_DIR, ENV_LEGACY_SESSION_DIR])
			previousEnv[name] = process.env[name];
		agentDir = join(root, "agent");
		process.env[ENV_AGENT_DIR] = agentDir;
		delete process.env[ENV_SESSION_DIR];
		delete process.env[ENV_LEGACY_SESSION_DIR];
		const home = join(agentDir, "supervisor");

		// The repository: main, each task's branch with its commits, and a branch no task of the run worked on.
		repo = join(root, "tiny");
		mkdirSync(repo, { recursive: true });
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
				{ cwd: repo, encoding: "utf8" },
			).trim();
		const commit = (file: string, text: string, message: string) => {
			writeFileSync(join(repo, file), text);
			git("add", file);
			git("commit", "-q", "-m", message);
			return git("rev-parse", "HEAD");
		};
		git("init", "-q", "-b", "main");
		commits.base = commit("README.md", "# tiny\n", "base");
		git("checkout", "-q", "-b", HEALTH_BRANCH);
		commits.tried = commit("health.js", "export const health = () => 'ok';\n", "Try a health route");
		commits.verified = commit(
			"health.js",
			"export const health = () => ({ ok: true });\n",
			"Add a health route\n\nThe route answers with a JSON body.",
		);
		const huge = Array.from({ length: 12_000 }, (_, line) => `line ${line} of a generated fixture file\n`).join("");
		commits.huge = commit("fixture.txt", huge, "Add a generated fixture");
		git("checkout", "-q", "main");
		git("checkout", "-q", "-b", PARSER_BRANCH);
		commits.parser = commit("parser.js", "export const parse = (text) => text.split(',');\n", "Fix the parser");
		git("checkout", "-q", "main");
		git("checkout", "-q", "-b", "someone/else");
		commits.elsewhere = commit("other.js", "export {};\n", "Work no task of the run did");
		git("checkout", "-q", "main");

		const dir = join(home, QUEUE_KEY);
		const store = await QueueStore.init(dir, {
			repo: { owner: "local", name: "tiny-1234abcd", path: repo },
			baseBranch: "main",
		});
		await store.addTask({ title: "Add a health route", brief: "Add a health route" });
		await store.addTask({ title: "Fix the parser", brief: "Fix the parser" });
		finishedEvents[4] = { ...finishedEvents[4], commit: commits.tried } as PanelEvent;
		finishedEvents[7] = { ...finishedEvents[7], commit: commits.verified } as PanelEvent;
		writeLog(dir, finishedRun, finishedEvents);
		// A later run that stopped under its attempt: no record of the attempt's end, and no run.finished.
		writeLog(dir, stoppedRun, [
			{ ts: new Date(now - 30 * 60_000).toISOString(), type: "run.started", model: "p/default", base: "main" },
			{
				ts: new Date(now - 29 * 60_000).toISOString(),
				type: "attempt.started",
				taskId: "t0002",
				attempt: 2,
				branch: PARSER_BRANCH,
				base: "main",
			},
			{
				ts: new Date(now - 28 * 60_000).toISOString(),
				type: "attempt.progress",
				taskId: "t0002",
				attempt: 2,
				turn: 2,
				costUsd: 0.12,
			},
		]);

		// The person's own sessions: a named one with a tool call, an older one, a long one, and one with a huge record.
		sessionsDir = join(agentDir, "sessions");
		mkdirSync(sessionsDir, { recursive: true });
		const entry = (id: string, type: string, extra: Record<string, unknown>, minute: number) => ({
			type,
			id,
			parentId: null,
			timestamp: new Date(now - 10 * 60_000 + minute * 60_000).toISOString(),
			...extra,
		});
		writeFileSync(
			join(sessionsDir, `${SESSION_ID}.jsonl`),
			jsonl([
				{
					type: "session",
					version: 3,
					id: SESSION_ID,
					timestamp: new Date(now - 10 * 60_000).toISOString(),
					cwd: join(root, "work"),
				},
				entry(
					"e1",
					"message",
					{ message: { role: "user", content: "Fix the flaky test in parser.ts", timestamp: 1 } },
					1,
				),
				entry(
					"e2",
					"message",
					{
						message: {
							role: "assistant",
							content: [
								{ type: "thinking", thinking: "private reasoning never shown" },
								{ type: "text", text: "I'll read the file first." },
								{ type: "toolCall", id: "c1", name: "read", arguments: { path: "parser.ts" } },
							],
							provider: "p",
							model: "m",
							stopReason: "toolUse",
							timestamp: 2,
						},
					},
					2,
				),
				entry(
					"e3",
					"message",
					{
						message: {
							role: "toolResult",
							toolCallId: "c1",
							toolName: "read",
							content: [{ type: "text", text: "export function parse() {}" }],
							isError: false,
							timestamp: 3,
						},
					},
					3,
				),
				entry("e4", "model_change", { provider: "p", modelId: "m2" }, 4),
				entry("e5", "session_info", { name: "Parser fix" }, 5),
				entry("e6", "git_state", { git: { branch: "main" } }, 6),
				entry(
					"e7",
					"message",
					{
						message: {
							role: "bashExecution",
							command: "npm test",
							output: "1 failed",
							exitCode: 1,
							cancelled: false,
							truncated: false,
							timestamp: 7,
						},
					},
					7,
				),
				entry(
					"e8",
					"message",
					{
						message: {
							role: "assistant",
							content: [{ type: "text", text: "Done: the test passes now." }],
							provider: "p",
							model: "m2",
							stopReason: "stop",
							timestamp: 8,
						},
					},
					8,
				),
			]),
		);
		writeFileSync(
			join(sessionsDir, `${OLD_SESSION_ID}.jsonl`),
			jsonl([
				{ type: "session", version: 3, id: OLD_SESSION_ID, timestamp: at(0), cwd: join(root, "old") },
				entry(
					"o1",
					"message",
					{ message: { role: "user", content: "An older question\nwith two lines", timestamp: 1 } },
					0,
				),
			]),
		);
		writeFileSync(
			join(sessionsDir, `${LONG_SESSION_ID}.jsonl`),
			jsonl([
				{ type: "session", version: 3, id: LONG_SESSION_ID, timestamp: at(0), cwd: join(root, "long") },
				...Array.from({ length: 250 }, (_, index) =>
					entry(
						`l${index}`,
						"message",
						{ message: { role: "user", content: `message ${index + 1}`, timestamp: index } },
						0,
					),
				),
			]),
		);
		writeFileSync(
			join(sessionsDir, `${LARGE_SESSION_ID}.jsonl`),
			jsonl([
				{ type: "session", version: 3, id: LARGE_SESSION_ID, timestamp: at(0), cwd: join(root, "large") },
				entry("g1", "message", { message: { role: "user", content: "Print the log", timestamp: 1 } }, 0),
				entry(
					"g2",
					"message",
					{
						message: {
							role: "toolResult",
							toolCallId: "c9",
							toolName: "bash",
							content: [{ type: "text", text: "x".repeat(SESSION_LARGE_RECORD_BYTES + 1000) }],
							isError: false,
							timestamp: 2,
						},
					},
					1,
				),
				entry("g3", "message", { message: { role: "user", content: "Thanks", timestamp: 3 } }, 2),
			]),
		);
		// A link in the folder is never listed or opened: a page cannot be led to a file outside it.
		writeFileSync(
			join(root, "outside.jsonl"),
			jsonl([{ type: "session", version: 3, id: "outside", timestamp: at(0), cwd: root }]),
		);
		symlinkSync(join(root, "outside.jsonl"), join(sessionsDir, "linked.jsonl"));
		// Newest first: the named session, then the long one, the large one, the old one.
		const seconds = (minutesAgo: number) => (now - minutesAgo * 60_000) / 1000;
		utimesSync(join(sessionsDir, `${SESSION_ID}.jsonl`), seconds(1), seconds(1));
		utimesSync(join(sessionsDir, `${LONG_SESSION_ID}.jsonl`), seconds(2), seconds(2));
		utimesSync(join(sessionsDir, `${LARGE_SESSION_ID}.jsonl`), seconds(3), seconds(3));
		utimesSync(join(sessionsDir, `${OLD_SESSION_ID}.jsonl`), seconds(90), seconds(90));

		const authStorage = AuthStorage.inMemory();
		panel = createPanelServer({
			access: createPanelAccess("dash09-token"),
			state: new PanelState(home),
			setup: {
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				settingsManager: SettingsManager.inMemory(),
				env: {},
			},
			agentDir,
			auditFile: join(agentDir, "audit.jsonl"),
			github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
			fleet: new FleetReader(new PanelState(home), agentDir, async () => []),
			remoteAgent: { start: async () => ({ pid: 1, logFile: "" }), stop: async () => undefined },
			setupAdvisor: () => ({ proposeCommands: async () => [], proposeFix: async () => undefined }),
		});
		port = await panel.listen(0);
		const login = await send(port, "GET", "/login?token=dash09-token");
		expect(login.status).toBe(303);
		cookie = login.cookie;
	}, 60_000);

	afterAll(async () => {
		await panel?.close();
		for (const [name, value] of Object.entries(previousEnv)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});

	describe("task sessions", () => {
		it("lists one row per attempt, matching the run's attempt records, grouped under their run", async () => {
			const index = await api<PanelRunsIndex>("runs?view=sessions");
			const rows = index.taskSessions ?? [];
			const pick = (row: PanelTaskSessionRow) => ({
				runId: row.runId,
				taskId: row.taskId,
				title: row.title,
				attempt: row.attempt,
				branch: row.branch,
				model: row.model,
				state: row.state,
				outcome: row.outcome,
				turns: row.turns,
				costUsd: row.costUsd,
				budget: row.budget,
				commit: row.commit,
			});
			// Newest run first; within a run, the attempts in the order they started.
			expect(rows.map(pick)).toEqual([
				{
					runId: stoppedRun,
					taskId: "t0002",
					title: "Fix the parser",
					attempt: 2,
					branch: PARSER_BRANCH,
					model: "p/default",
					state: "stopped",
					outcome: undefined,
					turns: 2,
					costUsd: 0.12,
					budget: undefined,
					commit: undefined,
				},
				{
					runId: finishedRun,
					taskId: "t0001",
					title: "Add a health route",
					attempt: 1,
					branch: HEALTH_BRANCH,
					model: "p/strong",
					state: "finished",
					outcome: "gates_failed",
					turns: 3,
					costUsd: 0.3,
					budget: undefined,
					commit: commits.tried,
				},
				{
					runId: finishedRun,
					taskId: "t0001",
					title: "Add a health route",
					attempt: 2,
					branch: HEALTH_BRANCH,
					model: "p/strong",
					state: "finished",
					outcome: "verified",
					turns: 5,
					costUsd: 0.5,
					budget: undefined,
					commit: commits.verified,
				},
				{
					runId: finishedRun,
					taskId: "t0002",
					title: "Fix the parser",
					attempt: 1,
					branch: PARSER_BRANCH,
					model: "p/fast",
					state: "finished",
					outcome: "error",
					turns: 4,
					costUsd: 0.45,
					budget: "turns",
					commit: undefined,
				},
			]);

			// Every row is an attempt record: the finished run's rows hold exactly its `attempt.finished` records, and
			// their turns and budgets are the ones the run's summary counts.
			const finished = rows.filter((row) => row.runId === finishedRun);
			const records = finishedEvents.filter((event) => event.type === "attempt.finished");
			expect(finished.map((row) => [row.taskId, row.attempt, row.turns, row.costUsd])).toEqual(
				records.map((event) => [event.taskId, event.attempt, event.turns, event.costUsd]),
			);
			const run = index.runs.find((candidate) => candidate.id === finishedRun);
			expect(finished.reduce((sum, row) => sum + (row.turns ?? 0), 0)).toBe(run?.turns);
			expect(finished.filter((row) => row.budget === "turns")).toHaveLength(run?.bound?.turns ?? 0);
			// The Decider's routing is the run's spend, not an attempt's.
			expect(finished.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)).toBeCloseTo(1.25, 10);
			for (const row of rows) {
				expect(row.runStartedAt).toBe(index.runs.find((candidate) => candidate.id === row.runId)?.startedAt);
				expect(row.queueName).toBe("tiny");
			}
			// The fold the rows come from, on its own.
			expect(attemptSessions(finishedEvents).map((session) => session.model)).toEqual([
				"p/strong",
				"p/strong",
				"p/fast",
			]);
		});

		it("marks every attempt a running run is working on as working, not only its latest", () => {
			const session = (taskId: string, attempt: number, finished = false) => ({ taskId, attempt, finished });
			// Two tasks worked at once (the supervisor's concurrency), one of them after a finished first attempt, and an
			// attempt a later one of its task replaced.
			const sessions = [
				session("t0001", 1, true),
				session("t0002", 1),
				session("t0003", 1),
				session("t0003", 2),
				session("t0001", 2),
			];
			expect(attemptStates(sessions, true)).toEqual(["finished", "running", "stopped", "running", "running"]);
			expect(attemptStates(sessions, false)).toEqual(["finished", "stopped", "stopped", "stopped", "stopped"]);
		});

		it("comes only with view=sessions, narrowed by the run filters and by the session's model and budget", async () => {
			expect((await api<PanelRunsIndex>("runs")).taskSessions).toBeUndefined();
			const bound = await api<PanelRunsIndex>("runs?view=sessions&bound=turns");
			expect(bound.taskSessions?.map((row) => [row.taskId, row.attempt])).toEqual([["t0002", 1]]);
			const strong = await api<PanelRunsIndex>("runs?view=sessions&model=p%2Fstrong");
			expect(strong.taskSessions?.map((row) => row.attempt)).toEqual([1, 2]);
			const stopped = await api<PanelRunsIndex>("runs?view=sessions&state=stopped");
			expect(stopped.taskSessions?.map((row) => row.runId)).toEqual([stoppedRun]);
		});

		it("draws the rows under their run on the Runs page, each opening its run on its task", async () => {
			const paint = await paintPanel({
				port,
				cookie,
				hash: "#/runs?view=sessions",
				ready: (view) => view.findAll((element) => element.className === "sessions").length === 1,
			});
			const [table] = paint.view.findAll((element) => element.className === "sessions");
			const groups = table?.findAll((element) => element.className === "group") ?? [];
			const rows = table?.findAll((element) => element.className === "clickable") ?? [];
			expect(groups).toHaveLength(2);
			expect(rows).toHaveLength(4);
			expect(rows[1]?.textContent).toContain("Add a health route");
			const link = rows[1]?.findAll((element) => element.tagName === "A")[0];
			expect(link?.getAttribute("href")).toBe(
				`#/queues/local/tiny-1234abcd/runs/${encodeURIComponent(finishedRun)}?task=t0001`,
			);
			// The sum is the ended attempts' spend, as the report counts it (D-54): the stopped attempt's $0.12 so far is
			// on its row, not in the sum.
			expect(paint.view.textContent).toContain("4 task sessions, $1.25");
		}, 30_000);
	});

	describe("interactive sessions", () => {
		it("lists the saved sessions newest first, a page at a time, and never a link out of the folder", async () => {
			const list = await api<PanelSavedSessions>("sessions");
			expect(list.total).toBe(4);
			expect(list.sessions.map((session) => session.id)).toEqual([
				SESSION_ID,
				LONG_SESSION_ID,
				LARGE_SESSION_ID,
				OLD_SESSION_ID,
			]);
			expect(list.sessions[0]).toMatchObject({ title: "Parser fix", named: true, messages: 5 });
			expect(list.sessions[3]).toMatchObject({ title: "An older question", named: false, messages: 1 });
			expect(list.unsaved).toEqual([]);

			const page = await api<PanelSavedSessions>("sessions?offset=1&limit=2");
			expect(page.sessions.map((session) => session.id)).toEqual([LONG_SESSION_ID, LARGE_SESSION_ID]);
			expect(await status("sessions/linked")).toBe(404);
			expect(await status(`sessions/${encodeURIComponent("../outside")}`)).toBe(404);
			expect(await status("sessions/no-such-session")).toBe(404);
		});

		it("opens a session read-only: its messages and tool calls in order, never the model's thinking", async () => {
			const file = join(sessionsDir, `${SESSION_ID}.jsonl`);
			const before = { text: readFileSync(file, "utf8"), mtimeMs: statSync(file).mtimeMs };
			const page = await api<PanelSessionPage>(`sessions/${SESSION_ID}`);
			expect(page.header).toMatchObject({ sessionId: SESSION_ID });
			expect(page.items.map((item) => [item.kind, item.tool ?? item.name ?? item.text])).toEqual([
				["user", "Fix the flaky test in parser.ts"],
				["assistant", "I'll read the file first."],
				["tool-call", "read"],
				["tool-result", "read"],
				["note", "Model: p/m2"],
				["note", "Parser fix"],
				["shell", "1 failed"],
				["assistant", "Done: the test passes now."],
			]);
			expect(page.items[2]?.input).toContain('"path": "parser.ts"');
			expect(page.items[3]?.text).toBe("export function parse() {}");
			expect(page.items[6]).toMatchObject({ input: "npm test", exitCode: 1, error: true });
			expect(JSON.stringify(page)).not.toContain("private reasoning");
			expect(page).toMatchObject({ after: 0, more: false, next: before.text.length });

			// There is no route that changes a session: every write is refused, and the file is as it was.
			const writes = { cookie, origin: `http://127.0.0.1:${port}` };
			for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
				const body = method === "DELETE" ? undefined : { text: "continue" };
				const reply = await send(port, method, `/api/sessions/${SESSION_ID}`, writes, body);
				expect([method, reply.status, reply.text]).toEqual([method, 404, expect.any(String)]);
			}
			expect((await send(port, "POST", "/api/sessions", writes, { name: "x" })).status).toBe(404);
			expect(readFileSync(file, "utf8")).toBe(before.text);
			expect(statSync(file).mtimeMs).toBe(before.mtimeMs);
		});

		it("reads a long session a page at a time, from the byte the last page stopped at", async () => {
			const first = await api<PanelSessionPage>(`sessions/${LONG_SESSION_ID}`);
			expect(first.items).toHaveLength(SESSION_PAGE_ITEMS);
			expect(first.items[0]?.text).toBe("message 1");
			expect(first.more).toBe(true);
			const second = await api<PanelSessionPage>(`sessions/${LONG_SESSION_ID}?after=${first.next}`);
			expect(second.header).toBeUndefined();
			expect(second.items[0]?.text).toBe(`message ${SESSION_PAGE_ITEMS + 1}`);
			expect(second.more).toBe(true);
			const third = await api<PanelSessionPage>(`sessions/${LONG_SESSION_ID}?after=${second.next}`);
			expect(third.items.map((item) => item.text)).toEqual(
				Array.from({ length: 50 }, (_, index) => `message ${2 * SESSION_PAGE_ITEMS + index + 1}`),
			);
			expect(third).toMatchObject({ more: false, next: third.bytes });

			// A cursor that is not where a page stopped is refused rather than read from the middle of a record.
			expect(await status(`sessions/${LONG_SESSION_ID}?after=${first.next - 1}`)).toBe(409);
			expect(await status(`sessions/${LONG_SESSION_ID}?after=${third.bytes + 1}`)).toBe(400);
			expect(await status(`sessions/${LONG_SESSION_ID}?after=abc`)).toBe(400);
		});

		it("names a record too big for a page with its size instead of reading it", async () => {
			const page = await api<PanelSessionPage>(`sessions/${LARGE_SESSION_ID}`);
			expect(page.items.map((item) => item.kind)).toEqual(["user", "large", "user"]);
			expect(page.items[1]?.tool).toBe("bash");
			expect(page.items[1]?.bytes).toBeGreaterThan(SESSION_LARGE_RECORD_BYTES);
			expect(JSON.stringify(page).length).toBeLessThan(10_000);
		});

		it("draws a session with nothing to type into and no control that changes it", async () => {
			const paint = await paintPanel({
				port,
				cookie,
				hash: `#/sessions/${SESSION_ID}`,
				ready: (view) => view.findAll((element) => element.className === "session-log").length === 1,
			});
			const text = paint.view.textContent;
			expect(text).toContain("Parser fix");
			expect(text).toContain("Fix the flaky test in parser.ts");
			expect(text).toContain("Done: the test passes now.");
			expect(text).not.toContain("private reasoning");
			expect(
				paint.view.findAll((element) => ["INPUT", "TEXTAREA", "SELECT", "FORM"].includes(element.tagName)),
			).toEqual([]);
			expect(
				paint.view.findAll((element) => element.tagName === "BUTTON").map((button) => button.textContent),
			).toEqual(["Look for newer records"]);
		}, 30_000);

		it("needs the panel's sign-in", async () => {
			expect(await status("sessions", {})).toBe(401);
			expect(await status(`sessions/${SESSION_ID}`, {})).toBe(401);
		});
	});

	describe("a commit's diff", () => {
		it("lists each task branch of the run with its commits, marking the ones its attempts recorded", async () => {
			const view = await api<PanelRunCommits>(`${runPath(finishedRun)}/commits`);
			expect(view.tasks.map((task) => [task.taskId, task.title, task.branch, task.base, task.exists])).toEqual([
				["t0001", "Add a health route", HEALTH_BRANCH, "main", true],
				["t0002", "Fix the parser", PARSER_BRANCH, "main", true],
			]);
			expect(view.tasks[0]?.commits.map((commit) => [commit.sha, commit.subject, commit.attempt])).toEqual([
				[commits.huge, "Add a generated fixture", undefined],
				[commits.verified, "Add a health route", 2],
				[commits.tried, "Try a health route", 1],
			]);
			expect(view.tasks[1]?.commits.map((commit) => commit.sha)).toEqual([commits.parser]);
		});

		it("returns a commit on one of the run's task branches, whole or abbreviated", async () => {
			const diff = await api<PanelCommitDiff>(`${runPath(finishedRun)}/diff?commit=${commits.verified}`);
			expect(diff).toMatchObject({
				sha: commits.verified,
				parents: [commits.tried],
				subject: "Add a health route",
				body: "The route answers with a JSON body.",
				author: "Test",
				branches: [HEALTH_BRANCH],
				files: [{ path: "health.js", added: 1, deleted: 1 }],
				filesTruncated: false,
				truncated: false,
			});
			expect(diff.patch).toContain("diff --git a/health.js b/health.js");
			expect(diff.patch).toContain("+export const health = () => ({ ok: true });");
			expect(diff.patch).toContain("-export const health = () => 'ok';");
			const short = await api<PanelCommitDiff>(`${runPath(finishedRun)}/diff?commit=${commits.parser.slice(0, 8)}`);
			expect(short).toMatchObject({ sha: commits.parser, branches: [PARSER_BRANCH] });
		});

		it("refuses a commit that none of the run's task branches reaches", async () => {
			const elsewhere = await send(port, "GET", `/api/${runPath(finishedRun)}/diff?commit=${commits.elsewhere}`, {
				cookie,
			});
			expect(elsewhere.status).toBe(404);
			expect(elsewhere.text).toContain("not on any of this run's task branches");
			// The stopped run worked only the parser's branch, so the health route's commit is not one of its own.
			expect(await status(`${runPath(stoppedRun)}/diff?commit=${commits.verified}`)).toBe(404);
			expect(await status(`${runPath(stoppedRun)}/diff?commit=${commits.parser}`)).toBe(200);
			expect(await status(`${runPath(finishedRun)}/diff?commit=${"0".repeat(40)}`)).toBe(404);
			expect(await status(`queues/${QUEUE_KEY}/runs/20260101T000000Z-none/diff?commit=${commits.parser}`)).toBe(404);
		});

		it("refuses a sha that is not hex, too short or too long before asking git", async () => {
			for (const sha of [
				"",
				"HEAD",
				"main",
				"xyz1234",
				"abc12",
				commits.verified.slice(0, 6),
				`${commits.verified}0`,
				"a".repeat(65),
				"--output=/tmp/x",
				`${commits.verified.slice(0, 8)}^`,
			]) {
				const reply = await send(
					port,
					"GET",
					`/api/${runPath(finishedRun)}/diff?commit=${encodeURIComponent(sha)}`,
					{ cookie },
				);
				expect([sha, reply.status]).toEqual([sha, 400]);
			}
			expect(await status(`${runPath(finishedRun)}/diff`)).toBe(400);
		});

		it("cuts a huge diff at the cap, after its last whole line, and says so", async () => {
			const diff = await api<PanelCommitDiff>(`${runPath(finishedRun)}/diff?commit=${commits.huge}`);
			expect(diff.truncated).toBe(true);
			expect(Buffer.byteLength(diff.patch)).toBeLessThanOrEqual(MAX_COMMIT_DIFF_BYTES);
			expect(Buffer.byteLength(diff.patch)).toBeGreaterThan(MAX_COMMIT_DIFF_BYTES - 200);
			expect(diff.patch.endsWith("\n")).toBe(true);
			expect(diff.patch.startsWith("diff --git a/fixture.txt b/fixture.txt")).toBe(true);
			expect(diff.files).toEqual([{ path: "fixture.txt", added: 12_000, deleted: 0 }]);
		});

		it("needs the panel's sign-in", async () => {
			expect(await status(`${runPath(finishedRun)}/diff?commit=${commits.verified}`, {})).toBe(401);
			expect(await status(`${runPath(finishedRun)}/commits`, {})).toBe(401);
			expect(
				await status(`${runPath(finishedRun)}/diff?commit=${commits.verified}`, { cookie: "relay_panel=x" }),
			).toBe(401);
		});

		it("shows each task commit on the run page's Changes tab", async () => {
			const paint = await paintPanel({
				port,
				cookie,
				hash: `#/queues/local/tiny-1234abcd/runs/${encodeURIComponent(finishedRun)}?tab=changes`,
				ready: (view) => view.textContent.includes("Changes"),
			});
			const start = Date.now();
			while (!paint.view.textContent.includes(commits.verified.slice(0, 10)) && Date.now() - start < 5000) {
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			const commitsShown = paint.view.findAll((element) => element.className === "commit");
			expect(commitsShown).toHaveLength(4);
			expect(paint.view.textContent).toContain(HEALTH_BRANCH);
			expect(paint.view.textContent).toContain("attempt 2");
		}, 30_000);
	});
});
