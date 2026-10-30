/**
 * M04 · PROVIDER RETRY (match the canvas, 30 Oct 2026). While the provider is down and Relay waits to try again, the
 * live region above the prompt shows one box, with a countdown and nothing that spins:
 *
 *     ╭──────────────────────────────────────────────────────────────────────────────────────────────────╮
 *     │ claude · #224 csv-unicode · Waiting for provider                                                 │
 *     │ Anthropic overloaded (529) · retrying in 27s · attempt  5/10 · nothing lost                      │
 *     │ the provider's side, not yours · your draft and queue are saved · every attempt is in relay log 224│
 *     │ r retry now   esc stop retrying                                                                  │
 *     ╰──────────────────────────────────────────────────────────────────────────────────────────────────╯
 *
 * - The countdown ticks at 1 Hz on the shared clock (`motionClock`), in every motion mode: it is a number, not an
 *   animation. Seconds and the attempt number sit in fixed 2-character slots, so the line never shifts.
 * - The line format is stable, so a script can retry on it: `<who> · <task> · Waiting for provider`, then
 *   `<Provider> <trouble> (<status>) · retrying in <s>s · attempt <n>/<max> · nothing lost`.
 * - r retries now (where the connection can), esc stops retrying (the ladder's rung 1 already does).
 *
 * `providerRetryHub` is how the chat tells the block a retry started or ended; the block itself is a live block of
 * `controlPart` (`control-part.ts`).
 */

import { type Component, motionClock, truncateToWidth, visibleWidth } from "@relay/tui";
import { APP_NAME } from "../../../config.js";
import { theme } from "../theme/theme.js";

/** One provider retry as the chat saw it start. */
export interface ProviderRetry {
	/** Who is waiting: "relay" for the chat's own agent (decision 5), else the agent's name. */
	who: string;
	/** The task it is for, as the board names it ("#224 csv-unicode"); unset for the chat itself. */
	task?: string;
	/** What `relay log` takes for the task, so the line can name where every attempt is. */
	logRef?: string;
	/** The model's provider id: "anthropic", "openai", … */
	provider?: string;
	errorMessage: string;
	attempt: number;
	maxAttempts: number;
	/** When the next attempt goes, in epoch ms. */
	retryAt: number;
}

const PROVIDER_NAMES: Record<string, string> = {
	anthropic: "Anthropic",
	"claude-plan": "Anthropic",
	openai: "OpenAI",
	"openai-codex": "OpenAI",
	"codex-plan": "OpenAI",
	google: "Google",
	"google-gemini-cli": "Google",
	xai: "xAI",
	groq: "Groq",
	mistral: "Mistral",
	openrouter: "OpenRouter",
	"github-copilot": "GitHub Copilot",
};

/** The provider's name as people write it. */
export function providerName(provider: string | undefined): string {
	if (!provider) return "The provider";
	return PROVIDER_NAMES[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}

/** "Anthropic overloaded (529)": the provider, what is wrong on its side, and the status when the error says it. */
export function providerTrouble(provider: string | undefined, errorMessage: string): string {
	const status = /\b(408|409|429|500|502|503|504|529)\b/u.exec(errorMessage)?.[1];
	const kind =
		status === "529" || /overload/iu.test(errorMessage)
			? "overloaded"
			: status === "429" || /rate.?limit/iu.test(errorMessage)
				? "rate limited"
				: "unavailable";
	return `${providerName(provider)} ${kind}${status ? ` (${status})` : ""}`;
}

/** Two cells, right-aligned: " 8", "27". */
function slot(value: number): string {
	return String(Math.max(0, value)).padStart(2);
}

/** Seconds left until the next attempt, rounded up, never below 0. */
export function secondsLeft(retry: Pick<ProviderRetry, "retryAt">, now: number): number {
	return Math.max(0, Math.ceil((retry.retryAt - now) / 1000));
}

/** The box's four lines, coloured, without the box. */
export function providerRetryLines(
	retry: ProviderRetry,
	now: number,
	options: { canRetryNow?: boolean } = {},
): string[] {
	const who = [retry.who, ...(retry.task ? [retry.task] : [])].join(" · ");
	const where = retry.logRef ? ` · every attempt is in ${APP_NAME} log ${retry.logRef}` : "";
	const keys = [
		...(options.canRetryNow === false ? [] : [`${theme.fg("muted", "r")} ${theme.fg("text", "retry now")}`]),
		`${theme.fg("muted", "esc")} ${theme.fg("text", "stop retrying")}`,
	].join("   ");
	return [
		`${theme.fg("muted", `${who} ·`)} ${theme.fg("text", "Waiting for provider")}`,
		`${theme.bold(theme.fg("text", providerTrouble(retry.provider, retry.errorMessage)))} ${theme.fg("text", "·")} ${theme.fg(
			"warning",
			`retrying in ${slot(secondsLeft(retry, now))}s`,
		)} ${theme.fg("text", `· attempt ${slot(retry.attempt)}/${retry.maxAttempts} · nothing lost`)}`,
		theme.fg("muted", `the provider's side, not yours · your draft and queue are saved${where}`),
		keys,
	];
}

/** The lines in a rounded box `width` wide (rules in the rule colour); nothing wraps. */
export function boxed(lines: readonly string[], width: number): string[] {
	const inner = Math.max(4, width - 4);
	const edge = (left: string, right: string) => theme.fg("borderMuted", `${left}${"─".repeat(width - 2)}${right}`);
	return [
		edge("╭", "╮"),
		...lines.map((line) => {
			const cut = truncateToWidth(line, inner, "…");
			const pad = " ".repeat(Math.max(0, inner - visibleWidth(cut)));
			return `${theme.fg("borderMuted", "│")} ${cut}${pad} ${theme.fg("borderMuted", "│")}`;
		}),
		edge("╰", "╯"),
	];
}

/** Who tells the block a retry started, ended, or should go now. One per process; the chat owns it. */
export class ProviderRetryHub {
	private current: ProviderRetry | undefined;
	private readonly listeners = new Set<() => void>();
	/** Set by the chat when its connection can skip the wait. */
	retryNow: (() => void) | undefined;

	get retry(): ProviderRetry | undefined {
		return this.current;
	}

	start(retry: ProviderRetry): void {
		this.current = retry;
		this.emit();
	}

	end(): void {
		if (!this.current) return;
		this.current = undefined;
		this.emit();
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(): void {
		for (const listener of [...this.listeners]) listener();
	}
}

export const providerRetryHub = new ProviderRetryHub();

/** The live block: the box while a retry waits, nothing otherwise. Ticks at 1 Hz while shown. */
export class ProviderRetryBlock implements Component {
	private stopClock: (() => void) | undefined;

	constructor(
		private readonly hub: ProviderRetryHub,
		private readonly now: () => number,
		private readonly requestRender: () => void,
	) {}

	/** Starts or stops the clock to match whether there is a retry to count down. */
	sync(): void {
		if (this.hub.retry && !this.stopClock) {
			this.stopClock = motionClock.subscribe((tick) => {
				if (tick.timers) this.requestRender();
			});
		} else if (!this.hub.retry && this.stopClock) {
			this.stopClock();
			this.stopClock = undefined;
		}
		this.requestRender();
	}

	dispose(): void {
		this.stopClock?.();
		this.stopClock = undefined;
	}

	render(width: number): string[] {
		const retry = this.hub.retry;
		if (!retry) return [];
		return boxed(providerRetryLines(retry, this.now(), { canRetryNow: this.hub.retryNow !== undefined }), width);
	}

	invalidate(): void {}
}
