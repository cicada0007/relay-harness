/**
 * The request check (D-75). When a task's session says the task is done and its checks pass, the task's own model reads
 * the request, the task and the task's changes, and lists the details the request states exactly that the changes leave
 * out or build differently. The session is sent back with that list, at most `MAX_REQUEST_CHECKS` times an attempt.
 *
 * It runs on every plan and route, with or without a Decider, and it never stops a task: a check that cannot run, or
 * whose answer cannot be used, is skipped, and the work goes to verification as it is.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Checked, Task } from "@relay/supervisor";
import { RELAY_ARCH } from "../arch/relay-arch.generated.js";
import { askForJson, type DeciderAnswer, type DeciderCall } from "./decider.js";
import { taskText } from "./task-text.js";

const execFileAsync = promisify(execFile);

/** Checks in one attempt. Each one that finds something sends the session back once. From relay.arch (D-91). */
export const MAX_REQUEST_CHECKS = RELAY_ARCH.queue.requestCheck.maxChecks;
/** The most unmet details one check sends back, so a send-back stays a short list. */
export const MAX_UNMET = RELAY_ARCH.queue.requestCheck.maxUnmet;
/** How much of the task's diff the check reads. */
export const REQUEST_CHECK_DIFF_CHARS = RELAY_ARCH.queue.requestCheck.diffChars;
const MAX_REQUEST_CHARS = 200_000;
const MAX_BRIEF_CHARS = 12_000;
const REQUEST_CHECK_MAX_TOKENS = 32_000;
/** Generated files whose diffs say nothing about the request and would crowd out the code's. */
const LOCK_FILES = [
	"package-lock.json",
	"npm-shrinkwrap.json",
	"yarn.lock",
	"pnpm-lock.yaml",
	"bun.lockb",
	"Cargo.lock",
	"poetry.lock",
	"uv.lock",
	"Pipfile.lock",
	"go.sum",
	"composer.lock",
	"Gemfile.lock",
];

export const REQUEST_CHECK_SYSTEM_PROMPT = [
	"You check one task of an unattended coding queue before it goes to verification. A coding agent worked the task in its own git branch, says it is done, and the repository's tests, lint and build pass. You are shown the request the task came from, the task, the other tasks planned from the same request, and the task's changes as a diff against where its branch started.",
	"Check this task's part of the request detail by detail:",
	"1. Take every detail this task's part of the request states exactly: a name, a signature, an option or flag, the exact wording of a message or an output line, a format or byte layout, a number, a default, an order, an error to raise, a file to write and what it must hold, the types a value may have, and the expected result of each example. Leave out what the other tasks cover.",
	"2. For each detail, find the code in the diff that does it and read it against the request's words as a reviewer who signs it off would: wording character by character, every case the request names, every type it allows.",
	'3. Give each detail a verdict: "met"; "not met", when the code in the diff does something else or leaves out a case the request names; or "unsure", when that code is not in the diff, or the request can be read more than one way.',
	`Answer with one JSON object and nothing else: {"details": [{"requirement": "<the request's own words>", "verdict": "met" | "not met" | "unsure", "problem": "<for not met: what the code does instead, naming it, in one sentence>"}]}.`,
	'Only "not met" sends the work back to the agent, so give it only when the diff shows the difference.',
].join("\n");

/** A detail of the request the changes may not meet, as the check names it. */
export interface UnmetRequirement {
	/** The request's own words for the detail. */
	requirement: string;
	/** What the changes do instead. */
	problem: string;
}

export interface RequestCheckInput {
	/** The whole request the task came from, or the task's own brief. */
	request: string;
	task: Task;
	/** The other tasks planned from the same request (D-47). What they cover is not missing from this one. */
	plannedWith?: readonly Pick<Task, "id" | "title" | "doneCriteria">[];
	/** The task's changes against its base, uncommitted ones included. */
	diff: string;
}

/** Asks the task's model which of the request's stated details the task's changes do not meet. */
export async function checkRequest(
	call: DeciderCall,
	input: RequestCheckInput,
): Promise<DeciderAnswer<UnmetRequirement[]>> {
	return askForJson(
		call,
		REQUEST_CHECK_SYSTEM_PROMPT,
		buildRequestCheckRequest(input),
		REQUEST_CHECK_MAX_TOKENS,
		checkUnmet,
	);
}

export function buildRequestCheckRequest(input: RequestCheckInput): string {
	const { task } = input;
	return requestCheckText({
		request: input.request,
		id: task.id,
		title: task.title,
		text: taskText(task),
		...(input.plannedWith ? { plannedWith: input.plannedWith } : {}),
		diff: input.diff,
	});
}

/**
 * The request check's question, from plain parts (D-115): the verifier asks it of every attempt of a meta-harness task,
 * which has the task's text and the other tasks' titles but no queue task of its own.
 */
export function requestCheckText(input: {
	/** The whole request the task came from, or the task's own text. */
	request: string;
	id: string;
	title: string;
	/** The task's own text; shown only when it is not the whole request. */
	text: string;
	plannedWith?: readonly Pick<Task, "id" | "title" | "doneCriteria">[];
	diff: string;
}): string {
	const { text } = input;
	const others = input.plannedWith ?? [];
	return [
		`The request:\n<request>\n${cut(input.request.trim(), MAX_REQUEST_CHARS)}\n</request>`,
		...(text.trim() === input.request.trim()
			? []
			: [`The task, ${input.id} "${input.title}":\n<task>\n${cut(text, MAX_BRIEF_CHARS)}\n</task>`]),
		...(others.length > 0
			? [
					`The other tasks planned from this request, which cover the rest of it:\n${cut(
						others
							.map(
								(other) =>
									`- ${other.id} "${other.title}"${other.doneCriteria?.length ? `, done when: ${other.doneCriteria.join("; ")}` : ""}`,
							)
							.join("\n"),
						MAX_BRIEF_CHARS,
					)}`,
				]
			: []),
		`The task's changes:\n<diff>\n${input.diff}\n</diff>`,
	].join("\n\n");
}

/**
 * Checks the answer, `{"details": [{"requirement", "verdict", "problem"}]}`, and keeps the details it says are not met.
 * Past `MAX_UNMET` of them, the first ones are kept.
 */
export function checkUnmet(value: unknown): Checked<UnmetRequirement[]> {
	if (!isRecord(value) || !Array.isArray(value.details)) {
		return { ok: false, problems: ['The answer must be one JSON object with a "details" list.'] };
	}
	const unmet: UnmetRequirement[] = [];
	const problems: string[] = [];
	value.details.forEach((entry, index) => {
		const field = (name: string) =>
			isRecord(entry) && typeof entry[name] === "string" ? (entry[name] as string).trim() : "";
		const verdict = field("verdict").toLowerCase();
		if (!field("requirement") || !VERDICTS.includes(verdict)) {
			problems.push(
				`details[${index}] must have a non-empty "requirement" and a "verdict" of ${VERDICTS.join(", ")}.`,
			);
			return;
		}
		if (verdict !== "not met") {
			return;
		}
		if (!field("problem")) {
			problems.push(`details[${index}] is not met, so it must say what the code does instead in "problem".`);
			return;
		}
		unmet.push({ requirement: field("requirement"), problem: field("problem") });
	});
	return problems.length > 0 ? { ok: false, problems } : { ok: true, value: unmet.slice(0, MAX_UNMET) };
}

const VERDICTS = ["met", "not met", "unsure"];

/** The prompt that sends a claim of done back to the session with what the check found (D-75). */
export function requestSendBackText(unmet: readonly UnmetRequirement[]): string {
	return [
		"Before your work goes to verification, a check of your changes against the request found details they may not meet:",
		unmet.map((entry) => `- "${entry.requirement}": ${entry.problem}`).join("\n"),
		"For each one, read that part of the request again. Where your changes leave it out or build it differently, change them to match the request exactly, keeping the existing tests passing. Where they already meet it, change nothing for it. Then run the checks again, and stop when they pass.",
	].join("\n\n");
}

/** Tests, then docs, go last in the diff the check reads, so a diff cut short keeps the code (D-75). */
const TEST_PATHS = [
	"**/test/**",
	"**/tests/**",
	"**/__tests__/**",
	"**/*.test.*",
	"**/*.spec.*",
	"**/test_*.py",
	"**/*_test.py",
	"**/*_test.go",
];
const DOC_PATHS = ["**/*.md", "**/*.rst", "**/*.txt"];

/**
 * The worktree's changes against `base` as a diff, new files included, cut to `maxChars`: the code first, then docs,
 * then tests. It stages into a throwaway index, so the worktree and its own index are left as they are. Lock files are
 * left out.
 */
export async function describeTaskDiff(
	cwd: string,
	base: string | undefined,
	maxChars = REQUEST_CHECK_DIFF_CHARS,
	signal?: AbortSignal,
): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "relay-request-check-"));
	const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
	const pathspec = (globs: readonly string[]) => globs.map((glob) => `:(glob)${glob}`);
	const excluding = (globs: readonly string[]) => globs.map((glob) => `:(exclude,glob)${glob}`);
	const locks = excluding(LOCK_FILES.map((file) => `**/${file}`));
	try {
		await git(cwd, ["read-tree", "HEAD"], env, signal);
		await git(cwd, ["add", "-A", "--", "."], env, signal);
		const diff = (paths: string[]) =>
			git(cwd, ["diff", "--cached", "--no-renames", "--no-color", base ?? "HEAD", "--", ...paths], env, signal);
		const parts = [
			await diff([".", ...excluding(TEST_PATHS), ...excluding(DOC_PATHS), ...locks]),
			await diff([...pathspec(DOC_PATHS), ...excluding(TEST_PATHS), ...locks]),
			await diff([...pathspec(TEST_PATHS), ...locks]),
		];
		const output = parts.filter(Boolean).join("\n");
		return output.length > maxChars
			? `${output.slice(0, maxChars)}\n[${output.length - maxChars} more characters of the diff are left out]`
			: output;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		env,
		timeout: 30_000,
		maxBuffer: 64 * 1024 * 1024,
		...(signal ? { signal } : {}),
	});
	return stdout.trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cut(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}
