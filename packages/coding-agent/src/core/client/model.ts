/**
 * THE CLIENT MODEL (D-96): what Relay knows about the person it works for, and about each of their projects.
 *
 * One file per person on this machine, `<agentDir>/client.json`, readable by them alone. It holds facts about the
 * person (`person`) and, per project, facts about that project (`projects`, keyed as Relay's queue keys a repository,
 * D-05). Every fact has its words, its kind, where it came from, how sure Relay is, when it was learned and when it was
 * last confirmed. Kinds:
 *
 * - **preference**: package manager, test framework, pull request size, naming, comment density, language, how
 *   reports read;
 * - **goal**: what the person is after, from their About you answers (D-82) and what they say they are building;
 * - **constraint**: rules ("never touch vendor/"), deadlines, budget habits;
 * - **dislike**: what they reject, edit away, close or revert.
 *
 * A fact that came from something someone else could have written (another person's commit, a title taken from an
 * issue, a long message that may hold pasted text) is held: it is shown with Keep and Forget and is not used until the
 * person keeps it, as a tainted lesson is held (D-90). A fact that contradicts an older one about the same thing
 * replaces it, and the older one is kept in `history`.
 *
 * Nothing in this file leaves the machine: no count, sync, report on a branch, pull request or shared lesson reads it.
 * Only the "About the person" block made from it goes to the model, inside the prompt (`block.ts`).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { localIdentity, parseGitHubRemote, type RepoIdentity } from "@relay/supervisor";
import { type AboutYouGoal, type AboutYouRecord, aboutYouPath, nameFromIdea } from "../self/about-you.js";

export const CLIENT_FILE = "client.json";

export const CLIENT_FACT_KINDS = ["preference", "goal", "constraint", "dislike"] as const;
export type ClientFactKind = (typeof CLIENT_FACT_KINDS)[number];

/** Where a fact came from: the chat, repeated corrections in it, a pull request, the About you answers, or a Keep. */
export type ClientSourceKind = "chat" | "correction" | "pr" | "about-you";

export interface ClientFactSource {
	kind: ClientSourceKind;
	/** Where it came from, in words: `you said "use pnpm" in chat`. */
	words: string;
	/** The session it was said in, for the chat and corrections. */
	session?: string;
	/** The pull request it was read from. */
	pr?: { repo: string; number: number; url?: string };
	/** The person's own words it was read from, at most 200 characters. */
	said?: string;
}

export interface ClientFact {
	/** The same thing said again has the same id: a hash of where it holds, what it is about and its value. */
	id: string;
	/** What it says, in a few words that read as an instruction: "Use pnpm for packages". */
	text: string;
	kind: ClientFactKind;
	/** What it is about. Two facts about the same topic with different values contradict each other. */
	topic: string;
	value: string;
	/** About the person (every project) or about one project. */
	scope: "person" | "project";
	source: ClientFactSource;
	/** How sure Relay is, from 0 to 1. */
	confidence: number;
	/** When it was learned. */
	at: number;
	/** When something last confirmed it: said again, or a pull request merged as it was with it in force. */
	confirmedAt: number;
	/** How many times it was confirmed after it was learned. */
	confirmations: number;
	/** Why it waits for the person: it may have come from someone else. A held fact is never used. */
	held?: string;
	/** When the person kept it. */
	keptAt?: number;
}

/** What one of Relay's pull requests came to, as the client model last read it. */
export interface ClientPullOutcome {
	/** Merged as Relay left it, merged after edits, or closed without a merge. */
	outcome: "merged" | "edited" | "closed";
	at: number;
	/** When it was reverted, within 14 days of its merge. */
	reverted?: number;
	/** A merged pull request is read again until this time, for a revert. */
	watchUntil?: number;
}

export interface ClientProject {
	/** `owner/name` on GitHub, else the folder's name. */
	name: string;
	/** The repository's main checkout. */
	path: string;
	facts: ClientFact[];
	/** Relay's pull requests already read, by number. */
	pulls?: Record<string, ClientPullOutcome>;
}

/** A fact a newer one replaced, kept so the person can see what changed. */
export interface ClientHistoryEntry {
	fact: ClientFact;
	/** The project's key, for a project's fact. */
	project?: string;
	replacedAt: number;
	replacedBy: string;
}

/** A correction seen once, waiting to be seen again before it becomes a fact (D-96). */
export interface ClientSignal {
	id: string;
	project?: string;
	text: string;
	kind: ClientFactKind;
	topic: string;
	value: string;
	scope: "person" | "project";
	count: number;
	sessions: string[];
	firstAt: number;
	lastAt: number;
	said: string;
}

export interface ClientModel {
	version: 1;
	createdAt: number;
	/** When the person last forgot everything: About you answers from before it are not used. */
	clearedAt?: number;
	person: ClientFact[];
	projects: Record<string, ClientProject>;
	/** Replaced facts, newest first. */
	history: ClientHistoryEntry[];
	/** The ids of forgotten facts, so nothing inferred learns them again. No words are kept. */
	forgotten: string[];
	signals: ClientSignal[];
}

/** A project, as the client model keys it: the repository's identity as Relay's queue knows it (D-05). */
export interface ClientProjectRef {
	key: string;
	name: string;
	path: string;
}

/** Something learned, before it is a fact: what it says, where it came from, and whether it must wait. */
export interface ClientCandidate {
	text: string;
	kind: ClientFactKind;
	topic: string;
	value: string;
	scope: "person" | "project";
	confidence: number;
	source: ClientFactSource;
	/** Said outright by the person: learned again even after a Forget, which only holds back what was inferred. */
	explicit: boolean;
	/** Why it waits for the person, when its source could have been written by someone else. */
	held?: string;
}

const MAX_HISTORY = 100;
const MAX_SIGNALS = 50;
const MAX_FACTS_PER_PART = 100;
const MAX_CONFIDENCE = 0.98;

export function clientModelPath(agentDir: string): string {
	return join(agentDir, CLIENT_FILE);
}

export function emptyClientModel(now: number): ClientModel {
	return { version: 1, createdAt: now, person: [], projects: {}, history: [], forgotten: [], signals: [] };
}

/** The model, or an empty one when there is none yet. A file that cannot be read is an error, never an empty model. */
export function readClientModel(agentDir: string, now = Date.now()): ClientModel {
	let text: string;
	try {
		text = readFileSync(clientModelPath(agentDir), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyClientModel(now);
		throw error;
	}
	const value: unknown = JSON.parse(text);
	if (!value || typeof value !== "object" || (value as { version?: unknown }).version !== 1) {
		throw new Error(`${clientModelPath(agentDir)} is not a client model this Relay can read.`);
	}
	const model = value as Partial<ClientModel>;
	return {
		version: 1,
		createdAt: typeof model.createdAt === "number" ? model.createdAt : now,
		...(typeof model.clearedAt === "number" ? { clearedAt: model.clearedAt } : {}),
		person: Array.isArray(model.person) ? model.person : [],
		projects: model.projects && typeof model.projects === "object" ? model.projects : {},
		history: Array.isArray(model.history) ? model.history : [],
		forgotten: Array.isArray(model.forgotten) ? model.forgotten : [],
		signals: Array.isArray(model.signals) ? model.signals : [],
	};
}

/** Written whole, readable by the person alone. */
export function writeClientModel(agentDir: string, model: ClientModel): void {
	const file = clientModelPath(agentDir);
	mkdirSync(dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(model, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, file);
}

/** Reads the model, changes it, and writes it back. */
export function updateClientModel<T>(agentDir: string, change: (model: ClientModel) => T, now = Date.now()): T {
	const model = readClientModel(agentDir, now);
	const result = change(model);
	writeClientModel(agentDir, model);
	return result;
}

/**
 * The project a folder is in, as Relay's queue keys it: the main checkout of its repository, `owner/name` when origin
 * is on GitHub, else `local/<folder>-<hash>`. Undefined outside a git repository.
 */
export function clientProjectOf(cwd: string): ClientProjectRef | undefined {
	const git = (dir: string, args: string[]) =>
		execFileSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			timeout: 2_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	try {
		const top = git(cwd, ["rev-parse", "--show-toplevel"]);
		const common = resolve(top, git(top, ["rev-parse", "--git-common-dir"]));
		const path = basename(common) === ".git" ? dirname(common) : top;
		let url: string | undefined;
		try {
			url = git(path, ["remote", "get-url", "origin"]) || undefined;
		} catch {
			url = undefined;
		}
		const github = url ? parseGitHubRemote(url) : undefined;
		if (github) {
			const name = `${github.owner}/${github.name}`;
			return { key: name, name, path };
		}
		const local = localIdentity(path);
		return { key: `${local.owner}/${local.name}`, name: basename(path), path };
	} catch {
		return undefined;
	}
}

/** The project of a repository the queue already resolved. */
export function clientProjectFromIdentity(identity: RepoIdentity): ClientProjectRef {
	const key = `${identity.owner}/${identity.name}`;
	return { key, name: identity.github ?? basename(identity.path), path: identity.path };
}

export function factId(scope: "person" | "project", project: string | undefined, topic: string, value: string): string {
	const hash = createHash("sha256")
		.update(`${scope}\n${scope === "project" ? (project ?? "") : ""}\n${topic}\n${value}`)
		.digest("hex");
	return `f_${hash.slice(0, 12)}`;
}

/** What one round of learning did. */
export interface LearnResult {
	/** New facts in use. */
	learned: ClientFact[];
	/** Facts said or seen again. */
	confirmed: ClientFact[];
	/** New facts that wait for the person. */
	held: ClientFact[];
	/** Older facts the new ones replaced. */
	replaced: ClientFact[];
}

/** The facts about the person, or about one project, creating the project's part when it is new. */
function partOf(model: ClientModel, scope: "person" | "project", project?: ClientProjectRef): ClientFact[] {
	if (scope === "person") return model.person;
	if (!project) throw new Error("A fact about a project needs the project.");
	const existing = model.projects[project.key];
	if (existing) {
		existing.path = project.path;
		existing.name = project.name;
		return existing.facts;
	}
	const created: ClientProject = { name: project.name, path: project.path, facts: [] };
	model.projects[project.key] = created;
	return created.facts;
}

function confirmedConfidence(current: number, given: number): number {
	const base = Math.max(current, given);
	return Math.min(MAX_CONFIDENCE, round(base + 0.1 * (1 - base)));
}

function round(value: number): number {
	return Math.round(value * 100) / 100;
}

/** Moves `old` out of its part and into the history, as replaced by `by`. */
function replace(
	model: ClientModel,
	part: ClientFact[],
	old: ClientFact,
	by: string,
	project: string | undefined,
	now: number,
): void {
	part.splice(part.indexOf(old), 1);
	model.history.unshift({ fact: old, ...(project ? { project } : {}), replacedAt: now, replacedBy: by });
	model.history.splice(MAX_HISTORY);
}

/**
 * Learns what was found, in order. The same thing again confirms the fact. Something that contradicts a fact in use
 * (the same topic, another value) replaces it, and the old one goes to the history, unless the new one must wait for
 * the person: then both stand until they keep or forget it. What was inferred is not learned again after a Forget;
 * what the person says outright is.
 */
export function learnClientFacts(
	model: ClientModel,
	candidates: readonly ClientCandidate[],
	options: { project?: ClientProjectRef; now: number },
): LearnResult {
	const result: LearnResult = { learned: [], confirmed: [], held: [], replaced: [] };
	const { now } = options;
	for (const candidate of candidates) {
		if (candidate.scope === "project" && !options.project) continue;
		const projectKey = candidate.scope === "project" ? options.project?.key : undefined;
		const id = factId(candidate.scope, projectKey, candidate.topic, candidate.value);
		const forgotten = model.forgotten.indexOf(id);
		if (forgotten >= 0) {
			if (!candidate.explicit) continue;
			model.forgotten.splice(forgotten, 1);
		}
		const part = partOf(model, candidate.scope, options.project);
		const same = part.find((fact) => fact.id === id);
		if (same) {
			same.confirmedAt = now;
			same.confirmations += 1;
			same.confidence = confirmedConfidence(same.confidence, candidate.confidence);
			if (same.held && !candidate.held) {
				// Said again by the person themselves: no longer in doubt.
				delete same.held;
				supersede(model, part, same, projectKey, now, result);
			}
			result.confirmed.push(same);
			continue;
		}
		const fact: ClientFact = {
			id,
			text: candidate.text,
			kind: candidate.kind,
			topic: candidate.topic,
			value: candidate.value,
			scope: candidate.scope,
			source: candidate.source,
			confidence: round(Math.min(MAX_CONFIDENCE, candidate.confidence)),
			at: now,
			confirmedAt: now,
			confirmations: 0,
			...(candidate.held ? { held: candidate.held } : {}),
		};
		part.push(fact);
		if (fact.held) {
			result.held.push(fact);
		} else {
			supersede(model, part, fact, projectKey, now, result);
			result.learned.push(fact);
		}
		trim(part);
	}
	return result;
}

/** A fact in use replaces every other fact in use about the same topic. */
function supersede(
	model: ClientModel,
	part: ClientFact[],
	fact: ClientFact,
	project: string | undefined,
	now: number,
	result: Pick<LearnResult, "replaced">,
): void {
	for (const old of part.filter((each) => each !== fact && each.topic === fact.topic && !each.held)) {
		replace(model, part, old, fact.id, project, now);
		result.replaced.push(old);
	}
}

/** A part keeps its strongest facts once it is full: held ones go first, then the weakest and oldest. */
function trim(part: ClientFact[]): void {
	if (part.length <= MAX_FACTS_PER_PART) return;
	const order = [...part].sort(
		(left, right) =>
			Number(Boolean(left.held)) - Number(Boolean(right.held)) ||
			right.confidence - left.confidence ||
			right.confirmedAt - left.confirmedAt,
	);
	const keep = new Set(order.slice(0, MAX_FACTS_PER_PART));
	for (let index = part.length - 1; index >= 0; index--) {
		const fact = part[index];
		if (fact && !keep.has(fact)) part.splice(index, 1);
	}
}

/**
 * Counts a correction (D-96). One on its own is not a fact: the person may mean this file, this time. Said again, in
 * another message, it becomes one, with a confidence that grows with each time.
 */
export function noteCorrection(
	model: ClientModel,
	correction: Omit<ClientCandidate, "confidence" | "source" | "explicit">,
	options: { project?: ClientProjectRef; session?: string; said: string; now: number },
): ClientCandidate | undefined {
	if (correction.scope === "project" && !options.project) return undefined;
	const projectKey = correction.scope === "project" ? options.project?.key : undefined;
	const id = factId(correction.scope, projectKey, correction.topic, correction.value);
	if (model.forgotten.includes(id)) return undefined;
	let signal = model.signals.find((each) => each.id === id);
	if (!signal) {
		signal = {
			id,
			...(projectKey ? { project: projectKey } : {}),
			text: correction.text,
			kind: correction.kind,
			topic: correction.topic,
			value: correction.value,
			scope: correction.scope,
			count: 0,
			sessions: [],
			firstAt: options.now,
			lastAt: options.now,
			said: options.said,
		};
		model.signals.unshift(signal);
		model.signals.splice(MAX_SIGNALS);
	}
	signal.count += 1;
	signal.lastAt = options.now;
	signal.said = options.said;
	if (options.session && !signal.sessions.includes(options.session)) signal.sessions.push(options.session);
	if (signal.count < 2) return undefined;
	return {
		...correction,
		confidence: Math.min(0.85, 0.45 + 0.1 * signal.count),
		explicit: false,
		...(correction.held ? { held: correction.held } : {}),
		source: {
			kind: "correction",
			words: `you corrected Relay this way ${signal.count} times in chat`,
			...(options.session ? { session: options.session } : {}),
			said: options.said,
		},
	};
}

// ── About you ──

/** Each goal as a fact, in words that read in a prompt and on the person's own list. */
const GOAL_FACT_TEXT: Record<AboutYouGoal, string> = {
	build: "Wants to build their idea: an app, a website or a tool",
	improve: "Wants to improve something they already have",
	daily: "Wants help with their daily code: they write code most days",
	learn: "Wants to learn to build, shown one step at a time",
};

const ABOUT_YOU_WORDS = "your About you answers in the Relay window";

/**
 * What the About you answers (D-82) say, as facts: what the person wants to do and what they are building. Read from
 * their own record each time, never copied, so a changed answer is the one used. An answer from before the person
 * forgot everything, or one they forgot, is not used.
 */
export function aboutYouFacts(record: AboutYouRecord | undefined, model: ClientModel): ClientFact[] {
	if (!record) return [];
	const facts: ClientFact[] = [];
	const cleared = model.clearedAt ?? Number.NEGATIVE_INFINITY;
	const add = (topic: string, value: string, text: string, at: number) => {
		const id = factId("person", undefined, topic, value);
		if (at <= cleared || model.forgotten.includes(id)) return;
		facts.push({
			id,
			text,
			kind: "goal",
			topic,
			value,
			scope: "person",
			source: { kind: "about-you", words: ABOUT_YOU_WORDS },
			confidence: 1,
			at,
			confirmedAt: at,
			confirmations: 0,
		});
	};
	if (record.goal) add("goal", record.goal.value, GOAL_FACT_TEXT[record.goal.value], record.goal.at);
	if (record.idea) {
		const what = record.name?.value ?? nameFromIdea(record.idea.words) ?? record.idea.heard[0];
		if (what) {
			const value = createHash("sha256").update(record.idea.words).digest("hex").slice(0, 16);
			add("idea", value, `Is building: ${clip(what, 100)}`, record.idea.at);
		}
	}
	return facts;
}

/** The About you record, read without waiting, or none when there is none or it cannot be read: it is never required. */
export function readAboutYouQuietly(agentDir: string): AboutYouRecord | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(aboutYouPath(agentDir), "utf8"));
		return value && typeof value === "object" && (value as { version?: unknown }).version === 1
			? (value as AboutYouRecord)
			: undefined;
	} catch {
		return undefined;
	}
}

// ── Keep and Forget ──

/** Where a fact is in the model: the person's part, or a project's, by key. */
export interface FoundFact {
	fact: ClientFact;
	project?: string;
}

/** Every stored fact, the person's first, then each project's. */
export function storedFacts(model: ClientModel): FoundFact[] {
	return [
		...model.person.map((fact) => ({ fact })),
		...Object.entries(model.projects).flatMap(([project, part]) => part.facts.map((fact) => ({ fact, project }))),
	];
}

/** Keeps a held fact: it is used from now on, and replaces any fact in use about the same thing. */
export function keepClientFact(model: ClientModel, id: string, now: number): ClientFact {
	const found = storedFacts(model).find((each) => each.fact.id === id);
	if (!found) throw new Error(`Relay knows nothing with the id ${id}.`);
	const { fact, project } = found;
	if (!fact.held) throw new Error(`"${fact.text}" is in use already.`);
	delete fact.held;
	fact.keptAt = now;
	fact.confirmedAt = now;
	fact.confidence = Math.max(fact.confidence, 0.8);
	const part = project ? (model.projects[project]?.facts ?? []) : model.person;
	supersede(model, part, fact, project, now, { replaced: [] });
	return fact;
}

/**
 * Forgets one fact: its words are deleted, here and in the history, and only its id is kept so nothing inferred learns
 * it again. A fact from the About you answers is left out from now on; the answer itself stays in its own record.
 */
export function forgetClientFact(model: ClientModel, id: string, aboutYou?: AboutYouRecord): ClientFact {
	const found = storedFacts(model).find((each) => each.fact.id === id);
	const fromAboutYou = found ? undefined : aboutYouFacts(aboutYou, model).find((fact) => fact.id === id);
	const fact = found?.fact ?? fromAboutYou;
	if (!fact) throw new Error(`Relay knows nothing with the id ${id}.`);
	if (found) {
		const part = found.project ? (model.projects[found.project]?.facts ?? []) : model.person;
		part.splice(part.indexOf(found.fact), 1);
	}
	model.history = model.history.filter((entry) => entry.fact.id !== id);
	model.signals = model.signals.filter((signal) => signal.id !== id);
	if (!model.forgotten.includes(id)) model.forgotten.push(id);
	return fact;
}

/**
 * Forgets everything: every fact, the history, the corrections counted and the pull requests read. The file keeps
 * only when this happened, so About you answers given before it are not used again until they change.
 */
export function forgetEverything(agentDir: string, now = Date.now()): void {
	writeClientModel(agentDir, { ...emptyClientModel(now), clearedAt: now });
}

// ── Reading ──

/** The facts in use and held about the person and, given one, a project, with the About you answers among them. */
export interface ClientFacts {
	person: ClientFact[];
	project: ClientFact[];
	projectRef?: ClientProjectRef;
}

export function clientFactsFor(
	model: ClientModel,
	aboutYou: AboutYouRecord | undefined,
	project: ClientProjectRef | undefined,
): ClientFacts {
	const derived = aboutYouFacts(aboutYou, model);
	const person = [...derived, ...model.person.filter((fact) => !derived.some((each) => each.id === fact.id))];
	const projectFacts = project ? (model.projects[project.key]?.facts ?? []) : [];
	return { person, project: [...projectFacts], ...(project ? { projectRef: project } : {}) };
}

/** How sure Relay is, in a word. */
export function sureWords(confidence: number): string {
	return confidence >= 0.85 ? "sure" : confidence >= 0.6 ? "likely" : "a guess";
}

export function clip(text: string, max: number): string {
	const line = text.replace(/\s+/gu, " ").trim();
	if (line.length <= max) return line;
	const cut = line.slice(0, max - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[,;:.]$/u, "")}…`;
}
