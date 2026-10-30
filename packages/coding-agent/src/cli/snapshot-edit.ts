/**
 * `relay snapshot --add <pkg>` and `relay snapshot --allow-failing [test …]` (E6 of the redesign, D-100's amendment of
 * 30 Oct 2026): the two changes an honest stop asks a person for, written into the repository's blueprint
 * (`.relay/blueprint.yaml`) so every machine and every later task reads the same:
 *
 *   relay snapshot --add webkit            the snapshot installs it (a Playwright browser, or an apt-get package)
 *   relay snapshot --allow-failing         the tests the snapshot found failing on main are allowed to fail
 *   relay snapshot --allow-failing "<t>"   that test is allowed to fail (its name, or part of it)
 *
 * Adding a package changes the setup the blueprint gives, so the next task (or `relay snapshot --rebuild`) makes the
 * snapshot again with it; allowed failures change it too, so the snapshot is tried again with them allowed. Both add
 * to what is there and never take anything out. Nothing is committed: the change is the person's to keep.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
	addBlueprintEntries,
	BLUEPRINT_PATH,
	queueDirFor,
	type RepoIdentity,
	resolveRepoIdentity,
	writeBlueprint,
} from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../config.js";
import { PLAYWRIGHT_BROWSERS } from "../core/meta/stop.js";
import { isPackageName } from "../core/meta/understand/machines.js";
import { readSnapshotRecord } from "../core/meta/understand/snapshot.js";

export interface SnapshotEditOptions {
	print?: (line: string) => void;
	/** Where the queue's records are; this machine's queue folder for the repository unless given. */
	queueDir?: string;
}

/** Whether `relay snapshot`'s words ask to change the snapshot rather than look at it. */
export function isSnapshotEdit(args: readonly string[]): boolean {
	return args.some((arg) => arg === "--add" || arg.startsWith("--add=") || arg === "--allow-failing");
}

export async function runSnapshotEdit(
	args: string[],
	cwd = process.cwd(),
	options: SnapshotEditOptions = {},
): Promise<number> {
	const print = options.print ?? ((line: string) => console.log(line));
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: {
			add: { type: "string", multiple: true },
			"allow-failing": { type: "boolean" },
			json: { type: "boolean" },
		},
	});
	const adding = values.add ?? [];
	const allowing = values["allow-failing"] === true;
	if (positionals.length > 0 && !allowing) {
		throw new Error(`Usage: ${APP_NAME} snapshot --add <package> | --allow-failing [test ...]`);
	}
	let identity: RepoIdentity;
	try {
		identity = await resolveRepoIdentity(cwd);
	} catch {
		throw new Error(`${cwd} is not inside a git repository. Run it inside the repository to change.`);
	}
	const file = join(identity.path, BLUEPRINT_PATH);
	if (!existsSync(file)) {
		throw new Error(
			`This repository has no blueprint yet (${BLUEPRINT_PATH}). The first ${APP_NAME} queue run sets one up; then run this again.`,
		);
	}
	const bad = adding.find((name) => !PLAYWRIGHT_BROWSERS.includes(name) && !isPackageName(name));
	if (bad !== undefined) {
		throw new Error(
			`"${bad}" is not a package the snapshot can install: name an apt-get package, or one of ${PLAYWRIGHT_BROWSERS.join(", ")}.`,
		);
	}
	let tests = positionals;
	if (allowing && tests.length === 0) {
		const queueDir = options.queueDir ?? queueDirFor(join(getAgentDir(), "supervisor"), identity);
		tests = [...new Set((readSnapshotRecord(queueDir)?.baseline ?? []).flatMap((each) => each.failing))];
		if (tests.length === 0) {
			throw new Error(
				`The snapshot found no failing tests on main to allow. Name one: ${APP_NAME} snapshot --allow-failing "<test name>".`,
			);
		}
	}
	const before = await readFile(file, "utf8");
	let text = before;
	if (adding.length > 0) text = addBlueprintEntries(text, "system_packages", adding);
	if (tests.length > 0) text = addBlueprintEntries(text, "allowed_failures", tests);
	if (text !== before) await writeBlueprint(identity.path, text);
	if (values.json) {
		print(JSON.stringify({ file: BLUEPRINT_PATH, changed: text !== before, added: adding, allowed: tests }, null, 2));
		return 0;
	}
	if (text === before) {
		print(
			`${BLUEPRINT_PATH} already has ${adding.length > 0 && tests.length === 0 ? "it" : "them"}; nothing changed.`,
		);
		return 0;
	}
	if (adding.length > 0) {
		print(`Added ${adding.join(", ")} to the snapshot in ${BLUEPRINT_PATH}.`);
	}
	if (tests.length > 0) {
		print(
			`Allowed ${tests.length === 1 ? "1 failing test" : `${tests.length} failing tests`} in ${BLUEPRINT_PATH}; every proof that relies on them lists them:`,
		);
		for (const test of tests) print(`  ${test}`);
	}
	print(`The next task makes the snapshot again with it, or run ${APP_NAME} snapshot --rebuild now.`);
	print("Commit the blueprint to keep it for everyone.");
	return 0;
}
