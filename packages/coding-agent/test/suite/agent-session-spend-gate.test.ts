/**
 * Sign in after $20 of work (D-71) inside a session: each priced message counts as it ends, telemetry or not;
 * check-ins wait while the gate holds; and an SDK program's new prompt meets the gate, never its follow-ups.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage } from "@relay/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpendGateRefusal } from "../../src/core/agent-session.js";
import type { AgentCronJob } from "../../src/core/cron-jobs.js";
import { readSpendLedger, spendLedgerPath } from "../../src/core/relay-account/spend.js";
import { createHarness, getAssistantTexts, type Harness } from "./harness.js";

function priced(text: string, costUsd: number): AssistantMessage {
	const message = fauxAssistantMessage(text);
	return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: costUsd } } };
}

function seed(agentDir: string, totalUsd: number): void {
	const since = new Date(Date.now() - 86_400_000).toISOString();
	writeFileSync(
		spendLedgerPath(agentDir),
		JSON.stringify({ v: 1, totalUsd, countedSince: since, backfilledAt: since }),
	);
}

const heartbeat: AgentCronJob = {
	id: "heartbeat-1",
	status: "active",
	source: "heartbeat",
	activeSessionId: "active-1",
	sessionId: "session-1",
	sessionFile: "/tmp/session.jsonl",
	cwd: "/tmp/project",
	prompt: "Check whether the long-running task needs another step.",
	schedule: { kind: "interval", expression: "every 5m", intervalMs: 300_000 },
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
	nextRunAt: "2026-01-01T00:05:00.000Z",
	runCount: 2,
} as AgentCronJob;

describe("AgentSession and the spend gate", () => {
	const harnesses: Harness[] = [];
	const dirs: string[] = [];
	const stdinTty = process.stdin.isTTY;

	afterEach(() => {
		Object.defineProperty(process.stdin, "isTTY", { value: stdinTty, configurable: true });
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
	});

	function agentDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "relay-session-spend-"));
		dirs.push(dir);
		return dir;
	}

	it("counts each priced message as it ends, with telemetry off", async () => {
		vi.stubEnv("DO_NOT_TRACK", "1");
		vi.stubEnv("RELAY_TELEMETRY", "0");
		const dir = agentDir();
		const harness = await createHarness({ agentDir: dir, settings: { telemetry: false } as never });
		harnesses.push(harness);
		harness.setResponses([priced("one", 1.25), priced("two", 2.5)]);

		await harness.session.prompt("first");
		await harness.session.prompt("second");

		expect(readSpendLedger(dir)?.totalUsd).toBe(3.75);
	});

	it("counts nothing for a session with no agent directory of its own, as a test's", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([priced("one", 5)]);
		await harness.session.prompt("first");
		expect(getAssistantTexts(harness)).toEqual(["one"]);
	});

	it("never stops work already running: a turn that crosses $20 finishes", async () => {
		const dir = agentDir();
		seed(dir, 19.5);
		const harness = await createHarness({ agentDir: dir });
		harnesses.push(harness);
		harness.setResponses([priced("crosses", 1), priced("still going", 1)]);
		await harness.session.prompt("go");
		expect(getAssistantTexts(harness)).toEqual(["crosses"]);
		expect(readSpendLedger(dir)?.totalUsd).toBe(20.5);
	});

	it("holds a scheduled check-in back while the gate holds", async () => {
		const dir = agentDir();
		seed(dir, 25);
		const harness = await createHarness({ agentDir: dir });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("checked in")]);

		await harness.session.promptHeartbeat(heartbeat);
		await harness.session.waitForIdle();

		expect(getAssistantTexts(harness)).toEqual([]);
		expect(readSpendLedger(dir)?.checkInsPausedAt).toBeDefined();
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("SDK: refuses a new prompt with a person at a terminal, with the two lines", async () => {
		const dir = agentDir();
		seed(dir, 25);
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		vi.stubEnv("CI", "");
		vi.stubEnv("GITHUB_ACTIONS", "");
		const harness = await createHarness({ agentDir: dir });
		harnesses.push(harness);
		(harness.session as unknown as { _spendGate: string })._spendGate = "auto";
		harness.setResponses([fauxAssistantMessage("never")]);

		await expect(harness.session.prompt("go")).rejects.toThrow(SpendGateRefusal);
		await expect(harness.session.prompt("go")).rejects.toThrow(
			"You've done $20 of work with Relay on this machine, so it's time to sign in.\nRun relay login once at a terminal, then run this again.",
		);
		expect(getAssistantTexts(harness)).toEqual([]);
	});

	it("SDK: warns once on stderr with nobody there, and runs", async () => {
		const dir = agentDir();
		seed(dir, 25);
		Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
		vi.stubEnv("CI", "true");
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const harness = await createHarness({ agentDir: dir });
		harnesses.push(harness);
		(harness.session as unknown as { _spendGate: string })._spendGate = "auto";
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);

		await harness.session.prompt("go");
		await harness.session.prompt("again");

		expect(getAssistantTexts(harness)).toEqual(["one", "two"]);
		const warnings = stderr.mock.calls.filter(([text]) => String(text).startsWith("Relay: you've done $20"));
		expect(warnings).toHaveLength(1);
	});
});
