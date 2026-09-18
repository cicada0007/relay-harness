import { describe, expect, it } from "vitest";
import { generatePKCE, pkceChallenge } from "../src/utils/oauth/pkce.js";

describe("PKCE", () => {
	it("matches the RFC 7636 appendix B example", async () => {
		// The verifier and challenge printed in RFC 7636, appendix B, for the S256 method. The challenge is also what
		// `openssl dgst -sha256 -binary | openssl base64` gives for the verifier, once made URL-safe and unpadded.
		const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

		await expect(pkceChallenge(verifier)).resolves.toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
	});

	it("generates a 43-character base64url verifier whose challenge is its S256 hash", async () => {
		const { verifier, challenge } = await generatePKCE();

		expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
		await expect(pkceChallenge(verifier)).resolves.toBe(challenge);
	});
});
