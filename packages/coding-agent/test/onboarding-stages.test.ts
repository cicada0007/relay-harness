/**
 * First run's redesigned stages (O03–O08), each on its own: the stepper and the banner, connecting claude and codex
 * with stand-in CLIs (detect, install after asking, the vendor's own login, the quick check with plan %), the repo
 * scan and a real run of proof commands on main in a clean copy (green and red), and the rules file.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Container } from "@relay/tui";
import chalk from "chalk";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeGateway } from "../../ai/test/relay-gateway-fake.js";
import { saveRelayAccount } from "../src/core/relay-account/store.js";
import { OnboardingAgentsPanel } from "../src/modes/interactive/components/onboarding-agents-panel.js";
import {
	type AgentStatus,
	agentChoices,
	defaultAgentsPorts,
	formatCheckLine,
	formatDetectedRow,
	installFailureMessage,
	modelFromCheckOutput,
	npmOnMachine,
	OnboardingAgentsFlow,
	type OnboardingAgentsPorts,
	planUsageFromEnv,
	shortModelName,
} from "../src/modes/interactive/onboarding-agents.js";
import {
	baselineRow,
	commandColumn,
	proofRows,
	runOnMainRows,
	welcomeBanner,
	welcomeRows,
} from "../src/modes/interactive/onboarding-canvas.js";
import {
	readRelayConfigProof,
	renderRelayConfig,
	writeRelayConfig,
} from "../src/modes/interactive/onboarding-prefs.js";
import {
	type BaselineResult,
	type BaselineRow,
	formatAge,
	formatBaselineRow,
	formatRedLine,
	missingToolLine,
	OnboardingRepoFlow,
	type OnboardingRepoPorts,
	readMissingTool,
	readProofCommands,
	readTestOutput,
	runBaseline,
	scanRepos,
} from "../src/modes/interactive/onboarding-repo.js";
import {
	BANNER_FRAMES,
	bannerFrame,
	firstRunKeysHint,
	formatSetupTime,
	formatStepper,
	motionFromEnv,
	stageOfStep,
} from "../src/modes/interactive/onboarding-stepper.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { writeStubClaude } from "./claude-plan/stub-claude.js";

const dirs: string[] = [];
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "ros-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function gitRepo(dir: string, files: Record<string, string>, when = "2026-10-29T10:00:00Z"): string {
	mkdirSync(dir, { recursive: true });
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: dir,
			env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
			stdio: "pipe",
		});
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "T");
	for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
	git("add", ".");
	git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
	return dir;
}

describe("the stepper and the banner (O03)", () => {
	it("marks done, now and ahead, and says what is left", () => {
		expect(formatStepper(0).stages).toBe("● Sign in   ○ Connect agents   ○ Pick a repo   ○ First task");
		expect(formatStepper(0).note).toBe("step 1 of 4 · about 2 min");
		expect(formatStepper(2).stages).toBe("✓ Sign in   ✓ Connect agents   ● Pick a repo   ○ First task");
		expect(formatStepper(3, "Setup done in 2m 10s").note).toBe("Setup done in 2m 10s");
		expect(formatSetupTime(130_000)).toBe("2m 10s");
		expect(formatSetupTime(48_000)).toBe("48s");
		expect(stageOfStep("relay")).toBe(0);
		expect(["agents", "connect", "choose"].map(stageOfStep)).toEqual([1, 1, 1]);
		expect(["repo", "prefs"].map(stageOfStep)).toEqual([2, 2]);
		expect(firstRunKeysHint()).toBe("enter continue · esc back · s skip · ctrl+c quit (nothing half-done is kept)");
		expect(firstRunKeysHint(false)).not.toContain("s skip");
	});

	it("draws the master logo (K23) in Relay's violets: the title, the arrows and their trail, never a state's colour", () => {
		initTheme("relay");
		const level = chalk.level;
		chalk.level = 3;
		try {
			const playing = welcomeBanner(3, "full").join("\n");
			expect(playing).toContain("▄▄▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▄▄");
			expect(playing).toContain("▀▄        ▄▄▄        ▄▀");
			expect(playing).toContain("\x1b[38;2;110;86;207m");
			expect(playing).toContain("\x1b[38;2;70;58;138m");
			// No green (#4ADE80): green is only for Relay's checks (K18).
			expect(playing).not.toContain("38;2;74;222;128");
			// Settled, one baton rests inside the capsule, in the capsule's own violets (12 Nov 2026).
			const settled = welcomeBanner(15, "full").join("\n");
			expect(settled.split("→")).toHaveLength(2);
			expect(settled).toContain("\x1b[38;2;185;173;255m");
			expect(welcomeBanner(0, "reduced")).toEqual(welcomeBanner(15, "full"));
			expect(welcomeRows("0.6.124", false)[0]).toContain("\x1b[38;2;139;124;246m");
		} finally {
			chalk.level = level;
		}
	});

	it("is a 25×5 capsule whose arrows move, and settles to a still ●; reduced motion is settled from the start", () => {
		const frames = Array.from({ length: BANNER_FRAMES }, (_, index) => bannerFrame(index));
		for (const frame of frames) {
			expect(frame).toHaveLength(5);
			for (const row of frame) expect([...row]).toHaveLength(25);
		}
		expect(new Set(frames.slice(0, -1).map((frame) => frame[2])).size).toBeGreaterThan(4);
		expect(frames.at(-1)?.[2]).toContain("●");
		expect(frames.at(-1)?.[2]).not.toContain("→");
		expect(bannerFrame(0, "reduced")).toEqual(frames.at(-1));
		expect(motionFromEnv({ RELAY_MOTION: "reduced" })).toBe("reduced");
		expect(motionFromEnv({ RELAY_MOTION: "nonsense" })).toBe("full");
	});
});

/** Stand-in CLIs: what each says it is, and what happens when it is installed or signed in. */
function agents(initial: Record<"claude" | "codex", AgentStatus>, overrides: Partial<OnboardingAgentsPorts> = {}) {
	const status = { ...initial };
	const calls: string[] = [];
	const ports: OnboardingAgentsPorts = {
		detect: async (name) => ({ ...status[name] }),
		install: async (name) => {
			calls.push(`install ${name}`);
			status[name] = { ...status[name], installed: true, version: "0.50.0" };
			return { ok: true, ms: 14_000 };
		},
		login: async (name) => {
			calls.push(`login ${name}`);
			status[name] = { ...status[name], signedIn: true, plan: name === "codex" ? "ChatGPT" : "Claude Max" };
		},
		check: async (name) => {
			calls.push(`check ${name}`);
			return { ok: true, model: name === "claude" ? "opus-5.5" : "gpt-6.1-sol", ms: 900 };
		},
		planUsage: async (name) => ({
			provider: name,
			fiveHourPct: name === "claude" ? 12 : 4,
			weekPct: 30,
			resetsAt: undefined,
		}),
		envKey: (name) => (name === "claude" ? "ANTHROPIC_API_KEY" : undefined),
		...overrides,
	};
	return { ports, calls };
}

async function settled(flow: OnboardingAgentsFlow, stage: string): Promise<void> {
	for (let tries = 0; tries < 100 && flow.state.stage !== stage; tries++)
		await new Promise((done) => setTimeout(done, 5));
	expect(flow.state.stage).toBe(stage);
}

describe("connect your agents (O05, O06)", () => {
	it("signs claude in with its own login, installs codex only after asking, then checks both", async () => {
		const { ports, calls } = agents({
			claude: { name: "claude", installed: true, version: "2.1.3", signedIn: false },
			codex: { name: "codex", installed: false, signedIn: false },
		});
		const flow = new OnboardingAgentsFlow(ports, { onChange: () => {} });
		await flow.start();
		expect(formatDetectedRow("claude", flow.state.rows.claude.status as AgentStatus)).toEqual({
			cells: ["claude  ", "✓ installed 2.1.3", "✗ not signed in"],
			next: "→ sign in with claude's own login",
		});
		expect(formatDetectedRow("codex", flow.state.rows.codex.status as AgentStatus).next).toBe(
			"→ install it: npm i -g @openai/codex (asks first)",
		);
		expect(flow.state.current).toBe("claude");
		// As drawn (O05): no "Skip claude" row while no other agent is connected; s still skips.
		expect(flow.choices().map((choice) => choice.label)).toEqual(["Your Claude plan (Pro/Max)", "API key"]);
		await flow.choose(0);
		expect(calls).toEqual(["login claude"]);
		expect(flow.state.rows.claude.phase).toEqual({ kind: "ready", via: "plan" });
		expect(flow.state.current).toBe("codex");
		// claude is connected now, so codex's question offers to go on with one agent.
		expect(flow.choices().map((choice) => choice.label)).toEqual([
			"Your ChatGPT plan (Plus/Pro)",
			"API key",
			"Skip codex for now",
		]);
		// The API key row is there, but not to be picked with no OPENAI_API_KEY set.
		expect(flow.choices()[1]).toMatchObject({ disabled: true });
		await flow.choose(1);
		expect(flow.state.rows.codex.phase.kind).toBe("ask");
		await flow.choose(0);
		expect(flow.state.rows.codex.phase.kind).toBe("confirm-install");
		expect(calls).not.toContain("install codex");
		await flow.confirmInstall(true);
		await settled(flow, "done");
		expect(calls).toEqual(["login claude", "install codex", "login codex", "check claude", "check codex"]);
		expect(formatCheckLine("claude", flow.state.rows.claude)).toBe(
			"✓ claude · opus-5.5 · Claude Max · 5h 12% · wk 30% · answered in 0.9s",
		);
		expect(formatCheckLine("codex", flow.state.rows.codex)).toBe(
			"✓ codex  · gpt-6.1-sol · ChatGPT · 5h 4% · wk 30% · answered in 0.9s",
		);
	});

	it("says when a login did not finish, offers it again, and an agent can be skipped or use a key", async () => {
		const { ports } = agents(
			{
				claude: { name: "claude", installed: true, signedIn: false },
				codex: { name: "codex", installed: true, signedIn: false },
			},
			{ login: async () => {} },
		);
		const flow = new OnboardingAgentsFlow(ports, { onChange: () => {} });
		await flow.start();
		await flow.choose(0);
		expect(flow.state.rows.claude.phase).toEqual({ kind: "failed", message: "claude's sign-in didn't finish" });
		expect(flow.choices()[0]?.label).toBe("Try again");
		await flow.choose(1); // ANTHROPIC_API_KEY is set
		expect(flow.state.rows.claude.phase).toMatchObject({ kind: "ready", via: "api-key" });
		flow.skipCurrent();
		await settled(flow, "done");
		expect(flow.state.rows.codex.phase.kind).toBe("skipped");
	});

	it("leaves the % out when the meter does not know it, and reads the model from each CLI's own output", () => {
		const row = {
			phase: { kind: "ready" as const, via: "plan" as const },
			check: { ok: true, ms: 1200, model: "opus-5.5" },
		};
		expect(formatCheckLine("claude", row)).toBe("✓ claude · opus-5.5 · answered in 1.2s");
		expect(modelFromCheckOutput('{"type":"result","modelUsage":{"claude-opus-5-5":{"inputTokens":3}}}')).toBe(
			"opus-5.5",
		);
		expect(modelFromCheckOutput('{"type":"thread.started"}\n{"type":"turn","model":"gpt-6.1-sol"}')).toBe(
			"gpt-6.1-sol",
		);
		expect(shortModelName("claude-sonnet-5-5-20261001")).toBe("sonnet-5.5");
		expect(planUsageFromEnv("claude", {})).toBeUndefined();
		expect(
			planUsageFromEnv("claude", { RELAY_PLAN_USAGE_FAKE: '{"claude":{"fiveHourPct":12,"weekPct":30}}' }),
		).toEqual({
			provider: "claude",
			fiveHourPct: 12,
			weekPct: 30,
		});
	});

	it("a claude too old to run reads as needing an update, never as not signed in, and offers no login", async () => {
		const bin = scratch();
		writeStubClaude(bin, { state: "tooOld" });
		const agentDir = scratch();
		const ports = defaultAgentsPorts({
			env: { PATH: `${bin}:/usr/bin:/bin`, HOME: agentDir },
			agentDir,
			runInTerminal: async () => 0,
			runOnTerminal: async () => 0,
		});
		const status = await ports.detect("claude");
		expect(status).toMatchObject({
			installed: true,
			signedIn: false,
			updateRequired: "Your Claude Code needs an update: run `claude update`.",
			updateCommand: "claude update",
		});
		expect(formatDetectedRow("claude", status)).toEqual({
			cells: ["claude  ", "✓ installed 2.1.286", "✗ needs an update"],
			next: "→ run claude update",
		});
	});

	it("reads the plan meter's own reading when no stand-in is set (D-107), and shows only the windows it knows", async () => {
		const agentDir = scratch();
		const at = Date.now();
		writeFileSync(
			join(agentDir, "plan-usage.json"),
			JSON.stringify({ version: 1, readings: { claude: { provider: "claude", at, fiveHourPct: 34, weekPct: 52 } } }),
		);
		const ports = defaultAgentsPorts({
			env: { PATH: "/nowhere", HOME: agentDir, CODEX_HOME: join(agentDir, ".codex") },
			agentDir,
			runInTerminal: async () => 0,
			runOnTerminal: async () => 0,
		});
		expect(await ports.planUsage?.("claude")).toEqual({ provider: "claude", fiveHourPct: 34, weekPct: 52 });
		expect(await ports.planUsage?.("codex")).toBeUndefined();
		const row = {
			phase: { kind: "ready" as const, via: "plan" as const },
			check: {
				ok: true,
				ms: 900,
				usage: { provider: "codex" as const, fiveHourPct: 7, weekPct: undefined, resetsAt: undefined },
			},
		};
		expect(formatCheckLine("codex", row)).toBe("✓ codex  · 5h 7% · answered in 0.9s");
	});
});

describe("a machine with no Node.js (20 Nov 2026)", () => {
	const NEITHER: Record<"claude" | "codex", AgentStatus> = {
		claude: { name: "claude", installed: false, signedIn: false },
		codex: { name: "codex", installed: false, signedIn: false },
	};

	it("says installing needs Node.js, never runs npm, and points to skip", async () => {
		const { ports, calls } = agents(NEITHER, { npmFound: async () => false });
		const flow = new OnboardingAgentsFlow(ports, { onChange: () => {} });
		await flow.start();
		expect(flow.state.npmMissing).toBe(true);
		expect(formatDetectedRow("claude", flow.state.rows.claude.status as AgentStatus, true).next).toBe(
			"→ needs Node.js first (nodejs.org)",
		);
		expect(flow.state.current).toBe("claude");
		const choices = flow.choices();
		expect(choices.map((choice) => [choice.id, choice.disabled === true])).toEqual([
			["plan", true],
			["api-key", true],
			["skip", false],
		]);
		expect(choices[0]?.detail).toBe(
			"needs Node.js to install claude · npm isn't on this machine · get it from nodejs.org, then relay agents add claude",
		);
		expect(choices[0]?.detail).not.toContain("npm i -g");
		expect(choices[2]?.detail).toBe("add it later, once Node.js is installed: relay agents add claude");
		// Enter lands on the one choice that can be picked.
		expect(flow.state.selected).toBe(2);
		// Picking the plan row anyway attempts nothing.
		await flow.choose(0);
		expect(flow.state.rows.claude.phase.kind).toBe("ask");
		await flow.choose(2);
		expect(flow.state.current).toBe("codex");
		expect(flow.choices()[0]?.detail).toContain("needs Node.js to install codex");
		flow.skipCurrent();
		await settled(flow, "done");
		expect(calls).toEqual([]);
		expect(flow.state.rows.claude.phase.kind).toBe("skipped");
		expect(flow.state.rows.codex.phase.kind).toBe("skipped");
	});

	it('an install that finds no npm says so plainly, with no "Executable not found"', async () => {
		const { ports } = agents(NEITHER, {
			install: async () => ({ ok: false, ms: 0, tail: 'Executable not found in $PATH: "npm"' }),
		});
		const flow = new OnboardingAgentsFlow(ports, { onChange: () => {} });
		await flow.start();
		await flow.choose(0);
		await flow.confirmInstall(true);
		const phase = flow.state.rows.claude.phase;
		expect(phase).toEqual({
			kind: "failed",
			message:
				"claude needs Node.js to install, and npm isn't on this machine · get Node.js from nodejs.org, then relay agents add claude",
		});
		expect(JSON.stringify(flow.state)).not.toContain("Executable not found");
		// No "Try again" that would run npm again: the plan row says what it needs, and skip is there.
		expect(flow.choices().map((choice) => choice.id)).toEqual(["plan", "api-key", "skip"]);
		expect(flow.choices()[0]?.disabled).toBe(true);
		// Other npm failures still say npm's own last line.
		expect(installFailureMessage("codex", "npm ERR! code E404\nnpm ERR! 404 Not Found")).toBe(
			"npm couldn't install codex: npm ERR! 404 Not Found · install it yourself: npm i -g @openai/codex",
		);
	});

	it("with Relay's models on, skipping says they need no agent", () => {
		const choices = agentChoicesFor("codex", { npmMissing: true, relayReady: true });
		expect(choices.at(-1)?.detail).toBe("Relay's own models need no agent · add codex later: relay agents add codex");
	});

	it("looks for npm on PATH, or at the path settings give", () => {
		const dir = scratch();
		expect(npmOnMachine("npm", { PATH: dir })).toBe(false);
		const npm = join(dir, "npm");
		writeFileSync(npm, "#!/bin/sh\n", { mode: 0o755 });
		expect(npmOnMachine("npm", { PATH: dir })).toBe(true);
		expect(npmOnMachine(npm, { PATH: "/nowhere" })).toBe(true);
		expect(npmOnMachine(join(dir, "pnpm"), { PATH: dir })).toBe(false);
		const ports = defaultAgentsPorts({
			env: { PATH: "/nowhere" },
			agentDir: dir,
			runInTerminal: async () => 0,
			runOnTerminal: async () => 0,
		});
		return expect(ports.npmFound?.()).resolves.toBe(false);
	});
});

function agentChoicesFor(name: "claude" | "codex", machine: { npmMissing: boolean; relayReady: boolean }) {
	return agentChoices(
		name,
		{ phase: { kind: "ask" }, status: { name, installed: false, signedIn: false } },
		undefined,
		true,
		machine,
	);
}

describe("zero setup on Relay's models (D-119)", () => {
	it("with neither CLI and Relay's models ready, asks nothing, installs nothing and goes straight to done", async () => {
		const { ports, calls } = agents(
			{
				claude: { name: "claude", installed: false, signedIn: false },
				codex: { name: "codex", installed: false, signedIn: false },
			},
			{ relayModels: async () => true },
		);
		const flow = new OnboardingAgentsFlow(ports, { onChange: () => {} });
		await flow.start();
		await settled(flow, "done");
		expect(flow.state.relayReady).toBe(true);
		expect(flow.state.current).toBeUndefined();
		expect(flow.state.rows.claude.phase).toEqual({ kind: "optional" });
		expect(flow.state.rows.codex.phase).toEqual({ kind: "optional" });
		// No install, no vendor login, no check: nothing to connect.
		expect(calls).toEqual([]);
		const panel = new OnboardingAgentsPanel({
			header: new Container(),
			flow,
			getRows: () => 40,
			onContinue: () => {},
			onBack: () => {},
			onSkip: () => {},
		});
		const text = panel
			.render(139)
			.map((line) => stripVTControlCharacters(line))
			.join("\n");
		expect(text).toContain("Relay's models    ✓ ready   · runs on your Relay credits");
		expect(text).toContain("Nothing to install, nothing to paste.");
		expect(text).toContain("Add them any time: relay agents");
		// Plain words: no model names, no keys, no npm on this screen.
		expect(text).not.toMatch(/GLM|Kimi|MiniMax|DeepSeek|API key|npm i -g|sign in\?/u);
	});

	it("keeps an agent that is already signed in, checks it, and never asks about the other", async () => {
		const { ports, calls } = agents(
			{
				claude: { name: "claude", installed: true, version: "2.1.3", signedIn: true, plan: "Claude Max" },
				codex: { name: "codex", installed: true, signedIn: false },
			},
			{ relayModels: async () => true },
		);
		const flow = new OnboardingAgentsFlow(ports, { onChange: () => {} });
		await flow.start();
		await settled(flow, "done");
		expect(flow.state.rows.claude.phase).toEqual({ kind: "ready", via: "plan" });
		expect(flow.state.rows.codex.phase).toEqual({ kind: "optional" });
		expect(calls).toEqual(["check claude"]);
	});

	it("without Relay's models, the step asks as before", async () => {
		const { ports } = agents(
			{
				claude: { name: "claude", installed: false, signedIn: false },
				codex: { name: "codex", installed: false, signedIn: false },
			},
			{ relayModels: async () => false },
		);
		const flow = new OnboardingAgentsFlow(ports, { onChange: () => {} });
		await flow.start();
		expect(flow.state.relayReady).toBeUndefined();
		expect(flow.state.current).toBe("claude");
	});

	it("the real port asks the site for the roster after sign-in, and says ready only when it lists models", async () => {
		const agentDir = scratch();
		const gateway = await startFakeGateway();
		try {
			saveRelayAccount(
				{
					server: "https://relay.example",
					producerId: `producer:${"b".repeat(64)}`,
					token: "t",
					githubLogin: null,
					linkedAt: "2026-11-18",
				},
				join(agentDir, "relay-account", "account.json"),
			);
			const make = () =>
				defaultAgentsPorts({
					env: { PATH: "/nowhere", HOME: agentDir, RELAY_MODELS_URL: gateway.base },
					agentDir,
					runInTerminal: async () => 0,
					runOnTerminal: async () => 0,
				});
			gateway.roster = { status: 503, body: { error: "models_off" } };
			expect(await make().relayModels?.()).toBe("off");
			gateway.roster = { status: 200, body: { models: [{ slug: "glm-4.7", tier: "standard", allowed: true }] } };
			expect(await make().relayModels?.()).toBe("ready");
			// 20 Nov 2026: on for the account with $0 of credits (the site's balance_cents) is neither ready nor off.
			gateway.roster = {
				status: 200,
				body: { on: true, balance_cents: 0, models: [{ slug: "glm-4.7", tier: "standard", allowed: true }] },
			};
			expect(await make().relayModels?.()).toBe("needs-credits");
			gateway.roster = {
				status: 200,
				body: { on: true, balance_cents: 1000, models: [{ slug: "glm-4.7", tier: "standard", allowed: true }] },
			};
			expect(await make().relayModels?.()).toBe("ready");
		} finally {
			await gateway.close();
		}
	});
});

describe("pick a repo, check main is green (O07)", () => {
	it("lists this folder first, then the repos under ~/code, most recent first", async () => {
		const home = scratch();
		gitRepo(join(home, "code", "old"), { "README.md": "x\n" }, "2026-09-01T10:00:00Z");
		gitRepo(join(home, "code", "fresh"), { "package.json": "{}", "tsconfig.json": "{}", "pnpm-lock.yaml": "" });
		mkdirSync(join(home, "code", "not-a-repo"));
		const here = gitRepo(join(home, "elsewhere", "here"), { "go.mod": "module x\n" }, "2026-08-01T10:00:00Z");
		writeFileSync(join(here, "dirty.txt"), "x\n");
		const repos = await scanRepos({ cwd: here, home });
		expect(repos.map((repo) => repo.name)).toEqual(["here", "fresh", "old"]);
		expect(repos[0]).toMatchObject({ here: true, language: "Go", dirty: 1, branch: "main" });
		expect(repos[1]).toMatchObject({ language: "TypeScript", packageManager: "pnpm", dirty: 0 });
		expect(formatAge(Date.parse("2026-10-29T10:00:00Z"), Date.parse("2026-10-29T12:00:00Z"))).toBe("2h ago");
	});

	it("runs the repo's own proof commands on main in a clean copy: green, then red with the failing test named", async () => {
		const repo = gitRepo(join(scratch(), "acme"), {
			"package.json": JSON.stringify({ scripts: { test: "node test.js" } }),
			"test.js": 'console.log("Tests  3 passed (3)");\n',
		});
		// The working tree is dirty and broken; the copy of main is not.
		writeFileSync(join(repo, "test.js"), "process.exit(9);\n");
		const { commands } = await readProofCommands(repo);
		// What it runs is the script's own words (O07: "pnpm test        vitest · 64 test files").
		expect(commands).toEqual([
			expect.objectContaining({ kind: "test", command: "npm run test", runs: "node test.js" }),
		]);
		const seen: string[] = [];
		const green = await runBaseline(
			repo,
			commands,
			(rows) => seen.push(rows.map((row) => row.state).join()),
			new AbortController().signal,
		);
		expect(green).toMatchObject({ base: "main", green: true });
		// A passing run that counted its tests failed none (O07: "exit 0 · 412 passed · 0 failed · 0 skipped · 38s").
		expect(green.rows[0]).toMatchObject({ state: "passed", exitCode: 0, passed: 3, failed: 0 });
		expect(formatBaselineRow(green.rows[0])).toMatch(/^exit 0 · 3 passed · 0 failed · \d+(\.\d)?s$/u);
		expect(seen[0]).toBe("running");
		execFileSync("git", ["checkout", "--", "test.js"], { cwd: repo });

		writeFileSync(
			join(repo, "test.js"),
			'console.log(" FAIL  test/login.test.ts > logs in");\nconsole.log("Tests  1 failed | 2 passed (3)");\nprocess.exit(1);\n',
		);
		execFileSync(
			"git",
			["-c", "user.email=t@e", "-c", "user.name=T", "-c", "commit.gpgsign=false", "commit", "-qam", "break"],
			{ cwd: repo },
		);
		const red = await runBaseline(repo, commands, () => {}, new AbortController().signal);
		expect(red.green).toBe(false);
		expect(red.rows[0]).toMatchObject({
			state: "failed",
			exitCode: 1,
			failed: 1,
			passed: 2,
			failing: ["test/login.test.ts > logs in"],
		});
		expect(formatRedLine(red)).toBe("main is red · npm run test failed (exit 1) · 1 test failed");
		// The copy is gone.
		expect(
			execFileSync("git", ["worktree", "list"], { cwd: repo, encoding: "utf8" }).trim().split("\n"),
		).toHaveLength(1);
	});

	it("reads pytest, mocha and go test alike", () => {
		expect(readTestOutput("===== 41 passed, 2 failed in 3.1s =====\nFAILED tests/test_x.py::test_y")).toEqual({
			passed: 41,
			failed: 2,
			failing: ["tests/test_x.py::test_y"],
		});
		expect(readTestOutput("  12 passing (40ms)\n  1 failing")).toMatchObject({ passed: 12, failed: 1 });
		expect(readTestOutput("--- FAIL: TestLogin (0.00s)").failing).toEqual(["TestLogin (0.00s)"]);
		expect(readTestOutput(" Tests  410 passed | 2 skipped (412)")).toMatchObject({ passed: 410, skipped: 2 });
		expect(
			formatBaselineRow({
				command: "pnpm test",
				kind: "test",
				state: "passed",
				exitCode: 0,
				passed: 412,
				failed: 0,
				skipped: 0,
				ms: 38_000,
			}),
		).toBe("exit 0 · 412 passed · 0 failed · 0 skipped · 38s");
	});

	it("says a missing tool is missing, never failing tests or a red main (spec §2 rule 8)", async () => {
		const run = (output: string, exitCode: number | null = 1) => ({ exitCode, output });
		expect(readMissingTool("python3 -m pytest", run("/usr/bin/python3: No module named pytest\n"))).toEqual({
			tool: "pytest",
			next: "pip install pytest",
		});
		expect(readMissingTool("npm test", run("> vitest run\n\nsh: vitest: command not found\n", 127))).toEqual({
			tool: "vitest",
			next: "npm install",
		});
		expect(readMissingTool("pnpm test", run("/bin/sh: 1: pnpm: not found\n", 127))).toEqual({ tool: "pnpm" });
		expect(readMissingTool("pnpm test", run("zsh: command not found: pnpm\n", 127))).toEqual({ tool: "pnpm" });
		expect(
			readMissingTool("pytest", run("'pytest' is not recognized as an internal or external command,\r\n")),
		).toEqual({ tool: "pytest", next: "pip install pytest" });
		expect(
			readMissingTool(
				"pnpm test",
				run("Error: Cannot find module '/r/node_modules/vitest/vitest.mjs'\n    at Module._resolveFilename\n"),
			),
		).toEqual({ tool: "vitest", next: "pnpm install" });
		expect(
			readMissingTool("make test", run("make: pytest: No such file or directory\nmake: *** [test] Error 127\n", 2)),
		).toEqual({
			tool: "pytest",
			next: "pip install pytest",
		});
		// Tests that ran and failed are the code failing, whatever they print; so is a plain exit 1.
		expect(
			readMissingTool(
				"python3 -m pytest",
				run("E   ModuleNotFoundError: No module named 'textutil'\n===== 2 failed, 2 passed in 0.1s =====\n"),
			),
		).toBeUndefined();
		// The code's own broken import, with no tests counted (a collection error): the code's failure, not a missing tool.
		expect(
			readMissingTool(
				"python3 -m pytest",
				run(
					"ERROR collecting test_x.py\nE   ModuleNotFoundError: No module named 'textutil'\n1 error in 0.05s\n",
					2,
				),
			),
		).toBeUndefined();
		// A test's own output that happens to end in "not found" is not a shell saying a tool is missing.
		expect(readMissingTool("npm test", run("lookup failed\nuser: not found\n"))).toBeUndefined();
		expect(readMissingTool("npm test", run("Tests  1 failed | 2 passed (3)\n"))).toBeUndefined();
		expect(readMissingTool("npm test", run("boom\n"))).toBeUndefined();
		expect(readMissingTool("npm test", run("sh: vitest: command not found\n", 0))).toBeUndefined();

		// A real run on main where python has no such module: the row and the line say so, and main is not red.
		const repo = gitRepo(join(scratch(), "shop"), { "test_x.py": "def test_x():\n    assert True\n" });
		const commands = [{ kind: "test" as const, command: "python3 -m relay_missing_module_xyz", origin: "test_x.py" }];
		const result = await runBaseline(repo, commands, () => {}, new AbortController().signal);
		expect(result.green).toBe(false);
		expect(result.rows[0]?.missing).toEqual({
			tool: "relay_missing_module_xyz",
			next: "pip install relay_missing_module_xyz",
		});
		expect(formatBaselineRow(result.rows[0] as BaselineRow)).toBe(
			"relay_missing_module_xyz isn't installed here, so the tests can't run yet · → pip install relay_missing_module_xyz",
		);
		expect(formatRedLine(result)).toBe(
			missingToolLine({ tool: "relay_missing_module_xyz", next: "pip install relay_missing_module_xyz" }),
		);
		expect(formatRedLine(result)).not.toContain("red");
	});

	it("with only a missing tool, offers to go on: nothing to fix on main or mark as known", async () => {
		const ports: OnboardingRepoPorts = {
			scan: async () => [{ name: "shop", path: "/r/shop", branch: "main", dirty: 0, lastCommitMs: 1 }],
			proofCommands: async () => ({
				commands: [{ kind: "test", command: "python3 -m pytest", origin: "test_textutil.py" }],
			}),
			baseline: async () => ({
				base: "main",
				commit: "abc",
				green: false,
				ms: 10,
				rows: [
					{
						command: "python3 -m pytest",
						kind: "test",
						state: "failed",
						exitCode: 1,
						missing: { tool: "pytest", next: "pip install pytest" },
					},
				],
			}),
		};
		const flow = new OnboardingRepoFlow(ports, { onChange: () => {}, onContinue: () => {}, onStop: () => {} });
		await flow.start();
		await flow.choose(0);
		await flow.choose(0); // Run them now
		expect(flow.choices().map((choice) => choice.id)).toEqual(["continue", "another"]);
		expect(formatRedLine(flow.state.result as BaselineResult)).toBe(
			"pytest isn't installed here, so the tests can't run yet · → pip install pytest",
		);
	});

	it("keeps both choices once answered, and lines its columns up past a long command (O07)", () => {
		initTheme("relay");
		const plain = (rows: string[]) => rows.map((row) => row.replace(/\x1b\[[0-9;]*m/gu, ""));
		expect(plain(runOnMainRows(undefined, 0, 0))[1]).toBe("  › 1. Run them now     2. Skip, check on the first task");
		const proof = plain(
			proofRows("package.json", [
				{ command: "npm run test", what: "vitest run" },
				{ command: "npm run typecheck", what: "tsc --noEmit" },
			]),
		);
		expect(proof.slice(2)).toEqual(["    npm run test        vitest run", "    npm run typecheck   tsc --noEmit"]);
		const column = commandColumn(["npm run test", "npm run typecheck"]);
		expect(
			plain([baselineRow({ command: "npm run test", state: "pass", detail: "exit 0" }, undefined, column)])[0],
		).toBe("    ✓ npm run test        exit 0");
		// As drawn: "pnpm typecheck" sets the 17-column width.
		expect(commandColumn(["pnpm test", "pnpm lint", "pnpm typecheck"])).toBe(17);
	});

	it("on a red main offers to stop, mark the failures as known, or pick another repo", async () => {
		const outcomes: unknown[] = [];
		let stopped = false;
		const ports: OnboardingRepoPorts = {
			scan: async () => [{ name: "acme", path: "/r/acme", branch: "main", dirty: 0, lastCommitMs: 1 }],
			proofCommands: async () => ({
				commands: [{ kind: "test", command: "npm test", origin: "package.json scripts.test" }],
			}),
			baseline: async () => ({
				base: "main",
				commit: "abc",
				green: false,
				ms: 10,
				rows: [{ command: "npm test", kind: "test", state: "failed", exitCode: 1 }],
			}),
		};
		const flow = new OnboardingRepoFlow(ports, {
			onChange: () => {},
			onContinue: (outcome) => outcomes.push(outcome),
			onStop: () => {
				stopped = true;
			},
		});
		await flow.start();
		await flow.choose(0);
		await flow.choose(0); // Run them now
		expect(flow.state.stage).toBe("result");
		expect(flow.choices().map((choice) => choice.id)).toEqual(["stop", "known", "another"]);
		await flow.choose(1); // known
		expect(flow.state.knownFailures).toEqual(["npm test"]);
		expect(flow.choices().map((choice) => choice.id)).toEqual(["continue", "another"]);
		await flow.choose(0);
		expect(outcomes).toEqual([expect.objectContaining({ knownFailures: ["npm test"] })]);
		expect(stopped).toBe(false);
	});
});

describe("your rules (O08)", () => {
	it("writes .relay/config.toml in plan %, and never overwrites one a team wrote", async () => {
		const repo = scratch();
		const text = renderRelayConfig({
			repoName: "acme",
			proof: ["npm test"],
			knownFailures: [],
			prefs: { bell: true, desktop: false, motion: "reduced" },
		});
		expect(text).toContain('commands = ["npm test"]');
		expect(text).toContain("task_five_hour_pct = 25");
		expect(text).toContain("weekly_reserve_pct = 20");
		expect(text).toContain("desktop = false");
		expect(text).toContain('motion = "reduced"');
		expect(text).not.toMatch(/\$|usd/iu);
		expect(await writeRelayConfig(repo, text)).toMatchObject({ written: true });
		expect(existsSync(join(repo, ".relay", "config.toml"))).toBe(true);
		writeFileSync(join(repo, ".relay", "config.toml"), "# ours\n");
		expect(await writeRelayConfig(repo, text)).toMatchObject({ written: false });
		expect(readFileSync(join(repo, ".relay", "config.toml"), "utf8")).toBe("# ours\n");
	});

	it("reads the proof commands back, as first run wrote them or a team changed them", async () => {
		const repo = scratch();
		expect(await readRelayConfigProof(repo)).toEqual([]);
		// With no file (the person said not now), the commands the repository declares, so a reply is still checked.
		writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
		expect(await readRelayConfigProof(repo)).toEqual(["npm run test"]);
		const text = renderRelayConfig({
			repoName: "shop",
			proof: ["python3 -m pytest", "ruff check ."],
			knownFailures: ["npm test"],
			prefs: { bell: true, desktop: true, motion: "full" },
		});
		await writeRelayConfig(repo, text);
		expect(await readRelayConfigProof(repo)).toEqual(["python3 -m pytest", "ruff check ."]);
		// Only the [proof] section counts, and a line that is not a list of strings reads as none.
		writeFileSync(
			join(repo, ".relay", "config.toml"),
			'[other]\ncommands = ["no"]\n\n[proof]\ncommands = ["pytest -q"] # ours\n',
		);
		expect(await readRelayConfigProof(repo)).toEqual(["pytest -q"]);
		writeFileSync(join(repo, ".relay", "config.toml"), "[proof]\ncommands = pytest\n");
		expect(await readRelayConfigProof(repo)).toEqual([]);
	});
});
