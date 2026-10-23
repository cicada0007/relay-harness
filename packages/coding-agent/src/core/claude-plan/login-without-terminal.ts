/**
 * Claude's browser sign-in without a terminal, for the Relay window (D-85). It is the same `claude auth login
 * --claudeai` that `relay login claude` runs (auth.ts, signInToClaudePlan's `runLogin`), with the same binary,
 * environment and folder; only its output is read instead of shown, and a pasted code is written to it instead of
 * typed. Nothing about the sign-in changes: Claude opens its own page in the browser, Claude keeps the login, and Relay
 * sees neither the password nor a token.
 *
 * What `claude auth login` does when its input and output are not a terminal, read from the Claude Code binaries
 * 2.1.251, 2.1.283 and 2.1.303 (the route pins 2.1.286, between them; the code is the same in all three):
 * - It prints "Opening browser to sign in…", "If the browser didn't open, visit: <page>" (a terminal link only when its
 *   output is a terminal, so the plain address here) and "Paste code here if prompted > ".
 * - It opens the browser itself (`open` on macOS, or the program in BROWSER; on Linux not without DISPLAY or
 *   WAYLAND_DISPLAY), on a page that comes back to Claude's own listener on this computer once the person has signed in.
 * - It reads its input at the same time, one line at a time: "<code>#<state>", the code Claude's page shows when it was
 *   opened from the printed address instead. A line that is not one gets "Invalid code. Please make sure the full code
 *   was copied." on its error output, and it goes on waiting.
 * - Signed in, it prints "Login successful." and exits 0; cancelled or refused on the page, "Login failed: …" and 1.
 * - Nothing in it asks whether its input or output is a terminal.
 */

import { type ChildProcess, spawn } from "node:child_process";
import type { ClaudeInteractiveRunner } from "./auth.js";

/** How long Claude's sign-in page is waited for: a page left open and forgotten stops the sign-in after this. */
export const CLAUDE_SIGN_IN_PAGE_TIMEOUT_MS = 15 * 60_000;

/** How long a stopped sign-in gets to end before it is killed. */
const STOP_GRACE_MS = 2_000;

/** The most of Claude's output kept while looking for its page. */
const MAX_OUTPUT = 64 * 1024;

/** The line `claude auth login` prints with its sign-in page, once the whole address has come. */
const SIGN_IN_PAGE_LINE = /If the browser didn't open, visit:[ \t]*(\S+)\s/u;

/** What it says on its error output when a pasted line is not a whole code. */
const INVALID_CODE_LINE = /Invalid code/u;

/** What it says on its error output when the sign-in failed: "Login failed: <reason>". */
const LOGIN_FAILED_LINE = /Login failed:\s*([^\n]+)/u;

/** A terminal link (OSC 8) or colour, which it writes only to a terminal; taken off in case one comes anyway. */
const TERMINAL_ESCAPES = /\u001b\]8;[^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[ -/]*[@-~]/gu;

/** A whole code as Claude's page shows it: the code, "#", the state. */
const WHOLE_CODE = /^[^\s#]+#[^\s#]+$/u;

/** Said when a pasted code is not a whole one, before or after Claude sees it. */
export const CLAUDE_CODE_NOT_WHOLE = "That isn't the whole code. Copy all of it from Claude's page and paste it again.";

export interface ClaudeLoginWithoutTerminalOptions {
	/** Claude's sign-in page, once Claude has printed it; Claude opens it in the browser at the same moment. */
	onPage?: (url: string) => void;
	/** A pasted code Claude did not take. */
	onCodeRefused?: () => void;
	/** How long the sign-in page is waited for; CLAUDE_SIGN_IN_PAGE_TIMEOUT_MS unless a test says otherwise. */
	timeoutMs?: number;
}

/**
 * One sign-in: `run` is the runner signInToClaudePlan calls in place of the terminal's, and the window drives it with
 * `sendCode` and `cancel`. Once cancelled, `run` starts nothing, so a cancel that comes while Claude is still being set
 * up stops the sign-in before it opens.
 */
export class ClaudeLoginWithoutTerminal {
	private child: ChildProcess | undefined;
	private stoppedBy: "cancel" | "timeout" | undefined;
	private failure: string | undefined;

	constructor(private readonly options: ClaudeLoginWithoutTerminalOptions = {}) {}

	readonly run: ClaudeInteractiveRunner = (binary, args, runOptions) =>
		new Promise((resolve) => {
			if (this.stoppedBy) {
				resolve(null);
				return;
			}
			let child: ChildProcess;
			try {
				child = spawn(binary, [...args], {
					env: runOptions.env,
					cwd: runOptions.cwd,
					stdio: ["pipe", "pipe", "pipe"],
					windowsHide: true,
				});
			} catch {
				resolve(null);
				return;
			}
			this.child = child;
			const timer = setTimeout(() => this.stop("timeout"), this.options.timeoutMs ?? CLAUDE_SIGN_IN_PAGE_TIMEOUT_MS);
			timer.unref?.();
			let output = "";
			let page = false;
			child.stdout?.setEncoding("utf8");
			child.stdout?.on("data", (chunk: string) => {
				if (page || output.length > MAX_OUTPUT) return;
				output += chunk;
				const url = signInPageOf(output);
				if (url) {
					page = true;
					this.options.onPage?.(url);
				}
			});
			let errors = "";
			child.stderr?.setEncoding("utf8");
			child.stderr?.on("data", (chunk: string) => {
				if (INVALID_CODE_LINE.test(chunk)) this.options.onCodeRefused?.();
				if (errors.length < MAX_OUTPUT) errors += chunk;
				const failed = LOGIN_FAILED_LINE.exec(errors.replace(TERMINAL_ESCAPES, ""));
				if (failed?.[1]) this.failure = failed[1].trim().slice(0, 300);
			});
			// A stdin that closed under a write is the sign-in ending; its exit says how.
			child.stdin?.on("error", () => {});
			let settled = false;
			const settle = (code: number | null) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (this.child === child) this.child = undefined;
				resolve(code);
			};
			child.on("error", () => settle(null));
			child.on("close", (code) => settle(code));
		});

	/** Whether the person stopped the sign-in. */
	get cancelled(): boolean {
		return this.stoppedBy === "cancel";
	}

	/** Whether the sign-in page waited longer than the timeout. */
	get timedOut(): boolean {
		return this.stoppedBy === "timeout";
	}

	/** Why Claude said the sign-in failed, in its own words, when it said. */
	get claudeSaid(): string | undefined {
		return this.failure;
	}

	/** The code Claude's page shows, for when the page was opened from its address rather than by Claude. */
	sendCode(code: string): void {
		const child = this.child;
		if (!child?.stdin || child.stdin.destroyed) {
			throw new Error("There's no Claude sign-in waiting for a code. Choose Claude to start one.");
		}
		const whole = code.trim();
		if (!WHOLE_CODE.test(whole) || whole.length > 4096) throw new Error(CLAUDE_CODE_NOT_WHOLE);
		child.stdin.write(`${whole}\n`);
	}

	/** Stops the sign-in: Claude's listener closes with it, and the page it opened no longer signs in. */
	cancel(): void {
		this.stop("cancel");
	}

	private stop(why: "cancel" | "timeout"): void {
		this.stoppedBy ??= why;
		const child = this.child;
		if (!child || child.exitCode !== null || child.signalCode !== null) return;
		child.kill("SIGTERM");
		const kill = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}, STOP_GRACE_MS);
		kill.unref?.();
	}
}

/** Claude's sign-in page from what `claude auth login` printed so far: an https address, or undefined. */
export function signInPageOf(output: string): string | undefined {
	const match = SIGN_IN_PAGE_LINE.exec(output.replace(TERMINAL_ESCAPES, ""));
	if (!match?.[1]) return undefined;
	try {
		const url = new URL(match[1]);
		return url.protocol === "https:" ? url.href : undefined;
	} catch {
		return undefined;
	}
}
