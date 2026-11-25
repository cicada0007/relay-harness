/**
 * Committing the blueprint (REPO-07): `relay blueprint commit`, and the one offer to commit it at the end of a setup
 * that wrote it, in the terminal and on the panel's setup screen. All three commit through here.
 *
 * ONLY THE BLUEPRINT, ON THE CURRENT BRANCH, NEVER PUSHED. Setup writes the file without committing it (D-09), because
 * the repository is the person's. Committing it is what shares it with teammates and CI, so it is theirs to choose,
 * and it commits `.relay/blueprint.yaml` alone, whatever else is staged or changed, with the repository's own hooks
 * and signing. Nothing here pushes: publishing a branch is a person's call.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { BLUEPRINT_PATH, parseBlueprint, readSetupRecord, writeSetupRecord } from "@relay/supervisor";
import { APP_NAME } from "../../config.js";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 2 * 60 * 1000;

/** What committing the blueprint would do, for the diff shown before anyone agrees to it. */
export interface BlueprintCommitPlan {
	/** The main checkout the blueprint is in. */
	repoPath: string;
	/** The branch checked out there, which the commit goes on. */
	branch: string;
	/** The file is not in the branch's last commit yet. */
	newFile: boolean;
	/** The change, as `git diff` shows it; for a new file, every line added. */
	diff: string;
}

export type BlueprintCommitCheck = { ok: true; plan: BlueprintCommitPlan } | { ok: false; reason: string };

async function git(repo: string, args: string[]): Promise<string> {
	const { stdout } = await run("git", args, {
		cwd: repo,
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: 16 * 1024 * 1024,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	});
	return stdout;
}

/** Whether a git command exits 0. Several of git's answers are an exit code and nothing else. */
async function gitSucceeds(repo: string, args: string[]): Promise<boolean> {
	return git(repo, args).then(
		() => true,
		() => false,
	);
}

/**
 * Says what committing the blueprint would do, or why it cannot: there is no file, it does not load, HEAD is on no
 * branch, git ignores the file, or it has no changes since the branch's last commit.
 */
export async function planBlueprintCommit(repoPath: string): Promise<BlueprintCommitCheck> {
	const file = join(repoPath, BLUEPRINT_PATH);
	if (!existsSync(file)) {
		return { ok: false, reason: `There is no ${BLUEPRINT_PATH} in ${repoPath} to commit.` };
	}
	// A refused file stops every checkout's queue run, a teammate's and CI's too, so it is not shared until it loads.
	const text = await readFile(file, "utf8");
	try {
		parseBlueprint(text);
	} catch (error) {
		return {
			ok: false,
			reason: `${error instanceof Error ? error.message : String(error)} It was not committed, since every checkout would refuse it too. Fix it with \`${APP_NAME} blueprint edit\` first.`,
		};
	}
	const branch = (await git(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim();
	if (!branch) {
		return {
			ok: false,
			reason: `HEAD is detached in ${repoPath}, so there is no branch to commit ${BLUEPRINT_PATH} on. Check out the branch it belongs on and run \`${APP_NAME} blueprint commit\` again.`,
		};
	}
	// A path git ignores is the person's choice to keep out of commits; committing it anyway would override that.
	if (await gitSucceeds(repoPath, ["check-ignore", "--quiet", "--", BLUEPRINT_PATH])) {
		return {
			ok: false,
			reason: `git ignores ${BLUEPRINT_PATH} in this repository, so it was not committed. Stop ignoring it, for example with \`!${BLUEPRINT_PATH}\` in .gitignore, and run \`${APP_NAME} blueprint commit\` again.`,
		};
	}
	const inHead = await gitSucceeds(repoPath, ["cat-file", "-e", `HEAD:${BLUEPRINT_PATH}`]);
	if (!inHead) {
		const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
		return {
			ok: true,
			plan: {
				repoPath,
				branch,
				newFile: true,
				diff: [`new file ${BLUEPRINT_PATH}`, ...lines.map((line) => `+${line}`)].join("\n"),
			},
		};
	}
	const diff = await git(repoPath, ["diff", "--no-color", "--no-ext-diff", "HEAD", "--", BLUEPRINT_PATH]);
	if (!diff.trim()) {
		return {
			ok: false,
			reason: `${BLUEPRINT_PATH} has no changes since the last commit on ${branch}, so there is nothing to commit.`,
		};
	}
	return { ok: true, plan: { repoPath, branch, newFile: false, diff: diff.trimEnd() } };
}

/** Where the blueprint stands in git, in words, for `relay blueprint`: committed, changed, not committed or ignored. */
export async function describeBlueprintInGit(repoPath: string): Promise<string> {
	const branch = (await git(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim();
	const on = branch ? `on ${branch}` : "on a detached HEAD";
	const status = await git(repoPath, ["status", "--porcelain", "--ignored", "--", BLUEPRINT_PATH]).catch(() => "");
	if (status.startsWith("!!")) return "ignored by git, so it is not shared with the repository";
	// Untracked, or staged but in no commit yet: either way no commit holds it.
	if (status.startsWith("??") || status.startsWith("A")) return `not committed ${on}`;
	return status.trim() ? `changed since its last commit ${on}` : `committed ${on}`;
}

/** The commit's message: what the file is, and why it is committed. */
export function blueprintCommitMessage(newFile: boolean): { subject: string; body: string } {
	return {
		subject: `${newFile ? "Add" : "Update"} ${BLUEPRINT_PATH}`,
		body: `The commands ${APP_NAME} uses to install, test, lint and build this repository, committed so every checkout of it, a teammate's or CI's, uses the same ones.`,
	};
}

/**
 * Commits the blueprint alone, as planned, on the branch the plan named, and returns the new commit. Nothing is pushed.
 * A commit that fails, a hook's refusal say, leaves the file as it was in the index.
 */
export async function commitBlueprint(plan: BlueprintCommitPlan): Promise<string> {
	const branch = (await git(plan.repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim();
	if (branch !== plan.branch) {
		throw new Error(
			`The checkout moved from ${plan.branch} to ${branch || "a detached HEAD"} since the change was shown, so nothing was committed. Run \`${APP_NAME} blueprint commit\` again.`,
		);
	}
	const known = await gitSucceeds(plan.repoPath, ["ls-files", "--error-unmatch", "--", BLUEPRINT_PATH]);
	const { subject, body } = blueprintCommitMessage(plan.newFile);
	try {
		// A path git has never seen cannot be committed by name until it is in the index. One it knows is committed from
		// the working tree by `--only` without touching the index first, so a failed commit leaves what was staged.
		if (!known) await git(plan.repoPath, ["add", "--", BLUEPRINT_PATH]);
		// `--only` commits this path's working-tree content and nothing else that is staged, which stays staged.
		await git(plan.repoPath, ["commit", "--quiet", "--only", "-m", subject, "-m", body, "--", BLUEPRINT_PATH]);
	} catch (error) {
		if (!known) {
			await git(plan.repoPath, ["rm", "--cached", "--quiet", "--", BLUEPRINT_PATH]).catch(() => undefined);
		}
		throw new Error(`git did not commit ${BLUEPRINT_PATH}: ${gitError(error)}`);
	}
	return (await git(plan.repoPath, ["rev-parse", "HEAD"])).trim();
}

function gitError(error: unknown): string {
	const stderr = (error as { stderr?: unknown }).stderr;
	const text =
		typeof stderr === "string" && stderr.trim() ? stderr.trim() : error instanceof Error ? error.message : "";
	return text.split("\n").slice(-6).join(" ").trim() || "it exited with an error";
}

// THE ONE OFFER

/**
 * The offer to commit the blueprint a setup just wrote, or undefined when it is not to be made: it was answered
 * already, in the terminal or the panel; there is no record of setup to keep the answer in; or there is nothing a
 * commit could do (see `planBlueprintCommit`).
 */
export async function blueprintCommitOffer(
	repoPath: string,
	queueDir: string,
): Promise<BlueprintCommitPlan | undefined> {
	const record = await readSetupRecord(queueDir);
	if (!record || record.commitOffer) return undefined;
	const check = await planBlueprintCommit(repoPath);
	return check.ok ? check.plan : undefined;
}

export interface CommitAnswer {
	answer: "yes" | "no";
	/** What came of it, in a line for the terminal or the setup screen. */
	line: string;
	/** The commit made. */
	commit?: string;
	/** The answer was yes and git did not commit. */
	failed?: boolean;
}

/**
 * Acts on the answer to the offer, yes by committing through the same path as `relay blueprint commit`, and keeps the
 * answer in `setup.json` so the offer is never made again. A yes whose commit failed is kept too: the person answered,
 * and `relay blueprint commit` is how to try again.
 */
export async function answerBlueprintCommitOffer(input: {
	plan: BlueprintCommitPlan;
	queueDir: string;
	commit: boolean;
}): Promise<CommitAnswer> {
	let answer: CommitAnswer;
	if (!input.commit) {
		answer = {
			answer: "no",
			line: `not committed; \`${APP_NAME} blueprint commit\` commits ${BLUEPRINT_PATH} whenever you like`,
		};
	} else {
		try {
			const commit = await commitBlueprint(input.plan);
			answer = {
				answer: "yes",
				commit,
				line: `committed ${BLUEPRINT_PATH} on ${input.plan.branch} as ${commit.slice(0, 10)}; nothing was pushed`,
			};
		} catch (error) {
			answer = {
				answer: "yes",
				failed: true,
				line: `${error instanceof Error ? error.message : String(error)} Run \`${APP_NAME} blueprint commit\` to try again.`,
			};
		}
	}
	const record = await readSetupRecord(input.queueDir);
	if (record) {
		await writeSetupRecord(input.queueDir, {
			...record,
			commitOffer: {
				at: new Date().toISOString(),
				answer: answer.answer,
				...(answer.commit ? { commit: answer.commit } : {}),
			},
		});
	}
	return answer;
}

/**
 * The question the offer asks, in the terminal and on the setup screen (25 Nov 2026, in the craft spec's voice): what it
 * is for, then exactly what it does. The file is named; the word for it is not.
 */
export function commitOfferQuestion(plan: BlueprintCommitPlan): string {
	return `Save the test setup to ${BLUEPRINT_PATH} on ${plan.branch} so your team and CI use it too? Commits only that file, pushes nothing.`;
}

/** The keys under a yes-or-no question at the terminal, in the TUI's style (§1). Enter alone is no. */
export const YES_NO_KEYS = "y yes · n no";

/**
 * The offer in the terminal, at the end of a setup that wrote the blueprint. `ask` answers undefined when nobody can
 * answer, a terminal that is not interactive or a question left too long, and then nothing is kept, so a later setup
 * may ask again.
 */
export async function offerBlueprintCommit(input: {
	repoPath: string;
	queueDir: string;
	ask: (question: string) => Promise<boolean | undefined>;
	log: (line: string) => void;
}): Promise<CommitAnswer | undefined> {
	const plan = await blueprintCommitOffer(input.repoPath, input.queueDir);
	if (!plan) return undefined;
	const reply = await input.ask(`${commitOfferQuestion(plan)}   ${YES_NO_KEYS}`);
	if (reply === undefined) {
		input.log(`${BLUEPRINT_PATH} is not committed; \`${APP_NAME} blueprint commit\` commits it whenever you like`);
		return undefined;
	}
	const answer = await answerBlueprintCommitOffer({ plan, queueDir: input.queueDir, commit: reply });
	input.log(answer.line);
	return answer;
}
