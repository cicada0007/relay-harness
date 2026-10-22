/**
 * Signing a release (D-78): each founder's hardware key signs the release's SHA256SUMS with `ssh-keygen -Y sign`,
 * and the signatures go one after another into SHA256SUMS.sig beside it. publish-release-local.mjs and
 * sign-release.mjs use this; tests drive it with throwaway software keys.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { splitSignatureBundle, verifyReleaseSignatures } from "./release-signature.mjs";
import { allowedSignersLines, TRUST_FILE, validateTrust } from "./release-trust.mjs";

export const SIGNATURE_SUFFIX = ".sig";

/**
 * The ssh-keygen that can use a hardware key. macOS's own (/usr/bin) is built without FIDO support ("No FIDO
 * SecurityKeyProvider specified"), so Homebrew's openssh comes first there. RELAY_SSH_KEYGEN names one outright.
 */
export function findSshKeygen({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
	if (env.RELAY_SSH_KEYGEN) return env.RELAY_SSH_KEYGEN;
	if (platform === "darwin") {
		for (const candidate of ["/opt/homebrew/bin/ssh-keygen", "/usr/local/bin/ssh-keygen"]) {
			if (exists(candidate)) return candidate;
		}
	}
	return "ssh-keygen";
}

/** The trust file at a path, checked. */
export function readTrust(file, options) {
	return validateTrust(JSON.parse(readFileSync(file, "utf8")), options);
}

/**
 * One signature of `file` by `keyFile`, armored. ssh-keygen talks to the person directly (the touch prompt, and the
 * PIN when the key asks for one), so its terminal is this one. Signs a copy, so an existing `<file>.sig` is untouched.
 */
export function signWithKey({ sshKeygen = findSshKeygen(), keyFile, namespace, file, stdio = "inherit" }) {
	const scratch = mkdtempSync(path.join(os.tmpdir(), "relay-sign-"));
	try {
		const copy = path.join(scratch, path.basename(file));
		copyFileSync(file, copy);
		const result = spawnSync(sshKeygen, ["-Y", "sign", "-f", keyFile, "-n", namespace, copy], { stdio });
		if (result.error) throw new Error(`could not run ${sshKeygen}: ${result.error.message}`);
		if (result.status !== 0) throw new Error(`${sshKeygen} -Y sign with ${keyFile} failed (exit ${result.status})`);
		return readFileSync(`${copy}${SIGNATURE_SUFFIX}`, "utf8");
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** `bundle` with `armored` added at the end, unless the same signature is already in it. */
export function addSignature(bundle, armored) {
	const [incoming] = splitSignatureBundle(armored);
	const existing = bundle.trim() === "" ? [] : splitSignatureBundle(bundle);
	if (existing.some((block) => block.replace(/\s+/g, "") === incoming.replace(/\s+/g, ""))) return bundle;
	return `${[...existing, incoming].join("\n")}\n`;
}

/** Add every signature of `armored` to `<file>.sig`, creating it when there is none. Returns how many were new. */
export function appendSignatures(file, armored) {
	const target = `${file}${SIGNATURE_SUFFIX}`;
	let bundle = existsSync(target) ? readFileSync(target, "utf8") : "";
	const before = bundle;
	let added = 0;
	for (const block of splitSignatureBundle(armored)) {
		const next = addSignature(bundle, block);
		if (next !== bundle) added += 1;
		bundle = next;
	}
	if (bundle !== before) writeFileSync(target, bundle);
	return added;
}

/** What `<file>.sig` proves about `file` under `trust`: verified, and by whom, or why not. */
export function checkSignatureFile(file, trust, namespace = trust.namespace) {
	const target = `${file}${SIGNATURE_SUFFIX}`;
	if (!existsSync(target)) return { verified: false, principals: [], reason: "it has no signature yet" };
	return verifyReleaseSignatures({
		message: readFileSync(file),
		bundle: readFileSync(target, "utf8"),
		allowedSigners: allowedSignersLines(trust).join("\n"),
		namespace,
		required: trust.required,
	});
}

/** What a file is signed for: the switch-off list for its own purpose (D-80), anything else as a release. */
export function namespaceFor(file, trust) {
	return path.basename(file) === "withdrawn.json" ? trust.withdrawnNamespace : trust.namespace;
}

/** The people whose keys are pinned, and the number of them who must sign. */
export function describeSigners(trust) {
	const people = [...new Set(trust.signers.map((signer) => signer.principal))];
	return `${trust.required} of ${people.length} (${people.join(", ")})`;
}

export { TRUST_FILE };
