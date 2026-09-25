/**
 * How a Claude model thinks, read from its id: shared by the Anthropic and Bedrock providers.
 *
 * WHY BY VERSION, NOT BY NAME. These were lists of names ("opus-4-6", "opus-5", "fable-5", …), which held while every
 * model arrived with a release. Models now also arrive from the downloaded catalogue between releases
 * (coding-agent core/model-catalog-cache.ts), and a list would send the first Claude it had never heard of the request
 * its generation refuses: a thinking budget to a model that rejects one with a 400, or sampling parameters to one that
 * thinks every turn. So the rule reads the family and version out of the id and applies the generation's behaviour.
 *
 * A version is one or two digits, so a date is never read as one: not as the minor version in "sonnet-4-20250514",
 * and not as the major in the older naming, "claude-3-7-sonnet-20250219".
 */

const CLAUDE_VERSION = /(?:^|[^a-z])(opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?!\d)(?:[-.](\d{1,2})(?!\d))?/u;

function claudeVersion(candidate: string): { family: string; major: number; minor: number } | undefined {
	const match = CLAUDE_VERSION.exec(candidate.toLowerCase());
	if (!match?.[1] || !match[2]) return undefined;
	return { family: match[1], major: Number(match[2]), minor: match[3] === undefined ? 0 : Number(match[3]) };
}

/** Claude 4.6 and later, of any family: `thinking: {type: "adaptive"}` with an effort, never a token budget. */
export function isAdaptiveThinkingClaude(candidate: string): boolean {
	if (candidate.toLowerCase().includes("mythos-preview")) return true;
	const version = claudeVersion(candidate);
	if (!version) return false;
	return version.major > 4 || (version.major === 4 && version.minor >= 6);
}

/**
 * Fable and Mythos 5 and later think every turn: they reject an explicit `thinking: {type: "disabled"}` and any
 * sampling parameters with a 400.
 */
export function isAlwaysOnThinkingClaude(candidate: string): boolean {
	if (candidate.toLowerCase().includes("mythos-preview")) return true;
	const version = claudeVersion(candidate);
	if (!version) return false;
	return (version.family === "fable" || version.family === "mythos") && version.major >= 5;
}
