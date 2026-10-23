/**
 * "What I heard" (D-82): the person's own sentences, said back to them in the second person. No imports, so the Relay
 * window's page and the About you record use this one function and always agree on what was heard.
 */

const MAX_HEARD = 8;

/**
 * What Relay heard in the person's words: each of their sentences, said back to them. Only the person's own words are
 * used, turned to the second person ("my yoga classes" becomes "your yoga classes"); nothing is added or reworded.
 */
export function whatIHeard(words: string): string[] {
	return words
		.split(/(?<=[.!?])\s+|\n+|;\s*/u)
		.map((part) => part.trim().replace(/[.!?;,]+$/u, ""))
		.filter((part) => /\p{L}/u.test(part))
		.slice(0, MAX_HEARD)
		.map((part) => lowerFirst(secondPerson(part)));
}

const SECOND_PERSON: Record<string, string> = {
	i: "you",
	"i'm": "you're",
	"i’m": "you’re",
	"i've": "you've",
	"i’ve": "you’ve",
	"i'll": "you'll",
	"i’ll": "you’ll",
	"i'd": "you'd",
	"i’d": "you’d",
	me: "you",
	my: "your",
	mine: "yours",
	myself: "yourself",
	we: "you",
	"we're": "you're",
	us: "you",
	our: "your",
	ours: "yours",
};

function secondPerson(text: string): string {
	return text.replace(/\b[\p{L}]+(?:['’][\p{L}]+)?\b/gu, (word) => {
		const swapped = SECOND_PERSON[word.toLowerCase()];
		if (!swapped) return word;
		// "My" at the start of a sentence stays capitalised; "I" inside one is not a capital to keep.
		return word.length > 1 && word.charAt(0) === word.charAt(0).toUpperCase() && word.toLowerCase() !== word
			? swapped.charAt(0).toUpperCase() + swapped.slice(1)
			: swapped;
	});
}

/** Lower-cases the first letter, unless the first word is in capitals (an acronym, a name in capitals). */
function lowerFirst(text: string): string {
	const firstWord = text.split(/\s/u)[0] ?? "";
	if (firstWord.length > 1 && firstWord === firstWord.toUpperCase()) return text;
	return text.charAt(0).toLowerCase() + text.slice(1);
}
