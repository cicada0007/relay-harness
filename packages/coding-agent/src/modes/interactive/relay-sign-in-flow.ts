/**
 * Driving a device sign-in, for whoever is showing it.
 *
 * Lifted out of runOnboardingFlow so that the first-run step and the later
 * `/relay login` are the same code rather than two copies that drift. It owns the
 * abort controller, the countdown and the order of the writes; the caller owns the
 * screen and receives states to render.
 *
 * Sits beside auth-flows.ts rather than under core/ on purpose: it speaks in
 * RelaySignInState, which is a UI vocabulary, and core must not learn one.
 */

import { relayServerOrigin } from "../../core/relay-account/constants.js";
import {
	awaitDeviceGrant,
	type DeviceLoginPorts,
	type PollOutcome,
	type StartOutcome,
	startDeviceLogin,
} from "../../core/relay-account/device-login.js";
import { loadOrCreateProducerIdentity } from "../../core/relay-account/identity.js";
import { refreshRelayEntitlements } from "../../core/relay-account/refresh.js";
import { type RelayAccount, saveRelayAccount } from "../../core/relay-account/store.js";
import type { RelaySignInState } from "./components/relay-sign-in.js";

export interface RelaySignInDriverOptions {
	ports: DeviceLoginPorts;
	/** Render this. Called only while the driver is live. */
	setState: (state: RelaySignInState) => void;
	openUrl: (url: string) => void;
	/** The account reached the disk. Fired before the "linked" state is rendered. */
	onLinked?: (account: RelayAccount) => void;
	/**
	 * The display-only team/plan lookup finished, however it finished. A caller that
	 * shows the team somewhere can redraw; one that does not can ignore this.
	 */
	onEntitlementsSettled?: () => void;
}

/** The origin is passed in so the message names the host that was actually tried. */
export function describeStartFailure(
	outcome: Exclude<StartOutcome, { kind: "started" }>,
	origin: string = relayServerOrigin(),
): string {
	switch (outcome.kind) {
		case "rejected":
			return `Sign-in was refused: ${outcome.detail}. Try again, or skip — Relay works without an account.`;
		case "rate-limited":
			return outcome.retryAfterSeconds
				? `Too many attempts. Try again in ${outcome.retryAfterSeconds}s.`
				: "Too many attempts. Try again shortly.";
		default:
			return `Could not reach ${origin} (${outcome.detail}). Check your connection, or skip.`;
	}
}

export function describePollFailure(outcome: PollOutcome): string {
	return outcome.kind === "expired"
		? "The code expired before it was approved. Try again for a fresh one."
		: `Sign-in failed: ${outcome.kind === "error" ? outcome.detail : outcome.kind}.`;
}

export class RelaySignInDriver {
	private abort = new AbortController();
	private countdown: ReturnType<typeof setInterval> | undefined;
	private lastVerificationUri: string | undefined;
	private disposed = false;

	constructor(private readonly options: RelaySignInDriverOptions) {}

	/**
	 * Run one attempt to completion.
	 *
	 * Resolves rather than rejects on every path, including a thrown one: this is
	 * launched with `void` from a keypress handler, and an unhandled rejection out
	 * of a TUI callback takes the flow down with it.
	 */
	async start(): Promise<void> {
		this.abort = new AbortController();
		const signal = this.abort.signal;
		this.emit({ phase: "starting" });
		try {
			// The key is minted here, on an explicit keypress — a machine that never
			// signs in never writes a private key to disk.
			const identity = loadOrCreateProducerIdentity();
			const started = await startDeviceLogin(identity, this.options.ports, signal);
			if (signal.aborted || this.disposed) return;
			if (started.kind !== "started") {
				this.emit({ phase: "failed", message: describeStartFailure(started, this.signInOrigin()) });
				return;
			}

			const { userCode, verificationUri, expiresInSeconds } = started.start;
			this.lastVerificationUri = verificationUri;
			const startedAt = this.options.ports.now();
			this.emit({ phase: "waiting", userCode, verificationUri, secondsRemaining: expiresInSeconds });
			// Opened only after the code is on screen: a browser that fails to launch
			// then costs nothing, because the user can still read it.
			this.options.openUrl(verificationUri);
			this.countdown = setInterval(() => {
				if (signal.aborted || this.disposed) return;
				const left = expiresInSeconds - Math.floor((this.options.ports.now() - startedAt) / 1000);
				this.emit({
					phase: "waiting",
					userCode,
					verificationUri,
					secondsRemaining: Math.max(0, left),
				});
			}, 1000);

			const outcome = await awaitDeviceGrant(started.start, this.options.ports, signal);
			this.stopCountdown();
			if (signal.aborted || this.disposed) return;
			if (outcome.kind !== "granted") {
				this.emit(
					outcome.kind === "cancelled"
						? { phase: "idle" }
						: { phase: "failed", message: describePollFailure(outcome) },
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
				linkedAt: new Date(this.options.ports.now()).toISOString(),
			};
			saveRelayAccount(account);
			this.options.onLinked?.(account);
			this.emit({ phase: "linked", account: outcome.githubLogin, producerId: outcome.producerId });

			// The team lookup is DISPLAY ONLY and runs after the screen already says
			// "linked". Nothing waits on it: a machine that is signed in but cannot
			// reach the entitlements endpoint is signed in, and says so.
			void this.refreshEntitlements();
		} catch (error) {
			this.stopCountdown();
			if (this.disposed || signal.aborted) return;
			this.emit({ phase: "failed", message: error instanceof Error ? error.message : String(error) });
		}
	}

	openVerificationPage(): void {
		if (this.lastVerificationUri) this.options.openUrl(this.lastVerificationUri);
	}

	/** The user backed out of an attempt but is still on the screen. */
	cancel(): void {
		this.stopCountdown();
		this.abort.abort();
		this.emit({ phase: "idle" });
	}

	/**
	 * The screen is going away. Stop the protocol and render nothing more.
	 *
	 * Not the team lookup, though — see refreshEntitlements. Everything aborted here
	 * is something the user is waiting on; that one is something they are not.
	 */
	dispose(): void {
		this.disposed = true;
		this.stopCountdown();
		this.abort.abort();
	}

	/**
	 * The display-only lookup, on a lifetime of its own.
	 *
	 * Deliberately NOT given the driver's signal. Pressing Enter on "Continue" —
	 * which is what everybody does, moments after the request goes out — disposes the
	 * driver, and a lookup cancelled there wrote no cache, so `/session` showed no
	 * team until the user thought to run `/relay status`. The whole point of the
	 * cache is that nobody has to do that.
	 *
	 * Letting it outlive the screen is safe in the only two ways that matter, and
	 * both are enforced by code rather than by this paragraph.
	 *
	 * It cannot outlive the PROCESS. entitlements.ts bounds the request at six
	 * seconds AND keeps a handle on it, and the agent's shutdown path calls
	 * abandonInFlightEntitlementsLookups, which drops the socket. Unref-ing the
	 * timeout was never enough by itself: an open socket holds the event loop up on
	 * its own, measured at six seconds of a quitting process with nothing left to do.
	 *
	 * And it cannot write for somebody else: refresh.ts re-reads the account before
	 * saving, so a sign-out or a sign-in as a different person while this is in
	 * flight ends with nothing written.
	 */
	private async refreshEntitlements(): Promise<void> {
		await refreshRelayEntitlements(this.options.ports);
		if (this.disposed) return;
		this.options.onEntitlementsSettled?.();
	}

	/**
	 * Where a NEW sign-in goes, which is the one place the environment decides.
	 *
	 * A mint has no credential yet, so the ambient origin is the whole input. Reading
	 * an existing token's destination the same way is the mistake the entitlements
	 * path makes no more: that one comes from the account record.
	 */
	private signInOrigin(): string {
		return relayServerOrigin(this.options.ports.env ?? process.env);
	}

	private emit(state: RelaySignInState): void {
		if (this.disposed) return;
		this.options.setState(state);
	}

	private stopCountdown(): void {
		if (this.countdown) {
			clearInterval(this.countdown);
			this.countdown = undefined;
		}
	}
}
