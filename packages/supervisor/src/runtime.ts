/**
 * THE RUNTIME A REPOSITORY ASKS FOR (LOGIN_PLAN §8 "runtime missing", REPO-10).
 *
 * Detection reads the version a repository pins (`.nvmrc`, `.python-version`, `.tool-versions`, `go.mod`...) into the
 * blueprint's `runtime`. Before a run prepares anything, that version is compared with what this machine runs in the
 * repository, the way the blueprint's commands will find it: a version manager's shims answer per folder. When it is
 * missing, the version manager found on this machine can install it, with one exact command.
 *
 * ── A PIN IS NOT A COMMAND ──
 *
 * The version comes from the repository's files, so it is never put in a shell line. A command is offered only for a
 * plain version (`22`, `3.12.4`, `v20.11.1`), and it runs as an argument list; nvm, which is a shell function, gets the
 * version as a positional argument, never inside its script. Anything else — a range, an alias, a name with other
 * characters — is described, never offered.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type RuntimeTool = "node" | "python" | "go" | "ruby" | "rust" | "dotnet";

export const RUNTIME_TOOLS: readonly RuntimeTool[] = ["node", "python", "go", "ruby", "rust", "dotnet"];

export type VersionManager = "nvm" | "fnm" | "volta" | "pyenv" | "uv" | "asdf" | "mise";

/** The runtime the blueprint names. */
export interface WantedRuntime {
	tool: RuntimeTool;
	/** As the repository wrote it, with control characters removed. */
	version: string;
	/** A plain version, which a version manager can be asked to install. */
	pinned: boolean;
}

/** An install through a version manager: what a person reads, and what runs, which never passes through a shell line. */
export interface InstallCommand {
	manager: VersionManager;
	/** As a person would type it. */
	display: string;
	file: string;
	args: string[];
	env?: Record<string, string>;
}

export type RuntimeCheck =
	| { state: "ok"; wanted: WantedRuntime; installed: string }
	/** Nothing to compare, or no way to tell: the run goes on as it always did. */
	| { state: "unknown"; wanted?: WantedRuntime; reason: string }
	| {
			state: "missing";
			wanted: WantedRuntime;
			/** The version this machine runs instead, when it has one. */
			installed?: string;
			/** The command that installs it, with the first version manager found here that can. */
			install?: InstallCommand;
			/**
			 * The version manager already has it, and the shell does not use it: nvm and fnm select a version per shell,
			 * so installing again would change nothing. `use` is the command a person runs, shown and never run.
			 */
			inactive?: { manager: VersionManager; version: string; use: string };
	  };

/** What a check asks of this machine. Tests replace it; nothing in a test installs or runs a real toolchain. */
export interface RuntimeEnvironment {
	/** The version `tool` reports in `cwd`, as the blueprint's commands would run it, or undefined when there is none. */
	version(tool: RuntimeTool, cwd: string): Promise<string | undefined>;
	/** Whether a version manager is installed here. */
	hasManager(manager: VersionManager): Promise<boolean>;
	/** The versions of `tool` a manager that selects one per shell (nvm, fnm) keeps, whether or not one is in use. */
	installedWith?(manager: VersionManager, tool: RuntimeTool): Promise<string[]>;
}

/** The managers that pick a version per shell rather than per folder, so what they hold may not be what runs. */
const PER_SHELL: readonly VersionManager[] = ["nvm", "fnm"];

/** Go 1.21 and later fetch the toolchain go.mod asks for, as uv fetches a project's Python. */
const GO_FETCHES_TOOLCHAINS = [1, 21];

/** A version a manager may be asked to install: digits and dots, and nothing a shell or a flag could make use of. */
const PLAIN_VERSION = /^v?\d{1,4}(?:\.\d{1,4}){0,2}$/u;

/** The managers that install each runtime, in the order they are preferred. */
const MANAGERS: Record<RuntimeTool, readonly VersionManager[]> = {
	node: ["nvm", "fnm", "volta", "mise", "asdf"],
	python: ["pyenv", "uv", "mise", "asdf"],
	go: ["mise", "asdf"],
	ruby: ["mise", "asdf"],
	rust: ["mise", "asdf"],
	dotnet: ["mise", "asdf"],
};

/** asdf's plugin names, where they differ from the tool's. */
const ASDF_PLUGINS: Partial<Record<RuntimeTool, string>> = { node: "nodejs", go: "golang", dotnet: "dotnet-core" };

/** The blueprint's `runtime` (`node 22`, `python >=3.10`), or undefined when it names no runtime this knows. */
export function wantedRuntime(runtime: string | undefined): WantedRuntime | undefined {
	const [name = "", ...rest] = (runtime ?? "").trim().split(/\s+/u);
	const tool = RUNTIME_TOOLS.find((known) => known === name.toLowerCase());
	// Control characters would let a file rewrite the terminal the line is shown on, and a backtick end the quote the
	// version is shown in.
	const version = rest
		.join(" ")
		.replace(/[\u0000-\u001f\u007f`]/gu, "")
		.slice(0, 60);
	if (!tool || !version) {
		return undefined;
	}
	return { tool, version, pinned: PLAIN_VERSION.test(version) };
}

/**
 * Compares the runtime the blueprint names with this machine's. `packageManager` is the blueprint's: uv fetches the
 * Python a project pins by itself, so a uv project's Python is uv's to find.
 */
export async function checkRuntime(input: {
	runtime?: string;
	packageManager?: string;
	cwd: string;
	environment: RuntimeEnvironment;
	/** The repository pins its tools in `.tool-versions`, which asdf and mise read: they are asked first. */
	toolVersions?: boolean;
}): Promise<RuntimeCheck> {
	const wanted = wantedRuntime(input.runtime);
	if (!wanted) {
		return { state: "unknown", reason: "the blueprint names no runtime" };
	}
	if (wanted.tool === "python" && input.packageManager === "uv") {
		return { state: "unknown", wanted, reason: "uv installs the Python the project pins when it needs it" };
	}
	const installed = await input.environment.version(wanted.tool, input.cwd);
	if (installed !== undefined) {
		const satisfied = satisfies(wanted.tool, installed, wanted.version);
		if (satisfied === undefined) {
			return { state: "unknown", wanted, reason: `\`${wanted.version}\` is not a version this can compare` };
		}
		if (satisfied) {
			return { state: "ok", wanted, installed };
		}
		const have = parseVersion(installed);
		if (wanted.tool === "go" && have && compare(have.parts, GO_FETCHES_TOOLCHAINS) >= 0) {
			return { state: "unknown", wanted, reason: "go fetches the toolchain go.mod asks for when it needs it" };
		}
	}
	const found = {
		state: "missing" as const,
		wanted,
		...(installed === undefined ? {} : { installed }),
	};
	const inactive = await inactiveVersion(wanted, input.environment);
	if (inactive) {
		return { ...found, inactive };
	}
	const install = wanted.pinned ? await installFor(wanted, input.environment, input.toolVersions === true) : undefined;
	return { ...found, ...(install ? { install } : {}) };
}

/** A version a per-shell manager here already keeps that meets the pin, and the command that selects it. */
async function inactiveVersion(
	wanted: WantedRuntime,
	environment: RuntimeEnvironment,
): Promise<{ manager: VersionManager; version: string; use: string } | undefined> {
	for (const manager of MANAGERS[wanted.tool].filter((each) => PER_SHELL.includes(each))) {
		if (!environment.installedWith || !(await environment.hasManager(manager))) {
			continue;
		}
		const versions = (await environment.installedWith(manager, wanted.tool))
			.map((version) => version.replace(/^v/u, ""))
			.filter((version) => PLAIN_VERSION.test(version) && satisfies(wanted.tool, version, wanted.version));
		const version = versions.sort((a, b) => compare(parseVersion(b)?.parts ?? [], parseVersion(a)?.parts ?? []))[0];
		if (version) {
			const choose = wanted.pinned ? wanted.version.replace(/^v/u, "") : version;
			return { manager, version, use: `${manager} use ${choose}` };
		}
	}
	return undefined;
}

async function installFor(
	wanted: WantedRuntime,
	environment: RuntimeEnvironment,
	toolVersions: boolean,
): Promise<InstallCommand | undefined> {
	const order = toolVersions
		? [...MANAGERS[wanted.tool].filter((m) => m === "mise" || m === "asdf"), ...MANAGERS[wanted.tool]]
		: MANAGERS[wanted.tool];
	for (const manager of new Set(order)) {
		if (await environment.hasManager(manager)) {
			return installCommand(manager, wanted);
		}
	}
	return undefined;
}

/** The command that installs a plain version with `manager`; undefined for anything that is not a plain version. */
export function installCommand(manager: VersionManager, wanted: WantedRuntime): InstallCommand | undefined {
	if (!PLAIN_VERSION.test(wanted.version) || !MANAGERS[wanted.tool].includes(manager)) {
		return undefined;
	}
	const version = wanted.version.replace(/^v/u, "");
	const argv = (file: string, ...args: string[]): InstallCommand => ({
		manager,
		display: [file, ...args].join(" "),
		file,
		args,
	});
	switch (manager) {
		case "nvm": {
			// nvm is a shell function. Its script is sourced by a fixed line; the version is `$1`, never part of it.
			const nvmDir = process.env.NVM_DIR || join(homedir(), ".nvm");
			return {
				manager,
				display: `nvm install ${version}`,
				file: "bash",
				args: ["-c", '. "$NVM_DIR/nvm.sh" && nvm install "$1"', "nvm", version],
				env: { NVM_DIR: nvmDir },
			};
		}
		case "fnm":
			return argv("fnm", "install", version);
		case "volta":
			return argv("volta", "install", `node@${version}`);
		case "pyenv":
			return argv("pyenv", "install", "--skip-existing", version);
		case "uv":
			return argv("uv", "python", "install", version);
		case "mise":
			return argv("mise", "install", `${wanted.tool}@${version}`);
		case "asdf": {
			// asdf wants a whole version; for `22` or `3.12` it takes the newest release that starts so.
			const exact = version.split(".").length === 3 ? version : `latest:${version}`;
			return argv("asdf", "install", ASDF_PLUGINS[wanted.tool] ?? wanted.tool, exact);
		}
	}
}

/** One line: what is missing, and what this machine has instead. A version that is not plain is shown quoted. */
export function describeMissingRuntime(check: Extract<RuntimeCheck, { state: "missing" }>): string {
	const wanted = describeWanted(check.wanted);
	const runs =
		check.installed === undefined
			? "is not on this machine"
			: `is not what this machine runs here (it has ${check.wanted.tool} ${check.installed})`;
	const kept = check.inactive
		? `; ${check.inactive.manager} has ${check.wanted.tool} ${check.inactive.version}, but this shell does not use it`
		: "";
	return `${wanted}, which the blueprint's runtime names, ${runs}${kept}`;
}

/** `node 22`, or ``node `lts/iron` `` for what is not a plain version. */
export function describeWanted(wanted: WantedRuntime): string {
	return wanted.pinned ? `${wanted.tool} ${wanted.version}` : `${wanted.tool} \`${wanted.version}\``;
}

/**
 * Whether `installed` is what `wanted` asks for, or undefined when `wanted` is not a version or a range this can read
 * (`lts/iron`, `stable`). A plain version matches on the parts it gives, as `.nvmrc` and `.python-version` mean it,
 * except Go's, which `go.mod` gives as the least a toolchain must be.
 */
export function satisfies(tool: RuntimeTool, installed: string, wanted: string): boolean | undefined {
	const have = parseVersion(installed);
	if (!have) {
		return undefined;
	}
	const text = wanted.trim();
	if (PLAIN_VERSION.test(text)) {
		const want = parseVersion(text);
		if (!want) return undefined;
		return tool === "go" ? compare(have.parts, want.parts) >= 0 : startsWith(have.parts, want.parts);
	}
	// Ranges: `>=18`, `^20.1`, `>=3.10,<3.13`, `~=3.11`, `18 || 20`, `20.x`.
	const alternatives = text.split("||").map((part) => part.trim());
	let any = false;
	for (const alternative of alternatives) {
		const comparators = alternative.split(/[\s,]+/u).filter(Boolean);
		if (comparators.length === 0) return undefined;
		let all = true;
		for (const comparator of comparators) {
			const result = meets(have.parts, comparator);
			if (result === undefined) return undefined;
			all &&= result;
		}
		any ||= all;
	}
	return any;
}

function meets(have: number[], comparator: string): boolean | undefined {
	const match = /^(>=|<=|>|<|==|=|!=|\^|~=|~)?v?(\d+(?:\.(?:\d+|[xX*]))*)$/u.exec(comparator);
	if (!match) {
		return comparator === "*" || comparator === "x" ? true : undefined;
	}
	const op = match[1] ?? "";
	const parts = (match[2] ?? "").split(".");
	const wildcard = parts.findIndex((part) => !/^\d+$/u.test(part));
	const want = (wildcard === -1 ? parts : parts.slice(0, wildcard)).map(Number);
	if (wildcard !== -1 || op === "" || op === "=" || op === "==") {
		return op === "" || op === "=" || op === "==" ? startsWith(have, want) : undefined;
	}
	const order = compare(have, want);
	switch (op) {
		case ">=":
			return order >= 0;
		case ">":
			return order > 0;
		case "<=":
			return order <= 0 || startsWith(have, want);
		case "<":
			return order < 0;
		case "!=":
			return !startsWith(have, want);
		case "^": {
			// The first non-zero part given stays; the rest may grow.
			const fixed = Math.max(
				0,
				want.findIndex((part) => part !== 0),
			);
			return order >= 0 && startsWith(have, want.slice(0, fixed + 1));
		}
		case "~":
			// npm's tilde: the major and minor stay when both are given, else the major.
			return order >= 0 && startsWith(have, want.slice(0, want.length >= 2 ? 2 : 1));
		case "~=":
			return order >= 0 && startsWith(have, want.slice(0, Math.max(1, want.length - 1)));
		default:
			return undefined;
	}
}

function parseVersion(text: string): { parts: number[] } | undefined {
	const match = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/u.exec(text);
	if (!match) return undefined;
	return { parts: [match[1], match[2], match[3]].filter((part) => part !== undefined).map(Number) };
}

function startsWith(have: number[], want: number[]): boolean {
	return want.every((part, index) => have[index] === part);
}

function compare(left: number[], right: number[]): number {
	for (let index = 0; index < Math.max(left.length, right.length); index++) {
		const difference = (left[index] ?? 0) - (right[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

/** How each runtime says its version. Each is a program and its arguments, run without a shell. */
const PROBES: Record<RuntimeTool, Array<{ file: string; args: string[] }>> = {
	node: [{ file: "node", args: ["--version"] }],
	python: [
		{ file: "python3", args: ["--version"] },
		{ file: "python", args: ["--version"] },
	],
	go: [{ file: "go", args: ["version"] }],
	ruby: [{ file: "ruby", args: ["--version"] }],
	rust: [{ file: "rustc", args: ["--version"] }],
	dotnet: [{ file: "dotnet", args: ["--version"] }],
};

const PROBE_TIMEOUT_MS = 15_000;

/**
 * ASKING IS NOT INSTALLING. Some managers fetch a missing pinned version the moment its program runs: mise's shims, and
 * rustup for a `rust-toolchain` file. Go 1.21 and later fetch the toolchain go.mod names, so Go is asked outside the
 * repository and told to use its own. Asking for a version never installs one.
 */
const PROBE_ENV: Readonly<Record<string, string>> = {
	MISE_NOT_FOUND_AUTO_INSTALL: "false",
	MISE_AUTO_INSTALL: "false",
	RUSTUP_AUTO_INSTALL: "0",
	GOTOOLCHAIN: "local",
};

/** This machine, as the blueprint's commands find it: the PATH they inherit, run in the repository's folder. */
export function machineEnvironment(env: NodeJS.ProcessEnv = process.env): RuntimeEnvironment {
	const probeEnv = { ...env, ...PROBE_ENV };
	return {
		async version(tool, cwd) {
			const where = tool === "go" ? tmpdir() : cwd;
			for (const probe of PROBES[tool]) {
				const options = { cwd: where, env: probeEnv, timeout: PROBE_TIMEOUT_MS };
				const output = await execFileAsync(probe.file, probe.args, options).then(
					({ stdout, stderr }) => `${stdout}\n${stderr}`,
					() => undefined,
				);
				const version = output === undefined ? undefined : parseVersion(output);
				if (version) {
					return version.parts.join(".");
				}
			}
			return undefined;
		},
		async hasManager(manager) {
			if (manager === "nvm") {
				return existsSync(join(env.NVM_DIR || join(homedir(), ".nvm"), "nvm.sh"));
			}
			return (env.PATH ?? "")
				.split(delimiter)
				.filter(Boolean)
				.some((dir) => existsSync(join(dir, manager)));
		},
		async installedWith(manager, tool) {
			if (tool !== "node") {
				return [];
			}
			const dirs =
				manager === "nvm"
					? [join(env.NVM_DIR || join(homedir(), ".nvm"), "versions", "node")]
					: manager === "fnm"
						? [
								env.FNM_DIR,
								join(homedir(), ".local", "share", "fnm"),
								join(homedir(), "Library", "Application Support", "fnm"),
							]
								.filter((dir): dir is string => Boolean(dir))
								.map((dir) => join(dir, "node-versions"))
						: [];
			const versions: string[] = [];
			for (const dir of dirs) {
				versions.push(...(await readdir(dir).catch(() => [] as string[])));
			}
			return versions;
		},
	};
}
