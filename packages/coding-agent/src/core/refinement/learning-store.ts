/**
 * What refine has learned on this machine, for a person to read and manage (D-56): the global harness state's entries,
 * the refinements that wrote them, snapshots to go back to, and removing one entry by hand.
 *
 * Only the global state is managed here. A session's local state lives and ends with that session.
 *
 * With the learning gate on (D-90) an entry is in use only while the gate or a person accepted it, and a person's
 * Forget and Restore here are decisions the gate records: what was forgotten is no longer a live lesson, and what a
 * restore puts back is the person's.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { APP_NAME, getAgentDir } from "../../config.js";
import { nudgeRemoteSync } from "../fleet/nudge.js";
import { lessonHash, lessonKey } from "../learning/hash.js";
import {
	type ActiveLesson,
	acceptedHashes,
	acceptStateAsYours,
	activeLessons,
	forgetKey,
	gateStarted,
} from "../learning/proposals.js";
import { learningGateOnIn } from "../learning/session.js";
import {
	getGlobalHarnessStateDir,
	getHarnessStatePath,
	type HarnessState,
	loadGlobalRefinementHistory,
	loadHarnessState,
	type RefinementKind,
	saveHarnessState,
} from "./refinement.js";

const SNAPSHOTS_DIR = "snapshots";
const SNAPSHOT_ID = /^[A-Za-z0-9-]+$/u;
const KINDS: readonly RefinementKind[] = ["prompt", "memory", "skill", "subagent"];

export interface LearningEntryView {
	kind: "prompt" | "memory" | "skill" | "subagent";
	id: string;
	title: string;
	content: string;
	scope?: string;
	source?: string;
	createdAt?: string;
	updatedAt?: string;
	version?: number;
	/** With the learning gate on: whether sessions use it, because the gate or a person accepted it as it is (D-90). */
	inUse?: boolean;
}

export interface LearningSnapshot {
	id: string;
	label?: string;
	createdAt: number;
	/** Entries the snapshot holds. */
	entries: number;
}

/** Every entry in the global harness state, most recently updated first. */
export async function listLearning(agentDir?: string): Promise<{ statePath: string; entries: LearningEntryView[] }> {
	const dir = stateDir(agentDir);
	const state = loadHarnessState(dir, "global");
	const gate = learningGateOnIn(agentDir ?? getAgentDir());
	const accepted = gate ? (gateStarted(dir) ? acceptedHashes(dir) : "all") : undefined;
	const entries = KINDS.flatMap((kind) =>
		Object.entries(state.entries[kind]).map(([id, entry]): LearningEntryView => {
			const view: LearningEntryView = {
				kind,
				id,
				title: stringOr(entry.title, id),
				content: stringOr(entry.content, ""),
			};
			const scope = optionalString(entry.scope);
			const source = optionalString(entry.source);
			const createdAt = optionalString(entry.created_at);
			const updatedAt = optionalString(entry.updated_at);
			return {
				...view,
				...(scope ? { scope } : {}),
				...(source ? { source } : {}),
				...(createdAt ? { createdAt } : {}),
				...(updatedAt ? { updatedAt } : {}),
				...(typeof entry.version === "number" && Number.isFinite(entry.version) ? { version: entry.version } : {}),
				...(accepted === "all"
					? { inUse: true }
					: accepted
						? { inUse: accepted.get(lessonKey(kind, id)) === lessonHash({ ...entry, kind, id }) }
						: {}),
			};
		}),
	);
	entries.sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""));
	return { statePath: getHarnessStatePath(dir), entries };
}

/** The refinements recorded in `refinements.jsonl`, newest first. */
export async function learningHistory(
	agentDir?: string,
	limit?: number,
): Promise<
	Array<{
		id: string;
		summary?: string;
		rationale?: string;
		expectedOutcome?: string;
		edits: number;
		rollbackOf?: string;
		scope?: string;
	}>
> {
	const history = loadGlobalRefinementHistory(stateDir(agentDir)).reverse();
	return history.slice(0, limit === undefined ? undefined : Math.max(0, limit)).map((result) => {
		const summary = optionalString(result.summary);
		const rationale = optionalString(result.rationale);
		const expectedOutcome = optionalString(result.expectedOutcome);
		const rollbackOf = optionalString(result.rollbackOf);
		const scope = optionalString(result.scope);
		return {
			id: result.id,
			...(summary ? { summary } : {}),
			...(rationale ? { rationale } : {}),
			...(expectedOutcome ? { expectedOutcome } : {}),
			edits: Array.isArray(result.appliedEdits) ? result.appliedEdits.filter((edit) => edit.applied).length : 0,
			...(rollbackOf ? { rollbackOf } : {}),
			...(scope ? { scope } : {}),
		};
	});
}

/** Copies the global harness state to `harness/snapshots/<id>.json`, with its label and entry count beside it. */
export async function snapshotLearning(agentDir?: string, label?: string, now = Date.now()): Promise<LearningSnapshot> {
	const dir = stateDir(agentDir);
	const state = loadHarnessState(dir, "global");
	const text = await readFile(getHarnessStatePath(dir), "utf8").catch(() => `${JSON.stringify(state, null, 2)}\n`);
	const name = label?.trim();
	const snapshot: LearningSnapshot = {
		id: newSnapshotId(now),
		...(name ? { label: name } : {}),
		createdAt: now,
		entries: countEntries(state),
	};
	const snapshots = join(dir, SNAPSHOTS_DIR);
	await mkdir(snapshots, { recursive: true });
	await writeAtomically(join(snapshots, `${snapshot.id}.json`), text);
	await writeAtomically(join(snapshots, `${snapshot.id}.meta.json`), `${JSON.stringify(snapshot, null, 2)}\n`);
	return snapshot;
}

/** Every snapshot, newest first. */
export async function listLearningSnapshots(agentDir?: string): Promise<LearningSnapshot[]> {
	const snapshots = join(stateDir(agentDir), SNAPSHOTS_DIR);
	const names = await readdir(snapshots).catch(() => []);
	const found: LearningSnapshot[] = [];
	for (const name of names) {
		const id = name.match(/^(.+)\.meta\.json$/u)?.[1];
		if (!id || !SNAPSHOT_ID.test(id)) {
			continue;
		}
		const meta = await readSnapshotMeta(snapshots, id);
		if (meta) {
			found.push(meta);
		}
	}
	return found.sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id));
}

/**
 * Puts a snapshot back as the global harness state. The state it replaces is snapshotted first, labelled "before
 * restoring <id>", so a restore can itself be undone.
 */
export async function restoreLearningSnapshot(
	id: string,
	agentDir?: string,
	now = Date.now(),
): Promise<{ restored: LearningSnapshot; backup: LearningSnapshot }> {
	checkSnapshotId(id);
	const dir = stateDir(agentDir);
	const snapshots = join(dir, SNAPSHOTS_DIR);
	const restored = await readSnapshotMeta(snapshots, id);
	const text = await readFile(join(snapshots, `${id}.json`), "utf8").catch(() => undefined);
	if (!restored || text === undefined) {
		throw new Error(`There is no learning snapshot ${id}. List them with \`${APP_NAME} learning snapshots\`.`);
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		value = undefined;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`Learning snapshot ${id} is not a harness state, so it was not restored.`);
	}
	const backup = await snapshotLearning(agentDir, `before restoring ${id}`, now);
	await mkdir(dir, { recursive: true });
	await writeAtomically(getHarnessStatePath(dir), text);
	if (learningGateOnIn(agentDir ?? getAgentDir())) {
		// D-90: a person chose this whole state, so every lesson in it is theirs and in use.
		acceptStateAsYours(dir, now);
	}
	return { restored, backup };
}

/** Removes one entry from the global harness state. Throws when there is no such entry. */
export async function forgetLearningEntry(
	kind: LearningEntryView["kind"],
	id: string,
	agentDir?: string,
): Promise<void> {
	if (!KINDS.includes(kind)) {
		throw new Error(`A learning entry's kind is one of ${KINDS.join(", ")}.`);
	}
	const dir = stateDir(agentDir);
	const state: HarnessState = loadHarnessState(dir, "global");
	if (!Object.hasOwn(state.entries[kind], id)) {
		throw new Error(
			`There is no ${kind} entry ${id} in ${getHarnessStatePath(dir)}. List them with \`${APP_NAME} learning list\`.`,
		);
	}
	delete state.entries[kind][id];
	saveHarnessState(dir, state);
	if (learningGateOnIn(agentDir ?? getAgentDir())) {
		forgetKey(dir, lessonKey(kind, id));
	}
	// What refine wrote is one of the numbers the fleet snapshot carries, so forgetting one is a change worth
	// syncing sooner (PRO-06). The nudge writes nothing when no sync agent is running on this machine.
	nudgeRemoteSync("refine", agentDir ?? getAgentDir());
}

/**
 * The lessons a session started now would use, with each one's content hash and a hash over the whole set (D-90).
 * Ids are the store's own (`memory:build_command`) and stay the same when a lesson is edited; its hash changes. With
 * the learning gate off that is every entry in the store, which is what every session uses then.
 */
export async function listActiveLessons(
	agentDir?: string,
): Promise<{ lessons: ActiveLesson[]; hash: string; gate: boolean }> {
	const gate = learningGateOnIn(agentDir ?? getAgentDir());
	return { ...activeLessons(stateDir(agentDir), gate), gate };
}

function stateDir(agentDir: string | undefined): string {
	return getGlobalHarnessStateDir(agentDir ?? getAgentDir());
}

function countEntries(state: HarnessState): number {
	return KINDS.reduce((total, kind) => total + Object.keys(state.entries[kind]).length, 0);
}

/** `20260917T031500Z-3f9a1c`: sorts by when it was taken. */
function newSnapshotId(now: number): string {
	const stamp = new Date(now)
		.toISOString()
		.replace(/[-:]/gu, "")
		.replace(/\.\d+Z$/u, "Z");
	return `${stamp}-${randomBytes(3).toString("hex")}`;
}

function checkSnapshotId(id: string): void {
	if (!SNAPSHOT_ID.test(id)) {
		throw new Error(`Not a learning snapshot id: ${id}`);
	}
}

async function readSnapshotMeta(snapshots: string, id: string): Promise<LearningSnapshot | undefined> {
	try {
		const value: unknown = JSON.parse(await readFile(join(snapshots, `${id}.meta.json`), "utf8"));
		if (typeof value !== "object" || value === null) {
			return undefined;
		}
		const meta = value as Record<string, unknown>;
		const label = optionalString(meta.label);
		return {
			id,
			...(label ? { label } : {}),
			createdAt: typeof meta.createdAt === "number" ? meta.createdAt : 0,
			entries: typeof meta.entries === "number" ? meta.entries : 0,
		};
	} catch {
		return undefined;
	}
}

async function writeAtomically(path: string, text: string): Promise<void> {
	const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, text, { mode: 0o600 });
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

function stringOr(value: unknown, fallback: string): string {
	return typeof value === "string" ? value : fallback;
}
