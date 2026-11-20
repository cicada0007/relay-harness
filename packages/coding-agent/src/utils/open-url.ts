/**
 * Open a URL in the user's browser, best effort.
 *
 * Best effort is the whole contract: every caller shows the URL on screen as
 * well, so a machine with no browser — a container, a remote shell over ssh —
 * loses nothing when this silently does nothing. It never throws and never
 * reports, because there is no failure here a user needs to act on.
 */

import { execFile } from "node:child_process";
import { win32 } from "node:path";

function openCommand(url: string): [string, ...string[]] {
	return process.platform === "darwin"
		? ["open", url]
		: process.platform === "win32"
			? [
					win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"),
					"url.dll,FileProtocolHandler",
					url,
				]
			: ["xdg-open", url];
}

export function openUrl(url: string): void {
	const [command, ...args] = openCommand(url);
	execFile(command, args, () => {});
}

/**
 * Added 20 Nov 2026 for `relay topup`: the same best effort, and whether it worked, so a caller can say "Couldn't open a
 * browser" over the link. False when the opener is missing or fails; true when it succeeds, or is still running after
 * `waitMs` (a browser starting slowly is not a failure). Never throws.
 */
export function openUrlChecked(url: string, waitMs = 3_000): Promise<boolean> {
	return new Promise((resolve) => {
		const [command, ...args] = openCommand(url);
		const timer = setTimeout(() => resolve(true), waitMs);
		timer.unref?.();
		try {
			execFile(command, args, (error) => {
				clearTimeout(timer);
				resolve(error === null);
			});
		} catch {
			clearTimeout(timer);
			resolve(false);
		}
	});
}
