/**
 * The one offer of remote sync (PRO-08; D-64 "Sync stays opt-in per machine, with one prompt at `relay upgrade` and at
 * the start of the trial").
 *
 * WHAT THIS PROTECTS. Sync sends task titles off the machine, so "opt-in" has to mean opt-in: asked at most once, never
 * where nobody can answer, never again after either answer, and never turned on by anything but a yes. Every case here
 * is one of those, against a real scratch agent folder, so what is remembered is what a later command actually reads.
 *
 * Nothing reaches the network: `turnOn` is a stand-in, and the question is answered by the test rather than a terminal.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_NAME } from "../src/config.js";
import { readRemoteSettings, remoteSettingsPath, writeRemoteSettings } from "../src/core/fleet/remote-files.js";
import {
	offerRemoteSync,
	SYNC_QUESTION,
	SYNC_REFUSED_LINE,
	type SyncOfferPorts,
} from "../src/core/fleet/sync-offer.js";

let agentDir: string;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "relay-sync-offer-"));
});

afterEach(() => {
	rmSync(agentDir, { recursive: true, force: true });
});

interface Run {
	ports: SyncOfferPorts;
	lines: string[];
	asked: string[];
	turnOn: ReturnType<typeof vi.fn>;
}

/** The offer wired to a test: an answer given up front, and a `turnOn` that only records. */
function run(answer: boolean | undefined, options: { turnOn?: () => Promise<void> } = {}): Run {
	const lines: string[] = [];
	const asked: string[] = [];
	const turnOn = vi.fn(
		options.turnOn ??
			(async () => {
				const settings = await readRemoteSettings(agentDir);
				const { version: _version, ...rest } = settings;
				await writeRemoteSettings(agentDir, { ...rest, enabled: true });
			}),
	);
	return {
		ports: {
			agentDir,
			ask: async (question) => {
				asked.push(question);
				return answer;
			},
			log: (line) => lines.push(line),
			turnOn,
			now: () => 1_789_600_000_000,
		},
		lines,
		asked,
		turnOn,
	};
}

describe("the one sync offer", () => {
	it("asks once, turns sync on, and remembers the yes", async () => {
		const first = run(true);
		await expect(offerRemoteSync("upgrade", first.ports)).resolves.toEqual({ kind: "on" });

		expect(first.asked).toHaveLength(1);
		expect(first.asked[0]).toContain(SYNC_QUESTION);
		expect(first.turnOn).toHaveBeenCalledOnce();
		expect((await readRemoteSettings(agentDir)).enabled).toBe(true);
		expect((await readRemoteSettings(agentDir)).syncOffer).toEqual({ answer: "on", at: 1_789_600_000_000 });
		expect(first.lines.join("\n")).toContain(`${APP_NAME} remote off`);
	});

	it("takes a no as a plain no, says how to turn sync on later, and changes nothing", async () => {
		const first = run(false);
		await expect(offerRemoteSync("upgrade", first.ports)).resolves.toEqual({ kind: "no" });

		expect(first.turnOn).not.toHaveBeenCalled();
		const settings = await readRemoteSettings(agentDir);
		expect(settings.enabled).toBe(false);
		expect(settings.control).toBe(false);
		expect(settings.syncOffer).toEqual({ answer: "no", at: 1_789_600_000_000 });
		expect(first.lines).toEqual([SYNC_REFUSED_LINE]);
		expect(SYNC_REFUSED_LINE).toContain(`${APP_NAME} remote on`);
	});

	it("never asks again after either answer, at either moment", async () => {
		for (const [answer, remembered] of [
			[true, "on"],
			[false, "no"],
		] as const) {
			rmSync(agentDir, { recursive: true, force: true });
			agentDir = mkdtempSync(join(tmpdir(), "relay-sync-offer-"));

			await offerRemoteSync("upgrade", run(answer).ports);
			// Whatever the first answer was, sync is left where that answer put it before asking again.
			const settings = await readRemoteSettings(agentDir);
			const { version: _version, ...rest } = settings;
			await writeRemoteSettings(agentDir, { ...rest, enabled: false });

			for (const moment of ["upgrade", "trial"] as const) {
				const later = run(true);
				await expect(offerRemoteSync(moment, later.ports)).resolves.toEqual({
					kind: "answered",
					answer: remembered,
				});
				expect(later.asked).toEqual([]);
				expect(later.lines).toEqual([]);
				expect(later.turnOn).not.toHaveBeenCalled();
			}
		}
	});

	it("does not ask a machine that already syncs, and remembers nothing about it", async () => {
		await writeRemoteSettings(agentDir, { enabled: true, control: false });
		const later = run(true);

		await expect(offerRemoteSync("upgrade", later.ports)).resolves.toEqual({ kind: "already" });

		expect(later.asked).toEqual([]);
		expect(later.lines).toEqual([]);
		expect(later.turnOn).not.toHaveBeenCalled();
		// Nothing was written, so somebody who later turns sync off may still be offered it once.
		expect((await readRemoteSettings(agentDir)).syncOffer).toBeUndefined();
	});

	it("asks nobody at a terminal, and does not spend the one question on them", async () => {
		const silent = run(undefined);

		await expect(offerRemoteSync("upgrade", silent.ports)).resolves.toEqual({ kind: "nobody" });

		expect(silent.lines).toEqual([]);
		expect(silent.turnOn).not.toHaveBeenCalled();
		expect((await readRemoteSettings(agentDir)).syncOffer).toBeUndefined();

		// The first person at a terminal still gets the offer.
		const person = run(true);
		await expect(offerRemoteSync("upgrade", person.ports)).resolves.toEqual({ kind: "on" });
		expect(person.asked).toHaveLength(1);
	});

	it("says why each moment is asking, in the same question", async () => {
		const upgrade = run(false);
		await offerRemoteSync("upgrade", upgrade.ports);
		rmSync(agentDir, { recursive: true, force: true });
		agentDir = mkdtempSync(join(tmpdir(), "relay-sync-offer-"));
		const trial = run(false);
		await offerRemoteSync("trial", trial.ports);

		expect(upgrade.asked[0]).toContain("Your plan comes with a control room");
		expect(trial.asked[0]).toContain("Your Pro trial has started");
		for (const asked of [upgrade.asked[0], trial.asked[0]]) {
			expect(asked).toContain(SYNC_QUESTION);
			// The question says what is not sent, every time it is asked.
			expect(asked).toContain("Never a brief, a log, a diff, a file path, a command, a report or a prompt.");
		}
	});

	it("leaves sync off when turning it on is refused, and does not ask again", async () => {
		const refused = run(true, {
			turnOn: async () => {
				throw new Error("Sign in to Relay first.");
			},
		});

		const outcome = await offerRemoteSync("upgrade", refused.ports);

		expect(outcome).toEqual({ kind: "failed", reason: "Sign in to Relay first." });
		const settings = await readRemoteSettings(agentDir);
		expect(settings.enabled).toBe(false);
		// The answer recorded is the one that is true: sync is off.
		expect(settings.syncOffer?.answer).toBe("no");
		expect(refused.lines.join("\n")).toContain("Sign in to Relay first.");
		expect(refused.lines.join("\n")).toContain(SYNC_REFUSED_LINE);
	});

	it("keeps the label and the control switch when it remembers an answer", async () => {
		await writeRemoteSettings(agentDir, { enabled: false, control: true, label: "build box" });

		await offerRemoteSync("trial", run(false).ports);

		const settings = await readRemoteSettings(agentDir);
		expect(settings.label).toBe("build box");
		expect(settings.control).toBe(true);
		expect(settings.syncOffer?.answer).toBe("no");
	});

	it("reads a damaged record as no answer, so the offer is made rather than one invented", async () => {
		for (const written of [
			{ enabled: false, control: false, syncOffer: { answer: "maybe", at: 1 } },
			{ enabled: false, control: false, syncOffer: "no" },
			{ enabled: false, control: false, syncOffer: null },
		]) {
			await writeFile(remoteSettingsPath(agentDir), JSON.stringify({ version: 1, ...written }), "utf8");
			expect((await readRemoteSettings(agentDir)).syncOffer).toBeUndefined();
			const asked = run(false);
			await expect(offerRemoteSync("upgrade", asked.ports)).resolves.toEqual({ kind: "no" });
			expect(asked.asked).toHaveLength(1);
		}
	});

	it("takes an answer without a time as answered all the same", async () => {
		await writeFile(
			remoteSettingsPath(agentDir),
			JSON.stringify({ version: 1, enabled: false, control: false, syncOffer: { answer: "no" } }),
			"utf8",
		);
		const later = run(true);
		await expect(offerRemoteSync("trial", later.ports)).resolves.toEqual({ kind: "answered", answer: "no" });
		expect(later.asked).toEqual([]);
	});

	it("writes nothing else into remote.json", async () => {
		await offerRemoteSync("upgrade", run(false).ports);
		const written = JSON.parse(await readFile(remoteSettingsPath(agentDir), "utf8")) as Record<string, unknown>;
		expect(Object.keys(written).sort()).toEqual(["control", "enabled", "syncOffer", "version"]);
	});
});
