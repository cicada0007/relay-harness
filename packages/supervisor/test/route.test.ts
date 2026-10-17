import { describe, expect, it } from "vitest";
import {
	checkAssessment,
	checkPlan,
	chooseTier,
	DEFAULT_DECIDER_SHARE,
	DEFAULT_SUITABILITY,
	describeProfile,
	foldDoneCriteria,
	MAX_DONE_CRITERIA,
	type ModelPolicy,
	parseSuitability,
	policyVersion,
	requestParts,
	type TaskProfile,
} from "../src/route.js";

function profile(overrides: Partial<TaskProfile> = {}): TaskProfile {
	return {
		size: "S",
		risk: "low",
		kind: "code",
		crossFile: false,
		singleLanguage: true,
		testsExist: true,
		...overrides,
	};
}

function policy(overrides: Partial<ModelPolicy> = {}): ModelPolicy {
	return {
		tiers: { decider: "faux/decider", strong: "faux/strong", fast: "faux/fast" },
		suitability: DEFAULT_SUITABILITY,
		deciderShare: DEFAULT_DECIDER_SHARE,
		...overrides,
	};
}

function plannedTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		key: "a",
		title: "Add repeat to the strings module",
		brief: "Add repeat(text, times) to src/strings.js and export it.",
		done_criteria: ["repeat('ab', 2) returns 'abab'"],
		depends_on: null,
		files: ["src/strings.js", "test/strings.test.js"],
		size: "S",
		risk: "low",
		kind: "code",
		cross_file: false,
		single_language: true,
		tests_exist: true,
		suggested_tier: "fast",
		...overrides,
	};
}

describe("chooseTier with the default table (D-46)", () => {
	it("follows the rows of docs/plan.md in order", () => {
		const table = DEFAULT_SUITABILITY;
		expect(chooseTier(profile({ risk: "high", kind: "tests" }), "fast", table)).toEqual({
			tier: "strong",
			row: "high-risk",
			reviewAtDone: true,
		});
		expect(chooseTier(profile({ kind: "tests" }), "fast", table)).toMatchObject({ tier: "strong", row: "tests" });
		expect(chooseTier(profile({ kind: "research", size: "L" }), "strong", table)).toMatchObject({
			tier: "fast",
			row: "research",
		});
		for (const larger of [
			profile({ size: "L" }),
			profile({ crossFile: true, testsExist: false }),
			profile({ risk: "medium" }),
		]) {
			expect(chooseTier(larger, "fast", table)).toMatchObject({ tier: "strong", row: "large-or-cross-file" });
		}
		// A small change with tests that also touches src/index.js is still small.
		expect(chooseTier(profile({ crossFile: true }), "strong", table)).toMatchObject({
			tier: "fast",
			row: "small-low-risk",
		});
		expect(chooseTier(profile({ size: "M" }), "strong", table)).toEqual({
			tier: "fast",
			row: "small-low-risk",
			reviewAtDone: false,
		});
	});

	it("takes the Decider's suggestion when no row matches, and strong without a suggestion or a profile", () => {
		const untested = profile({ testsExist: false });
		expect(chooseTier(untested, "fast", DEFAULT_SUITABILITY)).toEqual({
			tier: "fast",
			row: "decider",
			reviewAtDone: false,
		});
		expect(chooseTier(untested, undefined, DEFAULT_SUITABILITY)).toMatchObject({ tier: "strong", row: "default" });
		expect(chooseTier(undefined, "fast", DEFAULT_SUITABILITY)).toMatchObject({ tier: "strong", row: "unprofiled" });
	});

	it("reads a table from settings, replacing the default", () => {
		const table = parseSuitability([
			{ id: "everything-small", when: { size: "S" }, tier: "fast" },
			{ id: "rest", when: [{ size: ["M", "L"] }], tier: "strong", reviewAtDone: true },
		]);
		expect(table).toEqual([
			{ id: "everything-small", when: [{ size: ["S"] }], tier: "fast" },
			{ id: "rest", when: [{ size: ["M", "L"] }], tier: "strong", reviewAtDone: true },
		]);
		expect(chooseTier(profile({ risk: "high" }), "strong", table)).toMatchObject({
			tier: "fast",
			row: "everything-small",
		});
	});

	it("names every problem in a table from settings", () => {
		const read = () =>
			parseSuitability([
				{ id: "a", when: { size: "XL", colour: "red" }, tier: "fast" },
				{ id: "a", when: [], tier: "frontier", reviewAtDone: "yes" },
			]);
		expect(read).toThrow(/models\.suitability\[0\]\.when\.size must be one or more of S, M, L/u);
		expect(read).toThrow(/models\.suitability\[0\]\.when has an unknown field "colour"/u);
		expect(read).toThrow(/models\.suitability\[1\]\.id "a" is used by an earlier row/u);
		expect(read).toThrow(/models\.suitability\[1\]\.tier must be strong or fast/u);
		expect(read).toThrow(/models\.suitability\[1\]\.reviewAtDone must be true or false/u);
		expect(read).toThrow(/models\.suitability\[1\]\.when must hold at least one condition/u);
		expect(() => parseSuitability([])).toThrow("models.suitability must be a non-empty list of rows.");
	});
});

describe("policyVersion (D-46)", () => {
	it("is the same for the same policy and changes with any model or row", () => {
		const version = policyVersion(policy());
		expect(version).toMatch(/^[0-9a-f]{12}$/u);
		expect(policyVersion(policy({ suitability: structuredClone([...DEFAULT_SUITABILITY]) }))).toBe(version);
		expect(
			policyVersion(policy({ tiers: { decider: "faux/decider", strong: "faux/strong", fast: "faux/other" } })),
		).not.toBe(version);
		expect(policyVersion(policy({ suitability: DEFAULT_SUITABILITY.slice(1) }))).not.toBe(version);
		expect(policyVersion(policy({ deciderShare: 0.2 }))).not.toBe(version);
	});
});

describe("checkPlan (D-47)", () => {
	it("reads a plan whose tasks depend on at most one earlier task", () => {
		const checked = checkPlan({
			tasks: [
				plannedTask(),
				plannedTask({
					key: "b",
					title: "Document repeat",
					brief: "Describe repeat in docs/strings.md.",
					depends_on: "a",
					files: ["docs/strings.md"],
					kind: "research",
					suggested_tier: "fast",
				}),
			],
		});
		expect(checked).toEqual({
			ok: true,
			value: [
				{
					key: "a",
					title: "Add repeat to the strings module",
					brief: "Add repeat(text, times) to src/strings.js and export it.",
					files: ["src/strings.js", "test/strings.test.js"],
					doneCriteria: ["repeat('ab', 2) returns 'abab'"],
					profile: profile(),
					suggestedTier: "fast",
				},
				{
					key: "b",
					title: "Document repeat",
					brief: "Describe repeat in docs/strings.md.",
					dependsOn: "a",
					files: ["docs/strings.md"],
					doneCriteria: ["repeat('ab', 2) returns 'abab'"],
					profile: profile({ kind: "research" }),
					suggestedTier: "fast",
				},
			],
		});
	});

	it("lists every problem, so they can go back to the Decider at once", () => {
		const checked = checkPlan({
			tasks: [
				plannedTask({ depends_on: "b" }),
				plannedTask({ key: "b", depends_on: ["a"], size: "XL", tests_exist: "yes" }),
				plannedTask({ key: "b", title: "", done_criteria: [], files: [] }),
				plannedTask({
					key: "c",
					kind: "research",
					brief: "Find out why the build is slow.",
					files: ["../notes.md"],
				}),
			],
		});
		expect(checked.ok).toBe(false);
		const problems = checked.ok ? [] : checked.problems;
		expect(problems).toEqual([
			"tasks[0].depends_on must be null or the key of an earlier task.",
			"tasks[1].depends_on must name one task, not a list: a task starts from one upstream branch.",
			"tasks[1].size must be one of S, M, L.",
			"tasks[1].tests_exist must be true or false.",
			'tasks[2].key "b" is used by an earlier task.',
			"tasks[2].title must be one line of 1 to 120 characters.",
			"tasks[2].files must list the files the task will change or add, relative to the repository root: 1 to 50 paths.",
			"tasks[2].done_criteria must be a list of one or more non-empty strings.",
			"tasks[3].files must list the files the task will change or add, relative to the repository root: 1 to 50 paths.",
			"tasks[3].brief is for a research task, so it must name the Markdown file the note goes in: a task that changes no file is not accepted.",
		]);
	});

	it("keeps a task with more criteria than it carries, folding the rest into its last criterion", () => {
		// Round 1 of relay-bench: nine criteria for one task refused the whole plan, twice, so nothing ran.
		const nine = Array.from({ length: 9 }, (_, i) => `criterion ${i + 1}`);
		const checked = checkPlan({ tasks: [plannedTask({ done_criteria: nine })] });
		expect(checked.ok).toBe(true);
		const criteria = checked.ok ? checked.value[0]?.doneCriteria : [];
		expect(criteria).toHaveLength(MAX_DONE_CRITERIA);
		expect(criteria?.slice(0, MAX_DONE_CRITERIA - 1)).toEqual(nine.slice(0, MAX_DONE_CRITERIA - 1));
		expect(criteria?.at(-1)).toBe("criterion 8; criterion 9");
		expect(foldDoneCriteria(["one", "two"])).toEqual(["one", "two"]);
	});

	it("puts a task after the earlier tasks it shares a file with, so every branch merges cleanly (D-62)", () => {
		const plan = (tasks: Record<string, unknown>[]) => {
			const checked = checkPlan({ tasks });
			if (!checked.ok) throw new Error(checked.problems.join(" "));
			return checked.value.map((task) => [task.key, task.dependsOn ?? null, task.chainedFor ?? null]);
		};
		// The shape of the 0.6.95 live run: three tasks that also change public/app.js did not build on the first two.
		expect(
			plan([
				plannedTask({ key: "delete", files: ["server.mjs", "public/app.js", "./e2e/delete.spec.ts"] }),
				plannedTask({ key: "validate", depends_on: "delete", files: ["server.mjs", "public/app.js"] }),
				plannedTask({ key: "docs", depends_on: "validate", files: ["README.md"] }),
				plannedTask({ key: "search", files: ["public/app.js", "public/index.html", "src/notes.js"] }),
				plannedTask({ key: "times", files: ["src/relative-time.js", "public/app.js"] }),
				plannedTask({ key: "count", files: ["public\\app.js", "public/index.html"] }),
				plannedTask({ key: "tests", files: ["test/strings.test.js"] }),
			]),
		).toEqual([
			["delete", null, null],
			["validate", "delete", null],
			["docs", "validate", null],
			["search", "validate", ["public/app.js"]],
			["times", "search", ["public/app.js"]],
			["count", "times", ["public/app.js", "public/index.html"]],
			["tests", null, null],
		]);

		// A task that already builds on another line and shares a file with this one: the whole plan becomes one line.
		expect(
			plan([
				plannedTask({ key: "a", files: ["src/a.js"] }),
				plannedTask({ key: "b", files: ["src/b.js"] }),
				plannedTask({ key: "c", depends_on: "a", files: ["src/b.js"] }),
			]),
		).toEqual([
			["a", null, null],
			["b", "a", []],
			["c", "b", []],
		]);
	});

	it("wants an object with 1 to 12 tasks", () => {
		expect(checkPlan([plannedTask()])).toEqual({
			ok: false,
			problems: ['The answer must be one JSON object of the form {"tasks": [...]}.'],
		});
		expect(checkPlan({ tasks: [] })).toEqual({
			ok: false,
			problems: ['"tasks" must hold 1 to 12 tasks; it holds 0.'],
		});
		const many = Array.from({ length: 13 }, (_, index) => plannedTask({ key: `k${index}` }));
		expect(checkPlan({ tasks: many })).toEqual({
			ok: false,
			problems: ['"tasks" must hold 1 to 12 tasks; it holds 13.'],
		});
	});
});

describe("requestParts", () => {
	it("counts the parts numbered on from 1 at the start of a line", () => {
		expect(requestParts("Do these:\n1. Add repeat.\n2) Add pad.\n3. Add trim.\nThanks.")).toBe(3);
		expect(requestParts("## 1. Repeat\ntext\n## 2. Pad\ntext")).toBe(2);
		expect(requestParts("**1.** Repeat\n**2.** Pad")).toBe(2);
		expect(requestParts("1. Repeat\r\n2. Pad\r\n")).toBe(2);
	});

	it("leaves out lists nested under a part, numbers out of turn and numbered lines in code blocks", () => {
		const request = [
			"1. Add a list command.",
			"   1. It prints one line per item.",
			"   2. It exits 0.",
			"   The output looks like:",
			"```",
			"1. buy milk",
			"2. walk the dog",
			"3. call home",
			"```",
			"2. Add a done command.",
			"5. Not a part: out of turn.",
			"3. Add a clear command.",
		].join("\n");
		expect(requestParts(request)).toBe(3);
		// Headings are the parts when some numbered lines are headings; the plain lists under them are not.
		expect(requestParts("## 1. List\n1. one\n2. two\n3. three\n## 2. Done\n1. one")).toBe(2);
	});

	it("finds no parts in a request without a numbered list, or with one numbered line", () => {
		expect(requestParts("Add repeat and pad to src/strings.js.")).toBe(0);
		expect(requestParts("1. Add repeat.")).toBe(0);
		expect(requestParts("2. Add repeat.\n3. Add pad.")).toBe(0);
		expect(requestParts("Version 1.5 and 2.0 are out.\n1.5 is older.")).toBe(0);
	});
});

describe("checkPlan with the request's numbered parts", () => {
	it("keeps the parts each task covers when every part is covered", () => {
		const checked = checkPlan(
			{
				tasks: [
					plannedTask({ parts: [2, 1, 2] }),
					plannedTask({ key: "b", files: ["src/pad.js"], parts: ["3"] }),
					plannedTask({ key: "c", files: ["src/docs.js"], parts: [] }),
				],
			},
			{ parts: 3 },
		);
		expect(checked.ok).toBe(true);
		expect(checked.ok ? checked.value.map((task) => [task.key, task.parts ?? null]) : []).toEqual([
			["a", [1, 2]],
			["b", [3]],
			["c", null],
		]);
	});

	it("names the parts no task covers, so the second round can add them", () => {
		expect(checkPlan({ tasks: [plannedTask({ parts: [5] })] }, { parts: 6 })).toEqual({
			ok: false,
			problems: [
				'No task covers parts 1, 2, 3, 4 and 6 of the request. Every numbered part must be in some task\'s "parts": add them to the task that does them, or add a task.',
			],
		});
		expect(
			checkPlan({ tasks: [plannedTask({ parts: [1] }), plannedTask({ key: "b", parts: [3] })] }, { parts: 3 }),
		).toEqual({
			ok: false,
			problems: [
				'No task covers part 2 of the request. Every numbered part must be in some task\'s "parts": add it to the task that does it, or add a task.',
			],
		});
	});

	it("wants every task to say which parts it covers", () => {
		const checked = checkPlan({ tasks: [plannedTask(), plannedTask({ key: "b", parts: [1, 0] })] }, { parts: 2 });
		expect(checked).toEqual({
			ok: false,
			problems: [
				"tasks[0].parts must list the numbers of the request's parts the task covers, such as [1, 2]: the request has 2 numbered parts.",
				"tasks[1].parts must list the numbers of the request's parts the task covers, such as [1, 2]: the request has 2 numbered parts.",
				'No task covers parts 1 and 2 of the request. Every numbered part must be in some task\'s "parts": add them to the task that does them, or add a task.',
			],
		});
	});

	it("ignores parts when the request has none", () => {
		const checked = checkPlan({ tasks: [plannedTask({ parts: "all" })] });
		expect(checked.ok).toBe(true);
		expect(checked.ok ? checked.value[0]?.parts : "failed").toBeUndefined();
	});
});

describe("checkAssessment (D-46)", () => {
	it("reads the Decider's view of one task, and names what is wrong with a bad one", () => {
		const { key: _key, title: _title, brief: _brief, depends_on: _dependsOn, ...answer } = plannedTask();
		expect(checkAssessment(answer)).toEqual({
			ok: true,
			value: { doneCriteria: ["repeat('ab', 2) returns 'abab'"], profile: profile(), suggestedTier: "fast" },
		});
		expect(checkAssessment({ ...answer, suggested_tier: "decider", risk: undefined })).toEqual({
			ok: false,
			problems: [
				"answer.risk must be one of low, medium, high.",
				"answer.suggested_tier must be one of strong, fast.",
			],
		});
		expect(checkAssessment("fast")).toEqual({ ok: false, problems: ["The answer must be one JSON object."] });
	});

	it("describes a profile in words", () => {
		expect(describeProfile(profile({ crossFile: true }))).toBe(
			"size S, low risk, code, across files, one language, with tests",
		);
	});
});
