/**
 * Tokens by bucket on attempt events (D-64, DASH-07). Spend stays summed from the events' own `costUsd` (D-54); the
 * buckets say what that spend bought, and are never multiplied back into dollars by one rate.
 */

import type { TokenBuckets } from "./types.js";

/** The buckets in the order every page lists them. Cache writes come last, shown apart from the rest. */
export const TOKEN_BUCKETS: readonly (keyof TokenBuckets)[] = ["input", "output", "cacheRead", "cacheWrite"];

export const NO_TOKENS: Readonly<TokenBuckets> = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/** A new sum of two tallies; neither is changed. */
export function addTokens(left: Readonly<TokenBuckets>, right: Readonly<TokenBuckets>): TokenBuckets {
	return {
		input: left.input + right.input,
		output: left.output + right.output,
		cacheRead: left.cacheRead + right.cacheRead,
		cacheWrite: left.cacheWrite + right.cacheWrite,
	};
}

/** What `total` holds beyond `recorded`, bucket by bucket, never below zero: a resumed attempt's unrecorded part. */
export function tokensBeyond(total: Readonly<TokenBuckets>, recorded: Readonly<TokenBuckets>): TokenBuckets {
	return {
		input: Math.max(0, total.input - recorded.input),
		output: Math.max(0, total.output - recorded.output),
		cacheRead: Math.max(0, total.cacheRead - recorded.cacheRead),
		cacheWrite: Math.max(0, total.cacheWrite - recorded.cacheWrite),
	};
}

/**
 * An event's or a checkpoint's `tokens` as written, or undefined when it has none or any bucket is not a count. A
 * malformed record reads as unknown rather than as a partial sum.
 */
export function tokenBucketsOf(value: unknown): TokenBuckets | undefined {
	if (!value || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	const tokens: TokenBuckets = { ...NO_TOKENS };
	for (const bucket of TOKEN_BUCKETS) {
		const count = record[bucket];
		if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return undefined;
		tokens[bucket] = count;
	}
	return tokens;
}
