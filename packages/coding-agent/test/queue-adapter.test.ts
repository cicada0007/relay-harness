/**
 * The adapter (D-92): how a queue task is fitted from this repository's own records, its budget and relay.arch's
 * defaults, with every choice and its reason recorded. Fake histories only: nothing runs a model.
 */

import type { QueueFile, Task, TaskProfile, TaskRoute, WorkerTier } from "@relay/supervisor";
import { describe, expect, it } from "vitest";
import { relayArch } from "../src/core/arch/arch.js";
import {
	ADAPTER_DEFAULT,
	type AdapterContext,
	adapterEnabled,
	adapterRules,
	adaptTask,
	QueueAdapter,
	sessionSubagentDepth,
	tierRecords,
} from "../src/core/queue/adapter.js";

const STRONG = "anthropic/claude-sonnet-5-5";
const FAST = "anthropic/claude-haiku-4-5";

const SMALL: TaskProfile = {
	size: "S",
	risk: "low",
	kind: "code",
	crossFile: false,
	singleLanguage: true,
	testsExist: true,
};
const LARGE: TaskProfile = {
	size: "L",
	risk: "medium",
	kind: "code",
	crossFile: true,
	singleLanguage: true,
	testsExist: true,
};

function route(tier: WorkerTier, overrides: Partial<TaskRoute> = {}): TaskRoute {
	return {
		tier,
		row: tier === "fast" ? "small-low-risk" : "large-or-cross-file",
		reviewAtDone: false,
		model: tier === "fast" ? FAST : STRONG,
		decider: "anthropic/claude-fable-5",
		policyVersion: "abc123def456",
		routedAt: 1,
		...overrides,
	};
}

let seq = 0;
function task(overrides: Partial<Task> = {}): Task {
	seq += 1;
	return {
		id: `t${String(seq).padStart(4, "0")}`,
		slug: `task-${seq}`,
		title: `Task ${seq}`,
		brief: "Do the thing.",
		source: { kind: "text" },
		priority: "normal",
		seq,
		status: "queued",
		attempts: 0,
		maxAttempts: 2,
		branch: `relay/task-${seq}`,
		budgets: { turns: 80 },
		history: [],
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	};
}

/** `count` finished tasks of `profile`'s kind on `tier`, the first `verified` of them verified, each costing `usd`. */
function finished(
	count: number,
	verified: number,
	tier: WorkerTier,
	usd: number,
	profile: TaskProfile = SMALL,
): Task[] {
	return Array.from({ length: count }, (_, index) =>
		task({
			profile,
			route: route(tier),
			status: index < verified ? "verified" : "parked",
			attempts: 1,
			history: [
				{
					attempt: 1,
					startedAt: 0,
					finishedAt: 60_000,
					outcome: index < verified ? "verified" : "gate_failed",
					costUsd: usd,
				},
			],
		}),
	);
}

function queue(tasks: Task[]): QueueFile {
	return {
		version: 2,
		repo: { owner: "acme", name: "lib", path: "/repo" },
		baseBranch: "main",
		nextSeq: seq + 1,
		tasks,
	};
}

function context(overrides: Partial<AdapterContext> = {}): AdapterContext {
	return {
		oneModel: false,
		tiers: { strong: STRONG, fast: FAST },
		ownTable: false,
		decider: true,
		requestCheck: true,
		depth: { max: 2, from: "relay.arch's default" },
		source: "~/.relay/agent/queues/acme/lib/queue.json",
		now: () => 1_000,
		...overrides,
	};
}

describe("the adapter's switch (D-92)", () => {
	it("is off unless RELAY_ADAPTER turns it on", () => {
		expect(ADAPTER_DEFAULT).toBe(false);
		expect(adapterEnabled({})).toBe(false);
		expect(adapterEnabled({ RELAY_ADAPTER: "1" })).toBe(true);
		expect(adapterEnabled({ RELAY_ADAPTER: "on" })).toBe(true);
		expect(adapterEnabled({ RELAY_ADAPTER: "0" })).toBe(false);
	});

	it("reads its rules from relay.arch", () => {
		const rules = adapterRules();
		expect(rules).toEqual(relayArch().adapter);
		expect(rules.plan).toBe("single");
		expect(rules.checks).toEqual({ requestCheck: true, deciderAtDone: true });
		expect(() => adapterRules({ ...relayArch(), adapter: undefined })).toThrow("has no adapter rules");
	});
});

describe("adapter choices from fake histories (D-92)", () => {
	it("with too little data keeps relay.arch's defaults and says so", () => {
		const subject = task({ profile: SMALL, route: route("fast") });
		const records = [...finished(3, 1, "fast", 0.2), subject];

		const adapted = adaptTask(subject, queue(records), context());

		expect(adapted).toMatchObject({
			tier: "fast",
			model: FAST,
			plan: "single",
			subagentDepth: 2,
			checks: { requestCheck: true, deciderAtDone: true },
			arch: { version: relayArch().version, hash: relayArch().hash },
			adaptedAt: 1_000,
		});
		expect(adapted.table).toBeUndefined();
		expect(adapted.reasons.tier).toBe(
			"fast tier: the table's choice, small low-risk changes with tests go to fast; too few tasks like this have finished on fast here to judge (3 of 5)",
		);
		expect(adapted.reasons.plan).toBe(
			"single run: relay.arch's default; too few tasks like this have finished on fast here to judge (3 of 5)",
		);
		expect(adapted.reasons.subagentDepth).toBe("sub-agents up to 2 deep: relay.arch's default");
		expect(adapted.reasons.checks).toBe(
			"checks: the request check and the Decider's look at done: relay.arch's default",
		);
		expect(adapted.evidence).toEqual({
			kind: "code",
			source: "~/.relay/agent/queues/acme/lib/queue.json",
			minSample: 5,
			tiers: { strong: { sample: 0, verified: 0, known: false }, fast: { sample: 3, verified: 1, known: false } },
		});
	});

	it("moves a task from fast to strong when tasks like it failed on fast here", () => {
		const subject = task({ profile: SMALL, route: route("fast") });
		const records = [...finished(10, 3, "fast", 0.2), subject];

		const adapted = adaptTask(subject, queue(records), context());

		expect(adapted.tier).toBe("strong");
		expect(adapted.model).toBe(STRONG);
		expect(adapted.table).toEqual({ tier: "fast", model: FAST });
		expect(adapted.reasons.tier).toBe("strong tier: tasks like this passed 3 of 10 times on fast here");
		// Strong has no record of its own for this kind, so its plan is relay.arch's default.
		expect(adapted.plan).toBe("single");
	});

	it("keeps fast, and plans first, when strong did no better here", () => {
		const subject = task({ profile: SMALL, route: route("fast") });
		const records = [...finished(10, 3, "fast", 0.2), ...finished(6, 1, "strong", 1.5), subject];

		const adapted = adaptTask(subject, queue(records), context());

		expect(adapted.tier).toBe("fast");
		expect(adapted.reasons.tier).toBe(
			"fast tier: tasks like this passed 3 of 10 times on fast here, and no more often on strong (1 of 6 times)",
		);
		expect(adapted.plan).toBe("checked");
		expect(adapted.reasons.plan).toBe(
			"checked plan: tasks like this passed 3 of 10 times on fast here, so the worker plans first and checks the plan with the Decider before changing files",
		);
		expect(adapted.checks.deciderAtDone).toBe(true);
	});

	it("keeps fast when strong would cost more than the task may spend", () => {
		const subject = task({ profile: SMALL, route: route("fast"), budgets: { turns: 80, usd: 2 } });
		const records = [...finished(10, 3, "fast", 0.2), ...finished(5, 4, "strong", 4.1), subject];

		const adapted = adaptTask(subject, queue(records), context());

		expect(adapted.tier).toBe("fast");
		expect(adapted.reasons.tier).toBe(
			"fast tier: tasks like this passed 3 of 10 times on fast here, but cost $4.10 on strong, more than this task's $2.00 limit",
		);
		expect(adapted.evidence.limitUsd).toBe(2);
	});

	it("moves a task from strong to fast only when strong would cost more than it may spend and fast did well", () => {
		const subject = task({ profile: LARGE, route: route("strong"), budgets: { turns: 80, usd: 2 } });
		const records = [...finished(6, 5, "strong", 3.5, LARGE), ...finished(8, 6, "fast", 0.4, LARGE), subject];

		const adapted = adaptTask(subject, queue(records), context());

		expect(adapted.tier).toBe("fast");
		expect(adapted.table).toEqual({ tier: "strong", model: STRONG });
		expect(adapted.reasons.tier).toBe(
			"fast tier: tasks like this cost $3.50 on strong here, more than this task's $2.00 limit, and passed 6 of 8 times on fast for $0.40",
		);

		// Without the limit, the result matters most: strong stays.
		const unlimited = task({ profile: LARGE, route: route("strong") });
		expect(adaptTask(unlimited, queue([...records, unlimited]), context()).tier).toBe("strong");
	});

	it("skips the Decider's look at done only for small low-risk tasks of a kind that passed often", () => {
		const subject = task({ profile: SMALL, route: route("fast") });
		const records = [...finished(10, 9, "fast", 0.2), subject];

		const adapted = adaptTask(subject, queue(records), context());

		expect(adapted.tier).toBe("fast");
		expect(adapted.plan).toBe("single");
		expect(adapted.checks).toEqual({ requestCheck: true, deciderAtDone: false });
		expect(adapted.reasons.checks).toBe(
			"checks: the request check: small low-risk tasks like this passed 9 of 10 times on fast here",
		);

		const large = task({ profile: { ...SMALL, size: "L" }, route: route("fast") });
		expect(
			adaptTask(large, queue([...finished(10, 9, "fast", 0.2, { ...SMALL, size: "L" }), large]), context()).checks,
		).toEqual({ requestCheck: true, deciderAtDone: true });
	});

	it("keeps a high-risk task on strong with both checks, whatever the records say", () => {
		const risky = { ...LARGE, risk: "high" as const };
		const subject = task({
			profile: risky,
			route: route("strong", { row: "high-risk", reviewAtDone: true }),
			budgets: { turns: 80, usd: 1 },
		});
		const records = [...finished(10, 10, "strong", 3, risky), ...finished(10, 10, "fast", 0.1, risky), subject];

		const adapted = adaptTask(subject, queue(records), context());

		expect(adapted.tier).toBe("strong");
		expect(adapted.reasons.tier).toBe("strong tier: a high-risk task stays where the table puts it");
		expect(adapted.checks).toEqual({ requestCheck: true, deciderAtDone: true });
	});

	it("keeps the tier of a person's own table, and of a run on one model", () => {
		const subject = task({ profile: SMALL, route: route("fast") });
		const records = [...finished(10, 2, "fast", 0.2), subject];

		const own = adaptTask(subject, queue(records), context({ ownTable: true }));
		expect(own.tier).toBe("fast");
		expect(own.reasons.tier).toBe("fast tier: your models.suitability chose it");

		const one = adaptTask(subject, queue(records), context({ oneModel: true }));
		expect(one.tier).toBe("fast");
		expect(one.reasons.tier).toBe("fast tier: every tier is the same model in this run");
		// The plan still follows the records.
		expect(one.plan).toBe("checked");
	});

	it("without a Decider, checks the plan against the done-criteria and leaves the Decider's look out", () => {
		const subject = task({ profile: SMALL, route: route("fast") });
		const records = [...finished(10, 2, "fast", 0.2), subject];

		const adapted = adaptTask(subject, queue(records), context({ decider: false, oneModel: true }));

		expect(adapted.plan).toBe("checked");
		expect(adapted.reasons.plan).toContain("checks the plan against its done-criteria before changing files");
		expect(adapted.checks).toEqual({ requestCheck: true, deciderAtDone: false });
		expect(adapted.reasons.checks).toBe("checks: the request check: this run has no Decider to look");
	});
});

describe("the adapter respects the task's limits and the ceilings (D-92)", () => {
	it("goes one level deep when tasks like it cost most of what the task may spend", () => {
		const subject = task({ profile: SMALL, route: route("fast"), budgets: { turns: 80, usd: 1 } });
		const records = [...finished(6, 5, "fast", 0.8), subject];

		const adapted = adaptTask(subject, queue(records), context());

		expect(adapted.subagentDepth).toBe(1);
		expect(adapted.reasons.subagentDepth).toBe(
			"sub-agents one level deep: tasks like this cost $0.80 on fast here, close to this task's $1.00 limit",
		);
	});

	it("takes the lower of the task's limit and the ceiling in force", () => {
		const subject = task({ profile: SMALL, route: route("fast"), budgets: { turns: 80, usd: 10 } });
		const records = [...finished(6, 5, "fast", 0.8), subject];

		const adapted = adaptTask(subject, queue(records), context({ ceilingUsd: () => 0.5 }));

		expect(adapted.evidence.limitUsd).toBe(0.5);
		expect(adapted.subagentDepth).toBe(1);
		expect(adapted.reasons.subagentDepth).toContain("more than this task's $0.50 limit");
	});

	it("never goes deeper than the session would without it, and never raises a budget", () => {
		for (const max of [0, 1, 2, 3]) {
			const subject = task({ profile: SMALL, route: route("fast"), budgets: { turns: 40, usd: 5 } });
			const before = structuredClone(subject);
			for (const records of [[], finished(10, 2, "fast", 0.1), finished(10, 10, "fast", 4.9)]) {
				const adapted = adaptTask(
					subject,
					queue([...records, subject]),
					context({ depth: { max, from: "your settings" } }),
				);
				expect(adapted.subagentDepth).toBeLessThanOrEqual(max);
				expect([STRONG, FAST]).toContain(adapted.model);
			}
			expect(subject).toEqual(before);
		}
		const none = task({ profile: SMALL, route: route("fast") });
		expect(
			adaptTask(none, queue([none]), context({ depth: { max: 0, from: "the release's ceiling" } })).reasons
				.subagentDepth,
		).toBe("no sub-agents: the release's ceiling");
	});

	it("resolves the depth a session would have: the person's setting, RLM_MAX_DEPTH, else relay.arch's default", () => {
		expect(sessionSubagentDepth({ getRlmMaxDepth: () => undefined }, {})).toEqual({
			max: relayArch().subAgents.maxDepth,
			from: "relay.arch's default",
		});
		expect(sessionSubagentDepth({ getRlmMaxDepth: () => 1 }, { RLM_MAX_DEPTH: "4" })).toEqual({
			max: 1,
			from: "your settings",
		});
		expect(sessionSubagentDepth({ getRlmMaxDepth: () => undefined }, { RLM_MAX_DEPTH: "4" })).toEqual({
			max: 4,
			from: "RLM_MAX_DEPTH",
		});
	});
});

describe("the adapter's evidence (D-92)", () => {
	it("counts only this queue's finished tasks of the same kind, by the tier each ran on, leaving out the task itself", () => {
		const subject = task({ profile: SMALL, route: route("fast"), status: "parked" });
		const tests: TaskProfile = { ...SMALL, kind: "tests" };
		const records = [
			...finished(4, 4, "fast", 0.2),
			...finished(3, 0, "strong", 1),
			...finished(9, 0, "fast", 0.2, tests),
			task({ profile: SMALL, route: route("fast"), status: "queued" }),
			task({ profile: SMALL, route: route("fast"), status: "running" }),
			task({ profile: SMALL, status: "verified" }),
			subject,
		];

		const tiers = tierRecords(subject, queue(records), { source: "here", minSamples: 5, now: 0 });

		expect(tiers).toEqual({
			fast: { sample: 4, verified: 4, known: false },
			strong: { sample: 3, verified: 0, known: false },
		});
	});

	it("fits through the engine's interface with the context it was made with", async () => {
		const subject = task({ profile: SMALL, route: route("fast") });
		const adapter = new QueueAdapter(context());
		const adapted = await adapter.adapt(subject, queue([...finished(10, 3, "fast", 0.2), subject]));
		expect(adapted.tier).toBe("strong");
	});
});
