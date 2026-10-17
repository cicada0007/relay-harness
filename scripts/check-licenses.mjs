#!/usr/bin/env node
/**
 * Every released package carries the repository's LICENSE, byte for byte. The MIT
 * licence requires its copyright notices in every copy of the software, and the
 * packer (scripts/pack-relay-release.mjs) ships each package's own LICENSE, so a
 * copy that drifts from the root, or goes missing, is caught here before a release.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = ["ai", "agent", "supervisor", "tui", "coding-agent"];
const license = readFileSync(path.join(root, "LICENSE"), "utf8");

const problems = [];
for (const name of PACKAGES) {
	const file = path.join(root, "packages", name, "LICENSE");
	if (!existsSync(file)) problems.push(`packages/${name}/LICENSE is missing`);
	else if (readFileSync(file, "utf8") !== license) problems.push(`packages/${name}/LICENSE differs from LICENSE`);
}
if (problems.length > 0) {
	for (const problem of problems) console.error(problem);
	console.error("Copy the root LICENSE into each package: cp LICENSE packages/<name>/LICENSE");
	process.exit(1);
}
console.log(`License check passed (LICENSE and ${PACKAGES.length} package copies match).`);
