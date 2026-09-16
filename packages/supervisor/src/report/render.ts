/**
 * Renders a run report in the format of docs/plan.md Feature 3, in its section order (D-44). The run report covers
 * every task in a run; a task's report on its branch, and its pull request body, are the same rendering of one task.
 */

import type { GateResult } from "../types.js";
import {
	cell,
	describeStopReason,
	endSentence,
	firstLine,
	formatDuration,
	formatSpan,
	formatTime,
	formatUsd,
	OUTCOME_LABELS,
	plural,
	shortCommand,
} from "./format.js";
import type { TestRecord } from "./junit.js";
import type { ReportData, ReportPlan, ReportTask } from "./model.js";

/** A table or list longer than this collapses to counts, and its rows go in a file beside the report (D-44). */
export const MAX_TABLE_ROWS = 50;

/** Where checks ran, until sandboxes run them (Step 4c). */
const WHERE_CHECKS_RAN = "local, not sandboxed";

/**
 * What an item in "Needs you" is about. Every task that was not verified, every open pull request, every BLOCKED.md
 * note, every failing test and every exhausted budget has at least one item.
 */
export type NeedsKind = "unverified" | "open_pr" | "needs_input" | "failing_test" | "budget" | "review" | "run";

export interface NeedsItem {
	kind: NeedsKind;
	text: string;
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
			sentences.push(
				`${only.id} ${only.title} was verified in a clean checkout${last?.commit ? ` of ${last.commit.slice(0, 12)}` : ""} on attempt ${last?.attempt ?? 1}`,
			);
		} else if (only.state === "parked") {
			sentences.push(`${only.id} ${only.title} was parked: ${firstLine(only.parkedReason ?? "no reason recorded")}`);
		} else {
			sentences.push(`${only.id} ${only.title} has not finished`);
		}
		sentences.push(
			`It used ${plural(turnsOf(only), "turn")} and ${formatUsd(spendOf(only))} over ${plural(countedAttempts(only), "attempt")}`,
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
	const unfinished = data.tasks.filter((task) => task.state === "unfinished");
	if (data.tasks.length === 0) {
		sentences.push("The run worked no tasks");
	} else {
		const counts = [
			verified.length > 0 ? `${verified.length} verified` : "",
			parked.length > 0 ? `${parked.length} parked` : "",
			unfinished.length > 0 ? `${unfinished.length} not finished` : "",
		].filter(Boolean);
		sentences.push(`The run worked ${plural(data.tasks.length, "task")}: ${counts.join(", ")}`);
	}
	if (verified.length > 0) {
		sentences.push(`Verified in a clean checkout: ${names(verified)}`);
	}
	for (const task of parked.slice(0, 2)) {
		sentences.push(`${task.id} ${task.title} was parked: ${firstLine(task.parkedReason ?? "no reason recorded")}`);
	}
	if (parked.length > 2) {
		sentences.push(`${plural(parked.length - 2, "more task")} ${parked.length === 3 ? "was" : "were"} parked`);
	}
	if (unfinished.length > 0) {
		sentences.push(`${names(unfinished)} did not finish`);
	}
	if (data.error) {
		sentences.push(`The run stopped on an error: ${firstLine(data.error)}`);
	} else if (data.stopReason) {
		sentences.push(
			`The run ended because ${describeStopReason(data.stopReason)}, after ${formatDuration(data.finishedAt - data.startedAt)}`,
		);
	}
	return sentences.map(endSentence).join(" ");
}

export function needsYou(data: ReportData): NeedsItem[] {
	const items: NeedsItem[] = [];
	for (const task of data.tasks) {
		const label = `${task.id} ${task.title}`;
		if (task.state === "verified") {
			if (task.pullRequest) {
				items.push({
					kind: "open_pr",
					text: `Review and merge [${pullRequestLabel(task.pullRequest, data.fullName)}](${task.pullRequest}) for ${label}: its checks passed in a clean checkout`,
				});
			} else if (task.publishError) {
				items.push({
					kind: "open_pr",
					text: `Push \`${task.branch}\` and open its pull request for ${label}: opening it failed (${firstLine(task.publishError)})`,
				});
			} else {
				items.push({
					kind: "open_pr",
					text: `Review and merge \`${task.branch}\` for ${label}: its checks passed in a clean checkout`,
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
				text: `Decide what to do with ${label}, which was parked: ${firstLine(task.parkedReason ?? "no reason recorded")}`,
			});
		} else {
			items.push({
				kind: "unverified",
				text: `Finish ${label}: the run ended before it did. Run \`relay queue run\` again to continue it`,
			});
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
	} else if (data.waiting.length > 0 && (data.stopReason === "stopped" || data.error)) {
		items.push({ kind: "run", text: `Run \`relay queue run\` again: the run stopped${waiting}` });
	}
	if (data.error) {
		items.push({ kind: "run", text: `Look into the error that stopped the run: ${firstLine(data.error)}` });
	}
	return items;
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

function tasksLines(data: ReportData, collapse: Collapse): string[] {
	if (data.tasks.length === 0) {
		return ["No task ran."];
	}
	const rows = data.tasks.map((task, index) => [
		String(index + 1),
		`${task.id} ${task.title}`,
		modelLabel(task, data),
		outcomeOf(task),
		String(turnsOf(task)),
		formatUsd(spendOf(task)),
		task.pullRequest ? `[${pullRequestLabel(task.pullRequest, data.fullName)}](${task.pullRequest})` : "–",
	]);
	const lines = collapse(
		"tasks",
		table(["#", "Task", "Model", "Outcome", "Turns", "Spend", "PR"], rows),
		rows.length,
		`${plural(rows.length, "task")} ran.`,
	);
	for (const task of data.tasks) {
		const detail = task.state === "parked" ? task.attempts.at(-1)?.detail : undefined;
		if (detail?.includes("\n")) {
			lines.push("", `Why ${task.id} was parked:`, "", "~~~text", detail.replaceAll("~~~", "~ ~ ~"), "~~~");
		}
	}
	return lines;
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
					WHERE_CHECKS_RAN,
					failed ? `junit ${check.digest.slice(0, 12)}` : "",
				]);
			}
		}
		const gates = task.attempts.find((attempt) => attempt.attempt === last)?.gates ?? [];
		for (const gate of gates) {
			if (!checks.some((check) => check.command === gate.command)) {
				notes.push(
					`- ${prefix}\`${shortCommand(gate.command)}\` ${describeGate(gate)} in ${formatDuration(gate.durationMs)}, ${WHERE_CHECKS_RAN}. It has no per-test results: name its JUnit output under \`junit\` in .relay/blueprint.yaml to list its tests.`,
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
	const entries = data.tasks
		.flatMap((task) => task.steering.map((line) => ({ task, line })))
		.sort((left, right) => left.line.at - right.line.at);
	if (entries.length === 0) {
		return ["No consults or steering in this run."];
	}
	return entries.map(
		({ task, line }) => `- ${formatTime(line.at)}${single ? "" : `, ${task.id}`}: ${endSentence(line.text)}`,
	);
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
	lines.push(`Sandbox minutes: 0. Where checks ran: ${WHERE_CHECKS_RAN}.`);
	return lines;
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
		return `done${last && last.attempt > 1 ? ` on attempt ${last.attempt}` : ""}, checks green${consulted > 0 ? `, ${plural(consulted, "consult")}` : ""}${freshStarts > 0 ? `, ${plural(freshStarts, "fresh start")}` : ""}`;
	}
	if (task.state === "parked") {
		return `parked: ${task.outcome ? OUTCOME_LABELS[task.outcome] : "no reason recorded"}`;
	}
	return "not finished";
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
	return gate.exitCode === 0 ? "passed" : `exited ${gate.exitCode ?? "without a code"}`;
}

function formatTestDuration(ms: number): string {
	return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}
