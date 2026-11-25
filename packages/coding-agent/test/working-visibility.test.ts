import { setKeybindings } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { IPythonCellComponent } from "../src/modes/interactive/components/ipython-cell.js";
import {
	type SubagentRow,
	SubagentSummaryLine,
	subagentRowsFromSnapshots,
} from "../src/modes/interactive/components/subagent-summary-line.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const STREAM = [
	"mutant 35 · drop retry-after header … killed",
	"mutant 36 · swap bucket key to ip only … killed",
	"mutant 37 · return early when store unavailable … killed",
	"mutant 38 · negate isAuthenticated() … running",
	"mutant 39 · zero the window size … killed",
	"mutant 40 · skip retry-after on 2nd hit … running",
].join("\n");

function cell(state: Record<string, unknown>): string[] {
	return new IPythonCellComponent({
		code: "!node scripts/mutate.js --file limiter.ts",
		expanded: false,
		showExpandHint: false,
		...state,
	} as never).render(96);
}

/* A long command used to show a spinner, a token count, and nothing else: output
   was only rendered when the cell was expanded, so the one moment a person most
   wants to know what is happening was the one moment nothing said. */
describe("a running command shows what it is printing", () => {
	beforeAll(() => {
		initTheme("relay");
		setKeybindings(new KeybindingsManager());
	});

	test("tails the last few lines while it runs", () => {
		const rows = cell({ isPartial: true, executionStarted: true, details: { stdout: STREAM } }).map(stripAnsi);

		expect(rows[0]).toContain("!node scripts/mutate.js");
		expect(rows.join("\n")).toContain("mutant 40 · skip retry-after on 2nd hit … running");
	});

	test("is bounded, so a command that prints thousands of lines cannot move the transcript", () => {
		const flood = Array.from({ length: 500 }, (_, index) => `line ${index}`).join("\n");
		const rows = cell({ isPartial: true, executionStarted: true, details: { stdout: flood } });

		// The summary row plus at most the tail.
		expect(rows.length).toBeLessThanOrEqual(5);
		expect(stripAnsi(rows.join("\n"))).toContain("line 499");
		expect(stripAnsi(rows.join("\n"))).not.toContain("line 400");
	});

	test("keeps the newest lines, not the oldest", () => {
		const rows = stripAnsi(cell({ isPartial: true, executionStarted: true, details: { stdout: STREAM } }).join("\n"));

		expect(rows).toContain("mutant 40");
		expect(rows).not.toContain("mutant 35");
	});

	test("takes the tail away when the command settles, leaving its one-line summary", () => {
		const settled = cell({ isPartial: false, details: { stdout: STREAM, durationMs: 432_000, status: "ok" } });

		// Canvas round 2 (C02): settled, a one-command cell is the canvas's tool row: the command, its first line of
		// output under └, and how many more lines there are; the live tail is gone.
		const rows = settled.map((row) => stripAnsi(row));
		expect(rows[0]).toBe("✓ Ran `node scripts/mutate.js --file limiter.ts`");
		expect(rows[1]).toMatch(/^ {2}└ {2}/u);
		// Not the row the chat chose to say the expand key on (showExpandHint false), so the count stands alone.
		expect(rows[2]).toMatch(/^ {5}… \+\d+ lines$/u);
		expect(rows).toHaveLength(3);
	});

	test("shows no tail before there is anything to show", () => {
		const quiet = cell({ isPartial: true, executionStarted: true, details: {} });

		expect(quiet).toHaveLength(1);
	});

	test("tails standard error too, since that is where progress is usually written", () => {
		const rows = stripAnsi(
			cell({ isPartial: true, executionStarted: true, details: { stderr: "building… 40%\nbuilding… 80%" } }).join(
				"\n",
			),
		);

		expect(rows).toContain("building… 80%");
	});
});

describe("the subagent tray names the agents when there are few", () => {
	const rows: SubagentRow[] = [
		{ label: "codex", status: "running", detail: "reviewing diff for auth regressions", durationMs: 124_000 },
		{ label: "haiku", status: "idle", detail: "drafted 4 edge-case tests", durationMs: 41_000 },
	];

	beforeAll(() => {
		initTheme("relay");
		setKeybindings(new KeybindingsManager());
	});

	function tray(given: readonly SubagentRow[], width = 110): string[] {
		const line = new SubagentSummaryLine();
		line.setSubagentCounts({ total: given.length, running: 1, idle: 1, inactive: 0 });
		line.setSubagentRows(given);
		line.setOpenable(true);
		return line.render(width).map(stripAnsi);
	}

	test("says which agent is doing what, and for how long", () => {
		const rendered = tray(rows).join("\n");

		expect(rendered).toContain("codex");
		expect(rendered).toContain("reviewing diff for auth regressions");
		expect(rendered).toContain("2m 04s");
		expect(rendered).toContain("haiku");
	});

	/* Every row this box grows is a row the transcript loses for the run's whole
	   life, and past a handful the counts say it better. */
	test("falls back to the counts alone once there are more than a few", () => {
		const many: SubagentRow[] = Array.from({ length: 4 }, (_, index) => ({
			label: `agent-${index}`,
			status: "running",
			detail: "working",
			durationMs: 1_000,
		}));
		const rendered = tray(many);

		expect(rendered.join("\n")).not.toContain("agent-0");
		expect(rendered.join("\n")).toContain("1 running");
		// Top rule, the counts, bottom rule.
		expect(rendered).toHaveLength(3);
	});

	test("never says more than the box is wide", () => {
		for (const width of [110, 80, 60, 40, 24, 12, 4]) {
			for (const line of tray(rows, width)) {
				expect(line.length, `width ${width}: ${line}`).toBeLessThanOrEqual(width);
			}
		}
	});

	test("prefers what an agent is doing now over what it last did", () => {
		const built = subagentRowsFromSnapshots(
			[
				{
					id: "a",
					label: "a",
					status: "running",
					sessionDir: "/tmp/a",
					activity: { kind: "executing", toolName: "ipython" },
					recap: "read some files",
				},
				{ id: "b", label: "b", status: "done", sessionDir: "/tmp/b", recap: "read some files" },
			] as never,
			undefined,
			new Set<string>(),
		);

		expect(built[0]?.detail).toBe("executing ipython");
		expect(built[1]?.detail).toBe("read some files");
	});
});
