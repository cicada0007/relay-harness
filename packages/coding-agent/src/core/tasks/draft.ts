/**
 * A TASK BEFORE IT STARTS (C-b of the redesign: C03, T06, T07, T20; 30 Oct 2026). What the chat's task card shows and
 * the person says yes to: the request as Relay read it, the requirements R1 to Rn it will test itself, with the
 * inferred ones marked and where they came from (`upload.ts:31`), what it assumed, the similar tasks and lessons here,
 * and a route with each agent's likely share of its plan (decision 4).
 *
 * The parts are E4's own (`core/meta/understand`): the rules size the task and find the files it touches, the contract
 * call on the verifier's tier writes the requirements when a model is given, and the lessons and similar tasks are read
 * the way Understand reads them. Without a model the requirements are the request's own clauses, stated, never
 * inferred. Nothing here starts anything; `TaskStartPorts` adds the task through the queue, as `relay queue add` does.
 *
 * Also here: whether a chat message reads as a task (T20). The chat only offers; it never starts one by itself.
 */

import { slugify } from "@relay/supervisor";
import { autoModelFor } from "../meta/router/auto-model.js";
import type { SimilarTasks, TaskDifficulty, TaskKind } from "../meta/types.js";
import { type ContractAnswer, contractFiles, type ShownFile } from "../meta/understand/contract.js";
import type { ModelReply } from "../meta/understand/model.js";
import { difficultyByRules, kindByRules, type RepoFacts, type TouchedArea } from "../meta/understand/rules.js";
import { LESSON_FILES, lessonsIn, relevantLessons } from "../meta/understand/understanding.js";
import type { PlanProvider, PlanUsage, TaskRequirement, TaskUnderstanding } from "./view.js";

/** One agent the card proposes, with its likely share of its plan's 5-hour window. */
export interface DraftRoute {
	/** "claude", "codex", or "relay" (Relay's own agent, decision 5). */
	agent: string;
	/** Whose plan it runs on, and its name: "Claude Max". Unset for Relay's own agent. */
	plan?: { provider: PlanProvider; name?: string };
	/** The likely share of the plan's 5-hour window, in percent: a fixed estimate by difficulty (`DRAFT_ESTIMATES`). */
	estimatePct?: number;
	/** The model the agent's own CLI runs: "gpt-6.1-sol", "opus-5.5" (C03, T06). Unset when it cannot be read. */
	model?: string;
	/** Its likely minutes on a task this hard (C03's "~8 min"). */
	minutes?: number;
	/** How it did on tasks of this kind here: C03's "5 of 6 proven on features here". Unset before any. */
	record?: { proven: number; of: number };
}

/** A task as the card shows it before it starts. */
export interface TaskDraft {
	/** The person's words, as sent. */
	request: string;
	/** The task's title: the request's first clause. */
	title: string;
	/** How the card names it: "upload-limits". The queue gives the final one. */
	name: string;
	profile: { kind: TaskKind; difficulty: TaskDifficulty };
	/** "~4 files" or "src/api/upload.ts", from the files the request touches. Unset when none were found. */
	size?: string;
	requirements: TaskRequirement[];
	understanding: TaskUnderstanding;
	/** Who wrote the requirements: Understand's contract call, the request's own clauses, or the person on the card. */
	writtenBy: "understand" | "criteria" | "person";
	/** The files Understand read, for "Read src/api/upload.ts +3". */
	read: string[];
	/** How long understanding took. */
	tookMs: number;
	/** The model that wrote the requirements, `provider/id`. */
	model?: string;
	costUsd?: number;
	route: DraftRoute[];
	/** The commit it was read at, or "" outside a repository. */
	baseCommit: string;
	/** Typical minutes for a task this hard, the same estimate as the shares. */
	minutes: number;
	/** The branch the agents' copies start from: C03's "one copy of main per agent". */
	baseBranch?: string;
	/** What the size rests on besides the files: C03's "touches middleware". */
	touches?: string;
	/** The commands Relay runs as the proof, in a clean copy: C03's "pnpm test · lint · typecheck". */
	proof?: string[];
	/** The repository's runnable snapshot (T06 "snap_9f2c · tests pass on main · cached"), when Understand made one. */
	snapshot?: { id: string; green: boolean; cached: boolean };
	/** What reading the request used of a plan: T06's "under 1% of Claude". */
	readShare?: { provider: PlanProvider; pct: number };
	/** The person's plans as last read (P1's bars), Claude first. */
	usage?: PlanUsage[];
	/**
	 * Added 17 Nov 2026 (D-117). When Relay's own agent works it on Relay models: who writes it, who tries again and who
	 * reviews, in one sentence.
	 */
	relayModels?: string;
	/** D-116: a hard task's agents race (`meta.race`); unset, the second starts only if the first fails Relay's checks. */
	race?: boolean;
}

/**
 * What a task of each difficulty is likely to take: minutes, and a % of each agent's 5-hour window. Fixed estimates,
 * as first run's starters have (`STARTER_ESTIMATES`), until the plan meter has measured tasks here. Every one is under
 * the 25% a task may use (decision 4).
 */
export const DRAFT_ESTIMATES: Record<
	TaskDifficulty,
	{ minutes: number; claude: number; codex: number; claudeMinutes: number; codexMinutes: number }
> = {
	easy: { minutes: 5, claude: 4, codex: 3, claudeMinutes: 4, codexMinutes: 3 },
	medium: { minutes: 8, claude: 8, codex: 6, claudeMinutes: 7, codexMinutes: 6 },
	hard: { minutes: 12, claude: 15, codex: 10, claudeMinutes: 9, codexMinutes: 8 },
};

/** The agents a card can propose: the person's own CLIs, signed in, with their plan's name. */
export interface DraftAgent {
	name: PlanProvider;
	plan?: string;
	/** The model its CLI runs, when its own config says. */
	model?: string;
}

/**
 * The route the card proposes, before the router decides at the start: the starting table's (decision 10, D-103's
 * amendment of 30 Oct 2026). With the meta-harness off (`RELAY_META=0`), or neither CLI signed in, the queue works
 * the task with Relay's own agent. On, a hard task gets two agents when two are signed in (the first proven stops the
 * other), any other task one: codex when it is signed in, else claude.
 */
export function draftRoute(difficulty: TaskDifficulty, agents: readonly DraftAgent[], meta: boolean): DraftRoute[] {
	if (!meta || agents.length === 0) return [{ agent: "relay" }];
	const estimate = DRAFT_ESTIMATES[difficulty];
	const ordered = [...agents].sort((left, right) => (left.name === "codex" ? -1 : right.name === "codex" ? 1 : 0));
	const chosen = difficulty === "hard" ? ordered.slice(0, 2) : ordered.slice(0, 1);
	return chosen.map((agent) => ({
		agent: agent.name,
		plan: { provider: agent.name, ...(agent.plan ? { name: agent.plan } : {}) },
		estimatePct: estimate[agent.name],
		minutes: agent.name === "codex" ? estimate.codexMinutes : estimate.claudeMinutes,
		// The model it runs on: the one set with /model, else the router's pick for this difficulty (6 Nov 2026).
		model: agent.model ?? autoModelLabel(agent.name, difficulty),
	}));
}

/** The card's words for the router's pick: "opus", "sonnet", "high effort". */
export function autoModelLabel(agent: PlanProvider, difficulty: TaskDifficulty): string {
	const pick = autoModelFor(agent === "claude" ? "claude-code" : "codex", difficulty);
	return pick?.model ?? (pick?.effort ? `${pick.effort} effort` : "its own");
}

/** Auto's Relay models for one task, by label (D-117). */
export interface RelayDraftPicks {
	coder: string;
	retry?: string;
	reviewer: string;
}

/** The card's sentence for Relay models: who writes it, who tries again, who reviews, and who pays. */
export function relayDraftWords(picks: RelayDraftPicks): string {
	const again = picks.retry ? `, ${picks.retry} tries again only if a check fails,` : "";
	return `Relay's own agent works it on Relay models, paid from your Relay credits: ${picks.coder} writes it${again} and ${picks.reviewer} reviews.`;
}

/** What understanding a request reads. Tests give their own; the chat gives git, the queue and the fast tier. */
export interface DraftPorts {
	/** The repository at its commit, as Understand reads it. Unset outside a repository. */
	facts?: RepoFacts;
	baseCommit?: string;
	/** E4's contract call. Absent (the meta-harness off, or no model signed in), the request's clauses stand. */
	requirements?: (request: {
		request: string;
		lessons: readonly string[];
		files: readonly ShownFile[];
		max: number;
	}) => Promise<ModelReply<ContractAnswer>>;
	/** Earlier tasks of the same kind here (Understand's `similarTasks`). */
	similar?: (kind: TaskKind) => SimilarTasks | undefined;
	agents?: () => Promise<DraftAgent[]>;
	/** Whether the queue works tasks with the meta-harness (`RELAY_META`). */
	meta: boolean;
	/** D-116: whether a hard task's agents work at once (`meta.race`); off, the second starts only if the first fails. */
	race?: boolean;
	/**
	 * Added 17 Nov 2026 (D-117). Auto's Relay models for a task this hard, by label, when Relay's own agent would work it
	 * on them (no model of the person's own); undefined otherwise.
	 */
	relayModels?: (difficulty: TaskDifficulty) => Promise<RelayDraftPicks | undefined>;
	/** How an agent did on tasks of a kind here (the router's outcome store). */
	record?: (agent: PlanProvider, kind: TaskKind) => { proven: number; of: number } | undefined;
	/** The commands Relay runs as the proof (the blueprint's gates). */
	proof?: () => Promise<string[]>;
	/** The repository's runnable snapshot, as Understand last recorded it. */
	snapshot?: () => Promise<TaskDraft["snapshot"]>;
	/** The person's plans as last read. */
	usage?: () => PlanUsage[];
	/** The branch the agents' copies start from. */
	baseBranch?: string;
	/** The most requirements (relay.arch's `verify.maxRequirements`). */
	max: number;
	now?: () => number;
}

/** Reads a request the way Understand will: what kind, how hard, what to test, what it assumed, and who would work it. */
export async function understandRequest(request: string, ports: DraftPorts): Promise<TaskDraft> {
	const now = ports.now ?? Date.now;
	const started = now();
	const text = request.trim();
	// "@src/api/upload.ts" is the prompt's file completion; the rules and the model read the path.
	const read = withoutAtSigns(text);
	const kind = kindByRules(read).value;
	const sized = await difficultyByRules(read, kind, ports.facts).catch(() => undefined);
	const difficulty = sized?.value ?? "medium";
	const area: TouchedArea | undefined = sized?.area;
	const lessons = ports.facts ? relevantLessons(await repositoryLessons(ports.facts), read, area?.files ?? []) : [];
	const similar = ports.similar?.(kind);
	let requirements: TaskRequirement[] = [];
	let assumptions: string[] = [];
	let writtenBy: TaskDraft["writtenBy"] = "understand";
	let model: string | undefined;
	let costUsd: number | undefined;
	let shown: string[] = [];
	let readShare: TaskDraft["readShare"];
	if (ports.requirements) {
		const before = ports.usage?.() ?? [];
		const files = ports.facts ? await contractFiles(area, ports.facts).catch(() => []) : [];
		shown = files.map((file) => file.path);
		const reply = await ports
			.requirements({ request: read, lessons, files, max: ports.max })
			.catch((error: unknown): ModelReply<ContractAnswer> => ({ error: String(error), costUsd: 0 }));
		if (reply.costUsd > 0) costUsd = reply.costUsd;
		readShare = readShareOf(reply.model, before, ports.usage?.() ?? []);
		if (reply.value && reply.value.requirements.length > 0) {
			requirements = reply.value.requirements.map((each) => ({ ...each }));
			assumptions = reply.value.assumptions;
			if (reply.model) model = reply.model;
		}
	}
	if (requirements.length === 0) {
		requirements = requirementsFromRequest(text, ports.max);
		writtenBy = "criteria";
	}
	const agents = (await ports.agents?.().catch(() => [])) ?? [];
	const title = titleOf(text);
	let route = draftRoute(difficulty, agents, ports.meta).map((row) => {
		const record = row.agent === "relay" ? undefined : ports.record?.(row.agent as PlanProvider, kind);
		return record && record.of > 0 ? { ...row, record } : row;
	});
	// D-117: Relay's own agent on Relay models: the model that writes it, and the one that tries again if a check fails.
	const relayPicks = route.every((row) => row.agent === "relay")
		? await ports.relayModels?.(difficulty).catch(() => undefined)
		: undefined;
	if (relayPicks) {
		route = [
			{ agent: "relay", model: relayPicks.coder },
			...(relayPicks.retry ? [{ agent: "relay", model: relayPicks.retry }] : []),
		];
	}
	const proof = (await ports.proof?.().catch(() => [])) ?? [];
	const snapshot = await ports.snapshot?.().catch(() => undefined);
	const usage = ports.usage?.() ?? [];
	const folder = area?.folders[0]?.path.split("/").filter(Boolean).at(-1);
	return {
		request: text,
		...(relayPicks ? { relayModels: relayDraftWords(relayPicks) } : {}),
		title,
		name: slugify(title) || "task",
		profile: { kind, difficulty },
		...(ports.race ? { race: true } : {}),
		...(area && area.files.length > 0 ? { size: sizeOf(area) } : {}),
		requirements,
		understanding: {
			assumptions,
			...(similar ? { similar: { count: similar.count, proven: similar.proven } } : {}),
			lessons,
			edited: false,
		},
		writtenBy,
		read: shown,
		tookMs: Math.max(0, now() - started),
		...(model ? { model } : {}),
		...(costUsd !== undefined ? { costUsd } : {}),
		route,
		baseCommit: ports.baseCommit ?? "",
		minutes: DRAFT_ESTIMATES[difficulty].minutes,
		...(ports.baseBranch ? { baseBranch: ports.baseBranch } : {}),
		...(folder ? { touches: `touches ${folder}` } : {}),
		...(proof.length > 0 ? { proof } : {}),
		...(snapshot ? { snapshot } : {}),
		...(usage.length > 0 ? { usage } : {}),
		...(readShare ? { readShare } : {}),
	};
}

/** The model providers that run on a person's plan, and whose plan: Claude Code's login, Codex's. */
const PLAN_OF_MODEL_PROVIDER: Readonly<Record<string, PlanProvider>> = {
	"claude-plan": "claude",
	"openai-codex": "codex",
};

/**
 * What reading the request used of a plan (T06's "under 1% of Claude"): when the contract call ran on a model that
 * runs on the person's plan, the rise of that plan's 5-hour window across the call, as the plan meter read it before and
 * after. Unset when the call ran on an API key, on Relay's stand-in, or no model answered: nothing of a plan was used.
 */
export function readShareOf(
	model: string | undefined,
	before: readonly PlanUsage[],
	after: readonly PlanUsage[],
): TaskDraft["readShare"] {
	const provider = model ? PLAN_OF_MODEL_PROVIDER[model.split("/")[0] ?? ""] : undefined;
	if (!provider) return undefined;
	const pct = (list: readonly PlanUsage[]) => list.find((usage) => usage.provider === provider)?.fiveHourPct;
	const start = pct(before);
	const end = pct(after);
	const rise = start === undefined || end === undefined ? 0 : Math.max(0, end - start);
	return { provider, pct: Math.round(rise * 10) / 10 };
}

/**
 * The person's edit of the requirements on the card (T07), as E4's `editRequirements` keeps one: an empty line dropped,
 * repeats dropped, renumbered R1 to Rn; a line kept word for word keeps its inferred mark, a line the person wrote or
 * changed is theirs. Returns the draft unchanged when nothing changed.
 */
export function editDraft(draft: TaskDraft, texts: readonly string[]): TaskDraft {
	const kept = [...new Set(texts.map((text) => text.replace(/\s+/gu, " ").trim()).filter(Boolean))];
	const same =
		kept.length === draft.requirements.length &&
		kept.every((text, index) => draft.requirements[index]?.text === text);
	if (same) return draft;
	const before = new Map(draft.requirements.map((requirement) => [requirement.text, requirement]));
	return {
		...draft,
		requirements: kept.map((text, index) => {
			const inferred = before.get(text)?.inferred;
			return { id: `R${index + 1}`, text, ...(inferred ? { inferred } : {}) };
		}),
		understanding: { ...draft.understanding, edited: true },
		writtenBy: "person",
	};
}

/**
 * What changed between two lists, for T07's "changed R4 now limits anonymous uploads to 5 per minute": one line per
 * requirement added, changed or removed, by position.
 */
export function requirementChanges(
	before: readonly TaskRequirement[],
	after: readonly TaskRequirement[],
): Array<{ id: string; change: "added" | "changed" | "removed"; text: string }> {
	const changes: Array<{ id: string; change: "added" | "changed" | "removed"; text: string }> = [];
	const count = Math.max(before.length, after.length);
	for (let index = 0; index < count; index++) {
		const old = before[index];
		const now = after[index];
		if (old && now && old.text !== now.text) changes.push({ id: now.id, change: "changed", text: now.text });
		else if (!old && now) changes.push({ id: now.id, change: "added", text: now.text });
		else if (old && !now) changes.push({ id: old.id, change: "removed", text: old.text });
	}
	return changes;
}

/** The first clause, without a filler in front and with `@` dropped from file names: "add rate limiting to src/api/upload.ts". */
export function titleOf(request: string): string {
	const first = clauses(request)[0] ?? request.trim();
	return first.length > 72 ? `${first.slice(0, 71).replace(/\s+\S*$/u, "")}…` : first;
}

/**
 * The request's own clauses as its requirements, when no model wrote them: split at commas, semicolons, sentence ends
 * and lines, fillers dropped, at most `max`. Stated, never inferred.
 */
export function requirementsFromRequest(request: string, max: number): TaskRequirement[] {
	return [...new Set(clauses(request))]
		.slice(0, Math.max(1, max))
		.map((text, index) => ({ id: `R${index + 1}`, text }));
}

function withoutAtSigns(text: string): string {
	return text.replace(/(^|\s)@(?=[\w./-])/gu, "$1");
}

function clauses(request: string): string[] {
	return withoutAtSigns(request)
		.split(/[;\n]+|,\s+|\.\s+/u)
		.map((part) => stripFiller(part.trim().replace(/[.,;]+$/u, "")))
		.filter((part) => part.length > 0);
}

/** Words people put before a task that are not the task: "ok.", "yes do that,", "please", "now". */
const FILLER =
	/^(?:(?:ok(?:ay)?|alright|right|yes|yeah|yep|sure|great|cool|so|now|then|also|and|please|pls|do that|go ahead|let'?s)\b[\s,.!:-]*)+/iu;

function stripFiller(text: string): string {
	return text.replace(FILLER, "").trim();
}

function sizeOf(area: TouchedArea): string {
	if (area.named.length === 1 && area.files.length <= 1) return area.named[0] ?? "";
	return `~${area.files.length} ${area.files.length === 1 ? "file" : "files"}`;
}

async function repositoryLessons(facts: RepoFacts): Promise<string[]> {
	if (!facts.read) return [];
	for (const file of LESSON_FILES) {
		const text = await facts.read(file).catch(() => undefined);
		if (!text) continue;
		const lessons = lessonsIn(text);
		if (lessons.length > 0) return lessons;
	}
	return [];
}

/**
 * The verbs a task starts with (T20). A chat message that opens with one of these, after any filler, and asks nothing,
 * reads as a task: "limit anonymous uploads by IP, 5 a minute", "add rate limiting to @src/api/upload.ts".
 */
const TASK_VERBS = new Set([
	"add",
	"allow",
	"block",
	"build",
	"bump",
	"change",
	"clean",
	"convert",
	"cover",
	"create",
	"delete",
	"deprecate",
	"disable",
	"document",
	"drop",
	"enable",
	"ensure",
	"extract",
	"fix",
	"handle",
	"implement",
	"improve",
	"inline",
	"introduce",
	"limit",
	"make",
	"migrate",
	"move",
	"optimise",
	"optimize",
	"port",
	"prevent",
	"refactor",
	"reject",
	"remove",
	"rename",
	"reorder",
	"replace",
	"restrict",
	"rewrite",
	"speed",
	"split",
	"support",
	"throttle",
	"update",
	"upgrade",
	"validate",
	"write",
]);

/** Openings that ask rather than tell: never a task, whatever follows. */
const QUESTION_OPENING =
	/^(?:why|how|what|where|when|who|whom|whose|which|is|are|was|were|does|do|did|can|could|should|would|will|has|have|had|may|might|explain|tell me|show me|describe|summari[sz]e|walk me|help me understand|any idea)\b/iu;

/**
 * True when a chat message reads as a task to work, not a question to answer (T20): it opens with a task verb (after
 * any filler such as "ok." or "please"), asks nothing (no "?" at its end, no question word in front), is more than a
 * couple of words, and is not a command (`/`, `!`). The chat then offers to make it a task; it never starts one.
 */
export function looksLikeTask(message: string): boolean {
	const text = message.trim();
	if (text.length === 0 || text.length > 2000) return false;
	if (/^[/!]/u.test(text)) return false;
	if (/\?\s*$/u.test(text)) return false;
	const lead = stripFiller(text);
	if (QUESTION_OPENING.test(lead)) return false;
	const words = lead.split(/\s+/u).filter(Boolean);
	if (words.length < 3) return false;
	const verb = (words[0] ?? "").toLowerCase().replace(/[^a-z]/gu, "");
	return TASK_VERBS.has(verb);
}

/** "yes", "yes do that,", "ok go ahead", "do it": a reply that takes up what the chat just offered. */
const ACCEPTANCE =
	/^(?:(?:ok(?:ay)?|alright|yes|yeah|yep|sure|great|please|pls)\b[\s,.!:-]*)*(?:(?:yes|yeah|yep)\b(?![\s,.!-]*(?:but|thanks|thank)\b)|do (?:that|it|this)\b|go ahead\b|let'?s do (?:it|that)\b|make (?:it|that) a task\b)/iu;

/**
 * Added 31 Oct 2026 (canvas round 2, C03). The task the chat's own reply offered to make, as its words say it: the
 * lines after "I can turn it into a task, for example:" (C02 "limit uploads to 10/min per signed-in user and 5/min per
 * IP for anonymous ones, returning 429 with Retry-After."). Undefined when the reply offered no task.
 */
export function offeredTask(reply: string): string | undefined {
	// The offer is what follows the line that makes it: "…turn it into a task, for example:" then its words.
	const match = /\b(?:turn (?:it|this|that) into|make (?:it|this|that)|start) a task\b[^\n]*(?:\n|$)([\s\S]*)$/iu.exec(
		reply,
	);
	if (!match) return undefined;
	const lines: string[] = [];
	for (const raw of (match[1] ?? "").split("\n")) {
		const line = raw.trim();
		if (!line) {
			if (lines.length > 0) break;
			continue;
		}
		lines.push(line);
	}
	const text = lines.join(" ").replace(/\*\*/gu, "").trim();
	return text.length > 0 ? text : undefined;
}

/**
 * True when a message takes up a task the chat just offered (C03: "yes do that, 10/min per user, 429 with
 * retry-after, anonymous by IP" after C02's offer). Never for a question or a command.
 */
export function acceptsOffer(message: string): boolean {
	const text = message.trim();
	if (text.length === 0 || text.length > 2000 || /^[/!]/u.test(text) || /\?\s*$/u.test(text)) return false;
	return ACCEPTANCE.test(text);
}

/** The person's own words after taking up an offer: "10/min per user, …" of "yes do that, 10/min per user, …". */
export function afterAcceptance(message: string): string {
	return message
		.trim()
		.replace(ACCEPTANCE, "")
		.replace(/^[\s,.!:;-]+/u, "")
		.trim();
}

/**
 * Added 1 Nov 2026 (developer-grade round). The words that stand for something said earlier, not for a thing in the
 * repository: "update it in github", "do that", "fix this too".
 */
const POINTING_WORDS = new Set([
	"it",
	"that",
	"this",
	"them",
	"those",
	"these",
	"everything",
	"stuff",
	"things",
	"same",
]);

/**
 * Words that say nothing about what to change: articles, places a change goes ("in github", "to main"), and "please",
 * "again", "now". What is left after them and the verb is what a reviewer could look for.
 */
const EMPTY_WORDS = new Set([
	"a",
	"an",
	"the",
	"in",
	"on",
	"to",
	"at",
	"for",
	"of",
	"up",
	"as",
	"so",
	"me",
	"us",
	"my",
	"our",
	"please",
	"pls",
	"now",
	"again",
	"too",
	"also",
	"there",
	"here",
	"well",
	"all",
	"just",
	"quickly",
	"properly",
	"correctly",
	"accordingly",
	"asap",
	"github",
	"gitlab",
	"bitbucket",
	"repo",
	"repository",
	"remote",
	"origin",
	"branch",
	"pr",
	"thing",
	"one",
	...POINTING_WORDS,
]);

function wordsOf(text: string): string[] {
	return withoutAtSigns(stripFiller(text.trim()))
		.toLowerCase()
		.split(/[\s,;:.!]+/u)
		.map((word) => word.replace(/^['"`(]+|['"`)]+$/gu, ""))
		.filter(Boolean);
}

/**
 * True when a message that reads as a task names nothing of its own: its object is "it", "that" or "this" and the rest
 * is a place or a filler ("update it in github", "fix that please", "do this again"). Such a message only means
 * something with what was said before it; on its own it would become a task whose one requirement is the sentence.
 */
export function pointsElsewhere(message: string): boolean {
	const words = wordsOf(message);
	if (words.length === 0) return false;
	const rest = words.slice(1);
	if (!rest.some((word) => POINTING_WORDS.has(word))) return false;
	return rest.every((word) => EMPTY_WORDS.has(word));
}

/**
 * True when a requirement names something a reviewer could check: a file or path, a name in code (`rateLimit`,
 * `max_size`), a number, a quoted string, or at least three words of substance ("dark mode on the settings page").
 * "update it in github" and "fix the bug" do not.
 */
export function checkableRequirement(text: string): boolean {
	const raw = withoutAtSigns(text);
	if (/[\w-]+\.[a-z0-9]{1,6}\b|\/[\w.-]+/iu.test(raw)) return true;
	if (/\d/u.test(raw)) return true;
	if (/[`"“”]([^`"“”]{2,})[`"“”]/u.test(raw)) return true;
	if (/\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z0-9]+_[a-z0-9_]+\b/u.test(raw)) return true;
	const words = wordsOf(raw);
	const substance = words.slice(1).filter((word) => !EMPTY_WORDS.has(word) && word.length > 1);
	return substance.length >= 3;
}

/** True when not one requirement of a draft is something Relay could check: the card asks rather than offers it. */
export function needsClarifying(draft: Pick<TaskDraft, "requirements">): boolean {
	return !draft.requirements.some((requirement) => checkableRequirement(requirement.text));
}
