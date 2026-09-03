import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { clearDefaultTerminalColors, setDefaultTerminalColors, visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, describe, expect, test } from "vitest";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.js";
import { formatUserRowTimestamp } from "../src/modes/interactive/components/user-row.js";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.js";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

describe("UserMessageComponent", () => {
	afterEach(() => {
		clearDefaultTerminalColors();
	});

	test("emits the shell's prompt zones in order, without changing the row's height", () => {
		setDefaultTerminalColors({
			foreground: { r: 255, g: 255, b: 255 },
			background: { r: 0, g: 0, b: 0 },
		});
		initTheme("relay");

		const lines = new UserMessageComponent("hello").render(20);

		/* One row, not the three the padded bar occupied. The zone start opens it
		   and the end/final close it: prefixing the closing pair, which is what
		   upstream did, put the zone's end before its start the moment a prompt
		   fit on a single line. */
		expect(lines).toHaveLength(1);
		const row = lines[0] ?? "";
		expect(row.startsWith(OSC133_ZONE_START)).toBe(true);
		expect(row.endsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
		expect(row.indexOf(OSC133_ZONE_START)).toBeLessThan(row.indexOf(OSC133_ZONE_END));
		expect(row).toContain("hello");
		// Markers carry no width, so they cannot push the row past the terminal.
		expect(visibleWidth(row)).toBeLessThanOrEqual(20);
	});

	test("wraps a long prompt and closes the zone on the last row only", () => {
		clearDefaultTerminalColors();
		initTheme("relay");

		const lines = new UserMessageComponent("alpha beta gamma delta epsilon zeta eta theta").render(24);

		expect(lines.length).toBeGreaterThan(1);
		expect(lines[0]?.startsWith(OSC133_ZONE_START)).toBe(true);
		expect(lines[0]).not.toContain(OSC133_ZONE_END);
		expect(lines[lines.length - 1]?.endsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
	});

	test("colors only recognized leading slash commands", () => {
		clearDefaultTerminalColors();
		initTheme("dark");
		const recognized = (name: string) => name === "compact";

		const command = new UserMessageComponent("/compact focus on **errors**", undefined, recognized)
			.render(40)
			.join("\n");
		const unknown = new UserMessageComponent("/unknown focus here", undefined, recognized).render(40).join("\n");
		const embedded = new UserMessageComponent("Explain /compact", undefined, recognized).render(40).join("\n");

		expect(command).toContain(theme.fg("accent", "/compact"));
		expect(command).not.toContain("**errors**");
		expect(command).not.toBe(unknown);
		expect(unknown).not.toContain(theme.fg("accent", "/unknown"));
		expect(embedded).not.toContain(theme.fg("accent", "/compact"));
	});

	test.each([
		{
			name: "wide and multi-code-point command graphemes",
			message: "/命é令 arg **bold**",
			commandName: "命é令",
			expectedLines: ["", "/命é", "令", "arg", "bold", ""],
		},
		{
			name: "width-three command graphemes atomically",
			message: "/界ﾞx arg",
			commandName: "界ﾞx",
			expectedLines: ["", "/界ﾞ", "x", "arg", ""],
		},
	])("wraps $name at terminal width", ({ message, commandName, expectedLines }) => {
		initTheme("relay");
		/* Width 6, not 8: the chevron's gutter takes two columns where the bar took
		   two on each side, so 6 leaves content the same four columns the original
		   splits were measured at. A width that no longer wraps would assert
		   nothing about keeping a wide grapheme whole. */
		const lines = new UserMessageComponent(message, undefined, (name) => name === commandName).render(6);
		const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m|\x1b\]133;[ABC]\x07/g, "").trim());

		// Same split points as the bar produced; the blank padding rows are gone
		// and the first row now carries the chevron.
		const content = expectedLines.filter((line) => line !== "");
		expect(plainLines).toEqual(content.map((line, index) => (index === 0 ? `\u203a ${line}` : line)));
		expect(lines.every((line) => visibleWidth(line) <= 6)).toBe(true);
	});

	test("preserves mask-like argument text across narrow wraps", () => {
		initTheme("dark");
		const command = "/averyveryverylongcommand";
		const lines = new UserMessageComponent(
			`${command} 界\uE000`,
			undefined,
			(name) => name === command.slice(1),
		).render(8);
		const plain = lines.join("\n").replace(/\x1b\[[0-9;]*m|\x1b\]133;[ABC]\x07/g, "");

		expect(plain.replace(/\s+/g, "")).toContain(`${command}界\uE000`);
		expect(lines.every((line) => visibleWidth(line) <= 8)).toBe(true);
	});
});

describe("the user's chevron means the user spoke", () => {
	/* The mark behind a message is the ONE signal that says "you typed this".
	   When it was a dark bar, four things wore it that the user never said: a
	   session command's output, two compaction failure notices, and a record
	   Relay could not parse — so the transcript attributed Relay's own words,
	   and its own failures, to the person reading it. The mark is now a chevron,
	   which is harder to borrow by accident, and this keeps it honest. */
	test("is worn only by things the user actually said", () => {
		const interactiveDir = join(import.meta.dirname, "..", "src", "modes", "interactive");
		const wearers: string[] = [];
		const barWearers: string[] = [];
		const walk = (dir: string): void => {
			for (const entry of readdirSync(dir)) {
				const full = join(dir, entry);
				if (statSync(full).isDirectory()) walk(full);
				else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
					const code = readFileSync(full, "utf8").replace(/\/\*[\s\S]*?\*\//gu, " ");
					if (code.includes("renderUserRow(")) wearers.push(entry);
					if (code.includes("getUserMessageBackgroundColor()")) barWearers.push(entry);
				}
			}
		};
		walk(interactiveDir);
		expect(wearers.sort()).toEqual([
			"side-question.ts",
			"slash-command-message.ts",
			"user-message.ts",
			"user-row.ts",
		]);
		/* Nothing in the transcript wears the bar any more. theme.ts keeps the
		   accessor because `userMessageBg` still has a live job: it is the fill
		   behind the prompt you type into (getEditorBackgroundColor reads the same
		   role), which is why the colour survived rather than being deleted. This
		   asserts the transcript never reaches for it again. */
		expect(barWearers).toEqual(["theme.ts"]);
	});

	test("marks the prompt and hangs its wrapped lines under the words", () => {
		clearDefaultTerminalColors();
		initTheme("relay");

		const lines = new UserMessageComponent("alpha beta gamma delta epsilon zeta").render(20);
		const plain = lines.map((line) => stripAnsi(line).replace(/\x1b\]133;[ABC]\x07/g, ""));

		expect(plain[0]?.startsWith("› ")).toBe(true);
		expect(lines[0]).toContain(theme.fg("prompt", "›"));
		for (const line of plain.slice(1)) {
			expect(line.startsWith("  ")).toBe(true);
			expect(line.startsWith("› ")).toBe(false);
		}
		expect(lines.every((line) => visibleWidth(line) <= 20)).toBe(true);
	});

	test("sets the time at the right margin, and drops it rather than crowding the words", () => {
		clearDefaultTerminalColors();
		initTheme("relay");
		const at = new Date(2026, 8, 3, 4, 38).getTime();
		const stamp = formatUserRowTimestamp(at);

		const roomy = new UserMessageComponent("add rate limiting", undefined, undefined, at).render(60);
		expect(stripAnsi(roomy[0] ?? "")).toContain(stamp);
		expect(visibleWidth(roomy[0] ?? "")).toBeLessThanOrEqual(60);

		const tight = new UserMessageComponent("add rate limiting to the login endpoint", undefined, undefined, at);
		const tightFirst = stripAnsi(tight.render(24)[0] ?? "");
		expect(tightFirst).not.toContain(stamp);
	});

	test("keeps the shell's prompt zones so the terminal can still jump between turns", () => {
		clearDefaultTerminalColors();
		initTheme("relay");
		const lines = new UserMessageComponent("hello").render(30);

		expect(lines[0]).toContain(OSC133_ZONE_START);
		expect(lines[lines.length - 1]).toContain(OSC133_ZONE_END);
		expect(lines[lines.length - 1]).toContain(OSC133_ZONE_FINAL);
	});
});
