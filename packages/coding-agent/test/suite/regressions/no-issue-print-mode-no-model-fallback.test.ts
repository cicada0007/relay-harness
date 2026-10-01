/**
 * No issue number (found 1 Oct 2026). `relay -p --model X` through the daemon, with X unusable, ran the prompt on
 * another configured provider's model: the daemon's create reply drops the diagnostics that carried the model error.
 * A model the person named must stop the run before any provider request, on every path, with one line naming it.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../../../src/config.js";
import { ANTHROPIC_SIGN_IN_REMOVED_REASON } from "../../../src/core/anthropic-subscription.js";
import { AuthStorage } from "../../../src/core/auth-storage.js";
import { ModelRegistry } from "../../../src/core/model-registry.js";
import { findInitialModel, RequestedModelError, resolveRequestedModel } from "../../../src/core/model-resolver.js";
import { DaemonClient } from "../../../src/modes/daemon/daemon-client.js";
import { createHarness, type Harness } from "../harness.js";

const cliPath = resolve(__dirname, "../../../src/cli.ts");
const tsxPath = resolve(__dirname, "../../../../../node_modules/tsx/dist/cli.mjs");
const repoTsconfigPath = resolve(__dirname, "../../../../../tsconfig.json");
const extensionPath = resolve(__dirname, "../../fixtures/logged-faux-provider-extension.ts");

/** Loaded into every process the CLI starts (daemon and workers too): refuses and records any non-loopback connect. */
const LOOPBACK_GUARD = `import net from "node:net";
import { appendFileSync } from "node:fs";
const log = process.env.RELAY_TEST_NETWORK_GUARD_LOG;
const loopback = new Set(["127.0.0.1", "::1", "localhost"]);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
	const first = Array.isArray(args[0]) ? args[0][0] : args[0];
	const target = typeof first === "object" && first !== null ? first : typeof first === "number" ? { port: first, host: args[1] } : { path: first };
	if (target.path === undefined && !loopback.has(target.host ?? "localhost")) {
		if (log) appendFileSync(log, String(target.host) + ":" + String(target.port) + "\\n");
		process.nextTick(() => this.destroy(new Error("blocked non-loopback connection to " + String(target.host))));
		return this;
	}
	return connect.apply(this, args);
};
`;

const children = new Set<ChildProcess>();
const harnesses: Harness[] = [];
const daemonSockets = new Set<string>();
const tempRoots = new Set<string>();
const savedEnv: Record<string, string | undefined> = {};

afterEach(async () => {
	for (const child of children) {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
	}
	children.clear();
	while (harnesses.length > 0) {
		harnesses.pop()?.cleanup();
	}
	for (const socketPath of daemonSockets) {
		const client = new DaemonClient(socketPath);
		try {
			await client.connect(500);
			await client.request({ type: "shutdown" }, 5000);
		} catch {
			// The daemon may never have published its socket.
		} finally {
			client.close();
		}
		for (let attempt = 0; attempt < 50 && existsSync(socketPath); attempt++) {
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
		}
	}
	daemonSockets.clear();
	for (const root of tempRoots) {
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
	tempRoots.clear();
	for (const [name, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

function setEnv(name: string, value: string | undefined): void {
	if (!(name in savedEnv)) savedEnv[name] = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

interface Workspace {
	root: string;
	agentDir: string;
	requestLog: string;
	networkLog: string;
	guardPath: string;
	socketPath: string;
}

/**
 * A scratch HOME and agent dir: a fake stored Claude sign-in (which the 0.6.103 startup migration deletes, so Anthropic
 * models are refused with the removed sign-in's reason) and a keyed faux default model.
 */
function createWorkspace(): Workspace {
	const root = mkdtempSync(join(tmpdir(), "relay-nofallback-"));
	tempRoots.add(root);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "auth.json"),
		JSON.stringify({
			anthropic: { type: "oauth", access: "fake-access", refresh: "fake-refresh", expires: Date.now() + 3_600_000 },
		}),
	);
	// Without the fix, the fallback lands here, where the request log sees it.
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "faux-default", defaultModel: "model" }),
	);
	const guardPath = join(root, "loopback-guard.mjs");
	writeFileSync(guardPath, LOOPBACK_GUARD);
	return {
		root,
		agentDir,
		requestLog: join(root, "provider-requests.log"),
		networkLog: join(root, "network.log"),
		guardPath,
		socketPath: join(root, "daemon.sock"),
	};
}

function readLines(path: string): string[] {
	return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

interface CliResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

async function runCli(
	workspace: Workspace,
	args: string[],
	options: { daemon: boolean; stdin?: string },
): Promise<CliResult> {
	if (options.daemon) {
		daemonSockets.add(workspace.socketPath);
	}
	const child = spawn(
		process.execPath,
		[
			tsxPath,
			cliPath,
			...(options.daemon ? ["--daemon-socket", workspace.socketPath] : []),
			"--extension",
			extensionPath,
			"--no-tools",
			"--no-skills",
			"--no-prompt-templates",
			"--no-themes",
			"--no-context-files",
			...args,
		],
		{
			cwd: workspace.root,
			env: {
				...process.env,
				HOME: workspace.root,
				NODE_OPTIONS: `--import "${workspace.guardPath}"`,
				TSX_TSCONFIG_PATH: repoTsconfigPath,
				[ENV_AGENT_DIR]: workspace.agentDir,
				RELAY_TEST_PROVIDER_REQUEST_LOG: workspace.requestLog,
				RELAY_TEST_NETWORK_GUARD_LOG: workspace.networkLog,
				RELAY_OFFLINE: "1",
				RELAY_TELEMETRY: "0",
				PI_SKIP_VERSION_CHECK: "1",
				RELAY_INTERNAL_LEGACY_OWNED_WORKER_FRONTEND: options.daemon ? "0" : "1",
				RELAY_INTERNAL_DAEMON_WORKER: undefined,
				RELAY_INTERNAL_DAEMON_WORKER_TOKEN: undefined,
				RELAY_INTERNAL_DAEMON_WORKER_ACTIVE_SESSION_ID: undefined,
				RELAY_INTERNAL_DAEMON_SUPERVISOR_SOCKET: undefined,
				RELAY_INTERNAL_DAEMON_WORKER_RECOVERY_JOURNAL: undefined,
				RLM_DEPTH: undefined,
				RLM_MAX_DEPTH: undefined,
				OPENAI_API_KEY: undefined,
				MISTRAL_API_KEY: undefined,
				ANTHROPIC_API_KEY: undefined,
				ANTHROPIC_OAUTH_TOKEN: undefined,
				CLAUDE_CODE_OAUTH_TOKEN: undefined,
				E2B_API_KEY: undefined,
				GITHUB_TOKEN: undefined,
				GH_TOKEN: undefined,
			},
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	children.add(child);
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf8");
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	child.stdin?.end(options.stdin ?? "");
	const code = await new Promise<number | null>((resolveExit, reject) => {
		const timeout = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`CLI timed out\n${stderr}`));
		}, 40_000);
		child.once("exit", (exitCode) => {
			clearTimeout(timeout);
			resolveExit(exitCode);
		});
	});
	children.delete(child);
	return { code, stdout, stderr };
}

function errorLines(stderr: string): string[] {
	return stderr.split("\n").filter((line) => line.includes("Error"));
}

const UNUSABLE: Array<{ name: string; args: string[]; names: string; why: string }> = [
	{
		name: "a model with no credentials",
		args: ["--model", "mistral/devstral-medium-latest"],
		names: "mistral/devstral-medium-latest",
		why: "no credentials for mistral",
	},
	{
		name: "an Anthropic model on a machine whose Claude sign-in was removed",
		args: ["--provider", "anthropic", "--model", "claude-opus-5-5"],
		names: "anthropic/claude-opus-5-5",
		why: ANTHROPIC_SIGN_IN_REMOVED_REASON,
	},
	{ name: "an unknown model", args: ["--model", "no-such-model"], names: '"no-such-model"', why: "not found" },
	{
		name: "an unknown provider",
		args: ["--provider", "nosuch", "--model", "x"],
		names: '"nosuch"',
		why: "Unknown provider",
	},
];

describe("a named model that cannot run never falls back to another model", () => {
	it("resolves the named model or says why, and findInitialModel throws instead of choosing another", async () => {
		setEnv("MISTRAL_API_KEY", undefined);
		const harness = await createHarness({ provider: "faux-default", models: [{ id: "model", reasoning: false }] });
		harnesses.push(harness);
		const registry = harness.session.modelRegistry;
		const keyed = harness.getModel();
		const unkeyed = "mistral/devstral-medium-latest";
		const defaults = {
			scopedModels: [],
			isContinuing: false,
			defaultProvider: keyed.provider,
			defaultModelId: keyed.id,
			modelRegistry: registry,
		};

		expect(
			resolveRequestedModel({ cliModel: unkeyed, modelRegistry: registry, requireCredentials: true }).error,
		).toBe(
			`${unkeyed} cannot run: no credentials for mistral. Start relay and connect one with /login, or pass --api-key.`,
		);
		// A key for the run is the credential, and interactive runs (no requireCredentials) keep the named model to /login.
		expect(
			resolveRequestedModel({
				cliModel: unkeyed,
				modelRegistry: registry,
				apiKey: "run-key",
				requireCredentials: true,
			}).model?.provider,
		).toBe("mistral");
		expect((await findInitialModel({ ...defaults, cliModel: unkeyed })).model?.provider).toBe("mistral");
		// A model given without --provider used to be ignored here, so the default model ran instead.
		await expect(findInitialModel({ ...defaults, cliModel: "no-such-model" })).rejects.toThrow(RequestedModelError);
		await expect(findInitialModel({ ...defaults, cliProvider: "nosuch", cliModel: "x" })).rejects.toThrow(
			'Unknown provider "nosuch"',
		);
		expect((await findInitialModel(defaults)).model?.provider).toBe("faux-default");
	});

	it("refuses an Anthropic model the removed Claude sign-in would have run while another provider has a key", async () => {
		// ANTHROPIC_OAUTH_TOKEN is no longer read; set, it marks a machine that used the removed sign-in.
		setEnv("ANTHROPIC_OAUTH_TOKEN", "test-removed-sign-in");
		setEnv("ANTHROPIC_API_KEY", undefined);
		setEnv("OPENAI_API_KEY", undefined);
		const registry = ModelRegistry.inMemory(
			AuthStorage.inMemory({
				openai: { type: "api_key", key: "fake-openai-key" },
			}),
		);
		const message = `anthropic/claude-opus-5-5 ${ANTHROPIC_SIGN_IN_REMOVED_REASON}.`;
		expect(resolveRequestedModel({ cliModel: "anthropic/claude-opus-5-5", modelRegistry: registry }).error).toBe(
			message,
		);
		await expect(
			findInitialModel({
				cliProvider: "anthropic",
				cliModel: "claude-opus-5-5",
				scopedModels: [],
				isContinuing: false,
				defaultProvider: "openai",
				defaultModelId: "gpt-5.4",
				modelRegistry: registry,
			}),
		).rejects.toThrow(message);
	});

	it("the loopback guard catches a non-loopback connection", async () => {
		const workspace = createWorkspace();
		const child = spawn(
			process.execPath,
			[
				"--import",
				workspace.guardPath,
				"-e",
				'require("node:net").connect({ host: "192.0.2.1", port: 9 }).on("error", (error) => { console.log(error.message); });',
			],
			{
				env: { ...process.env, RELAY_TEST_NETWORK_GUARD_LOG: workspace.networkLog },
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		children.add(child);
		let stdout = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		await new Promise((resolveExit) => child.once("exit", resolveExit));
		children.delete(child);
		expect(stdout).toContain("blocked non-loopback connection to 192.0.2.1");
		expect(readLines(workspace.networkLog)).toEqual(["192.0.2.1:9"]);
	});

	for (const daemon of [true, false]) {
		const path = daemon ? "through the daemon" : "in process";

		it(`runs a usable named model ${path} (control)`, async () => {
			const workspace = createWorkspace();
			const result = await runCli(workspace, ["--print", "--model", "faux-default/model", "hello"], { daemon });
			expect(result, result.stderr).toMatchObject({ code: 0 });
			expect(result.stdout).toContain("faux-default answered");
			expect(readLines(workspace.requestLog)).toEqual(["faux-default/model"]);
			expect(readLines(workspace.networkLog)).toEqual([]);
		}, 60_000);

		it(`stops print mode ${path} before any provider request`, async () => {
			const workspace = createWorkspace();
			for (const testCase of UNUSABLE) {
				const result = await runCli(workspace, ["--print", ...testCase.args, "hello"], { daemon });
				expect(result.code, `${testCase.name}\n${result.stderr}`).toBe(1);
				const errors = errorLines(result.stderr);
				expect(errors, testCase.name).toHaveLength(1);
				expect(errors[0]).toContain(testCase.names);
				expect(errors[0]).toContain(testCase.why);
				expect(result.stdout, testCase.name).not.toContain("answered");
			}
			expect(readLines(workspace.requestLog)).toEqual([]);
			expect(readLines(workspace.networkLog)).toEqual([]);
		}, 180_000);

		it(`stops rpc mode ${path} before any provider request`, async () => {
			const workspace = createWorkspace();
			const result = await runCli(workspace, ["--mode", "rpc", "--model", "mistral/devstral-medium-latest"], {
				daemon,
				stdin: '{"id":"prompt","type":"prompt","message":"hello"}\n',
			});
			expect(result.code, result.stderr).toBe(1);
			expect(errorLines(result.stderr)).toEqual([
				expect.stringContaining("mistral/devstral-medium-latest cannot run: no credentials for mistral"),
			]);
			expect(result.stdout).not.toContain("answered");
			expect(readLines(workspace.requestLog)).toEqual([]);
			expect(readLines(workspace.networkLog)).toEqual([]);
		}, 60_000);
	}
});
