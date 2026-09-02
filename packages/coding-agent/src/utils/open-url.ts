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

export function openUrl(url: string): void {
	const [command, ...args] =
		process.platform === "darwin"
			? ["open", url]
			: process.platform === "win32"
				? [
						win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"),
						"url.dll,FileProtocolHandler",
						url,
					]
				: ["xdg-open", url];
	execFile(command, args, () => {});
}
