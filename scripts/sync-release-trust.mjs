#!/usr/bin/env node
/**
 * Writes Relay's release keys (scripts/release-trust.json) and the signature checker (scripts/lib/release-signature.mjs)
 * into install.sh and packages/coding-agent/src/utils/release-trust.generated.ts (D-78).
 *
 *   node scripts/sync-release-trust.mjs           # write them
 *   node scripts/sync-release-trust.mjs --check   # fail if they differ (npm run check runs this)
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	INSTALLER_FILE,
	syncInstaller,
	TRUST_FILE,
	TRUST_MODULE_FILE,
	trustModule,
	VERIFIER_FILE,
	validateTrust,
} from "./lib/release-trust.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const read = (file) => readFileSync(join(root, file), "utf8");

let trust;
try {
	trust = validateTrust(JSON.parse(read(TRUST_FILE)));
} catch (error) {
	console.error(`${TRUST_FILE}: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}

const outputs = [
	[INSTALLER_FILE, syncInstaller(read(INSTALLER_FILE), trust, read(VERIFIER_FILE))],
	[TRUST_MODULE_FILE, trustModule(trust)],
];

const stale = [];
for (const [file, wanted] of outputs) {
	let current;
	try {
		current = read(file);
	} catch {
		current = undefined;
	}
	if (current === wanted) continue;
	if (check) stale.push(file);
	else writeFileSync(join(root, file), wanted);
}

if (check && stale.length > 0) {
	console.error(`Release trust is out of date in ${stale.join(" and ")}. Run: node scripts/sync-release-trust.mjs`);
	process.exit(1);
}
console.log(check ? "Release trust is in sync." : "Release trust written.");
