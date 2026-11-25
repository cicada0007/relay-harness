import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isGeneratedPath } from "../src/generated-paths.js";
import { commitAll } from "../src/git.js";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function write(root: string, path: string, text = "x\n"): void {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
}

describe("files a run leaves behind", () => {
	it("names the byproducts of running code, at any depth, and nothing a person wrote", () => {
		for (const path of [
			"__pycache__/calc.cpython-311.pyc",
			"pkg/sub/__pycache__/x.pyc",
			"stray.pyc",
			".pytest_cache/v/cache/lastfailed",
			"node_modules/left-pad/index.js",
			".coverage",
			".coverage.host.1234",
			"docs/.DS_Store",
		])
			expect(isGeneratedPath(path), path).toBe(true);
		for (const path of ["calc.py", "test_calc.py", "pycache.md", "src/coverage.ts", "node_modules.md"])
			expect(isGeneratedPath(path), path).toBe(false);
	});

	it("commits a task's work without them, though the repository has no .gitignore", async () => {
		const root = mkdtempSync(join(tmpdir(), "relay-generated-"));
		dirs.push(root);
		git(root, "init", "-q", "-b", "main");
		git(root, "config", "user.email", "t@example.com");
		git(root, "config", "user.name", "t");
		write(root, "calc.py", "def add(a, b):\n    return a + b\n");
		git(root, "add", "-A");
		git(root, "commit", "-qm", "init");

		write(root, "calc.py", "def add(a, b):\n    return b + a\n");
		write(root, "test_calc.py", "def test_add():\n    assert True\n");
		for (const path of [
			"__pycache__/calc.cpython-311.pyc",
			"pkg/__pycache__/x.cpython-311.pyc",
			"stray.pyc",
			".pytest_cache/v/cache/lastfailed",
			"node_modules/left-pad/index.js",
			".coverage",
			".coverage.host.1234",
		])
			write(root, path);

		expect(await commitAll(root, "task work")).toBeDefined();
		expect(git(root, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual([
			"calc.py",
			"test_calc.py",
		]);
	});
});
