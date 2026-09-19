/**
 * `relay panel` in a process of its own, for panel-reuse.test.ts: the real command, from its own parser to its
 * shutdown, so a test can start a second one beside it and end it with Ctrl+C as a person would.
 *
 * Usage: panel-command.ts [panel flags], with the scratch agent folder in ENV_AGENT_DIR (src/config.ts).
 */

import { runPanelCommand } from "../../src/cli/panel-command.js";

runPanelCommand(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(error: unknown) => {
		console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
		process.exit(1);
	},
);
