/**
 * A BUILD MUST NOT REACH THE NETWORK, AND THE SAME COMMIT MUST PRODUCE THE
 * SAME ARTIFACT.
 *
 * THE DEFECT THIS IS WRITTEN AGAINST. `@relay/ai`'s build script was
 * `npm run generate-models && tsgo`, so every build fetched the live model
 * catalogue from openrouter.ai and ai-gateway.vercel.sh and rewrote
 * src/models.generated.ts before compiling. Three things followed, and all
 * three were observed rather than theorised:
 *
 *   - Two builds of the SAME commit produced different artifacts. Building,
 *     reverting the file, and building again minutes later gave different
 *     content, because the upstream catalogue had moved.
 *   - `git status` was dirty after any build, so a release commit either
 *     carried an unreviewed catalogue diff or the tag disagreed with what
 *     shipped. During 0.6.87 it was a 1,508-line diff nobody had asked for.
 *   - Tests that name a model went red on upstream's schedule, not ours:
 *     github-copilot-anthropic began failing with "expected 'claude-sonnet-4.6'
 *     to be 'claude-sonnet-4.5'" with no commit behind it.
 *
 * For a product whose results people must be able to re-check, a build whose
 * output depends on what a third party published this morning is the wrong
 * foundation. models.generated.ts is committed and is now the build's input;
 * refreshing it is `npm run sync-models` (it replaced `generate-models` on 25
 * Sep 2026), run deliberately, reviewed as a diff like any other change.
 *
 * This reads package.json rather than running a build: the point is to stop a
 * generator being wired into compilation again, which is a statement about the
 * script, not about any one build's output.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
	scripts: Record<string, string>;
};

describe("the build is reproducible", () => {
	it("does not regenerate the model catalogue while compiling", () => {
		expect(manifest.scripts.build).not.toContain("generate-models");
		expect(manifest.scripts.build).not.toContain("sync-models");
	});

	it("keeps regeneration available as a deliberate command", () => {
		/* The generator is not the problem — running it implicitly was. It stays
		   a script someone can run, whose output is reviewed as a diff. */
		expect(manifest.scripts["sync-models"]).toContain("sync-models.ts");
	});

	it("has no other build step that fetches anything", () => {
		/* Any future `curl`, `fetch` or download wired into build lands here
		   first. A build step that reaches the network cannot be reproduced by
		   anyone who was not online at the same minute. */
		for (const [name, script] of Object.entries(manifest.scripts)) {
			if (!name.startsWith("build")) continue;
			expect(script).not.toMatch(/curl|wget|fetch|https?:\/\//u);
		}
	});
});
