/**
 * The plan before each turn (D-63, audit w4-5): a session asks for it in the
 * background when its copy is stale, never waits on the answer, and reads the
 * copy again so a plan that changed applies from the next turn.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@relay/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type PlanLimits, planCachePath, refreshPlanIfStale } from "../../src/core/relay-account/plan.js";
import { saveRelayAccount } from "../../src/core/relay-account/store.js";
import { createHarness, getAssistantTexts, type Harness } from "./harness.js";

const SERVER = "https://relayevals.com";
const PRODUCER = `producer:${"a".repeat(64)}`;

function signedInAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-session-plan-"));
	saveRelayAccount(
		{
			server: SERVER,
			producerId: PRODUCER,
			token: "tok_test",
			githubLogin: "dana",
			linkedAt: "2026-09-01T00:00:00.000Z",
		},
		join(dir, "relay-account", "account.json"),
	);
	return dir;
}

function writePlan(agentDir: string, plan: "free" | "pro", ageMs = 0): void {
	const paid = plan === "pro";
	writeFileSync(
		planCachePath(agentDir),
		JSON.stringify({
			server: SERVER,
			producerId: PRODUCER,
			fetchedAt: new Date(Date.now() - ageMs).toISOString(),
			plan: {
				plan,
				source: paid ? "personal" : "none",
				limits: { queue_repositories: paid ? null : 1, unattended: paid, router: paid, sandbox_checks: paid },
			},
		}),
	);
}

const planLimits = (harness: Harness): PlanLimits =>
	(harness.session as unknown as { _planLimits(): PlanLimits })._planLimits();

describe("AgentSession plan refresh", () => {
	const harnesses: Harness[] = [];
	const dirs: string[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
	});

	it("asks when the session starts and before each turn", async () => {
		const agentDir = signedInAgentDir();
		dirs.push(agentDir);
		const refreshPlan = vi.fn();
		const harness = await createHarness({ agentDir, refreshPlan });
		harnesses.push(harness);
		expect(refreshPlan).toHaveBeenCalledTimes(1);

		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		expect(refreshPlan).toHaveBeenCalledTimes(3);
		expect(getAssistantTexts(harness)).toEqual(["one", "two"]);
	});

	it("runs the turn while the question is still open", async () => {
		const agentDir = signedInAgentDir();
		dirs.push(agentDir);
		writePlan(agentDir, "free", 2 * 60 * 60 * 1_000);
		let asked = 0;
		const neverAnswers = (async () => {
			asked += 1;
			return new Promise<Response>(() => {});
		}) as unknown as typeof globalThis.fetch;
		const harness = await createHarness({
			agentDir,
			refreshPlan: (onChange) => {
				refreshPlanIfStale({ agentDir, ports: { fetch: neverAnswers }, env: {}, onChange });
			},
		});
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.prompt("go");

		expect(asked).toBe(1);
		expect(getAssistantTexts(harness)).toEqual(["done"]);
	});

	it("applies a plan that changed on disk from the next turn", async () => {
		const agentDir = signedInAgentDir();
		dirs.push(agentDir);
		writePlan(agentDir, "free");
		const harness = await createHarness({ agentDir, refreshPlan: () => {} });
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		expect(planLimits(harness).router).toBe(false);

		// Another process — `relay plan`, a queue command, another session — wrote the new answer.
		writePlan(agentDir, "pro");
		expect(planLimits(harness).router).toBe(false);
		await harness.session.prompt("second");
		expect(planLimits(harness).router).toBe(true);
	});
});
