/**
 * `relay login`: sign this machine in to Relay, from the shell.
 *
 * The terminal twin of `/account login`, and the command a new user tries first. Before it existed the word went on to
 * the agent as a prompt. It runs the device sign-in `relay upgrade` runs on a signed-out machine (relay-sign-in-here.ts),
 * with a welcome in front of it and the next steps after it.
 *
 * ONE WORD FOR ONE THING (D-81, amended 24 Oct 2026). This is the Relay account: it links the machine to relayevals.com,
 * so its plan and machines show up there, and with sign in first on (the default) Relay asks for it before the first
 * task. Connecting a model is "Connect AI": /connect inside relay, or `relay login claude` for a Claude Pro/Max plan.
 * Help and a mistyped word say so in one sentence (CONNECT_AI_ELSEWHERE in command-registry.ts).
 *
 * Only a person can approve a device code, so a run nobody is watching (a pipe, CI) is told what to run instead and asks
 * nothing of the network. A machine already signed in is told who it is signed in as, and how to switch.
 */

import { APP_NAME } from "../config.js";
import { signInFirstEnabled } from "../core/relay-account/sign-in-first.js";
import { loadExpiredRelaySignIn, loadRelayAccount } from "../core/relay-account/store.js";
import { type ClaudePlanLoginCommandOptions, runClaudePlanLoginCommand } from "./claude-plan-login.js";
import { CONNECT_AI_ELSEWHERE } from "./command-registry.js";
import { personAtTerminal, signInHere } from "./relay-sign-in-here.js";
import type { TerminalSignInOutcome } from "./relay-sign-in-terminal.js";

/** What `relay login` reaches outside itself, so a test can stand in for each. */
export interface LoginCommandOptions {
	/** Whether a person is at this terminal: stdin and stdout terminals, and not CI. */
	interactive?: boolean;
	/** The device sign-in at this terminal. */
	signIn?: () => Promise<TerminalSignInOutcome>;
	log?: (line: string) => void;
	error?: (line: string) => void;
	env?: NodeJS.ProcessEnv;
	/** `relay login claude`, the Claude plan sign-in (it says so when the route is off); tests stand in for it. */
	claudePlanLogin?: (options: ClaudePlanLoginCommandOptions) => Promise<number>;
}

/** Runs `relay login`. Returns the process exit code: 0 once the machine is signed in, 1 when it is not. */
export async function runLoginCommand(args: string[], options: LoginCommandOptions = {}): Promise<number> {
	const env = options.env ?? process.env;
	if (args.length === 1 && args[0] === "claude") {
		return (options.claudePlanLogin ?? runClaudePlanLoginCommand)({
			interactive: options.interactive ?? personAtTerminal(env),
			env,
			...(options.log ? { log: options.log } : {}),
			...(options.error ? { error: options.error } : {}),
		});
	}
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	if (args.length > 0) {
		// A wrong word gets what each word is for, not a bare usage line.
		error(
			`${APP_NAME} login does not know "${args.join(" ")}". ${APP_NAME} login signs this machine in to your Relay account.`,
		);
		error(CONNECT_AI_ELSEWHERE);
		return 1;
	}

	const account = loadRelayAccount();
	if (account) {
		log(
			`Signed in to Relay${(account.githubLogin ?? account.displayName) ? ` as @${account.githubLogin ?? account.displayName}` : ""}.`,
		);
		log(`To use another account, run \`${APP_NAME} logout\`, then \`${APP_NAME} login\`.`);
		log(CONNECT_AI_ELSEWHERE);
		return 0;
	}

	const expired = loadExpiredRelaySignIn();
	if (expired) {
		log(
			`Your Relay sign-in${expired.githubLogin ? ` as @${expired.githubLogin}` : ""} expired: relayevals.com no longer accepts it. Signing in again replaces it.`,
		);
	}

	if (!(options.interactive ?? personAtTerminal(env))) {
		error("Signing in to Relay needs a person at a terminal, to approve a code in the browser.");
		error(`Run \`${APP_NAME} login\` in a terminal, then run this again.`);
		return 1;
	}

	log("Sign in to your Relay account");
	log(
		signInFirstEnabled()
			? "Free, with GitHub, Google, Agent ID or an email link. It links this machine to your Relay account, so your plan and machines show up at relayevals.com, and Relay asks for it before your first task."
			: "Free, and asked for once this machine has done $20 of work: this links this machine to your Relay account, so your plan and machines show up at relayevals.com.",
	);
	// The privacy sentence the sign-in screen inside relay says too.
	log("Signing in reports what each session costs to your account: counts and money, never your code.");
	log("");
	const outcome = await (options.signIn ?? (() => signInHere(env)))();
	if (outcome.kind !== "linked") {
		// Why it failed is already on screen, from the sign-in itself; q stopping it needs no reason.
		error(`Not signed in. Run \`${APP_NAME} login\` to try again.`);
		return 1;
	}
	// "Signed in to Relay as @login." is the sign-in's own last line.
	log("");
	log("Next:");
	log("  cd your-project");
	log(`  ${APP_NAME}    connect AI and start your first task`);
	return 0;
}
