import { fauxAssistantMessage } from "@relay/ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, type Harness } from "./harness.js";

describe("AgentSession stream idle timeout", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("retries a model response that goes silent, and the retry succeeds", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } } });
		harnesses.push(harness);
		harness.session.agent.streamIdleTimeoutMs = 50;
		const retryEvents: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") retryEvents.push(`start:${event.attempt}:${event.errorMessage}`);
			if (event.type === "auto_retry_end") retryEvents.push(`end:${event.success}`);
		});

		harness.setResponses([() => new Promise<never>(() => {}), fauxAssistantMessage("recovered")]);

		await harness.session.prompt("test");

		expect(retryEvents).toEqual([
			"start:1:The model stream sent nothing for 50 ms, so the request was stopped",
			"end:true",
		]);
		expect(harness.faux.state.callCount).toBe(2);
		expect(getAssistantTexts(harness)).toContain("recovered");
	});

	it("defaults the idle timeout to five minutes", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		expect(harness.settingsManager.getProviderRetrySettings().idleTimeoutMs).toBe(300_000);
	});
});
