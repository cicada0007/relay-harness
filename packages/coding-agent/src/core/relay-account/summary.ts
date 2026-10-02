/**
 * Turning an account record into words.
 *
 * Pure: in go a plain record and what the caller knows about settings and the
 * environment, out come labels and strings. No clock, no disk, no theme, no
 * terminal — which is what lets every line of copy below be pinned by a test
 * rather than eyeballed once and then quietly rotted.
 *
 * THE COPY RULES, which are product decisions and not style preferences:
 *
 *   - A machine with no account says so once, plainly, and stops. It is a fully
 *     supported way to run this agent, not a setup step left undone, so there is
 *     no warning colour, no "action required", and nothing that reads as a nag.
 *   - Signing in changes nothing about how the agent runs. What it adds is a
 *     report of what each session costs, and the screen says so before and after
 *     somebody signs in, one command away from turning it off.
 */

import { APP_NAME } from "../../config.js";
import type { ExpiredRelaySignIn, RelayAccount } from "./store.js";

export interface RelayAccountStatusRow {
	label: string;
	value: string;
}

export interface RelayAccountStatus {
	rows: RelayAccountStatusRow[];
	/** Calm, factual lines printed under the rows. */
	notes: string[];
}

export interface RelayAccountContext {
	/**
	 * The ambient origin, passed in rather than read, because this file has no env.
	 *
	 * It exists so a disagreement can be NAMED. The account's own server is where its
	 * token is sent; RELAY_SERVER is where the next sign-in would go. Silently
	 * preferring either one leaves somebody reading a screen about a server they did
	 * not think they were on.
	 */
	ambientServer?: string;
	/**
	 * Whether this machine reports what its sessions cost.
	 *
	 * Passed in rather than read here, because this module builds sentences and
	 * does not own settings. Absent means unknown, and an unknown state is
	 * described as the default rather than asserted either way.
	 */
	usageReporting?: boolean;
	/** The sign-in relayevals.com stopped accepting, when that is why there is no account. */
	expired?: ExpiredRelaySignIn;
}

/**
 * The one line the session screen shows, once, when the server stops accepting this machine's sign-in.
 * Nothing stops: the machine runs as Free, which is the whole agent.
 */
export const RELAY_SIGN_IN_EXPIRED_NOTICE = `Your Relay account sign-in expired. Run \`${APP_NAME} login\` to sign in again — your work is unaffected.`;

/** What a session report contains, said the same way everywhere it is said. */
export const USAGE_REPORT_CONTENTS = "counts and money only, never your code, file names or prompts";

const SAME_EITHER_WAY = "Relay runs the same whether or not this machine is signed in.";

/** A producer id is 73 characters of hex nobody reads. Show enough to tell two apart. */
export function shortProducerId(producerId: string): string {
	return producerId.length > 24 ? `${producerId.slice(0, 24)}…` : producerId;
}

/** Who this is, as a person would say it. Falls back to the machine when GitHub did not say. */
function describeWho(account: RelayAccount): string {
	return account.githubLogin ?? shortProducerId(account.producerId);
}

/**
 * One line when the environment points somewhere other than the account's server.
 *
 * A statement, not a warning: pointing RELAY_SERVER at a staging deployment while
 * signed in to production is a thing people do deliberately. What must not happen
 * is that it goes unsaid — session reports carry the account's token, and that
 * token is only ever sent to the account's own server.
 */
function describeServerDisagreement(account: RelayAccount, ambientServer: string | undefined): string | undefined {
	const ambient = ambientServer?.trim();
	if (!ambient || !account.server || ambient === account.server) return undefined;
	return [
		`This machine is signed in to ${account.server}; RELAY_SERVER points at ${ambient}.`,
		`Session reports go to ${account.server}; a new sign-in would go to ${ambient}.`,
	].join(" ");
}

/**
 * The block `/account` prints.
 *
 * Every branch ends somewhere calm. There is no state this function can describe
 * that leaves the reader with a task they must do before the agent will work.
 */
export function describeRelayAccount(
	account: RelayAccount | undefined,
	context: RelayAccountContext = {},
): RelayAccountStatus {
	if (!account && context.expired) {
		const who = context.expired.githubLogin ? ` (@${context.expired.githubLogin})` : "";
		return {
			rows: [{ label: "Account", value: `sign-in expired${who}` }],
			notes: [
				"relayevals.com no longer accepts this machine's sign-in, so it runs as Free until it signs in again. Your work is unaffected.",
				`Sign in again with \`${APP_NAME} login\` or /account login.`,
			],
		};
	}

	if (!account) {
		return {
			rows: [{ label: "Account", value: "not signed in" }],
			notes: [
				SAME_EITHER_WAY,
				// This is the screen someone reads BEFORE deciding to sign in, which makes
				// it the one place the disclosure has to be.
				`Signing in reports what each session costs to your Relay account: ${USAGE_REPORT_CONTENTS}.`,
				"You can turn that off at any time with /account reporting off.",
				"Sign in with /account login.",
			],
		};
	}

	const rows: RelayAccountStatusRow[] = [
		{ label: "Signed in as", value: describeWho(account) },
		{ label: "Machine", value: shortProducerId(account.producerId) },
		{ label: "Server", value: account.server || "unknown" },
	];

	const notes = [SAME_EITHER_WAY];
	// Stated, never resolved for them: which of the two the user meant is not
	// something this client can know, and it is not an error either way.
	const elsewhere = describeServerDisagreement(account, context.ambientServer);
	if (elsewhere) notes.push(elsewhere);
	/* Stated on the status screen, not only at sign-in. Somebody who signed in
	   months ago should be able to find out what this machine sends without
	   reading a changelog, and be one command away from stopping it. */
	notes.push(
		context.usageReporting === false
			? "This machine does not report what its sessions cost. /account reporting on turns that back on."
			: `This machine reports what each session costs: ${USAGE_REPORT_CONTENTS}. /account reporting off stops it.`,
	);
	return { rows, notes };
}
