/**
 * THE ONE QUESTION ABOUT SYNC (PRO-08; D-64 "Sync stays opt-in per machine,
 * with one prompt at `relay upgrade` and at the start of the trial").
 *
 * Remote sync is off on every machine until its person turns it on, and D-64
 * kept it that way while allowing exactly two moments to offer it: when
 * somebody runs `relay upgrade`, and when their trial begins. This is that
 * offer, and the whole of it.
 *
 * ── ASKED ONCE, EVER ──
 *
 * The answer goes into `remote.json` beside the person's other choices
 * (`syncOffer`), so a second `relay upgrade`, a second trial, a reinstall that
 * keeps the agent folder and every later plan question find it already
 * answered and say nothing. A "no" is as final as a "yes": somebody who
 * declined once is not asked again on their next upgrade.
 *
 * ── NOBODY AT A TERMINAL IS NEVER ASKED, AND NEVER COUNTED AS ASKED ──
 *
 * In CI, behind a pipe or under a script there is no one to answer, so nothing
 * is printed and nothing is recorded. The offer is still there for the first
 * time a person runs the command themselves. Recording it would have spent the
 * one question on a machine that never saw it.
 *
 * ── A MACHINE THAT ALREADY SYNCS IS NOT ASKED ──
 *
 * There is nothing to offer, so nothing is said and nothing is written. If
 * they later turn sync off, the offer has still not been made, and their next
 * upgrade may make it.
 *
 * ── REFUSING IS A PLAIN NO ──
 *
 * One line saying sync stays off and how to turn it on later. No second ask,
 * no "are you sure", no reason required, and nothing changes about the plan
 * they just bought: sync and the plan are separate things, and this file is
 * why they stay separate.
 */

import { APP_NAME } from "../../config.js";
import { type RemoteSettings, readRemoteSettings, writeRemoteSettings } from "./remote-files.js";

/** Which of D-64's two moments is asking. */
export type SyncOfferMoment = "upgrade" | "trial";

/**
 * What came of the offer.
 *
 * `already` and `answered` are silences, not refusals: nothing was printed and
 * nothing was written.
 */
export type SyncOfferOutcome =
	| { kind: "on" }
	| { kind: "no" }
	| { kind: "already" }
	| { kind: "answered"; answer: "on" | "no" }
	| { kind: "nobody" }
	| { kind: "failed"; reason: string };

export interface SyncOfferPorts {
	readonly agentDir: string;
	/** A yes-or-no question at the terminal; undefined when nobody can answer (`cli/terminal-question.ts`). */
	readonly ask: (question: string) => Promise<boolean | undefined>;
	readonly log: (line: string) => void;
	/** Turns sync on, as `relay remote on` does. Only called on a yes. */
	readonly turnOn: () => Promise<void>;
	readonly now?: () => number;
}

/** The question, in the same words at both moments: what it sends, and what it does not. */
export const SYNC_QUESTION =
	"Send this machine's task titles and numbers to your control room at relayevals.com? Never a brief, a log, a diff, a file path, a command, a report or a prompt.";

/** The line a refusal leaves behind, so nobody has to go looking for the switch. */
export const SYNC_REFUSED_LINE = `Sync stays off on this machine. Turn it on whenever you like with \`${APP_NAME} remote on\`.`;

const SYNC_ON_LINE = `Sync is on. This machine sends its titles and numbers about every 30 seconds; \`${APP_NAME} remote off\` stops it, and \`${APP_NAME} remote status\` says how it is going.`;

/**
 * Offers remote sync, at most once in this machine's life.
 *
 * Never throws: a machine that cannot read or write its own settings is not a
 * reason to fail the upgrade somebody just paid for, so the trouble is
 * returned and the caller says nothing about it.
 */
export async function offerRemoteSync(moment: SyncOfferMoment, ports: SyncOfferPorts): Promise<SyncOfferOutcome> {
	let settings: RemoteSettings;
	try {
		settings = await readRemoteSettings(ports.agentDir);
	} catch (error) {
		return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
	}
	if (settings.enabled) return { kind: "already" };
	if (settings.syncOffer !== undefined) return { kind: "answered", answer: settings.syncOffer.answer };

	const wanted = await ports.ask(question(moment));
	// Undefined is "nobody could answer". Nothing is printed and nothing is remembered.
	if (wanted === undefined) return { kind: "nobody" };

	if (wanted) {
		try {
			await ports.turnOn();
		} catch (error) {
			// The switch itself refused — a signed-out machine, say. The question was asked, so
			// it is not asked again, but the answer recorded is the one that is true: sync is off.
			await remember(ports, "no");
			const reason = error instanceof Error ? error.message : String(error);
			ports.log(reason);
			ports.log(SYNC_REFUSED_LINE);
			return { kind: "failed", reason };
		}
		await remember(ports, "on");
		ports.log(SYNC_ON_LINE);
		return { kind: "on" };
	}

	await remember(ports, "no");
	ports.log(SYNC_REFUSED_LINE);
	return { kind: "no" };
}

/** What is asked, at the moment it is asked: the same question, with the reason it is being asked now. */
function question(moment: SyncOfferMoment): string {
	const why =
		moment === "upgrade"
			? "Your plan comes with a control room on the web."
			: "Your Pro trial has started, and it comes with a control room on the web.";
	return `${why} ${SYNC_QUESTION}`;
}

async function remember(ports: SyncOfferPorts, answer: "on" | "no"): Promise<void> {
	try {
		const settings = await readRemoteSettings(ports.agentDir);
		const { version: _version, ...rest } = settings;
		await writeRemoteSettings(ports.agentDir, {
			...rest,
			syncOffer: { answer, at: ports.now?.() ?? Date.now() },
		});
	} catch {
		/* An unwritable agent folder means the question may be asked again. That is the harmless
		   way round: the other would be to claim an answer nobody gave. */
	}
}
