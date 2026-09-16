/**
 * What queue work costs, for `/account` reporting (D-24, D-50). Each task session reports when it ends, as interactive
 * sessions do. A sandbox check comes after the session that made its commit, so its minutes go on that session's row:
 * the server keeps one row per session, and a check is not a session of its own.
 */

import { randomUUID } from "node:crypto";
import type { Task } from "@relay/supervisor";
import type { SessionUsage } from "../telemetry.js";

export class QueueUsageReporter {
	/** Each task's latest session, as last reported. */
	private readonly latest = new Map<string, SessionUsage>();

	constructor(
		private readonly report: (usage: SessionUsage) => void,
		private readonly newSessionId: () => string = randomUUID,
	) {}

	/** A task's session ended. */
	session(task: Task, usage: SessionUsage): void {
		this.latest.set(task.id, usage);
		this.report(usage);
	}

	/**
	 * A task's check ran in a sandbox. Its minutes are added to the task's latest session and that row is sent again;
	 * the server keeps the larger figure, so the two reports can arrive in either order.
	 */
	sandbox(task: Task, minutes: number, durationMs: number): void {
		if (!(minutes > 0)) {
			return;
		}
		const last = this.latest.get(task.id) ?? {
			sessionId: this.newSessionId(),
			durationMs,
			promptCount: 0,
			runCount: 0,
			toolCallCount: 0,
			modelCallCount: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0,
		};
		const usage: SessionUsage = { ...last, sandboxMinutes: (last.sandboxMinutes ?? 0) + minutes };
		this.latest.set(task.id, usage);
		this.report(usage);
	}
}
