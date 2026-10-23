/**
 * A command the way people typed it (D-83). Relay's blueprint keeps a test command with Relay's own wrapper around it,
 * so its JUnit results can be read (D-45, supervisor's detect.ts): `mkdir -p .relay/junit && NODE_OPTIONS="…" npm run
 * test`, `npm run test -- --reporter=default --reporter=junit --outputFile.junit=.relay/junit/test.xml`, or `pytest
 * --junitxml=.relay/junit/test.xml`. Home shows `npm run test`. Only Relay's own wrapper is taken off; any other command
 * is shown as it is. No imports, so the window's page uses it too.
 */

const JUNIT_DIR = ".relay/junit";

export function typedCommand(command: string): string {
	let text = command.trim();
	// Node's test runner: the folder made first, the reporters in NODE_OPTIONS.
	const prefix = `mkdir -p ${JUNIT_DIR} && `;
	if (text.startsWith(prefix)) {
		text = text.slice(prefix.length).replace(/^NODE_OPTIONS="[^"]*--test-reporter[^"]*"\s+/u, "");
	}
	// Vitest: its reporters after the script's arguments, with npm's `--` before them.
	text = text.replace(
		/(?:\s+--)?\s+--reporter=default\s+--reporter=junit\s+--outputFile\.junit=\.relay\/junit\/[\w.-]+$/u,
		"",
	);
	// pytest: its JUnit file.
	text = text.replace(/\s+--junitxml=\.relay\/junit\/[\w.-]+$/u, "");
	return text;
}

/** Every `command` in backticks in a line of text, as typed. */
export function typedCommandsIn(text: string): string {
	return text.replace(/`([^`]+)`/gu, (_whole, command: string) => `\`${typedCommand(command)}\``);
}

/** A line that may carry a wrapped command anywhere in it (setup's own lines), with each wrapper taken off. */
export function withoutRelayWrappers(text: string): string {
	return text
		.replace(/mkdir -p \.relay\/junit && NODE_OPTIONS="[^"]*--test-reporter[^"]*"\s+/gu, "")
		.replace(/(?:\s+--)?\s+--reporter=default\s+--reporter=junit\s+--outputFile\.junit=\.relay\/junit\/[\w.-]+/gu, "")
		.replace(/\s+--junitxml=\.relay\/junit\/[\w.-]+/gu, "");
}
