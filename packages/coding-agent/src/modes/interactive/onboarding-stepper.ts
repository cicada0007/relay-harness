/**
 * FIRST RUN IN FOUR STAGES (O03, 30 Oct 2026).
 *
 * Every first-run screen carries one stepper line, so a person always knows where they are and how long is left:
 *
 *     ● Sign in   ○ Connect agents   ○ Pick a repo   ○ First task        step 1 of 4 · about 2 min
 *
 * ✓ is done, ● is now, ○ is still ahead. The four stages map onto the steps first run walks (onboarding-steps.ts):
 * the Relay account is "Sign in"; connecting claude and codex (and, only when Relay's own chat still has no AI, the
 * Connect AI question #244 asks) is "Connect agents"; the repo and its rules are "Pick a repo"; the first task is in
 * the chat. Under every screen, the same keys: "enter continue · esc back · s skip · ctrl+c quit (nothing half-done
 * is kept)", without "s skip" where a step cannot be skipped (signing in, since the founder made it required).
 *
 * The welcome banner (O03) is the 25×5 capsule with arrows sliding through it: 15 frames at 10 a second, any key
 * skips it, it settles after 1.5 s and it is drawn only on a fresh first run, never on a resume. Under reduced motion
 * (RELAY_MOTION=reduced or off) the capsule holds a still ● and there is nothing to play.
 *
 * Everything here is a pure function of its inputs, so each screen is tested without a terminal.
 */

import { relayWelcomeOn } from "./relay-welcome.js";

export type FirstRunStage = 0 | 1 | 2 | 3;

export const FIRST_RUN_STAGES = ["Sign in", "Connect agents", "Pick a repo", "First task"] as const;

/** What is left, said at each stage (O03–O08). */
const STAGE_TIME = ["about 2 min", "about 1 min", "about 1 min", "about 30s"] as const;

/** The keys under every first-run screen. Signing in cannot be skipped, so its line has no "s skip". */
export function firstRunKeysHint(canSkip = true): string {
	return `enter continue · esc back${canSkip ? " · s skip" : ""} · ctrl+c quit (nothing half-done is kept)`;
}

/** Which stage a first-run step belongs to. */
export function stageOfStep(step: string): FirstRunStage {
	switch (step) {
		case "relay":
			return 0;
		case "agents":
		case "connect":
		case "choose":
			return 1;
		case "repo":
		case "prefs":
			return 2;
		default:
			return 3;
	}
}

export interface StepperLine {
	/** "✓ Sign in   ● Connect agents   ○ Pick a repo   ○ First task" */
	stages: string;
	/** "step 2 of 4 · about 1 min" */
	note: string;
	/** Each stage with its mark, for a caller that colours them. */
	parts: ReadonlyArray<{ mark: "✓" | "●" | "○"; label: string }>;
}

/**
 * The stepper at `stage`. Stages before it are done. `note` replaces the time left (O08's "your rules", O09's "Setup
 * done in 2m 10s").
 */
export function formatStepper(stage: FirstRunStage, note?: string): StepperLine {
	const parts = FIRST_RUN_STAGES.map((label, index) => ({
		mark: (index < stage ? "✓" : index === stage ? "●" : "○") as "✓" | "●" | "○",
		label,
	}));
	return {
		stages: parts.map((part) => `${part.mark} ${part.label}`).join("   "),
		note: note ?? `step ${stage + 1} of 4 · ${STAGE_TIME[stage]}`,
		parts,
	};
}

/** "2m 10s", or "48s" under a minute. */
export function formatSetupTime(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	return minutes === 0 ? `${seconds}s` : `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/* ── motion ─────────────────────────────────────────────────────────────── */

export type MotionMode = "full" | "reduced" | "off";

/** RELAY_MOTION (full, reduced or off); full when unset or unknown. */
export function motionFromEnv(env: NodeJS.ProcessEnv = process.env): MotionMode {
	const value = env.RELAY_MOTION?.trim().toLowerCase();
	return value === "reduced" || value === "off" ? value : "full";
}

/* ── the banner (O03) ───────────────────────────────────────────────────── */

export const BANNER_FRAMES = 15;
export const BANNER_FRAME_MS = 100;

// The master logo (K23: the install's capsule, O01), as onboarding-canvas.ts LOGO and install.sh draw it.
const CAPSULE_TOP = "   ▄▄▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▄▄   ";
const CAPSULE_UPPER = " ▄▀                   ▀▄ ";
const CAPSULE_LOWER = " ▀▄        ▄▄▄        ▄▀ ";
const CAPSULE_BOTTOM = "   ▀▀▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▀▀   ";
const CAPSULE_INSIDE = 21;

/**
 * The capsule at `frame` (0…14). The arrows enter from the left and slide right one cell a frame; the last frame, and
 * every frame under reduced motion, is the settled one: a single ● in the middle.
 */
export function bannerFrame(frame: number, motion: MotionMode = "full"): string[] {
	const settled = motion !== "full" || frame >= BANNER_FRAMES - 1;
	let inside: string;
	if (settled) {
		inside = `${" ".repeat(10)}●${" ".repeat(CAPSULE_INSIDE - 11)}`;
	} else {
		const cells: string[] = [];
		for (let index = 0; index < CAPSULE_INSIDE; index++) {
			// Arrows every fourth cell, only as far as they have travelled.
			const travelled = index <= frame + 6;
			cells.push(index >= 1 && index <= 19 && travelled && (index + frame) % 4 === 0 ? "→" : " ");
		}
		inside = cells.join("");
	}
	return [CAPSULE_TOP, CAPSULE_UPPER, ` █${inside}█ `, CAPSULE_LOWER, CAPSULE_BOTTOM];
}

/**
 * The lines under the banner, on the first screen only (O03).
 *
 * **Amendment, 17 Nov 2026 (D-116).** A task starts one attempt, and races only with `meta.race`: the welcome no longer
 * says claude and codex run "in parallel".
 *
 * **Amendment, 30 Oct 2026 (first-run fixes).** Racing claude and codex is the meta-harness's, so the welcome says so
 * only while it is on (`RELAY_META`; on by default since 30 Oct 2026, decision 10). With `RELAY_META=0` a task is worked
 * by Relay's own agent on the AI the chat is connected to, and the welcome says that instead of a promise the run does
 * not keep.
 */
export function welcomeLines(meta: boolean, relayOn = relayWelcomeOn()): readonly string[] {
	// D-119: while Relay's models are known to be on, they need nothing set up; Claude Code and Codex are extras.
	if (relayOn) {
		return [
			"Give it a task.",
			"It does the work with Relay's own models, proves the result with your tests, and opens a PR.",
			"Nothing to set up. It uses Claude Code or Codex too, if you have them.",
		];
	}
	return [
		"Give it a task.",
		meta
			? "It works with Relay's own models or your claude or codex, proves the result with your tests, and opens a PR."
			: "It works in its own copy of your repo, proves the result with your tests, and opens a PR.",
		"You can walk away.",
	];
}

/** The one-line welcome a short terminal gets instead (fewer than 26 rows). */
export function shortWelcomeLine(meta: boolean, relayOn = relayWelcomeOn()): string {
	if (relayOn) {
		return "Give it a task: it does the work with Relay's own models, proves the result with your tests, and opens a PR.";
	}
	return meta
		? "Give it a task: it works with Relay's own models or your claude or codex, proves the result with your tests, and opens a PR."
		: "Give it a task: it works in its own copy, proves the result with your tests, and opens a PR.";
}

/** The line under "Welcome to Relay": the version, and that this banner will not be back. */
export function welcomeSubline(version: string, motion: MotionMode, frame: number): string {
	if (motion !== "full" || frame >= BANNER_FRAMES - 1)
		return `relay ${version} · first run · this banner won't come back`;
	return `relay ${version} · first run · any key skips`;
}
