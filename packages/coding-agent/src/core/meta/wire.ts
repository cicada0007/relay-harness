/**
 * THE META-HARNESS, WIRED (D-103): the real parts in a queue run.
 *
 * Each part was built alone behind its own switch (Understand D-100, Route and Record D-101, Verify D-99). Here they
 * are made from what the queue run already has, through what each part's module exports, and handed to `metaParts`
 * (`parts.ts`) for every task's attempt while the part is on (`switch.ts`: with `RELAY_META=1`, every part unless its
 * own variable says off). A part that is off is left out, so the arm runner's plain stand-in (D-98) works in its place:
 * the queue's own checks and difficulty, one Relay arm or `meta.attempts` of them, the first attempt that passes.
 *
 * - **Understand** is made once for the run (`understandFor`), so tasks of one repository starting together make one
 *   runnable snapshot, and each task's question is stopped by that task's own signal.
 * - **Route and Record** are made once for the run (`routerParts`), so a run of tasks asks the person's Claude Code and
 *   Codex whether they are signed in once every ten minutes, not once a task. The router is told when a task is worked
 *   one attempt at a time, so it never explores on one (D-101, amended 25 Oct 2026), and since round 3 which harnesses
 *   the person declared (`arms/declared.ts`), the same ones the run's arms can work.
 * - **Lessons** (D-108), while on, wrap Record: the repository's `.relay/outcomes.jsonl` and what lessons may be
 *   proposed from, read by the verifier's model.
 * - **Verify** is made for each attempt (`verifyPart`), on the queue's check machine, with the queue's commands for that
 *   attempt, the run's verifier model and the arm runner's one repair try. A verifier model this machine cannot use
 *   leaves the stand-in in place, and the run's log says so. Since D-99's amendment of 25 Oct 2026 it is also told what
 *   is known of that machine (`MetaContext.checkMachine`): whether it bills, and whether each command is its own run.
 */

import type { Slots } from "../../utils/slot-pool.js";
import type { ModelRegistry } from "../model-registry.js";
import type { DeciderCall } from "../queue/decider.js";
import type { PlanState } from "../relay-account/plan.js";
import type { SettingsManager } from "../settings-manager.js";
import type { DeclaredHarness } from "./arms/declared.js";
import { modelLessonWriter } from "./lessons/propose.js";
import { recordWithLessons } from "./lessons/record.js";
import { metaLessonsEnabled } from "./lessons/switch.js";
import type { MetaContext, RealMetaParts } from "./parts.js";
import type { HarnessProbe } from "./router/harnesses.js";
import { type RouteWithOptions, routerParts } from "./router/route.js";
import { metaRouterEnabled } from "./router/switch.js";
import type { MetaParts } from "./types.js";
import { understandEnabled } from "./understand/switch.js";
import { type UnderstandWithSignal, understandFor } from "./understand/understand.js";
import { metaVerifyEnabled, type VerifyOptions, verifyPart } from "./verify/index.js";

export interface RealPartsOptions {
	/** Relay's agent folder (`~/.relay/agent`): Understand's snapshots and the router's outcomes and tables are under it. */
	agentDir: string;
	/** The switches' environment, and the parts'. Default: this process's. */
	env?: NodeJS.ProcessEnv;
	/** Settings and the model registry, for Understand's fast model; read only when a call is needed. */
	services: () => Promise<{ settingsManager: SettingsManager; modelRegistry: ModelRegistry }>;
	/** Whether the plan includes the router (D-63), for Understand's fast tier. */
	planRouter?: boolean;
	/** The plan this machine is on (D-63): Understand uses Relay's sandboxes without an E2B key only when it includes them. */
	plan?: PlanState;
	/** The person's environment for the repository's checks (`relay env`), as the queue gives its own (D-103). */
	commandEnv?: Record<string, string>;
	/** Relay's arms may work in E2B (D-89): the router sends them there when the repository has a runnable snapshot. */
	e2b?: boolean;
	/** The verifier's model, on the tier relay.arch's `verify` section names. Resolved only while the verifier is on. */
	verifierCall: () => DeciderCall;
	/** Tests replace how the router looks for Claude Code and Codex on this machine. */
	probe?: HarnessProbe;
	/** Added in round 3 (D-98): the machine's E2B pool, which Understand's clean machines take slots from. */
	machineSlots?: Slots;
	/** Added 25 Oct 2026 (round 3). The harnesses the person declared, which the router may start. */
	harnesses?: readonly DeclaredHarness[];
	now?: () => number;
	log?: (line: string) => void;
}

/** The real parts of one queue run, each made only while its switch is on. */
export function createRealParts(options: RealPartsOptions): RealMetaParts {
	const env = options.env ?? process.env;
	let understand: UnderstandWithSignal | undefined;
	let router: { route: RouteWithOptions; record: MetaParts["record"] } | undefined;
	return {
		forAttempt(context: MetaContext, standIns: MetaParts): Partial<MetaParts> {
			const parts: Partial<MetaParts> = {};
			if (understandEnabled(env)) {
				understand ??= understandFor({
					agentDir: options.agentDir,
					services: options.services,
					...(options.planRouter === undefined ? {} : { router: options.planRouter }),
					...(options.plan ? { plan: options.plan } : {}),
					...(options.commandEnv ? { commandEnv: options.commandEnv } : {}),
					env,
					...(options.log ? { log: options.log } : {}),
					...(options.machineSlots ? { machineSlots: options.machineSlots } : {}),
				});
				const made = understand;
				parts.understand = (task) => made(task, context.signal);
			}
			if (metaRouterEnabled(env)) {
				router ??= routerParts({
					agentDir: options.agentDir,
					env,
					...(options.e2b ? { e2b: true } : {}),
					...(options.probe ? { probe: options.probe } : {}),
					...(options.harnesses ? { harnesses: options.harnesses } : {}),
					...(options.now ? { now: options.now } : {}),
				});
				const route = router.route;
				parts.route = (task, profile) => route(task, profile, context.oneAtATime ? { oneAtATime: true } : {});
				parts.record = router.record;
			}
			// D-108: with lessons on, every record also writes the repository's outcomes and keeps what lessons may be
			// proposed from, read by the verifier's model; the router's record, or its stand-in, runs first.
			if (metaLessonsEnabled(env)) {
				parts.record = recordWithLessons(parts.record ?? standIns.record, {
					writer: () => {
						try {
							return modelLessonWriter(options.verifierCall());
						} catch {
							return undefined;
						}
					},
					...(options.now ? { now: options.now } : {}),
					...((context.log ?? options.log) ? { log: context.log ?? options.log } : {}),
					...(context.onLearningCost ? { onCost: context.onLearningCost } : {}),
				});
			}
			if (metaVerifyEnabled(env)) {
				try {
					parts.verify = verifyPart(standIns.verify, () => verifyOptionsFor(context, options.verifierCall()), env);
				} catch (error) {
					(context.log ?? options.log)?.(
						`the verifier's model cannot be used here (${error instanceof Error ? error.message : String(error)}), so the first attempt whose change passes the checks is kept`,
					);
				}
			}
			return parts;
		},
	};
}

/** What the verifier works with for one attempt of a task: the queue's check machine and commands, and the repair. */
function verifyOptionsFor(context: MetaContext, call: DeciderCall): VerifyOptions {
	return {
		call,
		...(context.checkRunner ? { runner: context.checkRunner } : {}),
		...(context.checkMachine ? { machine: context.checkMachine } : {}),
		...(context.commands ? { commands: context.commands } : {}),
		...(context.worktreesDir ? { worktreesDir: context.worktreesDir } : {}),
		...(context.repair ? { repair: context.repair } : {}),
		...(context.log ? { log: context.log } : {}),
	};
}
