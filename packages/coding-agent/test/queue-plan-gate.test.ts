/**
 * WHAT THE QUEUE REFUSES ON FREE (D-63), and what it must never refuse.
 *
 * Two of the four plan limits are the queue's: one repository's queue at a
 * time, and no unattended runs. Both are new refusals in a product that had
 * none, so these cases are as much about the shape of the sentence as about
 * the rule — a person meeting a limit for the first time has to be told which
 * queue is in the way and what includes the thing they wanted.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore, queueDirFor } from "@relay/supervisor";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getModelCatalogCachePath } from "../src/core/model-catalog-cache.js";
import {
	busyQueues,
	checkQueuePlan,
	PlanRefusal,
	secondRepositoryRefusal,
	unattendedRefusal,
} from "../src/core/queue/plan-gate.js";
import { PLAN_LIMITS } from "../src/core/relay-account/plan.js";
import { spendGateQueueRefusal, spendLedgerPath } from "../src/core/relay-account/spend.js";
import { cacheRelayPlan } from "./utilities.js";

const dirs: string[] = [];

function scratchHome(): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-plan-gate-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllGlobals();
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const repo = (owner: string, name: string) => ({ owner, name, path: `/tmp/${owner}/${name}` });

/** A queue with one task in the given state. */
async function seedQueue(
	home: string,
	owner: string,
	name: string,
	status: "queued" | "running" | "verified" | "parked",
): Promise<void> {
	const identity = repo(owner, name);
	const store = await QueueStore.init(queueDirFor(home, identity), {
		repo: { ...identity, github: `${owner}/${name}` },
		baseBranch: "main",
	});
	const { task } = await store.addTask({ title: `Work on ${name}`, brief: "…" });
	if (status !== "queued") {
		await store.update(task.id, (current) => {
			current.status = status;
		});
	}
}

describe("which repositories have work", () => {
	it("counts queued and running tasks, in every repository but this one", async () => {
		const home = scratchHome();
		await seedQueue(home, "acme", "api", "queued");
		await seedQueue(home, "acme", "web", "running");
		await seedQueue(home, "acme", "here", "queued");

		const busy = await busyQueues(home, repo("acme", "here"));

		expect(busy.map((queue) => queue.name)).toEqual(["acme/api", "acme/web"]);
		expect(busy[0]).toMatchObject({ queued: 1, running: 0 });
		expect(busy[1]).toMatchObject({ queued: 0, running: 1 });
	});

	it("IGNORES A QUEUE THAT IS FINISHED OR PARKED, so nobody has to delete anything to move on", async () => {
		/* The limit is on work in flight. A queue worked to the end, or parked
		   on a question somebody has not answered yet, is not work in flight —
		   and making people empty old queues to start in a new repository would
		   be a limit on housekeeping rather than on what the agent is doing. */
		const home = scratchHome();
		await seedQueue(home, "acme", "done", "verified");
		await seedQueue(home, "acme", "stuck", "parked");

		expect(await busyQueues(home, repo("acme", "here"))).toEqual([]);
	});

	it("is empty on a machine that has never used the queue", async () => {
		expect(await busyQueues(join(scratchHome(), "nothing-here"), repo("acme", "here"))).toEqual([]);
	});
});

describe("the second repository", () => {
	it("is refused on Free, naming the queue in the way and what to do about it", async () => {
		const home = scratchHome();
		await seedQueue(home, "acme", "api", "running");

		const refusal = secondRepositoryRefusal(PLAN_LIMITS.free, await busyQueues(home, repo("acme", "here")));

		expect(refusal).toContain("one repository's queue at a time");
		expect(refusal).toContain("acme/api (1 running)");
		expect(refusal).toContain("is part of Pro");
		expect(refusal).toContain("relay upgrade");
	});

	it("is not refused when this is the only repository with work", async () => {
		const home = scratchHome();
		await seedQueue(home, "acme", "done", "verified");

		expect(secondRepositoryRefusal(PLAN_LIMITS.free, await busyQueues(home, repo("acme", "here")))).toBeUndefined();
	});

	it("DOES NOT STOP A RUN FROM EMPTYING A QUEUE THAT ALREADY HAS WORK", async () => {
		/* The deadlock this avoids: two queues with tasks in them — a plan that
		   ended, or work added before this shipped — where each repository is
		   refused on the grounds of the other and neither can be emptied. So
		   `run` asks the narrower question: is another repository being worked
		   RIGHT NOW. Adding new work still asks the wider one. */
		const home = scratchHome();
		await seedQueue(home, "acme", "api", "queued");
		const busy = await busyQueues(home, repo("acme", "here"));

		expect(secondRepositoryRefusal(PLAN_LIMITS.free, busy, "run")).toBeUndefined();
		expect(secondRepositoryRefusal(PLAN_LIMITS.free, busy, "add")).toContain("has work in it");
	});

	it("refuses a run while another repository is being worked, and says how to stop it", async () => {
		const home = scratchHome();
		await seedQueue(home, "acme", "api", "running");

		const refusal = secondRepositoryRefusal(PLAN_LIMITS.free, await busyQueues(home, repo("acme", "here")), "run");

		expect(refusal).toContain("acme/api (1 running) is being worked now");
		expect(refusal).toContain("relay queue stop");
		expect(refusal).toContain("is part of Pro");
	});

	it("is never refused on a paid plan, whatever else is running", async () => {
		const home = scratchHome();
		await seedQueue(home, "acme", "api", "running");
		await seedQueue(home, "acme", "web", "queued");
		const busy = await busyQueues(home, repo("acme", "here"));

		for (const plan of ["pro", "team", "enterprise"] as const) {
			expect(secondRepositoryRefusal(PLAN_LIMITS[plan], busy), plan).toBeUndefined();
		}
	});
});

describe("unattended runs", () => {
	it("are refused on Free, and the refusal names the run that still works", () => {
		const refusal = unattendedRefusal(PLAN_LIMITS.free);

		expect(refusal).toContain("is part of Pro");
		/* The important half: Free is not "no overnight runs", it is "no runs
		   after the terminal closes". Somebody who leaves the terminal open gets
		   the same work done, and the sentence has to say so or it reads as a
		   bigger limit than it is. */
		expect(refusal).toContain("A run in an open terminal works on every plan");
		expect(refusal).toContain("--unattended");
	});

	it("are allowed on every paid plan", () => {
		for (const plan of ["pro", "team", "enterprise"] as const) {
			expect(unattendedRefusal(PLAN_LIMITS[plan]), plan).toBeUndefined();
			expect(unattendedRefusal(PLAN_LIMITS[plan], "cache", "remote"), plan).toBeUndefined();
		}
	});

	it("include every run started from relayevals.com, which has no flag to drop (D-64)", () => {
		/* Nobody is at the machine when a run is started from the web, so it is unattended whatever it was called.
		   The rule and the plan line are the same; the ending names what does work on that machine instead. */
		const refusal = unattendedRefusal(PLAN_LIMITS.free, "cache", "remote");

		expect(refusal).toContain("Runs started from relayevals.com are unattended");
		expect(refusal).toContain("is part of Pro");
		expect(refusal).toContain("in a terminal or in its panel, works on every plan while it stays open");
		expect(refusal).not.toContain("--unattended");
		// The terminal's sentence is unchanged.
		expect(unattendedRefusal(PLAN_LIMITS.free, "cache", "terminal")).toBe(
			unattendedRefusal(PLAN_LIMITS.free, "cache"),
		);
	});
});

describe("the one gate", () => {
	it("asks the machine's plan, and refuses with the same sentences whichever door asked", async () => {
		/* `relay queue`, the panel and relayevals.com's commands all ask
		   checkQueuePlan. A refusal is a PlanRefusal so the panel can answer it
		   as a plan limit; its message is exactly the sentence above. */
		const agentDir = scratchHome();
		const home = join(agentDir, "supervisor");
		await seedQueue(home, "acme", "api", "queued");
		const work = { agentDir, home, repo: repo("acme", "here") };
		cacheRelayPlan(agentDir, "free");

		const secondRepository = secondRepositoryRefusal(PLAN_LIMITS.free, await busyQueues(home, repo("acme", "here")));
		expect(secondRepository).toContain("acme/api (1 queued) has work in it");
		const refused = checkQueuePlan({ ...work, what: "add" });
		await expect(refused).rejects.toBeInstanceOf(PlanRefusal);
		await expect(refused).rejects.toMatchObject({ message: secondRepository });
		// Queued work elsewhere does not stop a run; only a repository being worked does.
		expect((await checkQueuePlan({ ...work, what: "run" })).plan.plan).toBe("free");
		await expect(checkQueuePlan({ ...work, what: "run", unattended: true })).rejects.toMatchObject({
			message: unattendedRefusal(PLAN_LIMITS.free),
		});

		cacheRelayPlan(agentDir, "pro");
		expect((await checkQueuePlan({ ...work, what: "add" })).plan.plan).toBe("pro");
		expect((await checkQueuePlan({ ...work, what: "run", unattended: true })).plan.plan).toBe("pro");
	});
});

describe("a signed-in machine that could not reach Relay", () => {
	/* Three days without an answer and the machine runs as Free (D-63). The
	   account behind it may be paying, so the refusals keep the limit and stop
	   telling that person to buy what they have: they say Relay could not be
	   reached, and how to ask again. */
	it("says so when refusing a second repository, and never sends anybody to upgrade", async () => {
		const home = scratchHome();
		await seedQueue(home, "acme", "api", "running");
		const busy = await busyQueues(home, repo("acme", "here"));

		for (const what of ["add", "run"] as const) {
			const refusal = secondRepositoryRefusal(PLAN_LIMITS.free, busy, what, "offline");
			expect(refusal, what).toContain("acme/api (1 running)");
			expect(refusal, what).toContain("could not reach Relay");
			expect(refusal, what).toContain("relay plan --refresh");
			expect(refusal, what).not.toContain("is part of Pro");
			expect(refusal, what).not.toContain("relay upgrade");
		}
	});

	it("says so when refusing an unattended run, and still names the run that works", () => {
		const refusal = unattendedRefusal(PLAN_LIMITS.free, "offline");

		expect(refusal).toContain("could not reach Relay");
		expect(refusal).toContain("relay plan --refresh");
		expect(refusal).toContain("A run in an open terminal works on every plan");
		expect(refusal).not.toContain("relay upgrade");

		const remote = unattendedRefusal(PLAN_LIMITS.free, "offline", "remote");
		expect(remote).toContain("Runs started from relayevals.com are unattended");
		expect(remote).toContain("could not reach Relay");
		expect(remote).toContain("relay plan --refresh");
		expect(remote).not.toContain("relay upgrade");
	});

	it("reads as a plan limit for every other kind of Free", async () => {
		/* Signed out, or an answer from the server that says Free: that IS the
		   plan, and `relay upgrade` is the right thing to offer. */
		const home = scratchHome();
		await seedQueue(home, "acme", "api", "queued");
		const busy = await busyQueues(home, repo("acme", "here"));

		for (const freshness of ["server", "cache", "grace", "signed-out"] as const) {
			expect(secondRepositoryRefusal(PLAN_LIMITS.free, busy, "add", freshness), freshness).toContain(
				"relay upgrade",
			);
			expect(unattendedRefusal(PLAN_LIMITS.free, freshness), freshness).toContain("relay upgrade");
		}
	});

	it("says so through the one gate, whichever door asked", async () => {
		/* checkQueuePlan passes the plan's freshness on, so the panel and
		   relayevals.com's commands say "could not reach Relay" too. The last
		   answer is four days old and the server does not answer: offline. */
		const agentDir = scratchHome();
		const home = join(agentDir, "supervisor");
		await seedQueue(home, "acme", "api", "queued");
		cacheRelayPlan(agentDir, "pro");
		const cachePath = join(agentDir, "plan.json");
		const cache = JSON.parse(readFileSync(cachePath, "utf8")) as { fetchedAt: string };
		cache.fetchedAt = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
		writeFileSync(cachePath, JSON.stringify(cache));
		vi.stubGlobal(
			"fetch",
			vi.fn(async (): Promise<Response> => {
				throw new TypeError("fetch failed");
			}),
		);

		const refused = checkQueuePlan({ agentDir, home, repo: repo("acme", "here"), what: "add" });

		await expect(refused).rejects.toBeInstanceOf(PlanRefusal);
		await expect(refused).rejects.toThrow("could not reach Relay");
		await expect(
			checkQueuePlan({ agentDir, home, repo: repo("acme", "here"), what: "run", unattended: true }),
		).rejects.toThrow("could not reach Relay");
		await expect(
			checkQueuePlan({ agentDir, home, repo: repo("acme", "here"), what: "run", unattended: true, door: "remote" }),
		).rejects.toMatchObject({ message: unattendedRefusal(PLAN_LIMITS.free, "offline", "remote") });
	});
});

describe("sign in after $20 of work (D-71)", () => {
	function gatedAgentDir(totalUsd = 25): string {
		const agentDir = scratchHome();
		const since = new Date(Date.now() - 86_400_000).toISOString();
		writeFileSync(
			spendLedgerPath(agentDir),
			JSON.stringify({ v: 1, totalUsd, countedSince: since, backfilledAt: since }),
		);
		return agentDir;
	}

	it("refuses a new run at every door, never new work, and says the queue is waiting", async () => {
		const agentDir = gatedAgentDir();
		const work = { agentDir, home: scratchHome(), repo: repo("acme", "here") };

		for (const door of ["terminal", "panel", "remote"] as const) {
			for (const unattended of [false, true]) {
				const refused = checkQueuePlan({ ...work, what: "run", unattended, door });
				await expect(refused).rejects.toBeInstanceOf(PlanRefusal);
				await expect(refused).rejects.toMatchObject({ message: spendGateQueueRefusal() });
			}
		}
		expect((await checkQueuePlan({ ...work, what: "add" })).plan.plan).toBe("free");
	});

	it("lets the run go while relayevals.com does not answer, below $20, and once signed in", async () => {
		const offline = gatedAgentDir();
		mkdirSync(join(offline, "catalog"), { recursive: true });
		writeFileSync(
			getModelCatalogCachePath(offline),
			JSON.stringify({ version: 1, url: "https://x.test", checkedAt: Date.now() - 60_000, fetchedAt: 0 }),
		);
		const under = gatedAgentDir(19.99);
		const signedIn = gatedAgentDir();
		cacheRelayPlan(signedIn, "pro");
		for (const agentDir of [offline, under, signedIn]) {
			await expect(
				checkQueuePlan({ agentDir, home: scratchHome(), repo: repo("acme", "here"), what: "run" }),
			).resolves.toBeDefined();
		}
	});
});
