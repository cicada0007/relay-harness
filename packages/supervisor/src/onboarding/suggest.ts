import type { GateRun } from "../gates.js";
import type { CommandKind } from "./detect.js";
import type { IssueSummary } from "./github.js";

export interface TaskSuggestion {
	title: string;
	reason: string;
	/** Ready to queue. Issue suggestions are completed with the issue body when accepted. */
	prompt?: string;
	issueNumber?: number;
}

export interface VerifiedCommand {
	kind: CommandKind;
	command: string;
	run: GateRun;
}

const MAX_OUTPUT_IN_PROMPT = 3000;
const MAX_ISSUE_BODY_IN_PROMPT = 6000;

const LABEL_WEIGHTS: Array<[RegExp, number]> = [
	[/good[ -]?first[ -]?issue/i, 6],
	[/\bbug\b/i, 4],
	[/\b(easy|small|trivial|beginner)\b/i, 4],
	[/help[ -]wanted/i, 2],
	[/\b(docs?|documentation|tests?)\b/i, 1],
];

const EXCLUDED_LABELS =
	/\b(question|discussion|wontfix|won't fix|duplicate|epic|invalid|blocked|rfc|needs[ -](design|triage|info))\b/i;

/** A check that already fails on the default branch is the most provable first task there is. */
export function suggestFromSetup(verified: VerifiedCommand[]): TaskSuggestion[] {
	return verified
		.filter((entry) => entry.kind !== "setup" && (entry.run.exitCode !== 0 || entry.run.timedOut))
		.map((entry) => ({
			title: `Make \`${entry.command}\` pass`,
			reason: `it failed during setup (${entry.run.timedOut ? "timed out" : `exit ${entry.run.exitCode}`})`,
			prompt: [
				`\`${entry.command}\` fails on the default branch. Make it pass without weakening, skipping, or deleting tests or checks.`,
				"",
				"Output from the failing run:",
				"```",
				entry.run.output.slice(-MAX_OUTPUT_IN_PROMPT),
				"```",
			].join("\n"),
		}));
}

/** Small, well-labelled, quiet issues first: the first run should end in a clean pull request. */
export function suggestFromIssues(issues: IssueSummary[], limit = 3): TaskSuggestion[] {
	return issues
		.filter(
			(issue) => !issue.labels.some((label) => EXCLUDED_LABELS.test(label)) && !/\btracking\b/i.test(issue.title),
		)
		.map((issue) => ({ issue, score: scoreIssue(issue) }))
		.sort((left, right) => right.score - left.score || right.issue.updatedAt.localeCompare(left.issue.updatedAt))
		.slice(0, limit)
		.map(({ issue }) => {
			const label = issue.labels.find((name) => LABEL_WEIGHTS.some(([pattern]) => pattern.test(name)));
			return {
				title: `#${issue.number} ${issue.title}`,
				reason: label ? `labelled "${label}"` : "recently updated open issue",
				issueNumber: issue.number,
			};
		});
}

export function issuePrompt(
	fullName: string,
	issue: { number: number; title: string; body: string; url: string },
): string {
	const body = issue.body.trim();
	return [
		`Resolve GitHub issue #${issue.number} in ${fullName}: ${issue.title}`,
		issue.url,
		"",
		body ? body.slice(0, MAX_ISSUE_BODY_IN_PROMPT) : "(The issue has no description.)",
		"",
		"Keep the change focused on this issue, and add or update tests that show it is fixed.",
	].join("\n");
}

function scoreIssue(issue: IssueSummary): number {
	let score = 0;
	for (const [pattern, weight] of LABEL_WEIGHTS) {
		if (issue.labels.some((label) => pattern.test(label))) {
			score += weight;
		}
	}
	return score - Math.min(issue.comments, 10) * 0.3;
}
