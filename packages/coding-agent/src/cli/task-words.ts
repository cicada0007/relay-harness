/**
 * THE WORDS OF THE TASK VERBS (V1 of the redesign: Main §10, T11, T17, M02). Pure functions from `TaskView`s to the
 * lines `relay status`, `why`, `log`, `watch`, `diff` and `lessons` print, and the chat's /status, /why, … print the
 * same. Plain text, no colour, so the same lines read in a terminal, a script and CI; each verb's `--json` prints the
 * records these are made from.
 *
 * Rows follow M02: one glyph per state (? ✗ ✓ ⠹ ◷ ○, ◌ when stalled, ◇ said done), the task's name, its title, its
 * agents and a plain word, then the shell command that moves it on. At a narrow width columns drop from the right and
 * nothing wraps (T23).
 */

import { APP_NAME } from "../config.js";
import {
	type ArmView,
	type PlanProvider,
	type PlanUsage,
	TASK_STATE_ORDER,
	type TaskPhase,
	type TaskState,
	type TaskView,
} from "../core/tasks/view.js";
import { changeWords, type TaskLogLine } from "./task-log.js";

/** How a verb's output says a time of day: "09:14" or "09:14:05". The ports give one in the person's time zone. */
export type Clock = (at: number, seconds?: boolean) => string;

const NAME_COLUMN = 14;
const TITLE_COLUMN = 30;
const NARROW_TITLE_COLUMN = 20;
/** Below this many columns a row keeps its glyph, name, title and words, and drops the agents column (T23). */
const NARROW_WIDTH = 100;

const GLYPH: Record<TaskState, string> = {
	"needs-answer": "?",
	stopped: "✗",
	proven: "✓",
	running: "⠹",
	waiting: "◷",
	queued: "○",
};

/** Whose plan an agent runs on, before the plan-usage meter (E2) names the plan itself. */
const PLAN_WORDS: Record<PlanProvider, string> = { claude: "your Claude plan", codex: "your ChatGPT plan" };

const PHASE_GLYPH: Record<TaskPhase, string> = { "said-done": "◇", verifying: "⠼", stalled: "◌" };

/** The board's sections, in the urgency order of M02. Proven tasks need the person too: a merge. */
const SECTIONS: ReadonlyArray<{ title: string; states: readonly TaskState[] }> = [
	{ title: "Needs you", states: ["needs-answer", "stopped", "proven"] },
	{ title: "Running", states: ["running"] },
	{ title: "Waiting", states: ["waiting"] },
	{ title: "Queued", states: ["queued"] },
];

/** What a shell verb takes to name a task: an issue's number, else the task's name. */
export function taskRef(view: TaskView): string {
	return view.name.startsWith("#") ? view.name.slice(1) : view.name;
}

/** Sorts views into the board's order: by state (M02), then the newest change first. */
export function boardOrder(views: readonly TaskView[]): TaskView[] {
	const rank = (state: TaskState) => TASK_STATE_ORDER.indexOf(state);
	return [...views].sort(
		(left, right) => rank(left.state) - rank(right.state) || right.times.updatedAt - left.times.updatedAt,
	);
}

/** "7m 41s", "1h 02m", "41s". */
export function durationWords(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** "claude 9% · codex 11% of 5h", from what each agent used of its plan's 5-hour window. Empty when none is known. */
export function usageWords(arms: readonly ArmView[]): string {
	const used = arms.filter((arm) => arm.usage5hPct !== undefined).map((arm) => `${arm.name} ${arm.usage5hPct}%`);
	return used.length > 0 ? `${used.join(" · ")} of 5h` : "";
}

/** The status line's right side (M03): "claude 5h 44% · wk 54%  │  codex 5h 29% · wk 32%". */
export function planUsageLine(usage: readonly PlanUsage[]): string {
	return usage
		.map((plan) => {
			const parts = [
				...(plan.fiveHourPct === undefined ? [] : [`5h ${Math.round(plan.fiveHourPct)}%`]),
				...(plan.weekPct === undefined ? [] : [`wk ${Math.round(plan.weekPct)}%`]),
			];
			return parts.length > 0 ? `${plan.provider} ${parts.join(" · ")}` : "";
		})
		.filter((line) => line !== "")
		.join("  │  ");
}

/** One task as a board row: its glyph, name, title, agents, what is happening, and the command that moves it on. */
export interface TaskRow {
	glyph: string;
	name: string;
	title: string;
	agents: string;
	detail: string;
	next?: string;
}

export function taskRow(view: TaskView, now: number, clock: Clock): TaskRow {
	const ref = taskRef(view);
	const agents = view.arms.map((arm) => arm.name).join(" · ");
	const row = (glyph: string, detail: string, next?: string): TaskRow => ({
		glyph,
		name: view.name,
		title: view.title,
		agents,
		detail,
		...(next ? { next } : {}),
	});
	switch (view.state) {
		case "needs-answer": {
			const question = view.question;
			return row(
				GLYPH[view.state],
				question ? `needs your answer · "${question.text}"` : "needs your answer",
				`${APP_NAME} answer ${ref} <answer>`,
			);
		}
		case "stopped": {
			const cause = view.stop?.cause ?? "stopped";
			const next =
				view.stop?.next ?? (view.stop?.whose === "you" ? `${APP_NAME} why ${ref}` : `${APP_NAME} retry ${ref}`);
			return row(GLYPH[view.state], `stopped · ${cause}`, next);
		}
		case "proven": {
			const proof = view.proof;
			const parts = [
				`proven${proof?.level ? ` ${proof.level}` : ""}`,
				...(proof?.by ? [proof.by] : []),
				...(proof?.tests ? [`${proof.tests.passed} passed`] : []),
				...(view.pullRequest ? [`PR #${view.pullRequest.number}${view.pullRequest.draft ? " draft" : ""}`] : []),
			];
			return row(
				GLYPH[view.state],
				parts.join(" · "),
				view.pullRequest ? `${APP_NAME} merge ${ref}` : `${APP_NAME} diff ${ref}`,
			);
		}
		case "running": {
			const started = view.times.startedAt ?? view.times.createdAt;
			const usage = usageWords(view.arms);
			const agentsLine = `${view.arms.length} ${view.arms.length === 1 ? "agent" : "agents"}`;
			let word = `Working ${durationWords(now - started)}`;
			if (view.phase === "verifying") {
				const checking = view.arms.filter((arm) => arm.phase === "verifying").map((arm) => arm.name);
				word = `Verifying${checking.length > 0 ? ` ${checking.join(" · ")}` : ""} · ${durationWords(now - started)}`;
			} else if (view.phase === "stalled") {
				word = `no output for ${durationWords(now - view.times.updatedAt)} · ${durationWords(now - started)}`;
			} else if (view.phase === "said-done") {
				word = `said done · not verified yet · ${durationWords(now - started)}`;
			}
			return row(
				view.phase ? PHASE_GLYPH[view.phase] : GLYPH[view.state],
				[word, ...(view.arms.length > 0 ? [agentsLine] : []), ...(usage ? [usage] : [])].join(" · "),
				`${APP_NAME} watch ${ref}`,
			);
		}
		case "waiting": {
			const provider = view.arms.find((arm) => arm.plan)?.plan?.provider;
			const resets =
				view.resumesAt === undefined ? "" : ` · ${provider ?? "the plan"} resets ${clock(view.resumesAt)}`;
			return row(GLYPH[view.state], `waiting${resets} · work saved`);
		}
		case "queued":
			return row(GLYPH[view.state], `queued${view.name.startsWith("#") ? " · from GitHub" : ""}`);
	}
	return row("·", view.state);
}

/**
 * Lays rows out in shared columns. When a line would pass `width`, the next command drops first, then the line is cut,
 * so the glyph, name and title always show (T23). Below 100 columns the title column narrows and the agents go.
 */
export function formatRows(rows: readonly TaskRow[], width?: number): string[] {
	if (rows.length === 0) return [];
	const narrow = width !== undefined && width < NARROW_WIDTH;
	const titleColumn = narrow ? NARROW_TITLE_COLUMN : TITLE_COLUMN;
	const nameWidth = Math.min(NAME_COLUMN, Math.max(...rows.map((row) => row.name.length)));
	const titleWidth = Math.min(titleColumn, Math.max(...rows.map((row) => row.title.length)));
	// Narrow, the agents column goes before the words do: they say what is happening.
	const agentsWidth = narrow ? 0 : Math.max(...rows.map((row) => row.agents.length));
	return rows.map((row) => {
		const head = `  ${row.glyph} ${cut(row.name, nameWidth).padEnd(nameWidth)}  ${cut(row.title, titleWidth).padEnd(titleWidth)}  `;
		const line = `${head}${agentsWidth > 0 ? `${row.agents.padEnd(agentsWidth)}  ` : ""}${row.detail}`;
		const full = row.next ? `${line}   ${row.next}` : line;
		if (width === undefined || full.length <= width) return full;
		return cut(line, width);
	});
}

/** `relay status` (T11, M02): the tasks of this repository by what they need, then the plan usage line. */
export function formatBoard(input: {
	repo: string;
	views: readonly TaskView[];
	planUsage?: readonly PlanUsage[];
	now: number;
	clock: Clock;
	width?: number;
}): string[] {
	const views = boardOrder(input.views);
	const needYou = views.filter((view) => SECTIONS[0]!.states.includes(view.state)).length;
	const running = views.filter((view) => view.state === "running").length;
	const lines = [`${input.repo} · ${running} running · ${needYou} ${needYou === 1 ? "needs" : "need"} you`];
	if (views.length === 0) {
		lines.push("", `No tasks here yet. Hand one to Relay: ${APP_NAME} queue add "<what to do>"`);
	}
	// One set of columns for the whole board, so every section lines up.
	const sections = SECTIONS.map((section) => views.filter((view) => section.states.includes(view.state)));
	const rows = formatRows(
		sections.flat().map((view) => taskRow(view, input.now, input.clock)),
		input.width,
	);
	let next = 0;
	sections.forEach((section, index) => {
		if (section.length === 0) return;
		lines.push("", SECTIONS[index]!.title, ...rows.slice(next, next + section.length));
		next += section.length;
	});
	if (input.planUsage && input.planUsage.length > 0) {
		lines.push("", planUsageLine(input.planUsage));
	}
	return lines.map((line) => (input.width === undefined ? line : cut(line, input.width)));
}

/** One log line: "09:22:05  codex   ✓ pnpm test  exit 0 · …", with the task's name first when the log has several. */
export function formatLogLine(line: TaskLogLine, clock: Clock, taskName?: string): string {
	const who = (line.who ?? "relay").padEnd(7);
	return `${clock(line.at, true)}  ${taskName ? `${cut(taskName, NAME_COLUMN).padEnd(NAME_COLUMN)}  ` : ""}${who} ${line.text}`;
}

/** `relay log <task>`: the task, then every line, oldest first. */
export function formatLog(view: TaskView, lines: readonly TaskLogLine[], clock: Clock): string[] {
	const count = lines.length === 1 ? "1 line" : `${lines.length} lines`;
	const head = `${view.name}  ${view.title} · ${view.state} · ${count}`;
	if (lines.length === 0) return [head, "", "Nothing has happened on this task yet."];
	return [head, "", ...lines.map((line) => formatLogLine(line, clock))];
}

/**
 * The line `relay watch` ends with, once the task needs the person or is done: what it needs, and the command.
 * Unset while it is still being worked.
 */
export function watchEndLine(view: TaskView): string | undefined {
	const ref = taskRef(view);
	switch (view.state) {
		case "needs-answer":
			return `? ${view.name} ${view.question?.arm ?? "an agent"} asks: ${view.question?.text ?? "a question"} · ${APP_NAME} answer ${ref} <answer>`;
		case "stopped":
			return `✗ ${view.name} stopped: ${view.stop?.cause ?? "stopped"} · ${view.stop?.next ?? `${APP_NAME} why ${ref}`}`;
		case "proven":
			return `✓ ${view.name} proven${view.proof?.level ? ` ${view.proof.level}` : ""}${view.proof?.by ? ` by ${view.proof.by}` : ""} · ${APP_NAME} diff ${ref}${view.pullRequest ? ` · ${APP_NAME} merge ${ref}` : ""}`;
		default:
			return undefined;
	}
}

/** `relay why <task>` (T17): which agents, what each did, why this pick, what it used, and what was not verified. */
export function formatWhy(view: TaskView): string[] {
	const ref = taskRef(view);
	const profile = view.profile ? `${view.profile.kind} · ${view.profile.difficulty} · ` : "";
	const lines = [`Why these agents  ${view.name} · ${profile}${view.repo}`, ""];
	if (view.arms.length === 0) {
		lines.push("  No agent has started on it yet.");
	} else {
		const table = [
			["agent", "model", "plan", "result", "used"],
			...view.arms.map((arm) => [
				arm.name,
				arm.model,
				arm.plan?.name ?? (arm.plan ? PLAN_WORDS[arm.plan.provider] : "Relay"),
				armResult(view, arm),
				arm.usage5hPct === undefined ? "" : `${arm.usage5hPct}% of 5h`,
			]),
		];
		lines.push(...columns(table).map((line) => `  ${line}`));
	}
	lines.push("", "Why this pick  proven › complete › smallest › least usage", "");
	lines.push(...pickLines(view));
	const usage = usageWords(view.arms);
	if (usage) lines.push("", "What it used", "", `  ${usage}`);
	const notVerified = view.proof?.notVerified ?? [];
	if (notVerified.length > 0) {
		lines.push("", "Not verified", "", ...notVerified.map((item) => `  ${item}`));
	}
	lines.push(
		"",
		`Every line here comes from the task's records.   ${APP_NAME} why ${ref} --json for them · ${APP_NAME} log ${ref}`,
	);
	return lines;
}

function armResult(view: TaskView, arm: ArmView): string {
	const ended = arm.ended;
	if (!ended) {
		if (arm.phase === "verifying") return "being checked";
		if (arm.phase === "said-done") return "said done · not verified yet";
		if (arm.phase === "stalled") return "no output for a while";
		return arm.step ? `working · plan ${arm.step.index}/${arm.step.of}` : "working";
	}
	if (ended.picked && (ended.proven === true || view.state === "proven")) {
		return `picked · proven ✓${view.proof?.level ? ` ${view.proof.level}` : ""}`;
	}
	if (ended.proven === true) return "proven ✓";
	if (ended.proven === false) return `proof failed ✗${ended.why ? ` · ${ended.why}` : ""}`;
	if (ended.ending === "superseded") return ended.why ?? "stopped when another was proven";
	return `${ended.ending}${ended.why ? ` · ${ended.why}` : ""}`;
}

function pickLines(view: TaskView): string[] {
	const proof = view.proof;
	if (view.state === "proven" && proof) {
		const passed = proof.checks.filter((check) => check.passed === true).length;
		const checks = passed === proof.checks.length ? `all ${passed}` : `${passed} of ${proof.checks.length}`;
		const lines = [
			`  ${(proof.by ?? "it").padEnd(8)} proven ✓${proof.level ? ` ${proof.level}` : ""}   ${checks} of Relay's checks passed${proof.commit ? ` on ${proof.commit}` : ""}   ← settled here`,
		];
		for (const check of proof.checks) {
			const mark = check.passed === true ? "✓" : check.passed === false ? "✗" : "…";
			lines.push(`           ${mark} ${check.name}${check.detail ? `  ${check.detail}` : ""}`);
		}
		for (const arm of view.arms) {
			if (arm.name === proof.by || !arm.ended) continue;
			lines.push(`  ${arm.name.padEnd(8)} ${armResult(view, arm)}`);
		}
		return lines;
	}
	if (view.state === "stopped") {
		const stop = view.stop;
		const lines = [`  Nothing was proven, so nothing was picked: ${stop?.cause ?? "the task stopped"}.`];
		for (const check of proof?.checks ?? []) {
			if (check.passed === false) lines.push(`  ✗ ${check.name}${check.detail ? `  ${check.detail}` : ""}`);
		}
		if (stop?.branch) lines.push(`  The closest work is kept on ${stop.branch}.`);
		if (stop?.next) lines.push(`  To get it proven: ${stop.next}`);
		return lines;
	}
	return ["  Nothing is picked until an agent's work passes Relay's own checks."];
}

/** `relay diff <task>`: the header, the files, then the patch as git prints it. */
export function formatDiff(input: {
	view: TaskView;
	branch: string;
	base: string;
	files: ReadonlyArray<{ path: string; added: number; removed: number }>;
	patch: string;
}): string[] {
	const added = input.files.reduce((sum, file) => sum + file.added, 0);
	const removed = input.files.reduce((sum, file) => sum + file.removed, 0);
	const head = `${input.view.name} · ${input.branch} against ${input.base} · ${changeWords({ files: input.files.length, added, removed })}`;
	if (input.files.length === 0) return [head, "", "No changes against the base yet."];
	const width = Math.max(...input.files.map((file) => file.path.length));
	return [
		head,
		"",
		...input.files.map((file) => `  ${file.path.padEnd(width)}  +${file.added} −${file.removed}`),
		"",
		...input.patch.replace(/\n$/u, "").split("\n"),
	];
}

/** One lesson, as `relay lessons` lists it. */
export interface LessonRow {
	/** What `relay lessons accept|remove` takes: a proposal's id, or an entry's `kind:id`. */
	id: string;
	text: string;
	/** Where it came from, or when it was accepted. */
	source?: string;
}

/**
 * `relay lessons` (T16): proposed lessons first, numbered, then the active ones. With `here` (D-109, lessons for arms
 * on), the headers say where they apply and where the active ones are written.
 */
export function formatLessons(input: {
	proposed: readonly LessonRow[];
	active: readonly LessonRow[];
	here?: { repo: string };
}): string[] {
	const lines: string[] = [];
	let number = 0;
	const row = (lesson: LessonRow) => {
		number++;
		return [`  ${String(number).padStart(2)}  ${lesson.text}`, ...(lesson.source ? [`      ${lesson.source}`] : [])];
	};
	const here = input.here;
	lines.push(
		input.proposed.length > 0
			? here
				? "Proposed  from what happened to Relay's pull requests · nothing applies until you accept"
				: "Proposed  nothing applies until you accept it"
			: "Proposed  none waiting for you",
	);
	if (input.proposed.length > 0) lines.push("", ...input.proposed.flatMap(row));
	lines.push(
		"",
		input.active.length > 0
			? here
				? `Active  claude and codex both see these on every task in ${here.repo} · written to AGENTS.md, CLAUDE.md kept in sync`
				: "Active  every new session sees these"
			: "Active  none yet",
	);
	if (input.active.length > 0) lines.push("", ...input.active.flatMap(row));
	if (here) {
		lines.push(
			"",
			"Lessons are one sentence each. If one needs a paragraph, it belongs in the repo's docs.",
			"",
			input.proposed.length > 0
				? `${APP_NAME} lessons accept <n> [your words] · ${APP_NAME} lessons drop <n>`
				: `${APP_NAME} lessons drop <n> takes one out`,
		);
		return lines;
	}
	lines.push(
		"",
		input.proposed.length > 0
			? `Accept one with ${APP_NAME} lessons accept <n>, remove one with ${APP_NAME} lessons remove <n>.`
			: `Remove one with ${APP_NAME} lessons remove <n>.`,
	);
	return lines;
}

function columns(rows: readonly (readonly string[])[]): string[] {
	const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => (row[column] ?? "").length)));
	return rows.map((row) =>
		row
			.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0)))
			.join("   ")
			.trimEnd(),
	);
}

/** Cuts text to `width` characters, ending in "…" when it was longer. */
export function cut(text: string, width: number): string {
	if (text.length <= width) return text;
	return width <= 1 ? text.slice(0, width) : `${text.slice(0, width - 1)}…`;
}
