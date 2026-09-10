import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { credentialDirectory, writeStepOutputs } from "../src/core/ci/ci-auth.js";
import { requestOidcToken } from "../src/core/ci/oidc-client.js";
import { SERVER_KEYS } from "../src/core/ci/server-keys.js";

function scratch(): string {
	return mkdtempSync(path.join(tmpdir(), "relay-ci-test-"));
}

function outcome(overrides: Partial<Record<string, string>> = {}) {
	return {
		kind: "authenticated" as const,
		credentialId: overrides.credentialId ?? "cic_0123456789abcdef01234567",
		expiresIn: 900,
		privateKeyPath: overrides.privateKeyPath ?? "/tmp/relay-ci/producer.pem",
		attestationPath: overrides.attestationPath ?? "/tmp/relay-ci/attestation.json",
		authorityKeyPath: overrides.authorityKeyPath ?? "/tmp/relay-ci/authority.pem",
		exitCode: 0 as const,
	};
}

describe("credentialDirectory", () => {
	/* RUNNER_TEMP is cleaned up between jobs, which is the property we want: a
	   CI signing key must not outlive the run it was minted for. */
	it("prefers the runner's temp directory", () => {
		expect(credentialDirectory({ RUNNER_TEMP: "/runner/tmp", TMPDIR: "/other" })).toBe(
			path.join("/runner/tmp", "relay-ci"),
		);
	});

	it("falls back to TMPDIR, then /tmp", () => {
		expect(credentialDirectory({ TMPDIR: "/other" })).toBe(path.join("/other", "relay-ci"));
		expect(credentialDirectory({})).toBe(path.join("/tmp", "relay-ci"));
	});
});

describe("requestOidcToken", () => {
	/* THE SINGLE MOST COMMON MISCONFIGURATION. Without `permissions: id-token:
	   write` GitHub injects neither variable, and the failure otherwise
	   surfaces much later as a confusing refusal from our own server. */
	it("names the missing permission rather than failing later", async () => {
		const result = await requestOidcToken({ audience: "https://example.test", env: {} });
		expect("error" in result).toBe(true);
		expect("error" in result && result.error).toMatch(/id-token: write/u);
	});

	it("says nothing about a token when only one half of the pair is present", async () => {
		const result = await requestOidcToken({
			audience: "https://example.test",
			env: { ACTIONS_ID_TOKEN_REQUEST_URL: "https://runner.test/token" },
		});
		expect("error" in result).toBe(true);
	});
});

describe("writeStepOutputs", () => {
	it("does nothing outside GitHub Actions", () => {
		expect(writeStepOutputs({ outcome: outcome(), env: {} })).toBe(false);
	});

	it("writes every path the next step consumes", () => {
		const file = path.join(scratch(), "outputs");
		writeFileSync(file, "");
		expect(writeStepOutputs({ outcome: outcome(), env: { GITHUB_OUTPUT: file } })).toBe(true);
		const written = readFileSync(file, "utf8");
		for (const key of ["producer-key", "attestation", "authority-key", "credential-id"]) {
			expect(written).toContain(`${key}<<`);
		}
		expect(written).toContain("/tmp/relay-ci/producer.pem");
	});

	/* THE BUG THIS FORM EXISTS TO CLOSE. The original appends bare `key=value`
	   lines with no escaping, and the values are filesystem paths under a
	   user-controlled --out — so a directory name containing a newline injects
	   arbitrary step outputs into the job. The heredoc form cannot be escaped
	   by the value, because the delimiter is ours and the value is never
	   scanned for it. */
	it("cannot be escaped by a path containing a newline", () => {
		const file = path.join(scratch(), "outputs");
		writeFileSync(file, "");
		const hostile = "/tmp/evil\nsmuggled=1";
		writeStepOutputs({
			outcome: outcome({ privateKeyPath: hostile }),
			env: { GITHUB_OUTPUT: file },
		});
		const written = readFileSync(file, "utf8");
		/* The newline survives INSIDE the block — that is what a heredoc is for
		   — but it never begins a line that Actions would read as a new key,
		   because the only thing that closes the block is our delimiter. */
		const lines = written.split("\n");
		const smuggled = lines.find((line) => line.startsWith("smuggled="));
		const delimiterIndex = lines.findIndex((line) => line.startsWith("RELAY_CI_PRODUCER_KEY_EOF"));
		expect(delimiterIndex).toBeGreaterThan(-1);
		expect(smuggled === undefined || lines.indexOf(smuggled) < delimiterIndex).toBe(true);
	});
});

describe("the pinned authority key", () => {
	/* A COPY of the gate's array, and the copy is the point of failure worth a
	   test: if this is ever emptied, runCiAuth refuses rather than writing a
	   zero-byte authority.pem and reporting success — which is what the
	   original does. */
	it("is present and is a public key", () => {
		expect(SERVER_KEYS.length).toBeGreaterThan(0);
		expect(SERVER_KEYS[0]?.spkiPem).toContain("BEGIN PUBLIC KEY");
		expect(SERVER_KEYS[0]?.kid).toBe("2026-08");
	});
});
