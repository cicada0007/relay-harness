/**
 * THE SANDBOX NUMBERS A SNAPSHOT CARRIES (PRO-03, DASHBOARD §5 Sandboxes). relayevals.com keeps each repository's
 * sandbox templates as SHA-256 digests only (D-50): which repository, and which template key. To say whether a stored
 * template is still the one this machine would use, the site needs this machine's CURRENT key for each queue; to say
 * what the minutes buy, it needs how often checks ran in a sandbox and how often they fell back to this machine.
 *
 * READ ONLY, AND LOCAL ONLY. The key is `templateKey` from the sandbox check runner, the same function a check calls,
 * over the same inputs an unattended run's early build uses (`core/queue/sandbox-image.ts`): the blueprint's
 * `initialize`, working directory and runtime, and the lockfiles at the base branch's commit. It reads git on this
 * machine and nothing else: no broker, no sandbox, no fetch. The base branch is read as it stands, never fetched, so
 * the key is "as this machine last saw the base"; the next run fetches first, and builds when the key moved.
 *
 * NUMBERS ONLY (D-57). Each entry is the queue's key (already the snapshot's own `queues[].key`), a hex digest, an
 * enum saying why there is no digest, and three counts from the run logs' `check.sandbox` and `check.fallback`
 * events. A fallback's reason is text (it can name secrets, environment variables or services), so it stays on the
 * machine, in the run report.
 */

import { commitOf, loadBlueprint, type QueueCommands } from "@relay/supervisor";
import type { PanelState } from "../../panel/state.js";
import { templateKey } from "../sandbox/check-runner.js";
import type { SnapshotExtension } from "./extensions.js";
import type { FleetSnapshot } from "./snapshot.js";

/** How far back the counts reach. */
export const SANDBOX_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Keys already worked out, by their inputs. A commit never changes, so an entry never goes stale; the cap bounds it. */
const MAX_KEYS_KEPT = 200;

/** Why a queue has no template key: no blueprint yet, the base branch is not on this machine, or the blueprint is broken. */
export type FleetTemplateKeyMissing = "no_blueprint" | "no_base" | "unreadable";

export interface FleetSandboxQueue {
	/** The queue, as the snapshot's `queues[].key` names it. */
	key: string;
	/** The template key a sandboxed check of the base branch would ask the broker for now: 64 hex characters. */
	templateKey?: string;
	/** Why `templateKey` is absent. */
	keyMissing?: FleetTemplateKeyMissing;
	/** Checks that ran in a Relay sandbox in the window. */
	sandboxed: number;
	/** Checks that wanted a sandbox and ran on this machine instead ("local, not sandboxed"). */
	fellBack: number;
	/** Of `fellBack`, those because the sandbox minutes were used up. */
	quotaExhausted: number;
}

export interface FleetSandbox {
	/** The window the counts cover, in days. */
	days: number;
	queues: FleetSandboxQueue[];
}

/** The sandbox block for the queues the snapshot carries, in their order. */
export async function fleetSandbox(state: PanelState, keys: readonly string[], now: number): Promise<FleetSandbox> {
	const since = now - SANDBOX_WINDOW_DAYS * DAY_MS;
	const queues: FleetSandboxQueue[] = [];
	for (const key of keys) {
		queues.push({ key, ...(await currentTemplateKey(state, key)), ...(await checkCounts(state, key, since)) });
	}
	return { days: SANDBOX_WINDOW_DAYS, queues };
}

/**
 * The block as an extension (extensions.ts): relayevals.com takes it from PRO-03 on, and a site from before that
 * refuses a snapshot that carries it, so the sync sends the snapshot again without it and keeps syncing the rest.
 */
export const SANDBOX_EXTENSION: SnapshotExtension = {
	name: "sandbox",
	fields: ["sandbox"],
	strip(snapshot: FleetSnapshot): void {
		delete snapshot.sandbox;
	},
};

/** Keeps the entries of the queues still in the snapshot, after `fitSnapshot` dropped whole queues to fit. */
export function sandboxOfKeptQueues(sandbox: FleetSandbox, keys: readonly string[]): FleetSandbox {
	const kept = new Set(keys);
	return { ...sandbox, queues: sandbox.queues.filter((queue) => kept.has(queue.key)) };
}

/* ────────────────────────────────────────────────────────────────────────────
   THE CURRENT TEMPLATE KEY
   ──────────────────────────────────────────────────────────────────────────── */

const keysKept = new Map<string, string>();

async function currentTemplateKey(
	state: PanelState,
	key: string,
): Promise<Pick<FleetSandboxQueue, "templateKey" | "keyMissing">> {
	const file = await state.readQueueFile(key);
	if (!file) return { keyMissing: "no_blueprint" };
	const repo = file.repo.path;
	let blueprint: Awaited<ReturnType<typeof loadBlueprint>>;
	try {
		blueprint = await loadBlueprint(repo);
	} catch {
		return { keyMissing: "unreadable" };
	}
	if (!blueprint) return { keyMissing: "no_blueprint" };
	const head = await commitOf(repo, file.baseBranch);
	if (!head) return { keyMissing: "no_base" };
	// The fields `templateKey` reads, as a queue run passes them (`runCommands` in cli/queue-command.ts).
	const commands: QueueCommands = {
		initialize: blueprint.initialize,
		maintenance: blueprint.maintenance,
		gates: [],
		...(blueprint.workingDirectory ? { workingDirectory: blueprint.workingDirectory } : {}),
	};
	const inputs = JSON.stringify([
		repo,
		head,
		commands.initialize,
		commands.workingDirectory ?? "",
		blueprint.runtime ?? "",
	]);
	const known = keysKept.get(inputs);
	if (known) return { templateKey: known };
	const computed = await templateKey(repo, head, commands, blueprint.runtime);
	if (keysKept.size >= MAX_KEYS_KEPT) {
		const oldest = keysKept.keys().next().value;
		if (oldest !== undefined) keysKept.delete(oldest);
	}
	keysKept.set(inputs, computed);
	return { templateKey: computed };
}

/* ────────────────────────────────────────────────────────────────────────────
   WHERE CHECKS RAN
   ──────────────────────────────────────────────────────────────────────────── */

/**
 * Checks in the window, from the run logs. The supervisor writes `check.sandbox` for a check that ran in a sandbox and
 * `check.fallback` for one that wanted a sandbox and ran here (D-50). A machine with sandbox checks off, or not signed
 * in, writes neither: its checks never wanted a sandbox.
 */
async function checkCounts(
	state: PanelState,
	key: string,
	since: number,
): Promise<Pick<FleetSandboxQueue, "sandboxed" | "fellBack" | "quotaExhausted">> {
	const counts = { sandboxed: 0, fellBack: 0, quotaExhausted: 0 };
	for (const run of await state.runs(key)) {
		if ((run.finishedAt ?? Number.POSITIVE_INFINITY) < since) continue;
		for (const event of await state.runEvents(key, run.id)) {
			if (event.type !== "check.sandbox" && event.type !== "check.fallback") continue;
			// D-69: a check that fell back from the team's own runner never wanted a sandbox.
			if (event.type === "check.fallback" && event.runner !== undefined) continue;
			const at = Date.parse(event.ts);
			if (!Number.isFinite(at) || at < since) continue;
			if (event.type === "check.sandbox") {
				counts.sandboxed++;
			} else {
				counts.fellBack++;
				if (event.quotaExhausted === true) counts.quotaExhausted++;
			}
		}
	}
	return counts;
}
