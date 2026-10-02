/**
 * The connections seal (Connections §1): the shared test vector, generated with WebCrypto as the browser seals and
 * pinned in both repositories, opens here with node:crypto; a blob opens only for the action and target it was sealed
 * for; the key is minted once, 0600, and signed by the producer key.
 */

import {
	createCipheriv,
	createPrivateKey,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	hkdfSync,
	type KeyObject,
	randomBytes,
	verify,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type ConnectionsKey,
	connectionsKeyClaim,
	connectionsKeyPath,
	KEY_CLAIM_PREFIX,
	loadConnectionsKey,
	loadOrCreateConnectionsKey,
	openSealed,
	readSealedSecret,
	SEAL_INFO,
	SEAL_REFUSAL,
	SealError,
	type SealedSecret,
	sealAad,
} from "../src/core/connections/seal.js";
import { loadOrCreateProducerIdentity, producerKeyPath } from "../src/core/relay-account/identity.js";

/** Pinned on 3 Oct 2026 from `scratchpad/seal-vector.mjs`; relayevals.com pins the same object. */
const VECTOR = {
	machinePrivatePkcs8Hex:
		"302e020100300506032b656e042204200707070707070707070707070707070707070707070707070707070707070707",
	machinePublicKey: "E75P6uryBMf9M1j8nAByGIHRdCeBKCJ-xnTzf3_pe20",
	action: "connection.key.set",
	target: "openai",
	plaintext: "sk-test-not-a-real-key-0123456789",
	sealed: {
		v: 1,
		epk: "V9tLNZ8jrl4Ubk4lEgVnBHIlBjSMFQwUdT0Mkz0E1CE",
		nonce: "AwMDAwMDAwMDAwMD",
		ct: "uC74wdxeQORtVcDr5_nIw805k1vIexXJJO4D9PoJrWHvLKLt4nvIj0NczkfJAGdr1g",
	},
} as const;

function vectorKey(): ConnectionsKey {
	const privateKey = createPrivateKey({
		key: Buffer.from(VECTOR.machinePrivatePkcs8Hex, "hex"),
		format: "der",
		type: "pkcs8",
	});
	const x = createPublicKey(privateKey).export({ format: "jwk" }).x as string;
	return { privateKey, publicKey: x };
}

/** What the browser does (§1), in node:crypto, so tests can seal to any key. */
function seal(publicKey: string, action: string, target: string, secret: string): SealedSecret {
	const { privateKey: ephemeral } = generateKeyPairSync("x25519");
	const epk = Buffer.from(createPublicKey(ephemeral).export({ format: "jwk" }).x as string, "base64url");
	const machine = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: publicKey }, format: "jwk" });
	const shared = diffieHellman({ privateKey: ephemeral, publicKey: machine });
	const key = Buffer.from(
		hkdfSync("sha256", shared, Buffer.concat([epk, Buffer.from(publicKey, "base64url")]), SEAL_INFO, 32),
	);
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(sealAad(action, target));
	const ct = Buffer.concat([cipher.update(secret, "utf8"), cipher.final(), cipher.getAuthTag()]);
	return { v: 1, epk: epk.toString("base64url"), nonce: nonce.toString("base64url"), ct: ct.toString("base64url") };
}

const roots: string[] = [];
function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), "relay-seal-"));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the connections seal", () => {
	it("opens the pinned WebCrypto test vector", () => {
		const key = vectorKey();
		expect(key.publicKey).toBe(VECTOR.machinePublicKey);
		const sealed = readSealedSecret(VECTOR.sealed);
		expect(sealed).toEqual(VECTOR.sealed);
		expect(openSealed(key, sealed as SealedSecret, VECTOR.action, VECTOR.target)).toBe(VECTOR.plaintext);
	});

	it("refuses in words the web shows as they are, without the word sealed", () => {
		expect(SEAL_REFUSAL).toBe(
			"That secret was encrypted for a different key on this Mac. Reload the page and send it again.",
		);
		expect(SEAL_REFUSAL).not.toMatch(/seal/iu);
	});

	it("refuses the vector for another action or target, or changed by one bit", () => {
		const key = vectorKey();
		const sealed = VECTOR.sealed as SealedSecret;
		expect(() => openSealed(key, sealed, "env.set", VECTOR.target)).toThrow(SealError);
		expect(() => openSealed(key, sealed, VECTOR.action, "anthropic")).toThrow(SEAL_REFUSAL);
		const ct = Buffer.from(sealed.ct, "base64url");
		ct[0] = (ct[0] ?? 0) ^ 1;
		expect(() => openSealed(key, { ...sealed, ct: ct.toString("base64url") }, VECTOR.action, VECTOR.target)).toThrow(
			SealError,
		);
		const other = loadOrCreateConnectionsKey(scratch());
		expect(() => openSealed(other, sealed, VECTOR.action, VECTOR.target)).toThrow(SEAL_REFUSAL);
	});

	it("reads only the sealed shape, and holds a ciphertext to 12 KB", () => {
		expect(readSealedSecret(undefined)).toBeUndefined();
		expect(readSealedSecret({ ...VECTOR.sealed, v: 2 })).toBeUndefined();
		expect(readSealedSecret({ ...VECTOR.sealed, extra: 1 })).toBeUndefined();
		expect(readSealedSecret({ ...VECTOR.sealed, epk: "short" })).toBeUndefined();
		expect(readSealedSecret({ ...VECTOR.sealed, nonce: "AwMDAwMD" })).toBeUndefined();
		expect(readSealedSecret({ ...VECTOR.sealed, ct: "not base64url!" })).toBeUndefined();
		expect(readSealedSecret({ ...VECTOR.sealed, ct: Buffer.alloc(16).toString("base64url") })).toBeUndefined();
		const big = Buffer.alloc(12 * 1024 + 1).toString("base64url");
		expect(readSealedSecret({ ...VECTOR.sealed, ct: big })).toBeUndefined();
		const largest = Buffer.alloc(12 * 1024).toString("base64url");
		expect(readSealedSecret({ ...VECTOR.sealed, ct: largest })).toBeDefined();
	});

	it("mints the key once, private and 0600, and opens what was sealed to it", () => {
		const agentDir = scratch();
		expect(loadConnectionsKey(agentDir)).toBeUndefined();
		const key = loadOrCreateConnectionsKey(agentDir);
		const path = connectionsKeyPath(agentDir);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readFileSync(path, "utf8")).toContain("BEGIN PRIVATE KEY");
		expect(loadOrCreateConnectionsKey(agentDir).publicKey).toBe(key.publicKey);
		expect(Buffer.from(key.publicKey, "base64url")).toHaveLength(32);
		const sealed = seal(key.publicKey, "env.set", "octo/app:DATABASE_URL", "postgres://u:p@db/x");
		expect(openSealed(key, sealed, "env.set", "octo/app:DATABASE_URL")).toBe("postgres://u:p@db/x");
		expect(() => openSealed(key, sealed, "env.set", "global:DATABASE_URL")).toThrow(SealError);
	});

	it("replaces a damaged key file rather than failing", () => {
		const agentDir = scratch();
		const first = loadOrCreateConnectionsKey(agentDir);
		writeFileSync(connectionsKeyPath(agentDir), "not a key");
		expect(loadConnectionsKey(agentDir)).toBeUndefined();
		expect(loadOrCreateConnectionsKey(agentDir).publicKey).not.toBe(first.publicKey);
	});

	it("signs the public key with the producer key, and offers none without one", () => {
		const agentDir = scratch();
		expect(connectionsKeyClaim(agentDir)).toBeUndefined();
		const producer = loadOrCreateProducerIdentity(producerKeyPath(agentDir));
		const claim = connectionsKeyClaim(agentDir);
		expect(claim?.producerId).toBe(producer.producerId);
		const message = Buffer.from(`${KEY_CLAIM_PREFIX}${claim?.publicKey}`, "utf8");
		const publicKey: KeyObject = createPublicKey(producer.publicKeyPem);
		expect(verify(null, message, publicKey, Buffer.from(claim?.signature ?? "", "base64url"))).toBe(true);
		expect(claim?.signature).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(claim?.publicKey).toBe(loadConnectionsKey(agentDir)?.publicKey);
	});
});
