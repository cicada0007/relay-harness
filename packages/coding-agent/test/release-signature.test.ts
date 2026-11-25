/**
 * Release signatures (D-78): the checker `relay update` uses, the copy install.sh runs, and the pinned trust they
 * share. Every signature here comes from a throwaway key (release-signature-keys.ts), never a hardware key.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as installerChecker from "../../../scripts/lib/release-signature.mjs";
import {
	allowedSignersLines,
	installerTrustBlock,
	syncInstaller,
	TRUST_BEGIN,
	TRUST_END,
	trustModule,
	VERIFIER_BEGIN,
	VERIFIER_END,
	validateTrust,
} from "../../../scripts/lib/release-trust.mjs";
import {
	checkReleaseSignature,
	SIGNATURE_REASONS,
	signatureDecision,
	signatureRequired,
	VERIFIED_LINE,
	verifyReleaseSignatures,
} from "../src/utils/release-signature.js";
import { RELEASE_TRUST } from "../src/utils/release-trust.generated.js";
import {
	allowedSigners,
	hardwareEcdsaKey,
	hardwareEd25519Key,
	hasSshKeygen,
	NAMESPACE,
	softwareKey,
	type TestKey,
	trustFor,
} from "./release-signature-keys.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const message = Buffer.from("abc123  relay-worker-9.9.9.tgz\ndef456  latest.json\n");

type Verify = typeof verifyReleaseSignatures;
/** The same rules, twice: Relay's TypeScript, and the copy install.sh carries. */
const checkers: Array<[string, Verify]> = [
	["relay update", verifyReleaseSignatures],
	["install.sh", installerChecker.verifyReleaseSignatures as Verify],
];

let dir: string;
let arnav: TestKey;
let arnavSpare: TestKey;
let second: TestKey;
let stranger: TestKey;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "relay-signature-"));
	arnav = hardwareEd25519Key("arnav@relayevals.com");
	arnavSpare = hardwareEcdsaKey("arnav@relayevals.com");
	second = hardwareEd25519Key("cofounder@relayevals.com");
	stranger = hardwareEd25519Key("someone@example.com");
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe.each(checkers)("the %s checker", (_name, verify) => {
	const run = (bundle: string, keys: TestKey[], required = 1, body = message) =>
		verify({ message: body, bundle, allowedSigners: allowedSigners(keys), namespace: NAMESPACE, required });

	it("accepts a hardware key's signature, ed25519 or P-256", () => {
		expect(run(arnav.sign(message), [arnav])).toEqual({ verified: true, principals: ["arnav@relayevals.com"] });
		expect(run(arnavSpare.sign(message), [arnavSpare])).toEqual({
			verified: true,
			principals: ["arnav@relayevals.com"],
		});
	});

	it("needs both founders when two must sign, and counts a person's spare key once", () => {
		const keys = [arnav, arnavSpare, second];
		expect(run(arnav.sign(message) + second.sign(message), keys, 2)).toEqual({
			verified: true,
			principals: ["arnav@relayevals.com", "cofounder@relayevals.com"],
		});
		expect(run(arnav.sign(message) + arnavSpare.sign(message), keys, 2)).toMatchObject({
			verified: false,
			reason: "it is signed by 1 of the 2 people who must sign (arnav@relayevals.com)",
		});
		expect(run(arnavSpare.sign(message) + second.sign(message), keys, 2)).toMatchObject({ verified: true });
	});

	it("refuses a key that is not pinned", () => {
		expect(run(stranger.sign(message), [arnav])).toMatchObject({
			verified: false,
			reason: SIGNATURE_REASONS.unknownKey,
		});
	});

	it("refuses a file changed after it was signed", () => {
		const tampered = Buffer.from(message.toString().replace("abc123", "abc124"));
		expect(run(arnav.sign(message), [arnav], 1, tampered)).toMatchObject({
			verified: false,
			reason: SIGNATURE_REASONS.mismatch,
		});
	});

	it("refuses a signature made for something else, or without a touch", () => {
		expect(run(arnav.sign(message, { namespace: "file" }), [arnav])).toMatchObject({
			verified: false,
			reason: SIGNATURE_REASONS.namespace,
		});
		expect(run(arnav.sign(message, { touched: false }), [arnav])).toMatchObject({
			verified: false,
			reason: SIGNATURE_REASONS.touch,
		});
	});

	it("refuses a signature file that is not one", () => {
		for (const bundle of ["", "hello", `${arnav.sign(message)}trailing words`]) {
			expect(run(bundle, [arnav])).toMatchObject({ verified: false, reason: SIGNATURE_REASONS.unreadable });
		}
		const armored = arnav.sign(message);
		const blob = Buffer.from(armored.replace(/-----[A-Z ]+-----|\s/g, ""), "base64");
		blob[blob.length - 20] ^= 0x01;
		const flipped = `-----BEGIN SSH SIGNATURE-----\n${blob.toString("base64")}\n-----END SSH SIGNATURE-----\n`;
		expect(run(flipped, [arnav])).toMatchObject({ verified: false, reason: SIGNATURE_REASONS.mismatch });
	});

	it("passes when enough people signed, whatever else the file holds", () => {
		expect(run(stranger.sign(message) + arnav.sign(message), [arnav])).toMatchObject({ verified: true });
	});

	it.skipIf(!hasSshKeygen)("accepts what ssh-keygen -Y sign writes", () => {
		const software = softwareKey(dir, `soft-${_name.replace(/\W/g, "")}`, "spare@relayevals.com");
		expect(run(software.sign(message), [software])).toEqual({ verified: true, principals: ["spare@relayevals.com"] });
		expect(run(software.sign(message), [arnav])).toMatchObject({
			verified: false,
			reason: SIGNATURE_REASONS.unknownKey,
		});
	});
});

describe.skipIf(!hasSshKeygen)("the format, as OpenSSH reads it", () => {
	it("is what ssh-keygen -Y verify accepts, so a founder can check a release by hand", () => {
		for (const key of [arnav, arnavSpare]) {
			const signers = join(dir, "allowed_signers");
			const signature = join(dir, "SHA256SUMS.sig");
			writeFileSync(signers, `${allowedSigners([key])}\n`);
			writeFileSync(signature, key.sign(message));
			const out = execFileSync(
				"ssh-keygen",
				["-Y", "verify", "-f", signers, "-I", key.principal, "-n", NAMESPACE, "-s", signature],
				{ input: message, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
			);
			expect(out).toContain(`Good "${NAMESPACE}" signature for ${key.principal}`);
		}
	});
});

describe("what a check means for an install", () => {
	const trust = () => trustFor([arnav, second], 2);

	it("says nothing and checks nothing while no release key is pinned", () => {
		const dormant = checkReleaseSignature(message, arnav.sign(message), trustFor([], 2));
		expect(dormant).toEqual({ status: "dormant" });
		expect(signatureDecision(dormant, "9.9.9", false)).toEqual({ proceed: true });
		expect(signatureDecision(dormant, "9.9.9", true)).toMatchObject({ proceed: false, tone: "error" });
	});

	it("shows the one verified line for a signed release", () => {
		const check = checkReleaseSignature(message, arnav.sign(message) + second.sign(message), trust());
		expect(check).toEqual({ status: "verified", principals: ["arnav@relayevals.com", "cofounder@relayevals.com"] });
		expect(signatureDecision(check, "9.9.9", true)).toEqual({ proceed: true, line: VERIFIED_LINE, tone: "verified" });
		expect(VERIFIED_LINE).toBe("✓ Verified: signed by Relay");
	});

	it("warns and installs when warn-only, refuses when required", () => {
		const missing = checkReleaseSignature(message, undefined, trust());
		const failed = checkReleaseSignature(message, arnav.sign(message), trust());
		expect(missing).toEqual({ status: "missing" });
		expect(failed).toMatchObject({ status: "failed" });
		// Never "installing it anyway" (product call, 25 Nov 2026): with a key pinned, required or not, both refuse.
		for (const check of [missing, failed]) {
			expect(signatureDecision(check, "9.9.9", false)).toMatchObject({ proceed: false, tone: "error" });
			expect(signatureDecision(check, "9.9.9", true)).toMatchObject({ proceed: false, tone: "error" });
			expect(signatureDecision(check, "9.9.9", false).line).not.toMatch(/anyway|Warning|RELAY_REQUIRE_SIGNATURE/u);
		}
		expect(signatureDecision(missing, "9.9.9", false).line).toBe(
			"Relay v9.9.9 has no release signature. Nothing was installed. Try the update again in a few minutes; fails twice? Report it: relayevals.com/security",
		);
	});

	it("is switched by RELAY_REQUIRE_SIGNATURE, and defaults to the pinned trust", () => {
		const warnOnly = trustFor([arnav], 1, false);
		const required = trustFor([arnav], 1, true);
		expect(signatureRequired(warnOnly, {})).toBe(false);
		expect(signatureRequired(required, {})).toBe(true);
		for (const value of ["1", "true", "required", "YES"]) {
			expect(signatureRequired(warnOnly, { RELAY_REQUIRE_SIGNATURE: value })).toBe(true);
		}
		for (const value of ["0", "false", "warn"]) {
			expect(signatureRequired(required, { RELAY_REQUIRE_SIGNATURE: value })).toBe(false);
		}
	});

	it("ships warn-only, with no key pinned yet", () => {
		expect(RELEASE_TRUST.requireSignatureByDefault).toBe(false);
		expect(RELEASE_TRUST.allowedSigners).toEqual([]);
		expect(RELEASE_TRUST.required).toBe(2);
	});
});

describe("the pinned trust", () => {
	const trustFile = JSON.parse(readFileSync(join(repoRoot, "scripts/release-trust.json"), "utf-8"));
	const installer = readFileSync(join(repoRoot, "install.sh"), "utf-8");
	const verifierSource = readFileSync(join(repoRoot, "scripts/lib/release-signature.mjs"), "utf-8");

	it("is the same in scripts/release-trust.json, install.sh and the package", () => {
		expect(syncInstaller(installer, validateTrust(trustFile), verifierSource)).toBe(installer);
		expect(trustModule(validateTrust(trustFile))).toBe(
			readFileSync(join(repoRoot, "packages/coding-agent/src/utils/release-trust.generated.ts"), "utf-8"),
		);
	});

	it("puts the checker into install.sh byte for byte", () => {
		const start = installer.indexOf(VERIFIER_BEGIN);
		const block = installer.slice(start, installer.indexOf(VERIFIER_END, start));
		const body = block.slice(
			block.indexOf("<<'RELAY_SIGNATURE_VERIFIER'\n") + 29,
			block.lastIndexOf("RELAY_SIGNATURE_VERIFIER"),
		);
		expect(body).toBe(verifierSource);
		expect(installer.indexOf(TRUST_BEGIN)).toBeLessThan(installer.indexOf(TRUST_END));
	});

	it("pins hardware keys only, and never more signers than there are people", () => {
		const base = {
			namespace: NAMESPACE,
			withdrawnNamespace: "withdrawn@relayevals.com",
			required: 2,
			requireSignatureByDefault: false,
			checkWithdrawnByDefault: false,
		};
		const soft = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
		expect(() => validateTrust({ ...base, signers: [{ principal: "a@relayevals.com", key: soft }] })).toThrow(
			/hardware key/,
		);
		expect(() => validateTrust({ ...base, signers: [{ principal: "a@relayevals.com", key: arnav.key }] })).toThrow(
			/only 1 people/,
		);
		expect(() =>
			validateTrust({
				...base,
				signers: [
					{ principal: "a@relayevals.com", key: arnav.key },
					{ principal: "b@relayevals.com", key: arnav.key },
				],
			}),
		).toThrow(/pinned twice/);
		expect(() => validateTrust({ ...base, requireSignatureByDefault: true, signers: [] })).toThrow(/every install/);
		const ok = validateTrust({
			...base,
			signers: [
				{ principal: "a@relayevals.com", key: arnav.key },
				{ principal: "a@relayevals.com", key: arnavSpare.key },
				{ principal: "b@relayevals.com", key: second.key },
			],
		});
		expect(allowedSignersLines(ok)).toHaveLength(3);
		expect(installerTrustBlock(ok)).toContain("relay_signatures_required=2");
	});
});
