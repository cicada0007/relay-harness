/**
 * TELLING THE TERMINAL (Connections §4): `<agentDir>/notices.jsonl`.
 *
 * A connection changed from relayevals.com is applied by the sync agent, a separate background process. A person at a
 * `relay` terminal on the same machine must still see it, and their session must pick it up. So the sync agent appends
 * one line here per change — what happened, in Relay's own words, and which kind of connection it was — and every
 * running `relay` terminal watches the file, shows each new line once as a status line, and reloads what the kind
 * names: sign-ins for a provider, the MCP servers for an MCP change. Environment variables need no reload: the kernel
 * reads the store again before each cell.
 *
 * A notice never holds a secret, a path or a URL: it is the ack's own sentence ("relayevals.com: OpenAI key saved and
 * working"). The file is kept short; only the newest lines matter, since a terminal shows only what arrives while it
 * runs.
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, type FSWatcher, mkdirSync, readFileSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "../../utils/atomic-write.js";

export type NoticeKind = "provider" | "mcp" | "env";

export interface ConnectionNotice {
	id: string;
	at: string;
	kind: NoticeKind;
	text: string;
}

export const NOTICES_FILE = "notices.jsonl";
const MAX_LINES = 200;
const KEEP_LINES = 100;
const MAX_TEXT = 300;
const POLL_MS = 1_000;

export function noticesPath(agentDir: string): string {
	return join(agentDir, NOTICES_FILE);
}

function oneLine(text: string): string {
	const line = text
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	return line.length <= MAX_TEXT ? line : `${line.slice(0, MAX_TEXT - 1)}…`;
}

/** Appends one notice. Never throws: a change that was applied stays applied whether or not a terminal hears of it. */
export function appendNotice(agentDir: string, notice: { kind: NoticeKind; text: string; now?: number }): void {
	try {
		mkdirSync(agentDir, { recursive: true });
		const record: ConnectionNotice = {
			id: randomBytes(6).toString("hex"),
			at: new Date(notice.now ?? Date.now()).toISOString(),
			kind: notice.kind,
			text: oneLine(notice.text),
		};
		const path = noticesPath(agentDir);
		appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
		const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
		if (lines.length > MAX_LINES) writeFileAtomicSync(path, `${lines.slice(-KEEP_LINES).join("\n")}\n`, 0o600);
	} catch {
		// A notice is never worth an error.
	}
}

function readNotice(line: string): ConnectionNotice | undefined {
	try {
		const value: unknown = JSON.parse(line);
		if (!value || typeof value !== "object") return undefined;
		const { id, at, kind, text } = value as Record<string, unknown>;
		if (typeof id !== "string" || typeof at !== "string" || typeof text !== "string") return undefined;
		if (kind !== "provider" && kind !== "mcp" && kind !== "env") return undefined;
		return { id, at, kind, text: oneLine(text) };
	} catch {
		return undefined;
	}
}

/** Every notice in the file, oldest first. */
export function readNotices(agentDir: string): ConnectionNotice[] {
	try {
		return readFileSync(noticesPath(agentDir), "utf8")
			.split("\n")
			.filter(Boolean)
			.flatMap((line) => readNotice(line) ?? []);
	} catch {
		return [];
	}
}

export interface NoticeWatcher {
	/** Looks at the file now rather than at the next tick. */
	check(): void;
	close(): void;
}

/**
 * Calls `onNotice` once for each notice appended after this call, in order. What the file already held is taken as
 * seen. Both a watch and a one-second poll, since a watch never fires on some file systems.
 */
export function watchNotices(
	agentDir: string,
	onNotice: (notice: ConnectionNotice) => void,
	options: { pollMs?: number } = {},
): NoticeWatcher {
	const path = noticesPath(agentDir);
	const seen = new Set(readNotices(agentDir).map((notice) => notice.id));
	let stamp = stampOf(path);
	let closed = false;
	const check = () => {
		if (closed) return;
		const now = stampOf(path);
		if (now === stamp) return;
		stamp = now;
		for (const notice of readNotices(agentDir)) {
			if (seen.has(notice.id)) continue;
			seen.add(notice.id);
			try {
				onNotice(notice);
			} catch {
				// One bad listener must not stop the others or the watch.
			}
		}
	};
	const timer = setInterval(check, options.pollMs ?? POLL_MS);
	timer.unref?.();
	let watcher: FSWatcher | undefined;
	try {
		if (existsSync(agentDir)) {
			watcher = watch(agentDir, { persistent: false }, (_event, file) => {
				if (!file || file === NOTICES_FILE) check();
			});
			watcher.on("error", () => {
				watcher?.close();
				watcher = undefined;
			});
		}
	} catch {
		// The poll alone, then.
	}
	return {
		check,
		close(): void {
			closed = true;
			clearInterval(timer);
			watcher?.close();
		},
	};
}

function stampOf(path: string): string {
	try {
		const stats = statSync(path);
		return `${stats.mtimeMs}:${stats.size}`;
	} catch {
		return "none";
	}
}
