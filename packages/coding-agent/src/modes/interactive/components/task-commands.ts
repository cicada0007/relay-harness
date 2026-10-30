/**
 * `/queue`, `/open`, `/snapshot` (C11 and T18's palette; match the canvas, 30 Oct 2026). Each is the shell verb of the
 * same name, run in the chat:
 *
 * - `/queue <what>` hands a task to Relay and keeps going: it is added to this repository's queue, as `relay queue add`
 *   does (the plan's gate first), and not started here; the queue's run picks it up. With no words it asks for them.
 * - `/open [task]` is `relay open`: the task's pull request in the browser.
 * - `/snapshot` is `relay snapshot`: build or check the sandbox snapshot.
 */

import { join } from "node:path";
import { defaultBaseBranch, QueueStore, queueDirFor, resolveRepoIdentity } from "@relay/supervisor";
import { getAgentDir } from "../../../config.js";
import { checkQueuePlan } from "../../../core/queue/plan-gate.js";
import type { ChatViewContext } from "./overlay-ports.js";

/** What `/queue` adds through; tests give their own. */
export type QueueAdd = (cwd: string, text: string) => Promise<{ taskId: string; name: string }>;

/** Adds a task to the queue of the repository at `cwd`, not started, as `relay queue add "<text>"` does. */
export const addToQueue: QueueAdd = async (cwd, text) => {
	const agentDir = getAgentDir();
	const home = join(agentDir, "supervisor");
	const repo = await resolveRepoIdentity(cwd).catch(() => {
		throw new Error(`${cwd} is not inside a git repository, so there is no queue to add a task to.`);
	});
	await checkQueuePlan({ agentDir, home, repo, what: "add" });
	const store = await QueueStore.init(queueDirFor(home, repo), {
		repo,
		baseBranch: await defaultBaseBranch(repo.path),
	});
	const { task } = await store.addTask({ title: text, brief: text });
	return { taskId: task.id, name: task.slug };
};

export function runQueueCommand(context: ChatViewContext, args: string, add: QueueAdd = addToQueue): boolean {
	const { host } = context;
	if (!args) {
		host.setEditorText("/queue ");
		return true;
	}
	void add(host.cwd(), args).then(
		(added) => {
			host.showStatus(`Queued ${added.name} · the queue's run picks it up · /status shows it`);
			void host.refreshBoard();
		},
		(error: unknown) => host.showStatus(error instanceof Error ? error.message : String(error)),
	);
	return true;
}

export function runOpenCommand(context: ChatViewContext, args: string): boolean {
	void context.host.runTaskVerb("open", args || undefined);
	return true;
}

export function runSnapshotCommand(context: ChatViewContext, args: string): boolean {
	void context.host.runTaskVerb("snapshot", args || undefined);
	return true;
}
