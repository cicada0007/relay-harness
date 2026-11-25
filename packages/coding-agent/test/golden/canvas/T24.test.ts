/**
 * T24 · /config (match the canvas, 30 Oct 2026): the block `/config` prints into the chat, with the design's own
 * sample data, against the design's rows 1–33 and its key row (38) at 137 columns, each run in its role's theme
 * token; and the keys do what the key row says. Rows 37, 39 and 40 (the rules and the status line) are the home lane's.
 *
 * Decision 20 (1 Nov 2026): /settings is the one place for settings, and opens this block (/config still does). Its
 * title says Settings, and THIS MACHINE (the chat's model, the sign-ins, everything else) sits above the design's rows,
 * each row's Enter running its command; m and Enter on an agent pick its model with /model (no longer "change it
 * there"). Every row the design draws is checked as before, below those.
 *
 * Known exceptions:
 * - Decision 11: "notify  bell · desktop · phone" says "bell · desktop" until phone push exists.
 * - Not one of decisions 9–12 (reported for the founder): "ask to start  hard tasks only" shows only when the file says
 *   `ask_to_start = "hard"`. Today's task card asks before every task (T20), so without that line it says "every task".
 */

import type { Component } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import type { ArmOutcome } from "../../../src/core/meta/types.js";
import {
	agentRecords,
	ConfigBlock,
	type ConfigFacts,
	openConfig,
	setOrAddConfigValue,
} from "../../../src/modes/interactive/components/config-overlay.js";
import type { OverlayPorts } from "../../../src/modes/interactive/components/overlay-ports.js";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.js";
import { canvasHost, expectRole, goldenRange, goldenRows, plainRows } from "./canvas-kit.js";

const CONFIG = [
	"# Relay's rules for scriptonia. Commit this file to share them with your team.",
	"",
	"[proof]",
	'commands = ["npm run test"]',
	"known_failures = []",
	"",
	"[budget]",
	"task_five_hour_pct = 25",
	"weekly_reserve_pct = 20",
	"buy_extra_usage = false",
	"weaker_model_fallback = false",
	"",
	"[tasks]",
	'ask_to_start = "hard"',
	"",
	"[notify]",
	"bell = true",
	"desktop = true",
	"",
	"[look]",
	'theme = "auto"',
	'motion = "full"',
	'screen = "inline"',
	"",
].join("\n");

/** T24's sample: codex and claude signed in on their plans, gemini-cli declared but not installed. */
const FACTS: ConfigFacts = {
	agents: [
		{
			name: "claude",
			label: "Claude Code",
			on: true,
			model: "opus-5.5",
			plan: "Claude Max",
			record: { proven: 5, runs: 9 },
		},
		{
			name: "codex",
			label: "Codex CLI",
			on: true,
			model: "gpt-6.1-sol",
			plan: "ChatGPT Pro",
			record: { proven: 6, runs: 7 },
		},
		{ name: "gemini-cli", label: "Gemini CLI", on: false, missing: true, add: "relay agents add gemini-cli" },
	],
	apiKey: false,
	planUsage: [
		{ provider: "claude", plan: "Claude Max", fiveHourPct: 34, weekPct: 52 },
		{ provider: "codex", plan: "ChatGPT Pro", fiveHourPct: 18, weekPct: 30 },
	],
	lessons: { active: 3, proposed: 2 },
	diffColours: "colour-blind",
	leader: "ctrl+]",
	github: true,
};

const BOARD = { repo: "scriptonia", views: [] };

function setup(config: string | null = CONFIG) {
	const kit = canvasHost({ board: BOARD });
	let text = config ?? undefined;
	const ports = {
		readConfig: async () => text,
		writeConfig: async (next: string) => {
			text = next;
		},
		lessons: async () => ({ proposed: [], active: [] }),
		board: () => BOARD,
	} as unknown as OverlayPorts;
	const block = new ConfigBlock({ host: kit.host, ports }, { facts: async () => FACTS });
	return { ...kit, block, ports, text: () => text };
}

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ESC = "\x1b";

beforeAll(() => {
	initTheme("relay");
});

describe("T24 · /config", () => {
	test("rows 1–33 and the key row are the design's, exactly (decision 11 the one exception)", async () => {
		const { block } = setup();
		await block.load();
		const all = plainRows(block.render(137));
		const golden = goldenRange("T24", 1, 33);
		// Decision 11: bell only until phone push exists.
		golden[29] = golden[29]!.replace("bell · desktop · phone", "bell · desktop        ");
		// Decision 28 (TUI craft spec §6): each plan's share in the status line's short form, and the plan's rule.
		for (const [index, row] of golden.entries()) {
			golden[index] = row
				.replace(
					"now: claude 5h 34% · wk 52%  │  codex 5h 18% · wk 30%",
					"now: Claude 34% of 5h · ChatGPT 18% of 5h",
				)
				.replace(
					"up to 25% of a 5-hour window per agent, then it pauses",
					"a task pauses at 25% of a 5-hour window",
				);
		}
		// Decision 20: the title is /settings', and the first chosen row is THIS MACHINE's, not codex.
		expect(all.slice(0, 3)).toEqual([
			"› /settings",
			"",
			"Settings · scriptonia  saved as you go · this repo's to .relay/config.toml, commit it to share with your team",
		]);
		expect(all.slice(3, 9)).toEqual([
			"",
			"THIS MACHINE  every repo on this computer",
			"  › chat model       none yet   ↵ /model chat",
			"    sign-ins         Relay ✗ · claude ✓ · codex ✓   ↵ /login",
			"    everything else  editor, images, skills, transport …   ↵ /settings all",
			"",
		]);
		const rows = [all[0]!, all[1]!, all[2]!, all[3]!, ...all.slice(9)];
		golden[0] = all[0]!;
		golden[2] = all[2]!;
		golden[5] = golden[5]!.replace("  › codex", "    codex");
		expect(rows.slice(0, 33)).toEqual(golden);
		expect(rows.at(-1)).toBe(goldenRows("T24")[37].replace("m choose model", "m model"));
	});

	test("each run is drawn in its role's theme token", async () => {
		const { block } = setup();
		await block.load();
		const lines = block.render(137);
		const plain = plainRows(lines);
		expectRole(lines[0], "› /settings", "white");
		expectRole(lines[2], "Settings · scriptonia", "white");
		expectRole(
			lines[2],
			"saved as you go · this repo's to .relay/config.toml, commit it to share with your team",
			"dim",
		);
		expectRole(lines[4], "THIS MACHINE  every repo on this computer", "dim");
		// The selected row: text on the selected background.
		expect(lines[5]).toContain(theme.bg("selectedBg", theme.fg("text", `${plain[5]!}     `)));
		expectRole(lines[6], "   ↵ /login", "dim");
		const at = 5; // THIS MACHINE's rows push the design's down by five
		expectRole(lines[4 + at], plain[4 + at]!, "dim");
		expectRole(lines[7 + at], "off    not installed      relay agents add gemini-cli", "dim");
		expectRole(lines[10 + at], plain[10 + at]!, "dim");
		expectRole(lines[11 + at], "25%", "white");
		expectRole(lines[12 + at], "20%", "white");
		expectRole(lines[13 + at], " · never buy extra usage or use a weaker model without asking", "dim");
		expectRole(lines[18 + at], "hard tasks only", "white");
		expectRole(lines[18 + at], "     small and medium tasks start without the question", "dim");
		expectRole(lines[32 + at], "/lessons", "dim");
		expectRole(lines[32 + at], "helps Relay's weekly router; never includes code", "dim");
		const keys = lines.at(-1)!;
		for (const key of ["↑↓", "space", "↵", "m", "esc"]) expectRole(keys, key, "white");
		expectRole(keys, "back · changes are saved as you go", "dim");
	});

	test("↑↓ move between settings, ←→ and ↵ step a share, space changes a choice, saved as you go", async () => {
		const { block, text, calls } = setup();
		await block.load();
		// chat model, sign-ins, everything else, codex, claude, gemini-cli, then per task.
		for (const _ of [1, 2, 3, 4, 5, 6]) block.handleInput(DOWN);
		expect(plainRows(block.render(137))[16]).toMatch(/^ {2}› per task/u);
		block.handleInput("\x1b[C");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(text()).toContain("task_five_hour_pct = 30");
		expect(calls.status.at(-1)).toBe("task five hour pct is 30% · saved");
		// weekly reserve, ask to start, screen, motion.
		for (const _ of [1, 2, 3, 4]) block.handleInput(DOWN);
		block.handleInput(" ");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(text()).toContain('motion = "reduced"');
		expect(text()).toContain("# Relay's rules for scriptonia.");
		block.handleInput(UP);
		block.handleInput(ENTER);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(text()).toContain('screen = "fullscreen"');
	});

	test("m and enter on an agent pick its model with /model; THIS MACHINE's rows run their command", async () => {
		const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
		let { block, calls } = setup();
		await block.load();
		// m on a row that is not an agent does nothing; on codex it runs /model codex, closing the block.
		block.handleInput("m");
		expect(calls.typed).toEqual([]);
		for (const _ of [1, 2, 3]) block.handleInput(DOWN);
		block.handleInput("m");
		expect(calls.editor).toBe("/model codex");
		expect(calls.typed).toEqual(["\r"]);
		expect(block.isLive).toBe(false);
		expect(plainRows(block.render(137)).at(-1)).toBe(goldenRows("T24")[32]);
		// Enter on an agent that is off connects it: gemini-cli is no official agent, so it says how.
		({ block, calls } = setup());
		await block.load();
		for (const _ of [1, 2, 3, 4, 5]) block.handleInput(DOWN);
		block.handleInput(ENTER);
		expect(calls.status.at(-1)).toBe("relay agents add gemini-cli connects it.");
		// Enter on THIS MACHINE's rows runs /model chat, /login and /settings all.
		for (const [downs, command] of [
			[0, "/model chat"],
			[1, "/login"],
			[2, "/settings all"],
		] as const) {
			({ block, calls } = setup());
			await block.load();
			for (let i = 0; i < downs; i++) block.handleInput(DOWN);
			block.handleInput(ENTER);
			expect(calls.editor).toBe(command);
			expect(calls.typed).toEqual(["\r"]);
		}
		// openConfig puts it in the chat, with the keyboard, once the file and the facts are read.
		const fresh = setup();
		const opened = openConfig({ host: fresh.host, ports: fresh.ports }, { facts: async () => FACTS });
		expect(fresh.appended.at(-1)).not.toBe(opened);
		expect(fresh.calls.status.at(-1)).toBe("Reading settings…");
		await settle();
		expect(fresh.appended.at(-1)).toBe(opened);
		expect(fresh.calls.focused).toBe(opened);
	});

	test("in a chat that can, the key row stands in the prompt's place, with the keyboard; esc gives it back", async () => {
		const { host, calls, appended } = canvasHost({ board: BOARD });
		let inPrompt: (Component & { handleInput?(data: string): void }) | undefined;
		const chat = {
			...host,
			replacePrompt: (component: Component | undefined) => {
				inPrompt = component;
				calls.focused = component ?? "editor";
			},
			promptReplacement: () => inPrompt,
		};
		const ports = setup().ports;
		const opened = openConfig({ host: chat, ports }, { facts: async () => FACTS });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(appended.at(-1)).toBe(opened);
		expect(inPrompt).toBeDefined();
		expect(calls.focused).toBe(inPrompt);
		expect(plainRows(inPrompt!.render(137))).toEqual([goldenRows("T24")[37].replace("m choose model", "m model")]);
		// The block no longer draws the key row itself.
		expect(plainRows(opened.render(137)).join("\n")).not.toContain("esc back · changes are saved as you go");
		// Keys reach the block through the prompt's place; esc gives the prompt back.
		inPrompt!.handleInput?.(DOWN);
		expect(plainRows(opened.render(137))[6]).toMatch(/^ {2}› sign-ins/u);
		inPrompt!.handleInput?.(ESC);
		expect(inPrompt).toBeUndefined();
		expect(calls.focused).toBe("editor");
		expect(opened.isLive).toBe(false);
	});

	test("a setting the file does not have is added under its section; nothing else moves", () => {
		const base = '[look]\ntheme = "auto"\n\n[notify]\nbell = true\n';
		expect(setOrAddConfigValue(base, "look", "screen", '"inline"')).toBe(
			'[look]\ntheme = "auto"\nscreen = "inline"\n\n[notify]\nbell = true\n',
		);
		expect(setOrAddConfigValue(base, "tasks", "ask_to_start", '"hard"')).toBe(
			`${base.trimEnd()}\n\n[tasks]\nask_to_start = "hard"\n`,
		);
		expect(setOrAddConfigValue(base, "notify", "bell", "false")).toBe(base.replace("bell = true", "bell = false"));
	});

	test("with no file it writes nothing and says how one is made", async () => {
		const { block, text, calls } = setup(null);
		await block.load();
		for (const _ of [1, 2, 3, 4, 5, 6]) block.handleInput(DOWN);
		block.handleInput(ENTER);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(text()).toBeUndefined();
		expect(calls.status.at(-1)).toContain("no .relay/config.toml yet");
	});

	test("how often each agent was proven here comes from the router's outcomes", () => {
		const line = (harness: "codex" | "claude-code", proven: boolean, ending = "finished"): ArmOutcome =>
			({
				at: "",
				projectKey: "p",
				taskId: `${harness}-${Math.random()}`,
				kind: "feature",
				difficulty: "hard",
				arm: { harness, model: "default", strategy: "direct", budgetUsd: 0, where: "local" },
				ending,
				verified: proven,
				picked: proven,
				costUsd: 0,
				durationMs: 1,
			}) as ArmOutcome;
		const records = agentRecords([
			...Array.from({ length: 6 }, () => line("codex", true)),
			line("codex", false),
			line("codex", false, "cancelled"),
			...Array.from({ length: 5 }, () => line("claude-code", true)),
			...Array.from({ length: 4 }, () => line("claude-code", false)),
		]);
		expect(Object.fromEntries(records)).toEqual({ codex: { proven: 6, runs: 7 }, claude: { proven: 5, runs: 9 } });
	});

	test("nothing wraps at 80 columns", async () => {
		const { block } = setup();
		await block.load();
		for (const line of plainRows(block.render(80))) expect(line.length).toBeLessThanOrEqual(80);
	});
});
