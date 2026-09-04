/**
 * The artifact must call itself what the application calls itself.
 *
 * THE DEFECT THIS IS WRITTEN AGAINST. 0.6.82 renamed the command to `relay`:
 * package.json said `relay`, piConfig said `relay`, every doc said `relay`, the
 * full gate was green, the tag was correct — and the published tarball still
 * shipped `relay-worker`, because scripts/pack-relay-release.mjs OVERWRITES
 * `bin` and `piConfig.name` at pack time from constants of its own. The release
 * was built from the right source and produced the wrong artifact, and nothing
 * in the gate looked at the artifact.
 *
 * So this reads the packer rather than the package: the shipped name is decided
 * there, and that is where it has to agree with APP_NAME.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { APP_NAME } from "../src/config.js";

const packer = readFileSync(
	join(dirname(fileURLToPath(import.meta.url)), "../../../scripts/pack-relay-release.mjs"),
	"utf8",
);

/** `const publicCommandName = process.env.RELAY_CMD || "<name>";` */
function packedCommandName(): string | undefined {
	return /const publicCommandName = process\.env\.RELAY_CMD \|\| "([^"]+)"/u.exec(packer)?.[1];
}

describe("what the published artifact is called", () => {
	it("packs the command the application answers to", () => {
		const packed = packedCommandName();

		expect(packed, "could not read publicCommandName from the packer").toBeDefined();
		expect(
			packed,
			"the packer overwrites bin and piConfig at pack time, so this is the name users actually get — it must match APP_NAME",
		).toBe(APP_NAME);
	});

	/* The old name stays reachable. Between 0.6.72 and 0.6.81 the command WAS
	   relay-worker, so scripts, aliases and CI steps name it; dropping it would
	   break them for no benefit, since a second bin pointing at the same file
	   costs nothing. */
	it("keeps the previous command working", () => {
		expect(packer).toMatch(/legacyCommandNames\s*=\s*\["relay-worker"\]/u);
		expect(packer).toMatch(/legacyCommandNames\.map/u);
	});

	/* A command name is not a package identity. The npm package and the SDK
	   import specifier are `relay-worker` and moving them would break every
	   install line and every import that exists. */
	it("REGRESSION GUARD: does not rename the npm package along with the command", () => {
		expect(packer).toMatch(/const publicPackageName = process\.env\.RELAY_PACKAGE_NAME \|\| "relay-worker"/u);
	});
});
