/**
 * Throwaway release keys for the signature tests (D-78). Never a hardware key:
 * - software ed25519 keys made by the machine's own `ssh-keygen` in a temp folder, which also signs with them, so
 *   the tests check exactly what `ssh-keygen -Y sign` writes;
 * - hardware-key signatures (sk-ssh-ed25519, sk-ecdsa-sha2-nistp256) built here in the format a FIDO key returns,
 *   from a key pair made in memory, since no test can touch a real key.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const NAMESPACE = "release@relayevals.com";
export const WITHDRAWN_NAMESPACE = "withdrawn@relayevals.com";

export const hasSshKeygen = (() => {
	const probe = spawnSync("ssh-keygen", ["-Y", "sign"], { encoding: "utf-8" });
	return !probe.error && /-Y|usage|namespace/i.test(`${probe.stdout}${probe.stderr}`);
})();

export interface TestKey {
	principal: string;
	/** "<type> <base64>", as a .pub file and scripts/release-trust.json hold it. */
	key: string;
	/** An armored signature of `message` by this key. */
	sign(message: Buffer, options?: { namespace?: string; touched?: boolean }): string;
	/** The private key file, for keys ssh-keygen made. */
	keyFile?: string;
}

function sshString(value: Buffer | string): Buffer {
	const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(bytes.length);
	return Buffer.concat([length, bytes]);
}

const digest = (algorithm: string, bytes: Buffer | string) => createHash(algorithm).update(bytes).digest();

function armor(blob: Buffer): string {
	const lines = blob.toString("base64").match(/.{1,70}/g) ?? [];
	return `-----BEGIN SSH SIGNATURE-----\n${lines.join("\n")}\n-----END SSH SIGNATURE-----\n`;
}

function mpint(bytes: Buffer): Buffer {
	let value = bytes;
	while (value.length > 1 && value[0] === 0 && (value[1] & 0x80) === 0) value = value.subarray(1);
	if (value[0] & 0x80) value = Buffer.concat([Buffer.from([0]), value]);
	return sshString(value);
}

/** An SSHSIG over `message` by a key whose blob is `keyBlob` and whose raw signature of the signed data is `signBlob`. */
function sshsig(keyBlob: Buffer, message: Buffer, namespace: string, signBlob: (toSign: Buffer) => Buffer): string {
	const toSign = Buffer.concat([
		Buffer.from("SSHSIG"),
		sshString(namespace),
		sshString(""),
		sshString("sha512"),
		sshString(digest("sha512", message)),
	]);
	const version = Buffer.alloc(4);
	version.writeUInt32BE(1);
	return armor(
		Buffer.concat([
			Buffer.from("SSHSIG"),
			version,
			sshString(keyBlob),
			sshString(namespace),
			sshString(""),
			sshString("sha512"),
			sshString(signBlob(toSign)),
		]),
	);
}

/** A hardware key's signature, as the key returns it: over SHA-256(application), the flags, a counter and SHA-256(data). */
function skSigned(application: string, flags: number, data: Buffer, signWith: (bytes: Buffer) => Buffer) {
	const counter = Buffer.alloc(4);
	counter.writeUInt32BE(42);
	const signed = Buffer.concat([digest("sha256", application), Buffer.from([flags]), counter, digest("sha256", data)]);
	return { raw: signWith(signed), flags: Buffer.from([flags]), counter };
}

export function hardwareEd25519Key(principal: string): TestKey {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
	const type = "sk-ssh-ed25519@openssh.com";
	const blob = Buffer.concat([sshString(type), sshString(raw), sshString("ssh:")]);
	return {
		principal,
		key: `${type} ${blob.toString("base64")}`,
		sign: (message, { namespace = NAMESPACE, touched = true } = {}) =>
			sshsig(blob, message, namespace, (toSign) => {
				const sk = skSigned("ssh:", touched ? 0x01 : 0x00, toSign, (bytes) => sign(null, bytes, privateKey));
				return Buffer.concat([sshString(type), sshString(sk.raw), sk.flags, sk.counter]);
			}),
	};
}

export function hardwareEcdsaKey(principal: string): TestKey {
	const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const jwk = publicKey.export({ format: "jwk" });
	const point = Buffer.concat([
		Buffer.from([4]),
		Buffer.from(jwk.x ?? "", "base64url"),
		Buffer.from(jwk.y ?? "", "base64url"),
	]);
	const type = "sk-ecdsa-sha2-nistp256@openssh.com";
	const blob = Buffer.concat([sshString(type), sshString("nistp256"), sshString(point), sshString("ssh:")]);
	const signP256 = (bytes: Buffer, key: KeyObject) => sign("sha256", bytes, { key, dsaEncoding: "ieee-p1363" });
	return {
		principal,
		key: `${type} ${blob.toString("base64")}`,
		sign: (message, { namespace = NAMESPACE, touched = true } = {}) =>
			sshsig(blob, message, namespace, (toSign) => {
				const sk = skSigned("ssh:", touched ? 0x01 : 0x00, toSign, (bytes) => signP256(bytes, privateKey));
				const inner = Buffer.concat([mpint(sk.raw.subarray(0, 32)), mpint(sk.raw.subarray(32))]);
				return Buffer.concat([sshString(type), sshString(inner), sk.flags, sk.counter]);
			}),
	};
}

/** A software ed25519 key made by ssh-keygen in `dir`, which signs with `ssh-keygen -Y sign`. */
export function softwareKey(dir: string, name: string, principal: string): TestKey {
	const keyFile = join(dir, name);
	execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", principal, "-f", keyFile]);
	const [type, base64] = readFileSync(`${keyFile}.pub`, "utf-8").trim().split(/\s+/);
	return {
		principal,
		keyFile,
		key: `${type} ${base64}`,
		sign: (message, { namespace = NAMESPACE } = {}) => {
			const file = join(dir, `${name}-message-${createHash("sha256").update(message).digest("hex").slice(0, 12)}`);
			writeFileSync(file, message);
			execFileSync("ssh-keygen", ["-Y", "sign", "-f", keyFile, "-n", namespace, file], { stdio: "ignore" });
			const signature = readFileSync(`${file}.sig`, "utf-8");
			execFileSync("rm", ["-f", file, `${file}.sig`]);
			return signature;
		},
	};
}

export function allowedSigners(keys: readonly TestKey[], namespace = NAMESPACE): string {
	return keys.map((key) => `${key.principal} namespaces="${namespace}" ${key.key}`).join("\n");
}

export function trustFor(
	keys: readonly TestKey[],
	required: number,
	requireSignatureByDefault = false,
	checkWithdrawnByDefault = false,
) {
	return {
		namespace: NAMESPACE,
		withdrawnNamespace: WITHDRAWN_NAMESPACE,
		required,
		requireSignatureByDefault,
		checkWithdrawnByDefault,
		allowedSigners: keys.map((key) => `${key.principal} namespaces="${NAMESPACE},${WITHDRAWN_NAMESPACE}" ${key.key}`),
	};
}
