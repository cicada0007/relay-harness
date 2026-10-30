import { spawnSync } from "child_process";
import { createHash } from "crypto";
import {
	accessSync,
	appendFileSync,
	constants,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
} from "fs";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join, resolve, sep, win32 } from "path";
import { fileURLToPath } from "url";
import { type BinaryInstall, detectBinaryInstall } from "./utils/binary-install.js";
import { shouldUseWindowsShell } from "./utils/child-process.js";
import { normalizeSocketPath } from "./utils/daemon-socket-path.js";

// =============================================================================
// Package Detection
// =============================================================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Detect if we're running as a Bun compiled binary.
 * Bun binaries have import.meta.url containing "$bunfs", "~BUN", or "%7EBUN" (Bun's virtual filesystem path)
 */
export const isBunBinary =
	import.meta.url.includes("$bunfs") || import.meta.url.includes("~BUN") || import.meta.url.includes("%7EBUN");

/** Detect if Bun is the runtime (compiled binary or bun run) */
export const isBunRuntime = !!process.versions.bun;

export const SELF_UPDATE_INTERACTIVE_CHILD_ENV = "RELAY_INTERACTIVE_SELF_UPDATE";
export const SELF_UPDATE_NOT_ATTEMPTED_EXIT_CODE = 75;

// =============================================================================
// Install Method Detection
// =============================================================================

export type InstallMethod = "bun-binary" | "homebrew" | "npm" | "pnpm" | "yarn" | "bun" | "unknown";

interface SelfUpdateCommandStep {
	command: string;
	args: string[];
	display: string;
}

export interface SelfUpdateCommand extends SelfUpdateCommandStep {
	steps?: SelfUpdateCommandStep[];
}

function makeSelfUpdateCommand(
	installStep: SelfUpdateCommandStep,
	uninstallStep?: SelfUpdateCommandStep,
	options: { uninstallAfterInstall?: boolean } = {},
): SelfUpdateCommand {
	if (!uninstallStep) return installStep;
	if (options.uninstallAfterInstall) {
		return {
			...installStep,
			display: `${installStep.display} && ${uninstallStep.display}`,
			steps: [installStep, uninstallStep],
		};
	}
	return {
		...installStep,
		display: `${uninstallStep.display} && ${installStep.display}`,
		steps: [uninstallStep, installStep],
	};
}

function makeSelfUpdateCommandStep(command: string, args: string[]): SelfUpdateCommandStep {
	return {
		command,
		args,
		display: [command, ...args].map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" "),
	};
}

export function detectInstallMethod(): InstallMethod {
	if (isBunBinary) {
		return "bun-binary";
	}
	if (isHomebrewInstall()) {
		return "homebrew";
	}

	const resolvedPath = `${__dirname}\0${process.execPath || ""}`.toLowerCase().replace(/\\/g, "/");

	if (resolvedPath.includes("/pnpm/") || resolvedPath.includes("/.pnpm/")) {
		return "pnpm";
	}
	if (resolvedPath.includes("/yarn/") || resolvedPath.includes("/.yarn/")) {
		return "yarn";
	}
	if (isBunRuntime || resolvedPath.includes("/install/global/node_modules/")) {
		return "bun";
	}
	if (resolvedPath.includes("/npm/") || resolvedPath.includes("/node_modules/")) {
		return "npm";
	}

	return "unknown";
}

function isHomebrewInstall(): boolean {
	const packageDir = getPackageDir().toLowerCase().replace(/\\/g, "/");
	return packageDir.includes("/cellar/") && packageDir.includes("/libexec/lib/node_modules/");
}

function getInferredNpmInstall(): { root: string; prefix: string } | undefined {
	const packageDir = getPackageDir();
	const path = process.platform === "win32" || packageDir.includes("\\") ? win32 : { basename, dirname };
	const parent = path.dirname(packageDir);
	let root: string | undefined;
	if (path.basename(parent).startsWith("@") && path.basename(path.dirname(parent)) === "node_modules") {
		root = path.dirname(parent);
	} else if (path.basename(parent) === "node_modules") {
		root = parent;
	}
	if (!root) return undefined;
	const rootParent = path.dirname(root);
	if (path.basename(rootParent) === "lib") return { root, prefix: path.dirname(rootParent) };
	// Windows global npm prefixes use `<prefix>\\node_modules`, which is
	// indistinguishable from local project installs by path shape alone. Do not
	// infer unsupported Windows custom prefixes without `npm root -g` output.
	return undefined;
}

function isDirectPackageArtifactSpec(updateSpec: string): boolean {
	const spec = updateSpec.trim().toLowerCase();
	return (
		spec.startsWith("http://") ||
		spec.startsWith("https://") ||
		spec.startsWith("file:") ||
		spec.endsWith(".tgz") ||
		spec.endsWith(".tar.gz")
	);
}

/**
 * Self-update installs only a release tarball it downloaded and verified itself.
 * Anything else, above all a bare package name, would be resolved against the
 * public npm registry, where Relay's package names are not ours to trust.
 */
function isLocalTarballPath(updateSpec: string): boolean {
	const spec = updateSpec.trim();
	return (isAbsolute(spec) || win32.isAbsolute(spec)) && spec.toLowerCase().endsWith(".tgz");
}

function getDefaultUpdatePackageName(installedPackageName: string, updateSpec: string): string {
	if (isDirectPackageArtifactSpec(updateSpec)) {
		return installedPackageName;
	}
	return updateSpec;
}

function isPackageManagerInstallMethod(method: InstallMethod): boolean {
	return method === "npm" || method === "pnpm" || method === "yarn" || method === "bun";
}

function getSelfUpdateCommandForMethod(
	method: InstallMethod,
	installedPackageName: string,
	updateSpec: string,
	npmCommand?: string[],
	updatePackageName = getDefaultUpdatePackageName(installedPackageName, updateSpec),
): SelfUpdateCommand | undefined {
	const uninstallAfterInstall = isDirectPackageArtifactSpec(updateSpec);
	switch (method) {
		case "bun-binary":
		case "homebrew":
			return undefined;
		case "pnpm":
			return makeSelfUpdateCommand(
				makeSelfUpdateCommandStep("pnpm", ["install", "-g", updateSpec]),
				updatePackageName === installedPackageName
					? undefined
					: makeSelfUpdateCommandStep("pnpm", ["remove", "-g", installedPackageName]),
				{ uninstallAfterInstall },
			);
		case "yarn":
			return makeSelfUpdateCommand(
				makeSelfUpdateCommandStep("yarn", ["global", "add", updateSpec]),
				updatePackageName === installedPackageName
					? undefined
					: makeSelfUpdateCommandStep("yarn", ["global", "remove", installedPackageName]),
				{ uninstallAfterInstall },
			);
		case "bun":
			return makeSelfUpdateCommand(
				makeSelfUpdateCommandStep("bun", ["install", "-g", updateSpec]),
				updatePackageName === installedPackageName
					? undefined
					: makeSelfUpdateCommandStep("bun", ["uninstall", "-g", installedPackageName]),
				{ uninstallAfterInstall },
			);
		case "npm": {
			const [command = "npm", ...npmArgs] = npmCommand ?? [];
			const inferred = npmCommand?.length ? undefined : getInferredNpmInstall();
			const prefixArgs = [...npmArgs, ...(inferred ? ["--prefix", inferred.prefix] : [])];
			const installStep = makeSelfUpdateCommandStep(command, [...prefixArgs, "install", "-g", updateSpec]);
			const uninstallStep =
				updatePackageName === installedPackageName
					? undefined
					: makeSelfUpdateCommandStep(command, [...prefixArgs, "uninstall", "-g", installedPackageName]);
			return makeSelfUpdateCommand(installStep, uninstallStep, { uninstallAfterInstall });
		}
		case "unknown":
			return undefined;
	}
}

function readCommandOutput(
	command: string,
	args: string[],
	options: { requireSuccess?: boolean } = {},
): string | undefined {
	const result = spawnSync(command, args, {
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
		shell: shouldUseWindowsShell(command),
	});
	if (result.status === 0) return result.stdout.trim() || undefined;
	if (options.requireSuccess) {
		const reason = result.error?.message || result.stderr.trim() || `exit code ${result.status ?? "unknown"}`;
		throw new Error(`Failed to run ${[command, ...args].join(" ")}: ${reason}`);
	}
	return undefined;
}

function getGlobalPackageRoots(method: InstallMethod, _packageName: string, npmCommand?: string[]): string[] {
	switch (method) {
		case "npm": {
			const configured = !!npmCommand?.length;
			const [command = "npm", ...npmArgs] = npmCommand ?? [];
			if (configured && command === "bun") {
				const bunBin = readCommandOutput(command, [...npmArgs, "pm", "bin", "-g"], {
					requireSuccess: true,
				});
				const roots = [join(homedir(), ".bun", "install", "global", "node_modules")];
				if (bunBin) {
					roots.push(join(dirname(bunBin), "install", "global", "node_modules"));
				}
				return roots;
			}
			const root = readCommandOutput(command, [...npmArgs, "root", "-g"], {
				requireSuccess: configured,
			});
			const inferred = configured ? undefined : getInferredNpmInstall();
			return [root, inferred?.root].filter((x): x is string => !!x);
		}
		case "pnpm": {
			const root = readCommandOutput("pnpm", ["root", "-g"]);
			return root ? [root, dirname(root)] : [];
		}
		case "yarn": {
			const dir = readCommandOutput("yarn", ["global", "dir"]);
			return dir ? [dir, join(dir, "node_modules")] : [];
		}
		case "bun": {
			const bunBin = readCommandOutput("bun", ["pm", "bin", "-g"]);
			const roots = [join(homedir(), ".bun", "install", "global", "node_modules")];
			if (bunBin) {
				roots.push(join(dirname(bunBin), "install", "global", "node_modules"));
			}
			return roots;
		}
		case "bun-binary":
		case "homebrew":
		case "unknown":
			return [];
	}
}

function normalizeExistingPathForComparison(path: string): string | undefined {
	const resolvedPath = resolve(path);
	if (!existsSync(resolvedPath)) {
		return undefined;
	}
	let normalizedPath: string;
	try {
		normalizedPath = realpathSync(resolvedPath);
	} catch {
		return undefined;
	}
	if (process.platform === "win32") {
		normalizedPath = normalizedPath.toLowerCase();
	}
	return normalizedPath;
}

function isSelfUpdatePathWritable(): boolean {
	const packageDir = getPackageDir();
	try {
		accessSync(packageDir, constants.W_OK);
		accessSync(dirname(packageDir), constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

function isManagedByGlobalPackageManager(method: InstallMethod, packageName: string, npmCommand?: string[]): boolean {
	const packageDir = normalizeExistingPathForComparison(getPackageDir());
	return (
		!!packageDir &&
		getGlobalPackageRoots(method, packageName, npmCommand).some((root) => {
			const normalizedRoot = normalizeExistingPathForComparison(root);
			return (
				!!normalizedRoot &&
				packageDir.startsWith(normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`)
			);
		})
	);
}

/**
 * The command that installs a downloaded release tarball over this installation.
 * `tarballPath` must be the absolute path of a local .tgz; registry specs are refused.
 */
export function getSelfUpdateCommand(
	packageName: string,
	npmCommand: string[] | undefined,
	tarballPath: string,
	updatePackageName = getDefaultUpdatePackageName(packageName, tarballPath),
): SelfUpdateCommand | undefined {
	if (!isLocalTarballPath(tarballPath)) {
		throw new Error(
			`Refusing to self-update from ${tarballPath}: only a downloaded release tarball can be installed.`,
		);
	}
	const method = detectInstallMethod();
	const command = getSelfUpdateCommandForMethod(method, packageName, tarballPath, npmCommand, updatePackageName);
	if (!command || !isManagedByGlobalPackageManager(method, packageName, npmCommand) || !isSelfUpdatePathWritable()) {
		return undefined;
	}
	return command;
}

/**
 * The installer to recover with. It is the one recovery that never resolves a
 * package name against a registry: it downloads the release tarball and checks
 * it against SHA256SUMS before npm sees it. The site-root copy is the script
 * relayevals.com/install documents; a build published to another channel points
 * at that channel's own copy.
 */
export function getReinstallCommand(): string {
	const canonicalOrigin = "https://relayevals.com";
	let channelOrigin: string | undefined;
	try {
		channelOrigin = DOWNLOAD_BASE_URL ? new URL(DOWNLOAD_BASE_URL).origin : undefined;
	} catch {
		channelOrigin = undefined;
	}
	const installerUrl =
		channelOrigin && channelOrigin !== canonicalOrigin
			? `${DOWNLOAD_BASE_URL}/install.sh`
			: `${canonicalOrigin}/install.sh`;
	return `curl -fsSL ${installerUrl} | bash`;
}

export function getSelfUpdateUnavailableInstruction(packageName: string, npmCommand?: string[]): string {
	const method = detectInstallMethod();
	if (method === "bun-binary") {
		return `Reinstall with: ${getReinstallCommand()}`;
	}
	if (method === "homebrew") {
		return `Update with: brew upgrade ${APP_NAME}`;
	}
	if (isPackageManagerInstallMethod(method)) {
		if (isManagedByGlobalPackageManager(method, packageName, npmCommand) && !isSelfUpdatePathWritable()) {
			return `This installation is managed by a global ${method} install, but ${getPackageDir()} is not writable. Make it writable, or reinstall with: ${getReinstallCommand()}`;
		}
		return `This installation is not managed by a global ${method} install. Update it with the package manager, wrapper, or source checkout that provides it, or reinstall with: ${getReinstallCommand()}`;
	}
	return `Update ${APP_NAME} using the package manager, wrapper, or source checkout that provides this installation, or reinstall with: ${getReinstallCommand()}`;
}

/**
 * The native build install.sh put in ~/.relay (I2), when this is one: `relay update` replaces it in place. Undefined
 * for npm, a source checkout, or a compiled binary that was put somewhere by hand.
 */
export function getBinaryInstall(): BinaryInstall | undefined {
	return isBunBinary ? detectBinaryInstall(process.execPath, APP_NAME) : undefined;
}

export function getUpdateInstruction(packageName: string): string {
	const method = detectInstallMethod();
	if (isPackageManagerInstallMethod(method) || (method === "bun-binary" && getBinaryInstall())) {
		return `Run: ${APP_NAME} update`;
	}
	return getSelfUpdateUnavailableInstruction(packageName);
}

// =============================================================================
// Package Asset Paths (shipped with executable)
// =============================================================================

/**
 * Get the base directory for resolving package assets (themes, package.json, README.md, CHANGELOG.md).
 * - For Bun binary: returns the directory containing the executable
 * - For Node.js (dist/): returns __dirname (the dist/ directory)
 * - For tsx (src/): returns parent directory (the package root)
 */
export function getPackageDir(): string {
	// Allow override via environment variable (useful for Nix/Guix where store paths tokenize poorly)
	const envDir = process.env.RELAY_PACKAGE_DIR ?? process.env.PI_PACKAGE_DIR;
	if (envDir) {
		if (envDir === "~") return homedir();
		if (envDir.startsWith("~/")) return homedir() + envDir.slice(1);
		return envDir;
	}

	if (isBunBinary) {
		// Bun binary: process.execPath points to the compiled executable
		return dirname(process.execPath);
	}
	/* Node.js: walk up from __dirname to the package root.
	 *
	 * A package.json sitting INSIDE dist is not the package root — `copy-binary-assets`
	 * puts one there and the npm tarball ships it. Stopping at it made every consumer
	 * below ask for dist/dist/… : the themes loader threw "Theme not initialized"'s
	 * cousin (ENOENT) at startup, and the skills loader reported "built-in skills
	 * directory not found; this build may be packaged incorrectly". Both only appear
	 * after a binary build, which is exactly what a release runs and what a plain
	 * `npm run build` does not — so it never shows up locally.
	 */
	let dir = __dirname;
	while (dir !== dirname(dir)) {
		if (existsSync(join(dir, "package.json")) && basename(dir) !== "dist") {
			return dir;
		}
		dir = dirname(dir);
	}
	// Fallback (shouldn't happen)
	return __dirname;
}

/**
 * Get path to built-in themes directory (shipped with package)
 * - For Bun binary: theme/ next to executable
 * - For Node.js (dist/): dist/modes/interactive/theme/
 * - For tsx (src/): src/modes/interactive/theme/
 */
export function getThemesDir(): string {
	if (isBunBinary) {
		return join(getPackageDir(), "theme");
	}
	// Theme is in modes/interactive/theme/ relative to src/ or dist/
	const packageDir = getPackageDir();
	const srcOrDist = existsSync(join(packageDir, "src")) ? "src" : "dist";
	const nested = join(packageDir, srcOrDist, "modes", "interactive", "theme");
	if (existsSync(nested)) return nested;
	/* getPackageDir walks up to the nearest package.json, and `copy-binary-assets`
	   puts one INSIDE dist — so a tree built that way resolves packageDir to dist
	   itself and this asks for dist/dist/modes/…, which does not exist and throws
	   at startup before anything can report it. That layout ships: dist/package.json
	   is in the tarball. Falling back to the directory we are already standing in
	   costs one existsSync and removes a crash that only appears after a build step
	   most people never run locally. */
	const here = join(packageDir, "modes", "interactive", "theme");
	return existsSync(here) ? here : nested;
}

/**
 * Get path to HTML export template directory (shipped with package)
 * - For Bun binary: export-html/ next to executable
 * - For Node.js (dist/): dist/core/export-html/
 * - For tsx (src/): src/core/export-html/
 */
export function getExportTemplateDir(): string {
	if (isBunBinary) {
		return join(getPackageDir(), "export-html");
	}
	const packageDir = getPackageDir();
	const srcOrDist = existsSync(join(packageDir, "src")) ? "src" : "dist";
	return join(packageDir, srcOrDist, "core", "export-html");
}

/** Get path to package.json */
export function getPackageJsonPath(): string {
	return join(getPackageDir(), "package.json");
}

/** Get path to docs directory */
export function getDocsPath(): string {
	return resolve(join(getPackageDir(), "docs"));
}

/** Get path to CHANGELOG.md */
export function getChangelogPath(): string {
	return resolve(join(getPackageDir(), "CHANGELOG.md"));
}

/**
 * Get path to built-in interactive assets directory.
 * - For Bun binary: assets/ next to executable
 * - For Node.js (dist/): dist/modes/interactive/assets/
 * - For tsx (src/): src/modes/interactive/assets/
 */
export function getInteractiveAssetsDir(): string {
	if (isBunBinary) {
		return join(getPackageDir(), "assets");
	}
	const packageDir = getPackageDir();
	const srcOrDist = existsSync(join(packageDir, "src")) ? "src" : "dist";
	return join(packageDir, srcOrDist, "modes", "interactive", "assets");
}

/** Get path to a bundled interactive asset */
export function getBundledInteractiveAssetPath(name: string): string {
	return join(getInteractiveAssetsDir(), name);
}

/**
 * Get the directory containing built-in skills shipped with the package.
 * - For Bun binary: skills/ next to executable
 * - For Node.js (dist/): dist/skills/
 * - For tsx (src/): skills/ at the package root
 */
export function getBundledSkillsDir(): string {
	if (isBunBinary) {
		return join(getPackageDir(), "skills");
	}
	const packageDir = getPackageDir();
	// Source checkouts (tsx) keep built-in skills at the package root; built
	// packages copy them to dist/skills. Decide by whether src/ is present so a
	// stale dist/ from a prior build never shadows live source edits.
	const isSourceCheckout = existsSync(join(packageDir, "src"));
	return isSourceCheckout ? join(packageDir, "skills") : join(packageDir, "dist", "skills");
}

// =============================================================================
// App Config (from package.json piConfig)
// =============================================================================

interface PackageJson {
	name?: string;
	version?: string;
	piConfig?: {
		name?: string;
		configDir?: string;
		downloadBaseUrl?: string;
		/** Environment variable namespace. Defaults to the app name when absent. */
		envPrefix?: string;
	};
}

const pkg = JSON.parse(readFileSync(getPackageJsonPath(), "utf-8")) as PackageJson;

const piConfigName: string | undefined = pkg.piConfig?.name;
/**
 * The environment namespace, declared rather than derived from the command name.
 *
 * These were the same value until the command became relay-worker. Deriving the
 * prefix from the name would have renamed 54 documented variables as a side effect
 * of renaming a binary, breaking every shell profile and CI job that sets one —
 * a rename should move the thing it names and nothing else. RELAY_ is the family's
 * namespace and the agent stays inside it.
 */
const envPrefix =
	(pkg.piConfig?.envPrefix || piConfigName || "pi")
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "") || "PI";
export const PACKAGE_NAME: string = pkg.name || "@relay/coding-agent";
export const APP_NAME: string = piConfigName || "pi";
export const APP_TITLE: string = piConfigName ? APP_NAME : "π";
export const CONFIG_DIR_NAME: string = pkg.piConfig?.configDir || ".relay/agent";
export const VERSION: string = pkg.version || "0.0.0";

/**
 * Release channel this build was published to, or "" for a source checkout.
 *
 * Stamped by scripts/pack-relay-release.mjs, which already knows the base URL it
 * is packing against — the dependency tarball URLs are built from the same value.
 * Deriving it from the artifact means an installed Relay can find its own updates
 * without anyone hardcoding a bucket, and a git checkout (which was never
 * published anywhere) correctly reports having no channel at all.
 */
export const DOWNLOAD_BASE_URL: string = (pkg.piConfig?.downloadBaseUrl || "").replace(/\/+$/, "");

// e.g., PI_CODING_AGENT_DIR or RELAY_CODING_AGENT_DIR
export const ENV_AGENT_DIR = `${envPrefix}_CODING_AGENT_DIR`;
export const ENV_SESSION_DIR = `${envPrefix}_SESSION_DIR`;
export const ENV_LEGACY_SESSION_DIR = `${envPrefix}_CODING_AGENT_SESSION_DIR`;

export function expandTildePath(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return homedir() + path.slice(1);
	return path;
}

/**
 * Where a shared session can be read.
 *
 * `/share` uploads the session as a secret gist. It used to also print a link to
 * a session viewer on someone else's domain — a page Relay does not run and
 * cannot vouch for. Relay hosts no viewer, so the gist is the link: it is the
 * thing that was actually uploaded, and GitHub renders it.
 *
 * Anyone running their own viewer can point at it with RELAY_SHARE_VIEWER_URL,
 * which keeps the `<base>#<gistId>` shape the viewers expect.
 */
export function getShareViewerUrl(gistId: string): string {
	const baseUrl = (process.env.RELAY_SHARE_VIEWER_URL ?? process.env.PI_SHARE_VIEWER_URL) || "";
	if (!baseUrl) return `https://gist.github.com/${gistId}`;
	return `${baseUrl}#${gistId}`;
}

// =============================================================================
// User Config Paths (~/.relay/agent/*)
// =============================================================================

/** Get the agent config directory (e.g., ~/.relay/agent/) */
export function getAgentDir(): string {
	const envDir = process.env[ENV_AGENT_DIR];
	if (envDir) {
		return expandTildePath(envDir);
	}
	return join(homedir(), CONFIG_DIR_NAME);
}

/** Get path to user's custom themes directory */
export function getCustomThemesDir(): string {
	return join(getAgentDir(), "themes");
}

/** Directory where daemon and client diagnostic logs are written (e.g. ~/.relay/agent/logs/). */
export function getLogsDir(): string {
	return join(getAgentDir(), "logs");
}

/** Log file capturing client-side agent-open failures. */
export function getClientErrorLogPath(): string {
	return join(getLogsDir(), "client-errors.log");
}

export function getAgentTracesLogPath(): string {
	return join(getLogsDir(), "agent-traces.log");
}

/** Shared structured (JSON lines) log for client, daemon, and provider diagnostics. */
export function getAgentLogPath(): string {
	return join(getLogsDir(), "agent.jsonl");
}

/**
 * Log file for a daemon. The basename keeps it readable; a hash of the full
 * socket path makes it unique so two sockets that share a basename (e.g.
 * daemon.sock in different dirs) don't interleave into one file.
 */
export function getDaemonLogPath(socketPath: string): string {
	const normalized = normalizeSocketPath(socketPath);
	const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
	return join(getLogsDir(), `${basename(normalized)}.${hash}.log`);
}

export function getDaemonUpdateRestartManifestPath(socketPath: string, agentDir: string = getAgentDir()): string {
	const normalizedSocketPath = normalizeSocketPath(socketPath);
	const socketHash = createHash("sha256").update(normalizedSocketPath).digest("hex");
	return join(agentDir, "daemon-update-restarts", `${socketHash}.json`);
}

export function getLegacyDaemonUpdateRestartManifestPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "daemon-update-restart.json");
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

/**
 * Append a line to a log file, keeping its size bounded with a single-generation
 * rotation. Opens and closes per call (no held fd), so rotation works at runtime
 * — a long-lived writer rotates on the write that crosses the cap, not only at
 * startup. Best-effort: diagnostics must never throw into the caller.
 */
export function appendRotatingLog(logPath: string, message: string, maxBytes: number = MAX_LOG_BYTES): void {
	try {
		mkdirSync(dirname(logPath), { recursive: true });
		try {
			if (existsSync(logPath) && statSync(logPath).size > maxBytes) {
				// Drop any prior .old first: renameSync fails on Windows if it exists.
				rmSync(`${logPath}.old`, { force: true });
				renameSync(logPath, `${logPath}.old`);
			}
		} catch {
			// Keep appending rather than dropping the log on a rotation failure.
		}
		appendFileSync(logPath, `${message}\n`);
	} catch {
		// A read-only or missing log dir must never break the caller.
	}
}

/** Get path to auth.json */
export function getAuthPath(): string {
	return join(getAgentDir(), "auth.json");
}

/** Get path to cron jobs store */
export function getCronJobsPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "cron-jobs.json");
}

/** Get path to managed binaries directory (fd, rg) */
export function getBinDir(): string {
	return join(getAgentDir(), "bin");
}

/** Get path to sessions directory */
export function getSessionsDir(agentDir: string = getAgentDir()): string {
	const envDir = getSessionDirEnvOverride();
	if (envDir) {
		return envDir;
	}
	return join(agentDir, "sessions");
}

export function getSessionDirEnvOverride(): string | undefined {
	const envDir = process.env[ENV_SESSION_DIR] ?? process.env[ENV_LEGACY_SESSION_DIR];
	return envDir ? expandTildePath(envDir) : undefined;
}

/** Get path to debug log file */
export function getDebugLogPath(): string {
	return join(getAgentDir(), `${APP_NAME}-debug.log`);
}
