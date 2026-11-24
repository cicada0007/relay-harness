/**
 * The Claude-plan runtime: Anthropic's Claude Agent SDK and its native Claude Code binary, installed per user with
 * consent into <agentDir>/runtimes/claude-agent-sdk/<version>/ and loaded at runtime. Relay never ships the SDK: it is
 * not a dependency, not bundled, and not reachable when the route is turned off (RELAY_CLAUDE_PLAN=0 locally, or the
 * downloaded catalogue's claudePlan.enabled false).
 *
 * Install: `npm ci` against the lockfile Relay ships (runtime-lock.generated.ts), so npm checks every package's sha512
 * before unpacking, into a temporary directory that is verified and then renamed into place. A failed or partial
 * install never leaves a directory that reads as installed, and an install lock keeps two Relay processes from
 * installing over each other. The binary's sha256 is checked against the checksum the SDK ships in manifest.json
 * (platforms.<platform>.checksum), which Relay also pins.
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	access,
	chmod,
	constants,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getLogger } from "@relay/ai";
import lockfile from "proper-lockfile";
import { getAgentDir, VERSION } from "../../config.js";
import { buildClaudePlanEnv } from "./env.js";
import { parseClaudeCodeVersion } from "./models.js";
import {
	CLAUDE_AGENT_SDK_BINARIES,
	CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
	CLAUDE_AGENT_SDK_RUNTIME_LOCK,
	CLAUDE_AGENT_SDK_RUNTIME_PACKAGE_JSON,
	CLAUDE_AGENT_SDK_VERSION,
} from "./runtime-lock.generated.js";
import type { ClaudeAgentSdkModule } from "./sdk-types.js";

export { CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION, CLAUDE_AGENT_SDK_VERSION };

const log = getLogger("coding-agent.claude-plan");

export const CLAUDE_AGENT_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

/**
 * The local opt-out. The Claude-plan route is on by default; `RELAY_CLAUDE_PLAN=0` (or `false`, `off`) turns it off on
 * this machine, and nothing of it is then reachable from product code. The downloaded catalogue's `claudePlan.enabled`
 * is the remote kill switch on top of this (provider.ts): it can turn the route off, never on.
 */
export const CLAUDE_PLAN_FLAG_ENV = "RELAY_CLAUDE_PLAN";

const CLAUDE_PLAN_OPT_OUT_VALUES: ReadonlySet<string> = new Set(["0", "false", "off"]);

/** Whether the route is on locally: true unless RELAY_CLAUDE_PLAN is 0, false or off (any case, spaces ignored). */
export function isClaudePlanEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[CLAUDE_PLAN_FLAG_ENV]?.trim().toLowerCase();
	return value === undefined || !CLAUDE_PLAN_OPT_OUT_VALUES.has(value);
}

/** Said when the local opt-out turned the route off. */
export const CLAUDE_PLAN_OPTED_OUT_MESSAGE = `The Claude plan route is turned off on this machine (${CLAUDE_PLAN_FLAG_ENV}=0). Unset ${CLAUDE_PLAN_FLAG_ENV} to use it.`;

export type ClaudePlanRuntimeErrorCode =
	| "disabled"
	| "consent_refused"
	| "unsupported_platform"
	| "npm_failed"
	| "lock_failed"
	| "integrity"
	| "not_installed"
	| "executable_invalid"
	| "version_probe_failed"
	| "load_failed"
	| "not_implemented";

export class ClaudePlanRuntimeError extends Error {
	readonly code: ClaudePlanRuntimeErrorCode;

	constructor(code: ClaudePlanRuntimeErrorCode, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "ClaudePlanRuntimeError";
		this.code = code;
	}
}

function assertEnabled(env: NodeJS.ProcessEnv | undefined): void {
	if (!isClaudePlanEnabled(env)) {
		throw new ClaudePlanRuntimeError("disabled", CLAUDE_PLAN_OPTED_OUT_MESSAGE);
	}
}

// Paths and platform

export function claudeAgentSdkRuntimesRoot(agentDir: string = getAgentDir()): string {
	return join(agentDir, "runtimes", "claude-agent-sdk");
}

export function claudeAgentSdkInstallDir(agentDir: string = getAgentDir()): string {
	return join(claudeAgentSdkRuntimesRoot(agentDir), CLAUDE_AGENT_SDK_VERSION);
}

function isMuslLinux(): boolean {
	if (process.platform !== "linux") return false;
	try {
		const report = process.report?.getReport() as unknown as { header?: { glibcVersionRuntime?: string } };
		return report?.header !== undefined && report.header.glibcVersionRuntime === undefined;
	} catch {
		return false;
	}
}

/**
 * The SDK's platform key for this machine (`darwin-arm64`, `linux-x64-musl`, `win32-x64`, ...), resolved the way the
 * SDK resolves its own binary package, or undefined when the pinned SDK ships no binary for it.
 */
export function detectClaudeCodePlatform(
	platform: string = process.platform,
	arch: string = process.arch,
	musl: boolean = isMuslLinux(),
): string | undefined {
	const key = platform === "linux" && musl ? `linux-${arch}-musl` : `${platform}-${arch}`;
	return Object.hasOwn(CLAUDE_AGENT_SDK_BINARIES, key) ? key : undefined;
}

function platformPackage(platform: string): string {
	return `${CLAUDE_AGENT_SDK_PACKAGE}-${platform}`;
}

function pinnedBinary(platform: string): { binary: string; sha256: string; size: number } {
	const pinned = CLAUDE_AGENT_SDK_BINARIES[platform];
	if (!pinned) {
		throw new ClaudePlanRuntimeError(
			"unsupported_platform",
			`Claude Agent SDK ${CLAUDE_AGENT_SDK_VERSION} has no Claude Code binary for ${platform}.`,
		);
	}
	return pinned;
}

function binaryRelativePath(platform: string): string {
	return join("node_modules", platformPackage(platform), pinnedBinary(platform).binary);
}

// Install files

interface RuntimeLockEntry {
	version?: string;
	optional?: boolean;
	dependencies?: Record<string, string>;
	[field: string]: unknown;
}

interface RuntimeLock {
	packages: Record<string, RuntimeLockEntry>;
	[field: string]: unknown;
}

/**
 * package.json and package-lock.json for one platform: the SDK and that platform's binary package are direct
 * dependencies, so `npm ci --omit=optional` installs exactly those two and skips the other platforms' binaries (npm
 * cannot tell glibc from musl, so on Linux it would otherwise install both). Every entry keeps the shipped integrity.
 */
export function runtimeInstallFiles(platform: string): { packageJson: object; lock: RuntimeLock } {
	pinnedBinary(platform);
	const dependencies = {
		[CLAUDE_AGENT_SDK_PACKAGE]: CLAUDE_AGENT_SDK_VERSION,
		[platformPackage(platform)]: CLAUDE_AGENT_SDK_VERSION,
	};
	const lock = JSON.parse(JSON.stringify(CLAUDE_AGENT_SDK_RUNTIME_LOCK)) as RuntimeLock;
	const root = lock.packages[""];
	const binaryEntry = lock.packages[`node_modules/${platformPackage(platform)}`];
	if (!root || !binaryEntry) {
		throw new ClaudePlanRuntimeError("integrity", `The shipped runtime lockfile has no entry for ${platform}.`);
	}
	root.dependencies = dependencies;
	delete binaryEntry.optional;
	return { packageJson: { ...CLAUDE_AGENT_SDK_RUNTIME_PACKAGE_JSON, dependencies }, lock };
}

/**
 * The npm arguments for an install into `dir`. `npm ci` rather than `npm install <spec>`: it installs exactly the
 * shipped lockfile, refuses when package.json and the lock disagree, never rewrites the lock, and checks every tarball
 * against the lock's sha512. A throwaway `cache` keeps the ~165 MB download out of the person's ~/.npm.
 */
export function runtimeNpmArgs(dir: string, cacheDir: string): string[] {
	return [
		"ci",
		"--prefix",
		dir,
		"--cache",
		cacheDir,
		"--ignore-scripts",
		"--legacy-peer-deps",
		"--omit=optional",
		"--no-audit",
		"--no-fund",
		"--no-update-notifier",
		"--loglevel=error",
	];
}

export interface NpmRunResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

/** Runs npm. Injected in tests; the default spawns the person's npm (or the configured npmCommand). */
export type NpmRunner = (
	command: readonly string[],
	args: readonly string[],
	options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<NpmRunResult>;

const OUTPUT_TAIL_BYTES = 8 * 1024;

function appendTail(previous: string, chunk: Buffer): string {
	const next = previous + chunk.toString("utf8");
	return next.length > OUTPUT_TAIL_BYTES ? next.slice(-OUTPUT_TAIL_BYTES) : next;
}

export const defaultNpmRunner: NpmRunner = (command, args, options) =>
	new Promise((resolve) => {
		const [program = "npm", ...prefixArgs] = command;
		const windows = process.platform === "win32";
		const child = spawn(windows && program === "npm" ? "npm.cmd" : program, [...prefixArgs, ...args], {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
			shell: windows,
			windowsHide: true,
			signal: options.signal,
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout = appendTail(stdout, chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr = appendTail(stderr, chunk);
		});
		child.on("error", (error) => resolve({ code: null, stdout, stderr: `${stderr}${error.message}` }));
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});

/** npm's own lifecycle variables from a parent npm/npx would redirect the install (a global prefix, for example). */
function npmChildEnv(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(parent)) {
		if (/^npm_(config|package|lifecycle)_/i.test(name) || /^npm_(execpath|node_execpath|command)$/i.test(name)) {
			continue;
		}
		env[name] = value;
	}
	return env;
}

// Integrity

export async function sha256File(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

const MARKER_FILE = ".relay-runtime.json";

interface RuntimeMarker {
	schema: 1;
	sdkVersion: string;
	claudeCodeVersion: string;
	platform: string;
	binary: string;
	sha256: string;
	size: number;
	mtimeMs: number;
	installedAt: string;
}

/** An installed, verified runtime. */
export interface ClaudeAgentSdkRuntime {
	installDir: string;
	sdkVersion: string;
	/** The Claude Code version the SDK bundles (manifest.json `version`). */
	claudeCodeVersion: string;
	platform: string;
	/** The native Claude Code binary; pass it as `pathToClaudeCodeExecutable`. */
	binaryPath: string;
	/** The SDK's main entry (sdk.mjs). */
	sdkEntryPath: string;
}

function runtimeFor(installDir: string, platform: string): ClaudeAgentSdkRuntime {
	return {
		installDir,
		sdkVersion: CLAUDE_AGENT_SDK_VERSION,
		claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
		platform,
		binaryPath: join(installDir, binaryRelativePath(platform)),
		sdkEntryPath: join(installDir, "node_modules", CLAUDE_AGENT_SDK_PACKAGE, "sdk.mjs"),
	};
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
	try {
		const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
		return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

function integrityError(message: string): ClaudePlanRuntimeError {
	return new ClaudePlanRuntimeError("integrity", `${message} Refusing to use it.`);
}

/** Checks the binary at `path` against the pinned size and sha256 for `platform`. */
export async function verifyClaudeCodeBinary(
	path: string,
	platform: string,
): Promise<{ size: number; mtimeMs: number }> {
	const pinned = pinnedBinary(platform);
	const info = await stat(path).catch(() => undefined);
	if (!info?.isFile()) throw integrityError(`The Claude Code binary is missing at ${path}.`);
	if (info.size !== pinned.size) {
		throw integrityError(`The Claude Code binary at ${path} is ${info.size} bytes; ${pinned.size} expected.`);
	}
	const actual = await sha256File(path);
	if (actual !== pinned.sha256) {
		throw integrityError(
			`Claude Code binary checksum mismatch for ${platform}: expected sha256 ${pinned.sha256}, got ${actual} (${path}).`,
		);
	}
	return { size: info.size, mtimeMs: info.mtimeMs };
}

/**
 * Verifies a freshly installed tree: the SDK version, the Claude Code version and binary checksum in its manifest.json
 * (which must equal what Relay pins), and the binary itself. Returns the marker to write.
 */
async function verifyInstalledTree(dir: string, platform: string): Promise<RuntimeMarker> {
	const sdkDir = join(dir, "node_modules", CLAUDE_AGENT_SDK_PACKAGE);
	const sdkPackage = await readJson(join(sdkDir, "package.json"));
	if (sdkPackage?.version !== CLAUDE_AGENT_SDK_VERSION) {
		throw integrityError(
			`npm installed ${CLAUDE_AGENT_SDK_PACKAGE} ${String(sdkPackage?.version)}; ${CLAUDE_AGENT_SDK_VERSION} expected.`,
		);
	}
	const manifest = await readJson(join(sdkDir, "manifest.json"));
	if (manifest?.version !== CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION) {
		throw integrityError(
			`The SDK's manifest.json names Claude Code ${String(manifest?.version)}; ${CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION} expected.`,
		);
	}
	const platforms = manifest.platforms as Record<string, { checksum?: unknown; binary?: unknown }> | undefined;
	const pinned = pinnedBinary(platform);
	const shipped = platforms?.[platform];
	if (shipped?.checksum !== pinned.sha256 || shipped?.binary !== pinned.binary) {
		throw integrityError(
			`The SDK's manifest.json checksum for ${platform} (${String(shipped?.checksum)}) differs from the pinned ${pinned.sha256}.`,
		);
	}
	const binaryPath = join(dir, binaryRelativePath(platform));
	const { size, mtimeMs } = await verifyClaudeCodeBinary(binaryPath, platform);
	if (process.platform !== "win32") {
		await access(binaryPath, constants.X_OK).catch(() => chmod(binaryPath, 0o755));
	}
	return {
		schema: 1,
		sdkVersion: CLAUDE_AGENT_SDK_VERSION,
		claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
		platform,
		binary: binaryRelativePath(platform),
		sha256: pinned.sha256,
		size,
		mtimeMs,
		installedAt: new Date().toISOString(),
	};
}

const verifiedBinaries = new Map<string, string>();

function statKey(size: number, mtimeMs: number): string {
	return `${size}:${mtimeMs}`;
}

/**
 * The runtime at `installDir` if it is completely installed for this pin and platform, else undefined. A binary whose
 * size or modification time changed since the install is re-hashed, and a mismatch is refused.
 */
async function readInstalledRuntime(installDir: string, platform: string): Promise<ClaudeAgentSdkRuntime | undefined> {
	const marker = (await readJson(join(installDir, MARKER_FILE))) as Partial<RuntimeMarker> | undefined;
	if (
		marker?.schema !== 1 ||
		marker.sdkVersion !== CLAUDE_AGENT_SDK_VERSION ||
		marker.claudeCodeVersion !== CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION ||
		marker.platform !== platform ||
		marker.sha256 !== pinnedBinary(platform).sha256
	) {
		return undefined;
	}
	const runtime = runtimeFor(installDir, platform);
	const info = await stat(runtime.binaryPath).catch(() => undefined);
	const entry = await stat(runtime.sdkEntryPath).catch(() => undefined);
	if (!info?.isFile() || !entry?.isFile()) return undefined;
	if (info.size !== marker.size || info.mtimeMs !== marker.mtimeMs) {
		await verifyClaudeCodeBinary(runtime.binaryPath, platform);
	}
	return runtime;
}

// Install

export interface RuntimeInstallRequest {
	sdkVersion: string;
	claudeCodeVersion: string;
	platform: string;
	installDir: string;
	/** Size of the Claude Code binary once unpacked. */
	binaryBytes: number;
}

export interface ClaudeAgentSdkRuntimeOptions {
	agentDir?: string;
	/** Read for the kill switch only. Defaults to process.env. */
	env?: NodeJS.ProcessEnv;
	/** Overrides the detected platform key (tests). */
	platform?: string;
}

export interface EnsureClaudeAgentSdkRuntimeOptions extends ClaudeAgentSdkRuntimeOptions {
	/** Asked before anything is downloaded or written. Nothing is installed unless it returns true. */
	consent: (request: RuntimeInstallRequest) => boolean | Promise<boolean>;
	/** The npm command, as the `npmCommand` setting gives it. Defaults to ["npm"]. */
	npmCommand?: readonly string[];
	runNpm?: NpmRunner;
	/** Environment for npm. Defaults to process.env without npm's lifecycle variables. */
	npmEnv?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	/** How long to wait for another process's install. Defaults to 120 tries 5 s apart. */
	lockWait?: { retries: number; intervalMs: number };
}

/** The installed runtime for this pin and platform, or undefined. Never installs. */
export async function getInstalledClaudeAgentSdkRuntime(
	options: ClaudeAgentSdkRuntimeOptions = {},
): Promise<ClaudeAgentSdkRuntime | undefined> {
	assertEnabled(options.env);
	const platform = options.platform ?? detectClaudeCodePlatform();
	if (!platform) return undefined;
	return readInstalledRuntime(claudeAgentSdkInstallDir(options.agentDir), platform);
}

async function removeQuietly(path: string): Promise<void> {
	await rm(path, { recursive: true, force: true }).catch(() => undefined);
}

/** Leftovers of interrupted installs of this version. Only called while holding the install lock. */
async function removeStaleTemporaryDirs(root: string): Promise<void> {
	const entries = await readdir(root).catch(() => [] as string[]);
	const prefixes = [`.tmp-${CLAUDE_AGENT_SDK_VERSION}-`, `.trash-${CLAUDE_AGENT_SDK_VERSION}-`];
	await Promise.all(
		entries.filter((name) => prefixes.some((p) => name.startsWith(p))).map((name) => removeQuietly(join(root, name))),
	);
}

/**
 * The installed runtime, installing it first when missing. Asks `consent` before writing anything; a refusal throws
 * `consent_refused` and leaves the disk untouched.
 */
export async function ensureClaudeAgentSdkRuntime(
	options: EnsureClaudeAgentSdkRuntimeOptions,
): Promise<ClaudeAgentSdkRuntime> {
	assertEnabled(options.env);
	const platform = options.platform ?? detectClaudeCodePlatform();
	if (!platform) {
		throw new ClaudePlanRuntimeError(
			"unsupported_platform",
			`Claude Agent SDK ${CLAUDE_AGENT_SDK_VERSION} has no Claude Code binary for ${process.platform}-${process.arch}.`,
		);
	}
	const installDir = claudeAgentSdkInstallDir(options.agentDir);
	const existing = await readInstalledRuntime(installDir, platform);
	if (existing) return existing;

	const approved = await options.consent({
		sdkVersion: CLAUDE_AGENT_SDK_VERSION,
		claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
		platform,
		installDir,
		binaryBytes: pinnedBinary(platform).size,
	});
	if (!approved) {
		throw new ClaudePlanRuntimeError("consent_refused", "Installing the Claude Agent SDK was declined.");
	}

	const root = claudeAgentSdkRuntimesRoot(options.agentDir);
	await mkdir(root, { recursive: true });
	const wait = options.lockWait ?? { retries: 120, intervalMs: 5000 };
	let compromised: Error | undefined;
	let release: (() => Promise<void>) | undefined;
	try {
		release = await lockfile.lock(root, {
			lockfilePath: join(root, `${CLAUDE_AGENT_SDK_VERSION}.install.lock`),
			realpath: false,
			stale: 60_000,
			update: 15_000,
			retries: { retries: wait.retries, factor: 1, minTimeout: wait.intervalMs, maxTimeout: wait.intervalMs },
			onCompromised: (error) => {
				compromised = error;
			},
		});
	} catch (error) {
		throw new ClaudePlanRuntimeError(
			"lock_failed",
			`Another Relay process is installing the Claude Agent SDK into ${root}; try again when it finishes.`,
			{ cause: error },
		);
	}
	try {
		const installedMeanwhile = await readInstalledRuntime(installDir, platform);
		if (installedMeanwhile) return installedMeanwhile;
		await removeStaleTemporaryDirs(root);
		return await installInto(root, installDir, platform, options, () => compromised);
	} finally {
		await release().catch(() => undefined);
	}
}

async function installInto(
	root: string,
	installDir: string,
	platform: string,
	options: EnsureClaudeAgentSdkRuntimeOptions,
	compromised: () => Error | undefined,
): Promise<ClaudeAgentSdkRuntime> {
	const temp = await mkdtemp(join(root, `.tmp-${CLAUDE_AGENT_SDK_VERSION}-`));
	const cacheDir = `${temp}-npm-cache`;
	try {
		const { packageJson, lock } = runtimeInstallFiles(platform);
		await writeFile(join(temp, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
		await writeFile(join(temp, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
		const runNpm = options.runNpm ?? defaultNpmRunner;
		const started = Date.now();
		const result = await runNpm(
			options.npmCommand?.length ? options.npmCommand : ["npm"],
			runtimeNpmArgs(temp, cacheDir),
			{
				cwd: temp,
				env: options.npmEnv ?? npmChildEnv(process.env),
				signal: options.signal,
			},
		);
		if (result.code !== 0) {
			const detail = (result.stderr || result.stdout).trim().split("\n").slice(-12).join("\n");
			throw new ClaudePlanRuntimeError(
				"npm_failed",
				`Installing ${CLAUDE_AGENT_SDK_PACKAGE}@${CLAUDE_AGENT_SDK_VERSION} failed (npm exit ${String(result.code)}).${detail ? `\n${detail}` : ""}`,
			);
		}
		const marker = await verifyInstalledTree(temp, platform);
		await writeFile(join(temp, MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`);
		const lost = compromised();
		if (lost) {
			throw new ClaudePlanRuntimeError("lock_failed", `The install lock was lost: ${lost.message}`, { cause: lost });
		}
		await moveIntoPlace(root, temp, installDir, platform);
		log.info("installed Claude Agent SDK runtime", {
			sdkVersion: CLAUDE_AGENT_SDK_VERSION,
			claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
			platform,
			ms: Date.now() - started,
		});
		const runtime = runtimeFor(installDir, platform);
		verifiedBinaries.set(runtime.binaryPath, statKey(marker.size, marker.mtimeMs));
		return runtime;
	} finally {
		await removeQuietly(temp);
		await removeQuietly(cacheDir);
	}
}

/** Renames the verified temp tree to `installDir`, first moving aside anything there that is not a complete install. */
async function moveIntoPlace(root: string, temp: string, installDir: string, platform: string): Promise<void> {
	try {
		await rename(temp, installDir);
		return;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") throw error;
	}
	if (await readInstalledRuntime(installDir, platform).catch(() => undefined)) return;
	const trash = join(root, `.trash-${CLAUDE_AGENT_SDK_VERSION}-${process.pid}-${Date.now()}`);
	await rename(installDir, trash);
	await removeQuietly(trash);
	await rename(temp, installDir);
}

// Executable and version

export type ClaudeCodeVersionProbe = (binaryPath: string, env: Record<string, string>) => Promise<string>;

const defaultVersionProbe: ClaudeCodeVersionProbe = (binaryPath, env) =>
	new Promise((resolve, reject) => {
		execFile(
			binaryPath,
			["--version"],
			{ env, timeout: 20_000, maxBuffer: 64 * 1024, windowsHide: true },
			(error, stdout, stderr) => {
				if (error) reject(new Error(`${error.message}${stderr ? `\n${String(stderr).trim()}` : ""}`));
				else resolve(String(stdout));
			},
		);
	});

export interface ClaudeCodeExecutable {
	/** Pass as `pathToClaudeCodeExecutable`. */
	path: string;
	/** From `<path> --version`. */
	claudeCodeVersion: string;
	source: "bundled" | "override";
	/** Set for an override: the "untested combination" warning, also logged. */
	warning?: string;
}

export interface ResolveClaudeCodeExecutableOptions {
	/** Read for the kill switch only. Defaults to process.env. */
	env?: NodeJS.ProcessEnv;
	/** The `claude.executable` setting: an absolute path to a Claude Code binary to use instead of the SDK's. */
	override?: string;
	probeVersion?: ClaudeCodeVersionProbe;
	/** Environment for the version probe; defaults to the allowlisted child environment. */
	probeEnv?: Record<string, string>;
}

async function probe(
	binaryPath: string,
	options: ResolveClaudeCodeExecutableOptions,
): Promise<{ version: string; output: string }> {
	const env = options.probeEnv ?? buildClaudePlanEnv({ relayVersion: VERSION });
	let output: string;
	try {
		output = await (options.probeVersion ?? defaultVersionProbe)(binaryPath, env);
	} catch (error) {
		throw new ClaudePlanRuntimeError(
			"version_probe_failed",
			`\`${binaryPath} --version\` failed: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
	const version = parseClaudeCodeVersion(output);
	if (!version) {
		throw new ClaudePlanRuntimeError(
			"version_probe_failed",
			`\`${binaryPath} --version\` printed no Claude Code version: ${JSON.stringify(output.trim().slice(0, 200))}`,
		);
	}
	return { version, output };
}

export function untestedCombinationWarning(path: string, claudeCodeVersion: string): string {
	return `Untested combination: claude.executable is Claude Code ${claudeCodeVersion} (${path}); Relay's Claude Agent SDK ${CLAUDE_AGENT_SDK_VERSION} is tested with the Claude Code ${CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION} it ships.`;
}

/**
 * The Claude Code binary to run and its version. With an override (the `claude.executable` setting) that absolute path
 * is used as given, never looked up on PATH, and an "untested combination" warning is logged and returned. Otherwise the
 * runtime's own binary, whose sha256 is checked once per process and whose version must be the pinned one.
 */
export async function resolveClaudeCodeExecutable(
	runtime: ClaudeAgentSdkRuntime | undefined,
	options: ResolveClaudeCodeExecutableOptions = {},
): Promise<ClaudeCodeExecutable> {
	assertEnabled(options.env);
	if (options.override !== undefined) {
		const path = options.override;
		if (!isAbsolute(path)) {
			throw new ClaudePlanRuntimeError(
				"executable_invalid",
				`claude.executable must be an absolute path to a Claude Code binary (Relay never searches PATH), got ${JSON.stringify(path)}.`,
			);
		}
		const info = await stat(path).catch(() => undefined);
		if (!info?.isFile()) {
			throw new ClaudePlanRuntimeError("executable_invalid", `claude.executable ${path} is not a file.`);
		}
		if (process.platform !== "win32") {
			await access(path, constants.X_OK).catch((error: unknown) => {
				throw new ClaudePlanRuntimeError("executable_invalid", `claude.executable ${path} is not executable.`, {
					cause: error,
				});
			});
		}
		const { version } = await probe(path, options);
		const warning = untestedCombinationWarning(path, version);
		log.warn(warning, { path, claudeCodeVersion: version, sdkVersion: CLAUDE_AGENT_SDK_VERSION });
		return { path, claudeCodeVersion: version, source: "override", warning };
	}
	if (!runtime) {
		throw new ClaudePlanRuntimeError("not_installed", "The Claude Agent SDK runtime is not installed.");
	}
	const info = await stat(runtime.binaryPath).catch(() => undefined);
	if (!info) throw integrityError(`The Claude Code binary is missing at ${runtime.binaryPath}.`);
	if (verifiedBinaries.get(runtime.binaryPath) !== statKey(info.size, info.mtimeMs)) {
		const verified = await verifyClaudeCodeBinary(runtime.binaryPath, runtime.platform);
		verifiedBinaries.set(runtime.binaryPath, statKey(verified.size, verified.mtimeMs));
	}
	const { version } = await probe(runtime.binaryPath, options);
	if (version !== runtime.claudeCodeVersion) {
		throw integrityError(
			`${runtime.binaryPath} reports Claude Code ${version}; the pinned SDK ships ${runtime.claudeCodeVersion}.`,
		);
	}
	return { path: runtime.binaryPath, claudeCodeVersion: version, source: "bundled" };
}

// Loader

export interface ClaudeAgentSdk extends ClaudeAgentSdkModule {
	runtime: ClaudeAgentSdkRuntime;
}

const loadedSdks = new Map<string, Promise<ClaudeAgentSdk>>();

async function importSdk(runtime: ClaudeAgentSdkRuntime): Promise<ClaudeAgentSdk> {
	let loaded: Record<string, unknown>;
	try {
		// The SDK is installed per user at runtime and is never part of Relay's bundle, so this import has to be dynamic.
		loaded = (await import(pathToFileURL(runtime.sdkEntryPath).href)) as Record<string, unknown>;
	} catch (error) {
		throw new ClaudePlanRuntimeError(
			"load_failed",
			`Loading ${runtime.sdkEntryPath} failed: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
	for (const name of ["query", "createSdkMcpServer", "deleteSession", "AbortError"]) {
		if (typeof loaded[name] !== "function") {
			throw new ClaudePlanRuntimeError(
				"load_failed",
				`${runtime.sdkEntryPath} does not export ${name}; is it ${CLAUDE_AGENT_SDK_PACKAGE} ${runtime.sdkVersion}?`,
			);
		}
	}
	const module = loaded as unknown as ClaudeAgentSdkModule;
	return {
		runtime,
		query: module.query,
		createSdkMcpServer: module.createSdkMcpServer,
		deleteSession: module.deleteSession,
		AbortError: module.AbortError,
	};
}

/** Loads the installed SDK with a dynamic import from its install directory. Cached per process. */
export function loadClaudeAgentSdk(
	runtime: ClaudeAgentSdkRuntime,
	options: { env?: NodeJS.ProcessEnv } = {},
): Promise<ClaudeAgentSdk> {
	assertEnabled(options.env);
	let pending = loadedSdks.get(runtime.sdkEntryPath);
	if (!pending) {
		pending = importSdk(runtime);
		pending.catch(() => loadedSdks.delete(runtime.sdkEntryPath));
		loadedSdks.set(runtime.sdkEntryPath, pending);
	}
	return pending;
}
