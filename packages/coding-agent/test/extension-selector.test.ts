import { visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ExtensionSelectorComponent } from "../src/modes/interactive/components/extension-selector.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const BACKGROUND_START = /\x1b\[(?:4[0-8]|48;5;\d+|48;2;\d+;\d+;\d+)m/;

function expectTrailingBackground(line: string | undefined, text: string): void {
	const renderedLine = line ?? "";
	const textEnd = renderedLine.indexOf(text) + text.length;
	expect(textEnd).toBeGreaterThanOrEqual(text.length);
	expect(renderedLine.slice(textEnd)).toMatch(BACKGROUND_START);
}

describe("ExtensionSelectorComponent", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("renders a multiline prompt with compact option rows", () => {
		const selector = new ExtensionSelectorComponent(
			[
				"Interrupted Python cell is still running",
				"Ctrl+C sent an interrupt, but the previous cell has not stopped yet.",
				"Waiting preserves the current kernel state. Killing restarts the kernel and loses in-memory variables.",
			].join("\n"),
			["Wait and preserve state", "Kill kernel and restart"],
			vi.fn(),
			vi.fn(),
			{ getRows: () => 24 },
		);

		const lines = selector.render(88);
		const outputLines = lines.map((line) => stripAnsi(line));
		const output = outputLines.join("\n");
		const waitIndex = outputLines.findIndex((line) => line.includes("Wait and preserve state"));
		const killIndex = outputLines.findIndex((line) => line.includes("Kill kernel and restart"));

		expect(output).toContain("Interrupted Python cell is still running");
		expect(output).toContain("Ctrl+C sent an interrupt");
		expect(output).toContain("Waiting preserves the current kernel state");
		expect(waitIndex).toBeGreaterThan(-1);
		expect(killIndex).toBe(waitIndex + 1);
		expectTrailingBackground(
			lines.find((line) => line.includes("Interrupted Python cell is still running")),
			"Interrupted Python cell is still running",
		);
		expectTrailingBackground(lines[waitIndex], "Wait and preserve state");
		expectTrailingBackground(lines[killIndex], "Kill kernel and restart");
		for (const line of lines) {
			expect(visibleWidth(line)).toBe(88);
		}
	});
});

describe('words typed at a menu (integration, 1 Nov 2026: "no" at /login opened its first row)', () => {
	beforeAll(() => {
		initTheme("dark");
	});

	function menu(options: string[]) {
		const picked: string[] = [];
		let cancelled = 0;
		const selector = new ExtensionSelectorComponent(
			"Log in",
			options,
			(option) => picked.push(option),
			() => {
				cancelled++;
			},
			{ getRows: () => 30 },
		);
		const type = (text: string) => {
			for (const ch of text) selector.handleInput(ch);
			selector.handleInput("\r");
		};
		return { selector, picked, cancelled: () => cancelled, type };
	}

	const LOGIN = [
		"Relay account   ✓ signed in as @relayevals",
		"claude          ✓ Claude Max plan",
		"codex           ✓ ChatGPT plan",
	];

	it('"no" backs out of a menu with no "no" row, and picks nothing', () => {
		const m = menu(LOGIN);
		m.type("no");
		expect(m.picked).toEqual([]);
		expect(m.cancelled()).toBe(1);
	});

	it('"yes" and "no" pick the rows that say so; a number picks its row; a name picks the one row it begins', () => {
		const confirm = menu(["Yes", "No"]);
		confirm.type("yes");
		expect(confirm.picked).toEqual(["Yes"]);
		const refuse = menu(["Yes", "No"]);
		refuse.type("nope");
		expect(refuse.picked).toEqual(["No"]);
		const third = menu(LOGIN);
		third.type("3");
		expect(third.picked).toEqual([LOGIN[2]]);
		const named = menu(LOGIN);
		named.type("claude");
		expect(named.picked).toEqual([LOGIN[1]]);
	});

	it("words that are none of these do nothing on Enter and say so; Enter alone still takes the highlighted row", () => {
		const m = menu(LOGIN);
		m.type("maybe");
		expect(m.picked).toEqual([]);
		expect(m.cancelled()).toBe(0);
		expect(stripAnsi(m.selector.render(100).join("\n"))).toContain('"maybe" is not one of these.');
		m.selector.handleInput("\r");
		expect(m.picked).toEqual([LOGIN[0]]);
	});

	it("j and k still move while nothing is typed; ok is a word", () => {
		const m = menu(["Continue", "Sign in again"]);
		m.selector.handleInput("j");
		m.selector.handleInput("\r");
		expect(m.picked).toEqual(["Sign in again"]);
		const ok = menu(["Continue", "Sign in again"]);
		ok.type("ok");
		expect(ok.picked).toEqual(["Continue"]);
	});
});
