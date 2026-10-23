/**
 * One panel per machine (D-64, DASH-14). A running `relay panel` leaves a note in the agent folder, and a second
 * `panel` or `dashboard` finds it and opens that panel with a link of its own rather than starting another server.
 *
 * TWO FILES, both 0600, both removed when the panel shuts down cleanly:
 * - `panel-running.json`: the pid, the port and when it started. Never the token: the link a panel prints at start is
 *   written nowhere.
 * - `panel-running.key`: a random key, new at every start, unrelated to the token.
 *
 * THE HANDSHAKE. Two more routes answer without the panel's cookie, both outside `/api`, whose every route needs it:
 * - `GET /local/health` says it is a panel, and its pid. The note is trusted only when its pid is alive and its port
 *   answers with that pid; otherwise it is stale (a panel killed without its shutdown, or a port something else took
 *   since) and is removed.
 * - `POST /local/login-link` gives a one-time link to a caller that proves it holds the key: an HMAC of a fresh nonce.
 *   The panel proves it back with an HMAC of the nonce and the link, so the key never crosses the socket, and a
 *   program that took the port of a dead panel neither learns the key nor gets a browser sent to it.
 *
 * WHY IT IS SAFE. The key signs nothing in by itself; it only asks the running panel for a link.
 * - Reading a 0600 file in the agent folder takes the machine's user, who can already read `auth.json` and start a
 *   panel of their own. Nobody gains anything they did not have.
 * - A browser cannot use it. A page elsewhere cannot read the file; the host check turns away a name pointed at
 *   127.0.0.1; and both routes refuse any request carrying Origin or Sec-Fetch-* headers, which browsers add.
 * - A link from this route works once, within five minutes, so a copy in scrollback or history is soon worthless.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { dirname, join } from "node:path";
import { isProcessAlive } from "../utils/child-process.js";
import { localProof, sameSecret } from "./access.js";

export const LOCAL_HEALTH_PATH = "/local/health";
export const LOCAL_LINK_PATH = "/local/login-link";
/** What the health route names itself, so a server that merely answers on the port is not taken for a panel. */
export const PANEL_HEALTH_NAME = "relay-panel";

/** How long the running panel has to answer before its note is taken as stale. */
const ANSWER_MS = 2000;
/** The panel's answers are a few dozen bytes; anything much larger is not a panel. */
const MAX_ANSWER_BYTES = 16 * 1024;

export interface RunningPanel {
	pid: number;
	port: number;
	/** ISO time the panel started listening. */
	startedAt: string;
}

export function runningPanelPath(agentDir: string): string {
	return join(agentDir, "panel-running.json");
}

export function runningPanelKeyPath(agentDir: string): string {
	return join(agentDir, "panel-running.key");
}

/** The link that signs a browser in to the panel on this port. */
export function panelLink(port: number, token: string): string {
	return `http://127.0.0.1:${port}/login?token=${encodeURIComponent(token)}`;
}

/** The link that signs a browser in and lands on the Relay window (D-82). */
export function windowLink(port: number, token: string): string {
	return `${panelLink(port, token)}&to=window`;
}

/**
 * Writes the note and the key, and returns what removes them at a clean shutdown. That removes them only while the note
 * is still this panel's: when two start at once, the later one's note stands.
 */
export async function announceRunningPanel(
	agentDir: string,
	running: RunningPanel,
	localKey: string,
): Promise<() => Promise<void>> {
	const note = `${JSON.stringify(running)}\n`;
	// The key first, so a caller that finds the note also finds its key.
	await writeAtomically(runningPanelKeyPath(agentDir), `${localKey}\n`);
	await writeAtomically(runningPanelPath(agentDir), note);
	return () => removeNoteIfUnchanged(agentDir, note);
}

/**
 * The panel the note names, when its pid is alive and its port answers as that panel. A note that fails either is
 * stale and is removed, and the caller starts a panel as usual.
 */
export async function findRunningPanel(agentDir: string, timeoutMs = ANSWER_MS): Promise<RunningPanel | undefined> {
	const note = await readText(runningPanelPath(agentDir));
	if (note === undefined) return undefined;
	const running = parseNote(note);
	if (running && isProcessAlive(running.pid) && (await answersAsPanel(running, timeoutMs))) return running;
	await removeNoteIfUnchanged(agentDir, note);
	return undefined;
}

/**
 * Asks the running panel for a one-time link. Proves the key without sending it, and checks the panel's proof before
 * the link is used. Throws, in words that follow "did not give a link:", when it cannot.
 */
export async function requestOneTimeLink(
	agentDir: string,
	running: RunningPanel,
	timeoutMs = ANSWER_MS,
): Promise<string> {
	const key = (await readText(runningPanelKeyPath(agentDir)))?.trim();
	if (!key) throw new Error(`its key file, ${runningPanelKeyPath(agentDir)}, is missing`);
	const nonce = randomBytes(18).toString("base64url");
	const reply = await localRequest(
		running.port,
		"POST",
		LOCAL_LINK_PATH,
		{ nonce, proof: localProof(key, "caller", nonce) },
		timeoutMs,
	);
	const body = parseObject(reply.text);
	const token = body?.token;
	if (reply.status !== 200 || typeof token !== "string" || typeof body?.proof !== "string") {
		throw new Error(typeof body?.error === "string" ? body.error : `it answered ${reply.status}`);
	}
	if (!sameSecret(body.proof, localProof(key, "panel", nonce, token))) {
		throw new Error("its answer was not made with the key it wrote");
	}
	return panelLink(running.port, token);
}

function parseNote(text: string): RunningPanel | undefined {
	const { pid, port, startedAt } = parseObject(text) ?? {};
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
	if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
	if (typeof startedAt !== "string" || Number.isNaN(Date.parse(startedAt))) return undefined;
	return { pid, port, startedAt };
}

async function answersAsPanel(running: RunningPanel, timeoutMs: number): Promise<boolean> {
	try {
		const reply = await localRequest(running.port, "GET", LOCAL_HEALTH_PATH, undefined, timeoutMs);
		const body = parseObject(reply.text);
		return reply.status === 200 && body?.panel === PANEL_HEALTH_NAME && body.pid === running.pid;
	} catch {
		return false;
	}
}

async function removeNoteIfUnchanged(agentDir: string, note: string): Promise<void> {
	// A panel that started meanwhile has written a note of its own; that one and its key stay.
	if ((await readText(runningPanelPath(agentDir))) !== note) return;
	await rm(runningPanelPath(agentDir), { force: true });
	await rm(runningPanelKeyPath(agentDir), { force: true });
}

/** One request to the panel on this port. Plain `node:http` to 127.0.0.1, so no proxy setting can send it elsewhere. */
function localRequest(
	port: number,
	method: "GET" | "POST",
	path: string,
	body: Record<string, string> | undefined,
	timeoutMs: number,
): Promise<{ status: number; text: string }> {
	const payload = body === undefined ? undefined : JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const request = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method,
				path,
				signal: AbortSignal.timeout(timeoutMs),
				headers:
					payload === undefined
						? {}
						: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
			},
			(response) => {
				const chunks: Buffer[] = [];
				let size = 0;
				response.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > MAX_ANSWER_BYTES) {
						request.destroy(new Error("its answer was too large"));
						return;
					}
					chunks.push(chunk);
				});
				response.on("end", () =>
					resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
				);
				response.on("error", reject);
				response.on("close", () => {
					if (!response.complete) reject(new Error("it stopped answering"));
				});
			},
		);
		request.on("error", (error) =>
			reject(error.name === "AbortError" ? new Error(`it did not answer within ${timeoutMs} ms`) : error),
		);
		request.end(payload);
	});
}

async function writeAtomically(path: string, text: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
	try {
		await writeFile(temporary, text, { mode: 0o600 });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

async function readText(path: string): Promise<string | undefined> {
	return readFile(path, "utf8").catch(() => undefined);
}

function parseObject(text: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}
