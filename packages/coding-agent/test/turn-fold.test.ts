import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setKeybindings, Text, visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test } from "vitest";
import { KEYBINDINGS, KeybindingsManager } from "../src/core/keybindings.js";
import {
	flattenExpandableChildren,
	renderTurnFoldRow,
	summarizeTurnLabel,
	TurnFoldComponent,
	type TurnFoldStats,
} from "../src/modes/interactive/components/turn-fold.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const STATS: TurnFoldStats = {
	label: "Added the limiter and its retry headers.",
	toolCount: 6,
	fileCount: 2,
	durationMs: 190_000,
};

describe("a finished turn folds to one row", () => {
	beforeAll(() => {
		initTheme("relay");
		setKeybindings(new KeybindingsManager());
	});

	test("says what it was, how much it did, and how long it took", () => {
		const row = stripAnsi(renderTurnFoldRow(STATS, 96));

		expect(row).toContain("▸");
		expect(row).toContain("Added the limiter and its retry headers.");
		expect(row).toContain("6 calls");
		expect(row).toContain("2 files");
		expect(row).toContain("3m 10s");
	});

	test("is always exactly one row, and never wider than the terminal", () => {
		for (const width of [120, 96, 60, 48, 34, 24, 16, 8, 1]) {
			const rendered = renderTurnFoldRow(STATS, width);
			expect(rendered.split("\n")).toHaveLength(1);
			expect(visibleWidth(rendered), `width ${width}: ${stripAnsi(rendered)}`).toBeLessThanOrEqual(width);
		}
	});

	/* Truncating the row produced "6 call" and "2 file" — a count that is simply
	   wrong, which is worse than a count that is absent. */
	test("drops facts rather than cutting one in half", () => {
		for (const width of [48, 34, 24, 16, 8]) {
			const row = stripAnsi(renderTurnFoldRow(STATS, width));
			expect(row, `width ${width}`).not.toMatch(/\b6 call$/u);
			expect(row, `width ${width}`).not.toMatch(/\b2 file$/u);
			if (row.includes("call")) expect(row).toContain("6 calls");
			if (row.includes("file")) expect(row).toContain("2 files");
		}
	});

	test("counts one file as one, and does not count a single call (the label says what it did)", () => {
		const single = stripAnsi(renderTurnFoldRow({ ...STATS, toolCount: 1, fileCount: 1 }, 96));

		expect(single).not.toContain("call");
		expect(single).toContain("1 file");
		expect(single).not.toContain("1 files");
	});

	test("says the time only from 5 s (TUI craft spec §1.6)", () => {
		expect(stripAnsi(renderTurnFoldRow({ ...STATS, durationMs: 4_900 }, 96))).not.toMatch(/\d+s\b/u);
		expect(stripAnsi(renderTurnFoldRow({ ...STATS, durationMs: 8_000 }, 96))).toContain(" · 8s");
	});

	test("says the expand key only when it is the row chosen to, in one wording", () => {
		const plain = stripAnsi(renderTurnFoldRow(STATS, 120));
		const first = stripAnsi(renderTurnFoldRow({ ...STATS, showHint: true }, 120));

		expect(plain).not.toContain("details");
		expect(plain).not.toContain("to expand");
		expect(first).toMatch(/ · \S+ shows details$/u);
		expect(first).not.toContain("(");
	});

	test("says nothing about files when the turn changed none", () => {
		const row = stripAnsi(renderTurnFoldRow({ ...STATS, fileCount: 0 }, 96));

		expect(row).toContain("6 calls");
		expect(row).not.toContain("file");
	});

	test("omits the duration it does not know", () => {
		const row = stripAnsi(renderTurnFoldRow({ ...STATS, durationMs: undefined }, 96));

		expect(row).toContain("6 calls");
		expect(row).not.toMatch(/\d+m \d+s/u);
	});

	/* The whole point of unfolding is to see what was there. Anything this
	   component added of its own — a border, a header, an indent — would shift
	   the layout every time somebody expanded a turn. */
	test("unfolded, renders exactly what it wraps and nothing more", () => {
		const fold = new TurnFoldComponent(STATS, false);
		fold.addChild(new Text("first child line", 0, 0));
		fold.addChild(new Text("second child line", 0, 0));

		const flat = [
			...new Text("first child line", 0, 0).render(60),
			...new Text("second child line", 0, 0).render(60),
		];

		expect(fold.render(60)).toEqual(flat);
	});

	test("folds and unfolds on demand", () => {
		const fold = new TurnFoldComponent(STATS, true);
		fold.addChild(new Text("hidden while folded", 0, 0));

		expect(fold.render(96)).toHaveLength(1);
		expect(stripAnsi(fold.render(96)[0] ?? "")).not.toContain("hidden while folded");

		fold.setFolded(false);
		expect(stripAnsi(fold.render(96).join("\n"))).toContain("hidden while folded");
	});

	/* applyChatExpansion gives agent messages a different flag than tools, so a
	   fold that forwarded one value to every child would hand agent messages the
	   tools' flag. The walker descends instead, and everything that scans the
	   transcript has to use it or it stops seeing folded turns. */
	test("hands its children back to anything walking the transcript", () => {
		const fold = new TurnFoldComponent(STATS, true);
		const inner = new Text("inner", 0, 0);
		fold.addChild(inner);
		const outer = new Text("outer", 0, 0);

		expect(flattenExpandableChildren([outer, fold])).toEqual([outer, inner]);
	});

	test("carries no expansion setters of its own, so the walker stays the one rule", () => {
		const fold = new TurnFoldComponent(STATS, true) as unknown as Record<string, unknown>;

		expect(typeof fold.setExpanded).toBe("undefined");
		expect(typeof fold.setAgentMessagesExpanded).toBe("undefined");
		expect(typeof fold.setEditDiffsExpanded).toBe("undefined");
	});
});

describe("what a folded turn is called", () => {
	beforeAll(() => {
		initTheme("relay");
		setKeybindings(new KeybindingsManager());
	});

	test("is the assistant's own first sentence, without its markup", () => {
		expect(summarizeTurnLabel("**Now** running the mutation gate. Then the rest.", ["ipython"])).toBe(
			"Now running the mutation gate.",
		);
	});

	test("falls back to what the calls did when it narrated nothing, never the tool's name", () => {
		expect(summarizeTurnLabel("", ["ipython", "ipython"])).toBe("Ran Python");
		expect(summarizeTurnLabel("   \n  ", ["read_file"])).toBe("Used read file");
		expect(summarizeTurnLabel("", ["ipython"])).not.toMatch(/ipython|bash/u);
	});

	test("never comes back empty", () => {
		expect(summarizeTurnLabel("", [])).toBe("Worked");
		expect(summarizeTurnLabel("***", [])).toBe("Worked");
	});
});

describe("the key that opens folded turns", () => {
	/* The mockup labels its folds ctrl+r, which here already opens heartbeats and
	   renames an agent — and no free ctrl+letter exists to take instead: the six
	   unclaimed ones are all terminal control aliases. ctrl+f looked free until
	   this suite found tui.editor.cursorRight holding it in array form, which is
	   why the check below scans both declaration shapes. */
	test("is alt+u, and takes nothing that was already bound", () => {
		expect(KEYBINDINGS["app.turns.expand"].defaultKeys).toBe("alt+u");
		// Since 31 Oct 2026 ctrl+r searches the prompt's history (T19); heartbeats open with /heartbeats.
		expect(KEYBINDINGS["app.history.search"].defaultKeys).toBe("ctrl+r");
	});

	test("is the only thing bound to it, in either layer", () => {
		// defaultKeys is a string for most bindings and an array for some — the
		// array form is what hid tui.editor.cursorRight's claim on ctrl+f.
		const keysOf = (keys: string | readonly string[]): string[] =>
			(Array.isArray(keys) ? keys : String(keys).split(",")).map((key) => key.trim());
		const appOwners = Object.entries(KEYBINDINGS)
			.filter(([, binding]) => keysOf(binding.defaultKeys).includes("alt+u"))
			.map(([name]) => name);
		expect(appOwners).toEqual(["app.turns.expand"]);

		const editorLayer = readFileSync(join(import.meta.dirname, "..", "..", "tui", "src", "keybindings.ts"), "utf8");
		expect(editorLayer).not.toContain('"alt+u"');
	});

	test("reaches the toggle from the editor and from the tray", () => {
		const source = readFileSync(
			join(import.meta.dirname, "..", "src", "modes", "interactive", "interactive-mode.ts"),
			"utf8",
		);

		expect(source).toContain('onAction("app.turns.expand", () => this.toggleTurnFolds())');
		expect(source).toContain('this.keybindings.matches(data, "app.turns.expand")');
		// The shortcut guide is derived from the registry, so naming it is enough.
		expect(source).toContain('this.getAppKeyDisplay("app.turns.expand")');
	});
});
