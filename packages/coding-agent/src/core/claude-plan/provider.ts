/**
 * The `claude-plan` provider: Anthropic's models run through the person's own Claude Code login, by way of the Claude
 * Agent SDK (api `claude-agent-sdk`). Its models are the anthropic catalogue entries under the same ids. Nothing here is
 * reachable unless the route is on: on by default, unless RELAY_CLAUDE_PLAN=0 turns it off locally or the downloaded
 * catalogue's `claudePlan.enabled` switches it off (which can only turn it off).
 *
 * packages/ai never imports the SDK: the api is registered here, lazily, through registerApiProvider, whenever the model
 * registry loads with the route on.
 */
import { type Api, type Model, registerApiProvider } from "@relay/ai";
import { APP_NAME } from "../../config.js";
import { readModelCatalogClaudePlanEnabled } from "../model-catalog-cache.js";
import { noteClaudeCodeSource } from "./errors.js";
import { compareClaudeCodeVersions, minClaudeCodeVersionFor } from "./models.js";
import {
	CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION,
	CLAUDE_PLAN_OPTED_OUT_MESSAGE,
	type ClaudeCodeExecutable,
	isClaudePlanEnabled,
} from "./runtime.js";
import { streamClaudePlan } from "./stream.js";

export const CLAUDE_PLAN_PROVIDER = "claude-plan";
export const CLAUDE_PLAN_API = "claude-agent-sdk";
export const CLAUDE_PLAN_PROVIDER_NAME = "Claude plan";
/** The /login and first-run row, named for what the person has. */
export const CLAUDE_PLAN_LOGIN_LABEL = "Claude Pro/Max — sign in with your Claude account";
/** The same row in a list too narrow for the whole label (60 columns). */
export const CLAUDE_PLAN_LOGIN_SHORT_LABEL = "Claude Pro/Max — sign in";
/** The terminal command that signs in, for screens that cannot run Claude Code's browser sign-in (the panel). */
export const CLAUDE_PLAN_LOGIN_COMMAND = `${APP_NAME} login claude`;

/** An anthropic catalogue entry served through Claude Code, with the oldest Claude Code that runs it. */
export type ClaudePlanModel = Model<Api> & { minClaudeCodeVersion?: string };

export interface ClaudePlanSwitchOptions {
	/** Read for RELAY_CLAUDE_PLAN (the local opt-out). Defaults to process.env. */
	env?: NodeJS.ProcessEnv;
	/** The downloaded catalogue (`getModelCatalogCachePath()`), for the remote switch. Unset reads no remote switch. */
	catalogPath?: string;
}

export type ClaudePlanSwitch = { active: true } | { active: false; reason: "flag" | "remote"; message: string };

export const CLAUDE_PLAN_REMOTE_OFF_MESSAGE =
	"Claude Pro/Max is switched off in Relay for now (Relay's model catalogue says claudePlan.enabled is false). Your Claude login is untouched; an Anthropic API key works meanwhile.";

/** Whether the route is on, and if not, why. The remote switch is read only when the route is not opted out locally. */
export function claudePlanSwitch(options: ClaudePlanSwitchOptions = {}): ClaudePlanSwitch {
	if (!isClaudePlanEnabled(options.env)) {
		return {
			active: false,
			reason: "flag",
			message: CLAUDE_PLAN_OPTED_OUT_MESSAGE,
		};
	}
	if (readModelCatalogClaudePlanEnabled(options.catalogPath) === false) {
		return { active: false, reason: "remote", message: CLAUDE_PLAN_REMOTE_OFF_MESSAGE };
	}
	return { active: true };
}

export function isClaudePlanActive(options: ClaudePlanSwitchOptions = {}): boolean {
	return claudePlanSwitch(options).active;
}

/** The claude-plan models: every anthropic catalogue entry, under the same id, named for the route. */
export function claudePlanModels(catalog: readonly Model<Api>[]): ClaudePlanModel[] {
	return catalog
		.filter((model) => model.provider === "anthropic")
		.map((model) => {
			const minClaudeCodeVersion = minClaudeCodeVersionFor(model.id);
			return {
				...model,
				provider: CLAUDE_PLAN_PROVIDER,
				api: CLAUDE_PLAN_API,
				name: `${model.name} (${CLAUDE_PLAN_PROVIDER_NAME})`,
				...(minClaudeCodeVersion ? { minClaudeCodeVersion } : {}),
			};
		});
}

/*
 * The Claude Code version the route runs: the one last resolved in this process (a `claude.executable` override is
 * probed when signing in or checking the connection), else the version the pinned SDK ships.
 */
let resolvedClaudeCodeVersion: string | undefined;

/**
 * Records the binary just resolved, so the model list greys out what it is too old for, and a refusal for being too old
 * names the fix that works for it (updating Relay for its own Claude, `claude update` for a `claude.executable`).
 */
export function rememberClaudePlanExecutable(
	executable: Pick<ClaudeCodeExecutable, "claudeCodeVersion"> & Partial<Pick<ClaudeCodeExecutable, "source">>,
): void {
	resolvedClaudeCodeVersion = executable.claudeCodeVersion;
	if (executable.source) noteClaudeCodeSource(executable.source === "override" ? "own" : "bundled");
}

/** Forgets the resolved binary (tests, and a changed `claude.executable`). */
export function forgetClaudePlanExecutable(): void {
	resolvedClaudeCodeVersion = undefined;
	noteClaudeCodeSource("bundled");
}

export function claudePlanClaudeCodeVersion(): string {
	return resolvedClaudeCodeVersion ?? CLAUDE_AGENT_SDK_BUNDLED_CLAUDE_CODE_VERSION;
}

/** Why a claude-plan model cannot run on this machine's Claude Code, or undefined when it can (or is not claude-plan). */
export function claudePlanUnavailableReason(
	model: Pick<Model<Api>, "provider" | "id">,
	claudeCodeVersion: string = claudePlanClaudeCodeVersion(),
): string | undefined {
	if (model.provider !== CLAUDE_PLAN_PROVIDER) return undefined;
	const minimum = minClaudeCodeVersionFor(model.id);
	if (minimum === undefined || compareClaudeCodeVersions(claudeCodeVersion, minimum) >= 0) return undefined;
	return `needs Claude Code ${minimum} or newer; Relay's Claude plan runtime has ${claudeCodeVersion}`;
}

/**
 * Registers the `claude-agent-sdk` api with S7/S8's stream (one-shot without tools, the live conversation with them).
 * Called by the model registry whenever it loads with the route on; its settings come from configureClaudePlanStream.
 */
export function registerClaudePlanApiProvider(): void {
	registerApiProvider(
		{ api: CLAUDE_PLAN_API, stream: streamClaudePlan, streamSimple: streamClaudePlan },
		CLAUDE_PLAN_PROVIDER,
	);
}
