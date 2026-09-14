/**
 * The keypair that identifies this machine to Relay.
 *
 * The device endpoint has no keyless variant: a login is a signed claim, so the
 * agent needs a producer key of its own. It is minted on first sign-in rather than
 * at startup — a machine that never signs in never generates one, and never writes
 * a private key to disk.
 *
 * Not stored in auth.json. That file is Record<string, ApiKeyCredential |
 * OAuthCredential>, a PEM is neither shape, and a value stored there as an api_key
 * flows through resolveConfigValue, which executes a leading "!" as a shell command.
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "../../config.js";

export interface ProducerIdentity {
	/** "producer:" followed by 64 lowercase hex — the shape the server validates. */
	producerId: string;
	publicKeyPem: string;
	privateKey: KeyObject;
}

export function producerKeyPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "relay-account", "producer.pem");
}

function producerIdFor(publicKey: KeyObject): string {
	const der = publicKey.export({ type: "spki", format: "der" });
	return `producer:${createHash("sha256").update(der).digest("hex")}`;
}

function identityFromPrivateKey(privateKey: KeyObject): ProducerIdentity {
	const publicKey = createPublicKey(privateKey);
	return {
		producerId: producerIdFor(publicKey),
		publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
		privateKey,
	};
}

/** Read the machine's key, or null when it has never signed in. */
export function loadProducerIdentity(path: string = producerKeyPath()): ProducerIdentity | undefined {
	if (!existsSync(path)) return undefined;
	try {
		return identityFromPrivateKey(createPrivateKey(readFileSync(path, "utf8")));
	} catch {
		// A corrupt key is not a reason to refuse a login: mint a new one.
		return undefined;
	}
}

/**
 * Read the key, or mint one.
 *
 * The explicit chmod after each write is not belt-and-braces: mkdirSync and
 * writeFileSync both honour the umask, so the mode argument alone does not
 * guarantee 0700/0600.
 */
export function loadOrCreateProducerIdentity(path: string = producerKeyPath()): ProducerIdentity {
	const existing = loadProducerIdentity(path);
	if (existing) return existing;

	const { privateKey } = generateKeyPairSync("ed25519");
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	writeFileSync(path, privateKey.export({ type: "pkcs8", format: "pem" }).toString(), { mode: 0o600 });
	chmodSync(path, 0o600);
	return identityFromPrivateKey(privateKey);
}

/** Ed25519 signs the message itself — no digest, which is what `null` selects. */
export function signClaim(identity: ProducerIdentity, message: string): string {
	return sign(null, Buffer.from(message, "utf8"), identity.privateKey).toString("base64");
}
