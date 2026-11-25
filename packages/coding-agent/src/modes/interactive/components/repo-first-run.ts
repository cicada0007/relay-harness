/**
 * THE FIRST `relay` IN A REPOSITORY (T02; rewritten 25 Nov 2026, TUI craft spec §5 tweak 2).
 *
 * The first `relay` in a repository this machine has not set up yet says, in a few plain rows, what Relay found and
 * what it will do there, then asks before it writes anything into the repository:
 *
 *       shop · main
 *
 *       Tests    python3 -m pytest · 2 of 4 pass on main right now
 *       AI       Relay's models, paid from your credits
 *                code and prompts go via Relay to Amazon Bedrock · Relay keeps no text
 *       Rules    edits code and tests on its own copy · never pushes to main or reads ~ or .env
 *
 *       Save these to .relay/config.toml so your team gets them too?
 *       y or enter save · n not now
 *
 * The tests row is the repository's own install and test, run once in a clean copy at its default branch in the
 * background ("● checking main…" until it lands). A tool that is not installed here is said as missing, never as
 * failing tests (spec §2 rule 8). Where there is a Relay app to install and the repository is on GitHub, one more
 * question follows the first. On a Mac the rules row says Relay keeps the laptop awake.
 *
 * Everything here is a pure function of its inputs; cli/repo-screens.ts runs it.
 */

import { APP_NAME } from "../../../config.js";
import { PLAN_TASK_SHARE_PCT } from "../../../core/plan-usage/budget.js";
import { RELAY_CONFIG_FILE } from "../onboarding-prefs.js";
import { type MissingTool, missingToolLine } from "../onboarding-repo.js";
import { ink, rewrap, type ScreenAgent } from "./repo-screen-parts.js";

export type SnapshotStepLabel = "install" | "test" | "build";
export type SnapshotStepState = "queued" | "running" | "passed" | "failed";

export interface SnapshotStep {
	label: SnapshotStepLabel;
	state: SnapshotStepState;
	/** The command the step runs: "npm ci", "python3 -m pytest". */
	command?: string;
	ms?: number;
	exitCode?: number | null;
	timedOut?: boolean;
	/** Tests passed and failed so far, as the runner printed them; `total` once it said how many there are. */
	passed?: number;
	failed?: number;
	total?: number;
	/** It could not run: a tool it needs is not installed here. */
	missing?: MissingTool;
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

/** What the screen asks now: whether to save the config, then (where there is one) the GitHub app. */
export type RepoQuestion = "save" | "github";

/** How the save question was answered. */
export type SaveAnswer = "saved" | "kept" | "not-now" | "failed";

export interface RepoFirstRunData {
	repoName: string;
	branch: string;
	agents: readonly ScreenAgent[];
	proof: { commands: readonly string[]; source?: string };
	snapshot?: SnapshotView;
	/** The GitHub question is asked: there is an app to install and the repository is on GitHub. */
	github: boolean;
	/** The question on the screen now; none once the screen is answered. */
	question?: RepoQuestion;
	/** How the save question was answered, once it was. */
	saved?: SaveAnswer;
	/**
	 * No claude or codex is signed in here, so Relay's own agent works on Relay's models, paid from credits
	 * (24 Nov 2026).
	 */
	relayModels?: boolean;
	/** Whether Relay can keep this machine awake (a Mac); a Linux box or a container is not promised it. */
	keepsAwake?: boolean;
}

/** Two spaces in, a label column of nine. */
const INDENT = "  ";
const LABEL = 9;
const BODY = INDENT.length + LABEL;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

/** The spinner's frame at `ms`: ten a second. */
export function spinnerAt(ms: number): string {
	return SPINNER[Math.floor(ms / 100) % SPINNER.length] as string;
}

function row(label: string, body: string): string {
	return `${INDENT}${ink.white(label.padEnd(LABEL))}${body}`;
}

const under = (body: string) => `${" ".repeat(BODY)}${body}`;

/** "isn't installed here, so the build can't run yet" for a step other than the tests. */
function missingFor(step: SnapshotStep): string {
	const missing = step.missing as MissingTool;
	if (step.label === "test" || step.label === "install") return missingToolLine(missing);
	return `${missing.tool} isn't installed here, so the build can't run yet${missing.next ? ` · → ${missing.next}` : ""}`;
}

/**
 * How main stands, as the snapshot says: "● checking main…", "2 of 4 pass on main right now", "all 4 pass on main
 * right now", or what kept the tests from running. Empty when there is nothing to say.
 */
export function mainWords(snapshot: SnapshotView | undefined): string {
	const steps = snapshot?.steps ?? [];
	const install = steps.find((step) => step.label === "install");
	const test = steps.find((step) => step.label === "test");
	const build = steps.find((step) => step.label === "build");
	if (install?.state === "failed") {
		if (install.missing) return missingFor(install);
		return `${install.command ?? "the install"} fails on main right now, so the tests can't run yet`;
	}
	if (!snapshot || (!snapshot.done && (!test || test.state === "queued" || test.state === "running"))) {
		return "● checking main…";
	}
	if (!test) return "";
	let words: string;
	if (test.state === "failed") {
		if (test.missing) return missingFor(test);
		if (test.timedOut) return "the tests didn't finish on main in 15 minutes";
		const failed = test.failed ?? 0;
		words =
			test.passed !== undefined && failed > 0
				? `${test.passed} of ${test.total ?? test.passed + failed} pass on main right now`
				: "the tests fail on main right now";
	} else if (test.state === "passed") {
		words =
			test.passed !== undefined && test.passed > 0
				? `all ${test.passed} pass on main right now`
				: "they pass on main right now";
	} else return "● checking main…";
	if (build?.state === "failed")
		words += build.missing ? ` · ${missingFor(build)}` : " · the build fails on main right now";
	return words;
}

/** "Tests    python3 -m pytest · 2 of 4 pass on main right now", and the other checks under it. */
function testsRows(data: RepoFirstRunData): string[] {
	const [first, ...rest] = data.proof.commands;
	if (!first) return [row("Tests", ink.dim("none found in this repository yet"))];
	const words = mainWords(data.snapshot);
	const rows = [row("Tests", `${ink.text(first)}${words ? ink.dim(` · ${words}`) : ""}`)];
	if (rest.length > 0) rows.push(under(ink.dim(`also runs ${rest.join(" · ")}`)));
	return rows;
}

/** What claude and codex are called as programs the person installed. */
const PROGRAM: Record<string, string> = { claude: "Claude Code", codex: "Codex CLI" };

/** "Claude Code on your Claude Max plan", "Codex CLI, signed in as you". */
function agentWords(agent: ScreenAgent): string {
	const program = PROGRAM[agent.name] ?? agent.name;
	return agent.plan ? `${program} on your ${agent.plan} plan` : `${program}, signed in as you`;
}

/** Which AI does the work and who pays, then where the code goes or what a task may use of a plan. */
function aiRows(data: RepoFirstRunData): string[] {
	if (data.relayModels) {
		return [
			row("AI", ink.text("Relay's models, paid from your credits")),
			under(ink.dim("code and prompts go via Relay to Amazon Bedrock · Relay keeps no text")),
		];
	}
	const working = data.agents.filter((agent) => agent.installed && agent.signedIn);
	return [
		row("AI", ink.text(working.map(agentWords).join(" · "))),
		under(ink.dim(`a task pauses at ${PLAN_TASK_SHARE_PCT}% of a 5-hour window · no API keys, no API bill`)),
	];
}

/** The rules that protect the person, as the config file says them. */
function rulesRows(data: RepoFirstRunData): string[] {
	const rows = [
		row("Rules", ink.text("edits code and tests on its own copy · never pushes to main or reads ~ or .env")),
	];
	if (data.keepsAwake) rows.push(under(ink.dim("Keep the laptop plugged in; Relay keeps it awake.")));
	return rows;
}

/** The answer to the save question, as it stays on the screen. */
function savedRow(saved: SaveAnswer): string {
	switch (saved) {
		case "saved":
			return `${INDENT}${ink.green("✓")} ${ink.text(`Saved ${RELAY_CONFIG_FILE}. Commit it to share with your team.`)}`;
		case "kept":
			return `${INDENT}${ink.green("✓")} ${ink.text(`${RELAY_CONFIG_FILE} is already here, so it was kept as it is.`)}`;
		case "failed":
			return `${INDENT}${ink.red("✗")} ${ink.text(`${RELAY_CONFIG_FILE} couldn't be written. ${APP_NAME} init tries again.`)}`;
		case "not-now":
			return `${INDENT}${ink.dim(`Nothing saved. ${APP_NAME} init saves these any time.`)}`;
	}
}

/** The question and its keys. */
function questionRows(data: RepoFirstRunData): string[] {
	if (data.question === "save") {
		return [
			`${INDENT}${ink.white(`Save these to ${RELAY_CONFIG_FILE} so your team gets them too?`)}`,
			`${INDENT}${ink.dim("y or enter save · n not now")}`,
		];
	}
	if (data.question === "github") {
		return [
			`${INDENT}${ink.white(`Install the Relay app on ${data.repoName} so @relay works on issues?`)}`,
			`${INDENT}${ink.dim("y yes · n not now")}`,
		];
	}
	return [];
}

/** The screen, drawn under the command line. A row wider than the screen goes on under its own column. */
export function renderRepoFirstRun(data: RepoFirstRunData, width: number): string[] {
	const rows = [...testsRows(data), ...aiRows(data), ...rulesRows(data)];
	const after = [...(data.saved ? [savedRow(data.saved)] : []), ...questionRows(data)];
	return [
		"",
		`${INDENT}${ink.white(data.repoName)}${ink.dim(` · ${data.branch}`)}`,
		"",
		...rows.flatMap((line) => rewrap(line, width, BODY)),
		...(after.length > 0 ? ["", ...after.flatMap((line) => rewrap(line, width, INDENT.length))] : []),
	];
}

export type RepoFirstRunAnswer = "save" | "install-app" | "not-now" | "quit";

/** A key on the screen: what it answers to the question asked, if anything. */
export function repoFirstRunKey(key: string, question: RepoQuestion): RepoFirstRunAnswer | undefined {
	if (key === "\u0003") return "quit";
	if (key === "\u001b" || key === "n" || key === "N") return "not-now";
	if (key === "y" || key === "Y") return question === "save" ? "save" : "install-app";
	// Enter takes the first choice on the save question (a file the person can delete), never on installing an app.
	if ((key === "\r" || key === "\n") && question === "save") return "save";
	return undefined;
}
