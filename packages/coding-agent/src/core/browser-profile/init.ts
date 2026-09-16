/**
 * `relay test browser init` (D-51): adds Relay's deterministic browser profile to a Node project that has no Playwright
 * set-up of its own. It writes the Playwright config, the profile and an example test, pins Playwright in package.json
 * with a `test:browser` script, keeps the results out of git, and adds the suite to the blueprint's tests.
 */

import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { addTestGate, BLUEPRINT_PATH, BROWSER_JUNIT_PATH, PLAYWRIGHT_CONFIGS, parseBlueprint } from "@relay/supervisor";
import { FIXTURES_README, PLAYWRIGHT_CONFIG, PLAYWRIGHT_VERSION, PROFILE_MODULE, PROFILE_SPEC } from "./files.js";

export const BROWSER_SCRIPT = "test:browser";
const PLAYWRIGHT_PACKAGE = "@playwright/test";
const IGNORED = ["/.relay/browser/", "/.relay/junit/"];

/** Files the profile adds, relative to the project. */
export const PROFILE_FILES: Readonly<Record<string, string>> = {
	"playwright.config.ts": PLAYWRIGHT_CONFIG,
	"e2e/relay/profile.ts": PROFILE_MODULE,
	"e2e/relay-profile.spec.ts": PROFILE_SPEC,
	"e2e/fixtures/README.md": FIXTURES_README,
};

export interface NodeManager {
	name: "npm" | "pnpm" | "yarn" | "bun";
	/** Installs what package.json names. */
	install: string[];
	/** Runs a package's binary, as `<exec> playwright install chromium`. */
	exec: string;
}

export type BlueprintChange =
	| { kind: "added" }
	| { kind: "unchanged" }
	| { kind: "missing" }
	| { kind: "skipped"; reason: string };

export interface BrowserInitResult {
	/** What was written, relative to the project. */
	written: string[];
	manager: NodeManager;
	/** The command that runs the suite, as the blueprint names it. */
	gate: string;
	blueprint: BlueprintChange;
	/** The version package.json had before, when it named another. */
	replacedVersion?: string;
}

export class BrowserProfileError extends Error {}

/**
 * Adds the profile to the project in `dir`. `repoRoot` is where the blueprint is; without it the blueprint is left
 * alone. Nothing is written when anything stands in the way.
 */
export async function initBrowserProfile(options: { dir: string; repoRoot?: string }): Promise<BrowserInitResult> {
	const { dir, repoRoot } = options;
	const manifestPath = join(dir, "package.json");
	if (!existsSync(manifestPath)) {
		throw new BrowserProfileError(
			"there is no package.json here. The browser profile is for Playwright in a Node project: run this in the folder that has one",
		);
	}
	const config = PLAYWRIGHT_CONFIGS.find((name) => existsSync(join(dir, name)));
	if (config) {
		throw new BrowserProfileError(
			`${config} already exists. The profile is added only to a project without its own Playwright set-up; docs/queue.md, under "Browser tests", lists its settings to copy`,
		);
	}
	const taken = Object.keys(PROFILE_FILES).filter((path) => existsSync(join(dir, path)));
	if (taken.length > 0) {
		throw new BrowserProfileError(`${taken.join(", ")} already exist${taken.length === 1 ? "s" : ""}`);
	}

	const manifestText = await readFile(manifestPath, "utf8");
	const manifest = parseManifest(manifestText);
	const scripts = objectField(manifest, "scripts");
	const script = scripts[BROWSER_SCRIPT];
	if (script !== undefined && script !== "playwright test") {
		throw new BrowserProfileError(`package.json already has a "${BROWSER_SCRIPT}" script: ${String(script)}`);
	}
	const dependencies = objectField(manifest, "dependencies");
	if (dependencies[PLAYWRIGHT_PACKAGE] !== undefined) {
		throw new BrowserProfileError(
			`package.json lists ${PLAYWRIGHT_PACKAGE} under dependencies; move it to devDependencies first`,
		);
	}
	const devDependencies = objectField(manifest, "devDependencies");
	const previous = devDependencies[PLAYWRIGHT_PACKAGE];
	scripts[BROWSER_SCRIPT] = "playwright test";
	devDependencies[PLAYWRIGHT_PACKAGE] = PLAYWRIGHT_VERSION;
	manifest.scripts = scripts;
	manifest.devDependencies = sortedKeys(devDependencies);

	const manager = nodeManager(dir, repoRoot);
	const gate = `${manager.name} run ${BROWSER_SCRIPT}`;
	const blueprint = await blueprintChange(dir, repoRoot, gate);

	const written: string[] = [];
	for (const [path, content] of Object.entries(PROFILE_FILES)) {
		await mkdir(dirname(join(dir, path)), { recursive: true });
		await writeFile(join(dir, path), content);
		written.push(path);
	}
	await writeFile(manifestPath, formatLike(manifestText, manifest));
	written.push("package.json");
	if (await ignoreResults(dir)) {
		written.push(".gitignore");
	}
	if (blueprint.text !== undefined && repoRoot) {
		await writeFile(join(repoRoot, BLUEPRINT_PATH), blueprint.text);
		written.push(
			relative(realpathSync(dir), join(realpathSync(repoRoot), BLUEPRINT_PATH))
				.split(sep)
				.join("/"),
		);
	}
	return {
		written,
		manager,
		gate,
		blueprint: blueprint.change,
		...(typeof previous === "string" && previous !== PLAYWRIGHT_VERSION ? { replacedVersion: previous } : {}),
	};
}

/** The project's package manager, from the lockfile beside package.json or at the repository root. */
export function nodeManager(dir: string, repoRoot?: string): NodeManager {
	const has = (name: string) =>
		[dir, repoRoot].some((folder) => folder !== undefined && existsSync(join(folder, name)));
	if (has("pnpm-lock.yaml")) {
		return { name: "pnpm", install: ["pnpm", "install"], exec: "pnpm exec" };
	}
	if (has("bun.lock") || has("bun.lockb")) {
		return { name: "bun", install: ["bun", "install"], exec: "bunx" };
	}
	if (has("yarn.lock")) {
		return { name: "yarn", install: ["yarn", "install"], exec: "yarn exec" };
	}
	return { name: "npm", install: ["npm", "install"], exec: "npx" };
}

async function blueprintChange(
	dir: string,
	repoRoot: string | undefined,
	gate: string,
): Promise<{ change: BlueprintChange; text?: string }> {
	if (!repoRoot) {
		return { change: { kind: "skipped", reason: "this folder is not in a git repository" } };
	}
	const here = relative(realpathSync(repoRoot), realpathSync(dir)).split(sep).join("/");
	const path = join(repoRoot, BLUEPRINT_PATH);
	if (!existsSync(path)) {
		// Detection reads only the repository root.
		return here === ""
			? { change: { kind: "missing" } }
			: {
					change: {
						kind: "skipped",
						reason: "there is no .relay/blueprint.yaml, and commands are detected only at the repository root",
					},
				};
	}
	const text = await readFile(path, "utf8");
	let current: ReturnType<typeof parseBlueprint>;
	try {
		current = parseBlueprint(text);
	} catch (error) {
		return { change: { kind: "skipped", reason: error instanceof Error ? error.message : String(error) } };
	}
	const working = (current.workingDirectory ?? "").replace(/^\.\/?|\/+$/gu, "");
	if (here !== working) {
		return {
			change: {
				kind: "skipped",
				reason: `its commands run in ${working ? `\`${working}\`` : "the repository root"}, not in ${here ? `\`${here}\`` : "the repository root"}`,
			},
		};
	}
	const updated = addTestGate(text, gate, BROWSER_JUNIT_PATH);
	return updated === text ? { change: { kind: "unchanged" } } : { change: { kind: "added" }, text: updated };
}

/** Adds the browser results and JUnit folders to the project's .gitignore. Returns whether it changed. */
async function ignoreResults(dir: string): Promise<boolean> {
	const path = join(dir, ".gitignore");
	const text = existsSync(path) ? await readFile(path, "utf8") : "";
	const lines = new Set(text.split(/\r?\n/u).map((line) => line.trim()));
	const missing = IGNORED.filter((entry) => !lines.has(entry) && !lines.has(entry.slice(1)));
	if (missing.length === 0) {
		return false;
	}
	const prefix = text === "" || text.endsWith("\n") ? "" : "\n";
	await writeFile(path, `${text}${prefix}# Relay browser results and JUnit output\n${missing.join("\n")}\n`);
	return true;
}

function parseManifest(text: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new BrowserProfileError(
			`package.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new BrowserProfileError("package.json does not hold an object");
	}
	return value as Record<string, unknown>;
}

function objectField(manifest: Record<string, unknown>, name: string): Record<string, unknown> {
	const value = manifest[name];
	if (value === undefined) {
		return {};
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new BrowserProfileError(`package.json's "${name}" is not an object`);
	}
	return { ...(value as Record<string, unknown>) };
}

function sortedKeys(value: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
}

/** JSON with the indentation and final newline the file already had. */
function formatLike(original: string, value: unknown): string {
	const indent = /^([ \t]+)"/mu.exec(original)?.[1] ?? "  ";
	const newline = original.includes("\r\n") ? "\r\n" : "\n";
	const text = JSON.stringify(value, null, indent).replace(/\n/gu, newline);
	return original.endsWith("\n") ? `${text}${newline}` : text;
}
