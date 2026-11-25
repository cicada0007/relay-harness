/**
 * THE WORDS OF THE TASK VERBS (V1 of the redesign: Main §10, T11, T17, M02). Pure functions from `TaskView`s to the
 * lines `relay status`, `why`, `log`, `watch`, `diff` and `lessons` print, and the chat's /status, /why, … print the
 * same. Plain text, no colour, so the same lines read in a terminal, a script and CI; each verb's `--json` prints the
 * records these are made from.
 *
 * Rows follow M02 in the TUI craft spec's glyphs (§1.2, §6, 25 Nov 2026): one glyph per state, ? ✗ ✓ ● ○, at every
 * width; the task's title, its agents and the state's words, then the shell command that moves it on. The task's name
 * is said only in that command, where the person types it, never as a column beside a cut title. At a narrow width
 * columns drop from the right and nothing wraps (T23).
 */

import { APP_NAME } from "../config.js";
import { planSharesShortWords, planUsageShortWords } from "../core/plan-usage/words.js";
import { modelsWaitingWords } from "../core/queue/models-trouble.js";
import {
	type ArmView,
	type PlanProvider,
	type PlanUsage,
	TASK_STATE_ORDER,
	type TaskState,
	type TaskView,
} from "../core/tasks/view.js";
import { CHECKING_WORK, checkedWords, STATE_WORDS } from "../modes/interactive/components/loop-words.js";
import { changeWords, type TaskLogLine } from "./task-log.js";

/** How a verb's output says a time of day: "09:14" or "09:14:05". The ports give one in the person's time zone. */
export type Clock = (at: number, seconds?: boolean) => string;

const NAME_COLUMN = 14;
const TITLE_COLUMN = 44;
const NARROW_TITLE_COLUMN = 34;
/** The fewest columns of a row's words kept when its command is kept beside them. */
const MIN_DETAIL = 24;
/** Below this many columns a row keeps its glyph, name, title and words, and drops the agents column (T23). */
const NARROW_WIDTH = 100;

/** §1.2: a printed row is still, so a running task is ● (the chat's moving cell is the TUI's), and waiting is ○. */
const GLYPH: Record<TaskState, string> = {
	"needs-answer": STATE_WORDS.needsYou.glyph,
	stopped: STATE_WORDS.stopped.glyph,
	proven: STATE_WORDS.done.glyph,
	running: STATE_WORDS.working.glyph,
	waiting: STATE_WORDS.waiting.glyph,
	queued: STATE_WORDS.waiting.glyph,
};

/** Whose plan an agent runs on, before the plan-usage meter (E2) names the plan itself. */
export const PLAN_WORDS: Record<PlanProvider, string> = { claude: "your Claude plan", codex: "your ChatGPT plan" };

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

/** The reviewer a proven pull request still waits on for L3: P3 "review from @api-team". Undefined once approved or when none. */
export function awaitsReview(view: TaskView): string | undefined {
	return view.state === "proven" && view.proof?.approver && view.proof.level !== "L3"
		? view.proof.approver
		: undefined;
}

/**
 * Whether a proven task's pull request can be merged now: open, ready, and waiting on nobody's review. One that waits on
 * a reviewer (P3 "review from @api-team", P4 "merge once @api-team approves") is merged only once they approve.
 */
export function readyToMerge(view: TaskView): boolean {
	return !!view.pullRequest && !view.pullRequest.draft && !awaitsReview(view);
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

/** "Claude 9% · ChatGPT 11% of 5h", from what each agent used of its plan's 5-hour window. Empty when none is known. */
export function usageWords(arms: readonly ArmView[]): string {
	return planSharesShortWords(
		arms
			.filter((arm) => arm.usage5hPct !== undefined)
			.map((arm) => [arm.plan?.provider ?? arm.name, arm.usage5hPct ?? 0] as const),
	);
}

/** The status line's right side (§1.7, §6): "Claude 44% of 5h · ChatGPT 29% of 5h". */
export function planUsageLine(usage: readonly PlanUsage[]): string {
	return usage
		.map((plan) => planUsageShortWords(plan.provider, plan.fiveHourPct, plan.weekPct))
		.filter((line): line is string => line !== undefined)
		.join(" · ");
}

/** One task as a board row: its glyph, title, agents, what is happening, and the command that moves it on. */
export interface TaskRow {
	glyph: string;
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
				question ? `${STATE_WORDS.needsYou.word} · "${question.text}"` : STATE_WORDS.needsYou.word,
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
			// §6: what was checked, never a level. The row stays short enough for its command: the agents column names
			// who worked it, "tests pass" says the count's news, and the merge command names the pull request.
			const parts = [
				[STATE_WORDS.done.word, ...checkedWords(view)].join(" · "),
				...(view.pullRequest?.draft ? ["draft PR"] : []),
			];
			return row(
				GLYPH[view.state],
				parts.join(" · "),
				view.pullRequest ? `${APP_NAME} merge ${ref}` : `${APP_NAME} diff ${ref}`,
			);
		}
		case "running": {
			const started = view.times.startedAt ?? view.times.createdAt;
			if (view.phase === "models-failing") {
				// 25 Nov 2026: every model call fails and it is trying again. It waits; it does not work.
				const who = view.modelsDown?.who ?? "The models";
				return row(
					STATE_WORDS.waiting.glyph,
					`${STATE_WORDS.waiting.word} · ${modelsWaitingWords({ who })}`,
					`${APP_NAME} log ${ref}`,
				);
			}
			const usage = usageWords(view.arms);
			const agentsLine = `${view.arms.length} ${view.arms.length === 1 ? "agent" : "agents"}`;
			let word = `${STATE_WORDS.working.word} · ${durationWords(now - started)}`;
			if (view.phase === "verifying") {
				const checking = view.arms.filter((arm) => arm.phase === "verifying").map((arm) => arm.name);
				word = `${CHECKING_WORK}${checking.length > 0 ? ` ${checking.join(" · ")}` : ""} · ${durationWords(now - started)}`;
			} else if (view.phase === "stalled") {
				word = `no output for ${durationWords(now - view.times.updatedAt)} · ${durationWords(now - started)}`;
			} else if (view.phase === "said-done") {
				word = `${CHECKING_WORK} · ${durationWords(now - started)}`;
			}
			return row(
				GLYPH[view.state],
				[word, ...(view.arms.length > 0 ? [agentsLine] : []), ...(usage ? [usage] : [])].join(" · "),
				`${APP_NAME} watch ${ref}`,
			);
		}
		case "waiting": {
			const provider = view.arms.find((arm) => arm.plan)?.plan?.provider;
			const resets =
				view.resumesAt === undefined ? "" : ` · ${provider ?? "the plan"} resets ${clock(view.resumesAt)}`;
			return row(GLYPH[view.state], `${STATE_WORDS.waiting.word}${resets} · work saved`);
		}
		case "queued":
			return row(GLYPH[view.state], `queued${view.name.startsWith("#") ? ` · from GitHub ${view.name}` : ""}`);
	}
	return row("·", view.state);
}

/**
 * Lays rows out in shared columns. When a line would pass `width`, its words are cut to keep the command, which names
 * the task, while at least a few of them still fit; past that the command drops, then the line is cut, so the glyph and
 * title always show (T23). Below 100 columns the title column narrows and the agents go.
 */
export function formatRows(rows: readonly TaskRow[], width?: number): string[] {
	if (rows.length === 0) return [];
	const narrow = width !== undefined && width < NARROW_WIDTH;
	const titleColumn = narrow ? NARROW_TITLE_COLUMN : TITLE_COLUMN;
	const titleWidth = Math.min(titleColumn, Math.max(...rows.map((row) => row.title.length)));
	// Narrow, the agents column goes before the words do: they say what is happening.
	const agentsWidth = narrow ? 0 : Math.max(...rows.map((row) => row.agents.length));
	return rows.map((row) => {
		const head = `  ${row.glyph} ${cut(row.title, titleWidth).padEnd(titleWidth)}  ${agentsWidth > 0 ? `${row.agents.padEnd(agentsWidth)}  ` : ""}`;
		const line = `${head}${row.detail}`;
		const full = row.next ? `${line}   ${row.next}` : line;
		if (width === undefined || full.length <= width) return full;
		// The command names the task, so it stays while the words can be cut and still say something.
		const room = row.next ? width - head.length - row.next.length - 3 : 0;
		if (row.next && room >= MIN_DETAIL) return `${head}${cut(row.detail, room).padEnd(room)}   ${row.next}`;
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
	// K17 (design spec, decision 14, 1 Nov 2026): the needs-you count is hidden at 0.
	const lines = [
		[input.repo, `${running} running`, needYou > 0 ? `${needYou} ${needYou === 1 ? "needs" : "need"} you` : ""]
			.filter(Boolean)
			.join(" · "),
	];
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

/**
 * T11's "Re-attach" block, under `relay status` in a shell while a task runs here: how to follow it again, and how to
 * open one of its agents' own screens (the agent still working, else its first):
 *
 *     Re-attach  relay attach upload-limits (the board for that task) · relay attach upload-limits claude (claude's own screen)
 *                inside an agent, keys go to it · ctrl+] then d detach · ctrl+] then b board · relay on its own opens everything
 *
 * Nothing when no task runs here.
 */
export function reattachLines(views: readonly TaskView[]): string[] {
	const running = boardOrder(views).find((view) => view.state === "running");
	if (!running) return [];
	const ref = taskRef(running);
	const agent = (
		running.arms.find((arm) => !arm.ended && arm.phase !== "said-done" && arm.phase !== "verifying") ??
		running.arms[0]
	)?.name;
	const own = agent ? ` · ${APP_NAME} attach ${ref} ${agent} (${agent}'s own screen)` : "";
	return [
		`Re-attach  ${APP_NAME} attach ${ref} (the board for that task)${own}`,
		`           inside an agent, keys go to it · ctrl+] then d detach · ctrl+] then b board · ${APP_NAME} on its own opens everything`,
	];
}

/** One log line: "09:22:05  codex   ✓ pnpm test  exit 0 · …", with the task's name first when the log has several. */
export function formatLogLine(line: TaskLogLine, clock: Clock, taskName?: string): string {
	const who = (line.who ?? "relay").padEnd(7);
	return `${clock(line.at, true)}  ${taskName ? `${cut(taskName, NAME_COLUMN).padEnd(NAME_COLUMN)}  ` : ""}${who} ${line.text}`;
}

/** A task's state as the person reads it (tui-craft-spec §6), never the record's own word ("proven", "needs-answer"). */
const LOG_STATE_WORDS: Record<string, string> = {
	queued: "queued",
	running: "working",
	waiting: "waiting",
	"needs-answer": "needs you",
	stopped: "stopped",
	proven: "done",
};

/** `relay log <task>`: the task, then every line, oldest first. */
export function formatLog(view: TaskView, lines: readonly TaskLogLine[], clock: Clock): string[] {
	const count = lines.length === 1 ? "1 line" : `${lines.length} lines`;
	const head = `${view.name}  ${view.title} · ${LOG_STATE_WORDS[view.state] ?? view.state} · ${count}`;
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
			return `✓ ${view.name} done · ${checkedWords(view).join(" · ")}${view.proof?.by ? ` · by ${view.proof.by}` : ""} · ${APP_NAME} diff ${ref}${view.pullRequest ? ` · ${APP_NAME} merge ${ref}` : ""}`;
		default:
			return undefined;
	}
}

/** What one agent's run came to on a task, in the words `relay why` uses: "picked · ✓ tests pass", "✗ checks failed". */
export function armResult(view: TaskView, arm: ArmView): string {
	const ended = arm.ended;
	if (!ended) {
		if (arm.phase === "verifying") return "being checked";
		if (arm.phase === "said-done") return CHECKING_WORK;
		if (arm.phase === "stalled") return "no output for a while";
		return arm.step ? `working · plan ${arm.step.index}/${arm.step.of}` : "working";
	}
	if (ended.picked && (ended.proven === true || view.state === "proven")) {
		return `picked · ✓ ${checkedWords(view).join(" · ")}`;
	}
	if (ended.proven === true) return "✓ tests pass";
	if (ended.proven === false) return `✗ checks failed${ended.why ? ` · ${ended.why}` : ""}`;
	if (ended.ending === "superseded") return ended.why ?? "stopped when another try passed";
	return `${ended.ending}${ended.why ? ` · ${ended.why}` : ""}`;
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

/** Cuts text to `width` characters, ending in "…" when it was longer. */
export function cut(text: string, width: number): string {
	if (text.length <= width) return text;
	return width <= 1 ? text.slice(0, width) : `${text.slice(0, width - 1)}…`;
}
