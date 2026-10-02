/**
 * THE CONNECTIONS KEY, AND OPENING WHAT WAS SEALED TO IT (founder decision of 3 Oct 2026, Connections §1).
 *
 * A key, an environment variable's value or an MCP token typed on relayevals.com is sealed in the browser to this
 * machine's X25519 public key, so relayevals.com stores and relays ciphertext only. Only this machine's private key
 * opens it. The private key never leaves `<agentDir>/relay-account/connections-key.pem` (PKCS8 PEM, 0600, written
 * atomically, minted the first time it is needed).
 *
 * The public key goes in the `connections` snapshot block with an Ed25519 signature by the machine's producer key (the
 * one the device sign-in registered), over `"relay.connections.key/1\n" + publicKey`. relayevals.com checks it against
 * the key it registered for this producer, and the browser checks it again before sealing, so a stolen sign-in token
 * alone cannot swap in another key.
 *
 * Sealing (browser, WebCrypto), and what `openSealed` undoes:
 *   eph    = fresh X25519 keypair
 *   shared = X25519(eph.private, machinePublicRaw)
 *   key    = HKDF-SHA256(shared, salt = ephPublicRaw ‖ machinePublicRaw, info = "relay.connections.seal/1", 32 bytes)
 *   ct     = AES-256-GCM(key, nonce, secret, aad = "relay.connections.seal/1\n" + action + "\n" + target) ‖ tag
 *
 * `target` names what the secret is for (a provider, `<scope>:<NAME>`, an MCP server), so a blob sealed for one cannot
 * be replayed onto another. The plaintext is returned to the caller and to nothing else: never logged, audited, acked or
 * written anywhere but its store.
 */

import {
	createDecipheriv,
	createPrivateKey,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	hkdfSync,
	type KeyObject,
	sign,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomicSync } from "../../utils/atomic-write.js";
import { loadProducerIdentity, producerKeyPath } from "../relay-account/identity.js";

export const SEAL_INFO = "relay.connections.seal/1";
export const KEY_CLAIM_PREFIX = "relay.connections.key/1\n";

/** The most ciphertext (with its 16-byte tag) a sealed secret may carry: 12 KB, as relayevals.com bounds it. */
export const MAX_SEALED_BYTES = 12 * 1024;

/** Said when a sealed secret does not open: sealed to a key this machine no longer holds, or changed on the way. */
export const SEAL_REFUSAL =
	"That secret was encrypted for a different key on this Mac. Reload the page and send it again.";

const PUBLIC_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const B64URL = /^[A-Za-z0-9_-]+$/u;

export interface SealedSecret {
	v: 1;
	epk: string;
	nonce: string;
	ct: string;
}

/** What the `connections` block says about the key: its public half, signed by the producer key. */
export interface ConnectionsKeyClaim {
	publicKey: string;
	signature: string;
	producerId: string;
}

export interface ConnectionsKey {
	privateKey: KeyObject;
	/** The raw 32-byte public key, base64url. */
	publicKey: string;
}

export class SealError extends Error {
	constructor() {
		super(SEAL_REFUSAL);
		this.name = "SealError";
	}
}

export function connectionsKeyPath(agentDir: string): string {
	return join(agentDir, "relay-account", "connections-key.pem");
}

function publicRaw(privateKey: KeyObject): Buffer {
	const jwk = createPublicKey(privateKey).export({ format: "jwk" });
	if (typeof jwk.x !== "string") throw new Error("The connections key has no public half.");
	return Buffer.from(jwk.x, "base64url");
}

/** The machine's connections key, or undefined when none was minted (or the file is not one). */
export function loadConnectionsKey(agentDir: string): ConnectionsKey | undefined {
	const path = connectionsKeyPath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const privateKey = createPrivateKey(readFileSync(path, "utf8"));
		if (privateKey.asymmetricKeyType !== "x25519") return undefined;
		return { privateKey, publicKey: publicRaw(privateKey).toString("base64url") };
	} catch {
		return undefined;
	}
}

/**
 * The machine's connections key, minted on first need. A damaged file is replaced: what was sealed to it can no longer
 * be opened either way, and the page that sealed it is told to send it again.
 */
export function loadOrCreateConnectionsKey(agentDir: string): ConnectionsKey {
	const existing = loadConnectionsKey(agentDir);
	if (existing) return existing;
	const { privateKey } = generateKeyPairSync("x25519");
	const path = connectionsKeyPath(agentDir);
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	writeFileAtomicSync(path, privateKey.export({ type: "pkcs8", format: "pem" }).toString(), 0o600);
	return { privateKey, publicKey: publicRaw(privateKey).toString("base64url") };
}

/**
 * The public key with the producer key's signature over it, for the snapshot. Undefined when this machine has no
 * producer key (it never signed in to Relay), since an unsigned key is one relayevals.com must not seal to.
 */
export function connectionsKeyClaim(agentDir: string): ConnectionsKeyClaim | undefined {
	const producer = loadProducerIdentity(producerKeyPath(agentDir));
	if (!producer) return undefined;
	const key = loadOrCreateConnectionsKey(agentDir);
	const signature = sign(null, Buffer.from(`${KEY_CLAIM_PREFIX}${key.publicKey}`, "utf8"), producer.privateKey);
	return { publicKey: key.publicKey, signature: signature.toString("base64url"), producerId: producer.producerId };
}

function decoded(value: string, bytes?: number): Buffer | undefined {
	if (!B64URL.test(value)) return undefined;
	const buffer = Buffer.from(value, "base64url");
	if (buffer.toString("base64url") !== value) return undefined;
	return bytes === undefined || buffer.length === bytes ? buffer : undefined;
}

/** A sealed secret as a command carries it, or undefined when it is not the shape §1 names. Opens nothing. */
export function readSealedSecret(value: unknown): SealedSecret | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const { v, epk, nonce, ct } = record;
	if (Object.keys(record).some((key) => !["v", "epk", "nonce", "ct"].includes(key))) return undefined;
	if (v !== 1 || typeof epk !== "string" || typeof nonce !== "string" || typeof ct !== "string") return undefined;
	if (!decoded(epk, PUBLIC_KEY_BYTES) || !decoded(nonce, NONCE_BYTES)) return undefined;
	if (ct.length > Math.ceil((MAX_SEALED_BYTES * 4) / 3)) return undefined;
	const body = decoded(ct);
	if (!body || body.length <= TAG_BYTES || body.length > MAX_SEALED_BYTES) return undefined;
	return { v: 1, epk, nonce, ct };
}

/** The additional data a seal binds: what the secret is for, so it opens only for that. */
export function sealAad(action: string, target: string): Buffer {
	return Buffer.from(`${SEAL_INFO}\n${action}\n${target}`, "utf8");
}

/**
 * Opens a sealed secret with this machine's private key, for `action` and `target` only. Throws `SealError` (whose
 * message is the plain refusal) when it does not open, and says nothing else about why.
 */
export function openSealed(key: ConnectionsKey, sealed: SealedSecret, action: string, target: string): string {
	try {
		const epk = decoded(sealed.epk, PUBLIC_KEY_BYTES);
		const nonce = decoded(sealed.nonce, NONCE_BYTES);
		const body = decoded(sealed.ct);
		if (!epk || !nonce || !body || body.length <= TAG_BYTES) throw new SealError();
		const ephemeral = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: sealed.epk }, format: "jwk" });
		const shared = diffieHellman({ privateKey: key.privateKey, publicKey: ephemeral });
		const salt = Buffer.concat([epk, Buffer.from(key.publicKey, "base64url")]);
		const aesKey = Buffer.from(hkdfSync("sha256", shared, salt, SEAL_INFO, 32));
		const decipher = createDecipheriv("aes-256-gcm", aesKey, nonce);
		decipher.setAAD(sealAad(action, target));
		decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
		return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]).toString(
			"utf8",
		);
	} catch {
		throw new SealError();
	}
}
