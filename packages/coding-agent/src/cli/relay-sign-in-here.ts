/**
 * The Relay device sign-in wired to this process, for the shell commands that sign a machine in: `relay login`, and
 * `relay upgrade` on a machine that is not signed in yet (ACCT-03).
 *
 * One wiring, so the two commands cannot drift apart: the network, a real clock and a sleep a cancel cuts short; this
 * terminal's keys and stdout; the page opened only where a browser can be used; the code put on the clipboard. The
 * sign-in itself, and what it prints, is relay-sign-in-terminal.ts's.
 */

import type { DeviceLoginPorts } from "../core/relay-account/device-login.js";
import { copyDeviceCode } from "../utils/device-code-clipboard.js";
import { detectNoBrowser, isCiRun } from "../utils/headless.js";
import { openUrl } from "../utils/open-url.js";
import { signInAtTerminal, stdinKeys, type TerminalSignInOutcome } from "./relay-sign-in-terminal.js";

/**
 * Whether a person is at this terminal to approve a code: stdin and stdout are terminals, and this is not CI. A CI job
 * with a pseudo-terminal has both ends a terminal, so only CI says nobody is there.
 */
export function personAtTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
	return process.stdin.isTTY === true && process.stdout.isTTY === true && !isCiRun(env);
}

/** The device sign-in at this process's terminal: the page opened only where a browser can be. */
export function signInHere(env: NodeJS.ProcessEnv = process.env): Promise<TerminalSignInOutcome> {
	const browser = detectNoBrowser(env) === undefined;
	return signInAtTerminal({
		ports: devicePorts(),
		write: (text) => process.stdout.write(text),
		keys: stdinKeys(),
		openUrl: browser ? openUrl : () => {},
		copyCode: (code) => copyDeviceCode(code, { env }),
		redraw: process.stdout.isTTY === true,
	});
}

/** One definition of the sign-in's ports: the network, a real clock and a sleep a cancel cuts short. */
function devicePorts(): DeviceLoginPorts {
	return {
		fetch: globalThis.fetch,
		sleep: (ms, signal) =>
			new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, ms);
				signal?.addEventListener(
					"abort",
					() => {
						clearTimeout(timer);
						resolve();
					},
					{ once: true },
				);
			}),
		now: () => Date.now(),
	};
}
