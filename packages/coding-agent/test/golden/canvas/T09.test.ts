/**
 * T09 · Watching the task log (w), full screen (decision 12), 137×40. Every row is this lane's: the title with the
 * filters, claude's rows with Relay's among them, the selected edit unfolded, the scrubber, the keys, the composer to
 * claude, and the status line as drawn (its plan meter the chat's own, given here as the design's sample).
 */

import { setMotionMode } from "@relay/tui";
import { beforeAll, describe, expect, test } from "vitest";
import { armBlocksPart } from "../../../src/modes/interactive/components/arm-blocks.js";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
import type { OverlayPorts } from "../../../src/modes/interactive/components/overlay-ports.js";
import { WatchOverlay } from "../../../src/modes/interactive/components/watch-overlay.js";
import { theme } from "../../../src/modes/interactive/theme/theme.js";
import { d28 } from "./decision-28.js";
import { ID, liveHost, meter, T09_NOW, t09Board } from "./running-fixtures.js";
import { expectGoldenRows, golden, useRelayTheme } from "./running-golden.js";
import { expectSpecRows } from "./spec-golden.js";

beforeAll(() => {
	process.env.TZ = "UTC";
	useRelayTheme();
	setMotionMode("full");
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function watch(verbs: string[] = []) {
	const board = t09Board();
	const host = {
		...liveHost(() => board, T09_NOW, verbs),
		branch: () => "main",
		planMeter: meter(theme.fg("muted", "claude 5h 33% · wk 51%  │  codex 5h 18% · wk 30%")),
	};
	const ports = {
		board: () => board,
		refreshBoard: async () => board,
		logLines: async () => [],
		taskLog: async () => board.logs?.[ID] ?? [],
		send: async () => ({ route: "steer", said: "Queued for upload-limits." }),
	} as unknown as OverlayPorts;
	const view = new WatchOverlay({ host, ports, taskId: ID, refreshMs: 0 });
	view.open();
	await flush();
	return view;
}

describe("T09 · watching the task log", () => {
	test("the title, claude's log with the selected edit unfolded, the keys, composer and status line are the design's", async () => {
		const view = await watch();
		// The selection moves up to 0042, which unfolds its edit.
		for (let press = 0; press < 6; press++) view.handleInput("\x1b[1;3A");
		const rows = view.render(137);
		expect(rows).toHaveLength(40);
		// Decision 28 (TUI craft spec §1.6, §6): no token count on the title; "Checking the work…", never "not verified
		// yet"; an agent's own run is "not Relay's check", never "not proof".
		expectGoldenRows("T09", rows.slice(0, 23), {
			at: 0,
			exceptions: [
				d28(
					0,
					"§1.6",
					"watch claude · upload-limits  ⠿ Working 7m 03s · Claude 11% of 5h · esc to interrupt   1 codex   2 claude   3 relay   0 all",
				),
				d28(
					7,
					"§2.3",
					"0039  07:01  claude  Bash     pnpm typecheck                          exit 0 · its own run, not Relay's check",
				),
				d28(
					8,
					"§6",
					"0040  07:02  relay   note     codex said done                         Checking the work… · on a clean copy",
				),
			],
		});
		// K17 (design spec §12): the needs-you count hides at 0, so the status line ends at "watching claude".
		const design = golden("T09").rows[39]!;
		const [left, right] = design.trimEnd().split(/ {4,}(?=claude 5h)/u) as [string, string];
		const shorter = left.replace(" · 0 need you", "");
		const meterOnly = right.replace(/ {4}\? keys$/u, "");
		const status = `${shorter}${" ".repeat(137 - shorter.length - meterOnly.length)}${meterOnly}`;
		expectSpecRows("T09", rows.slice(35, 40), {
			at: 35,
			amend: [{ row: 39, k: "K17", text: status }],
		});
	});

	test("/stop asks before stopping claude; esc asks too; ctrl+] then d goes back to the chat", async () => {
		const verbs: string[] = [];
		const view = await watch(verbs);
		for (const key of "/stop") view.handleInput(key);
		view.handleInput("\r");
		await flush();
		expect(view.render(137).join("\n")).toContain("? Stop claude?");
		// T10's question row, keys spelled out: N (keep running) is the default, esc cancels.
		expect(
			view
				.render(137)
				.join("\n")
				.replace(/\x1b\[[0-9;]*m/gu, ""),
		).toContain("y stop   N keep running   esc cancel");
		view.handleInput("y");
		expect(verbs).toEqual(["stop upload-limits claude"]);
		view.handleInput("\x1b");
		expect(view.render(137).join("\n")).toContain("? Stop claude?");
		view.handleInput("N");
		view.handleInput("\x1d");
		view.handleInput("d");
		expect(view.isClosed).toBe(true);
	});

	test("alt+1 shows codex, alt+3 Relay's own lines, alt+0 all", async () => {
		const view = await watch();
		view.handleInput("\x1b1");
		expect(view.render(137)[0]).toContain("watch codex");
		view.handleInput("\x1b3");
		expect(view.shown().every((row) => row.who === "relay")).toBe(true);
		view.handleInput("\x1b0");
		expect(view.render(137)[0]).toContain("watch upload-limits");
	});

	test("with the chat open, /stop leaves the view for T10's question in the chat, the watched agent chosen", async () => {
		const board = t09Board();
		const surface = new ChatSurface();
		surface.attach(
			liveHost(() => board, T09_NOW),
			[{ id: "arm-blocks-test", install: armBlocksPart({ afterExit: () => {} }).install }],
		);
		surface.publishBoard(board);
		const view = await watch();
		// esc asks first; a key that is not an answer was typing, and goes on to the composer.
		view.handleInput("\x1b");
		for (const key of "/stop upload-limits") view.handleInput(key);
		view.handleInput("\r");
		await flush();
		expect(view.isClosed).toBe(true);
		const rows = surface.liveBlocks()[0]!.component.render(137).join("\n");
		expect(rows).toContain("Stop which agent?");
		expect(rows).toMatch(/› claude /u);
		surface.dispose();
	});
});
