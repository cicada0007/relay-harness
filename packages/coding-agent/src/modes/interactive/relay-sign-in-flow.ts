/**
 * Driving a device sign-in, for whoever is showing it.
 *
 * It owns the abort controller, the countdown and the order of the writes; the
 * caller owns the screen and receives states to render. `/account login` is its
 * only caller today, and the protocol lives here rather than in that handler so a
 * test can walk all of it.
 *
 * Sits beside auth-flows.ts rather than under core/ on purpose: it speaks in
 * RelaySignInState, which is a UI vocabulary, and core must not learn one.
 */

import { relaySignInBlocker, signInReasonCode } from "../../core/counts/codes.js";
import { countBlocked, countSignIn } from "../../core/counts/sender.js";
import { relayServerOrigin } from "../../core/relay-account/constants.js";
import {
	awaitDeviceGrant,
	type DeviceLoginPorts,
	type DeviceLoginReason,
	type DeviceStart,
	type PollOutcome,
	type SignInProvider,
	type StartOutcome,
	sendSignInEmail,
	signInPageFor,
	startDeviceLogin,
	verifySignInEmailCode,
} from "../../core/relay-account/device-login.js";
import { loadOrCreateProducerIdentity } from "../../core/relay-account/identity.js";
import { type RelayAccount, saveRelayAccount } from "../../core/relay-account/store.js";
import type { ClipboardTarget } from "../../utils/clipboard.js";
import type { EmailSignInStep, RelaySignInState } from "./components/relay-sign-in.js";

export interface RelaySignInDriverOptions {
	ports: DeviceLoginPorts;
	/** Render this. Called only while the driver is live. */
	setState: (state: RelaySignInState) => void;
	openUrl: (url: string) => void;
	/** The account reached the disk. Fired before the "linked" state is rendered. */
	onLinked?: (account: RelayAccount) => void;
	/**
	 * Puts the code on the clipboard as it appears, and says where it went (undefined: not copied). The terminal passes
	 * one; the panel does not, since its page has a Copy button and a server should not write somebody's clipboard.
	 */
	copyCode?: (code: string) => Promise<ClipboardTarget | undefined>;
	/** Why the sign-in was started, sent with the code request (D-71). `login` unless the caller says otherwise. */
	reason?: DeviceLoginReason;
}

/**
 * What a Relay device code asks for, said when it expired or was declined (PLAN §8: "show what was requested and why").
 * Here rather than on the screen, so `/account login` and the plain terminal's sign-in (`relay upgrade`) say the same.
 */
export const RELAY_CODE_REQUEST =
	"It asked relayevals.com to link this machine to your Relay account, so your plan reaches it. Counts and money only, never your code.";

/** The origin is passed in so the message names the host that was actually tried. */
export function describeStartFailure(
	outcome: Exclude<StartOutcome, { kind: "started" }>,
	origin: string = relayServerOrigin(),
): string {
	switch (outcome.kind) {
		case "rejected":
			return `Sign-in was refused: ${outcome.detail}. Try again.`;
		case "rate-limited":
			return outcome.retryAfterSeconds
				? `Too many attempts. Try again in ${outcome.retryAfterSeconds}s.`
				: "Too many attempts. Try again shortly.";
		default:
			return `Could not reach ${origin} (${outcome.detail}). Check your connection and try again.`;
	}
}

export function describePollFailure(outcome: PollOutcome): string {
	switch (outcome.kind) {
		case "expired":
			return "The code expired before it was approved.";
		case "denied":
			return "The code was declined on the sign-in page.";
		case "error":
			return `Sign-in failed: ${outcome.detail}.`;
		default:
			return `Sign-in failed: ${outcome.kind}.`;
	}
}

/* ── the email way in (D-81, amended 24 Oct 2026; relayevals.com's /api/device/email) ── */

/** How many wrong codes one email's code takes before the site refuses it (its link still works). */
export const EMAIL_CODE_TRIES = 5;

/** Said once the email is on its way. */
export function emailSentLine(email: string, codeLength = 6): string {
	return `Sent a ${codeLength}-digit code to ${email}. Type it here, or use the link in the email.`;
}

/** Said where the site has no email way yet (it answers 404): the way on, never an error. */
export const EMAIL_UNAVAILABLE = "Email sign-in isn't available yet; press g for GitHub.";

export const EMAIL_INVALID = "That doesn't look like an email address.";

/** A wrong code, and how many tries this email's code has left. */
export function wrongCodeLine(triesLeft: number): string {
	return triesLeft > 0
		? `That code isn't right. ${triesLeft} ${triesLeft === 1 ? "try" : "tries"} left.`
		: "That was the fifth wrong code. Use the link in the email, or press r for a new code.";
}

/** Where the email sign-in is, between its states. */
interface EmailProgress {
	step: EmailSignInStep;
	sentTo?: string;
	codeLength?: number;
	triesLeft: number;
	message?: string | undefined;
}

export class RelaySignInDriver {
	private abort = new AbortController();
	/** The running attempt's countdown. Each attempt clears only its own, so an old one ending never stops a new one's. */
	private countdown: ReturnType<typeof setInterval> | undefined;
	/** The page the last code opened, for "Open the page again". */
	private lastPage: string | undefined;
	/** The way in the person chose (GitHub, Google, Agent ID, email), kept so Try again asks for the same one. */
	private provider: SignInProvider | undefined;
	/** The running attempt's device code, which the email way sends its address and code with. */
	private started: DeviceStart | undefined;
	/** The email way's progress, while the attempt is one; undefined for every other way. */
	private email: EmailProgress | undefined;
	/** The running attempt's waiting screen, as it is now. */
	private current: (() => RelaySignInState) | undefined;
	private disposed = false;
	/** An attempt is between its start and its end, so q or Esc now is the person stopping it (D-72). */
	private inFlight = false;

	constructor(private readonly options: RelaySignInDriverOptions) {}

	/**
	 * Run one attempt to completion.
	 *
	 * Resolves rather than rejects on every path, including a thrown one: this is
	 * launched with `void` from a keypress handler, and an unhandled rejection out
	 * of a TUI callback takes the screen down with it.
	 *
	 * `provider` is the way in the person chose; the page opened in the browser carries it (`?via=`), so the site
	 * shows that one first. Without one, the last attempt's choice is kept, and with none at all the site chooses.
	 */
	async start(provider?: SignInProvider): Promise<void> {
		if (provider !== undefined) this.provider = provider;
		/* A NEW ATTEMPT REPLACES THE LAST ONE. A new code asked for while an older one is still polled (a keypress, the
		   panel's Try again) stops that poll and its countdown first: two codes are never polled at once, and whatever
		   the old attempt resolves afterwards finds its own signal aborted and renders nothing. */
		this.abort.abort();
		this.stopCountdown();
		const abort = new AbortController();
		this.abort = abort;
		const signal = abort.signal;
		let countdown: ReturnType<typeof setInterval> | undefined;
		this.started = undefined;
		this.email = undefined;
		this.current = undefined;
		this.emit({ phase: "starting" });
		const reason = signInReasonCode(this.options.reason ?? "login");
		countSignIn("started", reason);
		this.inFlight = true;
		try {
			// The key is minted here, on an explicit keypress — a machine that never
			// signs in never writes a private key to disk.
			const identity = loadOrCreateProducerIdentity();
			const started = await startDeviceLogin(identity, this.options.ports, signal, this.options.reason ?? "login");
			if (signal.aborted || this.disposed) return;
			if (started.kind !== "started") {
				this.inFlight = false;
				countBlocked(relaySignInBlocker(started));
				this.emit({ phase: "failed", message: describeStartFailure(started, this.signInOrigin()) });
				return;
			}

			const { userCode, verificationUri, verificationUriComplete, expiresInSeconds } = started.start;
			// The browser gets the page with the code already in it where the server sent one; the screen keeps the
			// short page, which is the one a person types on another device.
			const page = signInPageFor(verificationUriComplete ?? verificationUri, this.provider);
			this.lastPage = page;
			const startedAt = this.options.ports.now();
			let codeCopied: ClipboardTarget | undefined;
			this.started = started.start;
			// The email way asks for the address here instead of opening a browser; the token is polled all the same, so
			// the link in the email works as well as the code.
			if (this.provider === "email") this.email = { step: "address", triesLeft: EMAIL_CODE_TRIES };
			const secondsRemaining = () =>
				Math.max(0, expiresInSeconds - Math.floor((this.options.ports.now() - startedAt) / 1000));
			const waiting = (): RelaySignInState =>
				this.email
					? {
							phase: "email",
							...this.email,
							userCode,
							verificationUri,
							secondsRemaining: secondsRemaining(),
						}
					: {
							phase: "waiting",
							userCode,
							verificationUri,
							...(verificationUriComplete ? { verificationUriComplete } : {}),
							secondsRemaining: secondsRemaining(),
							...(codeCopied ? { codeCopied } : {}),
						};
			this.current = waiting;
			this.emit(waiting());
			// Opened only after the code is on screen: a browser that fails to launch
			// then costs nothing, because the user can still read it.
			if (!this.email) this.options.openUrl(page);
			// On the clipboard as it appears (LOGIN_BUILD §3.2); the line under the code says so once it is there.
			if (this.options.copyCode && !this.email) {
				void this.options
					.copyCode(userCode)
					.then((target) => {
						if (!target || signal.aborted || this.disposed) return;
						codeCopied = target;
						this.emit(waiting());
					})
					.catch(() => {});
			}
			countdown = setInterval(() => {
				if (signal.aborted || this.disposed) return;
				this.emit(waiting());
			}, 1000);
			this.countdown = countdown;

			const outcome = await awaitDeviceGrant(started.start, this.options.ports, signal);
			this.clearCountdown(countdown);
			this.email = undefined;
			this.current = undefined;
			if (signal.aborted || this.disposed) return;
			this.inFlight = false;
			if (outcome.kind !== "granted" && outcome.kind !== "cancelled") countBlocked(relaySignInBlocker(outcome));
			if (outcome.kind !== "granted") {
				this.emit(
					outcome.kind === "cancelled"
						? { phase: "idle" }
						: {
								phase: "failed",
								message: describePollFailure(outcome),
								...(outcome.kind === "expired" || outcome.kind === "denied" ? { codeEnded: outcome.kind } : {}),
							},
				);
				return;
			}

			// Persist before rendering. The mint is unrepeatable: it moves the row to
			// redeemed, so a token that reached the process and not the disk is one
			// nobody can ever obtain again.
			const account: RelayAccount = {
				// Recorded, not assumed: this is the origin that minted the token, and
				// every later request carrying it is addressed from this field.
				server: this.signInOrigin(),
				producerId: outcome.producerId,
				token: outcome.token,
				githubLogin: outcome.githubLogin,
				...(outcome.displayName ? { displayName: outcome.displayName } : {}),
				linkedAt: new Date(this.options.ports.now()).toISOString(),
			};
			saveRelayAccount(account);
			countSignIn("finished", reason);
			this.options.onLinked?.(account);
			this.emit({
				phase: "linked",
				account: outcome.githubLogin ?? outcome.displayName ?? null,
				producerId: outcome.producerId,
				...(outcome.displayName ? { name: outcome.displayName } : {}),
			});
		} catch (error) {
			this.clearCountdown(countdown);
			if (this.disposed || signal.aborted) return;
			this.inFlight = false;
			countBlocked("SIGNIN_UNREACHABLE");
			this.emit({ phase: "failed", message: error instanceof Error ? error.message : String(error) });
		}
	}

	/**
	 * The email way: the address the person typed. The site emails a link and a code; the screen then asks for the code.
	 * A site with no email way says so in one line, with the way on (EMAIL_UNAVAILABLE), and the attempt stops.
	 */
	async submitEmail(address: string): Promise<void> {
		const started = this.started;
		if (!started || !this.email || this.email.step === "sending") return;
		const email = address.trim();
		if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
			this.updateEmail({ step: "address", message: EMAIL_INVALID });
			return;
		}
		const signal = this.abort.signal;
		this.updateEmail({ step: "sending" });
		const outcome = await sendSignInEmail(started, email, this.options.ports, signal);
		if (signal.aborted || this.disposed || !this.email) return;
		switch (outcome.kind) {
			case "sent":
				this.updateEmail({
					step: "code",
					sentTo: email,
					codeLength: outcome.codeLength,
					triesLeft: EMAIL_CODE_TRIES,
					message: undefined,
				});
				return;
			case "unavailable":
				this.stopWith(EMAIL_UNAVAILABLE);
				return;
			case "invalid-email":
				this.updateEmail({ step: "address", message: EMAIL_INVALID });
				return;
			case "expired":
				this.stopWith(describePollFailure({ kind: "expired" }), "expired");
				return;
			case "rate-limited":
				this.updateEmail({
					step: "address",
					message: "Too many sign-in emails for now. Wait a few minutes, then try again.",
				});
				return;
			case "unreachable":
				this.updateEmail({
					step: "address",
					message: `Could not reach ${this.signInOrigin()}. Check your connection and try again.`,
				});
				return;
		}
	}

	/** The email way: the code the person typed from the email. Once approved, the next poll links the machine. */
	async submitCode(typed: string): Promise<void> {
		const started = this.started;
		const email = this.email;
		if (!started || !email || email.step !== "code" || email.triesLeft <= 0) return;
		const code = typed.replace(/\s+/gu, "");
		if (!/^\d+$/u.test(code)) {
			this.updateEmail({ message: `Type the ${email.codeLength ?? 6}-digit code from the email.` });
			return;
		}
		const signal = this.abort.signal;
		this.updateEmail({ step: "verifying" });
		const outcome = await verifySignInEmailCode(started, code, this.options.ports, signal);
		if (signal.aborted || this.disposed || !this.email) return;
		switch (outcome.kind) {
			case "approved":
				this.updateEmail({ step: "verifying", message: undefined });
				return;
			case "wrong": {
				const triesLeft = Math.max(0, email.triesLeft - 1);
				this.updateEmail({ step: "code", triesLeft, message: wrongCodeLine(triesLeft) });
				return;
			}
			case "too-many":
				this.updateEmail({ step: "code", triesLeft: 0, message: wrongCodeLine(0) });
				return;
			case "unavailable":
				this.stopWith(EMAIL_UNAVAILABLE);
				return;
			case "unreachable":
				this.updateEmail({
					step: "code",
					message: `Could not reach ${this.signInOrigin()}. Check your connection and try again.`,
				});
				return;
		}
	}

	openVerificationPage(): void {
		if (this.lastPage) this.options.openUrl(this.lastPage);
	}

	/** The user backed out of an attempt but is still on the screen. */
	cancel(): void {
		if (this.inFlight && !this.disposed) {
			this.inFlight = false;
			countSignIn("stopped", signInReasonCode(this.options.reason ?? "login"));
		}
		this.stopCountdown();
		this.abort.abort();
		this.emit({ phase: "idle" });
	}

	/** The screen is going away. Stop the protocol and render nothing more. */
	dispose(): void {
		this.disposed = true;
		this.stopCountdown();
		this.abort.abort();
	}

	/**
	 * Where a NEW sign-in goes, which is the one place the environment decides.
	 *
	 * A mint has no credential yet, so the ambient origin is the whole input. A
	 * request that carries an existing token goes to the server recorded in the
	 * account instead.
	 */
	private signInOrigin(): string {
		return relayServerOrigin(this.options.ports.env ?? process.env);
	}

	/** Moves the email way on, keeping what is not changed; a step change clears the last message unless one is given. */
	private updateEmail(change: Partial<EmailProgress>): void {
		if (!this.email) return;
		const stepChanged = change.step !== undefined && change.step !== this.email.step;
		this.email = {
			...this.email,
			...(stepChanged && !("message" in change) ? { message: undefined } : {}),
			...change,
		};
		if (this.current) this.emit(this.current());
	}

	/** The email way cannot go on: the attempt stops, and the screen says why and what to do instead. */
	private stopWith(message: string, codeEnded?: "expired"): void {
		this.inFlight = false;
		this.email = undefined;
		this.current = undefined;
		this.stopCountdown();
		this.abort.abort();
		this.emit({ phase: "failed", message, ...(codeEnded ? { codeEnded } : {}) });
	}

	private emit(state: RelaySignInState): void {
		if (this.disposed) return;
		this.options.setState(state);
	}

	/** Stops the current attempt's countdown. */
	private stopCountdown(): void {
		this.clearCountdown(this.countdown);
	}

	/** Stops one attempt's countdown, and forgets it only if it is still the current one. Nothing when there is none. */
	private clearCountdown(which: ReturnType<typeof setInterval> | undefined): void {
		if (!which) return;
		clearInterval(which);
		if (this.countdown === which) this.countdown = undefined;
	}
}
