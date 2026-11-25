/**
 * Renders a run report in the format of docs/plan.md Feature 3, in its section order (D-44). The run report covers
 * every task in a run; a task's report on its branch, and its pull request body, are the same rendering of one task.
 */

import { createHash } from "node:crypto";
import { BLUEPRINT_PATH } from "../blueprint.js";
import { LOCAL_CHECKS } from "../checks.js";
import { isRunnerWhere, runnerFamily } from "../runners.js";
import type { GateResult } from "../types.js";
import { tryWord } from "../words.js";
import {
	cell,
	describeStopReason,
	endSentence,
	firstLine,
	formatDuration,
	formatInstant,
	formatSpan,
	formatTime,
	formatUsd,
	OUTCOME_LABELS,
	plural,
	shortCommand,
} from "./format.js";
import type { TestRecord } from "./junit.js";
import type { DatedLine, NotGate, ReportData, ReportPlan, ReportTask } from "./model.js";

/** A table or list longer than this collapses to counts, and its rows go in a file beside the report (D-44). */
export const MAX_TABLE_ROWS = 50;

/**
 * What an item in "Needs you" is about. Every task that was not verified, every open pull request, every BLOCKED.md
 * note, every failing test and every exhausted budget has at least one item.
 */
export type NeedsKind = "unverified" | "open_pr" | "needs_input" | "failing_test" | "budget" | "review" | "run";

export interface NeedsItem {
	kind: NeedsKind;
	text: string;
	/** The task the item is about, for an item about one task: Relay's self record names it (D-77). */
	taskId?: string;
}

export interface RenderedReport {
	text: string;
	/** Rows too many for the report: each file's name, beside the report, and its Markdown. */
	overflow: Array<{ name: string; text: string }>;
}

type Collapse = (section: string, body: string[], rows: number, counts: string) => string[];

/** `stem` names the files long tables go in: `<stem>-<section>.md`. */
export function renderReport(data: ReportData, stem: string): RenderedReport {
	const overflow: RenderedReport["overflow"] = [];
	const collapse: Collapse = (section, body, rows, counts) => {
		if (rows <= MAX_TABLE_ROWS) {
			return body;
		}
		const name = `${stem}-${section}.md`;
		overflow.push({ name, text: `${body.join("\n")}\n` });
		return [`${counts} All ${rows} are in \`${name}\`, beside this report.`];
	};
	const lines = [
		`# Run report: ${data.title}`,
		headerLine(data),
		"",
		"## Summary",
		"",
		summarize(data),
		"",
		"## Needs you",
		"",
		...needsLines(data),
		"",
		"## Tasks",
		"",
		...tasksLines(data, collapse),
		"",
		"## Tests",
		"",
		...testsLines(data, collapse),
		"",
		"## Changes",
		"",
		...changesLines(data, collapse),
		"",
		"## Decisions and steering",
		"",
		...steeringLines(data),
		"",
		"## Cost and models",
		"",
		...costLines(data),
		"",
		"## Learning",
		"",
		...learningLines(data),
		"",
		"## Timeline",
		"",
		...timelineLines(data, collapse),
	];
	return { text: `${lines.join("\n")}\n`, overflow };
}

/** Three to six sentences on what was asked, what was delivered, and what was not. */
export function summarize(data: ReportData): string {
	// D-49: the Decider's review, when it wrote one.
	const reviewed = data.branch === undefined ? data.review?.summary : data.tasks[0]?.review?.summary;
	if (reviewed) {
		return reviewed;
	}
	const sentences: string[] = [];
	const only = data.branch === undefined ? undefined : data.tasks[0];
	if (only) {
		const last = only.attempts.at(-1);
		if (only.state === "verified") {
			const onTry = (last?.attempt ?? 1) > 1 ? ` on its ${tryWord(last?.attempt ?? 1)}` : "";
			sentences.push(
				`${only.id} ${only.title} is done: its checks passed in ${cleanPlace([only])}${last?.commit ? ` of ${last.commit.slice(0, 12)}` : ""}${onTry}`,
			);
		} else if (only.state === "parked") {
			sentences.push(
				`${only.id} ${only.title} ${stoppedWord(only)}: ${firstLine(only.parkedReason ?? "no reason recorded")}`,
			);
		} else if (only.state === "removed") {
			sentences.push(`${only.id} ${only.title} was taken off the queue: ${removedReason(only)}`);
		} else {
			sentences.push(`${only.id} ${only.title} has not finished`);
		}
		const tries = countedAttempts(only);
		sentences.push(
			`It used ${plural(turnsOf(only), "turn")} and ${formatUsd(spendOf(only))}${tries > 1 ? ` over ${tries} tries` : ""}`,
		);
		if (only.changes.length > 0) {
			sentences.push(
				`It changed ${plural(only.changes.length, "file")}, ${only.changes.filter((change) => change.major).length} of them major`,
			);
		}
		return sentences.map(endSentence).join(" ");
	}

	const verified = data.tasks.filter((task) => task.state === "verified");
	const parked = data.tasks.filter((task) => task.state === "parked");
	const needsYouCount = parked.filter((task) => task.outcome === "blocked").length;
	const unfinished = data.tasks.filter((task) => task.state === "unfinished");
	const removed = data.tasks.filter((task) => task.state === "removed");
	if (data.tasks.length === 0) {
		sentences.push("The run worked no tasks");
	} else {
		const counts = [
			verified.length > 0 ? `${verified.length} done` : "",
			needsYouCount > 0 ? `${needsYouCount} ${needsYouCount === 1 ? "needs" : "need"} you` : "",
			parked.length - needsYouCount > 0 ? `${parked.length - needsYouCount} stopped` : "",
			unfinished.length > 0 ? `${unfinished.length} not finished` : "",
			removed.length > 0 ? `${removed.length} taken off the queue` : "",
		].filter(Boolean);
		sentences.push(`The run worked ${plural(data.tasks.length, "task")}: ${counts.join(", ")}`);
	}
	if (verified.length > 0) {
		sentences.push(`Done, its checks passing in ${cleanPlace(verified)}: ${names(verified)}`);
	}
	for (const task of parked.slice(0, 2)) {
		sentences.push(
			`${task.id} ${task.title} ${stoppedWord(task)}: ${firstLine(task.parkedReason ?? "no reason recorded")}`,
		);
	}
	if (parked.length > 2) {
		sentences.push(
			`${plural(parked.length - 2, "more task")} stopped or ${parked.length === 3 ? "needs" : "need"} you`,
		);
	}
	if (unfinished.length > 0) {
		sentences.push(`${names(unfinished)} did not finish`);
	}
	if (removed.length > 0) {
		sentences.push(`${names(removed)} ${removed.length === 1 ? "was" : "were"} taken off the queue by a person`);
	}
	if (data.error) {
		sentences.push(`The run stopped on an error: ${firstLine(data.error)}`);
	} else if (data.stopReason) {
		sentences.push(
			`The run ended because ${describeStopReason(data.stopReason, data.providerLimit)}, after ${formatDuration(data.finishedAt - data.startedAt)}`,
		);
	}
	return sentences.map(endSentence).join(" ");
}

/**
 * How "Needs you" starts the item for the error that stopped a run. The error is in no log, only in the written report,
 * so a reader that gathers the items again (the panel's Overview) finds it in the report by this text.
 */
export const RUN_ERROR_NEED = "Look into the error that stopped the run: ";

export function needsYou(data: ReportData): NeedsItem[] {
	const items: NeedsItem[] = [];
	// What the caller says comes before anything else: the next run waits on it (D-71).
	for (const line of data.needsFirst ?? []) {
		items.push({ kind: "run", text: line });
	}
	// First, because it qualifies every "verified" below it (REPO-03).
	for (const entry of data.notGates ?? []) {
		items.push({ kind: "unverified", text: notGateLine(entry, data.base) });
	}
	for (const task of data.tasks) {
		const first = items.length;
		const label = `${task.id} ${task.title}`;
		if (task.state === "verified") {
			if (task.pullRequest) {
				items.push({
					kind: "open_pr",
					text: `Review and merge [${pullRequestLabel(task.pullRequest, data.fullName)}](${task.pullRequest}) for ${label}: its checks passed in ${cleanPlace([task])}`,
				});
			} else if (task.publishError) {
				items.push({
					kind: "open_pr",
					text: `Push \`${task.branch}\` and open its pull request for ${label}: opening it failed (${firstLine(task.publishError)})`,
				});
			} else {
				items.push({
					kind: "open_pr",
					text: `Review and merge \`${task.branch}\` for ${label}: its checks passed in ${cleanPlace([task])}`,
				});
			}
		} else if (task.state === "parked" && task.outcome === "blocked") {
			items.push({
				kind: "needs_input",
				text: `Unblock ${label}, then add it again. ${firstLine(task.parkedReason ?? "The agent's BLOCKED.md note is on its branch.")}`,
			});
		} else if (task.state === "parked") {
			items.push({
				kind: "unverified",
				text: `Decide what to do with ${label}, which stopped: ${firstLine(task.parkedReason ?? "no reason recorded")}`,
			});
		} else if (task.state === "removed") {
			items.push({
				kind: "unverified",
				text: `${label} was taken off the queue (${removedReason(task)}). Its branch \`${task.branch}\` is kept; delete it if the work is not wanted`,
			});
		} else {
			items.push({
				kind: "unverified",
				text: `Finish ${label}: the run ended before it did. Run \`relay queue run\` again to continue it`,
			});
		}
		// REPO-06: a pass is said by its command's line above, which setup.json keeps until the command is a gate.
		const trial = fixTrialLine(task, label);
		if (trial) {
			items.push({ kind: "unverified", text: trial });
		}

		const failing = failingTests(task);
		if (failing.length > 0) {
			const shown = failing.slice(0, 3).map((test) => `${test.suite} › ${test.name}`);
			items.push({
				kind: "failing_test",
				text: `${plural(failing.length, "test")} failed in ${label}: ${shown.join(", ")}${failing.length > shown.length ? ` and ${failing.length - shown.length} more` : ""} (see Tests)`,
			});
		}

		for (const item of task.review?.needsYou ?? []) {
			items.push({ kind: "review", text: `${label}: ${item}` });
		}
		if (
			task.state === "verified" &&
			task.route?.reviewAtDone &&
			!(task.consults ?? []).some((consult) => consult.reason === "claimed_done" && consult.direction)
		) {
			items.push({
				kind: "review",
				text: `${label} is high risk, and the Decider did not check it when it claimed done. Review it closely before merging`,
			});
		}

		// D-50: checks that ran on this machine when a sandbox was wanted.
		const fallback = task.fallbacks?.at(-1);
		if (fallback?.quotaExhausted) {
			items.push({
				kind: "budget",
				text: `Sandbox minutes ran out, so the checks of ${label} ran ${LOCAL_CHECKS}`,
			});
		} else if (fallback) {
			items.push({
				kind: "run",
				text: `The checks of ${label} ran ${LOCAL_CHECKS}: ${firstLine(fallback.reason)}`,
			});
		}

		for (const attempt of task.attempts) {
			if (attempt.budget === "turns") {
				items.push({
					kind: "budget",
					text: `${label} used all ${task.budgets.turns} of its turns in attempt ${attempt.attempt}${task.state === "verified" ? ", and was still verified" : ""}. Give it more with \`--turns\` if it needs them`,
				});
			} else if (attempt.budget === "spend") {
				items.push({
					kind: "budget",
					text: `${label} reached its spend limit${task.budgets.usd === undefined ? "" : ` of ${formatUsd(task.budgets.usd)}`} in attempt ${attempt.attempt}`,
				});
			} else if (attempt.budget === "time") {
				items.push({ kind: "budget", text: `${label} ran out of time in attempt ${attempt.attempt}` });
			}
		}
		for (const item of items.slice(first)) item.taskId = task.id;
	}

	for (const item of data.review?.needsYou ?? []) {
		items.push({ kind: "review", text: item });
	}

	// D-46, D-48, D-49: what the Decider did not do once its budget was used up.
	const unprofiled = data.tasks.filter((task) => task.route?.skipped === "budget");
	const unasked = data.tasks.reduce(
		(total, task) => total + (task.consults ?? []).filter((consult) => consult.skipped === "budget").length,
		0,
	);
	const unreviewed = [...data.tasks.map((task) => task.review), data.review].filter(
		(review) => review?.skipped === "budget",
	).length;
	const missed = [
		unprofiled.length > 0
			? `${names(unprofiled)} ${unprofiled.length === 1 ? "was" : "were"} routed to the strong tier without it`
			: "",
		unasked > 0 ? `${plural(unasked, "consult")} went unasked` : "",
		unreviewed > 0 ? `${plural(unreviewed, "review")} ${unreviewed === 1 ? "was" : "were"} skipped` : "",
	].filter(Boolean);
	if (missed.length > 0) {
		items.push({
			kind: "budget",
			text: `The Decider budget${data.deciderBudgetUsd === undefined ? "" : ` of ${formatUsd(data.deciderBudgetUsd)}`} ran out: ${joinAnd(missed)}. Raise \`--spend-cap\` or \`models.deciderShare\` to give it more`,
		});
	}

	const waiting =
		data.waiting.length > 0
			? `, with ${plural(data.waiting.length, "task")} still waiting: ${names(data.waiting)}`
			: "";
	if (data.stopReason === "spend_cap") {
		items.push({
			kind: "budget",
			text: `The run reached its spend cap${data.spendCapUsd === undefined ? "" : ` of ${formatUsd(data.spendCapUsd)}`}${waiting}`,
		});
	} else if (data.stopReason === "until") {
		items.push({ kind: "budget", text: `The run reached its --until time${waiting}` });
	} else if (data.stopReason === "paused") {
		items.push({
			kind: "run",
			text: `The queue is paused${waiting}. Run \`relay queue resume\`, then \`relay queue run\`, when it should go on`,
		});
	} else if (data.stopReason === "ceiling") {
		items.push({
			kind: "budget",
			text: `A spending ceiling stopped the run${waiting}${data.ceiling ? `: ${firstLine(data.ceiling)}` : ""}. Raise it with \`relay policy\` or \`relay queue policy\`, or wait for the next day or month, then run \`relay queue run\``,
		});
	} else if (data.stopReason === "provider_limit" && data.providerLimit?.what) {
		// Not a usage limit (a Claude plan session open in another Relay process): say what it was, and what to do.
		const limit = data.providerLimit;
		items.push({
			kind: "run",
			text: `The run stopped because ${limit.what}${waiting}. ${limit.nextStep ?? "Run `relay queue run` again once that is resolved"}${limit.message ? `. Relay said: ${firstLine(limit.message)}` : ""}`,
		});
	} else if (data.stopReason === "provider_limit") {
		const limit = data.providerLimit;
		const after = limit?.retryAt === undefined ? "once it lifts" : `after ${formatInstant(limit.retryAt)}`;
		items.push({
			kind: "run",
			text: `The model provider's usage limit stopped the run${waiting}. Run \`relay queue run\` again ${after}, or sign in with an account that has allowance left${limit ? `. The provider said: ${firstLine(limit.message)}` : ""}`,
		});
	} else if (data.waiting.length > 0 && (data.stopReason === "stopped" || data.error)) {
		items.push({ kind: "run", text: `Run \`relay queue run\` again: the run stopped${waiting}` });
	}
	if (data.error) {
		items.push({ kind: "run", text: `${RUN_ERROR_NEED}${firstLine(data.error)}` });
	}
	return items;
}

/** A blueprint command this machine did not use, said as what the person must know and do. */
function notGateLine(entry: NotGate, reportBase: string): string {
	const used = entry.field === "initialize" ? "run before the tasks" : "a gate";
	const base = entry.base ?? reportBase;
	if (entry.kind === "failing_on_base") {
		return `\`${entry.command}\` (${entry.field}) was already failing on ${base} before any task, when setup tried it: ${firstLine(entry.reason)}. No other test, lint or build command passes on this machine, so it was the check of every task: a task is verified only when it passes after its change, and one that leaves it failing is not`;
	}
	if (entry.kind === "deferred") {
		return `\`${entry.command}\` (${entry.field}) was put off by setup's ten-minute guard, so it was not ${used} and the tasks were verified without it. The next \`relay queue run\` tries it first, or try it now from the repository's page in \`relay panel\``;
	}
	// REPO-12: the task chosen to fix it had it as its own gate, so only the others were verified without it.
	const tasks = entry.passedOn ? `tasks other than ${entry.passedOn.task}` : "tasks";
	const said =
		entry.kind === "left_out"
			? `\`${entry.command}\` (${entry.field}) did not pass on ${base} when setup tried it, so it is not ${used} on this machine and the ${tasks} were verified without it: ${firstLine(entry.reason)}`
			: `\`${entry.command}\` is in the blueprint's ${entry.field} but was not ${used} on this machine, because it did not pass on ${base}: ${firstLine(entry.reason)}. The ${tasks} were verified without it. Fix it in ${BLUEPRINT_PATH}, or fix what it needs here, and run \`relay queue run\` again, which tries it first`;
	return [said, ...fixSentences(entry)].join(". ");
}

/**
 * What is being done about a command that is not a gate (REPO-06): the branch it passes on, which makes it a gate once
 * merged, and the task queued to fix it.
 */
function fixSentences(entry: NotGate): string[] {
	const sentences: string[] = [];
	if (entry.passedOn) {
		sentences.push(
			`It passes on \`${entry.passedOn.branch}\`, the branch of ${entry.passedOn.task}, and it becomes a gate once that branch is merged: the first \`relay queue run\` after that tries it before any task`,
		);
	}
	if (entry.fix) {
		sentences.push(
			`${entry.fix.id} ${entry.fix.title} is queued to fix it, and it becomes a gate once that task is verified and its branch merged`,
		);
	}
	return sentences;
}

/** How the command a verified task was chosen to fix went on its branch, when it did not pass there (REPO-06). */
function fixTrialLine(task: ReportTask, label: string): string | undefined {
	const { fix } = task;
	if (!fix || fix.outcome === "passed") {
		return undefined;
	}
	const how = fix.detail ? `: ${firstLine(fix.detail)}` : "";
	return fix.outcome === "not tried"
		? `${label} was chosen to fix \`${fix.command}\`, which could not be tried on \`${fix.branch}\`${how}. It is still not a gate`
		: `${label} was chosen to fix \`${fix.command}\`, which still fails on \`${fix.branch}\`${how}. It is still not a gate, and the task was verified without it`;
}

function headerLine(data: ReportData): string {
	const turns = data.tasks.reduce((total, task) => total + turnsOf(task), 0);
	const spend =
		data.tasks.reduce((total, task) => total + spendOf(task) + deciderSpendOf(task), 0) + (data.review?.costUsd ?? 0);
	const where = data.branch ? `branch ${data.branch}` : `base ${data.base}`;
	return `Run ${data.runId} on ${data.repo} · ${where} · ${formatSpan(data.startedAt, data.finishedAt)} · ${plural(data.tasks.length, "task")} · ${plural(turns, "turn")} · ${formatUsd(spend)}`;
}

function needsLines(data: ReportData): string[] {
	const items = needsYou(data);
	return items.length > 0 ? items.map((item) => `- [ ] ${endSentence(item.text)}`) : ["Nothing."];
}

/** The run a written report names in its header line, which `headerLine` starts `Run <id> on`. */
export function reportRunId(report: string): string | undefined {
	return /^Run (\S+) on /u.exec(report.split("\n", 2)[1] ?? "")?.[1];
}

const NEEDS_HEADING = "\n## Needs you\n";
const NEEDS_KEY_CHARS = 16;
const NEEDS_ITEM = /^- \[[ xX]\] (.*)$/u;

/** A written report cut around its "Needs you" items, which are given as the report writes them. */
export interface WrittenNeeds {
	/** The report up to and including its "Needs you" heading line. */
	before: string;
	/** Each item without its `- [ ] `, as `needsLines` wrote it: a full stop added where it had no end. */
	items: string[];
	/** The report from the heading after "Needs you" on. */
	after: string;
}

/**
 * A written report's "Needs you" items, and the report around them (DASH-08): the inverse of `needsLines`, so the panel
 * can show a report with its checklist in place. Undefined when the report has no such section. "Nothing." is no item.
 */
export function splitNeedsYou(report: string): WrittenNeeds | undefined {
	const heading = report.indexOf(NEEDS_HEADING);
	if (heading < 0) return undefined;
	const start = heading + NEEDS_HEADING.length;
	const next = report.indexOf("\n## ", start);
	const end = next < 0 ? report.length : next;
	const items: string[] = [];
	for (const line of report.slice(start, end).split("\n")) {
		const item = NEEDS_ITEM.exec(line);
		// A line that starts no item is the one before it going on, as an item with a line break is written.
		if (item) items.push(item[1] ?? "");
		else if (items.length > 0) items[items.length - 1] += `\n${line}`;
	}
	return {
		before: report.slice(0, start),
		items: items.map((item) => item.trimEnd()),
		after: next < 0 ? "" : report.slice(next + 1),
	};
}

/**
 * A key for each "Needs you" item, so a person's note on it (`notes.ts`) finds it again: the same whether the item is
 * given as `needsYou` gathers it or as the written report says it, which ends it with a full stop. It is a hash of the
 * words, so the note and the audit log never repeat them; the same words twice in one report get `-2`, `-3`.
 */
export function needsItemKeys(texts: readonly string[]): string[] {
	const seen = new Map<string, number>();
	return texts.map((text) => {
		const hash = createHash("sha256").update(text.trim().replace(/\.$/u, "")).digest("hex").slice(0, NEEDS_KEY_CHARS);
		const count = (seen.get(hash) ?? 0) + 1;
		seen.set(hash, count);
		return count === 1 ? hash : `${hash}-${count}`;
	});
}

/** What `needsItemKeys` gives: sixteen hex digits, and `-<n>` for a repeat. */
export const NEEDS_KEY = /^[0-9a-f]{16}(?:-[1-9]\d{0,3})?$/u;

function tasksLines(data: ReportData, collapse: Collapse): string[] {
	if (data.tasks.length === 0) {
		return ["No task ran."];
	}
	// D-89: what each task's E2B sandboxes cost sits beside its model spend, in runs where any task had one.
	const e2b = data.tasks.some((task) => task.e2b);
	const rows = data.tasks.map((task, index) => [
		String(index + 1),
		`${task.id} ${task.title}`,
		modelLabel(task, data),
		outcomeOf(task),
		String(turnsOf(task)),
		formatUsd(spendOf(task)),
		...(e2b ? [task.e2b ? formatUsd(task.e2b.usd) : "–"] : []),
		task.pullRequest ? `[${pullRequestLabel(task.pullRequest, data.fullName)}](${task.pullRequest})` : "–",
	]);
	const lines = collapse(
		"tasks",
		table(["#", "Task", "Model", "Outcome", "Turns", "Spend", ...(e2b ? ["E2B"] : []), "PR"], rows),
		rows.length,
		`${plural(rows.length, "task")} ran.`,
	);
	const fromWorkflows = workflowLines(data);
	if (fromWorkflows.length > 0) {
		lines.push("", ...fromWorkflows);
	}
	for (const task of data.tasks) {
		const detail = task.state === "parked" ? task.attempts.at(-1)?.detail : undefined;
		if (detail?.includes("\n")) {
			lines.push(
				"",
				`Why ${task.id} ${task.outcome === "blocked" ? "needs you" : "stopped"}:`,
				"",
				"~~~text",
				detail.replaceAll("~~~", "~ ~ ~"),
				"~~~",
			);
		}
	}
	lines.push(...armsLines(data));
	return lines;
}

/** Where a task's table of tries starts (D-98): `withoutAttemptsTable` finds it by this. */
export const ATTEMPTS_HEADING = "### Tries";

/** The heading reports wrote before 25 Nov 2026 (TUI craft spec §6: "try", never "attempt"), still found. */
const OLD_ATTEMPTS_HEADING = "### Attempts at once";

/** Whether a line starts a table of tries, under its heading of today or of before. */
function isAttemptsHeading(line: string): boolean {
	return line === ATTEMPTS_HEADING || line.startsWith(`${ATTEMPTS_HEADING}:`) || line.startsWith(OLD_ATTEMPTS_HEADING);
}

/**
 * D-98, amended 25 Oct 2026: each task the meta-harness worked, its attempts at once on its latest try, one row each:
 * the harness, model, way of working, where it worked, how it ended, its cost (its E2B sandbox's shown), its time,
 * and which was kept. The words are the meta-harness's own, so the pull request's proof says the same.
 */
export function armsLines(data: ReportData): string[] {
	const single = data.tasks.length === 1;
	return data.tasks.flatMap((task) => {
		const arms = task.arms;
		if (!arms) return [];
		const kept = arms.rows.find((row) => row.picked);
		const opening = arms.attempt > 1 ? `On its ${tryWord(arms.attempt)}, ${task.id}` : task.id;
		const how =
			arms.rows.length === 1
				? `${opening} was worked once, in a copy of the repository of its own`
				: arms.inTurn
					? `${opening} had ${arms.rows.length} tries, one after another, each in its own copy of the repository: a later one started only because the one before it failed Relay's own checks`
					: `${opening} had ${arms.rows.length} tries at once, each in its own copy of the repository`;
		return [
			"",
			single ? ATTEMPTS_HEADING : `${ATTEMPTS_HEADING}: ${task.id} ${task.title}`,
			"",
			`${how}${kept ? `, and ${arms.rows.length === 1 ? "its" : `${kept.arm}'s`} change was kept` : ", and none was kept"}.`,
			"",
			// D-98, round 3: what was tried, why none was handed over and where the closest attempt's work is kept.
			...(!kept && arms.kept ? [arms.kept, ""] : []),
			...table(
				["Try", "Agent", "Model", "How it worked", "Where", "Ended", "Cost", "Time"],
				arms.rows.map((row) => [
					`${row.arm}${row.picked ? " (kept)" : ""}`,
					row.words.harness,
					row.words.model,
					row.words.strategy,
					row.words.where,
					row.words.ending,
					row.words.cost,
					row.words.time,
				]),
			),
		];
	});
}

/** Whether a report has a table of tries (D-98). */
export function hasAttemptsTable(report: string): boolean {
	return report.split("\n").some(isAttemptsHeading);
}

/**
 * The report without its tables of attempts at once (D-98): a pull request whose proof (D-99) shows the same rows
 * says them once. Each table runs from its heading to the next heading.
 */
export function withoutAttemptsTable(report: string): string {
	const lines = report.split("\n");
	const kept: string[] = [];
	let skipping = false;
	for (const line of lines) {
		if (isAttemptsHeading(line)) {
			skipping = true;
			// The blank line before the heading goes with it.
			if (kept.at(-1) === "") kept.pop();
			continue;
		}
		if (skipping && /^#{1,3} /u.test(line)) {
			skipping = false;
			kept.push("");
		}
		if (!skipping) kept.push(line);
	}
	return kept.join("\n");
}

/** D-97: which saved workflow's run made which tasks, one line per run. Nothing when no task came from one. */
export function workflowLines(data: ReportData): string[] {
	const runs = new Map<string, { name: string; run: string; ids: string[] }>();
	for (const task of data.tasks) {
		if (!task.workflow) continue;
		const key = `${task.workflow.name}\n${task.workflow.run}`;
		const entry = runs.get(key) ?? { ...task.workflow, ids: [] };
		entry.ids.push(task.id);
		runs.set(key, entry);
	}
	return [...runs.values()].map(
		(entry) => `From the saved workflow \`${entry.name}\`, run ${entry.run}: ${entry.ids.join(", ")}.`,
	);
}

function testsLines(data: ReportData, collapse: Collapse): string[] {
	const single = data.branch !== undefined;
	const rows: string[][] = [];
	const notes: string[] = [];
	const totals = { pass: 0, fail: 0, skipped: 0 };
	for (const task of data.tasks) {
		const numbers = [
			...task.checks.map((check) => check.attempt),
			...task.attempts.filter((attempt) => attempt.gates.length > 0).map((attempt) => attempt.attempt),
		];
		if (numbers.length === 0) {
			continue;
		}
		const last = Math.max(...numbers);
		const prefix = single ? "" : `${task.id}: `;
		const checks = task.checks.filter((check) => check.attempt === last);
		for (const check of checks) {
			for (const test of check.tests) {
				const failed = test.status === "fail" || test.status === "error";
				if (failed) totals.fail++;
				else if (test.status === "skipped") totals.skipped++;
				else totals.pass++;
				rows.push([
					...(single ? [] : [task.id]),
					test.suite,
					test.name,
					test.status,
					formatTestDuration(test.durationMs),
					check.where ?? LOCAL_CHECKS,
					failed ? failureArtifacts(task, check) : "",
				]);
			}
		}
		const gates = task.attempts.find((attempt) => attempt.attempt === last)?.gates ?? [];
		for (const gate of gates) {
			if (!checks.some((check) => check.command === gate.command)) {
				// Lint and build have no tests to list, so only a test gate is asked for JUnit output.
				const hint =
					gate.test === false
						? ""
						: " It has no per-test results: name its JUnit output under `junit` in .relay/blueprint.yaml to list its tests.";
				notes.push(
					`- ${prefix}\`${shortCommand(gate.command)}\` ${describeGate(gate)} in ${formatDuration(gate.durationMs)}, ${gate.where ?? LOCAL_CHECKS}.${hint}`,
				);
			}
		}
		for (const attempt of [...new Set(task.checks.map((check) => check.attempt))].filter((n) => n < last).sort()) {
			const tests = task.checks.filter((check) => check.attempt === attempt).flatMap((check) => check.tests);
			const failed = tests.filter((test) => test.status === "fail" || test.status === "error").length;
			const skipped = tests.filter((test) => test.status === "skipped").length;
			notes.push(
				`- ${prefix}attempt ${attempt}: ${tests.length - failed - skipped} pass, ${failed} fail, ${skipped} skipped.`,
			);
		}
	}
	if (rows.length === 0 && notes.length === 0) {
		return ["No checks ran."];
	}
	const lines: string[] = [];
	if (rows.length > 0) {
		lines.push(
			...collapse(
				"tests",
				table([...(single ? [] : ["Task"]), "Suite", "Test", "Status", "Duration", "Where", "Artifacts"], rows),
				rows.length,
				`${plural(rows.length, "test")} ran.`,
			),
			"",
			`Totals: ${totals.pass} pass, ${totals.fail} fail, 0 flaky, ${totals.skipped} skipped.`,
		);
	}
	if (notes.length > 0) {
		lines.push(...(lines.length > 0 ? [""] : []), ...notes);
	}
	const browser = browserLines(data);
	if (browser.length > 0) {
		lines.push("", ...browser);
	}
	return lines;
}

function changesLines(data: ReportData, collapse: Collapse): string[] {
	const single = data.branch !== undefined;
	const entries = data.tasks.flatMap((task) => task.changes.map((change) => ({ task, change })));
	if (entries.length === 0) {
		return ["No files changed."];
	}
	const line = ({ task, change }: (typeof entries)[number]) =>
		`- \`${change.path}\`: ${change.status}; ${change.reason}${single ? "" : ` (${task.id})`}`;
	const major = entries.filter((entry) => entry.change.major).map(line);
	const byDecider = entries.filter((entry) => entry.change.byDecider).length;
	const minor = entries.filter((entry) => !entry.change.major).map(line);
	const lines = [
		byDecider > 0
			? "### Major (the Decider's classification: behaviour, API, schema, dependencies)"
			: "### Major (behaviour, API, schema, dependencies)",
		"",
		...(major.length > 0
			? collapse("major-changes", major, major.length, `${plural(major.length, "major change")}.`)
			: ["None."]),
		"",
		byDecider > 0 ? "### Minor (refactors, tests, docs, formatting)" : "### Minor (tests, docs)",
		"",
		...(minor.length > 0
			? collapse("minor-changes", minor, minor.length, `${plural(minor.length, "minor change")}.`)
			: ["None."]),
		"",
		byDecider === entries.length
			? "Sorted into major and minor by the Decider, with its reason for each file."
			: byDecider > 0
				? "Sorted into major and minor by the Decider where it reviewed the task, and by file type elsewhere."
				: "Sorted into major and minor by file type.",
	];
	const commits = data.tasks.filter((task) => task.commits.length > 0);
	if (commits.length > 0) {
		lines.push(
			"",
			"Commits:",
			"",
			...commits.map(
				(task) =>
					`- ${single ? "" : `${task.id} on `}\`${task.branch}\`: ${task.commits.map((commit) => `\`${commit.sha}\` ${commit.subject}`).join("; ")}`,
			),
		);
	}
	return lines;
}

function steeringLines(data: ReportData): string[] {
	const single = data.branch !== undefined;
	const entries: { task?: ReportTask; line: DatedLine }[] = [
		...(data.steering ?? []).map((line) => ({ line })),
		...data.tasks.flatMap((task) => task.steering.map((line) => ({ task, line }))),
	].sort((left, right) => left.line.at - right.line.at);
	const client = clientLines(data);
	if (entries.length === 0) {
		return [...client, ...(client.length > 0 ? [] : ["No consults or steering in this run."])];
	}
	return [
		...client,
		...entries.map(
			({ task, line }) =>
				`- ${formatTime(line.at)}${single || !task ? "" : `, ${task.id}`}: ${endSentence(line.text)}`,
		),
	];
}

/**
 * What Relay knows about the person that shaped the run (D-96): what its sessions were given, and what each plan's
 * Decider said it followed. Only in the run report, which stays on this machine: a task's report and its pull request
 * never carry it.
 */
export function clientLines(data: ReportData): string[] {
	if (data.branch !== undefined) return [];
	const lines: string[] = [];
	if (data.client && data.client.length > 0) {
		lines.push(`- What Relay knows about you went into this run: ${endSentence(data.client.join("; "))}`);
	}
	for (const plan of plansOf(data)) {
		if (plan.followed && plan.followed.length > 0) {
			lines.push(
				`- The plan for ${plan.taskIds.join(", ")} followed what you prefer: ${endSentence(plan.followed.join("; "))}`,
			);
		}
	}
	return lines;
}

/** Spend by model and role (D-46): the workers by tier, then the Decider's routing calls and any planning before the run. */
function costLines(data: ReportData): string[] {
	const rows = new Map<string, { model: string; role: string; turns?: number; spend: number }>();
	const add = (model: string, role: string, turns: number | undefined, spend: number) => {
		const key = `${model}\n${role}`;
		const row = rows.get(key) ?? { model, role, spend: 0 };
		if (turns !== undefined) {
			row.turns = (row.turns ?? 0) + turns;
		}
		row.spend += spend;
		rows.set(key, row);
	};
	for (const task of data.tasks) {
		add(
			task.model ?? data.model ?? "–",
			task.tier ? `worker, ${task.tier} tier` : "every turn",
			turnsOf(task),
			spendOf(task),
		);
	}
	for (const task of data.tasks) {
		const decider = task.route?.decider ?? "the Decider";
		if (task.route && task.route.costUsd > 0) {
			add(task.route.decider, "Decider, routing", undefined, task.route.costUsd);
		}
		for (const consult of task.consults ?? []) {
			if (consult.costUsd > 0) {
				add(consult.decider ?? decider, "Decider, consults", undefined, consult.costUsd);
			}
		}
		if (task.review && task.review.costUsd > 0) {
			add(task.review.decider ?? decider, "Decider, reviews", undefined, task.review.costUsd);
		}
	}
	if (data.review && data.review.costUsd > 0) {
		add(data.review.decider ?? "the Decider", "Decider, reviews", undefined, data.review.costUsd);
	}
	const plans = plansOf(data);
	for (const plan of plans) {
		add(plan.decider, "Decider, planning before this run", undefined, plan.costUsd);
	}
	const workerSpend = data.tasks.reduce((total, task) => total + spendOf(task), 0);
	const deciderSpend =
		data.tasks.reduce((total, task) => total + deciderSpendOf(task), 0) + (data.review?.costUsd ?? 0);
	const lines = [
		...table(
			["Model", "Role", "Turns", "Spend"],
			[...rows.values()].map((row) => [
				row.model,
				row.role,
				row.turns === undefined ? "–" : String(row.turns),
				formatUsd(row.spend),
			]),
		),
		"",
	];
	if (plans.length === 0 && deciderSpend === 0 && !data.tasks.some((task) => task.tier)) {
		lines.push("One model did every turn, so there is no comparison with an all-frontier run yet.");
	} else {
		const planning = plans.reduce((total, plan) => total + plan.costUsd, 0);
		lines.push(
			`The Decider was ${percentOf(deciderSpend, workerSpend + deciderSpend)} of this run's spend${plans.length > 0 ? `, and planning before the run cost ${formatUsd(planning)} more` : ""}. There is no comparison with an all-frontier run yet.`,
		);
	}
	const minutes = data.tasks.reduce(
		(total, task) => total + (task.sandboxes ?? []).reduce((sum, sandbox) => sum + sandbox.minutes, 0),
		0,
	);
	lines.push(`Sandbox minutes: ${formatMinutes(minutes)}. Where checks ran: ${wheresOf(data).join("; ")}.`);
	const e2b = data.tasks.reduce(
		(total, task) => ({
			seconds: total.seconds + (task.e2b?.seconds ?? 0),
			usd: total.usd + (task.e2b?.usd ?? 0),
		}),
		{ seconds: 0, usd: 0 },
	);
	if (e2b.seconds > 0 || e2b.usd > 0) {
		// D-98's amendment: an attempt worked at once with others counts its sandbox in its spend.
		const inSpend = data.tasks.reduce((total, task) => total + (task.e2b?.inSpendUsd ?? 0), 0);
		lines.push(
			`E2B: the tasks' sandboxes and their checks ran ${formatMinutes(Math.ceil(e2b.seconds / 60))} min in your E2B account, about ${formatUsd(e2b.usd)} at E2B's published prices, ${inSpend > 0 ? `of which ${formatUsd(inSpend)}, for tries run at the same time, is in the spend above and the rest beside it` : "beside the model spend above"}.`,
		);
	}
	lines.push(...releaseLines(data));
	lines.push(...adaptationLines(data));
	lines.push(...newModelLines(data));
	return lines;
}

/** How the adapter fitted each task (D-92): one line a task, each choice with its reason. */
export function adaptationLines(data: ReportData): string[] {
	const single = data.branch !== undefined;
	return data.tasks.flatMap((task) =>
		task.adaptation && task.adaptation.length > 0
			? [`Adapter${single ? "" : ` for ${task.id}`}: ${endSentence(task.adaptation.join("; "))}`]
			: [],
	);
}

/** Models the catalogue added that routing waits to use until they pass the exam (D-93). */
export function newModelLines(data: ReportData): string[] {
	return (data.newModels ?? []).map((name) => `New model: ${name}. Relay will use it after it passes the exam.`);
}

/** The release each task was pinned to (D-88): one line, or one per release when the run's tasks had several. */
export function releaseLines(data: ReportData): string[] {
	const groups = new Map<string, string[]>();
	for (const task of data.tasks) {
		const release = task.release;
		if (!release) {
			continue;
		}
		const arch = release.arch
			? `, architecture version ${release.arch.version} (sha256 ${release.arch.hash.slice(0, 12)})`
			: "";
		const words = `Relay ${release.version}, build ${release.build}${arch}, ${plural(release.lessons, "lesson")} (sha256 ${release.lessonsHash.replace(/^sha256:/u, "").slice(0, 12)})`;
		groups.set(words, [...(groups.get(words) ?? []), task.id]);
	}
	const single = groups.size === 1 && data.tasks.every((task) => task.release);
	return [...groups.entries()].map(([words, ids]) =>
		single ? `Release: ${words}.` : `Release: ${words}, for ${ids.join(", ")}.`,
	);
}

function learningLines(data: ReportData): string[] {
	const single = data.branch !== undefined;
	const entries = data.tasks
		.flatMap((task) => task.learning.map((entry) => ({ task, entry })))
		.sort((left, right) => left.entry.at - right.entry.at);
	if (entries.length === 0) {
		return ["Refine wrote nothing during this run."];
	}
	return entries.map(({ task, entry }) => {
		const wrote = entry.edits.map((edit) => `${edit.action} ${edit.kind} "${edit.title}"`).join(", ");
		return `- ${formatTime(entry.at)}${single ? "" : `, ${task.id}`}: ${endSentence(entry.summary)} Expected: ${endSentence(entry.expected || "not stated")}${wrote ? ` Wrote ${wrote}.` : ""}`;
	});
}

function timelineLines(data: ReportData, collapse: Collapse): string[] {
	if (data.timeline.length === 0) {
		return ["Nothing was recorded."];
	}
	const lines = data.timeline.map((entry) => `- ${formatTime(entry.at)} ${entry.text}`);
	return collapse("timeline", lines, lines.length, `${plural(lines.length, "event")}.`);
}

function table(header: readonly string[], rows: readonly string[][]): string[] {
	return [
		`| ${header.join(" | ")} |`,
		`| ${header.map(() => "---").join(" | ")} |`,
		...rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
	];
}

function outcomeOf(task: ReportTask): string {
	if (task.state === "verified") {
		const last = task.attempts.at(-1);
		const freshStarts = task.steering.filter((line) => line.text.startsWith("a fresh session")).length;
		const consulted = (task.consults ?? []).filter((consult) => consult.direction).length;
		return `done${last && last.attempt > 1 ? ` on its ${tryWord(last.attempt)}` : ""}, checks green${consulted > 0 ? `, ${plural(consulted, "consult")}` : ""}${freshStarts > 0 ? `, ${plural(freshStarts, "fresh start")}` : ""}`;
	}
	if (task.state === "parked") {
		return `${task.outcome === "blocked" ? "needs you" : "stopped"}: ${task.outcome ? OUTCOME_LABELS[task.outcome] : "no reason recorded"}`;
	}
	if (task.state === "removed") {
		return `removed: ${removedReason(task)}`;
	}
	return "not finished";
}

function removedReason(task: ReportTask): string {
	return firstLine(task.removedReason ?? "by a person");
}

function failingTests(task: ReportTask): TestRecord[] {
	const last = Math.max(0, ...task.checks.map((check) => check.attempt));
	return task.checks
		.filter((check) => check.attempt === last)
		.flatMap((check) => check.tests)
		.filter((test) => test.status === "fail" || test.status === "error");
}

function turnsOf(task: ReportTask): number {
	return task.attempts.reduce((total, attempt) => total + (attempt.turns ?? 0), 0);
}

/** `openai-codex/gpt-5.6-sol (fast)` for a routed task, else the run's model. */
function modelLabel(task: ReportTask, data: ReportData): string {
	if (!task.model) {
		return data.model ?? "–";
	}
	return task.tier ? `${task.model} (${task.tier})` : task.model;
}

/** What the Decider cost for the task in this run: routing it, its consults, and its review. */
function deciderSpendOf(task: ReportTask): number {
	return (
		(task.route?.costUsd ?? 0) +
		(task.consults ?? []).reduce((total, consult) => total + consult.costUsd, 0) +
		(task.review?.costUsd ?? 0)
	);
}

/** `a`, `a and b`, `a, b and c`. */
function joinAnd(items: readonly string[]): string {
	return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function plansOf(data: ReportData): ReportPlan[] {
	const plans = new Map<string, ReportPlan>();
	for (const task of data.tasks) {
		if (task.plan) {
			plans.set(task.plan.id, task.plan);
		}
	}
	return [...plans.values()];
}

/** `7%`, or `0.4%` for a share under one percent that is not zero. */
function percentOf(part: number, total: number): string {
	const percent = total > 0 ? (part / total) * 100 : 0;
	return percent > 0 && percent < 1 ? `${percent.toFixed(1)}%` : `${Math.round(percent)}%`;
}

function spendOf(task: ReportTask): number {
	return task.attempts.reduce((total, attempt) => total + (attempt.costUsd ?? 0), 0);
}

/**
 * A task the run set aside, in the words the TUI uses (TUI craft spec §6, 25 Nov 2026): "needs you" when its agent asked
 * for something only a person can give (BLOCKED.md), else "stopped". Never "parked".
 */
function stoppedWord(task: ReportTask): string {
	return task.outcome === "blocked" ? "needs you" : "stopped";
}

function countedAttempts(task: ReportTask): number {
	return new Set(
		task.attempts.filter((attempt) => attempt.outcome !== "interrupted").map((attempt) => attempt.attempt),
	).size;
}

function names(tasks: ReadonlyArray<{ id: string; title: string }>): string {
	const shown = tasks.slice(0, 3).map((task) => `${task.id} ${task.title}`);
	return `${shown.join(", ")}${tasks.length > shown.length ? ` and ${tasks.length - shown.length} more` : ""}`;
}

/** `#12` for a pull request in the same repository, otherwise `owner/name#12`. */
function pullRequestLabel(url: string, fullName: string | undefined): string {
	const match = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/u);
	if (!match) {
		return "pull request";
	}
	return match[1] === fullName ? `#${match[2]}` : `${match[1]}#${match[2]}`;
}

function describeGate(gate: GateResult): string {
	if (gate.timedOut) return "timed out";
	if (gate.noTests) return "ran no tests";
	return gate.exitCode === 0 ? "passed" : `exited ${gate.exitCode ?? "without a code"}`;
}

/** The browser results a task's last attempt kept (D-51): traces, screenshots and videos, by digest. */
function browserLines(data: ReportData): string[] {
	const single = data.branch !== undefined;
	const lines: string[] = [];
	for (const task of data.tasks) {
		const artifacts = task.artifacts ?? [];
		const last = Math.max(0, ...artifacts.map((artifact) => artifact.attempt));
		for (const artifact of artifacts.filter((candidate) => candidate.attempt === last)) {
			lines.push(
				`- ${single ? "" : `${task.id}: `}${artifact.kind} \`${artifact.digest.slice(0, 12)}\`, \`${artifact.path}\` from \`${shortCommand(artifact.command)}\` (${formatBytes(artifact.bytes)}; ${artifact.artifact} in the run's folder)`,
			);
		}
	}
	return lines.length > 0 ? ["Browser results, kept by digest:", "", ...lines] : [];
}

/** `junit 1a2b3c4d5e6f; trace 7a8b..., screenshot ...` for a failed test's row. */
function failureArtifacts(task: ReportTask, check: ReportTask["checks"][number]): string {
	const browser = (task.artifacts ?? [])
		.filter((artifact) => artifact.attempt === check.attempt && artifact.command === check.command)
		.map((artifact) => `${artifact.kind} ${artifact.digest.slice(0, 12)}`);
	return [`junit ${check.digest.slice(0, 12)}`, ...(browser.length > 0 ? [browser.join(", ")] : [])].join("; ");
}

/**
 * Where verified tasks' last checks ran, in a sentence's words (D-50): a clean checkout, a fresh sandbox, or the
 * person's own runner by name (D-69), each place once.
 */
function cleanPlace(tasks: readonly ReportTask[]): string {
	const places = new Set<string>();
	for (const task of tasks) {
		const gates = task.attempts.at(-1)?.gates ?? [];
		const where = gates.find((gate) => gate.where !== undefined && gate.where !== LOCAL_CHECKS)?.where;
		// Several tasks name a workflow once, not each task's run (D-70).
		places.add(where === undefined ? "a clean checkout" : checkPlace(tasks.length > 1 ? runnerFamily(where) : where));
	}
	const ordered = [...places].sort((left, right) => placeRank(left) - placeRank(right));
	if (ordered.length <= 1) {
		return ordered[0] ?? "a clean checkout";
	}
	return `${ordered.slice(0, -1).join(", ")} or ${ordered.at(-1)}`;
}

/** A check's `where` in a sentence's words. */
function checkPlace(where: string): string {
	if (where === LOCAL_CHECKS) return "a clean checkout";
	if (!isRunnerWhere(where)) return "a fresh sandbox";
	if (where.startsWith("on GitHub Actions (")) return `a run ${where}`;
	return where.startsWith("on ") ? `a clean copy ${where}` : `a clean checkout run ${where}`;
}

function placeRank(place: string): number {
	return place === "a clean checkout" ? 0 : place === "a fresh sandbox" ? 1 : 2;
}

/**
 * Where the tasks' last checks ran (D-50): each place once. A report on several tasks counts the sandboxes rather than
 * naming each one.
 */
function wheresOf(data: ReportData): string[] {
	const counts = new Map<string, number>();
	for (const task of data.tasks) {
		const wheres = new Set<string>();
		for (const gate of task.attempts.at(-1)?.gates ?? []) {
			wheres.add(gate.where ?? LOCAL_CHECKS);
		}
		const last = Math.max(0, ...task.checks.map((check) => check.attempt));
		for (const check of task.checks.filter((candidate) => candidate.attempt === last)) {
			wheres.add(check.where ?? LOCAL_CHECKS);
		}
		for (const where of wheres) {
			// A runner keeps its name (D-69): each task's sandbox has its own, a runner the same one for every task, and a
			// workflow is named without each task's run (D-70).
			const key =
				data.tasks.length <= 1 || where === LOCAL_CHECKS
					? where
					: isRunnerWhere(where)
						? runnerFamily(where)
						: "Relay sandboxes";
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
	}
	if (counts.size === 0) {
		return [LOCAL_CHECKS];
	}
	if (data.tasks.length <= 1 || (counts.size === 1 && counts.has(LOCAL_CHECKS))) {
		return [...counts.keys()];
	}
	return [...counts].map(([where, count]) => `${where} for ${plural(count, "task")}`);
}

function formatMinutes(minutes: number): string {
	return Number.isInteger(minutes) ? String(minutes) : minutes.toFixed(1);
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTestDuration(ms: number): string {
	return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}
