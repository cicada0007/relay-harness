/**
 * Which copies of Relay are installed on this machine (1 Nov 2026, decision 22).
 *
 * The founder's Mac had two: the native 0.6.125 in ~/.relay/bin, and an older npm copy (relay-worker 0.6.123) at
 * /opt/homebrew/bin/relay, run by whatever `node` is first on PATH. Both use the same background-service socket, so
 * whichever started last replaced the other's service and cut off its windows; on top of that the npm copy's node was a
 * Homebrew build with a missing library, so its workers died on start. Nothing said so.
 *
 * This finds every `relay` on PATH (and ~/.relay/bin/relay) that is Relay — the native layout
 * `~/.relay/versions/<v>/relay`, or an npm package whose package.json names the `relay` command — and which one is
 * running. Other programs called `relay` are ignored.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { APP_NAME, getAgentDir, getPackageDir, isBunBinary } from "../config.js";

export interface RelayInstall {
	/** native: the installer's single binary; npm: a global npm (or pnpm/bun) package. */
	kind: "native" | "npm";
	/** The `relay` a shell finds, as it sits on PATH (or ~/.relay/bin/relay). */
	command: string;
	/** What it really runs (symlinks resolved). */
	target: string;
	version?: string;
	/** npm: the package's name and folder, and the npm prefix that installed it. */
	packageName?: string;
	packageDir?: string;
	npmPrefix?: string;
	/** This is the copy running now. */
	current: boolean;
	/** Where it is on PATH: 0 is what typing `relay` runs; undefined when it is not on PATH. */
	pathRank?: number;
}

export interface FindRelayInstallsOptions {
	env?: NodeJS.ProcessEnv;
	home?: string;
	/** The real path of the copy running now (default: this process). */
	selfTarget?: string;
}

function realpath(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

function isExecutableFile(path: string): boolean {
	try {
		const stat = statSync(path);
		return stat.isFile() && (process.platform === "win32" || (stat.mode & 0o111) !== 0);
	} catch {
		return false;
	}
}

/** The real path of the running copy: the binary itself, or the npm package folder it runs from. */
export function currentInstallTarget(): string | undefined {
	return isBunBinary ? realpath(process.execPath) : realpath(getPackageDir());
}

interface PackageInfo {
	name?: string;
	version?: string;
	command?: string;
	dir: string;
}

/**
 * The npm package a target belongs to: the outermost package.json below `node_modules` that names the `relay` command
 * (a published package also carries a copy of its package.json inside dist/).
 */
function packageFor(target: string): PackageInfo | undefined {
	let directory = dirname(target);
	let best: PackageInfo | undefined;
	for (let depth = 0; depth < 8; depth++) {
		const file = join(directory, "package.json");
		if (existsSync(file)) {
			try {
				const json = JSON.parse(readFileSync(file, "utf8")) as {
					name?: string;
					version?: string;
					piConfig?: { name?: string };
					bin?: Record<string, string> | string;
				};
				const command =
					json.piConfig?.name ?? (json.bin && typeof json.bin === "object" ? Object.keys(json.bin)[0] : undefined);
				if (command === APP_NAME) best = { name: json.name, version: json.version, command, dir: directory };
			} catch {
				// Not readable: keep looking up.
			}
		}
		const parent = dirname(directory);
		if (parent === directory || parent.endsWith(`${sep}node_modules`)) break;
		directory = parent;
	}
	return best;
}

function classify(command: string, target: string, selfTarget: string | undefined): RelayInstall | undefined {
	const native = /[\\/]\.relay[\\/]versions[\\/]([^\\/]+)[\\/][^\\/]+$/u.exec(target);
	if (native) {
		return { kind: "native", command, target, version: native[1], current: selfTarget === target };
	}
	if (!target.includes(`${sep}node_modules${sep}`)) return undefined;
	const pkg = packageFor(target);
	if (!pkg) return undefined;
	const marker = `${sep}lib${sep}node_modules${sep}`;
	const at = pkg.dir.indexOf(marker);
	return {
		kind: "npm",
		command,
		target,
		...(pkg.version ? { version: pkg.version } : {}),
		...(pkg.name ? { packageName: pkg.name } : {}),
		packageDir: pkg.dir,
		...(at > 0 ? { npmPrefix: pkg.dir.slice(0, at) } : {}),
		current: selfTarget !== undefined && (selfTarget === pkg.dir || selfTarget.startsWith(`${pkg.dir}${sep}`)),
	};
}

/** Every copy of Relay a shell could run, PATH order first, then ~/.relay/bin/relay if it is not on PATH. */
export function findRelayInstalls(options: FindRelayInstallsOptions = {}): RelayInstall[] {
	const env = options.env ?? process.env;
	const home = options.home ?? homedir();
	const selfTarget =
		options.selfTarget !== undefined ? (realpath(options.selfTarget) ?? options.selfTarget) : currentInstallTarget();
	const name = process.platform === "win32" ? `${APP_NAME}.exe` : APP_NAME;
	const found: RelayInstall[] = [];
	const seen = new Set<string>();
	const consider = (command: string, pathRank: number | undefined) => {
		if (!isExecutableFile(command)) return;
		const target = realpath(command);
		if (!target) return;
		const install = classify(command, target, selfTarget);
		if (!install) return;
		const key = install.kind === "npm" ? (install.packageDir ?? target) : target;
		if (seen.has(key)) return;
		seen.add(key);
		found.push({ ...install, ...(pathRank !== undefined ? { pathRank } : {}) });
	};
	const directories = (env.PATH ?? "").split(delimiter).filter(Boolean);
	let rank = 0;
	for (const directory of directories) {
		const before = found.length;
		consider(join(directory, name), rank);
		if (found.length > before) rank++;
	}
	consider(join(home, ".relay", "bin", name), undefined);
	return found;
}

function shortPath(path: string, home: string = homedir()): string {
	return path === home || path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

export function describeInstall(install: RelayInstall): string {
	const version = install.version ? `v${install.version}` : "unknown version";
	return install.kind === "native"
		? `${version} in ${shortPath(dirname(install.command))}`
		: `${version} from npm (${shortPath(install.command)})`;
}

/**
 * Which copy to keep when there are several: the native one (the installer's, decision 8), else the one typing
 * `relay` runs.
 */
export function installToKeep(installs: readonly RelayInstall[]): RelayInstall | undefined {
	return (
		installs.find((install) => install.kind === "native" && install.pathRank === 0) ??
		installs.find((install) => install.kind === "native") ??
		[...installs].sort((left, right) => (left.pathRank ?? 99) - (right.pathRank ?? 99))[0]
	);
}

/** The one-line notice for two or more copies, or undefined for one. It is shown in the chat, so it names /doctor --fix. */
export function secondInstallNotice(installs: readonly RelayInstall[]): string | undefined {
	if (installs.length < 2) return undefined;
	const keep = installToKeep(installs);
	const others = installs.filter((install) => install !== keep);
	const list = [keep, ...others]
		.filter((install): install is RelayInstall => install !== undefined)
		.map((install) => `${describeInstall(install)}${install.current ? " (this one)" : ""}`)
		.join(" and ");
	return `${installs.length === 2 ? "Two" : `${installs.length}`} copies of Relay are installed: ${list}. They share one background service and stop each other's chats. Type /doctor --fix to keep just the ${keep?.kind === "native" ? "native" : "first"} one (${APP_NAME} doctor --fix in a shell).`;
}

interface NoticeRecord {
	seen?: string[];
}

function noticeFile(agentDir: string): string {
	return join(agentDir, "install-notices.json");
}

/**
 * The notice, once per set of installs: the second start with the same copies says nothing more (the person knows, and
 * `relay doctor` still shows it). A different set (a third copy, or one removed and another added) is new.
 */
export function secondInstallNoticeOnce(
	installs: readonly RelayInstall[],
	agentDir: string = getAgentDir(),
): string | undefined {
	const notice = secondInstallNotice(installs);
	if (!notice) return undefined;
	const key = installs
		.map((install) => `${install.kind}:${install.target}`)
		.sort()
		.join("|");
	const file = noticeFile(agentDir);
	let record: NoticeRecord = {};
	try {
		record = JSON.parse(readFileSync(file, "utf8")) as NoticeRecord;
	} catch {
		record = {};
	}
	if (record.seen?.includes(key)) return undefined;
	try {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(file, `${JSON.stringify({ seen: [...(record.seen ?? []), key].slice(-20) }, null, 1)}\n`);
	} catch {
		// Shown again next time; never a reason to fail the start.
	}
	return notice;
}

export interface RemoveInstallResult {
	install: RelayInstall;
	removed: boolean;
	/** The command the person can run when Relay could not remove it. */
	command: string;
	detail?: string;
}

/** The command that removes an npm copy, with the npm of the prefix that installed it. */
export function removeCommandFor(install: RelayInstall): string {
	return `npm uninstall -g ${install.packageName ?? "relay-worker"}`;
}

/**
 * Remove an npm copy with npm itself (never by deleting files). When npm cannot run (the founder's Homebrew node had a
 * missing library), the result carries the command for the person.
 */
export function removeNpmInstall(
	install: RelayInstall,
	env: NodeJS.ProcessEnv = process.env,
): Promise<RemoveInstallResult> {
	const command = removeCommandFor(install);
	if (install.kind !== "npm" || !install.packageName) {
		return Promise.resolve({ install, removed: false, command, detail: "not an npm copy" });
	}
	const npm = install.npmPrefix ? join(install.npmPrefix, "bin", "npm") : "npm";
	return new Promise((resolve) => {
		execFile(
			existsSync(npm) ? npm : "npm",
			["uninstall", "-g", install.packageName!],
			{ env, timeout: 120_000 },
			(error, _stdout, stderr) => {
				if (error) {
					resolve({ install, removed: false, command, detail: `${error.message}${stderr ? `\n${stderr}` : ""}` });
					return;
				}
				resolve({ install, removed: !existsSync(install.command), command });
			},
		);
	});
}
