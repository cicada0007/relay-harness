/**
 * THE SWITCH-OFF LIST (D-80): the Relay versions the founders have withdrawn, each with the reason in plain words and
 * the version to update to. It is `withdrawn.json` beside the release files on relayevals.com, signed by the release
 * keys for its own purpose (`withdrawn@relayevals.com`, so a release signature never passes for a list), and a
 * withdrawn version tells the person in one sentence and offers the update.
 *
 * - **Off until switched on.** `RELAY_WITHDRAWN_CHECK=1` turns it on, `=0` off; unset, the pinned trust's
 *   `checkWithdrawnByDefault` decides, which is false. With no release key pinned there is nothing to trust a list
 *   with, so it stays off whatever the switch says. Off fetches nothing and says nothing.
 * - **Hourly, with the model catalogue (D-65).** Asked at most once an hour across every relay process (the time of the
 *   attempt is written first), in the background, with a 5 s timeout, a 256 KB cap and `redirect: "error"`. Offline
 *   (RELAY_OFFLINE) and a source checkout ask nothing.
 * - **Only a signed list counts.** A list whose signature is missing or does not verify is ignored with a warning, and
 *   the last good list stands. So does any failure to reach it, which says nothing. A list older than the one already
 *   kept is not believed, so an old list cannot be replayed to bring a withdrawn version back.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { APP_NAME, DOWNLOAD_BASE_URL, getAgentDir } from "../config.js";
import { checkReleaseSignature, type ReleaseTrust, releaseTrust } from "./release-signature.js";

export const WITHDRAWN_LIST_PATH = "withdrawn.json";
export const WITHDRAWN_REFRESH_INTERVAL_MS = 60 * 60_000;
export const WITHDRAWN_FETCH_TIMEOUT_MS = 5_000;
export const WITHDRAWN_MAX_BYTES = 256 * 1024;
const STORED_VERSION = 1;
const SAFE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u;
const MAX_REASON = 400;

export interface WithdrawnEntry {
	version: string;
	/** Why, in plain words, for the person whose Relay it is. */
	reason: string;
	/** The version to update to, when there is one. */
	updateTo?: string;
}

export interface WithdrawnList {
	version: 1;
	/** When the founders signed it. A list older than the one already kept is not believed. */
	issuedAt: string;
	withdrawn: WithdrawnEntry[];
}

/** The list, checked. Throws on anything that is not exactly one. */
export function parseWithdrawnList(value: unknown): WithdrawnList {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not a list");
	const record = value as Record<string, unknown>;
	if (record.version !== 1) throw new Error("not version 1");
	if (typeof record.issuedAt !== "string" || Number.isNaN(Date.parse(record.issuedAt))) throw new Error("no issuedAt");
	if (!Array.isArray(record.withdrawn)) throw new Error("no withdrawn list");
	const withdrawn = record.withdrawn.map((raw): WithdrawnEntry => {
		const entry = raw as Record<string, unknown>;
		const version = typeof entry?.version === "string" ? entry.version.replace(/^v/u, "") : "";
		const reason = typeof entry?.reason === "string" ? entry.reason.trim() : "";
		if (!SAFE_VERSION.test(version)) throw new Error("bad version");
		if (reason === "" || reason.length > MAX_REASON) throw new Error("bad reason");
		const updateTo = typeof entry.updateTo === "string" ? entry.updateTo.replace(/^v/u, "") : undefined;
		if (entry.updateTo !== undefined && (!updateTo || !SAFE_VERSION.test(updateTo))) throw new Error("bad updateTo");
		return { version, reason, ...(updateTo ? { updateTo } : {}) };
	});
	return { version: 1, issuedAt: record.issuedAt, withdrawn };
}

/** THE SWITCH: whether this machine checks the switch-off list. */
export function withdrawnCheckEnabled(
	trust: ReleaseTrust = releaseTrust(),
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (trust.allowedSigners.length === 0) return false;
	const value = env.RELAY_WITHDRAWN_CHECK?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return trust.checkWithdrawnByDefault;
}

/** `<agentDir>/catalog/withdrawn.json`: the last good list, and when relay last asked for one. */
export function getWithdrawnListCachePath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "catalog", "withdrawn.json");
}

/**
 * Where the list is read from: `RELAY_WITHDRAWN_LIST_URL` (https, or http to this machine for tests), else
 * `${DOWNLOAD_BASE_URL}/withdrawn.json`. Undefined means nowhere, as for a source checkout.
 */
export function resolveWithdrawnListUrl(
	env: NodeJS.ProcessEnv = process.env,
	downloadBaseUrl: string = DOWNLOAD_BASE_URL,
): string | undefined {
	const override = env.RELAY_WITHDRAWN_LIST_URL?.trim();
	const base = downloadBaseUrl.replace(/\/+$/u, "");
	const value = override || (base ? `${base}/${WITHDRAWN_LIST_PATH}` : "");
	if (!value) return undefined;
	try {
		const url = new URL(value);
		if (url.username || url.password) return undefined;
		if (url.protocol === "https:") return url.toString();
		if (url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost")) {
			return url.toString();
		}
	} catch {
		// Not a URL: nowhere.
	}
	return undefined;
}

interface StoredList {
	version: typeof STORED_VERSION;
	url: string;
	checkedAt: number;
	list?: WithdrawnList;
	sha256?: string;
}

function readStored(path: string): StoredList | undefined {
	try {
		const stored = JSON.parse(readFileSync(path, "utf8")) as Partial<StoredList>;
		if (stored.version !== STORED_VERSION || typeof stored.url !== "string" || typeof stored.checkedAt !== "number") {
			return undefined;
		}
		let list: WithdrawnList | undefined;
		try {
			list = stored.list === undefined ? undefined : parseWithdrawnList(stored.list);
		} catch {
			list = undefined;
		}
		return {
			version: STORED_VERSION,
			url: stored.url,
			checkedAt: stored.checkedAt,
			...(list ? { list } : {}),
			...(typeof stored.sha256 === "string" ? { sha256: stored.sha256 } : {}),
		};
	} catch {
		return undefined;
	}
}

function writeStored(path: string, stored: StoredList): void {
	const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(temp, JSON.stringify(stored), { mode: 0o600 });
		renameSync(temp, path);
	} catch {
		try {
			rmSync(temp, { force: true });
		} catch {
			// Nothing to clean up in a folder that cannot be written.
		}
	}
}

/** The last good list this machine has, or undefined. A file read, never a request. */
export function readWithdrawnList(cachePath: string = getWithdrawnListCachePath()): WithdrawnList | undefined {
	return readStored(cachePath)?.list;
}

export type WithdrawnRefreshStatus =
	| "off"
	| "offline"
	| "no-source"
	| "throttled"
	| "failed"
	| "absent"
	| "unsigned"
	| "stale"
	| "updated"
	| "unchanged";

export interface WithdrawnRefreshResult {
	status: WithdrawnRefreshStatus;
	/** Said only when a list was there and could not be trusted. */
	warning?: string;
}

export interface WithdrawnRefreshOptions {
	cachePath: string;
	url: string | undefined;
	/** Injected so tests never reach the network. */
	fetch: typeof fetch;
	trust?: ReleaseTrust;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	force?: boolean;
}

async function readCapped(response: Response): Promise<Buffer> {
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > WITHDRAWN_MAX_BYTES) throw new Error("too large");
	const bytes = Buffer.from(await response.arrayBuffer());
	if (bytes.length > WITHDRAWN_MAX_BYTES) throw new Error("too large");
	return bytes;
}

async function get(fetcher: typeof fetch, url: string): Promise<{ status: number; body?: Buffer }> {
	const response = await fetcher(url, {
		method: "GET",
		redirect: "error",
		signal: AbortSignal.timeout(WITHDRAWN_FETCH_TIMEOUT_MS),
	});
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		return { status: response.status };
	}
	return { status: response.status, body: await readCapped(response) };
}

const UNTRUSTED = "Relay ignored the list of withdrawn versions on relayevals.com";

/** Ask for the list once, if the hour is up, and keep it when it is signed. Never throws. */
export async function refreshWithdrawnList(options: WithdrawnRefreshOptions): Promise<WithdrawnRefreshResult> {
	const trust = options.trust ?? releaseTrust();
	const env = options.env ?? process.env;
	if (!withdrawnCheckEnabled(trust, env)) return { status: "off" };
	const offline = env.RELAY_OFFLINE ?? env.PI_OFFLINE;
	if (offline !== undefined && /^(1|true|yes)$/iu.test(offline)) return { status: "offline" };
	if (!options.url) return { status: "no-source" };
	const now = options.now ?? Date.now;
	const stored = readStored(options.cachePath);
	const startedAt = now();
	if (
		!options.force &&
		stored?.url === options.url &&
		startedAt >= stored.checkedAt &&
		startedAt - stored.checkedAt < WITHDRAWN_REFRESH_INTERVAL_MS
	) {
		return { status: "throttled" };
	}
	const lastGood: StoredList = stored
		? { ...stored, url: options.url, checkedAt: startedAt }
		: { version: STORED_VERSION, url: options.url, checkedAt: startedAt };
	writeStored(options.cachePath, lastGood);

	let listAnswer: { status: number; body?: Buffer };
	let signatureAnswer: { status: number; body?: Buffer };
	try {
		listAnswer = await get(options.fetch, options.url);
		if (listAnswer.status === 404) return { status: "absent" };
		if (!listAnswer.body) return { status: "failed" };
		signatureAnswer = await get(options.fetch, `${options.url}.sig`);
	} catch {
		return { status: "failed" };
	}
	if (signatureAnswer.status !== 404 && !signatureAnswer.body) return { status: "failed" };

	const check = checkReleaseSignature(
		listAnswer.body,
		signatureAnswer.body?.toString("utf8"),
		trust,
		trust.withdrawnNamespace,
	);
	if (check.status !== "verified") {
		const why = check.status === "failed" ? check.reason : "it is not signed";
		return { status: "unsigned", warning: `${UNTRUSTED}: ${why}.` };
	}
	let list: WithdrawnList;
	try {
		list = parseWithdrawnList(JSON.parse(listAnswer.body.toString("utf8")));
	} catch {
		return { status: "unsigned", warning: `${UNTRUSTED}: it is not a list Relay can read.` };
	}
	if (lastGood.list && Date.parse(list.issuedAt) < Date.parse(lastGood.list.issuedAt)) return { status: "stale" };
	const sha256 = createHash("sha256").update(listAnswer.body).digest("hex");
	writeStored(options.cachePath, { ...lastGood, list, sha256 });
	return { status: sha256 === lastGood.sha256 ? "unchanged" : "updated" };
}

/** The entry that withdraws `version`, if the list has one. */
export function withdrawnEntryFor(version: string, list: WithdrawnList | undefined): WithdrawnEntry | undefined {
	const wanted = version.trim().replace(/^v/u, "");
	return list?.withdrawn.find((entry) => entry.version === wanted);
}

/** One plain sentence, and the update to take. `update` is how to update from where the person is. */
export function withdrawnNoticeText(version: string, entry: WithdrawnEntry, update = `${APP_NAME} update`): string {
	const reason = /[.!?]$/u.test(entry.reason) ? entry.reason : `${entry.reason}.`;
	const to = entry.updateTo ? `to get v${entry.updateTo}` : "to get the current version";
	return `Relay v${version.replace(/^v/u, "")} has been withdrawn: ${reason} Run ${update} ${to}.`;
}

export interface WithdrawnCheck {
	/** The withdrawn version's entry, when this version is on the list. */
	entry?: WithdrawnEntry;
	/** The list could not be trusted this time. */
	warning?: string;
}

/**
 * What a starting relay says about its own version: refreshes the list (at most hourly) and reads the last good one.
 * Off, it fetches and reads nothing.
 */
export async function checkWithdrawnVersion(
	currentVersion: string,
	options: Partial<WithdrawnRefreshOptions> = {},
): Promise<WithdrawnCheck> {
	const trust = options.trust ?? releaseTrust();
	const env = options.env ?? process.env;
	if (!withdrawnCheckEnabled(trust, env)) return {};
	const cachePath = options.cachePath ?? getWithdrawnListCachePath();
	const result = await refreshWithdrawnList({
		cachePath,
		url: "url" in options ? options.url : resolveWithdrawnListUrl(env),
		fetch: options.fetch ?? ((input, init) => fetch(input, init)),
		trust,
		env,
		...(options.now ? { now: options.now } : {}),
	}).catch((): WithdrawnRefreshResult => ({ status: "failed" }));
	const entry = withdrawnEntryFor(currentVersion, readWithdrawnList(cachePath));
	return { ...(entry ? { entry } : {}), ...(result.warning ? { warning: result.warning } : {}) };
}
