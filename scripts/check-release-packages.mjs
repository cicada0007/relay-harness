#!/usr/bin/env node
/**
 * Check release tarballs against the commit they were built from (see
 * scripts/lib/package-guard.mjs for the rules). publish-release-local.mjs runs
 * the same check before it uploads anything; this is the same check by hand,
 * e.g. on a release that is already published:
 *
 *   node scripts/check-release-packages.mjs --ref v0.6.104 <dir-or-tgz>...
 *
 * A directory means every *.tgz in it. --ref defaults to HEAD. Exits 1 and
 * prints every offending file when any tarball fails.
 */

import { readdirSync, statSync } from "node:fs";
import path from "node:path";

import { checkTarballs } from "./lib/package-guard.mjs";

const args = process.argv.slice(2);
let ref = "HEAD";
const inputs = [];
for (let i = 0; i < args.length; i += 1) {
	if (args[i] === "--ref") ref = args[++i];
	else if (args[i] === "--help" || args[i] === "-h") {
		console.log("Usage: node scripts/check-release-packages.mjs [--ref <commit>] <dir-or-tgz>...");
		process.exit(0);
	} else inputs.push(args[i]);
}
if (inputs.length === 0 || !ref) {
	console.error("Usage: node scripts/check-release-packages.mjs [--ref <commit>] <dir-or-tgz>...");
	process.exit(2);
}

const tarballs = inputs.flatMap((input) =>
	statSync(input).isDirectory()
		? readdirSync(input)
				.filter((name) => name.endsWith(".tgz"))
				.sort()
				.map((name) => path.join(input, name))
		: [input],
);

let failed = 0;
for (const result of checkTarballs(tarballs, { ref, cwd: process.cwd() })) {
	const name = path.basename(result.tarball);
	if (result.problems.length === 0) {
		console.log(`ok    ${name} (${result.files} files, all from ${ref})`);
		continue;
	}
	failed += 1;
	console.log(`FAIL  ${name} (${result.files} files, ${result.problems.length} problems)`);
	for (const problem of result.problems) console.log(`        ${problem}`);
}
process.exit(failed === 0 ? 0 : 1);
