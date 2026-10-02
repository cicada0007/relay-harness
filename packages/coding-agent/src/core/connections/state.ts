/**
 * `<agentDir>/connections.json`: the little the sync agent remembers about connections between syncs.
 *
 * - `builtins`: Linear and Notion added from relayevals.com and not yet signed in. They exist in every Relay, so without
 *   this a machine could not tell "never wanted" from "added, waiting for the sign-in", and the dashboard would either
 *   list them on every machine or lose them until the sign-in finished.
 * - `fingerprint` and `changedAt`: when what the `connections` block says last changed, for "connected 2m ago".
 *
 * Holds no secret and no value.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "../../utils/atomic-write.js";

export interface ConnectionsState {
	builtins: Record<string, { addedAt: string }>;
	fingerprint?: string;
	changedAt?: string;
}

export function connectionsStatePath(agentDir: string): string {
	return join(agentDir, "connections.json");
}

export function readConnectionsState(agentDir: string): ConnectionsState {
	try {
		const path = connectionsStatePath(agentDir);
		if (!existsSync(path)) return { builtins: {} };
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const builtins: ConnectionsState["builtins"] = {};
		if (parsed.builtins && typeof parsed.builtins === "object") {
			for (const [name, value] of Object.entries(parsed.builtins as Record<string, unknown>)) {
				const addedAt = (value as { addedAt?: unknown } | null)?.addedAt;
				if (typeof addedAt === "string") builtins[name] = { addedAt };
			}
		}
		return {
			builtins,
			...(typeof parsed.fingerprint === "string" ? { fingerprint: parsed.fingerprint } : {}),
			...(typeof parsed.changedAt === "string" && Number.isFinite(Date.parse(parsed.changedAt))
				? { changedAt: parsed.changedAt }
				: {}),
		};
	} catch {
		return { builtins: {} };
	}
}

export function writeConnectionsState(agentDir: string, state: ConnectionsState): void {
	try {
		mkdirSync(agentDir, { recursive: true });
		writeFileAtomicSync(connectionsStatePath(agentDir), `${JSON.stringify(state, null, "\t")}\n`);
	} catch {
		// Remembered next time; nothing here is worth failing a sync or a command.
	}
}

export function markBuiltinAdded(agentDir: string, name: string, now: number = Date.now()): void {
	const state = readConnectionsState(agentDir);
	state.builtins[name] = { addedAt: new Date(now).toISOString() };
	writeConnectionsState(agentDir, state);
}

export function forgetBuiltin(agentDir: string, name: string): void {
	const state = readConnectionsState(agentDir);
	if (!(name in state.builtins)) return;
	delete state.builtins[name];
	writeConnectionsState(agentDir, state);
}
