/**
 * Relay's release keys (D-78), from scripts/release-trust.json into the two places that check signatures: install.sh
 * (a block of shell variables, and a byte-for-byte copy of scripts/lib/release-signature.mjs) and the package
 * (packages/coding-agent/src/utils/release-trust.generated.ts). scripts/sync-release-trust.mjs writes them, and
 * `--check` (part of `npm run check`) fails when any of them has drifted. No I/O here.
 */

export const TRUST_FILE = "scripts/release-trust.json";
export const VERIFIER_FILE = "scripts/lib/release-signature.mjs";
export const INSTALLER_FILE = "install.sh";
export const TRUST_MODULE_FILE = "packages/coding-agent/src/utils/release-trust.generated.ts";

export const TRUST_BEGIN = "# BEGIN RELAY RELEASE TRUST";
export const TRUST_END = "# END RELAY RELEASE TRUST";
export const VERIFIER_BEGIN = "# BEGIN RELAY SIGNATURE VERIFIER";
export const VERIFIER_END = "# END RELAY SIGNATURE VERIFIER";
const HEREDOC = "RELAY_SIGNATURE_VERIFIER";

const HARDWARE_KEY_TYPES = new Set(["sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com"]);
const SOFTWARE_KEY_TYPES = new Set(["ssh-ed25519"]);

/**
 * Throws, naming the field, when the trust file cannot be used. Only hardware keys may be pinned for a real release:
 * `allowSoftwareKeys` is for tests, which sign with throwaway ed25519 keys.
 */
export function validateTrust(trust, { allowSoftwareKeys = false } = {}) {
	if (!trust || typeof trust !== "object") throw new Error("the trust file does not hold an object");
	if (typeof trust.namespace !== "string" || !/^[a-z0-9.-]+@[a-z0-9.-]+$/.test(trust.namespace)) {
		throw new Error("namespace must look like release@relayevals.com");
	}
	if (!Number.isInteger(trust.required) || trust.required < 1) throw new Error("required must be a whole number, 1 or more");
	if (typeof trust.requireSignatureByDefault !== "boolean") throw new Error("requireSignatureByDefault must be true or false");
	if (!Array.isArray(trust.signers)) throw new Error("signers must be a list");
	const principals = new Set();
	const keys = new Set();
	for (const [index, signer] of trust.signers.entries()) {
		const where = `signers[${index}]`;
		if (typeof signer?.principal !== "string" || !/^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$/.test(signer.principal)) {
			throw new Error(`${where}.principal must be an email address`);
		}
		const parts = typeof signer.key === "string" ? signer.key.trim().split(/\s+/) : [];
		const [type, base64] = parts;
		const allowed = HARDWARE_KEY_TYPES.has(type) || (allowSoftwareKeys && SOFTWARE_KEY_TYPES.has(type));
		if (!allowed) {
			throw new Error(
				`${where}.key must be a hardware key (sk-ssh-ed25519@openssh.com or sk-ecdsa-sha2-nistp256@openssh.com), as its .pub file prints it`,
			);
		}
		if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error(`${where}.key has no base64 key after its type`);
		const blob = Buffer.from(base64, "base64");
		const nameLength = blob.length >= 4 ? blob.readUInt32BE(0) : -1;
		if (nameLength !== type.length || blob.subarray(4, 4 + nameLength).toString() !== type) {
			throw new Error(`${where}.key is not a ${type} key`);
		}
		if (keys.has(base64)) throw new Error(`${where}.key is pinned twice`);
		keys.add(base64);
		principals.add(signer.principal);
	}
	if (trust.signers.length > 0 && trust.required > principals.size) {
		throw new Error(
			`required is ${trust.required}, but only ${principals.size} people have keys pinned: no release could ever be signed`,
		);
	}
	if (trust.requireSignatureByDefault && trust.signers.length === 0) {
		throw new Error("requireSignatureByDefault is true, but no key is pinned: every install would be refused");
	}
	return trust;
}

/** The pinned keys as OpenSSH allowed_signers lines, which `ssh-keygen -Y verify -f` reads as they are. */
export function allowedSignersLines(trust) {
	return trust.signers.map((signer) => {
		const [type, base64] = signer.key.trim().split(/\s+/);
		return `${signer.principal} namespaces="${trust.namespace}" ${type} ${base64}`;
	});
}

export function installerTrustBlock(trust) {
	const lines = allowedSignersLines(trust);
	return [
		`${TRUST_BEGIN}: written by scripts/sync-release-trust.mjs from ${TRUST_FILE}. Do not edit here.`,
		`relay_signature_namespace='${trust.namespace}'`,
		`relay_signatures_required=${trust.required}`,
		`relay_require_signature_default=${trust.requireSignatureByDefault ? 1 : 0}`,
		`relay_release_signers='${lines.join("\n")}'`,
		TRUST_END,
	].join("\n");
}

export function installerVerifierBlock(verifierSource) {
	if (!verifierSource.endsWith("\n") || verifierSource.split("\n").includes(HEREDOC)) {
		throw new Error(`${VERIFIER_FILE} must end with a newline and never contain a line ${HEREDOC}`);
	}
	return [
		`${VERIFIER_BEGIN}: ${VERIFIER_FILE}, copied by scripts/sync-release-trust.mjs. Do not edit here.`,
		"relay_write_signature_verifier() {",
		`\tcat >"$1" <<'${HEREDOC}'`,
		`${verifierSource}${HEREDOC}`,
		"}",
		VERIFIER_END,
	].join("\n");
}

function replaceBlock(source, begin, end, block) {
	const start = source.indexOf(begin);
	const stop = source.indexOf(end, start);
	if (start === -1 || stop === -1 || source.indexOf(begin, start + 1) !== -1) {
		throw new Error(`${INSTALLER_FILE} must hold exactly one "${begin}" ... "${end}" block`);
	}
	return `${source.slice(0, start)}${block}${source.slice(stop + end.length)}`;
}

/** install.sh with its trust and verifier blocks written from `trust` and `verifierSource`. */
export function syncInstaller(installerSource, trust, verifierSource) {
	const withTrust = replaceBlock(installerSource, TRUST_BEGIN, TRUST_END, installerTrustBlock(trust));
	return replaceBlock(withTrust, VERIFIER_BEGIN, VERIFIER_END, installerVerifierBlock(verifierSource));
}

export function trustModule(trust) {
	const lines = allowedSignersLines(trust);
	const signers =
		lines.length === 0 ? "[]" : `[\n${lines.map((line) => `\t\t${JSON.stringify(line)},`).join("\n")}\n\t]`;
	return [
		`// Written by scripts/sync-release-trust.mjs from ${TRUST_FILE}. Do not edit here (D-78).`,
		"",
		'import type { ReleaseTrust } from "./release-signature.js";',
		"",
		"export const RELEASE_TRUST: ReleaseTrust = {",
		`\tnamespace: ${JSON.stringify(trust.namespace)},`,
		`\trequired: ${trust.required},`,
		`\trequireSignatureByDefault: ${trust.requireSignatureByDefault},`,
		`\tallowedSigners: ${signers},`,
		"};",
		"",
	].join("\n");
}
