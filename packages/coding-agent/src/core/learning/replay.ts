/**
 * Replay (D-90): the gate's optional second look. A proposed lesson is put beside the last few tasks this machine
 * finished and verified, and the model is asked, task by task, whether following the lesson would have made that task's
 * result worse. One call per task, so it costs model calls, and it runs only under a cap a person set in the settings.
 *
 * It replays the lesson against what each task asked and how it ended, not the whole task: a full re-run in a fresh
 * copy of each repository is not built. Without a cap the gate says "not replayed", and means it.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Api, completeSimple, type Model, type Usage } from "@relay/ai";
import type { QueueFile } from "@relay/supervisor";
import type { RefinementEdit } from "../refinement/refinement.js";
import { type LearningBudget, worstCaseUsd } from "./budget.js";

export const DEFAULT_REPLAY_TASKS = 5;
const REPLAY_MAX_OUTPUT_TOKENS = 512;
const BRIEF_CHARS = 4_000;

export interface RecordedTask {
	id: string;
	title: string;
	brief: string;
	queue: string;
	finishedAt: number;
}

export type ReplayStatus = "not replayed" | "replayed" | "partly replayed" | "objected";

export interface ReplayResult {
	status: ReplayStatus;
	/** One line a person can read. */
	note: string;
	tasks: Array<{ id: string; title: string; regression: boolean; why: string }>;
	spentUsd: number;
}

export interface ReplayVerdict {
	regression: boolean;
	why: string;
	usage?: Pick<Usage, "cost">;
}

/** Asks one recorded task about one lesson. The default asks the session's model; tests give their own. */
export type ReplayJudge = (lesson: RefinementEdit, task: RecordedTask, signal?: AbortSignal) => Promise<ReplayVerdict>;

export function notReplayed(note: string): ReplayResult {
	return { status: "not replayed", note, tasks: [], spentUsd: 0 };
}

/** The last `count` tasks this machine verified, newest first, across every queue under `supervisorHome`. */
export function recentVerifiedTasks(supervisorHome: string, count: number): RecordedTask[] {
	const tasks: RecordedTask[] = [];
	for (const owner of listDirs(supervisorHome)) {
		for (const name of listDirs(join(supervisorHome, owner))) {
			const file = join(supervisorHome, owner, name, "queue.json");
			if (!existsSync(file)) continue;
			let queue: QueueFile;
			try {
				queue = JSON.parse(readFileSync(file, "utf8")) as QueueFile;
			} catch {
				continue;
			}
			for (const task of queue.tasks ?? []) {
				if (task.status !== "verified") continue;
				tasks.push({
					id: task.id,
					title: task.title,
					brief: task.brief.slice(0, BRIEF_CHARS),
					queue: `${owner}/${name}`,
					finishedAt: task.finishedAt ?? task.updatedAt ?? 0,
				});
			}
		}
	}
	return tasks.sort((left, right) => right.finishedAt - left.finishedAt).slice(0, Math.max(0, count));
}

function listDirs(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	} catch {
		return [];
	}
}

const JUDGE_SYSTEM_PROMPT = `You check one proposed lesson for Relay, a coding agent, against a task Relay finished and verified before.
The lesson would be told to every later session on this machine.
Say whether following the lesson would have made that task's result worse: a check it needed skipped, a requirement contradicted, a step that made it pass undone.
A lesson that simply does not apply to the task is not a regression.
Answer JSON only: {"regression": true|false, "why": "one sentence"}`;

function judgePrompt(lesson: RefinementEdit, task: RecordedTask): string {
	return [
		`<lesson action="${lesson.action}" kind="${lesson.kind}">\n${lesson.title ?? lesson.id ?? ""}\n${lesson.content ?? "(removes the lesson)"}\n</lesson>`,
		`<task id="${task.id}" outcome="verified">\n${task.title}\n\n${task.brief}\n</task>`,
	].join("\n\n");
}

/** The judge that asks a model. Each call's output is capped, so its worst case is known before it starts. */
export function modelJudge(model: Model<Api>, apiKey: string, headers?: Record<string, string>): ReplayJudge {
	return async (lesson, task, signal) => {
		const response = await completeSimple(
			model,
			{
				systemPrompt: JUDGE_SYSTEM_PROMPT,
				messages: [
					{ role: "user", content: [{ type: "text", text: judgePrompt(lesson, task) }], timestamp: Date.now() },
				],
			},
			{ maxTokens: Math.min(model.maxTokens, REPLAY_MAX_OUTPUT_TOKENS), apiKey, headers, signal },
		);
		const text = response.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		if (response.stopReason === "error") {
			throw new Error(response.errorMessage || "the replay call failed");
		}
		const match = text.match(/\{[\s\S]*\}/u);
		let value: { regression?: unknown; why?: unknown } = {};
		try {
			value = match ? (JSON.parse(match[0]) as typeof value) : {};
		} catch {
			value = {};
		}
		if (typeof value.regression !== "boolean") {
			throw new Error("the replay answer was not the JSON it asked for");
		}
		return {
			regression: value.regression,
			why: typeof value.why === "string" ? value.why : "",
			usage: response.usage,
		};
	};
}

export interface ReplayOptions {
	capUsd: number;
	tasks: readonly RecordedTask[];
	judge: ReplayJudge;
	/** The model the judge asks, for each call's worst case. */
	model: Pick<Model<any>, "cost">;
	/** Learning's own budget, which replay also spends from. */
	budget?: LearningBudget;
	signal?: AbortSignal;
}

/**
 * Replays one lesson against the recorded tasks under the cap. It stops before a call whose worst case would pass the
 * cap or the learning budget, and says how far it got. Any task the judge says it would have hurt is an objection.
 */
export async function replayLesson(lesson: RefinementEdit, options: ReplayOptions): Promise<ReplayResult> {
	if (!(options.capUsd > 0)) return notReplayed("not replayed: replay is off until a spending cap is set");
	if (options.tasks.length === 0) return notReplayed("not replayed: this machine has no verified task to replay");
	const results: ReplayResult["tasks"] = [];
	let spent = 0;
	let stopped: string | undefined;
	for (const task of options.tasks) {
		const worst = worstCaseUsd(
			options.model,
			judgePrompt(lesson, task).length + JUDGE_SYSTEM_PROMPT.length,
			REPLAY_MAX_OUTPUT_TOKENS,
		);
		if (spent + worst > options.capUsd) {
			stopped = `stopped at its $${options.capUsd.toFixed(2)} cap`;
			break;
		}
		const allowed = options.budget?.allows(worst);
		if (allowed && !allowed.ok) {
			stopped = `stopped: ${allowed.why}`;
			break;
		}
		let verdict: ReplayVerdict;
		try {
			verdict = await options.judge(lesson, task, options.signal);
		} catch (error) {
			stopped = `stopped: ${error instanceof Error ? error.message : String(error)}`;
			break;
		}
		const cost = verdict.usage?.cost?.total;
		spent += typeof cost === "number" && Number.isFinite(cost) ? cost : 0;
		options.budget?.charge(verdict.usage);
		results.push({ id: task.id, title: task.title, regression: verdict.regression, why: verdict.why });
	}
	const objections = results.filter((task) => task.regression);
	if (objections.length > 0) {
		const first = objections[0]!;
		return {
			status: "objected",
			note: `replay objects: it would have hurt ${first.id} "${first.title}"${first.why ? `: ${first.why}` : ""}`,
			tasks: results,
			spentUsd: spent,
		};
	}
	if (results.length === 0) {
		return { ...notReplayed(`not replayed: ${stopped ?? "nothing to replay"}`), spentUsd: spent };
	}
	if (results.length < options.tasks.length) {
		return {
			status: "partly replayed",
			note: `replayed against ${results.length} of ${options.tasks.length} recent tasks with no regression, then ${stopped}`,
			tasks: results,
			spentUsd: spent,
		};
	}
	return {
		status: "replayed",
		note: `replayed against ${results.length} recent task${results.length === 1 ? "" : "s"} with no regression`,
		tasks: results,
		spentUsd: spent,
	};
}
