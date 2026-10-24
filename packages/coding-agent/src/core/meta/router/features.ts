/**
 * THE REPOSITORY'S LANGUAGE AND SIZE, AS THE ROUTER USES THEM (D-101, amended 25 Oct 2026, round 3).
 *
 * The founder's design has the router choose by a task's kind, its difficulty, the repository's language and size, and
 * what tasks like it did in this repository. Understand now says the last two of the repository (D-100's amendment,
 * `TaskProfile.languages` and `TaskProfile.repoSize`), and the router uses them three ways:
 *
 * - **The starting table** may name languages and sizes in a row (`languages`, `sizes`), first match wins as before. A
 *   row that names them never matches a task whose language or size is not known.
 * - **The outcome store** writes the main language and the size bucket on every arm's line (`ArmOutcome.language`,
 *   `ArmOutcome.repoSize`), and an imported benchmark line may carry them too.
 * - **Learning** keeps, beside each kind and difficulty of task, finer groups by language and size, by language, and by
 *   size (`learn.ts`). The router chooses from the finest group whose results can choose a set, and falls back to a
 *   coarser one below `selfModel.minSamples`, saying which group the choice came from.
 *
 * Within one repository the language and size seldom change, so the finer groups mostly sort the imported benchmark
 * results: a Python repository learns first from the benchmark's Python repositories. Languages are compared without
 * regard to case, so a benchmark's "python" is Understand's "Python".
 */

import type { ArmOutcome, RepoSizeBucket, TaskProfile } from "../types.js";

export const REPO_SIZE_BUCKETS = ["small", "medium", "large"] as const satisfies readonly RepoSizeBucket[];

/** What the router knows of the task's repository: its main language and its size, when Understand said them. */
export interface TaskFeatures {
	language?: string;
	size?: RepoSizeBucket;
}

/** The repository's main language and size bucket from a task's profile. */
export function featuresOf(profile: Pick<TaskProfile, "languages" | "repoSize">): TaskFeatures {
	const language = profile.languages?.[0];
	return {
		...(language ? { language } : {}),
		...(profile.repoSize ? { size: profile.repoSize.bucket } : {}),
	};
}

/** The fields an arm's outcome line carries for them: the profile's main language and size bucket, when it has them. */
export function outcomeFeatures(
	profile: Pick<TaskProfile, "languages" | "repoSize">,
): Pick<ArmOutcome, "language" | "repoSize"> {
	const { language, size } = featuresOf(profile);
	return { ...(language ? { language } : {}), ...(size ? { repoSize: size } : {}) };
}

/** The most characters a language's name may have on an outcome line. */
const LANGUAGE_MAX_CHARS = 40;

/** An outcome line's `language` and `repoSize` as read, or why one is not right, in plain words. */
export function parseOutcomeFeatures(
	line: Record<string, unknown>,
): Pick<ArmOutcome, "language" | "repoSize"> | string {
	const { language, repoSize } = line;
	if (
		language !== undefined &&
		(typeof language !== "string" || language.trim() === "" || language.length > LANGUAGE_MAX_CHARS)
	) {
		return `language is not a language's name (at most ${LANGUAGE_MAX_CHARS} characters)`;
	}
	if (repoSize !== undefined && !REPO_SIZE_BUCKETS.includes(repoSize as RepoSizeBucket)) {
		return `repoSize is not one of ${REPO_SIZE_BUCKETS.join(", ")}`;
	}
	return {
		...(typeof language === "string" ? { language: language.trim() } : {}),
		...(repoSize !== undefined ? { repoSize: repoSize as RepoSizeBucket } : {}),
	};
}

/** A language's name as a key: without regard to case or spaces around it. */
export function languageKey(language: string): string {
	return language.trim().toLowerCase();
}

export function sameLanguage(left: string, right: string): boolean {
	return languageKey(left) === languageKey(right);
}

// ── Groups ──

/** The finer groups the router learns by, finest first. The coarsest, kind and difficulty alone, comes after them. */
export const FINER_GROUPS = ["language-and-size", "language", "size"] as const;
export type FinerGroup = (typeof FINER_GROUPS)[number];

/** What a finer group sorts a task by, or undefined when the task does not say what that group needs. */
export function groupFeatures(group: FinerGroup, features: TaskFeatures): TaskFeatures | undefined {
	switch (group) {
		case "language-and-size":
			return features.language && features.size ? { language: features.language, size: features.size } : undefined;
		case "language":
			return features.language ? { language: features.language } : undefined;
		case "size":
			return features.size ? { size: features.size } : undefined;
	}
}

/** One key for a kind and difficulty of task in one finer group: `bug/hard/python/large`, `bug/hard/-/large`. */
export function groupKey(kind: string, difficulty: string, features: TaskFeatures): string {
	return `${kind}/${difficulty}/${features.language ? languageKey(features.language) : "-"}/${features.size ?? "-"}`;
}

const SIZE_WORDS: Record<RepoSizeBucket, string> = { small: "small", medium: "medium-sized", large: "large" };

/** "Python repositories", "large repositories", "large Python repositories"; or with `one`, "a large Python repository". */
export function repositoryWords(features: TaskFeatures, form: "many" | "one" = "many"): string {
	const words = [features.size ? SIZE_WORDS[features.size] : undefined, features.language].filter(Boolean).join(" ");
	if (form === "many") return words ? `${words} repositories` : "repositories";
	const one = words ? `${words} repository` : "repository";
	return `${anArticle(one) ? "an" : "a"} ${one}`;
}

/** Names said with a vowel sound first: "an R repository", "an HTML repository". */
const SAID_WITH_A_VOWEL = new Set(["r", "f#", "html", "hcl", "sql", "scss"]);

function anArticle(word: string): boolean {
	const first = word.split(" ")[0]?.toLowerCase() ?? "";
	return /^[aeiou]/u.test(first) || SAID_WITH_A_VOWEL.has(first);
}
