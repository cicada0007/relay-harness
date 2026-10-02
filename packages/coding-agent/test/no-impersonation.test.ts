/**
 * Relay never presents itself as Claude Code (0.6.103). Its own Claude sign-in, which used Claude Code's OAuth client,
 * Claude Code's user agent, betas and system prompt, was deleted. This guard fails if any of that comes back in the
 * source Relay ships or shows: every git-tracked file under packages/<name>/src, any examples folder and any scripts
 * folder. Changelogs, docs (which keep the history) and this file are not searched.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { IMPERSONATION_NEEDLES } from "../../../scripts/lib/package-guard.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const THIS_FILE = "packages/coding-agent/test/no-impersonation.test.ts";

// Shared with the release guard (scripts/lib/package-guard.mjs), which searches every packaged file for the same
// strings. Assembled from parts there, so neither file carries the strings it looks for.
const FORBIDDEN = IMPERSONATION_NEEDLES;

const SEARCHED = /^(?:packages\/[^/]+\/src\/|(?:packages\/[^/]+\/)*examples\/|(?:packages\/[^/]+\/)?scripts\/)/;
const SKIPPED = /(?:^|\/)CHANGELOG[^/]*$|(?:^|\/)docs\//;
const BINARY = /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|wasm|zip|gz|tgz|pdf|mp4|mov)$/i;

function trackedSourceFiles(): string[] {
	const listed = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 << 20 });
	return listed
		.split("\0")
		.filter((path) => path && SEARCHED.test(path) && !SKIPPED.test(path) && !BINARY.test(path) && path !== THIS_FILE);
}

describe("no Claude Code impersonation in the source", () => {
	it("searches the shipped source, examples and scripts", () => {
		const files = trackedSourceFiles();
		expect(files).toContain("packages/ai/src/providers/anthropic.ts");
		expect(files).toContain("packages/coding-agent/examples/extensions/custom-provider-anthropic/index.ts");
		expect(files.some((path) => path.startsWith("scripts/"))).toBe(true);
	});

	it("finds no Claude Code user agent, betas, system prompt or OAuth client id", () => {
		const found: string[] = [];
		for (const path of trackedSourceFiles()) {
			let text: string;
			try {
				text = readFileSync(join(REPO_ROOT, path), "utf8");
			} catch {
				continue; // Deleted in the working tree but not yet from the index.
			}
			for (const { needle, what } of FORBIDDEN) {
				if (text.includes(needle)) found.push(`${path}: ${what}`);
			}
		}
		expect(found).toEqual([]);
	});
});
