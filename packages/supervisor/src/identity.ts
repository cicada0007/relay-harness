import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { mainCheckout, originUrl } from "./git.js";
import type { RepoIdentity } from "./types.js";

/**
 * Which repository a checkout belongs to (D-05): `owner/name` from a GitHub origin, otherwise `local` and the directory
 * name with a short hash of its path, so two unrelated repositories that share a folder name keep separate queues.
 */
export async function resolveRepoIdentity(cwd: string): Promise<RepoIdentity> {
	const path = await mainCheckout(cwd);
	const url = await originUrl(path);
	const github = url === undefined ? undefined : parseGitHubRemote(url);
	if (github) {
		return { owner: github.owner, name: github.name, path, github: `${github.owner}/${github.name}` };
	}
	return { ...localIdentity(path), path };
}

/** Reads `owner` and `name` from the HTTPS and SSH spellings of a github.com remote. */
export function parseGitHubRemote(url: string): { owner: string; name: string } | undefined {
	const match = url
		.trim()
		.match(
			/^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u,
		);
	if (!match?.[1] || !match[2]) {
		return undefined;
	}
	return { owner: match[1], name: match[2] };
}

export function localIdentity(path: string): { owner: string; name: string } {
	const hash = createHash("sha256").update(path).digest("hex").slice(0, 8);
	return { owner: "local", name: `${basename(path)}-${hash}` };
}

/** `<home>/<owner>/<name>`, where the queue, its worktrees, sessions, runs and reports live. */
export function queueDirFor(home: string, identity: Pick<RepoIdentity, "owner" | "name">): string {
	return join(home, identity.owner, identity.name);
}
