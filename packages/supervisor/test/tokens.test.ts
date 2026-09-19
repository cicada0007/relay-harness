import { describe, expect, it } from "vitest";
import { addTokens, NO_TOKENS, TOKEN_BUCKETS, tokenBucketsOf, tokensBeyond } from "../src/tokens.js";

describe("token buckets (DASH-07)", () => {
	it("adds bucket by bucket, without changing either side", () => {
		const left = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
		const right = { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 };
		expect(addTokens(left, right)).toEqual({ input: 11, output: 22, cacheRead: 33, cacheWrite: 44 });
		expect(left).toEqual({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 });
		expect(addTokens(NO_TOKENS, right)).toEqual(right);
		expect(Object.isFrozen(NO_TOKENS)).toBe(true);
	});

	it("takes what a total holds beyond what was recorded, never below zero in any bucket", () => {
		expect(
			tokensBeyond(
				{ input: 130, output: 12, cacheRead: 1_500, cacheWrite: 60 },
				{ input: 100, output: 20, cacheRead: 1_000, cacheWrite: 60 },
			),
		).toEqual({ input: 30, output: 0, cacheRead: 500, cacheWrite: 0 });
	});

	it("reads a record's tokens only when every bucket is a count, so a bad one is unknown, not a partial sum", () => {
		expect(TOKEN_BUCKETS).toEqual(["input", "output", "cacheRead", "cacheWrite"]);
		expect(tokenBucketsOf({ input: 5, output: 0, cacheRead: 7, cacheWrite: 1, extra: "kept out" })).toEqual({
			input: 5,
			output: 0,
			cacheRead: 7,
			cacheWrite: 1,
		});
		expect(tokenBucketsOf(undefined)).toBeUndefined();
		expect(tokenBucketsOf(12)).toBeUndefined();
		expect(tokenBucketsOf({ input: 5, output: 1, cacheRead: 7 })).toBeUndefined();
		expect(tokenBucketsOf({ input: 5, output: -1, cacheRead: 7, cacheWrite: 1 })).toBeUndefined();
		expect(tokenBucketsOf({ input: 5, output: 1, cacheRead: Number.NaN, cacheWrite: 1 })).toBeUndefined();
		expect(tokenBucketsOf({ input: "5", output: 1, cacheRead: 7, cacheWrite: 1 })).toBeUndefined();
	});
});
