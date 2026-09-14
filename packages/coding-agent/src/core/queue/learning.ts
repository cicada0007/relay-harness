/**
 * What refine wrote during a run, read from a task's session for the run report's Learning section (D-44). Each entry
 * carries its expected outcome: sessions record no observed one.
 */

import { readFileSync } from "node:fs";
import type { LearningEntry } from "@relay/supervisor";
import { REFINEMENT_CUSTOM_TYPE } from "../refinement/refinement.js";

/** Refinements the session recorded at or after `since`, with the edits they applied. */
export function readTaskLearning(sessionFile: string | undefined, since: number): LearningEntry[] {
	if (!sessionFile) {
		return [];
	}
	let text: string;
	try {
		text = readFileSync(sessionFile, "utf8");
	} catch {
		return [];
	}
	const entries: LearningEntry[] = [];
	for (const line of text.split("\n")) {
		if (!line.includes(REFINEMENT_CUSTOM_TYPE)) {
			continue;
		}
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== REFINEMENT_CUSTOM_TYPE) {
			continue;
		}
		const data = entry.data;
		const at = Date.parse(typeof entry.timestamp === "string" ? entry.timestamp : "");
		if (!isRecord(data) || !Number.isFinite(at) || at < since) {
			continue;
		}
		const edits = Array.isArray(data.appliedEdits) ? data.appliedEdits : [];
		entries.push({
			at,
			summary: typeof data.summary === "string" ? data.summary : "",
			expected: typeof data.expectedOutcome === "string" ? data.expectedOutcome : "",
			edits: edits.flatMap((edit: unknown) =>
				isRecord(edit) && edit.applied === true
					? [{ action: stringOf(edit.action), kind: stringOf(edit.kind), title: titleOf(edit) }]
					: [],
			),
		});
	}
	return entries;
}

function titleOf(edit: Record<string, unknown>): string {
	if (typeof edit.title === "string") {
		return edit.title;
	}
	return isRecord(edit.after) ? stringOf(edit.after.title) : "";
}

function stringOf(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
