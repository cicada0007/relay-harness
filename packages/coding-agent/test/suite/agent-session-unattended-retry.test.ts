import { fauxAssistantMessage } from "@relay/ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, type Harness } from "./harness.js";

const overloaded = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });

function recordRetries(harness: Harness): string[] {
	const events: string[] = [];
	harness.session.subscribe((event) => {
		if (event.type === "auto_retry_start") events.push(`start:${event.attempt}/${event.maxAttempts}`);
		if (event.type === "auto_retry_end") events.push(`end:${event.success}`);
	});
	return events;
}

describe("AgentSession unattended retry", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("keeps an autonomous run retrying past maxRetries while its unattended budget lasts", async () => {
		const harness = await createHarness({
			settings: {
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2, unattendedBudgetMs: 60_000 },
			},
			autonomous: { enabled: true, maxContinuations: 1 },
		});
		harnesses.push(harness);
		const retries = recordRetries(harness);
		// The fifth response answers the one autonomous continuation that follows the recovery.
		harness.setResponses([
			overloaded(),
			overloaded(),
			overloaded(),
			fauxAssistantMessage("recovered"),
			fauxAssistantMessage("finished"),
		]);

		await harness.session.prompt("keep going");

		expect(retries.map((event) => event.replace(/\/\d+$/, ""))).toEqual([
			"start:1",
			"start:2",
			"start:3",
			"end:true",
		]);
		expect(harness.faux.state.callCount).toBe(5);
		expect(getAssistantTexts(harness)).toEqual(["recovered", "finished"]);
	});

	it("still stops an attended session at maxRetries", async () => {
		const harness = await createHarness({
			settings: {
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2, unattendedBudgetMs: 60_000 },
			},
		});
		harnesses.push(harness);
		const retries = recordRetries(harness);
		harness.setResponses([overloaded(), overloaded(), fauxAssistantMessage("never reached")]);

		await harness.session.prompt("once");

		expect(retries).toEqual(["start:1/1", "end:false"]);
		expect(harness.faux.state.callCount).toBe(2);
	});

	it("stops an autonomous run's retries once the unattended budget is spent, even under maxRetries", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 10, baseDelayMs: 20, maxDelayMs: 20, unattendedBudgetMs: 5 } },
			autonomous: { enabled: true, maxContinuations: 1 },
		});
		harnesses.push(harness);
		const retries = recordRetries(harness);
		harness.setResponses([overloaded(), overloaded(), overloaded(), fauxAssistantMessage("never reached")]);

		await harness.session.prompt("give up in time");

		expect(retries).toEqual(["start:1/10", "end:false"]);
		expect(harness.faux.state.callCount).toBe(2);
	});
});
