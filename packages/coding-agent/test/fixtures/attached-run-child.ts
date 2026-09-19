/**
 * One queue run for queue-attached-run.test.ts, started the way the panel starts `relay queue run`: by
 * startUnattendedRun, detached, as `<this file> queue run [--attached-to <pid>]`, in the repository, writing to the
 * queue's runs/unattended.log.
 *
 * It is the supervisor on a scratch queue, holding the queue's run lock as `relay queue run` does, and asked to stop the
 * way it is — through stopWhenAsked, on SIGTERM, or once the process it is attached to is gone. Its one attempt waits
 * until the run is stopped, so the test can see where the attempt goes.
 *
 * The queue folder comes from RELAY_TEST_QUEUE_DIR. The repository is the working directory, inside the test's root,
 * where the attempt leaves an `attempt-started` marker.
 */

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { acquireSupervisorLock, QueueStore, type RunRequest, type RunResult, runSupervisor } from "@relay/supervisor";
import { stopWhenAsked } from "../../src/core/queue/control.js";

async function waitToBeStopped({ signal }: RunRequest, root: string): Promise<RunResult> {
	writeFileSync(join(root, "attempt-started"), "");
	// A real attempt keeps the process busy with its session; this one only waits, so something must hold it open.
	const working = setInterval(() => {}, 1000);
	try {
		await new Promise<void>((resolve) => {
			if (signal.aborted) resolve();
			else signal.addEventListener("abort", () => resolve(), { once: true });
		});
	} finally {
		clearInterval(working);
	}
	signal.throwIfAborted();
	return {};
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		args: process.argv.slice(2),
		strict: true,
		allowPositionals: true,
		// startUnattendedRun marks a run tied to nothing as unattended (REPO-10); this fixture runs either way.
		options: { "attached-to": { type: "string" }, "started-unattended": { type: "boolean" } },
	});
	const queueDir = process.env.RELAY_TEST_QUEUE_DIR;
	if (positionals.join(" ") !== "queue run" || !queueDir) {
		throw new Error("Usage: RELAY_TEST_QUEUE_DIR=<queue dir> attached-run-child.ts queue run [--attached-to <pid>]");
	}
	const repo = process.cwd();
	const root = dirname(repo);
	const attachedTo = values["attached-to"] === undefined ? undefined : Number(values["attached-to"]);
	const log = (line: string) => console.log(line);
	const release = await acquireSupervisorLock(queueDir);
	// The panel's run checks for its panel every two seconds; this one checks often, so the test is quick.
	const stop = stopWhenAsked({ log, ...(attachedTo === undefined ? {} : { attachedTo, watchMs: 50 }) });
	try {
		const summary = await runSupervisor({
			repo,
			store: new QueueStore(queueDir),
			runner: { run: (request) => waitToBeStopped(request, root) },
			commands: { initialize: [], maintenance: [], gates: ["true"] },
			worktreesDir: join(root, "worktrees"),
			signal: stop.signal,
			log,
		});
		console.log(`run over: ${JSON.stringify(summary)}`);
	} finally {
		stop.dispose();
		await release();
	}
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
	process.exit(1);
});
