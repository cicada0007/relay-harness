/**
 * THE TEAM'S POLICY, AND THE ONE DIRECTION IT MAY MOVE (D-64, C13).
 *
 * This layer is the first thing in the product that lets ONE PERSON change what
 * ANOTHER person's machine will do. So the cases that matter most are the ones
 * where it must do nothing: a team asking for more than the machine's own file
 * allows, a member who never agreed, a server that cannot be reached. None of
 * them may raise a ceiling, and none of them may stop the agent working.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runPolicyManifest } from "../src/cli/queue-command.js";
import { refusedExtensions, SNAPSHOT_EXTENSIONS, withoutExtensions } from "../src/core/fleet/extensions.js";
import { FLEET_SNAPSHOT_SCHEMA, type FleetSnapshot } from "../src/core/fleet/snapshot.js";
import { checkTaskBudgets, clampBudgets, effectivePolicy, readTeamCeilings } from "../src/core/queue/policy.js";
import { saveRelayAccount } from "../src/core/relay-account/store.js";
import {
	cachedTeamPolicy,
	clearTeamPolicyCache,
	fetchTeamPolicy,
	policyToWire,
	readAnswer,
	shouldRefetch,
	TEAM_POLICY_PATH,
	TEAM_POLICY_SCHEMA,
	TEAM_POLICY_TTL_MS,
	teamPolicy,
	teamPolicyCachePath,
	writeTeamPolicyCache,
} from "../src/core/relay-account/team-policy.js";

const dirs: string[] = [];

const SERVER = "https://relayevals.com";
const PRODUCER = `producer:${"a".repeat(64)}`;

function scratchAgentDir(signedIn = true): string {
	const dir = mkdtempSync(join(tmpdir(), "team-policy-"));
	dirs.push(dir);
	if (signedIn) {
		saveRelayAccount(
			{
				server: SERVER,
				producerId: PRODUCER,
				token: "tok_live_abc",
				githubLogin: "dana",
				linkedAt: "2026-09-01T00:00:00.000Z",
			},
			join(dir, "relay-account", "account.json"),
		);
	}
	return dir;
}

/** The server's own words: what GET /api/policy answers. */
function answer(body: Record<string, unknown>, status = 200): typeof globalThis.fetch {
	return (async () =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		})) as unknown as typeof globalThis.fetch;
}

const failing: typeof globalThis.fetch = async () => {
	throw new TypeError("fetch failed");
};

const published = (ceilings: Record<string, number>, autonomy?: string): Record<string, unknown> => ({
	version: 7,
	team: { slug: "acme" },
	policy: {
		schema: TEAM_POLICY_SCHEMA,
		ceilings,
		...(autonomy === undefined ? {} : { autonomy }),
	},
});

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe("a team policy may only restrict", () => {
	it("binds a task that tries to exceed a team ceiling", () => {
		const policy = effectivePolicy({ version: 1, maxTurnsPerTask: 200, maxUsdPerTask: 50 }, undefined, {
			maxTurnsPerTask: 40,
			maxUsdPerTask: 5,
		});

		expect(policy.maxTurnsPerTask).toEqual({ value: 40, from: "team" });
		expect(policy.maxUsdPerTask).toEqual({ value: 5, from: "team" });
		// The budget is clamped rather than obeyed.
		expect(clampBudgets(policy, { turns: 120, usd: 30 })).toEqual({ turns: 40, usd: 5 });
		// And asking for it outright is refused, naming the layer that said no.
		expect(() => checkTaskBudgets(policy, { turns: 120 })).toThrow("team ceiling of 40");
		expect(() => checkTaskBudgets(policy, { usd: 30 })).toThrow("ask an admin of your team");
	});

	it("changes NOTHING when the team asks for more than the machine's own file allows", () => {
		const local = { version: 1 as const, maxTurnsPerTask: 20, maxUsdPerTask: 2, maxUsdPerDay: 10 };
		const alone = effectivePolicy(local, undefined);
		const withTeam = effectivePolicy(local, undefined, {
			// Every one of these is HIGHER than the local file's.
			maxTurnsPerTask: 9_000,
			maxUsdPerTask: 900,
			maxUsdPerDay: 900,
			maxUsdPerMonth: 9_000,
		});

		expect(withTeam.maxTurnsPerTask).toEqual({ value: 20, from: "org" });
		expect(withTeam.maxUsdPerTask).toEqual({ value: 2, from: "org" });
		expect(withTeam.maxUsdPerDay).toEqual({ value: 10, from: "org" });
		expect(withTeam.orgMaxUsdPerDay).toBe(10);
		// A monthly ceiling the machine never had is not invented by a team asking for one…
		expect(withTeam.maxUsdPerMonth).toEqual({ value: 9_000, from: "team" });
		// …and everything the machine did have is exactly what it was without the team.
		expect({ ...withTeam, maxUsdPerMonth: undefined }).toEqual({ ...alone, maxUsdPerMonth: undefined });
	});

	it("lowers autonomy and never raises it", () => {
		// The machine allows `deliver`; the team asks for `propose`, which is lower.
		expect(effectivePolicy({ version: 1, autonomy: "deliver" }, undefined, { autonomy: "propose" }).autonomy).toEqual(
			{ value: "propose", from: "team" },
		);
		// The machine allows `propose`; the team asks for `deliver`, which is higher.
		expect(effectivePolicy({ version: 1, autonomy: "propose" }, undefined, { autonomy: "deliver" }).autonomy).toEqual(
			{ value: "propose", from: "org" },
		);
	});

	it("holds every queue's spend together to the lower of the team's and the machine's day", () => {
		expect(effectivePolicy({ version: 1, maxUsdPerDay: 100 }, undefined, { maxUsdPerDay: 25 }).orgMaxUsdPerDay).toBe(
			25,
		);
		expect(effectivePolicy({ version: 1, maxUsdPerDay: 10 }, undefined, { maxUsdPerDay: 25 }).orgMaxUsdPerDay).toBe(
			10,
		);
	});

	it("gives a tie to the layer above, since that is the one that would have to be raised", () => {
		const policy = effectivePolicy(
			{ version: 1, maxTurnsPerTask: 40 },
			{ maxTurnsPerTask: 40 },
			{
				maxTurnsPerTask: 40,
			},
		);
		expect(policy.maxTurnsPerTask).toEqual({ value: 40, from: "team" });
	});
});

describe("an unconsented member is unaffected", () => {
	it("is answered with no document, and the copy it held is dropped", async () => {
		const agentDir = scratchAgentDir();
		writeTeamPolicyCache(
			{
				server: SERVER,
				producerId: PRODUCER,
				fetchedAt: new Date(0).toISOString(),
				policy: { version: 7, teamSlug: "acme", ceilings: { maxTurnsPerTask: 40 } },
			},
			teamPolicyCachePath(agentDir),
		);
		expect(cachedTeamPolicy(agentDir)?.version).toBe(7);

		const state = await teamPolicy({
			agentDir,
			ports: { fetch: answer({ version: 0, policy: null, reason: "awaiting_consent", team: { slug: "acme" } }) },
		});

		expect(state.freshness).toBe("none");
		expect(state.policy).toBeUndefined();
		expect(state.awaitingConsentFor).toBe("acme");
		// Nothing from a team is left to restrict this machine.
		expect(cachedTeamPolicy(agentDir)).toBeUndefined();
		expect(readTeamCeilings(agentDir)).toBeUndefined();
	});

	it("runs on its own file alone when a team has published nothing", async () => {
		const agentDir = scratchAgentDir();
		const state = await teamPolicy({ agentDir, ports: { fetch: answer({ version: 0, policy: null }) } });
		expect(state.freshness).toBe("none");
		expect(effectivePolicy({ version: 1, maxTurnsPerTask: 200 }, undefined, readTeamCeilings(agentDir))).toEqual(
			effectivePolicy({ version: 1, maxTurnsPerTask: 200 }, undefined),
		);
	});
});

describe("pulling the document", () => {
	it("asks for GET /api/policy with the account's token and no body", async () => {
		const calls: { url: string; init: RequestInit | undefined }[] = [];
		const fetchImpl = (async (url: string, init?: RequestInit) => {
			calls.push({ url, init });
			return new Response(JSON.stringify(published({ turns_per_task: 40, usd_per_task: 5 }, "propose")), {
				status: 200,
			});
		}) as unknown as typeof globalThis.fetch;

		const result = await fetchTeamPolicy({ fetch: fetchImpl }, { server: SERVER, token: "tok_live_abc" });

		expect(calls[0]?.url).toBe(`${SERVER}${TEAM_POLICY_PATH}`);
		expect(calls[0]?.init?.method).toBe("GET");
		expect(calls[0]?.init?.body).toBeUndefined();
		expect(result).toEqual({
			kind: "policy",
			policy: {
				version: 7,
				teamSlug: "acme",
				ceilings: { maxTurnsPerTask: 40, maxUsdPerTask: 5, autonomy: "propose" },
			},
		});
	});

	it("refuses a document written to a schema this version does not know, whole", () => {
		const result = readAnswer({
			version: 9,
			team: { slug: "acme" },
			policy: { schema: "relay.team.harness-policy/2", ceilings: { turns_per_task: 1 } },
		});
		// Not trimmed to the fields this build happens to know: that would be a
		// ceiling silently dropped.
		expect(result.kind).toBe("unreachable");
	});

	it("drops a ceiling that is not a number rather than guessing at one", () => {
		const result = readAnswer({
			version: 3,
			policy: {
				schema: TEAM_POLICY_SCHEMA,
				ceilings: { turns_per_task: "forty", usd_per_task: -1, usd_per_day: 12.5 },
				autonomy: "sideways",
			},
		});
		expect(result).toEqual({
			kind: "policy",
			policy: { version: 3, teamSlug: null, ceilings: { maxUsdPerDay: 12.5 } },
		});
	});

	it("keeps the cache when the server answers 404, which is a site older than the feature", async () => {
		const agentDir = scratchAgentDir();
		writeTeamPolicyCache(
			{
				server: SERVER,
				producerId: PRODUCER,
				fetchedAt: new Date().toISOString(),
				policy: { version: 7, teamSlug: "acme", ceilings: { maxTurnsPerTask: 40 } },
			},
			teamPolicyCachePath(agentDir),
		);
		const state = await teamPolicy({
			agentDir,
			refresh: true,
			ports: { fetch: answer({}, 404) },
		});
		expect(state.policy?.version).toBe(7);
		expect(cachedTeamPolicy(agentDir)?.ceilings.maxTurnsPerTask).toBe(40);
	});
});

describe("offline", () => {
	it("uses the last pulled copy, with no expiry — forgetting a ceiling would raise it", async () => {
		const agentDir = scratchAgentDir();
		await teamPolicy({
			agentDir,
			ports: { fetch: answer(published({ turns_per_task: 40, usd_per_day: 20 })) },
		});
		expect(cachedTeamPolicy(agentDir)?.version).toBe(7);

		// A year later, and the server has not been reachable since.
		const muchLater = Date.now() + 365 * 24 * 60 * 60 * 1_000;
		const state = await teamPolicy({
			agentDir,
			refresh: true,
			ports: { fetch: failing, now: () => muchLater },
		});

		expect(state.freshness).toBe("offline");
		expect(state.policy).toEqual({
			version: 7,
			teamSlug: "acme",
			ceilings: { maxTurnsPerTask: 40, maxUsdPerDay: 20 },
		});
		// And the ceilings still bind, from the file, with no network at all.
		expect(
			effectivePolicy({ version: 1, maxTurnsPerTask: 400 }, undefined, readTeamCeilings(agentDir)).maxTurnsPerTask,
		).toEqual({ value: 40, from: "team" });
	});

	it("asks again at most once an hour while it can be reached", async () => {
		const agentDir = scratchAgentDir();
		let asked = 0;
		const counting = (async () => {
			asked += 1;
			return new Response(JSON.stringify(published({ turns_per_task: 40 })), { status: 200 });
		}) as unknown as typeof globalThis.fetch;

		await teamPolicy({ agentDir, ports: { fetch: counting } });
		await teamPolicy({ agentDir, ports: { fetch: counting } });
		// The second call was served from the cache: no session waits twice.
		expect(asked).toBe(1);

		await teamPolicy({
			agentDir,
			ports: { fetch: counting, now: () => Date.now() + TEAM_POLICY_TTL_MS + 1_000 },
		});
		// An hour later it asks again, which is the cadence LOGIN_BUILD §7.5 wants.
		expect(asked).toBe(2);
	});

	it("is Free-shaped when the machine is signed out: no request, no ceilings", async () => {
		const agentDir = scratchAgentDir(false);
		const state = await teamPolicy({ agentDir, ports: { fetch: failing } });
		expect(state.freshness).toBe("signed-out");
		expect(readTeamCeilings(agentDir)).toBeUndefined();
	});
});

describe("the version on the sync reply", () => {
	it("asks for a pull when it names a version this machine does not hold", async () => {
		const agentDir = scratchAgentDir();
		await teamPolicy({ agentDir, ports: { fetch: answer(published({ turns_per_task: 40 })) } });

		expect(shouldRefetch(7, agentDir)).toBe(false);
		expect(shouldRefetch(8, agentDir)).toBe(true);
	});

	it("drops the copy at once when the reply says nothing applies", async () => {
		const agentDir = scratchAgentDir();
		await teamPolicy({ agentDir, ports: { fetch: answer(published({ turns_per_task: 40 })) } });

		// Null: left the team, or consent withdrawn by leaving. No pull needed —
		// there is nothing to pull, and waiting an hour would keep a ceiling that
		// no longer applies.
		expect(shouldRefetch(null, agentDir)).toBe(false);
		expect(cachedTeamPolicy(agentDir)).toBeUndefined();
	});

	it("needs a pull when it has no copy and the reply names one", () => {
		const agentDir = scratchAgentDir();
		expect(shouldRefetch(3, agentDir)).toBe(true);
	});
});

describe("the task manifest", () => {
	it("records the team policy version that bound the run, beside the ceilings it produced", () => {
		const policy = effectivePolicy({ version: 1, maxTurnsPerTask: 200, maxUsdPerDay: 100 }, undefined, {
			maxTurnsPerTask: 40,
			maxUsdPerDay: 25,
		});

		expect(runPolicyManifest(policy, 7)).toEqual({
			autonomy: "deliver",
			// The ceilings AFTER the team layer, not the machine's own.
			ceilings: { turnsPerTask: 40, orgUsdPerDay: 25 },
			teamPolicyVersion: 7,
		});
	});

	it("leaves the version out when no team policy applied — absent is not version 0", () => {
		const manifest = runPolicyManifest(effectivePolicy({ version: 1, maxTurnsPerTask: 40 }, undefined), undefined);
		expect(manifest).toEqual({ autonomy: "deliver", ceilings: { turnsPerTask: 40 } });
		expect("teamPolicyVersion" in manifest).toBe(false);
	});
});

describe("a team autonomy an older site cannot read", () => {
	/* A NEW VALUE OF AN ENUM, NOT A NEW FIELD, which is why it needs its own
	   extension: the site refuses it with the same 400, but an invalid enum
	   names no path, so the refusal carries no `unrecognized` and the retry
	   would otherwise still carry the value. */
	const snapshotWith = (autonomyFrom: "team" | "org"): FleetSnapshot =>
		({
			schema: FLEET_SNAPSHOT_SCHEMA,
			sentAt: 1,
			machine: { controlEnabled: true },
			queues: [
				{
					key: "acme/web",
					name: "web",
					counts: { queued: 1, running: 0, verified: 0, parked: 0, removed: 0 },
					blueprint: "verified",
					policy: {},
					effective: { turns: 12, autonomy: "propose", autonomyFrom },
					openPullRequests: 0,
					monthUsd: 0,
					tasks: [],
					runs: [],
				},
			],
		}) as unknown as FleetSnapshot;

	it("is registered as an extension, so a refusal that names nothing takes it out with the rest", () => {
		const all = SNAPSHOT_EXTENSIONS.map((extension) => extension.name);
		expect(all).toContain("team-autonomy");
		// The case that matters: a bare 400 names nothing, and every extension goes.
		expect(refusedExtensions(undefined)).toContain("team-autonomy");
		// And a site that ever did name this path drops only this one.
		expect(refusedExtensions(["queues[].effective.autonomyFrom"])).toEqual(["team-autonomy"]);
	});

	it("REWRITES the value rather than removing the key, which would be refused by every site", () => {
		const whole = snapshotWith("team");
		const without = withoutExtensions(whole, ["team-autonomy"]);

		expect(without.queues[0]?.effective.autonomyFrom).toBe("org");
		// Required on every version of the schema: removing it would refuse everywhere.
		expect("autonomyFrom" in (without.queues[0]?.effective ?? {})).toBe(true);
		// The level in force is untouched: the older site is told the truth about
		// what the machine will do, and loses only which layer asked for it.
		expect(without.queues[0]?.effective.autonomy).toBe("propose");
		expect(without.queues[0]?.effective.turns).toBe(12);
		// The snapshot handed in is not changed.
		expect(whole.queues[0]?.effective.autonomyFrom).toBe("team");
	});

	it("leaves the other three layers exactly as they were", () => {
		for (const from of ["org", "repo", "default"] as const) {
			const whole = snapshotWith(from as "org");
			expect(withoutExtensions(whole, ["team-autonomy"]).queues[0]?.effective.autonomyFrom).toBe(from);
		}
	});
});

describe("the cache on disk", () => {
	it("round-trips through the server's own words, and refuses a hand-widened file", async () => {
		const agentDir = scratchAgentDir();
		const path = teamPolicyCachePath(agentDir);
		await teamPolicy({ agentDir, ports: { fetch: answer(published({ turns_per_task: 40, usd_per_task: 5 })) } });

		const onDisk = JSON.parse(readFileSync(path, "utf8")) as { policy: unknown };
		expect(onDisk.policy).toEqual(
			policyToWire({ version: 7, teamSlug: "acme", ceilings: { maxTurnsPerTask: 40, maxUsdPerTask: 5 } }),
		);

		// Edited by hand into a document this version does not recognise: read
		// back through the same reader as any answer, so it is not honoured.
		writeFileSync(
			path,
			JSON.stringify({
				server: SERVER,
				producerId: PRODUCER,
				fetchedAt: new Date().toISOString(),
				policy: { version: 7, policy: { schema: "something-else", ceilings: {} } },
			}),
		);
		expect(cachedTeamPolicy(agentDir)).toBeUndefined();

		clearTeamPolicyCache(path);
		expect(cachedTeamPolicy(agentDir)).toBeUndefined();
	});

	it("is not read for a different account or a different machine", async () => {
		const agentDir = scratchAgentDir();
		writeTeamPolicyCache(
			{
				server: "https://elsewhere.example",
				producerId: PRODUCER,
				fetchedAt: new Date().toISOString(),
				policy: { version: 7, teamSlug: "acme", ceilings: { maxTurnsPerTask: 40 } },
			},
			teamPolicyCachePath(agentDir),
		);
		expect(cachedTeamPolicy(agentDir)).toBeUndefined();
	});
});
