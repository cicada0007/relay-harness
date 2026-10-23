/**
 * "About the person" (D-96): the short block a top-level session's system prompt and the planner's are given, made
 * from the client model's strongest facts in use. At most 600 characters, heading included: the facts Relay is surest
 * of come first, and the rest are left out rather than cut.
 *
 * A fact about this project wins over a fact about the person on the same topic ("use npm here" over "I use pnpm").
 * A held fact is never in it.
 */

import type { ClientFact, ClientFactKind } from "./model.js";

export const ABOUT_THE_PERSON_MAX_CHARS = 600;

export const ABOUT_THE_PERSON_HEADING = "# About the person";

/** Who the block is for: a session, or the planner, which is also asked to say which facts shaped its plan. */
export type AboutThePersonAudience = "session" | "plan";

const INTRO: Record<AboutThePersonAudience, string> = {
	session:
		"What Relay knows about the person you work for, from what they said and did. Follow it unless they ask otherwise:",
	plan: 'What Relay knows about the person the plan is for. Plan the way they prefer unless the request says otherwise. If one of these shaped the plan, add "followed": [each one, in a few words] to the JSON object:',
};

const KIND_WORDS: Record<ClientFactKind, string> = {
	preference: "preference",
	goal: "goal",
	constraint: "rule",
	dislike: "dislike",
};

/** One line of the block: the fact and its kind. */
export function blockLine(fact: Pick<ClientFact, "text" | "kind">): string {
	return `- ${fact.text} (${KIND_WORDS[fact.kind]})`;
}

/**
 * The facts a block is made from, strongest first: in use, a project's over the person's on the same topic, then by
 * how sure Relay is and how recently something confirmed it.
 */
export function blockFacts(person: readonly ClientFact[], project: readonly ClientFact[]): ClientFact[] {
	const live = (facts: readonly ClientFact[]) => facts.filter((fact) => !fact.held);
	const projectFacts = live(project);
	const topics = new Set(projectFacts.map((fact) => fact.topic));
	return [...projectFacts, ...live(person).filter((fact) => !topics.has(fact.topic))].sort(
		(left, right) => right.confidence - left.confidence || right.confirmedAt - left.confirmedAt,
	);
}

/** The block and the facts in it; empty, with no facts, when Relay knows nothing in use. */
export function aboutThePersonBlock(
	facts: readonly Pick<ClientFact, "text" | "kind">[],
	options: { audience: AboutThePersonAudience; maxChars?: number },
): { text: string; used: number } {
	const max = options.maxChars ?? ABOUT_THE_PERSON_MAX_CHARS;
	let text = `${ABOUT_THE_PERSON_HEADING}\n\n${INTRO[options.audience]}`;
	let used = 0;
	for (const fact of facts) {
		const next = `${text}\n${blockLine(fact)}`;
		if (next.length > max) continue;
		text = next;
		used += 1;
	}
	return used === 0 ? { text: "", used: 0 } : { text, used };
}

/** The block with stand-ins for facts, as relay.arch records it (D-91): its words, never anyone's facts. */
export function standInAboutThePerson(audience: AboutThePersonAudience): string {
	return aboutThePersonBlock(
		[
			{ text: "<a preference>", kind: "preference" },
			{ text: "<a rule>", kind: "constraint" },
			{ text: "<a goal>", kind: "goal" },
			{ text: "<a dislike>", kind: "dislike" },
		],
		{ audience },
	).text;
}

/** How the run report names a fact that went into a run: "keep pull requests small, as you prefer". */
export function usedWords(fact: Pick<ClientFact, "text" | "kind">): string {
	const text = fact.text.charAt(0).toLowerCase() + fact.text.slice(1);
	switch (fact.kind) {
		case "preference":
			return `${text}, as you prefer`;
		case "constraint":
			return `${text}, as you asked`;
		case "goal":
			return `${text}, your goal`;
		case "dislike":
			return `${text}, as you asked`;
	}
}

/** What the planner said shaped its plan, from its answer's "followed": a few short lines, or nothing. */
export function followedOf(value: unknown): string[] {
	const followed =
		value && typeof value === "object" && !Array.isArray(value)
			? (value as { followed?: unknown }).followed
			: undefined;
	if (!Array.isArray(followed)) return [];
	return followed
		.filter((line): line is string => typeof line === "string")
		.map((line) => line.replace(/\s+/gu, " ").trim())
		.filter((line) => line.length > 0 && line.length <= 160)
		.slice(0, 8);
}
