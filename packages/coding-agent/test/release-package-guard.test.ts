/**
 * scripts/lib/package-guard.mjs is the last check before a release is uploaded:
 * every file in every tarball must come from the commit being released, and no
 * file may present Relay as Claude Code. 0.6.104 shipped about 200 files left in
 * dist/ by older builds — an old Claude provider example and the deleted Claude
 * sign-in module among them — and these fixtures are those cases in miniature.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import {
	checkLegalFiles,
	checkPackageFiles,
	gitBlobSha,
	IMPERSONATION_NEEDLES,
	packageDirForTarball,
	readTarball,
} from "../../../scripts/lib/package-guard.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const claudeCodePrompt = IMPERSONATION_NEEDLES.find((n) => n.what === "Claude Code's system prompt")!.needle;
const claudeCodeClientId = IMPERSONATION_NEEDLES.find(
	(n) => n.what === "Claude Code's OAuth client id (base64)",
)!.needle;

/** The commit being released: repository path -> contents. */
const SOURCE: Record<string, string> = {
	"packages/ai/README.md": "# ai\n",
	"packages/ai/LICENSE": "Copyright 2026 Relay. All rights reserved.\n",
	"packages/ai/THIRD_PARTY_NOTICES": "Third-party notices\n",
	"packages/coding-agent/LICENSE": "Copyright 2026 Relay. All rights reserved.\n",
	"packages/coding-agent/THIRD_PARTY_NOTICES": "Third-party notices\n",
	"packages/ai/src/index.ts": "export const ai = 1;\n",
	"packages/ai/src/utils/oauth/index.ts": "export const oauth = 1;\n",
	"packages/coding-agent/README.md": "# relay\n",
	"packages/coding-agent/src/cli.ts": "console.log(1);\n",
	"packages/coding-agent/src/modes/interactive/theme/dark.json": '{"name":"dark"}\n',
	"packages/coding-agent/examples/extensions/custom-provider-anthropic/index.ts": "export default () => {};\n",
	"packages/coding-agent/skills/edit/SKILL.md": "---\ndescription: edit\n---\n",
	"relay-runtime/kernel.py": "print(1)\n",
};
const tree = new Map(Object.entries(SOURCE).map(([path, text]) => [path, gitBlobSha(Buffer.from(text))]));
const bundled = new Map([["@relay/ai", "packages/ai"]]);

const files = (entries: Record<string, string>) =>
	new Map(Object.entries(entries).map(([path, text]) => [path, Buffer.from(text)]));

/** What a clean build of SOURCE packs into the worker tarball. */
const CLEAN_WORKER: Record<string, string> = {
	"package.json": '{"name":"relay-worker","bin":{"relay":"dist/bundle/cli.js"}}\n',
	"README.md": SOURCE["packages/coding-agent/README.md"],
	LICENSE: SOURCE["packages/coding-agent/LICENSE"],
	THIRD_PARTY_NOTICES: SOURCE["packages/coding-agent/THIRD_PARTY_NOTICES"],
	"dist/cli.js": "console.log(1);\n//# sourceMappingURL=cli.js.map\n",
	"dist/cli.js.map": "{}",
	"dist/cli.d.ts": "export {};\n",
	"dist/cli.d.ts.map": "{}",
	"dist/modes/interactive/theme/dark.json": SOURCE["packages/coding-agent/src/modes/interactive/theme/dark.json"],
	"dist/skills/edit/SKILL.md": SOURCE["packages/coding-agent/skills/edit/SKILL.md"],
	"dist/relay-runtime/kernel.py": SOURCE["relay-runtime/kernel.py"],
	"dist/bundle/cli.js": 'import "./chunk-A.js";\nawait import("./cli-main-B.js");\n',
	"dist/bundle/chunk-A.js": "export const a = 1;\n",
	"dist/bundle/cli-main-B.js": 'import { a } from "./chunk-A.js";\nconst p = () => import("./google-C.js");\n',
	"dist/bundle/google-C.js": "export const g = 1;\n",
	"examples/extensions/custom-provider-anthropic/index.ts":
		SOURCE["packages/coding-agent/examples/extensions/custom-provider-anthropic/index.ts"],
	"node_modules/@relay/ai/package.json": '{"name":"@relay/ai"}\n',
	"node_modules/@relay/ai/README.md": SOURCE["packages/ai/README.md"],
	"node_modules/@relay/ai/LICENSE": SOURCE["packages/ai/LICENSE"],
	"node_modules/@relay/ai/THIRD_PARTY_NOTICES": SOURCE["packages/ai/THIRD_PARTY_NOTICES"],
	"node_modules/@relay/ai/dist/index.js": "export const ai = 1;\n",
	"node_modules/@relay/ai/dist/index.d.ts": "export declare const ai = 1;\n",
	"node_modules/@relay/ai/dist/utils/oauth/index.js": "export const oauth = 1;\n",
};

const worker = (extra: Record<string, string> = {}, without: string[] = []) => {
	const entries = { ...CLEAN_WORKER, ...extra };
	for (const path of without) delete entries[path];
	return checkPackageFiles({ files: files(entries), packageDir: "packages/coding-agent", tree, bundled });
};

describe("a clean package", () => {
	it("passes: compiled output, copied assets, a reachable bundle and the bundled packages all come from the commit", () => {
		expect(worker()).toEqual([]);
	});

	it("passes for an internal package on its own", () => {
		const ai = files({
			"package.json": '{"name":"relay-ai"}\n',
			"README.md": SOURCE["packages/ai/README.md"],
			"dist/index.js": "export const ai = 1;\n",
			"dist/index.js.map": "{}",
		});
		expect(checkPackageFiles({ files: ai, packageDir: "packages/ai", tree, bundled })).toEqual([]);
	});
});

describe("files left by an older build", () => {
	it("fails on compiled output whose source was deleted (0.6.104's Claude sign-in module)", () => {
		const ai = files({
			"package.json": "{}",
			"dist/index.js": "export const ai = 1;\n",
			"dist/utils/oauth/anthropic.js": "export const login = 1;\n",
			"dist/utils/oauth/anthropic.d.ts.map": "{}",
		});
		expect(checkPackageFiles({ files: ai, packageDir: "packages/ai", tree, bundled })).toEqual([
			"dist/utils/oauth/anthropic.js: no source on this commit",
			"dist/utils/oauth/anthropic.d.ts.map: no source on this commit",
		]);
	});

	it("fails on the same leftover inside the worker's bundled copy of a package", () => {
		expect(worker({ "node_modules/@relay/ai/dist/utils/oauth/anthropic.js": "export const login = 1;\n" })).toEqual([
			"node_modules/@relay/ai/dist/utils/oauth/anthropic.js: no source on this commit",
		]);
	});

	it("fails on a stale copy of an example that has changed since (0.6.104's Claude provider example)", () => {
		expect(
			worker({ "dist/examples/extensions/custom-provider-anthropic/index.ts": "export default () => 'old';\n" }),
		).toEqual([
			"dist/examples/extensions/custom-provider-anthropic/index.ts: differs from " +
				"packages/coding-agent/examples/extensions/custom-provider-anthropic/index.ts on this commit",
		]);
	});

	it("fails on a copied example that no longer exists", () => {
		expect(worker({ "dist/examples/extensions/removed/index.ts": "x\n" })).toEqual([
			"dist/examples/extensions/removed/index.ts: no packages/coding-agent/examples/extensions/removed/index.ts on this commit",
		]);
	});

	it("accepts a copied example identical to the commit's", () => {
		expect(
			worker({
				"dist/examples/extensions/custom-provider-anthropic/index.ts":
					SOURCE["packages/coding-agent/examples/extensions/custom-provider-anthropic/index.ts"],
			}),
		).toEqual([]);
	});

	it("fails on a stale copied asset", () => {
		expect(worker({ "dist/modes/interactive/theme/dark.json": '{"name":"old"}\n' })).toEqual([
			"dist/modes/interactive/theme/dark.json: differs from packages/coding-agent/src/modes/interactive/theme/dark.json on this commit",
		]);
	});

	it("fails on a bundle chunk that nothing imports", () => {
		expect(worker({ "dist/bundle/chunk-OLD.js": "export const old = 1;\n" })).toEqual([
			"dist/bundle/chunk-OLD.js: not reachable from cli.js (left by an older build)",
		]);
	});

	it("fails on a file outside dist/ that is not tracked, or differs", () => {
		expect(
			worker({ "examples/extensions/scratch.ts": "x\n", "README.md": "# edited after the commit\n" }).sort(),
		).toEqual([
			"README.md: differs from packages/coding-agent/README.md on this commit",
			"examples/extensions/scratch.ts: not a tracked file of packages/coding-agent on this commit",
		]);
	});

	it("fails on a node_modules package that is not one of Relay's own", () => {
		expect(worker({ "node_modules/left-pad/index.js": "x\n" })).toEqual([
			"node_modules/left-pad/index.js: node_modules/left-pad is not one of Relay's own bundled packages",
		]);
	});
});

describe("the license files (rule 3)", () => {
	const legal = (without: string[] = []) => {
		const entries = { ...CLEAN_WORKER };
		for (const path of without) delete entries[path];
		return checkLegalFiles({ files: files(entries), bundled });
	};

	it("accept a package and its bundled packages that carry LICENSE and THIRD_PARTY_NOTICES", () => {
		expect(legal()).toEqual([]);
		expect(worker()).toEqual([]);
	});

	it("fail when the package or a bundled package lacks either file", () => {
		expect(legal(["THIRD_PARTY_NOTICES", "node_modules/@relay/ai/LICENSE"])).toEqual([
			"THIRD_PARTY_NOTICES: missing from the package",
			"node_modules/@relay/ai/LICENSE: missing from the package",
		]);
	});

	it("fail on a notices file that differs from the commit's, like any other file", () => {
		expect(worker({ THIRD_PARTY_NOTICES: "edited\n" })).toEqual([
			"THIRD_PARTY_NOTICES: differs from packages/coding-agent/THIRD_PARTY_NOTICES on this commit",
		]);
	});
});

describe("impersonation strings", () => {
	it("fail in any file, even one with a source and even the packer's package.json", () => {
		expect(
			worker({
				"dist/cli.js": `const system = "${claudeCodePrompt}";\n`,
				"package.json": `{"bin":{"relay":"dist/bundle/cli.js"},"x":"${claudeCodeClientId}"}\n`,
			}),
		).toEqual([
			"package.json: contains Claude Code's OAuth client id (base64)",
			"dist/cli.js: contains Claude Code's system prompt",
		]);
	});

	it("fail inside a bundled package, reported once", () => {
		expect(
			worker({ "node_modules/@relay/ai/dist/index.js": `export const id = "${claudeCodeClientId}";\n` }),
		).toEqual(["node_modules/@relay/ai/dist/index.js: contains Claude Code's OAuth client id (base64)"]);
	});

	it("are the six the source guard searches for", () => {
		expect(IMPERSONATION_NEEDLES).toHaveLength(6);
		expect(new Set(IMPERSONATION_NEEDLES.map((n) => n.needle)).size).toBe(6);
	});
});

describe("tarballs", () => {
	const scratch = mkdtempSync(join(tmpdir(), "guard-test-"));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	it("reads an npm tarball's files without the package/ prefix, and a clean one passes", () => {
		const staging = join(scratch, "staging");
		for (const [path, text] of Object.entries(CLEAN_WORKER)) {
			mkdirSync(dirname(join(staging, "package", path)), { recursive: true });
			writeFileSync(join(staging, "package", path), text);
		}
		const tgz = join(scratch, "relay-worker-0.6.105.tgz");
		execFileSync("tar", ["-czf", tgz, "-C", staging, "package"]);
		const read = readTarball(tgz);
		expect([...read.keys()].sort()).toEqual(Object.keys(CLEAN_WORKER).sort());
		expect(checkPackageFiles({ files: read, packageDir: packageDirForTarball(tgz), tree, bundled })).toEqual([]);
	});

	it("maps every release tarball, stable or beta, to its package folder", () => {
		expect(packageDirForTarball("/x/relay-worker-0.6.105.tgz")).toBe("packages/coding-agent");
		expect(packageDirForTarball("relay-core-0.6.105-beta.164.2.f6280ad.tgz")).toBe("packages/agent");
		expect(packageDirForTarball("relay-ai-0.6.105.tgz")).toBe("packages/ai");
		expect(() => packageDirForTarball("left-pad-1.0.0.tgz")).toThrow(/not a Relay release tarball/u);
	});

	it("computes git's blob id, so files compare with the commit without reading it", () => {
		const bytes = Buffer.from("hello\n");
		expect(gitBlobSha(bytes)).toBe(
			execFileSync("git", ["hash-object", "--stdin"], { cwd: repoRoot, input: bytes, encoding: "utf8" }).trim(),
		);
	});
});
