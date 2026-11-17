/**
 * First run's screens (O03–O09) put together from onboarding-canvas.ts with the design's own sample data, as the
 * panels put them together at run time. Each returns the screen's rows, newest at the bottom, keys row last.
 */

import { Container } from "@relay/tui";
import { OnboardingAgentsPanel } from "../../../src/modes/interactive/components/onboarding-agents-panel.js";
import { SIGN_IN_CHOICES } from "../../../src/modes/interactive/components/relay-sign-in.js";
import { OnboardingAgentsFlow, type OnboardingAgentsPorts } from "../../../src/modes/interactive/onboarding-agents.js";
import {
	type AgentRowView,
	agentDetectedRow,
	agentQuestionTitle,
	agentSignedInRow,
	agentsFoldedRows,
	agentsIntroRows,
	agentsPromiseRow,
	answeredRow,
	type BaselineRowView,
	baselineFootRows,
	baselineRow,
	type CheckView,
	checkFootRow,
	checkRow,
	choiceBox,
	deviceCodeRows,
	doneRow,
	firstRunKeys,
	firstTaskKeysRow,
	firstTaskPlaceholder,
	firstTaskRows,
	howTaskRunsRows,
	ink,
	installAnsweredRow,
	keysRow,
	mainVerdictRow,
	promptBoxRows,
	proofRows,
	quickCheckHead,
	REPO_NEXT_CHOICES,
	repoFoldedRows,
	repoListRows,
	rulesFoldedRows,
	rulesRows,
	runOnMainRows,
	savedRow,
	signedInRows,
	signInChoiceKeys,
	signInChoiceRows,
	signInIntroRows,
	stepperNote,
	stepperRow,
	TELEMETRY_CHOICES,
	telemetryRows,
	vendorLine,
	vendorLoginHead,
	waitingRow,
	welcomeBanner,
	welcomeRows,
} from "../../../src/modes/interactive/onboarding-canvas.js";
import { RULES_ALLOWED, RULES_NEVER } from "../../../src/modes/interactive/onboarding-prefs.js";

export const VERSION = "0.6.122";
const W = 139;
/** The canvas draws the keys row one column past the stated 139 on these pages (two on the repo pages). */
const KW = 140;
const RW = 141;
const homeKeys = () => keysRow(KW, firstRunKeys(true), `~ · relay ${VERSION}`);
const REPO_RIGHT = "~/code/scriptonia · main";

export const SIGNED_IN = { who: "sathwik@…", plan: "Free plan", trial: { days: 14, ends: "Nov 10" } };

export const CHECKS: CheckView[] = [
	{ name: "claude", ok: true, model: "opus-5.5", plan: "Claude Max", fiveHourPct: 12, weekPct: 30, seconds: 1.2 },
	{ name: "codex", ok: true, model: "gpt-6.1-sol", plan: "ChatGPT Pro", fiveHourPct: 4, weekPct: 18, seconds: 0.9 },
];

export function o03(): string[] {
	return [
		...welcomeBanner(15, "full"),
		"",
		...welcomeRows(VERSION, false),
		"",
		stepperRow(0, stepperNote(0)),
		"",
		...signInChoiceRows(SIGN_IN_CHOICES, 0),
		"",
		keysRow(KW, signInChoiceKeys(), `~ · relay ${VERSION}`),
	];
}

export function o04(): string[] {
	return [
		...welcomeRows(VERSION, false).slice(3),
		"",
		stepperRow(0, stepperNote(0)),
		"",
		...signInIntroRows(),
		"",
		...deviceCodeRows({ page: "relayevals.com/activate", code: "KQ7M-4D2P", opened: true }),
		"",
		waitingRow("⠼", 41, 14),
		"",
		...signedInRows(SIGNED_IN),
		"",
		stepperRow(1, stepperNote(1)),
		"",
		keysRow(KW, firstRunKeys(false), `~ · relay ${VERSION}`),
	];
}

const CLAUDE_ROW: AgentRowView = {
	name: "claude",
	installed: true,
	version: "2.1.x",
	signedIn: false,
	next: "sign in with claude's own login",
};
const CODEX_ROW: AgentRowView = {
	name: "codex",
	installed: false,
	signedIn: false,
	next: "install it: npm i -g @openai/codex (asks first)",
};

export function o05(): string[] {
	return [
		...signedInRows(SIGNED_IN, false),
		"",
		stepperRow(1, stepperNote(1)),
		"",
		...agentsIntroRows(),
		"",
		agentDetectedRow(CLAUDE_ROW),
		agentDetectedRow(CODEX_ROW),
		"",
		agentsPromiseRow(),
		...choiceBox(W, {
			title: agentQuestionTitle("claude", true),
			choices: [
				{
					label: "Your Claude plan (Pro/Max)",
					detail: "runs claude's own sign-in in this terminal · it's Anthropic's page; Relay never sees it",
				},
				{ label: "API key", detail: "ANTHROPIC_API_KEY found in your keychain · uses API billing, not your plan" },
			],
			selected: 0,
			focused: false,
		}),
		vendorLoginHead("claude", "own sign-in", "Relay only waits for it to finish"),
		vendorLine(`${ink.dim("$")} ${ink.text("claude /login")}`),
		vendorLine(ink.text("Select login method:")),
		vendorLine(`${ink.white("❯ 1. Claude account with subscription")}   ${ink.dim("Pro, Max, Team or Enterprise")}`),
		vendorLine(`  ${ink.text("2. Anthropic Console account")}          ${ink.dim("API usage billing")}`),
		vendorLine(
			`${ink.text("Opening ")}${ink.white("claude.ai")} ${ink.text("in your browser to sign in…")} ${ink.dim("(Anthropic's page)")}`,
		),
		vendorLine(ink.text("Login successful.")),
		"",
		agentSignedInRow("claude", "Claude Max"),
		...choiceBox(W, {
			title: agentQuestionTitle("codex", false),
			choices: [
				{
					label: "Your ChatGPT plan (Plus/Pro)",
					detail: "installs codex first (npm i -g @openai/codex, asks first), then runs codex's own login",
				},
				{ label: "API key", detail: "OPENAI_API_KEY not found in your keychain or env · set it, then pick this" },
				{ label: "Skip codex for now", detail: "Relay still works with one agent · add it later: relay agents" },
			],
			selected: 0,
			focused: true,
		}),
		homeKeys(),
	];
}

export function o06(): string[] {
	return [
		agentSignedInRow("claude", "Claude Max"),
		"",
		answeredRow("codex · not installed · how should codex sign in?", "1. Your ChatGPT plan (Plus/Pro)"),
		installAnsweredRow("codex", "npm i -g @openai/codex"),
		doneRow("codex installed", "14s"),
		"",
		vendorLoginHead("codex", "own login", "opened OpenAI's sign-in page in your browser"),
		agentSignedInRow("codex", "ChatGPT Pro"),
		"",
		quickCheckHead(),
		"",
		...CHECKS.map(checkRow),
		checkFootRow(),
		"",
		...howTaskRunsRows(["claude", "codex"]),
		"",
		stepperRow(2, "step 2 of 4 done · next: pick a repo · about 1 min", { gap: 8 }),
		"",
		homeKeys(),
	];
}

const RUNS: BaselineRowView[] = [
	{ command: "pnpm lint", state: "pass", detail: "exit 0 · 0 problems · 4.1s" },
	{ command: "pnpm typecheck", state: "pass", detail: "exit 0 · 0 errors · 6.3s" },
	{ command: "pnpm test", state: "pass", detail: "exit 0 · 412 passed · 0 failed · 0 skipped · 38s" },
];

export function o07(): string[] {
	return [
		...agentsFoldedRows(CHECKS, ["claude", "codex"]),
		"",
		stepperRow(2, stepperNote(2)),
		"",
		...repoListRows(
			W,
			[
				{
					name: "scriptonia",
					path: "~/code/scriptonia",
					detail: "main · clean · last commit 2h ago · TypeScript · pnpm",
				},
				{
					name: "relay-site",
					path: "~/code/relay-site",
					detail: "main · 2 uncommitted files · 3d ago · Astro · npm",
				},
				{ name: "dotfiles", path: "~/code/dotfiles", detail: "main · clean · 1w ago · shell" },
				{ name: "ml-notes", path: "~/code/ml-notes", detail: "main · clean · 3w ago · Python · uv" },
			],
			0,
			"~/code",
		),
		"",
		...proofRows("package.json", [
			{ command: "pnpm test", what: "vitest · 64 test files" },
			{ command: "pnpm lint", what: "eslint" },
			{ command: "pnpm typecheck", what: "tsc --noEmit" },
		]),
		"",
		...runOnMainRows("~40s", 0),
		"",
		mainVerdictRow(true, "412 tests passed in 38s"),
		"",
		...RUNS.map((run) => baselineRow(run)),
		"",
		...baselineFootRows("a41e1c"),
		...choiceBox(W, { choices: REPO_NEXT_CHOICES, selected: 0, focused: true }),
		keysRow(RW, firstRunKeys(true), REPO_RIGHT),
	];
}

export function o08(): string[] {
	return [
		...repoFoldedRows(RUNS.slice(2), "412 tests passed in 38s", true),
		"",
		stepperRow(2, stepperNote(2, "rules")),
		"",
		...rulesRows({
			repoName: "scriptonia",
			allowed: RULES_ALLOWED,
			never: RULES_NEVER,
			taskPct: 25,
			weekPct: 20,
			bell: true,
			desktop: true,
			motion: "full",
		}),
		savedRow(),
		...telemetryRows(),
		...choiceBox(W, { choices: TELEMETRY_CHOICES, selected: 0, focused: true, gap: 6 }),
		keysRow(RW, firstRunKeys(true, "choose"), REPO_RIGHT),
	];
}

/** D-119: O08 when the task will run on Relay's models: the Budget rows say the task's spend limit on the plan. */
export function o08Relay(): string[] {
	return [
		...repoFoldedRows(RUNS.slice(2), "412 tests passed in 38s", true),
		"",
		stepperRow(2, stepperNote(2, "rules")),
		"",
		...rulesRows({
			repoName: "scriptonia",
			allowed: RULES_ALLOWED,
			never: RULES_NEVER,
			taskPct: 25,
			weekPct: 20,
			bell: true,
			desktop: true,
			motion: "full",
			relay: { limitUsd: 0.5, plan: "Free", askOverUsd: 1 },
		}),
		savedRow(),
		...telemetryRows(),
		...choiceBox(W, { choices: TELEMETRY_CHOICES, selected: 0, focused: true, gap: 6 }),
		keysRow(RW, firstRunKeys(true, "choose"), REPO_RIGHT),
	];
}

export function o09(): string[] {
	return [
		...rulesFoldedRows("full"),
		"",
		stepperRow(3, "Setup done in 2m 10s", { noteGreen: true }),
		"",
		...firstTaskRows(W, {
			repoName: "scriptonia",
			estimate: "~5 min · ~3% of your Claude 5-hour window",
			selected: 0,
			starters: [
				{
					title: "Add tests for src/lib/dates.ts",
					minutes: "~5 min",
					usage: "claude ~3% · codex ~2% of 5h",
					why: "untested file · 6 exported functions, 0 tests · imported by 14 files",
				},
				{
					title: 'Fix #241 "Date picker ignores the week start"',
					minutes: "~8 min",
					usage: "claude ~4% · codex ~3% of 5h",
					why: "GitHub issue · labelled good first issue · opened 4d ago · likely 2 files",
				},
				{
					title: "Finish the TODO in src/api/export.ts:88",
					minutes: "~6 min",
					usage: "claude ~3% · codex ~2% of 5h",
					why: '"TODO: stream rows instead of buffering the whole file" · covered by 9 tests',
				},
			],
		}),
		...promptBoxRows(W, firstTaskPlaceholder(3)),
		firstTaskKeysRow(W),
	];
}

/**
 * D-119, zero setup: O05 for a person with neither claude nor codex whose account has Relay's models, once the step is
 * settled. The step's body is the real panel's, drawn from a flow in that state.
 */
export function o05Relay(): string[] {
	const ports: OnboardingAgentsPorts = {
		detect: async (name) => ({ name, installed: false, signedIn: false }),
		install: async () => ({ ok: false, ms: 0 }),
		login: async () => {},
		check: async () => ({ ok: true, ms: 0 }),
		envKey: () => undefined,
		relayModels: async () => true,
	};
	const flow = new OnboardingAgentsFlow(ports, { onChange: () => {} });
	flow.state.relayReady = true;
	flow.state.stage = "done";
	flow.state.rows.claude = {
		status: { name: "claude", installed: false, signedIn: false },
		phase: { kind: "optional" },
	};
	flow.state.rows.codex = {
		status: { name: "codex", installed: false, signedIn: false },
		phase: { kind: "optional" },
	};
	const panel = new OnboardingAgentsPanel({
		header: new Container(),
		flow,
		getRows: () => 40,
		onContinue: () => {},
		onBack: () => {},
		onSkip: () => {},
	});
	return [...signedInRows(SIGNED_IN, false), "", stepperRow(1, stepperNote(1)), "", ...panel.render(W), homeKeys()];
}

/**
 * D-119: O06's end for a person whose claude is signed in with a plan and whose account also has Relay's models: claude
 * stays as it was, codex is an optional extra, and nothing was asked.
 */
export function o06Relay(): string[] {
	const ports: OnboardingAgentsPorts = {
		detect: async (name) => ({ name, installed: false, signedIn: false }),
		install: async () => ({ ok: false, ms: 0 }),
		login: async () => {},
		check: async () => ({ ok: true, ms: 0 }),
		envKey: () => undefined,
		relayModels: async () => true,
	};
	const flow = new OnboardingAgentsFlow(ports, { onChange: () => {} });
	flow.state.relayReady = true;
	flow.state.stage = "done";
	flow.state.rows.claude = {
		status: { name: "claude", installed: true, version: "2.1.3", signedIn: true, plan: "Claude Max" },
		phase: { kind: "ready", via: "plan" },
		check: { ok: true, model: "opus-5.5", ms: 1200 },
	};
	flow.state.rows.codex = {
		status: { name: "codex", installed: false, signedIn: false },
		phase: { kind: "optional" },
	};
	const panel = new OnboardingAgentsPanel({
		header: new Container(),
		flow,
		getRows: () => 40,
		onContinue: () => {},
		onBack: () => {},
		onSkip: () => {},
	});
	return [...panel.render(W), "", homeKeys()];
}
