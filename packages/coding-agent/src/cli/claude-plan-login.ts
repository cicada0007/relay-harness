/**
 * `relay login claude`: the Claude Pro/Max sign-in from the shell, in one step and with no question (on unless
 * RELAY_CLAUDE_PLAN=0 or the catalogue's switch turned the route off, which it then says). The same steps as the /login
 * row: Claude is downloaded the first time (one line, then a tick), Claude's own login on this computer is used when it
 * is a Claude account, the browser sign-in opens in this terminal when there is none (or from the Relay window, which
 * runs these same steps with its own `runLogin`, D-85), a check with no model call, and
 * the model switch: a missing or unrunnable default becomes Claude Sonnet 5.5, and saved anthropic/<id> picks Anthropic
 * cannot run here move to claude-plan/<id>. Relay stores only a marker; Claude keeps the login.
 */

import { join } from "node:path";
import { getAgentDir } from "../config.js";
import { AuthStorage } from "../core/auth-storage.js";
import {
	CLAUDE_NOT_SIGNED_IN,
	type ClaudeInteractiveRunner,
	ClaudePlanAuthError,
	checkClaudePlanConnection,
	claudePlanSignedInLine,
	defaultClaudeInteractiveRunner,
	describeClaudePlanFailure,
	signInToClaudePlan,
} from "../core/claude-plan/auth.js";
import {
	adoptClaudePlanModels,
	describeClaudePlanSwitchRemap,
	remapAfterClaudePlanSwitch,
} from "../core/claude-plan/migrate.js";
import { CLAUDE_PLAN_LOGIN_COMMAND, CLAUDE_PLAN_LOGIN_LABEL, claudePlanSwitch } from "../core/claude-plan/provider.js";
import { claudePlanModelLabel, type RemapSettings } from "../core/claude-plan/remap.js";
import { claudeSignInBlocker } from "../core/counts/codes.js";
import { countBlocked } from "../core/counts/sender.js";
import { nudgeRemoteSync } from "../core/fleet/nudge.js";
import { getModelCatalogCachePath } from "../core/model-catalog-cache.js";
import { ModelRegistry } from "../core/model-registry.js";
import { providerCheckResult } from "../core/provider-check.js";
import { SettingsManager } from "../core/settings-manager.js";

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
	/** Whether a person is at this terminal: only then can the browser sign-in open here. */
	interactive: boolean;
	env?: NodeJS.ProcessEnv;
	agentDir?: string;
	authStorage?: AuthStorage;
	settings?: Pick<SettingsManager, "getClaudeExecutable" | "getNpmCommand"> & Partial<RemapSettings>;
	/** The registry the model switch reads; defaults to one over `authStorage` and the agent folder. */
	modelRegistry?: Pick<ModelRegistry, "getAvailable" | "authStorage" | "refresh">;
	log?: (line: string) => void;
	error?: (line: string) => void;
	/**
	 * Runs Claude's browser sign-in where there is no terminal but a person is there (the Relay window, D-85). Takes the
	 * place of the terminal's when set.
	 */
	runLogin?: ClaudeInteractiveRunner;
	signIn?: typeof signInToClaudePlan;
	checkConnection?: typeof checkClaudePlanConnection;
}

/** Runs `relay login claude`. Returns the exit code: 0 once signed in and checked, 1 otherwise. */
export async function runClaudePlanLoginCommand(options: ClaudePlanLoginCommandOptions): Promise<number> {
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const catalogPath = getModelCatalogCachePath(agentDir);

	const routeSwitch = claudePlanSwitch({ env, catalogPath });
	if (!routeSwitch.active) {
		error(routeSwitch.message);
		return 1;
	}
	const settings = options.settings ?? SettingsManager.create(process.cwd(), agentDir);
	const authStorage = options.authStorage ?? AuthStorage.create(join(agentDir, "auth.json"));
	const executableOverride = settings.getClaudeExecutable();

	log(CLAUDE_PLAN_LOGIN_LABEL);
	try {
		const result = await (options.signIn ?? signInToClaudePlan)({
			authStorage,
			agentDir,
			env,
			catalogPath,
			executableOverride,
			npmCommand: settings.getNpmCommand(),
			// The browser sign-in needs a person here or in the window; without one a signed-out Claude says what to run.
			...(options.runLogin
				? { runLogin: options.runLogin }
				: options.interactive
					? { runLogin: defaultClaudeInteractiveRunner }
					: {}),
			progress: log,
		});
		// relayevals.com lists this machine's sign-ins: the sync agent sends the change now rather than on its timer.
		nudgeRemoteSync("connections", agentDir);
		if (result.saveFailure) {
			// This process ends here, so a sign-in kept only in memory is no sign-in at all.
			error(
				`Relay couldn't save your sign-in: ${result.saveFailure.message}. Fix that, then run ${CLAUDE_PLAN_LOGIN_COMMAND} again.`,
			);
			return 1;
		}
		const check = await (options.checkConnection ?? checkClaudePlanConnection)({
			agentDir,
			env,
			catalogPath,
			executableOverride,
		});
		if (check?.outcome !== "ok") {
			const why = check?.error ?? (check ? providerCheckResult(check) : "the check did not run");
			countBlocked(why === CLAUDE_NOT_SIGNED_IN ? "CLAUDE_SIGNIN_NOT_SIGNED_IN" : "PROVIDER_CHECK_FAILED", {
				agentDir,
			});
			error(
				why === CLAUDE_NOT_SIGNED_IN
					? `${CLAUDE_NOT_SIGNED_IN} Run ${CLAUDE_PLAN_LOGIN_COMMAND} again to open the sign-in page.`
					: `Signed in, but Claude did not answer the check: ${why}`,
			);
			return 1;
		}
		let using = "";
		if (isRemapSettings(settings)) {
			const registry =
				options.modelRegistry ??
				ModelRegistry.create(authStorage, join(agentDir, "models.json"), getModelCatalogCachePath(agentDir));
			registry.refresh();
			const adoption = adoptClaudePlanModels({ settings, registry, agentDir });
			// On a machine that used Relay's removed Claude sign-in, a later start would move what is left; do it now.
			const moved = [
				...adoption.moved,
				...(remapAfterClaudePlanSwitch({ settings, authStorage, agentDir, env, catalogPath }) ?? []),
			];
			if (adoption.defaultModel || moved.length > 0) {
				await (settings as Partial<Pick<SettingsManager, "flush">>).flush?.();
			}
			if (adoption.defaultModel) using = ` Using ${claudePlanModelLabel(adoption.defaultModel)}.`;
			log(`${claudePlanSignedInLine(result.status.subscriptionType)}${using}`);
			if (moved.length > 0) log(describeClaudePlanSwitchRemap(moved));
			return 0;
		}
		log(claudePlanSignedInLine(result.status.subscriptionType));
		return 0;
	} catch (failure) {
		countBlocked(claudeSignInBlocker(failure instanceof ClaudePlanAuthError ? failure.code : undefined), {
			agentDir,
		});
		error(describeClaudePlanFailure(failure));
		return 1;
	}
}
