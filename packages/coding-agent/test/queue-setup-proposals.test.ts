/**
 * Setup's model pass (REPO-05), end to end against the faux provider: `prepareBlueprint` with the queue's advisor asks
 * the light model for the fields a repository's files leave empty and once for a fix to a command that fails, guards
 * and tries what it answers, and records what it kept as the model's. No real provider is ever reached.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	registerFauxProvider,
	type StreamOptions,
} from "@relay/ai";
import { parseBlueprint, type RepoIdentity, readSetupRecord } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { prepareBlueprint, type SetupProgress } from "../src/core/queue/control.js";
import { SETUP_FIX_SYSTEM_PROMPT, SETUP_PROPOSALS_SYSTEM_PROMPT } from "../src/core/queue/decider.js";
import { createSetupAdvisor } from "../src/core/queue/setup-advisor.js";
import { InMemorySettingsStorage, type Settings, SettingsManager } from "../src/core/settings-manager.js";

const PROVIDER = "faux-setup";

function settingsWith(global: Settings): SettingsManager {
	const storage = new InMemorySettingsStorage();
	storage.withLock("global", () => JSON.stringify(global));
	storage.withLock("project", () => JSON.stringify({}));
	return SettingsManager.fromStorage(storage);
}

/** A repository on `main` whose Makefile has these targets, with any other files committed beside it. */
function makeRepo(root: string, targets: Record<string, string>, files: Record<string, string> = {}): string {
	const repo = join(root, "shop");
	mkdirSync(repo, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	const makefile = Object.entries(targets).flatMap(([target, recipe]) => [`${target}:`, `\t${recipe}`, ""]);
	writeFileSync(join(repo, "Makefile"), makefile.join("\n"));
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), content);
	}
	git("add", "-A");
	git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
	return repo;
}

/** The timed result lines of a log, without their times, which vary. */
function results(lines: readonly string[]): string[] {
	return lines.filter((line) => /^[✓✗·] /u.test(line)).map((line) => line.replace(/ {3}\d+(\.\d)? s$/u, ""));
}

interface Asked {
	model: string;
	systemPrompt: string | undefined;
	request: string;
	maxTokens: number | undefined;
}

describe("setup's model pass (REPO-05)", () => {
	let faux: FauxProviderRegistration;
	let registry: ModelRegistry;
	let root: string;
	let queueDir: string;
	let asked: Asked[];
	let lines: string[];

	beforeEach(() => {
		faux = registerFauxProvider({
			provider: PROVIDER,
			models: [{ id: "top" }, { id: "worker" }, { id: "light" }],
		});
		faux.setResponses([]);
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey(PROVIDER, "faux-key");
		registry = ModelRegistry.inMemory(auth);
		registry.registerProvider(PROVIDER, {
			baseUrl: faux.getModel().baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			models: faux.models.map((model) => ({
				id: model.id,
				name: model.name,
				api: model.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				baseUrl: model.baseUrl,
			})),
		});
		// Finding the default model refreshes the registry, and a refresh drops the faux provider's stream, which lives
		// only in this test. The models it would find are the ones already here.
		vi.spyOn(registry, "refreshAvailableModels").mockImplementation(async () => registry.getAvailable());
		root = realpathSync(mkdtempSync(join(tmpdir(), "queue-setup-proposals-")));
		queueDir = join(root, "queue");
		asked = [];
		lines = [];
	});

	afterEach(() => {
		vi.restoreAllMocks();
		faux.unregister();
		rmSync(root, { recursive: true, force: true });
	});

	/** The model answers each request with the next of these, and remembers what it was asked. */
	function answer(...replies: AssistantMessage[]): void {
		faux.setResponses(
			replies.map(
				(reply): FauxResponseFactory =>
					(context: Context, options: StreamOptions | undefined, _state, model) => {
						const [message] = context.messages;
						const request =
							message?.role === "user" && Array.isArray(message.content)
								? message.content.map((block) => (block.type === "text" ? block.text : "")).join("")
								: "";
						asked.push({
							model: `${model.provider}/${model.id}`,
							systemPrompt: context.systemPrompt,
							request,
							maxTokens: options?.maxTokens,
						});
						return reply;
					},
			),
		);
	}

	const json = (value: unknown) => fauxAssistantMessage(JSON.stringify(value));

	async function setUp(
		repo: string,
		options: { settings?: Settings; router?: boolean; env?: NodeJS.ProcessEnv; registry?: ModelRegistry } = {},
		progress: SetupProgress[] = [],
	) {
		const settingsManager = settingsWith({
			defaultProvider: PROVIDER,
			defaultModel: "worker",
			...options.settings,
		});
		const identity: RepoIdentity = { owner: "local", name: "shop", path: repo };
		const log = (line: string) => lines.push(line);
		return prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			log,
			onProgress: (event) => progress.push(event),
			advisor: createSetupAdvisor({
				services: async () => ({ settingsManager, modelRegistry: options.registry ?? registry }),
				...(options.router === undefined ? {} : { router: options.router }),
				log,
				env: options.env ?? {},
			}),
		});
	}

	it("asks the light tier once, only for the fields the files left empty, and keeps a passing proposal as the model's", async () => {
		const repo = makeRepo(
			root,
			{ install: "true", test: "true", style: "@echo linted" },
			{
				".env.example": "STRIPE_KEY=\n",
				".env.local": "STRIPE_KEY=sk_live_never_shown\n",
				".github/workflows/ship.yml": [
					"on: push",
					"env:",
					"  STRIPE_KEY: sk_test_never_shown",
					"jobs:",
					"  ship:",
					"    runs-on: ubuntu-latest",
					"    steps:",
					"      - run: echo shipping",
					"",
				].join("\n"),
			},
		);
		answer(
			json({
				commands: [
					{ field: "lint", command: "make style", reason: "the Makefile's style target runs the linter" },
					{ field: "test", command: "make style", reason: "a second test command" },
				],
			}),
		);
		const progress: SetupProgress[] = [];

		const prepared = await setUp(
			repo,
			{
				settings: {
					models: {
						tiers: { decider: `${PROVIDER}/top`, strong: `${PROVIDER}/worker`, fast: `${PROVIDER}/light` },
					},
				},
			},
			progress,
		);

		// One request, to the light tier, with a small answer, for the empty fields only.
		expect(asked).toHaveLength(1);
		expect(asked[0]?.model).toBe(`${PROVIDER}/light`);
		expect(asked[0]?.systemPrompt).toBe(SETUP_PROPOSALS_SYSTEM_PROMPT);
		expect(asked[0]?.maxTokens).toBeLessThanOrEqual(2_000);
		const request = asked[0]?.request ?? "";
		expect(request).toContain("The fields to propose a command for: lint, build.");
		expect(request).toContain(
			"Found in the files already, and staying as they are: initialize `make install`; test `make test`.",
		);
		expect(request).toContain('<file path="Makefile">');
		expect(request).toContain('<file path=".github/workflows/ship.yml">');
		// What the model sees stays free of secrets: no .env file, listed or read, and no value set beside a secret's name.
		expect(request).not.toContain(".env");
		expect(request).not.toContain("never_shown");
		expect(request).toContain("STRIPE_KEY: [redacted]");

		expect(lines).toContain(
			`asking ${PROVIDER}/light for the commands the repository's files do not name: lint, build`,
		);
		expect(lines).toContain(
			"not trying the test command the model proposed, `make style`: the repository's files name a test command already, and a proposal never replaces one",
		);
		expect(results(lines)).toEqual([
			"✓ initialize   make install   ok",
			"✓ test         make test   ok",
			"✓ lint         make style   (proposed)   ok",
		]);
		// The panel is told the same line.
		expect(progress.flatMap((event) => (event.type === "step" ? [event.line] : []))).toEqual(
			lines.filter((line) => /^[✓✗] /u.test(line)),
		);
		expect(prepared.blueprint.lint).toEqual(["make style"]);

		const text = readFileSync(join(repo, ".relay", "blueprint.yaml"), "utf8");
		expect(parseBlueprint(text).lint).toEqual(["make style"]);
		expect(text).toContain(
			"# Proposed by the model, as no file named one: lint `make style`, because the Makefile's style target runs the linter.",
		);
		const record = await readSetupRecord(queueDir);
		expect(record?.verified.find((entry) => entry.command === "make style")).toMatchObject({
			field: "lint",
			how: "passed",
			origin: "model",
		});
		expect(record?.verified.find((entry) => entry.command === "make test")?.origin).toBeUndefined();
		expect(record?.steps.find((step) => step.command === "make style")).toMatchObject({
			origin: "model",
			because: "the Makefile's style target runs the linter",
		});
	});

	it("shows the model the README, with secrets taken out and cut at 12,000 characters, so a command it names is found", async () => {
		const readme = [
			"# Shop",
			"",
			"Run the tests with `make unit`.",
			"",
			"STRIPE_KEY=sk_test_never_shown",
			"",
			"z".repeat(13_000),
		].join("\n");
		const repo = makeRepo(
			root,
			{ install: "true", unit: "true", lint: "true", build: "true" },
			{ "README.md": readme, ".env.example": "STRIPE_KEY=\n" },
		);
		answer(json({ commands: [{ field: "test", command: "make unit", reason: "the README runs the tests so" }] }));

		const prepared = await setUp(repo, { router: false });

		expect(asked).toHaveLength(1);
		expect(asked[0]?.systemPrompt).toContain("A command the repository's README, AGENTS.md or CLAUDE.md gives");
		const request = asked[0]?.request ?? "";
		expect(request).toContain("The repository's README.md:\n<readme>\n# Shop\n\nRun the tests with `make unit`.");
		expect(request).toContain("STRIPE_KEY= [redacted]");
		expect(request).not.toContain("never_shown");
		const shown = /<readme>\n([\s\S]*)\n<\/readme>/u.exec(request)?.[1] ?? "";
		expect(shown).toHaveLength(12_000);
		expect(shown.endsWith("z...")).toBe(true);
		expect(prepared.blueprint.test).toEqual(["make unit"]);
	});

	it("shows the model the README when it asks for a fix, and a plain README file when there is no README.md", async () => {
		const repo = makeRepo(
			root,
			{ install: "true", test: "@echo no tests ran; false", unit: "true", lint: "true", build: "true" },
			{ README: "Run the tests with `make unit`.\n" },
		);
		answer(json({ command: "make unit", reason: "the README runs the tests so" }));

		const prepared = await setUp(repo, { router: false });

		expect(asked).toHaveLength(1);
		expect(asked[0]?.systemPrompt).toBe(SETUP_FIX_SYSTEM_PROMPT);
		expect(asked[0]?.request).toContain(
			"The repository's README:\n<readme>\nRun the tests with `make unit`.\n</readme>",
		);
		expect(prepared.blueprint.test).toEqual(["make unit"]);
	});

	it("drops a proposal that names a file the checkout does not have", async () => {
		const repo = makeRepo(root, { install: "true", test: "true", build: "true" });
		answer(json({ commands: [{ field: "lint", command: "./scripts/lint.sh", reason: "the lint script" }] }));

		const prepared = await setUp(repo, { router: false });

		expect(lines).toContain(
			"not trying the lint command the model proposed, `./scripts/lint.sh`: it names ./scripts/lint.sh, which is not in the checkout",
		);
		expect(results(lines)).toEqual([
			"✓ initialize   make install   ok",
			"✓ test         make test   ok",
			"✓ build        make build   ok",
		]);
		expect(prepared.blueprint.lint).toEqual([]);
	});

	it("drops a risky proposal with the guard's reason, before anything runs", async () => {
		const repo = makeRepo(root, { install: "true", test: "true", lint: "true" });
		answer(
			json({
				commands: [{ field: "build", command: "make dist && npm publish", reason: "builds the package" }],
			}),
		);

		const prepared = await setUp(repo, { router: false });

		expect(lines).toContain(
			"not trying the build command the model proposed, `make dist && npm publish`: it would publish (npm publish)",
		);
		expect(results(lines).some((line) => line.includes("npm publish"))).toBe(false);
		expect(prepared.blueprint.build).toEqual([]);
	});

	it("asks exactly once for a fix to a failing command, shows the end of its output, and keeps the fix as it passed", async () => {
		const repo = makeRepo(root, {
			install: "true",
			test: "true",
			lint: "@echo lint is broken on main; false",
			"lint-fixed": "true",
			build: "true",
		});
		answer(json({ command: "make lint-fixed", reason: "lint-fixed is the target that works on main" }));

		const prepared = await setUp(repo, { router: false });

		// Every field had a command in the files, so the only request is the fix.
		expect(asked).toHaveLength(1);
		expect(asked[0]?.model).toBe(`${PROVIDER}/worker`);
		expect(asked[0]?.systemPrompt).toBe(SETUP_FIX_SYSTEM_PROMPT);
		expect(asked[0]?.request).toContain("The lint command `make lint` failed in a clean checkout (exit 2).");
		expect(asked[0]?.request).toContain("lint is broken on main");
		const at = lines.indexOf(
			`asking ${PROVIDER}/worker for one command in place of lint \`make lint\` (exit 2), whose output ended:`,
		);
		expect(at).toBeGreaterThan(0);
		expect(lines.slice(at + 1)).toContain("    lint is broken on main");
		expect(results(lines)).toEqual([
			"✓ initialize   make install   ok",
			"✓ test         make test   ok",
			"✗ lint         make lint   exit 2",
			"✓ lint         make lint-fixed   (proposed fix)   ok",
			"✓ build        make build   ok",
		]);
		expect(prepared.blueprint.lint).toEqual(["make lint-fixed"]);
		const text = readFileSync(join(repo, ".relay", "blueprint.yaml"), "utf8");
		expect(text).toContain("# Proposed by the model in place of `make lint`, which failed: lint `make lint-fixed`");
		const record = await readSetupRecord(queueDir);
		expect(record?.verified.find((entry) => entry.command === "make lint-fixed")?.origin).toBe("model");
		expect(record?.unverified).toEqual([expect.objectContaining({ command: "make lint", reason: "exit 2" })]);
		expect(record?.unverified[0]?.origin).toBeUndefined();
	});

	it("keeps no fix that fails, and never asks for a fix to a fix", async () => {
		const repo = makeRepo(root, {
			install: "true",
			test: "true",
			lint: "false",
			"lint-other": "@echo still broken; false",
			build: "true",
		});
		answer(
			json({ command: "make lint-other", reason: "maybe this target" }),
			json({ command: "make lint-third", reason: "must never be asked" }),
		);

		const prepared = await setUp(repo, { router: false });

		expect(asked).toHaveLength(1);
		expect(results(lines)).toContain("✗ lint         make lint-other   (proposed fix)   exit 2");
		expect(prepared.blueprint.lint).toEqual([]);
		const record = await readSetupRecord(queueDir);
		expect(record?.unverified.map((entry) => `${entry.command} ${entry.origin ?? "files"}`)).toEqual([
			"make lint files",
			"make lint-other model",
		]);
	});

	it("is skipped with one line when no model is signed in", async () => {
		const repo = makeRepo(root, { install: "true", test: "false" });
		const signedOut = ModelRegistry.inMemory(AuthStorage.inMemory());
		// Keys in the environment of whoever runs the tests must not count as a sign-in here.
		vi.spyOn(signedOut, "getAvailable").mockReturnValue([]);

		const prepared = await setUp(repo, { registry: signedOut });

		expect(faux.state.callCount).toBe(0);
		const skipped = lines.filter((line) => line.startsWith("model proposals"));
		expect(skipped).toEqual([
			"model proposals skipped: no model is signed in. Connect one with /connect. Setup goes on with the commands the repository's files name",
		]);
		expect(prepared.blueprint.initialize).toEqual(["make install"]);
	});

	it("is skipped with one line when setupProposals is off, or offline mode is on", async () => {
		const repo = makeRepo(root, { install: "true", test: "false" });

		await setUp(repo, { settings: { setupProposals: false } });
		rmSync(join(repo, ".relay"), { recursive: true, force: true });
		rmSync(queueDir, { recursive: true, force: true });
		await setUp(repo, { env: { RELAY_OFFLINE: "1" } });

		expect(faux.state.callCount).toBe(0);
		expect(lines.filter((line) => line.startsWith("model proposals"))).toEqual([
			"model proposals skipped: setupProposals is off in settings. Setup goes on with the commands the repository's files name",
			"model proposals skipped: offline mode is on (RELAY_OFFLINE). Setup goes on with the commands the repository's files name",
		]);
	});

	it("stops, with one line, when a request fails, and asks nothing more during that setup", async () => {
		const repo = makeRepo(root, { install: "true", test: "true", lint: "false" });
		answer(
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "fetch failed" }),
			json({ command: "make lint-fixed", reason: "must never be asked" }),
		);

		const prepared = await setUp(repo, { router: false });

		expect(faux.state.callCount).toBe(1);
		expect(lines.filter((line) => line.startsWith("model proposals"))).toEqual([
			`model proposals stopped: ${PROVIDER}/worker failed: fetch failed. Setup goes on with the commands the repository's files name`,
		]);
		expect(results(lines)).toEqual([
			"✓ initialize   make install   ok",
			"✓ test         make test   ok",
			"✗ lint         make lint   exit 2",
		]);
		expect(prepared.blueprint.test).toEqual(["make test"]);
	});
});
