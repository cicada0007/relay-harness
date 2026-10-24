/**
 * THE PROOF ON THE PULL REQUEST (D-99). The verifier's choice in plain words, as a section of the pull request's body
 * after the task's report: which arm won and why, the reproducing test and what it printed on the base commit, which
 * checks ran on a clean copy of each attempt and how each came out, and what each attempt cost and how long it took.
 * The supervisor puts it in the body (`PublishContext.proof`, `pullRequestBody`); `proofForPullRequest` gives it only
 * while RELAY_META_VERIFY is on, so with the switch off no pull request changes.
 */

import { usdText } from "../../sandbox/e2b-pricing.js";
import type { FinishedAttempt, PickResult, VerifierCheck } from "../types.js";
import { reproducingTestName } from "./reproduce.js";
import { metaVerifyEnabled } from "./switch.js";
import { checkWord, durationText, harnessName, modelWords, strategyWords } from "./words.js";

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
	const shown = attempts.map((attempt) =>
		pick.repaired && pick.repairedAttempt && attempt.arm.id === pick.picked ? pick.repairedAttempt : attempt,
	);
	const lines = ["## Proof", "", pick.reason, ""];
	lines.push(...checksTable(pick, shown));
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
			if (!rows.some((row) => row.key === key)) rows.push({ key, label: rowLabel(check) });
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

function rowLabel(check: VerifierCheck): string {
	switch (check.kind) {
		case "requirement":
			return `Requirement: "${check.name}"`;
		case "review":
			return "Review, not told which harness made it";
		case "reproduce":
			return `${check.name.charAt(0).toUpperCase()}${check.name.slice(1)}`;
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

function costTable(pick: PickResult, attempts: readonly FinishedAttempt[]): string[] {
	if (attempts.length === 0) return [];
	const spent = attempts.reduce((sum, attempt) => sum + attempt.costUsd, 0);
	return [
		"### What each attempt cost",
		"",
		"| Attempt | Harness | Model | How it worked | Ended | Cost | Time |",
		"|---|---|---|---|---|---|---|",
		...attempts.map(
			(attempt) =>
				`| ${cell(`${attempt.arm.id}${attempt.arm.id === pick.picked ? " (picked)" : ""}`)} | ${cell(harnessName(attempt.arm.harness))} | ${cell(modelWords(attempt.arm.model))} | ${cell(strategyWords(attempt.arm.strategy))} | ${cell(endingWords(attempt))} | ${usdText(attempt.costUsd)} | ${durationText(attempt.durationMs)} |`,
		),
		"",
		`The attempts cost ${usdText(spent)}${pick.repaired ? ", with the repair try" : ""}; checking them cost ${usdText(pick.costUsd)}.`,
		"",
	];
}

function endingWords(attempt: FinishedAttempt): string {
	switch (attempt.ending) {
		case "finished":
			return "finished";
		case "stopped-at-budget":
			return "stopped at its budget";
		case "timed-out":
			return "ran out of time";
		default:
			return "failed";
	}
}

function checkDetails(pick: PickResult, attempts: readonly FinishedAttempt[]): string[] {
	const entries = attempts.flatMap((attempt) =>
		(pick.checks[attempt.arm.id] ?? []).map((check) => {
			// A detail is a sentence, then what the command printed, which is fenced so nothing in it is read as Markdown.
			const detail = cutText(check.detail, MAX_DETAIL_SHOWN_CHARS);
			const breakAt = detail.indexOf("\n");
			const said = breakAt < 0 ? detail : detail.slice(0, breakAt);
			const printed = breakAt < 0 ? "" : detail.slice(breakAt + 1);
			const line = `- ${attempt.arm.id}, ${rowLabel(check)}: ${said.replace(/<\/?details>/giu, "")}`;
			return printed.trim() ? `${line}\n\n${indent(fence(printed))}\n` : line;
		}),
	);
	if (entries.length === 0) return [];
	return ["<details><summary>What each check saw</summary>", "", ...entries, "", "</details>", ""];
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
