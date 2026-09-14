import type { StopReason, SupervisorSummary } from "./supervisor.js";
import type { GateResult, Task } from "./types.js";

/** Where a task's report is committed on its branch (D-14). */
export const TASK_REPORTS_DIR = ".relay/reports";

export interface TaskReportContext {
	/** The branch the task started from. */
	base: string;
	/** Files the task changed, relative to the repository root. */
	changedFiles: readonly string[];
	/** The supervisor's gate runs on the last verified or failed commit. */
	gates: readonly GateResult[];
	/** `owner/name`, so an issue in the same repository is written as `#n`. */
	fullName?: string;
}

export interface RunReportInput {
	runId: string;
	/** How the repository is named in the report, for example `acme/app`. */
	repo: string;
	baseBranch: string;
	model?: string;
	startedAt: number;
	finishedAt: number;
	summary?: SupervisorSummary;
	/** Why the run stopped early, when an error stopped it. */
	error?: string;
	/** Every task in the queue. The report sorts out which ones this run finished. */
	tasks: readonly Task[];
	eventsFile?: string;
}

/** `.relay/reports/<YYYY-MM-DD>-<slug>.md`, dated in UTC. */
export function taskReportPath(task: Pick<Task, "slug">, date: Date): string {
	return `${TASK_REPORTS_DIR}/${date.toISOString().slice(0, 10)}-${task.slug}.md`;
}

/** `<YYYY-MM-DD>-run-<run-id>.md`, dated in UTC. */
export function runReportFileName(runId: string, date: Date): string {
	return `${date.toISOString().slice(0, 10)}-run-${runId}.md`;
}

/**
 * What happened to one task, as committed on its branch and used as its pull request body (D-14, D-35). It holds no
 * machine paths: it lands in the repository.
 */
export function renderTaskReport(task: Task, context: TaskReportContext): string {
	const attempts = task.history.filter((entry) => entry.outcome !== "interrupted");
	// An interrupted run's turns and spend belong to the task too: a resumed attempt's record holds only its own part (D-42).
	const turns = task.history.reduce((total, entry) => total + (entry.turns ?? 0), 0);
	const spend = task.history.reduce((total, entry) => total + (entry.costUsd ?? 0), 0);
	const time = attempts.reduce((total, entry) => total + Math.max(0, entry.finishedAt - entry.startedAt), 0);
	const last = attempts.at(-1);

	const rows: Array<[string, string]> = [
		["Task", task.id],
		["Status", task.status === "parked" ? `parked: ${task.parkedReason ?? "no reason recorded"}` : task.status],
		["Source", describeSource(task, context.fullName)],
		["Branch", `\`${task.branch}\` from \`${context.base}\``],
	];
	if (task.status === "verified" && task.commit) {
		rows.push(["Verified commit", `\`${task.commit.slice(0, 12)}\``]);
	}
	rows.push(
		["Attempts", `${attempts.length} of ${task.maxAttempts}`],
		["Turns", String(turns)],
		["Model spend", formatUsd(spend)],
		["Time", formatDuration(time)],
	);

	const lines = [
		`# ${task.title}`,
		"",
		"| | |",
		"| --- | --- |",
		...rows.map(([label, value]) => `| ${label} | ${cell(value)} |`),
		"",
		"## Brief",
		"",
		task.brief,
		"",
		"## Verification",
		"",
	];
	if (context.gates.length > 0) {
		const where = last?.commit ? `commit ${last.commit.slice(0, 12)}` : "the final commit";
		lines.push(
			`The supervisor ran each command in a clean checkout of ${where}:`,
			"",
			"| Command | Result | Time |",
			"| --- | --- | --- |",
			...context.gates.map(
				(gate) => `| \`${cell(gate.command)}\` | ${describeGate(gate)} | ${formatDuration(gate.durationMs)} |`,
			),
		);
	} else {
		lines.push(`No gate ran on the last attempt. ${firstLine(task.lastFailure ?? "")}`.trim());
	}
	if (task.status === "parked" && task.lastFailure) {
		lines.push("", "## Why it was parked", "", "~~~text", task.lastFailure.replaceAll("~~~", "~ ~ ~"), "~~~");
	}
	lines.push(
		"",
		"## Attempts",
		"",
		"| # | Result | Turns | Spend | Time |",
		"| --- | --- | --- | --- | --- |",
		...attempts.map(
			(entry) =>
				`| ${entry.attempt} | ${entry.outcome.replaceAll("_", " ")} | ${entry.turns ?? "-"} | ${entry.costUsd === undefined ? "-" : formatUsd(entry.costUsd)} | ${formatDuration(entry.finishedAt - entry.startedAt)} |`,
		),
		"",
		"## Changed files",
		"",
		...(context.changedFiles.length > 0 ? context.changedFiles.map((file) => `- \`${file}\``) : ["None."]),
	);
	return `${lines.join("\n")}\n`;
}

/** The morning report for one run: totals, what each finished task came to, and what is still waiting (D-14). */
export function renderRunReport(input: RunReportInput): string {
	const finished = input.tasks.filter(
		(task) => task.updatedAt >= input.startedAt && (task.status === "verified" || task.status === "parked"),
	);
	const waiting = input.tasks.filter((task) => task.status === "queued" || task.status === "running");
	const summary = input.summary;
	const how = input.error
		? `stopped by an error: ${firstLine(input.error)}`
		: summary
			? describeStopReason(summary.stopReason)
			: "did not finish";

	const lines = [
		`# Queue run ${input.runId}`,
		"",
		`${input.repo}  ·  base \`${input.baseBranch}\`${input.model ? `  ·  model \`${input.model}\`` : ""}`,
		"",
		`Started ${new Date(input.startedAt).toISOString()}, finished ${new Date(input.finishedAt).toISOString()} (${formatDuration(input.finishedAt - input.startedAt)}): ${how}.`,
		"",
	];
	if (summary) {
		lines.push(
			"| Verified | Parked | Retried | Interrupted | Model spend |",
			"| --- | --- | --- | --- | --- |",
			`| ${summary.verified} | ${summary.parked} | ${summary.retried} | ${summary.interrupted} | ${formatUsd(summary.costUsd)} |`,
			"",
		);
	}
	if (input.error) {
		lines.push("## Error", "", "~~~text", input.error.replaceAll("~~~", "~ ~ ~"), "~~~", "");
	}
	lines.push("## Tasks this run finished", "");
	if (finished.length === 0) {
		lines.push("None.", "");
	} else {
		lines.push(
			"| Task | Status | Attempts | Result |",
			"| --- | --- | --- | --- |",
			...finished.map(
				(task) =>
					`| ${task.id} ${cell(task.title)} | ${task.status} | ${task.attempts}/${task.maxAttempts} | ${cell(describeOutcome(task))} |`,
			),
			"",
		);
	}
	lines.push("## Still waiting", "");
	if (waiting.length === 0) {
		lines.push("Nothing.");
	} else {
		lines.push(
			...waiting.map(
				(task) => `- ${task.id} ${task.title}${task.dependsOn ? ` (after ${task.dependsOn})` : ""}: ${task.status}`,
			),
		);
	}
	if (input.eventsFile) {
		lines.push("", `Every state change is in ${input.eventsFile}.`);
	}
	return `${lines.join("\n")}\n`;
}

export function describeStopReason(reason: StopReason): string {
	switch (reason) {
		case "drained":
			return "nothing left to run";
		case "until":
			return "the --until time was reached";
		case "spend_cap":
			return "the spend cap was reached";
		case "stopped":
			return "it was stopped";
	}
}

export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function formatUsd(value: number): string {
	return `$${value.toFixed(2)}`;
}

function describeOutcome(task: Task): string {
	if (task.status === "parked") {
		return task.parkedReason ?? "";
	}
	if (task.pullRequest) {
		return task.pullRequest.url;
	}
	return `${task.branch}${task.publishError ? ` (pull request failed: ${firstLine(task.publishError)})` : ""}`;
}

function describeSource(task: Task, fullName: string | undefined): string {
	if (task.source.kind === "text") {
		return "added as text";
	}
	const reference =
		task.source.repo === fullName ? `#${task.source.number}` : `${task.source.repo}#${task.source.number}`;
	return `issue ${reference} (${task.source.url})`;
}

function describeGate(gate: GateResult): string {
	if (gate.timedOut) return "timed out";
	return gate.exitCode === 0 ? "passed" : `exited ${gate.exitCode ?? "without a code"}`;
}

function firstLine(text: string): string {
	return (text.split("\n", 1)[0] ?? "").trim();
}

/** Keeps text from breaking out of a table cell. */
function cell(text: string): string {
	return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}
