/**
 * A background service that holds its lock but serves nothing (the founder's 0.6.124 supervisor, stuck for 13 hours in
 * an update stop) is ended so a new one can start; one still starting, or one that answers, is never touched.
 */

import { describe, expect, it, vi } from "vitest";
import {
	type DaemonServiceProbeDeps,
	readDaemonServiceState,
	recoverStuckDaemonOwner,
	type StuckOwnerRecoveryDeps,
} from "../src/cli/daemon-service-state.js";
import type { DaemonSupervisorOwnerInfo } from "../src/modes/daemon/daemon-supervisor-ownership.js";

const SOCKET = "/tmp/relay-501/daemon.sock";

function owner(overrides: Partial<DaemonSupervisorOwnerInfo> = {}): DaemonSupervisorOwnerInfo {
	return {
		pid: 1175,
		processStartId: "ps:Sun Nov  1 00:50:53 2026",
		appVersion: "0.6.124",
		phase: "owner",
		socketPath: SOCKET,
		agentDir: "/Users/x/.relay/agent",
		updatedAt: "2026-10-31T19:20:54.575Z",
		alive: true,
		...overrides,
	};
}

function probe(overrides: Partial<DaemonServiceProbeDeps> = {}): DaemonServiceProbeDeps {
	return {
		canConnect: async () => false,
		lockAgeMs: () => 400,
		socketFileExists: () => true,
		owners: () => [owner()],
		...overrides,
	};
}

describe("readDaemonServiceState", () => {
	it("is listening when the socket answers, whatever else is on disk", async () => {
		expect(await readDaemonServiceState(SOCKET, probe({ canConnect: async () => true }))).toEqual({
			kind: "listening",
		});
	});

	it("is stuck when the lock is fresh, nothing listens and its live owner got past starting", async () => {
		expect(await readDaemonServiceState(SOCKET, probe())).toMatchObject({ kind: "stuck", owner: { pid: 1175 } });
		expect(
			await readDaemonServiceState(SOCKET, probe({ owners: () => [owner({ phase: "stopping" })] })),
		).toMatchObject({ kind: "stuck" });
	});

	it("is starting, never stuck, while its owner is still starting", async () => {
		expect(
			await readDaemonServiceState(SOCKET, probe({ owners: () => [owner({ phase: "starting" })] })),
		).toMatchObject({ kind: "starting" });
	});

	it("is locked when no live owner is recorded for a fresh lock", async () => {
		expect(await readDaemonServiceState(SOCKET, probe({ owners: () => [owner({ alive: false })] }))).toEqual({
			kind: "locked",
		});
	});

	it("is a stale socket, or absent, once the lock stopped being refreshed", async () => {
		expect(await readDaemonServiceState(SOCKET, probe({ lockAgeMs: () => 60_000 }))).toEqual({
			kind: "stale-socket",
		});
		expect(
			await readDaemonServiceState(SOCKET, probe({ lockAgeMs: () => undefined, socketFileExists: () => false })),
		).toEqual({ kind: "absent" });
	});
});

function recovery(
	overrides: Partial<StuckOwnerRecoveryDeps> = {},
): StuckOwnerRecoveryDeps & { signals: Array<[number, string]> } {
	const signals: Array<[number, string]> = [];
	let alive = true;
	return {
		...probe(),
		kill: vi.fn((pid: number, signal: NodeJS.Signals) => {
			signals.push([pid, signal]);
			alive = false;
		}),
		isAlive: () => alive,
		sleep: async () => {},
		log: () => {},
		signals,
		...overrides,
	};
}

describe("recoverStuckDaemonOwner", () => {
	it("ends a stuck owner with SIGTERM after checking twice", async () => {
		const deps = recovery();
		const canConnect = vi.fn(async () => false);
		deps.canConnect = canConnect;
		await expect(recoverStuckDaemonOwner(SOCKET, deps)).resolves.toMatchObject({ kind: "ended", signal: "SIGTERM" });
		expect(canConnect).toHaveBeenCalledTimes(2);
		expect(deps.signals).toEqual([[1175, "SIGTERM"]]);
	});

	it("uses SIGKILL when SIGTERM does not end it", async () => {
		let alive = true;
		const signals: string[] = [];
		const deps = recovery({
			kill: (_pid, signal) => {
				signals.push(signal);
				if (signal === "SIGKILL") alive = false;
			},
			isAlive: () => alive,
			sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
		});
		await expect(recoverStuckDaemonOwner(SOCKET, deps)).resolves.toMatchObject({ kind: "ended", signal: "SIGKILL" });
		expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
	});

	it("touches nothing when the service answers on the second look", async () => {
		let looks = 0;
		const deps = recovery({ canConnect: async () => ++looks > 1 });
		await expect(recoverStuckDaemonOwner(SOCKET, deps)).resolves.toMatchObject({
			kind: "none",
			state: { kind: "listening" },
		});
		expect(deps.signals).toEqual([]);
	});

	it("never ends a service that is still starting", async () => {
		const deps = recovery({ owners: () => [owner({ phase: "starting" })] });
		await expect(recoverStuckDaemonOwner(SOCKET, deps)).resolves.toMatchObject({ kind: "none" });
		expect(deps.signals).toEqual([]);
	});
});
