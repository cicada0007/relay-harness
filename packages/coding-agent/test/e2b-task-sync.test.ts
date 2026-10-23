/**
 * D-89: how a queue task's work comes back from its E2B sandbox. The script runs here for real, with this machine's
 * python3, against a real git repository standing in for the sandbox's copy; the listing is then mirrored into another
 * folder standing in for the task's worktree, with every refusal the mirror holds to.
 */

import { execFileSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	applySyncListing,
	linkStaysInside,
	parseSyncListing,
	refusedPath,
	SYNC_SCRIPT,
	type SyncListing,
} from "../src/core/sandbox/task-sync.js";

function hasPython(): boolean {
	try {
		execFileSync("python3", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

describe.skipIf(!hasPython())("the bring-back from a task's sandbox (D-89)", () => {
	let root: string;
	let sandbox: string;
	let state: string;
	let worktree: string;
	const written = new Map<string, string>();

	function git(...args: string[]): string {
		return execFileSync("git", args, {
			cwd: sandbox,
			encoding: "utf8",
			env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
		}).trim();
	}

	function list(): SyncListing {
		const output = execFileSync("python3", [join(state, "sync.py"), sandbox, state, join(state, "extras.json")], {
			encoding: "utf8",
			env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
		});
		return parseSyncListing(output);
	}

	async function bringBack(): Promise<string[]> {
		return applySyncListing(worktree, list(), written, async (path) => readFileSync(join(sandbox, path)));
	}

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "e2b-sync-"));
		sandbox = join(root, "sandbox");
		state = join(root, "state");
		worktree = join(root, "worktree");
		written.clear();
		mkdirSync(sandbox);
		mkdirSync(state);
		git("init", "-q");
		writeFileSync(join(sandbox, "kept.txt"), "kept\n");
		writeFileSync(join(sandbox, "edited.txt"), "before\n");
		writeFileSync(join(sandbox, "removed.txt"), "removed\n");
		writeFileSync(join(sandbox, ".gitignore"), "node_modules/\n*.log\n");
		git("add", "-A");
		git("-c", "user.name=relay", "-c", "user.email=relay@localhost", "commit", "-q", "-m", "base");
		writeFileSync(join(state, "baseline"), `${git("rev-parse", "HEAD")}\n`);
		writeFileSync(join(state, "extras.json"), "[]");
		writeFileSync(join(state, "sync.py"), SYNC_SCRIPT);
		// The worktree here starts as the sandbox did.
		mkdirSync(worktree);
		for (const name of ["kept.txt", "edited.txt", "removed.txt", ".gitignore"]) {
			writeFileSync(join(worktree, name), readFileSync(join(sandbox, name)));
		}
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("brings back edits, new files, deletions, modes and links, and leaves ignored files behind", async () => {
		writeFileSync(join(sandbox, "edited.txt"), "after\n");
		mkdirSync(join(sandbox, "src", "deep"), { recursive: true });
		writeFileSync(join(sandbox, "src", "deep", "new.ts"), "export const x = 1;\n");
		writeFileSync(join(sandbox, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
		unlinkSync(join(sandbox, "removed.txt"));
		symlinkSync("src/deep/new.ts", join(sandbox, "link.ts"));
		mkdirSync(join(sandbox, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(sandbox, "node_modules", "pkg", "index.js"), "ignored\n");
		writeFileSync(join(sandbox, "debug.log"), "ignored\n");
		writeFileSync(join(sandbox, "BLOCKED.md"), "a credential is missing\n");

		expect(await bringBack()).toEqual([]);

		expect(readFileSync(join(worktree, "edited.txt"), "utf8")).toBe("after\n");
		expect(readFileSync(join(worktree, "src", "deep", "new.ts"), "utf8")).toBe("export const x = 1;\n");
		expect(statSync(join(worktree, "run.sh")).mode & 0o777).toBe(0o755);
		expect(existsSync(join(worktree, "removed.txt"))).toBe(false);
		expect(readlinkSync(join(worktree, "link.ts"))).toBe("src/deep/new.ts");
		expect(existsSync(join(worktree, "node_modules"))).toBe(false);
		expect(existsSync(join(worktree, "debug.log"))).toBe(false);
		expect(readFileSync(join(worktree, "BLOCKED.md"), "utf8")).toBe("a credential is missing\n");
		expect(readFileSync(join(worktree, "kept.txt"), "utf8")).toBe("kept\n");
	});

	it("fetches only what changed since the last bring-back, and puts back a file the agent restored", async () => {
		writeFileSync(join(sandbox, "edited.txt"), "after\n");
		const fetched: string[] = [];
		const fetch = async (path: string) => {
			fetched.push(path);
			return readFileSync(join(sandbox, path));
		};
		await applySyncListing(worktree, list(), written, fetch);
		await applySyncListing(worktree, list(), written, fetch);
		expect(fetched).toEqual(["edited.txt"]);

		// The agent puts the file back as it was: git no longer lists it, and the worktree here follows anyway.
		writeFileSync(join(sandbox, "edited.txt"), "before\n");
		await applySyncListing(worktree, list(), written, fetch);
		expect(readFileSync(join(worktree, "edited.txt"), "utf8")).toBe("before\n");
		expect(fetched).toEqual(["edited.txt", "edited.txt"]);
	});

	it("follows the agent's own commits in the sandbox: changes are read against where the attempt started", async () => {
		writeFileSync(join(sandbox, "committed.txt"), "committed\n");
		git("add", "-A");
		git("-c", "user.name=agent", "-c", "user.email=agent@localhost", "commit", "-q", "-m", "agent commit");
		await bringBack();
		expect(readFileSync(join(worktree, "committed.txt"), "utf8")).toBe("committed\n");
	});

	it("leaves a link that points outside the worktree in the sandbox, and never writes through a link here", async () => {
		symlinkSync("/etc/passwd", join(sandbox, "escape"));
		symlinkSync("../../outside", join(sandbox, "up"));
		// Here, a folder on the way has become a link to somewhere else.
		mkdirSync(join(root, "elsewhere"));
		symlinkSync(join(root, "elsewhere"), join(worktree, "dir"));
		mkdirSync(join(sandbox, "dir"));
		writeFileSync(join(sandbox, "dir", "file.txt"), "through a link\n");

		const notes = await bringBack();

		expect(notes).toEqual(
			expect.arrayContaining([
				"left dir/file.txt in the sandbox: a folder on its way is a link here",
				"left the link escape in the sandbox: it points outside the worktree",
				"left the link up in the sandbox: it points outside the worktree",
			]),
		);
		expect(existsSync(join(worktree, "escape"))).toBe(false);
		expect(existsSync(join(root, "elsewhere", "file.txt"))).toBe(false);
		expect(lstatSync(join(worktree, "dir")).isSymbolicLink()).toBe(true);
	});

	it("refuses paths outside the worktree and inside .git, whatever the listing says", async () => {
		const notes = await applySyncListing(
			worktree,
			{
				entries: [
					{ path: "../outside.txt", kind: "file", mode: 0o644, size: 3, sha: "a" },
					{ path: "/etc/hosts", kind: "file", mode: 0o644, size: 3, sha: "b" },
					{ path: ".git/hooks/pre-commit", kind: "file", mode: 0o755, size: 3, sha: "c" },
					{ path: "sub/.GIT/config", kind: "file", mode: 0o644, size: 3, sha: "d" },
				],
				extras: [],
			},
			written,
			async () => new TextEncoder().encode("bad"),
		);
		expect(notes).toHaveLength(4);
		expect(existsSync(join(root, "outside.txt"))).toBe(false);
		expect(existsSync(join(worktree, ".git"))).toBe(false);
		expect(existsSync(join(worktree, "sub"))).toBe(false);
	});

	it("checks paths and links by their words alone", () => {
		expect(refusedPath("src/a.ts")).toBeUndefined();
		expect(refusedPath("a/../b")).toBeDefined();
		expect(refusedPath("./a")).toBeDefined();
		expect(refusedPath("a\\b")).toBeDefined();
		expect(linkStaysInside("a/b/link", "../c")).toBe(true);
		expect(linkStaysInside("a/link", "../../c")).toBe(false);
		expect(linkStaysInside("link", "/abs")).toBe(false);
	});

	it("reads only the script's shape, and nothing else, from its output", () => {
		expect(() => parseSyncListing("not json")).toThrow();
		expect(() => parseSyncListing('{"files": []}')).toThrow(/not readable/);
		expect(parseSyncListing('noise\n{"entries":[{"path":"a","kind":"weird"}],"extras":[]}')).toEqual({
			entries: [],
			extras: [],
		});
	});
});
