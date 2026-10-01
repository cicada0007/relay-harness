/**
 * Relay never ships @anthropic-ai/claude-agent-sdk: it is installed per user, with consent, at runtime
 * (core/claude-plan/runtime.ts). No workspace may depend on it, and no source file may import it by name, which is the
 * only way esbuild or the Bun compiler could pull it into a bundle.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SDK = "@anthropic-ai/claude-agent-sdk";
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const DEPENDENCY_FIELDS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
	"bundledDependencies",
	"bundleDependencies",
] as const;

function workspaceManifests(): string[] {
	const packagesDir = join(repoRoot, "packages");
	return [
		join(repoRoot, "package.json"),
		...readdirSync(packagesDir)
			.map((name) => join(packagesDir, name, "package.json"))
			.filter((path) => {
				try {
					return statSync(path).isFile();
				} catch {
					return false;
				}
			}),
	];
}

function sourceFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name !== "node_modules" && entry.name !== "dist") files.push(...sourceFiles(path));
		} else if (/\.(ts|tsx|mts|js|mjs|cjs)$/.test(entry.name)) {
			files.push(path);
		}
	}
	return files;
}

describe("the Claude Agent SDK stays out of Relay's packages", () => {
	it.each(workspaceManifests())("%s does not depend on it", (path) => {
		const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		for (const field of DEPENDENCY_FIELDS) {
			const value = manifest[field];
			const names = Array.isArray(value) ? value : Object.keys((value as Record<string, string> | undefined) ?? {});
			expect(
				names.filter((name) => String(name).startsWith(SDK)),
				`${field} in ${path}`,
			).toEqual([]);
		}
	});

	it("the root lockfile has no copy of it", () => {
		const lock = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8")) as {
			packages: Record<string, unknown>;
		};
		expect(Object.keys(lock.packages).filter((path) => path.includes(`node_modules/${SDK}`))).toEqual([]);
	});

	it("no package source imports it by name", () => {
		const importsByName = new RegExp(
			String.raw`(?:from\s*|import\s*\(\s*|require\s*\(\s*)["']${SDK.replace(/[/-]/g, "\\$&")}["'/-]`,
		);
		const offenders = readdirSync(join(repoRoot, "packages"))
			.flatMap((name) => {
				const src = join(repoRoot, "packages", name, "src");
				try {
					return statSync(src).isDirectory() ? sourceFiles(src) : [];
				} catch {
					return [];
				}
			})
			.filter((file) => importsByName.test(readFileSync(file, "utf8")));
		expect(offenders).toEqual([]);
	});
});
