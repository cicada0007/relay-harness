/**
 * FILES A RUN LEAVES BEHIND, NOT FILES ANYONE WROTE (24 Nov 2026).
 *
 * A customer's repository had no .gitignore. Running its tests left `__pycache__/*.pyc` behind; a verified task branch
 * committed six of them (one built by Relay's own Python), and its reviewer said it would not merge it. The chat's
 * "1 file changed" would count them too. These are the byproducts of running code, by the names every tool gives them:
 * they are never committed for a task and never counted as a change, whatever the repository's .gitignore says.
 */

/** A folder whose whole content is generated: any path inside it, at any depth. */
const GENERATED_FOLDERS = new Set([
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	".hypothesis",
	".tox",
	".nox",
	"node_modules",
]);

/** A file name that is always generated. */
const GENERATED_FILES = [/\.py[co]$/u, /^\.coverage(?:\..+)?$/u, /^\.DS_Store$/u];

/** Whether `path` (relative, `/`-separated, as git prints it) is a byproduct of running code rather than a change. */
export function isGeneratedPath(path: string): boolean {
	const parts = path.split("/").filter((part) => part.length > 0);
	if (parts.some((part) => GENERATED_FOLDERS.has(part))) return true;
	const name = parts.at(-1) ?? "";
	return GENERATED_FILES.some((pattern) => pattern.test(name));
}

/** `git add` pathspecs that leave every generated path out, for adding a task's work. */
export const GENERATED_PATHSPECS: readonly string[] = [
	...[...GENERATED_FOLDERS].map((folder) => `:(exclude,glob)**/${folder}/**`),
	":(exclude,glob)**/*.pyc",
	":(exclude,glob)**/*.pyo",
	":(exclude,glob)**/.coverage",
	":(exclude,glob)**/.coverage.*",
	":(exclude,glob)**/.DS_Store",
];
