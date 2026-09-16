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

import { readdirSync, readFileSync } from "node:fs";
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
		/* Deliberately loose about what sits between the two. The first version
		   of this pinned the exact expression `bundles ? pinBundledDependencies`
		   and failed the moment 0.6.87 merged the hoisted dependencies in beside
		   it — a true change to correct code, reported as a regression. What
		   matters is that the bundling branch routes through the pin and not the
		   URL rewrite, so that is what it now asserts. */
		expect(packer).toMatch(/bundles\s*\?[\s\S]{0,240}pinBundledDependencies\(/u);
	});

	it("leaves the bundled packages declaring no dependencies of their own", () => {
		/* THE DEFECT THIS IS WRITTEN AGAINST. 0.6.86 bundled the internal
		   packages and left their dependency maps intact. npm then did two
		   things, both silently and both while exiting 0:
		     - it installed NONE of those packages' dependencies, because a
		       bundled subtree is assumed to arrive inside the tarball; and
		     - for every name declared by BOTH the CLI and a bundled package it
		       created an EMPTY directory under relay-worker/node_modules.
		   Node resolves an empty directory, reads the main it cannot find, and
		   dies with ERR_MODULE_NOT_FOUND on the first command. undici, chalk,
		   marked and typebox landed empty; a fresh install could not run.

		   Only a FIRST install broke — an upgrade finds the directories already
		   populated and npm leaves them alone — so this cannot be caught by
		   reinstalling on a machine that has ever had Relay on it. It has to be
		   asserted here. */
		expect(packer).toContain("collectBundledDependencies");
		expect(packer).toContain("stripBundledPackageDependencies");
		expect(packer).toContain("assertBundleDeclaresNoDependencies");
	});

	it("still publishes the standalone tarballs older installers fetch", () => {
		/* Installers already in the wild resolve these by URL. Withdrawing them
		   would break the versions this fix cannot reach, so the rewrite stays
		   for the non-CLI packages. */
		expect(packer).toContain("rewriteInternalDependencies");
		expect(packer).toContain("releaseTarballUrl");
	});

	it("bundles every internal package the CLI depends on", () => {
		/* THE DEFECT THIS IS WRITTEN AGAINST. 0.6.90 added @relay/supervisor to the
		   CLI's dependencies, and the packer still bundled only ai, tui and agent.
		   The tarball declared the supervisor as an ordinary dependency, so npm
		   looked it up on the public registry, where no @relay package has ever
		   been published:

		       npm error 404 Not Found - GET https://registry.npmjs.org/@relay%2fsupervisor

		   Every fresh install failed. This compares the packer's list with the
		   CLI's own dependencies, so a new internal package cannot ship unbundled. */
		const packagesDir = join(dirname(packerPath), "..", "packages");
		const workspaceNames = new Map(
			readdirSync(packagesDir, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.flatMap((entry) => {
					try {
						const manifest = JSON.parse(readFileSync(join(packagesDir, entry.name, "package.json"), "utf8")) as {
							name?: string;
						};
						return manifest.name ? [[manifest.name, entry.name] as const] : [];
					} catch {
						return [];
					}
				}),
		);
		const cli = JSON.parse(readFileSync(join(packagesDir, "coding-agent", "package.json"), "utf8")) as {
			dependencies?: Record<string, string>;
			optionalDependencies?: Record<string, string>;
		};
		const internal = Object.keys({ ...cli.dependencies, ...cli.optionalDependencies })
			.filter((name) => workspaceNames.has(name))
			.map((name) => workspaceNames.get(name))
			.sort();
		const packed = [...packer.matchAll(/packageDir: "([^"]+)"/gu)]
			.map((match) => match[1])
			.filter((dir) => dir !== "coding-agent")
			.sort();

		expect(internal.length).toBeGreaterThan(0);
		expect(packed).toEqual(internal);
	});
});
