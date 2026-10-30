/**
 * The panel's Fleet page lists every Relay daemon on the machine, but reads sessions from, restarts and stops only
 * this Relay's own (the scope a plain `relay shutdown` uses). Found in the 0.6.106 end-to-end run: a scratch setup's
 * panel listed the person's real daemon, and the Runs page asked every same-version daemon for its sessions.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		spawnSync: ((command: string, ...rest: unknown[]) => {
			spawned.push(command);
			return (actual.spawnSync as (...args: unknown[]) => unknown)(command, ...rest);
		}) as typeof actual.spawnSync,
	};
});

import { type DaemonInfo, discoverOwnDaemons } from "../src/cli/daemon-ps.js";
import { daemonSocketSuffix } from "../src/modes/daemon/daemon-socket.js";
import { FleetReader } from "../src/panel/fleet.js";
import { PanelState } from "../src/panel/state.js";

const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A unix socket that counts the connections made to it and answers nothing. */
async function listening(path: string): Promise<{ connections: () => number }> {
	let count = 0;
	const server = createServer((socket) => {
		count++;
		socket.destroy();
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(path, resolve));
	return { connections: () => count };
}

function daemon(socketPath: string): DaemonInfo {
	return { socketPath, pid: 4242, version: "0.0.0", status: "current", isDefault: false };
}

describe("panel fleet scope", () => {
	it("never reads sessions from, restarts or stops another Relay setup's daemon", async () => {
		const root = mkdtempSync(join(tmpdir(), "fleet-scope-"));
		roots.push(root);
		const other = join(root, "other.sock");
		const otherDaemon = await listening(other);
		const fleet = new FleetReader(
			new PanelState(join(root, "home")),
			join(root, "agent"),
			async () => [daemon(other)],
			(socketPath) => socketPath !== other,
		);

		expect((await fleet.sessions()).sessions).toEqual([]);
		expect(otherDaemon.connections()).toBe(0);

		for (const action of ["restart", "shutdown"] as const) {
			await expect(fleet.command(other, action)).rejects.toThrow(
				"That background service belongs to another Relay setup on this machine.",
			);
		}
		expect(otherDaemon.connections()).toBe(0);

		// Still listed on the Fleet page.
		expect((await fleet.fleet()).daemons.map((listed) => listed.socketPath)).toEqual([other]);
	});

	it("still asks its own daemon for sessions", async () => {
		const root = mkdtempSync(join(tmpdir(), "fleet-scope-"));
		roots.push(root);
		const own = join(root, "own.sock");
		const ownDaemon = await listening(own);
		const fleet = new FleetReader(
			new PanelState(join(root, "home")),
			join(root, "agent"),
			async () => [daemon(own)],
			(socketPath) => socketPath === own,
		);

		await fleet.sessions();
		expect(ownDaemon.connections()).toBe(1);
	});

	it("finds its own daemons for the Runs page without the machine-wide scan", async () => {
		const root = mkdtempSync(join(tmpdir(), "fleet-scope-"));
		roots.push(root);
		const own = join(root, "own.sock");
		const ownDaemon = await listening(own);
		let scans = 0;
		const fleet = new FleetReader(
			new PanelState(join(root, "home")),
			join(root, "agent"),
			async () => {
				scans++;
				return [daemon(own)];
			},
			(socketPath) => socketPath === own,
			async () => [daemon(own)],
		);

		await fleet.sessions();
		await fleet.sessions();
		expect(scans).toBe(0);
		expect(ownDaemon.connections()).toBe(2);
	});

	it("serves the last list at once when it is old, and refreshes it in the background", async () => {
		const root = mkdtempSync(join(tmpdir(), "fleet-scope-"));
		roots.push(root);
		const first = join(root, "first.sock");
		const second = join(root, "second.sock");
		let now = 1_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		try {
			let finishScan: ((daemons: DaemonInfo[]) => void) | undefined;
			let scans = 0;
			const fleet = new FleetReader(
				new PanelState(join(root, "home")),
				join(root, "agent"),
				() => {
					scans++;
					if (scans === 1) return Promise.resolve([daemon(first)]);
					return new Promise((resolve) => {
						finishScan = resolve;
					});
				},
				() => false,
			);
			const listed = async () => (await fleet.fleet()).daemons.map((listed) => listed.socketPath);

			expect(await listed()).toEqual([first]);
			now += 11_000;
			// The scan is old: this load does not wait for the next one, which never finishes until told to.
			expect(await listed()).toEqual([first]);
			expect(scans).toBe(2);
			expect(await listed()).toEqual([first]);
			expect(scans).toBe(2);
			finishScan?.([daemon(second)]);
			await new Promise((resolve) => setImmediate(resolve));
			expect(await listed()).toEqual([second]);
		} finally {
			vi.restoreAllMocks();
		}
	});
});

describe("discoverOwnDaemons", () => {
	it("probes the socket files this Relay keeps, never scanning the machine's listeners", async () => {
		const previousTmpdir = process.env.TMPDIR;
		const root = mkdtempSync(join(tmpdir(), "own-"));
		roots.push(root);
		process.env.TMPDIR = root;
		try {
			// This Relay's own socket folder: relay-<uid> for the account's own agent dir, relay-<uid>-<hash> for any other
			// (a scratch HOME, RELAY_CODING_AGENT_DIR), since the first-run fixes (#268).
			const socketDir = join(root, `relay-${daemonSocketSuffix()}`);
			mkdirSync(socketDir, { recursive: true });
			const supervisor = join(socketDir, "daemon.sock");
			await listening(supervisor);
			await listening(join(socketDir, "worker-abc-def.sock"));
			spawned.length = 0;

			const found = await discoverOwnDaemons();

			expect(found.map((info) => info.socketPath)).toEqual([supervisor]);
			expect(found[0]?.isDefault).toBe(true);
			expect(spawned.filter((command) => command === "lsof" || command === "ss")).toEqual([]);
		} finally {
			if (previousTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previousTmpdir;
		}
	});
});
