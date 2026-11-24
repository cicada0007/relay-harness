/**
 * A stand-in Claude Code binary for tests: a Node script that answers `--version`, `auth status`, `auth login` and
 * `auth logout` from a state file, and logs every call (its arguments and the names of the environment variables it
 * was given) so a test can check what Relay ran and what it passed. It never touches the network or a real login.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Canned `claude auth status --json` outputs, shaped like Claude Code 2.1.286's. */
export const CANNED_AUTH_STATUS = {
	max: {
		loggedIn: true,
		authMethod: "claude.ai",
		apiProvider: "firstParty",
		email: "person@example.com",
		orgId: "00000000-0000-0000-0000-000000000000",
		orgName: "Example Org",
		subscriptionType: "max",
	},
	loggedOut: { loggedIn: false, authMethod: "none", apiProvider: "firstParty" },
	apiKey: { loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" },
	apiKeyHelper: {
		loggedIn: true,
		authMethod: "api_key_helper",
		apiProvider: "firstParty",
		apiKeySource: "apiKeyHelper",
	},
	gateway: { loggedIn: true, authMethod: "oauth_token", apiProvider: "gateway", email: "person@example.com" },
	bedrock: { loggedIn: true, authMethod: "third_party", apiProvider: "bedrock" },
} as const;

/**
 * The SDK's `initializationResult().account`, as the real binaries answer it (2.1.283 and 2.1.286, observed 2 Oct 2026
 * on a real claude.ai Max login; the signed-out and key shapes from S6's capture). A claude.ai login has NO tokenSource.
 * The email and organization are placeholders, never a real account's.
 */
export const REAL_SDK_ACCOUNT = {
	claudeAiMax: {
		email: "<email>",
		organization: "<organization>",
		subscriptionType: "Claude Max",
		apiProvider: "firstParty",
	},
	signedOut: { tokenSource: "none", apiProvider: "firstParty" },
	apiKeyInEnvironment: { tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" },
} as const;

/**
 * What Claude Code 2.1.286 prints to stderr, exiting 1, for every subcommand once it is below the minimum version
 * Anthropic requires (`strings` on the binary, 24 Nov 2026). `--version` still answers.
 */
export const CLAUDE_CODE_UPDATE_REFUSAL = [
	"It looks like your version of Claude Code (2.1.286) needs an update.",
	"A newer version (2.1.300 or higher) is required to continue.",
	"",
	"To update, please run:",
	"    claude update",
	"",
].join("\n");

/** "tooOld": every command but `--version` refuses with {@link CLAUDE_CODE_UPDATE_REFUSAL}. */
export type CannedState = keyof typeof CANNED_AUTH_STATUS | "hang" | "tooOld";

export interface StubClaude {
	path: string;
	/** Sets what the next `auth status` answers. */
	setState(state: CannedState): void;
	/** Every call so far, oldest first. */
	calls(): Array<{ args: string[]; envNames: string[] }>;
}

/** Writes the stub into `dir`. `afterLogin` is the state a successful `auth login` leaves. */
export function writeStubClaude(
	dir: string,
	options: { version?: string; state?: CannedState; afterLogin?: CannedState } = {},
): StubClaude {
	const path = join(dir, "claude");
	const statePath = join(dir, "stub-state.json");
	const logPath = join(dir, "stub-calls.jsonl");
	const script = `#!${process.execPath}
const fs = require("node:fs");
const canned = ${JSON.stringify(CANNED_AUTH_STATUS)};
const statePath = ${JSON.stringify(statePath)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, envNames: Object.keys(process.env).sort() }) + "\\n");
const state = () => JSON.parse(fs.readFileSync(statePath, "utf8")).state;
if (args[0] === "--version") { process.stdout.write(${JSON.stringify(`${options.version ?? "2.1.286"} (Claude Code)\n`)}); process.exit(0); }
if (state() === "tooOld") { process.stderr.write(${JSON.stringify(CLAUDE_CODE_UPDATE_REFUSAL)}); process.exit(1); }
if (args[0] === "auth" && args[1] === "status") {
	const current = state();
	if (current === "hang") { setTimeout(() => {}, 60000); return; }
	const status = canned[current];
	process.stdout.write(JSON.stringify(status, null, 2) + "\\n");
	process.exit(status.loggedIn ? 0 : 1);
}
if (args[0] === "auth" && args[1] === "login") {
	fs.writeFileSync(statePath, JSON.stringify({ state: ${JSON.stringify(options.afterLogin ?? "max")} }));
	process.stdout.write("Login successful.\\n");
	process.exit(0);
}
if (args[0] === "auth" && args[1] === "logout") {
	fs.writeFileSync(statePath, JSON.stringify({ state: "loggedOut" }));
	process.stdout.write("Successfully logged out from your Anthropic account.\\n");
	process.exit(0);
}
process.stderr.write("stub: unexpected arguments " + JSON.stringify(args) + "\\n");
process.exit(2);
`;
	writeFileSync(path, script);
	chmodSync(path, 0o755);
	const setState = (state: CannedState) => writeFileSync(statePath, JSON.stringify({ state }));
	setState(options.state ?? "loggedOut");
	return {
		path,
		setState,
		calls: () =>
			existsSync(logPath)
				? readFileSync(logPath, "utf8")
						.split("\n")
						.filter((line) => line.trim() !== "")
						.map((line) => JSON.parse(line) as { args: string[]; envNames: string[] })
				: [],
	};
}
