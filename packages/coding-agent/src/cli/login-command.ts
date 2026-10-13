/**
 * `relay login`: sign this machine in to Relay, from the shell.
 *
 * The terminal twin of `/account login`, and the command a new user tries first. Before it existed the word went on to
 * the agent as a prompt. It runs the device sign-in `relay upgrade` runs on a signed-out machine (relay-sign-in-here.ts),
 * with a welcome in front of it and the next steps after it.
 *
 * THREE SIGN-INS, NAMED APART. This one is optional and links the machine to a Relay account, so its plan and machines
 * show up at relayevals.com. The one a first run needs connects a model: `/login` inside relay, or `relay login claude`
 * for a Claude Pro/Max plan. Help, the welcome and a mistyped word all name the three, because they are easy to take for
 * each other (SIGN_IN_FORMS in command-registry.ts).
 *
 * Only a person can approve a device code, so a run nobody is watching (a pipe, CI) is told what to run instead and asks
 * nothing of the network. A machine already signed in is told who it is signed in as, and how to switch.
 */

import { APP_NAME } from "../config.js";
import { loadExpiredRelaySignIn, loadRelayAccount } from "../core/relay-account/store.js";
import { type ClaudePlanLoginCommandOptions, runClaudePlanLoginCommand } from "./claude-plan-login.js";
import { formatSignInForms } from "./command-registry.js";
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
		// The three sign-ins are easy to mix up; a wrong word gets all three, not a bare usage line.
		error(`${APP_NAME} login does not know "${args.join(" ")}". The sign-ins are:`);
		for (const line of formatSignInForms()) error(line);
		return 1;
	}

	const account = loadRelayAccount();
	if (account) {
		log(`Signed in to Relay${account.githubLogin ? ` as @${account.githubLogin}` : ""}.`);
		log(`To use another account, run \`${APP_NAME} logout\`, then \`${APP_NAME} login\`.`);
		log(
			`For a Claude Pro or Max plan, run \`${APP_NAME} login claude\`; for another model provider, use /login inside ${APP_NAME}.`,
		);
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
		error(`Run \`${APP_NAME} login\` in a terminal, or use /account login inside ${APP_NAME}.`);
		return 1;
	}

	log("Sign in to Relay");
	log(
		`Free, and asked for once this machine has done $20 of work: this links this machine to your Relay account, so your plan and machines show up at relayevals.com. To connect a model, run ${APP_NAME} and use /login, or run \`${APP_NAME} login claude\` for a Claude Pro or Max plan.`,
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
	log(`  ${APP_NAME}    connect a model and start coding`);
	return 0;
}
