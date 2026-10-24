/**
 * Sandboxes in the person's own E2B account (D-89). This plays the part Relay's broker plays for Relay's account
 * (D-50): it builds and keeps the repository's templates, hands out a fresh sandbox per check, and here also one per
 * queue task attempt. It holds no Relay sign-in and books nothing to Relay; what a sandbox cost comes from its seconds
 * and its size at E2B's published rates (`e2b-pricing.ts`).
 *
 * NO SANDBOX OUTLIVES ITS WORK FOR LONG. Every sandbox is created with a short E2B timeout: a check's or a build's is its
 * hard limit, and a task's is ten minutes, pushed back every three while the task runs. A Relay process that dies
 * leaves a task's sandbox for ten minutes at most, and every sandbox it made is listed in `live.json` until it is
 * killed, so the next queue run kills any a gone process left behind.
 *
 * Amended in round 3 on 25 Oct 2026 (D-98): a repository's runnable snapshot (D-100), kept with the templates, can be
 * looked up by its id (`keptTemplate`), so a meta-harness arm and its checks start from it. And while the meta-harness
 * is on, every sandbox made here takes a slot of the machine's E2B pool first (`slots`, `core/meta/limits.ts`) and gives
 * it back when it is killed, so the tasks of every Relay process here together never run more machines at once than
 * the person's E2B plan does; one that finds none free waits.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "../../utils/atomic-write.js";
import type { Slots } from "../../utils/slot-pool.js";
import type { TemplatePreparation, TemplateRef } from "./broker.js";
import type { FinishedSandboxCheck, SandboxControl, StartedCheck } from "./check-runner.js";
import { TEMPLATE_BASE } from "./check-runner.js";
import type { E2BApi, SandboxSize } from "./e2b-api.js";
import { DEFAULT_SANDBOX_SIZE, sandboxUsd } from "./e2b-pricing.js";
import type { SandboxConnection } from "./envd.js";

/** A check sandbox's hard limit, as the broker gives Relay's (D-50). */
export const CHECK_TIMEOUT_MS = 30 * 60_000;
/** A template build's hard limit (D-50). */
export const BUILD_TIMEOUT_MS = 45 * 60_000;
/** How long a task's sandbox lives past the last time Relay said it is still in use. */
export const TASK_KEEPALIVE_MS = 10 * 60_000;
const TASK_EXTEND_EVERY_MS = 3 * 60_000;
/** Templates kept per repository; an older one's snapshot is deleted when a newer one is made. */
const KEPT_TEMPLATES = 3;

interface TemplateEntry {
	repo: string;
	key: string;
	snapshotId: string;
	commit: string;
	createdAt: number;
}

interface LiveEntry {
	sandboxId: string;
	/** The Relay process that made it. */
	pid: number;
	what: "build" | "check" | "task";
	startedAt: number;
}

/** A task attempt's sandbox, until `finish`. */
export interface TaskLease {
	readonly id: string;
	readonly connection: SandboxConnection;
	readonly size: SandboxSize;
	/** Kills the sandbox and says how long it ran and what that cost. Safe to call twice. */
	finish(): Promise<{ seconds: number; usd: number }>;
}

export interface DirectSandboxControlOptions {
	api: E2BApi;
	/** Where the templates and the live list are kept: `<agentDir>/e2b`. */
	stateDir: string;
	now?: () => number;
	log?: (line: string) => void;
	/** How often a task's sandbox is kept alive. Tests shorten it. */
	extendEveryMs?: number;
	/**
	 * Added in round 3 (D-98): the machine's E2B pool, while the meta-harness is on. Each sandbox takes a slot before it
	 * is made and gives it back when it is killed. Absent, sandboxes are made as they always were.
	 */
	slots?: Slots;
}

export class DirectSandboxControl implements SandboxControl {
	private readonly builds = new Map<string, { repo: string; key: string; startedAt: number }>();
	private readonly checks = new Map<string, { startedAt: number; size: SandboxSize; measured: boolean }>();
	/** The slot each sandbox made here holds, given back when it is killed. */
	private readonly held = new Map<string, () => void>();

	constructor(private readonly options: DirectSandboxControlOptions) {}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	/** Kills the sandboxes Relay processes that are gone left behind. Returns how many it killed. */
	async killLeftovers(): Promise<number> {
		const left = this.readLive().filter((entry) => entry.pid !== process.pid && !processAlive(entry.pid));
		let killed = 0;
		for (const entry of left) {
			try {
				await this.options.api.kill(entry.sandboxId);
				killed++;
			} catch (error) {
				this.options.log?.(
					`could not kill E2B sandbox ${entry.sandboxId} left by an earlier run: ${messageOf(error)}`,
				);
				continue;
			}
			this.forget(entry.sandboxId);
		}
		return killed;
	}

	async prepareTemplate(body: { repo: string; key: string }, signal?: AbortSignal): Promise<TemplatePreparation> {
		const kept = this.readTemplates().find((entry) => entry.key === body.key);
		if (kept) {
			return { state: "ready", template: refOf(kept) };
		}
		const sandbox = await this.create(
			TEMPLATE_BASE,
			BUILD_TIMEOUT_MS,
			"build",
			{ relay: "template", repo: body.repo },
			signal,
		);
		this.builds.set(sandbox.sandboxId, { repo: body.repo, key: body.key, startedAt: this.now() });
		return { state: "build", buildId: sandbox.sandboxId, sandbox, timeoutMs: BUILD_TIMEOUT_MS };
	}

	async templateReady(buildId: string, commit: string): Promise<TemplateRef> {
		const build = this.builds.get(buildId);
		if (!build) {
			throw new Error(`no template build ${buildId} was started here`);
		}
		this.builds.delete(buildId);
		const snapshotId = await this.options.api.snapshot(buildId);
		await this.end(buildId);
		const entry: TemplateEntry = { repo: build.repo, key: build.key, snapshotId, commit, createdAt: this.now() };
		await this.keepTemplate(entry);
		return refOf(entry);
	}

	async templateFailed(buildId: string): Promise<void> {
		this.builds.delete(buildId);
		await this.end(buildId);
	}

	async startCheck(
		body: { repo: string; task: string; template: string },
		signal?: AbortSignal,
	): Promise<StartedCheck> {
		const sandbox = await this.fromTemplate(
			body.template,
			CHECK_TIMEOUT_MS,
			"check",
			{ relay: "check", repo: body.repo, task: body.task },
			signal,
		);
		this.checks.set(sandbox.sandboxId, { startedAt: this.now(), ...(await this.measuredSizeOf(sandbox.sandboxId)) });
		return { id: sandbox.sandboxId, sandbox, timeoutMs: CHECK_TIMEOUT_MS };
	}

	async finishCheck(checkId: string): Promise<FinishedSandboxCheck> {
		const check = this.checks.get(checkId);
		this.checks.delete(checkId);
		await this.end(checkId);
		const seconds = check ? Math.max(0, (this.now() - check.startedAt) / 1000) : 0;
		return {
			minutes: Math.ceil(seconds / 60),
			usd: sandboxUsd(seconds, check?.size),
			...(check?.measured === false ? { estimated: true } : {}),
		};
	}

	/**
	 * Forgets one kept template and deletes its snapshot in E2B (D-100: Understand keeps at most one older snapshot of
	 * a repository). Resolves when it is gone, including when E2B no longer had it.
	 */
	async dropTemplate(snapshotId: string): Promise<void> {
		await this.options.api.deleteSnapshot(snapshotId);
		this.writeTemplates(this.readTemplates().filter((entry) => entry.snapshotId !== snapshotId));
	}

	/**
	 * The kept template whose snapshot is `snapshotId`, when this machine still keeps it: a repository's runnable
	 * snapshot (D-100) is kept with the queue's templates, so an arm and its checks can start from it (round 3, D-98).
	 */
	keptTemplate(snapshotId: string): TemplateRef | undefined {
		const kept = this.readTemplates().find((entry) => entry.snapshotId === snapshotId);
		return kept ? refOf(kept) : undefined;
	}

	/** A sandbox for one attempt of a queue task, from the repository's template, kept alive until `finish`. */
	async startTask(body: { repo: string; task: string; template: string }, signal?: AbortSignal): Promise<TaskLease> {
		const connection = await this.fromTemplate(
			body.template,
			TASK_KEEPALIVE_MS,
			"task",
			{ relay: "task", repo: body.repo, task: body.task },
			signal,
		);
		const id = connection.sandboxId;
		const startedAt = this.now();
		const size = await this.sizeOf(id);
		let warned = false;
		const timer = setInterval(() => {
			this.options.api.setTimeout(id, TASK_KEEPALIVE_MS / 1000).catch((error: unknown) => {
				if (!warned) {
					warned = true;
					this.options.log?.(`could not keep E2B sandbox ${id} alive: ${messageOf(error)}`);
				}
			});
		}, this.options.extendEveryMs ?? TASK_EXTEND_EVERY_MS);
		timer.unref?.();
		let finished: Promise<{ seconds: number; usd: number }> | undefined;
		return {
			id,
			connection,
			size,
			finish: () => {
				finished ??= (async () => {
					clearInterval(timer);
					const seconds = Math.max(0, (this.now() - startedAt) / 1000);
					await this.end(id);
					return { seconds, usd: sandboxUsd(seconds, size) };
				})();
				return finished;
			},
		};
	}

	/** A sandbox from a kept template; a template E2B no longer has is forgotten, so the next check builds again. */
	private async fromTemplate(
		snapshotId: string,
		timeoutMs: number,
		what: LiveEntry["what"],
		metadata: Record<string, string>,
		signal?: AbortSignal,
	): Promise<SandboxConnection> {
		try {
			return await this.create(snapshotId, timeoutMs, what, metadata, signal);
		} catch (error) {
			const status = (error as { status?: number }).status;
			if (status === 404 || status === 400) {
				this.writeTemplates(this.readTemplates().filter((entry) => entry.snapshotId !== snapshotId));
			}
			throw error;
		}
	}

	private async create(
		template: string,
		timeoutMs: number,
		what: LiveEntry["what"],
		metadata: Record<string, string>,
		signal?: AbortSignal,
	): Promise<SandboxConnection> {
		// Round 3 (D-98): a slot of the machine's E2B pool first, waited for when every one is in use.
		const release = await this.options.slots?.acquire({
			what: slotWhat(what, metadata),
			...(signal ? { signal } : {}),
		});
		let sandbox: SandboxConnection;
		try {
			sandbox = await this.options.api.createSandbox({ template, timeoutSeconds: timeoutMs / 1000, metadata });
		} catch (error) {
			release?.();
			throw error;
		}
		if (release) this.held.set(sandbox.sandboxId, release);
		this.writeLive([
			...this.readLive(),
			{ sandboxId: sandbox.sandboxId, pid: process.pid, what, startedAt: this.now() },
		]);
		return sandbox;
	}

	private async end(sandboxId: string): Promise<void> {
		// The slot is given back whether or not the kill is heard: E2B's own timeout ends a sandbox that outlives it.
		this.held.get(sandboxId)?.();
		this.held.delete(sandboxId);
		try {
			await this.options.api.kill(sandboxId);
		} catch (error) {
			// Its timeout still ends it; the next run kills it if it is still listed.
			this.options.log?.(`could not kill E2B sandbox ${sandboxId}: ${messageOf(error)}`);
			return;
		}
		this.forget(sandboxId);
	}

	private async sizeOf(sandboxId: string): Promise<SandboxSize> {
		return this.options.api.size(sandboxId).catch(() => DEFAULT_SANDBOX_SIZE);
	}

	/** The size E2B reports, or its base size when E2B does not say, and which it was. */
	private async measuredSizeOf(sandboxId: string): Promise<{ size: SandboxSize; measured: boolean }> {
		return this.options.api.size(sandboxId).then(
			(size) => ({ size, measured: true }),
			() => ({ size: DEFAULT_SANDBOX_SIZE, measured: false }),
		);
	}

	private async keepTemplate(entry: TemplateEntry): Promise<void> {
		const all = [...this.readTemplates().filter((each) => each.key !== entry.key), entry];
		const mine = all
			.filter((each) => each.repo === entry.repo)
			.sort((left, right) => right.createdAt - left.createdAt);
		const dropped = new Set(mine.slice(KEPT_TEMPLATES).map((each) => each.snapshotId));
		this.writeTemplates(all.filter((each) => !dropped.has(each.snapshotId)));
		for (const snapshotId of dropped) {
			await this.options.api.deleteSnapshot(snapshotId).catch((error: unknown) => {
				this.options.log?.(`could not delete the old E2B snapshot ${snapshotId}: ${messageOf(error)}`);
			});
		}
	}

	private forget(sandboxId: string): void {
		this.writeLive(this.readLive().filter((entry) => entry.sandboxId !== sandboxId));
	}

	private readTemplates(): TemplateEntry[] {
		return readList(join(this.options.stateDir, "templates.json")).flatMap((value) =>
			typeof value.repo === "string" &&
			typeof value.key === "string" &&
			typeof value.snapshotId === "string" &&
			typeof value.commit === "string" &&
			typeof value.createdAt === "number"
				? [
						{
							repo: value.repo,
							key: value.key,
							snapshotId: value.snapshotId,
							commit: value.commit,
							createdAt: value.createdAt,
						},
					]
				: [],
		);
	}

	private writeTemplates(entries: TemplateEntry[]): void {
		this.write("templates.json", entries);
	}

	private readLive(): LiveEntry[] {
		return readList(join(this.options.stateDir, "live.json")).flatMap((value): LiveEntry[] =>
			typeof value.sandboxId === "string" && typeof value.pid === "number" && typeof value.startedAt === "number"
				? [
						{
							sandboxId: value.sandboxId,
							pid: value.pid,
							what: value.what === "build" || value.what === "check" ? value.what : "task",
							startedAt: value.startedAt,
						},
					]
				: [],
		);
	}

	private writeLive(entries: LiveEntry[]): void {
		this.write("live.json", entries);
	}

	private write(name: string, entries: unknown[]): void {
		mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
		writeFileAtomicSync(join(this.options.stateDir, name), `${JSON.stringify(entries, null, 2)}\n`);
	}
}

/** What a sandbox is for, in the log's words, while it waits for a slot. */
function slotWhat(what: LiveEntry["what"], metadata: Record<string, string>): string {
	const task = metadata.task;
	switch (what) {
		case "build":
			return "a sandbox template's build";
		case "check":
			return task ? `${task}'s check` : "a check";
		default:
			return task ? `${task}'s sandbox` : "a task's sandbox";
	}
}

function refOf(entry: TemplateEntry): TemplateRef {
	return { id: entry.snapshotId, snapshotId: entry.snapshotId, commit: entry.commit };
}

function readList(path: string): Record<string, unknown>[] {
	if (!existsSync(path)) return [];
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return Array.isArray(value)
			? value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
			: [];
	} catch {
		return [];
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
