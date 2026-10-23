/**
 * "Share what Relay learned" (D-94): the person's opt-in, what would go out, sending it, and deleting what was sent.
 *
 * NOTHING LEAVES THE MACHINE UNLESS ALL OF THESE HOLD: teaching is switched on in this process (`RELAY_TEACHING`, off
 * by default); the person turned sharing on, which is off until they do; this machine is signed in to Relay; there is
 * an address (relayevals.com's `/api/teaching/lessons`, or `RELAY_LESSONS_URL`; never one under a test runner unless
 * `RELAY_LESSONS_URL` names it; never in offline mode); and a send was asked for, from the Learning page.
 *
 * WHAT IS WRITTEN. With sharing never turned on, nothing: not a file, not an id. Turning it on writes
 * `<agentDir>/teaching.json` (0600): when the person agreed and to which words (`lessons-v1`), a random id for this
 * machine (`m_` and 32 hex digits, made here, tied to nothing else), and, after a send, which lessons went out with
 * their pass counts, so the same lesson is sent again only when it has passed more tasks.
 *
 * WHAT IS SENT, EXACTLY, IN ONE REQUEST OF AT MOST 20 LESSONS:
 *
 *     { "consent": "lessons-v1", "machine": "m_<32 hex>",
 *       "lessons": [ { "kind", "title", "text", "model", "passes" } ] }
 *
 * with the machine's Relay sign-in as its bearer token, which relayevals.com needs to limit and to delete on request.
 * Never the session, the conversation, the code, a file, the repository's name, the task, or this machine's name.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadRelayAccount, relayAccountPath } from "../relay-account/store.js";
import {
	MIN_PASSING_TASKS,
	type QualifiedLesson,
	type QualifyOptions,
	qualifyLessons,
	type SharedLesson,
	type UnsharedLesson,
} from "./qualify.js";
import { teachingEnabled } from "./switch.js";

/** The words the person agreed to, by version. A change to what is sent is a new version, agreed to again. */
export const SHARE_CONSENT = "lessons-v1";
/**
 * The words the person agrees to, one paragraph each, shown beside the switch. They say exactly what a send carries;
 * changing what is sent changes these and SHARE_CONSENT together.
 */
export const SHARE_WORDS: readonly string[] = [
	`Turn this on and Relay can send relayevals.com the lessons on this machine that the checks let in, that no untrusted input reached, and that were used in at least ${MIN_PASSING_TASKS} tasks that then passed their checks.`,
	"For each lesson it sends only: the lesson's words, with links, email addresses and the names this machine knows taken out; its kind; the model that wrote it; how many tasks it passed in; and a random id for this machine that is not its name or your account. A lesson that still holds a file path, a name or anything like a key is not sent at all.",
	"It never sends your code, files, sessions, prompts, tasks or your repository's name.",
	"relayevals.com keeps which account sent a lesson only to limit how much one machine sends and to delete it when you ask. When many machines share the same lesson it may become a skill every Relay gets, after the same checks as any other change to Relay.",
	"Nothing is sent until you press Share now. You can turn this off, and delete what was sent, here at any time.",
];
export const LESSONS_PATH = "/api/teaching/lessons";
export const LESSONS_URL_ENV = "RELAY_LESSONS_URL";
/** Lessons in one request, as the receiver takes them. */
export const BATCH = 20;
/** Lessons in one send at most; the rest wait for the next. */
export const MAX_PER_SEND = 100;
const REQUEST_TIMEOUT_MS = 10_000;
const MACHINE_ID = /^m_[0-9a-f]{32}$/u;

export interface ShareBody {
	consent: typeof SHARE_CONSENT;
	machine: string;
	lessons: SharedLesson[];
}

interface TeachingFile {
	schema: 1;
	share?: { on: boolean; consent: string; at: string };
	machine?: string;
	/** What was sent, by the lesson's hash as sent. */
	sent?: Record<string, { passes: number; at: string }>;
	last?: { at: string; words: string };
}

export function teachingPath(agentDir: string): string {
	return join(agentDir, "teaching.json");
}

function readFile(agentDir: string): TeachingFile | undefined {
	const path = teachingPath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as TeachingFile;
		return value && typeof value === "object" ? value : undefined;
	} catch {
		return undefined;
	}
}

function writeTeachingFile(agentDir: string, file: TeachingFile): void {
	const path = teachingPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

function newMachineId(): string {
	return `m_${randomBytes(16).toString("hex")}`;
}

function requireTeaching(env: NodeJS.ProcessEnv): void {
	if (!teachingEnabled(env)) throw new Error("Teaching is not switched on in this Relay.");
}

/** Whether this machine shares its proven lessons: teaching on in this process, and the person's own yes. */
export function sharingOn(agentDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
	if (!teachingEnabled(env)) return false;
	const share = readFile(agentDir)?.share;
	return share?.on === true && share.consent === SHARE_CONSENT;
}

/**
 * The person's choice. On records when and to which words, and makes this machine's random id if it has none. Off
 * keeps that record, marked off; with nothing recorded, off writes nothing.
 */
export function setSharing(
	agentDir: string,
	on: boolean,
	now = Date.now(),
	env: NodeJS.ProcessEnv = process.env,
): void {
	requireTeaching(env);
	const file = readFile(agentDir);
	if (!on && !file) return;
	const at = new Date(now).toISOString();
	const machine = file?.machine && MACHINE_ID.test(file.machine) ? file.machine : newMachineId();
	writeTeachingFile(agentDir, {
		...(file ?? { schema: 1 }),
		schema: 1,
		share: { on, consent: SHARE_CONSENT, at },
		machine,
	});
}

/** Where lessons would go, or undefined when nowhere: the rules in this file's header. */
export function lessonsAddress(agentDir: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const offline = (env.RELAY_OFFLINE ?? env.PI_OFFLINE ?? "").toLowerCase();
	if (offline === "1" || offline === "true" || offline === "yes") return undefined;
	const named = env[LESSONS_URL_ENV];
	if (named !== undefined) return named.trim() || undefined;
	if (env.VITEST) return undefined;
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (!account) return undefined;
	return `${(account.server || "https://relayevals.com").replace(/\/+$/u, "")}${LESSONS_PATH}`;
}

export interface ShareLine {
	key: string;
	lesson: SharedLesson;
	/** sha256 over kind, title and text as sent. */
	hash: string;
	/** `new`, `more passes` (sent before with fewer), or `sent` (nothing new to send). */
	state: "new" | "more passes" | "sent";
	replaced: string[];
}

export interface SharePreview {
	on: boolean;
	consent: typeof SHARE_CONSENT;
	signedIn: boolean;
	/** Where it would go; undefined when nowhere. */
	address?: string;
	/** This machine's random id, once sharing was turned on. */
	machine?: string;
	gate: boolean;
	minPassingTasks: number;
	/** Exactly the lessons a send would carry, as they would be sent. */
	lines: ShareLine[];
	waiting: UnsharedLesson[];
	refused: UnsharedLesson[];
	last?: { at: string; words: string };
}

function lineState(qualified: QualifiedLesson, file: TeachingFile | undefined): ShareLine["state"] {
	const sent = file?.sent?.[qualified.hash];
	if (!sent) return "new";
	return qualified.lesson.passes > sent.passes ? "more passes" : "sent";
}

/** What a send would carry now, and why the rest would not go. Reads only; writes and sends nothing. */
export function previewShare(
	agentDir: string,
	options: QualifyOptions & { env?: NodeJS.ProcessEnv } = {},
): SharePreview {
	const env = options.env ?? process.env;
	const file = readFile(agentDir);
	const qualification = qualifyLessons(agentDir, options);
	return {
		on: sharingOn(agentDir, env),
		consent: SHARE_CONSENT,
		signedIn: loadRelayAccount(relayAccountPath(agentDir)) !== undefined,
		...(lessonsAddress(agentDir, env) ? { address: lessonsAddress(agentDir, env) } : {}),
		...(file?.machine ? { machine: file.machine } : {}),
		gate: qualification.gate,
		minPassingTasks: qualification.minPassingTasks,
		lines: qualification.qualified.map((qualified) => ({
			key: qualified.key,
			lesson: qualified.lesson,
			hash: qualified.hash,
			state: lineState(qualified, file),
			replaced: qualified.replaced,
		})),
		waiting: qualification.waiting,
		refused: qualification.refused,
		...(file?.last ? { last: file.last } : {}),
	};
}

export type Fetch = (url: string, init: RequestInit) => Promise<Pick<Response, "status" | "json">>;

export interface ShareResult {
	/** Lessons the receiver took. */
	sent: number;
	/** Lessons it refused (its own redaction found something). */
	refused: number;
	/** Lessons this send did not carry: sent before with no new passes, past its limit, or after a failed request. */
	unchanged: number;
	/** One line for the person. */
	words: string;
}

async function post(fetcher: Fetch, url: string, token: string, method: string, body?: unknown) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await fetcher(url, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			signal: controller.signal,
		});
		let json: unknown;
		try {
			json = await response.json();
		} catch {
			json = undefined;
		}
		return { status: response.status, json: (json ?? {}) as Record<string, unknown> };
	} catch {
		return { status: 0, json: {} as Record<string, unknown> };
	} finally {
		clearTimeout(timer);
	}
}

function failureWords(status: number): string {
	if (status === 401)
		return "relayevals.com did not accept this machine's sign-in. Sign in to Relay again, then share.";
	if (status === 404) return "relayevals.com does not take shared lessons yet. Nothing was sent.";
	if (status === 429) return "relayevals.com asked to slow down. Try again in an hour.";
	if (status === 0) return "relayevals.com could not be reached. Nothing was lost; try again later.";
	return `relayevals.com answered ${status}. Try again later.`;
}

/**
 * Sends the lessons the preview lists as new or with more passes, in requests of at most 20. Never throws over the
 * network: the answer says what happened, and what was not taken is sent again next time.
 */
export async function shareLessons(
	agentDir: string,
	options: QualifyOptions & { env?: NodeJS.ProcessEnv; fetch?: Fetch; now?: number } = {},
): Promise<ShareResult> {
	const env = options.env ?? process.env;
	requireTeaching(env);
	const none = (words: string): ShareResult => ({ sent: 0, refused: 0, unchanged: 0, words });
	// Off, nothing is written, not even why.
	if (!sharingOn(agentDir, env)) return none("Sharing is off. Nothing was sent.");
	const file = readFile(agentDir) ?? { schema: 1 };
	const at = new Date(options.now ?? Date.now()).toISOString();
	// On, the page says why a send sent nothing.
	const noted = (words: string): ShareResult => {
		writeTeachingFile(agentDir, { ...file, schema: 1, last: { at, words } });
		return none(words);
	};
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (!account) return noted("This machine is not signed in to Relay, so nothing was sent.");
	const address = lessonsAddress(agentDir, env);
	if (!address) return noted("There is no address to share with from here. Nothing was sent.");
	const machine = file.machine && MACHINE_ID.test(file.machine) ? file.machine : newMachineId();
	const preview = previewShare(agentDir, { ...options, env });
	const due = preview.lines.filter((line) => line.state !== "sent");
	const batch = due.slice(0, MAX_PER_SEND);
	const fetcher: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
	const sent = { ...(file.sent ?? {}) };
	let accepted = 0;
	let refused = 0;
	let delivered = 0;
	let words: string | undefined;
	for (let index = 0; index < batch.length; index += BATCH) {
		const lines = batch.slice(index, index + BATCH);
		const body: ShareBody = { consent: SHARE_CONSENT, machine, lessons: lines.map((line) => line.lesson) };
		const answer = await post(fetcher, address, account.token, "POST", body);
		if (answer.status !== 200) {
			words = failureWords(answer.status);
			break;
		}
		accepted += typeof answer.json.accepted === "number" ? answer.json.accepted : 0;
		refused += typeof answer.json.refused === "number" ? answer.json.refused : 0;
		for (const line of lines) sent[line.hash] = { passes: line.lesson.passes, at };
		delivered += lines.length;
	}
	words ??=
		batch.length === 0
			? "Nothing new to share."
			: `Shared ${accepted === 1 ? "1 lesson" : `${accepted} lessons`}${refused > 0 ? `; relayevals.com refused ${refused}` : ""}.`;
	writeTeachingFile(agentDir, { ...file, schema: 1, machine, sent, last: { at, words } });
	return { sent: accepted, refused, unchanged: preview.lines.length - delivered, words };
}

/**
 * Asks relayevals.com to delete every lesson this machine's sign-in sent. When it has, this machine forgets what it
 * sent and takes a new random id, so nothing sent later can be joined to what was deleted.
 */
export async function deleteSharedLessons(
	agentDir: string,
	options: { env?: NodeJS.ProcessEnv; fetch?: Fetch; now?: number } = {},
): Promise<{ deleted: number; words: string }> {
	const env = options.env ?? process.env;
	requireTeaching(env);
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (!account) return { deleted: 0, words: "This machine is not signed in to Relay, so nothing could be asked." };
	const address = lessonsAddress(agentDir, env);
	if (!address) return { deleted: 0, words: "There is no address to ask from here." };
	const fetcher: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
	const answer = await post(fetcher, address, account.token, "DELETE");
	if (answer.status !== 200) return { deleted: 0, words: failureWords(answer.status) };
	const deleted = typeof answer.json.deleted === "number" ? answer.json.deleted : 0;
	const file = readFile(agentDir);
	const words = `relayevals.com deleted ${deleted === 1 ? "1 lesson" : `${deleted} lessons`} this machine shared.`;
	if (file) {
		writeTeachingFile(agentDir, {
			...file,
			machine: newMachineId(),
			sent: {},
			last: { at: new Date(options.now ?? Date.now()).toISOString(), words },
		});
	}
	return { deleted, words };
}
