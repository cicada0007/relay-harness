// Checks a release file's OpenSSH signatures (`ssh-keygen -Y sign`) against pinned release keys, in Node alone.
//
// install.sh carries a copy of this file, byte for byte, between its RELAY SIGNATURE VERIFIER markers and runs it
// with the Node it installs Relay with; scripts/sync-release-trust.mjs writes that copy and `--check` fails when the
// two differ. Relay's own `relay update` has the same rules in TypeScript (packages/coding-agent/src/utils/
// release-signature.ts), and both are run against the same signatures in the tests. No dependency: node: built-ins only.
//
// The format is OpenSSH's SSHSIG (PROTOCOL.sshsig). A signature file may hold several signatures one after another,
// one per release key that signed. Keys: ssh-ed25519, and the hardware-key types sk-ssh-ed25519@openssh.com and
// sk-ecdsa-sha2-nistp256@openssh.com, whose signatures must say the key was touched.
//
// As a program: node release-signature.mjs <file> <signature file> <allowed signers file> <namespace> <required>
// prints "verified <principal>,<principal>" and exits 0, or prints "failed <reason>" and exits 1.

import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MAGIC = Buffer.from("SSHSIG");
const BEGIN = "-----BEGIN SSH SIGNATURE-----";
const END = "-----END SSH SIGNATURE-----";
const MAX_BUNDLE_BYTES = 64 * 1024;
const MAX_SIGNATURES = 16;
const USER_PRESENT = 0x01;
const KEY_TYPES = new Set(["ssh-ed25519", "sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com"]);

export const REASONS = {
	unreadable: "the signature file is not a list of SSH signatures",
	unknownKey: "it is signed by a key that is not one of Relay's release keys",
	mismatch: "the signature does not match the file",
	namespace: "it is signed for something other than a Relay release",
	touch: "the hardware key that signed it was not touched",
};

class Reader {
	constructor(bytes) {
		this.bytes = bytes;
		this.at = 0;
	}
	u8() {
		if (this.at + 1 > this.bytes.length) throw new Error("short");
		return this.bytes[this.at++];
	}
	u32() {
		if (this.at + 4 > this.bytes.length) throw new Error("short");
		const value = this.bytes.readUInt32BE(this.at);
		this.at += 4;
		return value;
	}
	string() {
		const length = this.u32();
		if (this.at + length > this.bytes.length) throw new Error("short");
		const value = this.bytes.subarray(this.at, this.at + length);
		this.at += length;
		return value;
	}
	raw(length) {
		if (this.at + length > this.bytes.length) throw new Error("short");
		const value = this.bytes.subarray(this.at, this.at + length);
		this.at += length;
		return value;
	}
	done() {
		return this.at === this.bytes.length;
	}
}

function sshString(value) {
	const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(bytes.length);
	return Buffer.concat([length, bytes]);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest();

/** The keys of an OpenSSH allowed_signers file: principal, key type, key blob, and the namespaces it may sign for. */
export function parseAllowedSigners(text) {
	const signers = [];
	for (const rawLine of String(text).split("\n")) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#")) continue;
		const tokens = line.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
		if (tokens.length < 3) continue;
		const principal = tokens[0].split(",")[0];
		let index = 1;
		let namespaces;
		let certAuthority = false;
		if (!KEY_TYPES.has(tokens[index]) && !/^(ssh|sk|ecdsa)-/.test(tokens[index])) {
			for (const option of tokens[index].match(/(?:[^,"]+|"[^"]*")+/g) ?? []) {
				const [name, ...rest] = option.split("=");
				const value = rest.join("=").replace(/^"|"$/g, "");
				if (name.toLowerCase() === "namespaces") namespaces = value.split(",").filter(Boolean);
				if (name.toLowerCase() === "cert-authority") certAuthority = true;
			}
			index += 1;
		}
		const keyType = tokens[index];
		const base64 = tokens[index + 1];
		if (certAuthority || !KEY_TYPES.has(keyType) || !base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) continue;
		const blob = Buffer.from(base64, "base64");
		try {
			if (new Reader(blob).string().toString() !== keyType) continue;
		} catch {
			continue;
		}
		signers.push({ principal, keyType, blob, namespaces });
	}
	return signers;
}

/** The armored signatures of a signature file, in order. Throws when the file holds anything else. */
export function splitSignatureBundle(text) {
	const value = String(text);
	if (Buffer.byteLength(value) > MAX_BUNDLE_BYTES) throw new Error(REASONS.unreadable);
	const blocks = [];
	let rest = value;
	for (;;) {
		rest = rest.replace(/^\s+/, "");
		if (rest === "") break;
		if (!rest.startsWith(BEGIN)) throw new Error(REASONS.unreadable);
		const end = rest.indexOf(END);
		if (end === -1) throw new Error(REASONS.unreadable);
		blocks.push(rest.slice(0, end + END.length));
		rest = rest.slice(end + END.length);
	}
	if (blocks.length === 0 || blocks.length > MAX_SIGNATURES) throw new Error(REASONS.unreadable);
	return blocks;
}

/** One armored SSHSIG, decoded into its fields. Throws on anything that is not exactly that. */
export function parseSshSignature(armored) {
	const body = armored.slice(BEGIN.length, armored.length - END.length).replace(/\s+/g, "");
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) throw new Error(REASONS.unreadable);
	const bytes = Buffer.from(body, "base64");
	try {
		const reader = new Reader(bytes);
		if (!reader.raw(MAGIC.length).equals(MAGIC) || reader.u32() !== 1) throw new Error("magic");
		const publicKey = reader.string();
		const namespace = reader.string().toString();
		const reserved = reader.string();
		const hashAlgorithm = reader.string().toString();
		const signature = reader.string();
		if (!reader.done()) throw new Error("trailing");
		return { publicKey, namespace, reserved, hashAlgorithm, signature };
	} catch {
		throw new Error(REASONS.unreadable);
	}
}

function ed25519Key(raw) {
	if (raw.length !== 32) throw new Error("key");
	return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
}

function p256Key(point) {
	if (point.length !== 65 || point[0] !== 4) throw new Error("key");
	return createPublicKey({
		key: {
			kty: "EC",
			crv: "P-256",
			x: point.subarray(1, 33).toString("base64url"),
			y: point.subarray(33).toString("base64url"),
		},
		format: "jwk",
	});
}

function fixedWidth(mpint) {
	let value = mpint;
	while (value.length > 0 && value[0] === 0) value = value.subarray(1);
	if (value.length > 32) throw new Error("mpint");
	return Buffer.concat([Buffer.alloc(32 - value.length), value]);
}

/** Whether `signature` (the SSHSIG's inner signature blob) is `key`'s signature of `data`. Throws REASONS.touch. */
function keySigned(keyBlob, signature, data) {
	const key = new Reader(keyBlob);
	const keyType = key.string().toString();
	const sig = new Reader(signature);
	if (sig.string().toString() !== keyType) return false;
	if (keyType === "ssh-ed25519") {
		const publicKey = ed25519Key(key.string());
		const raw = sig.string();
		if (!sig.done() || raw.length !== 64) return false;
		return verify(null, data, publicKey, raw);
	}
	if (keyType === "sk-ssh-ed25519@openssh.com") {
		const publicKey = ed25519Key(key.string());
		const application = key.string();
		const raw = sig.string();
		const flags = sig.u8();
		const counter = sig.raw(4);
		if (!sig.done() || raw.length !== 64) return false;
		const signed = Buffer.concat([sha256(application), Buffer.from([flags]), counter, sha256(data)]);
		if (!verify(null, signed, publicKey, raw)) return false;
		if ((flags & USER_PRESENT) === 0) throw new Error(REASONS.touch);
		return true;
	}
	if (keyType === "sk-ecdsa-sha2-nistp256@openssh.com") {
		if (key.string().toString() !== "nistp256") return false;
		const publicKey = p256Key(key.string());
		const application = key.string();
		const inner = new Reader(sig.string());
		const r = fixedWidth(inner.string());
		const s = fixedWidth(inner.string());
		const flags = sig.u8();
		const counter = sig.raw(4);
		if (!inner.done() || !sig.done()) return false;
		const signed = Buffer.concat([sha256(application), Buffer.from([flags]), counter, sha256(data)]);
		if (!verify("sha256", signed, { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.concat([r, s]))) {
			return false;
		}
		if ((flags & USER_PRESENT) === 0) throw new Error(REASONS.touch);
		return true;
	}
	return false;
}

/**
 * One armored signature of `message`: { ok: true, principal } when a pinned key made it for `namespace`, otherwise
 * { ok: false, reason } with one of REASONS.
 */
export function verifySshSignature(message, armored, signers, namespace) {
	let parsed;
	try {
		parsed = parseSshSignature(armored);
	} catch {
		return { ok: false, reason: REASONS.unreadable };
	}
	const signer = signers.find((candidate) => candidate.blob.equals(parsed.publicKey));
	if (!signer) return { ok: false, reason: REASONS.unknownKey };
	if (parsed.namespace !== namespace || (signer.namespaces && !signer.namespaces.includes(namespace))) {
		return { ok: false, reason: REASONS.namespace };
	}
	if (parsed.hashAlgorithm !== "sha256" && parsed.hashAlgorithm !== "sha512") {
		return { ok: false, reason: REASONS.unreadable };
	}
	const digest = createHash(parsed.hashAlgorithm).update(message).digest();
	const signedData = Buffer.concat([
		MAGIC,
		sshString(parsed.namespace),
		sshString(parsed.reserved),
		sshString(parsed.hashAlgorithm),
		sshString(digest),
	]);
	try {
		return keySigned(signer.blob, parsed.signature, signedData)
			? { ok: true, principal: signer.principal }
			: { ok: false, reason: REASONS.mismatch };
	} catch (error) {
		return { ok: false, reason: error instanceof Error && error.message === REASONS.touch ? REASONS.touch : REASONS.mismatch };
	}
}

/**
 * Every signature in a signature file, counted by person: { verified: true, principals } when at least `required`
 * different principals signed `message`, otherwise { verified: false, principals, reason }. A signature that does not
 * verify is set aside; it counts against the release only when the rest are too few.
 */
export function verifyReleaseSignatures({ message, bundle, allowedSigners, namespace, required }) {
	const signers = typeof allowedSigners === "string" ? parseAllowedSigners(allowedSigners) : allowedSigners;
	let blocks;
	try {
		blocks = splitSignatureBundle(bundle);
	} catch {
		return { verified: false, principals: [], reason: REASONS.unreadable };
	}
	const principals = [];
	const reasons = [];
	for (const block of blocks) {
		const result = verifySshSignature(message, block, signers, namespace);
		if (result.ok) {
			if (!principals.includes(result.principal)) principals.push(result.principal);
		} else reasons.push(result.reason);
	}
	if (principals.length >= required) return { verified: true, principals };
	const order = [REASONS.mismatch, REASONS.touch, REASONS.namespace, REASONS.unknownKey, REASONS.unreadable];
	const worst = order.find((reason) => reasons.includes(reason));
	const reason =
		worst ??
		`it is signed by ${principals.length} of the ${required} people who must sign (${principals.join(", ") || "nobody"})`;
	return { verified: false, principals, reason };
}

function isMain() {
	try {
		return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMain()) {
	const [file, signatureFile, signersFile, namespace, required] = process.argv.slice(2);
	if (!file || !signatureFile || !signersFile || !namespace || !/^[1-9][0-9]*$/.test(required ?? "")) {
		console.log("failed usage: <file> <signature file> <allowed signers file> <namespace> <required>");
		process.exit(2);
	}
	let result;
	try {
		result = verifyReleaseSignatures({
			message: readFileSync(file),
			bundle: readFileSync(signatureFile, "utf8"),
			allowedSigners: readFileSync(signersFile, "utf8"),
			namespace,
			required: Number(required),
		});
	} catch {
		result = { verified: false, reason: REASONS.unreadable };
	}
	console.log(result.verified ? `verified ${result.principals.join(",")}` : `failed ${result.reason}`);
	process.exit(result.verified ? 0 : 1);
}
