/**
 * D-82: the launcher rule and its switch. Typing `relay` opens the Relay window only with the switch on, typed alone, at
 * an interactive terminal, in a graphical session, not over SSH and not in CI; anything else is the terminal as today.
 * Enter in the terminal closes the window's server and goes on into the terminal; Ctrl+C or the terminal closing ends.
 */

import { describe, expect, it } from "vitest";
import {
	graphicalSession,
	launchWindow,
	WINDOW_OPENED_LINE,
	type WindowLaunchInput,
	type WindowLaunchPorts,
	windowLaunchDecision,
} from "../src/cli/window-launch.js";
import { WINDOW_DEFAULT, WINDOW_ENV, windowEnabled } from "../src/core/window/switch.js";

const DESKTOP: WindowLaunchInput = {
	args: [],
	env: {},
	platform: "darwin",
	stdinIsTTY: true,
	stdoutIsTTY: true,
};

describe("the window's switch", () => {
	it("is off by default", () => {
		expect(WINDOW_DEFAULT).toBe(false);
		expect(windowEnabled({})).toBe(false);
	});

	it("is RELAY_WINDOW when that says on or off", () => {
		expect(WINDOW_ENV).toBe("RELAY_WINDOW");
		for (const on of ["1", "true", "yes", "on", " ON "]) expect(windowEnabled({ RELAY_WINDOW: on })).toBe(true);
		for (const off of ["0", "false", "no", "off"]) expect(windowEnabled({ RELAY_WINDOW: off })).toBe(false);
		expect(windowEnabled({ RELAY_WINDOW: "maybe" })).toBe(false);
	});
});

describe("the launcher rule", () => {
	it("opens the window for relay typed alone at a desktop terminal, with the switch on", () => {
		expect(windowLaunchDecision(DESKTOP, true)).toEqual({ open: true });
		expect(windowLaunchDecision({ ...DESKTOP, platform: "linux", env: { DISPLAY: ":0" } }, true)).toEqual({
			open: true,
		});
		expect(
			windowLaunchDecision({ ...DESKTOP, platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } }, true),
		).toEqual({ open: true });
	});

	it("stays in the terminal with the switch off, whatever else holds", () => {
		expect(windowLaunchDecision(DESKTOP, false)).toEqual({ open: false, reason: "switch-off" });
	});

	it("never opens a browser for a prompt, a flag or a command", () => {
		for (const args of [["fix the tests"], ["--continue"], ["queue", "list"], ["panel"], ["agents"], ["-p", "hi"]]) {
			expect(windowLaunchDecision({ ...DESKTOP, args }, true)).toEqual({ open: false, reason: "arguments" });
		}
	});

	it("never opens a browser in CI", () => {
		for (const env of [{ CI: "true" }, { GITHUB_ACTIONS: "true" }, { BUILDKITE: "1" }]) {
			expect(windowLaunchDecision({ ...DESKTOP, env }, true)).toEqual({ open: false, reason: "ci" });
		}
	});

	it("never opens a browser without a terminal at both ends", () => {
		expect(windowLaunchDecision({ ...DESKTOP, stdinIsTTY: false }, true)).toEqual({
			open: false,
			reason: "no-terminal",
		});
		expect(windowLaunchDecision({ ...DESKTOP, stdoutIsTTY: false }, true)).toEqual({
			open: false,
			reason: "no-terminal",
		});
	});

	it("stays in the terminal over SSH, on a Mac too", () => {
		for (const env of [
			{ SSH_CONNECTION: "10.0.0.2 52000 10.0.0.1 22" },
			{ SSH_TTY: "/dev/ttys004" },
			{ SSH_CLIENT: "10.0.0.2 52000 22" },
		]) {
			expect(windowLaunchDecision({ ...DESKTOP, env }, true)).toEqual({ open: false, reason: "ssh" });
			expect(windowLaunchDecision({ ...DESKTOP, platform: "linux", env: { ...env, DISPLAY: ":0" } }, true)).toEqual({
				open: false,
				reason: "ssh",
			});
		}
	});

	it("stays in the terminal on a machine without a screen", () => {
		expect(windowLaunchDecision({ ...DESKTOP, platform: "linux" }, true)).toEqual({
			open: false,
			reason: "no-screen",
		});
		expect(windowLaunchDecision({ ...DESKTOP, platform: "linux", env: { DISPLAY: " " } }, true)).toEqual({
			open: false,
			reason: "no-screen",
		});
		expect(windowLaunchDecision({ ...DESKTOP, platform: "win32" }, true)).toEqual({
			open: false,
			reason: "no-screen",
		});
		expect(graphicalSession({}, "darwin")).toBe(true);
		expect(graphicalSession({ DISPLAY: ":1" }, "freebsd")).toBe(true);
	});
});

/** The ports with a stand-in for each, recording what happened. */
function fakePorts(answer: { enter?: "enter" | "ended"; signal?: boolean }) {
	const happened: string[] = [];
	let stoppedListening = false;
	const ports: WindowLaunchPorts = {
		async start() {
			happened.push("start");
			return {
				link: "http://127.0.0.1:5000/login?token=t&to=window",
				close: async () => {
					happened.push("close");
				},
			};
		},
		openUrl: (url) => happened.push(`open ${url}`),
		write: (line) => happened.push(`say ${line}`),
		waitForEnter: () =>
			answer.enter === undefined ? new Promise(() => {}) : Promise.resolve(answer.enter as "enter" | "ended"),
		shutdown: () => ({
			next: answer.signal ? Promise.resolve("SIGINT" as NodeJS.Signals) : new Promise(() => {}),
			stop: () => {
				stoppedListening = true;
			},
		}),
	};
	return { ports, happened, stoppedListening: () => stoppedListening };
}

describe("opening the window", () => {
	it("opens the window's link, says one line, and on Enter closes it and goes on to the terminal", async () => {
		const { ports, happened, stoppedListening } = fakePorts({ enter: "enter" });
		await expect(launchWindow(ports)).resolves.toBe("terminal");
		expect(happened).toEqual([
			"start",
			"open http://127.0.0.1:5000/login?token=t&to=window",
			`say ${WINDOW_OPENED_LINE}`,
			"close",
		]);
		expect(WINDOW_OPENED_LINE).toBe("Relay opened in your browser. Press Enter to stay here instead.");
		// The terminal's own Ctrl+C handling takes over.
		expect(stoppedListening()).toBe(true);
	});

	it("ends, closing the server, on Ctrl+C or the terminal closing", async () => {
		const signalled = fakePorts({ signal: true });
		await expect(launchWindow(signalled.ports)).resolves.toBe("exit");
		expect(signalled.happened.at(-1)).toBe("close");

		const ended = fakePorts({ enter: "ended" });
		await expect(launchWindow(ended.ports)).resolves.toBe("exit");
		expect(ended.happened.at(-1)).toBe("close");
	});
});
