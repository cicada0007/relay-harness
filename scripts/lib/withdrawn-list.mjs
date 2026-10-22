/**
 * The switch-off list (D-80), as publish-release-local.mjs --withdraw edits it: `withdrawn.json` beside the release
 * files, signed for `withdrawn@relayevals.com` with the release keys. Relay checks it hourly once the check is
 * switched on (packages/coding-agent/src/utils/withdrawn-versions.ts, whose rules these match). No I/O here.
 */

export const WITHDRAWN_FILE = "withdrawn.json";
const SAFE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u;
const MAX_REASON = 400;

export function emptyWithdrawnList() {
	return { version: 1, issuedAt: new Date(0).toISOString(), withdrawn: [] };
}

const bare = (version) => String(version ?? "").replace(/^v/u, "");

/** The list, checked as Relay checks it. Throws on anything else. */
export function validateWithdrawnList(list) {
	if (!list || typeof list !== "object" || Array.isArray(list)) throw new Error("withdrawn.json does not hold a list");
	if (list.version !== 1) throw new Error("withdrawn.json is not version 1");
	if (typeof list.issuedAt !== "string" || Number.isNaN(Date.parse(list.issuedAt))) {
		throw new Error("withdrawn.json has no issuedAt time");
	}
	if (!Array.isArray(list.withdrawn)) throw new Error("withdrawn.json has no withdrawn list");
	for (const entry of list.withdrawn) checkEntry(entry);
	return list;
}

function checkEntry(entry) {
	if (!SAFE_VERSION.test(bare(entry?.version))) throw new Error(`"${entry?.version}" is not a Relay version`);
	const reason = typeof entry.reason === "string" ? entry.reason.trim() : "";
	if (reason === "") throw new Error(`v${bare(entry.version)} needs a reason, in plain words`);
	if (reason.length > MAX_REASON) throw new Error(`the reason for v${bare(entry.version)} is over ${MAX_REASON} characters`);
	if (entry.updateTo !== undefined && !SAFE_VERSION.test(bare(entry.updateTo))) {
		throw new Error(`"${entry.updateTo}" is not a Relay version to update to`);
	}
	if (entry.updateTo !== undefined && bare(entry.updateTo) === bare(entry.version)) {
		throw new Error("a withdrawn version cannot be the one to update to");
	}
}

/**
 * The list with one change: `withdraw` adds or replaces a version's entry, `restore` takes one off. issuedAt moves
 * forward, always: Relay does not believe a list older than the one it has.
 */
export function applyWithdrawal(list, { withdraw, reason, updateTo, restore, now }) {
	const current = validateWithdrawnList(list);
	let withdrawn = current.withdrawn.map((entry) => ({ ...entry }));
	if (withdraw !== undefined) {
		const entry = {
			version: bare(withdraw),
			reason: String(reason ?? "").trim(),
			...(updateTo ? { updateTo: bare(updateTo) } : {}),
		};
		checkEntry(entry);
		withdrawn = [...withdrawn.filter((existing) => bare(existing.version) !== entry.version), entry];
	}
	if (restore !== undefined) {
		const before = withdrawn.length;
		withdrawn = withdrawn.filter((existing) => bare(existing.version) !== bare(restore));
		if (withdrawn.length === before) throw new Error(`v${bare(restore)} is not on the list`);
	}
	withdrawn.sort((a, b) => a.version.localeCompare(b.version, "en", { numeric: true }));
	const issuedAt = new Date(Math.max(now, Date.parse(current.issuedAt) + 1)).toISOString();
	return { version: 1, issuedAt, withdrawn };
}

/** The bytes that are signed and uploaded. */
export function renderWithdrawnList(list) {
	return `${JSON.stringify(list, null, 2)}\n`;
}
