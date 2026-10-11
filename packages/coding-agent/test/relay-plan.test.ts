/**
 * WHICH PLAN THIS MACHINE IS ON (D-63), and what it does when it cannot ask.
 *
 * The four plans are the first thing in this product that decides what the
 * agent will do for somebody on the strength of an HTTP answer. So the cases
 * that matter most here are the ones where the answer does not arrive: an
 * outage, a flight, a server returning nonsense. None of them may cost a person
 * a plan they are paying for, and none of them may stop the agent working.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planLines } from "../src/cli/plan-command.js";
import {
	cachedPlan,
	describePlan,
	FREE_PLAN,
	fetchPlan,
	PLAN_GRACE_MS,
	PLAN_LIMITS,
	PLAN_TTL_MS,
	parsePlan,
	planCachePath,
	planToWire,
	type RelayPlan,
	readPlanCache,
	refusalLine,
	relayPlan,
	UNREACHABLE_LINE,
	upgradeLine,
	writePlanCache,
} from "../src/core/relay-account/plan.js";
import { signOutOfRelay } from "../src/core/relay-account/sign-out.js";
import { saveRelayAccount } from "../src/core/relay-account/store.js";

const dirs: string[] = [];

function scratchAgentDir(signedIn = true): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-plan-"));
	dirs.push(dir);
	if (signedIn) {
		saveRelayAccount(
			{
				server: "https://relayevals.com",
				producerId: `producer:${"a".repeat(64)}`,
				token: "tok_live_abc",
				githubLogin: "dana",
				linkedAt: "2026-09-01T00:00:00.000Z",
			},
			join(dir, "relay-account", "account.json"),
		);
	}
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

/** What the server sends for a team, in the server's own field names. */
const TEAM_ANSWER = {
	plan: "team",
	source: "team",
	team: { slug: "acme", name: "Acme" },
	trial_ends_at: null,
	renews_at: "2026-10-01T00:00:00.000Z",
	limits: { queue_repositories: null, unattended: true, router: true, sandbox_checks: true, runners: true },
	sandbox: {
		period_start: "2026-09-01T00:00:00.000Z",
		used_minutes: 41,
		allowance_minutes: 3000,
		pack_minutes: 0,
		overage_cap_minutes: 500,
		available_minutes: 2959,
	},
};

function answering(body: unknown, status = 200): typeof globalThis.fetch {
	return (async () =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		})) as unknown as typeof globalThis.fetch;
}

const failing: typeof globalThis.fetch = (async () => {
	throw new TypeError("fetch failed");
}) as unknown as typeof globalThis.fetch;

describe("reading the server's answer", () => {
	it("takes the plan, the team and the month's minutes", () => {
		const plan = parsePlan(TEAM_ANSWER);

		expect(plan?.plan).toBe("team");
		expect(plan?.source).toBe("team");
		expect(plan?.team).toEqual({ slug: "acme", name: "Acme" });
		expect(plan?.limits).toEqual(PLAN_LIMITS.team);
		expect(plan?.sandbox?.availableMinutes).toBe(2959);
	});

	it("reads the team's seats, and an answer without them exactly as before", () => {
		/* `seats` came after the plans shipped. An older server never sends it,
		   and that answer must read as it always did: the same plan, the same
		   limits, and no seat count rather than a made-up one. */
		expect(parsePlan({ ...TEAM_ANSWER, seats: 7 })?.seats).toBe(7);
		expect(parsePlan({ ...TEAM_ANSWER, seats: null })?.seats).toBeNull();

		const older = parsePlan(TEAM_ANSWER);
		const newer = parsePlan({ ...TEAM_ANSWER, seats: 7 });
		expect(older?.seats).toBeNull();
		expect({ ...older, seats: 7 }).toEqual(newer);

		// Anything that is not a count is no count, and never a reason to refuse the answer.
		for (const nonsense of ["7", -1, Number.NaN, {}, true]) {
			const plan = parsePlan({ ...TEAM_ANSWER, seats: nonsense });
			expect(plan?.plan, String(nonsense)).toBe("team");
			expect(plan?.seats, String(nonsense)).toBeNull();
		}
	});

	it("TURNS RUNNERS ON ONLY WHEN THE SERVER SAYS SO: absent is false on every plan, and an old plan.json never unlocks them (D-69)", () => {
		/* Runners decide where a team's checks run, so a field an older server
		   never sent, or a plan.json an older relay wrote, reads as Free's answer
		   whatever plan it names, unlike the other limits. */
		const older = { queue_repositories: null, unattended: true, router: true, sandbox_checks: true };
		expect(parsePlan(TEAM_ANSWER)?.limits.runners).toBe(true);
		expect(parsePlan({ ...TEAM_ANSWER, limits: older })?.limits.runners).toBe(false);
		expect(parsePlan({ ...TEAM_ANSWER, plan: "enterprise", limits: older })?.limits.runners).toBe(false);
		for (const nonsense of ["true", 1, null, {}]) {
			expect(parsePlan({ ...TEAM_ANSWER, limits: { ...older, runners: nonsense } })?.limits.runners).toBe(false);
		}
		expect(PLAN_LIMITS.team.runners).toBe(true);
		expect(PLAN_LIMITS.enterprise.runners).toBe(true);
		expect(PLAN_LIMITS.pro.runners).toBe(false);
		expect(PLAN_LIMITS.free.runners).toBe(false);

		const agentDir = scratchAgentDir();
		writeFileSync(
			planCachePath(agentDir),
			JSON.stringify({
				server: "https://relayevals.com",
				producerId: `producer:${"a".repeat(64)}`,
				fetchedAt: new Date().toISOString(),
				plan: { ...TEAM_ANSWER, limits: older },
			}),
		);
		expect(readPlanCache(planCachePath(agentDir))?.plan.plan).toBe("team");
		expect(cachedPlan(agentDir).plan.limits.runners).toBe(false);
	});

	it("refuses an answer it does not recognise, rather than inventing limits for it", () => {
		/* An unknown plan name is a server this build does not understand. The
		   caller then keeps its cache, or runs as Free — both of which are
		   states the product already has, unlike "some plan, limits unknown". */
		for (const nonsense of [undefined, null, 42, "pro", {}, { plan: "platinum" }, { plan: null }]) {
			expect(parsePlan(nonsense), JSON.stringify(nonsense)).toBeUndefined();
		}
	});

	it("falls back to the NAMED plan's limits when a field is missing, never to Free's", () => {
		/* The failure this prevents: a field lost in a bad deploy, or an older
		   server that never sends one, turning a paying machine into a Free one.
		   The plan name is the thing the server is surest about, so what it
		   names decides what a missing field means. */
		const plan = parsePlan({ ...TEAM_ANSWER, limits: { router: false } });

		expect(plan?.limits).toEqual({
			queueRepositories: null,
			unattended: true,
			// The one field the server DID send is obeyed, even downwards.
			router: false,
			sandboxChecks: true,
			// The exception: only a server that says so turns runners on (D-69).
			runners: false,
		});
	});

	it("reads Free's one repository, and never a zero or a negative one", () => {
		expect(
			parsePlan({ ...TEAM_ANSWER, plan: "free", limits: { queue_repositories: 1 } })?.limits.queueRepositories,
		).toBe(1);
		expect(
			parsePlan({ ...TEAM_ANSWER, plan: "free", limits: { queue_repositories: 0 } })?.limits.queueRepositories,
		).toBe(1);
		expect(
			parsePlan({ ...TEAM_ANSWER, plan: "free", limits: { queue_repositories: -3 } })?.limits.queueRepositories,
		).toBe(1);
		expect(parsePlan({ ...TEAM_ANSWER, limits: {} })?.limits.queueRepositories).toBeNull();
	});
});

describe("the cache's shape", () => {
	it("writes every field of a plan in a form parsePlan gives back unchanged", () => {
		/* Typed as RelayPlan, so a field added to the plan must be added here —
		   and then this fails until planToWire writes it too. */
		const every: RelayPlan = {
			plan: "team",
			source: "team",
			team: { slug: "acme", name: "Acme" },
			trialEndsAt: "2026-10-02T00:00:00.000Z",
			renewsAt: "2026-11-01T00:00:00.000Z",
			seats: 6,
			limits: { queueRepositories: 4, unattended: false, router: true, sandboxChecks: false, runners: true },
			sandbox: {
				periodStart: "2026-09-01T00:00:00.000Z",
				usedMinutes: 7,
				allowanceMinutes: 3000,
				packMinutes: 500,
				overageCapMinutes: 250,
				availableMinutes: 3493,
			},
		};

		expect(parsePlan(planToWire(every))).toEqual(every);
		expect(parsePlan(planToWire(FREE_PLAN))).toEqual(FREE_PLAN);
	});
});

describe("asking the server", () => {
	it("sends the account's token and nothing else", async () => {
		let seen: { url: string; init: RequestInit } | undefined;
		const spy = (async (url: string, init: RequestInit) => {
			seen = { url, init };
			return new Response(JSON.stringify(TEAM_ANSWER), { status: 200 });
		}) as unknown as typeof globalThis.fetch;

		const answer = await fetchPlan({ fetch: spy }, { server: "https://relayevals.com/", token: "tok_live_abc" });

		expect(answer).toMatchObject({ kind: "plan" });
		expect(seen?.url).toBe("https://relayevals.com/api/plan");
		expect(seen?.init.method).toBe("GET");
		expect(seen?.init.body).toBeUndefined();
		expect((seen?.init.headers as Record<string, string>)["authorization"]).toBe("Bearer tok_live_abc");
	});

	it("reads a 401 as signed out, and anything else as unreachable", async () => {
		expect(
			await fetchPlan({ fetch: answering({ error: "invalid_token" }, 401) }, { server: "https://x", token: "t" }),
		).toEqual({ kind: "signed_out" });
		expect(
			(await fetchPlan({ fetch: answering({ error: "unavailable" }, 503) }, { server: "https://x", token: "t" }))
				.kind,
		).toBe("unreachable");
		expect((await fetchPlan({ fetch: failing }, { server: "https://x", token: "t" })).kind).toBe("unreachable");
		// A 200 that is not a plan is not a plan.
		expect(
			(await fetchPlan({ fetch: answering({ hello: "there" }) }, { server: "https://x", token: "t" })).kind,
		).toBe("unreachable");
	});
});

describe("the plan this machine is on", () => {
	it("is Free, with no request at all, when nobody is signed in", async () => {
		const agentDir = scratchAgentDir(false);
		let asked = 0;
		const counted = (async () => {
			asked += 1;
			return new Response("{}", { status: 200 });
		}) as unknown as typeof globalThis.fetch;

		const state = await relayPlan({ agentDir, ports: { fetch: counted } });

		expect(state).toEqual({ plan: FREE_PLAN, freshness: "signed-out" });
		expect(asked).toBe(0);
	});

	it("asks once, then answers from the cache for an hour", async () => {
		const agentDir = scratchAgentDir();
		let asked = 0;
		const counted = (async () => {
			asked += 1;
			return new Response(JSON.stringify(TEAM_ANSWER), { status: 200 });
		}) as unknown as typeof globalThis.fetch;

		const first = await relayPlan({ agentDir, ports: { fetch: counted } });
		const second = await relayPlan({ agentDir, ports: { fetch: counted } });

		expect(first.freshness).toBe("server");
		expect(second.freshness).toBe("cache");
		expect(second.plan.plan).toBe("team");
		expect(asked).toBe(1);
		// And --refresh asks anyway.
		expect((await relayPlan({ agentDir, ports: { fetch: counted }, refresh: true })).freshness).toBe("server");
		expect(asked).toBe(2);
	});

	it("answers from the cache with everything the server said, not only the plan's name", async () => {
		/* The cache is read back through parsePlan, like any answer. Written in
		   the agent's own field names it came back with no trial or renewal
		   date, no sandbox minutes, and the plan table's limits in place of the
		   server's — so `relay plan` read "free trial until" and 0 minutes for
		   the hour after every fresh answer. */
		const agentDir = scratchAgentDir();
		const trial = {
			...TEAM_ANSWER,
			plan: "pro",
			source: "trial",
			team: null,
			trial_ends_at: "2026-10-02T00:00:00.000Z",
			renews_at: null,
			limits: { queue_repositories: 3, unattended: true, router: false, sandbox_checks: true },
		};
		const fresh = await relayPlan({ agentDir, ports: { fetch: answering(trial) } });

		const cached = await relayPlan({ agentDir, ports: { fetch: failing } });

		expect(cached.freshness).toBe("cache");
		expect(cached.plan).toEqual(fresh.plan);
		expect(cached.plan).toEqual(parsePlan(trial));
		expect(cached.plan.sandbox?.availableMinutes).toBe(2959);
		// The limits the server set, not the plan table's.
		expect(cached.plan.limits).toEqual({
			queueRepositories: 3,
			unattended: true,
			router: false,
			sandboxChecks: true,
			runners: false,
		});
		expect(describePlan(cached)).toBe("Pro, free trial until 2026-10-02");
		// A session reads the same file.
		expect(cachedPlan(agentDir).plan).toEqual(fresh.plan);
	});

	it("KEEPS A PAID PLAN FOR THREE DAYS when the server cannot be reached", async () => {
		/* The case this whole module is shaped around. A team on a flight, or an
		   outage at our end, must not turn a paid machine into a Free one — and
		   must not stop it working either. */
		const agentDir = scratchAgentDir();
		await relayPlan({ agentDir, ports: { fetch: answering(TEAM_ANSWER) } });

		const now = Date.now() + PLAN_GRACE_MS - 60_000;
		const kept = await relayPlan({ agentDir, ports: { fetch: failing, now: () => now } });

		expect(kept.plan.plan).toBe("team");
		expect(kept.freshness).toBe("grace");
		expect(kept.note).toContain("could not be reached");
	});

	it("falls back to Free once the last answer is three days old", async () => {
		const agentDir = scratchAgentDir();
		await relayPlan({ agentDir, ports: { fetch: answering(TEAM_ANSWER) } });

		const now = Date.now() + PLAN_GRACE_MS + 60_000;
		const lapsed = await relayPlan({ agentDir, ports: { fetch: failing, now: () => now } });

		expect(lapsed.plan).toEqual(FREE_PLAN);
		expect(lapsed.freshness).toBe("offline");
	});

	it("forgets the plan when the token is refused, rather than running an hour on it", async () => {
		const agentDir = scratchAgentDir();
		await relayPlan({ agentDir, ports: { fetch: answering(TEAM_ANSWER) } });
		expect(readPlanCache(planCachePath(agentDir))).toBeDefined();

		const state = await relayPlan({ agentDir, ports: { fetch: answering({}, 401) }, refresh: true });

		expect(state.plan).toEqual(FREE_PLAN);
		expect(state.freshness).toBe("signed-out");
		expect(readPlanCache(planCachePath(agentDir))).toBeUndefined();
	});

	it("never reads another account's answer", async () => {
		/* Sign in as somebody else and the cached plan is not yours. The file is
		   deleted on sign-out as well; this is the belt for that brace, and it
		   covers the case where account.json is replaced in place. */
		const agentDir = scratchAgentDir();
		writePlanCache(
			{
				server: "https://relayevals.com",
				producerId: `producer:${"b".repeat(64)}`,
				fetchedAt: new Date().toISOString(),
				plan: parsePlan(TEAM_ANSWER)!,
			},
			planCachePath(agentDir),
		);

		expect(cachedPlan(agentDir).plan).toEqual(FREE_PLAN);
	});

	it("is deleted when the machine signs out", async () => {
		const agentDir = scratchAgentDir();
		await relayPlan({ agentDir, ports: { fetch: answering(TEAM_ANSWER) } });

		expect(signOutOfRelay(join(agentDir, "relay-account", "account.json"))).toEqual({ kind: "signed-out" });

		expect(readPlanCache(planCachePath(agentDir))).toBeUndefined();
		expect(cachedPlan(agentDir)).toEqual({ plan: FREE_PLAN, freshness: "signed-out" });
	});

	it("survives a cache file somebody or something corrupted", async () => {
		const agentDir = scratchAgentDir();
		writeFileSync(planCachePath(agentDir), "{not json");

		expect(cachedPlan(agentDir).plan).toEqual(FREE_PLAN);
		const asked = await relayPlan({ agentDir, ports: { fetch: answering(TEAM_ANSWER) } });
		expect(asked.plan.plan).toBe("team");
		expect(JSON.parse(readFileSync(planCachePath(agentDir), "utf8")).plan.plan).toBe("team");
	});
});

describe("what `relay plan` prints", () => {
	it("gives a team's plan its seats, and nobody else a seat line", () => {
		const team = planLines({ plan: parsePlan({ ...TEAM_ANSWER, seats: 7 })!, freshness: "server" });
		expect(team).toContain("Seats: 7, paid for by Acme");

		const older = planLines({ plan: parsePlan(TEAM_ANSWER)!, freshness: "server" });
		const personal = planLines({
			plan: parsePlan({ ...TEAM_ANSWER, plan: "pro", source: "personal", team: null, seats: null })!,
			freshness: "server",
		});
		for (const lines of [older, personal, planLines({ plan: FREE_PLAN, freshness: "signed-out" })]) {
			expect(lines.some((line) => line.startsWith("Seats:"))).toBe(false);
		}
	});

	it("keeps the seats through the hour's cache", async () => {
		const agentDir = scratchAgentDir();
		await relayPlan({ agentDir, ports: { fetch: answering({ ...TEAM_ANSWER, seats: 7 }) } });

		const cached = await relayPlan({ agentDir, ports: { fetch: failing } });
		expect(cached.freshness).toBe("cache");
		expect(cached.plan.seats).toBe(7);
	});
});

describe("the plan a session reads", () => {
	it("never asks the network, and reads the same answer the CLI cached", async () => {
		const agentDir = scratchAgentDir();
		await relayPlan({ agentDir, ports: { fetch: answering(TEAM_ANSWER) } });

		const state = cachedPlan(agentDir);

		expect(state.plan.limits.router).toBe(true);
		expect(state.freshness).toBe("cache");
		// An hour later it is still usable, and says it is being kept rather than fresh.
		expect(cachedPlan(agentDir, Date.now() + PLAN_TTL_MS + 60_000).freshness).toBe("grace");
	});
});

describe("what a refusal says", () => {
	it("names the plan and the command that starts it", () => {
		const line = upgradeLine("Unattended runs");

		expect(line).toContain("Unattended runs is part of Pro");
		expect(line).toContain("relay upgrade");
		expect(line).toContain("relay plan");
	});

	it("says Relay could not be reached when that is why the machine is on Free", async () => {
		/* What `relayPlan` answers after three days of silence, on a machine
		   that is signed in: "offline". The refusal is then about the network,
		   not the account. */
		const agentDir = scratchAgentDir();
		await relayPlan({ agentDir, ports: { fetch: answering(TEAM_ANSWER) } });
		const now = Date.now() + PLAN_GRACE_MS + 60_000;
		const state = await relayPlan({ agentDir, ports: { fetch: failing, now: () => now } });
		expect(state.freshness).toBe("offline");

		const line = refusalLine("Unattended runs", state.freshness);
		expect(line).toBe(UNREACHABLE_LINE);
		expect(line).toContain("could not reach Relay");
		expect(line).toContain("relay plan --refresh");
		expect(line).not.toContain("relay upgrade");
		expect(refusalLine("Unattended runs", "server")).toBe(upgradeLine("Unattended runs"));
	});
});
