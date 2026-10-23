/**
 * THE MODEL CATALOGUE RELAY DOWNLOADS, AND THE LAST GOOD COPY OF IT.
 *
 * A new model used to reach people only through a release: the list was compiled in (`models.generated.ts`). Now relay
 * also asks relayevals.com for the catalogue, which the site mirrors hourly from upstream's curated
 * PrimeIntellect-ai/prime-agent-catalog, and keeps the last good answer at `<agentDir>/catalog/models.json`. The
 * registry reads that file synchronously whenever it loads, so a model fetched yesterday resolves at startup today,
 * and a fetch never makes anybody wait.
 *
 * - **At most hourly.** The time of the last attempt is written before asking, so the client and a daemon worker that
 *   start together ask once between them, and a failure waits the hour like a success.
 * - **Small and bounded.** A plain GET with a 5 s timeout, an 8 MB cap, `redirect: "error"` and If-None-Match. Nothing
 *   identifying goes with it: no token, no machine id, no user agent of ours.
 * - **Offline means offline.** `RELAY_OFFLINE` / `PI_OFFLINE` (which `--offline` sets) fetch nothing, and so does a
 *   source checkout, which was published to no channel.
 * - **The last good copy stands.** A failed request, an invalid file, or a catalogue that lost more than a quarter of
 *   the models the last copy had changes nothing on disk but the time of the attempt.
 * - **The newer price sheet wins.** A copy older than the catalogue this build ships is not applied, so an upgrade is
 *   never overruled by a download from before it.
 *
 * What a download may change at all is decided in `provider-model-catalog.ts`: it adds models and corrects prices, and
 * never changes where credentials are sent.
 */

import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Api, getModels, getProviders, type KnownProvider, MODEL_PRICES_AS_OF, type Model } from "@relay/ai";
import { DOWNLOAD_BASE_URL, getAgentDir } from "../config.js";
import { mergeModelCatalog, modelKey, parseProviderModelCatalog } from "./provider-model-catalog.js";

export const MODEL_CATALOG_REFRESH_INTERVAL_MS = 60 * 60_000;
export const MODEL_CATALOG_FETCH_TIMEOUT_MS = 5_000;
export const MODEL_CATALOG_MAX_BYTES = 8 * 1024 * 1024;
/** The catalogue's path under the release channel (`DOWNLOAD_BASE_URL`), e.g. relayevals.com/harness. */
export const MODEL_CATALOG_PATH = "models/catalog.v1.json";
/** A download that lost more than this share of the models the last good copy had is refused. */
const MAX_CATALOG_SHRINK = 0.25;
const STORED_CATALOG_VERSION = 1;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

/** `<agentDir>/catalog/models.json`: the last good catalogue, and when relay last asked for one. */
export function getModelCatalogCachePath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "catalog", "models.json");
}

/** The same rule `--offline` sets and main.ts reads: RELAY_OFFLINE (or PI_OFFLINE) is 1, true or yes. */
export function isModelCatalogOffline(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env.RELAY_OFFLINE ?? env.PI_OFFLINE;
	return value !== undefined && /^(1|true|yes)$/iu.test(value);
}

/** https anywhere; plain http only to this machine, for tests. No credentials in the URL. */
function acceptedCatalogUrl(value: string): string | undefined {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	if (url.username || url.password) return undefined;
	if (url.protocol === "https:") return url.toString();
	if (url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost"))
		return url.toString();
	return undefined;
}

/**
 * Where the catalogue is read from: `RELAY_MODEL_CATALOG_URL`, else `${DOWNLOAD_BASE_URL}/models/catalog.v1.json`.
 * Undefined means nowhere: a source checkout has no channel, and an override that is not an accepted URL is not
 * replaced by the default behind the person's back.
 */
export function resolveModelCatalogUrl(
	env: NodeJS.ProcessEnv = process.env,
	downloadBaseUrl: string = DOWNLOAD_BASE_URL,
): string | undefined {
	const override = env.RELAY_MODEL_CATALOG_URL?.trim();
	if (override) return acceptedCatalogUrl(override);
	const base = downloadBaseUrl.replace(/\/+$/u, "");
	return base ? acceptedCatalogUrl(`${base}/${MODEL_CATALOG_PATH}`) : undefined;
}

/* ────────────────────────────────────────────────────────────────────────────
   THE FILE ON DISK
   ──────────────────────────────────────────────────────────────────────────── */

interface StoredCatalog {
	version: typeof STORED_CATALOG_VERSION;
	/** Where `payload` (or the last attempt) came from. */
	url: string;
	/** When relay last asked, whatever the answer: the hourly throttle every relay process shares. */
	checkedAt: number;
	/** When the server last confirmed `payload`, with a 200 or a 304. */
	fetchedAt?: number;
	etag?: string;
	sha256?: string;
	/** The catalogue as the server sent it. It is pinned again on every read, against this build's transports. */
	payload?: unknown;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function readStoredCatalog(path: string): StoredCatalog | undefined {
	try {
		const stored = JSON.parse(readFileSync(path, "utf8")) as Partial<StoredCatalog>;
		if (
			stored.version !== STORED_CATALOG_VERSION ||
			typeof stored.url !== "string" ||
			!isFiniteNumber(stored.checkedAt) ||
			(stored.fetchedAt !== undefined && !isFiniteNumber(stored.fetchedAt))
		) {
			return undefined;
		}
		return {
			version: STORED_CATALOG_VERSION,
			url: stored.url,
			checkedAt: stored.checkedAt,
			...(stored.fetchedAt !== undefined ? { fetchedAt: stored.fetchedAt } : {}),
			...(typeof stored.etag === "string" ? { etag: stored.etag } : {}),
			...(typeof stored.sha256 === "string" ? { sha256: stored.sha256 } : {}),
			...(stored.payload !== undefined ? { payload: stored.payload } : {}),
		};
	} catch {
		// Missing or damaged: as if relay had never asked.
		return undefined;
	}
}

/** Temp file and rename, owner-only: a reader sees the old file or the new one, never half of one. */
function writeStoredCatalog(path: string, stored: StoredCatalog): boolean {
	const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(temp, JSON.stringify(stored), { mode: 0o600 });
		renameSync(temp, path);
		return true;
	} catch {
		try {
			rmSync(temp, { force: true });
		} catch {
			// A read-only folder leaves nothing to clean up.
		}
		return false;
	}
}

/* ────────────────────────────────────────────────────────────────────────────
   THE CATALOGUE THIS MACHINE HAS: BUNDLED, PLUS THE LAST GOOD DOWNLOAD
   ──────────────────────────────────────────────────────────────────────────── */

export interface ModelCatalogView {
	/** Bundled ∪ downloaded, before models.json. */
	models: Model<Api>[];
	/** Whether a downloaded catalogue is applied. */
	downloaded: boolean;
	/** The price sheet's day (UTC): the download's `asOf` when one is applied, else the bundled `MODEL_PRICES_AS_OF`. */
	pricesAsOf: string;
	find(provider: string, id: string): Model<Api> | undefined;
	/** The day one model's prices were read: the download's for a model it listed, the build's for any other. */
	priceDate(provider: string, id: string): string;
	/** SHA-256 of the applied download as the server sent it; absent for the bundled catalogue alone (D-88). */
	sha256?: string;
}

let bundledModelsCache: Model<Api>[] | undefined;

function bundledModels(): Model<Api>[] {
	bundledModelsCache ??= getProviders().flatMap((provider) => getModels(provider as KnownProvider) as Model<Api>[]);
	return bundledModelsCache;
}

function createView(
	models: Model<Api>[],
	downloadedAsOf?: string,
	fromCatalog?: Set<string>,
	sha256?: string,
): ModelCatalogView {
	const byKey = new Map(models.map((model) => [modelKey(model), model]));
	return {
		models,
		downloaded: downloadedAsOf !== undefined,
		pricesAsOf: downloadedAsOf ?? MODEL_PRICES_AS_OF,
		find: (provider, id) => byKey.get(`${provider}/${id}`),
		priceDate: (provider, id) =>
			downloadedAsOf !== undefined && fromCatalog?.has(`${provider}/${id}`) ? downloadedAsOf : MODEL_PRICES_AS_OF,
		...(downloadedAsOf !== undefined && sha256 ? { sha256 } : {}),
	};
}

let bundledViewCache: ModelCatalogView | undefined;

function bundledView(): ModelCatalogView {
	bundledViewCache ??= createView(bundledModels());
	return bundledViewCache;
}

function utcDay(time: number): string {
	return new Date(time).toISOString().slice(0, 10);
}

/**
 * The day a stored catalogue's prices were read: the mirror's `asOf` (the day its content last changed), else the day
 * it was fetched. An `asOf` that is not a date, or is later than the day it was fetched, is not believed.
 */
function storedCatalogDay(stored: StoredCatalog): string {
	const fetchedDay = utcDay(stored.fetchedAt ?? stored.checkedAt);
	const payload = stored.payload;
	const asOf = typeof payload === "object" && payload !== null ? (payload as { asOf?: unknown }).asOf : undefined;
	if (typeof asOf !== "string" || !DAY_PATTERN.test(asOf) || Number.isNaN(Date.parse(asOf))) return fetchedDay;
	return asOf > fetchedDay ? fetchedDay : asOf;
}

function viewFromStored(stored: StoredCatalog | undefined): ModelCatalogView {
	if (stored?.payload === undefined) return bundledView();
	const day = storedCatalogDay(stored);
	// Older than the sheet this build ships: the build is newer, and wins until the next download.
	if (day < MODEL_PRICES_AS_OF) return bundledView();
	let pinned: Model<Api>[];
	try {
		pinned = parseProviderModelCatalog(stored.payload, bundledModels());
	} catch {
		return bundledView();
	}
	const merged = mergeModelCatalog(bundledModels(), pinned);
	return createView(merged.models, day, merged.fromCatalog, stored.sha256);
}

/** Keyed by path; a write is a rename, so a new inode (or mtime, or size) means a new file. */
const viewCache = new Map<string, { ino: number; mtimeMs: number; size: number; view: ModelCatalogView }>();
const VIEW_CACHE_ENTRIES = 8;

/**
 * The catalogue this machine has now. Synchronous: it reads `cachePath` when the file changed since the last call (a
 * stat otherwise), and with no path, or no file, it is the bundled catalogue alone.
 */
export function loadModelCatalog(cachePath?: string): ModelCatalogView {
	if (!cachePath) return bundledView();
	let stats: { ino: number; mtimeMs: number; size: number };
	try {
		stats = statSync(cachePath);
	} catch {
		viewCache.delete(cachePath);
		return bundledView();
	}
	const cached = viewCache.get(cachePath);
	if (cached && cached.ino === stats.ino && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
		return cached.view;
	}
	const view = viewFromStored(readStoredCatalog(cachePath));
	viewCache.delete(cachePath);
	viewCache.set(cachePath, { ino: stats.ino, mtimeMs: stats.mtimeMs, size: stats.size, view });
	if (viewCache.size > VIEW_CACHE_ENTRIES) {
		const oldest = viewCache.keys().next().value;
		if (oldest !== undefined) viewCache.delete(oldest);
	}
	return view;
}

/**
 * The catalogue's remote switch for the Claude plan route: `claudePlan.enabled` in the last good download. False only
 * when the download says `false`; undefined when there is no download or it says nothing. It can only turn the route
 * off (the route is on by default unless RELAY_CLAUDE_PLAN=0; core/claude-plan/provider.ts), never on.
 */
export function readModelCatalogClaudePlanEnabled(cachePath?: string): boolean | undefined {
	if (!cachePath) return undefined;
	const payload = readStoredCatalog(cachePath)?.payload;
	const claudePlan =
		typeof payload === "object" && payload !== null ? (payload as { claudePlan?: unknown }).claudePlan : undefined;
	const enabled =
		typeof claudePlan === "object" && claudePlan !== null ? (claudePlan as { enabled?: unknown }).enabled : undefined;
	return typeof enabled === "boolean" ? enabled : undefined;
}

/* ────────────────────────────────────────────────────────────────────────────
   ASKING FOR A NEWER ONE
   ──────────────────────────────────────────────────────────────────────────── */

export type ModelCatalogRefreshStatus =
	/** Offline mode: nothing was asked. */
	| "offline"
	/** No catalogue URL (a source checkout, or an override that is not an accepted URL): nothing was asked. */
	| "no-source"
	/** Asked less than an hour ago, by this process or another. */
	| "throttled"
	/** 304: the copy on disk is current. */
	| "not-modified"
	/** A valid catalogue with the same content as the copy on disk. */
	| "unchanged"
	/** A valid catalogue with new content, now on disk. */
	| "updated"
	/** An answer that is not a catalogue this build can use, or lost too many models: the last good copy stands. */
	| "refused"
	/** No answer: a network error, a timeout, a redirect, an error status, a body over the cap, or a failed write. */
	| "failed";

export interface ModelCatalogRefreshResult {
	status: ModelCatalogRefreshStatus;
	/** Whether the catalogue on disk changed, so a registry that reloads now sees something new. */
	changed: boolean;
}

export interface ModelCatalogRefreshOptions {
	cachePath: string;
	/** The catalogue URL, usually `resolveModelCatalogUrl()`. Undefined asks nothing. */
	url: string | undefined;
	/** Injected so tests never reach the network. The CLI entry points pass the global fetch. */
	fetch: typeof fetch;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	/** Ask even when the last attempt was under an hour ago. */
	force?: boolean;
}

async function readCappedText(response: Response): Promise<string> {
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MODEL_CATALOG_MAX_BYTES) throw new Error("Model catalog is too large");
	if (!response.body) throw new Error("Model catalog body is empty");
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > MODEL_CATALOG_MAX_BYTES) {
				await reader.cancel();
				throw new Error("Model catalog is too large");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, bytes).toString("utf8");
}

function pinnedCount(payload: unknown): number {
	if (payload === undefined) return 0;
	try {
		return parseProviderModelCatalog(payload, bundledModels()).length;
	} catch {
		return 0;
	}
}

/** Ask for the catalogue once, if the hour is up, and keep the answer when it is a good one. Never throws. */
export async function refreshModelCatalogCache(
	options: ModelCatalogRefreshOptions,
): Promise<ModelCatalogRefreshResult> {
	if (isModelCatalogOffline(options.env)) return { status: "offline", changed: false };
	const url = options.url;
	if (!url) return { status: "no-source", changed: false };
	const now = options.now ?? Date.now;
	const stored = readStoredCatalog(options.cachePath);
	const sameSource = stored?.url === url;
	const startedAt = now();
	if (
		!options.force &&
		stored &&
		sameSource &&
		startedAt >= stored.checkedAt &&
		startedAt - stored.checkedAt < MODEL_CATALOG_REFRESH_INTERVAL_MS
	) {
		return { status: "throttled", changed: false };
	}

	// Claim the hour before asking. The payload stays: it is the last good copy until something replaces it. Its ETag
	// only goes back to the server it came from.
	const lastGood: StoredCatalog = stored
		? { ...stored, url, checkedAt: startedAt, ...(sameSource ? {} : { etag: undefined }) }
		: { version: STORED_CATALOG_VERSION, url, checkedAt: startedAt };
	writeStoredCatalog(options.cachePath, lastGood);

	let response: Response;
	try {
		response = await options.fetch(url, {
			method: "GET",
			headers: {
				accept: "application/json",
				...(lastGood.etag && lastGood.payload !== undefined ? { "if-none-match": lastGood.etag } : {}),
			},
			redirect: "error",
			signal: AbortSignal.timeout(MODEL_CATALOG_FETCH_TIMEOUT_MS),
		});
	} catch {
		return { status: "failed", changed: false };
	}

	if (response.status === 304 && lastGood.payload !== undefined) {
		await response.body?.cancel().catch(() => undefined);
		writeStoredCatalog(options.cachePath, { ...lastGood, fetchedAt: now() });
		return { status: "not-modified", changed: false };
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		return { status: "failed", changed: false };
	}

	let text: string;
	try {
		text = await readCappedText(response);
	} catch {
		return { status: "failed", changed: false };
	}
	let payload: unknown;
	let count: number;
	try {
		payload = JSON.parse(text);
		count = parseProviderModelCatalog(payload, bundledModels()).length;
	} catch {
		return { status: "refused", changed: false };
	}
	const previousCount = pinnedCount(lastGood.payload);
	if (count === 0 || count < previousCount * (1 - MAX_CATALOG_SHRINK)) {
		return { status: "refused", changed: false };
	}

	const sha256 = createHash("sha256").update(text).digest("hex");
	const etag = response.headers.get("etag") ?? undefined;
	const written = writeStoredCatalog(options.cachePath, {
		version: STORED_CATALOG_VERSION,
		url,
		checkedAt: startedAt,
		fetchedAt: now(),
		...(etag ? { etag } : {}),
		sha256,
		payload,
	});
	if (!written) return { status: "failed", changed: false };
	const changed = sha256 !== lastGood.sha256;
	return { status: changed ? "updated" : "unchanged", changed };
}

export type ModelCatalogUpdaterOptions = Omit<ModelCatalogRefreshOptions, "force">;

/**
 * One process's handle on the downloaded catalogue: concurrent callers share one request, and a caller that can show
 * new models (the interactive `/model` list, a daemon's live sessions) subscribes to hear when the copy on disk changed.
 */
export class ModelCatalogUpdater {
	private pending?: Promise<ModelCatalogRefreshResult>;
	private readonly listeners = new Set<() => void>();

	constructor(private readonly options: ModelCatalogUpdaterOptions) {}

	/** Ask in the background; resolves when the answer is on disk. Never rejects. */
	refresh(options: { force?: boolean } = {}): Promise<ModelCatalogRefreshResult> {
		if (this.pending) return this.pending;
		const pending = refreshModelCatalogCache({ ...this.options, force: options.force })
			.catch((): ModelCatalogRefreshResult => ({ status: "failed", changed: false }))
			.then((result) => {
				if (result.changed) {
					for (const listener of this.listeners) {
						try {
							listener();
						} catch {
							// One subscriber's failure must not keep the others from hearing.
						}
					}
				}
				return result;
			})
			.finally(() => {
				if (this.pending === pending) this.pending = undefined;
			});
		this.pending = pending;
		return pending;
	}

	/** Called after a refresh that changed the catalogue on disk. Returns the unsubscribe. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
}
