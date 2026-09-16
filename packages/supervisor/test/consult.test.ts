import { describe, expect, it } from "vitest";
import { checkDirection, checkRunReview, checkTaskReview } from "../src/consult.js";

describe("checkDirection (D-48)", () => {
	it("reads a direction, and wants instructions for anything but continue", () => {
		expect(checkDirection({ direction: "continue" })).toEqual({
			ok: true,
			value: { direction: "continue", instructions: "" },
		});
		expect(checkDirection({ direction: "change_approach", instructions: " Use the RFC casing. " })).toEqual({
			ok: true,
			value: { direction: "change_approach", instructions: "Use the RFC casing." },
		});
		expect(checkDirection({ direction: "escalate", instructions: "" })).toEqual({
			ok: false,
			problems: ['"instructions" must say what to do when the direction is escalate.'],
		});
		expect(checkDirection({ direction: "retry", instructions: 3 })).toEqual({
			ok: false,
			problems: [
				'"direction" must be one of continue, change_approach, split, escalate.',
				'"instructions" must be a string.',
			],
		});
		expect(checkDirection("continue")).toEqual({ ok: false, problems: ["The answer must be one JSON object."] });
	});
});

describe("checkTaskReview (D-49)", () => {
	const paths = ["src/strings.js", "test/strings.test.js"];

	it("reads a summary, a classification of every changed file, and what needs a person", () => {
		expect(
			checkTaskReview(
				{
					summary: "Adds repeat and tests it.",
					changes: [
						{ path: "src/strings.js", major: true, reason: "new public function" },
						{ path: "test/strings.test.js", major: false, reason: "tests for repeat" },
					],
					needs_you: ["Check that repeat's name fits the module."],
				},
				paths,
			),
		).toEqual({
			ok: true,
			value: {
				summary: "Adds repeat and tests it.",
				changes: [
					{ path: "src/strings.js", major: true, reason: "new public function" },
					{ path: "test/strings.test.js", major: false, reason: "tests for repeat" },
				],
				needsYou: ["Check that repeat's name fits the module."],
			},
		});
	});

	it("names every file it leaves out, adds or repeats, and every bad field", () => {
		const checked = checkTaskReview(
			{
				summary: "",
				changes: [
					{ path: "src/strings.js", major: "yes", reason: "" },
					{ path: "src/strings.js", major: true, reason: "again" },
					{ path: "README.md", major: false, reason: "docs" },
				],
				needs_you: "nothing",
			},
			paths,
		);
		expect(checked).toEqual({
			ok: false,
			problems: [
				'"summary" must be 1 to 1500 characters.',
				'"needs_you" must be a list of at most 8 non-empty strings.',
				"changes[0].major must be true or false.",
				"changes[0].reason must be one line of 1 to 200 characters.",
				'changes[1].path "src/strings.js" is listed twice.',
				'changes[2].path "README.md" is not one of the changed files.',
				'"changes" leaves out test/strings.test.js.',
			],
		});
	});
});

describe("checkRunReview (D-49)", () => {
	it("reads a summary and what needs a person, which may be nothing", () => {
		expect(checkRunReview({ summary: "Both tasks landed." })).toEqual({
			ok: true,
			value: { summary: "Both tasks landed.", needsYou: [] },
		});
		expect(checkRunReview({ summary: "x", needs_you: Array.from({ length: 9 }, () => "check") })).toEqual({
			ok: false,
			problems: ['"needs_you" must be a list of at most 8 non-empty strings.'],
		});
	});
});
