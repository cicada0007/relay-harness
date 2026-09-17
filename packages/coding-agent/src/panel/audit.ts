/**
 * The local audit log (D-54): one line per control action taken from `relay panel`, each carrying the SHA-256 of the
 * line before it, so an edited or removed line shows. Tamper-evident, not tamper-proof: whoever can write the file
 * can rebuild the chain.
 */

import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";

export interface AuditEntry {
	at: string;
	actor: string;
	action: string;
	target?: string;
	detail?: Record<string, unknown>;
	prev: string;
	hash: string;
}

const GENESIS = "0".repeat(64);

/** Where the panel, and the commands `relay remote` applies, keep the audit log. */
export function panelAuditFile(agentDir: string): string {
	return join(agentDir, "audit.jsonl");
}

export class AuditLog {
	private last: Promise<string> | undefined;

	constructor(readonly file: string) {}

	async append(action: string, target?: string, detail?: Record<string, unknown>): Promise<AuditEntry> {
		const previous = this.last ?? this.readLastHash();
		const next = previous.then(async (prev) => {
			const body = {
				at: new Date().toISOString(),
				actor: actorName(),
				action,
				...(target ? { target } : {}),
				...(detail ? { detail } : {}),
				prev,
			};
			const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
			const entry: AuditEntry = { ...body, hash };
			await mkdir(dirname(this.file), { recursive: true });
			await appendFile(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
			return entry;
		});
		this.last = next.then(
			(entry) => entry.hash,
			() => this.readLastHash(),
		);
		return next;
	}

	/** The newest entries first, and whether every line's chain holds. */
	async read(limit = 200): Promise<{ entries: AuditEntry[]; intact: boolean }> {
		const lines = (await readFile(this.file, "utf8").catch(() => ""))
			.split("\n")
			.filter((line) => line.trim().length > 0);
		const entries: AuditEntry[] = [];
		let prev = GENESIS;
		let intact = true;
		for (const line of lines) {
			let entry: AuditEntry;
			try {
				entry = JSON.parse(line) as AuditEntry;
			} catch {
				intact = false;
				continue;
			}
			const { hash, ...body } = entry;
			if (entry.prev !== prev || createHash("sha256").update(JSON.stringify(body)).digest("hex") !== hash) {
				intact = false;
			}
			prev = hash;
			entries.push(entry);
		}
		return { entries: entries.reverse().slice(0, limit), intact };
	}

	private async readLastHash(): Promise<string> {
		const lines = (await readFile(this.file, "utf8").catch(() => "")).trim().split("\n");
		const last = lines.at(-1);
		if (!last) return GENESIS;
		try {
			const hash = (JSON.parse(last) as { hash?: unknown }).hash;
			return typeof hash === "string" ? hash : GENESIS;
		} catch {
			return GENESIS;
		}
	}
}

function actorName(): string {
	try {
		return userInfo().username;
	} catch {
		return "unknown";
	}
}
