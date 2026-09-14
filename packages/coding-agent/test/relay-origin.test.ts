/**
 * Tripwires for the harness-side origin constant.
 *
 * `https://relayevals.com` is held in two places that never import each other,
 * and both must hold the same bytes:
 *
 *   the web app  apps/web/lib/origin.ts     (server: verifies the device claim)
 *   this repo    relay-account/constants.ts (harness)
 *
 * This repo cannot see the other one — a checkout of it is not guaranteed to
 * exist beside this one — so the value is pinned here as a LITERAL on purpose.
 * That is the honest limit of what a single-repo test can assert: if someone
 * moves the origin on the server, this file fails and says where to look.
 *
 * Why it matters more than a URL usually would. `relayServerOrigin()` feeds
 * `claimMessage()`, whose output the server rebuilds byte-for-byte before
 * checking a signature; a mismatch returns a single `invalid_claim` that names
 * none of its six causes.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	claimMessage,
	DEFAULT_RELAY_ORIGIN,
	RELAY_ACCOUNT_SERVER_ENV,
	relayServerOrigin,
} from "../src/core/relay-account/constants.js";

const PACKAGE_ROOT = join(import.meta.dirname, "..");
const LITERAL = "https://relayevals.com";

describe("the default origin is pinned", () => {
	it("is byte-for-byte the origin the server verifies", () => {
		expect(DEFAULT_RELAY_ORIGIN).toBe(LITERAL);
	});

	it("carries no trailing slash, because the signed bytes include it", () => {
		expect(DEFAULT_RELAY_ORIGIN.endsWith("/")).toBe(false);
	});
});

describe("one env name, and only one", () => {
	it("the override is RELAY_SERVER", () => {
		// Pinned as a NAME, not just used: the server half of this protocol
		// reads RELAY_ORIGIN. Two names for one value is already a hazard; a
		// third spelling appearing here would be undetectable in production.
		expect(RELAY_ACCOUNT_SERVER_ENV).toBe("RELAY_SERVER");
	});

	it("falls back to the constant when unset", () => {
		expect(relayServerOrigin({} as NodeJS.ProcessEnv)).toBe(DEFAULT_RELAY_ORIGIN);
	});

	it("treats an empty or whitespace value as unset", () => {
		expect(relayServerOrigin({ RELAY_SERVER: "   " } as NodeJS.ProcessEnv)).toBe(DEFAULT_RELAY_ORIGIN);
	});

	it("strips trailing slashes, so a stray / cannot break a signature", () => {
		expect(relayServerOrigin({ RELAY_SERVER: "https://example.test//" } as NodeJS.ProcessEnv)).toBe(
			"https://example.test",
		);
	});

	it("does NOT read RELAY_ORIGIN — that name belongs to the server", () => {
		expect(relayServerOrigin({ RELAY_ORIGIN: "https://wrong.test" } as NodeJS.ProcessEnv)).toBe(DEFAULT_RELAY_ORIGIN);
	});
});

describe("the claim message", () => {
	it("keeps the exact shape the server rebuilds", () => {
		expect(claimMessage({ origin: DEFAULT_RELAY_ORIGIN, producerId: "p1", nonce: "n1" })).toBe(
			`relay-device-claim:v1:${DEFAULT_RELAY_ORIGIN}:p1:n1`,
		);
	});
});

describe("the constant has not rotted back into copies", () => {
	const SITES = [
		"src/core/relay-account/device-login.ts",
		"src/core/relay-account/status.ts",
		"src/core/relay-account/summary.ts",
		"src/core/relay-account/usage.ts",
		"src/modes/interactive/relay-sign-in-flow.ts",
	];

	it("constants.ts is where the literal is written down", () => {
		const owner = readFileSync(join(PACKAGE_ROOT, "src/core/relay-account/constants.ts"), "utf8");
		expect(owner.includes(LITERAL)).toBe(true);
	});

	it("the other account modules import it rather than repeating it", () => {
		const offenders = SITES.filter((rel) => readFileSync(join(PACKAGE_ROOT, rel), "utf8").includes(LITERAL));
		expect(offenders).toEqual([]);
	});
});
