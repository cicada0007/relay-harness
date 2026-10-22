#!/usr/bin/env node
/**
 * Sign a release file with your hardware key, or check its signatures (D-78). docs/signing-releases.md says when.
 *
 *   node scripts/sign-release.mjs sign <file> --key ~/.ssh/id_ed25519_sk   # touch the key; adds to <file>.sig
 *   node scripts/sign-release.mjs add <file> <their file.sig>              # a co-founder's signature, checked first
 *   node scripts/sign-release.mjs verify <file>                            # who signed <file>.sig, and is it enough
 *
 * Keys and the number of people who must sign come from scripts/release-trust.json; --trust <file> reads another.
 * A file named withdrawn.json is the switch-off list, and is signed for that (D-80); anything else as a release.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { splitSignatureBundle, verifySshSignature, parseAllowedSigners } from "./lib/release-signature.mjs";
import {
	appendSignatures,
	checkSignatureFile,
	describeSigners,
	namespaceFor,
	readTrust,
	signWithKey,
	TRUST_FILE,
} from "./lib/release-signing.mjs";
import { allowedSignersLines } from "./lib/release-trust.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const option = (name) => {
	const at = argv.indexOf(name);
	if (at === -1) return undefined;
	const value = argv[at + 1];
	argv.splice(at, 2);
	return value;
};
const trustPath = option("--trust") ?? path.join(root, TRUST_FILE);
const key = option("--key");
const [command, file, other] = argv;

function fail(message) {
	console.error(`error: ${message}`);
	process.exit(1);
}

if (!["sign", "add", "verify"].includes(command) || !file || (command === "add" && !other)) {
	console.log("Usage: node scripts/sign-release.mjs sign <file> --key <key> | add <file> <signature> | verify <file>");
	process.exit(command === "--help" || command === "-h" ? 0 : 2);
}

let trust;
try {
	trust = readTrust(trustPath, { allowSoftwareKeys: process.env.RELAY_ALLOW_SOFTWARE_RELEASE_KEYS === "1" });
} catch (error) {
	fail(`${trustPath}: ${error instanceof Error ? error.message : String(error)}`);
}
if (trust.signers.length === 0) fail(`no release key is pinned in ${trustPath} yet. Pin yours first (docs/signing-releases.md).`);

const namespace = namespaceFor(file, trust);
if (command === "sign") {
	if (!key) fail("sign needs --key <your key file>, e.g. --key ~/.ssh/id_ed25519_sk");
	console.log(`Signing ${file} for ${namespace}. Touch your key when it blinks.`);
	try {
		appendSignatures(file, signWithKey({ keyFile: key, namespace, file }));
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error));
	}
} else if (command === "add") {
	const incoming = readFileSync(other, "utf8");
	const signers = parseAllowedSigners(allowedSignersLines(trust).join("\n"));
	const message = readFileSync(file);
	let blocks;
	try {
		blocks = splitSignatureBundle(incoming);
	} catch {
		fail(`${other} is not an SSH signature file`);
	}
	for (const block of blocks) {
		const result = verifySshSignature(message, block, signers, namespace);
		if (!result.ok) fail(`a signature in ${other} does not count: ${result.reason}. Nothing was added.`);
	}
	const added = appendSignatures(file, incoming);
	console.log(`Added ${added} signature${added === 1 ? "" : "s"} to ${file}.sig.`);
}

const result = checkSignatureFile(file, trust, namespace);
console.log(
	result.verified
		? `${file}: signed by ${result.principals.join(", ")}. Enough: ${describeSigners(trust)} must sign.`
		: `${file}: not enough yet: ${result.reason}. ${describeSigners(trust)} must sign.`,
);
process.exit(result.verified || command !== "verify" ? 0 : 1);
