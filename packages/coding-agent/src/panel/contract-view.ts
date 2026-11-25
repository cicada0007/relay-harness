/**
 * The contract in `relay panel` (REPO-12, LOGIN_PLAN §2 F5): what a queue's first task is held to and what comes back,
 * read from the same facts the terminal reads before `relay queue run` works it. The F4 screen shows it once its choice
 * is added, and Get started's run step shows it before the first run.
 *
 * It only reads: the gates are the verified-only blueprint as the record beside the queue has it (REPO-03), and a
 * command setup has not tried yet is not among them, since the run's pre-task check tries it before any task.
 */

import { loadBlueprintWithWarnings, verifiedBlueprint } from "@relay/supervisor";
import { taskRunsOnClaudePlan } from "../core/claude-plan/unattended.js";
import type { QueueScope } from "../core/fleet/actions.js";
import {
	contractResult,
	contractRows,
	firstTaskOf,
	type PushPorts,
	runLifetime,
	taskContract,
} from "../core/queue/contract.js";
import { setupRecordFor } from "../core/queue/control.js";
import { effectivePolicy, readOrgPolicy, readTeamCeilings } from "../core/queue/policy.js";
import { cachedPlan } from "../core/relay-account/plan.js";
import { SettingsManager } from "../core/settings-manager.js";
import type { PanelContractView } from "./api-types.js";

export async function readContract(input: {
	scope: QueueScope;
	/** The task the page means. Its contract is shown only while it is the queue's first task. */
	taskId?: string;
	/** Tests stand in for GitHub. */
	push?: PushPorts;
}): Promise<PanelContractView> {
	const { scope } = input;
	const queue = await scope.store.read();
	const task = firstTaskOf(queue);
	if (!task || (input.taskId !== undefined && task.id !== input.taskId)) {
		return {};
	}
	const loaded = await loadBlueprintWithWarnings(queue.repo.path);
	const blueprint = loaded
		? verifiedBlueprint(loaded.blueprint, (await setupRecordFor(scope.dir, loaded.blueprint)).record)
		: undefined;
	const policy = effectivePolicy(await readOrgPolicy(scope.agentDir), queue.policy, readTeamCeilings(scope.agentDir));
	const result = await contractResult(
		{ ...(queue.repo.github ? { github: queue.repo.github } : {}), draft: policy.autonomy.value === "propose" },
		input.push,
	);
	// The page reads the plan from the cache, as it does to say a run starts attached; the run's gate asks again.
	const attached = !cachedPlan(scope.agentDir).plan.limits.unattended;
	const settings = SettingsManager.create(queue.repo.path, scope.agentDir);
	const claudePlan = taskRunsOnClaudePlan(task.route?.model, settings);
	// 25 Nov 2026: the provider as the page can read it without loading models, so a limit on Relay's models is in credits.
	const provider = task.route?.model?.split("/")[0] ?? settings.getDefaultProvider();
	const creditsTaskLimit = settings.getCreditsTaskLimitUsd();
	const contract = taskContract({
		task,
		blueprint,
		policy,
		result,
		attached,
		claudePlan,
		...(provider ? { provider } : {}),
		...(creditsTaskLimit === undefined ? {} : { creditsTaskLimit }),
	});
	return {
		contract: {
			taskId: task.id,
			title: task.title,
			brief: task.brief,
			budgets: { ...task.budgets },
			rows: contractRows(contract),
			lifetime: runLifetime(contract, "panel"),
			attached,
			checkable: contract.checkable,
			gates: contract.gates,
			...(contract.fixes ? { fixes: { ...contract.fixes } } : {}),
			result: contract.result,
		},
	};
}
