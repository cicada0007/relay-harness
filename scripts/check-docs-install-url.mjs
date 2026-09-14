import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * The harness installs from /harness/install.sh. The bare /install.sh on the same
 * host is a DIFFERENT PRODUCT — it installs the retired relayevals gate into
 * ~/.local/bin/relayevals and never provides the `relay` command at all.
 *
 * Both URLs return 200, so a wrong link here fails silently: the user installs a
 * working product, it just is not this one. That shipped in six documented
 * commands across README.md and docs/ and nothing caught it.
 *
 * This guard reads only files git tracks, so generated copies under dist/ and
 * release/ cannot mask a source regression or trip the check on their own.
 */

const WRONG = "relayevals.com/install.sh";
const RIGHT = "relayevals.com/harness/install.sh";

const failures = [];

const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf-8" })
	.split("\0")
	.filter((file) => /\.(md|mdx)$/u.test(file));

for (const file of tracked) {
	let contents;
	try {
		contents = readFileSync(file, "utf-8");
	} catch {
		continue;
	}
	if (!contents.includes(WRONG)) continue;

	for (const [index, line] of contents.split("\n").entries()) {
		if (!line.includes(WRONG)) continue;
		if (line.includes(RIGHT)) continue;
		failures.push(`${file}:${index + 1} points at the retired relayevals installer. Use https://${RIGHT} — the bare /install.sh installs relayevals, not relay.`);
	}
}

// The positive half: the two entry-point READMEs must actually tell a user how to
// install. A guard that only bans a string passes just as happily on an empty file.
for (const file of ["README.md", "packages/coding-agent/README.md"]) {
	let contents;
	try {
		contents = readFileSync(file, "utf-8");
	} catch {
		failures.push(`${file} is missing; the installer guard cannot verify it.`);
		continue;
	}
	if (!contents.includes(RIGHT)) {
		failures.push(`${file} documents no harness install command. Expected https://${RIGHT}.`);
	}
}

if (failures.length > 0) {
	console.error("Docs install-URL check failed:");
	for (const failure of failures) console.error(`  - ${failure}`);
	process.exit(1);
}

console.log(`Docs install-URL check passed (${tracked.length} tracked markdown files).`);
