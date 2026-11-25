/**
 * `relay why <task>` and the chat's `/why` (T17, match the canvas, 30 Oct 2026): why these agents, why this pick, and
 * what it used, the same rows in the shell and the chat:
 *
 *     Why these agents  router · feature · TypeScript · acme-app · from 14 finished tasks
 *
 *       agent    model          plan           proven    usage per proven    median time    decision
 *       codex    gpt-6.1-sol    ChatGPT Pro    5 of 6    ~11% of 5h          8m             picked  best proven rate
 *       claude   opus-5.5       Claude Max     5 of 8    ~9% of 5h           10m            picked  start rule: hard tasks get a second agent
 *
 *       budget   a task pauses at 25% of a 5-hour window · Relay keeps 20% of each week for you
 *
 *     Why this pick  proven › complete › smallest › least usage
 *
 *       codex    proven ✓ L1          Relay's tests on a clean copy · exit 0 · 14 passed · 0 failed   ← settled here
 *       claude   proof failed ✗ 1 failing   R4, after one repair · anonymous uploads shared one key
 *
 *     What it used
 *
 *       understand     claude 1%      codex     11% of 5h      claude     9% of 5h      total  claude 10% · codex 11%
 *       Relay's checks run on your machine and use no plan usage · both agents ran on their configured models, no fallback
 *       each agent ran as its official CLI, signed in as you · Relay never saw or stored your logins
 *
 *     Every line here comes from the task log and arm-outcomes.jsonl.   /why 231 --json for the raw records · relay log 231
 *
 * Each row is runs of text with a colour role (`WhyRun`), so the chat paints them and the shell prints them plain. The
 * router's numbers come from `WhyEvidence` (`why-evidence.ts`); without it the table keeps its columns, empty.
 */

import { APP_NAME } from "../config.js";
import { OUTCOMES_FILE } from "../core/meta/router/store.js";
import { planTaskRuleWords, weeklyReserveWords, windowShareShortWords } from "../core/plan-usage/words.js";
import type { ArmView, TaskView } from "../core/tasks/view.js";
import { checkedWords } from "../modes/interactive/components/loop-words.js";
import { armResult, PLAN_WORDS, taskRef } from "./task-words.js";
import type { WhyEvidence } from "./why-evidence.js";

/** A colour role, as the canvas draws it: plain text, dim, bright (white), proven green, stopped red. */
export type WhyRole = "text" | "dim" | "white" | "green" | "red";

export interface WhyRun {
	text: string;
	role: WhyRole;
}

export type WhyRow = WhyRun[];

export interface WhyOptions {
	/** In the chat the raw records are `/why 231 --json`; in a shell, `relay why 231 --json`. */
	chat?: boolean;
}

/** The table's columns, as T17 draws them: each at least this wide, or its widest cell and three spaces. */
const AGENT_WIDTH = 9;
const TABLE_WIDTHS = [AGENT_WIDTH, 15, 15, 10, 20, 15] as const;
/** The result column of "Why this pick": at least this wide, then three spaces. */
const RESULT_WIDTH = 18;
/** "What it used": a label and its use, and each agent's name and share. */
const USED_LABEL = 15;
const USED_NAME = 10;
const USED_GAP = "      ";

const run = (text: string, role: WhyRole = "text"): WhyRun => ({ text, role });

/** How a shell or the chat names the task: its pull request's number once it has one, else what `taskRef` gives. */
export function whyRef(view: TaskView): string {
	return view.pullRequest ? String(view.pullRequest.number) : taskRef(view);
}

/** "8m", "10m", "45s", "1h 05m": a median time, to the minute. */
function shortDuration(ms: number): string {
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function planName(arm: ArmView): string {
	return arm.plan?.name ?? (arm.plan ? PLAN_WORDS[arm.plan.provider] : "Relay");
}

/**
 * Why the router started each agent, from its record here: the best proven rate, or the starting rule that gives a
 * hard task a second agent. Empty when the records say neither.
 */
function decisionWhy(view: TaskView, arm: ArmView, index: number, evidence: WhyEvidence | undefined): string {
	const rate = (name: string) => {
		const each = evidence?.arms.find((candidate) => candidate.name === name);
		return each && each.runs > 0 ? each.proven / each.runs : undefined;
	};
	const rates = view.arms.map((each) => rate(each.name)).filter((value): value is number => value !== undefined);
	const mine = rate(arm.name);
	if (
		mine !== undefined &&
		mine === Math.max(...rates) &&
		view.arms.findIndex((each) => rate(each.name) === mine) === index
	) {
		return "best pass rate";
	}
	if (view.profile?.difficulty === "hard" && index > 0) return "start rule: hard tasks get a second agent";
	return "";
}

function agentsTable(view: TaskView, evidence: WhyEvidence | undefined): WhyRow[] {
	if (view.arms.length === 0) return [[run("  No agent has started on it yet.")]];
	const cells = view.arms.map((arm) => {
		const record = evidence?.arms.find((each) => each.name === arm.name);
		return [
			arm.name,
			arm.model,
			planName(arm),
			record ? `${record.proven} of ${record.runs}` : "",
			record?.usagePerProvenPct === undefined
				? ""
				: windowShareShortWords(record.usagePerProvenPct, { about: true }),
			record?.medianMs === undefined ? "" : shortDuration(record.medianMs),
		];
	});
	const head = ["agent", "model", "plan", "passed", "usage per pass", "median time"];
	const widths = TABLE_WIDTHS.map((least, column) =>
		Math.max(least, ...[head, ...cells].map((row) => (row[column] ?? "").length + 3)),
	);
	const line = (row: readonly string[]) => row.map((cell, column) => cell.padEnd(widths[column]!)).join("");
	const rows: WhyRow[] = [[run(`  ${line(head)}decision`, "dim")]];
	view.arms.forEach((arm, index) => {
		const why = decisionWhy(view, arm, index, evidence);
		rows.push([run(`  ${line(cells[index]!)}`), run("picked", "white"), ...(why ? [run(`  ${why}`, "dim")] : [])]);
	});
	return rows;
}

/** "exit 0 · 14 passed · 0 failed" from Relay's own test run on the proven commit. */
function testWords(view: TaskView): string | undefined {
	const check = view.proof?.checks.find((each) => each.kind === "project" && each.passed === true && each.detail);
	const words = (check?.detail ?? "")
		.split(" · ")
		.filter((part) => /^exit \d+$|^\d+ passed$|^\d+ failed$/u.test(part.trim()));
	return words.length > 0 ? words.join(" · ") : undefined;
}

/** One agent's line under "Why this pick": its name, what its run came to, and why. */
function resultRow(view: TaskView, arm: ArmView): WhyRow {
	const name = run(`  ${arm.name.padEnd(AGENT_WIDTH)}`);
	const ended = arm.ended;
	if (ended?.proven === false) {
		const failing = (arm.checks ?? []).filter((check) => check.passed === false).length;
		const result = [run("✗", "red"), run(" checks failed"), ...(failing > 0 ? [run(` ${failing} failing`)] : [])];
		const length = result.reduce((sum, each) => sum + each.text.length, 0);
		return [
			name,
			...result,
			...(ended.why ? [run(" ".repeat(Math.max(RESULT_WIDTH, length) + 3 - length)), run(ended.why, "dim")] : []),
		];
	}
	return [name, run(armResult(view, arm))];
}

function pickRows(view: TaskView): WhyRow[] {
	const proof = view.proof;
	if (view.state === "proven" && proof) {
		// §6: what was checked, never a level.
		const proven = `✓ ${checkedWords(view).join(" · ")}`;
		const tests = testWords(view);
		const passed = proof.checks.filter((check) => check.passed === true).length;
		const how = tests
			? `Relay's tests on a clean copy · ${tests}`
			: `${passed === proof.checks.length ? `all ${passed}` : `${passed} of ${proof.checks.length}`} of Relay's checks passed${proof.commit ? ` on ${proof.commit}` : ""}`;
		const rows: WhyRow[] = [
			[
				run(`  ${(proof.by ?? "it").padEnd(AGENT_WIDTH)}`),
				// §1.1: the glyph carries the colour, never the whole line.
				run("✓", "green"),
				run(proven.slice(1)),
				run(" ".repeat(Math.max(RESULT_WIDTH, proven.length) + 3 - proven.length)),
				run(`${how}   ← settled here`, "dim"),
			],
		];
		for (const arm of view.arms) {
			if (arm.name === proof.by || !arm.ended) continue;
			rows.push(resultRow(view, arm));
		}
		return rows;
	}
	if (view.state === "stopped") {
		const stop = view.stop;
		const rows: WhyRow[] = view.arms.filter((arm) => arm.ended).map((arm) => resultRow(view, arm));
		rows.push([run(`  Nothing passed, so nothing was picked: ${stop?.cause ?? "the task stopped"}.`)]);
		if (stop?.branch) rows.push([run(`  The closest work is kept on ${stop.branch}.`)]);
		if (stop?.next) rows.push([run(`  To try again: ${stop.next}`)]);
		return rows;
	}
	return [[run("  Nothing is picked until an agent's work passes Relay's own checks.")]];
}

function usedRows(view: TaskView, evidence: WhyEvidence | undefined): WhyRow[] {
	// What Understand used: the router's evidence when it has it, else what the task card measured (T06's reading).
	const understand =
		evidence?.understand ??
		(view.understandPct !== undefined
			? { agent: view.understandProvider ?? "claude", usage5hPct: view.understandPct }
			: undefined);
	const arms = view.arms.filter((arm) => arm.usage5hPct !== undefined);
	if (arms.length === 0 && !understand) return [];
	const totals = new Map<string, number>();
	const add = (name: string, pct: number) => totals.set(name, (totals.get(name) ?? 0) + pct);
	let line = "  ";
	if (understand) {
		const pct = understand.usage5hPct < 1 ? "<1" : String(Math.round(understand.usage5hPct));
		line += `${"understand".padEnd(USED_LABEL)}${`${understand.agent} ${pct}%`.padEnd(USED_LABEL)}`;
		add(understand.agent, understand.usage5hPct);
	}
	for (const arm of arms) {
		line += `${arm.name.padEnd(USED_NAME)}${`${arm.usage5hPct}%`.padStart(3)} of 5h${USED_GAP}`;
		add(arm.name, arm.usage5hPct!);
	}
	const total = [...totals].map(([name, pct]) => `${name} ${Math.round(pct)}%`).join(" · ");
	const count = view.arms.length;
	const ranOn =
		count === 2
			? "both agents ran on their configured models, no fallback"
			: count === 1
				? "the agent ran on its configured model, no fallback"
				: `all ${count} agents ran on their configured models, no fallback`;
	const rows: WhyRow[] = [
		[run("What it used", "white")],
		[],
		[run(line), run("total", "dim"), run("  "), run(total, "white")],
		[run(`  Relay's checks run on your machine and use no plan usage · ${ranOn}`, "dim")],
	];
	// Only Claude Code and Codex run as the person's own signed-in CLI; Relay's own agent does not.
	if (view.arms.length > 0 && view.arms.every((arm) => arm.plan !== undefined)) {
		rows.push([
			run("  each agent ran as its official CLI, signed in as you · Relay never saw or stored your logins", "dim"),
		]);
	}
	return rows;
}

/** Every row of `/why`, as runs with colour roles. */
export function whyRows(view: TaskView, evidence?: WhyEvidence, options: WhyOptions = {}): WhyRow[] {
	const ref = whyRef(view);
	const kind = evidence?.kind ?? view.profile?.kind;
	const group = ["router", ...(kind ? [kind] : []), ...(evidence?.language ? [evidence.language] : []), view.repo];
	const from = evidence ? ` · from ${evidence.tasks} finished task${evidence.tasks === 1 ? "" : "s"}` : "";
	const rows: WhyRow[] = [
		[run("Why these agents", "white"), run("  "), run(`${group.join(" · ")}${from}`, "dim")],
		[],
		...agentsTable(view, evidence),
	];
	if (view.arms.some((arm) => arm.plan !== undefined)) {
		rows.push(
			[],
			[
				run(`  ${"budget".padEnd(AGENT_WIDTH)}`, "dim"),
				run(`${planTaskRuleWords()} · Relay ${weeklyReserveWords()}`),
			],
		);
	}
	rows.push(
		[],
		[run("Why this pick", "white"), run("  "), run("tests pass › complete › smallest › least usage", "dim")],
		[],
		...pickRows(view),
	);
	const used = usedRows(view, evidence);
	if (used.length > 0) rows.push([], ...used);
	const why = options.chat ? `/why ${ref}` : `${APP_NAME} why ${ref}`;
	rows.push(
		[],
		[
			run(
				`Every line here comes from the task log and ${OUTCOMES_FILE}.   ${why} --json for the raw records · ${APP_NAME} log ${ref}`,
				"dim",
			),
		],
	);
	return rows;
}

/** A row as plain text, trailing spaces dropped. */
export function whyText(row: WhyRow): string {
	return row
		.map((each) => each.text)
		.join("")
		.replace(/\s+$/u, "");
}

/** `relay why <task>`: the rows as plain lines. */
export function formatWhy(view: TaskView, evidence?: WhyEvidence, options: WhyOptions = {}): string[] {
	return whyRows(view, evidence, options).map(whyText);
}
