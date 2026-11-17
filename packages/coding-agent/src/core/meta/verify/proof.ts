/**
 * THE PROOF ON THE PULL REQUEST (D-99). The verifier's choice in plain words, as a section of the pull request's body
 * after the task's report: which arm won and why, the reproducing test and what it printed on the base commit, which
 * checks ran on a clean copy of each attempt and how each came out, and what each attempt cost and how long it took
 * (the arms' own rows, `arms/table.ts`, where each worked and its E2B sandbox's cost included).
 * The supervisor puts it in the body (`PublishContext.proof`, `pullRequestBody`); `proofForPullRequest` gives it only
 * while RELAY_META_VERIFY is on, so with the switch off no pull request changes.
 *
 * Amended 25 Oct 2026: the proof says where each reproducing test is in the change (added, there already, or taken to
 * be wrong itself), shows each arm as it stands after the repair try, and counts the repair once. The meta run keeps
 * the last proof of each task beside its queue (`saveProof`), so a pull request opened later from that verified attempt
 * (the GitHub worker's, D-102) carries it too (`readProof`).
 *
 * Amended 30 Oct 2026 (E4, E5): the proof opens with its level ("Proven L1 of 3", L2 once the person's CI passes, L3
 * their approval, `levels.ts`), names each requirement by its id on the task's card (R1, R2, ...), shows the test
 * integrity check, says who reviewed each change, and lists what was not verified.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { usdText } from "../../sandbox/e2b-pricing.js";
import { armRows, armTable } from "../arms/table.js";
import type { FinishedAttempt, PickResult, ReproducingTest, VerifierCheck } from "../types.js";
import { reproducingTestName } from "./reproduce.js";
import { provenWords, requirementsProofOf } from "./request.js";
import { metaVerifyEnabled } from "./switch.js";
import { provenBy } from "./verify.js";
import { checkWord, harnessName } from "./words.js";

const MAX_TEST_SHOWN_CHARS = 20_000;
const MAX_DETAIL_SHOWN_CHARS = 1_200;

/** The proof section, while the switch is on; undefined while it is off. */
export function proofForPullRequest(
	pick: PickResult,
	attempts: readonly FinishedAttempt[],
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return metaVerifyEnabled(env) ? renderProof(pick, attempts) : undefined;
}

/** A `PickResult` as the pull request's proof section, in Markdown. */
export function renderProof(pick: PickResult, attempts: readonly FinishedAttempt[]): string {
	// Each arm as it stands: the repaired attempt in place of the first when the repair stood, picked or not.
	const shown = attempts.map((attempt) =>
		pick.repaired && pick.repairedAttempt && attempt.arm.id === pick.picked
			? pick.repairedAttempt
			: pick.repairTry?.stands && pick.repairTry.armId === attempt.arm.id
				? pick.repairTry.attempt
				: attempt,
	);
	const lines = ["## Proof", "", ...levelLine(pick), pick.reason, ""];
	lines.push(...checksTable(pick, shown));
	lines.push(...notVerified(pick));
	lines.push(...reproducingTests(pick));
	lines.push(...costTable(pick, shown));
	lines.push(...checkDetails(pick, shown));
	return `${lines.join("\n").trimEnd()}\n`;
}

function checksTable(pick: PickResult, attempts: readonly FinishedAttempt[]): string[] {
	const checked = attempts.filter((attempt) => (pick.checks[attempt.arm.id] ?? []).length > 0);
	if (checked.length === 0) return ["No attempt changed anything, so nothing was checked.", ""];
	const rows: Array<{ key: string; label: string }> = [];
	for (const attempt of checked) {
		for (const check of pick.checks[attempt.arm.id] ?? []) {
			const key = `${check.kind}\u0000${check.name}`;
			if (!rows.some((row) => row.key === key)) rows.push({ key, label: rowLabel(check, pick) });
		}
	}
	const header = checked.map(
		(attempt) =>
			`${attempt.arm.id} ${harnessName(attempt.arm.harness)}${attempt.arm.id === pick.picked ? " (picked)" : ""}`,
	);
	return [
		"### Checks on a clean copy of each attempt",
		"",
		`| Check | ${header.map(cell).join(" | ")} |`,
		`|---|${checked.map(() => "---").join("|")}|`,
		...rows.map((row) => {
			const cells = checked.map((attempt) => {
				const check = (pick.checks[attempt.arm.id] ?? []).find(
					(entry) => `${entry.kind}\u0000${entry.name}` === row.key,
				);
				return check ? checkWord(check) : "";
			});
			return `| ${cell(row.label)} | ${cells.map(cell).join(" | ")} |`;
		}),
		"",
	];
}

/**
 * "**Proven L1 of 3** ...": the picked attempt passed every check Relay ran on a clean copy (E5). L2 and L3 come after
 * the pull request is open, so the body says what they will take. Nothing when no attempt was proven.
 */
function levelLine(pick: PickResult): string[] {
	if (!pick.picked) return [];
	const suspect = new Set(
		(pick.reproducingTests ?? []).filter((test) => test.suspect).map((test) => reproducingTestName(test)),
	);
	const counted = (pick.checks[pick.picked] ?? []).filter(
		(check) => check.kind !== "reproduce" || !suspect.has(check.name),
	);
	if (!provenBy(counted)) return [];
	// D-115: a requirement Relay's own checks marked "not met" is said first, in place of "proven".
	const requirements = requirementsProofOf(counted);
	const unmet = requirements?.unproven.filter((entry) => entry.verdict === "not met") ?? [];
	if (requirements && unmet.length > 0) {
		return [
			`**Partly proven: ${provenWords(requirements)}.** The project's checks pass on a clean copy of the change, but Relay's own checks marked ${unmet.length === 1 ? "this requirement" : "these requirements"} not met:`,
			"",
			...unmet.map((entry) => `- ${entry.id ? `${entry.id} ` : ""}"${entry.text}": ${entry.reason}`),
			"",
		];
	}
	return [
		"**Proven L1 of 3**: Relay ran every check itself on a clean copy of the change. L2 when your CI passes on this pull request; L3 is your approval.",
		"",
	];
}

/** What the proof does not cover (E5). */
function notVerified(pick: PickResult): string[] {
	const items = pick.notVerified ?? [];
	if (items.length === 0) return [];
	return ["### Not verified", "", ...items.map((item) => `- ${item}`), ""];
}

function rowLabel(check: VerifierCheck, pick: PickResult): string {
	switch (check.kind) {
		case "requirement":
			return `${check.requirement ?? "Requirement"}: "${check.name}"`;
		case "integrity":
			return "Test integrity: no existing test changed, skipped or deleted";
		case "review":
			return "Review, not told which harness made it";
		case "request":
			return "Request check: every detail this task's part of the request states";
		case "reproduce": {
			const suspect = (pick.reproducingTests ?? []).some(
				(test) => test.suspect && reproducingTestName(test) === check.name,
			);
			return `${check.name.charAt(0).toUpperCase()}${check.name.slice(1)}${suspect ? " (taken to be wrong, not counted)" : ""}`;
		}
		default:
			return check.name;
	}
}

function reproducingTests(pick: PickResult): string[] {
	const tests = pick.reproducingTests ?? [];
	if (tests.length === 0) return [];
	const lines = ["### The reproducing test", ""];
	for (const test of tests) {
		const files = test.files.map((file) => `\`${file.path}\``).join(", ");
		lines.push(
			test.by === "verifier"
				? `Written from the request alone, before any attempt was read: ${files}, run with \`${test.command}\`. It fails on the base commit:`
				: `Written by ${test.by}, which worked test first, and held to the same: ${files}, run with \`${test.command}\`. It fails on the base commit:`,
			"",
			fence(test.baseOutput || "(it printed nothing)"),
			"",
		);
		const place = inChangeWords(test, pick);
		if (place) lines.push(place, "");
		for (const file of test.files) {
			lines.push(
				`<details><summary>${escapeHtml(reproducingTestName(test))}: ${escapeHtml(file.path)}</summary>`,
				"",
				fence(cutText(file.content, MAX_TEST_SHOWN_CHARS)),
				"",
				"</details>",
				"",
			);
		}
	}
	return lines;
}

/** Where a reproducing test is in the change handed over, in a sentence. */
function inChangeWords(test: ReproducingTest, pick: PickResult): string | undefined {
	if (test.suspect) {
		return `It is taken to be wrong itself: ${test.suspect}. It decided nothing, and is not in the change.`;
	}
	if (test.inChange === "added") return "It is added to the change handed over, beside the picked attempt's work.";
	if (test.inChange === "present") return "The picked attempt has it as it is, so it is in the change already.";
	return pick.picked ? "It is not in the change handed over; the reason above says why." : undefined;
}

function costTable(pick: PickResult, attempts: readonly FinishedAttempt[]): string[] {
	if (attempts.length === 0) return [];
	const spent = attempts.reduce((sum, attempt) => sum + attempt.costUsd, 0);
	// D-98's amendment: the same rows the task's report shows (`arms/table.ts`), each E2B sandbox's cost included.
	const repair = pick.repairTry;
	// A repair that stands is in its attempt's row; one that did not is part of what checking cost. Never both.
	const inRows = repair?.stands === true;
	const checking = pick.costUsd - (inRows && !pick.repaired ? repair.costUsd : 0);
	return [
		"### What each attempt cost",
		"",
		...armTable(armRows(attempts, pick.picked), "picked"),
		"",
		`The attempts cost ${usdText(spent)}${pick.repaired || inRows ? ", with the repair try" : ""}; checking them cost ${usdText(Math.max(0, checking))}${repair && !inRows ? `, with a repair try that did not stand (${usdText(repair.costUsd)})` : ""}.`,
		"",
	];
}

function checkDetails(pick: PickResult, attempts: readonly FinishedAttempt[]): string[] {
	const entries = attempts.flatMap((attempt) =>
		(pick.checks[attempt.arm.id] ?? []).map((check) => {
			// A detail is a sentence, then what the command printed, which is fenced so nothing in it is read as Markdown.
			const detail = cutText(check.detail, MAX_DETAIL_SHOWN_CHARS);
			const breakAt = detail.indexOf("\n");
			const said = breakAt < 0 ? detail : detail.slice(0, breakAt);
			const printed = breakAt < 0 ? "" : detail.slice(breakAt + 1);
			const by = check.kind === "review" && check.by ? ` (reviewed by ${check.by})` : "";
			const line = `- ${attempt.arm.id}, ${rowLabel(check, pick)}: ${said.replace(/<\/?details>/giu, "")}${by}`;
			return printed.trim() ? `${line}\n\n${indent(fence(printed))}\n` : line;
		}),
	);
	if (entries.length === 0) return [];
	return ["<details><summary>What each check saw</summary>", "", ...entries, "", "</details>", ""];
}

/** Where a task's last proof is kept beside its queue, for a pull request opened later: `<queue>/meta/proofs/<task>.json`. */
export function proofFile(queueDir: string, taskId: string): string {
	return join(queueDir, "meta", "proofs", `${taskId.replace(/[^A-Za-z0-9._-]/gu, "_")}.json`);
}

/** Keeps the proof of a task's picked attempt, so a pull request opened later from that verified attempt carries it. */
export async function saveProof(queueDir: string, taskId: string, attempt: number, proof: string): Promise<void> {
	const file = proofFile(queueDir, taskId);
	await mkdir(join(file, ".."), { recursive: true });
	await writeFile(file, `${JSON.stringify({ taskId, attempt, proof })}\n`);
}

/** Forgets a task's proof: an attempt that picked nothing, or that the meta run did not work, leaves none. */
export async function clearProof(queueDir: string, taskId: string): Promise<void> {
	await rm(proofFile(queueDir, taskId), { force: true });
}

/** The proof kept for the task's attempt `attempt`, or undefined when there is none for that attempt. */
export async function readProof(queueDir: string, taskId: string, attempt: number): Promise<string | undefined> {
	let saved: unknown;
	try {
		saved = JSON.parse(await readFile(proofFile(queueDir, taskId), "utf8"));
	} catch {
		return undefined;
	}
	if (typeof saved !== "object" || saved === null) return undefined;
	const { taskId: savedId, attempt: savedAttempt, proof } = saved as Record<string, unknown>;
	return savedId === taskId && savedAttempt === attempt && typeof proof === "string" && proof.trim()
		? proof
		: undefined;
}

/** A table cell: one line, with the bars that would end it escaped. */
function cell(value: string): string {
	return value.replace(/\s+/gu, " ").replace(/\|/gu, "\\|").trim();
}

function fence(value: string): string {
	const longest = Math.max(2, ...[...value.matchAll(/`+/gu)].map((match) => match[0].length));
	const ticks = "`".repeat(longest + 1);
	return `${ticks}\n${value.trimEnd()}\n${ticks}`;
}

function indent(value: string): string {
	return value
		.split("\n")
		.map((line) => `  ${line}`)
		.join("\n");
}

function cutText(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max)}\n[${value.length - max} more characters left out]` : value;
}

function escapeHtml(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}
