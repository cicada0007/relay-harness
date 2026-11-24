/**
 * C02's ANSWER LINE (the canvas, 30 Oct 2026). Under each reply of the chat's own agent, one quiet line says who
 * answered, from what, at what cost to the person's plan, and whether anything changed:
 *
 *     answered from the repo by claude · 4 tool calls · under 1% of your Claude 5-hour window · nothing was changed
 *
 * - **by**: the AI the chat is connected to, by family (claude for Anthropic and the Claude plan, codex for ChatGPT
 *   and Codex), from the reply's own messages; Relay's own agent does the work (decision 5), on that AI.
 * - **from the repo**: the reply called tools; "4 tool calls" counts them.
 * - **share**: what the reply used of that plan's 5-hour window, from the plan meter before and after; "under 1%"
 *   below one percent. Left out when the plan meter has no reading (an API key, or no plan read yet).
 * - **changed**: "nothing was changed" unless a tool that writes files ran; then how many files changed, counted as the
 *   "1 file changed | +1 -1" line under the reply counts them (an edit through the Python kernel included), else how
 *   many writes. Amended 20 Nov 2026: an edit made through `ipython` said "nothing was changed" above "1 file changed".
 *   Amended 24 Nov 2026: Relay's models edit with plain Python (`open(...).write(...)`), which no tool reports, and the
 *   line said "nothing was changed" under a reply that had fixed calc.py. The files are now also compared with git
 *   against the worktree as it stood when the reply began; files a run leaves behind (`__pycache__`) are not counted.
 * - **out of credits** (20 Nov 2026): a reply Relay's gateway refused for want of credits answered nothing, so the line
 *   is "not sent · out of credits" under the credits line, not "answered by relay · nothing was changed".
 */

import { isGeneratedPath } from "@relay/supervisor";
import { type Component, truncateToWidth } from "@relay/tui";
import { getAgentDir } from "../../../config.js";
import { isOutOfRelayCredits } from "../../../core/friendly-errors.js";
import { PlanUsageStore } from "../../../core/plan-usage/store.js";
import type { PlanProvider } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import type { ChatAgentEvent, ChatSurface, ChatSurfaceHost, ChatSurfacePart } from "./chat-surface.js";
import { type FileChangeSummary, mergeTurnFileChanges } from "./edit-summary.js";
import { changedSince, type TurnSnapshot, takeTurnSnapshot } from "./turn-snapshot.js";

export interface AnswerFacts {
	/** "claude", "codex", or the provider's own name. */
	by: string;
	/**
	 * Added 20 Nov 2026: Relay's gateway refused the reply for want of credits, so nothing answered. The line says "not
	 * sent · out of credits" (or "stopped · out of credits · …" when tools ran first), never "answered by relay".
	 */
	outOfCredits?: boolean;
	toolCalls: number;
	/** The plan the reply ran on, and the share of its 5-hour window it used; unset when unknown. */
	share?: { provider: PlanProvider; pct: number };
	/** Tool calls that wrote files. */
	writes: number;
	/** Files the reply changed, as the change summary under it counts them. */
	files?: number;
}

/** "answered from the repo by claude · 4 tool calls · under 1% of your Claude 5-hour window · nothing was changed". */
export function answerWords(facts: AnswerFacts): string {
	if (facts.outOfCredits && facts.toolCalls === 0) return "not sent · out of credits";
	const parts = facts.outOfCredits
		? ["stopped · out of credits"]
		: [facts.toolCalls > 0 ? `answered from the repo by ${facts.by}` : `answered by ${facts.by}`];
	if (facts.toolCalls > 0) parts.push(`${facts.toolCalls} tool ${facts.toolCalls === 1 ? "call" : "calls"}`);
	if (facts.share) {
		const pct = facts.share.pct < 1 ? "under 1%" : `${Math.round(facts.share.pct)}%`;
		parts.push(`${pct} of your ${facts.share.provider === "codex" ? "ChatGPT" : "Claude"} 5-hour window`);
	}
	const files = facts.files ?? 0;
	parts.push(
		files > 0
			? `${files} ${files === 1 ? "file" : "files"} changed`
			: facts.writes === 0
				? "nothing was changed"
				: `${facts.writes} ${facts.writes === 1 ? "edit" : "edits"} made`,
	);
	return parts.join(" · ");
}

/** The AI's family as the canvas names it: "claude", "codex", else the provider's own name. */
export function familyOf(provider: string | undefined): { by: string; plan?: PlanProvider } {
	const id = (provider ?? "").toLowerCase();
	if (id.includes("anthropic") || id.includes("claude")) return { by: "claude", plan: "claude" };
	if (id.includes("codex") || id.includes("openai") || id.includes("chatgpt")) return { by: "codex", plan: "codex" };
	return { by: provider || "Relay" };
}

/** Tools that change files. */
const WRITING_TOOLS = new Set(["edit", "write", "multi_edit", "apply_patch", "notebook_edit"]);

/** The answer line in the chat: two leading spaces, quiet, cut to the width. */
export class AnswerLine implements Component {
	constructor(private readonly facts: AnswerFacts) {}

	render(width: number): string[] {
		return ["", truncateToWidth(`  ${theme.fg("muted", answerWords(this.facts))}`, width, "…")];
	}

	invalidate(): void {}
}

export interface AnswerLinePartOptions {
	/** The plan meter's 5-hour share for a provider now; the real store unless given. */
	planPct?: (provider: PlanProvider) => number | undefined;
	/** The files changed in `cwd` since the reply began, by git; the real snapshot unless given (tests). */
	gitChanges?: (cwd: string) => { since: () => string[] } | undefined;
}

/** The worktree at `cwd` as git sees it now, and later the files that differ from it, generated ones left out. */
function gitChangesSince(cwd: string): { since: () => string[] } | undefined {
	const snapshot: TurnSnapshot | undefined = takeTurnSnapshot(cwd);
	if (!snapshot) return undefined;
	return {
		since: () => {
			try {
				const { changed, created } = changedSince(snapshot);
				return [...new Set([...changed, ...created])].filter((path) => !isGeneratedPath(path));
			} catch {
				return [];
			}
		},
	};
}

/** Puts the answer line under each reply of the chat's own agent. */
export function answerLinePart(options: AnswerLinePartOptions = {}): ChatSurfacePart {
	return {
		id: "answer-line",
		install(surface: ChatSurface, host: ChatSurfaceHost) {
			let store: PlanUsageStore | undefined;
			const planPct =
				options.planPct ??
				((provider: PlanProvider) => {
					store ??= new PlanUsageStore(getAgentDir());
					return store.latest(provider)?.fiveHourPct;
				});
			const gitChanges = options.gitChanges ?? gitChangesSince;
			let sinceStart: { since: () => string[] } | undefined;
			let tools = 0;
			let writes = 0;
			let changed = new Map<string, FileChangeSummary>();
			let before: Partial<Record<PlanProvider, number | undefined>> = {};
			return surface.onAgentEvent((event: ChatAgentEvent) => {
				if (event.type === "agent_start") {
					tools = 0;
					writes = 0;
					changed = new Map();
					try {
						sinceStart = gitChanges(host.cwd());
					} catch {
						sinceStart = undefined;
					}
					before = { claude: planPct("claude"), codex: planPct("codex") };
				} else if (event.type === "tool_execution_end") {
					tools += 1;
					if (!event.isError && event.toolName && WRITING_TOOLS.has(event.toolName)) writes += 1;
				} else if (event.type === "turn_end" && event.message && event.toolResults) {
					// The same count as the change summary under the reply, so the two never disagree.
					try {
						mergeTurnFileChanges(
							changed,
							event.message as Parameters<typeof mergeTurnFileChanges>[1],
							event.toolResults as Parameters<typeof mergeTurnFileChanges>[2],
							host.cwd(),
						);
					} catch {
						// A turn whose results cannot be read counts no files.
					}
				} else if (event.type === "agent_end") {
					const last = [...(event.messages ?? [])].reverse().find((message) => message.role === "assistant");
					if (!last) return;
					const family = familyOf(last.provider);
					let share: AnswerFacts["share"];
					if (family.plan) {
						const after = planPct(family.plan);
						const start = before[family.plan];
						if (after !== undefined)
							share = { provider: family.plan, pct: Math.max(0, after - (start ?? after)) };
					}
					// Edits no tool reported (plain Python writes, shell redirects) are still changes.
					const files = Math.max(changed.size, tools > 0 ? (sinceStart?.since().length ?? 0) : 0);
					sinceStart = undefined;
					host.appendToChat(
						new AnswerLine({
							by: family.by,
							...(isOutOfRelayCredits(last) ? { outOfCredits: true } : {}),
							toolCalls: tools,
							writes,
							...(files > 0 ? { files } : {}),
							...(share ? { share } : {}),
						}),
					);
				}
			});
		},
	};
}
