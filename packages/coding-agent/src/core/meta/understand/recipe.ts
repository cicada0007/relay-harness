/**
 * HOW A REPOSITORY IS SET UP AND CHECKED (D-100): the recipe a runnable snapshot is tried with, and the files that
 * decide it.
 *
 * The recipe is what the queue already knows, never a second way of finding it out:
 *
 * - **The blueprint**, when the repository has one (`.relay/blueprint.yaml` in the main checkout, as `relay queue run`
 *   reads it): `initialize` and `maintenance` set it up, and test, lint and build check it.
 * - **Otherwise what its files show**, read by setup's own detection (D-64) from a clean copy of the task's commit:
 *   package.json scripts and the lockfile's package manager, pyproject, requirements, uv and poetry, the Makefile,
 *   Cargo, go.mod, the Gemfile, .NET, task runners and CI workflows.
 *
 * The snapshot is made again only when one of the files that decide the recipe changes: a lockfile, a manifest, a
 * runtime pin, a task runner, a CI workflow or the blueprint. Their git ids at the task's commit are its fingerprint.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	BLUEPRINT_PATH,
	type Blueprint,
	describeDetection,
	detectProject,
	gateCommands,
	LOCKFILES,
	loadBlueprintWithWarnings,
	proposeBlueprint,
} from "@relay/supervisor";

const execFileAsync = promisify(execFile);

/** How to set a project up and check it, before any of it has been tried in a clean machine. */
export interface Recipe {
	/** System packages installed first, with apt-get. Only the repair adds any. */
	systemPackages: string[];
	/** Installs the project in a fresh copy, in order. */
	setup: string[];
	/** Runs the project's own checks, in order. */
	checks: string[];
	/** Where the commands run, relative to the repository root, when not at the root. */
	workingDirectory?: string;
	/** Where the commands came from. */
	from: "blueprint" | "detected";
	/** What was read, in one line: the blueprint's path, or what detection found. */
	read: string;
	/** The blueprint's secret names. Their values never go to a clean machine. */
	secrets: string[];
}

/** The file names, at the root or in the working directory, that decide how a project installs and checks itself. */
const SETUP_FILE_NAMES: ReadonlySet<string> = new Set([
	...LOCKFILES,
	"package.json",
	".npmrc",
	".yarnrc",
	".yarnrc.yml",
	"pnpm-workspace.yaml",
	".nvmrc",
	".node-version",
	".tool-versions",
	"pyproject.toml",
	"Pipfile",
	"setup.py",
	"setup.cfg",
	"tox.ini",
	"uv.toml",
	"poetry.toml",
	".python-version",
	"go.mod",
	"go.work",
	"Cargo.toml",
	"rust-toolchain",
	"rust-toolchain.toml",
	"Gemfile",
	".ruby-version",
	"Rakefile",
	"global.json",
	"Makefile",
	"GNUmakefile",
	"justfile",
	"Justfile",
	".justfile",
	"Taskfile.yml",
	"Taskfile.yaml",
]);

/** Whether a file at the root decides the recipe: a name above, or a pip requirements or constraints file. */
export function isSetupFile(name: string): boolean {
	return SETUP_FILE_NAMES.has(name) || /^(?:requirements|constraints)[\w.-]*\.txt$/u.test(name);
}

/** The recipe from a blueprint: setup is `initialize` then `maintenance`, and the checks are test, lint and build. */
export function recipeFromBlueprint(blueprint: Blueprint, read: string, from: Recipe["from"]): Recipe {
	return {
		systemPackages: [],
		setup: [...blueprint.initialize, ...blueprint.maintenance],
		checks: gateCommands(blueprint),
		...(blueprint.workingDirectory ? { workingDirectory: cleanDir(blueprint.workingDirectory) } : {}),
		from,
		read,
		secrets: [...blueprint.secrets],
	};
}

/** The main checkout's blueprint, as `relay queue run` reads it, or undefined when it has none or it does not load. */
export async function blueprintRecipe(repo: string): Promise<{ recipe?: Recipe; note?: string }> {
	if (!existsSync(join(repo, BLUEPRINT_PATH))) return {};
	try {
		const parsed = await loadBlueprintWithWarnings(repo);
		return parsed ? { recipe: recipeFromBlueprint(parsed.blueprint, BLUEPRINT_PATH, "blueprint") } : {};
	} catch (error) {
		return {
			note: `${BLUEPRINT_PATH} does not load (${error instanceof Error ? error.message.split("\n")[0] : String(error)}), so the repository's files were read instead`,
		};
	}
}

/** What setup's detection (D-64) finds in a checkout: the commands its files name. Runs nothing. */
export async function detectedRecipe(dir: string): Promise<Recipe> {
	const detection = await detectProject(dir);
	return recipeFromBlueprint(proposeBlueprint(detection), describeDetection(detection), "detected");
}

/**
 * The files that decide the recipe at `commit`, each with git's id for its contents: the setup files at the root and in
 * the working directory, the CI workflows folder, and the blueprint in the main checkout (`blueprint`), which is the one
 * the queue reads.
 */
export async function setupFingerprint(
	repo: string,
	commit: string,
	workingDirectory?: string,
): Promise<Record<string, string>> {
	const found: Record<string, string> = {};
	const roots = ["", ...(workingDirectory ? [cleanDir(workingDirectory)] : [])];
	for (const root of roots) {
		for (const entry of await lsTree(repo, root ? `${commit}:${root}` : commit, [])) {
			if (entry.type === "blob" && isSetupFile(entry.path)) {
				found[root ? `${root}/${entry.path}` : entry.path] = entry.id;
			}
		}
	}
	for (const entry of await lsTree(repo, commit, [".github/workflows"])) {
		found[entry.path] = entry.id;
	}
	const blueprint = await blueprintId(repo);
	if (blueprint) found[BLUEPRINT_PATH] = blueprint;
	return Object.fromEntries(Object.entries(found).sort(([left], [right]) => left.localeCompare(right)));
}

/** The files whose ids differ between two fingerprints: changed, added or gone. */
export function changedSetupFiles(before: Record<string, string>, now: Record<string, string>): string[] {
	const paths = new Set([...Object.keys(before), ...Object.keys(now)]);
	return [...paths].filter((path) => before[path] !== now[path]).sort();
}

/** The blueprint file in the main checkout, by git's id for its contents, committed or not. */
async function blueprintId(repo: string): Promise<string | undefined> {
	if (!existsSync(join(repo, BLUEPRINT_PATH))) return undefined;
	try {
		const { stdout } = await execFileAsync("git", ["hash-object", "--", BLUEPRINT_PATH], { cwd: repo });
		return stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

async function lsTree(
	repo: string,
	treeish: string,
	paths: readonly string[],
): Promise<{ type: string; id: string; path: string }[]> {
	try {
		const { stdout } = await execFileAsync("git", ["ls-tree", "-z", treeish, "--", ...paths], {
			cwd: repo,
			maxBuffer: 16 * 1024 * 1024,
		});
		return stdout.split("\0").flatMap((entry) => {
			const tab = entry.indexOf("\t");
			if (tab < 0) return [];
			const [, type = "", id = ""] = entry.slice(0, tab).split(/\s+/u);
			return [{ type, id, path: entry.slice(tab + 1) }];
		});
	} catch {
		// A working directory the commit does not have lists nothing.
		return [];
	}
}

function cleanDir(dir: string): string {
	return dir.replace(/^\.?\/+|\/+$/gu, "");
}
