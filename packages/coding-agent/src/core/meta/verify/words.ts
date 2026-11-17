/** How the verifier names arms, checks, costs and times to a person (D-99). */

import { shortModelName } from "../../model-team.js";
import { harnessLabel } from "../harness-ids.js";
import type { ArmSpec, ArmStrategy, HarnessId, VerifierCheck } from "../types.js";

const STRATEGY_WORDS: Record<ArmStrategy, string> = {
	direct: "straight to the change",
	"reproduce-first": "test first",
	"plan-first": "plan first",
};

/** "Relay", "Claude Code", "Codex", or a harness the person declared, by its label (round 3). */
export function harnessName(harness: HarnessId): string {
	return harnessLabel(harness);
}

export function strategyWords(strategy: ArmStrategy): string {
	return STRATEGY_WORDS[strategy] ?? strategy;
}

/** The model an arm ran on, as a person reads it: "Sonnet 5.5", or "its own default". */
export function modelWords(model: string): string {
	return model === "default" ? "its own default" : shortModelName(model);
}

/** "a2 (Claude Code, Sonnet 5.5)". */
export function armLabel(arm: Pick<ArmSpec, "id" | "harness" | "model">): string {
	return `${arm.id} (${harnessName(arm.harness)}${arm.model === "default" ? "" : `, ${modelWords(arm.model)}`})`;
}

/** `45 s`, `6 min`, `1 h 20 min`. */
export function durationText(ms: number): string {
	if (!(ms > 0)) return "0 s";
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min`;
	return `${Math.floor(minutes / 60)} h${minutes % 60 > 0 ? ` ${minutes % 60} min` : ""}`;
}

/** How a check came out, in a word or two. */
export function checkWord(check: Pick<VerifierCheck, "kind" | "passed" | "detail">): string {
	switch (check.kind) {
		case "requirement":
			return check.passed === true
				? "met"
				: check.passed === false
					? "not met"
					: check.detail.startsWith("unsure")
						? "unsure"
						: "not judged";
		case "review":
			return check.passed === true ? "would merge" : check.passed === false ? "would not merge" : "not reviewed";
		case "integrity":
			return check.passed === true ? "intact" : check.passed === false ? "weakened" : "not read";
		case "request":
			return check.passed === true ? "nothing unmet" : check.passed === false ? "details not met" : "not run";
		default:
			return check.passed === true ? "passed" : check.passed === false ? "failed" : "not run";
	}
}

/** A check as a sentence names it: "`npm test`", the reproducing test, or the requirement in quotes (with its id). */
export function checkPhrase(check: Pick<VerifierCheck, "kind" | "name" | "requirement">): string {
	if (check.kind !== "requirement") return check.name;
	return check.requirement ? `${check.requirement} "${check.name}"` : `"${check.name}"`;
}
