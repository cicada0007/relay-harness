import { existsSync } from "node:fs";
import type { Api, Model } from "@relay/ai";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	findInitialModel,
	getAgentDir,
	InProcessAgentConnection,
	type ModelRegistry,
	SessionManager,
} from "@relay/coding-agent";
import type { RunRequest, RunResult, TaskRunner } from "./types.js";

export interface AgentLimits {
	/** Assistant turns per attempt. */
	maxTurns: number;
	/** Non-cached tokens per attempt. */
	maxTokens: number;
	/** Autonomous continuations per attempt. */
	maxContinuations: number;
	/** Wall clock per attempt. */
	timeoutMs: number;
	/** In-session gate reruns before the attempt hands back to the supervisor. */
	gateRetries: number;
	gateTimeoutMs: number;
}

export const DEFAULT_AGENT_LIMITS: AgentLimits = {
	maxTurns: 200,
	maxTokens: 4_000_000,
	maxContinuations: 60,
	timeoutMs: 2 * 60 * 60 * 1000,
	gateRetries: 6,
	gateTimeoutMs: 20 * 60 * 1000,
};

export interface AgentTaskRunnerOptions {
	agentDir?: string;
	/** Where task sessions are written. Each task keeps one session across attempts. */
	sessionDir?: string;
	/** `provider/model-id`. Defaults to the model a new relay session would pick. */
	model?: string;
	limits?: Partial<AgentLimits>;
	log?: (line: string) => void;
}

/** Runs one task attempt as a headless prime-agent session in autonomous mode. */
export class AgentTaskRunner implements TaskRunner {
	private readonly agentDir: string;
	private readonly limits: AgentLimits;

	constructor(private readonly options: AgentTaskRunnerOptions = {}) {
		this.agentDir = options.agentDir ?? getAgentDir();
		this.limits = { ...DEFAULT_AGENT_LIMITS, ...options.limits };
	}

	/** Fails fast on a bad model or missing credentials before any task is claimed. */
	async preflight(cwd: string): Promise<string> {
		const services = await createAgentSessionServices({ cwd, agentDir: this.agentDir });
		const model = this.options.model
			? resolveModel(services.modelRegistry, this.options.model)
			: (
					await findInitialModel({
						scopedModels: [],
						isContinuing: false,
						defaultProvider: services.settingsManager.getDefaultProvider(),
						defaultModelId: services.settingsManager.getDefaultModel(),
						defaultThinkingLevel: services.settingsManager.getDefaultThinkingLevel(),
						modelRegistry: services.modelRegistry,
					})
				).model;
		if (!model || !services.modelRegistry.hasConfiguredAuth(model)) {
			const which = this.options.model ? ` for ${this.options.model}` : "";
			throw new Error(
				`No model with credentials${which}. Run \`relay-supervisor onboard\`, or sign in with \`relay\` and /login.`,
			);
		}
		return `${model.provider}/${model.id}`;
	}

	async run(request: RunRequest): Promise<RunResult> {
		const { task, cwd, gates, signal } = request;
		const resuming = task.sessionFile !== undefined && existsSync(task.sessionFile);
		const sessionManager =
			resuming && task.sessionFile
				? SessionManager.open(task.sessionFile, this.options.sessionDir, cwd)
				: SessionManager.create(cwd, this.options.sessionDir);
		const limits = this.limits;
		const modelSpec = this.options.model;

		const createRuntime: CreateAgentSessionRuntimeFactory = async (factoryOptions) => {
			const services = await createAgentSessionServices({ cwd: factoryOptions.cwd, agentDir: this.agentDir });
			const created = await createAgentSessionFromServices({
				services,
				sessionManager: factoryOptions.sessionManager,
				sessionStartEvent: factoryOptions.sessionStartEvent,
				model: modelSpec ? resolveModel(services.modelRegistry, modelSpec) : undefined,
				autonomous: {
					enabled: true,
					maxTurns: limits.maxTurns,
					maxTokens: limits.maxTokens,
					maxContinuations: limits.maxContinuations,
					timeoutMs: limits.timeoutMs,
					gates: { commands: gates, maxRetries: limits.gateRetries, timeoutMs: limits.gateTimeoutMs },
				},
			});
			return { ...created, services, diagnostics: services.diagnostics };
		};

		const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir: this.agentDir, sessionManager });
		const connection = new InProcessAgentConnection(runtime);
		const abort = () => {
			void runtime.session.abort();
		};
		signal.addEventListener("abort", abort, { once: true });
		try {
			const sessionFile = runtime.session.sessionFile;
			this.options.log?.(`${task.id} session ${sessionFile ?? "(in memory)"}`);
			if (sessionFile) {
				await request.onSessionFile?.(sessionFile);
			}
			await connection.bindHeadlessExtensions();
			signal.throwIfAborted();
			await connection.promptAndWait(buildAttemptPrompt(request, resuming));
			await connection.waitForHeadlessCompletion();
			signal.throwIfAborted();
			const messages = await connection.getMessages();
			for (let index = messages.length - 1; index >= 0; index--) {
				const message = messages[index];
				if (message.role !== "assistant") {
					continue;
				}
				if (message.stopReason === "error" || message.stopReason === "aborted") {
					return { sessionFile, error: message.errorMessage ?? `the agent stopped with ${message.stopReason}` };
				}
				break;
			}
			return { sessionFile };
		} finally {
			signal.removeEventListener("abort", abort);
			await connection.dispose();
		}
	}
}

export function resolveModel(registry: ModelRegistry, spec: string): Model<Api> {
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash === spec.length - 1) {
		throw new Error(`Model must be written as provider/model-id, got "${spec}".`);
	}
	const model = registry.find(spec.slice(0, slash), spec.slice(slash + 1));
	if (!model) {
		throw new Error(`Unknown model ${spec}.`);
	}
	return model;
}

export function buildAttemptPrompt(request: RunRequest, resuming: boolean): string {
	const { task, cwd, attempt, gates, feedback } = request;
	const gateList = gates.map((gate) => `- \`${gate}\``).join("\n");
	const acceptance = `When you stop, the supervisor commits the worktree and accepts the task only when every one of these commands exits 0 in a clean checkout of that commit:\n${gateList}\nFiles git ignores are not in that checkout, so the commands must not depend on them.`;
	const failure = feedback ? `\n\nThe previous attempt was not accepted:\n<failure>\n${feedback}\n</failure>` : "";

	if (resuming) {
		return `Attempt ${attempt} of ${task.maxAttempts} for this task.${failure}

Continue from the current state of the worktree. ${acceptance}

Run the gates yourself before you stop. Do not weaken, skip, or delete tests or gates to make them pass.`;
	}

	return `You are running unattended as one task in a long-running work queue. No human will answer questions; make reasonable assumptions and verify them.

<task>
${task.prompt}
</task>

Work only in ${cwd}. It is an isolated git worktree on branch ${task.branch}. Do not commit or push; the supervisor commits once verification passes.

${acceptance}${failure}

Run the gates yourself before you stop. Do not weaken, skip, or delete tests or gates to make them pass. If something outside the worktree blocks you, leave a short BLOCKED.md in the worktree explaining exactly what and why.`;
}
