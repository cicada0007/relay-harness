import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	APP_NAME,
	CONFIG_DIR_NAME,
	ENV_AGENT_DIR,
	PACKAGE_NAME,
	SELF_UPDATE_INTERACTIVE_CHILD_ENV,
	VERSION,
} from "../src/config.js";
import { main } from "../src/main.js";
import { createFakeRelease, fakeReleaseFetch } from "./release-fixtures.js";

const releaseBaseUrl = "https://downloads.example.test/relay";

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[name];
		return;
	}
	process.env[name] = value;
}

async function runSelfUpdateInstallChild(args: string[]): Promise<void> {
	const previousValue = process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV];
	process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV] = "1";
	try {
		await main(args);
	} finally {
		restoreEnv(SELF_UPDATE_INTERACTIVE_CHILD_ENV, previousValue);
	}
}

describe("package commands", () => {
	let tempDir: string;
	let agentDir: string;
	let projectDir: string;
	let packageDir: string;
	let originalCwd: string;
	let originalAgentDir: string | undefined;
	let originalPiPackageDir: string | undefined;
	let originalRelayDownloadBaseUrl: string | undefined;
	let originalTmpDir: string | undefined;
	let originalRelayOffline: string | undefined;
	let originalRelaySkipVersionCheck: string | undefined;
	let originalExitCode: typeof process.exitCode;
	let originalExecPath: string;

	function getNewerPatchVersion(): string {
		const [major = "0", minor = "0", patch = "0"] = VERSION.split(".");
		return `${major}.${minor}.${Number.parseInt(patch, 10) + 1}`;
	}

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-package-commands-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		projectDir = join(tempDir, "project");
		packageDir = join(tempDir, "local-package");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(packageDir, { recursive: true });

		originalCwd = process.cwd();
		originalAgentDir = process.env[ENV_AGENT_DIR];
		originalPiPackageDir = process.env.PI_PACKAGE_DIR;
		originalRelayDownloadBaseUrl = process.env.RELAY_DOWNLOAD_BASE_URL;
		originalTmpDir = process.env.TMPDIR;
		originalRelayOffline = process.env.RELAY_OFFLINE;
		originalRelaySkipVersionCheck = process.env.RELAY_SKIP_VERSION_CHECK;
		originalExitCode = process.exitCode;
		originalExecPath = process.execPath;
		process.exitCode = undefined;
		process.env[ENV_AGENT_DIR] = agentDir;
		process.env.TMPDIR = tempDir;
		// Self-update reads a release manifest, so these tests need a channel to
		// exist. Builds carry their own (the packer stamps it); a source checkout is
		// published nowhere and has none, which would short-circuit the fetch these
		// tests mock. Individual tests override this with a URL they assert on.
		process.env.RELAY_DOWNLOAD_BASE_URL = releaseBaseUrl;
		process.chdir(projectDir);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		process.chdir(originalCwd);
		process.exitCode = originalExitCode;
		restoreEnv(ENV_AGENT_DIR, originalAgentDir);
		restoreEnv("PI_PACKAGE_DIR", originalPiPackageDir);
		restoreEnv("RELAY_DOWNLOAD_BASE_URL", originalRelayDownloadBaseUrl);
		restoreEnv("TMPDIR", originalTmpDir);
		// main() sets both when it sees RELAY_OFFLINE, so restore both.
		restoreEnv("RELAY_OFFLINE", originalRelayOffline);
		restoreEnv("RELAY_SKIP_VERSION_CHECK", originalRelaySkipVersionCheck);
		Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("should persist global relative local package paths relative to settings.json", async () => {
		const relativePkgDir = join(projectDir, "packages", "local-package");
		mkdirSync(relativePkgDir, { recursive: true });

		await main(["package", "install", "./packages/local-package"]);

		const settingsPath = join(agentDir, "settings.json");
		const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as { packages?: string[] };
		expect(settings.packages?.length).toBe(1);
		const stored = settings.packages?.[0] ?? "";
		const resolvedFromSettings = realpathSync(join(agentDir, stored));
		expect(resolvedFromSettings).toBe(realpathSync(relativePkgDir));
	});

	it("should remove local packages using a path with a trailing slash", async () => {
		await main(["package", "install", `${packageDir}/`]);

		const settingsPath = join(agentDir, "settings.json");
		const installedSettings = JSON.parse(readFileSync(settingsPath, "utf-8")) as { packages?: string[] };
		expect(installedSettings.packages?.length).toBe(1);

		await main(["package", "remove", `${packageDir}/`]);

		const removedSettings = JSON.parse(readFileSync(settingsPath, "utf-8")) as { packages?: string[] };
		expect(removedSettings.packages ?? []).toHaveLength(0);
	});

	it("shows install subcommand help", async () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["package", "install", "--help"])).resolves.toBeUndefined();

			const stdout = logSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stdout).toContain("Usage:");
			expect(stdout).toContain(`${APP_NAME} package install <source> [--local]`);
			expect(errorSpy).not.toHaveBeenCalled();
			expect(process.exitCode).toBeUndefined();
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	it("shows a friendly error for unknown install options", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["package", "install", "--unknown"])).resolves.toBeUndefined();

			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stderr).toContain('Unknown option --unknown for "install".');
			expect(stderr).toContain(`Use "${APP_NAME} --help" or "${APP_NAME} package install <source> [--local]".`);
			expect(process.exitCode).toBe(1);
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("directs the removed -l package option to --local", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["package", "install", packageDir, "-l"])).resolves.toBeUndefined();

			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stderr).toContain('Option -l was removed. Use "--local".');
			expect(process.exitCode).toBe(1);
			expect(existsSync(join(agentDir, "settings.json"))).toBe(false);
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("treats -l as an unknown option for package update", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["package", "update", "-l"])).resolves.toBeUndefined();

			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stderr).toContain('Unknown option -l for "update".');
			expect(stderr).not.toContain('Use "--local".');
			expect(process.exitCode).toBe(1);
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("shows a friendly error for missing install source", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["package", "install"])).resolves.toBeUndefined();

			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stderr).toContain("Missing install source.");
			expect(stderr).toContain(`Usage: ${APP_NAME} package install <source> [--local]`);
			expect(stderr).not.toContain("at ");
			expect(process.exitCode).toBe(1);
		} finally {
			errorSpy.mockRestore();
		}
	});

	/**
	 * A fake npm that records every call it gets, plus the SHA-256 of any local
	 * file it was asked to install, so a test can prove npm saw the verified
	 * download and never a registry name. `failInstall` makes `install` exit 23.
	 */
	function writeRecordingNpm(fakeNpmPath: string, recordPath: string, options: { failInstall?: boolean } = {}): void {
		writeFileSync(
			fakeNpmPath,
			`const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto"),args=process.argv.slice(2),prefix=args[args.indexOf("--prefix")+1];
if(args.includes("root")) { console.log(path.join(prefix,"lib","node_modules")); process.exit(0); }
const target=args[args.length-1];
const sha256=fs.existsSync(target)?crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex"):undefined;
const records=fs.existsSync(${JSON.stringify(recordPath)})?JSON.parse(fs.readFileSync(${JSON.stringify(recordPath)},"utf-8")):[];
records.push({args,sha256});
fs.writeFileSync(${JSON.stringify(recordPath)},JSON.stringify(records));
if(${options.failInstall ? "true" : "false"} && args.includes("install")) process.exit(23);
`,
		);
	}

	function readNpmRecords(recordPath: string): Array<{ args: string[]; sha256?: string }> {
		return JSON.parse(readFileSync(recordPath, "utf-8")) as Array<{ args: string[]; sha256?: string }>;
	}

	function setUpGlobalSelfInstall(scope = "@earendil-works"): {
		globalPrefix: string;
		fakeNpmPath: string;
		recordPath: string;
	} {
		const globalPrefix = join(tempDir, "global-prefix");
		const selfPackageDir = join(globalPrefix, "lib", "node_modules", scope, "pi-coding-agent");
		const fakeNpmPath = join(tempDir, "fake-npm.cjs");
		const recordPath = join(tempDir, "self-update.json");
		mkdirSync(selfPackageDir, { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ npmCommand: [originalExecPath, fakeNpmPath, "--prefix", globalPrefix] }, null, 2),
		);
		process.env.PI_PACKAGE_DIR = selfPackageDir;
		Object.defineProperty(process, "execPath", {
			value: join(selfPackageDir, "dist", "cli.js"),
			configurable: true,
		});
		return { globalPrefix, fakeNpmPath, recordPath };
	}

	function leftoverUpdateDownloads(): string[] {
		return readdirSync(tempDir).filter((name) => name.startsWith("relay-update-"));
	}

	it("uses global npmCommand and installs the verified download for forced self updates", async () => {
		const { globalPrefix, fakeNpmPath, recordPath } = setUpGlobalSelfInstall();
		const projectPrefix = join(tempDir, "project-prefix");
		writeRecordingNpm(fakeNpmPath, recordPath);
		mkdirSync(join(projectDir, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(
			join(projectDir, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ npmCommand: [originalExecPath, fakeNpmPath, "--prefix", projectPrefix] }, null, 2),
		);
		const release = createFakeRelease({ baseUrl: releaseBaseUrl, version: VERSION });
		const fetchMock = fakeReleaseFetch(release);
		vi.stubGlobal("fetch", fetchMock);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(runSelfUpdateInstallChild(["update", "--self", "--force"])).resolves.toBeUndefined();

			expect(process.exitCode).toBeUndefined();
			expect(errorSpy).not.toHaveBeenCalled();
			expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
				`${releaseBaseUrl}/latest.json`,
				release.checksumsUrl,
				release.tarballUrl,
			]);
			const [record] = readNpmRecords(recordPath);
			expect(record.args).toContain(globalPrefix);
			expect(record.args).not.toContain(projectPrefix);
			const installed = record.args[record.args.length - 1];
			expect(installed.startsWith(tempDir)).toBe(true);
			expect(installed.endsWith(release.file)).toBe(true);
			expect(record.sha256).toBe(release.sha256);
			expect(leftoverUpdateDownloads()).toEqual([]);
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	it("installs the verified Relay tarball and then removes the old package name", async () => {
		const { fakeNpmPath, recordPath } = setUpGlobalSelfInstall();
		writeRecordingNpm(fakeNpmPath, recordPath);
		const release = createFakeRelease({
			baseUrl: releaseBaseUrl,
			version: getNewerPatchVersion(),
			packageName: "relay",
		});
		vi.stubGlobal("fetch", fakeReleaseFetch(release));

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(runSelfUpdateInstallChild(["update", "--self"])).resolves.toBeUndefined();

			expect(process.exitCode).toBeUndefined();
			expect(errorSpy).not.toHaveBeenCalled();
			const records = readNpmRecords(recordPath);
			expect(records.map((record) => record.args.slice(-3))).toEqual([
				["install", "-g", expect.stringMatching(new RegExp(`${release.file.replaceAll(".", "\\.")}$`))],
				["uninstall", "-g", PACKAGE_NAME],
			]);
			expect(records[0].sha256).toBe(release.sha256);
			expect(logSpy.mock.calls.map(([message]) => String(message)).join("\n")).toContain(
				`from v${VERSION} to v${release.version}`,
			);
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	it.each([
		[
			"the manifest request fails",
			{
				manifest: async () => {
					throw new TypeError("fetch failed");
				},
			},
			"Could not reach downloads.example.test to check for updates",
		],
		[
			"the manifest answers 503",
			{ manifest: async () => new Response("unavailable", { status: 503 }) },
			"Could not reach downloads.example.test to check for updates",
		],
		[
			"the manifest is an HTML page",
			{ manifest: async () => new Response("<!doctype html><title>404</title>", { status: 200 }) },
			"Could not reach downloads.example.test to check for updates",
		],
		[
			"the manifest names no tarball",
			{ manifest: async () => Response.json({ version: "v999.0.0", package: "relay-worker" }) },
			"cannot be installed from",
		],
	])("never installs a registry package when %s", async (_name, overrides, expected) => {
		const { fakeNpmPath, recordPath } = setUpGlobalSelfInstall();
		writeRecordingNpm(fakeNpmPath, recordPath);
		const release = createFakeRelease({ baseUrl: releaseBaseUrl, version: getNewerPatchVersion() });
		vi.stubGlobal("fetch", fakeReleaseFetch(release, overrides));

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["update"])).resolves.toBeUndefined();

			expect(process.exitCode).toBe(1);
			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stderr).toContain(expected);
			expect(stderr).toContain("reinstall with: curl -fsSL https://relayevals.com/install.sh | bash");
			expect(stderr).not.toContain("install -g");
			expect(existsSync(recordPath)).toBe(false);
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	it.each([
		["RELAY_OFFLINE", "RELAY_OFFLINE is set"],
		["RELAY_SKIP_VERSION_CHECK", "RELAY_SKIP_VERSION_CHECK is set"],
	])("refuses to self-update without contacting anything when %s is set", async (name, expected) => {
		const { fakeNpmPath, recordPath } = setUpGlobalSelfInstall();
		writeRecordingNpm(fakeNpmPath, recordPath);
		process.env[name] = "1";
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["update"])).resolves.toBeUndefined();

			expect(process.exitCode).toBe(1);
			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stderr).toContain(expected);
			expect(stderr).toContain("curl -fsSL https://relayevals.com/install.sh | bash");
			expect(fetchMock).not.toHaveBeenCalled();
			expect(existsSync(recordPath)).toBe(false);
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	it("refuses to install a download whose SHA-256 does not match", async () => {
		const { fakeNpmPath, recordPath } = setUpGlobalSelfInstall();
		writeRecordingNpm(fakeNpmPath, recordPath);
		const release = createFakeRelease({ baseUrl: releaseBaseUrl, version: getNewerPatchVersion() });
		vi.stubGlobal("fetch", fakeReleaseFetch(release, { tarball: async () => new Response("tampered") }));

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["update"])).resolves.toBeUndefined();

			expect(process.exitCode).toBe(1);
			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stderr).toContain("failed SHA-256 verification");
			expect(stderr).toContain("curl -fsSL https://relayevals.com/install.sh | bash");
			expect(existsSync(recordPath)).toBe(false);
			expect(leftoverUpdateDownloads()).toEqual([]);
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	it("does not self-update when the same-version manifest uses the Relay package alias", async () => {
		const { fakeNpmPath, recordPath } = setUpGlobalSelfInstall();
		writeRecordingNpm(fakeNpmPath, recordPath);
		const release = createFakeRelease({ baseUrl: releaseBaseUrl, version: VERSION, packageName: "relay" });
		vi.stubGlobal("fetch", fakeReleaseFetch(release));

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["update"])).resolves.toBeUndefined();

			expect(process.exitCode).toBeUndefined();
			expect(errorSpy).not.toHaveBeenCalled();
			expect(logSpy.mock.calls.map(([message]) => String(message)).join("\n")).toContain("is already up to date");
			expect(existsSync(recordPath)).toBe(false);
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	it("fails self-update when npm cannot install the verified download, and points at the installer", async () => {
		const { fakeNpmPath, recordPath } = setUpGlobalSelfInstall("@mariozechner");
		writeRecordingNpm(fakeNpmPath, recordPath, { failInstall: true });
		const release = createFakeRelease({
			baseUrl: releaseBaseUrl,
			version: getNewerPatchVersion(),
			packageName: "relay",
		});
		vi.stubGlobal("fetch", fakeReleaseFetch(release));

		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(main(["update"])).resolves.toBeUndefined();

			expect(process.exitCode).toBe(1);
			const stdout = logSpy.mock.calls.map(([message]) => String(message)).join("\n");
			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stdout).not.toContain(`Updated ${APP_NAME}`);
			expect(stderr).toContain("exited with code 23");
			expect(stderr).toContain(
				"If this keeps failing, reinstall with: curl -fsSL https://relayevals.com/install.sh | bash",
			);
			const records = readNpmRecords(recordPath);
			expect(records).toHaveLength(1);
			expect(records[0].args.slice(-3, -1)).toEqual(["install", "-g"]);
			expect(records[0].sha256).toBe(release.sha256);
			expect(leftoverUpdateDownloads()).toEqual([]);
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	it("suggests the configured source when update input omits the npm prefix", async () => {
		const settingsPath = join(agentDir, "settings.json");
		writeFileSync(settingsPath, JSON.stringify({ packages: ["npm:pi-formatter"] }, null, 2));

		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			await expect(main(["package", "update", "pi-formatter"])).resolves.toBeUndefined();

			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			const stdout = logSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stderr).toContain("Did you mean npm:pi-formatter?");
			expect(stdout).not.toContain("Updated pi-formatter");
			expect(process.exitCode).toBe(1);

			const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as { packages?: string[] };
			expect(settings.packages).toContain("npm:pi-formatter");
		} finally {
			errorSpy.mockRestore();
			logSpy.mockRestore();
		}
	});
});
