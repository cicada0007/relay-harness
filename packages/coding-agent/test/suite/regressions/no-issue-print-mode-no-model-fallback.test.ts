/**
 * No issue number (found 1 Oct 2026). `relay -p --model X` through the daemon, with X unusable, ran the prompt on
 * another configured provider's model: the daemon's create reply drops the diagnostics that carried the model error.
 * A model the person named must stop the run before any provider request, on every path, with one line naming it.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ANTHROPIC_SIGN_IN_REMOVED_REASON } from "../../../src/core/anthropic-subscription.js";
import { AuthStorage } from "../../../src/core/auth-storage.js";
import { ModelRegistry } from "../../../src/core/model-registry.js";
import { findInitialModel, RequestedModelError, resolveRequestedModel } from "../../../src/core/model-resolver.js";
import {
	cleanupIsolatedCli,
	createIsolatedCliWorkspace,
	errorLines,
	type IsolatedCliWorkspace,
	readLines,
	runIsolatedCli as runCli,
	runLoopbackGuardProbe,
} from "../../fixtures/isolated-cli.js";
import { createHarness, type Harness } from "../harness.js";

const harnesses: Harness[] = [];
const savedEnv: Record<string, string | undefined> = {};

afterEach(async () => {
	await cleanupIsolatedCli();
	while (harnesses.length > 0) {
		harnesses.pop()?.cleanup();
	}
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

/**
 * A scratch HOME and agent dir: a fake stored Claude sign-in (which the 0.6.103 startup migration deletes, so Anthropic
 * models are refused with the removed sign-in's reason) and a keyed faux default model.
 */
function createWorkspace(): IsolatedCliWorkspace {
	const workspace = createIsolatedCliWorkspace("relay-nofallback-");
	writeFileSync(
		join(workspace.agentDir, "auth.json"),
		JSON.stringify({
			anthropic: { type: "oauth", access: "fake-access", refresh: "fake-refresh", expires: Date.now() + 3_600_000 },
		}),
	);
	// Without the fix, the fallback lands here, where the request log sees it.
	writeFileSync(
		join(workspace.agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "faux-default", defaultModel: "model" }),
	);
	return workspace;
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
			`${unkeyed} cannot run: no credentials for mistral. Start relay and connect one with /connect, or pass --api-key.`,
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
		const stdout = await runLoopbackGuardProbe(workspace);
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
