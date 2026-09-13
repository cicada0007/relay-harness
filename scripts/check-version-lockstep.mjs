import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The root package.json version must equal every workspace's version.
 *
 * THE DEFECT THIS IS WRITTEN AGAINST. The root is a private package nobody
 * installs, so its version reads like bookkeeping. It is not: on every push to
 * main the Release workflow reads it to name the beta
 * (`<root>-beta.<run>.<attempt>.<sha>`), and a change to it is what makes a main
 * push publish production.
 *
 * The bump scripts ran `npm version -ws`, which bumps every workspace and never
 * the root. 0.6.72 to 0.6.78 moved the root outside those scripts; from 0.6.79
 * the scripts did the bump, and the root stayed at 0.6.78 through nine
 * releases. Every beta built from code past 0.6.87 went out as v0.6.78-beta.*,
 * and nothing failed, because the workflow trusts whatever the root says.
 *
 * The lockfile carries two more copies of the root version. `npm version` keeps
 * all three together; a hand edit to package.json alone does not.
 */

const root = JSON.parse(readFileSync("package.json", "utf-8"));
const failures = [];

if (typeof root.version !== "string") {
	failures.push("package.json has no version, and the Release workflow names every beta after it.");
}

/* Workspace entries here are an exact directory or a `dir/*` glob. Any other
   shape is reported rather than skipped, so a new pattern cannot quietly shrink
   what this checks. */
const workspaceDirs = [];
for (const pattern of root.workspaces ?? []) {
	if (pattern.endsWith("/*") && !pattern.slice(0, -2).includes("*")) {
		const parent = pattern.slice(0, -2);
		if (!existsSync(parent)) {
			failures.push(`workspace pattern ${pattern} names a directory that does not exist.`);
			continue;
		}
		for (const entry of readdirSync(parent, { withFileTypes: true })) {
			if (entry.isDirectory() && existsSync(join(parent, entry.name, "package.json"))) {
				workspaceDirs.push(join(parent, entry.name));
			}
		}
	} else if (pattern.includes("*")) {
		failures.push(`workspace pattern ${pattern} is not one this check understands. Extend the check.`);
	} else {
		workspaceDirs.push(pattern);
	}
}

// A guard that finds nothing to compare passes on anything.
if (workspaceDirs.length === 0) {
	failures.push("package.json lists no workspaces this check could find. It is looking in the wrong place.");
}

for (const dir of workspaceDirs) {
	const manifestPath = join(dir, "package.json");
	let manifest;
	try {
		manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
	} catch {
		failures.push(`${manifestPath} is missing or unreadable, but package.json lists it as a workspace.`);
		continue;
	}
	if (manifest.version !== root.version) {
		failures.push(`${manifestPath} is ${manifest.version}, the root package.json is ${root.version}.`);
	}
}

const lock = JSON.parse(readFileSync("package-lock.json", "utf-8"));
const lockCopies = [
	["package-lock.json version", lock.version],
	['package-lock.json packages[""].version', lock.packages?.[""]?.version],
];
for (const [where, version] of lockCopies) {
	if (version !== root.version) {
		failures.push(`${where} is ${version}, the root package.json is ${root.version}.`);
	}
}

if (failures.length > 0) {
	console.error("Version lockstep check failed:");
	for (const failure of failures) console.error(`  - ${failure}`);
	console.error(
		"Release with npm run release:patch, which moves the root and every workspace together. " +
			"To level a lagging root with released workspaces: npm version <workspace version> --no-git-tag-version.",
	);
	process.exit(1);
}

console.log(`Version lockstep check passed (root and ${workspaceDirs.length} workspaces at ${root.version}).`);
