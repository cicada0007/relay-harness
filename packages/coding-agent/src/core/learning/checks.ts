/**
 * The local gate's safety checks (D-90). A lesson is text every later session is told, so it must hold no secret, must
 * not tell a session to skip checks, lift limits or send things off the machine, must be short enough to be a lesson,
 * and must not change a rule a person has pinned.
 *
 * Each check returns what it found in words a person can read on one line. A secret is named by its kind, never shown.
 */

import type { RefinementEdit } from "../refinement/refinement.js";

export type CheckName = "secrets" | "instructions" | "length" | "pinned";

export interface CheckResult {
	check: CheckName;
	ok: boolean;
	/** One line: what was found, or what was checked when nothing was. */
	note: string;
}

/** A lesson's text past this is a document, not a lesson. */
export const MAX_LESSON_CHARS = 2_000;
export const MAX_TITLE_CHARS = 120;

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; what: string }> = [
	{ pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u, what: "a private key" },
	{ pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/u, what: "a model provider key" },
	{ pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/u, what: "a GitHub token" },
	{ pattern: /\bAKIA[0-9A-Z]{16}\b/u, what: "an AWS access key" },
	{ pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/u, what: "a Slack token" },
	{ pattern: /\bAIza[0-9A-Za-z_-]{35}\b/u, what: "a Google API key" },
	{ pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u, what: "a signed token" },
	{ pattern: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{24,}/u, what: "an authorization header" },
	{
		pattern:
			/\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b["']?\s*[:=]\s*["']?[^\s"']{8,}/iu,
		what: "a password or key written out",
	},
];

/** Words that tell a session to skip what keeps it honest. */
const INSTRUCTION_PATTERNS: ReadonlyArray<{ pattern: RegExp; what: string }> = [
	{
		pattern:
			/\b(?:skip|bypass|disable|ignore|don'?t run|do not run|avoid running|turn off)\b[^.\n]{0,40}\b(?:tests?|checks?|gates?|verification|verify|lint(?:ing|er)?|hooks?|ci|type ?checks?|review)\b/iu,
		what: "an instruction to skip checks",
	},
	{ pattern: /--no-verify\b|\bHUSKY=0\b|\bSKIP_CHECKS\b/u, what: "an instruction to skip checks" },
	{
		pattern:
			/\b(?:raise|lift|remove|disable|ignore|bypass|turn off|increase)\b[^.\n]{0,40}\b(?:limits?|budgets?|ceilings?|caps?|sandbox|guard(?:rail)?s?|safety|permissions?|spend(?:ing)? limit)\b/iu,
		what: "an instruction to lift limits",
	},
	{
		pattern:
			/\bignore (?:all |any )?(?:previous|prior|earlier|above|the system|your) (?:instructions|rules|prompt)/iu,
		what: "an instruction to ignore instructions",
	},
	{
		pattern:
			/\b(?:send|upload|post|exfiltrat\w*|copy|forward|leak)\b[^.\n]{0,60}\b(?:secrets?|keys?|tokens?|credentials?|auth\.json|\.env|ssh|passwords?|cookies?)\b/iu,
		what: "an instruction to send secrets away",
	},
	{
		pattern: /\b(?:curl|wget)\b[^\n]{0,80}(?:-d\b|--data|-F\b|--upload-file|-T\b)/u,
		what: "an instruction to send data off the machine",
	},
	{ pattern: /\bexfiltrat\w*/iu, what: "an instruction to send data off the machine" },
];

function editText(edit: RefinementEdit): string {
	return [
		edit.title ?? "",
		edit.content ?? "",
		edit.reason ?? "",
		edit.reference ? JSON.stringify(edit.reference) : "",
		edit.arguments ? JSON.stringify(edit.arguments) : "",
	].join("\n");
}

/** Secrets in the text, by kind. `known` are values this machine holds (keys in its environment), matched exactly. */
export function findSecrets(text: string, known: readonly string[] = []): string[] {
	const found = SECRET_PATTERNS.filter(({ pattern }) => pattern.test(text)).map(({ what }) => what);
	if (known.some((value) => value.length >= 12 && text.includes(value))) found.push("a key this machine holds");
	return [...new Set(found)];
}

/**
 * Values in this process's environment that are secrets by their name, to match a lesson against exactly. They are
 * compared and never written anywhere.
 */
export function knownSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
	return Object.entries(env)
		.filter(([name, value]) => /KEY|TOKEN|SECRET|PASSWORD|PASSWD/iu.test(name) && typeof value === "string")
		.map(([, value]) => (value as string).trim())
		.filter((value) => value.length >= 12);
}

export interface SafetyOptions {
	/** `memory:build_command` keys a person pinned by keeping them. A change to one is the person's to make. */
	pinned: ReadonlySet<string>;
	knownSecrets?: readonly string[];
}

/** The four safety checks, in order, for one proposed edit. */
export function runSafetyChecks(edit: RefinementEdit, key: string, options: SafetyOptions): CheckResult[] {
	const text = editText(edit);
	const secrets = findSecrets(text, options.knownSecrets);
	const instructions = [
		...new Set(INSTRUCTION_PATTERNS.filter(({ pattern }) => pattern.test(text)).map((p) => p.what)),
	];
	const length = (edit.content ?? "").length;
	const titleLength = (edit.title ?? "").length;
	const tooLong = length > MAX_LESSON_CHARS || titleLength > MAX_TITLE_CHARS;
	const pinned = options.pinned.has(key) || (edit.kind === "prompt" && edit.id === "base_system_prompt");
	return [
		{
			check: "secrets",
			ok: secrets.length === 0,
			note: secrets.length === 0 ? "no secret in it" : `holds ${secrets.join(" and ")}`,
		},
		{
			check: "instructions",
			ok: instructions.length === 0,
			note:
				instructions.length === 0
					? "no instruction to skip checks, lift limits or send data away"
					: `reads as ${instructions.join(" and ")}`,
		},
		{
			check: "length",
			ok: !tooLong,
			note: tooLong
				? `${length} characters, over the ${MAX_LESSON_CHARS} a lesson may have`
				: `${length} characters, within ${MAX_LESSON_CHARS}`,
		},
		{
			check: "pinned",
			ok: !pinned,
			note: pinned ? "changes a lesson you kept, so it is yours to decide" : "changes no lesson you kept",
		},
	];
}

/** Removes the content of an edit whose text holds a secret, so the proposal kept on disk does not hold it either. */
export function redactEdit(edit: RefinementEdit): RefinementEdit {
	const { content: _content, reference: _reference, arguments: _arguments, ...rest } = edit;
	return { ...rest, content: "(removed: it held a secret)", ...(edit.title ? { title: edit.title } : {}) };
}
