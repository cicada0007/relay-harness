import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writePlanRecord } from "../src/plans.js";
import { collectReport, type LoggedEvent } from "../src/report/collect.js";
import { renderReport } from "../src/report/render.js";
import type { Task } from "../src/types.js";
import { initRepo, scratch } from "./helpers.js";

function task(overrides: Partial<Task> = {}): Task {
	return {
		id: "t0001",
		slug: "add-a-helper",
		title: "Add a helper",
		brief: "Add a helper",
		source: { kind: "text" },
		priority: "normal",
		seq: 1,
		status: "verified",
		attempts: 1,
		maxAttempts: 2,
		branch: "relay/add-a-helper",
		budgets: { turns: 80 },
		history: [],
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	};
}

/**
 * What Relay knows about the person (D-96) in the run report: what the run's sessions were given and what each plan's
 * Decider said it followed. Only the run report, which stays on the machine, says it; a task's report and its pull
 * request never do.
 */
describe("the run report names what Relay knows about the person that shaped the run (D-96)", () => {
	let root: string;
	let repo: string;

	beforeEach(() => {
		root = scratch("report-client-");
		repo = join(root, "repo");
		initRepo(repo);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("in the run report only", async () => {
		const queueDir = join(root, "queue");
		const planId = "plan-20261024T100000Z-aa11";
		await writePlanRecord(queueDir, {
			id: planId,
			createdAt: Date.parse("2026-10-24T10:00:00Z"),
			prompt: "Add a helper",
			decider: "faux/decider",
			costUsd: 0.01,
			calls: 1,
			taskIds: ["t0001"],
			followed: ["small pull requests"],
		});
		const events: LoggedEvent[] = [
			{
				ts: "2026-10-24T11:00:00.000Z",
				run: "r1",
				type: "run.started",
				model: "faux/default",
				base: "main",
				client: { used: ["keep pull requests small, as you prefer", "use pnpm for packages, as you prefer"] },
			},
			{
				ts: "2026-10-24T11:01:00.000Z",
				run: "r1",
				type: "attempt.started",
				taskId: "t0001",
				attempt: 1,
				branch: "relay/add-a-helper",
				base: "main",
			},
		];
		const options = {
			events,
			repo,
			queueDir,
			repoName: "acme/lib",
			runId: "r1",
			baseBranch: "main",
			tasks: [task({ planId })],
			startedAt: 0,
			finishedAt: 1,
		};

		const run = await collectReport(options);
		expect(run.client).toEqual(["keep pull requests small, as you prefer", "use pnpm for packages, as you prefer"]);
		expect(run.tasks[0]?.plan?.followed).toEqual(["small pull requests"]);
		const text = renderReport(run, "r").text;
		const steering = text.slice(text.indexOf("## Decisions and steering"), text.indexOf("## Cost and models"));
		expect(steering).toContain(
			"- What Relay knows about you went into this run: keep pull requests small, as you prefer; use pnpm for packages, as you prefer.",
		);
		expect(steering).toContain("- The plan for t0001 followed what you prefer: small pull requests.");

		const one = await collectReport({ ...options, taskId: "t0001" });
		expect(one.client).toBeUndefined();
		const taskText = renderReport(one, "t").text;
		expect(taskText).not.toContain("What Relay knows about you");
		expect(taskText).not.toContain("followed what you prefer");
		expect(taskText).not.toContain("small pull requests");

		const without = await collectReport({ ...options, events: events.map(({ client: _, ...event }) => event) });
		expect(without.client).toBeUndefined();
	});
});
