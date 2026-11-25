import type { AppKeybinding } from "../../core/keybindings.js";

export interface FeatureHintContext {
	getKeybinding(action: AppKeybinding): string | undefined;
	isResidentSession: boolean;
	/** Whether this machine has shown a once-per-machine hint before; none has when not given. */
	shownBefore?(id: string): boolean;
	/** Records that a once-per-machine hint has been shown. */
	markShown?(id: string): void;
}

interface FeatureHintDefinition {
	id: string;
	getText(context: FeatureHintContext): string | undefined;
	/** Said once per machine, never on every run (25 Nov 2026). */
	oncePerMachine?: boolean;
}

export interface FeatureHint {
	id: string;
	text: string;
}

/**
 * Each hint tells a person a key or a command they can use, in one grammar: "Press <key> to …" or "Type /<command> to
 * …" (TUI craft spec §6, 25 Nov 2026). No internals (kernel variables, MiB) and no claims about Relay itself.
 */
export const FEATURE_HINTS: readonly FeatureHintDefinition[] = [
	{
		id: "side-question",
		getText: () => "Type /btw <question> to ask something without interrupting the work.",
	},
	{
		id: "prompt-stash",
		getText: ({ getKeybinding }) => {
			const key = getKeybinding("app.prompt.stash");
			return key ? `Press ${key} to put your prompt aside and bring it back later.` : undefined;
		},
	},
	{
		id: "follow-up",
		getText: ({ getKeybinding }) => {
			const key = getKeybinding("app.message.followUp");
			return key ? `Press ${key} to send a message for when the current work finishes.` : undefined;
		},
	},
	{
		id: "heartbeat",
		getText: () => "Type /heartbeat every 10m <instruction> to repeat a task on a schedule.",
	},
	{
		id: "agents-view",
		getText: ({ getKeybinding, isResidentSession }) => {
			if (!isResidentSession) return undefined;
			const key = getKeybinding("app.agents.back");
			return key ? `Press ${key} to see your other sessions, running or idle.` : undefined;
		},
	},
	{
		id: "session-rewind",
		getText: () => "Type /tree to go back to an earlier message.",
	},
	{
		id: "steering",
		getText: () => "Type a message while the work runs to change what it is doing.",
	},
	{
		id: "goal",
		getText: () => "Type /goal <objective> to keep working until the goal is met.",
	},
	{
		id: "refine",
		getText: () => "Type /refine to keep what worked as skills, memory and prompts.",
	},
	{
		id: "context-usage",
		getText: () => "Type /context to see how much context is used and what it cost.",
	},
	{
		id: "session-fork",
		getText: () => "Type /fork to start a new chat from an earlier prompt.",
	},
	{
		id: "compaction",
		getText: () => "Type /compact <instructions> to summarize older messages and free up context.",
	},
	{
		id: "background-running",
		getText: ({ isResidentSession }) =>
			isResidentSession ? "You can close the terminal while your agent keeps running in the background." : undefined,
		oncePerMachine: true,
	},
] as const;

const ONCE_PER_MACHINE = new Set(FEATURE_HINTS.filter((hint) => hint.oncePerMachine).map((hint) => hint.id));

export class FeatureHintDeck {
	private remaining: FeatureHint[] = [];
	private previousId: string | undefined;

	next(context: FeatureHintContext): FeatureHint | undefined {
		if (this.remaining.length === 0) {
			this.refill(context);
		}
		const hint = this.remaining.pop();
		if (hint) {
			this.previousId = hint.id;
			if (ONCE_PER_MACHINE.has(hint.id)) context.markShown?.(hint.id);
		}
		return hint;
	}

	private refill(context: FeatureHintContext): void {
		const hints = FEATURE_HINTS.flatMap((hint) => {
			if (hint.oncePerMachine && context.shownBefore?.(hint.id)) return [];
			const text = hint.getText(context);
			return text ? [{ id: hint.id, text }] : [];
		});
		for (let index = hints.length - 1; index > 0; index--) {
			const target = Math.floor(Math.random() * (index + 1));
			[hints[index], hints[target]] = [hints[target]!, hints[index]!];
		}
		if (hints.length > 1 && hints[hints.length - 1]?.id === this.previousId) {
			[hints[0], hints[hints.length - 1]] = [hints[hints.length - 1]!, hints[0]!];
		}
		this.remaining = hints;
	}
}
