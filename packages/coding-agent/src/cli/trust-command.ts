/**
 * `relay trust`: lets a folder's own code run. A repository can name extensions, packages and command settings in its
 * `.relay/agent`, and none of it runs until the folder is trusted (see core/project-trust.ts). An interactive start
 * asks; this is the way to say yes where nobody is asked: `relay -p`, the daemon and `relay queue`.
 */

import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { APP_NAME, CONFIG_DIR_NAME, expandTildePath, getAgentDir } from "../config.js";
import { revokeProjectTrust, trustProjectCode } from "../core/project-trust.js";
import { SettingsManager } from "../core/settings-manager.js";

/** Runs `relay trust [dir] [--revoke]`. Returns the process exit code. */
export async function runTrustCommand(args: string[], agentDir: string = getAgentDir()): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { revoke: { type: "boolean" } },
	});
	if (positionals.length > 1) {
		throw new Error(`Usage: ${APP_NAME} trust [dir] [--revoke]`);
	}
	const dir = resolve(positionals[0] ? expandTildePath(positionals[0]) : process.cwd());

	if (values.revoke) {
		const removed = revokeProjectTrust(agentDir, dir);
		console.log(
			removed
				? `${dir} is no longer trusted. Its own code will not run until you trust it again.`
				: `${dir} was not trusted.`,
		);
		return 0;
	}

	const trust = SettingsManager.create(dir, agentDir).getProjectCodeTrust();
	if (!trust.code) {
		console.log(
			`${dir} names no code of its own (${CONFIG_DIR_NAME}/extensions, packages or command settings), so there is nothing to trust.`,
		);
		return 0;
	}
	if (trust.scope !== "folder") {
		trustProjectCode(agentDir, trust.code, "folder");
	}
	console.log(
		[
			`Trusted ${dir}. ${APP_NAME} will run its own code:`,
			...trust.code.items.map((item) => `  ${item}`),
			`If any of it changes, it will not run until you trust the folder again. Undo with: ${APP_NAME} trust --revoke`,
		].join("\n"),
	);
	return 0;
}
