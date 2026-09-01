export type ApprovalSeverity = "remote" | "destructive" | "bypass";

export interface ApprovalRule {
	readonly id: string;
	/** What the human is being asked to allow, in their words. */
	readonly title: string;
	/** Why it is being asked, which is the part that makes the answer decidable. */
	readonly detail: string;
	readonly severity: ApprovalSeverity;
}

interface Matcher {
	readonly id: string;
	readonly pattern: RegExp;
	readonly title: string;
	readonly detail: string;
	readonly severity: ApprovalSeverity;
}

/**
 * The operations worth stopping for.
 *
 * Two kinds, and the distinction is the whole design:
 *
 *   REMOTE — the action leaves this machine. A push, a publish, a release.
 *   Reversing it means asking someone else to accept the reversal.
 *
 *   DESTRUCTIVE / BYPASS — the action discards work or skips a check that
 *   exists to catch mistakes. These are lifted directly from this repository's
 *   own AGENTS.md, which lists them under "Forbidden Git Operations" precisely
 *   because they destroy other agents' uncommitted work. A harness that reads
 *   the rules and then does not enforce them is decoration.
 *
 * Everything else runs. A gate that asks about `ls` trains people to say yes
 * without reading, which is worse than no gate.
 *
 * Where the two pull against each other, this errs toward asking. `grep -rn
 * 'git push' docs/` is gated even though it pushes nothing, because the
 * alternative is parsing shell quoting to decide -- and the same quoted form,
 * `bash('git push')` in a kernel cell, IS an invocation. A needless question
 * costs a keystroke; a missed push cannot be taken back. Comments are the one
 * thing stripped, because a comment is definitively not executed.
 */
const MATCHERS: readonly Matcher[] = [
	{
		id: "git.push",
		pattern: /\bgit\b(?:\s+\S+)*?\s+push\b/u,
		title: "Push to a remote",
		detail: "This leaves your machine and changes a branch other people read.",
		severity: "remote",
	},
	{
		id: "git.push.force",
		pattern: /\bgit\b(?:\s+\S+)*?\s+push\b[^\n]*(?:--force(?!-with-lease)|(?:^|\s)-f(?=\s|$))/u,
		title: "Force-push to a remote",
		detail: "This overwrites history on the remote. Commits other people have can disappear.",
		severity: "remote",
	},
	{
		id: "npm.publish",
		pattern: /\bnpm\s+publish\b/u,
		title: "Publish a package",
		detail: "This puts a version on a public registry. Published versions cannot be recalled.",
		severity: "remote",
	},
	{
		id: "gh.write",
		pattern: /\bgh\s+(?:pr|release|repo|issue)\s+(?:create|edit|merge|close|delete|upload)\b/u,
		title: "Write to GitHub",
		detail: "This creates or changes something other people will see.",
		severity: "remote",
	},
	{
		id: "git.reset.hard",
		pattern: /\bgit\b(?:\s+\S+)*?\s+reset\b[^\n]*--hard\b/u,
		title: "Discard all uncommitted changes",
		detail: "AGENTS.md forbids this: it destroys work that was never committed, including other agents'.",
		severity: "destructive",
	},
	{
		id: "git.clean",
		pattern: /\bgit\s+clean\b[^\n]*-[a-z]*f/u,
		title: "Delete untracked files",
		detail: "AGENTS.md forbids this: untracked files are not recoverable from git.",
		severity: "destructive",
	},
	{
		id: "git.checkout.dot",
		pattern: /\bgit\s+checkout\s+\.(?:\s|$)/u,
		title: "Discard changes in the working tree",
		detail: "AGENTS.md forbids this: it overwrites uncommitted edits with no copy kept.",
		severity: "destructive",
	},
	{
		id: "git.stash",
		pattern: /\bgit\s+stash\b/u,
		title: "Stash every change in the tree",
		detail: "AGENTS.md forbids this: it stashes other agents' work along with yours.",
		severity: "destructive",
	},
	{
		id: "git.no-verify",
		pattern: /\bgit\s+commit\b[^\n]*--no-verify\b/u,
		title: "Commit without running checks",
		detail: "AGENTS.md forbids this: the pre-commit checks are the ones that catch this class of mistake.",
		severity: "bypass",
	},
	{
		id: "rm.rf",
		pattern: /\brm\b(?=[^\n]*\s-[a-zA-Z]*[rR])(?=[^\n]*\s-[a-zA-Z]*f)/u,
		title: "Delete a directory tree",
		detail: "Recursive force delete. There is no undo and no trash.",
		severity: "destructive",
	},
];

/** Comments and strings are not commands; only the first line of a `#` comment is stripped. */
function stripComments(text: string): string {
	return text
		.split("\n")
		.map((line) => line.replace(/#.*$/u, ""))
		.join("\n");
}

/**
 * Decide whether a shell command needs a human.
 *
 * Returns the FIRST matching rule rather than all of them: the person is being
 * asked one question, and a list of reasons makes it harder to answer, not
 * easier. Force-push is ordered before push so the more serious framing wins.
 */
export function assessCommand(command: string): ApprovalRule | null {
	const text = stripComments(command);
	const force = MATCHERS.find((m) => m.id === "git.push.force");
	if (force !== undefined && force.pattern.test(text)) {
		return { id: force.id, title: force.title, detail: force.detail, severity: force.severity };
	}
	for (const matcher of MATCHERS) {
		if (matcher.id === "git.push.force") continue;
		if (matcher.pattern.test(text)) {
			return { id: matcher.id, title: matcher.title, detail: matcher.detail, severity: matcher.severity };
		}
	}
	return null;
}

/**
 * Decide whether a tool call needs a human.
 *
 * `ipython` is included because the kernel exposes a `bash` helper, so a shell
 * command reaches the same places whether it arrives through the bash tool or
 * a Python cell. Gating one and not the other would be a gate with a door
 * beside it.
 */
export function assessToolCall(toolName: string, input: Record<string, unknown>): ApprovalRule | null {
	const source =
		toolName === "bash"
			? input.command
			: toolName === "ipython"
				? input.code
				: typeof input.command === "string"
					? input.command
					: undefined;
	return typeof source === "string" ? assessCommand(source) : null;
}
