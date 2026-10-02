/**
 * SESSIONS ASK FOR THE PLAN (D-63, audit w4-5).
 *
 * Before 0.6.102 only queue commands, `relay plan` and `relay upgrade` asked
 * relayevals.com for the plan. A session read plan.json and nothing else, so a
 * machine that had never run one of those commands ran every session as Free,
 * and a person who had just paid kept the old plan for up to an hour.
 *
 * Every request here goes to a stand-in fetch. Nothing reaches relayevals.com.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@relay/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import {
	cachedPlan,
	markPlanChanging,
	PLAN_RECHECK_INTERVAL_MS,
	PLAN_RECHECK_WINDOW_MS,
	PLAN_TTL_MS,
	type PlanLimits,
	planCachePath,
	planNeedsRefresh,
	planRecheckPath,
	refreshPlanIfStale,
	relayPlan,
} from "../src/core/relay-account/plan.js";
import { saveRelayAccount } from "../src/core/relay-account/store.js";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";

const dirs: string[] = [];
const SERVER = "https://relayevals.com";
const PRODUCER = `producer:${"a".repeat(64)}`;

function scratchAgentDir(signedIn = true): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-plan-refresh-"));
	dirs.push(dir);
	if (signedIn) {
		saveRelayAccount(
			{
				server: SERVER,
				producerId: PRODUCER,
				token: "tok_test",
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

function answer(plan: "free" | "pro", extra: Record<string, unknown> = {}): Record<string, unknown> {
	const paid = plan === "pro";
	return {
		plan,
		source: paid ? "personal" : "none",
		team: null,
		trial_ends_at: null,
		renews_at: null,
		limits: { queue_repositories: paid ? null : 1, unattended: paid, router: paid, sandbox_checks: paid },
		sandbox: null,
		...extra,
	};
}

/** A plan.json the server wrote `ageMs` ago. */
function writeCache(agentDir: string, plan: Record<string, unknown>, ageMs: number, now = Date.now()): void {
	writeFileSync(
		planCachePath(agentDir),
		JSON.stringify({ server: SERVER, producerId: PRODUCER, fetchedAt: new Date(now - ageMs).toISOString(), plan }),
	);
}

/** A fetch that answers only when the test says so, and counts what it was asked. */
function heldFetch() {
	const calls: string[] = [];
	const waiting: Array<(response: Response) => void> = [];
	const fetch = (async (url: string | URL) => {
		calls.push(String(url));
		return new Promise<Response>((resolve) => waiting.push(resolve));
	}) as unknown as typeof globalThis.fetch;
	return {
		fetch,
		calls,
		answer(body: unknown, status = 200) {
			for (const resolve of waiting.splice(0)) {
				resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
			}
		},
	};
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("refreshPlanIfStale", () => {
	it("asks in the background when there is no copy, and returns before the answer", async () => {
		const agentDir = scratchAgentDir();
		const server = heldFetch();
		const onChange = vi.fn();

		const started = refreshPlanIfStale({ agentDir, ports: { fetch: server.fetch }, env: {}, onChange });

		// It returned while the request is still open: nothing waited on it.
		expect(started).toBe(true);
		expect(server.calls).toEqual([`${SERVER}/api/plan`]);
		expect(cachedPlan(agentDir).plan.plan).toBe("free");
		expect(onChange).not.toHaveBeenCalled();

		server.answer(answer("pro"));
		await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce());
		expect(onChange.mock.calls[0]?.[0].plan.plan).toBe("pro");
		expect(cachedPlan(agentDir).plan.plan).toBe("pro");
	});

	it("asks nothing on a machine that is not signed in, or with --offline", async () => {
		const server = heldFetch();

		expect(refreshPlanIfStale({ agentDir: scratchAgentDir(false), ports: { fetch: server.fetch }, env: {} })).toBe(
			false,
		);
		expect(
			refreshPlanIfStale({
				agentDir: scratchAgentDir(),
				ports: { fetch: server.fetch },
				env: { RELAY_OFFLINE: "1" },
			}),
		).toBe(false);
		expect(server.calls).toEqual([]);
	});

	it("leaves a copy from the last hour alone, and asks again once it is older", async () => {
		const agentDir = scratchAgentDir();
		const server = heldFetch();
		writeCache(agentDir, answer("free"), 10 * 60_000);

		expect(refreshPlanIfStale({ agentDir, ports: { fetch: server.fetch }, env: {} })).toBe(false);
		expect(server.calls).toHaveLength(0);

		writeCache(agentDir, answer("free"), PLAN_TTL_MS + 60_000);
		expect(planNeedsRefresh(agentDir)).toBe(true);
		expect(refreshPlanIfStale({ agentDir, ports: { fetch: server.fetch }, env: {} })).toBe(true);
		expect(server.calls).toHaveLength(1);
		server.answer(answer("free"));
		await vi.waitFor(() => expect(planNeedsRefresh(agentDir)).toBe(false));
	});

	it("asks again once a trial the copy names has ended, however recent the copy", () => {
		const agentDir = scratchAgentDir();
		const now = Date.now();
		writeCache(
			agentDir,
			answer("pro", { source: "trial", trial_ends_at: new Date(now - 60_000).toISOString() }),
			5 * 60_000,
		);

		expect(planNeedsRefresh(agentDir, now)).toBe(true);

		// A copy fetched after the trial ended is an answer about that, and stands.
		writeCache(agentDir, answer("free", { trial_ends_at: new Date(now - 10 * 60_000).toISOString() }), 5 * 60_000);
		expect(planNeedsRefresh(agentDir, now)).toBe(false);
	});

	it("asks once for sessions that start together, and calls each of them back", async () => {
		const agentDir = scratchAgentDir();
		const server = heldFetch();
		const first = vi.fn();
		const second = vi.fn();

		refreshPlanIfStale({ agentDir, ports: { fetch: server.fetch }, env: {}, onChange: first });
		refreshPlanIfStale({ agentDir, ports: { fetch: server.fetch }, env: {}, onChange: second });
		expect(server.calls).toHaveLength(1);

		server.answer(answer("pro"));
		await vi.waitFor(() => expect(second).toHaveBeenCalledOnce());
		expect(first).toHaveBeenCalledOnce();
	});

	it("says nothing when the answer is the plan the machine already had", async () => {
		const agentDir = scratchAgentDir();
		const server = heldFetch();
		const onChange = vi.fn();
		writeCache(agentDir, answer("pro"), PLAN_TTL_MS + 60_000);

		refreshPlanIfStale({ agentDir, ports: { fetch: server.fetch }, env: {}, onChange });
		server.answer(answer("pro"));
		await vi.waitFor(() => expect(planNeedsRefresh(agentDir)).toBe(false));
		await settle();
		expect(onChange).not.toHaveBeenCalled();
	});

	it("asks at most once a minute while Relay cannot be reached", async () => {
		const agentDir = scratchAgentDir();
		let asked = 0;
		let now = Date.now();
		const failing = (async () => {
			asked += 1;
			throw new TypeError("fetch failed");
		}) as unknown as typeof globalThis.fetch;
		const ports = { fetch: failing, now: () => now };

		expect(refreshPlanIfStale({ agentDir, ports, env: {} })).toBe(true);
		await vi.waitFor(() => expect(asked).toBe(1));
		await settle();
		expect(refreshPlanIfStale({ agentDir, ports, env: {} })).toBe(false);
		expect(asked).toBe(1);

		now += PLAN_RECHECK_INTERVAL_MS + 1_000;
		expect(refreshPlanIfStale({ agentDir, ports, env: {} })).toBe(true);
		await vi.waitFor(() => expect(asked).toBe(2));
	});
});

describe("after relay upgrade", () => {
	it("asks again every minute until the plan has changed, then goes back to hourly", async () => {
		const agentDir = scratchAgentDir();
		const now = Date.now();
		writeCache(agentDir, answer("free"), 30_000, now);

		markPlanChanging(agentDir, now);
		expect(existsSync(planRecheckPath(agentDir))).toBe(true);
		// The answer `relay upgrade` itself just got stands for a minute...
		expect(planNeedsRefresh(agentDir, now)).toBe(false);
		// ...and no longer than that while the checkout may be under way.
		const later = now + 2 * 60_000;
		expect(planNeedsRefresh(agentDir, later)).toBe(true);

		let asked = 0;
		const stillFree = (async () => {
			asked += 1;
			return new Response(JSON.stringify(answer("free")), { status: 200 });
		}) as unknown as typeof globalThis.fetch;
		expect((await relayPlan({ agentDir, ports: { fetch: stillFree, now: () => later } })).freshness).toBe("server");
		expect(asked).toBe(1);
		expect(existsSync(planRecheckPath(agentDir))).toBe(true);

		const paid = (async () =>
			new Response(JSON.stringify(answer("pro")), { status: 200 })) as unknown as typeof fetch;
		const afterCheckout = later + 2 * 60_000;
		const state = await relayPlan({ agentDir, ports: { fetch: paid, now: () => afterCheckout } });
		expect(state.plan.plan).toBe("pro");
		expect(existsSync(planRecheckPath(agentDir))).toBe(false);
		expect(planNeedsRefresh(agentDir, afterCheckout + 2 * 60_000)).toBe(false);
	});

	it("stops asking early once the window has passed", () => {
		const agentDir = scratchAgentDir();
		const now = Date.now();
		markPlanChanging(agentDir, now - PLAN_RECHECK_WINDOW_MS - 1_000);
		writeCache(agentDir, answer("free"), 5 * 60_000, now);

		expect(planNeedsRefresh(agentDir, now)).toBe(false);
	});
});

describe("a session starting on a machine whose copy is missing", () => {
	const startSession = async (
		agentDir: string,
		refreshPlan: (onChange: () => void) => void,
		settingsManager = SettingsManager.inMemory({ defaultProvider: "anthropic", defaultModel: "claude-haiku-4-5" }),
	) => {
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey("anthropic", "test-key");
		return createAgentSession({
			cwd: agentDir,
			agentDir,
			modelRegistry: ModelRegistry.inMemory(auth),
			settingsManager,
			sessionManager: SessionManager.inMemory(),
			refreshPlan,
		});
	};
	const planLimits = (session: unknown): PlanLimits => (session as { _planLimits(): PlanLimits })._planLimits();

	it("starts without waiting, then moves to the planner when the answer says Pro", async () => {
		const agentDir = scratchAgentDir();
		const server = heldFetch();

		// No saved default: the planner chooses, once the plan includes the router.
		const { session } = await startSession(
			agentDir,
			(onChange) => {
				refreshPlanIfStale({ agentDir, ports: { fetch: server.fetch }, env: {}, onChange });
			},
			SettingsManager.inMemory({}),
		);

		// The session exists while the question is still open, on the provider's usual model, as Free.
		expect(server.calls).toHaveLength(1);
		expect(session.model?.id).toBe("claude-opus-4-7");
		expect(session.teamRole).toBeUndefined();
		expect(planLimits(session).router).toBe(false);

		server.answer(answer("pro"));
		await vi.waitFor(() => expect(session.model?.id).toBe("claude-fable-5-1"));
		expect(session.teamRole).toBe("decider");
		expect(planLimits(session).router).toBe(true);
		session.dispose();
	});

	it("keeps a model somebody chose while the question was open", async () => {
		const agentDir = scratchAgentDir();
		const server = heldFetch();

		const { session } = await startSession(agentDir, (onChange) => {
			refreshPlanIfStale({ agentDir, ports: { fetch: server.fetch }, env: {}, onChange });
		});
		await session.setModel(getModel("anthropic", "claude-sonnet-5"));

		server.answer(answer("pro"));
		await vi.waitFor(() => expect(cachedPlan(agentDir).plan.plan).toBe("pro"));
		await settle();
		expect(session.model?.id).toBe("claude-sonnet-5");
		expect(session.teamRole).toBeUndefined();
		session.dispose();
	});

	it("asks nothing when the machine is not signed in", async () => {
		const agentDir = scratchAgentDir(false);
		const server = heldFetch();
		const port = vi.fn((onChange: () => void) => {
			refreshPlanIfStale({ agentDir, ports: { fetch: server.fetch }, env: {}, onChange });
		});

		const { session } = await startSession(agentDir, port);

		expect(port).toHaveBeenCalledOnce();
		expect(server.calls).toEqual([]);
		expect(session.model?.id).toBe("claude-haiku-4-5");
		session.dispose();
	});
});
