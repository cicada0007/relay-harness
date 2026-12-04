#!/usr/bin/env node
/**
 * Relay is open source under MIT (4 Dec 2026; closed source from 24 Oct, D-76 amended). Every released package carries two files, byte for byte the
 * repository's own:
 *
 *   - LICENSE, the MIT licence of Relay's own code (open source since 4 Dec 2026; closed source before);
 *   - THIRD_PARTY_NOTICES, the copyright and permission notices the MIT licence of the code Relay includes requires
 *     in every copy. Removing one of them would break that licence, so they are checked here.
 *
 * Each package's "license" field points at its LICENSE, its "files" ship both, and the packer
 * (scripts/pack-relay-release.mjs) copies both, so a copy that drifts, goes missing or stops shipping is caught
 * before a release.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = ["ai", "agent", "supervisor", "tui", "coding-agent"];
const FILES = ["LICENSE", "THIRD_PARTY_NOTICES"];
const LICENSE_FIELD = "MIT";
const LICENSE_LINES = [
	"MIT License",
	"Copyright (c) 2026 Relay",
	"Permission is hereby granted, free of charge, to any person obtaining a copy",
];
/** The notices the MIT licence of included code requires; none may be dropped. */
const REQUIRED_NOTICES = [
	"Copyright (c) 2025 Mario Zechner",
	"Copyright (c) 2026 Prime Intellect",
	"Copyright (c) 2025 opentui",
	"Copyright (c) 2011-2018, Christopher Jeffrey",
	"The above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software.",
];

const problems = [];
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

const license = read("LICENSE");
const notices = read("THIRD_PARTY_NOTICES");
for (const line of LICENSE_LINES) {
	if (!license.includes(line)) problems.push(`LICENSE does not say: ${line}`);
}
/* Only the MIT text, so GitHub recognises it as MIT; README points at THIRD_PARTY_NOTICES. */
if (/All rights reserved/u.test(license) || !license.trimEnd().endsWith("OTHER DEALINGS IN THE\nSOFTWARE.")) {
	problems.push("LICENSE must be the MIT licence text alone (no reserved rights, nothing after it)");
}
for (const notice of REQUIRED_NOTICES) {
	if (!notices.includes(notice)) problems.push(`THIRD_PARTY_NOTICES lost a required notice: ${notice.split("\n")[0]}`);
}

for (const name of PACKAGES) {
	for (const file of FILES) {
		const rel = `packages/${name}/${file}`;
		if (!existsSync(path.join(root, rel))) problems.push(`${rel} is missing`);
		else if (read(rel) !== read(file)) problems.push(`${rel} differs from ${file}`);
	}
	const manifest = JSON.parse(read(`packages/${name}/package.json`));
	if (manifest.license !== LICENSE_FIELD) {
		problems.push(`packages/${name}/package.json "license" is ${JSON.stringify(manifest.license)}, not "${LICENSE_FIELD}"`);
	}
	for (const file of FILES) {
		if (!manifest.files?.includes(file)) problems.push(`packages/${name}/package.json "files" does not ship ${file}`);
	}
}

const packer = read("scripts/pack-relay-release.mjs");
for (const file of FILES) {
	if (!packer.includes(`"${file}"`)) problems.push(`scripts/pack-relay-release.mjs does not copy ${file}`);
}

if (problems.length > 0) {
	for (const problem of problems) console.error(problem);
	console.error("Copy the root files into each package: cp LICENSE THIRD_PARTY_NOTICES packages/<name>/");
	process.exit(1);
}
console.log(`License check passed (LICENSE and THIRD_PARTY_NOTICES, and ${PACKAGES.length} package copies of each, match).`);
