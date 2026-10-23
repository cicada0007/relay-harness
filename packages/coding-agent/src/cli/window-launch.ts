/**
 * THE LAUNCHER RULE (D-82): whether typing `relay` opens the Relay window or stays in the terminal.
 *
 * Behind the window's switch (`core/window/switch.ts`), off by default. With it on, `relay` typed alone, at an
 * interactive terminal, in a graphical session (a macOS desktop, or DISPLAY or WAYLAND_DISPLAY on Linux) and not over
 * SSH, opens the window: the local panel's window pages in the default browser. The terminal says one line, and Enter
 * there closes the window's server and goes on into the terminal exactly as before. Anything else is the terminal as
 * today: a prompt or a command, CI, no terminal, SSH, no screen.
 *
 * The window is served by a panel server this process starts for itself, on a free loopback port, with the panel's own
 * sign-in link. It is not announced as the machine's panel (DASH-14), because it lives only as long as this `relay`:
 * Enter, Ctrl+C or closing the terminal stops it.
 */

import { getAgentDir } from "../config.js";
import { windowLink } from "../panel/running.js";
import { PANEL_SHUTDOWN_SIGNALS } from "../panel/server.js";
import { isCiRun, isRemoteShell } from "../utils/headless.js";
import { openUrl } from "../utils/open-url.js";
import { createLocalPanel } from "./panel-command.js";

export interface WindowLaunchInput {
	/** What was typed after `relay`. */
	args: readonly string[];
	env: NodeJS.ProcessEnv;
	platform: NodeJS.Platform;
	stdinIsTTY: boolean;
	stdoutIsTTY: boolean;
}

/** Why `relay` stays in the terminal, in a few words, for tests and the log. */
export type TerminalReason = "switch-off" | "arguments" | "ci" | "no-terminal" | "ssh" | "no-screen";

export type WindowLaunchDecision = { open: true } | { open: false; reason: TerminalReason };

/** The one line the terminal says once the window has opened. */
export const WINDOW_OPENED_LINE = "Relay opened in your browser. Press Enter to stay here instead.";

/** The launcher rule. `switchOn` is the window's switch, read by the caller. */
export function windowLaunchDecision(input: WindowLaunchInput, switchOn: boolean): WindowLaunchDecision {
	if (!switchOn) return { open: false, reason: "switch-off" };
	// A prompt, a flag or a command is the person asking the terminal for something.
	if (input.args.length > 0) return { open: false, reason: "arguments" };
	if (isCiRun(input.env)) return { open: false, reason: "ci" };
	if (!input.stdinIsTTY || !input.stdoutIsTTY) return { open: false, reason: "no-terminal" };
	if (isRemoteShell(input.env)) return { open: false, reason: "ssh" };
	if (!graphicalSession(input.env, input.platform)) return { open: false, reason: "no-screen" };
	return { open: true };
}

/**
 * Whether `relay` opens the terminal's work screens (D-86): typed alone at a terminal with the switch on, where the
 * window cannot open (over SSH, without a screen, on Windows) or did and the person pressed Enter to stay here. They
 * are the window's first run and Home, drawn in the terminal; anything else is the terminal as before.
 */
export function opensWorkScreens(decision: WindowLaunchDecision): boolean {
	return decision.open || decision.reason === "ssh" || decision.reason === "no-screen";
}

/** A macOS desktop, or a Linux (or other Unix) session with X or Wayland. Windows waits for the native window. */
export function graphicalSession(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
	if (platform === "darwin") return true;
	if (platform === "win32") return false;
	return nonEmpty(env.DISPLAY) || nonEmpty(env.WAYLAND_DISPLAY);
}

function nonEmpty(value: string | undefined): boolean {
	return value !== undefined && value.trim() !== "";
}

/** What the window needs from the world, so the flow can be tested without a browser, a terminal or a port. */
export interface WindowLaunchPorts {
	/** Starts the window's server and resolves with the link that signs the browser in and lands on the window. */
	start(): Promise<{ link: string; close(): Promise<void> }>;
	openUrl(url: string): void;
	write(line: string): void;
	/** Resolves when the person presses Enter ("enter"), or the terminal's input ends ("ended"). */
	waitForEnter(): Promise<"enter" | "ended">;
	/** The first shutdown signal (Ctrl+C, the terminal closing), and what stops listening for one. */
	shutdown(): { next: Promise<NodeJS.Signals>; stop(): void };
}

/**
 * Opens the window and waits. "terminal": the person pressed Enter, the window's server is closed, and `relay` goes on
 * into the terminal as it always has. "exit": the terminal was closed, or Ctrl+C was pressed, and the server is closed.
 */
export async function launchWindow(ports: WindowLaunchPorts): Promise<"terminal" | "exit"> {
	const server = await ports.start();
	ports.openUrl(server.link);
	ports.write(WINDOW_OPENED_LINE);
	const shutdown = ports.shutdown();
	const outcome = await Promise.race([
		ports.waitForEnter().then((answer) => (answer === "enter" ? ("terminal" as const) : ("exit" as const))),
		shutdown.next.then(() => "exit" as const),
	]);
	// The terminal's own Ctrl+C handling takes over from here.
	shutdown.stop();
	await server.close();
	return outcome;
}

/** The shutdown signals the panel stops on, listened for until `stop`, so the TUI after it gets its own. */
export function shutdownSignals(signals: readonly NodeJS.Signals[]): { next: Promise<NodeJS.Signals>; stop(): void } {
	let stop = () => {};
	const next = new Promise<NodeJS.Signals>((resolve) => {
		const onSignal = (signal: NodeJS.Signals) => {
			stop();
			resolve(signal);
		};
		for (const each of signals) process.on(each, onSignal);
		stop = () => {
			for (const each of signals) process.off(each, onSignal);
		};
	});
	return { next, stop: () => stop() };
}

/** Enter on this process's terminal, read as a line, with the terminal left as it was found for the TUI after it. */
export function waitForEnterOnStdin(stdin: NodeJS.ReadStream = process.stdin): Promise<"enter" | "ended"> {
	return new Promise((resolve) => {
		const finish = (answer: "enter" | "ended") => {
			stdin.off("data", onData);
			stdin.off("end", onEnd);
			stdin.pause();
			resolve(answer);
		};
		const onData = (chunk: Buffer | string) => {
			if (String(chunk).includes("\n") || String(chunk).includes("\r")) finish("enter");
		};
		const onEnd = () => finish("ended");
		stdin.on("data", onData);
		stdin.on("end", onEnd);
		stdin.resume();
	});
}

/**
 * The ports as `relay` uses them: a panel server over this machine's files on a free loopback port, with the window's
 * pages on, the default browser, this terminal. Nothing the server would print reaches the terminal, so the terminal
 * after Enter starts as clean as it always did.
 */
export function defaultWindowPorts(cwd: string): WindowLaunchPorts {
	return {
		async start() {
			const { panel, state } = createLocalPanel({ agentDir: getAgentDir(), cwd, log: () => {}, window: true });
			const port = await panel.listen(0);
			// As `relay panel` does: every run log read once now, so the first page does not wait on a long history.
			void state.allRuns().catch(() => {});
			return { link: windowLink(port, panel.access.token), close: () => panel.close() };
		},
		openUrl,
		write: (line) => process.stdout.write(`${line}\n`),
		waitForEnter: () => waitForEnterOnStdin(),
		shutdown: () => shutdownSignals(PANEL_SHUTDOWN_SIGNALS),
	};
}
