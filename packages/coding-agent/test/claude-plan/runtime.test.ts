/**
 * The Claude-plan runtime installer, integrity checks, executable resolution and loader, with npm replaced by a fake
 * that writes a package tree. No network. The pinned binary table gains a `test-fake` platform whose "binary" is a
 * small shell script, so checksums can be checked for real.
 */
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LogEntry, setLogSink } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const FAKE = vi.hoisted(() => ({
	platform: "test-fake",
	binary: "#!/bin/sh\necho '2.1.331 (Claude Code)'\n",
	sha256: "60d96d7792ea2441b6eada7fc767c8fe4fcf92c7981bfc6e343fc33217956c96",
}));

interface GeneratedLock {
	CLAUDE_AGENT_SDK_VERSION: string;
	CLAUDE_AGENT_SDK_BINARIES: Record<string, unknown>;
	CLAUDE_AGENT_SDK_RUNTIME_LOCK: { packages: Record<string, unknown> };
}

vi.mock("../../src/core/claude-plan/runtime-lock.generated.js", async (importOriginal) => {
	const original = (await importOriginal()) as GeneratedLock;
	const lock = JSON.parse(
		JSON.stringify(original.CLAUDE_AGENT_SDK_RUNTIME_LOCK),
	) as GeneratedLock["CLAUDE_AGENT_SDK_RUNTIME_LOCK"];
	lock.packages[`node_modules/@anthropic-ai/claude-agent-sdk-${FAKE.platform}`] = {
		version: original.CLAUDE_AGENT_SDK_VERSION,
		resolved: "https://registry.npmjs.org/fake.tgz",
		integrity: "sha512-fake",
		optional: true,
	};
	return {
		...original,
		CLAUDE_AGENT_SDK_BINARIES: {
			...original.CLAUDE_AGENT_SDK_BINARIES,
			[FAKE.platform]: {
				binary: "claude",
				sha256: FAKE.sha256,
				size: Buffer.byteLength(FAKE.binary),
			},
		},
		CLAUDE_AGENT_SDK_RUNTIME_LOCK: lock,
	};
});

import { buildClaudePlanEnv } from "../../src/core/claude-plan/env.js";
import {
	CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
	CLAUDE_AGENT_SDK_VERSION,
	type ClaudeAgentSdkRuntime,
	ClaudePlanRuntimeError,
	claudeAgentSdkInstallDir,
	claudeAgentSdkRuntimesRoot,
	detectClaudeCodePlatform,
	ensureClaudeAgentSdkRuntime,
	getInstalledClaudeAgentSdkRuntime,
	isClaudePlanEnabled,
	loadClaudeAgentSdk,
	type NpmRunner,
	resolveClaudeCodeExecutable,
	runtimeInstallFiles,
	runtimeNpmArgs,
} from "../../src/core/claude-plan/runtime.js";
import { CLAUDE_AGENT_SDK_RUNTIME_LOCK } from "../../src/core/claude-plan/runtime-lock.generated.js";

const ON = { RELAY_CLAUDE_PLAN: "1" };
const SDK = "@anthropic-ai/claude-agent-sdk";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const FAKE_SDK_ENTRY = `export function query() { return "query"; }
export function createSdkMcpServer() { return { type: "sdk" }; }
export async function deleteSession() {}
export class AbortError extends Error {}
`;

interface FakeTree {
	binary?: string;
	manifestChecksum?: string;
	sdkVersion?: string;
	sdkEntry?: string;
}

/** Writes what `npm ci` would into the --prefix directory. */
function writeTree(prefix: string, tree: FakeTree = {}): void {
	const sdkDir = join(prefix, "node_modules", SDK);
	const binDir = join(prefix, "node_modules", `${SDK}-${FAKE.platform}`);
	mkdirSync(sdkDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		join(sdkDir, "package.json"),
		JSON.stringify({ name: SDK, version: tree.sdkVersion ?? CLAUDE_AGENT_SDK_VERSION, type: "module" }),
	);
	writeFileSync(
		join(sdkDir, "manifest.json"),
		JSON.stringify({
			version: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
			platforms: {
				[FAKE.platform]: { binary: "claude", checksum: tree.manifestChecksum ?? sha256(FAKE.binary), size: 1 },
			},
		}),
	);
	writeFileSync(join(sdkDir, "sdk.mjs"), tree.sdkEntry ?? FAKE_SDK_ENTRY);
	writeFileSync(join(binDir, "claude"), tree.binary ?? FAKE.binary);
	chmodSync(join(binDir, "claude"), 0o755);
}

interface Calls {
	args: string[][];
	locks: Array<{ packages: Record<string, { optional?: boolean; dependencies?: Record<string, string> }> }>;
}

function fakeNpm(tree: FakeTree = {}, outcome: { code?: number; stderr?: string; delayMs?: number } = {}) {
	const calls: Calls = { args: [], locks: [] };
	const runner: NpmRunner = async (_command, args) => {
		calls.args.push([...args]);
		const prefix = args[args.indexOf("--prefix") + 1];
		calls.locks.push(JSON.parse(readFileSync(join(prefix, "package-lock.json"), "utf8")));
		if (outcome.delayMs) await new Promise((resolve) => setTimeout(resolve, outcome.delayMs));
		writeTree(prefix, tree);
		return { code: outcome.code ?? 0, stdout: "", stderr: outcome.stderr ?? "" };
	};
	return { runner, calls };
}

let agentDir: string;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "rt-"));
});

afterEach(() => {
	rmSync(agentDir, { recursive: true, force: true });
	setLogSink(undefined);
});

function ensure(runner: NpmRunner, extra: Partial<Parameters<typeof ensureClaudeAgentSdkRuntime>[0]> = {}) {
	return ensureClaudeAgentSdkRuntime({
		agentDir,
		env: ON,
		platform: FAKE.platform,
		consent: () => true,
		runNpm: runner,
		lockWait: { retries: 100, intervalMs: 20 },
		...extra,
	});
}

async function rejection(promise: Promise<unknown>): Promise<ClaudePlanRuntimeError> {
	const error = await promise.then(
		() => undefined,
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(ClaudePlanRuntimeError);
	return error as ClaudePlanRuntimeError;
}

function leftovers(): string[] {
	const root = claudeAgentSdkRuntimesRoot(agentDir);
	return existsSync(root)
		? readdirSync(root).filter((name) => name.startsWith(".tmp-") || name.startsWith(".trash-"))
		: [];
}

it("the fake binary's pinned checksum is its real sha256", () => {
	expect(sha256(FAKE.binary)).toBe(FAKE.sha256);
});

describe("kill switch", () => {
	it("is on by default, and off only for RELAY_CLAUDE_PLAN=0, false or off", () => {
		expect(isClaudePlanEnabled({})).toBe(true);
		for (const value of [undefined, "", "1", "true", "yes", " 1"]) {
			expect(isClaudePlanEnabled({ RELAY_CLAUDE_PLAN: value })).toBe(true);
		}
		for (const value of ["0", "false", "off", "OFF", " False ", " 0"]) {
			expect(isClaudePlanEnabled({ RELAY_CLAUDE_PLAN: value })).toBe(false);
		}
	});

	it("blocks install, lookup, resolve and load when opted out with RELAY_CLAUDE_PLAN=0", async () => {
		const consent = vi.fn(() => true);
		const { runner, calls } = fakeNpm();
		const off = { RELAY_CLAUDE_PLAN: "0" };
		const refused = await rejection(ensure(runner, { env: off, consent }));
		expect(refused.code).toBe("disabled");
		expect(refused.message).toContain("RELAY_CLAUDE_PLAN=0");
		expect((await rejection(getInstalledClaudeAgentSdkRuntime({ agentDir, env: off }))).code).toBe("disabled");
		expect((await rejection(resolveClaudeCodeExecutable(undefined, { env: off }))).code).toBe("disabled");
		const runtime = { sdkEntryPath: join(agentDir, "sdk.mjs") } as ClaudeAgentSdkRuntime;
		expect(() => loadClaudeAgentSdk(runtime, { env: off })).toThrow(ClaudePlanRuntimeError);
		expect(consent).not.toHaveBeenCalled();
		expect(calls.args).toHaveLength(0);
		expect(existsSync(join(agentDir, "runtimes"))).toBe(false);
	});
});

describe("install", () => {
	it("installs nothing when consent is refused", async () => {
		const consent = vi.fn(() => false);
		const { runner, calls } = fakeNpm();
		const error = await rejection(ensure(runner, { consent }));
		expect(error.code).toBe("consent_refused");
		expect(consent).toHaveBeenCalledWith({
			sdkVersion: CLAUDE_AGENT_SDK_VERSION,
			claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
			platform: FAKE.platform,
			installDir: claudeAgentSdkInstallDir(agentDir),
			binaryBytes: Buffer.byteLength(FAKE.binary),
		});
		expect(calls.args).toHaveLength(0);
		expect(existsSync(join(agentDir, "runtimes"))).toBe(false);
	});

	it("installs with npm ci against the shipped lock, verifies and renames into place", async () => {
		const { runner, calls } = fakeNpm();
		const runtime = await ensure(runner);
		const installDir = claudeAgentSdkInstallDir(agentDir);
		expect(runtime).toEqual({
			installDir,
			sdkVersion: CLAUDE_AGENT_SDK_VERSION,
			claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
			platform: FAKE.platform,
			binaryPath: join(installDir, "node_modules", `${SDK}-${FAKE.platform}`, "claude"),
			sdkEntryPath: join(installDir, "node_modules", SDK, "sdk.mjs"),
		});
		expect(calls.args).toHaveLength(1);
		const args = calls.args[0];
		expect(args.slice(0, 2)).toEqual(["ci", "--prefix"]);
		expect(args[2]).not.toBe(installDir);
		expect(args).toEqual(runtimeNpmArgs(args[2], `${args[2]}-npm-cache`));
		expect(args).toEqual(expect.arrayContaining(["--ignore-scripts", "--omit=optional", "--no-audit", "--no-fund"]));
		const lock = calls.locks[0];
		expect(lock.packages[""].dependencies).toEqual({
			[SDK]: CLAUDE_AGENT_SDK_VERSION,
			[`${SDK}-${FAKE.platform}`]: CLAUDE_AGENT_SDK_VERSION,
		});
		expect(lock.packages[`node_modules/${SDK}-${FAKE.platform}`].optional).toBeUndefined();
		expect(lock.packages[`node_modules/${SDK}-linux-x64`].optional).toBe(true);
		expect(existsSync(join(installDir, ".relay-runtime.json"))).toBe(true);
		expect(leftovers()).toEqual([]);

		const again = vi.fn(() => true);
		await expect(ensure(runner, { consent: again })).resolves.toEqual(runtime);
		expect(again).not.toHaveBeenCalled();
		expect(calls.args).toHaveLength(1);
		await expect(getInstalledClaudeAgentSdkRuntime({ agentDir, env: ON, platform: FAKE.platform })).resolves.toEqual(
			runtime,
		);
	});

	it("leaves no installed directory when npm fails part-way", async () => {
		const { runner } = fakeNpm({}, { code: 1, stderr: "npm error code EINTEGRITY\nnpm error sha512 mismatch" });
		const error = await rejection(ensure(runner));
		expect(error.code).toBe("npm_failed");
		expect(error.message).toContain("EINTEGRITY");
		expect(existsSync(claudeAgentSdkInstallDir(agentDir))).toBe(false);
		expect(leftovers()).toEqual([]);
		await expect(
			getInstalledClaudeAgentSdkRuntime({ agentDir, env: ON, platform: FAKE.platform }),
		).resolves.toBeUndefined();
	});

	it("refuses a binary whose checksum does not match", async () => {
		const tampered = FAKE.binary.replace("331", "999");
		const { runner } = fakeNpm({ binary: tampered, manifestChecksum: sha256(FAKE.binary) });
		const error = await rejection(ensure(runner));
		expect(error.code).toBe("integrity");
		expect(error.message).toContain(`Claude Code binary checksum mismatch for ${FAKE.platform}`);
		expect(error.message).toContain(`expected sha256 ${sha256(FAKE.binary)}, got ${sha256(tampered)}`);
		expect(error.message).toContain("Refusing to use it.");
		expect(existsSync(claudeAgentSdkInstallDir(agentDir))).toBe(false);
		expect(leftovers()).toEqual([]);
	});

	it("refuses a manifest whose checksum differs from the pinned one", async () => {
		const { runner } = fakeNpm({ manifestChecksum: "0".repeat(64) });
		const error = await rejection(ensure(runner));
		expect(error.code).toBe("integrity");
		expect(error.message).toContain("manifest.json checksum");
		expect(existsSync(claudeAgentSdkInstallDir(agentDir))).toBe(false);
	});

	it("refuses an SDK of another version", async () => {
		const { runner } = fakeNpm({ sdkVersion: "0.3.1" });
		expect((await rejection(ensure(runner))).code).toBe("integrity");
		expect(existsSync(claudeAgentSdkInstallDir(agentDir))).toBe(false);
	});

	it("refuses a binary changed after install", async () => {
		const { runner } = fakeNpm();
		const runtime = await ensure(runner);
		writeFileSync(runtime.binaryPath, FAKE.binary.replace("331", "332"));
		const error = await rejection(getInstalledClaudeAgentSdkRuntime({ agentDir, env: ON, platform: FAKE.platform }));
		expect(error.code).toBe("integrity");
		expect(error.message).toContain("checksum mismatch");
	});

	it("replaces a broken install and removes leftovers of interrupted ones", async () => {
		const root = claudeAgentSdkRuntimesRoot(agentDir);
		const installDir = claudeAgentSdkInstallDir(agentDir);
		mkdirSync(join(installDir, "node_modules"), { recursive: true });
		mkdirSync(join(root, `.tmp-${CLAUDE_AGENT_SDK_VERSION}-crashed`), { recursive: true });
		await expect(
			getInstalledClaudeAgentSdkRuntime({ agentDir, env: ON, platform: FAKE.platform }),
		).resolves.toBeUndefined();
		const { runner } = fakeNpm();
		const runtime = await ensure(runner);
		expect(existsSync(runtime.binaryPath)).toBe(true);
		expect(leftovers()).toEqual([]);
	});

	it("runs one install when two callers race", async () => {
		const { runner, calls } = fakeNpm({}, { delayMs: 150 });
		const [first, second] = await Promise.all([ensure(runner), ensure(runner)]);
		expect(first).toEqual(second);
		expect(calls.args).toHaveLength(1);
		expect(leftovers()).toEqual([]);
		expect(existsSync(join(claudeAgentSdkRuntimesRoot(agentDir), `${CLAUDE_AGENT_SDK_VERSION}.install.lock`))).toBe(
			false,
		);
	});

	it("refuses a platform the SDK ships no binary for", async () => {
		const { runner } = fakeNpm();
		expect((await rejection(ensure(runner, { platform: "freebsd-x64" }))).code).toBe("unsupported_platform");
	});
});

describe("runtimeInstallFiles", () => {
	it("makes the SDK and one platform binary direct dependencies, keeping every integrity", () => {
		const { packageJson, lock } = runtimeInstallFiles("linux-x64");
		const deps = { [SDK]: CLAUDE_AGENT_SDK_VERSION, [`${SDK}-linux-x64`]: CLAUDE_AGENT_SDK_VERSION };
		expect(packageJson).toMatchObject({ dependencies: deps });
		expect(lock.packages[""].dependencies).toEqual(deps);
		expect(lock.packages[`node_modules/${SDK}-linux-x64`].optional).toBeUndefined();
		expect(lock.packages[`node_modules/${SDK}-linux-x64-musl`].optional).toBe(true);
		const shipped = CLAUDE_AGENT_SDK_RUNTIME_LOCK.packages as Record<string, { integrity?: string }>;
		for (const [path, entry] of Object.entries(lock.packages)) {
			if (path === "") continue;
			expect(entry.integrity).toBe(shipped[path].integrity);
		}
	});

	it("does not touch the shipped lock", () => {
		runtimeInstallFiles("darwin-arm64");
		const root = (CLAUDE_AGENT_SDK_RUNTIME_LOCK.packages as Record<string, { dependencies?: object }>)[""];
		expect(root.dependencies).toEqual({ [SDK]: CLAUDE_AGENT_SDK_VERSION });
	});
});

describe("detectClaudeCodePlatform", () => {
	it.each([
		["darwin", "arm64", false, "darwin-arm64"],
		["darwin", "x64", false, "darwin-x64"],
		["linux", "x64", false, "linux-x64"],
		["linux", "x64", true, "linux-x64-musl"],
		["linux", "arm64", true, "linux-arm64-musl"],
		["win32", "x64", false, "win32-x64"],
		["win32", "arm64", false, "win32-arm64"],
		["freebsd", "x64", false, undefined],
		["linux", "ia32", false, undefined],
	])("%s %s musl=%s -> %s", (platform, arch, musl, expected) => {
		expect(detectClaudeCodePlatform(platform, arch, musl)).toBe(expected);
	});
});

describe("resolveClaudeCodeExecutable", () => {
	it("uses the verified bundled binary and reads its version", async () => {
		const runtime = await ensure(fakeNpm().runner);
		const probeEnv = buildClaudePlanEnv({ relayVersion: "test", parentEnv: { PATH: process.env.PATH } });
		await expect(resolveClaudeCodeExecutable(runtime, { env: ON, probeEnv })).resolves.toEqual({
			path: runtime.binaryPath,
			claudeCodeVersion: CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
			source: "bundled",
		});
	});

	it("refuses a bundled binary reporting another version", async () => {
		const runtime = await ensure(fakeNpm().runner);
		const error = await rejection(
			resolveClaudeCodeExecutable(runtime, { env: ON, probeVersion: async () => "2.1.200 (Claude Code)\n" }),
		);
		expect(error.code).toBe("integrity");
	});

	it("fails clearly when --version prints no version", async () => {
		const runtime = await ensure(fakeNpm().runner);
		const error = await rejection(
			resolveClaudeCodeExecutable(runtime, { env: ON, probeVersion: async () => "Segmentation fault\n" }),
		);
		expect(error.code).toBe("version_probe_failed");
		expect(error.message).toContain("Segmentation fault");
		const thrown = await rejection(
			resolveClaudeCodeExecutable(runtime, {
				env: ON,
				probeVersion: async () => {
					throw new Error("spawn EACCES");
				},
			}),
		);
		expect(thrown.code).toBe("version_probe_failed");
	});

	it("needs an installed runtime when there is no override", async () => {
		expect((await rejection(resolveClaudeCodeExecutable(undefined, { env: ON }))).code).toBe("not_installed");
	});

	it("uses an override as given, with an untested-combination warning", async () => {
		const entries: LogEntry[] = [];
		setLogSink((entry) => entries.push(entry));
		const override = join(agentDir, "my-claude");
		writeFileSync(override, "#!/bin/sh\necho '2.1.299 (Claude Code)'\n");
		chmodSync(override, 0o755);
		const probeVersion = vi.fn(async () => "2.1.299 (Claude Code)\n");
		const resolved = await resolveClaudeCodeExecutable(undefined, { env: ON, override, probeVersion });
		expect(resolved).toMatchObject({ path: override, claudeCodeVersion: "2.1.299", source: "override" });
		expect(resolved.warning).toMatch(/^Untested combination: claude\.executable is Claude Code 2\.1\.299/);
		expect(resolved.warning).toContain(`Claude Agent SDK ${CLAUDE_AGENT_SDK_VERSION}`);
		expect(probeVersion).toHaveBeenCalledWith(override, expect.any(Object));
		expect(entries).toContainEqual(
			expect.objectContaining({ level: "warn", component: "coding-agent.claude-plan", msg: resolved.warning }),
		);
	});

	it("never looks an override up on PATH", async () => {
		const probeVersion = vi.fn(async () => "2.1.286");
		for (const override of ["claude", "./claude", "bin/claude"]) {
			const error = await rejection(resolveClaudeCodeExecutable(undefined, { env: ON, override, probeVersion }));
			expect(error.code).toBe("executable_invalid");
			expect(error.message).toContain("never searches PATH");
		}
		expect(probeVersion).not.toHaveBeenCalled();
	});

	it("refuses an override that is missing or not executable", async () => {
		const missing = await rejection(
			resolveClaudeCodeExecutable(undefined, { env: ON, override: join(agentDir, "nope") }),
		);
		expect(missing.code).toBe("executable_invalid");
		const plain = join(agentDir, "plain");
		writeFileSync(plain, "x");
		chmodSync(plain, 0o644);
		const notExecutable = await rejection(resolveClaudeCodeExecutable(undefined, { env: ON, override: plain }));
		expect(notExecutable.code).toBe("executable_invalid");
	});
});

describe("loadClaudeAgentSdk", () => {
	it("imports the installed SDK and exposes its functions", async () => {
		const runtime = await ensure(fakeNpm().runner);
		const sdk = await loadClaudeAgentSdk(runtime, { env: ON });
		expect(sdk.runtime).toBe(runtime);
		expect(typeof sdk.query).toBe("function");
		expect(typeof sdk.createSdkMcpServer).toBe("function");
		expect(typeof sdk.deleteSession).toBe("function");
		expect(new sdk.AbortError("x")).toBeInstanceOf(Error);
		await expect(loadClaudeAgentSdk(runtime, { env: ON })).resolves.toBe(sdk);
	});

	it("fails clearly when the entry lacks an export", async () => {
		const runtime = await ensure(fakeNpm({ sdkEntry: "export function query() {}\n" }).runner);
		const error = await rejection(loadClaudeAgentSdk(runtime, { env: ON }));
		expect(error.code).toBe("load_failed");
		expect(error.message).toContain("does not export createSdkMcpServer");
	});
});
