/**
 * A repository's own code runs only in a folder the person has trusted.
 *
 * `.relay/agent` inside a project can name code that Relay would otherwise run on its own the moment it starts there:
 * extensions (auto-discovered or listed in the project's settings.json), packages (installed and loaded, with their
 * install scripts), and the settings that choose which program runs a command (`npmCommand`, `shellPath`,
 * `shellCommandPrefix`). A cloned repository would get code execution just by someone running relay in it.
 *
 * Trust is kept in the agent directory, per absolute folder path and a fingerprint of that code. A changed extension
 * or a changed setting is new code, so it is asked about again. A linked git worktree is covered by its main checkout's
 * trust when the code is the same, which is how `relay queue` task worktrees follow the repository.
 */

import { createHash } from "node:crypto";
import {
	type Dirent,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { APP_NAME, CONFIG_DIR_NAME } from "../config.js";
import { collectAutoExtensionEntries } from "./package-manager.js";
import type { Settings } from "./settings-manager.js";

/** Project settings whose value is a program Relay runs. */
export const PROJECT_COMMAND_SETTING_KEYS = ["npmCommand", "shellPath", "shellCommandPrefix"] as const;
export type ProjectCommandSettingKey = (typeof PROJECT_COMMAND_SETTING_KEYS)[number];

export interface ProjectCode {
	/** The folder whose `.relay/agent` holds the code. */
	dir: string;
	/** What would run, one line each. */
	items: string[];
	/** sha256 over the settings that run code and every file the project's extensions are made of. */
	fingerprint: string;
}

/** `folder`: remembered for this folder and this code. `session`: until the process that granted it exits. */
export type ProjectTrustScope = "folder" | "session";

export const PROJECT_TRUST_FILE = "trusted-projects.json";

const MAX_HASHED_FILES = 5000;
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);

interface TrustStore {
	version: 1;
	folders: Record<string, { fingerprint: string; trustedAt: string }>;
	sessions: Array<{ path: string; fingerprint: string; pid: number; trustedAt: string }>;
}

function expandHome(input: string, baseDir: string): string {
	const trimmed = input.trim();
	const home = process.env.HOME || homedir();
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/")) return join(home, trimmed.slice(2));
	if (trimmed.startsWith("~")) return join(home, trimmed.slice(1));
	return resolve(baseDir, trimmed);
}

function isPatternEntry(entry: string): boolean {
	return (
		entry.startsWith("!") ||
		entry.startsWith("+") ||
		entry.startsWith("-") ||
		entry.includes("*") ||
		entry.includes("?")
	);
}

function toPosix(path: string): string {
	return path.split(sep).join("/");
}

function displayPath(cwd: string, file: string): string {
	const rel = relative(cwd, file);
	return rel && !rel.startsWith("..") && !isAbsolute(rel) ? toPosix(rel) : file;
}

function collectTreeFiles(root: string, into: Set<string>): void {
	const stack = [root];
	while (stack.length > 0 && into.size < MAX_HASHED_FILES) {
		const dir = stack.pop()!;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
			const full = join(dir, entry.name);
			let isDirectory = entry.isDirectory();
			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				try {
					const stats = statSync(full);
					isDirectory = stats.isDirectory();
					isFile = stats.isFile();
				} catch {
					continue;
				}
			}
			if (isFile) {
				into.add(full);
				if (into.size >= MAX_HASHED_FILES) return;
			} else if (isDirectory) {
				stack.push(full);
			}
		}
	}
}

function fileDigest(file: string): string {
	try {
		return createHash("sha256").update(readFileSync(file)).digest("hex");
	} catch {
		return "unreadable";
	}
}

/**
 * What the project at `cwd` would run on its own: its extensions, its packages and its command settings. Undefined
 * when there is none, which needs no trust.
 */
export function inspectProjectCode(cwd: string, projectSettings: Settings): ProjectCode | undefined {
	const projectBaseDir = join(cwd, CONFIG_DIR_NAME);
	const entryFiles: string[] = [];
	const trees: string[] = [];

	const autoDir = join(projectBaseDir, "extensions");
	const autoEntries = collectAutoExtensionEntries(autoDir);
	if (autoEntries.length > 0) {
		entryFiles.push(...autoEntries);
		trees.push(autoDir);
	}
	for (const entry of projectSettings.extensions ?? []) {
		if (typeof entry !== "string" || isPatternEntry(entry)) continue;
		const path = expandHome(entry, projectBaseDir);
		try {
			const stats = statSync(path);
			if (stats.isFile()) {
				entryFiles.push(path);
			} else if (stats.isDirectory()) {
				const entries = collectAutoExtensionEntries(path);
				if (entries.length > 0) {
					entryFiles.push(...entries);
					trees.push(path);
				}
			}
		} catch {
			// A path that does not exist runs nothing.
		}
	}

	const items: string[] = [];
	const seenItems = new Set<string>();
	const addItem = (item: string) => {
		if (seenItems.has(item)) return;
		seenItems.add(item);
		items.push(item);
	};
	for (const file of entryFiles) {
		addItem(displayPath(cwd, file));
	}
	for (const pkg of projectSettings.packages ?? []) {
		const source = typeof pkg === "string" ? pkg : pkg?.source;
		if (typeof source === "string" && source.trim()) {
			addItem(`package ${source} (${CONFIG_DIR_NAME}/settings.json)`);
		}
	}
	for (const key of PROJECT_COMMAND_SETTING_KEYS) {
		const value = projectSettings[key];
		if (value !== undefined) {
			addItem(`${key} ${JSON.stringify(value)} (${CONFIG_DIR_NAME}/settings.json)`);
		}
	}
	if (items.length === 0) {
		return undefined;
	}

	const files = new Set<string>();
	for (const tree of trees) {
		collectTreeFiles(tree, files);
	}
	for (const file of entryFiles) {
		files.add(resolve(file));
	}
	const hash = createHash("sha256");
	hash.update("relay-project-trust/1\n");
	hash.update(
		JSON.stringify({
			packages: projectSettings.packages ?? null,
			extensions: projectSettings.extensions ?? null,
			npmCommand: projectSettings.npmCommand ?? null,
			shellPath: projectSettings.shellPath ?? null,
			shellCommandPrefix: projectSettings.shellCommandPrefix ?? null,
		}),
	);
	const hashed = [...files].map((file) => ({ file, name: displayPath(cwd, file) }));
	hashed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const { file, name } of hashed) {
		hash.update(`\n${name}\n${fileDigest(file)}`);
	}
	return { dir: cwd, items, fingerprint: hash.digest("hex") };
}

function realpathOr(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/**
 * For a folder inside a linked git worktree, the same folder in the repository's main checkout. Read from git's own
 * files rather than by running git, since this runs on every start in a folder with project code.
 */
function mainCheckoutPath(dir: string): string | undefined {
	let current = dir;
	while (true) {
		const dotGit = join(current, ".git");
		if (existsSync(dotGit)) {
			try {
				if (statSync(dotGit).isDirectory()) return undefined;
				const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf-8"));
				if (!match) return undefined;
				const gitDir = resolve(current, match[1]!.trim());
				const commonDirFile = join(gitDir, "commondir");
				if (!existsSync(commonDirFile)) return undefined;
				const commonDir = resolve(gitDir, readFileSync(commonDirFile, "utf-8").trim());
				if (basename(commonDir) !== ".git") return undefined;
				return realpathOr(join(dirname(commonDir), relative(current, dir)));
			} catch {
				return undefined;
			}
		}
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/** The folder's own key first, then its main checkout's when it is in a linked worktree. */
function trustKeys(dir: string): string[] {
	const own = realpathOr(dir);
	const main = mainCheckoutPath(own);
	return main && main !== own ? [own, main] : [own];
}

function storePath(agentDir: string): string {
	return join(agentDir, PROJECT_TRUST_FILE);
}

function readStore(agentDir: string): TrustStore {
	const empty: TrustStore = { version: 1, folders: {}, sessions: [] };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(storePath(agentDir), "utf-8"));
	} catch {
		return empty;
	}
	if (typeof parsed !== "object" || parsed === null) return empty;
	const raw = parsed as { folders?: unknown; sessions?: unknown };
	const folders: TrustStore["folders"] = {};
	if (typeof raw.folders === "object" && raw.folders !== null && !Array.isArray(raw.folders)) {
		for (const [path, record] of Object.entries(raw.folders as Record<string, unknown>)) {
			const fingerprint = (record as { fingerprint?: unknown } | null)?.fingerprint;
			const trustedAt = (record as { trustedAt?: unknown } | null)?.trustedAt;
			if (typeof fingerprint === "string") {
				folders[path] = { fingerprint, trustedAt: typeof trustedAt === "string" ? trustedAt : "" };
			}
		}
	}
	const sessions: TrustStore["sessions"] = [];
	if (Array.isArray(raw.sessions)) {
		for (const record of raw.sessions as Array<Record<string, unknown> | null>) {
			if (
				record &&
				typeof record.path === "string" &&
				typeof record.fingerprint === "string" &&
				typeof record.pid === "number"
			) {
				sessions.push({
					path: record.path,
					fingerprint: record.fingerprint,
					pid: record.pid,
					trustedAt: typeof record.trustedAt === "string" ? record.trustedAt : "",
				});
			}
		}
	}
	return { version: 1, folders, sessions };
}

function writeStore(agentDir: string, store: TrustStore): void {
	mkdirSync(agentDir, { recursive: true });
	const path = storePath(agentDir);
	const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
		renameSync(temporary, path);
	} finally {
		if (existsSync(temporary)) unlinkSync(temporary);
	}
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** How this exact code is trusted in its folder, or undefined when it is not. */
export function findProjectTrust(agentDir: string, code: ProjectCode): ProjectTrustScope | undefined {
	const store = readStore(agentDir);
	const keys = trustKeys(code.dir);
	if (keys.some((key) => store.folders[key]?.fingerprint === code.fingerprint)) {
		return "folder";
	}
	const session = store.sessions.some(
		(grant) => keys.includes(grant.path) && grant.fingerprint === code.fingerprint && isProcessAlive(grant.pid),
	);
	return session ? "session" : undefined;
}

/** Records trust for this folder and this code. A `session` grant lasts as long as process `pid`. */
export function trustProjectCode(
	agentDir: string,
	code: ProjectCode,
	scope: ProjectTrustScope,
	pid: number = process.pid,
): void {
	const store = readStore(agentDir);
	const key = trustKeys(code.dir)[0]!;
	const trustedAt = new Date().toISOString();
	if (scope === "folder") {
		store.folders[key] = { fingerprint: code.fingerprint, trustedAt };
	} else {
		store.sessions = store.sessions.filter(
			(grant) => isProcessAlive(grant.pid) && !(grant.path === key && grant.pid === pid),
		);
		store.sessions.push({ path: key, fingerprint: code.fingerprint, pid, trustedAt });
	}
	writeStore(agentDir, store);
}

/** Forgets every grant for this folder. Returns whether there was one. */
export function revokeProjectTrust(agentDir: string, dir: string): boolean {
	const store = readStore(agentDir);
	const key = trustKeys(dir)[0]!;
	const hadFolder = key in store.folders;
	delete store.folders[key];
	const sessions = store.sessions.filter((grant) => grant.path !== key);
	const removed = hadFolder || sessions.length !== store.sessions.length;
	if (removed) {
		store.sessions = sessions;
		writeStore(agentDir, store);
	}
	return removed;
}

function summarizeItems(items: readonly string[], limit = 3): string {
	const shown = items.slice(0, limit).join(", ");
	return items.length > limit ? `${shown} and ${items.length - limit} more` : shown;
}

/** The one line printed or logged when a folder's own code is left out. */
export function formatUntrustedProjectNotice(code: ProjectCode): string {
	return `Not running this folder's own code (${summarizeItems(code.items)}) because the folder is not trusted. Review it, then run "${APP_NAME} trust" in ${code.dir} to allow it.`;
}

/** The question asked at an interactive start: a title line, then what would run, at most `limit` lines of it. */
export function formatProjectTrustPrompt(code: ProjectCode, limit = 12): string {
	const shown = code.items.slice(0, limit).map((item) => `- ${item}`);
	if (code.items.length > limit) {
		shown.push(`- and ${code.items.length - limit} more`);
	}
	return [
		"This repository wants to run code with your permissions:",
		...shown,
		`Folder: ${code.dir}`,
		"Trust this folder?",
	].join("\n");
}

export const PROJECT_TRUST_CHOICES = {
	once: "Yes, this time",
	always: "Yes, always for this folder (asks again if the code changes)",
	no: "No, start without it",
} as const;
