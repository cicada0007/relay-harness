/**
 * relay.arch's generator and checker (D-91). Run from the harness's root, with Node 22 and tsx:
 *
 *   npm run arch              # write relay.arch.json as the code says it, record its version, and write the files made from it
 *   npm run arch -- --check   # fail, saying what differs and where, when any of them is out of date (npm run check runs this)
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { shortHash } from "../packages/coding-agent/src/core/arch/arch.js";
import { checkArch, syncArch } from "../packages/coding-agent/src/core/arch/sync.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

if (process.argv.includes("--check")) {
	const { arch, problems } = checkArch(root);
	if (problems.length > 0) {
		console.error("relay.arch is out of date:");
		for (const problem of problems) console.error(`  ${problem}`);
		console.error("Run: npm run arch");
		process.exit(1);
	}
	console.log(`relay.arch is in sync: version ${arch?.version} (${shortHash(arch?.hash ?? "")}).`);
} else {
	const { arch, written, drift } = syncArch(root);
	for (const line of drift) console.log(`  ${line}`);
	console.log(
		written.length > 0
			? `relay.arch is version ${arch.version} (${shortHash(arch.hash)}). Wrote ${written.join(", ")}.`
			: `relay.arch is version ${arch.version} (${shortHash(arch.hash)}). Nothing to write.`,
	);
}
