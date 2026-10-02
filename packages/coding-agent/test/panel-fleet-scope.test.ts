/**
 * The panel's Fleet page lists every Relay daemon on the machine, but reads sessions from, restarts and stops only
 * this Relay's own (the scope a plain `relay shutdown` uses). Found in the 0.6.106 end-to-end run: a scratch setup's
 * panel listed the person's real daemon, and the Runs page asked every same-version daemon for its sessions.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonInfo } from "../src/cli/daemon-ps.js";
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
});
