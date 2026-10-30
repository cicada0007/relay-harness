/**
 * The router's starting table and its words (D-101).
 *
 * relay.arch's `router.table` says which arms a task starts with before this repository has outcomes enough to say
 * otherwise, first match wins. Since 30 Oct 2026 (decision 10, race by default): an easy or medium task gets one arm,
 * Codex when it is installed and signed in, else Claude Code; a hard one two, Codex and Claude Code (the one signed in
 * twice, going about it differently the second time); Relay's own arm takes a place only when neither can be used. A row may also name
 * the repository's main languages and sizes it is for (amended 25 Oct 2026, round 3; `features.ts`). The words here are
 * what a person reads in a plan's reason, `relay router` and the weekly note.
 *
 * Amended 30 Oct 2026 (the redesign's E8, decision 5): a hard task also starts Codex, beside Relay and Claude Code,
 * once Codex is installed and signed in here. Its arm in the table is `optional` (left out, never replaced, when it
 * cannot be used), and relay.arch's `router.startingHarnesses` lets the starting table start it without the person
 * allowing it first (`startingHarnessIds`). Amended again the same day (decision 10): Relay's own arm is no longer in
 * any row; it is what an arm falls back to when neither Codex nor Claude Code can be used (`route.ts`).
 */

import { relayArch } from "../../arch/arch.js";
import type { RelayArch, RelayArchRouter, RelayArchRouterRow } from "../../arch/schema.js";
import { compareHarnesses, harnessLabel } from "../harness-ids.js";
import type { ArmStrategy, HarnessId, TaskDifficulty, TaskKind, TaskProfile } from "../types.js";
import { featuresOf, sameLanguage } from "./features.js";
import { STRATEGIES } from "./store.js";

/** The router's rules, from relay.arch. Every relay.arch this Relay is built with has them. */
export function routerRules(arch: RelayArch = relayArch()): RelayArchRouter {
	if (!arch.router) throw new Error(`relay.arch version ${arch.version} has no router rules`);
	return arch.router;
}

/**
 * The harnesses beside Relay the router may start without the person allowing them (amended 30 Oct 2026): those that
 * won on Relay's exam (`provenHarnesses`) and those the starting table starts once they are installed and signed in
 * (`startingHarnesses`).
 */
export function startingHarnessIds(rules: RelayArchRouter): HarnessId[] {
	return [
		...rules.provenHarnesses.map((each) => each.harness),
		...(rules.startingHarnesses ?? []).map((each) => each.harness),
	];
}

/** One arm as the router's table and its learning see it: the harness and how it goes about the task. */
export interface ArmChoice {
	harness: HarnessId;
	strategy: ArmStrategy;
}

/**
 * The first row of the starting table that matches the task: its difficulty, its kind, and (amended 25 Oct 2026,
 * round 3) the repository's main language and size when the row names them. A row that names a language or a size never
 * matches a task whose repository's is not known.
 */
export function matchingRow(
	rules: RelayArchRouter,
	profile: Pick<TaskProfile, "kind" | "difficulty" | "languages" | "repoSize">,
) {
	const { language, size } = featuresOf(profile);
	return rules.table.find(
		(row: RelayArchRouterRow) =>
			row.difficulty.includes(profile.difficulty) &&
			(row.kinds === undefined || row.kinds.includes(profile.kind)) &&
			(row.languages === undefined ||
				(language !== undefined && row.languages.some((each) => sameLanguage(each, language)))) &&
			(row.sizes === undefined || (size !== undefined && row.sizes.includes(size))),
	);
}

/** A set of arms, as one key: each arm's harness and strategy, in a fixed order, so the same set has the same key. */
export function armSetKey(arms: readonly ArmChoice[]): string {
	return sortArms(arms)
		.map((arm) => `${arm.harness}:${arm.strategy}`)
		.join(",");
}

/** Relay's harnesses first, then any the person declared by name (round 3); then each harness's ways in order. */
export function sortArms(arms: readonly ArmChoice[]): ArmChoice[] {
	return [...arms].sort(
		(left, right) =>
			compareHarnesses(left.harness, right.harness) ||
			STRATEGIES.indexOf(left.strategy) - STRATEGIES.indexOf(right.strategy),
	);
}

export function cellKey(kind: TaskKind, difficulty: TaskDifficulty): string {
	return `${kind}/${difficulty}`;
}

// ── Words ──

/** "Relay", "Claude Code", "Codex", or a harness the person declared, by its label (round 3). */
export function harnessName(harness: HarnessId): string {
	return harnessLabel(harness);
}

const KIND_NOUNS: Record<TaskKind, [one: string, many: string]> = {
	bug: ["bug fix", "bug fixes"],
	feature: ["feature", "features"],
	refactor: ["refactor", "refactors"],
	test: ["test task", "test tasks"],
	docs: ["docs change", "docs changes"],
	chore: ["chore", "chores"],
	other: ["task", "tasks"],
};

/** "hard bug fixes", or "an easy docs change" with `article`. */
export function cellWords(
	kind: TaskKind,
	difficulty: TaskDifficulty,
	form: "one" | "many" | "article" = "many",
): string {
	const [one, many] = KIND_NOUNS[kind];
	if (form === "many") return `${difficulty} ${many}`;
	if (form === "one") return `${difficulty} ${one}`;
	return `${difficulty === "easy" ? "an" : "a"} ${difficulty} ${one}`;
}

const DOING: Record<ArmStrategy, string> = {
	direct: "working straight at it",
	"reproduce-first": "reproducing the problem first",
	"plan-first": "planning first",
};
const DOES: Record<ArmStrategy, string> = {
	direct: "works straight at it",
	"reproduce-first": "reproduces the problem first",
	"plan-first": "plans first",
};
const NUMBERS = ["no", "one", "two", "three", "four", "five"];

/** "reproducing the problem first". */
export function doingWords(strategy: ArmStrategy): string {
	return DOING[strategy];
}

/** "one Relay attempt", "two attempts at once, Relay and Claude Code", "two Relay attempts at once, one ... and one ...". */
export function setWords(arms: readonly ArmChoice[]): string {
	const sorted = sortArms(arms);
	const first = sorted[0];
	if (!first) return "no attempt";
	if (sorted.length === 1) {
		return `one ${harnessName(first.harness)} attempt${first.strategy === "direct" ? "" : ` that ${DOES[first.strategy]}`}`;
	}
	const count = NUMBERS[sorted.length] ?? String(sorted.length);
	if (new Set(sorted.map((arm) => arm.harness)).size === 1) {
		return `${count} ${harnessName(first.harness)} attempts at once, ${list(sorted.map((arm) => `one ${DOING[arm.strategy]}`))}`;
	}
	return `${count} attempts at once, ${list(
		sorted.map((arm) =>
			arm.strategy === "direct" ? harnessName(arm.harness) : `${harnessName(arm.harness)} ${DOING[arm.strategy]}`,
		),
	)}`;
}

/** A set of arms in a few words, for a sentence about it: "Relay alone", "two Relay attempts", "Relay and Claude Code together". */
export function shortSetWords(arms: readonly ArmChoice[]): string {
	const sorted = sortArms(arms);
	const first = sorted[0];
	if (!first) return "no attempt";
	if (sorted.length === 1) return `${harnessName(first.harness)} alone`;
	if (new Set(sorted.map((arm) => arm.harness)).size === 1) {
		return `${NUMBERS[sorted.length] ?? String(sorted.length)} ${harnessName(first.harness)} attempts`;
	}
	return `${list([...new Set(sorted.map((arm) => harnessName(arm.harness)))])} together`;
}

/** "a", "a and b", "a, b and c". */
export function list(items: readonly string[]): string {
	if (items.length <= 1) return items[0] ?? "";
	return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** "$1.50". */
export function usd(amount: number): string {
	return `$${amount.toFixed(2)}`;
}

/** The first letter in capitals. */
export function capital(text: string): string {
	return text.length > 0 ? `${text[0]?.toUpperCase()}${text.slice(1)}` : text;
}
