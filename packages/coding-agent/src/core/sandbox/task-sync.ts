/**
 * How a queue task's work comes back from its E2B sandbox (D-89). After every kernel cell, and once more when the
 * attempt ends, a small script in the sandbox lists each file that differs from where the attempt started, with its
 * git blob hash; this machine fetches the ones whose hash it has not written yet and mirrors them into the task's
 * worktree. The worktree here then always holds the agent's work, so everything that reads it (the turn checkpoints,
 * BLOCKED.md, the request check, the supervisor's commit and pull request) works as it does without a sandbox.
 *
 * What comes back is held to the worktree: no absolute path, no `..`, nothing in `.git`, no write through a symlink,
 * and a symlink only when it points inside the worktree. Files git ignores never come back.
 */

import { chmod, lstat, mkdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, posix, sep } from "node:path";

/**
 * Runs in the sandbox: `python sync.py <repo> <state dir> <extras.json>`. It reports every path that differs from the
 * baseline commit, and every path it reported before, so a file put back as it was is mirrored back too. Python 3.9 or
 * later, standard library only.
 */
export const SYNC_SCRIPT = String.raw`
import json, os, subprocess, sys

repo, state, extras_path = sys.argv[1], sys.argv[2], sys.argv[3]

def git(args, data=None):
    return subprocess.run(["git", "-C", repo, "-c", "core.quotepath=off"] + args, input=data,
                          check=True, capture_output=True).stdout

def paths(raw):
    return [p for p in raw.decode("utf-8", "surrogateescape").split("\0") if p and not p.endswith("/")]

with open(os.path.join(state, "baseline")) as handle:
    baseline = handle.read().strip()
changed = set(paths(git(["diff", "--name-only", "-z", "--no-renames", baseline, "--"])))
changed |= set(paths(git(["ls-files", "-o", "--exclude-standard", "-z"])))
reported_path = os.path.join(state, "reported")
try:
    with open(reported_path, encoding="utf-8", errors="surrogateescape") as handle:
        reported = set(p for p in handle.read().split("\0") if p)
except FileNotFoundError:
    reported = set()
everything = sorted(changed | reported)
entries, files = [], []
for path in everything:
    try:
        path.encode("utf-8")
    except UnicodeEncodeError:
        continue
    full = os.path.join(repo, path)
    if os.path.islink(full):
        entries.append({"path": path, "kind": "link", "target": os.readlink(full)})
    elif os.path.isfile(full):
        files.append(path)
        entries.append({"path": path, "kind": "file", "mode": 493 if os.access(full, os.X_OK) else 420,
                        "size": os.path.getsize(full)})
    elif not os.path.exists(full):
        entries.append({"path": path, "kind": "gone"})
if files:
    shas = git(["hash-object", "--no-filters", "--stdin-paths"], ("\n".join(files) + "\n").encode()).decode().split()
    by_path = dict(zip(files, shas))
    for entry in entries:
        if entry["kind"] == "file":
            entry["sha"] = by_path.get(entry["path"], "")
extras = []
with open(extras_path) as handle:
    for path in json.load(handle):
        if os.path.isfile(path):
            out = subprocess.run(["git", "hash-object", "--no-filters", path], check=True, capture_output=True)
            extras.append({"path": path, "sha": out.stdout.decode().strip()})
with open(reported_path, "w", encoding="utf-8", errors="surrogateescape") as handle:
    handle.write("\0".join(sorted(set(everything))))
print(json.dumps({"entries": entries, "extras": extras}))
`;

export type SyncEntry =
	| { path: string; kind: "file"; mode: number; size: number; sha: string }
	| { path: string; kind: "link"; target: string }
	| { path: string; kind: "gone" };

export interface SyncListing {
	entries: SyncEntry[];
	extras: Array<{ path: string; sha: string }>;
}

/** The largest single file that comes back. A bigger one is left in the sandbox, and said so. */
export const MAX_SYNCED_FILE_BYTES = 100 * 1024 * 1024;

/** Reads the script's output. Anything that is not its shape is an error, never a partial mirror. */
export function parseSyncListing(output: string): SyncListing {
	const line = output.trim().split("\n").at(-1) ?? "";
	const value: unknown = JSON.parse(line);
	if (typeof value !== "object" || value === null || !Array.isArray((value as SyncListing).entries)) {
		throw new Error("the sandbox's list of changed files was not readable");
	}
	const listing = value as { entries: unknown[]; extras?: unknown[] };
	const entries: SyncEntry[] = [];
	for (const raw of listing.entries) {
		const entry = raw as Record<string, unknown>;
		if (typeof entry.path !== "string") continue;
		if (entry.kind === "file" && typeof entry.sha === "string" && typeof entry.size === "number") {
			entries.push({
				path: entry.path,
				kind: "file",
				mode: entry.mode === 493 ? 0o755 : 0o644,
				size: entry.size,
				sha: entry.sha,
			});
		} else if (entry.kind === "link" && typeof entry.target === "string") {
			entries.push({ path: entry.path, kind: "link", target: entry.target });
		} else if (entry.kind === "gone") {
			entries.push({ path: entry.path, kind: "gone" });
		}
	}
	const extras = (listing.extras ?? []).flatMap((raw) => {
		const extra = raw as Record<string, unknown>;
		return typeof extra.path === "string" && typeof extra.sha === "string"
			? [{ path: extra.path, sha: extra.sha }]
			: [];
	});
	return { entries, extras };
}

/** Why a path may not come back into the worktree, or undefined when it may. */
export function refusedPath(path: string): string | undefined {
	if (!path || path.includes("\0") || isAbsolute(path) || path.startsWith("/") || path.includes("\\")) {
		return "it is not a path inside the worktree";
	}
	const parts = path.split("/");
	if (parts.some((part) => part === ".." || part === "." || part === "")) {
		return "it is not a path inside the worktree";
	}
	if (parts.some((part) => part.toLowerCase() === ".git")) {
		return "it is inside .git";
	}
	return undefined;
}

/** Whether a symlink at `path` pointing at `target` stays inside the worktree. */
export function linkStaysInside(path: string, target: string): boolean {
	if (!target || isAbsolute(target) || target.includes("\0")) return false;
	const resolved = posix.normalize(posix.join(posix.dirname(path), target));
	return !resolved.startsWith("../") && resolved !== ".." && !resolved.startsWith("/");
}

/**
 * Mirrors the listing into `worktree`, fetching each file whose hash differs from what was written before. `written`
 * maps a path to what was last written there, and is updated. Returns the lines worth logging: what was left out.
 */
export async function applySyncListing(
	worktree: string,
	listing: SyncListing,
	written: Map<string, string>,
	fetchFile: (path: string) => Promise<Uint8Array>,
): Promise<string[]> {
	const notes: string[] = [];
	for (const entry of listing.entries) {
		const refused = refusedPath(entry.path);
		if (refused) {
			notes.push(`left ${JSON.stringify(entry.path)} in the sandbox: ${refused}`);
			continue;
		}
		const state =
			entry.kind === "file"
				? `file:${entry.sha}:${entry.mode}`
				: entry.kind === "link"
					? `link:${entry.target}`
					: "gone";
		if (written.get(entry.path) === state) continue;
		if (entry.kind === "file" && entry.size > MAX_SYNCED_FILE_BYTES) {
			notes.push(`left ${entry.path} in the sandbox: it is over ${MAX_SYNCED_FILE_BYTES / 1024 / 1024} MB`);
			continue;
		}
		if (entry.kind === "link" && !linkStaysInside(entry.path, entry.target)) {
			notes.push(`left the link ${entry.path} in the sandbox: it points outside the worktree`);
			continue;
		}
		const local = join(worktree, ...entry.path.split("/"));
		if (entry.kind === "gone") {
			const existing = await lstat(local).catch(() => undefined);
			if (existing && !existing.isDirectory() && (await parentsAreDirectories(worktree, entry.path))) {
				await unlink(local);
			}
			written.set(entry.path, state);
			continue;
		}
		if (!(await prepareParents(worktree, entry.path))) {
			notes.push(`left ${entry.path} in the sandbox: a folder on its way is a link here`);
			continue;
		}
		const existing = await lstat(local).catch(() => undefined);
		if (existing?.isDirectory()) {
			await rm(local, { recursive: true, force: true });
		} else if (existing) {
			await unlink(local);
		}
		if (entry.kind === "link") {
			await symlink(entry.target, local);
		} else {
			await writeFile(local, await fetchFile(entry.path), { mode: entry.mode });
			await chmod(local, entry.mode);
		}
		written.set(entry.path, state);
	}
	return notes;
}

/** Makes the folders on the way to `path`, each a real folder inside the worktree. False when one is a link. */
async function prepareParents(worktree: string, path: string): Promise<boolean> {
	let current = worktree;
	for (const part of path.split("/").slice(0, -1)) {
		current = join(current, part);
		const existing = await lstat(current).catch(() => undefined);
		if (!existing) {
			await mkdir(current);
		} else if (existing.isSymbolicLink()) {
			return false;
		} else if (!existing.isDirectory()) {
			await unlink(current);
			await mkdir(current);
		}
	}
	return normalize(dirname(join(worktree, path))).startsWith(normalize(worktree) + sep) || dirname(path) === ".";
}

async function parentsAreDirectories(worktree: string, path: string): Promise<boolean> {
	let current = worktree;
	for (const part of path.split("/").slice(0, -1)) {
		current = join(current, part);
		const existing = await lstat(current).catch(() => undefined);
		if (!existing?.isDirectory() || existing.isSymbolicLink()) return false;
	}
	return true;
}
