/**
 * CONNECT AI, FOUND NOT CHOSEN (D-81, amended 24 Oct 2026).
 *
 * First run looks for an AI this computer already has, so a person answers one question instead of reading 33
 * providers: "Found Claude Max signed in on this computer. Enter use it · o other AI". In this order:
 *
 * - **Claude Pro/Max**, while the Claude plan route is on: Claude Code signed in with a Claude account (`claude auth
 *   status` says a claude.ai login, read in 5 seconds at most). An API key, gateway or cloud login behind Claude Code
 *   is not one: the route refuses those (D-66), so it is not offered.
 * - **ChatGPT**: Relay's own ChatGPT sign-in from before, or a Codex login on this computer (`~/.codex/auth.json`, or
 *   `$CODEX_HOME`). Relay never reads the Codex credential, only whether there is one; using it is Relay's own ChatGPT
 *   sign-in, which opens the browser where ChatGPT is already signed in.
 * - **An API key in the environment** a provider already reads (ANTHROPIC_API_KEY, OPENAI_API_KEY and the rest).
 *
 * Nothing here signs in or connects anything: "use it" runs the sign-in first run already has. Every probe is injected,
 * so the order is tested without Claude, Codex or a key.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	describeSubscription,
	findClaudePlanExecutable,
	isClaudeAccountLogin,
	readClaudeAuthStatus,
} from "./claude-plan/auth.js";
import { findOnPath } from "./meta/router/harnesses.js";

export type FoundAi =
	/** Claude Code signed in with a Claude account; `plan` is "Max", "Pro" and so on when Claude said. */
	| { kind: "claude-plan"; plan?: string }
	/** ChatGPT: Relay's own sign-in from before, or a Codex login on this computer. */
	| { kind: "chatgpt"; source: "relay" | "codex" }
	/** A provider's API key in the environment, already working. */
	| { kind: "key"; provider: string; providerName: string; envVar?: string };

export interface FindAiPorts {
	/** Whether the Claude plan route is on (RELAY_CLAUDE_PLAN, the catalogue's switch). Off, Claude is not looked for. */
	claudePlanActive: boolean;
	/**
	 * Claude Code's sign-in on this computer: a Claude account (with its plan as Claude said it), something else, or
	 * nothing (no Claude here, or no answer in time). Never throws.
	 */
	claudeLogin: () => Promise<{ account: boolean; subscriptionType?: string } | undefined>;
	/** Relay already has a ChatGPT sign-in of its own. */
	chatgptInRelay: boolean;
	/** The Codex CLI is signed in on this computer. */
	codexSignedIn: () => boolean;
	/** Providers whose key comes from the environment, in the order to offer them. */
	environmentKeys: ReadonlyArray<{ provider: string; providerName: string; envVar?: string }>;
}

/** The first AI this computer already has, in the order above, or undefined when there is none. Never throws. */
export async function findExistingAi(ports: FindAiPorts): Promise<FoundAi | undefined> {
	if (ports.claudePlanActive) {
		const login = await ports.claudeLogin().catch(() => undefined);
		if (login?.account) {
			const plan = describeSubscription(login.subscriptionType);
			return { kind: "claude-plan", ...(plan ? { plan } : {}) };
		}
	}
	if (ports.chatgptInRelay) return { kind: "chatgpt", source: "relay" };
	let codex = false;
	try {
		codex = ports.codexSignedIn();
	} catch {
		codex = false;
	}
	if (codex) return { kind: "chatgpt", source: "codex" };
	const key = ports.environmentKeys[0];
	if (key) return { kind: "key", ...key };
	return undefined;
}

/** What it is called in one or two words: "Claude Max", "ChatGPT", "your Anthropic key". */
export function foundAiName(found: FoundAi): string {
	switch (found.kind) {
		case "claude-plan":
			return found.plan ? `Claude ${found.plan}` : "Claude";
		case "chatgpt":
			return "ChatGPT";
		case "key":
			return `your ${found.providerName} key`;
	}
}

/** The one question's line: "Found Claude Max signed in on this computer." */
export function foundAiLine(found: FoundAi): string {
	switch (found.kind) {
		case "claude-plan":
			return `Found ${foundAiName(found)} signed in on this computer.`;
		case "chatgpt":
			return found.source === "relay"
				? "Found ChatGPT signed in to Relay on this computer."
				: "Found ChatGPT (Codex) signed in on this computer.";
		case "key":
			return `Found ${found.providerName} in your environment${found.envVar ? ` (${found.envVar})` : ""}.`;
	}
}

/** Whether the Codex CLI has a saved login: `$CODEX_HOME/auth.json`, else `~/.codex/auth.json`. Only whether it exists. */
export function codexLoginExists(env: NodeJS.ProcessEnv = process.env): boolean {
	const home = env.CODEX_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".codex");
	return existsSync(join(home, "auth.json"));
}

/**
 * Claude Code's sign-in on this computer, as `claude auth status` says it (five seconds at most): the person's own
 * `claude` on the PATH, else the runtime Relay installed. Undefined when there is no Claude here or it did not answer.
 * Only whether it is a Claude account and the plan's name are kept; the account itself is never read.
 */
export async function claudeLoginOnThisComputer(
	options: { env?: NodeJS.ProcessEnv; agentDir?: string } = {},
): Promise<{ account: boolean; subscriptionType?: string } | undefined> {
	const env = options.env ?? process.env;
	const binary =
		findOnPath("claude", env) ??
		(
			await findClaudePlanExecutable({ env, ...(options.agentDir ? { agentDir: options.agentDir } : {}) }).catch(
				() => undefined,
			)
		)?.executable.path;
	if (!binary) return undefined;
	const status = await readClaudeAuthStatus(binary, {
		env,
		...(options.agentDir ? { agentDir: options.agentDir } : {}),
	}).catch(() => undefined);
	if (!status) return undefined;
	return {
		account: isClaudeAccountLogin(status),
		...(status.subscriptionType ? { subscriptionType: status.subscriptionType } : {}),
	};
}
