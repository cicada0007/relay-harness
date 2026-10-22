/**
 * The release's sub-agent depth ceiling (D-80) holds every session, whatever its own setting says. The shipped release
 * sets none; this file stands in one of 1.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./harness.js";

vi.mock("../../src/core/queue/release-ceilings.generated.js", () => ({
	RELEASE_CEILINGS: { maxUsdPerTask: null, maxMinutesPerTask: 720, maxSubagentDepth: 1, egress: null },
}));

describe("the release's sub-agent depth ceiling (D-80)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("holds a session's max depth to it, and refuses a setting above it", async () => {
		const harness = await createHarness({ rlmMaxDepth: 3 });
		harnesses.push(harness);

		expect(harness.session.rlmMaxDepth).toBe(1);
		await expect(harness.session.setRlmMaxDepth(2)).rejects.toThrow(
			"RLM max depth 2 is above 1, the highest this version of Relay allows.",
		);
		expect(harness.session.rlmMaxDepth).toBe(1);
		await harness.session.setRlmMaxDepth(0);
		expect(harness.session.rlmMaxDepth).toBe(0);
	});
});
