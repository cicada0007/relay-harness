/**
 * CROSS-REVIEW (D-99). Every attempt's change is reviewed by the verifier's model as the person who merges it would,
 * in one call: each change under a letter, in an order fixed by the task, with nothing that says which harness made
 * it (a harness's own notes and lock files are left out, as the blind picker leaves them out). With two or more
 * attempts the review compares them. A change the reviewer would not merge fails its review check.
 *
 * Amended 30 Oct 2026 (E5):
 * - **By the other vendor's model.** When both a Claude Code arm and a Codex arm worked the task, Claude Code's change
 *   is reviewed by an OpenAI model and Codex's by an Anthropic one: the model the other arm ran on when Relay can ask
 *   it here, else that vendor's strongest model Relay can ask. Each vendor's review is its own call. Any other attempt,
 *   and one whose other vendor Relay cannot ask, is reviewed by the verifier's model, as before. Each review check
 *   names its reviewer (`by`).
 * - **What the checks cannot show.** The reviewer also says, for each change, what neither the project's checks nor
 *   the change itself can show ("behaviour against the production Redis"); the proof lists it under not verified.
 *
 * Amended 17 Nov 2026 (D-114), after the 12-task benchmark: the reviewer refused 141 of 157 changes, at least 29 of
 * them for not doing the other parts of a six-part request while it judged a one-part piece. **A piece is reviewed as
 * that piece** (`MetaTask.piece`): it is shown the piece's own text and the requirements the piece is held to as the
 * job, and the whole request only as background, marked as other pieces' work, with those pieces listed. A task that is
 * the whole request is shown the request, as before.
 */

import { isRelayModelName } from "@relay/ai";
import type { Checked } from "@relay/supervisor";
import type { ModelRegistry } from "../../model-registry.js";
import { modelName } from "../../model-team.js";
import type { DeciderCall } from "../../queue/decider.js";
import type { HarnessId, MetaTask, VerifierCheck } from "../types.js";
import { ask, cut, isRecord, text, type VerifyContext } from "./context.js";
import { LETTERS, showOrder } from "./pick.js";

export const CROSS_REVIEW_SYSTEM_PROMPT = [
	"You review changes made for one coding request, as the person who will merge one of them would. Each attempt worked alone in its own copy of the repository. You are shown the request and each attempt's change under a letter. You are not told who or what made any of them, and you are not shown what any attempt said about its own work.",
	"For each attempt, say whether you would merge it as it is. Look for what breaks: a bug, a case the request names that it misses, a change of behaviour the request did not ask for, a test removed or weakened, a check switched off, a secret or debug output left in, work left unfinished. Style alone is no reason not to merge.",
	"When the change is one piece of a larger request, you are shown the piece and what it must do, and the whole request only as background. Judge the change on its own piece. The rest of the request is other pieces' work: that this change does not do it is never a problem, and never a reason not to merge.",
	"When there are two or more attempts, compare them: say in one sentence how each one compares with the others.",
	"For each attempt, also name what neither the project's checks nor the change itself can show, such as behaviour against a real service, a load the tests do not reach, or a platform they do not run on, in a few words each, or nothing.",
	'Answer with one JSON object and nothing else: {"reviews": [{"attempt": "<letter>", "verdict": "merge" | "do not merge", "problems": ["<one sentence each>"], "compared": "<one sentence, or empty with one attempt>", "unverified": ["<a few words each>"]}]}, one entry for every attempt.',
].join("\n");

const REVIEW_MAX_TOKENS = 8_000;
const MAX_REQUEST_CHARS = 200_000;
const MAX_PIECE_CHARS = 12_000;
const MAX_PROBLEMS = 5;
const MAX_SENTENCE_CHARS = 400;
/** The least of each change a review shows, however many there are. */
const MIN_DIFF_CHARS = 8_000;

/** One change to review: the arm it came from, which the reviewer is never shown, and its diff. */
export interface ReviewItem {
	armId: string;
	diff: string;
	/** The harness that made it, for choosing the other vendor's reviewer (never shown to it). */
	harness?: HarnessId;
	/** The model it ran on, `provider/id`, when it said: the other vendor's change is reviewed by it. */
	model?: string;
}

interface Review {
	merge: boolean;
	problems: string[];
	compared: string;
	unverified: string[];
}

/** One attempt's review: its check, and what the reviewer said the checks cannot show. */
export interface ReviewResult {
	check: VerifierCheck;
	unverified: string[];
}

/** The model vendors whose harnesses cross-review each other. */
export type Vendor = "anthropic" | "openai";

/**
 * The other vendor's reviewer: a call on that vendor's model, preferring `preferred` (`provider/id`, the model the other
 * arm ran on), or undefined when Relay cannot ask one here.
 */
export type ReviewerFor = (vendor: Vendor, preferred?: string) => DeciderCall | undefined;

const VENDOR_PROVIDERS: Record<Vendor, readonly string[]> = {
	anthropic: ["anthropic"],
	openai: ["openai", "openai-codex"],
};

/**
 * The reviewer for a vendor from the models Relay can ask here: the preferred model when it is one of them, else that
 * vendor's dearest by output price, as the strongest.
 */
export function vendorReviewers(base: DeciderCall, registry: ModelRegistry = base.registry): ReviewerFor {
	return (vendor, preferred) => {
		const providers = VENDOR_PROVIDERS[vendor];
		let available: ReturnType<ModelRegistry["getAvailable"]>;
		try {
			available = registry.getAvailable().filter((model) => providers.includes(model.provider));
		} catch {
			return undefined;
		}
		const id = preferred ? preferred.slice(preferred.indexOf("/") + 1) : undefined;
		const chosen =
			(id ? available.find((model) => model.id === id) : undefined) ??
			[...available].sort((left, right) => (right.cost?.output ?? 0) - (left.cost?.output ?? 0))[0];
		if (!chosen) return undefined;
		const { onRefused: _verifierOnly, ...rest } = base;
		return { ...rest, model: chosen, registry };
	};
}

/** Whose model reviews a harness's change when both vendors' harnesses worked the task. */
function otherVendor(harness: HarnessId | undefined): Vendor | undefined {
	if (harness === "claude-code") return "openai";
	if (harness === "codex") return "anthropic";
	return undefined;
}

/**
 * A review check for each attempt, by arm id. With `bothRan` (a Claude Code arm and a Codex arm worked the task) and a
 * way to ask the other vendor, each of their changes is reviewed by the other vendor's model; the rest by the
 * verifier's, in one call, as before.
 */
export async function crossReview(
	ctx: VerifyContext,
	items: readonly ReviewItem[],
	options: {
		bothRan?: boolean;
		reviewerFor?: ReviewerFor;
		/** Added 17 Nov 2026 (D-114). The requirements the attempts are held to, shown as what the piece must do. */
		requirements?: readonly string[];
	} = {},
): Promise<Map<string, ReviewResult>> {
	const results = new Map<string, ReviewResult>();
	if (items.length === 0) return results;
	const groups: Array<{ call: DeciderCall; items: ReviewItem[]; key: string }> = [];
	/** Why an attempt is reviewed by the verifier's model where the other vendor's was meant to, by arm id. */
	const notes = new Map<string, string>();
	const own: ReviewItem[] = [];
	// D-117: a change made on a Relay model is reviewed by a Relay model of another family, one call per reviewer.
	const pending = ctx.relayReviewer ? relayGroups(ctx, items, groups) : items;
	if (options.bothRan && options.reviewerFor) {
		for (const vendor of ["openai", "anthropic"] as const) {
			const mine = pending.filter((item) => otherVendor(item.harness) === vendor);
			if (mine.length === 0) continue;
			const ranOn = pending.find(
				(item) => item.harness === (vendor === "openai" ? "codex" : "claude-code") && item.model,
			)?.model;
			const call = options.reviewerFor(vendor, ranOn);
			if (call) groups.push({ call, items: mine, key: vendor });
			else {
				own.push(...mine);
				for (const item of mine) {
					notes.set(
						item.armId,
						`${vendor === "openai" ? "no OpenAI" : "no Anthropic"} model can be asked here, so the verifier's model reviewed it`,
					);
				}
			}
		}
		own.push(...pending.filter((item) => otherVendor(item.harness) === undefined));
		// Keep the order the attempts came in.
		own.sort((left, right) => items.indexOf(left) - items.indexOf(right));
	} else {
		own.push(...pending);
	}
	if (own.length > 0) groups.unshift({ call: ctx.call, items: own, key: "" });
	for (const group of groups) {
		const checks = await reviewGroup(
			group.call === ctx.call
				? ctx
				: { ...ctx, call: { ...group.call, ...(ctx.signal ? { signal: ctx.signal } : {}) } },
			group.items,
			group.key,
			notes,
			options.requirements ?? [],
		);
		for (const [armId, result] of checks) results.set(armId, result);
	}
	return results;
}

/**
 * D-117: the Relay-model changes, grouped by the reviewer `ctx.relayReviewer` gives each (never of its family); returns
 * the items left for the other reviewers.
 */
function relayGroups(
	ctx: VerifyContext,
	items: readonly ReviewItem[],
	groups: Array<{ call: DeciderCall; items: ReviewItem[]; key: string }>,
): ReviewItem[] {
	const rest: ReviewItem[] = [];
	for (const item of items) {
		const call = item.model && isRelayModelName(item.model) ? ctx.relayReviewer?.(item.model) : undefined;
		if (!call) {
			rest.push(item);
			continue;
		}
		const key = `relay:${modelName(call.model)}`;
		const group = groups.find((each) => each.key === key);
		if (group) group.items.push(item);
		else groups.push({ call, items: [item], key });
	}
	return rest;
}

/** One review call of some attempts, by one reviewer. */
async function reviewGroup(
	ctx: VerifyContext,
	items: readonly ReviewItem[],
	key: string,
	notes: ReadonlyMap<string, string>,
	requirements: readonly string[],
): Promise<Map<string, ReviewResult>> {
	const checks = new Map<string, ReviewResult>();
	const by = modelName(ctx.call.model);
	const noted = (armId: string, detail: string) => {
		const note = notes.get(armId);
		return note ? `${detail} (${note})` : detail;
	};
	// One letter each: past the letters there are, an attempt is not reviewed.
	for (const item of items.slice(LETTERS.length)) {
		checks.set(item.armId, {
			check: {
				name: "review",
				kind: "review",
				passed: null,
				detail: `not reviewed: one review shows at most ${LETTERS.length} attempts`,
			},
			unverified: [],
		});
	}
	const shownItems = items.slice(0, LETTERS.length);
	const order = showOrder(
		`${ctx.task.id}|review${key ? `|${key}` : ""}|${shownItems.map((item) => item.armId).join(",")}`,
		shownItems.length,
	);
	// Every change fits in one request: twice relay.arch's diff limit in all, shared between them.
	const each = Math.max(MIN_DIFF_CHARS, Math.floor((ctx.rules.diffChars * 2) / shownItems.length));
	const asked = await ask(
		ctx,
		CROSS_REVIEW_SYSTEM_PROMPT,
		[
			reviewedAgainst(ctx.task, requirements),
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
			checks.set(item.armId, {
				check: {
					name: "review",
					kind: "review",
					passed: null,
					detail: noted(item.armId, `not reviewed: ${asked.why}`),
					by,
				},
				unverified: [],
			});
			return;
		}
		const review = asked.value[shown];
		if (!review) return;
		const problems = review.problems.length > 0 ? review.problems.join(" ") : "no problem found";
		checks.set(item.armId, {
			check: {
				name: "review",
				kind: "review",
				passed: review.merge,
				detail: noted(
					item.armId,
					`${review.merge ? "would merge" : "would not merge"}: ${problems}${review.compared ? ` Compared with the others: ${review.compared}` : ""}`,
				),
				by,
			},
			unverified: review.unverified,
		});
	});
	return checks;
}

/**
 * What a change is reviewed against (D-114). For a piece of a larger request: the piece and what it must do, then the
 * whole request as background that is other pieces' work, and those pieces. Otherwise the request, as before.
 */
export function reviewedAgainst(
	task: Pick<MetaTask, "id" | "request" | "piece">,
	requirements: readonly string[] = [],
): string {
	const piece = task.piece;
	if (!piece) return `The request:\n<request>\n${cut(task.request.trim(), MAX_REQUEST_CHARS)}\n</request>`;
	const parts = [
		"This change is one piece of a larger request. Review it against this piece alone.",
		`The piece, ${task.id} "${piece.title}":\n<piece>\n${cut(piece.text.trim(), MAX_PIECE_CHARS)}\n</piece>`,
	];
	if (requirements.length > 0) {
		parts.push(
			`What this piece must do:\n${requirements.map((requirement, index) => `${index + 1}. ${requirement}`).join("\n")}`,
		);
	}
	parts.push(
		`Background only, NOT this piece's job: the whole request the piece was planned from. Its other parts are other pieces' work. A part of it this change does not do is not a problem with this change.\n<background>\n${cut(piece.whole.trim(), MAX_REQUEST_CHARS)}\n</background>`,
	);
	if (piece.others.length > 0) {
		parts.push(
			`The other pieces, which cover the rest of the request:\n${cut(
				piece.others
					.map(
						(other) =>
							`- ${other.id} "${other.title}"${other.doneCriteria?.length ? `, done when: ${other.doneCriteria.join("; ")}` : ""}`,
					)
					.join("\n"),
				MAX_PIECE_CHARS,
			)}`,
		);
	}
	return parts.join("\n\n");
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
		const unverified = Array.isArray(entry.unverified) ? entry.unverified : [];
		reviews[shown] = {
			unverified: unverified
				.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
				.slice(0, MAX_PROBLEMS)
				.map((item) => cut(item.replace(/\s+/gu, " ").trim(), MAX_SENTENCE_CHARS)),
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
