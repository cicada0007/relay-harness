/**
 * EVERY QUESTION ANSWERS TO WHAT A DEVELOPER TYPES (developer-grade round, 1 Nov 2026). The founder: "if I type yes,
 * it goes back and down, or gives me an error". Reproduced in tmux at 139×38, 120×40 and 140×44 on 0.6.125: the
 * task card acted on the first letter of "yes" (`y` starts it), then "es" landed in the prompt and Enter sent "es" to
 * the chat's model; "no" did the same with "o"; and a word typed into the prompt while a card asked ("yes", "sure",
 * "2") was read as a change to the requirements (the card read the task again: "goes back") or sent to the model.
 *
 * The root cause is one: each question took single keys on its own, and nothing connected the prompt's words, or the
 * rest of a word, to the question being asked. This file is that connection, used by every question in the chat
 * through `ChatSurface.addPrompt` and `ChatSurface.routeKey`:
 *
 * - **A word typed into the prompt and sent with Enter is an answer** when it names one of the question's keys: y,
 *   yes, yeah, sure, ok (the yes key), n, no, nope (the no key), a digit shown, a letter shown, or a choice's own
 *   word ("queue", "edit"). Anything else is the prompt's, as before.
 * - **The rest of a word after a key that answered is not typed into what comes next.** `y` answers at once; the "es"
 *   and the Enter that follow within a moment are taken quietly, never sent to the chat.
 * - **Enter on an empty prompt** and Esc stay each question's own: Enter takes the default it shows, Esc backs out.
 */

import { decodeKittyPrintable, matchesKey } from "@relay/tui";
import { NO_WORDS, YES_WORDS } from "../../../utils/yes-no.js";

/** One key a question shows, and the words that mean it ("q" and "queue"). */
export interface PromptKey {
	/** The key as it is pressed: "y", "Y", "n", "2". */
	key: string;
	/** Words that mean this key besides the key itself, lowercase: ["queue"], ["edit"]. */
	words?: readonly string[];
	/** This key is the question's yes (a capital Y, "Go", "Yes, start both"): yes, yeah, sure, ok mean it. */
	yes?: boolean;
	/** This key is the question's no: no, nope, nah mean it. */
	no?: boolean;
}

/** A question in the chat that waits for the person (a card's menu, a stop question, a choice box). */
export interface AskingPrompt {
	id: string;
	/** True while it waits for an answer. */
	asking(): boolean;
	/** When it started asking: the newest question that asks is the one a typed answer goes to. */
	askedAt(): number;
	/** The keys it shows now. */
	keys(): readonly PromptKey[];
	/** The person chose this key, typed as a word or pressed: the question acts on it (a digit picks and confirms). */
	answer(key: string): void;
	/**
	 * Words that change when the question acts on a key (its phase): the rest of a typed word is taken quietly only
	 * after the question did something with the key that started it.
	 */
	state(): string;
}

export { NO_WORDS, YES_WORDS };

/** How long after a key that answered the rest of its word is still taken quietly. */
export const ECHO_MS = 1200;

/** "Yes, start both", "Go — I'll be away", "Keep it": a numbered choice that is the question's yes. */
const YES_LABEL = /^(?:yes|go|start|keep|retry|ok|okay|sure)\b/iu;
/** "No", "Not now", "Leave it for later", "Cancel": a numbered choice that is the question's no. */
const NO_LABEL = /^(?:no|not now|leave|later|cancel|skip|don'?t)\b/iu;

/** The keys of a numbered menu ("1. Yes, start both", "2. Edit the requirements first"), with its yes and no. */
export function numberedKeys(labels: readonly string[]): PromptKey[] {
	const yes = labels.findIndex((label) => YES_LABEL.test(label.trim()));
	const no = labels.findIndex((label) => NO_LABEL.test(label.trim()));
	return labels.map((label, index) => {
		const first = label
			.trim()
			.toLowerCase()
			.split(/[\s,.—-]+/u)[0];
		return {
			key: String(index + 1),
			...(first && first.length > 1 ? { words: [first] } : {}),
			...(index === yes ? { yes: true } : {}),
			...(index === no && index !== yes ? { no: true } : {}),
		};
	});
}

function normalized(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/[.!]+$/u, "")
		.replace(/\s+/gu, " ");
}

/** The key a typed word answers, or undefined when the words are not an answer to this question. */
export function answerKeyFor(text: string, keys: readonly PromptKey[]): string | undefined {
	const said = normalized(text);
	if (!said) return undefined;
	// A key as shown, in either case ("Y", "y", "2", "q").
	const exact = keys.find((each) => each.key === text.trim());
	if (exact) return exact.key;
	const single = keys.find((each) => each.key.length === 1 && each.key.toLowerCase() === said);
	if (single) return single.key;
	const named = keys.find((each) => each.words?.includes(said));
	if (named) return named.key;
	if (YES_WORDS.includes(said)) {
		const yes = keys.find((each) => each.yes) ?? keys.find((each) => each.key.toLowerCase() === "y");
		if (yes) return yes.key;
	}
	if (NO_WORDS.includes(said)) {
		const no = keys.find((each) => each.no) ?? keys.find((each) => each.key.toLowerCase() === "n");
		if (no) return no.key;
	}
	return undefined;
}

/** The whole words a pressed key may be the first letter of: after `y`, "yes" and "yeah"; after `q`, "queue". */
export function wordsStartingWith(pressed: string, keys: readonly PromptKey[]): string[] {
	const letter = pressed.toLowerCase();
	const key = keys.find((each) => each.key.toLowerCase() === letter);
	if (!key) return [];
	const words = new Set<string>([letter, ...(key.words ?? [])]);
	if (key.yes || letter === "y") for (const word of YES_WORDS) words.add(word);
	if (key.no || letter === "n") for (const word of NO_WORDS) words.add(word);
	return [...words].filter((word) => word.startsWith(letter));
}

/** The printable text of one key, or undefined for a control or a sequence. */
export function printableKey(data: string): string | undefined {
	const kitty = decodeKittyPrintable(data);
	if (kitty) return kitty;
	return data.length === 1 && data >= " " && data !== "\x7f" ? data : undefined;
}

/** What the answer layer needs of the chat: the prompt's text, and a way to empty it. */
export interface AnswerHost {
	editorText(): string;
	setEditorText(text: string): void;
	now(): number;
}

interface Echo {
	prompt: AskingPrompt;
	state: string;
	typed: string;
	words: string[];
	at: number;
}

/**
 * The answer layer: every question's typed answers and the quiet rest of a word. One per chat, owned by the surface,
 * asked about each key before any part's key handler or the focused component.
 */
export class PromptAnswers {
	private readonly prompts: AskingPrompt[] = [];
	private echo: Echo | undefined;

	add(prompt: AskingPrompt): () => void {
		this.prompts.push(prompt);
		return () => {
			const index = this.prompts.indexOf(prompt);
			if (index >= 0) this.prompts.splice(index, 1);
			if (this.echo?.prompt === prompt) this.echo = undefined;
		};
	}

	/** The newest question that asks now. */
	asking(): AskingPrompt | undefined {
		let newest: AskingPrompt | undefined;
		for (const prompt of this.prompts) {
			let asks = false;
			try {
				asks = prompt.asking();
			} catch {
				asks = false;
			}
			if (asks && (!newest || prompt.askedAt() >= newest.askedAt())) newest = prompt;
		}
		return newest;
	}

	/**
	 * True when this layer took the key: the rest of a word that already answered, or Enter on a typed answer.
	 * `editorFocused` and `editorEmpty` are the prompt's, as the parts' key handlers are told.
	 */
	route(data: string, context: { editorFocused: boolean; editorEmpty: boolean }, host: AnswerHost): boolean {
		if (this.restOfWord(data, host)) return true;
		const enter = matchesKey(data, "enter");
		if (enter && context.editorFocused && !context.editorEmpty) {
			const text = host.editorText();
			const prompt = this.asking();
			const key = prompt ? answerKeyFor(text, prompt.keys()) : undefined;
			if (prompt && key !== undefined) {
				host.setEditorText("");
				prompt.answer(key);
				return true;
			}
			return false;
		}
		// A key a question takes, on an empty prompt (or while the question has the keyboard): note it, so the rest of
		// the word it starts is taken quietly once the question acts on it.
		const letter = printableKey(data);
		if (letter && (context.editorEmpty || !context.editorFocused)) {
			const prompt = this.asking();
			const words = prompt ? wordsStartingWith(letter, prompt.keys()) : [];
			if (prompt && words.length > 0) {
				this.echo = {
					prompt,
					state: prompt.state(),
					typed: letter.toLowerCase(),
					words,
					at: host.now(),
				};
			}
		}
		return false;
	}

	/** The "es" of "yes" and its Enter, after `y` answered: taken quietly, within `ECHO_MS` of the last key. */
	private restOfWord(data: string, host: AnswerHost): boolean {
		const echo = this.echo;
		if (!echo) return false;
		const now = host.now();
		if (now - echo.at > ECHO_MS) {
			this.echo = undefined;
			return false;
		}
		let acted = false;
		try {
			acted = echo.prompt.state() !== echo.state;
		} catch {
			acted = false;
		}
		// The question did nothing with the key (it was typing): the word is the prompt's.
		if (!acted) {
			this.echo = undefined;
			return false;
		}
		if (matchesKey(data, "enter")) {
			this.echo = undefined;
			return echo.words.includes(echo.typed);
		}
		const letter = printableKey(data);
		const typed = letter ? `${echo.typed}${letter.toLowerCase()}` : undefined;
		if (typed && echo.words.some((word) => word.startsWith(typed))) {
			echo.typed = typed;
			echo.at = now;
			return true;
		}
		this.echo = undefined;
		return false;
	}
}
