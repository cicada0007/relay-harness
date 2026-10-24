/**
 * THE GITHUB BLOCK OF THE SNAPSHOT (D-102): where each issue relayevals.com handed this machine stands, so the site can
 * say it on the issue.
 *
 * Sent only while GitHub tasks are on here (`RELAY_GITHUB_TASKS`), and a block that is there is also how the site
 * knows this machine takes them: with the switch off there is no block, and the site never hands this machine an
 * issue.
 *
 * IDS, A STATE, A LINK AND RELAY'S WORDS (D-57). Each task is the ref the site made, `working`, `opened` with its pull
 * request's link, or `stopped` with why, as one line with anything that looks like a path, a key or an email address
 * replaced by "…". Never the issue's title or text, the repository's folder, the queue or the branch.
 *
 * An extension (`fleet/extensions.ts`): a site that does not take the block yet refuses it, and the sync goes on
 * without it for an hour.
 */

import type { SnapshotExtension } from "../../fleet/extensions.js";
import type { FleetSnapshot } from "../../fleet/snapshot.js";
import { type GitHubTaskRecord, readGitHubTasks } from "./records.js";

export interface FleetGitHubTask {
	ref: string;
	state: "working" | "opened" | "stopped";
	pullRequest?: string;
	reason?: string;
}

export interface FleetGitHub {
	tasks: FleetGitHubTask[];
}

/** One line, at most `max` characters, with path-like words, keys and emails replaced: `sanitizeLine`, handed in. */
export type CleanLine = (text: string, max: number) => string;

const PULL_REQUEST = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/[0-9]{1,10}$/u;

export function fleetGitHubTask(record: GitHubTaskRecord, clean: CleanLine): FleetGitHubTask {
	if (record.state === "opened" && record.pullRequest && PULL_REQUEST.test(record.pullRequest)) {
		return { ref: record.ref, state: "opened", pullRequest: record.pullRequest };
	}
	if (record.state === "stopped" || record.state === "opened") {
		return {
			ref: record.ref,
			state: "stopped",
			reason: clean(record.reason ?? "Relay stopped.", 300) || "Relay stopped.",
		};
	}
	return { ref: record.ref, state: "working" };
}

/** The block, newest first. A file that cannot be read sends an empty list, never a failed sync. */
export async function readFleetGitHub(agentDir: string, clean: CleanLine): Promise<FleetGitHub> {
	try {
		return { tasks: (await readGitHubTasks(agentDir)).slice(0, 50).map((record) => fleetGitHubTask(record, clean)) };
	} catch {
		return { tasks: [] };
	}
}

export const GITHUB_EXTENSION: SnapshotExtension = {
	name: "github",
	fields: ["github"],
	strip(snapshot: FleetSnapshot) {
		delete snapshot.github;
	},
};
