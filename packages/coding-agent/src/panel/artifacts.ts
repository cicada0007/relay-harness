/**
 * A file a check kept, by its digest (DASH-12, DASHBOARD §10 `GET /api/runs/{id}/artifacts/{digest}`): a gate's JUnit
 * file (D-45) or a browser result (D-51), which the supervisor copies into the run's folder as
 * `artifacts/<sha256><extension>` and names in the run's log (`check.tests`, `check.artifact`).
 *
 * WHICH FILE. Only one the run's own log names with that digest, at the path its record gives, and only when:
 * - the digest is 64 lower-case hex digits, the SHA-256 the supervisor names what it keeps by;
 * - the record's path is `artifacts/<that digest><extension>`: relative, no `..`, never absolute;
 * - the file is a plain file, not a link, whose real path is inside the run's own folder, opened without following a
 *   link, and the handle is the file checked (DASH-11's containment, `inside` and `openContained`);
 * - it is no bigger than a check may keep one file (50 MB, `MAX_CHECK_FILE_BYTES`);
 * - its bytes still hash to the digest. A file changed since the check kept it is refused, not shown.
 *
 * WHAT IS SENT. Never HTML or SVG to be drawn, which would run in the panel's own origin:
 * - the viewer's JSON (`…/view`): the text, cut at 256 KB, with the file's size and lines, and a JUnit file's tests as
 *   the supervisor's own `parseJUnit` reads them;
 * - the file (`…/<digest>`): a text as text/plain, cut at the same size and saying so in `x-relay-truncated`; anything
 *   that is not text only as a download;
 * - `?download=1`: the whole file, always as a download.
 * Every answer keeps the server's `nosniff` and adds a sandbox policy of its own, so a browser that guessed at the type
 * still would not run it. The session format keeps no tool output by digest (a long shell output goes to a temporary
 * file, not the session's folder), so there is nothing of a session's to serve here: Show more reads a session's own
 * records. Nothing here leaves the machine (D-57).
 */

import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { MAX_CHECK_FILE_BYTES, parseJUnit, totalsOf } from "@relay/supervisor";
import type { PanelArtifactTest, PanelArtifactView, PanelEvent } from "./api-types.js";
import { ARTIFACT_DIGEST, ARTIFACT_TEXT_BYTES, type ArtifactRef, artifactRefOf } from "./artifact-refs.js";
import { bytes } from "./format.js";
import { HttpError } from "./http.js";
import { inside, openContained } from "./session-log.js";
import { readAt } from "./sessions-view.js";

/** The tests of a JUnit file the viewer lists, at most. */
export const ARTIFACT_TESTS = 1_000;
/** Kinds that are never text: a trace is a zip, a screenshot an image, a video a video. */
const BINARY_KINDS: ReadonlySet<string> = new Set(["trace", "screenshot", "video"]);
/** How much of the start a NUL is looked for in, to call a file binary. */
const SNIFF_BYTES = 8 * 1024;
/** The copy's path in a record: the supervisor's own form, and nothing else. */
const RECORD_PATH = /^artifacts\/([0-9a-f]{64})(\.[A-Za-z0-9]{1,16})?$/u;
const NEWLINE = 0x0a;
/** No script, no style, no frame, no request: a unique origin with nothing it may do. */
const SANDBOX = "default-src 'none'; sandbox";

/** An answer the server sends as it is rather than as JSON: a file's bytes with headers of its own. */
export class RawAnswer {
	constructor(
		readonly headers: Readonly<Record<string, string>>,
		readonly body: Buffer,
	) {}
}

/** A run's artifact, found, checked and read. */
export interface ArtifactFile {
	ref: ArtifactRef;
	record: PanelEvent;
	content: Buffer;
	/** Not text: sent only as a download. */
	binary: boolean;
	/** What a download is called; letters, digits, `-` and `.` only, so it is safe in a header. */
	name: string;
}

/** Reads the artifact the run's log names with `digest`, from the run's folder `runDir`, or says why it will not. */
export async function readArtifact(
	runDir: string,
	events: readonly PanelEvent[],
	digest: string,
): Promise<ArtifactFile> {
	if (!ARTIFACT_DIGEST.test(digest)) {
		throw new HttpError(400, "An artifact is named by its SHA-256: 64 hex digits, lower case.");
	}
	// The first record that names it: a later check that kept the same bytes names the same file.
	let found: { ref: ArtifactRef; record: PanelEvent } | undefined;
	for (const record of events) {
		const ref = artifactRefOf(record);
		if (ref?.digest === digest) {
			found = { ref, record };
			break;
		}
	}
	if (!found) throw new HttpError(404, "This run's log names no artifact with that digest.");
	const path = recordPath(found.ref.artifact, digest);
	const real = await containedArtifact(runDir, path);
	const handle = await openContained(real, "artifact");
	let content: Buffer;
	try {
		const { size } = await handle.stat();
		if (size > MAX_CHECK_FILE_BYTES) throw tooBig(size);
		content = await readAt(handle, 0, size);
	} finally {
		await handle.close();
	}
	if (createHash("sha256").update(content).digest("hex") !== digest) {
		throw new HttpError(
			409,
			"That artifact changed since the check kept it: its bytes no longer match its digest, so the panel does not show it.",
		);
	}
	const extension = RECORD_PATH.exec(path)?.[2]?.toLowerCase() ?? "";
	return {
		...found,
		content,
		binary: !isText(content, found.ref.kind),
		name: `${found.ref.kind}-${digest.slice(0, 12)}${extension}`,
	};
}

/**
 * The copy's path a record gives, when it is the supervisor's own form: `artifacts/<the digest><extension>`. A path
 * with `..`, an absolute one, and one naming another file are refused before anything is looked at.
 */
function recordPath(artifact: string | undefined, digest: string): string {
	const refused = (why: string) => new HttpError(403, `That artifact's record ${why}, so the panel does not open it.`);
	if (!artifact) throw refused("names no file");
	if (
		artifact.includes("\0") ||
		isAbsolute(artifact) ||
		/^(?:[\\/]|[A-Za-z]:)/u.test(artifact) ||
		artifact.split(/[\\/]/u).includes("..")
	) {
		throw refused("names a path outside the run's folder");
	}
	const match = RECORD_PATH.exec(artifact);
	if (!match || match[1] !== digest) throw refused("does not name that digest's file in the run's artifacts folder");
	return artifact;
}

/**
 * The real path of a record's file, when it is a plain file whose real path is inside the run's folder, and that
 * folder's inside its queue's (`runs/<id>`, never a link out of it).
 */
async function containedArtifact(runDir: string, path: string): Promise<string> {
	const root = await realpath(runDir).catch(() => undefined);
	if (!root) throw new HttpError(404, "This run's folder is no longer on this machine.");
	const queue = await realpath(dirname(dirname(runDir))).catch(() => undefined);
	if (!queue || !inside(queue, root)) {
		throw new HttpError(403, "This run's folder is outside its queue's, so the panel does not open its files.");
	}
	const file = join(root, path);
	const info = await lstat(file).catch(() => undefined);
	if (!info) throw new HttpError(404, "That artifact is no longer on this machine.");
	if (info.isSymbolicLink() || !info.isFile()) {
		throw new HttpError(403, "That artifact is a link or not a plain file, so the panel does not open it.");
	}
	const real = await realpath(file).catch(() => undefined);
	if (!real) throw new HttpError(404, "That artifact is no longer on this machine.");
	if (!inside(root, real)) {
		throw new HttpError(403, "That artifact is outside the run's folder, so the panel does not open it.");
	}
	if (info.size > MAX_CHECK_FILE_BYTES) throw tooBig(info.size);
	return real;
}

function tooBig(size: number): HttpError {
	return new HttpError(
		413,
		`That artifact is ${bytes(size)}, more than the ${bytes(MAX_CHECK_FILE_BYTES)} a check keeps of one file, so the panel does not open it. It is in the run's folder.`,
	);
}

/** Whether to show a file as text: not a kind that never is, no NUL near its start, and UTF-8 as far as it is shown. */
function isText(content: Buffer, kind: string): boolean {
	if (BINARY_KINDS.has(kind) || content.subarray(0, SNIFF_BYTES).includes(0)) return false;
	try {
		// Streamed, so a character cut at the end of what is shown is held back rather than refused.
		new TextDecoder("utf-8", { fatal: true }).decode(content.subarray(0, ARTIFACT_TEXT_BYTES), { stream: true });
		return true;
	} catch {
		return false;
	}
}

/** The start of a text, at most `ARTIFACT_TEXT_BYTES`, never ending in half a character. */
function textStart(content: Buffer): string {
	return new TextDecoder("utf-8").decode(content.subarray(0, ARTIFACT_TEXT_BYTES), { stream: true });
}

function lineCount(content: Buffer): number {
	let lines = 0;
	for (let at = content.indexOf(NEWLINE); at >= 0; at = content.indexOf(NEWLINE, at + 1)) lines++;
	return content.length > 0 && content[content.length - 1] !== NEWLINE ? lines + 1 : lines;
}

/** What the page's viewer shows of an artifact. */
export function artifactView(file: ArtifactFile): PanelArtifactView {
	const { ref, record, content, binary } = file;
	const command = typeof record.command === "string" && record.command ? { command: record.command } : {};
	const path = typeof record.path === "string" && record.path ? { path: record.path } : {};
	const attempt = typeof record.attempt === "number" && Number.isSafeInteger(record.attempt) ? record.attempt : 0;
	const view: PanelArtifactView = {
		digest: ref.digest,
		kind: ref.kind,
		name: file.name,
		...command,
		...path,
		...(attempt > 0 ? { attempt } : {}),
		bytes: content.length,
		binary,
		truncated: !binary && content.length > ARTIFACT_TEXT_BYTES,
	};
	if (binary) return view;
	view.text = textStart(content);
	view.lines = lineCount(content);
	if (ref.kind === "junit") {
		// The whole file, not the part shown: a long suite's last tests are listed too.
		const tests = parseJUnit(content.toString("utf8"));
		view.totals = totalsOf(tests);
		view.tests = tests.slice(0, ARTIFACT_TESTS).map(
			(test): PanelArtifactTest => ({
				suite: test.suite,
				name: test.name,
				status: test.status,
				durationMs: test.durationMs,
				...(test.message ? { message: test.message } : {}),
			}),
		);
	}
	return view;
}

/**
 * The file itself: a text as text/plain, cut at `ARTIFACT_TEXT_BYTES`; anything else, and any file asked for as a
 * download, as a download of the whole file.
 */
export function artifactAnswer(file: ArtifactFile, download: boolean): RawAnswer {
	const size = String(file.content.length);
	if (download || file.binary) {
		return new RawAnswer(
			{
				"content-type": "application/octet-stream",
				"content-disposition": `attachment; filename="${file.name}"`,
				"content-security-policy": SANDBOX,
				"x-relay-bytes": size,
			},
			file.content,
		);
	}
	return new RawAnswer(
		{
			"content-type": "text/plain; charset=utf-8",
			"content-security-policy": SANDBOX,
			"x-relay-bytes": size,
			"x-relay-truncated": String(file.content.length > ARTIFACT_TEXT_BYTES),
		},
		Buffer.from(textStart(file.content), "utf8"),
	);
}
