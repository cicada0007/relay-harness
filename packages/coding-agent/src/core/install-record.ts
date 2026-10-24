/**
 * What Relay installed outside its own folders, so `relay uninstall` removes exactly that and nothing else.
 *
 * Relay's Python runtime needs uv. When uv is missing, Relay runs uv's own installer, which puts uv in ~/.local/bin and
 * adds a line to the shell profiles, and then asks uv for Python 3.11. None of that was written down, so nothing could
 * tell Relay's uv from one the person installed. This record, `~/.relay/installed-by-relay.json`, keeps the files uv's
 * installer created, the lines it added and the Python folders Relay's uv created. A uv or Python that was there
 * before is never in it (24 Oct 2026, the customer-journey plan).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_DIR_NAME } from "../config.js";

export interface ProfileLine {
	/** The shell profile, absolute. */
	file: string;
	/** Exactly the text that was added to it. */
	text: string;
}

export interface InstallRecord {
	version: 1;
	/** Present only when Relay ran uv's installer because there was no uv. */
	uv?: {
		installedAt: string;
		/** Files uv's installer created (uv, uvx, its env scripts). */
		files: string[];
		/** Lines uv's installer added to shell profiles, and profiles it created. */
		profileLines: ProfileLine[];
		/** uv's cache folder, when there was none before Relay's uv: only Relay's uv has filled it. */
		cacheDir?: string;
	};
	/** Python installs Relay's uv created (folders inside uv's Python folder). */
	python?: string[];
}

/** The shell profiles uv's installer may change, for this home. */
export function shellProfileFiles(home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
	const files = [".profile", ".bashrc", ".bash_profile", ".bash_login", ".zshrc", ".zshenv"].map((name) =>
		path.join(home, name),
	);
	files.push(path.join(home, ".config", "fish", "conf.d", "uv.env.fish"));
	const zdotdir = env.ZDOTDIR;
	if (zdotdir && path.resolve(zdotdir) !== path.resolve(home)) {
		files.push(path.join(zdotdir, ".zshrc"), path.join(zdotdir, ".zshenv"));
	}
	return files;
}

/** The files uv's installer creates, for this home. */
export function uvInstallerFiles(home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
	const bin = env.XDG_BIN_HOME || path.join(home, ".local", "bin");
	const exe = process.platform === "win32" ? ".exe" : "";
	const files = [`uv${exe}`, `uvx${exe}`, "env", "env.fish"].map((name) => path.join(bin, name));
	files.push(path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "uv", "uv-receipt.json"));
	return files;
}

/** uv's cache folder, for this home. */
export function uvCacheDir(home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
	return env.UV_CACHE_DIR || path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "uv");
}

export type FileSnapshot = Map<string, string | undefined>;

export function snapshotFiles(files: readonly string[]): FileSnapshot {
	const snapshot: FileSnapshot = new Map();
	for (const file of files) {
		try {
			snapshot.set(file, readFileSync(file, "utf8"));
		} catch {
			snapshot.set(file, undefined);
		}
	}
	return snapshot;
}

/** What was added to each file between two snapshots: appended text, or the whole of a file that is new. */
export function addedText(before: FileSnapshot, after: FileSnapshot): ProfileLine[] {
	const added: ProfileLine[] = [];
	for (const [file, now] of after) {
		const was = before.get(file);
		if (now === undefined || now === was) continue;
		if (was === undefined) added.push({ file, text: now });
		else if (now.startsWith(was)) added.push({ file, text: now.slice(was.length) });
	}
	return added.filter((line) => line.text.trim().length > 0);
}

export function installRecordPath(home: string = os.homedir()): string {
	return path.join(home, CONFIG_DIR_NAME.split("/")[0]!, "installed-by-relay.json");
}

export function readInstallRecord(home: string = os.homedir()): InstallRecord {
	try {
		const parsed = JSON.parse(readFileSync(installRecordPath(home), "utf8")) as Partial<InstallRecord>;
		if (parsed && parsed.version === 1) return parsed as InstallRecord;
	} catch {
		// No record, or one that cannot be read: nothing is known to be Relay's.
	}
	return { version: 1 };
}

export function updateInstallRecord(change: (record: InstallRecord) => void, home: string = os.homedir()): void {
	const file = installRecordPath(home);
	const record = readInstallRecord(home);
	change(record);
	mkdirSync(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(record, null, "\t")}\n`, { mode: 0o600 });
	renameSync(temp, file);
}

/** The entries of a folder, or none when it is not there. */
export function listFolder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	try {
		return readdirSync(dir).map((name) => path.join(dir, name));
	} catch {
		return [];
	}
}

/** A path as a person reads it: under the home folder as ~/... */
export function displayHomePath(file: string, home: string = os.homedir()): string {
	const relative = path.relative(home, file);
	return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? `~/${relative}` : file;
}

/** "a", "a and b", "a, b and c". */
export function joinWords(words: readonly string[]): string {
	if (words.length <= 1) return words.join("");
	return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}
