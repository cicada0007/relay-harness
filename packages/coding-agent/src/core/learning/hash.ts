/**
 * A lesson's content hash (D-90): what the gate accepted, so an entry that changes without passing the gate again is no
 * longer the lesson it passed. The kernel computes the same hash (relay-runtime/src/rlm/harness.py), so both serialise
 * the same fields the same way: keys sorted, no spaces, non-ASCII kept as it is.
 */

import { createHash } from "node:crypto";
import type { HarnessEntry, RefinementKind } from "../refinement/refinement.js";

/** JSON with sorted keys and no whitespace, matching Python's `json.dumps(sort_keys=True, separators=(",", ":"))`. */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value ?? null);
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	}
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record)
		.filter((key) => record[key] !== undefined)
		.sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/** The parts of an entry that say what it tells a session. Its timestamps, version and metadata are not among them. */
export type LessonContent = Pick<HarnessEntry, "id" | "title" | "content"> & {
	kind: RefinementKind;
	path?: string;
	reference?: Record<string, unknown>;
	arguments?: Record<string, unknown>;
};

export function lessonHash(entry: LessonContent): string {
	const text = canonicalJson({
		kind: entry.kind,
		id: entry.id,
		title: entry.title,
		content: entry.content,
		path: entry.path ?? "general",
		reference: entry.reference ?? {},
		arguments: entry.arguments ?? {},
	});
	return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/** `memory:build_command`: a lesson's id, stable across edits, as the store and the review screen name it. */
export function lessonKey(kind: RefinementKind, id: string): string {
	return `${kind}:${id}`;
}
