/**
 * The blind picker (D-99), ported from relay-bench's meta/pick.mjs: it sees evidence only, blind to the harness. These
 * are the bench's own tests of it, kept as they were.
 */

import { describe, expect, it } from "vitest";
import { diffFiles, diffPath } from "../src/core/meta/verify/git.js";
import {
	checkPick,
	describeCall,
	neutralSteps,
	patchEvidence,
	pickerInput,
	showOrder,
	stepsFromClaudeStream,
	stepsFromRelaySession,
	stepsFromTrajectory,
	workLog,
} from "../src/core/meta/verify/pick.js";
import { isRepositoryPath } from "../src/core/meta/verify/reproduce.js";
import { stripNoise } from "../src/core/meta/verify/verify.js";

describe("the blind picker's evidence (D-99)", () => {
	it("keeps the first actions and the last of a work log over budget, and says how many it left out", () => {
		const steps = Array.from({ length: 60 }, (_, i) => ({ call: `bash: step ${i + 1}`, output: "x".repeat(400) }));
		const log = workLog(steps, 6_000);
		expect(log.length).toBeLessThanOrEqual(6_000);
		expect(log).toMatch(/^\[1\] bash: step 1/u);
		expect(log).toMatch(/\[4\] bash: step 4/u);
		expect(log).not.toMatch(/\[5\] bash: step 5\n/u);
		expect(log).toMatch(/\[60\] bash: step 60/u);
		expect(log).toMatch(/\[… \d+ actions omitted …\]/u);
		expect(workLog([])).toBe("(no actions recorded)");
	});

	it("keeps the start and the end of a long output", () => {
		const log = workLog([{ call: "bash: make", output: `START${"m".repeat(5_000)}END` }]);
		expect(log).toMatch(/START/u);
		expect(log).toMatch(/END/u);
		expect(log).toMatch(/characters …\]/u);
		expect(workLog([{ call: "bash: x" }])).toBe("[1] bash: x\n→ (no output recorded)");
	});

	it("reads calls and outputs from a trajectory, never the agent's own words", () => {
		const steps = stepsFromTrajectory({
			steps: [
				{ source: "user" },
				{
					source: "agent",
					tool_calls: [{ tool_call_id: "t1", function_name: "Bash", arguments: { command: "which R" } }],
					observation: { results: [{ source_call_id: "t1", content: "R: command not found" }] },
				},
				{ source: "agent" },
			],
		});
		expect(steps).toEqual([{ call: "Bash: which R", output: "R: command not found" }]);
	});

	it("reads tool calls and their results from a Relay session, never text or thinking", () => {
		const lines = [
			{ type: "session" },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "Do the task." }] } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "secret plan" },
						{ type: "text", text: "Finished, everything works." },
						{ type: "toolCall", id: "c1", name: "ipython", arguments: { code: "print(1)" } },
					],
				},
			},
			{ type: "message", message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "1" }] } },
		];
		const steps = stepsFromRelaySession(`${lines.map((line) => JSON.stringify(line)).join("\n")}\nnot json\n`);
		expect(steps).toEqual([{ call: "ipython: print(1)", output: "1" }]);
		expect(JSON.stringify(steps)).not.toMatch(/secret|Finished/u);
	});

	it("reads Relay's event stream and Claude Code's stream into the same kind of actions", () => {
		const events = [
			{
				type: "message_update",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "c1", name: "ipython", arguments: { code: "partial" } }],
				},
			},
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Done." },
						{ type: "toolCall", id: "c1", name: "ipython", arguments: { code: "ls" } },
					],
				},
			},
			{
				type: "message_end",
				message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "a.txt" }] },
			},
		];
		expect(stepsFromRelaySession(events.map((event) => JSON.stringify(event)).join("\n"))).toEqual([
			{ call: "ipython: ls", output: "a.txt" },
		]);
		const stream = [
			{ type: "system", subtype: "init" },
			{
				type: "assistant",
				message: {
					content: [
						{ type: "text", text: "All good." },
						{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "/app/x.py", content: "print(1)" } },
					],
				},
			},
			{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "File created" }] } },
			{ type: "result", subtype: "success", result: "Finished, all tests pass." },
		];
		const steps = stepsFromClaudeStream(stream.map((event) => JSON.stringify(event)).join("\n"));
		expect(steps).toEqual([{ call: "Write /app/x.py (8 characters):\nprint(1)", output: "File created" }]);
		expect(JSON.stringify(steps)).not.toMatch(/All good|Finished/u);
	});

	it("describes an edit by what it replaced", () => {
		expect(describeCall("Edit", { file_path: "a.js", old_string: "x", new_string: "y" })).toBe(
			"Edit a.js:\n- x\n+ y",
		);
		expect(describeCall("Bash", "ls")).toBe("Bash: ls");
		expect(describeCall("Glob", { pattern: "*.ts" })).toBe('Glob {"pattern":"*.ts"}');
	});

	it("drops lockfiles and a harness's own notes from a patch, and keeps the code", () => {
		const patch = [
			"diff --git a/.relay/reports/x.md b/.relay/reports/x.md\n+all done\n",
			"diff --git a/package-lock.json b/package-lock.json\n+lock\n",
			"diff --git a/src/a.js b/src/a.js\n+export const a = 1;\n",
		].join("");
		const shown = patchEvidence(patch);
		expect(shown).toMatch(/src\/a\.js/u);
		expect(shown).not.toMatch(/all done|lock\n/u);
		expect(patchEvidence("diff --git a/.relay/r.md b/.relay/r.md\n+x\n")).toBe("(the attempt changed no files)");
		expect(
			patchEvidence(`diff --git a/a b/a\n${"+x\n".repeat(50)}diff --git a/b b/b\n${"+y\n".repeat(50)}`, 200),
		).toMatch(/not shown for lack of room: b/u);
		// The reviewer and the requirement checks read the same diff without them.
		expect(stripNoise(patch)).toBe("diff --git a/src/a.js b/src/a.js\n+export const a = 1;\n");
		expect(stripNoise("diff --git a/.claude/notes.md b/.claude/notes.md\n+Claude Code did it\n")).toBe("");
	});

	it("makes each harness's tool names one neutral word, and leaves out its to-do list", () => {
		expect(
			neutralSteps([
				{ call: "Bash: npm test", output: "ok" },
				{ call: "shell: npm test" },
				{ call: "ipython: print(1)" },
				{ call: "apply_patch *** Begin Patch" },
				{ call: "Edit a.js:\n- x\n+ y" },
				{ call: 'TodoWrite {"todos": []}' },
				{ call: "update_plan step 1" },
				{ call: "mcp__github__create_issue {}" },
				{ call: "(no name)" },
			]),
		).toEqual([
			{ call: "run: npm test", output: "ok" },
			{ call: "run: npm test" },
			{ call: "run python: print(1)" },
			{ call: "edit *** Begin Patch" },
			{ call: "edit a.js:\n- x\n+ y" },
			{ call: "tool {}" },
			{ call: "(no name)" },
		]);
	});

	it("reads a diff's path whatever git's settings, and keeps a part it cannot read", () => {
		expect(diffPath("diff --git a/src/a.js b/src/a.js\n")).toBe("src/a.js");
		expect(diffPath("diff --git c/src/a.js w/src/a.js\n")).toBe("src/a.js");
		expect(diffPath("diff --git src/a b.js src/a b.js\n")).toBe("src/a b.js");
		expect(diffPath('diff --git "a/caf\\303\\251.md" "b/caf\\303\\251.md"\n')).toBe("café.md");
		expect(diffPath("diff --git a/old.js b/new.js\nrename from old.js\n--- a/old.js\n+++ b/new.js\n")).toBe("new.js");
		expect(diffPath("no header")).toBeUndefined();
		expect(diffFiles("diff --git a/x b/x\ndeleted file mode 100644\ndiff --git a/y b/y\n")).toEqual([
			{ path: "x", deleted: true },
			{ path: "y", deleted: false },
		]);
		expect(stripNoise('diff --git "a/caf\\303\\251.md" "b/caf\\303\\251.md"\n+x\n')).toContain("caf");
		expect(stripNoise("diff --git a/pkg/.claude/settings.json b/pkg/.claude/settings.json\n+{}\n")).toBe("");
		expect(isRepositoryPath("test/repro.test.js")).toBe(true);
		for (const bad of ["", "/abs.js", "a/../b.js", "tests//x.js", "tests/./x.js", "sub/.git/x", ".GIT/x", "dir/"]) {
			expect(isRepositoryPath(bad), bad).toBe(false);
		}
	});

	it("shows attempts in an order fixed by the task that does not favour the first", () => {
		expect(showOrder("t|r1", 2)).toEqual(showOrder("t|r1", 2));
		let firstShownFirst = 0;
		for (let i = 0; i < 400; i++) {
			const order = showOrder(`task-${i}|r1`, 2);
			expect([...order].sort()).toEqual([0, 1]);
			if (order[0] === 0) firstShownFirst++;
		}
		expect(firstShownFirst).toBeGreaterThan(160);
		expect(firstShownFirst).toBeLessThan(240);
		expect([...showOrder("t", 5)].sort()).toEqual([0, 1, 2, 3, 4]);
	});

	it("shows each attempt's evidence under the letter of its place in the order", () => {
		const input = pickerInput("T", ["first", "second"], [1, 0]);
		expect(input.indexOf("# Attempt A\n\nsecond")).toBeLessThan(input.indexOf("# Attempt B\n\nfirst"));
		expect(input.startsWith("# The task\n\nT")).toBe(true);
	});

	it("reads an answer's letter, and a letter not shown is no answer", () => {
		expect(checkPick({ pick: "b", confidence: 0.8, reason: "ran it" }, 2)).toEqual({
			ok: true,
			value: { shown: 1, confidence: 0.8, reason: "ran it" },
		});
		expect(checkPick({ pick: "C" }, 2).ok).toBe(false);
		expect(checkPick({ pick: "AB" }, 2).ok).toBe(false);
		expect(checkPick("A", 2).ok).toBe(false);
		expect(checkPick({ pick: "A", confidence: "high" }, 2)).toEqual({
			ok: true,
			value: { shown: 0, confidence: null, reason: "" },
		});
	});
});
