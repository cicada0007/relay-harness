/**
 * Anthropic models that a Claude sign-in gets only from a newer Claude Code, and the oldest Claude Code version that
 * gets each. From Anthropic's refusals: Fable 5.1 (D-60's live test), Opus 5.5 and Sonnet 5.5. Haiku 5.5 and Fable 5.2:
 * the first Claude Agent SDK release whose code names the model (bisected over the npm releases, 24 Nov 2026: 0.3.293
 * and 0.3.321, each bundling the Claude Code of the same patch number), not an observed refusal. Used by the retired
 * Pro/Max sign-in (anthropic-subscription.ts) and by the Claude-plan route, whose binary version comes from the pinned
 * Claude Agent SDK or a `claude.executable` override.
 */
export const MIN_CLAUDE_CODE_VERSION: Readonly<Record<string, string>> = {
	"claude-fable-5-1": "2.1.251",
	"claude-opus-5-5": "2.1.280",
	"claude-sonnet-5-5": "2.1.284",
	"claude-haiku-5-5": "2.1.293",
	"claude-fable-5-2": "2.1.321",
};

/** Compares dotted numeric versions: negative when `left` is older, 0 when equal, positive when newer. */
export function compareClaudeCodeVersions(left: string, right: string): number {
	const a = left.split(".").map(Number);
	const b = right.split(".").map(Number);
	for (let index = 0; index < Math.max(a.length, b.length); index++) {
		const difference = (a[index] ?? 0) - (b[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

/** The undated model id: `claude-opus-5-5-20260901` becomes `claude-opus-5-5`. */
function undatedModelId(modelId: string): string {
	return /^(.*?)(?:-\d{8})?$/.exec(modelId)?.[1] ?? modelId;
}

/** The oldest Claude Code version that runs this Anthropic model id, or undefined when any version does. */
export function minClaudeCodeVersionFor(modelId: string): string | undefined {
	return MIN_CLAUDE_CODE_VERSION[undatedModelId(modelId)];
}

/** Whether a Claude Code binary of this version can run this Anthropic model id (a dated id too). */
export function isModelRunnableByClaudeCode(modelId: string, claudeCodeVersion: string): boolean {
	const minimum = minClaudeCodeVersionFor(modelId);
	return minimum === undefined || compareClaudeCodeVersions(claudeCodeVersion, minimum) >= 0;
}

/**
 * The version in `claude --version` output, which looks like `2.1.286 (Claude Code)`. Undefined when the output does
 * not start with a dotted numeric version.
 */
export function parseClaudeCodeVersion(output: string): string | undefined {
	return /^\s*v?(\d+\.\d+\.\d+)(?:[-+][0-9A-Za-z.-]+)?(?:\s|$)/.exec(output)?.[1];
}
