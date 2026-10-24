/**
 * `relay queue runnable` (D-100): whether this repository's own checks run in a clean machine, what sets it up, which
 * checks pass there, when that was found and whether it is still up to date. `--rebuild` makes it again now.
 *
 *   relay queue runnable [--rebuild] [--json]
 *
 * It exists only while RELAY_META_UNDERSTAND is on.
 */

import { execFile } from "node:child_process";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { defaultBaseBranch, queueDirFor, type RepoIdentity, resolveRepoIdentity } from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../config.js";
import { type MachinesSetup, openE2BMachines } from "../core/meta/understand/machines.js";
import { fastTierModel, type UnderstandModel } from "../core/meta/understand/model.js";
import { setupFingerprint } from "../core/meta/understand/recipe.js";
import {
	RunnableSnapshots,
	readSnapshotRecord,
	recordPath,
	type SnapshotRecord,
	staleReason,
} from "../core/meta/understand/snapshot.js";
import { sandboxRepoKeyOf } from "../core/meta/understand/understand.js";
import { usdText } from "../core/sandbox/e2b-pricing.js";
import { createAgentSessionServices } from "../core/sdk.js";

const execFileAsync = promisify(execFile);

export interface QueueRunnableOptions {
	print?: (line: string) => void;
	/** Where recipes are tried. E2B with E2B_API_KEY unless given. */
	machines?: (input: { repo: string; queueDir: string; projectKey: string }) => Promise<MachinesSetup>;
	/** The fast model for the one repair. The fast tier unless given. */
	model?: UnderstandModel;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
}

export async function runQueueRunnable(
	args: string[],
	cwd = process.cwd(),
	options: QueueRunnableOptions = {},
): Promise<number> {
	const print = options.print ?? ((line: string) => console.log(line));
	const { values } = parseArgs({
		args,
		strict: true,
		allowPositionals: false,
		options: { rebuild: { type: "boolean" }, json: { type: "boolean" } },
	});
	let identity: RepoIdentity;
	try {
		identity = await resolveRepoIdentity(cwd);
	} catch {
		throw new Error(`${cwd} is not inside a git repository. Run it inside the repository to look at.`);
	}
	const agentDir = getAgentDir();
	const env = options.env ?? process.env;
	const queueDir = queueDirFor(join(agentDir, "supervisor"), identity);
	const projectKey = `${identity.owner}/${identity.name}`;
	const base = await defaultBaseBranch(identity.path);
	const commit = await commitOf(identity.path, base);
	const machines =
		options.machines ??
		((input: { repo: string; queueDir: string; projectKey: string }) =>
			openE2BMachines({
				repo: input.repo,
				repoKey: sandboxRepoKeyOf(input.projectKey),
				queueDir: input.queueDir,
				agentDir,
				env,
				log: (line) => print(`  ${line}`),
			}));
	if (values.rebuild) {
		const snapshots = new RunnableSnapshots({
			machines,
			model:
				options.model ??
				fastTierModel({
					services: () => createAgentSessionServices({ cwd: identity.path, agentDir }),
					agentDir,
					env,
				}),
			log: (line) => print(`  ${line}`),
			...(options.now ? { now: options.now } : {}),
		});
		print(`Trying ${base} (${commit.slice(0, 12)}) in a clean machine.`);
		const answer = await snapshots.runnableFor({
			repo: identity.path,
			projectKey,
			commit,
			queueDir,
			budgetLeftUsd: Number.POSITIVE_INFINITY,
			rebuild: true,
		});
		if (!answer.made) {
			print(`It could not be made again: ${answer.runnable.why ?? "no reason was given"}.`);
			const before = readSnapshotRecord(queueDir);
			if (before && !values.json) {
				print("");
				print("What was found before:");
				for (const line of describeRecord(before, undefined)) print(line);
			}
			return 1;
		}
	}
	const record = readSnapshotRecord(queueDir);
	if (!record) {
		if (values.json) {
			print(JSON.stringify({ file: recordPath(queueDir), record: null }, null, 2));
			return 0;
		}
		print("This repository has not been tried in a clean machine yet.");
		print(`The next queue task tries it, or run ${APP_NAME} queue runnable --rebuild.`);
		return 0;
	}
	const files = await setupFingerprint(identity.path, commit, record.workingDirectory);
	const setup =
		record.snapshotId && !values.rebuild ? await machines({ repo: identity.path, queueDir, projectKey }) : undefined;
	const stale = staleReason(record, files, setup && "machines" in setup ? setup.machines : undefined);
	if (values.json) {
		print(
			JSON.stringify(
				{ file: recordPath(queueDir), upToDate: stale === undefined, ...(stale ? { stale } : {}), record },
				null,
				2,
			),
		);
		return 0;
	}
	for (const line of describeRecord(record, stale)) print(line);
	return 0;
}

/** What `relay queue runnable` prints of a record, in plain words. */
export function describeRecord(record: SnapshotRecord, stale: string | undefined): string[] {
	const lines = [
		record.ok
			? `Runs in a clean machine: yes, found ${timeText(record.at)} at commit ${record.commit.slice(0, 12)}.`
			: `Runs in a clean machine: no, found ${timeText(record.at)} at commit ${record.commit.slice(0, 12)}. ${capital(record.why ?? "No reason was kept")}.`,
	];
	if (!record.ok) lines.push("Its tasks still run; their attempts just get no clean checks.");
	lines.push(`Read from: ${record.read}`);
	if (record.workingDirectory) lines.push(`In the folder: ${record.workingDirectory}`);
	if (record.systemPackages.length > 0) lines.push(`System packages: ${record.systemPackages.join(", ")}`);
	lines.push(`Set up with: ${record.setup.length > 0 ? record.setup.join("; ") : "nothing"}`);
	if (record.ok) lines.push(`Checks: ${record.checks.join("; ")}`);
	for (const left of record.leftOut) lines.push(`Left out: ${left.command} (${left.why})`);
	if (record.snapshotId) lines.push(`Snapshot: ${record.snapshotId}`);
	const repair = record.tries.find((each) => each.repair !== undefined);
	if (repair) {
		lines.push(
			record.repaired
				? `Repaired once: ${repair.repair || "the fast model changed the setup"}`
				: `A repair was tried and did not help: ${repair.repair || "the fast model changed the setup"}`,
		);
	}
	lines.push(`It cost: ${usdText(record.costUsd)}`);
	lines.push(
		stale
			? `Out of date: ${stale}. The next queue task makes it again, or run ${APP_NAME} queue runnable --rebuild.`
			: "Up to date: no lockfile or setup file has changed since.",
	);
	return lines;
}

async function commitOf(repo: string, base: string): Promise<string> {
	try {
		const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", "--quiet", `${base}^{commit}`], {
			cwd: repo,
		});
		const commit = stdout.trim();
		if (commit) return commit;
	} catch {
		// Said below.
	}
	throw new Error(`The base branch ${base} has no commit yet, so there is nothing to try.`);
}

function timeText(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })} ${date.toISOString().slice(11, 16)} UTC`;
}

function capital(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}
