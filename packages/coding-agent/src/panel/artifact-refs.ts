/**
 * Which timeline lines name a file a check kept (DASH-12, DASHBOARD §4 "tool outputs by digest expandable inline"): a
 * gate's JUnit file (`check.tests`, D-45) and a browser result (`check.artifact`: a trace, a screenshot, a video or the
 * console, D-51), each kept in the run's folder by its SHA-256. On the run page they are the run's own records; on a
 * Session view they are the same records the supervisor wrote into the session (`relay.queue`).
 *
 * Plain functions with no Node or DOM, as `timeline.ts`: the page asks here which lines get an expand control, and the
 * server asks here which records name a digest, so both hold to one rule.
 */

import type { PanelEvent } from "./api-types.js";
import { isSessionRecord, queueEventOf } from "./session-timeline.js";

/** A SHA-256 in hex, as the supervisor names what it keeps (`storeCheckFiles`). */
export const ARTIFACT_DIGEST = /^[0-9a-f]{64}$/u;
/** What of a text the viewer and the file's answer hold: as much as Show more reads of a session's text. */
export const ARTIFACT_TEXT_BYTES = 256 * 1024;

/** A file a line names, and what its expand control says. */
export interface ArtifactRef {
	digest: string;
	kind: string;
	/** The expand control's words. */
	label: string;
	/** The record's path of the copy, relative to the run's folder. The page never uses it. */
	artifact?: string;
}

const KIND_WORDS: ReadonlyMap<string, string> = new Map([
	["junit", "test results"],
	["trace", "trace"],
	["screenshot", "screenshot"],
	["video", "video"],
	["console", "console output"],
]);

/** The file a record names by digest, when it names one; a session line's is the queue record it carries. */
export function artifactRefOf(event: PanelEvent): ArtifactRef | undefined {
	const record = isSessionRecord(event) ? queueEventOf(event) : event;
	if (!record) return undefined;
	const digest = typeof record.digest === "string" ? record.digest : "";
	if (!ARTIFACT_DIGEST.test(digest)) return undefined;
	const artifact = typeof record.artifact === "string" && record.artifact ? { artifact: record.artifact } : {};
	if (record.type === "check.tests") return { digest, kind: "junit", label: "Show the test results", ...artifact };
	if (record.type !== "check.artifact") return undefined;
	const kind = typeof record.kind === "string" && KIND_WORDS.has(record.kind) ? record.kind : "file";
	return { digest, kind, label: `Show the ${KIND_WORDS.get(kind) ?? "file"}`, ...artifact };
}
