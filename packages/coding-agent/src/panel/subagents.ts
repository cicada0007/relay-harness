/**
 * An attempt's subagents (DASH-12, DASHBOARD §4 "the subagent tree", §8 "nested session directories"): the agents an
 * attempt's session started with `rlm(...)`, the ones they started, and so on, each read from its own session file.
 *
 * WHERE THEY ARE. The harness keeps a session's subagents in folders of their own (`core/agent-session.ts`,
 * `_createChildRlmSessionDir`). A session saved as `<folder>/<id>.jsonl` keeps them in
 * `<folder>/../session-artifacts/<id>/sub-<8 hex>/`, and a subagent keeps its own under its folder
 * (`sub-…/sub-…/`). Each folder holds that subagent's session file. It is where the harness's own context tree reads
 * them (`core/context-tree.ts`). The parent's session does not name every child's folder: only a child that failed,
 * was cancelled or ended without replying is named there, by that folder, and the tree says so beside it.
 *
 * CONTAINMENT. The page names a subagent by its folders below the attempt's session (`sub-1a2b3c4d/sub-5e6f7a8b`),
 * never by a path, and each step is held to DASH-11's rule with the parent's folder as the root:
 * - each name is `sub-` and eight hex digits, at most eight deep;
 * - the attempt's subagents folder is exactly where the harness puts it, beside a session file already contained,
 *   with no link on the way;
 * - a subagent's folder is a plain folder inside its parent's, never a link; its session file is a plain `.jsonl` file,
 *   never a link, whose real path is inside the parent's folder (`containedSessionFile`), opened without following a
 *   link (`openContained`).
 * A child that fails any of these is listed with why, and never opened.
 *
 * NUMBERS. A node's turns, tokens and cost are its own model calls. The harness adds what a child used to the parent's
 * reply that started it and records that (`child_usage_attributed`), so a parent's own use is its replies' less what its
 * children used, as the harness's context tree counts it (`computeOwnAndTotalUsage`). Each file's summary is kept until
 * the file changes. Nothing here writes or leaves the machine (D-57).
 */

import type { Dirent } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { getSessionArtifactPathForFile } from "../core/session-manager.js";
import type { PanelSubagentNode, PanelSubagentTree, PanelTokenBuckets } from "./api-types.js";
import { firstLine } from "./format.js";
import { HttpError } from "./http.js";
import { containedSessionFile, inside, openContained, SessionRefused } from "./session-log.js";
import { contentText, readSessionRecords, SESSION_LARGE_RECORD_BYTES, sniffRecord } from "./sessions-view.js";

/** The folder the harness makes for a subagent (`sub-${randomUUID().slice(0, 8)}`). */
export const SUBAGENT_ID = /^sub-[0-9a-f]{8}$/u;
/** How deep the tree goes, and how many agents it lists, at most. */
export const SUBAGENT_DEPTH = 8;
export const SUBAGENT_NODES = 200;
/** How many session files' summaries are kept. */
const SUMMARIES_HELD = 512;
/** A session file's name before `.jsonl`, as the harness makes them. */
const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
/** How the harness words a subagent's first prompt (`[task from parent]`), left off its name. */
const TASK_FROM_PARENT = /^\[task from parent\]\s*/u;

type Outcome = PanelSubagentNode["outcome"];

/** What a session file says about the agent that wrote it. */
export interface SessionSummary {
	name: string;
	model?: string;
	turns: number;
	tokens?: PanelTokenBuckets;
	costUsd?: number;
	outcome: Outcome;
	/** When its session started, to list siblings in the order they were started. */
	started?: number;
	/** What it says about how each of its subagents ended, by folder. */
	notices: ReadonlyMap<string, string>;
}

// WHERE THEY ARE

/**
 * The folder the attempt's session keeps its subagents in, when it has one: exactly where the harness puts it, reached
 * through no link. `session` is a session file's real path, already contained.
 */
async function subagentsFolder(session: string): Promise<string | undefined> {
	// A session's own name, as the harness names one: never a name that would make its folder another's.
	if (!SESSION_NAME.test(basename(session, ".jsonl"))) return undefined;
	const folder = getSessionArtifactPathForFile(session);
	const info = await lstat(folder).catch(() => undefined);
	if (!info) return undefined;
	if (info.isSymbolicLink() || !info.isDirectory()) {
		throw new SessionRefused(
			403,
			"This session's subagents folder is a link or not a folder, so the panel does not open it.",
		);
	}
	if ((await realpath(folder).catch(() => undefined)) !== folder) {
		throw new SessionRefused(
			403,
			"This session's subagents folder is reached through a link, so the panel does not open it.",
		);
	}
	return folder;
}

/** The subagent folders in a folder, by name: a link among them is listed too, to be refused where it is shown. */
async function subagentIds(folder: string): Promise<string[]> {
	const entries: Dirent[] = await readdir(folder, { withFileTypes: true }).catch(() => []);
	return entries
		.filter((entry) => SUBAGENT_ID.test(entry.name) && (entry.isDirectory() || entry.isSymbolicLink()))
		.map((entry) => entry.name)
		.sort();
}

/**
 * A subagent's folder in its parent's, and its session file there: the newest `.jsonl`, as the harness's context tree
 * picks it, held to the parent's folder.
 */
async function subagentSession(parent: string, id: string): Promise<{ folder: string; file: string }> {
	const folder = join(parent, id);
	const info = await lstat(folder).catch(() => undefined);
	if (!info) throw new SessionRefused(404, "That subagent's folder is no longer on this machine.");
	if (info.isSymbolicLink() || !info.isDirectory()) {
		throw new SessionRefused(403, "That subagent's folder is a link or not a folder, so the panel does not open it.");
	}
	const real = await realpath(folder).catch(() => undefined);
	if (!real || !inside(parent, real)) {
		throw new SessionRefused(403, "That subagent's folder is outside its parent's, so the panel does not open it.");
	}
	const entries: Dirent[] = await readdir(folder, { withFileTypes: true }).catch(() => []);
	let newest: { name: string; at: number } | undefined;
	for (const entry of entries) {
		if (!entry.name.endsWith(".jsonl") || !(entry.isFile() || entry.isSymbolicLink())) continue;
		const at = (await lstat(join(folder, entry.name)).catch(() => undefined))?.mtimeMs ?? 0;
		if (!newest || at > newest.at || (at === newest.at && entry.name > newest.name))
			newest = { name: entry.name, at };
	}
	if (!newest) throw new SessionRefused(404, "That subagent has no session file yet.");
	// DASH-11's check, with the parent's folder as the only root: a link, `..` or a file elsewhere is refused.
	return { folder: real, file: await containedSessionFile(join(folder, newest.name), [parent]) };
}

/**
 * The session file of the subagent `path` names below the attempt's session `root` (a contained real path), checked
 * at every step. Refused, never opened, when any step fails.
 */
export async function subagentSessionFile(root: string, path: string): Promise<string> {
	const ids = path.split("/");
	if (ids.length > SUBAGENT_DEPTH || !ids.every((id) => SUBAGENT_ID.test(id))) {
		throw new HttpError(
			400,
			"agent names a subagent by its folders: sub- and eight hex digits each, at most eight deep.",
		);
	}
	let folder = await subagentsFolder(root);
	if (!folder) throw new HttpError(404, "This session started no subagent.");
	let file = root;
	for (const id of ids) {
		const child = await subagentSession(folder, id);
		folder = child.folder;
		file = child.file;
	}
	return file;
}

// THE TREE

/**
 * The attempt's session `root` (a contained real path) and every subagent below it, breadth first, so a tree cut at
 * 200 agents keeps its upper levels whole.
 */
export async function subagentTree(root: string, summaries: SessionSummaries): Promise<PanelSubagentTree> {
	const top = await summaries.of(root);
	const rootNode: PanelSubagentNode = {
		id: "",
		path: "",
		...nodeFields(top, ""),
		name: "This attempt's session",
		readable: true,
		children: [],
	};
	let shown = 1;
	let truncated = false;
	let folder: string | undefined;
	try {
		folder = await subagentsFolder(root);
	} catch (error) {
		rootNode.note = refusal(error);
	}
	const waiting: Array<{
		node: PanelSubagentNode;
		folder: string;
		depth: number;
		notices: ReadonlyMap<string, string>;
	}> = folder ? [{ node: rootNode, folder, depth: 1, notices: top.notices }] : [];
	for (let next = waiting.shift(); next; next = waiting.shift()) {
		const children: Array<{ node: PanelSubagentNode; started: number }> = [];
		for (const id of await subagentIds(next.folder)) {
			if (shown >= SUBAGENT_NODES) {
				truncated = true;
				break;
			}
			shown++;
			const path = next.node.path ? `${next.node.path}/${id}` : id;
			const notice = next.notices.get(id);
			const said = notice ? { notice } : {};
			try {
				const child = await subagentSession(next.folder, id);
				const summary = await summaries.of(child.file);
				const node: PanelSubagentNode = {
					id,
					path,
					...nodeFields(summary, id),
					...said,
					readable: true,
					children: [],
				};
				children.push({ node, started: summary.started ?? Number.POSITIVE_INFINITY });
				if (next.depth < SUBAGENT_DEPTH) {
					waiting.push({ node, folder: child.folder, depth: next.depth + 1, notices: summary.notices });
				} else if ((await subagentIds(child.folder)).length > 0) {
					truncated = true;
				}
			} catch (error) {
				const node: PanelSubagentNode = {
					id,
					path,
					name: id,
					turns: 0,
					outcome: "none",
					...said,
					readable: false,
					note: refusal(error),
					children: [],
				};
				children.push({ node, started: Number.POSITIVE_INFINITY });
			}
		}
		// In the order they were started; one whose session cannot be read, last.
		children.sort((one, two) => one.started - two.started || (one.node.id < two.node.id ? -1 : 1));
		next.node.children.push(...children.map((child) => child.node));
	}
	return { root: rootNode, shown, truncated };
}

function nodeFields(
	summary: SessionSummary,
	fallback: string,
): Omit<PanelSubagentNode, "id" | "path" | "readable" | "children"> {
	return {
		name: summary.name || fallback,
		...(summary.model ? { model: summary.model } : {}),
		turns: summary.turns,
		...(summary.tokens ? { tokens: summary.tokens } : {}),
		...(summary.costUsd === undefined ? {} : { costUsd: summary.costUsd }),
		outcome: summary.outcome,
	};
}

/** Why a subagent's session is not opened, in the panel's words: a system error's message would name its path. */
function refusal(error: unknown): string {
	return error instanceof HttpError ? error.message : "Its session could not be read.";
}

// WHAT A SESSION FILE SAYS

/** Each session file's summary, kept until the file changes. */
export class SessionSummaries {
	private readonly held = new Map<string, { identity: string; summary: SessionSummary }>();

	/** The summary of a contained session file, read again only when it is not the file it was. */
	async of(real: string): Promise<SessionSummary> {
		const handle = await openContained(real);
		try {
			const info = await handle.stat();
			const identity = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
			const kept = this.held.get(real);
			this.held.delete(real);
			const summary = kept?.identity === identity ? kept.summary : await summarize(handle, info.size);
			this.held.set(real, { identity, summary });
			for (const file of this.held.keys()) {
				if (this.held.size <= SUMMARIES_HELD) break;
				this.held.delete(file);
			}
			return summary;
		} finally {
			await handle.close();
		}
	}

	/** How many it keeps; for tests. */
	get size(): number {
		return this.held.size;
	}
}

interface Use {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	/** Whether any bucket was given at all. */
	known: boolean;
}

/** Reads a session file once, start to end, for who wrote it and what it used. */
async function summarize(handle: FileHandle, size: number): Promise<SessionSummary> {
	let name = "";
	let prompt = "";
	let model = "";
	let turns = 0;
	let stop = "";
	let started: number | undefined;
	/** Each reply's own use as written, and the whole use once a child's was added to it, by entry id. */
	const replies: Use[] = [];
	const byId = new Map<string, number>();
	const aggregates = new Map<number, Use>();
	const childUse: Array<{ id: string; use: Use }> = [];
	const notices = new Map<string, string>();
	await readSessionRecords(handle, 0, size, (line, bytes) => {
		if (bytes > SESSION_LARGE_RECORD_BYTES) {
			// Too big to read: a reply still counts as a turn, with no use known.
			const sniffed = sniffRecord(line);
			if (sniffed.type === "message" && sniffed.role === "assistant") {
				turns++;
				stop = "";
			}
			return true;
		}
		const entry = parse(line);
		if (!entry) return true;
		switch (entry.type) {
			case "session": {
				const at = Date.parse(text(entry.timestamp));
				if (Number.isFinite(at)) started = at;
				break;
			}
			case "session_info":
				name = text(entry.name).trim();
				break;
			case "model_change": {
				const id = text(entry.modelId);
				if (id) model = joinModel(text(entry.provider), id);
				break;
			}
			case "message": {
				const message = isObject(entry.message) ? entry.message : {};
				if (message.role === "assistant") {
					turns++;
					stop = text(message.stopReason);
					if (text(message.model)) model = joinModel(text(message.provider), text(message.model));
					const use = useOf(message.usage);
					if (typeof entry.id === "string") byId.set(entry.id, replies.length);
					replies.push(use);
				} else if (message.role === "user" && !prompt) {
					prompt = contentText(message.content).text;
				} else if (message.role === "custom") {
					prompt ||= customPrompt(message);
					noticeOf(message, notices);
				}
				break;
			}
			case "custom_message":
				prompt ||= customPrompt(entry);
				noticeOf(entry, notices);
				break;
			case "child_usage_attributed": {
				const target = text(entry.targetId);
				const reply = byId.get(target);
				if (reply !== undefined) aggregates.set(reply, useOf(entry.aggregateUsage));
				childUse.push({ id: target, use: useOf(entry.childUsage) });
				break;
			}
		}
		return true;
	});
	// A reply a child's use was added to counts as the harness counts it, whole; then each child's use comes off.
	const total = emptyUse();
	for (const [index, use] of replies.entries()) add(total, aggregates.get(index) ?? use, 1);
	for (const { id, use } of childUse) {
		if (byId.has(id)) add(total, use, -1);
	}
	return {
		name: name || firstLine(prompt.replace(TASK_FROM_PARENT, ""), 80),
		...(model ? { model } : {}),
		turns,
		...(total.known
			? {
					tokens: {
						input: whole(total.input),
						output: whole(total.output),
						cacheRead: whole(total.cacheRead),
						cacheWrite: whole(total.cacheWrite),
					},
					costUsd: Math.max(0, total.cost),
				}
			: {}),
		outcome: outcomeOf(turns, stop),
		...(started === undefined ? {} : { started }),
		notices,
	};
}

function outcomeOf(turns: number, stop: string): Outcome {
	if (turns === 0) return "none";
	if (stop === "error") return "failed";
	if (stop === "aborted") return "cancelled";
	return stop === "toolUse" ? "unfinished" : "done";
}

/** A subagent's task, from the message its parent started it with (`agent_message`, `[task from parent]`). */
function customPrompt(message: Record<string, unknown>): string {
	if (message.customType !== "agent_message") return "";
	const details = isObject(message.details) ? message.details : {};
	return text(details.message) || contentText(message.content).text;
}

/** What a parent's session says about how one of its subagents ended, by the subagent's folder. */
function noticeOf(message: Record<string, unknown>, notices: Map<string, string>): void {
	const details = isObject(message.details) ? message.details : {};
	const child = text(details.childId);
	if (!SUBAGENT_ID.test(child)) return;
	if (message.customType === "rlm_child_failure") {
		notices.set(child, `failed: ${firstLine(text(details.error), 120) || "no reason given"}`);
	} else if (message.customType === "rlm_child_terminal_notice") {
		notices.set(
			child,
			details.kind === "cancelled"
				? `was cancelled${text(details.reason) ? `: ${firstLine(text(details.reason), 120)}` : ""}`
				: "ended without replying",
		);
	}
}

function useOf(value: unknown): Use {
	const usage = isObject(value) ? value : {};
	const cost = isObject(usage.cost) ? number(usage.cost.total) : undefined;
	const buckets = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].map(number);
	return {
		input: buckets[0] ?? 0,
		output: buckets[1] ?? 0,
		cacheRead: buckets[2] ?? 0,
		cacheWrite: buckets[3] ?? 0,
		cost: cost ?? 0,
		known: buckets.some((bucket) => bucket !== undefined) || cost !== undefined,
	};
}

function emptyUse(): Use {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, known: false };
}

function add(total: Use, use: Use, sign: 1 | -1): void {
	total.input += sign * use.input;
	total.output += sign * use.output;
	total.cacheRead += sign * use.cacheRead;
	total.cacheWrite += sign * use.cacheWrite;
	total.cost += sign * use.cost;
	if (sign === 1) total.known ||= use.known;
}

/** A count that came out of sums and differences: whole, and never below nothing. */
function whole(value: number): number {
	return Math.max(0, Math.round(value));
}

function parse(line: Buffer): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(line.toString("utf8"));
		return isObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function joinModel(provider: string, model: string): string {
	return provider ? `${provider}/${model}` : model;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function number(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
