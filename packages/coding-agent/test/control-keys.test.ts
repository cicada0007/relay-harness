import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { CtrlCLadder, LADDER_ABSORB_MS } from "../src/modes/interactive/control/ctrl-c-ladder.js";
import { LEADER_BYTE, LEADER_WAIT_MS, LeaderKey } from "../src/modes/interactive/control/leader.js";

function clock() {
	let now = 0;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("CtrlCLadder (M04)", () => {
	it("walks the four rungs: interrupt, clear, arm, exit", () => {
		const c = clock();
		const ladder = new CtrlCLadder({ now: c.now });
		expect(ladder.press("ctrl+c", { working: true, hasText: true })).toBe("interrupt");
		c.advance(LADDER_ABSORB_MS);
		expect(ladder.press("ctrl+c", { working: false, hasText: true })).toBe("clear");
		expect(ladder.press("ctrl+c", { working: false, hasText: false })).toBe("arm");
		expect(ladder.press("ctrl+c", { working: false, hasText: false })).toBe("exit");
	});

	it("absorbs ctrl+c and esc within 1 s of an interrupt", () => {
		const c = clock();
		const ladder = new CtrlCLadder({ now: c.now });
		ladder.press("escape", { working: true, hasText: false });
		c.advance(999);
		expect(ladder.press("ctrl+c", { working: false, hasText: false })).toBe("absorb");
		expect(ladder.press("escape", { working: true, hasText: false })).toBe("absorb");
		c.advance(1);
		expect(ladder.press("ctrl+c", { working: false, hasText: false })).toBe("arm");
	});

	it("lets the exit arm lapse after 1 s, and any other key disarm it", () => {
		const c = clock();
		const ladder = new CtrlCLadder({ now: c.now });
		ladder.press("ctrl+c", { working: false, hasText: false });
		c.advance(1000);
		expect(ladder.press("ctrl+c", { working: false, hasText: false })).toBe("arm");
		ladder.disarm();
		expect(ladder.press("ctrl+c", { working: false, hasText: false })).toBe("arm");
	});

	it("leaves esc alone when nothing is running, so its own double-press still works", () => {
		const ladder = new CtrlCLadder();
		expect(ladder.press("escape", { working: false, hasText: true })).toBe("pass");
	});
});

describe("LeaderKey: ctrl+] reserved for attach (M06)", () => {
	it("waits 1 s for the second key and maps d b n s l", () => {
		const c = clock();
		const leader = new LeaderKey({ now: c.now });
		expect(leader.handle("x")).toEqual({ kind: "pass", data: "x" });
		expect(leader.handle(LEADER_BYTE)).toEqual({ kind: "pending" });
		expect(leader.handle("d")).toEqual({ kind: "action", action: "detach" });
		leader.handle(LEADER_BYTE);
		expect(leader.handle("q")).toEqual({ kind: "drop" });
		leader.handle(LEADER_BYTE);
		expect(leader.handle(LEADER_BYTE)).toEqual({ kind: "send-leader", data: LEADER_BYTE });
		leader.handle(LEADER_BYTE);
		c.advance(LEADER_WAIT_MS);
		expect(leader.handle("d")).toEqual({ kind: "pass", data: "d" });
	});
});

describe("keys (M04, M07 §03)", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "relay-keys-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("makes ctrl+j a newline and moves edit diffs to alt+e, keeping shift+enter", () => {
		const keys = new KeybindingsManager();
		expect(keys.getKeys("tui.input.newLine")).toEqual(["shift+enter", "ctrl+j"]);
		expect(keys.getKeys("app.edits.expand")).toEqual(["alt+e"]);
		expect(keys.matches("\x1b[106;5u", "tui.input.newLine")).toBe(true);
		expect(keys.matches("\x1be", "app.edits.expand")).toBe(true);
	});

	it("reserves ctrl+] as the leader without taking it from the editor", () => {
		const keys = new KeybindingsManager();
		expect(keys.getKeys("app.leader")).toEqual(["ctrl+]"]);
		expect(keys.getKeys("tui.editor.jumpForward")).toEqual(["ctrl+]"]);
	});

	it("reads ~/.relay/keys.json as an alias of keybindings.json; keys.json wins where both bind", () => {
		const agentDir = join(dir, "agent");
		const aliasPath = join(dir, "keys.json");

		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "keybindings.json"),
			JSON.stringify({ "app.tools.expand": "ctrl+x", "app.edits.expand": "alt+d" }),
		);
		writeFileSync(aliasPath, JSON.stringify({ "app.edits.expand": "alt+w" }));

		const keys = KeybindingsManager.create(agentDir, aliasPath);
		expect(keys.getKeys("app.tools.expand")).toEqual(["ctrl+x"]);
		expect(keys.getKeys("app.edits.expand")).toEqual(["alt+w"]);

		writeFileSync(aliasPath, JSON.stringify({ "app.edits.expand": "alt+q" }));
		keys.reload();
		expect(keys.getKeys("app.edits.expand")).toEqual(["alt+q"]);
	});

	it("works with keys.json alone", () => {
		const aliasPath = join(dir, "keys.json");
		writeFileSync(aliasPath, JSON.stringify({ "tui.input.newLine": ["shift+enter"] }));
		const keys = KeybindingsManager.create(join(dir, "none"), aliasPath);
		expect(keys.getKeys("tui.input.newLine")).toEqual(["shift+enter"]);
	});
});
