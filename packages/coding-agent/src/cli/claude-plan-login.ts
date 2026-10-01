/**
 * `relay login claude`: the Claude plan sign-in from the shell (on unless RELAY_CLAUDE_PLAN=0 or the catalogue's switch
 * turned the route off, which it then says). The same steps as the /login
 * row: the runtime download with consent, Claude Code's own `claude auth status`, the question before an existing
 * Claude Code login is used, Anthropic's `claude auth login` in this terminal when there is none, and a connection
 * check that makes no model call. Relay stores only a marker; Claude Code keeps the login.
 */

import { join } from "node:path";
import { getAgentDir } from "../config.js";
import { AuthStorage } from "../core/auth-storage.js";
import {
	CLAUDE_PLAN_NOTICE,
	checkClaudePlanConnection,
	claudePlanAdoptQuestion,
	defaultClaudeInteractiveRunner,
	describeRuntimeInstall,
	signInToClaudePlan,
} from "../core/claude-plan/auth.js";
import { describeClaudePlanSwitchRemap, remapAfterClaudePlanSwitch } from "../core/claude-plan/migrate.js";
import { CLAUDE_PLAN_LOGIN_LABEL, CLAUDE_PLAN_PROVIDER_NAME, claudePlanSwitch } from "../core/claude-plan/provider.js";
import type { RemapSettings } from "../core/claude-plan/remap.js";
import { ClaudePlanRuntimeError } from "../core/claude-plan/runtime.js";
import { getModelCatalogCachePath } from "../core/model-catalog-cache.js";
import { providerCheckResult } from "../core/provider-check.js";
import { SettingsManager } from "../core/settings-manager.js";
import { askInTerminal } from "./terminal-question.js";

function isRemapSettings(settings: Partial<RemapSettings>): settings is RemapSettings {
	return (
		typeof settings.getDefaultProvider === "function" &&
		typeof settings.getDefaultModel === "function" &&
		typeof settings.setDefaultModelAndProvider === "function" &&
		typeof settings.getGlobalSettings === "function" &&
		typeof settings.setModelTiers === "function"
	);
}

export interface ClaudePlanLoginCommandOptions {
	/** Whether a person is at this terminal. */
	interactive: boolean;
	env?: NodeJS.ProcessEnv;
	agentDir?: string;
	authStorage?: AuthStorage;
	settings?: Pick<SettingsManager, "getClaudeExecutable" | "getNpmCommand"> & Partial<RemapSettings>;
	/** A yes-or-no question; undefined when nobody answered. */
	ask?: (question: string) => Promise<boolean | undefined>;
	log?: (line: string) => void;
	error?: (line: string) => void;
	signIn?: typeof signInToClaudePlan;
	checkConnection?: typeof checkClaudePlanConnection;
}

/** Runs `relay login claude`. Returns the exit code: 0 once connected and checked, 1 otherwise. */
export async function runClaudePlanLoginCommand(options: ClaudePlanLoginCommandOptions): Promise<number> {
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const ask = options.ask ?? ((question: string) => askInTerminal(question));
	const catalogPath = getModelCatalogCachePath(agentDir);

	const routeSwitch = claudePlanSwitch({ env, catalogPath });
	if (!routeSwitch.active) {
		error(routeSwitch.message);
		return 1;
	}
	if (!options.interactive) {
		error(
			`Signing in to the ${CLAUDE_PLAN_PROVIDER_NAME} needs a person at a terminal: Claude Code's sign-in opens a browser.`,
		);
		return 1;
	}
	const settings = options.settings ?? SettingsManager.create(process.cwd(), agentDir);
	const authStorage = options.authStorage ?? AuthStorage.create(join(agentDir, "auth.json"));
	const executableOverride = settings.getClaudeExecutable();

	log(CLAUDE_PLAN_LOGIN_LABEL);
	log(CLAUDE_PLAN_NOTICE);
	log("");
	try {
		const result = await (options.signIn ?? signInToClaudePlan)({
			authStorage,
			agentDir,
			env,
			catalogPath,
			executableOverride,
			npmCommand: settings.getNpmCommand(),
			consent: async (request) => {
				for (const line of describeRuntimeInstall(request)) log(line);
				return (await ask("Download it now?")) === true;
			},
			confirmExistingLogin: async (status) => (await ask(claudePlanAdoptQuestion(status))) === true,
			runLogin: defaultClaudeInteractiveRunner,
			progress: log,
		});
		if (result.kind === "declined") {
			error(result.message);
			return 1;
		}
		const check = await (options.checkConnection ?? checkClaudePlanConnection)({
			agentDir,
			env,
			catalogPath,
			executableOverride,
		});
		if (check?.outcome === "ok") {
			log(`Connected the ${CLAUDE_PLAN_PROVIDER_NAME} through your Claude Code sign-in.`);
			log(`Connection check: ${providerCheckResult(check)}; no model was asked.`);
			// On a machine that used Relay's removed Claude sign-in, this was the switch: saved anthropic/<id> choices move.
			if (isRemapSettings(settings)) {
				const moved = remapAfterClaudePlanSwitch({ settings, authStorage, agentDir, env, catalogPath });
				if (moved) {
					await (settings as Partial<Pick<SettingsManager, "flush">>).flush?.();
					log(describeClaudePlanSwitchRemap(moved));
				}
			}
			return 0;
		}
		error(
			`The ${CLAUDE_PLAN_PROVIDER_NAME} is connected, but its check did not pass: ${check ? `${providerCheckResult(check)}${check.error ? `: ${check.error}` : ""}` : "it did not run"}.`,
		);
		return 1;
	} catch (failure) {
		if (failure instanceof ClaudePlanRuntimeError && failure.code === "consent_refused") {
			error("Not connected: the Claude Agent SDK was not downloaded.");
			return 1;
		}
		error(
			`Could not connect the ${CLAUDE_PLAN_PROVIDER_NAME}: ${failure instanceof Error ? failure.message : String(failure)}`,
		);
		return 1;
	}
}
