/**
 * EVERY QUEUE TASK RUNS ON THE RELEASE IT STARTED WITH (D-88): the v6 "running release = base + overlay, pinned at task
 * start".
 *
 * A task's first attempt names the release it runs on: Relay's version and build, the model catalogue this process
 * loaded, and the lessons its sessions are given. The supervisor keeps that on the task (`Task.release`), with the
 * lessons themselves in `<queue>/lessons/<sha256>.json`, and checks every later attempt against it: a retry (D-11), and
 * an attempt a stopped run resumes (D-40).
 *
 * `RELAY_PIN_TASK_RELEASE=1` turns the pinning on and `=0` off; unset takes `PIN_TASK_RELEASE_DEFAULT`, which is false.
 * - Off, the pins and any later attempt on a different release are only recorded, on the task and in the lessons
 *   file. Nothing a person sees changes: no line in the log, the run's events, the reports or the panel.
 * - On, a task whose next attempt would run on a different version or build is held with one plain sentence instead
 *   of going on with two mixed; its sessions are given the lessons it was pinned to, not today's; its model keeps the
 *   catalogue's word on it as the task started; and the reports and Relay's self record name the release.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@relay/ai";
import type { PinnedModelEntry, ReleaseCheck, ReleasePinning, Task, TaskRelease } from "@relay/supervisor";
import { APP_NAME, getAgentDir, VERSION } from "../../config.js";
import { getDaemonRuntimeIdentity } from "../../modes/daemon/daemon-runtime-identity.js";
import { CLAUDE_PLAN_PROVIDER } from "../claude-plan/provider.js";
import { getModelCatalogCachePath, loadModelCatalog, type ModelCatalogView } from "../model-catalog-cache.js";
import { type LearningMode, LearningStoreGate, learningMode } from "../refinement/learning-mode.js";
import { getGlobalHarnessStateDir, type HarnessState } from "../refinement/refinement.js";

/** What the switch is when RELAY_PIN_TASK_RELEASE does not say. Off until the founders turn it on. */
export const PIN_TASK_RELEASE_DEFAULT = false;

export const PIN_TASK_RELEASE_ENV = "RELAY_PIN_TASK_RELEASE";

/** Whether a task is held to the release it started with: RELAY_PIN_TASK_RELEASE, else PIN_TASK_RELEASE_DEFAULT. */
export function pinTaskReleaseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[PIN_TASK_RELEASE_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return PIN_TASK_RELEASE_DEFAULT;
}

/** The folder of a queue where the lessons each task was pinned to are kept, one file per distinct set. */
export const PINNED_LESSONS_DIR = "lessons";

/** The Relay this process is: what an update changes. */
export interface RunningRelease {
	version: string;
	/** The git description the bundle was built from (`RELAY_BUILD_ID` for a source checkout), or `release-<version>`. */
	build: string;
}

/** The Relay this process runs, as the daemon names it (D-78 left the build id where the bundler puts it). */
export function runningRelease(env: NodeJS.ProcessEnv = process.env): RunningRelease {
	return { version: VERSION, build: getDaemonRuntimeIdentity(env).buildId };
}

/** The model catalogue a process has loaded, as a release names it: the bundled one alone, or with its download. */
export function catalogIdentity(view: ModelCatalogView): TaskRelease["catalog"] {
	return {
		source: view.downloaded ? "downloaded" : "bundled",
		pricesAsOf: view.pricesAsOf,
		...(view.sha256 ? { sha256: view.sha256 } : {}),
	};
}

/** The catalogue this process reads now: the file the model registry reads, cached by its stat. */
export function currentCatalogIdentity(agentDir: string = getAgentDir()): TaskRelease["catalog"] {
	return catalogIdentity(loadModelCatalog(getModelCatalogCachePath(agentDir)));
}

/** The lessons a task's sessions are given, as they were read when it started. */
export interface LessonsSnapshot {
	version: 1;
	/** SHA-256 of `state` as canonical JSON: everything given, and the file's name. */
	sha256: string;
	/** The lessons' hash as `listActiveLessons` gives it (`activeLessonsHash`). */
	hash: string;
	mode: LearningMode;
	/** `kind:id` of each lesson, the store's own ids, in `listActiveLessons`'s order. */
	ids: string[];
	/** The global harness state as a session in `mode` reads it: entries and recent refinements. */
	state: HarnessState;
}

/** The global lessons a session in `mode` would be given now, read through the same gate a session reads them through. */
export function lessonsSnapshot(mode: LearningMode, agentDir: string = getAgentDir()): LessonsSnapshot {
	const state = new LearningStoreGate(mode).load(getGlobalHarnessStateDir(agentDir), "global");
	const active = activeLessonsHash(state);
	return {
		version: 1,
		sha256: sha256(canonicalJson(state)),
		hash: active.hash,
		mode,
		ids: active.lessons.map((lesson) => lesson.key),
		state,
	};
}

/**
 * THE LESSONS' HASH AS THE LEARNING GATE NAMES IT (D-90's `listActiveLessons`, PR #216, not on main yet): each lesson's
 * hash over what it tells a session (kind, id, title, content, path, reference, arguments), then one over the list of
 * `[kind:id, hash]` in key order. Computed the same way here, so a pin and `listActiveLessons` agree on the same lessons;
 * once #216 is merged, the snapshot should take its ids and hash from `listActiveLessons` instead.
 */
export function activeLessonsHash(state: HarnessState): {
	lessons: Array<{ key: string; hash: string }>;
	hash: string;
} {
	const lessons = Object.entries(state.entries).flatMap(([kind, records]) =>
		Object.entries(records).map(([id, entry]) => ({
			key: `${kind}:${id}`,
			hash: lessonHash({ ...entry, kind, id }),
		})),
	);
	lessons.sort((left, right) => left.key.localeCompare(right.key));
	const text = canonicalJson(lessons.map((lesson) => [lesson.key, lesson.hash]));
	return { lessons, hash: lessonHash({ kind: "memory", id: "lessons", title: "", content: text }) };
}

function lessonHash(entry: {
	kind: string;
	id: string;
	title: string;
	content: string;
	path?: string;
	reference?: Record<string, unknown>;
	arguments?: Record<string, unknown>;
}): string {
	const text = canonicalJson({
		kind: entry.kind,
		id: entry.id,
		title: entry.title,
		content: entry.content,
		path: entry.path ?? "general",
		reference: entry.reference ?? {},
		arguments: entry.arguments ?? {},
	});
	return `sha256:${sha256(text)}`;
}

export function pinnedLessonsPath(queueDir: string, sha: string): string {
	return join(queueDir, PINNED_LESSONS_DIR, `${sha}.json`);
}

/** Keeps a snapshot beside the queue, once per distinct set of lessons. Owner-only: lessons can hold anything. */
export function writeLessonsSnapshot(queueDir: string, snapshot: LessonsSnapshot): string {
	const path = pinnedLessonsPath(queueDir, snapshot.sha256);
	if (readLessonsSnapshot(queueDir, snapshot.sha256)) {
		return path;
	}
	mkdirSync(join(queueDir, PINNED_LESSONS_DIR), { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(snapshot, null, "\t")}\n`, { mode: 0o600 });
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
	return path;
}

/** The snapshot named `sha`, when its file is there and still holds what its name says. */
export function readLessonsSnapshot(queueDir: string, sha: string): LessonsSnapshot | undefined {
	if (!/^[0-9a-f]{64}$/u.test(sha)) {
		return undefined;
	}
	try {
		const value = JSON.parse(readFileSync(pinnedLessonsPath(queueDir, sha), "utf8")) as Partial<LessonsSnapshot>;
		if (value.version !== 1 || typeof value.state !== "object" || value.state === null) {
			return undefined;
		}
		if (sha256(canonicalJson(value.state)) !== sha) {
			return undefined;
		}
		return value as LessonsSnapshot;
	} catch {
		return undefined;
	}
}

/** What a catalogue may say about a model (D-65's `mergeModelCatalog`), less its display name: what a pin keeps. */
const PINNED_MODEL_FIELDS = ["reasoning", "thinkingLevelMap", "input", "cost", "contextWindow", "maxTokens"] as const;

/** The catalogue's entry for `provider/id`. A Claude plan model is the anthropic entry under the same id. */
function catalogueEntry(view: ModelCatalogView, provider: string, id: string): Model<Api> | undefined {
	return view.find(provider === CLAUDE_PLAN_PROVIDER ? "anthropic" : provider, id);
}

/** What the catalogue says about the model `spec` names now, for a pin. */
export function pinnedModelEntry(view: ModelCatalogView, spec: string): PinnedModelEntry | undefined {
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash === spec.length - 1) {
		return undefined;
	}
	const provider = spec.slice(0, slash);
	const id = spec.slice(slash + 1);
	const entry = catalogueEntry(view, provider, id);
	if (!entry) {
		return undefined;
	}
	const record = entry as unknown as Record<string, unknown>;
	const fields: Record<string, unknown> = {};
	for (const field of PINNED_MODEL_FIELDS) {
		if (record[field] !== undefined) {
			fields[field] = structuredClone(record[field]);
		}
	}
	return { provider, id, fields };
}

/**
 * The model as it resolves now, with the catalogue's word on it put back as it was when the task started. Only a field
 * that still says what the catalogue says is changed: one set in models.json is the person's own, and stands as it
 * does today. Where credentials go (api, baseUrl, headers) never comes from a pin.
 */
export function applyPinnedModel(model: Model<Api>, pinned: PinnedModelEntry, view: ModelCatalogView): Model<Api> {
	if (model.provider !== pinned.provider || model.id !== pinned.id) {
		return model;
	}
	const current = catalogueEntry(view, model.provider, model.id);
	if (!current) {
		return model;
	}
	const now = current as unknown as Record<string, unknown>;
	const resolved = model as unknown as Record<string, unknown>;
	const next: Record<string, unknown> = { ...resolved };
	for (const field of PINNED_MODEL_FIELDS) {
		if (canonicalJson(resolved[field]) !== canonicalJson(now[field])) {
			continue;
		}
		if (pinned.fields[field] === undefined) {
			delete next[field];
		} else {
			next[field] = structuredClone(pinned.fields[field]);
		}
	}
	return next as unknown as Model<Api>;
}

/** One plain sentence for a task held because this process is not the Relay it started on. */
export function describeReleaseHold(task: Pick<Task, "id">, pinned: RunningRelease, running: RunningRelease): string {
	const retry = `\`${APP_NAME} queue retry ${task.id}\``;
	if (pinned.version !== running.version) {
		return `it started on Relay ${pinned.version} and this is Relay ${running.version}, so it waits rather than finish on a different version; ${retry} carries it on with ${running.version}`;
	}
	return `it started on Relay ${pinned.version} build ${pinned.build} and this is build ${running.build}, so it waits rather than finish on a different build; ${retry} carries it on with this one`;
}

export interface QueueReleasePinningOptions {
	/** The queue's folder: the lessons files go in its `lessons/`. */
	queueDir: string;
	agentDir?: string;
	/** The switch. Default: `pinTaskReleaseEnabled()`. */
	enforced?: boolean;
	/** Stands in for this process's release in tests. */
	running?: () => RunningRelease;
	now?: () => number;
}

/**
 * The queue's pinning (D-88): what the supervisor asks at each attempt's start, and what the task runner asks for a
 * pinned task's lessons and model while the switch is on.
 */
export class QueueReleasePinning implements ReleasePinning {
	readonly enforced: boolean;
	private readonly agentDir: string;

	constructor(private readonly options: QueueReleasePinningOptions) {
		this.enforced = options.enforced ?? pinTaskReleaseEnabled();
		this.agentDir = options.agentDir ?? getAgentDir();
	}

	async pin(task: Task, attempt: number): Promise<TaskRelease> {
		const running = this.running();
		const view = this.catalogue();
		const catalog = catalogIdentity(view);
		const lessons = lessonsSnapshot(learningMode(task.learningArm), this.agentDir);
		writeLessonsSnapshot(this.options.queueDir, lessons);
		const model = task.route ? pinnedModelEntry(view, task.route.model) : undefined;
		return {
			id: sha256(canonicalJson({ ...running, catalog, lessons: lessons.sha256 })).slice(0, 12),
			version: running.version,
			build: running.build,
			catalog,
			lessons: { count: lessons.ids.length, sha256: lessons.sha256, hash: lessons.hash, mode: lessons.mode },
			...(model ? { model } : {}),
			pinnedAt: (this.options.now ?? Date.now)(),
			attempt,
		};
	}

	check(task: Task, release: TaskRelease): ReleaseCheck | undefined {
		const running = this.running();
		if (running.version !== release.version || running.build !== release.build) {
			return { reason: describeReleaseHold(task, release, running), running };
		}
		if (this.enforced && !readLessonsSnapshot(this.options.queueDir, release.lessons.sha256)) {
			return {
				reason: `Relay could not read the lessons it started with, so it waits rather than run with different ones; \`${APP_NAME} queue retry ${task.id}\` carries it on with the lessons on this machine now`,
			};
		}
		return undefined;
	}

	/** The lessons a pinned task's sessions are given, while the switch is on: the ones it started with. */
	lessonsFor(task: Task): HarnessState | undefined {
		if (!this.enforced || !task.release) {
			return undefined;
		}
		return readLessonsSnapshot(this.options.queueDir, task.release.lessons.sha256)?.state;
	}

	/** A pinned task's model, while the switch is on, with the catalogue's word on it as the task started. */
	modelFor(task: Task, model: Model<Api>): Model<Api> {
		if (!this.enforced || !task.release?.model) {
			return model;
		}
		return applyPinnedModel(model, task.release.model, this.catalogue());
	}

	private running(): RunningRelease {
		return this.options.running?.() ?? runningRelease();
	}

	private catalogue(): ModelCatalogView {
		return loadModelCatalog(getModelCatalogCachePath(this.agentDir));
	}
}

/** A task as `relay queue list --json` shows it: the pin stays out of it while the switch is off. */
export function withoutUnshownRelease(task: Task, enforced: boolean = pinTaskReleaseEnabled()): Task {
	if (enforced || !task.release) {
		return task;
	}
	const { release: _recorded, ...shown } = task;
	return shown;
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** JSON with every object's keys sorted, so the same value always hashes the same. */
export function canonicalJson(value: unknown): string {
	return JSON.stringify(sortKeys(value)) ?? "null";
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(sortKeys);
	}
	if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>;
		return Object.fromEntries(
			Object.keys(record)
				.sort()
				.map((key) => [key, sortKeys(record[key])]),
		);
	}
	return value;
}
