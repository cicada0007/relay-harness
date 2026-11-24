/**
 * FIRST RUN IN A REPO (T02; 30 Oct 2026, "match the canvas exactly").
 *
 * After first run (O03–O09) a machine is signed in and its agents are connected. The first `relay` in a repository it
 * has not set up yet (no .relay/config.toml) says, on one screen, how Relay will work there, saves it, and asks the
 * one thing it cannot assume:
 *
 *     relay 0.7  first run in scriptonia
 *     Relay drives the official claude and codex CLIs you already use, signed in as you.
 *
 *     1  Agents        ✓ claude     your installed Claude Code · signed in · Claude Max     opus-5.5
 *     2  Proof         pnpm test · pnpm lint · pnpm typecheck   found in package.json · Relay runs them, not the agent
 *     3  Scope         allowed  edit code and tests · run the proof commands …
 *     4  Budget        a task may use up to 25% of a 5-hour window, then it pauses …
 *     5  Snapshot      scriptonia@a41e1c   Running tests · 1m 04s
 *                         install    41s   ✓
 *                         test       ⠸     312 of 412 passed · 0 failed
 *                         build      ○ queued
 *     6  GitHub        ? Install the Relay app on scriptonia so @relay works on issues?  Y yes   n not now
 *
 *     Saved to .relay/config, commit it to share with your team. Keep the laptop plugged in; Relay keeps it awake.
 *     ───────────────────────────────────────────────────────────────────────────────────────────────────────
 *     scriptonia main · setting up · step 6 of 6          claude 5h 12% · wk 40%  │  codex 5h 3% · wk 22%    esc skip, use defaults
 *
 * The rules and budget are first run's defaults (onboarding-prefs.ts), written to .relay/config.toml as the screen
 * opens. The snapshot is the repository's own install, test and build, run once in a clean copy at its default
 * branch, never in the working tree and never by an agent; it goes on in the background once the chat opens. The
 * models are each agent's quick check, filled in as they answer.
 *
 * The GitHub question shows only where there is an app to install (the port says where to install it) and the
 * repository is on GitHub. Y opens that page; n and Esc go on. Without the question the screen ends at step 5, and
 * Enter goes on.
 */

import type { PlanUsage } from "../onboarding-agents.js";
import { RULES_ALLOWED, RULES_NEVER } from "../onboarding-prefs.js";
import { formatSetupTime } from "../onboarding-stepper.js";
import {
	agentDescription,
	anchorFoot,
	budgetLines,
	hanging,
	ink,
	majorMinor,
	meterLine,
	rewrap,
	ruleRow,
	type ScreenAgent,
	splitRow,
} from "./repo-screen-parts.js";

export type SnapshotStepLabel = "install" | "test" | "build";
export type SnapshotStepState = "queued" | "running" | "passed" | "failed";

export interface SnapshotStep {
	label: SnapshotStepLabel;
	state: SnapshotStepState;
	ms?: number;
	exitCode?: number | null;
	/** Tests passed and failed so far, as the runner printed them; `total` once it said how many there are. */
	passed?: number;
	failed?: number;
	total?: number;
}

export interface SnapshotView {
	/** "a41e1c": the default branch's commit the clean copy was made at; unset until it is made. */
	commit?: string;
	steps: readonly SnapshotStep[];
	/** When it started and how long it has run, ms. */
	elapsedMs: number;
	/** Set once every step ended. */
	done?: { green: boolean };
}

export interface RepoFirstRunData {
	version: string;
	repoName: string;
	branch: string;
	agents: readonly ScreenAgent[];
	proof: { commands: readonly string[]; source?: string };
	snapshot?: SnapshotView;
	/** The GitHub question is asked: there is an app to install and the repository is on GitHub. */
	github: boolean;
	/** .relay/config.toml was written as the screen opened. */
	saved: boolean;
	usage: ReadonlyArray<PlanUsage | undefined>;
	/** A spinner frame for what is running. */
	spinner?: string;
	/**
	 * 24 Nov 2026: no claude or codex is signed in here, so Relay's own agent works on Relay's models, paid from credits.
	 * A customer with neither read "Relay drives the official claude and codex CLIs you already use", 5-hour windows and
	 * "no API bill", and nothing about the models that would do the work.
	 */
	relayModels?: boolean;
	/** Whether Relay can keep this machine awake (a Mac); a Linux box or a container is not promised it. */
	keepsAwake?: boolean;
}

const SECTION = 17;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

/** The spinner's frame at `ms`: ten a second, as M01 has it. */
export function spinnerAt(ms: number): string {
	return SPINNER[Math.floor(ms / 100) % SPINNER.length] as string;
}

function section(number: number, name: string, body: string): string {
	return `${ink.white(`${number}  ${name}`.padEnd(SECTION))}${body}`;
}

const under = (lines: readonly string[]) => lines.map((line) => `${" ".repeat(SECTION)}${line}`);

/** "✓ claude     your installed Claude Code · signed in · Claude Max     opus-5.5". */
function agentRow(agent: ScreenAgent): string {
	if (!agent.installed) return ink.dim(`· ${agent.name.padEnd(11)}${agentDescription(agent)}`);
	const mark = agent.signedIn ? ink.green("✓") : ink.red("✗");
	const description = agentDescription(agent);
	const model = agent.model ? `${" ".repeat(Math.max(2, 56 - description.length))}${ink.dim(agent.model)}` : "";
	return `${mark} ${ink.text(`${agent.name.padEnd(11)}${description}`)}${model}`;
}

const STEP_WORDS: Record<SnapshotStepLabel, string> = { install: "install", test: "tests", build: "build" };

/** "Running tests · 1m 04s", or how it ended. */
function snapshotStatus(snapshot: SnapshotView): string {
	const elapsed = formatSetupTime(snapshot.elapsedMs);
	if (snapshot.done) {
		const tests = snapshot.steps.find((step) => step.label === "test");
		const passed = tests?.passed !== undefined ? ` · ${tests.passed} tests passed` : "";
		return snapshot.done.green ? `main is green${passed} in ${elapsed}` : `main is red · ${elapsed}`;
	}
	const running = snapshot.steps.find((step) => step.state === "running");
	return running ? `Running ${STEP_WORDS[running.label]} · ${elapsed}` : elapsed;
}

/** One step's row: "install    41s   ✓", "test       ⠸     312 of 412 passed · 0 failed", "build      ○ queued". */
export function snapshotStepRow(step: SnapshotStep, spinner: string): string {
	const name = ink.text(step.label.padEnd(11));
	if (step.state === "queued") return `${name}${ink.dim("○ queued")}`;
	const counts =
		step.passed !== undefined
			? `${step.total !== undefined ? `${step.passed} of ${step.total}` : step.passed} passed · ${step.failed ?? 0} failed`
			: "";
	if (step.state === "running") return `${name}${ink.text(spinner.padEnd(6))}${ink.text(counts)}`.trimEnd();
	const time = formatSetupTime(step.ms ?? 0).padEnd(6);
	if (step.state === "passed")
		return `${name}${ink.text(time)}${ink.green("✓")}${counts ? ink.dim(`  ${counts}`) : ""}`;
	return `${name}${ink.text(time)}${ink.red("✗")} ${ink.dim(`exit ${step.exitCode ?? "?"}${counts ? ` · ${counts}` : ""}`)}`;
}

/** The step the bottom row names: 6 of 6 while the GitHub question waits, else 5 of 5. */
export function stepOf(data: Pick<RepoFirstRunData, "github">): { step: number; of: number } {
	return data.github ? { step: 6, of: 6 } : { step: 5, of: 5 };
}

/** The screen below the command line: `rows` is the terminal's height, the last row kept for the cursor. */
export function renderRepoFirstRun(data: RepoFirstRunData, width: number, rows: number): string[] {
	const room = width - SECTION;
	const spinner = data.spinner ?? SPINNER[4];
	const lines: string[] = [
		"",
		`${ink.white(`relay ${majorMinor(data.version)}`)}  ${ink.dim(`first run in ${data.repoName}`)}`,
		...hanging(
			data.relayModels
				? "Relay's own agent works here on Relay's models, paid from your credits. Add claude or codex any time to use the plans you have."
				: "Relay drives the official claude and codex CLIs you already use, signed in as you.",
			width,
			0,
			ink.dim,
		),
		"",
	];
	const agentRows = data.relayModels
		? [
				`${ink.green("✓")} ${ink.text(`${"relay".padEnd(11)}Relay's models · paid from your credits · auto picks one per task`)}`,
			]
		: [];
	agentRows.push(...data.agents.map(agentRow));
	agentRows.forEach((row, index) => {
		lines.push(index === 0 ? section(1, "Agents", row) : `${" ".repeat(SECTION)}${row}`);
	});
	const loginWords = data.relayModels
		? "On Relay's models your code and prompts go via Relay to Amazon Bedrock. Relay keeps no text."
		: "Relay never reads, stores or proxies your logins. These runs share limits with Claude Code, claude.ai and ChatGPT. No API keys to set, no API bill.";
	const logins =
		room >= 78 && !data.relayModels
			? [
					"Relay never reads, stores or proxies your logins. These runs share limits with",
					"Claude Code, claude.ai and ChatGPT. No API keys to set, no API bill.",
				].map(ink.dim)
			: hanging(loginWords, room, 0, ink.dim);
	lines.push(...under(logins), "");
	const proof =
		data.proof.commands.length > 0
			? `${ink.text(data.proof.commands.join(" · "))}${ink.dim(
					`   ${data.proof.source ? `found in ${data.proof.source} · ` : ""}Relay runs them, not the agent`,
				)}`
			: ink.dim("none found · Relay runs them, not the agent");
	lines.push(section(2, "Proof", proof), "");
	lines.push(
		section(3, "Scope", `${ink.dim("allowed".padEnd(9))}${ink.text(RULES_ALLOWED.join(" · "))}`),
		...under([`${ink.dim("never".padEnd(9))}${ink.text(RULES_NEVER.join(" · "))}`]),
		...under(
			hanging(
				"each agent works on this machine in its own sandboxed copy, with its own port and env",
				room,
				0,
				ink.dim,
			),
		),
		...under(hanging("anything outside this is parked as a question; other work keeps going", room, 0, ink.dim)),
		"",
	);
	if (data.relayModels) {
		lines.push(
			section(4, "Budget", ink.text("a task stops at its credit limit, shown on the status line")),
			...under([ink.dim("never buys more credits or falls back to a weaker model without asking")]),
			"",
		);
	} else {
		const budget = budgetLines();
		lines.push(section(4, "Budget", budget.share), ...under([budget.reserve, budget.never]), "");
	}
	if (data.snapshot) {
		const snapshot = data.snapshot;
		const head = `${ink.text(`${data.repoName}@${snapshot.commit ?? "…"}`)}   ${ink.dim(snapshotStatus(snapshot))}`;
		lines.push(
			section(5, "Snapshot", head),
			...snapshot.steps.map((step) => `${" ".repeat(SECTION + 3)}${snapshotStepRow(step, spinner)}`),
			...under(hanging("runs in the background · you can start a task before it finishes", room, 0, ink.dim)),
			"",
		);
	}
	if (data.github) {
		lines.push(
			section(
				6,
				"GitHub",
				`${ink.white(`? Install the Relay app on ${data.repoName} so @relay works on issues?`)}  ${ink.dim("Y yes   n not now")}`,
			),
		);
	}
	if (data.saved) {
		lines.push(
			"",
			"",
			...hanging(
				data.keepsAwake === false
					? "Saved to .relay/config, commit it to share with your team."
					: "Saved to .relay/config, commit it to share with your team. Keep the laptop plugged in; Relay keeps it awake.",
				width,
				0,
				ink.dim,
			),
		);
	}
	const { step, of } = stepOf(data);
	const left = `${ink.white(data.repoName)} ${ink.dim(`${data.branch} · setting up · step ${step} of ${of}`)}`;
	const keys = data.github ? "esc skip, use defaults" : "enter continue · esc skip, use defaults";
	const foot = [ruleRow(width), splitRow(left, [ink.dim(meterLine(data.usage)), ink.dim(keys)], width)];
	// A row wider than the screen goes on under its section's column; nothing is cut.
	const fitted = lines.flatMap((line) => rewrap(line, width, SECTION));
	return anchorFoot(fitted, foot, rows - 2);
}

export type RepoFirstRunAnswer = "install-app" | "not-now" | "defaults" | "continue" | "quit";

/** A key on the screen: what it answers, if anything. */
export function repoFirstRunKey(key: string, github: boolean): RepoFirstRunAnswer | undefined {
	if (key === "\u0003") return "quit";
	if (key === "\u001b") return "defaults";
	if (github && (key === "Y" || key === "y")) return "install-app";
	if (github && (key === "n" || key === "N")) return "not-now";
	if (!github && (key === "\r" || key === "\n")) return "continue";
	return undefined;
}
