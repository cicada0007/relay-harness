/**
 * The interactive chat waits at most 5 seconds for the background service, then says why in one sentence and runs
 * in the terminal (a long TMPDIR once left the screen blank forever).
 */

import { describe, expect, it } from "vitest";
import { StaleDaemonError } from "../src/cli/daemon-launch.js";
import {
	daemonUnavailableNotice,
	INTERACTIVE_DAEMON_WAIT_MS,
	waitForInteractiveDaemon,
} from "../src/cli/daemon-startup-wait.js";

const LOCAL_PATH = /(?:^|[\s(])(?:\/|~\/|[A-Za-z]:\\)[^\s]*/u;

describe("waitForInteractiveDaemon", () => {
	it("waits 5 seconds by default", () => {
		expect(INTERACTIVE_DAEMON_WAIT_MS).toBe(5000);
	});

	it("is ready when the service answers in time", async () => {
		await expect(waitForInteractiveDaemon(Promise.resolve(), 1000)).resolves.toEqual({ kind: "ready" });
	});

	it("gives up after the wait when the service never answers, and never rejects", async () => {
		const started = Date.now();
		const outcome = await waitForInteractiveDaemon(new Promise<void>(() => {}), 50);
		expect(outcome).toMatchObject({ kind: "unavailable", why: "slow" });
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("reports a failed start, keeping the error as detail for the log", async () => {
		const outcome = await waitForInteractiveDaemon(
			Promise.reject(new Error("connect EINVAL /var/folders/zz/T/relay-501/daemon.sock")),
			1000,
		);
		expect(outcome.kind).toBe("unavailable");
		if (outcome.kind === "unavailable") {
			expect(outcome.why).toBe("failed");
			expect(outcome.detail).toContain("connect EINVAL");
		}
	});

	it("keeps waiting past the first wait while a start it made is still under way, up to the ceiling", async () => {
		let resolveReady!: () => void;
		const ready = new Promise<void>((resolve) => {
			resolveReady = resolve;
		});
		setTimeout(() => resolveReady(), 120);
		await expect(waitForInteractiveDaemon(ready, 30, { stillStarting: () => true, maxMs: 2000 })).resolves.toEqual({
			kind: "ready",
		});
	});

	it("still gives up at the ceiling when the start never finishes", async () => {
		const started = Date.now();
		const outcome = await waitForInteractiveDaemon(new Promise<void>(() => {}), 30, {
			stillStarting: () => true,
			maxMs: 150,
		});
		expect(outcome).toMatchObject({ kind: "unavailable", why: "slow" });
		expect(Date.now() - started).toBeLessThan(1500);
	});

	it("hands an older service back for the takeover, as before", async () => {
		const stale = new StaleDaemonError("/tmp/relay-501/daemon.sock");
		await expect(waitForInteractiveDaemon(Promise.reject(stale), 1000)).resolves.toEqual({
			kind: "stale",
			error: stale,
		});
	});
});

describe("daemonUnavailableNotice", () => {
	it("is one plain sentence with no path, error text or jargon", () => {
		for (const why of ["slow", "failed"] as const) {
			const notice = daemonUnavailableNotice(why);
			expect(notice).not.toMatch(LOCAL_PATH);
			expect(notice).not.toMatch(/daemon|socket|EINVAL|Error|\n/u);
			expect(notice.endsWith(".")).toBe(true);
			expect(notice).toContain("runs in this terminal");
			// Decision 21: the command that shows why.
			expect(notice).toContain("relay doctor");
		}
	});
});
