/**
 * `relay doctor` shows this Relay's installs, service, lock, versions, sign-ins and logs, and names each problem in
 * one sentence with the command that fixes it (decisions 21, 22).
 */

import { describe, expect, it } from "vitest";
import { type DoctorFacts, diagnose, formatDoctor } from "../src/cli/doctor-command.js";
import type { RelayInstall } from "../src/cli/relay-installs.js";

const strip = (text: string) => text.replace(/\u001b\[[0-9;]*m/gu, "");

const native: RelayInstall = {
	kind: "native",
	command: "/Users/x/.relay/bin/relay",
	target: "/Users/x/.relay/versions/0.6.126/relay",
	version: "0.6.126",
	current: true,
	pathRank: 0,
};
const npm: RelayInstall = {
	kind: "npm",
	command: "/opt/homebrew/bin/relay",
	target: "/opt/homebrew/lib/node_modules/relay-worker/dist/bundle/cli.js",
	version: "0.6.123",
	packageName: "relay-worker",
	packageDir: "/opt/homebrew/lib/node_modules/relay-worker",
	npmPrefix: "/opt/homebrew",
	current: false,
	pathRank: 1,
};

function facts(overrides: Partial<DoctorFacts> = {}): DoctorFacts {
	return {
		clientVersion: "0.6.126",
		installs: [native],
		service: {
			socketPath: "/tmp/relay-501/daemon.sock",
			state: "listening",
			version: "0.6.126",
			pid: 42,
			sessions: 1,
			busy: 0,
		},
		account: { state: "signed-in", login: "relayevals" },
		agents: [
			{ name: "claude", installed: true, signedIn: true, plan: "Claude Max" },
			{ name: "codex", installed: true, signedIn: true, plan: "ChatGPT" },
		],
		logs: { client: "/tmp/logs/client-errors.log", daemon: "/tmp/logs/daemon.sock.1.log" },
		...overrides,
	};
}

describe("relay doctor", () => {
	it("says nothing is wrong on a healthy machine, and shows every part", () => {
		const report = formatDoctor(facts(), diagnose(facts())).map(strip);
		expect(diagnose(facts())).toEqual([]);
		for (const label of ["installs", "service", "socket", "lock", "versions", "sign-ins", "logs"]) {
			expect(report.some((line) => line.startsWith(label))).toBe(true);
		}
		expect(report.join("\n")).toContain("running v0.6.126 (pid 42) · 1 chat");
		expect(report.join("\n")).toContain("Relay ✓ relayevals · claude ✓ Claude Max · codex ✓ ChatGPT");
		expect(report.at(-1)).toBe("✓ Nothing to fix.");
	});

	it("names the founder's state: a stuck service and a second npm copy, each with what --fix does", () => {
		const stuck = facts({
			installs: [native, npm],
			service: {
				socketPath: "/tmp/relay-501/daemon.sock",
				state: "stuck",
				owner: {
					pid: 1175,
					appVersion: "0.6.124",
					phase: "owner",
					socketPath: "/tmp/relay-501/daemon.sock",
					agentDir: "/Users/x/.relay/agent",
					updatedAt: "2026-10-31T19:20:54.575Z",
					alive: true,
				},
			},
		});
		const problems = diagnose(stuck);
		expect(problems.map((problem) => problem.id)).toEqual(["stuck-service", "second-install"]);
		expect(problems.every((problem) => problem.fix)).toBe(true);
		const text = formatDoctor(stuck, problems).map(strip).join("\n");
		expect(text).toContain("stuck · v0.6.124 (pid 1175) holds the lock and does not answer");
		expect(text).toContain("held by pid 1175 · v0.6.124 · owner since 2026-10-31 19:20 UTC");
		expect(text).toContain("relay doctor --fix will end pid 1175 so a new service can start.");
		expect(text).toContain("relay doctor --fix will remove it (npm uninstall -g relay-worker).");
		expect(text).toContain("Run relay doctor --fix to fix them.");
	});

	it("never offers to replace a newer service; an older idle one is restarted, a busy one is left to the person", () => {
		const newer = diagnose(facts({ service: { socketPath: "s", state: "listening", version: "0.6.127" } }))[0];
		expect(newer?.id).toBe("newer-service");
		expect(newer?.fix).toBeUndefined();
		expect(
			diagnose(facts({ service: { socketPath: "s", state: "listening", version: "0.6.125", busy: 0 } }))[0],
		).toMatchObject({ id: "older-service", fix: "restart it with v0.6.126" });
		const busy = diagnose(
			facts({ service: { socketPath: "s", state: "listening", version: "0.6.125", busy: 2 } }),
		)[0];
		expect(busy).toMatchObject({ id: "older-service", command: "relay shutdown" });
		expect(busy?.fix).toBeUndefined();
	});

	it("asks the person to sign in when the Relay account is signed out", () => {
		const problems = diagnose(facts({ account: { state: "signed-out" } }));
		expect(problems).toEqual([expect.objectContaining({ id: "signed-out", command: "relay login" })]);
		expect(
			formatDoctor(facts({ account: { state: "signed-out" } }), problems)
				.map(strip)
				.join("\n"),
		).toContain("This machine is not signed in to Relay. Run relay login.");
	});
});
