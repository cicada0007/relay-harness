/**
 * Adding a repository from `relay panel` (D-54): the same preparation `relay queue run` does on first use, run as a
 * job the page follows, because trying each detected command can take minutes.
 */

import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { defaultBaseBranch, QueueStore, queueDirFor, type RepoIdentity, resolveRepoIdentity } from "@relay/supervisor";
import { prepareBlueprint } from "../core/queue/control.js";
import type { RepoJobView } from "./api-types.js";

const MAX_JOB_LINES = 200;

export function expandPath(input: string): string {
	const trimmed = input.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
	return isAbsolute(trimmed) ? resolve(trimmed) : resolve(homedir(), trimmed);
}

/** Opens (creating when new) the queue for the repository at `path`, as `relay queue` does. */
export async function openRepositoryQueue(
	home: string,
	path: string,
): Promise<{ identity: RepoIdentity; dir: string; store: QueueStore; baseBranch: string }> {
	let identity: RepoIdentity;
	try {
		identity = await resolveRepoIdentity(path);
	} catch {
		throw new Error(`${path} is not inside a git repository.`);
	}
	const dir = queueDirFor(home, identity);
	const baseBranch = await defaultBaseBranch(identity.path);
	const store = await QueueStore.init(dir, { repo: identity, baseBranch });
	return { identity, dir, store, baseBranch };
}

export class RepoJobs {
	private readonly jobs = new Map<string, { view: RepoJobView; abort: AbortController }>();

	constructor(private readonly home: string) {}

	start(input: string): RepoJobView {
		const path = expandPath(input);
		if (!input.trim()) {
			throw new Error("Enter the folder of a git repository.");
		}
		if (!existsSync(path) || !statSync(path).isDirectory()) {
			throw new Error(`${path} is not a folder on this machine.`);
		}
		for (const job of this.jobs.values()) {
			if (job.view.path === path && job.view.phase === "working") {
				return { ...job.view, lines: [...job.view.lines] };
			}
		}
		const id = randomBytes(9).toString("base64url");
		const job = { view: { id, path, phase: "working", lines: [] } as RepoJobView, abort: new AbortController() };
		this.jobs.set(id, job);
		const log = (line: string) => {
			job.view.lines.push(line);
			if (job.view.lines.length > MAX_JOB_LINES) job.view.lines.shift();
		};
		void (async () => {
			try {
				const opened = await openRepositoryQueue(this.home, path);
				const key = `${opened.identity.owner}/${opened.identity.name}`;
				job.view.queueKey = key;
				log(`queue ready for ${opened.identity.github ?? opened.identity.path} (base ${opened.baseBranch})`);
				const prepared = await prepareBlueprint({
					identity: opened.identity,
					queueDir: opened.dir,
					baseBranch: opened.baseBranch,
					signal: job.abort.signal,
					log,
				});
				if (prepared.written) {
					job.view.blueprintWritten = prepared.written;
					log(`wrote ${prepared.written}; it is not committed`);
				} else {
					log("the repository already has a blueprint");
				}
				for (const warning of prepared.warnings) {
					log(warning);
				}
				for (const omitted of prepared.omitted) {
					log(`left out of ${omitted.field}: ${omitted.command} ${omitted.reason}`);
				}
				const gates = [...prepared.blueprint.test, ...prepared.blueprint.lint, ...prepared.blueprint.build];
				if (gates.length === 0) {
					job.view.phase = "failed";
					job.view.message =
						"No test, lint or build command passed, so no task could be verified. Add one to .relay/blueprint.yaml.";
					return;
				}
				job.view.phase = "done";
			} catch (error) {
				job.view.phase = "failed";
				job.view.message = error instanceof Error ? error.message : String(error);
			}
		})();
		return { ...job.view, lines: [...job.view.lines] };
	}

	current(id: string): RepoJobView | undefined {
		const job = this.jobs.get(id);
		return job ? { ...job.view, lines: [...job.view.lines] } : undefined;
	}

	dispose(): void {
		for (const job of this.jobs.values()) {
			job.abort.abort();
		}
	}
}
