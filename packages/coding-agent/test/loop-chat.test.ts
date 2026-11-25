/**
 * What the chat transcript shows while Relay works (TUI craft spec §6 "Tool rows", 25 Nov 2026): rows say what
 * happened in the person's terms, never the tool's name; the meta stays short; the expand key is said once; one glyph
 * per state; plain words in the Python cell; the first task's live lines.
 */

import type { Task } from "@relay/supervisor";
import { setKeybindings } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { IPythonCellComponent } from "../src/modes/interactive/components/ipython-cell.js";
import { detailsKey } from "../src/modes/interactive/components/keybinding-hints.js";
import {
	cleanNarration,
	describeCommand,
	describePython,
	isTestRun,
	summarizeActions,
} from "../src/modes/interactive/components/tool-action.js";
import { renderTurnFoldRow, summarizeTurnLabel } from "../src/modes/interactive/components/turn-fold.js";
import { FEATURE_HINTS } from "../src/modes/interactive/feature-hints.js";
import { formatFirstTaskReceipt, formatFirstTaskWorking } from "../src/modes/interactive/first-task.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

beforeAll(() => {
	initTheme("relay");
	setKeybindings(new KeybindingsManager());
});

const call = (name: string, args: Record<string, unknown>) => ({ name, arguments: args });

describe("a row says what happened, from the calls' own arguments", () => {
	test("a read, a listing, a search and a plain command", () => {
		expect(summarizeTurnLabel("", [call("bash", { command: "cat textutil.py" })])).toBe("Read textutil.py");
		expect(summarizeTurnLabel("", [call("bash", { command: "ls -la" })])).toBe("Listed the folder");
		expect(summarizeTurnLabel("", [call("bash", { command: "rg -n slug src" })])).toBe("Searched for slug");
		expect(summarizeTurnLabel("", [call("bash", { command: "git status" })])).toBe("Ran `git status`");
		expect(
			summarizeTurnLabel("", [
				call("bash", { command: "cd app && git log --oneline -n 20 --stat -- src/textutil.py" }),
			]),
		).toBe("Ran `git log --oneline -n 20 --stat -- src/t…`");
	});

	test("a test run is 'Ran the tests', however it is started", () => {
		for (const command of [
			"pytest -q",
			"python -m pytest tests/test_textutil.py",
			"cd app && npm test",
			"npx vitest run src",
			"uv run pytest",
			"CI=1 pnpm run test:unit",
			"go test ./...",
		]) {
			expect(isTestRun(command), command).toBe(true);
			expect(summarizeTurnLabel("", [call("bash", { command })]), command).toBe("Ran the tests");
		}
		expect(isTestRun("npm install")).toBe(false);
		expect(isTestRun("cat tests/test_textutil.py")).toBe(false);
		expect(isTestRun("make build", { testCommand: "make check-all" })).toBe(false);
		expect(isTestRun("make check-all -j4", { testCommand: "make check-all" })).toBe(true);
	});

	test("an edit names its file and lines: 'Edited textutil.py +5 −1'", () => {
		const changes = [{ path: "/repo/textutil.py", added: 5, removed: 1 }];
		expect(
			summarizeTurnLabel("Now I can see the issues.", [call("edit", { path: "textutil.py" })], changes, {
				cwd: "/repo",
			}),
		).toBe("Edited textutil.py +5 −1");
		expect(summarizeActions([{ kind: "edit", targets: ["a.py", "b.py", "c.py"] }])).toBe("Edited a.py, b.py +1");
	});

	test("a Python cell is read where that is plain, else 'Ran Python'", () => {
		expect(summarizeActions(describePython('print(open("textutil.py").read())'))).toBe("Read textutil.py");
		expect(summarizeActions(describePython("with open('notes.md', 'w') as f:\n    f.write(x)"))).toBe(
			"Wrote notes.md",
		);
		expect(summarizeActions(describePython('out = bash("python -m pytest -q")\nprint(out)'))).toBe("Ran the tests");
		expect(summarizeActions(describePython('subprocess.run(["git", "status"], check=True)'))).toBe(
			"Ran `git status`",
		);
		expect(summarizeActions(describePython("import os\nprint(os.listdir('.'))"))).toBe("Listed the folder");
		expect(summarizeActions(describePython("%%bash\ncat a.py b.py c.py"))).toBe("Read a.py, b.py +1");
		expect(summarizeActions(describePython("df = load()\ndf.describe()"))).toBe("Ran Python");
		// An f-string path is not read as a file.
		expect(summarizeActions(describePython('open(f"{root}/x.py").read()'))).toBe("Ran Python");
	});

	test("two kinds of work keep the two most telling, in the order they happened", () => {
		const label = summarizeTurnLabel("", [
			call("bash", { command: "cat textutil.py" }),
			call("edit", { path: "textutil.py" }),
			call("bash", { command: "pytest -q" }),
		]);
		expect(label).toBe("Edited textutil.py, ran the tests");
		expect(describeCommand("cat a.py | head -20")).toEqual([{ kind: "read", targets: ["a.py"] }]);
	});

	test("never the tool's name", () => {
		for (const name of ["ipython", "bash", "python"]) {
			const label = summarizeTurnLabel("", [call(name, { code: "x = 1", command: "" })]);
			expect(label, name).not.toMatch(/ipython|\bbash\b|Ran bash|python ·|bash ·/u);
		}
	});
});

describe("the model's own narration in a row", () => {
	test("loses stray tags and a trailing colon", () => {
		expect(cleanNarration("Let me try a simpler approach:</think")).toBe("Let me try a simpler approach");
		expect(cleanNarration("<think>")).toBe("");
		expect(summarizeTurnLabel("Let me try a simpler approach:</think", ["ipython"])).toBe(
			"Let me try a simpler approach",
		);
		expect(summarizeTurnLabel("<think>maybe regex</think>Now I can see the issues.", ["ipython"])).toBe(
			"Now I can see the issues.",
		);
		expect(summarizeTurnLabel('Checking.<tool_call>{"name": "ipython"}</tool_call>', ["ipython"])).toBe("Checking.");
	});

	test("gives way to the action words when both exist", () => {
		expect(summarizeTurnLabel("Let me use bash to explore the project:", [call("bash", { command: "ls" })])).toBe(
			"Listed the folder",
		);
		expect(
			summarizeTurnLabel("I'll run the tests and fix any failures.", [call("ipython", { code: 'bash("pytest")' })]),
		).toBe("Ran the tests");
	});
});

describe("a typical working transcript, folded", () => {
	test("six rows: what happened, short meta, the expand key once", () => {
		const turns = [
			{
				text: "I'll run the tests and fix any failures.",
				calls: [call("ipython", { code: 'print(bash("python -m pytest -q"))' })],
				ms: 8_000,
			},
			{ text: "Let me use bash to explore the project:", calls: [call("bash", { command: "ls -la" })], ms: 8_200 },
			{ text: "", calls: [call("bash", { command: "cat textutil.py" })], ms: 7_100 },
			{ text: "", calls: [call("ipython", { code: "import re\nprint(re.sub(r'\\s+', '-', 'a b'))" })], ms: 7_000 },
			{
				text: "Let me try a simpler approach:</think",
				calls: [call("ipython", { code: "s = slugify('A b')" })],
				ms: 3_000,
			},
			{
				text: "Now I can see the issues.",
				calls: [call("edit", { path: "textutil.py" })],
				ms: 10_400,
				changes: [{ path: "textutil.py", added: 5, removed: 1 }],
			},
		];
		const rows = turns.map((turn, index) =>
			stripAnsi(
				renderTurnFoldRow(
					{
						label: summarizeTurnLabel(turn.text, turn.calls, turn.changes ?? []),
						toolCount: turn.calls.length,
						fileCount: turn.changes?.length ?? 0,
						durationMs: turn.ms,
						showHint: index === 0,
					},
					120,
				),
			),
		);
		const key = detailsKey("app.turns.expand");
		expect(rows).toEqual([
			` ▸ Ran the tests · 8s · ${key} shows details`,
			" ▸ Listed the folder · 8s",
			" ▸ Read textutil.py · 7s",
			" ▸ Ran Python · 7s",
			" ▸ Let me try a simpler approach",
			" ▸ Edited textutil.py +5 −1 · 10s · 1 file",
		]);
		expect(rows.join("\n")).not.toMatch(/1 call|ipython|bash|to expand|<\/?think/u);
	});
});

describe("the Python cell's own words", () => {
	test("Writing… before the code, Running… while it waits, Output from earlier for a stray print", () => {
		expect(stripAnsi(new IPythonCellComponent({ code: "" }).render(80).join("\n"))).toContain("Writing…");
		const waiting = stripAnsi(
			new IPythonCellComponent({ code: "slow()", isPartial: true, executionStarted: true, expanded: true })
				.render(80)
				.join("\n"),
		);
		expect(waiting).toContain("Running…");
		expect(waiting).not.toContain("...");
		const earlier = stripAnsi(
			new IPythonCellComponent({
				code: "x()",
				details: { status: "ok", stdout: "", backgroundOutput: "left over" },
				executionStarted: true,
				argsComplete: true,
				expanded: true,
			})
				.render(80)
				.join("\n"),
		);
		expect(earlier).toContain("Output from earlier");
		expect(earlier).not.toContain("unattributed");
	});

	test("done is ✓, with no ↑/↓ line counts, and the time only from 5 s", () => {
		const done = (durationMs: number) =>
			stripAnsi(
				new IPythonCellComponent({
					code: 'print(open("textutil.py").read())',
					details: { status: "ok", durationMs, stdout: "a\nb\nc" },
					executionStarted: true,
					argsComplete: true,
					showExpandHint: false,
				}).render(100)[0] ?? "",
			);
		expect(done(1_200)).toBe(" ✓ Read textutil.py");
		expect(done(6_000)).toBe(" ✓ Read textutil.py · 6.0s");
		expect(done(6_000)).not.toMatch(/[↑↓●]/u);
	});
});

describe("tips while Relay works", () => {
	test("each names a key or a command in one grammar; no internals, no claims", () => {
		const context = { getKeybinding: () => "Ctrl+X", isResidentSession: true };
		const texts = FEATURE_HINTS.map((hint) => ({ id: hint.id, text: hint.getText(context) ?? "" }));
		for (const { id, text } of texts) {
			if (id === "background-running") continue;
			expect(text, id).toMatch(/^(Press \S+ to |Type .+ to )/u);
		}
		const all = texts.map(({ text }) => text).join("\n");
		expect(all).not.toMatch(
			/kernel|MiB|Compaction removes|self-improves|automatically compacts|delegate tasks|Hit /u,
		);
		expect(texts.map(({ id }) => id)).toContain("background-running");
	});
});

describe("the first task's live lines", () => {
	test("● Working: <title> · <time>, with '· try 2' only after a second try", () => {
		const task = { title: "Fix the slug test", status: "running", attempts: 0 } as Pick<
			Task,
			"title" | "status" | "attempts"
		>;
		expect(formatFirstTaskWorking(task, 125_000)).toBe("● Working: Fix the slug test · 2m 05s");
		expect(formatFirstTaskWorking({ ...task, attempts: 1 }, 5_000)).toBe("● Working: Fix the slug test · 5s · try 2");
	});

	test("✓ Done with single separators, ✓ Checked, and ✗ Not done with one next step", () => {
		const base = {
			id: "t0007",
			title: "Fix the slug test",
			branch: "relay/fix-the-slug-test",
			createdAt: 0,
			startedAt: 0,
			updatedAt: 65_000,
			finishedAt: 65_000,
		};
		const done = formatFirstTaskReceipt({
			...base,
			status: "verified",
			history: [{ startedAt: 0, costUsd: 0.12 }],
		} as unknown as Task);
		expect(done[0]).toBe("✓ Done: Fix the slug test · 1m 05s · $0.12");
		expect(done).toContain("  Checks    ✓ Checked");
		const notDone = formatFirstTaskReceipt({ ...base, status: "parked", history: [] } as unknown as Task);
		expect(notDone[0]).toBe("✗ Not done: Fix the slug test · 1m 05s");
		expect(notDone[1]).toBe("  Why       the checks did not pass after the changes");
		expect(notDone.at(-1)).toBe("  → relay queue retry t0007 tries again with what failed");
		expect([...done, ...notDone].join("\n")).not.toMatch(/■|attempt|checked by the queue|Not done yet| {2}in /u);
	});
});
