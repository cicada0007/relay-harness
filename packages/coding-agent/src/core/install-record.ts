/**
 * What an earlier Relay installed outside its own folders, so `relay uninstall` removes exactly that and nothing else.
 *
 * Until 25 Nov 2026 Relay ran uv's installer with its defaults when uv was missing, which put uv in ~/.local/bin and
 * added a line to the shell profiles, and uv then put Python 3.11 in ~/.local/share/uv. Releases from 24 Oct 2026 wrote
 * what they created to `~/.relay/installed-by-relay.json`: the files uv's installer created, the lines it added and the
 * Python folders Relay's uv created. A uv or Python that was there before is never in it. Relay now keeps
 * uv and its Python inside ~/.relay/agent/uv and writes nothing outside it, so this record is only read.
 */

import { readFileSync } from "node:fs";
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
