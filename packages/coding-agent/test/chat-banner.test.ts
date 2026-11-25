/**
 * The top of the chat (12 Nov 2026, "make it tasteful"): the capsule with its baton, a greeting by name, the agents and
 * the folder, where there is room; the one quiet line where there is not.
 */

import chalk from "chalk";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	BANNER_MIN_COLUMNS,
	BANNER_MIN_ROWS,
	BATON_STEP_MS,
	bannerFits,
	bannerLines,
	ChatBanner,
	type ChatHeaderData,
	greeting,
} from "../src/modes/interactive/components/chat-header.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const EVENING = new Date(2026, 10, 12, 19, 30);

function data(over: Partial<ChatHeaderData> = {}): ChatHeaderData {
	return {
		version: "0.6.131",
		cwd: () => "/work/linkly",
		branch: () => "main",
		agents: () => [
			{ name: "claude", ready: true, plan: "Claude Max" },
			{ name: "codex", ready: true, plan: "ChatGPT" },
		],
		...over,
	};
}

const plain = (rows: readonly string[]) => rows.map((row) => stripAnsi(row));

beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

afterEach(() => {
	vi.useRealTimers();
});

describe("the banner at the top of the chat", () => {
	it("draws the capsule with its baton, and beside it Relay, a greeting by name, the agents and the folder", () => {
		// The first name only, with no "@" (the TUI craft spec §3.4, decision 28).
		expect(plain(bannerLines(data(), 120, { now: EVENING, account: "Sathwik" }))).toEqual([
			"   ▄▄▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▄▄       Relay 0.6.131",
			" ▄▀                   ▀▄     Good evening, Sathwik.",
			" █      · · →          █",
			" ▀▄        ▄▄▄        ▄▀     claude ✓ Claude Max   codex ✓ ChatGPT",
			"   ▀▀▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▀▀       /work/linkly · main",
		]);
	});

	it("greets without a name when the account has none, and marks an agent that is not ready", () => {
		const rows = plain(
			bannerLines(data({ agents: () => [{ name: "claude", ready: false }], branch: () => "not a repo" }), 100, {
				now: new Date(2026, 10, 12, 8),
			}),
		);
		expect(rows[1]).toContain("Good morning.");
		expect(rows[1]).not.toContain(",");
		expect(rows[3]).toContain("claude ✗");
		expect(rows[4]).toContain("/work/linkly · not a repo");
	});

	it("never draws past the width: the plan names go first, then the folder is cut in the middle", () => {
		const long = data({ cwd: () => "/work/a-very-long-folder-name/with/many/parts/inside/it/linkly" });
		for (const width of [64, 72, 80, 100]) {
			for (const row of plain(bannerLines(long, width, { now: EVENING, account: "Sathwik" }))) {
				expect([...row].length).toBeLessThanOrEqual(width);
			}
		}
		expect(plain(bannerLines(long, 64, { now: EVENING }))[3]).toBe(" ▀▄        ▄▄▄        ▄▀     claude ✓   codex ✓");
	});

	it("says the time of day by this machine's clock", () => {
		expect(greeting(new Date(2026, 0, 1, 5))).toBe("Good morning");
		expect(greeting(new Date(2026, 0, 1, 12))).toBe("Good afternoon");
		expect(greeting(new Date(2026, 0, 1, 17))).toBe("Good evening");
		expect(greeting(new Date(2026, 0, 1, 2))).toBe("Good evening");
	});

	it("keeps the one quiet line on a small terminal", () => {
		expect(bannerFits(BANNER_MIN_COLUMNS, BANNER_MIN_ROWS)).toBe(true);
		expect(bannerFits(BANNER_MIN_COLUMNS - 1, 50)).toBe(false);
		expect(bannerFits(200, BANNER_MIN_ROWS - 1)).toBe(false);
		const small = new ChatBanner(data(), { rows: () => 24 });
		expect(plain(small.render(80))).toEqual([
			"",
			"relay 0.6 · claude ✓ Claude Max · codex ✓ ChatGPT · /work/linkly · main",
		]);
	});

	it("puts where you left off under the banner, after a blank row", () => {
		const banner = new ChatBanner(data({ hint: () => "Last chat here: “fix the test” · 3 min ago" }), {
			rows: () => 40,
			now: () => EVENING,
		});
		const rows = plain(banner.render(120));
		expect(rows).toHaveLength(8);
		expect(rows[0]).toBe("");
		expect(rows.slice(-2)).toEqual(["", "Last chat here: “fix the test” · 3 min ago"]);
	});

	it("slides the baton in once, from the first frame that shows it, then never moves again", () => {
		vi.useFakeTimers();
		const requestRender = vi.fn();
		const banner = new ChatBanner(data(), { rows: () => 40, now: () => EVENING, slide: { requestRender } });
		const batonRow = () => plain(banner.render(120))[3];
		// Nothing runs before the banner is drawn.
		vi.advanceTimersByTime(BATON_STEP_MS * 20);
		expect(requestRender).not.toHaveBeenCalled();
		expect(batonRow().startsWith(" █→")).toBe(true);
		vi.advanceTimersByTime(BATON_STEP_MS);
		expect(batonRow().startsWith(" █· →")).toBe(true);
		vi.advanceTimersByTime(BATON_STEP_MS * 10);
		expect(batonRow()).toBe(" █      · · →          █");
		const frames = requestRender.mock.calls.length;
		expect(frames).toBe(5);
		vi.advanceTimersByTime(BATON_STEP_MS * 10);
		expect(requestRender.mock.calls.length).toBe(frames);
		banner.dispose();
	});

	it("is whole on a first run in a folder that is not a repo, with no agents (20 Nov 2026)", () => {
		const banner = new ChatBanner(data({ agents: () => [], branch: () => undefined, cwd: () => "/work/notes" }), {
			rows: () => 40,
			now: () => EVENING,
			account: () => "Relay",
			hidden: () => false,
		});
		expect(plain(banner.render(100)).map((row) => row.trimEnd())).toEqual([
			"",
			"   ▄▄▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▄▄       Relay 0.6.131",
			" ▄▀                   ▀▄     Good evening, Relay.",
			" █      · · →          █",
			" ▀▄        ▄▄▄        ▄▀",
			"   ▀▀▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▀▀       /work/notes",
		]);
	});

	it("draws nothing while a first run that just finished keeps its steps as the top (O09)", () => {
		let kept = true;
		const banner = new ChatBanner(data(), { rows: () => 40, now: () => EVENING, hidden: () => kept });
		expect(banner.render(120)).toEqual([]);
		kept = false;
		expect(plain(banner.render(120))[1]).toContain("Relay 0.6.131");
	});

	it("is at rest from the start without the slide (reduced motion)", () => {
		const banner = new ChatBanner(data(), { rows: () => 40, now: () => EVENING });
		expect(plain(banner.render(120))[3]).toBe(" █      · · →          █");
	});
});
