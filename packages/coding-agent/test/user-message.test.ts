import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { clearDefaultTerminalColors, setDefaultTerminalColors, visibleWidth } from "@relay/tui";
import { afterEach, describe, expect, test } from "vitest";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.js";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.js";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
const BG_RESET = "\x1b[49m";

describe("UserMessageComponent", () => {
	afterEach(() => {
		clearDefaultTerminalColors();
	});

	test("keeps user message height stable while moving closing OSC markers off line end", () => {
		setDefaultTerminalColors({
			foreground: { r: 255, g: 255, b: 255 },
			background: { r: 0, g: 0, b: 0 },
		});
		initTheme("dark");

		const component = new UserMessageComponent("hello");
		const lines = component.render(20);

		expect(lines).toHaveLength(3);
		expect(lines[0]).toContain(OSC133_ZONE_START);
		expect(lines[0].endsWith(BG_RESET)).toBe(true);
		expect(lines[0]).not.toContain(OSC133_ZONE_END);
		expect(lines[1]).toContain("hello");
		expect(lines[2].startsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
		expect(lines[2].endsWith(BG_RESET)).toBe(true);
	});

	test("uses the themed message background when terminal background is unknown", () => {
		clearDefaultTerminalColors();
		initTheme("dark");

		const component = new UserMessageComponent("hello");
		const lines = component.render(20);

		expect(lines[0].endsWith(BG_RESET)).toBe(true);
		expect(lines[2].endsWith(BG_RESET)).toBe(true);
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
		initTheme("dark");
		const lines = new UserMessageComponent(message, undefined, (name) => name === commandName).render(8);
		const plainLines = lines.map((line) => line.replace(/\x1b\[[0-9;]*m|\x1b\]133;[ABC]\x07/g, "").trim());

		expect(lines.every((line) => visibleWidth(line) === 8)).toBe(true);
		expect(plainLines).toEqual(expectedLines);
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
		expect(lines.every((line) => visibleWidth(line) === 8)).toBe(true);
	});
});

describe("the user's bar means the user spoke", () => {
	/* The dark bar behind a message is the ONE signal that says "you typed
	   this". Four things used to wear it that the user never said: a session
	   command's output, two compaction failure notices, and a record Relay
	   could not parse — so the transcript attributed Relay's own words, and its
	   own failures, to the person reading it. This keeps the bar honest. */
	test("is worn only by things the user actually said", () => {
		const componentsDir = join(import.meta.dirname, "..", "src", "modes", "interactive");
		const wearers: string[] = [];
		const walk = (dir: string): void => {
			for (const entry of readdirSync(dir)) {
				const full = join(dir, entry);
				if (statSync(full).isDirectory()) walk(full);
				else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
					const code = readFileSync(full, "utf8").replace(/\/\*[\s\S]*?\*\//gu, " ");
					if (code.includes("getUserMessageBackgroundColor()")) wearers.push(entry);
				}
			}
		};
		walk(componentsDir);
		expect(wearers.sort()).toEqual(["side-question.ts", "slash-command-message.ts", "theme.ts", "user-message.ts"]);
	});
});
