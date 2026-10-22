/**
 * Release signatures (D-78): the OpenSSH signatures (`ssh-keygen -Y sign`, PROTOCOL.sshsig) of Relay's release keys
 * over a release's SHA256SUMS, checked in Node with nothing installed. The installer runs the same rules from
 * `scripts/lib/release-signature.mjs`; the tests hold both to the same signatures.
 *
 * A signature file may hold several signatures, one after another. Each is checked against the pinned allowed signers
 * (`release-trust.generated.ts`), and the file passes when enough different people signed it. Keys: ssh-ed25519, and
 * the hardware-key types sk-ssh-ed25519@openssh.com and sk-ecdsa-sha2-nistp256@openssh.com, whose signatures must say
 * the key was touched.
 */

import { createHash, createPublicKey, type KeyObject, verify } from "crypto";
import { RELEASE_TRUST } from "./release-trust.generated.js";

const MAGIC = Buffer.from("SSHSIG");
const BEGIN = "-----BEGIN SSH SIGNATURE-----";
const END = "-----END SSH SIGNATURE-----";
const MAX_BUNDLE_BYTES = 64 * 1024;
const MAX_SIGNATURES = 16;
const USER_PRESENT = 0x01;
const KEY_TYPES = new Set(["ssh-ed25519", "sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com"]);

export const SIGNATURE_REASONS = {
	unreadable: "the signature file is not a list of SSH signatures",
	unknownKey: "it is signed by a key that is not one of Relay's release keys",
	mismatch: "the signature does not match the file",
	namespace: "it is signed for something other than a Relay release",
	touch: "the hardware key that signed it was not touched",
} as const;

export const VERIFIED_LINE = "✓ Verified: signed by Relay";

export interface AllowedSigner {
	principal: string;
	keyType: string;
	blob: Buffer;
	namespaces?: string[];
}

export interface ReleaseTrust {
	namespace: string;
	/** What the switch-off list is signed for (D-80), so a release signature never passes for a list. */
	withdrawnNamespace: string;
	required: number;
	requireSignatureByDefault: boolean;
	/** Whether Relay checks the switch-off list when RELAY_WITHDRAWN_CHECK does not say (D-80). */
	checkWithdrawnByDefault: boolean;
	allowedSigners: readonly string[];
}

export type SignaturesResult =
	| { verified: true; principals: string[] }
	| { verified: false; principals: string[]; reason: string };

class Reader {
	private at = 0;
	constructor(private readonly bytes: Buffer) {}
	u8(): number {
		if (this.at + 1 > this.bytes.length) throw new Error("short");
		return this.bytes[this.at++];
	}
	u32(): number {
		if (this.at + 4 > this.bytes.length) throw new Error("short");
		const value = this.bytes.readUInt32BE(this.at);
		this.at += 4;
		return value;
	}
	string(): Buffer {
		return this.raw(this.u32());
	}
	raw(length: number): Buffer {
		if (this.at + length > this.bytes.length) throw new Error("short");
		const value = this.bytes.subarray(this.at, this.at + length);
		this.at += length;
		return value;
	}
	done(): boolean {
		return this.at === this.bytes.length;
	}
}

function sshString(value: Buffer | string): Buffer {
	const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(bytes.length);
	return Buffer.concat([length, bytes]);
}

const sha256 = (bytes: Buffer): Buffer => createHash("sha256").update(bytes).digest();

/** The keys of an OpenSSH allowed_signers file. Certificate authorities and key types Relay does not use are left out. */
export function parseAllowedSigners(text: string): AllowedSigner[] {
	const signers: AllowedSigner[] = [];
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#")) continue;
		const tokens: string[] = line.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
		if (tokens.length < 3) continue;
		const principal = tokens[0].split(",")[0] ?? tokens[0];
		let index = 1;
		let namespaces: string[] | undefined;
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
		signers.push({ principal, keyType, blob, ...(namespaces ? { namespaces } : {}) });
	}
	return signers;
}

/** The armored signatures of a signature file, in order. Throws when the file holds anything else. */
export function splitSignatureBundle(text: string): string[] {
	if (Buffer.byteLength(text) > MAX_BUNDLE_BYTES) throw new Error(SIGNATURE_REASONS.unreadable);
	const blocks: string[] = [];
	let rest = text;
	for (;;) {
		rest = rest.replace(/^\s+/, "");
		if (rest === "") break;
		if (!rest.startsWith(BEGIN)) throw new Error(SIGNATURE_REASONS.unreadable);
		const end = rest.indexOf(END);
		if (end === -1) throw new Error(SIGNATURE_REASONS.unreadable);
		blocks.push(rest.slice(0, end + END.length));
		rest = rest.slice(end + END.length);
	}
	if (blocks.length === 0 || blocks.length > MAX_SIGNATURES) throw new Error(SIGNATURE_REASONS.unreadable);
	return blocks;
}

interface ParsedSignature {
	publicKey: Buffer;
	namespace: string;
	reserved: Buffer;
	hashAlgorithm: string;
	signature: Buffer;
}

function parseSshSignature(armored: string): ParsedSignature {
	const body = armored.slice(BEGIN.length, armored.length - END.length).replace(/\s+/g, "");
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) throw new Error(SIGNATURE_REASONS.unreadable);
	const reader = new Reader(Buffer.from(body, "base64"));
	try {
		if (!reader.raw(MAGIC.length).equals(MAGIC) || reader.u32() !== 1) throw new Error("magic");
		const publicKey = reader.string();
		const namespace = reader.string().toString();
		const reserved = reader.string();
		const hashAlgorithm = reader.string().toString();
		const signature = reader.string();
		if (!reader.done()) throw new Error("trailing");
		return { publicKey, namespace, reserved, hashAlgorithm, signature };
	} catch {
		throw new Error(SIGNATURE_REASONS.unreadable);
	}
}

function ed25519Key(raw: Buffer): KeyObject {
	if (raw.length !== 32) throw new Error("key");
	return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
}

function p256Key(point: Buffer): KeyObject {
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

function fixedWidth(mpint: Buffer): Buffer {
	let value = mpint;
	while (value.length > 0 && value[0] === 0) value = value.subarray(1);
	if (value.length > 32) throw new Error("mpint");
	return Buffer.concat([Buffer.alloc(32 - value.length), value]);
}

/** Whether `signature` (the SSHSIG's inner signature blob) is the key's signature of `data`. Throws `touch`. */
function keySigned(keyBlob: Buffer, signature: Buffer, data: Buffer): boolean {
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
		if ((flags & USER_PRESENT) === 0) throw new Error(SIGNATURE_REASONS.touch);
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
		if ((flags & USER_PRESENT) === 0) throw new Error(SIGNATURE_REASONS.touch);
		return true;
	}
	return false;
}

/** One armored signature of `message`: the principal whose pinned key made it for `namespace`, or why not. */
export function verifySshSignature(
	message: Buffer,
	armored: string,
	signers: readonly AllowedSigner[],
	namespace: string,
): { ok: true; principal: string } | { ok: false; reason: string } {
	let parsed: ParsedSignature;
	try {
		parsed = parseSshSignature(armored);
	} catch {
		return { ok: false, reason: SIGNATURE_REASONS.unreadable };
	}
	const signer = signers.find((candidate) => candidate.blob.equals(parsed.publicKey));
	if (!signer) return { ok: false, reason: SIGNATURE_REASONS.unknownKey };
	if (parsed.namespace !== namespace || (signer.namespaces && !signer.namespaces.includes(namespace))) {
		return { ok: false, reason: SIGNATURE_REASONS.namespace };
	}
	if (parsed.hashAlgorithm !== "sha256" && parsed.hashAlgorithm !== "sha512") {
		return { ok: false, reason: SIGNATURE_REASONS.unreadable };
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
			: { ok: false, reason: SIGNATURE_REASONS.mismatch };
	} catch (error) {
		const touch = error instanceof Error && error.message === SIGNATURE_REASONS.touch;
		return { ok: false, reason: touch ? SIGNATURE_REASONS.touch : SIGNATURE_REASONS.mismatch };
	}
}

/**
 * Every signature in a signature file, counted by person. Passes when at least `required` different principals signed
 * `message`. A signature that does not verify is set aside; it counts against the file only when the rest are too few.
 */
export function verifyReleaseSignatures(input: {
	message: Buffer;
	bundle: string;
	allowedSigners: string | readonly AllowedSigner[];
	namespace: string;
	required: number;
}): SignaturesResult {
	const signers =
		typeof input.allowedSigners === "string" ? parseAllowedSigners(input.allowedSigners) : input.allowedSigners;
	let blocks: string[];
	try {
		blocks = splitSignatureBundle(input.bundle);
	} catch {
		return { verified: false, principals: [], reason: SIGNATURE_REASONS.unreadable };
	}
	const principals: string[] = [];
	const reasons: string[] = [];
	for (const block of blocks) {
		const result = verifySshSignature(input.message, block, signers, input.namespace);
		if (result.ok) {
			if (!principals.includes(result.principal)) principals.push(result.principal);
		} else {
			reasons.push(result.reason);
		}
	}
	if (principals.length >= input.required) return { verified: true, principals };
	const order: string[] = [
		SIGNATURE_REASONS.mismatch,
		SIGNATURE_REASONS.touch,
		SIGNATURE_REASONS.namespace,
		SIGNATURE_REASONS.unknownKey,
		SIGNATURE_REASONS.unreadable,
	];
	const worst = order.find((reason) => reasons.includes(reason));
	const reason =
		worst ??
		`it is signed by ${principals.length} of the ${input.required} people who must sign (${principals.join(", ") || "nobody"})`;
	return { verified: false, principals, reason };
}

/** The pinned trust, as this build was released with it. */
export function releaseTrust(): ReleaseTrust {
	return RELEASE_TRUST;
}

/**
 * THE SWITCH: whether a release must be signed before Relay installs it. `RELAY_REQUIRE_SIGNATURE=1` requires it, `=0`
 * does not; unset, the pinned trust's `requireSignatureByDefault` decides, which is false until the founders flip it.
 */
export function signatureRequired(trust: ReleaseTrust = RELEASE_TRUST, env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env.RELAY_REQUIRE_SIGNATURE?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "required") return true;
	if (value === "0" || value === "false" || value === "no" || value === "warn") return false;
	return trust.requireSignatureByDefault;
}

/** What one release's signature check found, before the switch decides what to do about it. */
export type ReleaseSignatureCheck =
	/** No release key is pinned in this build, so there is nothing to check against. */
	| { status: "dormant" }
	| { status: "missing" }
	| { status: "verified"; principals: string[] }
	| { status: "failed"; reason: string };

export function checkReleaseSignature(
	message: Buffer,
	bundle: string | undefined,
	trust: ReleaseTrust = RELEASE_TRUST,
	namespace: string = trust.namespace,
): ReleaseSignatureCheck {
	if (trust.allowedSigners.length === 0) return { status: "dormant" };
	if (bundle === undefined) return { status: "missing" };
	const result = verifyReleaseSignatures({
		message,
		bundle,
		allowedSigners: trust.allowedSigners.join("\n"),
		namespace,
		required: trust.required,
	});
	return result.verified
		? { status: "verified", principals: result.principals }
		: { status: "failed", reason: result.reason };
}

/**
 * What a check means for an install of `version`: go ahead or not, and the one line to show, if any. Warn-only (the
 * default) installs whatever passed its SHA-256 checksum and says so when a pinned build finds no good signature;
 * required refuses. A build with no release keys pinned says nothing at all unless a signature is required.
 */
export function signatureDecision(
	check: ReleaseSignatureCheck,
	version: string,
	required: boolean,
): { proceed: boolean; line?: string; tone?: "verified" | "warning" | "error" } {
	switch (check.status) {
		case "verified":
			return { proceed: true, line: VERIFIED_LINE, tone: "verified" };
		case "dormant":
			return required
				? {
						proceed: false,
						tone: "error",
						line: `This Relay has no release keys to check Relay v${version}'s signature with, and a signature is required. Nothing was installed.`,
					}
				: { proceed: true };
		case "missing":
			return required
				? {
						proceed: false,
						tone: "error",
						line: `Relay v${version} has no release signature, and Relay requires one. Nothing was installed. To install it with only its SHA-256 checksum, run again with RELAY_REQUIRE_SIGNATURE=0.`,
					}
				: {
						proceed: true,
						tone: "warning",
						line: `Warning: Relay v${version} has no release signature. Installing it anyway: it passed its SHA-256 checksum.`,
					};
		case "failed":
			return required
				? {
						proceed: false,
						tone: "error",
						line: `Relay v${version}'s release signature did not verify: ${check.reason}. Nothing was installed. Please tell arnav@relayevals.com.`,
					}
				: {
						proceed: true,
						tone: "warning",
						line: `Warning: Relay v${version}'s release signature did not verify: ${check.reason}. Installing it anyway: it passed its SHA-256 checksum. RELAY_REQUIRE_SIGNATURE=1 refuses a download like this.`,
					};
	}
}
