/**
 * `relay telemetry show` (decision 6): it prints exactly what is waiting to be sent, the installer's count included,
 * says whether the notice was shown (nothing goes before it), names what turned the counts off, and sends nothing.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatTelemetryShow, runTelemetryCommand, telemetryOffReason } from "../src/cli/telemetry-command.js";
import {
	configureUsageCounts,
	countBlocked,
	INSTALL_COUNTS_FILE,
	markCountsNoticeShown,
	producerOf,
	resetUsageCountsForTests,
} from "../src/core/counts/sender.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { getOrCreateTelemetryInstallationId } from "../src/core/telemetry.js";

const URL = "http://127.0.0.1:9/api/t";
const dirs: string[] = [];
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "rt-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	resetUsageCountsForTests();
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

async function show(agentDir: string, env: NodeJS.ProcessEnv, settings = SettingsManager.inMemory(), args = ["show"]) {
	const lines: string[] = [];
	const code = await runTelemetryCommand(args, { agentDir, env, settings, log: (line) => lines.push(line) });
	return { code, lines, text: lines.join("\n") };
}

describe("relay telemetry show", () => {
	it("prints every waiting count in the exact JSON that will be sent, the installer's first, before the notice", async () => {
		const agentDir = scratch();
		const env = { RELAY_COUNTS_URL: URL };
		writeFileSync(
			join(agentDir, INSTALL_COUNTS_FILE),
			`${JSON.stringify({ name: "relay.installed", version: "0.6.122", platform: "darwin", code: "NEW", at: Date.now() - 5000 })}\n`,
		);
		configureUsageCounts({ agentDir, env, settings: SettingsManager.inMemory() });
		countBlocked("PROVIDER_RATE_LIMIT");
		const { code, lines, text } = await show(agentDir, env);
		expect(code).toBe(0);
		const producer = producerOf(getOrCreateTelemetryInstallationId(agentDir));
		expect(lines[0]).toBe("Anonymous counts: on · off any time: relay telemetry off, or DO_NOT_TRACK=1");
		expect(text).toContain(`  sent to     ${URL}`);
		expect(text).toContain(`  named       ${producer.slice(0, 8)}…${producer.slice(-4)}`);
		expect(text).toContain("  notice      not shown yet · nothing is sent until it is");
		expect(text).toContain("never your code, paths, prompts, logins");
		expect(text).toContain("Waiting to be sent (2), exactly as each will be sent:");
		const sent = lines.filter((line) => line.startsWith("  {")).map((line) => JSON.parse(line));
		expect(sent).toEqual([
			{
				producer,
				name: "relay.blocked",
				version: expect.any(String),
				platform: expect.any(String),
				code: "PROVIDER_RATE_LIMIT",
			},
			{ producer, name: "relay.installed", version: "0.6.122", platform: "darwin", code: "NEW" },
		]);
		markCountsNoticeShown({ agentDir, env, settings: SettingsManager.inMemory() });
		expect((await show(agentDir, env)).text).toMatch(/notice {6}shown \d{4}-\d{2}-\d{2} · counts go in batches/u);
	});

	it("names what turned the counts off, and shows nothing waiting", async () => {
		const agentDir = scratch();
		const { text } = await show(agentDir, { RELAY_COUNTS_URL: URL, DO_NOT_TRACK: "1" });
		expect(text).toContain("Anonymous counts: off (DO_NOT_TRACK=1) · nothing is counted or sent");
		expect(text).toContain("on again: relay telemetry on, and unset DO_NOT_TRACK");
		expect(text).not.toContain("Waiting to be sent");
		const settings = SettingsManager.inMemory();
		settings.setTelemetryEnabled(false);
		expect(telemetryOffReason({}, settings)).toBe("relay telemetry off");
		expect(telemetryOffReason({ RELAY_TELEMETRY: "0" }, SettingsManager.inMemory())).toBe("RELAY_TELEMETRY=0");
		expect(telemetryOffReason({ RELAY_OFFLINE: "1" }, SettingsManager.inMemory())).toBe("RELAY_OFFLINE=1");
		expect(telemetryOffReason({}, SettingsManager.inMemory())).toBeUndefined();
	});

	it("on and off change the setting, and say when an environment variable still wins", async () => {
		const agentDir = scratch();
		const settings = SettingsManager.inMemory();
		const off = await show(agentDir, {}, settings, ["off"]);
		expect(off.text).toBe("Anonymous counts are off on this machine. Nothing more is counted or sent.");
		expect(settings.getTelemetryEnabled()).toBe(false);
		const still = await show(agentDir, { DO_NOT_TRACK: "1" }, settings, ["on"]);
		expect(still.text).toBe("Turned on in settings, but DO_NOT_TRACK=1 still keeps them off.");
		expect(settings.getTelemetryEnabled()).toBe(true);
		expect((await show(agentDir, {}, settings, ["bogus"])).code).toBe(2);
	});

	it("--json carries the same facts", async () => {
		const agentDir = scratch();
		const lines: string[] = [];
		await runTelemetryCommand(["show", "--json"], {
			agentDir,
			env: { RELAY_COUNTS_URL: URL },
			settings: SettingsManager.inMemory(),
			log: (line) => lines.push(line),
		});
		const parsed = JSON.parse(lines.join("\n"));
		expect(parsed).toMatchObject({ on: true, endpoint: URL, waiting: [] });
		expect(parsed.producer).toMatch(/^[0-9a-f]{64}$/u);
	});

	it("formats an empty outbox", () => {
		expect(formatTelemetryShow({ on: true, endpoint: URL, waiting: [] }).at(-1)).toBe("Waiting to be sent: nothing.");
	});
});
