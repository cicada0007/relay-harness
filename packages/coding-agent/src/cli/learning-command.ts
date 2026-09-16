/**
 * `relay learning` (D-56): what refine has learned on this machine, and a person's hand on it. Entries can be read,
 * snapshotted, restored and removed one at a time, and automatic refinement turned off and on.
 */

import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import {
	forgetLearningEntry,
	type LearningEntryView,
	type LearningSnapshot,
	learningHistory,
	listLearning,
	listLearningSnapshots,
	restoreLearningSnapshot,
	snapshotLearning,
} from "../core/refinement/learning-store.js";
import { SettingsManager } from "../core/settings-manager.js";

const KINDS: readonly LearningEntryView["kind"][] = ["prompt", "memory", "skill", "subagent"];
const HISTORY_LIMIT = 20;
const MAX_CONTENT_COLUMN = 100;

/** Runs `relay learning <list|history|snapshot|snapshots|restore|forget|pause|resume>`. Returns the process exit code. */
export async function runLearningCommand(args: string[], cwd = process.cwd()): Promise<number> {
	const [subcommand, ...rest] = args;
	const { values, positionals } = parseArgs({
		args: rest,
		strict: true,
		allowPositionals: true,
		options: { json: { type: "boolean" } },
	});
	const json = values.json === true;
	const usage = (shape: string) => new Error(`Usage: ${APP_NAME} learning ${shape}`);
	if (json && subcommand !== "list" && subcommand !== "history") {
		throw new Error("--json is for learning list and learning history.");
	}
	switch (subcommand) {
		case "list": {
			if (positionals.length > 0) throw usage("list [--json]");
			const { statePath, entries } = await listLearning();
			if (json) {
				console.log(JSON.stringify({ statePath, entries }, null, 2));
				return 0;
			}
			console.log(`${entries.length === 1 ? "1 entry" : `${entries.length} entries`} in ${statePath}`);
			for (const entry of entries) {
				console.log(`  ${entry.kind.padEnd(9)}${entry.id}  ${entry.title}`);
				console.log(`           ${oneLine(entry.content)}`);
			}
			return 0;
		}
		case "history": {
			if (positionals.length > 0) throw usage("history [--json]");
			const history = await learningHistory(undefined, HISTORY_LIMIT);
			if (json) {
				console.log(JSON.stringify(history, null, 2));
				return 0;
			}
			if (history.length === 0) {
				console.log("No refinement has been recorded yet.");
				return 0;
			}
			for (const item of history) {
				console.log(
					`${item.id}  ${item.edits === 1 ? "1 edit" : `${item.edits} edits`}${item.rollbackOf ? `, rolls back ${item.rollbackOf}` : ""}  ${item.summary ?? ""}`,
				);
				// No run records whether a refinement helped, so only what it expected is shown.
				if (item.expectedOutcome) console.log(`  expected: ${oneLine(item.expectedOutcome)}`);
			}
			return 0;
		}
		case "snapshot": {
			const snapshot = await snapshotLearning(undefined, positionals.join(" "));
			console.log(
				`Snapshot ${describeSnapshot(snapshot)}. Restore it with ${APP_NAME} learning restore ${snapshot.id}.`,
			);
			return 0;
		}
		case "snapshots": {
			if (positionals.length > 0) throw usage("snapshots");
			const snapshots = await listLearningSnapshots();
			if (snapshots.length === 0) {
				console.log(`No snapshots yet. Take one with ${APP_NAME} learning snapshot [label].`);
			}
			for (const snapshot of snapshots) {
				console.log(`  ${describeSnapshot(snapshot)}`);
			}
			return 0;
		}
		case "restore": {
			const [id, ...extra] = positionals;
			if (!id || extra.length > 0) throw usage("restore <id>");
			const { restored, backup } = await restoreLearningSnapshot(id);
			console.log(
				`Restored snapshot ${describeSnapshot(restored)}. What it replaced is snapshot ${backup.id}; restore that to undo this.`,
			);
			return 0;
		}
		case "forget": {
			const [kind, id, ...extra] = positionals;
			const known = KINDS.find((candidate) => candidate === kind);
			if (!known || !id || extra.length > 0) throw usage(`forget <${KINDS.join("|")}> <id>`);
			await forgetLearningEntry(known, id);
			console.log(`Removed ${known} ${id}. Sessions that start from now on no longer see it.`);
			return 0;
		}
		case "pause":
		case "resume": {
			if (positionals.length > 0) throw usage(subcommand);
			const settings = SettingsManager.create(cwd, getAgentDir());
			settings.setAutoRefineEnabled(subcommand === "resume");
			await settings.flush();
			const [failed] = settings.drainErrors("global");
			if (failed) {
				throw new Error(`The setting was not saved: ${failed.error.message}`);
			}
			console.log(
				subcommand === "pause"
					? `Automatic refinement is off. What was learned stays in use; turn it back on with ${APP_NAME} learning resume.`
					: "Automatic refinement is on.",
			);
			return 0;
		}
		default:
			throw new Error(subcommand ? `Unknown learning command: ${subcommand}` : "Missing learning command.");
	}
}

function describeSnapshot(snapshot: LearningSnapshot): string {
	const entries = snapshot.entries === 1 ? "1 entry" : `${snapshot.entries} entries`;
	return `${snapshot.id} (${entries}, ${new Date(snapshot.createdAt).toISOString()}${snapshot.label ? `, ${snapshot.label}` : ""})`;
}

function oneLine(text: string): string {
	const line = text.replace(/\s+/gu, " ").trim();
	return line.length > MAX_CONTENT_COLUMN ? `${line.slice(0, MAX_CONTENT_COLUMN - 3)}...` : line;
}
