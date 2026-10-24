/**
 * FIELDS THE SITE MAY NOT KNOW YET (PRO-05).
 *
 * relayevals.com's snapshot schema is closed (`apps/web/lib/fleet/payload.ts`): a field it does not know makes it
 * refuse the whole snapshot with a 400, so nothing a machine was never meant to send can slip through. The cost is that
 * a relay newer than the site, sending a field the site has not deployed yet, would be refused on every sync and go
 * dark until the site caught up.
 *
 * So every field added to the snapshot after `relay.fleet.snapshot/1` first shipped is an extension, which the machine
 * can leave out:
 * - when the site refuses a snapshot, it is sent again at once without the extensions the refusal names. A site that
 *   names what it did not know (`unrecognized` in its answer, from PRO-05 on) loses only those; one that names nothing,
 *   as a site from before PRO-05 answers, gets none of them. What is left is what every site takes.
 * - the extensions left out stay out for an hour, so a site that is behind costs one extra request an hour rather
 *   than one a sync, then they are offered again. The day the site deploys them, they arrive within the hour.
 *
 * The schema id stays `relay.fleet.snapshot/1`: every extension is optional on the site, so an older relay's snapshot
 * is still a whole snapshot there.
 *
 * A new field joins by adding its extension to `SNAPSHOT_EXTENSIONS`, naming each field as the site names a field it
 * does not know: a dotted path, with `[]` for "each item of this list" (`queues[].runs[].usage`).
 *
 * A NEW VALUE OF AN EXISTING ENUM IS AN EXTENSION TOO, and the more dangerous kind. The site refuses it with the same
 * 400, but an invalid enum is not an `unrecognized_keys` issue, so the refusal names no path at all and the retry falls
 * to "leave out every extension" — which, for a field that cannot simply be removed, would still carry the value and be
 * refused again, every sync, for as long as the two versions disagreed. So such an extension's `strip` REWRITES the
 * value to the one every site takes rather than deleting the key (`team-autonomy.ts`).
 */

import { CONNECTIONS_EXTENSION } from "../connections/snapshot.js";
import { GITHUB_EXTENSION } from "../meta/github/snapshot.js";
import { ROUTER_EXTENSION } from "./router.js";
import { SANDBOX_EXTENSION } from "./sandbox.js";
import { SCHEDULES_EXTENSION } from "./schedules.js";
import { SESSIONS_EXTENSION } from "./sessions.js";
import type { FleetSnapshot } from "./snapshot.js";
import { TEAM_AUTONOMY_EXTENSION } from "./team-autonomy.js";
import { USAGE_EXTENSION } from "./usage.js";

export interface SnapshotExtension {
	/** What the log calls it. */
	name: string;
	/** The fields it adds, as paths the site names them by. A field inside one of these is the extension's too. */
	fields: readonly string[];
	/** Takes its fields out of a snapshot, in place. */
	strip(snapshot: FleetSnapshot): void;
}

export const SNAPSHOT_EXTENSIONS: readonly SnapshotExtension[] = [
	USAGE_EXTENSION,
	SANDBOX_EXTENSION,
	SCHEDULES_EXTENSION,
	ROUTER_EXTENSION,
	TEAM_AUTONOMY_EXTENSION,
	SESSIONS_EXTENSION,
	CONNECTIONS_EXTENSION,
	GITHUB_EXTENSION,
];

/** How long extensions a site refused stay out before they are offered again. */
export const EXTENSION_RETRY_MS = 60 * 60 * 1000;

/** At most this many paths are read from a refusal, each at most this long. */
const MAX_REFUSED = 50;
const MAX_PATH = 200;

/**
 * The fields a refusal named as unknown: the site's `unrecognized`, or undefined when it named none (a site from
 * before PRO-05 answers `{ error: "invalid_request" }` and nothing more).
 */
export function refusedFields(reply: unknown): string[] | undefined {
	if (!reply || typeof reply !== "object") return undefined;
	const listed = (reply as { unrecognized?: unknown }).unrecognized;
	if (!Array.isArray(listed)) return undefined;
	const fields = listed
		.filter((value): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_PATH)
		.slice(0, MAX_REFUSED);
	return fields.length > 0 ? fields : undefined;
}

/**
 * The extensions to leave out after a refusal: each owning a field the site named, or every one when it named none.
 * A refusal that names only fields no extension owns leaves none out: that snapshot is wrong in a way leaving
 * extensions out cannot mend, and the sync reports it as before.
 */
export function refusedExtensions(fields: readonly string[] | undefined): string[] {
	if (fields === undefined) return SNAPSHOT_EXTENSIONS.map((extension) => extension.name);
	return SNAPSHOT_EXTENSIONS.filter((extension) =>
		fields.some((field) => extension.fields.some((own) => field === own || field.startsWith(`${own}.`))),
	).map((extension) => extension.name);
}

/** A copy of `snapshot` without the named extensions' fields. The snapshot handed in is not changed. */
export function withoutExtensions(snapshot: FleetSnapshot, names: readonly string[]): FleetSnapshot {
	const copy = structuredClone(snapshot);
	for (const extension of SNAPSHOT_EXTENSIONS) {
		if (names.includes(extension.name)) extension.strip(copy);
	}
	return copy;
}
