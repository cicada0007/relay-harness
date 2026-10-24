/**
 * WHERE EVERY ARM STARTS (D-98, amended in round 3 on 25 Oct 2026): from the same runnable snapshot.
 *
 * Understand (D-100) makes one runnable snapshot per repository (`Runnable`: its E2B snapshot, its setup, its checks,
 * its folder) and keeps its record beside the queue (`runnable.json`). Every arm and every check of a task starts from
 * it when it is current:
 *
 * - **An arm in E2B** starts its sandbox from the snapshot (`snapshotId`), whose setup is already done, when it was made
 *   in the person's own E2B account; never one of Relay's sandboxes, which an attempt cannot start from (D-100).
 * - **The verifier's E2B check machine** starts each check's sandbox from it too.
 * - **An arm's copy on this machine** is set up with the snapshot's own setup commands (`setup`) instead of the queue
 *   working them out again.
 *
 * Current means: the profile names the snapshot the repository's record has now, and the files that decide its setup
 * are the same at the attempt's base commit as where it was made (`staleReason`). Otherwise, or with no snapshot at all,
 * the arms start as the queue readies a task (D-89's template in E2B, `initialize` and `maintenance` here), and why is
 * said once in the run's log. Whether this machine still keeps the snapshot is asked where a sandbox starts
 * (`E2BTasks.openAt`, `E2BTasks.checksFrom`).
 */

import type { Runnable, TaskProfile } from "../types.js";
import { setupFingerprint } from "../understand/recipe.js";
import { readSnapshotRecord, staleReason } from "../understand/snapshot.js";

/** Where an attempt's arms start. */
export interface ArmStart {
	/** The profile the arms and the verifier are given: its snapshot and setup only while they are current. */
	profile: TaskProfile;
	/** The snapshot an arm in E2B and the verifier's E2B checks start from, when it is current. */
	snapshotId?: string;
	/** The setup an arm's copy on this machine gets, from the snapshot, when it is current. */
	setup?: string[];
	/** Where that setup runs, relative to the repository's root, when not at the root. */
	workingDirectory?: string;
	/** Why the arms start as the queue readies a task instead, in plain words, when they do. */
	why?: string;
}

/** Where the arms of an attempt from `baseCommit` start, from its profile and the repository's snapshot record. */
export async function armStartFor(input: {
	profile: TaskProfile;
	/** The queue's folder, where the snapshot's record is kept. */
	queueDir: string;
	/** The main checkout. */
	repo: string;
	baseCommit: string;
}): Promise<ArmStart> {
	const { profile } = input;
	const runnable = profile.runnable;
	if (!runnable.snapshotId && !runnable.setup) {
		return {
			profile,
			why: `there is no runnable snapshot of this repository to start from${runnable.why ? ` (${runnable.why})` : ""}`,
		};
	}
	const plain = withoutSnapshot(profile);
	const record = readSnapshotRecord(input.queueDir);
	if (!record?.ok) {
		return { profile: plain, why: "the repository's runnable snapshot is no longer kept beside its queue" };
	}
	if (runnable.snapshotId && record.snapshotId !== runnable.snapshotId) {
		return {
			profile: plain,
			why: `the snapshot this attempt was planned with (${runnable.snapshotId}) is no longer the repository's${record.snapshotId ? ` (it is ${record.snapshotId} now)` : ""}`,
		};
	}
	let stale: string | undefined;
	try {
		stale = staleReason(record, await setupFingerprint(input.repo, input.baseCommit, record.workingDirectory));
	} catch (error) {
		stale = `what decides its setup could not be read at this attempt's commit (${error instanceof Error ? error.message : String(error)})`;
	}
	if (stale) {
		return {
			profile: plain,
			why: `the runnable snapshot was made at commit ${record.commit.slice(0, 12)} and is out of date for this attempt: ${stale}`,
		};
	}
	return {
		profile,
		...(runnable.snapshotId ? { snapshotId: runnable.snapshotId } : {}),
		...(runnable.setup ? { setup: [...runnable.setup] } : {}),
		...(runnable.workingDirectory ? { workingDirectory: runnable.workingDirectory } : {}),
	};
}

/** The profile without its snapshot and setup: its checks and verdict stand, the arms start as the queue readies one. */
export function withoutSnapshot(profile: TaskProfile): TaskProfile {
	const { snapshotId: _snapshot, setup: _setup, ...runnable } = profile.runnable;
	return { ...profile, runnable: runnable as Runnable };
}

/** The run's line for where an attempt's arms start. */
export function armStartLine(taskId: string, start: ArmStart): string {
	if (start.why) return `${taskId}'s attempts start as the queue readies a task: ${start.why}`;
	const where = [
		start.snapshotId ? `in E2B from the repository's runnable snapshot ${start.snapshotId}` : undefined,
		start.setup
			? `on this machine with its setup${start.setup.length > 0 ? ` (${start.setup.map((command) => `\`${command}\``).join(", ")})` : ", which has no commands"}`
			: undefined,
	].filter((part): part is string => part !== undefined);
	return `${taskId}'s attempts start from the same runnable snapshot: ${where.join(", and ")}`;
}
