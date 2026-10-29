/**
 * What a release tarball may contain, checked before anything is uploaded.
 *
 * 0.6.104 was published from a checkout that still held build output from much
 * older builds. `npm run build` only adds and overwrites files in dist/, so the
 * leftovers were packed too: about 200 extra files, among them an old copy of
 * the Claude provider example that still presented itself as Claude Code, and
 * the Claude sign-in module deleted in 0.6.103. scripts/publish-release-local.mjs
 * now builds in a fresh worktree of HEAD, and this guard is the check that it
 * worked. Two rules, applied to every file of every tarball:
 *
 *   1. Every file has a source on the commit being released.
 *      dist/X.js, .d.ts and their maps come from src/X.ts (or .tsx, .mts, .js);
 *      any other file under dist/ is a byte-identical copy of src/X, or of a
 *      folder the build copies (examples/, skills/, the repository's
 *      relay-runtime/); dist/bundle/ holds only chunks reachable from its entry
 *      files; files outside dist/ (README, CHANGELOG, docs/, examples/, skills/)
 *      are byte-identical to the package's tracked files. The bundled
 *      node_modules/@relay/* packages follow the same rules against their own
 *      package folders. Only package.json is exempt: the packer writes it.
 *   2. No file contains anything that presents Relay as Claude Code
 *      (packages/coding-agent/test/no-impersonation.test.ts uses this list).
 *   3. Every package, and every package bundled inside the worker, carries
 *      LICENSE (Relay's terms) and THIRD_PARTY_NOTICES (the notices the MIT
 *      licence of included code requires in every copy). Rule 1 already holds
 *      them byte-identical to the commit's copies (D-76, amended 24 Oct 2026).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Assembled from parts so that this file, which the no-impersonation test also
// searches, never carries the strings it looks for.
export const IMPERSONATION_NEEDLES = Object.freeze([
	{ needle: ["claude", "cli/"].join("-"), what: "Claude Code's user agent" },
	{ needle: ["claude", "code", "20250219"].join("-"), what: "Claude Code's beta header" },
	{ needle: ["oauth", "2025", "04", "20"].join("-"), what: "Claude Code's OAuth beta header" },
	{ needle: ["You are", "Claude Code"].join(" "), what: "Claude Code's system prompt" },
	{ needle: ["OWQxYzI1", "MGEt"].join(""), what: "Claude Code's OAuth client id (base64)" },
	{ needle: ["9d1c250a", "e61b", "44d9", "88ed", "5944d1962f5e"].join("-"), what: "Claude Code's OAuth client id" },
]);

/** Release tarball name (without -<version>.tgz) -> the package folder it is packed from (scripts/pack-relay-release.mjs). */
export const RELEASE_PACKAGE_DIRS = Object.freeze({
	"relay-ai": "packages/ai",
	"relay-tui": "packages/tui",
	"relay-core": "packages/agent",
	"relay-supervisor": "packages/supervisor",
	"relay-worker": "packages/coding-agent",
});

/** The package folder a release tarball is packed from, from its file name. */
export function packageDirForTarball(fileName) {
	const match = /^(relay-[a-z]+)-\d+\.\d+\.\d+.*\.tgz$/u.exec(path.basename(fileName));
	const dir = match ? RELEASE_PACKAGE_DIRS[match[1]] : undefined;
	if (!dir) throw new Error(`${path.basename(fileName)} is not a Relay release tarball`);
	return dir;
}

/** Git's object id for a file with these bytes, so packaged files compare with `git ls-tree` without reading blobs. */
export function gitBlobSha(bytes) {
	return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/** Compiled output suffix -> the source extensions tsgo compiles to it. Longest suffix first. */
const COMPILED = [
	[".d.ts.map", [".ts", ".tsx", ".js", ".jsx"]],
	[".d.mts.map", [".mts"]],
	[".d.cts.map", [".cts"]],
	[".js.map", [".ts", ".tsx", ".js", ".jsx"]],
	[".mjs.map", [".mts", ".mjs"]],
	[".cjs.map", [".cts", ".cjs"]],
	[".d.ts", [".ts", ".tsx", ".js", ".jsx"]],
	[".d.mts", [".mts"]],
	[".d.cts", [".cts"]],
	[".js", [".ts", ".tsx", ".js", ".jsx"]],
	[".mjs", [".mts", ".mjs"]],
	[".cjs", [".cts", ".cjs"]],
];

/**
 * Folders the build copies into dist/ whole (packages/coding-agent's copy-assets),
 * plus dist/examples, which only `build:binary` writes.
 */
function copiedFolders(packageDir) {
	const folders = [
		{ dist: "examples/", source: `${packageDir}/examples/` },
		{ dist: "skills/", source: `${packageDir}/skills/` },
	];
	if (packageDir === "packages/coding-agent") folders.push({ dist: "relay-runtime/", source: "relay-runtime/" });
	return folders;
}

function compiledFrom(rest, packageDir, tree) {
	for (const [suffix, sources] of COMPILED) {
		if (!rest.endsWith(suffix)) continue;
		const stem = rest.slice(0, -suffix.length);
		return sources.some((ext) => tree.has(`${packageDir}/src/${stem}${ext}`));
	}
	return false;
}

/** Why one dist/ file (outside dist/bundle) has no source on the commit, or undefined when it has one. */
function distProblem(rest, bytes, packageDir, tree) {
	if (compiledFrom(rest, packageDir, tree)) return undefined;
	const sha = gitBlobSha(bytes);
	const copy = `${packageDir}/src/${rest}`;
	if (tree.get(copy) === sha) return undefined;
	for (const folder of copiedFolders(packageDir)) {
		if (!rest.startsWith(folder.dist)) continue;
		const source = folder.source + rest.slice(folder.dist.length);
		if (!tree.has(source)) return `no ${source} on this commit`;
		if (tree.get(source) !== sha) return `differs from ${source} on this commit`;
		return undefined;
	}
	if (tree.has(copy)) return `differs from ${copy} on this commit`;
	return "no source on this commit";
}

/** Every "./name" a bundle file mentions, resolved to bundle file names. */
function bundleReferences(text) {
	const names = new Set();
	for (const match of text.matchAll(/["'`]\.\/([^"'`\s]+)["'`]/gu)) names.add(match[1]);
	return names;
}

/**
 * Bundle files not reachable from the bundle's entry files. The entries are
 * the bundle files package.json names (its bin), and cli.js.
 */
function unreachableBundleFiles(bundle, packageJsonText) {
	const entries = [...bundle.keys()].filter(
		(name) => name === "cli.js" || packageJsonText.includes(`dist/bundle/${name}`),
	);
	const seen = new Set(entries);
	const queue = [...entries];
	while (queue.length > 0) {
		const name = queue.pop();
		for (const ref of bundleReferences(bundle.get(name).toString("utf8"))) {
			if (bundle.has(ref) && !seen.has(ref)) {
				seen.add(ref);
				queue.push(ref);
			}
		}
	}
	return { entries, unreachable: [...bundle.keys()].filter((name) => !seen.has(name)).sort() };
}

/**
 * Problems with one package's files, as "path: reason" lines.
 *
 * `files` maps paths inside the package (no leading "package/") to bytes;
 * `tree` maps every repository path on the commit being released to its blob
 * id (`git ls-tree -r`); `bundled` maps a bundled package name such as
 * "@relay/ai" to its folder. `prefix` is prepended to reported paths.
 */
export function checkPackageFiles({ files, packageDir, tree, bundled = new Map(), prefix = "" }) {
	const problems = [];
	const nested = new Map();
	const bundle = new Map();

	for (const [file, bytes] of files) {
		const module = /^node_modules\/((?:@[^/]+\/)?[^/]+)\/(.+)$/u.exec(file);
		if (module && bundled.has(module[1])) {
			// Checked, impersonation strings included, against its own folder below.
			if (!nested.has(module[1])) nested.set(module[1], new Map());
			nested.get(module[1]).set(module[2], bytes);
			continue;
		}

		for (const { needle, what } of IMPERSONATION_NEEDLES) {
			if (bytes.includes(needle)) problems.push(`${prefix}${file}: contains ${what}`);
		}
		if (module) {
			problems.push(`${prefix}${file}: node_modules/${module[1]} is not one of Relay's own bundled packages`);
			continue;
		}
		if (file === "package.json") continue; // Written by the packer.
		if (file.startsWith("dist/bundle/")) {
			bundle.set(file.slice("dist/bundle/".length), bytes);
			continue;
		}
		if (file.startsWith("dist/")) {
			const reason = distProblem(file.slice("dist/".length), bytes, packageDir, tree);
			if (reason) problems.push(`${prefix}${file}: ${reason}`);
			continue;
		}
		const source = `${packageDir}/${file}`;
		if (!tree.has(source)) problems.push(`${prefix}${file}: not a tracked file of ${packageDir} on this commit`);
		else if (tree.get(source) !== gitBlobSha(bytes)) problems.push(`${prefix}${file}: differs from ${source} on this commit`);
	}

	if (bundle.size > 0) {
		const { entries, unreachable } = unreachableBundleFiles(bundle, files.get("package.json")?.toString("utf8") ?? "");
		if (entries.length === 0) problems.push(`${prefix}dist/bundle/: no entry file (cli.js or one package.json names)`);
		for (const name of unreachable) {
			problems.push(`${prefix}dist/bundle/${name}: not reachable from ${entries.join(", ") || "any entry"} (left by an older build)`);
		}
	}

	for (const [name, nestedFiles] of nested) {
		problems.push(
			...checkPackageFiles({
				files: nestedFiles,
				packageDir: bundled.get(name),
				tree,
				prefix: `${prefix}node_modules/${name}/`,
			}),
		);
	}
	return problems;
}

/** The files every Relay package must ship (scripts/check-licenses.mjs keeps the repository's copies right). */
export const LEGAL_FILES = Object.freeze(["LICENSE", "THIRD_PARTY_NOTICES"]);

/** Rule 3: LICENSE and THIRD_PARTY_NOTICES are in the package and in each package bundled in it. */
export function checkLegalFiles({ files, bundled = new Map() }) {
	const problems = [];
	for (const file of LEGAL_FILES) {
		if (!files.has(file)) problems.push(`${file}: missing from the package`);
	}
	for (const name of bundled.keys()) {
		if (![...files.keys()].some((file) => file.startsWith(`node_modules/${name}/`))) continue;
		for (const file of LEGAL_FILES) {
			if (!files.has(`node_modules/${name}/${file}`)) problems.push(`node_modules/${name}/${file}: missing from the package`);
		}
	}
	return problems;
}

/** Every file in a directory tree, as relative path -> bytes. */
function readFilesUnder(dir) {
	const files = new Map();
	const walk = (rel) => {
		for (const entry of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
			const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
			if (entry.isDirectory()) walk(child);
			else files.set(child, readFileSync(path.join(dir, child)));
		}
	};
	walk("");
	return files;
}

/** The files of an npm tarball, without the leading "package/". */
export function readTarball(tgz) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "relay-guard-"));
	try {
		execFileSync("tar", ["-xzf", path.resolve(tgz), "-C", dir], { stdio: ["ignore", "ignore", "pipe"] });
		const files = new Map();
		for (const [file, bytes] of readFilesUnder(dir)) {
			files.set(file.startsWith("package/") ? file.slice("package/".length) : file, bytes);
		}
		return files;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Every file on a commit, as repository path -> blob id. */
export function gitTree(ref, cwd) {
	const out = execFileSync("git", ["ls-tree", "-r", "-z", "--full-tree", ref], {
		cwd,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	});
	const tree = new Map();
	for (const row of out.split("\0")) {
		const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/su.exec(row);
		if (match) tree.set(match[2], match[1]);
	}
	return tree;
}

/** The bundled package names ("@relay/ai") of the worker tarball -> their folders, read from the commit. */
export function bundledPackages(ref, cwd) {
	const bundled = new Map();
	for (const dir of Object.values(RELEASE_PACKAGE_DIRS)) {
		if (dir === "packages/coding-agent") continue;
		const manifest = execFileSync("git", ["show", `${ref}:${dir}/package.json`], { cwd, encoding: "utf8" });
		bundled.set(JSON.parse(manifest).name, dir);
	}
	return bundled;
}

/** Check release tarballs against a commit. Returns one result per tarball. */
export function checkTarballs(tarballs, { ref, cwd }) {
	const tree = gitTree(ref, cwd);
	const bundled = bundledPackages(ref, cwd);
	return tarballs.map((tarball) => {
		const files = readTarball(tarball);
		const packageDir = packageDirForTarball(tarball);
		const problems = [...checkPackageFiles({ files, packageDir, tree, bundled }), ...checkLegalFiles({ files, bundled })];
		return { tarball, packageDir, files: files.size, problems };
	});
}
