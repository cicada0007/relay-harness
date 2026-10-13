/**
 * The anonymous counts (D-72) a session makes: a day of use only when a person sends a prompt, the first answer this
 * install got, spend milestones, and the provider error that ended a turn after its retries, never one a retry fixed.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage } from "@relay/ai";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.js";
import { createAgentSessionFromServices, createAgentSessionServices } from "../../src/core/agent-session-services.js";
import { establishCountsBaseline } from "../../src/core/counts/sender.js";
import type { AgentCronJob } from "../../src/core/cron-jobs.js";
import { spendLedgerPath } from "../../src/core/relay-account/spend.js";
import { SessionManager } from "../../src/core/session-manager.js";
import { SettingsManager } from "../../src/core/settings-manager.js";
import { InProcessAgentConnection } from "../../src/modes/agent-connection/in-process-agent-connection.js";
import { countInto, stopCounting } from "../counts-helper.js";
import { createHarness, type Harness } from "./harness.js";

/** The connection a mode drives, over a harness's session: what a person's prompt goes through. */
function connectionTo(harness: Harness): InProcessAgentConnection {
	return new InProcessAgentConnection({
		session: harness.session,
		setRebindSession: () => {},
		setBeforeSessionInvalidate: () => {},
		dispose: async () => {},
	} as unknown as AgentSessionRuntime);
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

function priced(text: string, costUsd: number): AssistantMessage {
	const message = fauxAssistantMessage(text);
	return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: costUsd } } };
}

function failure(errorMessage: string, kind?: string): AssistantMessage {
	return {
		...fauxAssistantMessage("", { stopReason: "error", errorMessage }),
		...(kind ? { diagnostics: [{ type: "provider_stream_failure", timestamp: Date.now(), details: { kind } }] } : {}),
	};
}

describe("a session's anonymous counts", () => {
	const harnesses: Harness[] = [];
	const dirs: string[] = [];

	afterEach(() => {
		stopCounting();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
	});

	async function session(options: Parameters<typeof createHarness>[0] = {}) {
		const agentDir = mkdtempSync(join(tmpdir(), "rcs-"));
		dirs.push(agentDir);
		const counts = countInto(agentDir);
		const harness = await createHarness({ agentDir, ...options });
		harnesses.push(harness);
		return { harness, counts, agentDir };
	}

	it("a person's prompts: one day, the first answer, and each milestone the answers cross", async () => {
		const { harness, counts, agentDir } = await session();
		establishCountsBaseline(false, { agentDir });
		harness.setResponses([priced("one", 0.6), priced("two", 0.7), priced("three", 4.5)]);
		const connection = connectionTo(harness);
		await connection.promptAndWait("first");
		await connection.promptAndWait("second");
		await connection.promptAndWait("third");
		expect(counts()).toEqual([
			"relay.hello:NEW",
			"relay.day:OTHER",
			"relay.first_reply",
			"relay.spend",
			"relay.spend",
		]);
	});

	it("a session that counts nothing for this machine (a test's own) counts nothing here either", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "rcs-"));
		dirs.push(agentDir);
		const counts = countInto(agentDir);
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("hi")]);
		await harness.session.prompt("hello");
		expect(counts()).toEqual([]);
	});

	it("a session whose client turned telemetry off counts nothing, whatever the daemon's own environment says", async () => {
		const { harness, counts } = await session({ settings: { retry: { enabled: false } } });
		harness.session.disableUsageCounts();
		harness.setResponses([priced("one", 2), failure("401 invalid x-api-key", "auth")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		expect(counts()).toEqual([]);
	});

	it("NO DAY FROM INSIDE THE SESSION: a check-in, a goal and its continuations, a prompt no person sent", async () => {
		const { harness, counts } = await session();
		harness.setResponses([
			fauxAssistantMessage("checked"),
			fauxAssistantMessage("working on the goal"),
			fauxAssistantMessage("still working"),
			fauxAssistantMessage("more"),
			fauxAssistantMessage("internal"),
		]);
		await harness.session.promptHeartbeat(heartbeat);
		await harness.session.waitForIdle();
		await harness.session.prompt("/goal do work");
		await harness.session.waitForIdle();
		await harness.session.prompt("an extension's own prompt");
		expect(counts().filter((name) => name.startsWith("relay.day"))).toEqual([]);
		expect(counts()).toContain("relay.first_reply");
	});

	it("an SDK program's own prompt is a person's", async () => {
		const { harness, counts } = await session();
		(harness.session as unknown as { _spendGate: string })._spendGate = "auto";
		harness.setResponses([fauxAssistantMessage("hi")]);
		await harness.session.prompt("hello");
		expect(counts().filter((name) => name.startsWith("relay.day"))).toEqual(["relay.day:OTHER"]);
	});

	it("NO DAY FOR A SESSION BEING MADE OR RESTORED: opening Relay is not using it", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "rcs-"));
		dirs.push(agentDir);
		const counts = countInto(agentDir);
		const services = await createAgentSessionServices({
			cwd: agentDir,
			agentDir,
			settingsManager: SettingsManager.inMemory({ telemetry: { noticeShown: true } }),
			resourceLoaderOptions: { noPromptTemplates: true, noThemes: true },
		});
		const sessionDir = join(agentDir, "sessions");
		const first = await createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.create(agentDir, sessionDir),
		});
		first.session.sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() });
		const file = first.session.sessionManager.getSessionFile();
		first.session.dispose();
		const restored = await createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.open(file as string, sessionDir),
		});
		restored.session.dispose();
		expect(counts().filter((name) => name.startsWith("relay.day"))).toEqual([]);
	});

	it("THE PROVIDER ERROR THAT ENDED THE TURN, after its retries", async () => {
		const { harness, counts } = await session({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
		});
		harness.setResponses([
			failure("401 invalid x-api-key", "auth"),
			failure("401 invalid x-api-key", "auth"),
			failure("401 invalid x-api-key", "auth"),
		]);
		await harness.session.prompt("hello");
		expect(counts().filter((name) => name.startsWith("relay.blocked"))).toEqual(["relay.blocked:PROVIDER_AUTH"]);
	});

	it("never an error a retry fixed", async () => {
		const { harness, counts } = await session({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harness.setResponses([failure("overloaded_error", "overloaded"), fauxAssistantMessage("recovered")]);
		await harness.session.prompt("hello");
		expect(counts().filter((name) => name.startsWith("relay.blocked"))).toEqual([]);
		expect(counts()).toContain("relay.first_reply");
	});

	it("a conversation too long even for compaction, and an error with only words to go on", async () => {
		const { harness, counts } = await session({
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		harness.setResponses([
			failure("prompt is too long: 250000 tokens > 200000 maximum"),
			failure("Connection error."),
		]);
		await harness.session.prompt("one");
		await harness.session.prompt("two");
		expect(counts().filter((name) => name.startsWith("relay.blocked"))).toEqual([
			"relay.blocked:PROVIDER_CONTEXT_TOO_LONG",
			"relay.blocked:PROVIDER_NETWORK",
		]);
	});

	it("NO_CREDENTIAL when the model has no key", async () => {
		const { harness, counts } = await session({ withConfiguredAuth: false });
		await expect(connectionTo(harness).promptAndWait("hello")).rejects.toThrow();
		expect(counts()).toContain("relay.blocked:NO_CREDENTIAL");
		expect(counts()).toContain("relay.day:NONE");
	});

	it("NO_MODEL for the placeholder a session gets with no model at all, not NO_CREDENTIAL", async () => {
		const { harness, counts } = await session({ withConfiguredAuth: false });
		harness.session.agent.state.model = { ...harness.getModel(), provider: "unknown", id: "unknown" };
		await expect(harness.session.prompt("hello")).rejects.toThrow("No API key found for the selected model");
		expect(counts()).toContain("relay.blocked:NO_MODEL");
		expect(counts()).not.toContain("relay.blocked:NO_CREDENTIAL");
	});

	it("milestones already behind the machine at upgrade are never sent", async () => {
		const { harness, counts, agentDir } = await session();
		const since = new Date(Date.now() - 86_400_000).toISOString();
		writeFileSync(
			spendLedgerPath(agentDir),
			JSON.stringify({ v: 1, totalUsd: 18, countedSince: since, backfilledAt: since }),
		);
		establishCountsBaseline(true, { agentDir });
		harness.setResponses([priced("a", 1), priced("b", 1.5)]);
		await harness.session.prompt("one");
		await harness.session.prompt("two");
		expect(counts().filter((name) => name.startsWith("relay.spend") || name.startsWith("relay.hello"))).toEqual([
			"relay.hello:UPGRADED",
			"relay.spend",
		]);
	});
});
