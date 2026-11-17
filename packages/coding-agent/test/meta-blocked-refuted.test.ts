import { describe, expect, it } from "vitest";
import { blockedNoteRefuted } from "../src/core/meta/queue-runner.js";
import type { VerifierCheck } from "../src/core/meta/types.js";

const project = (passed: boolean | null): VerifierCheck => ({
	name: "`npm test`",
	kind: "project",
	passed,
	detail: "",
});

describe("a BLOCKED.md on a picked attempt", () => {
	const sandboxNote = "npm run test cannot complete in this sandbox: nested Node launches are denied with EPERM.";

	it("is refuted when it says the checks cannot run and they just passed on a clean copy", () => {
		expect(blockedNoteRefuted(sandboxNote, [project(true), project(true)])).toBe(true);
	});

	it("stands when a check failed, did not run, or none ran", () => {
		expect(blockedNoteRefuted(sandboxNote, [project(true), project(false)])).toBe(false);
		expect(blockedNoteRefuted(sandboxNote, [project(null)])).toBe(false);
		expect(blockedNoteRefuted(sandboxNote, [])).toBe(false);
	});

	it("stands when it is about something the checks cannot show", () => {
		expect(
			blockedNoteRefuted("The STRIPE_KEY credential is missing, so the payment cannot be made.", [project(true)]),
		).toBe(false);
	});

	it("stands when the Decider wrote it", () => {
		expect(
			blockedNoteRefuted("# Blocked\n\nThe Decider, consulted because the tests fail, sent this task to a person.", [
				project(true),
			]),
		).toBe(false);
	});
});
