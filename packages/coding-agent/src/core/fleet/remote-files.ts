/**
 * The files `relay remote` keeps in the agent folder (D-57):
 * - `remote.json`, the person's choices: whether this machine syncs with relayevals.com, whether it takes commands from
 *   there, whether it lists its chats there, and the label it shows under;
 * - `remote-state.json`, the background agent's own record: the last sync, the last error, and the results of commands
 *   applied here that have not reached relayevals.com yet, so a crash between applying a command and sending its result
 *   loses nothing;
 * - `remote.pid` and `remote.log`, the background agent's pid and output.
 *
 * Kept apart from the agent itself so the panel's Settings page can read them without loading the sync loop.
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PanelRemoteView } from "../../panel/api-types.js";
import { relayServerOrigin } from "../relay-account/constants.js";
import { loadRelayAccount, relayAccountPath } from "../relay-account/store.js";
import type { FleetAck } from "./snapshot.js";

export const MAX_LABEL_CHARS = 60;
/** Results kept for the next sync. The server takes 100 in one; older ones are for commands it has long given up on. */
const MAX_PENDING_ACKS = 100;

export interface RemoteSettings {
	version: 1;
	enabled: boolean;
	/** Whether commands sent from relayevals.com are applied here. Off unless a person turns it on. */
	control: boolean;
	/**
	 * Whether the snapshot lists this machine's chats, titles and numbers only (`relay remote on --share-chats`, founder
	 * decision of 2 Oct 2026 amending D-57). Off unless a person turns it on.
	 */
	shareChats: boolean;
	label?: string;
	/**
	 * THE ONE OFFER OF SYNC (PRO-08, D-64). `relay upgrade` and the start of a
	 * trial ask once whether to turn sync on; this is the answer, and its
	 * presence is what stops it being asked again. `core/fleet/sync-offer.ts`
	 * is the only writer.
	 */
	syncOffer?: { answer: "on" | "no"; at: number };
}

export interface RemoteState {
	version: 1;
	/** When relayevals.com last took a snapshot. */
	lastSyncAt?: number;
	/** When the agent last tried to sync, whatever the outcome. */
	lastAttemptAt?: number;
	/** Why the last try failed, in words; absent after a sync that worked. */
	lastError?: string;
	/** Results of applied or refused commands, oldest first, not yet sent. */
	acks: FleetAck[];
}

export function remoteSettingsPath(agentDir: string): string {
	return join(agentDir, "remote.json");
}

export function remoteStatePath(agentDir: string): string {
	return join(agentDir, "remote-state.json");
}

export function remotePidPath(agentDir: string): string {
	return join(agentDir, "remote.pid");
}

export function remoteLogPath(agentDir: string): string {
	return join(agentDir, "remote.log");
}

/** The person's choices, or sync off when there is no file or it cannot be read. */
export async function readRemoteSettings(agentDir: string): Promise<RemoteSettings> {
	const record = await readRecord(remoteSettingsPath(agentDir));
	const label = typeof record?.label === "string" ? record.label.trim() : "";
	return {
		version: 1,
		enabled: record?.enabled === true,
		control: record?.control === true,
		shareChats: record?.shareChats === true,
		...(label ? { label } : {}),
		...syncOfferField(record?.syncOffer),
	};
}

/**
 * Whether sync is on and lists this machine's chats, read at once. For the daemons, which wake a sync when a chat
 * starts, stops or changes status only when that would change what is sent. Any doubt reads as no.
 */
export function sharesChatsNow(agentDir: string): boolean {
	try {
		const value: unknown = JSON.parse(readFileSync(remoteSettingsPath(agentDir), "utf8"));
		if (!value || typeof value !== "object") return false;
		const record = value as Record<string, unknown>;
		return record.enabled === true && record.shareChats === true;
	} catch {
		return false;
	}
}

/**
 * The remembered answer to the one sync offer, or nothing. A record that is
 * there but malformed reads as nothing, so the offer is made again rather than
 * an answer nobody gave being claimed (PRO-08).
 */
function syncOfferField(value: unknown): Pick<RemoteSettings, "syncOffer"> {
	if (typeof value !== "object" || value === null) return {};
	const { answer, at } = value as { answer?: unknown; at?: unknown };
	if (answer !== "on" && answer !== "no") return {};
	return { syncOffer: { answer, at: typeof at === "number" && Number.isFinite(at) ? at : 0 } };
}

export async function writeRemoteSettings(
	agentDir: string,
	settings: Omit<RemoteSettings, "version" | "shareChats"> & { shareChats?: boolean },
): Promise<RemoteSettings> {
	const label = settings.label?.trim();
	if (label !== undefined && (label.length > MAX_LABEL_CHARS || /[\r\n]/u.test(label))) {
		throw new Error(`A label is one line of at most ${MAX_LABEL_CHARS} characters.`);
	}
	const saved: RemoteSettings = {
		version: 1,
		enabled: settings.enabled,
		control: settings.control,
		shareChats: settings.shareChats === true,
		...(label ? { label } : {}),
		...(settings.syncOffer ? { syncOffer: settings.syncOffer } : {}),
	};
	// Off is the default, so the file of a machine that never shared its chats stays as it was.
	const { shareChats, ...withoutChats } = saved;
	await writeAtomically(remoteSettingsPath(agentDir), shareChats ? saved : withoutChats);
	return saved;
}

export async function readRemoteState(agentDir: string): Promise<RemoteState> {
	const record = await readRecord(remoteStatePath(agentDir));
	const acks = Array.isArray(record?.acks) ? record.acks.flatMap((ack) => (isAck(ack) ? [ack] : [])) : [];
	return {
		version: 1,
		...numberField("lastSyncAt", record?.lastSyncAt),
		...numberField("lastAttemptAt", record?.lastAttemptAt),
		...(typeof record?.lastError === "string" && record.lastError ? { lastError: record.lastError } : {}),
		acks,
	};
}

export async function writeRemoteState(agentDir: string, state: RemoteState): Promise<void> {
	await writeAtomically(remoteStatePath(agentDir), { ...state, acks: state.acks.slice(-MAX_PENDING_ACKS) });
}

export async function clearRemoteState(agentDir: string): Promise<void> {
	await rm(remoteStatePath(agentDir), { force: true });
}

/** The background agent's pid, when the pid file names a process that is alive. */
export async function remoteAgentPid(agentDir: string): Promise<number | undefined> {
	const pid = Number.parseInt(await readFile(remotePidPath(agentDir), "utf8").catch(() => ""), 10);
	return Number.isInteger(pid) && pid > 0 && isProcessAlive(pid) ? pid : undefined;
}

export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Everything `relay remote status` and the panel's Settings page say about remote sync. */
export async function readRemoteStatus(
	agentDir: string,
	options: { accountPath?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<PanelRemoteView> {
	const [settings, state, pid] = await Promise.all([
		readRemoteSettings(agentDir),
		readRemoteState(agentDir),
		remoteAgentPid(agentDir),
	]);
	const account = loadRelayAccount(options.accountPath ?? relayAccountPath(agentDir));
	return {
		enabled: settings.enabled,
		control: settings.control,
		shareChats: settings.shareChats,
		...(settings.label ? { label: settings.label } : {}),
		server: account?.server || relayServerOrigin(options.env),
		signedIn: account !== undefined,
		running: pid !== undefined,
		...(pid === undefined ? {} : { pid }),
		...(state.lastSyncAt === undefined ? {} : { lastSyncAt: state.lastSyncAt }),
		...(state.lastAttemptAt === undefined ? {} : { lastAttemptAt: state.lastAttemptAt }),
		...(state.lastError ? { lastError: state.lastError } : {}),
		pendingAcks: state.acks.length,
	};
}

async function readRecord(path: string): Promise<Record<string, unknown> | undefined> {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

async function writeAtomically(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

function isAck(value: unknown): value is FleetAck {
	if (!value || typeof value !== "object") return false;
	const ack = value as Partial<FleetAck>;
	return (
		typeof ack.id === "string" &&
		(ack.status === "applied" || ack.status === "refused") &&
		typeof ack.at === "number" &&
		(ack.message === undefined || typeof ack.message === "string") &&
		(ack.keep === undefined || (Array.isArray(ack.keep) && ack.keep.every((word) => typeof word === "string")))
	);
}

function numberField<K extends string>(key: K, value: unknown): Partial<Record<K, number>> {
	return typeof value === "number" && Number.isFinite(value) ? ({ [key]: value } as Partial<Record<K, number>>) : {};
}
