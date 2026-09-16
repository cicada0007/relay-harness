import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * The harness installs with `curl -fsSL https://relayevals.com/install.sh | bash`.
 *
 * Until 17 Sep 2026 that short address served the retired relayevals installer, so
 * the docs had to use /harness/install.sh, and this guard banned the short one.
 * The site's router now serves the relay installer at both addresses (D-55). The
 * docs use the short one, and this guard keeps them to one spelling, so a reader
 * never wonders whether the two commands install different things.
 *
 * This guard reads only files git tracks, so generated copies under dist/ and
 * release/ cannot mask a source regression or trip the check on their own.
 */

const LONG = "relayevals.com/harness/install.sh";
const SHORT = "relayevals.com/install.sh";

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
	if (!contents.includes(LONG)) continue;

	for (const [index, line] of contents.split("\n").entries()) {
		if (!line.includes(LONG)) continue;
		failures.push(`${file}:${index + 1} uses the long installer address. Use https://${SHORT}; both install relay, and the docs show one.`);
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
	if (!contents.includes(SHORT)) {
		failures.push(`${file} documents no install command. Expected https://${SHORT}.`);
	}
}

if (failures.length > 0) {
	console.error("Docs install-URL check failed:");
	for (const failure of failures) console.error(`  - ${failure}`);
	process.exit(1);
}

console.log(`Docs install-URL check passed (${tracked.length} tracked markdown files).`);
