/**
 * Lesson proposals (D-90): with the gate on, a new or changed lesson for this machine's store is a proposal first, and
 * no session uses it until it passes the local gate or a person keeps it.
 *
 * Each proposal is one lesson (one edit to one entry), kept as `<harness>/proposals/<id>.json`. It records the model
 * that wrote it, where it came from (the session, the task, what it saw), its taint, the gate's checks, and when it
 * expires. Proposals that pass go live with no step from anyone; a held one is one line with Keep and Forget.
 *
 * What is live is decided by content: each live proposal holds the hash of the entry it put in the store, and a
 * session uses an entry only while its hash is one the gate or a person accepted. An entry written into the store any
 * other way — the kernel writing the file directly, a version of Relay without the gate — is not used, and shows up
 * as a proposal from outside the gate, held for the person.
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { QueueFile } from "@relay/supervisor";
import {
	appendGlobalRefinement,
	applyRefinementProposal,
	type HarnessEntry,
	type HarnessState,
	loadHarnessState,
	type RefinementAction,
	type RefinementEdit,
	type RefinementKind,
	saveHarnessState,
} from "../refinement/refinement.js";
import { type CheckResult, knownSecretValues, redactEdit, runSafetyChecks } from "./checks.js";
import { canonicalJson, lessonHash, lessonKey } from "./hash.js";
import { notReplayed, type ReplayResult } from "./replay.js";
import { marksFromRecord, type TaintMark } from "./taint.js";

export const PROPOSALS_DIR = "proposals";
const INBOX_DIR = "inbox";
const ARCHIVE_DIR = "archive";
const STARTED_FILE = "started.json";
const USES_FILE = "uses.jsonl";
const PROPOSAL_ID = /^lp_[0-9]{14}_[0-9a-f]{6}$/u;
const KINDS: readonly RefinementKind[] = ["prompt", "memory", "skill", "subagent"];

/** A lesson lives 28 days unless it was used in a task that passed its checks, or a person kept it, since. */
export const LESSON_LIFETIME_MS = 28 * 24 * 60 * 60 * 1000;

/**
 * - `held`: waits for the person (tainted, or a check failed, or replay objected).
 * - `live`: in the store and in use: the gate passed it, or a person kept it.
 * - `refused`: it held a secret, or could not be applied; only Forget is left.
 * - `replaced`: a later lesson for the same entry went live.
 * - `removed`: it took an entry out of the store, and did.
 * - `forgotten`, `expired`: gone from use, kept in the archive.
 */
export type ProposalStatus = "held" | "live" | "refused" | "replaced" | "removed" | "forgotten" | "expired";

export type ProposalVia = "refine" | "auto-refine" | "kernel" | "extension" | "rollback" | "outside" | "before" | "you";

export interface ProposalTask {
	id: string;
	title?: string;
	source: "text" | "issue";
	issue?: string;
	queueDir?: string;
}

export interface LessonProposal {
	schema: 1;
	id: string;
	/** `memory:build_command`: the entry it changes. Stable across versions of the lesson. */
	key: string;
	action: RefinementAction;
	edit: RefinementEdit;
	title: string;
	/** Why, in the words of whatever proposed it. */
	why: string;
	expected?: string;
	/** `provider/model-id` that wrote it, or `unknown`. */
	model: string;
	origin: {
		via: ProposalVia;
		sessionId?: string;
		sessionFile?: string;
		task?: ProposalTask;
		refinementId?: string;
		/** What it saw, one line each: the conversation up to when it was planned, and every untrusted read before it. */
		inputs: string[];
	};
	taint: {
		tainted: boolean;
		how: "none" | "data-flow" | "session" | "unknown";
		marks: TaintMark[];
		more: number;
	};
	gate: {
		at: string;
		passed: boolean;
		checks: CheckResult[];
		replay: ReplayResult;
		/** Why it waits or was refused, on one line. */
		held?: string;
	};
	status: ProposalStatus;
	createdAt: string;
	expiresAt: string;
	decidedAt?: string;
	decidedBy?: "gate" | "you";
	/** What it put in the store, once it did. */
	applied?: { at: string; refinementId: string; hash?: string };
	/** When a person last kept it, or a task that used it last passed its checks. */
	helpedAt?: string;
}

export interface ProposalInput {
	edit: RefinementEdit;
	why: string;
	expected?: string;
	summary?: string;
	model?: string;
	via: ProposalVia;
	sessionId?: string;
	sessionFile?: string;
	task?: ProposalTask;
	refinementId?: string;
	inputs: string[];
	/** Untrusted reads that came before it. `unknown` when nobody can say what its session read. */
	marks: readonly TaintMark[];
	moreMarks?: number;
	unknownTaint?: boolean;
	replay?: ReplayResult;
	now?: number;
}

/** Who proposed a lesson, as far as anyone can tell: the session's reads, its model, its task. */
export type ProposalSource = Pick<
	ProposalInput,
	"marks" | "moreMarks" | "unknownTaint" | "model" | "sessionId" | "sessionFile" | "task"
>;

/** What a proposal to the store came to: the proposal, and the edit as applied when it went live. */
export interface Submitted {
	proposal: LessonProposal;
	applied?: { before?: HarnessEntry; after?: HarnessEntry };
	error?: string;
}

export function proposalsDir(harnessDir: string): string {
	return join(harnessDir, PROPOSALS_DIR);
}

function newProposalId(now: number): string {
	const stamp = new Date(now)
		.toISOString()
		.replace(/[^0-9]/gu, "")
		.slice(0, 14);
	return `lp_${stamp}_${randomBytes(3).toString("hex")}`;
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

function writeJson(path: string, value: unknown): void {
	const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

function bareId(id: string | undefined): string | undefined {
	if (!id) return id;
	for (const prefix of ["local:", "global:"]) if (id.startsWith(prefix)) return id.slice(prefix.length);
	return id;
}

function slug(raw: string, fallback: string): string {
	const normalized = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "_")
		.replace(/^_+|_+$/gu, "")
		.slice(0, 80);
	return normalized || fallback;
}

/** The entry an edit names, as the store would name it: the slug of its title when a create gives no id. */
export function editKey(edit: RefinementEdit): string {
	const id = bareId(edit.id) ?? (edit.action === "create" ? slug(edit.title ?? edit.kind, edit.kind) : "");
	return lessonKey(edit.kind, id);
}

function editHash(edit: RefinementEdit): string {
	return lessonHash({
		kind: edit.kind,
		id: bareId(edit.id) ?? "",
		title: edit.title ?? "",
		content: edit.content ?? "",
		path: edit.path,
		reference: edit.reference,
		arguments: edit.arguments,
	});
}

// ── Reading and writing proposals ──

export function readProposal(harnessDir: string, id: string): LessonProposal | undefined {
	if (!PROPOSAL_ID.test(id)) return undefined;
	for (const dir of [proposalsDir(harnessDir), join(proposalsDir(harnessDir), ARCHIVE_DIR)]) {
		const path = join(dir, `${id}.json`);
		if (!existsSync(path)) continue;
		try {
			return JSON.parse(readFileSync(path, "utf8")) as LessonProposal;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function saveProposal(harnessDir: string, proposal: LessonProposal): void {
	const dir = proposalsDir(harnessDir);
	mkdirSync(dir, { recursive: true });
	writeJson(join(dir, `${proposal.id}.json`), proposal);
}

/** Moves a proposal out of the working set: what was forgotten or expired stays readable, and out of the way. */
function archiveProposal(harnessDir: string, proposal: LessonProposal): void {
	const archive = join(proposalsDir(harnessDir), ARCHIVE_DIR);
	mkdirSync(archive, { recursive: true });
	writeJson(join(archive, `${proposal.id}.json`), proposal);
	rmSync(join(proposalsDir(harnessDir), `${proposal.id}.json`), { force: true });
}

/** Every proposal in the working set, newest first. `archived` adds the archive. */
export function listProposals(harnessDir: string, options: { archived?: boolean } = {}): LessonProposal[] {
	const dirs = [proposalsDir(harnessDir), ...(options.archived ? [join(proposalsDir(harnessDir), ARCHIVE_DIR)] : [])];
	const found: LessonProposal[] = [];
	for (const dir of dirs) {
		let names: string[] = [];
		try {
			names = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			const id = name.match(/^(lp_[0-9]{14}_[0-9a-f]{6})\.json$/u)?.[1];
			if (!id) continue;
			try {
				found.push(JSON.parse(readFileSync(join(dir, name), "utf8")) as LessonProposal);
			} catch {
				// A proposal file that cannot be read is skipped, never fatal to a session.
			}
		}
	}
	return found.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
}

// ── What is live ──

/** The hash each lesson's live proposal accepted, by key. */
export function acceptedHashes(harnessDir: string, proposals = listProposals(harnessDir)): Map<string, string> {
	const accepted = new Map<string, string>();
	for (const proposal of proposals) {
		if (proposal.status === "live" && proposal.applied?.hash && !accepted.has(proposal.key)) {
			accepted.set(proposal.key, proposal.applied.hash);
		}
	}
	return accepted;
}

/** The store as a session may use it: only the entries whose content the gate or a person accepted. */
export function liveState(state: HarnessState, accepted: ReadonlyMap<string, string>): HarnessState {
	const live: HarnessState = {
		schema: state.schema,
		entries: { prompt: {}, memory: {}, skill: {}, subagent: {} },
		refinements: state.refinements,
	};
	for (const kind of KINDS) {
		for (const [id, entry] of Object.entries(state.entries[kind])) {
			if (accepted.get(lessonKey(kind, id)) === lessonHash({ ...entry, kind, id })) {
				live.entries[kind][id] = entry;
			}
		}
	}
	return live;
}

/** Keys a person kept: a change to one of them is theirs to make, so it is held for them. */
export function pinnedKeys(proposals: readonly LessonProposal[]): Set<string> {
	return new Set(proposals.filter((p) => p.status === "live" && p.decidedBy === "you").map((p) => p.key));
}

export interface ActiveLesson {
	key: string;
	kind: RefinementKind;
	id: string;
	title: string;
	hash: string;
}

/**
 * The lessons a session started now would use, each with its content hash, and one hash over the whole list. With the
 * gate off that is every entry in the store, as it always was. Ids are the store's own and do not change when a lesson
 * is edited; the hash does.
 */
export function activeLessons(harnessDir: string, gateOn: boolean): { lessons: ActiveLesson[]; hash: string } {
	const raw = loadHarnessState(harnessDir, "global");
	// Before the gate's first run every lesson in the store is about to be taken as live, so all of them are active.
	const state = gateOn && gateStarted(harnessDir) ? liveState(raw, acceptedHashes(harnessDir)) : raw;
	const lessons: ActiveLesson[] = [];
	for (const kind of KINDS) {
		for (const [id, entry] of Object.entries(state.entries[kind])) {
			lessons.push({
				key: lessonKey(kind, id),
				kind,
				id,
				title: entry.title,
				hash: lessonHash({ ...entry, kind, id }),
			});
		}
	}
	lessons.sort((left, right) => left.key.localeCompare(right.key));
	const text = canonicalJson(lessons.map((lesson) => [lesson.key, lesson.hash]));
	return { lessons, hash: lessonHash({ kind: "memory", id: "lessons", title: "", content: text }) };
}

/** Whether the gate has run here before: until it has, every lesson in the store is taken as live on its first run. */
export function gateStarted(harnessDir: string): boolean {
	return existsSync(join(proposalsDir(harnessDir), STARTED_FILE));
}

// ── The gate ──

function taintOf(input: ProposalInput): LessonProposal["taint"] {
	if (input.unknownTaint) {
		return { tainted: true, how: "unknown", marks: [...input.marks], more: input.moreMarks ?? 0 };
	}
	if (input.marks.length === 0) return { tainted: false, how: "none", marks: [], more: 0 };
	return {
		tainted: true,
		how: input.marks.some((mark) => mark.how === "session") ? "session" : "data-flow",
		marks: [...input.marks],
		more: input.moreMarks ?? 0,
	};
}

function taintLine(taint: LessonProposal["taint"]): string {
	if (taint.how === "unknown") return "nobody can say what its session read";
	const first = taint.marks[0];
	const others = taint.marks.length - 1 + taint.more;
	return `its session read ${first?.what ?? "untrusted input"}${others > 0 ? ` and ${others} more` : ""}`;
}

/**
 * Runs the local gate over one proposed lesson and records it. A lesson that passes is applied to the store at once
 * and is live; one that does not is held (or, holding a secret, refused) and changes nothing.
 */
export function submitProposal(harnessDir: string, input: ProposalInput): Submitted {
	const now = input.now ?? Date.now();
	const edit: RefinementEdit = { ...input.edit, id: bareId(input.edit.id) };
	const key = editKey(edit);
	const existing = listProposals(harnessDir);
	const checks = runSafetyChecks(edit, key, { pinned: pinnedKeys(existing), knownSecrets: knownSecretValues() });
	const taint = taintOf(input);
	const replay = input.replay ?? notReplayed("not replayed: replay is off until a spending cap is set");
	const secret = checks.find((check) => check.check === "secrets" && !check.ok);
	const failed = checks.filter((check) => !check.ok);
	const held = secret
		? `refused: ${secret.note}`
		: taint.tainted
			? `held: ${taintLine(taint)}`
			: failed.length > 0
				? `held: ${failed.map((check) => check.note).join("; ")}`
				: replay.status === "objected"
					? `held: ${replay.note}`
					: undefined;
	const proposal: LessonProposal = {
		schema: 1,
		id: newProposalId(now),
		key,
		action: edit.action,
		edit: secret ? redactEdit(edit) : edit,
		title: edit.title ?? key,
		why: edit.reason || input.why,
		...(input.expected ? { expected: input.expected } : {}),
		model: input.model ?? "unknown",
		origin: {
			via: input.via,
			...(input.sessionId ? { sessionId: input.sessionId } : {}),
			...(input.sessionFile ? { sessionFile: input.sessionFile } : {}),
			...(input.task ? { task: input.task } : {}),
			...(input.refinementId ? { refinementId: input.refinementId } : {}),
			inputs: input.inputs,
		},
		taint,
		gate: { at: iso(now), passed: held === undefined, checks, replay, ...(held ? { held } : {}) },
		status: secret ? "refused" : held ? "held" : "live",
		createdAt: iso(now),
		expiresAt: iso(now + LESSON_LIFETIME_MS),
	};
	if (held) {
		saveProposal(harnessDir, proposal);
		return { proposal };
	}
	return applyProposal(harnessDir, proposal, "gate", now, input.summary);
}

/** Applies a proposal's edit to the store and records what it put there. Used by the gate and by Keep. */
function applyProposal(
	harnessDir: string,
	proposal: LessonProposal,
	by: "gate" | "you",
	now: number,
	summary?: string,
): Submitted {
	const state = loadHarnessState(harnessDir, "global");
	// The entry itself carries the model that wrote it and its taint, beside the proposal that let it in.
	const tag = { proposal: proposal.id, model: proposal.model, tainted: proposal.taint.tainted };
	const before = state.entries[proposal.edit.kind]?.[bareId(proposal.edit.id) ?? ""];
	const edit: RefinementEdit =
		proposal.edit.action === "delete"
			? proposal.edit
			: { ...proposal.edit, metadata: { ...(proposal.edit.metadata ?? before?.metadata ?? {}), ...tag } };
	const refinementId = `refine_${iso(now)
		.replace(/[^0-9]/gu, "")
		.slice(0, 17)}_${proposal.id.slice(-6)}`;
	const result = applyRefinementProposal(
		state,
		{
			summary: summary ?? proposal.title,
			rationale: proposal.why,
			expectedOutcome: proposal.expected ?? "",
			edits: [edit],
		},
		{ id: refinementId, scope: "global" },
	);
	const applied = result.appliedEdits[0];
	if (!applied?.applied) {
		const failed: LessonProposal = {
			...proposal,
			status: "refused",
			gate: {
				...proposal.gate,
				passed: false,
				held: `refused: could not apply it (${applied?.error ?? "no edit"})`,
			},
		};
		saveProposal(harnessDir, failed);
		return { proposal: failed, error: applied?.error ?? "no edit" };
	}
	result.harnessStatePath = saveHarnessState(harnessDir, state);
	appendGlobalRefinement(harnessDir, result);
	const hash = applied.after
		? lessonHash({ ...applied.after, kind: applied.after.kind, id: applied.after.id })
		: undefined;
	// The lesson this one changes, or removes, is no longer the one in use.
	for (const other of listProposals(harnessDir)) {
		if (other.id !== proposal.id && other.key === proposal.key && other.status === "live") {
			saveProposal(harnessDir, { ...other, status: "replaced", decidedAt: iso(now) });
		}
	}
	const live: LessonProposal = {
		...proposal,
		status: proposal.action === "delete" ? "removed" : "live",
		decidedAt: iso(now),
		decidedBy: by,
		applied: { at: iso(now), refinementId, ...(hash ? { hash } : {}) },
		...(by === "you" ? { helpedAt: iso(now), expiresAt: iso(now + LESSON_LIFETIME_MS) } : {}),
	};
	if (live.status === "removed") archiveProposal(harnessDir, live);
	else saveProposal(harnessDir, live);
	return { proposal: live, applied: { before: applied.before, after: applied.after } };
}

// ── A person's hand: Keep and Forget ──

/**
 * Keep: a held lesson goes live as it is; a live one is kept for another 28 days and pinned, so the gate will not
 * change it without the person. A refused one cannot be kept: it held a secret, or it could not be applied.
 */
export function keepProposal(harnessDir: string, id: string, now = Date.now()): LessonProposal {
	const proposal = readProposal(harnessDir, id);
	if (!proposal) throw new Error(`There is no lesson proposal ${id}.`);
	if (proposal.status === "refused") {
		throw new Error(`${proposal.title} cannot be kept: ${proposal.gate.held ?? "the gate refused it"}.`);
	}
	if (proposal.status === "live") {
		const kept: LessonProposal = {
			...proposal,
			decidedBy: "you",
			decidedAt: iso(now),
			helpedAt: iso(now),
			expiresAt: iso(now + LESSON_LIFETIME_MS),
		};
		saveProposal(harnessDir, kept);
		return kept;
	}
	if (proposal.origin.via === "outside") {
		// Already in the store as it was found: keeping it accepts what is there now.
		const state = loadHarnessState(harnessDir, "global");
		const [kind, ...rest] = proposal.key.split(":");
		const entry = state.entries[kind as RefinementKind]?.[rest.join(":")];
		if (!entry) throw new Error(`${proposal.title} is no longer in the store.`);
		for (const other of listProposals(harnessDir)) {
			if (other.id !== proposal.id && other.key === proposal.key && other.status === "live") {
				saveProposal(harnessDir, { ...other, status: "replaced", decidedAt: iso(now) });
			}
		}
		const kept: LessonProposal = {
			...proposal,
			status: "live",
			decidedBy: "you",
			decidedAt: iso(now),
			helpedAt: iso(now),
			expiresAt: iso(now + LESSON_LIFETIME_MS),
			applied: { at: iso(now), refinementId: "", hash: lessonHash({ ...entry, kind: entry.kind, id: entry.id }) },
		};
		saveProposal(harnessDir, kept);
		rmSync(join(proposalsDir(harnessDir), ARCHIVE_DIR, `${id}.json`), { force: true });
		return kept;
	}
	const result = applyProposal(harnessDir, { ...proposal, status: "held" }, "you", now);
	rmSync(join(proposalsDir(harnessDir), ARCHIVE_DIR, `${id}.json`), { force: true });
	if (result.error) throw new Error(`${proposal.title} could not be applied: ${result.error}.`);
	return result.proposal;
}

/** Forget: a held or refused lesson is dropped; a live one is taken out of the store. Either way it is archived. */
export function forgetProposal(harnessDir: string, id: string, now = Date.now()): LessonProposal {
	const proposal = readProposal(harnessDir, id);
	if (!proposal) throw new Error(`There is no lesson proposal ${id}.`);
	const inStore = proposal.status === "live" || proposal.origin.via === "outside";
	if (inStore) removeEntry(harnessDir, proposal.key, proposal.status === "live" ? proposal.applied?.hash : undefined);
	const forgotten: LessonProposal = { ...proposal, status: "forgotten", decidedAt: iso(now), decidedBy: "you" };
	archiveProposal(harnessDir, forgotten);
	return forgotten;
}

/** Removes an entry from the store, when it still holds `hash` (or whatever it holds, without one). */
function removeEntry(harnessDir: string, key: string, hash: string | undefined): boolean {
	const state = loadHarnessState(harnessDir, "global");
	const [kind, ...rest] = key.split(":");
	const id = rest.join(":");
	const records = state.entries[kind as RefinementKind];
	const entry = records?.[id];
	if (!entry) return false;
	if (hash && lessonHash({ ...entry, kind: kind as RefinementKind, id }) !== hash) return false;
	delete records[id];
	saveHarnessState(harnessDir, state);
	return true;
}

/** A person removed an entry by hand (the Learning page's Forget, or a snapshot restore): its live lesson goes too. */
export function forgetKey(harnessDir: string, key: string, now = Date.now()): void {
	for (const proposal of listProposals(harnessDir)) {
		if (proposal.key === key && (proposal.status === "live" || proposal.status === "held")) {
			archiveProposal(harnessDir, { ...proposal, status: "forgotten", decidedAt: iso(now), decidedBy: "you" });
		}
	}
}

/** A person put a whole state back (a snapshot restore): everything in it is theirs, so all of it is live. */
export function acceptStateAsYours(harnessDir: string, now = Date.now()): void {
	const state = loadHarnessState(harnessDir, "global");
	const proposals = listProposals(harnessDir);
	const accepted = acceptedHashes(harnessDir, proposals);
	for (const proposal of proposals) {
		if (proposal.status === "live" || proposal.origin.via === "outside") {
			const [kind, ...rest] = proposal.key.split(":");
			const entry = state.entries[kind as RefinementKind]?.[rest.join(":")];
			const current = entry ? lessonHash({ ...entry, kind: kind as RefinementKind, id: rest.join(":") }) : undefined;
			if (current !== proposal.applied?.hash) {
				archiveProposal(harnessDir, { ...proposal, status: "replaced", decidedAt: iso(now) });
			}
		}
	}
	for (const kind of KINDS) {
		for (const [id, entry] of Object.entries(state.entries[kind])) {
			const key = lessonKey(kind, id);
			const hash = lessonHash({ ...entry, kind, id });
			if (accepted.get(key) === hash) continue;
			saveProposal(harnessDir, foundLesson(entry, kind, id, "you", now, "live"));
		}
	}
}

function foundLesson(
	entry: HarnessEntry,
	kind: RefinementKind,
	id: string,
	via: "before" | "outside" | "you",
	now: number,
	status: "live" | "held",
): LessonProposal {
	const hash = lessonHash({ ...entry, kind, id });
	const words =
		via === "before"
			? "in the store before the gate was on"
			: via === "you"
				? "put back by you"
				: "found in the store, not written through the gate";
	const marks: TaintMark[] = [];
	return {
		schema: 1,
		id: newProposalId(now),
		key: lessonKey(kind, id),
		action: "create",
		edit: {
			action: "create",
			kind,
			id,
			title: entry.title,
			content: entry.content,
			path: entry.path,
			reference: entry.reference,
			arguments: entry.arguments,
			metadata: entry.metadata,
		},
		title: entry.title || id,
		why: words,
		model: typeof entry.metadata?.model === "string" ? entry.metadata.model : "unknown",
		origin: { via, inputs: [words] },
		taint: { tainted: via === "outside", how: via === "outside" ? "unknown" : "none", marks, more: 0 },
		gate: {
			at: iso(now),
			passed: status === "live",
			checks: [],
			replay: notReplayed("not replayed"),
			...(status === "held" ? { held: "held: found in the store, not written through the gate" } : {}),
		},
		status,
		createdAt: iso(now),
		expiresAt: iso(now + LESSON_LIFETIME_MS),
		...(status === "live"
			? {
					decidedAt: iso(now),
					decidedBy: via === "you" ? "you" : "gate",
					applied: { at: iso(now), refinementId: "", hash },
				}
			: {}),
	};
}

// ── Getting the store ready: the first run, what was written outside, the kernel's inbox, expiry ──

export interface PrepareOptions {
	now?: number;
	/** Kernel proposals this session wrote, gated with what this session knows about its own reads. */
	ownInbox?: (item: KernelProposal) => ProposalSource | undefined;
	/** Only these inbox items; the rest stay for whoever they belong to. */
	only?: (item: KernelProposal) => boolean;
}

/** What the kernel writes into `proposals/inbox/` when it is asked to change the machine's store (D-90). */
export interface KernelProposal {
	schema: 1;
	createdAt: number;
	edit: RefinementEdit;
	/** The kernel's local harness folder (`RLM_HARNESS_STATE_DIR`), where its session's learning record is. */
	localHarnessDir?: string;
	sessionDir?: string;
}

/**
 * Runs before a session reads the store, and before the review screen shows it. The first time, every lesson already
 * in the store is taken as live, so turning the gate on changes nothing a session sees. After that, entries the gate
 * did not write become held proposals, the kernel's inbox is gated, and lessons past their time are archived.
 */
export function prepareStore(harnessDir: string, options: PrepareOptions = {}): void {
	const now = options.now ?? Date.now();
	const dir = proposalsDir(harnessDir);
	mkdirSync(dir, { recursive: true });
	const started = join(dir, STARTED_FILE);
	const state = loadHarnessState(harnessDir, "global");
	if (!existsSync(started)) {
		for (const kind of KINDS) {
			for (const [id, entry] of Object.entries(state.entries[kind])) {
				saveProposal(harnessDir, foundLesson(entry, kind, id, "before", now, "live"));
			}
		}
		writeJson(started, { at: iso(now) });
	} else {
		const proposals = listProposals(harnessDir);
		const accepted = acceptedHashes(harnessDir, proposals);
		const heldOutside = new Set(
			proposals
				.filter((p) => p.origin.via === "outside" && p.status === "held")
				.map((p) => `${p.key}\0${editHash(p.edit)}`),
		);
		for (const kind of KINDS) {
			for (const [id, entry] of Object.entries(state.entries[kind])) {
				const key = lessonKey(kind, id);
				const hash = lessonHash({ ...entry, kind, id });
				if (accepted.get(key) === hash || heldOutside.has(`${key}\0${hash}`)) continue;
				saveProposal(harnessDir, foundLesson(entry, kind, id, "outside", now, "held"));
			}
		}
	}
	ingestInbox(harnessDir, options);
	expireLessons(harnessDir, now);
}

/** Gates what the kernel proposed. Items of this session take its own reads; any other session's come from its record. */
export function ingestInbox(harnessDir: string, options: PrepareOptions = {}): Submitted[] {
	const inbox = join(proposalsDir(harnessDir), INBOX_DIR);
	let names: string[] = [];
	try {
		names = readdirSync(inbox).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const submitted: Submitted[] = [];
	for (const name of names.sort()) {
		const path = join(inbox, name);
		let item: KernelProposal;
		try {
			item = JSON.parse(readFileSync(path, "utf8")) as KernelProposal;
		} catch {
			rmSync(path, { force: true });
			continue;
		}
		if (!item?.edit || !KINDS.includes(item.edit.kind)) {
			rmSync(path, { force: true });
			continue;
		}
		if (options.only && !options.only(item)) continue;
		const own = options.ownInbox?.(item);
		const fromRecord = own ? undefined : marksFromRecord(item.localHarnessDir, item.createdAt);
		const record = fromRecord?.record;
		rmSync(path, { force: true });
		const source: ProposalSource = own ?? {
			marks: fromRecord?.marks ?? [],
			unknownTaint: fromRecord?.unknown ?? true,
			...(record?.model ? { model: record.model } : {}),
			...(record?.sessionId ? { sessionId: record.sessionId } : {}),
			...(record?.sessionFile ? { sessionFile: record.sessionFile } : {}),
			...(record?.task ? { task: record.task } : {}),
		};
		submitted.push(
			submitProposal(harnessDir, {
				...source,
				edit: item.edit,
				why: item.edit.reason ?? "written from the Python kernel",
				via: "kernel",
				inputs: [
					`a Python cell of ${source.sessionFile ?? item.sessionDir ?? "a session Relay cannot name"}`,
					...(source.marks.length > 0 ? source.marks.map((mark) => mark.what) : []),
				],
				now: options.now,
			}),
		);
	}
	return submitted;
}

/** Records that a session started with these lessons in use, and the task it works, for the "used and helped" rule. */
export function recordUse(
	harnessDir: string,
	keys: readonly string[],
	use: { sessionId?: string; task?: ProposalTask },
	now = Date.now(),
): void {
	// Only a use in a queue task can show a lesson helped, so only those are kept.
	if (keys.length === 0 || !use.task?.queueDir) return;
	try {
		mkdirSync(proposalsDir(harnessDir), { recursive: true });
		appendFileSync(
			join(proposalsDir(harnessDir), USES_FILE),
			`${JSON.stringify({ at: now, keys, ...(use.sessionId ? { sessionId: use.sessionId } : {}), ...(use.task?.queueDir ? { task: { id: use.task.id, queueDir: use.task.queueDir } } : {}) })}\n`,
			{ mode: 0o600 },
		);
	} catch {
		// Without a record of use a lesson simply expires on time.
	}
}

interface UseLine {
	at: number;
	keys: string[];
	task?: { id: string; queueDir: string };
}

function readUses(harnessDir: string): UseLine[] {
	const path = join(proposalsDir(harnessDir), USES_FILE);
	if (!existsSync(path)) return [];
	const lines: UseLine[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const value = JSON.parse(line) as UseLine;
			if (typeof value.at === "number" && Array.isArray(value.keys)) lines.push(value);
		} catch {
			// One bad line never loses the others.
		}
	}
	return lines;
}

/** One use of lessons in a queue task whose checks then passed: the task, when it finished, and the lessons it had. */
export interface VerifiedUse {
	at: number;
	keys: string[];
	task: { id: string; queueDir: string };
	/** The queue file's repository, so a reader can keep its names out of anything that leaves the machine (D-94). */
	repo?: QueueFile["repo"];
}

/** Every recorded use in a queue task that is now verified, oldest first. One bad queue file loses only its uses. */
export function verifiedUses(harnessDir: string): VerifiedUse[] {
	const found: VerifiedUse[] = [];
	const queues = new Map<string, QueueFile | undefined>();
	for (const use of readUses(harnessDir)) {
		if (!use.task) continue;
		if (!queues.has(use.task.queueDir)) {
			try {
				queues.set(
					use.task.queueDir,
					JSON.parse(readFileSync(join(use.task.queueDir, "queue.json"), "utf8")) as QueueFile,
				);
			} catch {
				queues.set(use.task.queueDir, undefined);
			}
		}
		const queue = queues.get(use.task.queueDir);
		const task = queue?.tasks?.find((candidate) => candidate.id === use.task?.id);
		if (task?.status !== "verified") continue;
		found.push({
			at: Math.max(use.at, task.finishedAt ?? use.at),
			keys: use.keys,
			task: use.task,
			...(queue?.repo ? { repo: queue.repo } : {}),
		});
	}
	return found;
}

/** When each lesson last helped: used in a queue task whose checks then passed. */
function helpedTimes(harnessDir: string): Map<string, number> {
	const helped = new Map<string, number>();
	for (const use of verifiedUses(harnessDir)) {
		for (const key of use.keys) helped.set(key, Math.max(helped.get(key) ?? 0, use.at));
	}
	return helped;
}

/**
 * Lessons past their 28 days that have not helped since are taken out of the store and archived; held proposals nobody
 * answered in 28 days are archived unapplied. A lesson that helped lives 28 days from when it last did.
 */
export function expireLessons(harnessDir: string, now = Date.now()): LessonProposal[] {
	const expired: LessonProposal[] = [];
	const proposals = listProposals(harnessDir);
	if (!proposals.some((proposal) => Date.parse(proposal.expiresAt) <= now)) return expired;
	const helped = helpedTimes(harnessDir);
	for (const proposal of proposals) {
		if (proposal.status !== "live" && proposal.status !== "held") continue;
		const helpedAt = Math.max(helped.get(proposal.key) ?? 0, Date.parse(proposal.helpedAt ?? "") || 0);
		const until = Math.max(Date.parse(proposal.expiresAt), helpedAt + LESSON_LIFETIME_MS);
		if (until > now) {
			if (until > Date.parse(proposal.expiresAt)) {
				saveProposal(harnessDir, { ...proposal, expiresAt: iso(until), helpedAt: iso(helpedAt) });
			}
			continue;
		}
		if (proposal.status === "live" || proposal.origin.via === "outside") {
			removeEntry(harnessDir, proposal.key, proposal.status === "live" ? proposal.applied?.hash : undefined);
		}
		const gone: LessonProposal = { ...proposal, status: "expired", decidedAt: iso(now) };
		archiveProposal(harnessDir, gone);
		expired.push(gone);
	}
	return expired;
}
