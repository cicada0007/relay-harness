/**
 * What the person says about themselves in chat (D-96), found by a small set of rules: no model is asked.
 *
 * Two kinds of finding:
 * - **statements**, said once and meant to last: "I prefer small PRs", "always run the tests first", "use pnpm",
 *   "never touch vendor/", "the deadline is Friday", "keep each task under $2";
 * - **corrections**, which may be about this file this time: "stop adding comments", "too many emojis", "shorter".
 *   One is counted, not learned; the same correction in a later message makes it a fact (`noteCorrection`).
 *
 * Only the person's own sentences count: fenced code, quoted lines and links are left out, and a question, a sentence
 * that starts with "if" and anything unsure ("maybe", "not sure") says nothing. The rules are written to miss rather
 * than to guess.
 */

import type { ClientCandidate, ClientFactKind } from "./model.js";

/** A statement or a correction, before it is learned: what it says and the sentence it was found in. */
export interface ChatFinding extends Omit<ClientCandidate, "source" | "explicit" | "held"> {
	said: string;
}

export interface ChatFindings {
	statements: ChatFinding[];
	corrections: Array<Omit<ChatFinding, "confidence">>;
}

const MAX_SENTENCES = 40;
const MAX_SENTENCE_CHARS = 240;
const MAX_REST_CHARS = 100;

/** Finds what a chat message says about the person. */
export function detectChatFindings(message: string): ChatFindings {
	const findings: ChatFindings = { statements: [], corrections: [] };
	for (const sentence of sentencesOf(message)) {
		const statements = statementsIn(sentence);
		if (statements.length > 0) {
			for (const statement of statements) {
				if (!findings.statements.some((each) => each.topic === statement.topic && each.value === statement.value)) {
					findings.statements.push(statement);
				}
			}
			continue;
		}
		const correction = correctionIn(sentence);
		if (correction && !findings.corrections.some((each) => each.topic === correction.topic)) {
			findings.corrections.push(correction);
		}
	}
	return findings;
}

interface Sentence {
	/** The sentence as written, lead-ins taken off. */
	text: string;
	/** The whole sentence, as the person wrote it: what `said` records. */
	said: string;
	/** It began with "from now on", "going forward" or the like: it is meant to last. */
	lasting: boolean;
	/** It said "in this repo", "here", "for this project": it is about this project. */
	here: boolean;
	/** It said "in general", "everywhere", "all my projects": it is about the person. */
	everywhere: boolean;
}

const QUESTION_START =
	/^(?:can|could|would|shall|will|what|why|how|when|where|which|who|whose|whom)\b|^(?:do|does|did|is|are|was|were|have|has|should|may|might)\s+(?:you|we|i|they|it|this|that|there|he|she|relay)\b/iu;
const UNSURE = /\b(?:maybe|perhaps|not sure|i think|i guess|might|possibly|probably)\b/iu;
const LEAD_INS: Array<{ pattern: RegExp; mark?: "lasting" | "here" | "everywhere" }> = [
	{ pattern: /^(?:ok(?:ay)?|so|also|and|oh|hey|btw|fyi|relay|hi|note)\b[,:]?\s*/iu },
	{ pattern: /^(?:please|pls|plz|kindly)\b[,:]?\s*/iu },
	{
		pattern:
			/^(?:from now on|going forward|in (?:the )?future|for the future|for future (?:tasks|work)|remember(?: that)?)\b[,:]?\s*/iu,
		mark: "lasting",
	},
	{
		pattern: /^(?:(?:in|for) this (?:repo|repository|project|codebase|app)\b[,:]?|here[,:])\s*/iu,
		mark: "here",
	},
	{
		pattern:
			/^(?:in general|generally|everywhere|by default|for all (?:of )?my projects|in all (?:of )?my projects|across (?:all )?(?:my )?projects)\b[,:]?\s*/iu,
		mark: "everywhere",
	},
];
const HERE = /\b(?:in|for|on) this (?:repo|repository|project|codebase|app)\b|\bhere\b(?!['’])/iu;
const EVERYWHERE =
	/\b(?:in general|everywhere|by default|all (?:of )?my projects|every project|any project|i always)\b/iu;

/** The person's own sentences: no code, quotes or links, at most forty. */
export function sentencesOf(message: string): Sentence[] {
	const text = message
		.replace(/```[\s\S]*?(?:```|$)/gu, "\n")
		.replace(/~~~[\s\S]*?(?:~~~|$)/gu, "\n")
		.split("\n")
		.filter((line) => !/^\s*>/u.test(line) && !/^\s{4,}\S/u.test(line))
		.join("\n")
		.replace(/`([^`\n]{1,80})`/gu, "$1")
		.replace(/\bhttps?:\/\/\S+/giu, " ");
	const sentences: Sentence[] = [];
	for (const raw of text.split(/(?<=[.!?])\s+|\n+|;\s*/u)) {
		const said = raw.replace(/\s+/gu, " ").trim();
		if (!said || said.length > MAX_SENTENCE_CHARS || !/\p{L}/u.test(said)) continue;
		if (said.endsWith("?") || UNSURE.test(said)) continue;
		let body = said.replace(/[.!]+$/u, "").trim();
		const sentence: Sentence = { text: body, said, lasting: false, here: false, everywhere: false };
		for (let changed = true; changed; ) {
			changed = false;
			for (const { pattern, mark } of LEAD_INS) {
				const next = body.replace(pattern, "");
				if (next !== body) {
					body = next.trim();
					if (mark) sentence[mark] = true;
					changed = true;
				}
			}
		}
		if (!body || QUESTION_START.test(body) || /^if\b/iu.test(body)) continue;
		sentence.text = body;
		sentence.here ||= HERE.test(body);
		sentence.everywhere ||= EVERYWHERE.test(body);
		sentences.push(sentence);
		if (sentences.length >= MAX_SENTENCES) break;
	}
	return sentences;
}

// ── Statements ──

const PM = "(npm|pnpm|yarn|bun)";
const PM_USE = new RegExp(
	`\\b(?:use|using|prefer|switch to|switched to|stick to|stick with|we use|i use|we're using|we are using|only use|always use)\\s+${PM}\\b`,
	"iu",
);
const PM_NOT = new RegExp(`\\b${PM},?\\s+not\\s+${PM}\\b`, "iu");
const PM_NOT_FIRST = new RegExp(
	`\\b(?:not|never|don't use|do not use)\\s+${PM},?\\s+(?:use\\s+|but\\s+)?${PM}\\b`,
	"iu",
);
const NEGATED_BEFORE = /\b(?:don't|do not|never|stop|no longer|not)\s+(?:\w+\s+){0,2}$/iu;
const STRONG_PM = /\b(?:prefer|always|only|we use|i use|stick|switch|not|we're using|we are using)\b/iu;

const TEST_FRAMEWORKS = [
	"vitest",
	"jest",
	"mocha",
	"jasmine",
	"ava",
	"pytest",
	"unittest",
	"rspec",
	"minitest",
	"playwright",
	"cypress",
	"node:test",
	"go test",
	"cargo test",
];
const TF = `(${TEST_FRAMEWORKS.map(escapeRegExp).join("|")})`;
const TF_USE = new RegExp(
	`\\b(?:use|using|prefer|switch to|stick to|stick with|we use|i use|(?:write|run) (?:the |our |my )?tests (?:with|in|using)|test (?:with|using)|tests (?:in|with))\\s+${TF}(?![\\w:])`,
	"iu",
);
const TF_NOT = new RegExp(`\\b${TF},?\\s+not\\s+${TF}(?![\\w:])`, "iu");

const LANGUAGES: Record<string, string> = {
	typescript: "TypeScript",
	javascript: "JavaScript",
	python: "Python",
	golang: "Go",
	rust: "Rust",
	java: "Java",
	kotlin: "Kotlin",
	swift: "Swift",
	ruby: "Ruby",
	php: "PHP",
	elixir: "Elixir",
	scala: "Scala",
	dart: "Dart",
	"c#": "C#",
	"c++": "C++",
};
const LANG = `(${Object.keys(LANGUAGES).map(escapeRegExp).join("|")})`;
const LANG_IN = new RegExp(
	`\\b(?:write|written|build|code|implement|make|do)\\b[^.,;]{0,30}?\\bin\\s+${LANG}(?![\\w#+])`,
	"iu",
);
const LANG_USE = new RegExp(
	`\\b(?:prefer|i use|we use|stick to|stick with|switch to|always use|i code in|we code in)\\s+${LANG}(?![\\w#+])`,
	"iu",
);
const LANG_NOT = new RegExp(`\\b${LANG},?\\s+not\\s+${LANG}(?![\\w#+])`, "iu");
/** "Go" is a word as well as a language: only a capital G, after "in", counts. */
const GO_IN = /\b(?:write|written|build|code|implement|make|do)\b[^.,;]{0,30}?\bin Go\b/u;

const HUMAN_LANGUAGES = [
	"English",
	"Spanish",
	"French",
	"German",
	"Portuguese",
	"Italian",
	"Dutch",
	"Japanese",
	"Chinese",
	"Mandarin",
	"Korean",
	"Hindi",
	"Arabic",
	"Russian",
	"Polish",
	"Turkish",
	"Swedish",
	"Ukrainian",
	"Indonesian",
	"Vietnamese",
];
const HUMAN = `(${HUMAN_LANGUAGES.join("|")})`;
const REPLY_IN = new RegExp(
	`\\b(?:reply|answer|respond|talk|write|speak|explain|report)(?: to me| back)?\\s+in\\s+${HUMAN}\\b|\\b(?:i speak|my (?:first )?language is|i'm more comfortable in|i am more comfortable in)\\s+${HUMAN}\\b`,
	"iu",
);

const NAMING: Record<string, string> = {
	camelcase: "camelCase",
	"camel case": "camelCase",
	snake_case: "snake_case",
	"snake case": "snake_case",
	"kebab-case": "kebab-case",
	"kebab case": "kebab-case",
	pascalcase: "PascalCase",
	"pascal case": "PascalCase",
};
const NAMING_WORD = /\b(camelcase|camel case|snake_case|snake case|kebab-case|kebab case|pascalcase|pascal case)\b/iu;
const NAMING_CUE = /\b(?:use|prefer|always|names?|naming|variables?|functions?|identifiers?|files?)\b/iu;

const PR_SIZE =
	/\b(small|smaller|tiny|focused|short|big|bigger|large|larger)\s+(?:prs|pull requests|pull-requests|diffs|changesets)\b/iu;
const PR_SIZE_CUE = /\b(?:prefer|like|love|want|keep|make|rather|please|always|only|open)\b/iu;
const PR_KEEP =
	/\bkeep (?:the |your |each |every )?(?:prs|pull requests|changes|diffs) (small|short|focused|tight)\b/iu;
const PR_ONE = /\bone (?:pr|pull request) (?:per|for each) (?:change|task|feature|fix|thing)\b/iu;

const LASTING = /\b(?:never|always|prefer|i like|in general|from now on|ever|any more|anymore|minimal|fewer|less)\b/iu;
const COMMENTS_FEWER =
	/\b(?:no|fewer|less|minimal|minimum|sparse|don't (?:add|write|leave)|do not (?:add|write|leave)|never (?:add|write|leave)|avoid)\s+(?:code\s+|inline\s+|unnecessary\s+|obvious\s+|extra\s+|any\s+)?comments\b/iu;
const COMMENTS_MORE =
	/\b(?:more|detailed|thorough|plenty of)\s+comments\b|\balways (?:add|write) comments\b|\bcomment (?:your|the|all) code\b/iu;

const REPORT_SHORT =
	/\b(?:keep|make)\s+(?:your |the |my )?(?:reports?|answers?|replies|responses|summaries|messages|updates|explanations)\s+(?:short|brief|concise|tight|to the point)\b|\b(?:be|stay)\s+(?:brief|concise|terse)\b/iu;
const REPORT_DETAILED =
	/\b(?:keep|make)\s+(?:your |the |my )?(?:reports?|answers?|replies|responses|summaries|explanations)\s+(?:detailed|thorough|long|longer|in depth)\b/iu;
const REPORT_PLAIN =
	/\b(?:use|in|with|write in|explain in|talk in)\s+(?:plain|simple|everyday)\s+(?:words|english|language)\b|\bno jargon\b/iu;

const INDENT_USE = /\b(?:use|prefer|indent with|always use|we use)\s+(tabs|spaces)\b/iu;
const INDENT_NOT = /\b(tabs|spaces),?\s+not\s+(tabs|spaces)\b/iu;
const INDENT_WIDTH = /\b(2|two|4|four)[- ]spaces?\s+(?:indent|indents|indentation)\b/iu;

const NEVER_TOUCH =
	/\b(?:never|don't ever|do not ever|please never)\s+(touch|modify|edit|change|delete|remove|rewrite)\s+(.+)$/iu;
const DONT_TOUCH_PATH = /\b(?:don't|do not)\s+(?:touch|modify|edit)\s+(?:the\s+)?(\S*[/.]\S*)/iu;
const LEAVE_ALONE = /\bleave\s+(?:the\s+)?(\S*[/.]\S*)\s+alone\b/iu;

const RULE =
	/^(?:you should |you must |make sure (?:you |to )?|remember to |be sure to |)(always|never|don't ever|do not ever)\s+(.+)$/iu;
const PREFER = /^i(?:'d| would)? (?:really |much |strongly |)(?:prefer|rather)\s+(.+)$|^my preference is\s+(.+)$/iu;
const DISLIKE = /^i (?:really |)(?:hate|dislike|don't like|do not like|can't stand|cannot stand)\s+(.+)$/iu;
/** "Always the same error" is not a rule: a rule starts with what to do. */
const NOT_A_RULE = /^(?:the|a|an|this|that|it|same|my|your|so|been|was|has|have|had|is|are|mind|ever|again)\b/iu;
const EMOJIS = /\b(?:no|never use|don't use|do not use|stop using|without)\s+emoj(?:i|is)\b/iu;

const DEADLINE = [
	/\b(?:the |our |my )?deadline (?:is|:)\s+(.+)$/iu,
	/\b(?:it'?s |this is |the project is )?due (?:on|by)\s+(.+)$/iu,
	/\b(?:need|needs|have|has|got) to (?:ship|launch|release|deliver|demo|finish|submit)(?: (?:it|this|the \w+))? (?:by|on|before)\s+(.+)$/iu,
	/\b(?:we|i) (?:ship|launch|release|demo)s? (?:it )?(?:on|by|before)\s+(.+)$/iu,
];

const MONEY = "\\$\\s?(\\d+(?:\\.\\d{1,2})?)";
const BUDGET = (unit: string) => [
	new RegExp(`\\b(?:keep|stay)\\s+(?:each |every |a |any )?${unit}s?\\s+(?:under|below|within|to)\\s+${MONEY}`, "iu"),
	new RegExp(
		`\\b(?:no more than|at most|max(?:imum)?(?: of)?|don't spend more than|do not spend more than|never spend more than|spend (?:at most|no more than|under))\\s+${MONEY}\\s+(?:a|per|on (?:a|each)|each|every)\\s+${unit}\\b`,
		"iu",
	),
	new RegExp(`${MONEY}\\s+(?:a|per)\\s+${unit}\\s+(?:max|at most|tops|is my limit|is the limit)\\b`, "iu"),
	new RegExp(`\\bmy (?:budget|limit) is ${MONEY}\\s+(?:a|per)\\s+${unit}\\b`, "iu"),
];
const BUDGET_TASK = BUDGET("task");
const BUDGET_DAY = BUDGET("day");
const BUDGET_LOW =
	/\b(?:tight|small|low|limited|shoestring)\s+budget\b|\bkeep (?:the |my |our )?(?:costs?|spend|spending) (?:low|down)\b|\buse (?:the )?cheap(?:er|est)? models?\b/iu;

const GOAL = /^(?:my|our|the) (?:main |big |real )?goal is (?:to )?(.+)$/iu;
const BUILDING = /^(?:i'm|i am|we're|we are) building ((?:a|an|my|our) .+)$/iu;

/** Everything a sentence says outright. A sentence a specific rule matched is not read again by the general ones. */
function statementsIn(sentence: Sentence): ChatFinding[] {
	const found: ChatFinding[] = [];
	const { text, said } = sentence;
	const add = (finding: Omit<ChatFinding, "said">) => found.push({ ...finding, said });
	const tooling = (): "person" | "project" => (sentence.everywhere && !sentence.here ? "person" : "project");
	const personal = (): "person" | "project" => (sentence.here ? "project" : "person");

	// Package manager.
	const pm = packageManagerIn(text);
	if (pm) {
		add({
			text: `Use ${pm.value} for packages`,
			kind: "preference",
			topic: "package-manager",
			value: pm.value,
			scope: tooling(),
			confidence: pm.strong ? 0.9 : 0.8,
		});
	}
	// Test framework.
	const tf = TF_NOT.exec(text)?.[1] ?? positive(TF_USE, text)?.[1];
	if (tf) {
		const value = tf.toLowerCase();
		add({
			text: `Write tests with ${value}`,
			kind: "preference",
			topic: "test-framework",
			value,
			scope: tooling(),
			confidence: 0.85,
		});
	}
	// Programming language.
	const lang = LANG_NOT.exec(text)?.[1] ?? positive(LANG_IN, text)?.[1] ?? positive(LANG_USE, text)?.[1];
	const language = lang ? LANGUAGES[lang.toLowerCase()] : GO_IN.test(text) ? "Go" : undefined;
	if (language) {
		add({
			text: `Write code in ${language}`,
			kind: "preference",
			topic: "language",
			value: language,
			scope: tooling(),
			confidence: 0.8,
		});
	}
	// The language replies are in.
	const reply = REPLY_IN.exec(text);
	const human = reply?.[1] ?? reply?.[2];
	if (human) {
		const value = human.charAt(0).toUpperCase() + human.slice(1).toLowerCase();
		add({
			text: `Reply in ${value}`,
			kind: "preference",
			topic: "reply-language",
			value,
			scope: "person",
			confidence: 0.9,
		});
	}
	// Naming.
	const naming = NAMING_WORD.exec(text)?.[1];
	if (naming && NAMING_CUE.test(text.replace(NAMING_WORD, ""))) {
		const value = NAMING[naming.toLowerCase()] ?? naming;
		add({
			text: `Use ${value} names`,
			kind: "preference",
			topic: "naming",
			value,
			scope: tooling(),
			confidence: 0.8,
		});
	}
	// Pull request size.
	const size = prSizeIn(text);
	if (size) {
		add({
			text: size === "small" ? "Keep pull requests small" : "Bigger pull requests are fine",
			kind: "preference",
			topic: "pr-size",
			value: size,
			scope: personal(),
			confidence: 0.85,
		});
	}
	// Comments, when said to last; otherwise a correction.
	if (COMMENTS_FEWER.test(text) && (sentence.lasting || LASTING.test(text))) {
		add({
			text: "Write few code comments",
			kind: "preference",
			topic: "comments",
			value: "fewer",
			scope: personal(),
			confidence: 0.85,
		});
	} else if (
		COMMENTS_MORE.test(text) &&
		(sentence.lasting || LASTING.test(text) || /\bmore comments\b/iu.test(text))
	) {
		add({
			text: "Comment the code well",
			kind: "preference",
			topic: "comments",
			value: "more",
			scope: personal(),
			confidence: 0.8,
		});
	}
	// How reports and answers read.
	if (REPORT_SHORT.test(text)) {
		add({
			text: "Keep reports and answers short",
			kind: "preference",
			topic: "report-length",
			value: "short",
			scope: "person",
			confidence: 0.8,
		});
	} else if (REPORT_DETAILED.test(text)) {
		add({
			text: "Give detailed reports and answers",
			kind: "preference",
			topic: "report-length",
			value: "detailed",
			scope: "person",
			confidence: 0.8,
		});
	}
	if (REPORT_PLAIN.test(text)) {
		add({
			text: "Explain in plain words, no jargon",
			kind: "preference",
			topic: "report-words",
			value: "plain",
			scope: "person",
			confidence: 0.8,
		});
	}
	// Indentation.
	const indent = INDENT_NOT.exec(text)?.[1] ?? positive(INDENT_USE, text)?.[1];
	const width = INDENT_WIDTH.exec(text)?.[1];
	const indentValue = width
		? `${width === "two" ? "2" : width === "four" ? "4" : width} spaces`
		: indent?.toLowerCase();
	if (indentValue) {
		add({
			text: `Indent with ${indentValue}`,
			kind: "preference",
			topic: "indentation",
			value: indentValue,
			scope: tooling(),
			confidence: 0.85,
		});
	}
	// Emojis, when said to last; otherwise a correction.
	if (EMOJIS.test(text) && (sentence.lasting || LASTING.test(text))) {
		add({
			text: "Avoid emojis",
			kind: "dislike",
			topic: "dislike:emojis",
			value: "avoid",
			scope: "person",
			confidence: 0.85,
		});
	}
	// Places never to touch.
	const never = NEVER_TOUCH.exec(text);
	const touch = never?.[2] ?? DONT_TOUCH_PATH.exec(text)?.[1] ?? LEAVE_ALONE.exec(text)?.[1];
	const target = touch ? targetOf(touch) : undefined;
	if (target) {
		add({
			text: `Never ${never?.[1]?.toLowerCase() ?? "touch"} ${target}`,
			kind: "constraint",
			topic: `never-touch:${normalize(target.replace(/^the\s+/iu, ""))}`,
			value: "never",
			scope: "project",
			confidence: never ? 0.9 : 0.75,
		});
	}
	// Deadlines.
	for (const pattern of DEADLINE) {
		const when = pattern.exec(text)?.[1];
		if (when && when.length <= 40 && /\w/u.test(when)) {
			const words = when.replace(/[.,;]+$/u, "").trim();
			add({
				text: `Deadline: ${words}`,
				kind: "constraint",
				topic: "deadline",
				value: normalize(words),
				scope: "project",
				confidence: 0.85,
			});
			break;
		}
	}
	// Budget habits.
	const perTask = firstMatch(BUDGET_TASK, text);
	if (perTask) {
		const usd = Number(perTask);
		add({
			text: `Keep a task under $${usd.toFixed(2)}`,
			kind: "constraint",
			topic: "budget-task",
			value: usd.toFixed(2),
			scope: personal(),
			confidence: 0.9,
		});
	}
	const perDay = firstMatch(BUDGET_DAY, text);
	if (perDay) {
		const usd = Number(perDay);
		add({
			text: `Keep a day's work under $${usd.toFixed(2)}`,
			kind: "constraint",
			topic: "budget-day",
			value: usd.toFixed(2),
			scope: personal(),
			confidence: 0.9,
		});
	}
	if (!perTask && !perDay && BUDGET_LOW.test(text)) {
		add({
			text: "Keep costs low",
			kind: "constraint",
			topic: "budget-style",
			value: "low",
			scope: personal(),
			confidence: 0.8,
		});
	}
	if (found.length > 0) return found;

	// The general rules, for a sentence nothing specific matched.
	const rule = RULE.exec(text);
	if (rule?.[1] && rule[2]) {
		const never = !/^always$/iu.test(rule[1]);
		const rest = restOf(rule[2]);
		if (rest && rest.includes(" ") && !NOT_A_RULE.test(rest)) {
			add({
				text: `${never ? "Never" : "Always"} ${rest}`,
				kind: "constraint",
				topic: `rule:${normalize(rest)}`,
				value: never ? "never" : "always",
				scope: sentence.here || /\S[/.]\S/u.test(rest) ? "project" : "person",
				confidence: 0.85,
			});
			return found;
		}
	}
	const prefer = PREFER.exec(text);
	const preferred = restOf(prefer?.[1] ?? prefer?.[2] ?? "");
	if (preferred) {
		add({
			text: `Prefers ${preferred}`,
			kind: "preference",
			topic: `prefer:${normalize(preferred)}`,
			value: "yes",
			scope: personal(),
			confidence: 0.8,
		});
		return found;
	}
	const disliked = restOf(DISLIKE.exec(text)?.[1] ?? "");
	if (disliked) {
		const when = /^(?:it )?when you (.+)$/iu.exec(disliked)?.[1];
		add({
			text: when ? `Do not ${when}` : `Avoid ${disliked}`,
			kind: "dislike",
			topic: `dislike:${normalize(disliked)}`,
			value: "avoid",
			scope: personal(),
			confidence: 0.8,
		});
		return found;
	}
	const goal = restOf(GOAL.exec(text)?.[1] ?? "");
	if (goal) {
		add({
			text: `Goal: ${goal}`,
			kind: "goal",
			topic: `goal:${normalize(goal)}`,
			value: "yes",
			scope: "project",
			confidence: 0.8,
		});
		return found;
	}
	const building = restOf(BUILDING.exec(text)?.[1] ?? "");
	if (building) {
		add({
			text: `Is building: ${building}`,
			kind: "goal",
			topic: `goal:${normalize(building)}`,
			value: "yes",
			scope: "project",
			confidence: 0.75,
		});
	}
	return found;
}

function packageManagerIn(text: string): { value: string; strong: boolean } | undefined {
	const not = PM_NOT.exec(text);
	if (not?.[1]) return { value: not[1].toLowerCase(), strong: true };
	const notFirst = PM_NOT_FIRST.exec(text);
	if (notFirst?.[2]) return { value: notFirst[2].toLowerCase(), strong: true };
	const use = positive(PM_USE, text);
	if (use?.[1]) return { value: use[1].toLowerCase(), strong: STRONG_PM.test(text) };
	return undefined;
}

function prSizeIn(text: string): "small" | "large" | undefined {
	if (PR_KEEP.test(text) || PR_ONE.test(text)) return "small";
	const match = PR_SIZE.exec(text);
	if (!match?.[1] || !PR_SIZE_CUE.test(text)) return undefined;
	if (NEGATED_BEFORE.test(text.slice(0, match.index))) return undefined;
	return /^(?:small|smaller|tiny|focused|short)$/iu.test(match[1]) ? "small" : "large";
}

/** A match that no "don't", "never" or "not" comes just before. */
function positive(pattern: RegExp, text: string): RegExpExecArray | undefined {
	const match = pattern.exec(text);
	if (!match) return undefined;
	return NEGATED_BEFORE.test(text.slice(0, match.index)) ? undefined : match;
}

function firstMatch(patterns: readonly RegExp[], text: string): string | undefined {
	for (const pattern of patterns) {
		const value = pattern.exec(text)?.[1];
		if (value) return value;
	}
	return undefined;
}

// ── Corrections ──

const STOP = /\b(?:stop|quit)\s+(adding|writing|using|putting|leaving|creating|making|including)\s+(.+)$/iu;
const REMOVE =
	/\b(?:remove|delete|drop|get rid of)\s+(?:all\s+)?(?:the|those|these|that|your|all)\s+(comments|emojis|emoji|console\.logs?|print statements|debug (?:logs|prints|output)|docstrings|todo comments|extra files|extra notes|logging)\b/iu;
const TOO_MANY = /\btoo many\s+([\p{L}.]+)/iu;
const NO_MORE = /\bno more\s+([\p{L}.]+)/iu;
const BARE_NO = /^no\s+(comments|emojis?|emoji)(?:\s+please)?$/iu;
const TOO_LONG =
	/\b(?:too long|too verbose|too wordy|way too much text)\b|^(?:shorter|more concise|less verbose)(?:\s+(?:please|answers|replies|reports))?$/iu;
const PRONOUNS = /^(?:it|that|this|them|those|these|things|stuff|everything|one|ones)$/iu;

/** What a correction is about, or undefined when the sentence corrects nothing Relay can name. */
function correctionIn(sentence: Sentence): Omit<ChatFinding, "confidence"> | undefined {
	const { text, said } = sentence;
	const named = (found: Omit<ChatFinding, "confidence" | "said"> | undefined) =>
		found ? { ...found, said } : undefined;
	if (TOO_LONG.test(text)) {
		return named({
			text: "Keep reports and answers short",
			kind: "preference",
			topic: "report-length",
			value: "short",
			scope: "person",
		});
	}
	if (COMMENTS_FEWER.test(text)) return named(known("comments"));
	if (EMOJIS.test(text)) return named(known("emojis"));
	const object = BARE_NO.exec(text)?.[1] ?? REMOVE.exec(text)?.[1];
	if (object) return named(known(object) ?? avoid(object));
	const stop = STOP.exec(text);
	if (stop?.[1] && stop[2]) {
		const rest = restOf(stop[2], 40);
		if (rest && !PRONOUNS.test(rest)) return named(known(rest) ?? avoid(`${stop[1].toLowerCase()} ${rest}`));
	}
	const many = TOO_MANY.exec(text)?.[1];
	if (many && !PRONOUNS.test(many)) {
		return named(
			known(many) ?? {
				text: `Use fewer ${many.toLowerCase()}`,
				kind: "preference",
				topic: `fewer:${normalize(many)}`,
				value: "fewer",
				scope: "person",
			},
		);
	}
	const more = NO_MORE.exec(text)?.[1];
	if (more && !PRONOUNS.test(more)) return named(known(more) ?? avoid(more));
	return undefined;
}

/** The corrections Relay has a fact of its own for. */
function known(object: string): Omit<ChatFinding, "confidence" | "said"> | undefined {
	const key = normalize(object);
	if (/^(?:code |todo |inline )?comments?$/u.test(key)) {
		return {
			text: "Write few code comments",
			kind: "preference",
			topic: "comments",
			value: "fewer",
			scope: "person",
		};
	}
	if (/^emojis?$/u.test(key)) {
		return { text: "Avoid emojis", kind: "dislike", topic: "dislike:emojis", value: "avoid", scope: "person" };
	}
	if (/^(?:console.logs?|print statements|debug (?:logs|prints|output)|logging)$/u.test(key)) {
		return {
			text: "Avoid leaving debug output in the code",
			kind: "dislike",
			topic: "dislike:debug-output",
			value: "avoid",
			scope: "person",
		};
	}
	return undefined;
}

function avoid(object: string): Omit<ChatFinding, "confidence" | "said"> | undefined {
	const rest = restOf(object, 40);
	if (!rest) return undefined;
	const kind: ClientFactKind = "dislike";
	return { text: `Avoid ${rest}`, kind, topic: `dislike:${normalize(rest)}`, value: "avoid", scope: "person" };
}

// ── Words ──

/** The rest of a sentence, cut at a reason or a condition, as it is kept in a fact. */
function restOf(text: string, max = MAX_REST_CHARS): string | undefined {
	const rest = text
		.split(/\s+(?:because|since|unless|so that|as long as|except)\b|,\s+(?:because|since|unless|but)\b/iu)[0]
		?.replace(/[.,;:!]+$/u, "")
		.trim();
	if (!rest || rest.length > max || !/\p{L}/u.test(rest)) return undefined;
	return rest;
}

/** A file, folder or thing never to touch, as written, without trailing words. */
function targetOf(text: string): string | undefined {
	const rest = restOf(text, 80);
	if (!rest) return undefined;
	const words = rest.split(/\s+/u);
	const path = words.find((word) => /\S[/.]\S|\/$/u.test(word));
	if (path) return path.replace(/[,;:]+$/u, "");
	return words.length <= 6 ? rest : undefined;
}

/** A topic's key: lower case, letters, digits, `/`, `.` and `-`, single spaces. */
export function normalize(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}/.\-_$ ]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim()
		.slice(0, 80);
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
