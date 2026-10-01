import type {
	ClaudeRuntime,
	ConversationOptions,
	ConversationPort,
	EffortLevel,
	McpCallToolResult,
	OneShotOptions,
	SdkMessage,
	SdkUserMessage,
} from "../../../src/core/claude-plan/port.js";

/**
 * Layer a: a scripted ConversationPort. Each conversation replays a list of
 * steps; the shapes of the emitted SDK messages come from fakes/frames.ts,
 * which mirrors what the spike recorded from the real CLI.
 *
 * - `emit` pushes messages to `messages`.
 * - `awaitUser` blocks until Relay calls send().
 * - `callTool` invokes the hosted tool handler and blocks until it resolves,
 *   so a parked handler parks the script too. With `detach: true` it starts
 *   the handler and moves on, as CLI 2.1.286 does: the handler is invoked
 *   right after the tool_use `assistant` frame and the request's
 *   content_block_stop/message_delta/message_stop follow while it is parked.
 * - `awaitTools` blocks until every detached handler has settled, or until an
 *   interrupt is pending (the real CLI gives up on parked handlers then).
 * - `postToolBatch` runs the PostToolBatch hooks the conversation registered,
 *   then the `onStop` steps when one returned `continue: false`, else the
 *   `onContinue` steps.
 * - `awaitInterrupt` blocks until Relay calls interrupt().
 */
export type FakeStep =
	| { emit: SdkMessage[] }
	| { awaitUser: true }
	| { callTool: { name: string; input: Record<string, unknown>; toolUseId?: string; detach?: boolean } }
	| { awaitTools: true }
	| { postToolBatch: { onStop?: FakeStep[]; onContinue?: FakeStep[] } }
	| { awaitInterrupt: true };

export interface FakeToolCall {
	name: string;
	input: Record<string, unknown>;
	toolUseId: string | undefined;
	result?: McpCallToolResult;
	error?: string;
}

export class FakeConversationPort implements ConversationPort {
	readonly sent: SdkUserMessage[] = [];
	readonly toolCalls: FakeToolCall[] = [];
	readonly models: Array<string | undefined> = [];
	readonly flagSettings: Array<{ effortLevel?: EffortLevel; [key: string]: unknown }> = [];
	interrupts = 0;
	closed = false;
	/** What each PostToolBatch hook call returned. */
	readonly hookOutputs: unknown[] = [];
	/** Resolves when the script has run to the end (or the port closed). */
	readonly done: Promise<void>;

	private readonly queue: SdkMessage[] = [];
	private readonly unreadUsers: SdkUserMessage[] = [];
	private messageWaiter: (() => void) | undefined;
	private stepWaiter: (() => void) | undefined;
	private pendingInterrupts = 0;
	private scriptEnded = false;
	private readonly detached = new Set<Promise<void>>();

	constructor(
		readonly options: ConversationOptions,
		private readonly steps: FakeStep[],
	) {
		this.done = this.run();
	}

	readonly messages: AsyncIterable<SdkMessage> = {
		[Symbol.asyncIterator]: () => ({
			next: async (): Promise<IteratorResult<SdkMessage>> => {
				for (;;) {
					const next = this.queue.shift();
					if (next) return { value: next, done: false };
					if (this.scriptEnded || this.closed) return { value: undefined, done: true };
					await new Promise<void>((resolve) => {
						this.messageWaiter = resolve;
					});
				}
			},
		}),
	};

	send(message: SdkUserMessage): void {
		if (this.closed) throw new Error("Claude conversation input is closed");
		this.sent.push(message);
		this.unreadUsers.push(message);
		this.wakeStep();
	}

	async interrupt(): Promise<void> {
		this.interrupts++;
		this.pendingInterrupts++;
		this.wakeStep();
	}

	async setModel(model: string | undefined): Promise<void> {
		this.models.push(model);
	}

	async applyFlagSettings(settings: { effortLevel?: EffortLevel; [key: string]: unknown }): Promise<void> {
		this.flagSettings.push(settings);
	}

	close(): void {
		this.closed = true;
		this.wakeStep();
		this.wakeMessages();
	}

	private wakeStep() {
		const waiter = this.stepWaiter;
		this.stepWaiter = undefined;
		waiter?.();
	}

	private wakeMessages() {
		const waiter = this.messageWaiter;
		this.messageWaiter = undefined;
		waiter?.();
	}

	private async until(condition: () => boolean): Promise<boolean> {
		while (!condition()) {
			if (this.closed) return false;
			await new Promise<void>((resolve) => {
				this.stepWaiter = resolve;
			});
		}
		return true;
	}

	private async run(): Promise<void> {
		await this.runSteps(this.steps);
		this.scriptEnded = true;
		this.wakeMessages();
	}

	/** Returns false when the port closed mid-script. */
	private async runSteps(steps: FakeStep[]): Promise<boolean> {
		for (const step of steps) {
			if (this.closed) return false;
			if ("emit" in step) {
				this.queue.push(...step.emit);
				this.wakeMessages();
			} else if ("awaitUser" in step) {
				if (!(await this.until(() => this.unreadUsers.length > 0))) return false;
				this.unreadUsers.shift();
			} else if ("awaitInterrupt" in step) {
				if (!(await this.until(() => this.pendingInterrupts > 0))) return false;
				this.pendingInterrupts--;
			} else if ("awaitTools" in step) {
				if (!(await this.until(() => this.detached.size === 0 || this.pendingInterrupts > 0))) return false;
			} else if ("postToolBatch" in step) {
				const matchers = this.options.hooks?.PostToolBatch ?? [];
				let stop = false;
				for (const matcher of matchers) {
					for (const hook of matcher.hooks) {
						const output = await hook({ hook_event_name: "PostToolBatch" }, undefined, {
							signal: new AbortController().signal,
						});
						this.hookOutputs.push(output);
						if ((output as { continue?: boolean } | undefined)?.continue === false) stop = true;
					}
				}
				const next = stop ? step.postToolBatch.onStop : step.postToolBatch.onContinue;
				if (next && !(await this.runSteps(next))) return false;
			} else if (step.callTool.detach) {
				const pending: Promise<void> = this.callTool(step.callTool).finally(() => {
					this.detached.delete(pending);
					this.wakeStep();
				});
				this.detached.add(pending);
			} else {
				await this.callTool(step.callTool);
			}
		}
		return true;
	}

	private async callTool(call: { name: string; input: Record<string, unknown>; toolUseId?: string }) {
		const record: FakeToolCall = { name: call.name, input: call.input, toolUseId: call.toolUseId };
		this.toolCalls.push(record);
		const tool = this.options.tools?.tools.find((t) => t.name === call.name);
		if (!tool) {
			record.error = `Unknown tool: ${call.name}`;
			return;
		}
		try {
			record.result = await tool.handler(call.input, {
				toolUseId: call.toolUseId,
				meta: call.toolUseId ? { "claudecode/toolUseId": call.toolUseId } : undefined,
			});
		} catch (error) {
			record.error = error instanceof Error ? error.message : String(error);
		}
	}
}

export interface FakeClaudeRuntimeScripts {
	/** One script per startConversation() call, in order. */
	conversations?: FakeStep[][];
	/** One message list per runOnce() call, in order. */
	oneShots?: SdkMessage[][];
}

export class FakeClaudeRuntime implements ClaudeRuntime {
	readonly conversations: FakeConversationPort[] = [];
	readonly oneShots: OneShotOptions[] = [];

	constructor(private readonly scripts: FakeClaudeRuntimeScripts = {}) {}

	startConversation(options: ConversationOptions): ConversationPort {
		const steps = this.scripts.conversations?.[this.conversations.length] ?? [];
		const port = new FakeConversationPort(options, steps);
		this.conversations.push(port);
		return port;
	}

	runOnce(options: OneShotOptions): AsyncIterable<SdkMessage> {
		const messages = this.scripts.oneShots?.[this.oneShots.length] ?? [];
		this.oneShots.push(options);
		return (async function* () {
			for (const message of messages) {
				if (options.signal?.aborted) return;
				yield message;
			}
		})();
	}
}
