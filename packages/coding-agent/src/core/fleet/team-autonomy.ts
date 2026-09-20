/**
 * THE ONE EXTENSION THAT REWRITES A VALUE INSTEAD OF REMOVING A KEY (D-64, C13).
 *
 * TEAM-04 gave `queues[].effective.autonomyFrom` a fourth value, `"team"`, for a
 * repository whose autonomy level the team's published policy lowered. That is
 * not a new field: it is a new member of an existing enum, and the difference
 * matters more than it looks.
 *
 * ── WHY PRO-05'S MECHANISM DOES NOT COVER IT BY ITSELF ──
 *
 * The site's schema is closed, so a value it does not know refuses the WHOLE
 * snapshot — the same 400 an unknown field gets. But an invalid enum is not an
 * `unrecognized_keys` issue, so `unrecognizedFields` names nothing, the refusal
 * carries no path, and `refusedExtensions(undefined)` falls back to leaving out
 * every extension. That retry would still carry `autonomyFrom: "team"`, be
 * refused again, and the machine would stop syncing until the site deployed —
 * not for an hour, but for as long as the two versions disagreed. Deploy order
 * would be the only thing standing between a team lowering its autonomy level
 * and a fleet going dark.
 *
 * ── SO IT IS AN EXTENSION LIKE ANY OTHER, WITH ONE DIFFERENCE ──
 *
 * `strip` cannot delete `autonomyFrom`: it is required, and a snapshot without
 * it is refused by every site, old or new. So it writes the value a site from
 * before this slice accepts.
 *
 * `"org"` IS THE HONEST SUBSTITUTE, and it is not a rounding. From the
 * machine's point of view a team ceiling IS an organization-level restriction:
 * it applies to every repository on the machine, it is not the repository's own
 * and it is not the default, and `core/queue/policy.ts` applies it in the same
 * position — above the repository, in the layer `policies.json` used to hold
 * alone (D-56: "the organization's, kept on this machine, until a hosted
 * control plane holds it"). The number beside it is unchanged: `autonomy` is
 * the level actually in force either way, so an older site is told the truth
 * about what the machine will do and only loses which of two layers above the
 * repository asked for it.
 *
 * ── AND IT COMES BACK ──
 *
 * Extensions left out stay out for an hour and are then offered again
 * (`EXTENSION_RETRY_MS`), so the real value returns within the hour of the site
 * deploying, and costs one extra request an hour until it does.
 */

import type { SnapshotExtension } from "./extensions.js";
import type { FleetSnapshot } from "./snapshot.js";

/** What a site from before TEAM-04 reads instead. See the header for why this one. */
const BEFORE_TEAM_04: FleetSnapshot["queues"][number]["effective"]["autonomyFrom"] = "org";

export const TEAM_AUTONOMY_EXTENSION: SnapshotExtension = {
	name: "team-autonomy",
	/* The path the site WOULD name if it ever named this one. It does not today
	   — an invalid enum produces no `unrecognized_keys` issue — so in practice
	   this extension is reached through the "named nothing, leave out every
	   one" path. It is written down anyway so that a site which learns to name
	   invalid values drops only this and keeps every other extension. */
	fields: ["queues[].effective.autonomyFrom"],
	strip(snapshot: FleetSnapshot): void {
		for (const queue of snapshot.queues) {
			if (queue.effective.autonomyFrom === "team") {
				queue.effective.autonomyFrom = BEFORE_TEAM_04;
			}
		}
	},
};
