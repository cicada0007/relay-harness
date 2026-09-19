/**
 * DASH-06: the Overview's status card and "Needs you", Usage and GET /api/usage, the Runs page's filters, the budget
 * that bound an attempt, the price sheet's date, the Repo page's gate timings, and the parked rate beside each autonomy
 * control. The panel runs for real on a loopback port against scratch queues; nothing here touches this machine's config.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODEL_PRICES_AS_OF } from "@relay/ai";
import { formatUsd, newRunId, QueueStore, runReportFileName, writePlanRecord, writeRunReport } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess } from "../src/panel/access.js";
import type {
	PanelEvent,
	PanelOverview,
	PanelPolicies,
	PanelPriceSheet,
	PanelQueueDetail,
	PanelRepoDetail,
	PanelRunDetail,
	PanelRunRow,
	PanelRunsIndex,
	PanelUsage,
} from "../src/panel/api-types.js";
import { FleetReader } from "../src/panel/fleet.js";
import { runFiltersOf, runMatches, runsHref } from "../src/panel/run-filters.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { PanelState, summarizeRun } from "../src/panel/state.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const USAGE_KEY = "local/usage-1234abcd";
const OTHER_KEY = "local/other-5678abcd";

interface Reply {
	status: number;
	text: string;
	/** The session cookie the reply set, if it set one. */
	cookie: string;
}

function send(port: number, method: string, path: string, headers: Record<string, string> = {}): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } },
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
		req.end();
	});
}

const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);

function writeLog(dir: string, runId: string, events: PanelEvent[]): string {
	const file = join(dir, "runs", runId, "events.jsonl");
	mkdirSync(join(dir, "runs", runId), { recursive: true });
	writeFileSync(file, `${events.map((event) => JSON.stringify({ ...event, run: runId })).join("\n")}\n`);
	return file;
}

/** Each model's spend in a run report's "Cost and models" table, as the report prints it. */
function reportSpendByModel(report: string): Map<string, number> {
	const section = report.split("## Cost and models")[1]?.split("\n## ")[0] ?? "";
	const spend = new Map<string, number>();
	for (const line of section.split("\n")) {
		if (!line.startsWith("| ") || line.startsWith("| Model") || line.startsWith("| ---")) continue;
		const cells = line
			.split("|")
			.slice(1, -1)
			.map((cell) => cell.trim());
		const model = cells[0] ?? "";
		spend.set(model, (spend.get(model) ?? 0) + Number((cells[3] ?? "").replace("$", "")));
	}
	return spend;
}

describe("the panel's Home and Usage (DASH-06)", () => {
	let root: string;
	let home: string;
	let agentDir: string;
	let panel: PanelServer;
	let port: number;
	let cookie: string;
	let previousAgentDir: string | undefined;
	let report: string;
	const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
	/** Yesterday (UTC), when the run with a report worked; the day before, when the other queue's run did. */
	const yesterday = today - DAY_MS;
	const dayBefore = today - 2 * DAY_MS;
	const at = (day: number, minute: number) => new Date(day + 9 * 60 * 60 * 1000 + minute * 60_000).toISOString();
	const reportRun = newRunId(yesterday + 9 * 60 * 60 * 1000);
	const otherRun = newRunId(dayBefore + 9 * 60 * 60 * 1000);
	const stoppedRun = newRunId(today - 10 * DAY_MS + 9 * 60 * 60 * 1000);

	const api = async <T>(path: string): Promise<T> => {
		const reply = await send(port, "GET", `/api/${path}`, { cookie });
		if (reply.status !== 200) throw new Error(`GET ${path}: ${reply.status} ${reply.text}`);
		return JSON.parse(reply.text) as T;
	};

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-usage-")));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		agentDir = join(root, "agent");
		process.env[ENV_AGENT_DIR] = agentDir;
		home = join(agentDir, "supervisor");

		// The queue whose run has a report: two tasks worked, one waiting, one verified today by hand.
		const usageRepo = join(root, "usage");
		mkdirSync(usageRepo, { recursive: true });
		const usageDir = join(home, USAGE_KEY);
		const store = await QueueStore.init(usageDir, {
			repo: { owner: "local", name: "usage-1234abcd", path: usageRepo },
			baseBranch: "main",
		});
		await store.addTask({ title: "Add a health route", brief: "Add a health route" });
		await store.addTask({ title: "Fix the flaky test", brief: "Fix the flaky test" });
		await store.addTask({ title: "Write the changelog", brief: "Write the changelog" });
		await store.addTask({ title: "Rename the flag", brief: "Rename the flag" });
		await store.update("t0001", (task) => {
			task.status = "verified";
			task.attempts = 2;
			task.startedAt = Date.parse(at(yesterday, 1));
			task.finishedAt = Date.parse(at(yesterday, 20));
		});
		await store.update("t0002", (task) => {
			task.status = "parked";
			task.attempts = 1;
			task.parkedReason = "Its tests still fail";
			task.finishedAt = Date.parse(at(yesterday, 28));
		});
		await store.update("t0004", (task) => {
			task.status = "verified";
			task.finishedAt = Date.now();
		});
		const gate = (command: string, exitCode: number, durationMs: number, where?: string) => ({
			command,
			exitCode,
			timedOut: false,
			durationMs,
			...(where ? { where } : {}),
		});
		const eventsFile = writeLog(usageDir, reportRun, [
			{ ts: at(yesterday, 0), type: "run.started", model: "p/strong", base: "main" },
			{
				ts: at(yesterday, 1),
				type: "route.assigned",
				taskId: "t0001",
				tier: "strong",
				model: "p/strong",
				decider: "p/decider",
				row: "default",
				costUsd: 0.05,
			},
			{ ts: at(yesterday, 2), type: "attempt.started", taskId: "t0001", attempt: 1, model: "p/strong" },
			{ ts: at(yesterday, 5), type: "consult.request", taskId: "t0001", attempt: 1, reason: "stuck" },
			{
				ts: at(yesterday, 6),
				type: "consult.direction",
				taskId: "t0001",
				attempt: 1,
				direction: "continue",
				decider: "p/decider",
				costUsd: 0.1,
			},
			{
				ts: at(yesterday, 10),
				type: "attempt.finished",
				taskId: "t0001",
				attempt: 1,
				outcome: "gate_failed",
				turns: 80,
				costUsd: 1.25,
				budget: "turns",
				gates: [gate("npm test", 1, 4200)],
			},
			{ ts: at(yesterday, 11), type: "task.retry", taskId: "t0001", outcome: "gate_failed" },
			{ ts: at(yesterday, 12), type: "attempt.started", taskId: "t0001", attempt: 2, model: "p/strong" },
			{
				ts: at(yesterday, 18),
				type: "attempt.finished",
				taskId: "t0001",
				attempt: 2,
				outcome: "verified",
				turns: 20,
				costUsd: 0.75,
				gates: [gate("npm test", 0, 3100), gate("npm run lint", 0, 900, "local, not sandboxed")],
			},
			{
				ts: at(yesterday, 19),
				type: "review.final",
				taskId: "t0001",
				decider: "p/decider",
				summary: "Adds the route.",
				needsYou: ["Check the new route's error message."],
				costUsd: 0.02,
			},
			{ ts: at(yesterday, 20), type: "task.verified", taskId: "t0001" },
			{
				ts: at(yesterday, 21),
				type: "route.assigned",
				taskId: "t0002",
				tier: "fast",
				model: "p/fast",
				decider: "p/decider",
				row: "default",
				costUsd: 0.03,
			},
			{ ts: at(yesterday, 22), type: "attempt.started", taskId: "t0002", attempt: 1, model: "p/fast" },
			{
				ts: at(yesterday, 27),
				type: "attempt.finished",
				taskId: "t0002",
				attempt: 1,
				outcome: "gate_failed",
				turns: 10,
				costUsd: 0.5,
				budget: "spend",
			},
			{ ts: at(yesterday, 28), type: "task.parked", taskId: "t0002", reason: "Its tests still fail" },
			{
				ts: at(yesterday, 29),
				type: "review.final",
				decider: "p/decider",
				summary: "One task verified.",
				needsYou: ["Decide whether the flaky test stays.", "Check <img src=x onerror=alert(1)> first."],
				costUsd: 0.04,
			},
			{
				ts: at(yesterday, 30),
				type: "run.finished",
				verified: 1,
				parked: 1,
				retried: 1,
				costUsd: 2.74,
				stopReason: "drained",
			},
		]);
		// Planning happens before a run, and no run's report counts it.
		await writePlanRecord(usageDir, {
			id: `plan-${reportRun}`,
			createdAt: Date.parse(at(yesterday, -10)),
			prompt: "Tidy the service",
			decider: "p/decider",
			costUsd: 0.06,
			calls: 1,
			taskIds: [],
		});
		// The report the run wrote, as `relay queue run` writes it.
		const reportPath = await writeRunReport({
			dir: usageDir,
			runId: reportRun,
			repo: usageRepo,
			repoName: USAGE_KEY,
			store,
			eventsFile,
			startedAt: Date.parse(at(yesterday, 0)),
			finishedAt: Date.parse(at(yesterday, 30)),
		});
		expect(reportPath).toBe(
			join(usageDir, "reports", runReportFileName(reportRun, new Date(Date.parse(at(yesterday, 30))))),
		);
		report = readFileSync(reportPath, "utf8");

		// Another queue: a finished run the day before, and a run that stopped ten days ago without a last word.
		const otherDir = join(home, OTHER_KEY);
		const other = await QueueStore.init(otherDir, {
			repo: { owner: "local", name: "other-5678abcd", path: join(root, "other") },
			baseBranch: "main",
		});
		await other.addTask({ title: "Bump the parser", brief: "Bump the parser" });
		await other.update("t0001", (task) => {
			task.status = "verified";
			task.finishedAt = Date.parse(at(dayBefore, 9));
		});
		writeLog(otherDir, otherRun, [
			{ ts: at(dayBefore, 0), type: "run.started", model: "p/fast", base: "main" },
			{ ts: at(dayBefore, 1), type: "attempt.started", taskId: "t0001", attempt: 1, model: "p/fast" },
			{
				ts: at(dayBefore, 8),
				type: "attempt.finished",
				taskId: "t0001",
				attempt: 1,
				outcome: "verified",
				turns: 12,
				costUsd: 0.4,
			},
			{ ts: at(dayBefore, 9), type: "task.verified", taskId: "t0001" },
			{ ts: at(dayBefore, 10), type: "run.finished", verified: 1, parked: 0, costUsd: 0.4, stopReason: "drained" },
		]);
		writeLog(otherDir, stoppedRun, [
			{ ts: new Date(today - 10 * DAY_MS + 9 * 3_600_000).toISOString(), type: "run.started", model: "p/fast" },
			{
				ts: new Date(today - 10 * DAY_MS + 10 * 3_600_000).toISOString(),
				type: "attempt.started",
				taskId: "t0001",
				attempt: 1,
				model: "p/fast",
			},
		]);

		const authStorage = AuthStorage.inMemory();
		panel = createPanelServer({
			access: createPanelAccess("usage-token"),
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
		const login = await send(port, "GET", "/login?token=usage-token");
		expect(login.status).toBe(303);
		cookie = login.cookie;
	});

	afterEach(async () => {
		await panel.close();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("sums usage from the report's events, so the runs' total and each model's match the report to the cent (D-54)", async () => {
		const day = isoDay(yesterday);
		const byModel = await api<PanelUsage>(`usage?from=${day}&to=${day}&group=model`);
		// The report's header line ends with the run's spend; planning is apart from it.
		const header = report.split("\n")[1] ?? "";
		expect(header).toMatch(/· \$2\.74$/u);
		expect(formatUsd(byModel.runsUsd)).toBe(header.slice(header.lastIndexOf("$")));
		expect(byModel.runsUsd).toBeCloseTo(2.74, 10);
		expect(byModel.plansUsd).toBeCloseTo(0.06, 10);
		expect(byModel.totalUsd).toBeCloseTo(2.8, 10);
		expect(byModel.runs).toBe(1);

		// Each model's row, less what planning spent, is the report's Cost and models rows for that model.
		const fromReport = reportSpendByModel(report);
		expect([...fromReport.keys()].sort()).toEqual(["p/decider", "p/fast", "p/strong"]);
		for (const [model, spent] of fromReport) {
			const row = byModel.rows.find((candidate) => candidate.key === model);
			expect(formatUsd((row?.usd ?? 0) - (row?.plansUsd ?? 0)), model).toBe(formatUsd(spent));
		}
		expect(byModel.rows.find((row) => row.key === "p/decider")).toMatchObject({ plansUsd: 0.06, runs: 1 });
		expect(byModel.rows.find((row) => row.key === "p/decider")?.href).toBe(
			runsHref({ model: "p/decider", from: day, to: day }),
		);

		// The attempts that ended that day, and the budgets that stopped them.
		expect(byModel.bound).toEqual({ attempts: 3, turns: 1, spend: 1, time: 0 });
		expect(byModel.resolved).toEqual({ count: 1, costPerTaskUsd: byModel.totalUsd });
		expect(byModel.prices.asOf).toBe(MODEL_PRICES_AS_OF);

		// By day, every day of the range has a row, and the rows add up to the total.
		const byDay = await api<PanelUsage>(`usage?from=${isoDay(dayBefore)}&to=${day}&group=day`);
		expect(byDay.rows.map((row) => row.key)).toEqual([isoDay(dayBefore), day]);
		expect(byDay.rows.reduce((sum, row) => sum + row.usd, 0)).toBeCloseTo(byDay.totalUsd, 10);
		expect(byDay.rows[0]).toMatchObject({
			usd: 0.4,
			runs: 1,
			href: runsHref({ from: isoDay(dayBefore), to: isoDay(dayBefore) }),
		});
		expect(byDay.runsUsd).toBeCloseTo(3.14, 10);

		// By repository, each queue's spend, linked to its runs.
		const byRepo = await api<PanelUsage>(`usage?from=${isoDay(dayBefore)}&to=${day}&group=repo`);
		expect(byRepo.rows.map((row) => [row.key, formatUsd(row.usd), row.runs])).toEqual([
			[USAGE_KEY, "$2.80", 1],
			[OTHER_KEY, "$0.40", 1],
		]);
		expect(byRepo.rows[0]?.href).toBe(runsHref({ repo: USAGE_KEY, from: isoDay(dayBefore), to: day }));

		// With no range, the last 30 days: the Overview's 30-day spend, from the same events.
		const month = await api<PanelUsage>("usage");
		const overview = await api<PanelOverview>("overview");
		expect(month.from).toBe(isoDay(today - 29 * DAY_MS));
		expect(month.to).toBe(isoDay(today));
		expect(month.totalUsd).toBeCloseTo(overview.spend.monthUsd, 10);
	});

	it("refuses a range or a grouping it cannot answer", async () => {
		for (const query of [
			"group=member",
			"from=2026-02-30",
			"from=2026-09-10&to=2026-09-01",
			"from=2020-01-01&to=2026-01-01",
		]) {
			expect((await send(port, "GET", `/api/usage?${query}`, { cookie })).status, query).toBe(400);
		}
		expect((await send(port, "GET", "/api/usage")).status).toBe(401);
	});

	it("narrows the runs table by repository, model, days and the budget that bound, by the page's own rule", async () => {
		const ids = async (query: string) =>
			(await api<PanelRunsIndex>(`runs${query ? `?${query}` : ""}`)).runs.map((run) => run.id).sort();
		expect(await ids("")).toEqual([reportRun, otherRun, stoppedRun].sort());
		expect(await ids(`repo=${encodeURIComponent(USAGE_KEY)}`)).toEqual([reportRun]);
		// The Decider was paid only in the run with the report; the fast model worked in both finished runs.
		expect(await ids("model=p%2Fdecider")).toEqual([reportRun]);
		expect(await ids("model=p%2Ffast")).toEqual([reportRun, otherRun, stoppedRun].sort());
		expect(await ids("bound=turns")).toEqual([reportRun]);
		expect(await ids("bound=time")).toEqual([]);
		expect(await ids(`from=${isoDay(yesterday)}&to=${isoDay(yesterday)}`)).toEqual([reportRun]);
		expect(await ids(`from=${isoDay(dayBefore)}&to=${isoDay(dayBefore)}`)).toEqual([otherRun]);
		// A run that stopped without a last word was active until its log's last record, not ever since.
		expect(await ids(`from=${isoDay(yesterday)}`)).toEqual([reportRun]);
		expect(await ids(`from=${isoDay(today - 10 * DAY_MS)}&to=${isoDay(today - 10 * DAY_MS)}`)).toEqual([stoppedRun]);
		expect(await ids("state=stopped")).toEqual([stoppedRun]);
		expect(await ids("window=7")).toEqual([reportRun, otherRun].sort());

		// The filters offered stay whole while the runs are narrowed.
		const narrowed = await api<PanelRunsIndex>("runs?bound=time");
		expect(narrowed.repos.map((repo) => repo.key).sort()).toEqual([OTHER_KEY, USAGE_KEY]);
		expect(narrowed.models).toEqual(["p/decider", "p/fast", "p/strong"]);

		// A link carries its filters there and back, and a live run counts as active now.
		const href = runsHref({ repo: USAGE_KEY, model: "p/decider", from: "2026-09-18", to: "2026-09-18" });
		expect(runFiltersOf(new URLSearchParams(href.split("?")[1]))).toEqual({
			repo: USAGE_KEY,
			model: "p/decider",
			from: "2026-09-18",
			to: "2026-09-18",
		});
		const live: PanelRunRow = {
			queueKey: USAGE_KEY,
			queueName: "usage",
			id: "live",
			startedAt: Date.now() - 3 * DAY_MS,
			lastEventAt: Date.now() - 3 * DAY_MS,
			costUsd: 0,
			turns: 0,
			taskIds: [],
			report: false,
			models: [],
			spentOn: [],
			state: "running",
		};
		expect(runMatches(live, { from: isoDay(Date.now()) }, Date.now())).toBe(true);
		expect(runMatches({ ...live, state: "stopped" }, { from: isoDay(Date.now()) }, Date.now())).toBe(false);
	});

	it("shows which budget bound each attempt, on the run and in every table of runs", async () => {
		const rows = (await api<PanelRunsIndex>("runs")).runs;
		expect(rows.find((run) => run.id === reportRun)?.bound).toEqual({ turns: 1, spend: 1 });
		expect(rows.find((run) => run.id === otherRun)?.bound).toBeUndefined();
		expect(rows.find((run) => run.id === reportRun)?.spentOn).toEqual(["p/decider", "p/fast", "p/strong"]);
		const detail = await api<PanelRunDetail>(`queues/${USAGE_KEY}/runs/${reportRun}`);
		expect(detail.run.bound).toEqual({ turns: 1, spend: 1 });
		expect(detail.events.filter((event) => event.budget).map((event) => [event.taskId, event.budget])).toEqual([
			["t0001", "turns"],
			["t0002", "spend"],
		]);
		expect((await api<PanelQueueDetail>(`queues/${USAGE_KEY}`)).runs[0]?.bound).toEqual({ turns: 1, spend: 1 });
		// The memoised summary is the whole log's, bound budgets included.
		const events = readFileSync(join(home, USAGE_KEY, "runs", reportRun, "events.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as PanelEvent);
		expect(summarizeRun(USAGE_KEY, reportRun, events, "report")).toEqual(detail.run);
	});

	it("puts the latest report's Needs you on the Overview, item for item, with the status card's counts", async () => {
		const overview = await api<PanelOverview>("overview");
		expect(overview.status).toEqual({ backlog: 1, running: 0, stopped: 0, parked: 1, doneToday: 1 });
		const needs = overview.needsYou;
		expect(needs).toMatchObject({ queueKey: USAGE_KEY, runId: reportRun, finishedAt: Date.parse(at(yesterday, 30)) });
		const section = report.split("## Needs you\n\n")[1]?.split("\n\n## ")[0]?.split("\n") ?? [];
		expect(needs?.items.length).toBe(section.length);
		expect(section.length).toBeGreaterThan(4);
		needs?.items.forEach((item, index) => {
			expect(section[index]?.startsWith(`- [ ] ${item.text}`), item.text).toBe(true);
		});
		expect(needs?.items.map((item) => item.kind)).toContain("budget");
		// Rendered as the report is: raw HTML shown as text.
		const html = needs?.items.find((item) => item.text.includes("onerror"))?.html ?? "";
		expect(html).toContain("&lt;img");
		expect(html).not.toContain("<img");
		expect(needs?.items.find((item) => item.text.includes("`"))?.html).toContain("<code>");
	});

	it("lists the error that stopped a run, which only the written report holds, as the report does", async () => {
		const usageDir = join(home, USAGE_KEY);
		// The same run's report, written again as a run that died on an error writes it (same name, so it replaces it).
		const reportPath = await writeRunReport({
			dir: usageDir,
			runId: reportRun,
			repo: join(root, "usage"),
			repoName: USAGE_KEY,
			store: new QueueStore(usageDir),
			eventsFile: join(usageDir, "runs", reportRun, "events.jsonl"),
			startedAt: Date.parse(at(yesterday, 0)),
			finishedAt: Date.parse(at(yesterday, 30)),
			error: "git worktree add failed: disk full\nstack trace here",
		});
		const written = readFileSync(reportPath, "utf8");
		const section = written.split("## Needs you\n\n")[1]?.split("\n\n## ")[0]?.split("\n") ?? [];
		expect(section.some((line) => line.includes("disk full"))).toBe(true);
		const needs = (await api<PanelOverview>("overview")).needsYou;
		expect(needs?.items.length).toBe(section.length);
		needs?.items.forEach((item, index) => {
			expect(section[index]?.startsWith(`- [ ] ${item.text}`), item.text).toBe(true);
		});
		expect(needs?.items.at(-1)).toMatchObject({
			kind: "run",
			text: "Look into the error that stopped the run: git worktree add failed: disk full",
		});
	});

	it("shows the latest gate timings on the Repo page and the parked rate beside each autonomy control", async () => {
		const repo = await api<PanelRepoDetail>(`repo/${USAGE_KEY}`);
		expect(repo.lastGates).toEqual({
			at: Date.parse(at(yesterday, 18)),
			runId: reportRun,
			taskId: "t0001",
			attempt: 2,
			gates: [
				{ command: "npm test", passed: true, timedOut: false, durationMs: 3100 },
				{ command: "npm run lint", passed: true, timedOut: false, durationMs: 900, where: "local, not sandboxed" },
			],
		});
		expect(repo.parkedRate).toEqual({ parked: 1, finished: 3, windowDays: 30 });
		expect((await api<PanelRepoDetail>(`repo/${OTHER_KEY}`)).lastGates).toBeUndefined();

		const policies = await api<PanelPolicies>("policies");
		expect(policies.parkedRate).toEqual({ parked: 1, finished: 4, windowDays: 30 });
		expect(policies.repos.map((entry) => [entry.key, entry.parkedRate.parked, entry.parkedRate.finished])).toEqual([
			[OTHER_KEY, 0, 1],
			[USAGE_KEY, 1, 3],
		]);
	});

	it("names the price sheet's date, and this machine's models.json when there is one", async () => {
		expect(MODEL_PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
		expect(await api<PanelPriceSheet>("prices")).toEqual({ asOf: MODEL_PRICES_AS_OF });
		writeFileSync(join(agentDir, "models.json"), "{}\n");
		const sheet = await api<PanelPriceSheet>("prices");
		expect(sheet.asOf).toBe(MODEL_PRICES_AS_OF);
		expect(sheet.custom?.changedAt).toBeGreaterThan(0);
		expect((await api<PanelUsage>("usage")).prices).toEqual(sheet);
	});
});
