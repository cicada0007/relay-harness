/**
 * A device sign-in's code, put on the clipboard for the person reading it (LOGIN_BUILD §3.2 step 1, PLAN §9: "never
 * 'go to this URL and come back' without the code already on the clipboard").
 *
 * WHO GETS A COPY. Only a person at a terminal: a script, a pipe or a CI job has nobody to paste anything, and a
 * clipboard written there is somebody's clipboard written for no reason. So it is skipped when stdin or stdout is not a
 * terminal and in CI, whatever the terminal says. It never throws: a machine with no clipboard tool still shows the
 * code, which is all a device sign-in needs.
 *
 * OVER SSH, ONLY THE TERMINAL'S. Nobody pressed a key for this copy, so it does not write the far machine's own
 * clipboard, which belongs to whoever sits at that machine: it asks the person's terminal instead (OSC 52).
 */

import { type ClipboardTarget, copyToClipboard, copyToTerminalClipboard } from "./clipboard.js";
import { isCiRun, isRemoteShell } from "./headless.js";

export interface DeviceCodeCopyOptions {
	/** This machine's clipboard, then the terminal's; the real one unless a test says otherwise. */
	copy?: (text: string) => Promise<ClipboardTarget>;
	/** The terminal's clipboard alone, used over SSH; the real one unless a test says otherwise. */
	copyViaTerminal?: (text: string) => Promise<ClipboardTarget>;
	/** Whether a person is at this terminal; stdin and stdout both terminals unless a caller knows better. */
	interactive?: boolean;
	env?: NodeJS.ProcessEnv;
}

/** Copies `code` where someone can paste it. Undefined when it was not copied, and why is never an error. */
export async function copyDeviceCode(
	code: string,
	options: DeviceCodeCopyOptions = {},
): Promise<ClipboardTarget | undefined> {
	const env = options.env ?? process.env;
	const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
	if (!interactive || isCiRun(env) || code.trim() === "") return undefined;
	const copy = isRemoteShell(env)
		? (options.copyViaTerminal ?? copyToTerminalClipboard)
		: (options.copy ?? copyToClipboard);
	try {
		return await copy(code);
	} catch {
		return undefined;
	}
}

/**
 * The line under the code. Over SSH, and wherever no clipboard tool answered, the copy is a request to the terminal
 * (OSC 52) that some terminals ignore, so it says where it went rather than claiming it arrived.
 */
export function describeCodeCopy(target: ClipboardTarget): string {
	return target === "system"
		? "Code copied to the clipboard."
		: target === "tmux"
			? "Code copied to the tmux buffer."
			: "Code sent to your terminal's clipboard.";
}
