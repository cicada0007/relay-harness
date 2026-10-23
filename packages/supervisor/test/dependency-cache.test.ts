/**
 * The dependency cache (REPO-10): keyed by the lockfiles and the repository, filled only from a clean install of the
 * base, handed to later worktrees by copy or by a read-only link, and kept under its cap.
 */

import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DependencyCache, type DependencyCacheOptions } from "../src/dependency-cache.js";
import { QueueStore } from "../src/store.js";
import { runSupervisor } from "../src/supervisor.js";
import type { RunRequest, RunResult, TaskRunner } from "../src/types.js";
import { git, initRepo, localRepo, scratch } from "./helpers.js";

const INSTALL = ["npm ci"];

describe("DependencyCache", () => {
	let root: string;
	let repo: string;
	let cacheDir: string;
	let worktrees: number;

	function cache(overrides: Partial<DependencyCacheOptions> = {}): DependencyCache {
		return new DependencyCache({ dir: cacheDir, repository: repo, ...overrides });
	}

	function commitFiles(files: Record<string, string>, message: string): void {
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(join(repo, path, ".."), { recursive: true });
			writeFileSync(join(repo, path), content);
		}
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", message);
	}

	/** A fresh worktree of main, as a task gets one. */
	function worktree(): string {
		worktrees += 1;
		const path = join(root, "worktrees", `t${worktrees}`);
		git(repo, "worktree", "add", "-q", "--detach", path, "main");
		return path;
	}

	/** What `npm ci` would leave: a package, and a tool's cache the entry should not keep. */
	function install(path: string, version = "1.0.0"): void {
		mkdirSync(join(path, "node_modules", "left-pad"), { recursive: true });
		writeFileSync(join(path, "node_modules", "left-pad", "package.json"), `{"version":"${version}"}\n`);
		mkdirSync(join(path, "node_modules", ".cache"), { recursive: true });
		writeFileSync(join(path, "node_modules", ".cache", "state"), "tool cache\n");
	}

	async function keyOf(path: string, instance = cache()): Promise<string> {
		const found = await instance.keyFor(path, { initialize: INSTALL });
		if (!("key" in found)) {
			throw new Error(`no key: ${found.unusable}`);
		}
		return found.key;
	}

	beforeEach(() => {
		root = realpathSync(scratch("dependency-cache-"));
		repo = join(root, "repo");
		cacheDir = join(root, "agent", "cache");
		worktrees = 0;
		initRepo(repo);
		commitFiles(
			{ ".gitignore": "node_modules\n.venv\n/vendor/bundle\n", "package-lock.json": '{"lockfileVersion":3}\n' },
			"lockfile",
		);
	});

	afterEach(() => {
		// Entries a test left read only.
		for (const path of [cacheDir, join(root, "worktrees")]) {
			if (existsSync(path)) chmodTree(path);
		}
		rmSync(root, { recursive: true, force: true });
	});

	it("misses before anything is kept, keeps a clean install of the base, and hands a copy to the next worktree", async () => {
		const first = worktree();
		const key = await keyOf(first);
		expect(await cache().restore(key, first)).toBeUndefined();

		install(first);
		const saved = await cache().save(key, first, repo, "main");

		expect(saved).toMatchObject({ saved: true, key, folders: ["node_modules"] });
		expect(existsSync(join(cacheDir, key, "files", "node_modules", "left-pad", "package.json"))).toBe(true);
		expect(existsSync(join(cacheDir, key, "files", "node_modules", ".cache"))).toBe(false);

		const second = worktree();
		expect(await keyOf(second)).toBe(key);
		const restored = await cache().restore(key, second);

		expect(restored).toEqual({ key, folders: [{ path: "node_modules", placement: "copied" }] });
		expect(lstatSync(join(second, "node_modules")).isSymbolicLink()).toBe(false);
		expect(readFileSync(join(second, "node_modules", "left-pad", "package.json"), "utf8")).toContain("1.0.0");
		// The copy is the task's own: what it does to it never reaches the cache.
		writeFileSync(join(second, "node_modules", "left-pad", "package.json"), "changed by a task\n");
		expect(readFileSync(join(cacheDir, key, "files", "node_modules", "left-pad", "package.json"), "utf8")).toContain(
			"1.0.0",
		);
	});

	it("misses once the lockfile changes, and keys a working directory's lockfile too", async () => {
		const before = await keyOf(worktree());
		commitFiles({ "package-lock.json": '{"lockfileVersion":3,"packages":{"":{"name":"x"}}}\n' }, "change lockfile");
		const after = await keyOf(worktree());
		expect(after).not.toBe(before);

		commitFiles({ "web/package-lock.json": '{"lockfileVersion":3}\n' }, "web lockfile");
		const path = worktree();
		const atRoot = await cache().keyFor(path, { initialize: INSTALL });
		const inWeb = await cache().keyFor(path, { initialize: INSTALL, workingDirectory: "web" });
		expect(inWeb).not.toEqual(atRoot);
	});

	it("is not used for an initialize that does more than install, or a repository without a lockfile", async () => {
		const path = worktree();
		expect(await cache().keyFor(path, { initialize: ["npm ci && npm run build"] })).toEqual({
			unusable: "initialize runs `npm run build`, which is not only a dependency install",
		});
		expect(await cache().keyFor(path, { initialize: ["npm ci; curl example.com"] })).toMatchObject({
			unusable: expect.stringContaining("not only a dependency install"),
		});
		expect(await cache().keyFor(path, { initialize: ["pnpm install --frozen-lockfile", "uv sync"] })).toHaveProperty(
			"key",
		);

		git(repo, "rm", "-q", "package-lock.json");
		git(repo, "commit", "-q", "-m", "no lockfile");
		expect(await cache().keyFor(worktree(), { initialize: INSTALL })).toEqual({
			unusable: "the repository has no lockfile, so the same install can come out differently",
		});
	});

	it("keys every entry by the repository, and never hands one to another repository", async () => {
		const path = worktree();
		const key = await keyOf(path);
		install(path);
		await cache().save(key, path, repo, "main");

		// The same lockfile in another repository is another key.
		const other = cache({ repository: join(root, "other-repo") });
		expect(await keyOf(worktree(), other)).not.toBe(key);
		// And an entry asked for by its key alone is still refused.
		expect(await other.restore(key, worktree())).toBeUndefined();
	});

	it("keeps nothing a task's branch or an untidy install left", async () => {
		const path = worktree();
		const key = await keyOf(path);
		install(path);
		mkdirSync(join(path, "dist"));
		writeFileSync(join(root, "repo", ".git", "info", "exclude"), "dist\n");
		writeFileSync(join(path, "dist", "built.js"), "built\n");
		expect(await cache().save(key, path, repo, "main")).toEqual({
			saved: false,
			reason: "initialize also wrote dist, which the cache would not bring back",
		});
		rmSync(join(path, "dist"), { recursive: true });

		writeFileSync(join(path, "package-lock.json"), '{"rewritten":true}\n');
		expect(await cache().save(key, path, repo, "main")).toEqual({
			saved: false,
			reason: "initialize changed files git tracks or does not ignore",
		});

		const branch = worktree();
		install(branch);
		writeFileSync(join(branch, "agent.txt"), "an agent wrote this\n");
		git(branch, "add", "agent.txt");
		git(branch, "commit", "-q", "-m", "agent");
		expect(await cache().save(await keyOf(branch), branch, repo, "main")).toMatchObject({
			saved: false,
			reason: expect.stringContaining("no longer at main"),
		});
		expect(existsSync(cacheDir) ? readdirSync(cacheDir).filter((name) => !name.startsWith(".")) : []).toEqual([]);
	});

	it("keeps no install with a link back into its worktree, and never leaves a copy half made inside a worktree", async () => {
		const first = worktree();
		const key = await keyOf(first);
		install(first);
		symlinkSync(join(first, "README.md"), join(first, "node_modules", "left-pad", "readme"));
		expect(await cache().save(key, first, repo, "main")).toEqual({
			saved: false,
			reason:
				"node_modules/left-pad/readme links into the task's copy of the repository by its full path, which a copy would still point at",
		});
		rmSync(join(first, "node_modules", "left-pad", "readme"));
		// A link that stays inside the folder, as workspaces and pnpm make them, moves with it.
		symlinkSync("../left-pad", join(first, "node_modules", "alias"));
		expect(await cache().save(key, first, repo, "main")).toMatchObject({ saved: true });

		const copies: string[] = [];
		const failing = cache({
			copy: async (_from, to) => {
				copies.push(to);
				mkdirSync(to, { recursive: true });
				writeFileSync(join(to, "partial"), "cut short\n");
				throw new Error("the disk is full");
			},
		});
		const second = worktree();
		expect(await failing.restore(key, second)).toBeUndefined();
		// The copy was made beside the worktree, and nothing of it is left in or next to it.
		expect(copies.every((to) => !to.startsWith(`${second}/`))).toBe(true);
		expect(existsSync(join(second, "node_modules"))).toBe(false);
		expect(existsSync(`${second}.relay-restoring`)).toBe(false);
		expect(git(second, "status", "--porcelain")).toBe("");

		const third = worktree();
		expect(await cache().restore(key, third)).toMatchObject({ folders: [{ path: "node_modules" }] });
		expect(readlinkSync(join(third, "node_modules", "alias"))).toBe("../left-pad");
	});

	it("measures an install before copying it, so one larger than the cap is never copied", async () => {
		const path = worktree();
		const key = await keyOf(path);
		install(path);
		let copied = 0;
		const small = cache({
			maxBytes: 10,
			copy: async () => {
				copied += 1;
			},
		});
		expect(await small.save(key, path, repo, "main")).toEqual({
			saved: false,
			reason: "its 20 B is more than the cache's 10 B",
		});
		expect(copied).toBe(0);
	});

	it("evicts the least recently used entry past the cap, and keeps no entry larger than the cap", async () => {
		let clock = 1_000;
		// One install is 20 bytes, so two are more than the cap.
		const small = () => cache({ maxBytes: 30, now: () => clock });
		const first = worktree();
		const firstKey = await keyOf(first);
		install(first);
		expect(await small().save(firstKey, first, repo, "main")).toMatchObject({ saved: true });

		commitFiles({ "package-lock.json": '{"lockfileVersion":3,"n":2}\n' }, "second lockfile");
		clock = 2_000;
		const second = worktree();
		const secondKey = await keyOf(second);
		install(second, "2.0.0");
		expect(await small().save(secondKey, second, repo, "main")).toMatchObject({ saved: true });

		expect(existsSync(join(cacheDir, firstKey))).toBe(false);
		expect(existsSync(join(cacheDir, secondKey))).toBe(true);

		commitFiles({ "package-lock.json": '{"lockfileVersion":3,"n":3}\n' }, "third lockfile");
		const third = worktree();
		const thirdKey = await keyOf(third);
		install(third);
		writeFileSync(join(third, "node_modules", "left-pad", "big.bin"), Buffer.alloc(500));
		expect(await small().save(thirdKey, third, repo, "main")).toEqual({
			saved: false,
			reason: "its 520 B is more than the cache's 30 B",
		});
		expect(existsSync(join(cacheDir, thirdKey))).toBe(false);
		expect(existsSync(join(cacheDir, secondKey))).toBe(true);
	});

	it("links bundler's gems to a read-only entry, and copies them where git would not ignore the link", async () => {
		const bundle = (path: string) => {
			mkdirSync(join(path, "vendor", "bundle", "ruby"), { recursive: true });
			writeFileSync(join(path, "vendor", "bundle", "ruby", "rake.rb"), "gem\n");
		};
		commitFiles({ Gemfile: "source 'https://rubygems.org'\n", "Gemfile.lock": "GEM\n" }, "gems");
		const first = worktree();
		const initialize = ["bundle install"];
		const found = await cache().keyFor(first, { initialize });
		const key = "key" in found ? found.key : "";
		bundle(first);
		expect(await cache().save(key, first, repo, "main")).toMatchObject({ saved: true, folders: ["vendor/bundle"] });

		const linked = worktree();
		expect(await cache().restore(key, linked)).toEqual({
			key,
			folders: [{ path: "vendor/bundle", placement: "linked" }],
		});
		expect(lstatSync(join(linked, "vendor", "bundle")).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(linked, "vendor", "bundle", "ruby", "rake.rb"), "utf8")).toBe("gem\n");
		// Read only: a task cannot change the gems the next task links to.
		expect(() => writeFileSync(join(linked, "vendor", "bundle", "ruby", "rake.rb"), "poisoned\n")).toThrow();
		expect(() => writeFileSync(join(linked, "vendor", "bundle", "ruby", "new.rb"), "poisoned\n")).toThrow();
		expect(git(linked, "status", "--porcelain")).toBe("");
		// While a worktree links to it, the entry outlives any cap.
		expect(await cache({ maxBytes: 1 }).evict()).toEqual([]);
		expect(existsSync(join(cacheDir, key))).toBe(true);

		// A pattern for folders only does not match a link, so git would commit it: the gems are copied instead.
		commitFiles({ ".gitignore": "node_modules\nvendor/bundle/\n" }, "folder-only pattern");
		const copied = worktree();
		const again = await cache().keyFor(copied, { initialize });
		const copiedKey = "key" in again ? again.key : "";
		expect(copiedKey).toBe(key);
		expect(await cache().restore(key, copied)).toEqual({
			key,
			folders: [{ path: "vendor/bundle", placement: "copied" }],
		});
		expect(lstatSync(join(copied, "vendor", "bundle")).isSymbolicLink()).toBe(false);
		writeFileSync(join(copied, "vendor", "bundle", "ruby", "rake.rb"), "the task's own copy\n");
		expect(readFileSync(join(cacheDir, key, "files", "vendor", "bundle", "ruby", "rake.rb"), "utf8")).toBe("gem\n");

		// Once no worktree links to it, it can go.
		rmSync(join(linked, "vendor", "bundle"));
		expect(await cache({ maxBytes: 1 }).evict()).toEqual([key]);
	});

	it("rewrites a copied virtual environment's own paths to the worktree it is copied into", async () => {
		commitFiles({ "uv.lock": "version = 1\n", "pyproject.toml": "[project]\nname = 'x'\n" }, "python");
		const first = worktree();
		const found = await cache().keyFor(first, { initialize: ["uv sync"] });
		const key = "key" in found ? found.key : "";
		const venv = join(first, ".venv");
		mkdirSync(join(venv, "bin"), { recursive: true });
		mkdirSync(join(venv, "lib", "python3.12", "site-packages"), { recursive: true });
		writeFileSync(join(venv, "bin", "pytest"), `#!${venv}/bin/python\nimport pytest\n`, { mode: 0o755 });
		writeFileSync(join(venv, "bin", "activate"), `VIRTUAL_ENV="${venv}"\n`);
		writeFileSync(join(venv, "lib", "python3.12", "site-packages", "_x.pth"), `${first}/src\n`);
		expect(await cache().save(key, first, repo, "main")).toMatchObject({ saved: true });

		const second = worktree();
		expect(await cache().restore(key, second)).toMatchObject({ folders: [{ path: ".venv", placement: "copied" }] });
		expect(readFileSync(join(second, ".venv", "bin", "pytest"), "utf8")).toBe(
			`#!${second}/.venv/bin/python\nimport pytest\n`,
		);
		expect(lstatSync(join(second, ".venv", "bin", "pytest")).mode & 0o111).not.toBe(0);
		expect(readFileSync(join(second, ".venv", "bin", "activate"), "utf8")).toBe(`VIRTUAL_ENV="${second}/.venv"\n`);
		expect(readFileSync(join(second, ".venv", "lib", "python3.12", "site-packages", "_x.pth"), "utf8")).toBe(
			`${second}/src\n`,
		);
	});
});

describe("runSupervisor with the dependency cache", () => {
	let root: string;
	let repo: string;

	beforeEach(() => {
		root = realpathSync(scratch("dependency-cache-run-"));
		repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, ".gitignore"), "node_modules\n");
		writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "lockfile");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("installs in the first task's worktree, and the next task takes the kept install instead", async () => {
		// A stand-in for npm that installs nothing, and says each time it runs.
		const bin = join(root, "bin");
		mkdirSync(bin);
		const installs = join(root, "installs.log");
		writeFileSync(
			join(bin, "npm"),
			`#!/bin/sh\necho "$1 $(basename "$PWD")" >> "${installs}"\nmkdir -p node_modules/left-pad && echo ok > node_modules/left-pad/index.js\n`,
			{ mode: 0o755 },
		);
		const store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
		const first = await store.addTask({ title: "First", brief: "First" });
		const second = await store.addTask({ title: "Second", brief: "Second" });
		const seen: string[] = [];
		const runner: TaskRunner = {
			async run({ cwd, task }: RunRequest): Promise<RunResult> {
				seen.push(readFileSync(join(cwd, "node_modules", "left-pad", "index.js"), "utf8").trim());
				writeFileSync(join(cwd, `${task.id}.txt`), "done\n");
				return {};
			},
		};
		const logs: string[] = [];

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: { initialize: ["npm ci"], maintenance: [], gates: ["test -f node_modules/left-pad/index.js"] },
			worktreesDir: join(root, "worktrees"),
			dependencyCache: new DependencyCache({ dir: join(root, "agent", "cache"), repository: repo }),
			env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
			log: (line) => logs.push(line),
		});

		expect(summary.verified).toBe(2);
		expect(seen).toEqual(["ok", "ok"]);
		// npm ran for the first task's worktree and for each clean checkout, never for the second task's worktree.
		const lines = readFileSync(installs, "utf8").trim().split("\n");
		expect(lines).toContain(`ci ${first.task.id}`);
		expect(lines).not.toContain(`ci ${second.task.id}`);
		expect(logs).toContain(
			`${first.task.id} kept its dependencies in the cache for the next task: node_modules (0.0 MB)`,
		);
		expect(logs).toContain(
			`${second.task.id} took its dependencies from the cache instead of running initialize: node_modules (copied)`,
		);
	});
});

/** Makes a tree writable again so it can be removed. */
function chmodTree(path: string): void {
	const info = lstatSync(path);
	if (info.isSymbolicLink()) return;
	chmodSync(path, info.isDirectory() ? 0o755 : 0o644);
	if (info.isDirectory()) {
		for (const name of readdirSync(path)) chmodTree(join(path, name));
	}
}
