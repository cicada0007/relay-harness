/**
 * THE FIRST UNATTENDED RUN BUILDS THE SANDBOX IMAGE (LOGIN_PLAN §3 P3, REPO-10).
 *
 * On a plan with sandbox checks (D-50, D-63), a repository's template used to be built by its first check, which then
 * waited for it — up to the 45 minutes a build may take. An unattended run now starts that same build as it begins, in
 * the background, from the base branch's commit, and does not wait: its checks run on this machine until the template
 * is ready, each saying why. The terminal that starts the run says so once, the first time; the run's log says it
 * whenever a build starts.
 *
 * Nothing about the build itself changes: it is SandboxCheckRunner's own, begun earlier.
 */

import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { baseCommit, type QueueCommands } from "@relay/supervisor";
import type { SandboxCheckRunner } from "../sandbox/check-runner.js";

/** Beside the queue: when this repository's sandbox image was last seen ready. */
export const SANDBOX_IMAGE_FILE = "sandbox-image.json";

/** How long the background build's commands may take, as the gates' own limit (the supervisor's default). */
const TEMPLATE_BUILD_TIMEOUT_MS = 20 * 60 * 1000;

/** Whether a run has seen this repository's sandbox image ready: after that, the terminal no longer announces a build. */
export function sandboxImageSeen(queueDir: string): boolean {
	return existsSync(join(queueDir, SANDBOX_IMAGE_FILE));
}

/** A build going on in the background. `done` settles when it is over, having logged how it went; it never rejects. */
export interface SandboxImageBuild {
	done: Promise<void>;
}

/**
 * Starts the runner's template build in the background from the base branch's commit, without waiting for it.
 * Undefined when there is nothing to build from.
 */
export async function startSandboxImage(input: {
	runner: SandboxCheckRunner;
	repo: string;
	baseBranch: string;
	queueDir: string;
	commands: QueueCommands;
	signal?: AbortSignal;
	log: (line: string) => void;
}): Promise<SandboxImageBuild | undefined> {
	const { log } = input;
	const head = await baseCommit(input.repo, input.baseBranch).catch(() => undefined);
	if (!head) {
		log(`the sandbox image is not built in the background: ${input.baseBranch} could not be found`);
		return undefined;
	}
	const build = input.runner.buildInBackground({
		head,
		commands: input.commands,
		timeoutMs: TEMPLATE_BUILD_TIMEOUT_MS,
		...(input.signal ? { signal: input.signal } : {}),
	});
	const done = build.then(async (outcome) => {
		if (outcome.state === "failed") {
			log(
				`the sandbox image was not built in the background (${outcome.reason}); checks go on as before, and the next one tries again`,
			);
			return;
		}
		if (outcome.built) {
			log("this repository's sandbox image is ready: checks run in Relay sandboxes from here on");
		}
		await writeFile(
			join(input.queueDir, SANDBOX_IMAGE_FILE),
			`${JSON.stringify({ readyAt: new Date().toISOString(), snapshot: outcome.template.snapshotId }, null, "\t")}\n`,
		).catch(() => undefined);
	});
	return { done };
}
