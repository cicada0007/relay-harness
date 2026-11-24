/**
 * `relay uninstall`: removes what Relay installed, and only that, in one honest step (24 Oct 2026, the customer-journey
 * plan). Before this there was no uninstall: about 790 MB, lines in shell files and a running background service
 * stayed behind.
 *
 * It lists exactly what it will remove: the app, the background service (stopped cleanly, and only Relay's own), the
 * Python runtime Relay set up (its environment, Relay's own uv and Python in ~/.relay/agent/uv, and the uv and Python an
 * earlier Relay put outside ~/.relay only as `~/.relay/installed-by-relay.json` records them) and the PATH lines Relay
 * added. It asks once whether to export the local history first and once whether to keep ~/.relay, removes, then says
 * what it removed. It never touches a repository, the `relay/*` branches, or a uv or Python the person installed.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { APP_NAME, CONFIG_DIR_NAME, getAgentDir, getBinaryInstall, getPackageDir } from "../config.js";
import {
	displayHomePath,
	installRecordPath,
	joinWords,
	readInstallRecord,
	shellProfileFiles,
} from "../core/install-record.js";

/** The comments install.sh writes above each PATH line it adds. */
export const RELAY_PATH_COMMENTS = [
	"# Relay native binary",
	"# Relay npm folder",
	"# Relay standalone Node.js",
	"# Relay: npm global bin folder",
];

export type InstalledApp =
	| { kind: "npm"; prefix: string; packageName: string }
	/** The native build install.sh put in ~/.relay (I2): the link in bin/ and every version in versions/. */
	| { kind: "binary"; link: string; versionsDir: string }
	| { kind: "elsewhere"; packageDir: string; how: string };

export interface UninstallContext {
	home: string;
	agentDir: string;
	app: InstalledApp;
	env: NodeJS.ProcessEnv;
	/** Stops this Relay's own background services cleanly; returns what it could not stop. */
	stopBackgroundService(): Promise<{ stopped: number; failed: string[] }>;
	/** Writes the history export into `dir`; returns the file. */
	exportHistory(dir: string): Promise<string>;
	/** `npm uninstall -g` of the app; returns an error message, or undefined when it worked. */
	removeApp(app: Extract<InstalledApp, { kind: "npm" }>): string | undefined;
	ask(question: string, defaultYes: boolean): Promise<boolean>;
	isTTY: boolean;
	log(line: string): void;
}

/** One PATH line Relay added: the profile, and the exact lines to take out. */
export interface RelayPathLine {
	file: string;
	text: string;
}

export interface UninstallPlan {
	relayDir: string;
	app: InstalledApp;
	/** Folders of Relay's Python runtime that exist. */
	pythonEnvironments: string[];
	/** Relay's own uv folders that exist: uv, the Python it installed and its cache. */
	kernelUv: string[];
	/** uv files, the lines uv added, its cache and the Python installs, when Relay installed uv. */
	uv?: { files: string[]; profileLines: RelayPathLine[]; cacheDir?: string; python: string[] };
	pathLines: RelayPathLine[];
	/** Relay's standalone Node.js, from install.sh. */
	standaloneNode?: string;
	/** Inside ~/.relay, what is the app or rebuildable, removed even when the person keeps ~/.relay. */
	runtimePieces: string[];
}

/**
 * Every PATH line install.sh added to these profiles: its comment, the export line after it and the blank before. In
 * ~/.bashrc install.sh puts it at the very top, above Debian's and Ubuntu's interactive-only check, followed by a
 * blank line; there the blank after it is install.sh's too.
 */
export function findRelayPathLines(files: readonly string[]): RelayPathLine[] {
	const found: RelayPathLine[] = [];
	for (const file of files) {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const lines = text.split("\n");
		for (let index = 0; index < lines.length - 1; index++) {
			if (!RELAY_PATH_COMMENTS.includes(lines[index]!.trim())) continue;
			const exportLine = lines[index + 1]!;
			if (!/^export PATH=".*:\$PATH"\s*$/u.test(exportLine)) continue;
			const blank = index > 0 && lines[index - 1] === "" ? "\n" : "";
			// At the top: the blank line after it, when more of the file follows (the last "" is the final newline).
			const after = index === 0 && lines[index + 2] === "" && lines.length > index + 3 ? "\n" : "";
			found.push({ file, text: `${blank}${lines[index]}\n${exportLine}\n${after}` });
		}
	}
	return found;
}

/** Takes exactly `text` out of `file`, once. Returns whether it was there. */
export function removeTextFromFile(file: string, text: string): boolean {
	let content: string;
	try {
		content = readFileSync(file, "utf8");
	} catch {
		return false;
	}
	const at = content.indexOf(text);
	let cut = text;
	let position = at;
	if (at === -1) {
		// The last line of a file may have lost its newline since.
		const trimmed = text.replace(/\n$/u, "");
		if (!content.endsWith(trimmed)) return false;
		cut = trimmed;
		position = content.length - trimmed.length;
	}
	writeFileSync(file, content.slice(0, position) + content.slice(position + cut.length));
	return true;
}

function profileFilesFor(context: UninstallContext): string[] {
	const files = shellProfileFiles(context.home, context.env);
	const extra = context.env.RELAY_SHELL_PROFILE;
	if (extra && !files.includes(extra)) files.push(extra);
	return files;
}

function standaloneNodeDir(context: UninstallContext): string {
	const dataHome = context.env.XDG_DATA_HOME || path.join(context.home, ".local", "share");
	return path.join(dataHome, "relay-node");
}

/** Works out what this machine has of Relay's. Reads only. */
export function planUninstall(context: UninstallContext): UninstallPlan {
	const relayDir = path.join(context.home, CONFIG_DIR_NAME.split("/")[0]!);
	const dataHome = context.env.XDG_DATA_HOME || path.join(context.home, ".local", "share");
	const pythonEnvironments = [
		path.join(context.agentDir, "kernel-venv"),
		path.join(context.home, ...CONFIG_DIR_NAME.split("/"), "kernel-venv"),
		path.join(dataHome, ...CONFIG_DIR_NAME.replace(/^\./u, "").split("/"), "kernel-venv"),
	].filter((dir, index, all) => all.indexOf(dir) === index && existsSync(dir));
	const kernelUv = [
		path.join(context.agentDir, "uv"),
		path.join(context.home, ...CONFIG_DIR_NAME.split("/"), "uv"),
		path.join(dataHome, ...CONFIG_DIR_NAME.replace(/^\./u, "").split("/"), "uv"),
	].filter((dir, index, all) => all.indexOf(dir) === index && existsSync(dir));

	const record = readInstallRecord(context.home);
	const uv = record.uv
		? {
				files: record.uv.files.filter((file) => existsSync(file)),
				profileLines: record.uv.profileLines.filter((line) => {
					try {
						return readFileSync(line.file, "utf8").includes(line.text.replace(/\n$/u, ""));
					} catch {
						return false;
					}
				}),
				cacheDir: record.uv.cacheDir && existsSync(record.uv.cacheDir) ? record.uv.cacheDir : undefined,
				python: (record.python ?? []).filter((dir) => existsSync(dir)),
			}
		: undefined;

	const node = standaloneNodeDir(context);
	const runtimePieces = [
		path.join(context.agentDir, "bin"),
		path.join(context.agentDir, "runtimes"),
		path.join(relayDir, "npm-global"),
	].filter((dir) => existsSync(dir) && !pythonEnvironments.includes(dir));

	return {
		relayDir,
		app: context.app,
		pythonEnvironments,
		kernelUv,
		uv:
			uv && (uv.files.length > 0 || uv.profileLines.length > 0 || uv.cacheDir || uv.python.length > 0)
				? uv
				: undefined,
		pathLines: findRelayPathLines(profileFilesFor(context)),
		standaloneNode: existsSync(node) ? node : undefined,
		runtimePieces,
	};
}

/** The list a person reads before anything is removed. */
export function describePlan(plan: UninstallPlan, home: string): string[] {
	const show = (file: string) => displayHomePath(file, home);
	const lines = [`${APP_NAME} uninstall removes:`];
	lines.push(
		plan.app.kind === "npm"
			? `  · the app (${plan.app.packageName} in ${show(plan.app.prefix)})`
			: plan.app.kind === "binary"
				? `  · the app (${show(plan.app.link)} and its versions in ${show(plan.app.versionsDir)})`
				: `  · not the app: ${plan.app.how}`,
	);
	lines.push("  · the background service, stopped cleanly (only Relay's own)");
	const python: string[] = plan.pythonEnvironments.map((dir) => `its environment in ${show(dir)}`);
	for (const dir of plan.kernelUv) python.push(`uv and Python in ${show(dir)}`);
	if (plan.uv) {
		if (plan.uv.files.length > 0) python.push(`uv (${plan.uv.files.map(show).join(", ")})`);
		if (plan.uv.python.length > 0)
			python.push(`the Python uv installed for it (${plan.uv.python.map(show).join(", ")})`);
		if (plan.uv.cacheDir) python.push(`uv's cache in ${show(plan.uv.cacheDir)}`);
		if (plan.uv.profileLines.length > 0) {
			python.push(`the line uv added to ${joinWords(plan.uv.profileLines.map((line) => show(line.file)))}`);
		}
	}
	lines.push(
		python.length > 0
			? `  · the Python runtime Relay set up: ${joinWords(python)}`
			: "  · no Python runtime: Relay has not set one up",
	);
	if (plan.standaloneNode) lines.push(`  · the Node.js Relay's installer put in ${show(plan.standaloneNode)}`);
	lines.push(
		plan.pathLines.length > 0
			? `  · the PATH line Relay added to ${joinWords([...new Set(plan.pathLines.map((line) => show(line.file)))])}`
			: "  · no PATH lines: Relay's installer added none here",
	);
	lines.push(`It never touches your repositories, their relay/* branches, or a uv or Python you installed yourself.`);
	return lines;
}

export interface UninstallChoices {
	exportFirst: boolean;
	keepData: boolean;
}

/** Removes what the plan lists. Returns what was removed and what could not be, in words. */
export async function runUninstall(
	plan: UninstallPlan,
	choices: UninstallChoices,
	context: UninstallContext,
): Promise<{ removed: string[]; failed: string[] }> {
	const show = (file: string) => displayHomePath(file, context.home);
	const removed: string[] = [];
	const failed: string[] = [];
	const remove = (target: string, said: string) => {
		try {
			rmSync(target, { recursive: true, force: true });
			removed.push(said);
		} catch (error) {
			failed.push(`${said}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	if (choices.exportFirst) {
		const archive = await context.exportHistory(context.home);
		context.log(`Saved your history in ${show(archive)}.`);
	}

	const service = await context.stopBackgroundService();
	if (service.failed.length === 0) removed.push("the background service (stopped)");
	else failed.push(`the background service: ${service.failed.join("; ")}`);

	for (const dir of plan.pythonEnvironments) remove(dir, `the Python environment in ${show(dir)}`);
	for (const dir of plan.kernelUv) remove(dir, `uv and Python in ${show(dir)}`);
	if (plan.uv) {
		for (const file of plan.uv.files) remove(file, show(file));
		for (const dir of plan.uv.python) remove(dir, `the Python in ${show(dir)}`);
		if (plan.uv.cacheDir) remove(plan.uv.cacheDir, `uv's cache in ${show(plan.uv.cacheDir)}`);
		for (const line of plan.uv.profileLines) {
			if (removeTextFromFile(line.file, line.text)) removed.push(`uv's line in ${show(line.file)}`);
		}
	}
	for (const line of plan.pathLines) {
		if (removeTextFromFile(line.file, line.text)) removed.push(`Relay's PATH line in ${show(line.file)}`);
	}

	// The app goes last but one: everything above runs from it.
	if (plan.app.kind === "npm") {
		const error = context.removeApp(plan.app);
		if (error) failed.push(`the app: ${error}`);
		else removed.push(`the app (${plan.app.packageName})`);
	}
	if (plan.app.kind === "binary") {
		// Removing the running binary's file is fine: this process keeps it open until it exits.
		try {
			rmSync(plan.app.link, { force: true });
			rmSync(plan.app.versionsDir, { recursive: true, force: true });
			const binDir = path.dirname(plan.app.link);
			if (existsSync(binDir) && readdirSync(binDir).length === 0) rmdirSync(binDir);
			removed.push(`the app (${show(plan.app.link)} and ${show(plan.app.versionsDir)})`);
		} catch (error) {
			failed.push(`the app: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (plan.standaloneNode) remove(plan.standaloneNode, `the Node.js in ${show(plan.standaloneNode)}`);

	if (choices.keepData) {
		for (const dir of plan.runtimePieces) remove(dir, show(dir));
		rmSync(installRecordPath(context.home), { force: true });
	} else {
		remove(plan.relayDir, `${show(plan.relayDir)} (settings, history and sign-ins)`);
		const agentOutside = path.relative(plan.relayDir, context.agentDir).startsWith("..");
		if (agentOutside && existsSync(context.agentDir)) remove(context.agentDir, show(context.agentDir));
	}
	return { removed, failed };
}

/** A choice given on the command line: true, false, or undefined when neither flag was given. */
function choice(
	onName: string,
	offName: string,
	on: boolean | undefined,
	off: boolean | undefined,
): boolean | undefined {
	if (on && off) throw new Error(`Choose one of --${onName} and --${offName}.`);
	return on ? true : off ? false : undefined;
}

/** Runs `relay uninstall`. Returns the exit code. */
export async function runUninstallCommand(args: string[], context: UninstallContext): Promise<number> {
	const { values } = parseArgs({
		args,
		strict: true,
		allowPositionals: false,
		options: {
			yes: { type: "boolean" },
			export: { type: "boolean" },
			"no-export": { type: "boolean" },
			"keep-data": { type: "boolean" },
			"remove-data": { type: "boolean" },
		},
	});
	const exportFlag = choice("export", "no-export", values.export, values["no-export"]);
	const keepFlag = choice("keep-data", "remove-data", values["keep-data"], values["remove-data"]);

	const plan = planUninstall(context);
	for (const line of describePlan(plan, context.home)) context.log(line);
	context.log("");

	const needsAnswer = exportFlag === undefined || keepFlag === undefined;
	if (needsAnswer && !values.yes && !context.isTTY) {
		context.log(
			`Nothing was removed. Run "${APP_NAME} uninstall --yes" to remove these (it keeps ${displayHomePath(plan.relayDir, context.home)}), or run it in a terminal to choose.`,
		);
		return 1;
	}
	const exportFirst =
		exportFlag ??
		(values.yes ? false : await context.ask("Export your local history to your home folder first?", true));
	const keepData =
		keepFlag ??
		(values.yes
			? true
			: await context.ask(
					`Keep ${displayHomePath(plan.relayDir, context.home)}, with your settings, history and sign-ins?`,
					true,
				));

	const { removed, failed } = await runUninstall(plan, { exportFirst, keepData }, context);
	context.log("");
	context.log("Removed:");
	for (const line of removed) context.log(`  ✓ ${line}`);
	if (keepData)
		context.log(`Kept ${displayHomePath(plan.relayDir, context.home)}: your settings, history and sign-ins.`);
	for (const line of failed) context.log(`  ✗ ${line}`);
	if (plan.pathLines.length > 0 || plan.uv?.profileLines.length) {
		context.log("Open a new terminal for the PATH change to take effect.");
	}
	return failed.length > 0 ? 1 : 0;
}

/** How this copy of Relay was installed, from where it runs. */
export function detectInstalledApp(
	packageDir: string = getPackageDir(),
	binaryInstall: { link: string; versionsDir: string } | undefined = getBinaryInstall(),
): InstalledApp {
	if (binaryInstall) {
		return { kind: "binary", link: binaryInstall.link, versionsDir: binaryInstall.versionsDir };
	}
	const parent = path.dirname(packageDir);
	const root = path.basename(parent).startsWith("@") ? path.dirname(parent) : parent;
	const lowered = packageDir.toLowerCase().replace(/\\/gu, "/");
	if (lowered.includes("/cellar/")) {
		return { kind: "elsewhere", packageDir, how: "Homebrew installed it; run brew uninstall for that" };
	}
	if (path.basename(root) === "node_modules" && path.basename(path.dirname(root)) === "lib") {
		let packageName = path.basename(packageDir);
		try {
			packageName =
				(JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as { name?: string }).name ??
				packageName;
		} catch {
			// The folder name is the package name for an npm global install.
		}
		return { kind: "npm", prefix: path.dirname(path.dirname(root)), packageName };
	}
	return { kind: "elsewhere", packageDir, how: "this Relay runs from a source folder, which stays" };
}

/** The real machine: npm, the background service, the export and a terminal. */
export function defaultUninstallContext(options: {
	stopBackgroundService: UninstallContext["stopBackgroundService"];
	exportHistory: UninstallContext["exportHistory"];
	ask: UninstallContext["ask"];
}): UninstallContext {
	return {
		home: os.homedir(),
		agentDir: getAgentDir(),
		app: detectInstalledApp(),
		env: process.env,
		stopBackgroundService: options.stopBackgroundService,
		exportHistory: options.exportHistory,
		removeApp: (app) => {
			const result = spawnSync(
				"npm",
				["uninstall", "-g", "--prefix", app.prefix, app.packageName, "--loglevel=error"],
				{
					encoding: "utf8",
					env: { ...process.env, npm_config_update_notifier: "false" },
				},
			);
			if (result.status === 0) return undefined;
			return (result.stderr || result.error?.message || `npm exited with ${result.status}`).trim().split("\n")[0];
		},
		ask: options.ask,
		isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
		log: (line) => console.log(line),
	};
}
