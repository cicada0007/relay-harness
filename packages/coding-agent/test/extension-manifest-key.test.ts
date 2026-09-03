/**
 * A package.json manifest key is a public API, and third-party extensions in
 * the wild declare `pi`. Relay documents `relay` and reads both, so renaming
 * the key costs nobody their working extension. These tests pin all three
 * halves of that promise: the documented key works, the inherited key still
 * works, and a package that declares both gets the Relay one.
 *
 * `pi` is kept for compatibility. It is not deprecated, and nothing here should
 * be read as a step towards removing it.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverAndLoadExtensions } from "../src/core/extensions/loader.js";
import { DefaultPackageManager } from "../src/core/package-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";

const EXTENSION_SOURCE = "export default function () {}\n";

describe("package manifest key", () => {
	let tempDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "relay-manifest-key-"));
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	/** A package whose entry points are declared under the given manifest keys. */
	function writePackage(name: string, manifests: Record<string, string>): string {
		const packageRoot = join(tempDir, name);
		mkdirSync(join(packageRoot, "src"), { recursive: true });
		const declared: Record<string, { extensions: string[] }> = {};
		for (const [key, entry] of Object.entries(manifests)) {
			writeFileSync(join(packageRoot, "src", entry), EXTENSION_SOURCE);
			declared[key] = { extensions: [`./src/${entry}`] };
		}
		writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name, ...declared }));
		return packageRoot;
	}

	function makePackageManager(): DefaultPackageManager {
		return new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			bundledSkillsDir: null,
		});
	}

	describe("the extension loader", () => {
		it("loads what a `relay` manifest declares", async () => {
			const packageRoot = writePackage("documented", { relay: "documented.ts" });

			const result = await discoverAndLoadExtensions([packageRoot], tempDir, agentDir);

			expect(result.errors).toEqual([]);
			expect(result.extensions.map((extension) => extension.path)).toEqual([
				join(packageRoot, "src", "documented.ts"),
			]);
		});

		it("still loads what an inherited `pi` manifest declares", async () => {
			// Extensions published against the upstream key are not broken to tidy
			// up a name. This is the compatibility promise, tested.
			const packageRoot = writePackage("inherited", { pi: "inherited.ts" });

			const result = await discoverAndLoadExtensions([packageRoot], tempDir, agentDir);

			expect(result.errors).toEqual([]);
			expect(result.extensions.map((extension) => extension.path)).toEqual([
				join(packageRoot, "src", "inherited.ts"),
			]);
		});

		it("prefers `relay` when a package declares both", async () => {
			const packageRoot = writePackage("both", { relay: "documented.ts", pi: "inherited.ts" });

			const result = await discoverAndLoadExtensions([packageRoot], tempDir, agentDir);

			expect(result.errors).toEqual([]);
			expect(result.extensions.map((extension) => extension.path)).toEqual([
				join(packageRoot, "src", "documented.ts"),
			]);
		});
	});

	describe("the package manager", () => {
		it("resolves what a `relay` manifest declares", async () => {
			const packageRoot = writePackage("documented", { relay: "documented.ts" });

			const resolved = await makePackageManager().resolveExtensionSources([packageRoot]);

			expect(resolved.extensions.map((resource) => resource.path)).toEqual([
				join(packageRoot, "src", "documented.ts"),
			]);
		});

		it("still resolves what an inherited `pi` manifest declares", async () => {
			const packageRoot = writePackage("inherited", { pi: "inherited.ts" });

			const resolved = await makePackageManager().resolveExtensionSources([packageRoot]);

			expect(resolved.extensions.map((resource) => resource.path)).toEqual([
				join(packageRoot, "src", "inherited.ts"),
			]);
		});

		it("prefers `relay` when a package declares both", async () => {
			const packageRoot = writePackage("both", { relay: "documented.ts", pi: "inherited.ts" });

			const resolved = await makePackageManager().resolveExtensionSources([packageRoot]);

			expect(resolved.extensions.map((resource) => resource.path)).toEqual([
				join(packageRoot, "src", "documented.ts"),
			]);
		});
	});
});
