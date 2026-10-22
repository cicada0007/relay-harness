/**
 * Budgets and policies (D-56): the organization's policy file, the effective ceilings a repository runs under, and the
 * spend ledger read back from run logs and plan records.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { runPolicyCommand } from "../src/cli/policy-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { ceilingReached, eventCostUsd, spendBetween } from "../src/core/queue/ledger.js";
import {
	checkAutonomyEnforced,
	checkRepoPolicy,
	checkTaskBudgets,
	clampBudgets,
	effectivePolicy,
	orgPolicyPath,
	readOrgPolicy,
	writeOrgPolicy,
	writeSpendCeilings,
} from "../src/core/queue/policy.js";

describe("the organization's policy file", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "queue-policy-"));
	});

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("reads as no ceilings when there is no file, and keeps what is written", async () => {
		expect(orgPolicyPath(agentDir)).toBe(join(agentDir, "policies.json"));
		expect(await readOrgPolicy(agentDir)).toEqual({ version: 1 });

		const saved = await writeOrgPolicy(
			{ maxTurnsPerTask: 100, maxUsdPerDay: 20, maxUsdPerMonth: 300, autonomy: "propose", retentionDays: 30 },
			agentDir,
			42,
		);

		expect(saved).toEqual({
			version: 1,
			maxTurnsPerTask: 100,
			maxUsdPerDay: 20,
			maxUsdPerMonth: 300,
			autonomy: "propose",
			retentionDays: 30,
			updatedAt: 42,
		});
		expect(await readOrgPolicy(agentDir)).toEqual(saved);
		expect(await writeOrgPolicy({}, agentDir, 43)).toEqual({ version: 1, updatedAt: 43 });
	});

	it("refuses values no ceiling can have, and autonomy levels the engine does not enforce", async () => {
		await expect(writeOrgPolicy({ maxTurnsPerTask: 2.5 }, agentDir)).rejects.toThrow("turn ceiling");
		await expect(writeOrgPolicy({ maxUsdPerMonth: 0 }, agentDir)).rejects.toThrow("monthly spend ceiling");
		await expect(writeOrgPolicy({ retentionDays: -1 }, agentDir)).rejects.toThrow("retention in days");
		await expect(writeOrgPolicy({ autonomy: "merge" }, agentDir)).rejects.toThrow(
			"The merge autonomy level is not enforced yet.",
		);
		expect(() => checkAutonomyEnforced("observe")).toThrow("not enforced yet");
		expect(() => checkAutonomyEnforced("deliver")).not.toThrow();
	});

	/* First run's one spend-cap question (PLAN F1) lands here: the same file and format `relay policy --usd --day-usd`
	   writes, with every other ceiling kept, and never over a file that cannot be read. */
	it("sets the spend ceilings first run asks for and keeps every other field", async () => {
		await writeOrgPolicy({ maxTurnsPerTask: 100, maxUsdPerMonth: 300, autonomy: "propose" }, agentDir, 1);

		const saved = await writeSpendCeilings({ maxUsdPerTask: 25, maxUsdPerDay: 100 }, agentDir, 2);

		expect(saved).toEqual({
			version: 1,
			maxTurnsPerTask: 100,
			maxUsdPerTask: 25,
			maxUsdPerDay: 100,
			maxUsdPerMonth: 300,
			autonomy: "propose",
			updatedAt: 2,
		});
		expect(JSON.parse(readFileSync(orgPolicyPath(agentDir), "utf8"))).toEqual(saved);
		expect(
			await writeSpendCeilings({ maxUsdPerTask: 5, maxUsdPerDay: 40 }, mkdtempSync(join(agentDir, "new-")), 3),
		).toEqual({ version: 1, maxUsdPerTask: 5, maxUsdPerDay: 40, updatedAt: 3 });
	});

	it("refuses to write spend ceilings over a policy file it cannot read", async () => {
		const path = orgPolicyPath(agentDir);
		writeFileSync(path, "{not json");
		await expect(writeSpendCeilings({ maxUsdPerTask: 25, maxUsdPerDay: 100 }, agentDir)).rejects.toThrow(
			`${path} is not valid JSON.`,
		);
		expect(readFileSync(path, "utf8")).toBe("{not json");
		await expect(
			writeSpendCeilings({ maxUsdPerTask: 0, maxUsdPerDay: 100 }, mkdtempSync(join(agentDir, "zero-"))),
		).rejects.toThrow("per-task spend ceiling");
	});

	it("names the file when it cannot be used", async () => {
		const path = orgPolicyPath(agentDir);
		writeFileSync(path, "{not json");
		await expect(readOrgPolicy(agentDir)).rejects.toThrow(`${path} is not valid JSON.`);
		writeFileSync(path, JSON.stringify({ version: 2 }));
		await expect(readOrgPolicy(agentDir)).rejects.toThrow("has a policy version");
		writeFileSync(path, JSON.stringify({ version: 1, maxUsdPerDay: "lots" }));
		await expect(readOrgPolicy(agentDir)).rejects.toThrow(`${path}: The daily spend ceiling must be`);
	});
});

describe("effective ceilings", () => {
	it("takes the lower of the two layers, and says which set it", () => {
		const policy = effectivePolicy(
			{ version: 1, maxTurnsPerTask: 100, maxUsdPerTask: 2, maxUsdPerDay: 20, maxUsdPerMonth: 300 },
			{ maxTurnsPerTask: 60, maxUsdPerTask: 2, maxUsdPerDay: 5 },
		);

		expect(policy).toEqual({
			maxTurnsPerTask: { value: 60, from: "repo" },
			maxUsdPerTask: { value: 2, from: "org" },
			maxUsdPerDay: { value: 5, from: "repo" },
			maxUsdPerMonth: { value: 300, from: "org" },
			// D-80: the release's wall clock per attempt, the 12 hours it always was.
			maxMinutesPerTask: { value: 720, from: "release" },
			repoMaxUsdPerDay: 5,
			orgMaxUsdPerDay: 20,
			autonomy: { value: "deliver", from: "default" },
		});
		expect(effectivePolicy({ version: 1 }, undefined)).toEqual({
			maxMinutesPerTask: { value: 720, from: "release" },
			autonomy: { value: "deliver", from: "default" },
		});
	});

	it("takes the lower autonomy level", () => {
		expect(effectivePolicy({ version: 1, autonomy: "deliver" }, { autonomy: "propose" }).autonomy).toEqual({
			value: "propose",
			from: "repo",
		});
		expect(effectivePolicy({ version: 1, autonomy: "propose" }, { autonomy: "deliver" }).autonomy).toEqual({
			value: "propose",
			from: "org",
		});
		expect(effectivePolicy({ version: 1 }, { autonomy: "propose" }).autonomy).toEqual({
			value: "propose",
			from: "repo",
		});
	});

	it("refuses a repository ceiling above the organization's, naming both", () => {
		const org = { version: 1 as const, maxUsdPerDay: 20, autonomy: "propose" as const };
		expect(() => checkRepoPolicy(org, { maxUsdPerDay: 25 })).toThrow(
			"The repository's daily spend ceiling of $25.00 is above the organization's ceiling of $20.00. Lower it, or raise the organization's with `relay policy`.",
		);
		expect(() => checkRepoPolicy(org, { autonomy: "deliver" })).toThrow(
			"The repository's autonomy level deliver is above the organization's propose.",
		);
		expect(() => checkRepoPolicy(org, { maxUsdPerDay: 20, maxTurnsPerTask: 500 })).not.toThrow();
	});

	it("refuses a task budget above a ceiling, and clamps budgets to the ceilings", () => {
		const policy = effectivePolicy({ version: 1, maxUsdPerTask: 3 }, { maxTurnsPerTask: 40 });

		expect(() => checkTaskBudgets(policy, { turns: 41 })).toThrow(
			"The turn budget 41 is above the repository ceiling of 40. Give 40 or fewer, or raise the ceiling with `relay queue policy --turns <n>` or in the panel's Budgets & Policies.",
		);
		expect(() => checkTaskBudgets(policy, { usd: 3.5 })).toThrow(
			"The spend budget of $3.50 is above the organization ceiling of $3.00 per task. Give $3.00 or less, or raise the ceiling with `relay policy --usd <amount>` or in the panel's Budgets & Policies.",
		);
		expect(() => checkTaskBudgets(policy, { turns: 40, usd: 3 })).not.toThrow();
		expect(() => checkTaskBudgets(policy, {})).not.toThrow();

		expect(clampBudgets(policy, { turns: 80 })).toEqual({ turns: 40, usd: 3 });
		expect(clampBudgets(policy, { turns: 10, usd: 1 })).toEqual({ turns: 10, usd: 1 });
		expect(clampBudgets(effectivePolicy({ version: 1 }, undefined), { turns: 80 })).toEqual({ turns: 80 });
	});
});

describe("the spend ledger", () => {
	let home: string;
	const at = (iso: string) => Date.parse(iso);

	function events(queue: string, runId: string, lines: Array<Record<string, unknown>>): string {
		const dir = join(home, queue, "runs", runId);
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "events.jsonl");
		writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\nnot json\n`);
		return file;
	}

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "queue-ledger-"));
		events("acme/app", "r1", [
			{ ts: "2026-03-01T10:00:00.000Z", type: "attempt.finished", costUsd: 1.5 },
			{ ts: "2026-03-01T10:00:00.000Z", type: "attempt.progress", costUsd: 1.4 },
			{ ts: "2026-03-01T11:00:00.000Z", type: "route.assigned", costUsd: 0.1 },
			{ ts: "2026-03-01T12:00:00.000Z", type: "consult.direction", costUsd: 0.2 },
			{ ts: "2026-03-02T01:00:00.000Z", type: "review.final", costUsd: 0.3 },
			{ ts: "2026-02-28T23:00:00.000Z", type: "attempt.finished", costUsd: 4 },
		]);
		events("local/tool-1a2b3c4d", "r2", [{ ts: "2026-03-01T09:00:00.000Z", type: "attempt.finished", costUsd: 2 }]);
		mkdirSync(join(home, "acme/app", "plans"), { recursive: true });
		writeFileSync(
			join(home, "acme/app", "plans", "plan-20260301T080000Z-abcd.json"),
			JSON.stringify({ id: "plan-20260301T080000Z-abcd", createdAt: at("2026-03-01T08:00:00Z"), costUsd: 0.05 }),
		);
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	it("counts only the events that record model spend", () => {
		expect(eventCostUsd({ type: "attempt.finished", costUsd: 1.25 })).toBe(1.25);
		expect(eventCostUsd({ type: "plan.created", costUsd: 0.5 })).toBe(0.5);
		expect(eventCostUsd({ type: "attempt.progress", costUsd: 3 })).toBe(0);
		expect(eventCostUsd({ type: "review.final", costUsd: "a lot" })).toBe(0);
		expect(eventCostUsd({ type: "route.assigned", costUsd: -1 })).toBe(0);
	});

	it("sums spend between two times, across every queue or in one", async () => {
		const day = { fromMs: at("2026-03-01T00:00:00Z"), toMs: at("2026-03-02T00:00:00Z") };

		expect(await spendBetween({ home, ...day })).toBeCloseTo(1.5 + 0.1 + 0.2 + 2 + 0.05);
		expect(await spendBetween({ home, ...day, queueDir: join(home, "acme/app") })).toBeCloseTo(1.85);
		expect(await spendBetween({ home, fromMs: at("2026-02-01T00:00:00Z") })).toBeCloseTo(8.15);
		expect(await spendBetween({ home: join(home, "nowhere"), fromMs: 0 })).toBe(0);
	});

	it("counts a run's total when its log itemizes nothing, as runs logged before attempt costs did", async () => {
		events("acme/legacy", "r9", [
			{ ts: "2026-04-02T01:00:00.000Z", type: "run.started" },
			{ ts: "2026-04-02T01:05:00.000Z", type: "attempt.progress", costUsd: 7 },
			{ ts: "2026-04-02T02:00:00.000Z", type: "run.finished", costUsd: 3.5 },
		]);
		events("acme/legacy", "r10", [
			{ ts: "2026-04-03T01:00:00.000Z", type: "attempt.finished", costUsd: 1 },
			{ ts: "2026-04-03T02:00:00.000Z", type: "run.finished", costUsd: 1 },
		]);

		expect(await spendBetween({ home, fromMs: at("2026-04-01T00:00:00Z") })).toBeCloseTo(4.5);
		expect(
			await spendBetween({ home, fromMs: at("2026-04-02T01:30:00Z"), toMs: at("2026-04-02T03:00:00Z") }),
		).toBeCloseTo(3.5);
	});

	it("skips a log last written before the window", async () => {
		const file = events("acme/old", "r0", [{ ts: "2026-03-05T00:00:00.000Z", type: "attempt.finished", costUsd: 9 }]);
		const before = new Date("2026-03-04T00:00:00Z");
		utimesSync(file, before, before);

		expect(await spendBetween({ home, fromMs: at("2026-03-05T00:00:00Z") })).toBe(0);
	});

	it("names the daily or monthly ceiling that today's or this month's spend reached (UTC)", async () => {
		const now = at("2026-03-01T18:00:00Z");
		const queueDir = join(home, "acme/app");
		const policy = (org: Parameters<typeof effectivePolicy>[0], repo?: Parameters<typeof effectivePolicy>[1]) =>
			effectivePolicy(org, repo);

		expect(await ceilingReached({ home, queueDir, now, policy: policy({ version: 1 }) })).toBeUndefined();
		expect(
			await ceilingReached({
				home,
				queueDir,
				now,
				policy: policy({ version: 1, maxUsdPerDay: 10 }, { maxUsdPerDay: 1.8 }),
			}),
		).toBe("this repository's model spend today (UTC), $1.85, reached its daily ceiling of $1.80");
		expect(
			await ceilingReached({
				home,
				queueDir,
				now,
				policy: policy({ version: 1, maxUsdPerDay: 3 }, { maxUsdPerDay: 2 }),
			}),
		).toBe("model spend across every queue today (UTC), $3.85, reached the organization's daily ceiling of $3.00");
		expect(await ceilingReached({ home, queueDir, now, policy: policy({ version: 1, maxUsdPerMonth: 3.5 }) })).toBe(
			"model spend across every queue this month (UTC), $4.15, reached the organization's monthly ceiling of $3.50",
		);
		expect(
			await ceilingReached({
				home,
				queueDir,
				now,
				policy: policy({ version: 1, maxUsdPerDay: 10, maxUsdPerMonth: 10 }),
			}),
		).toBeUndefined();
	});
});

describe("relay policy", () => {
	let agentDir: string;
	let previousAgentDir: string | undefined;
	let logSpy: MockInstance<typeof console.log>;
	const printed = () => logSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "relay-policy-command-"));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		logSpy.mockRestore();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("prints the policy, changes only the flags given, and clears it", async () => {
		expect(await runPolicyCommand([])).toBe(0);
		expect(printed()).toMatch(/^ {2}spend per day\s+none$/mu);
		expect(printed()).toMatch(/^ {2}autonomy\s+deliver \(default\)$/mu);

		expect(await runPolicyCommand(["--day-usd", "50", "--month-usd", "500", "--retention-days", "30"])).toBe(0);
		expect(await runPolicyCommand(["--autonomy", "propose"])).toBe(0);
		expect(await readOrgPolicy()).toMatchObject({
			maxUsdPerDay: 50,
			maxUsdPerMonth: 500,
			retentionDays: 30,
			autonomy: "propose",
		});
		expect(printed()).toMatch(/^ {2}spend per month\s+\$500\.00$/mu);
		expect(printed()).toMatch(/^ {2}keep history\s+30 days$/mu);
		expect(JSON.parse(readFileSync(join(agentDir, "policies.json"), "utf8"))).toMatchObject({ version: 1 });

		await expect(runPolicyCommand(["--autonomy", "observe"])).rejects.toThrow("not enforced yet");
		await expect(runPolicyCommand(["--turns", "0"])).rejects.toThrow("--turns takes");
		await expect(runPolicyCommand(["--clear", "--usd", "1"])).rejects.toThrow("not both");
		await expect(runPolicyCommand(["extra"])).rejects.toThrow();

		expect(await runPolicyCommand(["--clear"])).toBe(0);
		expect(await readOrgPolicy()).toEqual({ version: 1, updatedAt: expect.any(Number) });
	});
});
