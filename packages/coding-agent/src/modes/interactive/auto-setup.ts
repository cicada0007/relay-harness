/**
 * FIRST RUN SETS ITSELF UP (23 Nov 2026, the founder: "when the user signs up, they don't need to configure anything").
 *
 * From the install to a chat ready for the first task with no question but the one nothing can answer for the person:
 * approving the sign-in in the browser, which opens by itself. Everything else is decided here:
 *
 * - **The AI.** The chat's AI already set up (a key in the environment, a model from before) stays. Else claude signed
 *   in with a Claude account, while the Claude plan route is on. Else Relay's own models, when they are on for the
 *   account (the welcome credits make them so). Else ChatGPT signed in through codex, or a key in the environment. Only
 *   when none of those is there is Connect AI shown, as one list.
 * - **The mode** is Auto, with nothing to choose.
 * - **The repository** is the folder Relay started in, when it is one; any other folder opens the chat all the same.
 * - **Nothing slow** waits in front of the prompt: the proof commands are found when a task needs them.
 *
 * Then one line says what was set up ("You have $10 in credits, for 30 days. Auto picks the model for each task.") and
 * one dim line where to change it. Everything here is a pure function of its inputs or its ports, so it is tested
 * without a terminal, a site or a CLI.
 */

import { APP_NAME } from "../../config.js";
import type { FoundAi } from "../../core/found-ai.js";
import type { RelayCredits } from "../../core/relay-credits/credits-wire.js";
import type { RelayModelsReadiness } from "../../core/relay-models/roster.js";
import { formatDollars } from "./onboarding-steps.js";

/** What first run uses for the chat, decided without asking. */
export type AutoAi =
	/** The chat's AI was already set up: a key in the environment, a model from before. */
	| { kind: "ready" }
	/** claude is signed in with a Claude account: the chat runs on that plan. */
	| { kind: "claude-plan"; found: FoundAi }
	/** Relay's own models, on for the account: Auto picks one for each task. */
	| { kind: "relay" }
	/** ChatGPT (Relay's own sign-in, or codex's), or a key in the environment. */
	| { kind: "found"; found: FoundAi }
	/** Nothing to use: Connect AI asks, as one list. `needsCredits` when Relay's models only need credits. */
	| { kind: "ask"; needsCredits: boolean };

export interface AutoAiPorts {
	/** Whether the chat's AI is already set up and can run. */
	modelReady(): boolean;
	/** What this computer already has (core/found-ai.ts); started while the person was signing in. */
	found(): Promise<FoundAi | undefined>;
	/** Whether the Claude plan route is on, so claude's sign-in can run the chat. */
	claudePlanRoute: boolean;
	/** Whether Relay's models are on for this account now ("off" when not signed in). */
	relayModels(): Promise<RelayModelsReadiness>;
}

/**
 * The AI, in the order above. Each probe is asked only when the ones before it gave nothing, and none of them throws
 * out of here: a probe that fails counts as nothing found.
 */
export async function decideAutoAi(ports: AutoAiPorts): Promise<AutoAi> {
	if (ports.modelReady()) return { kind: "ready" };
	const found = await ports.found().catch(() => undefined);
	if (found?.kind === "claude-plan" && ports.claudePlanRoute) return { kind: "claude-plan", found };
	const relay = await ports.relayModels().catch((): RelayModelsReadiness => "off");
	if (relay === "ready") return { kind: "relay" };
	if (found && found.kind !== "claude-plan") return { kind: "found", found };
	return { kind: "ask", needsCredits: relay === "needs-credits" };
}

/** What the chat ended up on, for the line that says setup is done. */
export type AutoSetupChat = { kind: "relay" } | { kind: "own"; name: string };

/** Whole days until `at`, rounded up; undefined for a date that cannot be read. */
function daysUntil(at: string | null | undefined, now: number): number | undefined {
	if (!at) return undefined;
	const time = Date.parse(at);
	return Number.isFinite(time) ? Math.max(0, Math.ceil((time - now) / 86_400_000)) : undefined;
}

/**
 * The one line when setup is done, then where to change it. Credits are named only as the site sent them: the balance,
 * and for how long when the welcome bonus (or a gift) says when it ends.
 */
export function autoSetupDoneLines(input: { chat: AutoSetupChat; credits?: RelayCredits | undefined; now: number }): {
	done: string;
	later: string;
} {
	const later = `Change any of this later: ${APP_NAME} agents, /login, /model, /settings.`;
	if (input.chat.kind === "own") return { done: `Using ${input.chat.name}. Give it a task.`, later };
	const credits = input.credits;
	if (!credits || !(credits.balance > 0)) {
		return { done: "Using Relay's models. Auto picks the model for each task.", later };
	}
	const days = daysUntil(credits.welcome?.expiresAt ?? credits.giftExpiresAt, input.now);
	const lasting = days && days > 0 ? `, for ${days} ${days === 1 ? "day" : "days"}` : "";
	return {
		done: `You have ${formatDollars(Math.round(credits.balance * 100) / 100)} in credits${lasting}. Auto picks the model for each task.`,
		later,
	};
}
