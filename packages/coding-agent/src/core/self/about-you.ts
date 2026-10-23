/**
 * ABOUT YOU (D-82): what a person told Relay about themselves in the first run, in one small record of their own.
 *
 * One file per person on this machine, `<agentDir>/about-you.json`, readable by them alone: what they want to do, their
 * idea in their own words and what Relay heard in it, whether they have some of it already, what they call it, and the
 * project the first run set up for it. Each answer keeps where it came from and when. Relay's self record shows it as
 * its `aboutYou` part (D-77), and the window's About you page shows it and lets the person change any of it.
 *
 * Nothing in it is guessed: "what I heard" is the person's own sentences, said back in the second person, never a
 * model's reading of them.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SelfAboutYou } from "../../panel/api-types.js";
import { whatIHeard } from "./heard.js";

export { whatIHeard } from "./heard.js";

export const ABOUT_YOU_FILE = "about-you.json";

/** The four things a person can want, as the About you screen offers them. */
export const ABOUT_YOU_GOALS = ["build", "improve", "daily", "learn"] as const;
export type AboutYouGoal = (typeof ABOUT_YOU_GOALS)[number];

/** Each goal in the screen's words. */
export const GOAL_WORDS: Record<AboutYouGoal, { name: string; detail: string }> = {
	build: { name: "Build my idea", detail: "an app, a website or a tool" },
	improve: { name: "Improve what I have", detail: "something that already exists" },
	daily: { name: "Help with my daily code", detail: "I write code most days" },
	learn: { name: "Learn to build", detail: "show me how, one step at a time" },
};

/** Where the idea starts: from nothing, from a repository on GitHub, or from a folder on this computer. */
export const ABOUT_YOU_STARTS = ["fresh", "github", "folder"] as const;
export type AboutYouStart = (typeof ABOUT_YOU_STARTS)[number];

/** Where an answer came from, and when it was given. */
export interface AboutYouSourced {
	source: string;
	at: number;
}

export interface AboutYouRecord {
	version: 1;
	goal?: AboutYouSourced & { value: AboutYouGoal };
	/** The idea in the person's words, and what Relay heard in them. */
	idea?: AboutYouSourced & { words: string; heard: string[] };
	/** What they have of it already; for GitHub the repository, for a folder its path. */
	have?: AboutYouSourced & { value: AboutYouStart; github?: string; folder?: string };
	/** What they call it, in their words: Home's heading. */
	name?: AboutYouSourced & { value: string };
	/** The project the first run set up for it. */
	project?: AboutYouSourced & { path: string };
}

/** What the window says it was given by: the screens are where every answer comes from. */
export const ABOUT_YOU_SOURCES = {
	firstRun: "you, in the Relay window's first run",
	/** The same first run in the terminal (D-86). */
	terminal: "you, in Relay's first run in the terminal",
	changed: "you, on the Relay window's About you page",
	name: "the first thing your idea says, in your words",
	setup: "Relay's setup, in the Relay window",
} as const;

const MAX_IDEA_CHARS = 4000;
const MAX_NAME_CHARS = 80;

export function aboutYouPath(agentDir: string): string {
	return join(agentDir, ABOUT_YOU_FILE);
}

/** The record, or an empty one when there is none yet. A file that cannot be read is an error, never an empty record. */
export async function readAboutYou(agentDir: string): Promise<AboutYouRecord> {
	let text: string;
	try {
		text = await readFile(aboutYouPath(agentDir), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1 };
		throw error;
	}
	const value: unknown = JSON.parse(text);
	if (!value || typeof value !== "object" || (value as { version?: unknown }).version !== 1) {
		throw new Error(`${aboutYouPath(agentDir)} is not an About you record this Relay can read.`);
	}
	return value as AboutYouRecord;
}

export async function writeAboutYou(agentDir: string, record: AboutYouRecord): Promise<void> {
	const file = aboutYouPath(agentDir);
	await mkdir(dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
	await rename(temp, file);
}

/** What the person changes in one go: any of the answers, as the screens send them. */
export interface AboutYouChange {
	goal?: unknown;
	idea?: unknown;
	have?: unknown;
	github?: unknown;
	folder?: unknown;
	name?: unknown;
}

/**
 * Applies one change from the window, checked: a goal and a start from their lists, an idea and a name that are text.
 * A new idea names the project after its first sentence unless the person named it themselves. Throws a sentence that
 * says what was wrong.
 */
export function changeAboutYou(
	record: AboutYouRecord,
	change: AboutYouChange,
	options: { source: string; now: number },
): AboutYouRecord {
	const next: AboutYouRecord = { ...record };
	const stamp = { source: options.source, at: options.now };
	if (change.goal !== undefined) {
		if (!ABOUT_YOU_GOALS.includes(change.goal as AboutYouGoal)) {
			throw new Error(`Choose one of: ${ABOUT_YOU_GOALS.join(", ")}.`);
		}
		next.goal = { value: change.goal as AboutYouGoal, ...stamp };
	}
	if (change.idea !== undefined) {
		const words = typeof change.idea === "string" ? change.idea.trim() : "";
		if (!words) throw new Error("Tell Relay your idea first, in your own words.");
		if (words.length > MAX_IDEA_CHARS) throw new Error(`Keep the idea under ${MAX_IDEA_CHARS} characters.`);
		next.idea = { words, heard: whatIHeard(words), ...stamp };
		if (!next.name || next.name.source === ABOUT_YOU_SOURCES.name) {
			const name = nameFromIdea(words);
			if (name) next.name = { value: name, source: ABOUT_YOU_SOURCES.name, at: options.now };
		}
	}
	if (change.have !== undefined) {
		if (!ABOUT_YOU_STARTS.includes(change.have as AboutYouStart)) {
			throw new Error(`Say where it starts: ${ABOUT_YOU_STARTS.join(", ")}.`);
		}
		const value = change.have as AboutYouStart;
		const github = typeof change.github === "string" ? change.github.trim() : "";
		const folder = typeof change.folder === "string" ? change.folder.trim() : "";
		if (value === "github" && !github) throw new Error("Give the repository on GitHub, such as owner/name.");
		if (value === "folder" && !folder) throw new Error("Give the folder on this computer.");
		next.have = {
			value,
			...(value === "github" ? { github } : {}),
			...(value === "folder" ? { folder } : {}),
			...stamp,
		};
	}
	if (change.name !== undefined) {
		const name = typeof change.name === "string" ? change.name.trim().replace(/\s+/gu, " ") : "";
		if (!name) throw new Error("Give it a name, in your own words.");
		if (name.length > MAX_NAME_CHARS) throw new Error(`Keep the name under ${MAX_NAME_CHARS} characters.`);
		next.name = { value: name, ...stamp };
	}
	return next;
}

/** The record as Relay's self record and the window show it: every answer with its source and time. */
export function toSelfAboutYou(record: AboutYouRecord, source: string, now: number): SelfAboutYou {
	const { goal, idea, have, name, project } = record;
	return {
		source,
		at: now,
		...(goal
			? { goal: { value: goal.value, words: GOAL_WORDS[goal.value].name, source: goal.source, at: goal.at } }
			: {}),
		...(idea ? { idea: { words: idea.words, heard: [...idea.heard], source: idea.source, at: idea.at } } : {}),
		...(have
			? {
					have: {
						value: have.value,
						...(have.github ? { github: have.github } : {}),
						...(have.folder ? { folder: have.folder } : {}),
						source: have.source,
						at: have.at,
					},
				}
			: {}),
		...(name ? { name: { value: name.value, source: name.source, at: name.at } } : {}),
		...(project ? { project: { path: project.path, source: project.source, at: project.at } } : {}),
	};
}

/** "A booking page for my yoga classes", from the idea's first sentence, cut at a word to fit a heading. */
export function nameFromIdea(words: string): string | undefined {
	const first = whatIHeard(words)[0];
	if (!first) return undefined;
	const named = first.charAt(0).toUpperCase() + first.slice(1);
	if (named.length <= 48) return named;
	const cut = named.slice(0, 48);
	const space = cut.lastIndexOf(" ");
	return `${(space > 24 ? cut.slice(0, space) : cut).replace(/[,;:]$/u, "")}…`;
}
