/**
 * THE PUBLISHED TARBALL MUST NOT DEPEND ON A URL.
 *
 * THE DEFECT THIS IS WRITTEN AGAINST. 0.6.85 shipped with its three internal
 * packages declared as remote HTTPS tarballs, because that is what
 * pack-relay-release.mjs rewrote them to. npm 12 refuses remote dependencies
 * outright:
 *
 *     npm error code EALLOWREMOTE
 *     npm error Fetching packages of type "remote" have been disabled
 *     npm error Refusing to fetch "@relay/agent-core@https://…"
 *
 * So the documented install — the one on the homepage, the quickstart and
 * /docs — failed on every machine with a current npm, which is every machine
 * on Node 24 and up. Nothing in the gate looked at the artifact's dependency
 * types, and the release before it had been green.
 *
 * Like release-command-name, this reads the PACKER rather than a package: the
 * shipped dependency specs are decided there.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packerPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "scripts", "pack-relay-release.mjs");

const packer = readFileSync(packerPath, "utf8");

describe("the published CLI carries its internal packages", () => {
	it("bundles them rather than pointing at a URL", () => {
		/* The two halves of the fix. Without the copy the tarball claims to
		   bundle packages it does not contain; without the declaration npm
		   never looks inside it. */
		expect(packer).toContain("bundleInternalPackages");
		expect(packer).toContain("packageJson.bundledDependencies");
	});

	it("pins bundled dependencies to a version, never a tarball URL", () => {
		/* A bundled dependency states what is inside the tarball. If the CLI's
		   internal deps went back through the URL rewrite, npm 12 would refuse
		   the install again with EALLOWREMOTE. */
		expect(packer).toContain("pinBundledDependencies");
		expect(packer).toMatch(/bundles\s*\?\s*pinBundledDependencies/u);
	});

	it("still publishes the standalone tarballs older installers fetch", () => {
		/* Installers already in the wild resolve these by URL. Withdrawing them
		   would break the versions this fix cannot reach, so the rewrite stays
		   for the non-CLI packages. */
		expect(packer).toContain("rewriteInternalDependencies");
		expect(packer).toContain("releaseTarballUrl");
	});
});
