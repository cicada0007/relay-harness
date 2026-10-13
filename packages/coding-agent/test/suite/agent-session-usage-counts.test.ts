/**
 * The anonymous counts (D-72) a session makes: the day it is used, the first answer this install got, spend milestones,
 * and the provider error that ended a turn after its retries, never one a retry fixed.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage } from "@relay/ai";
import { afterEach, describe, expect, it } from "vitest";
import { establishCountsBaseline } from "../../src/core/counts/sender.js";
import { spendLedgerPath } from "../../src/core/relay-account/spend.js";
import { countInto, stopCounting } from "../counts-helper.js";
import { createHarness, type Harness } from "./harness.js";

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

	it("the day it is used, the first answer, and each milestone the answers cross", async () => {
		const { harness, counts, agentDir } = await session();
		establishCountsBaseline(false, { agentDir });
		harness.setResponses([priced("one", 0.6), priced("two", 0.7), priced("three", 4.5)]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		await harness.session.prompt("third");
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
		await expect(harness.session.prompt("hello")).rejects.toThrow();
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
