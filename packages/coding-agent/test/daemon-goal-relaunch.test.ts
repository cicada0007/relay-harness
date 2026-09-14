import { describe, expect, it } from "vitest";
import {
	DAEMON_WORKER_RESUME_GOAL_ENV,
	type DaemonWorkerDescriptor,
} from "../src/modes/daemon/daemon-worker-protocol.js";
import {
	GOAL_RELAUNCH_DELAYS_MS,
	GOAL_RELAUNCH_WINDOW_MS,
	goalRelaunchCommand,
	nextGoalRelaunch,
	rootGoalWasActive,
} from "../src/modes/daemon/goal-relaunch.js";

function descriptor(overrides: Partial<DaemonWorkerDescriptor> = {}): DaemonWorkerDescriptor {
	return {
		version: 2,
		workerId: "worker-1",
		pid: 1,
		socketPath: "/tmp/worker.sock",
		recoveryJournalPath: "/tmp/worker.recovery.jsonl",
		supervisorSocketPath: "/tmp/supervisor.sock",
		authenticationToken: "token",
		rootActiveSessionId: "active-root",
		createdAt: "2026-09-14T00:00:00.000Z",
		updatedAt: "2026-09-14T00:00:00.000Z",
		lifecycle: "recovering",
		createCommand: { type: "create", sessionPath: "/sessions/root.jsonl" },
		consecutiveFailures: 0,
		cwd: "/work/repo",
		sessionDir: "/sessions",
		...overrides,
	};
}

describe("goal worker relaunch policy", () => {
	it("backs off, stops after five relaunches in an hour, and allows another once the oldest leaves the window", () => {
		const now = Date.parse("2026-09-14T12:00:00.000Z");
		let relaunchedAt: string[] | undefined;
		const delays: number[] = [];
		for (let index = 0; index < GOAL_RELAUNCH_DELAYS_MS.length; index++) {
			const next = nextGoalRelaunch(relaunchedAt, now + index * 1000);
			if (!next) throw new Error(`relaunch ${index + 1} was refused`);
			delays.push(next.delayMs);
			relaunchedAt = next.relaunchedAt;
		}

		expect(delays).toEqual([...GOAL_RELAUNCH_DELAYS_MS]);
		expect(nextGoalRelaunch(relaunchedAt, now + 10_000)).toBeUndefined();
		expect(nextGoalRelaunch(relaunchedAt, now + GOAL_RELAUNCH_WINDOW_MS + 500)?.delayMs).toBe(
			GOAL_RELAUNCH_DELAYS_MS[4],
		);
		expect(nextGoalRelaunch(["not a time"], now)?.delayMs).toBe(GOAL_RELAUNCH_DELAYS_MS[0]);
	});

	it("relaunches only for a goal the root session reported, not a child's", () => {
		const record = { version: 1 as const, sessionId: "s", busy: false, operation: "turn_end", recordedAt: "" };

		expect(rootGoalWasActive([{ ...record, activeSessionId: "active-child", goalActive: true }], "active-root")).toBe(
			false,
		);
		expect(rootGoalWasActive([{ ...record, activeSessionId: "active-root" }], "active-root")).toBe(false);
		expect(rootGoalWasActive([{ ...record, activeSessionId: "active-root", goalActive: true }], "active-root")).toBe(
			true,
		);
	});

	it("reopens the root session in its own directory and asks the new worker to resume the goal", () => {
		expect(goalRelaunchCommand(descriptor())).toEqual({
			type: "create",
			sessionPath: "/sessions/root.jsonl",
			config: { cwd: "/work/repo", sessionDir: "/sessions" },
			launchEnv: { [DAEMON_WORKER_RESUME_GOAL_ENV]: "1" },
		});
		expect(goalRelaunchCommand(descriptor({ cwd: undefined }))).toBeUndefined();
		expect(goalRelaunchCommand(descriptor({ createCommand: { type: "create", noSession: true } }))).toBeUndefined();
	});
});
