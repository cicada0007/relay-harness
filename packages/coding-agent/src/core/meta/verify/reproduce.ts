/**
 * REPRODUCE FIRST (D-99). For a bug, before any attempt is read, the verifier's model writes one failing test from the
 * request alone. It is laid over the base commit and run on a clean copy: a test that passes there does not show the
 * bug and is not used, and one that fails is shown, with what it printed, to the model once more, which says whether it
 * fails because of the bug or because the test itself is wrong. A test that passes both is run on every attempt, and an
 * attempt is proven only if it passes there.
 *
 * A test an arm that works test first (strategy `reproduce-first`) wrote is taken from its change and held to the same:
 * it must fail on the base commit, for the bug, and then it is run on every attempt the same way. Every test that is
 * not used is said, with why.
 */

import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { guardProposal } from "@relay/supervisor";
import type { FinishedAttempt, ReproducingTest, VerifierCheck } from "../types.js";
import { ask, cut, isRecord, tail, text, type VerifyContext } from "./context.js";
import { diffFiles, type FileOverlay, grepAtCommit, listAtCommit, overlayCommit, readAtCommit } from "./git.js";
import { ending, outputOf, runClean, runOf } from "./machine.js";

export const REPRODUCE_SYSTEM_PROMPT = [
	"You write one test that shows a reported bug, before anyone tries to fix it. You are shown the bug report, the project's check commands and some of the repository's files as they are now. You are not shown any fix.",
	"Write one new test file, in the project's own test framework and style, that fails on the code as it is now because of the bug, and will pass once the bug is fixed as the report asks. Test only what the report says, through names the code has now: never a name a fix might add. Assert the behaviour the report expects, so that the failure shows the bug and not an error in the test.",
	"Give the one shell command that runs only this test file with the project's own installed tools, run from the folder the project's checks run in. It is one line, joins commands only with `&&`, and downloads, installs and writes nothing outside the repository.",
	'Answer with one JSON object and nothing else: {"path": "<the new file, from the repository root>", "content": "<the whole file>", "command": "<the command>"}, or {"none": "<why, in one sentence>"} when the report describes nothing a test can check.',
].join("\n");

export const REPRODUCE_JUDGE_SYSTEM_PROMPT = [
	"A test was written to show a reported bug before anyone tried to fix it, and run on the code as it is now. It failed. You are shown the bug report, the test and the end of what it printed.",
	"Say whether it failed because of the bug the report describes, or because the test itself is wrong: it cannot import or call what it tests, has a syntax or setup error, expects a name or a behaviour the report does not give, or fails for a reason the report does not describe.",
	'Answer with one JSON object and nothing else: {"verdict": "shows the bug" | "test is wrong", "why": "<one sentence, naming what in the output shows it>"}.',
].join("\n");

export const TEST_COMMAND_SYSTEM_PROMPT = [
	"You are shown a project's check commands, its manifest and test files someone added or changed. Give the one shell command that runs only these test files with the project's own installed tools, run from the folder the project's checks run in.",
	"It is one line, joins commands only with `&&`, and downloads, installs and writes nothing outside the repository.",
	'Answer with one JSON object and nothing else: {"command": "<the command>"}.',
].join("\n");

const WRITE_MAX_TOKENS = 16_000;
const JUDGE_MAX_TOKENS = 1_500;
const COMMAND_MAX_TOKENS = 1_000;
const MAX_FILES_LISTED = 400;
const MAX_FILE_CHARS = 12_000;
const MAX_CONTEXT_CHARS = 60_000;
const MAX_TEST_CHARS = 60_000;
const MAX_ARM_TEST_FILES = 3;
const MAX_NAMED_FILES = 6;
const MAX_EXAMPLE_TESTS = 2;
const BASE_OUTPUT_CHARS = 2_000;
const JUDGED_OUTPUT_CHARS = 6_000;
/** The files that say how a project runs its tests, the first one found. */
const MANIFESTS = [
	"package.json",
	"pyproject.toml",
	"setup.cfg",
	"Cargo.toml",
	"go.mod",
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	"Gemfile",
	"composer.json",
	"Makefile",
];
/** Exit codes a shell gives when it could not run the command at all. */
const NOT_RUN_CODES = new Set([126, 127]);

/** The tests every attempt is run against, and why any test that was written or found is not used. */
export interface Reproduction {
	tests: ReproducingTest[];
	notes: string[];
}

/** How a reproducing test is named in a check and on the pull request. */
export function reproducingTestName(test: Pick<ReproducingTest, "by">): string {
	return test.by === "verifier" ? "the test written from the request" : `the test ${test.by} wrote first`;
}

const TEST_PATH =
	/(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|Test\.(java|kt)$/u;

/** Whether a path is a test file by the usual layouts. */
export function isTestPath(path: string): boolean {
	return TEST_PATH.test(path);
}

/** The reproducing tests for a bug, checked against the base commit. Nothing for any other kind of task. */
export async function prepareReproduction(
	ctx: VerifyContext,
	attempts: readonly FinishedAttempt[],
): Promise<Reproduction> {
	const reproduction = await verifierReproduction(ctx);
	for (const attempt of attempts) {
		const own = await armReproduction(ctx, attempt, reproduction.tests.length + reproduction.notes.length);
		reproduction.tests.push(...own.tests);
		reproduction.notes.push(...own.notes);
	}
	return reproduction;
}

/**
 * The verifier's own reproducing test for a bug, written from the request before any attempt is read and checked on
 * the base commit; or why there is none. Round 3 (25 Oct 2026): made apart from the arms' own tests, so it can be made
 * while the arms still work.
 */
export async function verifierReproduction(ctx: VerifyContext): Promise<Reproduction> {
	const reproduction: Reproduction = { tests: [], notes: [] };
	if (ctx.profile.kind !== "bug") return reproduction;
	if (!ctx.profile.runnable.ok) {
		reproduction.notes.push(
			`No reproducing test was run: the project's checks do not run in a clean machine${ctx.profile.runnable.why ? ` (${ctx.profile.runnable.why})` : ""}.`,
		);
		return reproduction;
	}
	const written = await writeTest(ctx);
	if (written.ok) await tryOnBase(ctx, written.value, reproduction);
	else reproduction.notes.push(`No test was written from the request: ${written.why}.`);
	return reproduction;
}

/**
 * The test an arm that works test first wrote, checked on the base commit as the verifier's own is; or why it is not
 * used. Nothing for any other arm, or any other kind of task. `before` is how many tests and notes came before it, so
 * each base run's clean copy has a name of its own. Round 3 (25 Oct 2026): taken as soon as the arm ends.
 */
export async function armReproduction(ctx: VerifyContext, attempt: FinishedAttempt, before = 0): Promise<Reproduction> {
	const reproduction: Reproduction = { tests: [], notes: [] };
	if (ctx.profile.kind !== "bug" || !ctx.profile.runnable.ok) return reproduction;
	if (attempt.arm.strategy !== "reproduce-first" || !attempt.diff.trim()) return reproduction;
	const found = await armTest(ctx, attempt);
	if (found.ok) await tryOnBase(ctx, found.value, reproduction, before);
	else reproduction.notes.push(`${attempt.arm.id} worked test first, but ${found.why}.`);
	return reproduction;
}

/** Runs one reproducing test on an attempt's commit, as a check. */
export async function checkReproduction(
	ctx: VerifyContext,
	test: ReproducingTest,
	head: string,
	label: string,
): Promise<VerifierCheck> {
	const name = reproducingTestName(test);
	let commit: string;
	try {
		commit = await overlayCommit(ctx.task.repoDir, head, `relay verify: ${name}`, test.files, ctx.signal);
	} catch (error) {
		ctx.signal?.throwIfAborted();
		return {
			name,
			kind: "reproduce",
			passed: null,
			detail: `it could not be laid over this attempt: ${messageOf(error)}`,
		};
	}
	const run = await runClean(ctx, label, commit, [test.command], true);
	if (!run.ran) {
		return {
			name,
			kind: "reproduce",
			passed: run.preparationFailed ? false : null,
			detail: `\`${test.command}\` did not run: ${run.why}`,
		};
	}
	const result = runOf(run.result, test.command);
	if (!result) return { name, kind: "reproduce", passed: null, detail: `\`${test.command}\` did not run` };
	const passed = ending(result) === "passed";
	return {
		name,
		kind: "reproduce",
		passed,
		detail: passed
			? `\`${test.command}\` passed with ${filesWords(test.files)} laid over this attempt`
			: `\`${test.command}\` ${ending(result)} with ${filesWords(test.files)} laid over this attempt:\n${outputOf(result)}`,
	};
}

/** A test someone wrote or an arm left, before it is checked on the base commit. */
interface Candidate {
	by: string;
	files: FileOverlay[];
	command: string;
}

async function tryOnBase(
	ctx: VerifyContext,
	candidate: Candidate,
	reproduction: Reproduction,
	before = 0,
): Promise<void> {
	const who = reproducingTestName(candidate);
	const Who = `${who.charAt(0).toUpperCase()}${who.slice(1)}`;
	const guard = guardProposal(candidate.command);
	if (guard) {
		reproduction.notes.push(`${Who} is not used: its command \`${candidate.command}\` may not run, as ${guard}.`);
		return;
	}
	const index = before + reproduction.tests.length + reproduction.notes.length + 1;
	let commit: string;
	try {
		commit = await overlayCommit(
			ctx.task.repoDir,
			ctx.task.baseCommit,
			`relay verify: ${who} on the base commit`,
			candidate.files,
			ctx.signal,
		);
	} catch (error) {
		ctx.signal?.throwIfAborted();
		reproduction.notes.push(`${Who} could not be laid over the base commit, so it is not used: ${messageOf(error)}.`);
		return;
	}
	const run = await runClean(ctx, `repro${index}-base`, commit, [candidate.command], true);
	if (!run.ran) {
		reproduction.notes.push(`${Who} could not be run on the base commit, so it is not used: ${run.why}.`);
		return;
	}
	const result = runOf(run.result, candidate.command);
	if (!result || result.timedOut || (result.exitCode !== null && NOT_RUN_CODES.has(result.exitCode))) {
		const how = result ? ending(result) : "did not run";
		reproduction.notes.push(
			`${Who} could not run on the base commit (\`${candidate.command}\` ${how}), so it is not used.`,
		);
		return;
	}
	if (ending(result) === "passed") {
		reproduction.notes.push(`${Who} passes on the base commit, so it does not show the bug and is not used.`);
		return;
	}
	const judged = await ask(
		ctx,
		REPRODUCE_JUDGE_SYSTEM_PROMPT,
		[
			`The bug, as reported:\n<request>\n${ctx.task.request.trim()}\n</request>`,
			...candidate.files.map((file) => `<file path="${file.path}">\n${cut(file.content, MAX_TEST_CHARS)}\n</file>`),
			`The command: \`${candidate.command}\`, which ${ending(result)}. The end of what it printed:\n<output>\n${tail(result.output, JUDGED_OUTPUT_CHARS)}\n</output>`,
		].join("\n\n"),
		JUDGE_MAX_TOKENS,
		checkJudgement,
	);
	if (judged.ok && !judged.value.showsBug) {
		reproduction.notes.push(
			`${Who} fails on the base commit for another reason, so it is not used: ${sentence(judged.value.why || "the check gave no reason")}`,
		);
		return;
	}
	if (!judged.ok) {
		reproduction.notes.push(
			`${Who} fails on the base commit, but whether it fails for the bug could not be checked, so it is not used: ${judged.why}.`,
		);
		return;
	}
	reproduction.tests.push({
		by: candidate.by,
		files: candidate.files,
		command: candidate.command,
		baseOutput: tail(result.output, BASE_OUTPUT_CHARS),
	});
}

/** The verifier's own test, from the request and the repository at the base commit alone. */
async function writeTest(ctx: VerifyContext) {
	const { repoDir, baseCommit } = ctx.task;
	const tracked = await listAtCommit(repoDir, baseCommit, ctx.signal);
	const request = [
		`The bug, as reported:\n<request>\n${ctx.task.request.trim()}\n</request>`,
		checksLine(ctx),
		await repositoryContext(ctx, tracked),
	].join("\n\n");
	const asked = await ask(ctx, REPRODUCE_SYSTEM_PROMPT, request, WRITE_MAX_TOKENS, checkWrittenTest);
	if (!asked.ok) return asked;
	if ("none" in asked.value)
		return { ok: false as const, why: `the model found nothing a test can check (${asked.value.none})` };
	const { path, content, command } = asked.value;
	if (tracked.includes(path)) {
		return { ok: false as const, why: `the model's test would replace ${path}, a file the base commit already has` };
	}
	return { ok: true as const, value: { by: "verifier", files: [{ path, content }], command } };
}

/** The test files an arm that works test first added or changed, and the command that runs them. */
async function armTest(ctx: VerifyContext, attempt: FinishedAttempt) {
	const paths = diffFiles(attempt.diff)
		.filter((file) => !file.deleted && isTestPath(file.path))
		.map((file) => file.path)
		.slice(0, MAX_ARM_TEST_FILES);
	if (paths.length === 0)
		return { ok: false as const, why: "its change has no test file, so it gives no reproducing test" };
	const files: FileOverlay[] = [];
	for (const path of paths) {
		const content = await readFile(join(attempt.worktree, path), "utf8").catch(() => undefined);
		if (content === undefined) return { ok: false as const, why: `its test ${path} could not be read` };
		files.push({ path, content });
	}
	const manifest = await readFirstAt(ctx.task.repoDir, ctx.task.baseCommit, MANIFESTS, ctx.signal);
	const asked = await ask(
		ctx,
		TEST_COMMAND_SYSTEM_PROMPT,
		[
			checksLine(ctx),
			...(manifest
				? [`The repository's ${manifest.path}:\n<file>\n${cut(manifest.content, MAX_FILE_CHARS)}\n</file>`]
				: []),
			...files.map((file) => `<file path="${file.path}">\n${cut(file.content, MAX_FILE_CHARS)}\n</file>`),
		].join("\n\n"),
		COMMAND_MAX_TOKENS,
		checkCommand,
	);
	if (!asked.ok)
		return { ok: false as const, why: `the command that runs its test could not be found, as ${asked.why}` };
	return { ok: true as const, value: { by: attempt.arm.id, files, command: asked.value } };
}

function checksLine(ctx: VerifyContext): string {
	const checks = [...new Set([...ctx.profile.runnable.checks, ...ctx.commands.gates])];
	const where = ctx.commands.workingDirectory
		? `from \`${ctx.commands.workingDirectory}\` in the repository`
		: "from the repository root";
	return checks.length > 0
		? `The project's checks run ${where}: ${checks.map((check) => `\`${check}\``).join(", ")}. Paths of files are from the repository root.`
		: `The project names no check commands. Commands run ${where}; paths of files are from the repository root.`;
}

/**
 * What the test writer is shown of the repository at the base commit: its AGENTS.md or CLAUDE.md and manifest, its
 * tracked files, the files the request names or whose code holds a name the request writes as code, and an existing
 * test or two as examples of the project's own.
 */
async function repositoryContext(ctx: VerifyContext, tracked: readonly string[]): Promise<string> {
	const { repoDir, baseCommit, request } = ctx.task;
	const signal = ctx.signal;
	const sections: string[] = [];
	const guide = await readFirstAt(repoDir, baseCommit, ["AGENTS.md", "CLAUDE.md"], signal);
	if (guide)
		sections.push(`The repository's ${guide.path}:\n<context>\n${cut(guide.content, MAX_FILE_CHARS)}\n</context>`);
	const manifest = await readFirstAt(repoDir, baseCommit, MANIFESTS, signal);
	if (manifest)
		sections.push(`The repository's ${manifest.path}:\n<file>\n${cut(manifest.content, MAX_FILE_CHARS)}\n</file>`);
	const listed = tracked.slice(0, MAX_FILES_LISTED);
	sections.push(
		`${listed.length < tracked.length ? `The first ${listed.length} of the ${tracked.length} tracked files:` : "The tracked files:"}\n${listed.join("\n") || "(none)"}`,
	);
	const named = tracked.filter((path) => request.includes(path) || mentionsName(request, basename(path)));
	// A name the request writes as code, such as `expired` in `expired(0, 60)`.
	const code = [...request.matchAll(/`([A-Za-z_][\w.]*)[^`\n]{0,200}`/gu)]
		.map((match) => match[1] ?? "")
		.filter((name) => name.length >= 3);
	const holding = await grepAtCommit(repoDir, baseCommit, [...new Set(code)].slice(0, 8), signal);
	const chosen = [...new Set([...named, ...holding.filter((path) => !isTestPath(path)), ...holding])].slice(
		0,
		MAX_NAMED_FILES,
	);
	const stems = chosen.map((path) => stem(path)).filter((value) => value.length >= 3);
	const tests = tracked.filter(isTestPath);
	const examples = [
		...tests.filter((path) => !chosen.includes(path) && stems.some((value) => path.includes(value))),
		...tests.filter((path) => !chosen.includes(path)),
	];
	let used = sections.reduce((sum, section) => sum + section.length, 0);
	for (const path of [...chosen, ...[...new Set(examples)].slice(0, MAX_EXAMPLE_TESTS)]) {
		const content = await readAtCommit(repoDir, baseCommit, path, signal);
		if (content === undefined) continue;
		const shown = `<file path="${path}">\n${cut(content, MAX_FILE_CHARS)}\n</file>`;
		if (used + shown.length > MAX_CONTEXT_CHARS) break;
		sections.push(shown);
		used += shown.length;
	}
	return sections.join("\n\n");
}

async function readFirstAt(repo: string, commit: string, paths: readonly string[], signal?: AbortSignal) {
	for (const path of paths) {
		const content = await readAtCommit(repo, commit, path, signal);
		if (content?.trim()) return { path, content };
	}
	return undefined;
}

function mentionsName(request: string, name: string): boolean {
	if (name.length < 4 || !name.includes(".")) return false;
	return new RegExp(`(^|[^\\w.-])${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}($|[^\\w-])`, "u").test(request);
}

function stem(path: string): string {
	return basename(path)
		.replace(/\.[^.]+$/u, "")
		.replace(/^test_|_test$|\.test$|\.spec$/u, "");
}

/** Text as a sentence that ends with a stop, so the next one in a reason starts cleanly. */
function sentence(value: string): string {
	const trimmed = value.trim();
	return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** A file path git can lay into a commit: relative, plain segments, nothing under any `.git`. */
export function isRepositoryPath(path: string): boolean {
	if (!path || path.length > 300 || path.includes("\\") || path.includes("\0")) return false;
	return path
		.split("/")
		.every((segment) => segment !== "" && segment !== "." && segment !== ".." && segment.toLowerCase() !== ".git");
}

function messageOf(error: unknown): string {
	return error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error);
}

function filesWords(files: readonly FileOverlay[]): string {
	return files.map((file) => `\`${file.path}\``).join(", ");
}

type WrittenTest = { path: string; content: string; command: string } | { none: string };

/** Reads `{"path", "content", "command"}`, or `{"none"}`. */
export function checkWrittenTest(value: unknown): { ok: true; value: WrittenTest } | { ok: false; problems: string[] } {
	if (!isRecord(value)) return { ok: false, problems: ["The answer must be one JSON object."] };
	if (text(value, "none") && !text(value, "path")) return { ok: true, value: { none: text(value, "none") } };
	const path = text(value, "path").replace(/^\.\//u, "");
	const content = typeof value.content === "string" ? value.content : "";
	const command = text(value, "command");
	const problems: string[] = [];
	if (!isRepositoryPath(path)) {
		problems.push('"path" must be a new file inside the repository, from its root.');
	}
	if (!content.trim()) problems.push('"content" must be the whole test file.');
	if (content.length > MAX_TEST_CHARS) problems.push(`"content" must be at most ${MAX_TEST_CHARS} characters.`);
	if (!command || command.includes("\n")) problems.push('"command" must be one line of shell.');
	return problems.length > 0 ? { ok: false, problems } : { ok: true, value: { path, content, command } };
}

function checkCommand(value: unknown): { ok: true; value: string } | { ok: false; problems: string[] } {
	const command = isRecord(value) ? text(value, "command") : "";
	return command && !command.includes("\n")
		? { ok: true, value: command }
		: { ok: false, problems: ['The answer must be {"command": "<one line of shell>"}.'] };
}

function checkJudgement(
	value: unknown,
): { ok: true; value: { showsBug: boolean; why: string } } | { ok: false; problems: string[] } {
	const verdict = isRecord(value) ? text(value, "verdict").toLowerCase() : "";
	if (verdict !== "shows the bug" && verdict !== "test is wrong") {
		return { ok: false, problems: ['"verdict" must be "shows the bug" or "test is wrong".'] };
	}
	return {
		ok: true,
		value: { showsBug: verdict === "shows the bug", why: isRecord(value) ? text(value, "why") : "" },
	};
}
