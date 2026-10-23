/**
 * THE DEPENDENCY CACHE (LOGIN_BUILD §5.5, REPO-10).
 *
 * Every task gets a fresh worktree, and every fresh worktree runs `initialize`, which for most repositories is a full
 * dependency install. The cache keeps what that install left in a task worktree — `node_modules`, `.venv`, bundler's
 * `vendor/bundle` — and hands it to the next worktree whose install would come out the same, instead of installing
 * again.
 *
 * ── WHAT A KEY COVERS ──
 *
 * An entry lives at `<agent dir>/cache/<key>`, the key a SHA-256 of:
 * - the lockfiles, and the manifests and install settings beside them, at the root and in the working directory — the
 *   same lockfiles that key a repository's sandbox template (D-50), so a changed lockfile misses both;
 * - `initialize` and the working directory;
 * - the repository. An install runs the repository's own scripts, so what it leaves is the repository's to trust, and
 *   an entry never serves another repository, however alike their lockfiles are;
 * - this machine: its platform and architecture, the blueprint's runtime, and the runtime's version as found here,
 *   since native modules are built for one.
 *
 * ── WHEN IT IS USED ──
 *
 * Only when skipping `initialize` loses nothing:
 * - every `initialize` command is a plain dependency install (`npm ci`, `pnpm install`, `uv sync`...), so nothing but
 *   the dependency folders comes of it;
 * - an entry is filled only from a worktree still at the queue's base commit, never from a task's own branch, whose
 *   files an agent wrote;
 * - and only when the install left nothing else: no tracked file changed, nothing new outside the dependency folders.
 *   A `prepare` script that builds a workspace package, say, keeps the repository out of the cache, because a cached
 *   `node_modules` without that build would not be what `initialize` makes.
 * `maintenance` still runs before every attempt, cache or not.
 *
 * ── HOW A WORKTREE GETS IT ──
 *
 * Copied, where a link would break the tool, and linked where it would not:
 * - `node_modules` is copied: Node resolves a module through a link to where it really is, so workspace links and peer
 *   dependencies would resolve inside the cache, and an install in the task would write into the cache.
 * - `.venv` is copied, and the copy's own paths rewritten: a virtual environment's scripts and `.pth` files name the
 *   folder it was made in.
 * - `vendor/bundle` is linked, to an entry that is read only, so a task can read its gems and cannot change them for
 *   the next. When git would not ignore the link, it is copied instead, so the link can never be committed. The entry
 *   notes each worktree that links to it, and is not evicted while one still does.
 * A copy is a copy-on-write clone where the disk has them (`cp -c` on macOS, `--reflink=auto` on Linux), so it costs
 * little time or space, and it is the task's own: nothing it does reaches the cache.
 *
 * ── BOUNDED ──
 *
 * Entries are kept to a size cap, 10 GB unless set, the least recently used going first. An entry larger than the cap
 * is not kept at all. Once an entry is in place its folders are never written to; only its time of last use and its
 * notes of links change.
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
	chmod,
	cp,
	lstat,
	mkdir,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { commitOf, headCommit, ignoredPaths, isIgnored, workingTreeChanges } from "./git.js";

const execFileAsync = promisify(execFile);

/** Files whose contents decide what `initialize` installs (D-50). They key the sandbox template as well. */
export const LOCKFILES = [
	"package-lock.json",
	"npm-shrinkwrap.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"bun.lock",
	"bun.lockb",
	"uv.lock",
	"poetry.lock",
	"Pipfile.lock",
	"requirements.txt",
	"go.sum",
	"Cargo.lock",
	"Gemfile.lock",
];

/** Beside the lockfiles, what else an install reads: manifests and the package managers' own settings. */
const INSTALL_INPUTS = [
	"package.json",
	".npmrc",
	".yarnrc",
	".yarnrc.yml",
	"pnpm-workspace.yaml",
	"pyproject.toml",
	"Pipfile",
	"uv.toml",
	"poetry.toml",
	".python-version",
	"Gemfile",
	".bundle/config",
];

/** Bumped when what an entry holds or how its key is made changes, so older entries stop matching. */
export const CACHE_RECIPE = 1;

/** How much the cache may hold unless a setting says otherwise. */
export const DEFAULT_CACHE_MAX_BYTES = 10 * 1024 ** 3;

/** An unfinished fill older than this was left by a run that died, and is removed. */
const STALE_STAGING_MS = 24 * 60 * 60 * 1000;

const COPY_TIMEOUT_MS = 10 * 60 * 1000;

/** The only commands an `initialize` may hold for the cache to stand in for it: the package managers' installs. */
const INSTALL_COMMAND =
	/^(?:npm (?:ci|install|i)|pnpm (?:install|i)|yarn(?: install)?|bun (?:install|i)|uv sync|poetry install|pdm (?:install|sync)|pipenv (?:install|sync)|bundle install)(?: +--?[\w.=:@/-]+)*$/u;

/** How a worktree gets a cached folder. */
export type Placement = "copied" | "linked";

interface VendorRule {
	/** Whether a path, relative to the worktree's root with no trailing slash, is this kind of folder. */
	matches: (path: string) => boolean;
	/** Whether a link to a read-only entry works for the tools that use the folder. */
	linkable: boolean;
	/** Whether the folder names its own path, which a copy must rewrite. */
	namesItsPath: boolean;
	/** Folders inside it that are tools' caches rather than installed dependencies, and are not kept. */
	skip?: string[];
}

const VENDOR_RULES: readonly VendorRule[] = [
	{ matches: (path) => lastSegment(path) === "node_modules", linkable: false, namesItsPath: false, skip: [".cache"] },
	{ matches: (path) => lastSegment(path) === ".venv", linkable: false, namesItsPath: true },
	{
		matches: (path) => path === "vendor/bundle" || path.endsWith("/vendor/bundle"),
		linkable: true,
		namesItsPath: false,
	},
];

/** What an entry's `entry.json` records. */
interface EntryRecord {
	recipe: number;
	key: string;
	/** The repository the entry belongs to, as the cache was told it. */
	repository: string;
	createdAt: number;
	lastUsedAt: number;
	/** Bytes, as the files' sizes add up. */
	size: number;
	/** The folders, relative to the worktree's root. */
	folders: string[];
	/** The worktree the folders were copied from, as each path it may have written into them spells it. */
	origins: string[];
}

export interface DependencyCacheOptions {
	/** Where entries live: `<agent dir>/cache`. */
	dir: string;
	/** The repository every entry is keyed by, and checked against when it is used. */
	repository: string;
	/** The blueprint's runtime, as `node 22`. */
	runtime?: string;
	/** The runtime's version as this machine has it, when it was asked: `node v22.23.1`. */
	machine?: string;
	/** The cap, in bytes. */
	maxBytes?: number;
	/** Copies a folder, with its links as links. Tests replace it; the default clones where the disk can. */
	copy?: (from: string, to: string) => Promise<void>;
	now?: () => number;
}

/** Why the cache cannot stand in for a worktree's `initialize`, or the key it would use. */
export type CacheKey = { key: string } | { unusable: string };

export interface CacheRestore {
	key: string;
	/** Each folder the worktree got, and how. */
	folders: Array<{ path: string; placement: Placement }>;
}

export type CacheSave =
	| { saved: true; key: string; size: number; folders: string[] }
	| { saved: false; reason: string };

export class DependencyCache {
	private readonly maxBytes: number;
	private readonly now: () => number;
	private readonly copyFolder: (from: string, to: string) => Promise<void>;

	constructor(private readonly options: DependencyCacheOptions) {
		this.maxBytes = options.maxBytes ?? DEFAULT_CACHE_MAX_BYTES;
		this.now = options.now ?? Date.now;
		this.copyFolder = options.copy ?? copyTree;
	}

	/**
	 * The key for a worktree as it is on disk now, before `initialize` runs in it; or why the cache cannot stand in for
	 * its `initialize`.
	 */
	async keyFor(
		worktree: string,
		commands: { initialize: readonly string[]; workingDirectory?: string },
	): Promise<CacheKey> {
		const parts = commands.initialize.flatMap((command) => command.split("&&").map((part) => part.trim()));
		const notInstall = parts.find((part) => !INSTALL_COMMAND.test(part));
		if (notInstall !== undefined) {
			return { unusable: `initialize runs \`${notInstall}\`, which is not only a dependency install` };
		}
		const hash = createHash("sha256");
		hash.update(
			JSON.stringify({
				recipe: CACHE_RECIPE,
				repository: this.options.repository,
				platform: process.platform,
				arch: process.arch,
				runtime: this.options.runtime ?? "",
				machine: this.options.machine ?? "",
				initialize: commands.initialize,
				workingDirectory: commands.workingDirectory ?? "",
			}),
		);
		const prefix = commands.workingDirectory ? `${commands.workingDirectory.replace(/^\/+|\/+$/gu, "")}/` : "";
		let lockfiles = 0;
		for (const name of [...LOCKFILES, ...INSTALL_INPUTS]) {
			for (const path of new Set([name, `${prefix}${name}`])) {
				const content = await readFile(join(worktree, path)).catch(() => undefined);
				if (content !== undefined) {
					lockfiles += LOCKFILES.includes(name) ? 1 : 0;
					hash.update(`\n${path}\n`).update(content);
				}
			}
		}
		if (lockfiles === 0) {
			// Without a lockfile the same manifest can install something different tomorrow.
			return { unusable: "the repository has no lockfile, so the same install can come out differently" };
		}
		return { key: hash.digest("hex") };
	}

	/**
	 * Puts the entry's folders into a fresh worktree. Undefined when there is no entry, or when it could not be used; the
	 * worktree is then as it was, and `initialize` runs.
	 */
	async restore(key: string, worktree: string): Promise<CacheRestore | undefined> {
		const entry = join(this.options.dir, key);
		const record = await readEntry(entry);
		if (!record || record.key !== key || record.repository !== this.options.repository) {
			return undefined;
		}
		const placed: string[] = [];
		const folders: CacheRestore["folders"] = [];
		// Copies are made beside the worktree and moved in whole: one cut short by a run that dies is never left inside
		// it, where git would see it and a task's commit would carry it.
		const restoring = `${worktree}.relay-restoring`;
		await removeEntry(restoring);
		try {
			for (const folder of record.folders) {
				const rule = ruleFor(folder);
				const target = join(worktree, folder);
				if (!rule || (await exists(target))) {
					throw new Error(`${folder} is already in the task's copy of the repository`);
				}
				await mkdir(dirname(target), { recursive: true });
				const source = join(entry, "files", folder);
				placed.push(target);
				if (rule.linkable) {
					await symlink(source, target, "dir");
					if (await isIgnored(worktree, folder)) {
						await noteLink(entry, target);
						folders.push({ path: folder, placement: "linked" });
						continue;
					}
					// Git would see the link, and a task's commit would carry it.
					await rm(target, { force: true });
				}
				const partial = join(restoring, folder);
				await mkdir(dirname(partial), { recursive: true });
				await this.copyFolder(source, partial);
				// Read-only in the entry, so the task's own copy is made writable again.
				if (rule.linkable) {
					await makeWritable(partial);
				}
				if (rule.namesItsPath) {
					await rewritePaths(partial, record.origins, await realpath(worktree));
				}
				await rename(partial, target);
				folders.push({ path: folder, placement: "copied" });
			}
		} catch {
			for (const path of placed.reverse()) {
				await rm(path, { recursive: true, force: true }).catch(() => undefined);
			}
			return undefined;
		} finally {
			await removeEntry(restoring).catch(() => undefined);
		}
		await writeEntry(entry, { ...record, lastUsedAt: this.now() }).catch(() => undefined);
		return { key, folders };
	}

	/**
	 * Keeps what `initialize` left in a worktree still at `baseCommit`, under the key taken before it ran. Says why when it
	 * keeps nothing.
	 */
	async save(key: string, worktree: string, repo: string, base: string): Promise<CacheSave> {
		const entry = join(this.options.dir, key);
		if (existsSync(join(entry, ENTRY_FILE))) {
			return { saved: false, reason: "the cache already has it" };
		}
		const [head, baseCommit] = await Promise.all([headCommit(worktree), commitOf(repo, base)]);
		if (!baseCommit || head !== baseCommit) {
			return {
				saved: false,
				reason: `the task's branch is no longer at ${base}, and only an install of ${base} is kept`,
			};
		}
		if ((await workingTreeChanges(worktree)) > 0) {
			return { saved: false, reason: "initialize changed files git tracks or does not ignore" };
		}
		const ignored = (await ignoredPaths(worktree)).map((path) => path.replace(/\/+$/u, ""));
		const others = ignored.filter((path) => !ruleFor(path));
		if (others.length > 0) {
			return {
				saved: false,
				reason: `initialize also wrote ${others.slice(0, 3).join(", ")}${others.length > 3 ? " and more" : ""}, which the cache would not bring back`,
			};
		}
		const folders = ignored.filter((path) => ruleFor(path));
		if (folders.length === 0) {
			return { saved: false, reason: "initialize left no dependency folder in the task's copy of the repository" };
		}
		// Measured before anything is copied, so an install larger than the cap never fills the disk on its way out.
		const origins = [...new Set([worktree, await realpath(worktree)])];
		let size = 0;
		for (const folder of folders) {
			const measured = await measure(join(worktree, folder), ruleFor(folder)?.skip ?? [], origins);
			if (measured.linkInto) {
				// A copy elsewhere would still point at this worktree, or at whichever task's worktree has its path next.
				return {
					saved: false,
					reason: `${folder}/${measured.linkInto} links into the task's copy of the repository by its full path, which a copy would still point at`,
				};
			}
			size += measured.size;
		}
		if (size > this.maxBytes) {
			return {
				saved: false,
				reason: `its ${formatBytes(size)} is more than the cache's ${formatBytes(this.maxBytes)}`,
			};
		}
		await mkdir(this.options.dir, { recursive: true, mode: 0o700 });
		await this.evict(undefined, size);
		const staging = join(this.options.dir, `${STAGING_PREFIX}${key.slice(0, 12)}-${randomBytes(4).toString("hex")}`);
		try {
			for (const folder of folders) {
				const target = join(staging, "files", folder);
				await mkdir(dirname(target), { recursive: true });
				await this.copyFolder(join(worktree, folder), target);
				for (const skipped of ruleFor(folder)?.skip ?? []) {
					await rm(join(target, skipped), { recursive: true, force: true });
				}
				if (ruleFor(folder)?.linkable) {
					await makeReadOnly(target);
				}
			}
			const now = this.now();
			await writeEntry(staging, {
				recipe: CACHE_RECIPE,
				key,
				repository: this.options.repository,
				createdAt: now,
				lastUsedAt: now,
				size,
				folders,
				origins,
			});
			try {
				await rename(staging, entry);
			} catch {
				// Another run kept the same install first.
				await removeEntry(staging);
				return { saved: false, reason: "the cache already has it" };
			}
			await this.evict(key);
			return { saved: true, key, size, folders };
		} catch (error) {
			await removeEntry(staging).catch(() => undefined);
			throw error;
		}
	}

	/**
	 * Removes the least recently used entries until the cache is within its cap with `room` bytes to spare, never `keep`
	 * and never an entry a worktree still links to.
	 */
	async evict(keep?: string, room = 0): Promise<string[]> {
		const names = await readdir(this.options.dir).catch(() => [] as string[]);
		const entries: EntryRecord[] = [];
		const evicted: string[] = [];
		for (const name of names) {
			const path = join(this.options.dir, name);
			if (name.startsWith(STAGING_PREFIX)) {
				const info = await lstat(path).catch(() => undefined);
				if (info && this.now() - info.mtimeMs > STALE_STAGING_MS) {
					await removeEntry(path).catch(() => undefined);
				}
				continue;
			}
			if (!/^[0-9a-f]{64}$/u.test(name)) {
				continue;
			}
			const record = await readEntry(path);
			if (record) {
				entries.push(record);
			} else {
				// A folder with no record is not an entry anything will use.
				await removeEntry(path).catch(() => undefined);
			}
		}
		let total = entries.reduce((sum, record) => sum + record.size, 0);
		for (const record of entries.sort((a, b) => a.lastUsedAt - b.lastUsedAt)) {
			if (total + room <= this.maxBytes) {
				break;
			}
			if (record.key === keep || (await linkedFrom(join(this.options.dir, record.key)))) {
				continue;
			}
			// Moved aside first, so a restore never starts from an entry half removed.
			const aside = join(this.options.dir, `${STAGING_PREFIX}evicted-${randomBytes(4).toString("hex")}`);
			const moved = await rename(join(this.options.dir, record.key), aside).then(
				() => true,
				() => false,
			);
			if (moved) {
				await removeEntry(aside).catch(() => undefined);
				total -= record.size;
				evicted.push(record.key);
			}
		}
		return evicted;
	}
}

const ENTRY_FILE = "entry.json";
const STAGING_PREFIX = ".staging-";

function lastSegment(path: string): string {
	return path.split("/").at(-1) ?? "";
}

function ruleFor(path: string): VendorRule | undefined {
	return VENDOR_RULES.find((rule) => rule.matches(path));
}

async function exists(path: string): Promise<boolean> {
	return lstat(path).then(
		() => true,
		() => false,
	);
}

async function readEntry(entry: string): Promise<EntryRecord | undefined> {
	try {
		const value = JSON.parse(await readFile(join(entry, ENTRY_FILE), "utf8")) as Partial<EntryRecord>;
		if (
			value.recipe !== CACHE_RECIPE ||
			typeof value.key !== "string" ||
			typeof value.repository !== "string" ||
			typeof value.size !== "number" ||
			typeof value.lastUsedAt !== "number" ||
			typeof value.createdAt !== "number" ||
			!Array.isArray(value.folders) ||
			!value.folders.every((folder) => typeof folder === "string" && isSafeFolder(folder)) ||
			!Array.isArray(value.origins) ||
			!value.origins.every((origin) => typeof origin === "string" && origin.startsWith("/"))
		) {
			return undefined;
		}
		return value as EntryRecord;
	} catch {
		return undefined;
	}
}

/** A folder an entry may name: relative, inside the worktree, and one of the kinds the cache keeps. */
function isSafeFolder(folder: string): boolean {
	return (
		folder.length > 0 &&
		!folder.startsWith("/") &&
		!folder.split("/").some((part) => part === ".." || part === "." || part === "") &&
		ruleFor(folder) !== undefined
	);
}

async function writeEntry(entry: string, record: EntryRecord): Promise<void> {
	const file = join(entry, ENTRY_FILE);
	const partial = `${file}.${randomBytes(4).toString("hex")}`;
	await writeFile(partial, `${JSON.stringify(record, null, "\t")}\n`, { mode: 0o600 });
	await rename(partial, file);
}

/** Removes an entry or a staging folder, read-only parts included. */
async function removeEntry(path: string): Promise<void> {
	await makeWritable(path).catch(() => undefined);
	await rm(path, { recursive: true, force: true });
}

/** Copies a folder, links kept as links, cloning where the disk can. */
async function copyTree(from: string, to: string): Promise<void> {
	if (process.platform === "darwin") {
		// `-c` clones with clonefile(2), and copies where the disk cannot clone.
		await execFileAsync("cp", ["-c", "-R", "-p", from, to], { timeout: COPY_TIMEOUT_MS });
		return;
	}
	if (process.platform === "linux") {
		await execFileAsync("cp", ["-R", "-p", "--reflink=auto", from, to], { timeout: COPY_TIMEOUT_MS });
		return;
	}
	await cp(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
}

async function walk(path: string, visit: (path: string, directory: boolean) => Promise<void>): Promise<void> {
	const info = await lstat(path);
	if (info.isDirectory()) {
		for (const name of await readdir(path)) {
			await walk(join(path, name), visit);
		}
	}
	await visit(path, info.isDirectory());
}

/**
 * The bytes a folder's files hold, less the folders in `skip` (tools' caches, which are not kept), and the first link
 * in it whose target is a full path inside the worktree, spelled as any of `origins`.
 */
async function measure(
	folder: string,
	skip: readonly string[],
	origins: readonly string[],
): Promise<{ size: number; linkInto?: string }> {
	let size = 0;
	let linkInto: string | undefined;
	const visit = async (path: string, relativePath: string): Promise<void> => {
		const info = await lstat(path);
		if (info.isSymbolicLink()) {
			const target = await readlink(path);
			if (
				linkInto === undefined &&
				isAbsolute(target) &&
				origins.some((origin) => target === origin || target.startsWith(`${origin}/`))
			) {
				linkInto = relativePath;
			}
			return;
		}
		if (!info.isDirectory()) {
			size += info.size;
			return;
		}
		for (const name of await readdir(path)) {
			const child = relativePath ? `${relativePath}/${name}` : name;
			if (!skip.includes(child)) {
				await visit(join(path, name), child);
			}
		}
	};
	await visit(folder, "");
	return { size, ...(linkInto === undefined ? {} : { linkInto }) };
}

async function makeReadOnly(path: string): Promise<void> {
	await walk(path, async (each, directory) => {
		const info = await lstat(each);
		if (!info.isSymbolicLink()) {
			await chmod(each, directory ? 0o555 : info.mode & 0o555);
		}
	});
}

/** Makes a folder writable by its owner again, parents before children so each can be changed. */
async function makeWritable(path: string): Promise<void> {
	const info = await lstat(path).catch(() => undefined);
	if (!info || info.isSymbolicLink()) {
		return;
	}
	if (!info.isDirectory()) {
		await chmod(path, (info.mode & 0o777) | 0o200);
		return;
	}
	await chmod(path, (info.mode & 0o777) | 0o700);
	for (const name of await readdir(path)) {
		await makeWritable(join(path, name));
	}
}

/**
 * LINKS BACK. A linked entry notes the link it was given, one file per link so two restores at once cannot lose one,
 * and eviction leaves an entry alone while any of its links is still there: removing it would leave a task's gems
 * pointing at nothing.
 */
async function noteLink(entry: string, target: string): Promise<void> {
	const links = join(entry, "links");
	await mkdir(links, { recursive: true, mode: 0o700 });
	const name = createHash("sha256").update(target).digest("hex").slice(0, 32);
	await writeFile(join(links, name), target, { mode: 0o600 });
}

/** Whether a worktree still links to the entry. Notes of links that are gone are removed. */
async function linkedFrom(entry: string): Promise<boolean> {
	const links = join(entry, "links");
	let live = false;
	for (const name of await readdir(links).catch(() => [] as string[])) {
		const note = join(links, name);
		const target = await readFile(note, "utf8").catch(() => "");
		const pointsHere = await readlink(target).then(
			(to) => to.startsWith(`${join(entry, "files")}/`),
			() => false,
		);
		if (pointsHere) {
			live = true;
		} else {
			await rm(note, { force: true }).catch(() => undefined);
		}
	}
	return live;
}

/** Text files at most this size are read for the paths a virtual environment wrote into them. */
const MAX_REWRITE_BYTES = 1024 * 1024;

/**
 * Points a copied virtual environment at the worktree it now sits in: the scripts in `bin`, `pyvenv.cfg`, and the
 * `.pth` and `.egg-link` files in `site-packages` name the folder the environment was made in.
 */
async function rewritePaths(venv: string, origins: readonly string[], root: string): Promise<void> {
	const files: string[] = [join(venv, "pyvenv.cfg")];
	const bin = join(venv, "bin");
	files.push(...(await readdir(bin).catch(() => [] as string[])).map((name) => join(bin, name)));
	const lib = join(venv, "lib");
	for (const version of await readdir(lib).catch(() => [] as string[])) {
		const packages = join(lib, version, "site-packages");
		for (const name of await readdir(packages).catch(() => [] as string[])) {
			if (name.endsWith(".pth") || name.endsWith(".egg-link")) {
				files.push(join(packages, name));
			}
		}
	}
	// Longest first, so a path is never half rewritten by a shorter spelling of it.
	const spellings = [...origins]
		.sort((a, b) => b.length - a.length)
		.map((origin) => new RegExp(`${escapeRegExp(origin)}(?=/|\\s|["']|$)`, "gmu"));
	for (const file of files) {
		const info = await lstat(file).catch(() => undefined);
		if (!info?.isFile() || info.size > MAX_REWRITE_BYTES) {
			continue;
		}
		const text = await readFile(file, "utf8");
		const rewritten = spellings.reduce((current, pattern) => current.replace(pattern, root), text);
		if (rewritten !== text) {
			await writeFile(file, rewritten, { mode: info.mode & 0o777 });
		}
	}
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function formatBytes(bytes: number): string {
	if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
	if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${bytes} B`;
}
