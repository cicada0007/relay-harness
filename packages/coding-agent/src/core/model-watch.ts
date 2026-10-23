/**
 * MODEL WATCH (D-93): a model the catalogue adds waits for the exam before routing uses it.
 *
 * The catalogue is downloaded hourly (D-65), and the model team takes the first candidate on a tier's list that this
 * machine can run (D-60). So a model a tier's list names before it reaches the catalogue would be used the hour it
 * appears, with nothing to say it is any good. Model watch stops that, and says so:
 *
 * - **Recorded.** `<agentDir>/model-watch.json` holds every model the catalogue (bundled and downloaded) has listed.
 *   The first time it runs, every model there is taken as known, so turning it on changes no route. A model that
 *   appears after that is new, from the time it was first seen.
 * - **Held.** The team never chooses a new model by itself until a passing exam is recorded for it; a model not seen
 *   yet is held the same way. A model a person set in `models.tiers` is theirs and is never held.
 * - **Examined.** relay-bench's `scripts/model-watch.mjs` runs the exam gate with the new model as the candidate
 *   against the champion, and writes its result as a small hashed file in `<agentDir>/model-watch/exams/`. Only a file
 *   in that format, whose hash holds, for that model, with verdict PASS, lets the model be used.
 * - **Shown.** One line for each new model of a provider this machine has connected: "New model: X. Relay will use it
 *   after it passes the exam." The run's log and report say it, and so does the self record.
 *
 * A Claude plan model is the Anthropic model of the same id (as D-88 pins it): the route being turned on adds no new
 * model, and an exam of one is an exam of the other.
 *
 * THE SWITCH: `RELAY_MODEL_WATCH=1` turns it on and `=0` off; unset takes MODEL_WATCH_DEFAULT, which is false. Off,
 * nothing is read or written and routing is what it was.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Api, Model } from "@relay/ai";
import { canonicalJson } from "./arch/arch.js";
import { CLAUDE_PLAN_PROVIDER } from "./claude-plan/provider.js";
import { getModelCatalogCachePath, loadModelCatalog } from "./model-catalog-cache.js";
import type { ModelRegistry } from "./model-registry.js";

/** What the switch is when RELAY_MODEL_WATCH does not say. Off until the founders turn it on. */
export const MODEL_WATCH_DEFAULT = false;

export const MODEL_WATCH_ENV = "RELAY_MODEL_WATCH";

/** Whether new models wait for the exam: RELAY_MODEL_WATCH, else MODEL_WATCH_DEFAULT. */
export function modelWatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[MODEL_WATCH_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return MODEL_WATCH_DEFAULT;
}

/** The format of an exam result relay-bench writes (scripts/model-watch.mjs). */
export const MODEL_EXAM_FORMAT = "relay-model-exam/1";

/** The verdicts the exam gate gives (relay-bench GATE.md). */
export type ModelExamVerdict = "PASS" | "BLOCK" | "UNRESOLVED";

/** One exam result, as relay-bench wrote it and the hash proved it unchanged. */
export interface ModelExam {
	/** `provider/id`, as the catalogue names the model. */
	model: string;
	verdict: ModelExamVerdict;
	/** The gate's words for the verdict, such as "no worse". */
	label: string;
	/** The release the model was examined on, and the configuration it was compared with. */
	champion: string;
	candidate: string;
	/** When the gate decided, as relay-bench recorded it. */
	decidedAt: string;
	/** The file it was read from. */
	file: string;
}

/** A model the catalogue added since model watch started, and where it stands. */
export interface WatchedModel {
	model: string;
	firstSeen: number;
	/** The latest exam recorded for it, when there is one. */
	exam?: ModelExam;
	/** True until a passing exam is recorded: routing does not choose it by itself. */
	waiting: boolean;
}

interface WatchFile {
	version: 1;
	/** When model watch first recorded the catalogue: every model it listed then is known. */
	since: number;
	/** Every model the catalogue has listed, `provider/id`, sorted. */
	known: string[];
	/** Models first seen after `since`, and when. */
	added: Record<string, { firstSeen: number }>;
}

/** The name model watch keeps a model under: a Claude plan model is the Anthropic model of the same id. */
export function watchName(model: Pick<Model<Api>, "provider" | "id"> | string): string {
	const name = typeof model === "string" ? model : `${model.provider}/${model.id}`;
	const prefix = `${CLAUDE_PLAN_PROVIDER}/`;
	return name.startsWith(prefix) ? `anthropic/${name.slice(prefix.length)}` : name;
}

/** The line a new model is shown with. */
export function newModelWords(name: string): string {
	return `New model: ${name}. Relay will use it after it passes the exam.`;
}

/** SHA-256 of an exam result as canonical JSON, without its own `sha256`: what relay-bench writes beside it. */
export function modelExamHash(value: Record<string, unknown>): string {
	const { sha256: _own, ...rest } = value;
	return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

/** An exam result from its JSON, or why it cannot be used. */
export function parseModelExam(value: unknown, file: string): ModelExam | string {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return "it is not a JSON object";
	const record = value as Record<string, unknown>;
	if (record.format !== MODEL_EXAM_FORMAT) return `its format is not ${MODEL_EXAM_FORMAT}`;
	if (typeof record.sha256 !== "string" || record.sha256 !== modelExamHash(record)) {
		return "its hash does not match what it says, so it was changed after relay-bench wrote it";
	}
	const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string) : undefined);
	const model = text("model");
	const verdict = text("verdict");
	if (record.tier !== "exam") return `it is a gate on the ${text("tier") ?? "unnamed"} tier, and only the exam counts`;
	if (!model || !/^[^/\s]+\/\S+$/u.test(model)) return "it names no model as provider/id";
	if (verdict !== "PASS" && verdict !== "BLOCK" && verdict !== "UNRESOLVED")
		return "its verdict is not PASS, BLOCK or UNRESOLVED";
	return {
		model: watchName(model),
		verdict,
		label: text("label") ?? "",
		champion: text("champion") ?? "",
		candidate: text("candidate") ?? "",
		decidedAt: text("decidedAt") ?? "",
		file,
	};
}

/** Where relay-bench's exam results go on this machine. */
export function modelExamsDir(agentDir: string): string {
	return join(agentDir, "model-watch", "exams");
}

/**
 * Every exam result in `<agentDir>/model-watch/exams/` whose format and hash hold, the latest for each model by when
 * its gate decided. A file that cannot be used is left out, with why.
 */
export function readModelExams(agentDir: string): {
	exams: Map<string, ModelExam>;
	refused: Array<{ file: string; why: string }>;
} {
	const dir = modelExamsDir(agentDir);
	const exams = new Map<string, ModelExam>();
	const refused: Array<{ file: string; why: string }> = [];
	let names: string[];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return { exams, refused };
	}
	for (const name of names.sort()) {
		const file = join(dir, name);
		let parsed: ModelExam | string;
		try {
			parsed = parseModelExam(JSON.parse(readFileSync(file, "utf8")), file);
		} catch (error) {
			parsed = `it could not be read: ${error instanceof Error ? error.message : String(error)}`;
		}
		if (typeof parsed === "string") {
			refused.push({ file, why: parsed });
			continue;
		}
		const before = exams.get(parsed.model);
		if (!before || before.decidedAt <= parsed.decidedAt) exams.set(parsed.model, parsed);
	}
	return { exams, refused };
}

/** The models of the catalogue this machine reads: the bundled one and its last good download (D-65). */
export function catalogueModels(agentDir: string): Array<Pick<Model<Api>, "provider" | "id">> {
	return loadModelCatalog(getModelCatalogCachePath(agentDir)).models;
}

/** The record of what the catalogue has listed, and what was added since. Reads its file again on every question. */
export class ModelWatch {
	private constructor(
		private readonly file: string | undefined,
		private readonly agentDir: string | undefined,
		private state: WatchFile | undefined,
	) {}

	static forAgentDir(agentDir: string): ModelWatch {
		const file = join(agentDir, "model-watch.json");
		return new ModelWatch(file, agentDir, ModelWatch.read(file));
	}

	/** A record kept in memory, for tests: `known` is the catalogue it started from. */
	static inMemory(known?: readonly string[], since = 0): ModelWatch {
		return new ModelWatch(
			undefined,
			undefined,
			known ? { version: 1, since, known: [...new Set(known.map(watchName))].sort(), added: {} } : undefined,
		);
	}

	private static read(file: string): WatchFile | undefined {
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<WatchFile> | null;
			if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.known) || typeof parsed.since !== "number") {
				return undefined;
			}
			const added: WatchFile["added"] = {};
			for (const [name, entry] of Object.entries(parsed.added ?? {})) {
				const firstSeen = (entry as { firstSeen?: unknown } | null)?.firstSeen;
				if (typeof firstSeen === "number") added[name] = { firstSeen };
			}
			return {
				version: 1,
				since: parsed.since,
				known: parsed.known.filter((name): name is string => typeof name === "string"),
				added,
			};
		} catch {
			return undefined;
		}
	}

	private reload(): void {
		if (this.file) this.state = ModelWatch.read(this.file) ?? this.state;
	}

	/** Whether the catalogue has been recorded once, so models can be new. */
	get recorded(): boolean {
		this.reload();
		return this.state !== undefined;
	}

	/**
	 * Records the catalogue's models. The first time, every one of them is known and none is new. After that, each model
	 * not seen before is new from `now`. Returns the models this call found new.
	 */
	observe(models: readonly (Pick<Model<Api>, "provider" | "id"> | string)[], now = Date.now()): string[] {
		this.reload();
		const names = [...new Set(models.map(watchName))].sort();
		if (!this.state) {
			this.save({ version: 1, since: now, known: names, added: {} });
			return [];
		}
		const known = new Set(this.state.known);
		const fresh = names.filter((name) => !known.has(name));
		if (fresh.length === 0) return [];
		const added = { ...this.state.added };
		for (const name of fresh) added[name] = { firstSeen: now };
		this.save({ ...this.state, known: [...known, ...fresh].sort(), added });
		return fresh;
	}

	/** Records the catalogue this machine reads now. */
	observeCatalogue(now = Date.now()): string[] {
		return this.agentDir ? this.observe(catalogueModels(this.agentDir), now) : [];
	}

	/** The passing exams, and every result, this machine has. */
	exams(): Map<string, ModelExam> {
		return this.agentDir ? readModelExams(this.agentDir).exams : new Map();
	}

	/**
	 * Why routing may not choose `model` by itself now, or undefined when it may: the model was added to the catalogue
	 * since model watch started, or has not been recorded yet, and no passing exam is recorded for it.
	 */
	held(
		model: Pick<Model<Api>, "provider" | "id"> | string,
		exams: Map<string, ModelExam> = this.exams(),
	): string | undefined {
		this.reload();
		if (!this.state) return undefined;
		const name = watchName(model);
		const isNew = name in this.state.added || !this.state.known.includes(name);
		if (!isNew) return undefined;
		const exam = exams.get(name);
		if (exam?.verdict === "PASS") return undefined;
		return exam
			? `${name} is new and its exam did not pass (${exam.verdict}${exam.label ? `, ${exam.label}` : ""})`
			: `${name} is new and has not passed the exam yet`;
	}

	/** Every model added since model watch started, oldest first, each with its latest exam. */
	added(exams: Map<string, ModelExam> = this.exams()): WatchedModel[] {
		this.reload();
		if (!this.state) return [];
		return Object.entries(this.state.added)
			.map(([model, { firstSeen }]) => {
				const exam = exams.get(model);
				return { model, firstSeen, ...(exam ? { exam } : {}), waiting: exam?.verdict !== "PASS" };
			})
			.sort((left, right) => left.firstSeen - right.firstSeen || left.model.localeCompare(right.model));
	}

	private save(state: WatchFile): void {
		this.state = state;
		if (!this.file) return;
		try {
			mkdirSync(dirname(this.file), { recursive: true });
			const temp = `${this.file}.${process.pid}.tmp`;
			writeFileSync(temp, `${JSON.stringify(state, null, "\t")}\n`, { mode: 0o600 });
			renameSync(temp, this.file);
		} catch {
			// A record that could not be saved still holds for this process.
		}
	}
}

/** Whether a model's provider is connected here: the model, or a Claude model through the Claude plan, has credentials. */
export function connectedIn(registry: Pick<ModelRegistry, "find" | "hasConfiguredAuth">): (name: string) => boolean {
	return (name) => {
		const slash = name.indexOf("/");
		if (slash <= 0) return false;
		const provider = name.slice(0, slash);
		const id = name.slice(slash + 1);
		const direct = registry.find(provider, id);
		if (direct && registry.hasConfiguredAuth(direct)) return true;
		const plan = provider === "anthropic" ? registry.find(CLAUDE_PLAN_PROVIDER, id) : undefined;
		return plan !== undefined && registry.hasConfiguredAuth(plan);
	};
}

/** Whether a model's provider has a sign-in or key here, from the credentials alone (no registry, no refresh). */
export function connectedByAuth(auth: { hasAuth(provider: string): boolean }): (name: string) => boolean {
	return (name) => {
		const provider = name.slice(0, Math.max(0, name.indexOf("/")));
		if (!provider) return false;
		return auth.hasAuth(provider) || (provider === "anthropic" && auth.hasAuth(CLAUDE_PLAN_PROVIDER));
	};
}

/** What a run or the self record says about new models: those of a provider this machine has connected. */
export function waitingModels(watch: ModelWatch, connected: (name: string) => boolean): WatchedModel[] {
	return watch.added().filter((entry) => entry.waiting && connected(entry.model));
}
