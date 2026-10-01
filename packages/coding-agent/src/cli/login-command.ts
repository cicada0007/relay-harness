/**
 * `relay login`: sign this machine in to Relay, from the shell.
 *
 * The terminal twin of `/account login`, and the command a new user tries first. Before it existed the word went on to
 * the agent as a prompt. It runs the device sign-in `relay upgrade` runs on a signed-out machine (relay-sign-in-here.ts),
 * with a welcome in front of it and the next steps after it.
 *
 * TWO SIGN-INS, NAMED APART. This one is optional and links the machine to a Relay account, so its plan and machines
 * show up at relayevals.com. The one a first run needs connects a model, and is `/login` inside relay; the welcome says
 * so, because the two are easy to take for each other.
 *
 * Only a person can approve a device code, so a run nobody is watching (a pipe, CI) is told what to run instead and asks
 * nothing of the network. A machine already signed in is told who it is signed in as, and how to switch.
 */

import { APP_NAME } from "../config.js";
import { isClaudePlanEnabled } from "../core/claude-plan/runtime.js";
import { loadRelayAccount } from "../core/relay-account/store.js";
import { type ClaudePlanLoginCommandOptions, runClaudePlanLoginCommand } from "./claude-plan-login.js";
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
	/** `relay login claude` (RELAY_CLAUDE_PLAN=1 only); tests stand in for it. */
	claudePlanLogin?: (options: ClaudePlanLoginCommandOptions) => Promise<number>;
}

/** Runs `relay login`. Returns the process exit code: 0 once the machine is signed in, 1 when it is not. */
export async function runLoginCommand(args: string[], options: LoginCommandOptions = {}): Promise<number> {
	const env = options.env ?? process.env;
	if (args.length === 1 && args[0] === "claude" && isClaudePlanEnabled(env)) {
		return (options.claudePlanLogin ?? runClaudePlanLoginCommand)({
			interactive: options.interactive ?? personAtTerminal(env),
			env,
			...(options.log ? { log: options.log } : {}),
			...(options.error ? { error: options.error } : {}),
		});
	}
	if (args.length > 0) {
		throw new Error(`Usage: ${APP_NAME} login`);
	}
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));

	const account = loadRelayAccount();
	if (account) {
		log(`Signed in to Relay${account.githubLogin ? ` as @${account.githubLogin}` : ""}.`);
		log(`To use another account, run \`${APP_NAME} logout\`, then \`${APP_NAME} login\`.`);
		return 0;
	}

	if (!(options.interactive ?? personAtTerminal(env))) {
		error("Signing in to Relay needs a person at a terminal, to approve a code in the browser.");
		error(`Run \`${APP_NAME} login\` in a terminal, or use /account login inside ${APP_NAME}.`);
		return 1;
	}

	log("Sign in to Relay");
	log(
		`Optional: this links this machine to your Relay account, so your plan and machines show up at relayevals.com. To connect a model, run ${APP_NAME} and use /login.`,
	);
	// The privacy sentence the sign-in screen inside relay says too.
	log("Signing in reports what each session costs to your account: counts and money, never your code.");
	log("");
	const outcome = await (options.signIn ?? (() => signInHere(env)))();
	if (outcome.kind !== "linked") {
		// Why it failed is already on screen, from the sign-in itself; q stopping it needs no reason.
		error(`Not signed in. Run \`${APP_NAME} login\` to try again; ${APP_NAME} works without it.`);
		return 1;
	}
	// "Signed in to Relay as @login." is the sign-in's own last line.
	log("");
	log("Next:");
	log("  cd your-project");
	log(`  ${APP_NAME}    connect a model and start coding`);
	return 0;
}
