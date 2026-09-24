/**
 * The Relay device sign-in at a plain terminal (ACCT-03): the page, the code and the wait, printed rather than drawn,
 * for `relay login`, and for `relay upgrade` on a machine that is not signed in yet (LOGIN_PLAN §3 P1).
 *
 * THE SAME SIGN-IN. The protocol is RelaySignInDriver's, which `/account login` and the panel follow too: the same
 * requests, the same account file, the same new code on one key when a code expires or is declined. Only the rendering
 * is this file's: lines on stdout, and one line redrawn in place while it waits when stdout is a terminal.
 *
 * Only a person can approve a device code, so this is only ever run where one is at the terminal; the command that
 * calls it refuses a run nobody is watching before it gets here.
 */

import type { DeviceLoginPorts } from "../core/relay-account/device-login.js";
import type { RelaySignInState } from "../modes/interactive/components/relay-sign-in.js";
import { RELAY_CODE_REQUEST, RelaySignInDriver } from "../modes/interactive/relay-sign-in-flow.js";
import type { ClipboardTarget } from "../utils/clipboard.js";
import { describeCodeCopy } from "../utils/device-code-clipboard.js";

export type TerminalSignInOutcome =
	| { kind: "linked"; account: string | null }
	| { kind: "cancelled" }
	| { kind: "failed"; message: string };

/** Keys pressed at the terminal. */
export interface TerminalKeys {
	/** Calls `onKey` with each key pressed until the returned function is called. */
	listen(onKey: (key: string) => void): () => void;
}

export interface TerminalSignInOptions {
	ports: DeviceLoginPorts;
	/** Where the lines go; stdout unless a test says otherwise. */
	write: (text: string) => void;
	keys: TerminalKeys;
	/** Opens the sign-in page; a no-op where no browser can be used (SSH, CI, no display). */
	openUrl: (url: string) => void;
	/** Puts the code on the clipboard as it appears; undefined when it was not copied. */
	copyCode?: (code: string) => Promise<ClipboardTarget | undefined>;
	/** Whether the waiting line may be redrawn in place. False prints it once per code. */
	redraw: boolean;
}

/** q, Esc and Ctrl+C stop; in raw mode Ctrl+C arrives as a key, not a signal. */
const STOP_KEYS = new Set(["q", "Q", "\u001b", "\u0003"]);
const NEW_CODE_KEYS = new Set(["r", "R", "\r", "\n"]);

/** Clears the line the cursor is on and returns to its start. */
const CLEAR_LINE = "\r\u001b[2K";

/**
 * Runs one sign-in to its end at this terminal: linked, cancelled (q, Esc or Ctrl+C), or failed. A code that expired
 * or was declined asks for a new one on r or Enter rather than ending.
 */
export function signInAtTerminal(options: TerminalSignInOptions): Promise<TerminalSignInOutcome> {
	const { write, redraw } = options;
	return new Promise((resolve) => {
		let settled = false;
		let phase: RelaySignInState["phase"] = "idle";
		let codeEnded = false;
		/** The code whose Open and Code lines are printed, and what was last said about its copy. */
		let shownCode: string | undefined;
		let shownCopy: ClipboardTarget | undefined;
		/** Whether the cursor sits at the end of an unfinished waiting line. */
		let lineOpen = false;

		const endLine = () => {
			if (lineOpen) write("\n");
			lineOpen = false;
		};
		const waitingLine = (secondsRemaining: number) =>
			`  Waiting for approval, ${formatRemaining(secondsRemaining)} left. q stops.`;

		const finish = (outcome: TerminalSignInOutcome) => {
			if (settled) return;
			settled = true;
			endLine();
			stopListening();
			driver.dispose();
			resolve(outcome);
		};

		const render = (state: RelaySignInState) => {
			phase = state.phase;
			switch (state.phase) {
				case "starting":
					endLine();
					codeEnded = false;
					write("Asking for a sign-in code…\n");
					return;
				case "waiting": {
					if (state.userCode !== shownCode) {
						endLine();
						shownCode = state.userCode;
						shownCopy = undefined;
						write(`  Open   ${state.verificationUri}   (on any device)\n`);
						write(`  Code   ${state.userCode}\n`);
						write(waitingLine(state.secondsRemaining));
						lineOpen = true;
					}
					if (state.codeCopied && state.codeCopied !== shownCopy) {
						shownCopy = state.codeCopied;
						write(redraw ? CLEAR_LINE : "\n");
						write(`  ${describeCodeCopy(state.codeCopied)}\n`);
						write(waitingLine(state.secondsRemaining));
						lineOpen = true;
						return;
					}
					if (redraw && lineOpen) write(`${CLEAR_LINE}${waitingLine(state.secondsRemaining)}`);
					return;
				}
				case "linked":
					endLine();
					write(`Signed in to Relay${state.account ? ` as @${state.account}` : ""}.\n`);
					finish({ kind: "linked", account: state.account });
					return;
				case "failed":
					endLine();
					shownCode = undefined;
					write(`${state.message}\n`);
					if (state.codeEnded) {
						codeEnded = true;
						write(`${RELAY_CODE_REQUEST}\n`);
						write("Press r or Enter for a new code, or q to stop.\n");
						return;
					}
					finish({ kind: "failed", message: state.message });
					return;
				case "idle":
					finish({ kind: "cancelled" });
					return;
			}
		};

		const driver = new RelaySignInDriver({
			ports: options.ports,
			setState: render,
			openUrl: options.openUrl,
			...(options.copyCode ? { copyCode: options.copyCode } : {}),
		});

		const stopListening = options.keys.listen((key) => {
			if (settled) return;
			if (STOP_KEYS.has(key)) {
				if (phase === "starting" || phase === "waiting") {
					// The driver cancels to "idle", which ends the sign-in above.
					driver.cancel();
				} else {
					finish({ kind: "cancelled" });
				}
				return;
			}
			if (codeEnded && phase === "failed" && NEW_CODE_KEYS.has(key)) {
				void driver.start();
			}
		});

		void driver.start();
	});
}

/** Keys from this process's terminal, one keypress at a time, with the terminal put back as it was afterwards. */
export function stdinKeys(input: NodeJS.ReadStream = process.stdin): TerminalKeys {
	return {
		listen(onKey) {
			const wasRaw = input.isRaw === true;
			input.setRawMode?.(true);
			input.resume();
			const onData = (data: Buffer | string) => onKey(typeof data === "string" ? data : data.toString("utf8"));
			input.on("data", onData);
			return () => {
				input.off("data", onData);
				input.setRawMode?.(wasRaw);
				input.pause();
			};
		},
	};
}

function formatRemaining(seconds: number): string {
	const safe = Math.max(0, Math.floor(seconds));
	return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}
