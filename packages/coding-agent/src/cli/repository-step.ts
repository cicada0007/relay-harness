/**
 * THE REPOSITORY STEP IN THE TERMINAL (LOGIN_PLAN §2 F2, REPO-04): which repository Relay works on.
 *
 * Relay is usually started inside the repository, and then it asks nothing. Where no repository is known, and in
 * `relay init`, it offers the two ways to have one: this directory, when it is a git repository, or a clone of a public
 * GitHub repository by its address, which goes to `~/.relay/agent/repos/<owner>/<name>` (D-64, beside the queues of
 * D-25). One question at a time, Enter takes the default, and an empty answer or leaving the question stops.
 */

import { join } from "node:path";
import {
	CLONE_FORMS,
	type ClonedRepository,
	CloneRefused,
	cloneRepository,
	type RepoIdentity,
	readCloneSource,
	resolveRepoIdentity,
} from "@relay/supervisor";
import { getAgentDir } from "../config.js";
import type { Ask } from "./first-task-screen.js";

/** Where repositories cloned by their address go (D-64): the agent directory's `repos/<owner>/<name>`. */
export function reposHome(agentDir: string = getAgentDir()): string {
	return join(agentDir, "repos");
}

/** The repository `cwd` is in, or undefined when it is in none. */
export async function repositoryAt(cwd: string): Promise<RepoIdentity | undefined> {
	try {
		return await resolveRepoIdentity(cwd);
	} catch {
		return undefined;
	}
}

/**
 * Clones the repository `input` names, or reuses the clone already there, saying what it does as it goes. Throws
 * CloneRefused for an address that is not a public GitHub repository's, or a folder in the way, and an Error when git
 * cannot clone; either message is the sentence to show.
 */
export async function cloneFromGitHub(
	input: string,
	options: { reposDir: string; print: (line: string) => void; signal?: AbortSignal },
): Promise<ClonedRepository> {
	const source = readCloneSource(input);
	return cloneRepository({
		source,
		reposDir: options.reposDir,
		log: options.print,
		...(options.signal ? { signal: options.signal } : {}),
	});
}

/**
 * Asks which repository to work on, and returns its folder, or undefined when the person stopped. Inside a git
 * repository the choice is this directory (the default) or a clone; outside one, only a clone is offered. A clone that
 * is refused or fails says why and asks for the address again.
 */
export async function chooseRepository(options: {
	cwd: string;
	reposDir: string;
	ask: Ask;
	print: (line: string) => void;
	signal?: AbortSignal;
}): Promise<string | undefined> {
	const { ask, print } = options;
	const here = await repositoryAt(options.cwd);
	if (here) {
		print("Which repository should Relay work on?");
		print(`  1  Use this directory   ${here.github ? `${here.github}  ` : ""}${here.path}`);
		print(
			`  2  Clone from a URL     a public GitHub repository, into ${join(options.reposDir, "<owner>", "<name>")}`,
		);
		for (;;) {
			const answer = await ask("Which? [1] ");
			if (answer === undefined) return undefined;
			const choice = answer.trim();
			if (choice === "" || choice === "1") return here.path;
			if (choice === "2") break;
			print("Type 1 or 2, or press Enter for 1.");
		}
	} else {
		print(`${options.cwd} is not inside a git repository.`);
	}
	for (;;) {
		const answer = await ask(`Clone from GitHub: ${CLONE_FORMS}. Enter alone stops. `);
		const typed = answer?.trim();
		if (!typed) return undefined;
		try {
			const cloned = await cloneFromGitHub(typed, {
				reposDir: options.reposDir,
				print,
				...(options.signal ? { signal: options.signal } : {}),
			});
			return cloned.path;
		} catch (error) {
			if (options.signal?.aborted) return undefined;
			print(error instanceof Error ? error.message : String(error));
			if (!(error instanceof CloneRefused)) {
				print("Try again, or press Enter to stop.");
			}
		}
	}
}
