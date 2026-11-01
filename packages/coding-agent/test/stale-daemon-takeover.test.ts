import { describe, expect, it, vi } from "vitest";
import type { RunningDaemonProbe } from "../src/cli/daemon-launch.js";
import type { DaemonUpdateRestartStatus } from "../src/cli/daemon-update-restart.js";
import { type StaleDaemonTakeoverDeps, takeOverStaleDaemon } from "../src/cli/stale-daemon-takeover.js";
import type { SessionSummary } from "../src/modes/daemon/daemon-session-list.js";
import { comparePackageVersions } from "../src/utils/version-check.js";

const SOCKET = "/tmp/relay-test/daemon.sock";

function busyProbe(): RunningDaemonProbe {
	const busy = {
		id: "a1",
		activeSessionId: "a1",
		lifecycle: "live",
		activity: "working",
		isSessionActive: true,
		isStreaming: true,
		isCompacting: false,
		attachedClients: 0,
	} as unknown as SessionSummary;
	return { reachable: true, activeSessions: [busy] };
}

function status(phase: DaemonUpdateRestartStatus["phase"], message?: string): DaemonUpdateRestartStatus {
	return {
		version: 1,
		requestId: "r",
		socketPath: SOCKET,
		phase,
		coordinator: { pid: 1 },
		counts: { total: 1, restored: phase === "complete" ? 1 : 0, resumed: phase === "complete" ? 1 : 0, failed: 0 },
		...(message ? { message } : {}),
		startedAt: "now",
		updatedAt: "now",
	};
}

function deps(overrides: Partial<StaleDaemonTakeoverDeps> = {}): StaleDaemonTakeoverDeps & {
	printed: string[];
	errors: string[];
} {
	const printed: string[] = [];
	const errors: string[] = [];
	return {
		appName: "relay",
		clientVersion: "0.6.106",
		isTTY: true,
		probe: vi.fn(async () => busyProbe()),
		confirm: vi.fn(async (_question: string, defaultYes: boolean) => defaultYes),
		restartWithSessions: vi.fn(async () => status("complete")),
		stop: vi.fn(async () => true),
		print: (line) => printed.push(line),
		printError: (line) => errors.push(line),
		compareVersions: comparePackageVersions,
		printed,
		errors,
		...overrides,
	};
}

describe("taking over a busy daemon from another version", () => {
	it("restarts it with this version and brings the sessions back when the user presses Enter", async () => {
		const d = deps();
		await expect(takeOverStaleDaemon(SOCKET, "0.6.103", d)).resolves.toEqual({ kind: "replaced" });
		expect(d.confirm).toHaveBeenCalledWith(
			"The background service from relay v0.6.103 is running 1 busy session. Restart it with v0.6.106? Busy work pauses and picks up again after the restart.",
			true,
		);
		expect(d.restartWithSessions).toHaveBeenCalledWith(SOCKET);
		expect(d.stop).not.toHaveBeenCalled();
		expect(d.printed).toEqual([
			"Restarting the background service...",
			"Restored 1 session.",
			"Resumed 1 interrupted session.",
		]);
	});

	it("leaves it running when the user says no", async () => {
		const d = deps({ confirm: vi.fn(async () => false) });
		await expect(takeOverStaleDaemon(SOCKET, "0.6.103", d)).resolves.toEqual({ kind: "exit", code: 1 });
		expect(d.restartWithSessions).not.toHaveBeenCalled();
		expect(d.stop).not.toHaveBeenCalled();
	});

	it("only offers a lossy stop after the restart failed, and defaults to keeping the work", async () => {
		const d = deps({
			restartWithSessions: vi.fn(async () => status("failed", "prepare refused")),
		});
		await expect(takeOverStaleDaemon(SOCKET, "0.6.103", d)).resolves.toEqual({ kind: "exit", code: 1 });
		expect(d.confirm).toHaveBeenLastCalledWith(
			"Stop it anyway? Its busy work is interrupted and not resumed.",
			false,
		);
		expect(d.stop).not.toHaveBeenCalled();
		expect(d.errors).toContain("Could not restart it with your sessions (prepare refused).");
	});

	it("stops it when the restart failed and the user confirms", async () => {
		const confirm = vi.fn(async () => true);
		const d = deps({ confirm, restartWithSessions: vi.fn(async () => Promise.reject(new Error("boom"))) });
		await expect(takeOverStaleDaemon(SOCKET, "0.6.103", d)).resolves.toEqual({ kind: "replaced" });
		expect(d.stop).toHaveBeenCalledWith(SOCKET);
	});

	it("never downgrades a newer busy daemon from an older client", async () => {
		const d = deps({ clientVersion: "0.6.102" });
		await expect(takeOverStaleDaemon(SOCKET, "0.6.103", d)).resolves.toEqual({ kind: "exit", code: 1 });
		expect(d.confirm).not.toHaveBeenCalled();
		expect(d.restartWithSessions).not.toHaveBeenCalled();
		expect(d.errors[0]).toContain('this relay is older (v0.6.102). Run "relay doctor --fix"');
	});

	it("never stops a newer idle daemon either: two installs used to take turns replacing each other's service", async () => {
		const d = deps({ clientVersion: "0.6.123", probe: vi.fn(async () => ({ reachable: true, activeSessions: [] })) });
		await expect(takeOverStaleDaemon(SOCKET, "0.6.125", d)).resolves.toEqual({ kind: "exit", code: 1 });
		expect(d.stop).not.toHaveBeenCalled();
		expect(d.errors[0]).toContain("relay v0.6.125 is running in the background");
	});

	it("does not prompt without a terminal", async () => {
		const d = deps({ isTTY: false });
		await expect(takeOverStaleDaemon(SOCKET, "0.6.103", d)).resolves.toEqual({ kind: "exit", code: 1 });
		expect(d.confirm).not.toHaveBeenCalled();
		expect(d.restartWithSessions).not.toHaveBeenCalled();
	});

	it("proceeds when the daemon has gone away in the meantime", async () => {
		const d = deps({ probe: vi.fn(async () => ({ reachable: false }) as const) });
		await expect(takeOverStaleDaemon(SOCKET, "0.6.103", d)).resolves.toEqual({ kind: "replaced" });
		expect(d.confirm).not.toHaveBeenCalled();
	});
});
