import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMotionMode, type MotionMode, setMotionMode } from "@relay/tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli/args.js";
import { ChatScreen, type ChatScreenHost } from "../src/core/screen/chat-screen.js";
import { resolveStartupMotion } from "../src/core/screen/motion-setup.js";
import {
	chooseScreenMode,
	FULLSCREEN_REVERTED_NOTICE,
	FullscreenStartTracker,
} from "../src/core/screen/screen-mode.js";
import { readTerminalState } from "../src/core/screen/terminal-state.js";
import { checkTmuxKeyboardSetup } from "../src/modes/shared/startup-notices.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "screen-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	setMotionMode("full");
});

describe("chooseScreenMode (T00 rule 1, M07 §06)", () => {
	it("is inline by default", () => {
		expect(chooseScreenMode({ env: {}, fullscreenSetting: false, isTTY: true })).toEqual({
			mode: "inline",
			source: "default",
		});
	});

	it("goes fullscreen only when asked, by flag, RELAY_SCREEN or the setting, in that order", () => {
		expect(
			chooseScreenMode({
				flags: { fullscreen: true },
				env: { RELAY_SCREEN: "inline" },
				fullscreenSetting: false,
				isTTY: true,
			}).mode,
		).toBe("fullscreen");
		expect(chooseScreenMode({ env: { RELAY_SCREEN: "fullscreen" }, fullscreenSetting: false, isTTY: true })).toEqual({
			mode: "fullscreen",
			source: "env",
		});
		expect(chooseScreenMode({ env: { RELAY_SCREEN: "inline" }, fullscreenSetting: true, isTTY: true }).mode).toBe(
			"inline",
		);
		expect(chooseScreenMode({ env: {}, fullscreenSetting: true, isTTY: true }).source).toBe("settings");
	});

	it("never goes fullscreen without a terminal", () => {
		expect(
			chooseScreenMode({ flags: { fullscreen: true }, env: {}, fullscreenSetting: true, isTTY: false }).mode,
		).toBe("inline");
	});

	it("puts --screen-reader above everything", () => {
		expect(
			chooseScreenMode({
				flags: { fullscreen: true, screenReader: true },
				env: {},
				fullscreenSetting: true,
				isTTY: true,
			}).mode,
		).toBe("linear");
		expect(chooseScreenMode({ env: { RELAY_SCREEN_READER: "1" }, fullscreenSetting: false, isTTY: true }).mode).toBe(
			"linear",
		);
	});

	it("reverts to inline after two failed starts and says so in one line", () => {
		const choice = chooseScreenMode({
			env: {},
			fullscreenSetting: true,
			isTTY: true,
			state: { fullscreenFailedStarts: 1, fullscreenStartPending: true },
		});
		expect(choice).toEqual({ mode: "inline", source: "reverted", notice: FULLSCREEN_REVERTED_NOTICE });
		expect(choice.notice?.split("\n")).toHaveLength(1);
	});
});

describe("FullscreenStartTracker", () => {
	it("counts a start the last run never confirmed, and forgets on confirm", () => {
		const tracker = new FullscreenStartTracker(join(dir, "state.json"));
		tracker.begin();
		tracker.begin(); // the first run died before confirming
		expect(tracker.state()).toEqual({ fullscreenFailedStarts: 1, fullscreenStartPending: true });
		tracker.confirm();
		expect(tracker.state()).toEqual({ fullscreenFailedStarts: 0, fullscreenStartPending: false });
	});
});

function fakeHost(overrides: Partial<ChatScreenHost> = {}) {
	const calls: string[] = [];
	let fullscreen = false;
	let motion: MotionMode | undefined;
	const host: ChatScreenHost = {
		isTTY: true,
		settings: {
			getFullscreen: () => fullscreen,
			setFullscreen: (v) => {
				fullscreen = v;
				calls.push(`setting:${v}`);
			},
			getMotion: () => motion,
			setMotion: (m) => {
				motion = m;
			},
		},
		enterFullscreen: () => calls.push("enter"),
		exitFullscreen: () => calls.push("exit"),
		enterLinear: () => calls.push("linear"),
		...overrides,
	};
	return { host, calls, setFullscreenSetting: (v: boolean) => (fullscreen = v) };
}

describe("ChatScreen", () => {
	it("starts inline and draws nothing on the alternate screen", () => {
		const { host, calls } = fakeHost();
		const screen = new ChatScreen(host, {}, { env: {}, statePath: join(dir, "s.json"), osReduceMotion: () => false });
		expect(screen.start()).toBeUndefined();
		expect(screen.mode).toBe("inline");
		expect(calls).toEqual([]);
	});

	it("enters fullscreen when asked and switches back with /screen inline", () => {
		const { host, calls } = fakeHost();
		const screen = new ChatScreen(
			host,
			{ fullscreen: true },
			{ env: {}, statePath: join(dir, "s.json"), osReduceMotion: () => false },
		);
		screen.start();
		expect(screen.mode).toBe("fullscreen");
		expect(screen.screenCommand("inline")).toEqual({ text: "Screen: inline · output stays in your scrollback" });
		expect(calls).toEqual(["enter", "setting:false", "exit"]);
		expect(screen.screenCommand("")).toEqual({ text: "Screen: inline · /screen fullscreen to switch" });
		expect(screen.screenCommand("sideways").error).toBe(true);
	});

	it("reverts to inline after two failed starts and turns the setting off", () => {
		const statePath = join(dir, "s.json");
		const { host, setFullscreenSetting } = fakeHost({
			enterFullscreen: () => {
				throw new Error("no alt screen");
			},
		});
		setFullscreenSetting(true);
		const first = new ChatScreen(host, {}, { env: {}, statePath, osReduceMotion: () => false });
		expect(first.start()).toBe("Fullscreen did not start, so this session is inline.");
		expect(first.mode).toBe("inline");
		const second = new ChatScreen(host, {}, { env: {}, statePath, osReduceMotion: () => false });
		expect(second.start()).toBe(FULLSCREEN_REVERTED_NOTICE);
		expect(host.settings.getFullscreen()).toBe(false);
		expect(readTerminalState(statePath).fullscreenFailedStarts).toBe(0);
	});

	it("reverts at start when the last runs died in fullscreen", () => {
		const statePath = join(dir, "s.json");
		const tracker = new FullscreenStartTracker(statePath);
		tracker.begin();
		tracker.begin();
		const { host, calls, setFullscreenSetting } = fakeHost();
		setFullscreenSetting(true);
		const screen = new ChatScreen(host, {}, { env: {}, statePath, osReduceMotion: () => false });
		expect(screen.start()).toBe(FULLSCREEN_REVERTED_NOTICE);
		expect(screen.mode).toBe("inline");
		expect(calls).toEqual(["setting:false"]);
	});

	it("confirms a fullscreen start that ran and exited cleanly", () => {
		const statePath = join(dir, "s.json");
		const { host } = fakeHost();
		const screen = new ChatScreen(host, { fullscreen: true }, { env: {}, statePath, osReduceMotion: () => false });
		screen.start();
		expect(readTerminalState(statePath).fullscreenStartPending).toBe(true);
		screen.stop();
		expect(readTerminalState(statePath).fullscreenStartPending).toBe(false);
	});

	it("gives --screen-reader linear output with motion off", () => {
		const { host, calls } = fakeHost();
		const screen = new ChatScreen(
			host,
			{ screenReader: true },
			{ env: {}, statePath: join(dir, "s.json"), osReduceMotion: () => false },
		);
		screen.start();
		expect(screen.mode).toBe("linear");
		expect(calls).toEqual(["linear"]);
		expect(getMotionMode()).toBe("off");
		expect(screen.motionCommand("full").error).toBe(true);
		expect(screen.screenCommand("fullscreen").error).toBe(true);
	});

	it("sets motion from /motion and saves it", () => {
		const { host } = fakeHost();
		const screen = new ChatScreen(host, {}, { env: {}, statePath: join(dir, "s.json"), osReduceMotion: () => false });
		screen.start();
		expect(screen.motionCommand("reduced")).toEqual({ text: "Motion: reduced" });
		expect(getMotionMode()).toBe("reduced");
		expect(host.settings.getMotion()).toBe("reduced");
		expect(screen.motionCommand("").text).toContain("Motion: reduced");
		expect(screen.motionCommand("wobbly").error).toBe(true);
	});
});

describe("startup motion (M01 precedence)", () => {
	it("weighs --screen-reader, then the flags, then env, config and OS", () => {
		const os = () => true;
		expect(
			resolveStartupMotion({ flags: { screenReader: true, motion: "full" }, env: {}, osReduceMotion: os }).mode,
		).toBe("off");
		expect(resolveStartupMotion({ flags: { reducedMotion: true }, env: { RELAY_MOTION: "full" } }).mode).toBe(
			"reduced",
		);
		expect(resolveStartupMotion({ env: { RELAY_MOTION: "off" }, configMotion: "full" }).mode).toBe("off");
		expect(resolveStartupMotion({ env: {}, configMotion: "full", osReduceMotion: os }).mode).toBe("full");
		expect(resolveStartupMotion({ env: {}, osReduceMotion: os })).toEqual({ mode: "reduced", source: "os" });
	});
});

describe("command-line flags", () => {
	it("parses --fullscreen, --screen-reader, --motion and --reduced-motion", () => {
		const args = parseArgs(["--fullscreen", "--screen-reader", "--motion", "off", "--reduced-motion"]);
		expect(args).toMatchObject({ fullscreen: true, screenReader: true, motion: "off", reducedMotion: true });
		expect(args.unknownFlags.size).toBe(0);
		expect(parseArgs(["--motion=reduced"]).motion).toBe("reduced");
		expect(parseArgs(["--motion", "fast"]).diagnostics[0]?.message).toBe("--motion must be full, reduced or off");
	});
});

describe("tmux hint (M07 §04)", () => {
	it("names the missing options once, ever", async () => {
		const statePath = join(dir, "s.json");
		const read = async (name: string) => (name === "extended-keys" ? "on" : "off");
		const hint = await checkTmuxKeyboardSetup({ env: { TMUX: "/tmp/tmux-1/default,1,0" }, read, statePath });
		expect(hint).toBe(
			"tmux needs allow-passthrough, focus-events. Add to ~/.tmux.conf and restart tmux: set -g allow-passthrough on · set -g focus-events on",
		);
		expect(await checkTmuxKeyboardSetup({ env: { TMUX: "x" }, read, statePath })).toBeUndefined();
	});

	it("says nothing outside tmux, when tmux will not answer, or when all is set", async () => {
		const statePath = join(dir, "s.json");
		expect(await checkTmuxKeyboardSetup({ env: {}, read: async () => "off", statePath })).toBeUndefined();
		expect(
			await checkTmuxKeyboardSetup({ env: { TMUX: "x" }, read: async () => undefined, statePath }),
		).toBeUndefined();
		expect(
			await checkTmuxKeyboardSetup({
				env: { TMUX: "x" },
				read: async (name) => (name === "extended-keys-format" ? "csi-u" : "on"),
				statePath,
			}),
		).toBeUndefined();
		expect(readTerminalState(statePath).tmuxHintShown).toBeUndefined();
	});
});
