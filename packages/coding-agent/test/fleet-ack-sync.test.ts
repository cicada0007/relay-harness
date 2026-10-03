/**
 * The ack sync: a sync whose reply carried commands is followed at once by one that carries their results, at most
 * once per 100 seconds; a second batch inside that window waits for the 20-second floor; a sync with no commands keeps the site's
 * interval, which is honoured down to the floor and never below it. A fake relayevals.com on loopback and a fake clock.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ACK_SKIP_WINDOW_MS, MIN_SYNC_GAP_MS, runRemoteLoop } from "../src/core/fleet/remote.js";
import { writeRemoteSettings } from "../src/core/fleet/remote-files.js";
import type { FleetSnapshot } from "../src/core/fleet/snapshot.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { PanelState } from "../src/panel/state.js";

let root: string;
let agentDir: string;
let server: Server | undefined;
let count = 0;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-ack-")));
	agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
});

afterEach(async () => {
	if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
	server = undefined;
	rmSync(root, { recursive: true, force: true });
});

function learningPause() {
	count++;
	return {
		id: `fc_${count.toString(16).padStart(24, "0")}`,
		createdAt: Date.now(),
		createdBy: "octo",
		action: "learning.pause",
		args: {},
	};
}

/**
 * Runs the loop against replies[i] for the i-th sync until `syncs` posts have been made, on a fake clock that a sleep
 * moves forward. Returns what happened, in order: "post <n> acks" and "sleep <ms>".
 */
async function run(
	replies: Array<{ commands: unknown[]; nextSyncSeconds: number }>,
	syncs: number,
	gaps: number[] = [],
): Promise<string[]> {
	const events: string[] = [];
	let clock = 10_000_000;
	// One fake site at a time, and a fresh agent folder for each run.
	if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
	rmSync(agentDir, { recursive: true, force: true });
	mkdirSync(agentDir, { recursive: true });
	server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			if (request.method !== "POST") {
				response.writeHead(404).end();
				return;
			}
			const snapshot = JSON.parse(Buffer.concat(chunks).toString("utf8")) as FleetSnapshot;
			const index = events.filter((event) => event.startsWith("post")).length;
			events.push(`post ${snapshot.acks.length} acks`);
			// Time passes inside a sync too, as a test asks.
			clock += gaps[index] ?? 0;
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(replies[index] ?? { commands: [], nextSyncSeconds: 30 }));
		});
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	saveRelayAccount(
		{ server: origin, producerId: "p1", token: "tok-1", githubLogin: "octo", linkedAt: "2026-10-04T00:00:00Z" },
		relayAccountPath(agentDir),
	);
	await writeRemoteSettings(agentDir, { enabled: true, control: true });
	writeFileSync(join(agentDir, "models.json"), "{}");
	const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
	const controller = new AbortController();
	await runRemoteLoop({
		signal: controller.signal,
		agentDir,
		services: {
			authStorage,
			modelRegistry: ModelRegistry.create(authStorage, join(agentDir, "models.json"), join(agentDir, "none.json")),
			settingsManager: SettingsManager.create(join(root, "project"), agentDir),
			accountPath: relayAccountPath(agentDir),
			env: {},
			github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
			discoverDaemons: async () => [],
			state: new PanelState(join(agentDir, "supervisor")),
		},
		nudges: false,
		now: () => clock,
		sleep: async (ms) => {
			events.push(`sleep ${ms}`);
			clock += ms;
			if (events.filter((event) => event.startsWith("post")).length >= syncs) controller.abort();
		},
	});
	return events;
}

describe("the ack sync", () => {
	it("sends the results of applied commands at once, then keeps the site's interval", async () => {
		const events = await run(
			[
				{ commands: [learningPause(), learningPause()], nextSyncSeconds: 30 },
				{ commands: [], nextSyncSeconds: 30 },
			],
			3,
		);
		expect(events).toEqual(["post 0 acks", "post 2 acks", "sleep 30000", "post 0 acks", "sleep 30000"]);
	});

	it("gives a second batch inside the 100 s window its ack sync at the floor, not at once", async () => {
		const events = await run(
			[
				{ commands: [learningPause()], nextSyncSeconds: 30 },
				{ commands: [learningPause()], nextSyncSeconds: 30 },
				{ commands: [], nextSyncSeconds: 30 },
			],
			3,
		);
		expect(events).toEqual(["post 0 acks", "post 1 acks", `sleep ${MIN_SYNC_GAP_MS}`, "post 1 acks", "sleep 30000"]);
	});

	it("skips the floor at most once per 100 s: 3 skips and 15 floor syncs, 18 of the 20 per 5 minutes", async () => {
		expect(ACK_SKIP_WINDOW_MS).toBe(100_000);
		expect(300_000 / MIN_SYNC_GAP_MS + 300_000 / ACK_SKIP_WINDOW_MS).toBe(18);
	});

	it("skips the floor again once the window has passed", async () => {
		const events = await run(
			[
				{ commands: [learningPause()], nextSyncSeconds: 30 },
				{ commands: [], nextSyncSeconds: 30 },
				{ commands: [learningPause()], nextSyncSeconds: 30 },
				{ commands: [], nextSyncSeconds: 30 },
			],
			5,
			[0, 0, ACK_SKIP_WINDOW_MS],
		);
		expect(events).toEqual([
			"post 0 acks",
			"post 1 acks",
			"sleep 30000",
			"post 0 acks",
			"post 1 acks",
			"sleep 30000",
			"post 0 acks",
			"sleep 30000",
		]);
	});

	it("leaves a sync with no commands on the site's interval, never below the floor", async () => {
		expect(await run([{ commands: [], nextSyncSeconds: 45 }], 1)).toEqual(["post 0 acks", "sleep 45000"]);
		expect(await run([{ commands: [], nextSyncSeconds: 5 }], 1)).toEqual(["post 0 acks", `sleep ${MIN_SYNC_GAP_MS}`]);
		expect(await run([{ commands: [], nextSyncSeconds: 20 }], 1)).toEqual(["post 0 acks", "sleep 20000"]);
	});
});
