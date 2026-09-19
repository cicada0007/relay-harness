/**
 * DASH-08: the Report page's API (GET /api/reports, one report, and ticking a "Needs you" item), the note record it
 * writes beside a run, and the Overview's count. The panel runs for real on a loopback port against scratch queues and
 * a scratch git repository; nothing here touches this machine's config.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	needsItemKeys,
	newRunId,
	QueueStore,
	RUN_NOTES_FILE,
	splitNeedsYou,
	taskReportPath,
	writeRunReport,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess, PANEL_COOKIE } from "../src/panel/access.js";
import type {
	PanelEvent,
	PanelNeedsMark,
	PanelOverview,
	PanelReport,
	PanelReportsIndex,
} from "../src/panel/api-types.js";
import { FleetReader } from "../src/panel/fleet.js";
import { taskReportSource } from "../src/panel/reports.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { PanelState } from "../src/panel/state.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const KEY = "local/reports-1234abcd";
const OTHER_KEY = "local/other-5678abcd";
const HOSTILE = "Check <img src=x onerror=alert(1)> first.";

interface Reply {
	status: number;
	text: string;
	cookie: string;
}

function send(
	port: number,
	method: string,
	path: string,
	options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const body = options.body === undefined ? undefined : JSON.stringify(options.body);
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method,
				path,
				headers: {
					host: `127.0.0.1:${port}`,
					...(body === undefined ? {} : { "content-type": "application/json" }),
					...options.headers,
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
		if (body !== undefined) req.write(body);
		req.end();
	});
}

function writeLog(dir: string, runId: string, events: PanelEvent[]): string {
	const file = join(dir, "runs", runId, "events.jsonl");
	mkdirSync(join(dir, "runs", runId), { recursive: true });
	writeFileSync(file, `${events.map((event) => JSON.stringify({ ...event, run: runId })).join("\n")}\n`);
	return file;
}

describe("the Report page (DASH-08)", () => {
	let root: string;
	let home: string;
	let agentDir: string;
	let repo: string;
	let panel: PanelServer;
	let state: PanelState;
	let port: number;
	let cookie: string;
	let previousAgentDir: string | undefined;
	let runReport: string;
	let taskPath: string;
	const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
	const yesterday = today - DAY_MS;
	const at = (minute: number) => new Date(yesterday + 9 * 60 * 60 * 1000 + minute * 60_000).toISOString();
	const runId = newRunId(yesterday + 9 * 60 * 60 * 1000);
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8", stdio: "pipe" });

	const get = async <T>(path: string): Promise<T> => {
		const reply = await send(port, "GET", `/api/${path}`, { headers: { cookie } });
		if (reply.status !== 200) throw new Error(`GET ${path}: ${reply.status} ${reply.text}`);
		return JSON.parse(reply.text) as T;
	};
	const tick = (reportId: string, item: string, body: unknown = {}, headers?: Record<string, string>) =>
		send(port, "POST", `/api/reports/${reportId}/needs-you/${item}/done`, {
			headers: headers ?? { cookie, origin: `http://127.0.0.1:${port}` },
			body,
		});
	const auditLines = () =>
		readFileSync(join(agentDir, "audit.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { action: string; target?: string; detail?: Record<string, unknown> });

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-reports-")));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		agentDir = join(root, "agent");
		process.env[ENV_AGENT_DIR] = agentDir;
		home = join(agentDir, "supervisor");

		// A repository with a task branch holding the task's report, as the queue commits it, and a decoy on main.
		repo = join(root, "repo");
		mkdirSync(repo, { recursive: true });
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git("config", "user.name", "Test");
		git("config", "user.email", "test@example.com");
		writeFileSync(join(repo, "README.md"), "# reports\n");
		git("add", "README.md");
		git("commit", "-q", "-m", "base");

		const dir = join(home, KEY);
		const store = await QueueStore.init(dir, {
			repo: { owner: "local", name: "reports-1234abcd", path: repo },
			baseBranch: "main",
		});
		await store.addTask({ title: "Add a health route", brief: "Add a health route" });
		await store.addTask({ title: "Fix the flaky test", brief: "Fix the flaky test" });
		taskPath = taskReportPath({ slug: "add-a-health-route" }, new Date(yesterday));
		await store.update("t0001", (task) => {
			task.status = "verified";
			task.attempts = 1;
			task.finishedAt = Date.parse(at(20));
			task.reportPath = taskPath;
		});
		// Parked with a report whose branch was deleted since: not listed, since there is nothing to read.
		await store.update("t0002", (task) => {
			task.status = "parked";
			task.attempts = 1;
			task.parkedReason = "Its tests still fail";
			task.finishedAt = Date.parse(at(28));
			task.reportPath = taskReportPath({ slug: "fix-the-flaky-test" }, new Date(yesterday));
		});
		const eventsFile = writeLog(dir, runId, [
			{ ts: at(0), type: "run.started", model: "p/strong", base: "main" },
			{ ts: at(2), type: "attempt.started", taskId: "t0001", attempt: 1, model: "p/strong" },
			{
				ts: at(18),
				type: "attempt.finished",
				taskId: "t0001",
				attempt: 1,
				outcome: "verified",
				turns: 20,
				costUsd: 0.75,
			},
			{ ts: at(20), type: "task.verified", taskId: "t0001" },
			{ ts: at(22), type: "attempt.started", taskId: "t0002", attempt: 1, model: "p/strong" },
			{
				ts: at(27),
				type: "attempt.finished",
				taskId: "t0002",
				attempt: 1,
				outcome: "gate_failed",
				turns: 10,
				costUsd: 0.5,
			},
			{ ts: at(28), type: "task.parked", taskId: "t0002", reason: "Its tests still fail" },
			{
				ts: at(29),
				type: "review.final",
				decider: "p/decider",
				summary: "One task verified.",
				needsYou: ["Decide whether the flaky test stays.", HOSTILE],
				costUsd: 0.04,
			},
			{ ts: at(30), type: "run.finished", verified: 1, parked: 1, costUsd: 1.29, stopReason: "drained" },
		]);
		const written = await writeRunReport({
			dir,
			runId,
			repo,
			repoName: KEY,
			store,
			eventsFile,
			startedAt: Date.parse(at(0)),
			finishedAt: Date.parse(at(30)),
		});
		runReport = readFileSync(written, "utf8");

		// The task's report on its branch: the header names the run, and its first item is word for word one of the run
		// report's, so a tick on either shows on both.
		const shared = splitNeedsYou(runReport)?.items[0] ?? "";
		git("checkout", "-q", "-b", "relay/add-a-health-route");
		mkdirSync(join(repo, ".relay", "reports"), { recursive: true });
		writeFileSync(
			join(repo, taskPath),
			[
				"# Run report: Add a health route",
				`Run ${runId} on ${KEY} · branch relay/add-a-health-route · 1 task · 20 turns · $0.75`,
				"",
				"## Summary",
				"",
				"t0001 Add a health route was verified. <script>alert(1)</script>",
				"",
				"## Needs you",
				"",
				`- [ ] ${shared}`,
				`- [ ] ${HOSTILE}`,
				"",
				"## Tasks",
				"",
				"| # | Task |",
				"| --- | --- |",
				"| 1 | t0001 Add a health route |",
				"",
			].join("\n"),
		);
		git("add", taskPath);
		git("commit", "-q", "-m", "Add the relay queue report for add-a-health-route");
		git("checkout", "-q", "main");
		// What a request pointed at main would read instead: it must never come back.
		mkdirSync(join(repo, ".relay", "reports"), { recursive: true });
		writeFileSync(join(repo, taskPath), "# Run report: SECRET ON MAIN\n");
		git("add", taskPath);
		git("commit", "-q", "-m", "decoy");

		// Another queue with a report of its own, for the repository filter.
		mkdirSync(join(root, "other"), { recursive: true });
		const otherDir = join(home, OTHER_KEY);
		const other = await QueueStore.init(otherDir, {
			repo: { owner: "local", name: "other-5678abcd", path: join(root, "other") },
			baseBranch: "main",
		});
		const otherRun = newRunId(yesterday - DAY_MS);
		const otherEvents = writeLog(otherDir, otherRun, [
			{ ts: new Date(yesterday - DAY_MS).toISOString(), type: "run.started", model: "p/fast" },
			{ ts: new Date(yesterday - DAY_MS + 60_000).toISOString(), type: "run.finished", verified: 0, parked: 0 },
		]);
		await writeRunReport({
			dir: otherDir,
			runId: otherRun,
			repo: join(root, "other"),
			repoName: OTHER_KEY,
			store: other,
			eventsFile: otherEvents,
			startedAt: yesterday - DAY_MS,
			finishedAt: yesterday - DAY_MS + 60_000,
		});

		const authStorage = AuthStorage.inMemory();
		state = new PanelState(home);
		panel = createPanelServer({
			access: createPanelAccess("reports-token"),
			state,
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
		const login = await send(port, "GET", "/login?token=reports-token");
		expect(login.status).toBe(303);
		cookie = login.cookie;
	});

	afterEach(async () => {
		await panel.close();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("lists the run reports and the task reports, newest first, with title, run or task, date and verdicts", async () => {
		const index = await get<PanelReportsIndex>("reports");
		expect(index.reports.map((row) => row.id)).toEqual([
			`run/${KEY}/${runId}`,
			`task/${KEY}/t0001`,
			expect.stringMatching(new RegExp(`^run/${OTHER_KEY}/`, "u")),
		]);
		const [run, task] = index.reports;
		expect(run).toMatchObject({
			kind: "run",
			queueKey: KEY,
			// A queue is named as the rest of the panel names it: its GitHub name, else its folder's.
			queueName: "repo",
			runId,
			title: runReport.split("\n")[0]?.replace("# Run report: ", ""),
			at: Date.parse(at(30)),
			verdicts: { verified: 1, parked: 1, removed: 0 },
		});
		expect(run?.title).toContain("Add a health route");
		expect(task).toMatchObject({
			kind: "task",
			taskId: "t0001",
			branch: "relay/add-a-health-route",
			title: "Add a health route",
			at: Date.parse(at(20)),
			verdicts: { verified: 1, parked: 0, removed: 0 },
		});
		expect(index.repos.map((repo) => repo.key)).toEqual([KEY, OTHER_KEY]);

		// DASHBOARD §10's filters, by the rule the page uses.
		expect((await get<PanelReportsIndex>("reports?kind=task")).reports.map((row) => row.id)).toEqual([
			`task/${KEY}/t0001`,
		]);
		expect((await get<PanelReportsIndex>(`reports?repo=${OTHER_KEY}`)).reports).toHaveLength(1);
		const tomorrow = new Date(today + DAY_MS).toISOString().slice(0, 10);
		expect((await get<PanelReportsIndex>(`reports?since=${tomorrow}`)).reports).toEqual([]);
		expect((await send(port, "GET", "/api/reports?kind=diff", { headers: { cookie } })).status).toBe(400);
		expect((await send(port, "GET", "/api/reports?since=yesterday", { headers: { cookie } })).status).toBe(400);
	});

	it("reads a task report from its own branch, and refuses a branch or file the queue did not make for it", async () => {
		const report = await get<PanelReport>(`reports/task/${KEY}/t0001`);
		expect(report.beforeHtml).toContain("Run report: Add a health route");
		expect(report.beforeHtml).not.toContain("SECRET");
		expect(report.runId).toBe(runId);
		expect(report.needs?.map((item) => item.text)).toEqual([splitNeedsYou(runReport)?.items[0], HOSTILE]);
		expect(report.readOnly).toBeUndefined();
		expect(report.related.map((row) => row.id)).toEqual([`run/${KEY}/${runId}`]);

		const file = join(home, KEY, "queue.json");
		const queue = JSON.parse(readFileSync(file, "utf8")) as { tasks: Array<Record<string, unknown>> };
		const edit = (change: Record<string, unknown>) => {
			const tasks = queue.tasks.map((task) => (task.id === "t0001" ? { ...task, ...change } : task));
			writeFileSync(file, JSON.stringify({ ...queue, tasks }));
		};
		// main is not one of the queue's task branches, whatever the record says.
		edit({ branch: "main" });
		const onMain = await send(port, "GET", `/api/reports/task/${KEY}/t0001`, { headers: { cookie } });
		expect(onMain.status).toBe(403);
		expect(onMain.text).not.toContain("SECRET");
		expect(taskReportSource({ branch: "main", slug: "add-a-health-route", reportPath: taskPath })).toBeUndefined();
		expect(
			taskReportSource({ branch: "relay/fix-the-flaky-test", slug: "add-a-health-route", reportPath: taskPath }),
		).toBeUndefined();
		// Another file on the right branch is refused too.
		edit({ reportPath: "README.md" });
		expect((await send(port, "GET", `/api/reports/task/${KEY}/t0001`, { headers: { cookie } })).status).toBe(403);
		edit({ reportPath: ".relay/reports/../../README.md" });
		expect((await send(port, "GET", `/api/reports/task/${KEY}/t0001`, { headers: { cookie } })).status).toBe(403);
		// The branch itself gone: nothing to read, and the list leaves it out.
		edit({});
		expect((await send(port, "GET", `/api/reports/task/${KEY}/t0002`, { headers: { cookie } })).status).toBe(404);
		git("branch", "-q", "-D", "relay/add-a-health-route");
		expect((await get<PanelReportsIndex>("reports?kind=task")).reports).toEqual([]);
		const gone = await send(port, "GET", `/api/reports/task/${KEY}/t0001`, { headers: { cookie } });
		expect(gone.status).toBe(404);
		expect(gone.text).toContain("no longer holds");
	});

	it("renders a run report as the run page does, with Needs you taken out as a checklist, and escaping holds", async () => {
		const report = await get<PanelReport>(`reports/run/${KEY}/${runId}`);
		expect(report.beforeHtml).toContain("<h2>Needs you</h2>");
		expect(report.afterHtml.startsWith("<h2>Tasks</h2>")).toBe(true);
		const written = splitNeedsYou(runReport)?.items ?? [];
		expect(report.needs?.map((item) => item.text)).toEqual(written);
		expect(report.needs?.map((item) => item.key)).toEqual(needsItemKeys(written));
		expect(report.related.map((row) => row.id)).toEqual([`task/${KEY}/t0001`, `task/${KEY}/t0002`]);

		// Raw HTML in a report is text, in the item and around it.
		const hostile = report.needs?.find((item) => item.text.includes("onerror"));
		expect(hostile?.html).toContain("&lt;img");
		for (const html of [hostile?.html ?? "", report.beforeHtml, report.afterHtml]) {
			expect(html).not.toContain("<img");
			expect(html).not.toContain("<script");
		}
		const task = await get<PanelReport>(`reports/task/${KEY}/t0001`);
		expect(task.beforeHtml).toContain("&lt;script&gt;");
		expect(task.beforeHtml).not.toContain("<script");

		// The Overview's items carry the same keys, and its report link is this report.
		const overview = await get<PanelOverview>("overview");
		expect(overview.needsYou?.reportId).toBe(report.id);
		expect(overview.needsYou?.items.map((item) => item.key)).toEqual(report.needs?.map((item) => item.key));
	});

	it("ticks an item with a note beside the run, drops it from the Overview's count, and unticks it with another", async () => {
		const before = await get<PanelOverview>("overview");
		const open = before.needsYou?.open ?? 0;
		expect(open).toBe(before.needsYou?.items.length);
		expect(open).toBeGreaterThan(2);
		const item = before.needsYou?.items[0]?.key ?? "";
		const reportId = `run/${KEY}/${runId}`;
		const fingerprint = await state.fingerprint();

		const ticked = await tick(reportId, item);
		expect(ticked.status).toBe(200);
		expect(JSON.parse(ticked.text) as PanelNeedsMark).toMatchObject({ key: item, done: true, open: open - 1 });
		// The live streams hear of it.
		expect(await state.fingerprint()).not.toBe(fingerprint);

		// The record: one JSON line beside the run.
		const notesFile = join(home, KEY, "runs", runId, RUN_NOTES_FILE);
		const lines = () =>
			readFileSync(notesFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(lines()).toEqual([{ at: expect.any(String), item, done: true }]);

		// The Overview's count leaves it out and shows it done; so does the report, and the task report that has it too.
		const after = await get<PanelOverview>("overview");
		expect(after.needsYou?.open).toBe(open - 1);
		expect(after.needsYou?.items[0]?.done?.at).toBeGreaterThan(0);
		expect(after.needsYou?.items.filter((entry) => entry.done)).toHaveLength(1);
		expect((await get<PanelReport>(`reports/${reportId}`)).needs?.[0]?.done).toBeDefined();
		expect((await get<PanelReport>(`reports/task/${KEY}/t0001`)).needs?.[0]?.done).toBeDefined();

		// Unticking is a new note, and the count comes back.
		const unticked = await tick(reportId, item, { done: false });
		expect(JSON.parse(unticked.text) as PanelNeedsMark).toMatchObject({ key: item, done: false, open });
		expect(lines().map((line) => line.done)).toEqual([true, false]);
		expect((await get<PanelOverview>("overview")).needsYou?.open).toBe(open);

		// A tick from the task report, with words, is kept beside the same run; the audit keeps the key, not the words.
		const second = before.needsYou?.items.find((entry) => entry.text === HOSTILE)?.key ?? "";
		expect(second).not.toBe("");
		const fromTask = await tick(`task/${KEY}/t0001`, second, { text: "Checked it by hand, private words." });
		expect(fromTask.status).toBe(200);
		expect(lines().at(-1)).toMatchObject({ item: second, done: true, text: "Checked it by hand, private words." });
		expect(
			(await get<PanelOverview>("overview")).needsYou?.items.find((entry) => entry.key === second)?.done,
		).toEqual({
			at: expect.any(Number),
			text: "Checked it by hand, private words.",
		});

		const audit = auditLines().filter((entry) => entry.action === "report.needs-you");
		expect(audit.map((entry) => [entry.target, entry.detail])).toEqual([
			[`${KEY} ${runId}`, { item, done: true }],
			[`${KEY} ${runId}`, { item, done: false }],
			[`${KEY} ${runId}`, { item: second, done: true, task: "t0001" }],
		]);
		expect(readFileSync(join(agentDir, "audit.jsonl"), "utf8")).not.toContain("private words");
		expect(readFileSync(join(agentDir, "audit.jsonl"), "utf8")).not.toContain("onerror");
	});

	it("refuses a tick without the session, from another page, for an item the report lacks, or for a run not here", async () => {
		const reportId = `run/${KEY}/${runId}`;
		const item = (await get<PanelReport>(`reports/${reportId}`)).needs?.[0]?.key ?? "";
		expect((await tick(reportId, item, {}, {})).status).toBe(401);
		const forged = { cookie: `${PANEL_COOKIE}=forged`, origin: `http://127.0.0.1:${port}` };
		expect((await tick(reportId, item, {}, forged)).status).toBe(401);
		expect((await tick(reportId, item, {}, { cookie })).status).toBe(403);
		expect((await tick(reportId, item, {}, { cookie, origin: "http://evil.example" })).status).toBe(403);
		expect((await send(port, "GET", `/api/reports/${reportId}`)).status).toBe(401);
		expect((await send(port, "GET", "/api/reports")).status).toBe(401);

		expect((await tick(reportId, "0123456789abcdef")).status).toBe(404);
		expect((await tick(reportId, item, { done: "yes" })).status).toBe(400);
		expect((await tick(reportId, item, { text: "x".repeat(2001) })).status).toBe(400);
		expect((await tick(`run/${KEY}/20990101T000000Z-ffff`, item)).status).toBe(404);
		// Nothing was written by any of those.
		expect(await state.runNotes(KEY, runId)).toEqual([]);

		// A task report whose header names a run this machine does not have is shown, but not ticked.
		git("checkout", "-q", "relay/add-a-health-route");
		writeFileSync(
			join(repo, taskPath),
			readFileSync(join(repo, taskPath), "utf8").replace(`Run ${runId} on`, "Run 20990101T000000Z-ffff on"),
		);
		git("commit", "-q", "-am", "Add the relay queue report again");
		git("checkout", "-q", "main");
		const readOnly = await get<PanelReport>(`reports/task/${KEY}/t0001`);
		expect(readOnly.readOnly).toContain("not on this machine");
		expect(readOnly.related).toEqual([]);
		expect((await tick(`task/${KEY}/t0001`, readOnly.needs?.[0]?.key ?? "")).status).toBe(409);
	});

	it("counts each task of a run once, takes the Overview's ticks, and ties a task report only to a run of its task", async () => {
		const reportsDir = join(home, KEY, "reports");
		// An earlier run in which t0002 was parked and then cancelled: its report calls the task parked, so it counts once.
		const earlier = newRunId(yesterday + 3 * 60 * 60 * 1000);
		const early = (minute: number) => new Date(yesterday + 3 * 60 * 60 * 1000 + minute * 60_000).toISOString();
		writeLog(join(home, KEY), earlier, [
			{ ts: early(0), type: "run.started", model: "p/strong", base: "main" },
			{ ts: early(1), type: "task.parked", taskId: "t0002", reason: "stopped" },
			{ ts: early(2), type: "task.cancelled", taskId: "t0002" },
			{ ts: early(3), type: "run.finished", verified: 0, parked: 1 },
		]);
		writeFileSync(
			join(reportsDir, `${early(0).slice(0, 10)}-run-${earlier}.md`),
			`# Run report: Earlier\nRun ${earlier} on ${KEY} · base main\n\n## Needs you\n\nNothing.\n`,
		);
		const rows = (await get<PanelReportsIndex>("reports")).reports;
		expect(rows.find((row) => row.id === `run/${KEY}/${earlier}`)?.verdicts).toEqual({
			verified: 0,
			parked: 1,
			removed: 0,
		});

		// The Overview gathers its items as things are now, so one it shows can be worded apart from the written report's:
		// its tick is still taken, and shows there.
		const reportId = `run/${KEY}/${runId}`;
		const name = readdirSync(reportsDir).find((entry) => entry.endsWith(`-run-${runId}.md`)) ?? "";
		const first = splitNeedsYou(runReport)?.items[0] ?? "";
		writeFileSync(join(reportsDir, name), runReport.replace(first, "Worded another way since."));
		const shown = (await get<PanelOverview>("overview")).needsYou?.items[0]?.key ?? "";
		expect((await get<PanelReport>(`reports/${reportId}`)).needs?.map((item) => item.key)).not.toContain(shown);
		expect((await tick(reportId, shown)).status).toBe(200);
		expect((await get<PanelOverview>("overview")).needsYou?.items[0]?.done).toBeDefined();
		expect((await tick(reportId, "0123456789abcdef")).status).toBe(404);

		// A task report whose header names a run of this queue that never worked the task is not ticked beside it.
		git("checkout", "-q", "relay/add-a-health-route");
		writeFileSync(
			join(repo, taskPath),
			readFileSync(join(repo, taskPath), "utf8").replace(`Run ${runId} on`, `Run ${earlier} on`),
		);
		git("commit", "-q", "-am", "Name another run");
		git("checkout", "-q", "main");
		const task = await get<PanelReport>(`reports/task/${KEY}/t0001`);
		expect(task.readOnly).toBeDefined();
		expect(task.related).toEqual([]);
		expect((await tick(`task/${KEY}/t0001`, task.needs?.[0]?.key ?? "")).status).toBe(409);
		expect(await state.runNotes(KEY, earlier)).toEqual([]);
	});
});
