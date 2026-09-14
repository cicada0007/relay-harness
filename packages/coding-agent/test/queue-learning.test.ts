import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTaskLearning } from "../src/core/queue/learning.js";

describe("readTaskLearning (D-44)", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "queue-learning-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("reads what refine wrote since the run started, with the edits it applied and its expected outcome", () => {
		const refinement = (timestamp: string, summary: string) =>
			JSON.stringify({
				type: "custom",
				customType: "relay.refinement",
				timestamp,
				data: {
					id: "r1",
					summary,
					expectedOutcome: "Future turns stop repeating the blocker checks.",
					appliedEdits: [
						{ action: "create", kind: "memory", title: "Issue #4 is parked as blocked", applied: true },
						{ action: "update", kind: "skill", after: { title: "never applied" }, applied: false },
					],
				},
			});
		const file = join(dir, "session.jsonl");
		writeFileSync(
			file,
			[
				refinement("2026-09-14T20:00:00.000Z", "Before the run"),
				refinement("2026-09-14T20:40:26.384Z", "Preserve the verified blocker."),
				JSON.stringify({
					type: "custom_message",
					customType: "refinement_outcome",
					timestamp: "2026-09-14T20:40:27.000Z",
				}),
				'{"type":"custom","customType":"relay.refinement"',
			].join("\n"),
		);

		expect(readTaskLearning(file, Date.parse("2026-09-14T20:30:00Z"))).toEqual([
			{
				at: Date.parse("2026-09-14T20:40:26.384Z"),
				summary: "Preserve the verified blocker.",
				expected: "Future turns stop repeating the blocker checks.",
				edits: [{ action: "create", kind: "memory", title: "Issue #4 is parked as blocked" }],
			},
		]);
	});

	it("reads nothing without a session", () => {
		expect(readTaskLearning(undefined, 0)).toEqual([]);
		expect(readTaskLearning(join(dir, "missing.jsonl"), 0)).toEqual([]);
	});
});
