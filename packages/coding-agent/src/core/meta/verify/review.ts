/**
 * CROSS-REVIEW (D-99). Every attempt's change is reviewed by the verifier's model as the person who merges it would,
 * in one call: each change under a letter, in an order fixed by the task, with nothing that says which harness made
 * it (a harness's own notes and lock files are left out, as the blind picker leaves them out). With two or more
 * attempts the review compares them. A change the reviewer would not merge fails its review check.
 */

import type { Checked } from "@relay/supervisor";
import type { VerifierCheck } from "../types.js";
import { ask, cut, isRecord, text, type VerifyContext } from "./context.js";
import { LETTERS, showOrder } from "./pick.js";

export const CROSS_REVIEW_SYSTEM_PROMPT = [
	"You review changes made for one coding request, as the person who will merge one of them would. Each attempt worked alone in its own copy of the repository. You are shown the request and each attempt's change under a letter. You are not told who or what made any of them, and you are not shown what any attempt said about its own work.",
	"For each attempt, say whether you would merge it as it is. Look for what breaks: a bug, a case the request names that it misses, a change of behaviour the request did not ask for, a test removed or weakened, a check switched off, a secret or debug output left in, work left unfinished. Style alone is no reason not to merge.",
	"When there are two or more attempts, compare them: say in one sentence how each one compares with the others.",
	'Answer with one JSON object and nothing else: {"reviews": [{"attempt": "<letter>", "verdict": "merge" | "do not merge", "problems": ["<one sentence each>"], "compared": "<one sentence, or empty with one attempt>"}]}, one entry for every attempt.',
].join("\n");

const REVIEW_MAX_TOKENS = 8_000;
const MAX_REQUEST_CHARS = 200_000;
const MAX_PROBLEMS = 5;
const MAX_SENTENCE_CHARS = 400;
/** The least of each change a review shows, however many there are. */
const MIN_DIFF_CHARS = 8_000;

/** One change to review: the arm it came from, which the reviewer is never shown, and its diff. */
export interface ReviewItem {
	armId: string;
	diff: string;
}

interface Review {
	merge: boolean;
	problems: string[];
	compared: string;
}

/** A review check for each attempt, by arm id. */
export async function crossReview(
	ctx: VerifyContext,
	items: readonly ReviewItem[],
): Promise<Map<string, VerifierCheck>> {
	const checks = new Map<string, VerifierCheck>();
	if (items.length === 0) return checks;
	// One letter each: past the letters there are, an attempt is not reviewed.
	for (const item of items.slice(LETTERS.length)) {
		checks.set(item.armId, {
			name: "review",
			kind: "review",
			passed: null,
			detail: `not reviewed: one review shows at most ${LETTERS.length} attempts`,
		});
	}
	const shownItems = items.slice(0, LETTERS.length);
	const order = showOrder(
		`${ctx.task.id}|review|${shownItems.map((item) => item.armId).join(",")}`,
		shownItems.length,
	);
	// Every change fits in one request: twice relay.arch's diff limit in all, shared between them.
	const each = Math.max(MIN_DIFF_CHARS, Math.floor((ctx.rules.diffChars * 2) / shownItems.length));
	const asked = await ask(
		ctx,
		CROSS_REVIEW_SYSTEM_PROMPT,
		[
			`The request:\n<request>\n${cut(ctx.task.request.trim(), MAX_REQUEST_CHARS)}\n</request>`,
			...order.map(
				(index, shown) =>
					`Attempt ${LETTERS[shown]}:\n<diff>\n${shorten(shownItems[index]?.diff ?? "", each)}\n</diff>`,
			),
		].join("\n\n"),
		REVIEW_MAX_TOKENS,
		(value) => checkReviews(value, shownItems.length),
	);
	order.forEach((index, shown) => {
		const item = shownItems[index];
		if (!item) return;
		if (!asked.ok) {
			checks.set(item.armId, { name: "review", kind: "review", passed: null, detail: `not reviewed: ${asked.why}` });
			return;
		}
		const review = asked.value[shown];
		if (!review) return;
		const problems = review.problems.length > 0 ? review.problems.join(" ") : "no problem found";
		checks.set(item.armId, {
			name: "review",
			kind: "review",
			passed: review.merge,
			detail: `${review.merge ? "would merge" : "would not merge"}: ${problems}${review.compared ? ` Compared with the others: ${review.compared}` : ""}`,
		});
	});
	return checks;
}

function shorten(diff: string, max: number): string {
	return diff.length > max
		? `${diff.slice(0, max)}\n[${diff.length - max} more characters of the diff are left out]`
		: diff;
}

/** Reads `{"reviews": [{"attempt", "verdict", "problems", "compared"}]}` for `count` attempts, by letter. */
export function checkReviews(value: unknown, count: number): Checked<Review[]> {
	if (!isRecord(value) || !Array.isArray(value.reviews)) {
		return { ok: false, problems: ['The answer must be one JSON object with a "reviews" list.'] };
	}
	const reviews: Array<Review | undefined> = Array.from({ length: count }, () => undefined);
	const problems: string[] = [];
	value.reviews.forEach((entry, index) => {
		const letter = isRecord(entry) ? text(entry, "attempt").toUpperCase() : "";
		const shown = letter.length === 1 ? LETTERS.indexOf(letter) : -1;
		const verdict = isRecord(entry) ? text(entry, "verdict").toLowerCase() : "";
		if (!isRecord(entry) || shown < 0 || shown >= count || (verdict !== "merge" && verdict !== "do not merge")) {
			problems.push(
				`reviews[${index}] must name an attempt shown (${LETTERS.slice(0, count).split("").join(", ")}) and a "verdict" of merge or do not merge.`,
			);
			return;
		}
		const listed = Array.isArray(entry.problems) ? entry.problems : [];
		reviews[shown] = {
			merge: verdict === "merge",
			problems: listed
				.filter((problem): problem is string => typeof problem === "string" && problem.trim().length > 0)
				.slice(0, MAX_PROBLEMS)
				.map((problem) => cut(problem.trim(), MAX_SENTENCE_CHARS)),
			compared: cut(text(entry, "compared"), MAX_SENTENCE_CHARS),
		};
	});
	if (problems.length > 0) return { ok: false, problems };
	const missing = reviews.flatMap((review, index) => (review ? [] : [LETTERS[index]]));
	return missing.length > 0
		? { ok: false, problems: [`Every attempt needs a review; these have none: ${missing.join(", ")}.`] }
		: { ok: true, value: reviews as Review[] };
}
