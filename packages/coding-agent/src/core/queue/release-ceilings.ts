/**
 * Relay's highest limits (D-80): the ceilings this release ships with, compiled in from scripts/release-ceilings.json
 * and so covered by the release's signatures (D-78). They sit above the team's, the organization's and each
 * repository's ceilings in `policy.ts`, where the lowest wins, so a team's settings can only lower them. The release
 * manifest carries the same values, for anyone reading it; Relay itself only trusts what is compiled in.
 *
 * null is no ceiling. As shipped, they change nothing: no spend or depth ceiling, and the 12 hours every queue attempt
 * already had.
 */

import { RELEASE_CEILINGS } from "./release-ceilings.generated.js";

export interface ReleaseCeilings {
	/** Model spend per attempt, in US dollars. */
	maxUsdPerTask: number | null;
	/** Wall clock per attempt, in minutes. Always set: it replaced the queue's fixed 12 hours. */
	maxMinutesPerTask: number;
	/** How deep sub-agents may nest (RLM depth). */
	maxSubagentDepth: number | null;
	/** Reserved for phase 3: where a task may send data. Nothing reads it yet. */
	egress: null;
}

export function releaseCeilings(): ReleaseCeilings {
	return RELEASE_CEILINGS;
}

/** The release's wall-clock ceiling for one attempt, in milliseconds. */
export function releaseTaskTimeoutMs(ceilings: ReleaseCeilings = RELEASE_CEILINGS): number {
	return ceilings.maxMinutesPerTask * 60_000;
}

/** A sub-agent depth held to the release's ceiling, when it has one. */
export function clampSubagentDepth(depth: number, ceilings: ReleaseCeilings = RELEASE_CEILINGS): number {
	return ceilings.maxSubagentDepth === null ? depth : Math.min(depth, ceilings.maxSubagentDepth);
}
