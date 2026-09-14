import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { envGitHubToken, type GitHubTokenSource, ghCliToken } from "./github.js";

export interface RepoConfig {
	fullName: string;
	/** Local clone the supervisor works from. */
	path: string;
	defaultBranch: string;
	addedAt: number;
}

export interface HarnessConfig {
	version: 1;
	github?: { source: GitHubTokenSource; login: string };
	repos: Record<string, RepoConfig>;
	lastRepo?: string;
}

const CONFIG_FILE = "config.json";
const TOKEN_FILE = "github-token";

export function harnessHome(env: NodeJS.ProcessEnv = process.env): string {
	return env.RELAY_HARNESS_HOME || join(homedir(), ".relay", "harness");
}

export function repoCheckoutPath(home: string, fullName: string): string {
	return join(home, "repos", ...fullName.split("/"));
}

export function blueprintPath(home: string, fullName: string): string {
	return join(home, "blueprints", `${fullName}.yaml`);
}

export function githubTokenFile(home: string): string {
	return join(home, TOKEN_FILE);
}

export async function loadConfig(home: string): Promise<HarnessConfig> {
	let text: string;
	try {
		text = await readFile(join(home, CONFIG_FILE), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { version: 1, repos: {} };
		}
		throw error;
	}
	const value: unknown = JSON.parse(text);
	if (
		typeof value !== "object" ||
		value === null ||
		(value as { version?: unknown }).version !== 1 ||
		typeof (value as { repos?: unknown }).repos !== "object"
	) {
		throw new Error(`Unrecognized harness config: ${join(home, CONFIG_FILE)}`);
	}
	return value as HarnessConfig;
}

export async function saveConfig(home: string, config: HarnessConfig): Promise<void> {
	await writePrivate(join(home, CONFIG_FILE), `${JSON.stringify(config, null, "\t")}\n`);
}

export async function saveGitHubToken(home: string, token: string): Promise<void> {
	await writePrivate(githubTokenFile(home), `${token.trim()}\n`);
}

export async function clearGitHubToken(home: string): Promise<void> {
	await rm(githubTokenFile(home), { force: true });
}

/** Resolves the current token for a login source. GitHub CLI and environment tokens are read fresh, never copied. */
export async function resolveGitHubToken(home: string, source: GitHubTokenSource): Promise<string | undefined> {
	switch (source) {
		case "gh":
			return ghCliToken();
		case "env":
			return envGitHubToken();
		case "device":
		case "token":
			try {
				return (await readFile(githubTokenFile(home), "utf8")).trim() || undefined;
			} catch {
				return undefined;
			}
	}
}

async function writePrivate(path: string, content: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${randomUUID()}.tmp`;
	await writeFile(tmp, content, { mode: 0o600 });
	await rename(tmp, path);
}
