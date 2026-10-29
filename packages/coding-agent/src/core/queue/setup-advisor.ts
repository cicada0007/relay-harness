/**
 * Setup's model pass (REPO-05): the queue's side of the supervisor's `SetupAdvisor`.
 *
 * Setup reads the repository's files first (D-64). For a field they named no command for, and once for a command that
 * failed, it asks the person's own model, through the Decider's plumbing (D-46), and then guards and tries whatever the
 * model answers before it keeps any of it (D-09). This is where the model is chosen and where the pass is skipped.
 *
 * ── CHEAP AND OPTIONAL ──
 *
 * The light tier answers: the routed fast tier, or on a plan without the router the default model, as every tier is
 * then (D-63). One request per pass, a small answer, and never sent back when it fails its check. The pass is skipped,
 * with one line that says why, when no model is signed in, when offline mode is on, or when `setupProposals` is off in
 * settings; and it stops, with one line, the first time a request fails, so an offline machine is not asked again for
 * each command. Setup then goes on with what the files name, as it did before the pass existed. It runs only while a
 * repository is set up, never inside a task attempt.
 *
 * ── WHAT LEAVES THE MACHINE ──
 *
 * Only the request to the person's own provider, which already sees their code during tasks. Nothing goes to Relay
 * (D-64): the prompt holds file names, the manifests and CI workflows detection read, the README and AGENTS.md or
 * CLAUDE.md at the root, and a failing command's last lines, never a file of secrets or a line that names one of the
 * blueprint's secrets.
 */

import type { Api, Model } from "@relay/ai";
import {
	type CommandProposal,
	type FixRequest,
	formatUsd,
	type ProposalRequest,
	type SetupAdvisor,
} from "@relay/supervisor";
import type { ModelRegistry } from "../model-registry.js";
import { ModelHealth, modelName } from "../model-team.js";
import type { SettingsManager } from "../settings-manager.js";
import {
	type DeciderAnswer,
	type DeciderCall,
	proposeSetupCommands,
	proposeSetupFix,
	readSetupContext,
} from "./decider.js";
import { resolveModel } from "./models.js";
import { loadRouting } from "./router.js";

export interface SetupAdvisorOptions {
	/** Settings and the model registry, only read once the pass is needed: most setups find every command in the files. */
	services: () => Promise<{ settingsManager: SettingsManager; modelRegistry: ModelRegistry }>;
	/** Whether the plan includes the router (D-63). Without it the default model answers, as it does for every tier. */
	router?: boolean;
	/** Where `model-health.json` is, so a team model a provider refused lately is passed over (D-60). */
	agentDir?: string;
	log: (line: string) => void;
	signal?: AbortSignal;
	/** Where `RELAY_OFFLINE` is read. Tests pass their own. */
	env?: NodeJS.ProcessEnv;
}

export function createSetupAdvisor(options: SetupAdvisorOptions): SetupAdvisor {
	return new QueueSetupAdvisor(options);
}

interface Ready {
	model: Model<Api>;
	registry: ModelRegistry;
}

class QueueSetupAdvisor implements SetupAdvisor {
	private ready?: Promise<Ready | undefined>;
	/** Set once the pass is skipped or has stopped; nothing more is asked or said. */
	private done = false;

	constructor(private readonly options: SetupAdvisorOptions) {}

	async proposeCommands(request: ProposalRequest): Promise<CommandProposal[]> {
		const ready = await this.model();
		if (!ready) return [];
		const name = modelName(ready.model);
		this.options.log(
			`asking ${name} for the commands the repository's files do not name: ${request.fields.join(", ")}`,
		);
		const answer = await this.ask(() =>
			readSetupContext(request.dir).then((context) => proposeSetupCommands(this.call(ready), request, context)),
		);
		if (!answer?.value) return [];
		const count = answer.value.length;
		this.options.log(
			`${name} proposed ${count === 0 ? "nothing" : count === 1 ? "1 command" : `${count} commands`} (${spent(answer)})`,
		);
		return answer.value;
	}

	async proposeFix(request: FixRequest): Promise<CommandProposal | undefined> {
		const ready = await this.model();
		if (!ready) return undefined;
		const name = modelName(ready.model);
		const tail = request.output.trim();
		// §5.3: the end of the output is shown with the question, and is what the model is shown.
		this.options.log(
			`asking ${name} for one command in place of ${request.field} \`${request.command}\` (${request.outcome})${tail ? ", whose output ended:" : ""}`,
		);
		for (const line of tail ? tail.split("\n") : []) {
			this.options.log(`    ${line}`);
		}
		const answer = await this.ask(() =>
			readSetupContext(request.dir).then((context) => proposeSetupFix(this.call(ready), request, context)),
		);
		if (!answer?.value) return undefined;
		if (!answer.value.command) {
			this.options.log(
				`${name} proposed no fix for ${request.field} \`${request.command}\` (${spent(answer)})${answer.value.because ? `: ${answer.value.because}` : ""}`,
			);
			return undefined;
		}
		this.options.log(`${name} proposed a fix (${spent(answer)})`);
		return { field: request.field, command: answer.value.command, because: answer.value.because };
	}

	private call(ready: Ready): DeciderCall {
		// No `onRefused`: a refused model is not replaced here, since that would be a second request (D-61 is for runs).
		return {
			model: ready.model,
			registry: ready.registry,
			...(this.options.signal ? { signal: this.options.signal } : {}),
		};
	}

	/** One request. A failure stops the pass for the rest of setup, with one line; an abort still stops setup. */
	private async ask<T>(request: () => Promise<DeciderAnswer<T>>): Promise<DeciderAnswer<T> | undefined> {
		let answer: DeciderAnswer<T>;
		try {
			answer = await request();
		} catch (error) {
			this.options.signal?.throwIfAborted();
			this.stop(error instanceof Error ? error.message : String(error));
			return undefined;
		}
		if (answer.value === undefined) {
			// What a failed request cost is said only when it cost something: an unreachable provider charges nothing.
			this.stop(`${answer.error ?? "no answer"}${answer.costUsd > 0 ? ` (${spent(answer)})` : ""}`);
			return undefined;
		}
		return answer;
	}

	private model(): Promise<Ready | undefined> {
		if (this.done) return Promise.resolve(undefined);
		this.ready ??= this.resolve();
		return this.ready;
	}

	private async resolve(): Promise<Ready | undefined> {
		if (offline(this.options.env ?? process.env)) {
			return this.skip("offline mode is on (RELAY_OFFLINE)");
		}
		try {
			const services = await this.options.services();
			if (!services.settingsManager.getSetupProposals()) {
				return this.skip("setupProposals is off in settings");
			}
			const registry = services.modelRegistry;
			if (registry.getAvailable().length === 0) {
				return this.skip("no model is signed in. Connect one with /connect");
			}
			const routing = await loadRouting({
				settings: services.settingsManager,
				registry,
				...(this.options.agentDir ? { health: ModelHealth.create(this.options.agentDir) } : {}),
				...(this.options.router === undefined ? {} : { router: this.options.router }),
			});
			return { model: resolveModel(registry, routing.policy.tiers.fast), registry };
		} catch (error) {
			return this.skip(error instanceof Error ? error.message.replace(/\.$/u, "") : String(error));
		}
	}

	private skip(why: string): undefined {
		this.done = true;
		this.options.log(`model proposals skipped: ${why}. Setup goes on with the commands the repository's files name`);
		return undefined;
	}

	private stop(why: string): void {
		this.done = true;
		this.options.log(`model proposals stopped: ${why}. Setup goes on with the commands the repository's files name`);
	}
}

function spent(answer: Pick<DeciderAnswer<unknown>, "costUsd" | "calls">): string {
	return `${answer.calls} ${answer.calls === 1 ? "call" : "calls"}, ${formatUsd(answer.costUsd)}`;
}

/** Offline mode, as `--offline` sets it for the process: nothing is asked of a provider. */
function offline(env: NodeJS.ProcessEnv): boolean {
	const value = (env.RELAY_OFFLINE ?? env.PI_OFFLINE ?? "").trim().toLowerCase();
	return value === "1" || value === "true" || value === "yes";
}
