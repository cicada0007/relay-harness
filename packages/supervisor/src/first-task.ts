/**
 * THE FIRST-TASK SUGGESTER (REPO-11; LOGIN_BUILD §6, LOGIN_PLAN §2 F4).
 *
 * Onboarding is not done until a first task has been suggested and run (LOGIN_PLAN §1, "end with a result"). Once setup
 * has run, Relay offers three things it could do first on the repository, and the person picks one or writes their own.
 * Choosing one only adds it to the queue, as a task with a brief built from what was found; running it is a separate
 * step.
 *
 * ── WHERE CANDIDATES COME FROM ──
 *
 * - Setup's own findings, kept beside the queue in setup.json (D-25): a test command that failed, with the tests that
 *   failed from its JUnit output, and a lint command that failed, with its errors and the files they are in.
 * - Open issues on GitHub labelled `good first issue`, `help wanted` or `bug`, read with the person's own token as an
 *   import is (D-07, D-28). No GitHub origin, or no token, and issues simply do not contribute; a note says so.
 * - A coverage report the repository already has (LCOV or Cobertura). Relay never runs coverage itself.
 * - TODO and FIXME notes in tracked source files, leaving out vendored and generated ones.
 *
 * ── HOW THEY RANK ──
 *
 * One small table (SCORE), so the order can be said in a sentence: the commands setup found failing come first, tests
 * then lint, because running them checks the fix and a fix makes the command a gate (REPO-06); then small labelled
 * issues; then coverage gaps and TODO notes. Each suggestion carries a one-line "why" that names what it came from.
 *
 * ── ONE FIX PER FAILING COMMAND (REPO-06) ──
 *
 * A test or lint command that failed at setup is one suggestion, "Fix the 3 failing tests in 2 files", with the command,
 * the failing tests and the lint errors in its brief. The unit is the command, not the test file: the task is linked to
 * the command (`fixes`), and the command becomes a gate only once it passes as a whole, which no part of its failures
 * can make it do alone. See fix-command.ts.
 *
 * The title never names the command: a task's title is what leaves the machine when sync is on, and a blueprint command
 * must not (D-64). The "why" line under it, and the brief, name it; neither leaves.
 *
 * ── WHAT IS LEFT OUT ──
 *
 * - An issue with an open pull request linked to it: someone is already on it.
 * - Anything touching a file the blueprint's scope does not permit (D-10): its change would fail verification.
 * - Anything already in the queue, and a command a task in the queue is already fixing.
 * At most two suggestions are of one kind while another kind has a candidate, so the three are a choice.
 */

import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { type BlueprintScope, DEFAULT_SCOPE_ALLOW, DEFAULT_SCOPE_DENY, loadBlueprint } from "./blueprint.js";
import { type CoverageReport, readCoverageReport } from "./coverage.js";
import {
	type IssueDetails,
	issueBrief,
	type LinkedPullRequest,
	linkedPullRequest,
	listRecentIssuesWithLabel,
	priorityFromLabels,
	resolveGitHubToken,
} from "./github.js";
import { checkScope } from "./scope.js";
import { type FailingTest, readSetupRecord, type SetupRecord, type UnverifiedCommand } from "./setup.js";
import { commandToFix } from "./store.js";
import type { CommandToFix, TaskPriority, TaskSource, TaskStatus } from "./types.js";

const execFileAsync = promisify(execFile);

/** How many suggestions the F4 screen shows. */
export const SUGGESTION_COUNT = 3;

/** The labels whose issues are considered, in the order they are read (LOGIN_BUILD §6). */
export const SUGGESTION_LABELS: readonly string[] = ["good first issue", "help wanted", "bug"];

/**
 * HOW A CANDIDATE SCORES.
 *
 * - A test command whose failing tests JUnit named: 90, less 1 for each failing test past the first, never below 81.
 *   Setup already ran them, so the fix is checked by running them again.
 * - A test command that failed without naming its tests: 80. Still known to fail, but less is known about why.
 * - A lint command that failed: 79, less 1 for each error past the fifth, never below 76; 76 when its output named no
 *   file. Above every issue (REPO-06): like a failing test command, fixing it makes it a gate.
 * - An open issue: 60; 10 more for `good first issue`, 5 more for `help wanted`; 15 less for a title of 80 characters
 *   or more, 15 less for a body of 200 words or more, 1 less per comment up to 10, and 5 less when it is over a year
 *   old. Small, labelled for a newcomer and quiet is what a first session can finish.
 * - A coverage gap: 30, and up to 10 more the less of the file is covered. Only files under 500 lines.
 * - TODO and FIXME notes in a file: 25, 5 more with a FIXME, less 1 for each note past the third, never below 15.
 */
export const SCORE = {
	failingTests: 90,
	failingTestsFloor: 81,
	failingCommand: 80,
	issue: 60,
	goodFirstIssue: 10,
	helpWanted: 5,
	longTitle: 15,
	longBody: 15,
	perComment: 1,
	maxCommentPenalty: 10,
	oldIssue: 5,
	lint: 79,
	lintFloor: 76,
	lintCommand: 76,
	coverage: 30,
	coverageSpread: 10,
	todo: 25,
	fixme: 5,
	todoFloor: 15,
} as const;

/** LOGIN_BUILD §6's limits for a small issue and a file worth covering. */
const LONG_TITLE_CHARS = 80;
const LONG_BODY_WORDS = 200;
const MAX_COVERAGE_FILE_LINES = 500;
/** Below this share of lines covered, a file is a gap worth a task. */
const COVERAGE_GAP = 0.5;
const OLD_ISSUE_MS = 365 * 24 * 60 * 60 * 1000;
/** How many issues are checked for a linked pull request: each costs a request. */
const MAX_LINK_CHECKS = 6;
/**
 * How long all of GitHub's answers together may take. A queue's first run asks them while it holds the queue's lock, and
 * the panel while a page waits: a network that never answers must cost a note, not a run that never starts.
 */
const GITHUB_TIMEOUT_MS = 20_000;
const MAX_TODO_FILES = 5000;
const MAX_TODO_FILE_BYTES = 256 * 1024;
const MAX_NOTES_IN_BRIEF = 12;
const MAX_ISSUE_FILES = 10;

export type SuggestionKind = "failing-tests" | "issue" | "lint" | "coverage" | "todo";

/** What choosing a suggestion adds to the queue. */
export interface SuggestedTask {
	title: string;
	brief: string;
	source?: TaskSource;
	priority?: TaskPriority;
	/** The failing setup command the task is to make pass (REPO-06), for a suggestion made from one. */
	fixes?: CommandToFix;
}

export interface TaskSuggestion {
	/** Names it while the finding stands, so a page can ask for the one it showed: `issue:418`, `lint:npm run lint`. */
	id: string;
	kind: SuggestionKind;
	/** How the screen names it: `Fix the 2 failing tests in src/auth/session.test.ts`. */
	title: string;
	/** One line on where it came from: `found during setup, failing under \`npm test\``. */
	why: string;
	/** The files it touches, as far as is known, relative to the repository root. */
	files: string[];
	score: number;
	task: SuggestedTask;
	/** A TODO or FIXME suggestion's one note, where the file has exactly one: where it is and what it says. */
	note?: TodoNote;
}

/** An open issue with what its timeline said about linked pull requests. */
export interface SuggestionIssue extends IssueDetails {
	/** An open pull request is linked to it. */
	linked?: LinkedPullRequest;
	/** Its linked pull requests could not be read. */
	linkUnknown?: boolean;
}

export interface TodoNote {
	line: number;
	marker: "TODO" | "FIXME";
	text: string;
}

export interface TodoFile {
	path: string;
	/** How many lines the file has. */
	lines: number;
	notes: TodoNote[];
}

/** A task already in the queue, so the same thing is not suggested twice. */
export interface ExistingTask {
	id: string;
	title: string;
	status: TaskStatus;
	source: TaskSource;
	/** The failing setup command it was chosen to fix, when it was (REPO-06). */
	fixes?: CommandToFix;
}

export interface SuggestionInputs {
	scope: BlueprintScope;
	setup?: SetupRecord;
	/** `owner/name` on GitHub, for an issue's task source. */
	github?: string;
	issues?: readonly SuggestionIssue[];
	coverage?: CoverageReport;
	/** How many lines each file in the coverage report has. */
	fileLines?: ReadonlyMap<string, number>;
	todos?: readonly TodoFile[];
	/** The repository's tracked files. A file a finding names that is not among them is not one it touches. */
	tracked?: ReadonlySet<string>;
	/** The test command, for a brief that says how to check. */
	testCommand?: string;
	existing?: readonly ExistingTask[];
	now?: number;
}

/** Why a candidate was left out. */
export type ExclusionCause = "scope" | "in-queue" | "linked-pull-request" | "links-unreadable";

export interface ExcludedSuggestion {
	id: string;
	title: string;
	cause: ExclusionCause;
	reason: string;
}

export interface RankedSuggestions {
	/** At most SUGGESTION_COUNT, best first. */
	suggestions: TaskSuggestion[];
	/** Candidates left out, with why. */
	excluded: ExcludedSuggestion[];
}

/** Scores every candidate, leaves out what must not be offered, and returns the best three. */
export function rankSuggestions(inputs: SuggestionInputs): RankedSuggestions {
	const now = inputs.now ?? Date.now();
	const candidates = [
		...failingTestCandidates(inputs),
		...lintCandidates(inputs),
		...issueCandidates(inputs, now),
		...coverageCandidates(inputs),
		...todoCandidates(inputs),
	];
	const excluded: ExcludedSuggestion[] = [];
	const offered: TaskSuggestion[] = [];
	const seen = new Set<string>();
	for (const candidate of candidates) {
		// An id names one suggestion: the page and `--pick` choose by it.
		if (seen.has(candidate.suggestion.id)) continue;
		seen.add(candidate.suggestion.id);
		const left = exclusion(candidate, inputs);
		if (left) {
			excluded.push({ id: candidate.suggestion.id, title: candidate.suggestion.title, ...left });
		} else {
			offered.push(candidate.suggestion);
		}
	}
	return { suggestions: pickSuggestions(offered), excluded };
}

interface Exclusion {
	cause: ExclusionCause;
	reason: string;
}

interface Candidate {
	suggestion: TaskSuggestion;
	/** Why it must not be offered, found while it was built: a linked pull request. */
	excluded?: Exclusion;
}

const KIND_ORDER: readonly SuggestionKind[] = ["failing-tests", "issue", "lint", "coverage", "todo"];

/**
 * The best SUGGESTION_COUNT, best first, at most two of one kind while another kind has a candidate. Ties go by kind,
 * in the table's order, then by id, so the same findings always give the same three.
 */
export function pickSuggestions(offered: readonly TaskSuggestion[]): TaskSuggestion[] {
	const sorted = [...offered].sort(
		(a, b) =>
			b.score - a.score || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.id.localeCompare(b.id),
	);
	const picked: TaskSuggestion[] = [];
	for (const suggestion of sorted) {
		if (picked.length === SUGGESTION_COUNT) break;
		if (picked.filter((other) => other.kind === suggestion.kind).length < 2) picked.push(suggestion);
	}
	for (const suggestion of sorted) {
		if (picked.length === SUGGESTION_COUNT) break;
		if (!picked.includes(suggestion)) picked.push(suggestion);
	}
	return picked.sort((a, b) => sorted.indexOf(a) - sorted.indexOf(b));
}

function exclusion(candidate: Candidate, inputs: SuggestionInputs): Exclusion | undefined {
	if (candidate.excluded) return candidate.excluded;
	const { suggestion } = candidate;
	const violations = checkScope(suggestion.files, inputs.scope);
	const first = violations[0];
	if (first) {
		return {
			cause: "scope",
			reason:
				first.reason === "denied"
					? `touches ${first.path}, which the blueprint's scope denies (\`${first.pattern}\`)`
					: `touches ${first.path}, which no allow pattern in the blueprint's scope matches`,
		};
	}
	const already = inputs.existing?.find((task) => task.status !== "removed" && sameTask(task, suggestion.task));
	return already
		? { cause: "in-queue", reason: `already in the queue as ${already.id} (${already.status})` }
		: undefined;
}

/** Whether a task in the queue is the one a suggestion would add. */
function sameTask(task: ExistingTask, suggested: SuggestedTask): boolean {
	// REPO-06: a fix is the task fixing the same command, whatever its title said the counts were then; two commands'
	// fixes can share a title, which never names the command.
	if (suggested.fixes) {
		const fixing = commandToFix(task.fixes);
		return fixing?.field === suggested.fixes.field && fixing.command === suggested.fixes.command;
	}
	const source = suggested.source;
	return (
		task.title === suggested.title ||
		(source?.kind === "issue" &&
			task.source.kind === "issue" &&
			task.source.repo === source.repo &&
			task.source.number === source.number)
	);
}

/**
 * The line a screen shows when there is nothing to suggest. When everything found was left out, it says what was left
 * out and why, so an empty screen never reads as "setup found nothing" after it found something.
 */
export function describeNothingToSuggest(
	name: string,
	excluded: readonly ExcludedSuggestion[],
	testsFound?: boolean,
): string {
	if (excluded.length === 0) {
		// 20 Nov 2026: with no test command found, no test ran, so "no failing tests" was not something setup could know.
		const setup =
			testsFound === false
				? "setup found no test command yet, so no tests were run"
				: "setup found no failing tests or lint errors";
		return `Nothing to suggest for ${name} yet: ${setup}, and there are no open labelled issues, coverage gaps or TODO notes to start from.`;
	}
	const count = (...causes: ExclusionCause[]) => excluded.filter((entry) => causes.includes(entry.cause)).length;
	const queued = count("in-queue");
	const scope = count("scope");
	const linked = count("linked-pull-request", "links-unreadable");
	const parts = [
		queued > 0 ? `${queued} already in the queue` : undefined,
		scope > 0 ? `${scope} touching files the blueprint's scope does not permit` : undefined,
		linked > 0 ? `${linked} ${linked === 1 ? "issue" : "issues"} someone may already be on` : undefined,
	].filter(Boolean);
	return `Nothing new to suggest for ${name}: everything found is left out (${parts.join(", ")}).`;
}

// ── Failing tests ──

/** One suggestion per test command that failed at setup: the command is the task's to make pass (REPO-06). */
function failingTestCandidates(inputs: SuggestionInputs): Candidate[] {
	return unverified(inputs.setup, "test").map((command) => {
		const failing = command.failing ?? [];
		return {
			suggestion:
				failing.length === 0
					? failingCommandSuggestion(command, inputs)
					: failingTestsSuggestion(command, failing, inputs),
		};
	});
}

function failingTestsSuggestion(
	command: UnverifiedCommand,
	failing: readonly FailingTest[],
	inputs: SuggestionInputs,
): TaskSuggestion {
	const tests = failing.map((test) => {
		const file = knownFile(test.file, inputs.tracked);
		return file ? { ...test, file } : withoutFile(test);
	});
	const files = [...new Set(tests.flatMap((test) => (test.file ? [test.file] : [])))];
	// JUnit's count, when the record kept fewer names than failed.
	const failed = Math.max(command.tests?.failed ?? 0, tests.length);
	// Where every failure is known to be: in one file, the F4 screen's own example, or in several.
	const located = failed === tests.length && tests.every((test) => test.file !== undefined);
	const oneFile = located && files.length === 1 ? files[0] : undefined;
	const where = oneFile
		? ` in ${oneFile}`
		: located && files.length > 1
			? ` in ${files.length} files`
			: " found during setup";
	const title = failed === 1 ? `Fix the failing test${where}` : `Fix the ${failed} failing tests${where}`;
	const counts = command.tests
		? ` (${command.tests.failed} of ${command.tests.tests} ${command.tests.tests === 1 ? "test" : "tests"} failed in all)`
		: "";
	const more = failed - tests.length;
	const brief = [
		title,
		`During setup, \`${command.command}\` failed${describeSetupRun(inputs.setup)}${counts}. ${tests.length === 1 ? "This test fails" : "These tests fail"}:`,
		tests
			.map(
				(test) =>
					`- ${oneFile ? "" : `${test.file ?? test.suite} › `}${test.name}${test.message ? `: ${test.message}` : ""}`,
			)
			.join("\n"),
		...(more > 0 ? [`And ${more} more, which \`${command.command}\` lists when it runs.`] : []),
		`Make ${failed === 1 ? "it pass" : "them pass"} by fixing the code under test. Change a test only when the test itself is wrong, and say why in the report. Run \`${command.command}\` to check: the task is done when it passes as a whole.`,
	].join("\n\n");
	return {
		id: `tests:${command.command}`,
		kind: "failing-tests",
		title,
		why: `found during setup, failing under \`${command.command}\``,
		files,
		score: Math.max(SCORE.failingTestsFloor, SCORE.failingTests - (failed - 1)),
		task: { title, brief, fixes: { field: "test", command: command.command } },
	};
}

function failingCommandSuggestion(command: UnverifiedCommand, inputs: SuggestionInputs): TaskSuggestion {
	const title = "Make the test command pass";
	const brief = [
		title,
		`During setup, \`${command.command}\` did not pass${describeSetupRun(inputs.setup)}: ${command.reason}. It wrote no JUnit output naming the tests that failed, so run it first to see which.`,
		"Fix the code under test so it passes. Change a test only when the test itself is wrong, and say why in the report. If it fails for a reason outside the code, such as a missing service or secret, stop and say what it needs.",
	].join("\n\n");
	return {
		id: `tests:${command.command}`,
		kind: "failing-tests",
		title,
		why: `found during setup: \`${command.command}\` did not pass (${command.reason})`,
		files: [],
		score: SCORE.failingCommand,
		task: { title, brief, fixes: { field: "test", command: command.command } },
	};
}

function withoutFile(test: FailingTest): FailingTest {
	const { file: _file, ...rest } = test;
	return rest;
}

// ── Lint ──

/** One suggestion per lint command that failed at setup: the command is the task's to make pass (REPO-06). */
function lintCandidates(inputs: SuggestionInputs): Candidate[] {
	return unverified(inputs.setup, "lint").map((command) => {
		const lint = command.lint;
		const files = (lint?.files ?? []).flatMap((file) => knownFile(file, inputs.tracked) ?? []);
		const fixes: CommandToFix = { field: "lint", command: command.command };
		if (!lint || files.length === 0) {
			const title = "Make the lint command pass";
			return {
				suggestion: {
					id: `lint:${command.command}`,
					kind: "lint",
					title,
					why: `found during setup: \`${command.command}\` did not pass (${command.reason})`,
					files: [],
					score: SCORE.lintCommand,
					task: {
						title,
						brief: [
							title,
							`During setup, \`${command.command}\` did not pass${describeSetupRun(inputs.setup)}: ${command.reason}. Run it to see what it reports.`,
							lintInstruction(command.command),
						].join("\n\n"),
						fixes,
					},
				},
			};
		}
		const errors = Math.max(lint.errors, 1);
		const noun = errors === 1 ? "lint error" : `${errors} lint errors`;
		const title = files.length === 1 ? `Fix the ${noun} in ${files[0]}` : `Fix the ${noun} in ${files.length} files`;
		const brief = [
			title,
			`During setup, \`${command.command}\` failed${describeSetupRun(inputs.setup)} with ${errors === 1 ? "1 error" : `${errors} errors`} in:`,
			files.map((file) => `- ${file}`).join("\n"),
			...(lint.lines.length > 0 ? ["What it reported:", lint.lines.join("\n")] : []),
			lintInstruction(command.command),
		].join("\n\n");
		return {
			suggestion: {
				id: `lint:${command.command}`,
				kind: "lint",
				title,
				why: `found during setup: \`${command.command}\` reported ${errors === 1 ? "1 error" : `${errors} errors`}`,
				files,
				score: Math.max(SCORE.lintFloor, SCORE.lint - Math.max(0, errors - 5)),
				task: { title, brief, fixes },
			},
		};
	});
}

function lintInstruction(command: string): string {
	return `Fix the code rather than turning rules off or adding comments that silence them. Run \`${command}\` to check: the task is done when it passes as a whole.`;
}

// ── Issues ──

function issueCandidates(inputs: SuggestionInputs, now: number): Candidate[] {
	const repo = inputs.github;
	if (!repo) return [];
	return (inputs.issues ?? []).map((issue) => {
		const suggestion: TaskSuggestion = {
			id: `issue:${issue.number}`,
			kind: "issue",
			title: `Issue #${issue.number}: ${issue.title}`,
			why: describeIssue(issue, now),
			files: mentionedFiles(`${issue.title}\n${issue.body}`, inputs.tracked),
			score: issueScore(issue, now),
			// D-28: the same task `relay queue add '#<n>'` makes.
			task: {
				title: issue.title,
				brief: issueBrief(issue),
				source: { kind: "issue", repo, number: issue.number, url: issue.url },
				priority: priorityFromLabels(issue.labels),
			},
		};
		const excluded: Exclusion | undefined = issue.linked
			? {
					cause: "linked-pull-request",
					reason: `has an open pull request linked to it${issue.linked.number === undefined ? "" : ` (#${issue.linked.number})`}`,
				}
			: issue.linkUnknown
				? { cause: "links-unreadable", reason: "its linked pull requests could not be read" }
				: undefined;
		return { suggestion, ...(excluded ? { excluded } : {}) };
	});
}

/** An issue's score, before whether a pull request is linked to it is known. */
export function issueScore(issue: IssueDetails, now = Date.now()): number {
	const labels = new Set(issue.labels.map((label) => label.trim().toLowerCase()));
	let score = SCORE.issue;
	if (labels.has("good first issue")) score += SCORE.goodFirstIssue;
	if (labels.has("help wanted")) score += SCORE.helpWanted;
	if (issue.title.length >= LONG_TITLE_CHARS) score -= SCORE.longTitle;
	if (wordCount(issue.body) >= LONG_BODY_WORDS) score -= SCORE.longBody;
	score -= Math.min(SCORE.maxCommentPenalty, (issue.comments ?? 0) * SCORE.perComment);
	const opened = issue.createdAt ? Date.parse(issue.createdAt) : Number.NaN;
	if (Number.isFinite(opened) && now - opened > OLD_ISSUE_MS) score -= SCORE.oldIssue;
	return score;
}

function describeIssue(issue: IssueDetails, now: number): string {
	const wanted = new Set(SUGGESTION_LABELS);
	const labels = issue.labels.filter((label) => wanted.has(label.trim().toLowerCase()));
	const parts = [labels.length > 0 ? `labelled ${labels.join(", ")}` : "open"];
	if (issue.comments !== undefined) {
		parts.push(issue.comments === 1 ? "1 comment" : `${issue.comments} comments`);
	}
	const opened = issue.createdAt ? Date.parse(issue.createdAt) : Number.NaN;
	if (Number.isFinite(opened)) parts.push(`opened ${describeAge(now - opened)}`);
	return parts.join(" · ");
}

/** `today`, `3 days ago`, `2 weeks ago`, `5 months ago`, `2 years ago`. */
export function describeAge(ms: number): string {
	const days = Math.floor(Math.max(0, ms) / (24 * 60 * 60 * 1000));
	if (days === 0) return "today";
	if (days === 1) return "yesterday";
	if (days < 14) return `${days} days ago`;
	if (days < 60) return `${Math.floor(days / 7)} weeks ago`;
	if (days < 730) return `${Math.floor(days / 30)} months ago`;
	return `${Math.floor(days / 365)} years ago`;
}

// A path-like token: `src/rate/limit.ts`, `README.md`.
const PATH_TOKEN = /(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.[A-Za-z0-9]{1,8}/gu;

/** The tracked files an issue names, so the scope can be checked against them. */
function mentionedFiles(text: string, tracked: ReadonlySet<string> | undefined): string[] {
	if (!tracked) return [];
	const files: string[] = [];
	for (const [token] of text.matchAll(PATH_TOKEN)) {
		const path = token.replace(/^\.?\//u, "");
		if (tracked.has(path) && !files.includes(path)) files.push(path);
		if (files.length === MAX_ISSUE_FILES) break;
	}
	return files;
}

function wordCount(text: string): number {
	return text.split(/\s+/u).filter(Boolean).length;
}

// ── Coverage ──

function coverageCandidates(inputs: SuggestionInputs): Candidate[] {
	const report = inputs.coverage;
	if (!report) return [];
	const candidates: Candidate[] = [];
	for (const file of report.files) {
		if (file.lines === 0 || isTestFile(file.path) || isVendored(file.path)) continue;
		if (inputs.tracked && !inputs.tracked.has(file.path)) continue;
		const length = inputs.fileLines?.get(file.path);
		if (length === undefined || length >= MAX_COVERAGE_FILE_LINES) continue;
		const share = file.covered / file.lines;
		if (share >= COVERAGE_GAP) continue;
		const percent = Math.floor(share * 100);
		const title = `Add tests for ${file.path}`;
		const check = inputs.testCommand ? ` Run \`${inputs.testCommand}\` to check.` : "";
		candidates.push({
			suggestion: {
				id: `coverage:${file.path}`,
				kind: "coverage",
				title,
				why: `${percent}% covered, ${length} lines (${report.report})`,
				files: [file.path],
				score: SCORE.coverage + Math.round((1 - share) * SCORE.coverageSpread),
				task: {
					title,
					brief: [
						title,
						`The coverage report at ${report.report} shows ${file.covered} of the ${file.lines} lines it instruments in ${file.path} run by a test (${percent}%).`,
						`Add tests that cover its main paths, beside the repository's other tests and in their style. Do not change what the file does: if a test shows a bug, say so in the report rather than fixing it here.${check}`,
					].join("\n\n"),
				},
			},
		});
	}
	return candidates;
}

function isTestFile(path: string): boolean {
	const name = path.split("/").at(-1) ?? path;
	return (
		/(^|\/)(test|tests|__tests__|spec|specs|e2e)\//u.test(path) ||
		/\.(test|spec)\.[A-Za-z0-9]+$/u.test(name) ||
		/_test\.[A-Za-z0-9]+$/u.test(name) ||
		/^test_.*\.py$/u.test(name)
	);
}

// ── TODO and FIXME ──

function todoCandidates(inputs: SuggestionInputs): Candidate[] {
	return (inputs.todos ?? []).flatMap((file): Candidate[] => {
		if (file.notes.length === 0) return [];
		const fixmes = file.notes.filter((note) => note.marker === "FIXME").length;
		const todos = file.notes.length - fixmes;
		const title =
			file.notes.length === 1
				? `Resolve the ${file.notes[0]?.marker ?? "TODO"} in ${file.path}`
				: `Resolve the ${file.notes.length} ${fixmes === 0 ? "TODO" : todos === 0 ? "FIXME" : "TODO and FIXME"} notes in ${file.path}`;
		const counts = [fixmes > 0 ? `${fixmes} FIXME` : undefined, todos > 0 ? `${todos} TODO` : undefined].filter(
			Boolean,
		);
		const shown = file.notes.slice(0, MAX_NOTES_IN_BRIEF);
		return [
			{
				suggestion: {
					id: `todo:${file.path}`,
					kind: "todo",
					title,
					why: `${counts.join(" and ")} ${file.notes.length === 1 ? "note" : "notes"} in a ${file.lines}-line file`,
					files: [file.path],
					...(file.notes.length === 1 && file.notes[0] ? { note: file.notes[0] } : {}),
					score: Math.max(
						SCORE.todoFloor,
						SCORE.todo + (fixmes > 0 ? SCORE.fixme : 0) - Math.max(0, file.notes.length - 3),
					),
					task: {
						title,
						brief: [
							title,
							`${file.path} has ${file.notes.length === 1 ? "this note" : "these notes"}:`,
							shown
								.map((note) => `- line ${note.line}, ${note.marker}${note.text ? `: ${note.text}` : ""}`)
								.join("\n"),
							...(file.notes.length > shown.length
								? [`and ${file.notes.length - shown.length} more in the same file.`]
								: []),
							"Do what each note asks and remove the note once it is done. Where one cannot be done in a small change, leave it and say why in the report.",
						].join("\n\n"),
					},
				},
			},
		];
	});
}

// The marker after a comment's opening: `// TODO: x`, `# FIXME x`, `/* TODO(ann) x`, `-- TODO x`.
const NOTE = /(?:\/\/|#|\/\*|^\s*\*|--|<!--|;)\s*@?(TODO|FIXME)\b(?:\([^)]*\))?[:\s-]*(.*)$/u;
const SOURCE_EXTENSIONS = new Set([
	"ts",
	"tsx",
	"mts",
	"cts",
	"js",
	"jsx",
	"mjs",
	"cjs",
	"py",
	"go",
	"rs",
	"rb",
	"java",
	"kt",
	"kts",
	"swift",
	"c",
	"h",
	"cc",
	"cpp",
	"hpp",
	"cs",
	"php",
	"scala",
	"sh",
	"bash",
	"vue",
	"svelte",
	"ex",
	"exs",
	"erl",
	"hs",
	"lua",
	"dart",
	"m",
	"mm",
	"sql",
	"css",
	"scss",
]);
const VENDORED =
	/(^|\/)(node_modules|vendor|vendored|third_party|third-party|bower_components|dist|build|out|target|coverage|\.git|\.relay|__generated__|generated|gen)\//u;
const GENERATED_NAME = /(\.min\.[a-z]+|\.generated\.[a-z]+|\.gen\.[a-z]+|\.pb\.go|_pb2\.py|\.d\.ts)$/u;
const GENERATED_MARKER = /@generated|DO NOT EDIT|auto-generated|autogenerated|generated by/iu;

function isVendored(path: string): boolean {
	return VENDORED.test(path) || GENERATED_NAME.test(path);
}

/**
 * TODO and FIXME notes in the repository's tracked source files, file by file. Vendored and generated files are left
 * out, by their folder, their name or a "generated" marker near their top: a note there is not the team's to act on.
 */
export async function scanTodoNotes(repo: string, tracked: readonly string[]): Promise<TodoFile[]> {
	const files: TodoFile[] = [];
	const sources = tracked
		.filter((path) => SOURCE_EXTENSIONS.has(path.split(".").at(-1)?.toLowerCase() ?? "") && !isVendored(path))
		.slice(0, MAX_TODO_FILES);
	for (const path of sources) {
		const file = join(repo, path);
		// lstat, not stat: a tracked symbolic link may point anywhere on this machine, and its notes would go into a brief.
		const info = await lstat(file).catch(() => undefined);
		if (!info?.isFile() || info.size > MAX_TODO_FILE_BYTES) continue;
		const text = await readFile(file, "utf8").catch(() => "");
		if (!/TODO|FIXME/u.test(text) || GENERATED_MARKER.test(text.slice(0, 1024))) continue;
		const lines = text.split("\n");
		const notes: TodoNote[] = [];
		for (const [index, line] of lines.entries()) {
			const match = line.match(NOTE);
			const marker = match?.[1];
			if (marker === "TODO" || marker === "FIXME") {
				const note = (match?.[2] ?? "")
					.replace(/\s*(\*\/|-->)\s*$/u, "")
					.trim()
					.slice(0, 160);
				notes.push({ line: index + 1, marker, text: note });
			}
		}
		if (notes.length > 0) files.push({ path, lines: lines.length, notes });
	}
	return files;
}

// ── Reading the inputs ──

export interface SuggestFirstTasksOptions {
	/** The repository's main checkout. */
	repo: string;
	/** The queue's folder, where setup.json is (D-25). */
	queueDir: string;
	/** `owner/name` on GitHub; absent when origin is not GitHub. */
	github?: string;
	existing?: readonly ExistingTask[];
	/** Where the GitHub token comes from (D-07). Tests replace them. */
	env?: NodeJS.ProcessEnv;
	ghToken?: () => Promise<string | undefined>;
	api?: string;
	/** How long GitHub may take to answer, all requests together; GITHUB_TIMEOUT_MS unless a test shortens it. */
	githubTimeoutMs?: number;
	now?: number;
}

export interface FirstTaskSuggestions extends RankedSuggestions {
	/** One line for each input that could not contribute, and why. */
	notes: string[];
	/**
	 * Added 20 Nov 2026: whether the repository has a test command, in its blueprint or among the ones setup tried.
	 * Without one no test ran, so an empty list never says setup found no failing tests.
	 */
	testsFound?: boolean;
}

/** Reads what setup found, open issues, coverage and TODO notes, and returns the three best first tasks. */
export async function suggestFirstTasks(options: SuggestFirstTasksOptions): Promise<FirstTaskSuggestions> {
	const notes: string[] = [];
	const blueprint = await loadBlueprint(options.repo).catch(() => undefined);
	const scope = blueprint?.scope ?? { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] };
	const setup = await readSetupRecord(options.queueDir);
	if (!setup) {
		notes.push("failing tests and lint errors are not among these: setup has not run on this machine yet");
	}
	const trackedList = await trackedFiles(options.repo);
	const tracked = trackedList ? new Set(trackedList) : undefined;
	const coverage = await readCoverageReport(options.repo).catch(() => undefined);
	const fileLines = coverage ? await coverageFileLines(options.repo, coverage, tracked) : undefined;
	const todos = trackedList ? await scanTodoNotes(options.repo, trackedList) : [];
	const issues = await readIssues(options, notes, options.now ?? Date.now());
	const ranked = rankSuggestions({
		scope,
		...(setup ? { setup } : {}),
		...(options.github ? { github: options.github } : {}),
		issues,
		...(coverage ? { coverage } : {}),
		...(fileLines ? { fileLines } : {}),
		todos,
		...(tracked ? { tracked } : {}),
		...(blueprint?.test[0] ? { testCommand: blueprint.test[0] } : {}),
		...(options.existing ? { existing: options.existing } : {}),
		...(options.now === undefined ? {} : { now: options.now }),
	});
	const testsFound =
		(blueprint?.test.length ?? 0) > 0 ||
		[...(setup?.verified ?? []), ...(setup?.notYetVerified ?? []), ...(setup?.unverified ?? [])].some(
			(command) => command.field === "test",
		);
	return { ...ranked, notes, testsFound };
}

/**
 * Open issues with the suggestion labels, each checked for a linked pull request, best first. Only the best few are
 * checked, since each check is a request; an issue not checked is not offered.
 */
async function readIssues(options: SuggestFirstTasksOptions, notes: string[], now: number): Promise<SuggestionIssue[]> {
	const leftOut = (why: string) => notes.push(`open issues are not among these: ${why}`);
	if (!options.github) {
		leftOut("origin is not a GitHub repository");
		return [];
	}
	const token = await resolveGitHubToken(options.env, options.ghToken).catch(() => undefined);
	if (!token) {
		leftOut("no GitHub token (set GH_TOKEN or GITHUB_TOKEN, or run `gh auth login`)");
		return [];
	}
	const signal = AbortSignal.timeout(options.githubTimeoutMs ?? GITHUB_TIMEOUT_MS);
	const byNumber = new Map<number, IssueDetails>();
	try {
		for (const label of SUGGESTION_LABELS) {
			for (const issue of await listRecentIssuesWithLabel(token.token, options.github, label, {
				api: options.api,
				signal,
			})) {
				byNumber.set(issue.number, issue);
			}
		}
	} catch (error) {
		leftOut(`GitHub could not be read (${error instanceof Error ? error.message : String(error)})`);
		return [];
	}
	const ranked = [...byNumber.values()].sort((a, b) => issueScore(b, now) - issueScore(a, now) || a.number - b.number);
	const checked: SuggestionIssue[] = [];
	for (const issue of ranked.slice(0, MAX_LINK_CHECKS)) {
		try {
			// Past the deadline, an issue's links are unknown, so it is left out like any whose links cannot be read.
			const linked = await linkedPullRequest(token.token, options.github, issue.number, {
				api: options.api,
				signal,
			});
			checked.push(linked ? { ...issue, linked } : issue);
		} catch {
			checked.push({ ...issue, linkUnknown: true });
		}
		if (checked.filter((entry) => !entry.linked && !entry.linkUnknown).length === SUGGESTION_COUNT) break;
	}
	return checked;
}

/** The repository's tracked files (`git ls-files`), or undefined when git cannot list them. */
async function trackedFiles(repo: string): Promise<string[] | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["ls-files", "-z"], { cwd: repo, maxBuffer: 256 * 1024 * 1024 });
		return stdout.split("\0").filter(Boolean);
	} catch {
		return undefined;
	}
}

/** How many lines each file that could be a coverage gap has: LOGIN_BUILD §6 takes files under 500 lines. */
async function coverageFileLines(
	repo: string,
	coverage: CoverageReport,
	tracked: ReadonlySet<string> | undefined,
): Promise<Map<string, number>> {
	const lines = new Map<string, number>();
	for (const file of coverage.files) {
		if (file.lines === 0 || file.covered / file.lines >= COVERAGE_GAP) continue;
		if (tracked && !tracked.has(file.path)) continue;
		const text = await readFile(join(repo, file.path), "utf8").catch(() => undefined);
		if (text !== undefined) lines.set(file.path, text.split("\n").length);
	}
	return lines;
}

// ── Shared ──

function unverified(setup: SetupRecord | undefined, field: UnverifiedCommand["field"]): UnverifiedCommand[] {
	return (setup?.unverified ?? []).filter((command) => command.field === field);
}

/** A file a finding names, when it is one of the repository's; any file when the tracked list is not known. */
function knownFile(file: string | undefined, tracked: ReadonlySet<string> | undefined): string | undefined {
	if (!file) return undefined;
	return !tracked || tracked.has(file) ? file : undefined;
}

/** ` on main at 1a2b3c4d5e`, or nothing when the record does not say. */
function describeSetupRun(setup: SetupRecord | undefined): string {
	if (!setup?.base) return "";
	return ` on ${setup.base}${setup.commit ? ` at ${setup.commit.slice(0, 10)}` : ""}`;
}
