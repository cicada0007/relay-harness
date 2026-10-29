/**
 * THE TASK'S CONTRACT (D-100's amendment of 30 Oct 2026, E4): before any arm starts, Understand writes down what done
 * means, R1 to Rn, with what it assumed. The person reads it on the task's card (C03, T06) and may edit it (T07); the
 * verifier then holds every attempt to exactly this list (D-99), so the requirements on the card are the ones in the
 * proof.
 *
 * One model call, on the verifier's tier (strong) since the verifier is held to what it writes, shown the request, the
 * person's own done criteria when the queue has them, the repository's lessons that bear on the task, and the files the
 * request touches with their line numbers. A requirement the request does not state is kept only as `inferred`, with
 * the file and line that shows it (`upload.ts:31`) when the model gives one Relay showed it; otherwise its source is
 * the file, or "the repository".
 */

import { type Checked, isSecretPath, oneLine } from "@relay/supervisor";
import type { RequirementSpec } from "../types.js";
import type { RepoFacts, TouchedArea } from "./rules.js";

export const CONTRACT_SYSTEM_PROMPT = [
	"You write down what done means for a coding request, before anyone works on it. Relay will hold every attempt at the request to exactly this list, with tests it runs itself on a clean copy, and the person reads the list and may change it before work starts.",
	"A requirement is one thing the finished change must do that a test or a reviewer can check: a name, a signature, an option or flag, the exact wording of a message or an output line, a format, a number, a default, an order, an error to raise, a file to write and what it must hold, the expected result of an example, or a behaviour the request asks for. Write each as one short line a test could show, with the numbers and names the request gives, in the request's own words.",
	'Add a requirement the request does not state only when the code you are shown makes it necessary for the request to be met (the handler also serves anonymous users, so they need the limit too). Mark it "inferred": true and give where the code shows it as "source": "<path>:<line>", a path and line number from the files shown.',
	"Leave out what any change must do anyway (keep the tests passing, follow the code's style) and anything neither the request nor the code asks for. List the most important first.",
	"Also list your assumptions: what you took for granted that the request does not say and the code does not settle, one short line each, at most four. Say nothing about how to build it.",
	'Answer with one JSON object and nothing else: {"requirements": [{"text": "<requirement>", "inferred": false}, {"text": "<requirement>", "inferred": true, "source": "<path>:<line>"}], "assumptions": ["<assumption>"]}.',
].join("\n");

/** What the contract call is shown. */
export interface ContractRequest {
	request: string;
	/** The person's own done criteria, from the queue (the Decider's), which are requirements as they are. */
	doneCriteria?: readonly string[];
	/** The repository's lessons that bear on the task, accepted by the person. */
	lessons?: readonly string[];
	/** The files the request touches, with their text at the task's commit. */
	files: readonly ShownFile[];
	/** The most requirements to list (relay.arch's `verify.maxRequirements`). */
	max: number;
}

export interface ShownFile {
	path: string;
	content: string;
}

/** The contract as the model wrote it, checked. */
export interface ContractAnswer {
	requirements: RequirementSpec[];
	assumptions: string[];
}

/** How much of the repository the contract call is shown. */
const MAX_FILES = 6;
const MAX_FILE_CHARS = 12_000;
const MAX_FILES_CHARS = 40_000;
const MAX_REQUEST_CHARS = 20_000;
const MAX_REQUIREMENT_CHARS = 300;
const MAX_ASSUMPTIONS = 4;
export const CONTRACT_MAX_TOKENS = 3_000;

/** The files the contract call is shown: the ones the request names first, then those its names are in, never secrets. */
export async function contractFiles(area: TouchedArea | undefined, facts: RepoFacts): Promise<ShownFile[]> {
	if (!area || !facts.read) return [];
	const paths = [...new Set([...area.named, ...area.files])].filter((path) => !isSecretPath(path, []));
	const shown: ShownFile[] = [];
	let total = 0;
	for (const path of paths) {
		if (shown.length >= MAX_FILES || total >= MAX_FILES_CHARS) break;
		const content = await facts.read(path).catch(() => undefined);
		if (content === undefined || content.includes("\u0000")) continue;
		const room = Math.min(MAX_FILE_CHARS, MAX_FILES_CHARS - total);
		const kept = content.length > room ? content.slice(0, room) : content;
		shown.push({ path, content: kept });
		total += kept.length;
	}
	return shown;
}

/** The contract call's request: the request, the person's done criteria, the lessons, and the files with line numbers. */
export function buildContractRequest(input: ContractRequest): string {
	const request = input.request.trim();
	return [
		`The request:\n<request>\n${request.length > MAX_REQUEST_CHARS ? `${request.slice(0, MAX_REQUEST_CHARS - 3)}...` : request}\n</request>`,
		...(input.doneCriteria && input.doneCriteria.length > 0
			? [
					`The person already said done means these, so each is a requirement as it is:\n${input.doneCriteria.map((line) => `- ${oneLine(line)}`).join("\n")}`,
				]
			: []),
		...(input.lessons && input.lessons.length > 0
			? [
					`Lessons this repository's person accepted, which the work must keep to:\n${input.lessons.map((line) => `- ${line}`).join("\n")}`,
				]
			: []),
		input.files.length > 0
			? `The files the request touches, at the commit work starts from, each line with its number:\n\n${input.files.map(numberedFile).join("\n\n")}`
			: "No file of the repository was found that the request names.",
		`List at most ${input.max} requirements.`,
	].join("\n\n");
}

function numberedFile(file: ShownFile): string {
	const lines = file.content.split("\n");
	const width = String(lines.length).length;
	return `<file path="${file.path}">\n${lines.map((line, index) => `${String(index + 1).padStart(width)}| ${line}`).join("\n")}\n</file>`;
}

/**
 * Reads `{"requirements": [...], "assumptions": [...]}`: at most `max` requirements, repeats dropped, numbered R1 to Rn.
 * An inferred one's source is kept as `path:line` only when Relay showed that file and it has that line; otherwise the
 * file alone when it was shown, else "the repository".
 */
export function checkContractAnswer(value: unknown, max: number, shown: readonly ShownFile[]): Checked<ContractAnswer> {
	if (!isRecord(value) || !Array.isArray(value.requirements)) {
		return { ok: false, problems: ['The answer must be one JSON object with a "requirements" list.'] };
	}
	const lines = new Map(shown.map((file) => [file.path, file.content.split("\n").length]));
	const seen = new Set<string>();
	const requirements: RequirementSpec[] = [];
	for (const entry of value.requirements) {
		const raw =
			typeof entry === "string" ? entry : isRecord(entry) && typeof entry.text === "string" ? entry.text : "";
		const text = cutText(raw.replace(/\s+/gu, " ").trim(), MAX_REQUIREMENT_CHARS);
		if (!text || seen.has(text.toLowerCase())) continue;
		seen.add(text.toLowerCase());
		const inferred = isRecord(entry) && entry.inferred === true;
		const spec: RequirementSpec = { id: `R${requirements.length + 1}`, text };
		if (inferred) spec.inferred = { source: sourceOf(isRecord(entry) ? entry.source : undefined, lines) };
		requirements.push(spec);
		if (requirements.length >= max) break;
	}
	const assumptions = Array.isArray(value.assumptions)
		? [
				...new Set(
					value.assumptions
						.filter((item): item is string => typeof item === "string")
						.map((item) => cutText(oneLine(item), MAX_REQUIREMENT_CHARS))
						.filter(Boolean),
				),
			].slice(0, MAX_ASSUMPTIONS)
		: [];
	return { ok: true, value: { requirements, assumptions } };
}

/** `path:line` when the file was shown and has the line, the file when it was shown, else "the repository". */
function sourceOf(value: unknown, lines: ReadonlyMap<string, number>): string {
	const text = typeof value === "string" ? value.trim().replace(/^\.\//u, "") : "";
	const match = /^(.+?):(\d+)(?:[-–]\d+)?$/u.exec(text);
	const path = match?.[1] ?? text;
	const count = lines.get(path);
	if (count === undefined) return "the repository";
	const line = match?.[2] ? Number(match[2]) : undefined;
	return line !== undefined && line >= 1 && line <= count ? `${path}:${line}` : path;
}

/** The person's own done criteria as requirements, when no model wrote any: stated, never inferred. */
export function requirementsFromCriteria(criteria: readonly string[], max: number): RequirementSpec[] {
	return [...new Set(criteria.map((line) => cutText(oneLine(line), MAX_REQUIREMENT_CHARS)).filter(Boolean))]
		.slice(0, max)
		.map((text, index) => ({ id: `R${index + 1}`, text }));
}

function cutText(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
