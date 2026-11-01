/**
 * YES AND NO AS PEOPLE TYPE THEM (developer-grade round, 1 Nov 2026). One reading of a typed yes or no for every
 * question Relay asks, at a plain terminal ("Set it up now? [Y/n]", "Stop it and continue? [y/N]") and in the chat
 * (`modes/interactive/components/prompt-answers.ts`): y, yes, yeah, sure, ok and their kin mean yes; n, no, nope, nah
 * mean no; Enter alone takes the default the question shows; anything else is neither.
 */

/** Words that mean yes. */
export const YES_WORDS: readonly string[] = [
	"y",
	"yes",
	"yeah",
	"yea",
	"yep",
	"yup",
	"sure",
	"ok",
	"okay",
	"k",
	"go",
	"go ahead",
	"do it",
	"yes please",
	"start",
	"start it",
];

/** Words that mean no. */
export const NO_WORDS: readonly string[] = ["n", "no", "nope", "nah", "no thanks", "not now", "cancel"];

/** "yes", "no", or undefined when the words are neither. Case, spaces and a trailing "." or "!" do not matter. */
export function readYesNo(text: string): "yes" | "no" | undefined {
	const said = text
		.trim()
		.toLowerCase()
		.replace(/[.!]+$/u, "")
		.replace(/\s+/gu, " ");
	if (YES_WORDS.includes(said)) return "yes";
	if (NO_WORDS.includes(said)) return "no";
	return undefined;
}

/**
 * The answer to a [Y/n] or [y/N] question: Enter alone is the default, a yes word is yes, and anything else (a no
 * word, or words that are neither) is no, the safe answer (K19).
 */
export function yesNoAnswer(text: string, defaultYes: boolean): boolean {
	if (text.trim() === "") return defaultYes;
	return readYesNo(text) === "yes";
}
