/**
 * Event-driven sync (PRO-06, DASHBOARD §12.4, LOGIN_BUILD §10).
 *
 * THE PROPERTIES UNDER TEST.
 *  - A session ending, a refine write and a schedule change tell the sync agent, across processes, through one file in
 *    the agent folder. A machine with no sync agent running writes nothing.
 *  - A BURST IS ONE SYNC. Ten events while the agent is waiting wake it once, and the floor between syncs keeps even an
 *    endless stream of events inside relayevals.com's budget of 20 requests per 5 minutes.
 *  - A FAILED PUSH LEAVES THE TIMER ALONE. While the site is down the loop backs off exactly as it did before, however
 *    many events arrive, so a burst during an outage cannot become a tight retry loop.
 *
 * The clock is simulated: `sleep` advances it, and a sleep that was abandoned when a nudge won the race advances
 * nothing, which is what an abandoned timer does.
 */

import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { nudgeRemoteSync, type RemoteNudges, remoteNudgePath, watchRemoteNudges } from "../src/core/fleet/nudge.js";
import { MIN_SYNC_GAP_MS, runRemoteLoop } from "../src/core/fleet/remote.js";
import { remotePidPath, writeRemoteSettings } from "../src/core/fleet/remote-files.js";
import type { FleetSnapshotServices } from "../src/core/fleet/snapshot.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { PanelState } from "../src/panel/state.js";

const QUEUE_KEY = "local/tiny-5678beef";

/** relayevals.com's own budget for one machine (`LIMITS.fleet` in apps/web/lib/device/limit.ts). */
const SITE_LIMIT = { requests: 20, windowMs: 5 * 60 * 1000 };

interface Scratch {
	root: string;
	agentDir: string;
	home: string;
}

async function scratchMachine(): Promise<Scratch> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-sync-events-")));
	const agentDir = join(root, "agent");
	const home = join(agentDir, "supervisor");
	const repo = join(root, "tiny");
	await QueueStore.init(join(home, QUEUE_KEY), {
		repo: { owner: "local", name: "tiny-5678beef", path: repo },
		baseBranch: "main",
	});
	return { root, agentDir, home };
}

function services(scratch: Scratch): FleetSnapshotServices {
	const authStorage = AuthStorage.inMemory();
	return {
		authStorage,
		modelRegistry: ModelRegistry.inMemory(authStorage),
		settingsManager: SettingsManager.inMemory(),
		accountPath: relayAccountPath(scratch.agentDir),
		env: {},
		github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
		discoverDaemons: async () => [],
		state: new PanelState(scratch.home),
	};
}

interface FakeRelay {
	origin: string;
	server: Server;
	/** When each sync arrived, on the loop's own simulated clock. */
	at: number[];
}

/** A relayevals.com that answers `status` and counts when each request arrived on the simulated clock. */
async function fakeRelay(status: () => number, clock: () => number): Promise<FakeRelay> {
	const at: number[] = [];
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			at.push(clock());
			const code = status();
			response.writeHead(code, { "content-type": "application/json" });
			response.end(JSON.stringify(code === 200 ? { commands: [], nextSyncSeconds: 30 } : { error: "unavailable" }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, at };
}

/** A machine where an event is always waiting: the hardest case the floor has to hold. */
const alwaysNudging: RemoteNudges = {
	wait: () => Promise.resolve(),
	take: () => {},
	close: () => {},
};

describe("nudging the sync agent", () => {
	let scratch: Scratch;

	beforeEach(async () => {
		scratch = await scratchMachine();
	});

	afterEach(() => {
		rmSync(scratch.root, { recursive: true, force: true });
	});

	it("writes nothing when no sync agent is running on this machine", async () => {
		nudgeRemoteSync("refine", scratch.agentDir);
		nudgeRemoteSync("session-end", scratch.agentDir);

		expect(remoteNudgePath(scratch.agentDir)).toBe(join(scratch.agentDir, "remote-nudge"));
		expect(existsSync(remoteNudgePath(scratch.agentDir))).toBe(false);
		const nudges = watchRemoteNudges(scratch.agentDir);
		expect(await settledWithin(nudges, 200)).toBe("still waiting");
	});

	it("wakes a waiting agent once for a burst of events, and only for events after the last take", async () => {
		writeFileSync(remotePidPath(scratch.agentDir), `${process.pid}\n`);
		const nudges = watchRemoteNudges(scratch.agentDir);

		// Nothing has happened: the wait does not resolve on its own.
		expect(await settledWithin(nudges, 200)).toBe("still waiting");

		nudges.take();
		for (let event = 0; event < 10; event++) nudgeRemoteSync("schedule", scratch.agentDir);
		expect(existsSync(remoteNudgePath(scratch.agentDir))).toBe(true);

		// One wait covers all ten, and resolves at once.
		expect(await settledWithin(nudges, 3_000)).toBe("woke");

		// Taken into a sync: the next wait has nothing to report until something else happens.
		nudges.take();
		expect(await settledWithin(nudges, 200)).toBe("still waiting");
		nudges.close();
	});
});

describe("the sync loop with events", () => {
	let scratch: Scratch;
	let relay: FakeRelay | undefined;
	let clock: number;

	beforeEach(async () => {
		scratch = await scratchMachine();
		clock = 1_800_000_000_000;
		await writeRemoteSettings(scratch.agentDir, { enabled: true, control: false });
	});

	afterEach(async () => {
		if (relay) await new Promise((resolve) => relay?.server.close(resolve));
		relay = undefined;
		rmSync(scratch.root, { recursive: true, force: true });
	});

	function signIn(origin: string): void {
		saveRelayAccount(
			{ server: origin, producerId: "p1", token: "tok-1", githubLogin: "octo", linkedAt: "2026-09-17T00:00:00Z" },
			relayAccountPath(scratch.agentDir),
		);
	}

	/**
	 * The simulated clock. A sleep that finishes moves it on; one abandoned because a nudge won the race is aborted
	 * first and moves nothing, which is what an abandoned timer does.
	 */
	function fakeSleep(slept: number[]): (ms: number, signal: AbortSignal) => Promise<void> {
		return (ms, signal) =>
			new Promise<void>((resolve) => {
				setTimeout(() => {
					if (!signal.aborted) {
						clock += ms;
						slept.push(ms);
					}
					resolve();
				}, 0);
			});
	}

	it("holds an endless stream of events to the site's budget, and never syncs twice inside the floor", async () => {
		relay = await fakeRelay(
			() => 200,
			() => clock,
		);
		signIn(relay.origin);
		const controller = new AbortController();
		const slept: number[] = [];
		const started = clock;

		const end = await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			nudges: alwaysNudging,
			now: () => clock,
			sleep: async (ms, signal) => {
				await fakeSleep(slept)(ms, signal);
				// Five simulated minutes is the site's whole window.
				if (clock - started >= SITE_LIMIT.windowMs) controller.abort();
			},
		});

		expect(end).toBe("aborted");
		const at = relay.at;
		expect(at.length).toBeGreaterThan(1);
		// Fifteen in five minutes: the floor at work, with a quarter of the budget spare for PRO-05's retry.
		expect(at.length).toBe(15);
		expect(at.length).toBeLessThanOrEqual(SITE_LIMIT.requests);
		for (let index = 1; index < at.length; index++) {
			expect(at[index]! - at[index - 1]!, `gap ${index}`).toBeGreaterThanOrEqual(MIN_SYNC_GAP_MS);
		}
		// Every wait an event cut short was still at least the floor.
		expect(slept.every((ms) => ms >= MIN_SYNC_GAP_MS)).toBe(true);
	});

	it("leaves the timer's backoff alone while the site is down, however many events arrive", async () => {
		relay = await fakeRelay(
			() => 503,
			() => clock,
		);
		signIn(relay.origin);
		const controller = new AbortController();
		const slept: number[] = [];

		await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			nudges: alwaysNudging,
			now: () => clock,
			sleep: async (ms, signal) => {
				await fakeSleep(slept)(ms, signal);
				if (slept.length >= 5) controller.abort();
			},
		});

		// D-57's backoff, unchanged: 30s, 1m, 2m, 5m, 5m. Not one wait was cut short by an event.
		expect(slept).toEqual([30_000, 60_000, 120_000, 300_000, 300_000]);
		expect(relay.at.length).toBe(5);
	});
});

/**
 * Whether a wait resolved inside `ms` BECAUSE of a nudge. Its signal is aborted only afterwards, so an abort can
 * never be mistaken for an event — `wait` resolves on either, and only one of them is the thing under test.
 */
async function settledWithin(nudges: RemoteNudges, ms: number): Promise<"woke" | "still waiting"> {
	const controller = new AbortController();
	let woke = false;
	const wait = nudges.wait(controller.signal).then(() => {
		woke = true;
	});
	await new Promise((resolve) => setTimeout(resolve, ms));
	const answer = woke ? "woke" : "still waiting";
	controller.abort();
	await wait;
	return answer;
}
