/**
 * THE LATEST READING PER PROVIDER (D-104), kept in `<agent dir>/plan-usage.json` so every Relay process on the machine
 * (the chat, `relay queue run`, the daemon's runs) shows and budgets by the same numbers. Only the newest reading of
 * each provider is kept: a reading laid over an older one keeps the window it does not mention while that window has
 * not reset (`mergeReading`). Nothing in it is sent anywhere.
 *
 * A process reports readings through `reportPlanReading`, which does nothing until a store is installed as the
 * process's sink (`setPlanUsageSink`): the chat and `relay queue run` install one, and tests never write a person's file.
 */

import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mergeReading, PLAN_PROVIDERS, type PlanProvider, type PlanReading } from "./types.js";

const VERSION = 1;
export const PLAN_USAGE_FILE = "plan-usage.json";

interface FileShape {
	version: number;
	readings: Partial<Record<PlanProvider, PlanReading>>;
}

function isReading(value: unknown, provider: PlanProvider): value is PlanReading {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	const number = (key: string) => record[key] === undefined || typeof record[key] === "number";
	return (
		record.provider === provider &&
		typeof record.at === "number" &&
		number("fiveHourPct") &&
		number("weekPct") &&
		number("resetsAt") &&
		number("weekResetsAt")
	);
}

/** One machine's latest readings, in a file beside Relay's other settings. */
export class PlanUsageStore {
	private readonly path: string;
	private cache: Partial<Record<PlanProvider, PlanReading>> | undefined;
	/** What this process recorded, which may not be on disk yet. */
	private readonly mine: Partial<Record<PlanProvider, PlanReading>> = {};
	private cacheAt = 0;
	private writing: Promise<void> = Promise.resolve();
	private readonly listeners = new Set<(reading: PlanReading) => void>();

	constructor(
		agentDir: string,
		private readonly options: { now?: () => number; cacheMs?: number } = {},
	) {
		this.path = join(agentDir, PLAN_USAGE_FILE);
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	/** Every provider's latest reading, read again from the file at most once per `cacheMs` (default 2 s). */
	all(): Partial<Record<PlanProvider, PlanReading>> {
		const now = this.now();
		if (this.cache && now - this.cacheAt < (this.options.cacheMs ?? 2_000)) return this.cache;
		this.cache = this.newest(this.readFile());
		this.cacheAt = now;
		return this.cache;
	}

	/** One provider's latest reading. */
	latest(provider: PlanProvider): PlanReading | undefined {
		return this.all()[provider];
	}

	/** Every reading in the order the status line shows them: Claude, then Codex. */
	list(): PlanReading[] {
		const all = this.all();
		return PLAN_PROVIDERS.map((provider) => all[provider]).filter((reading): reading is PlanReading => !!reading);
	}

	/** Lays a reading over the provider's last one and keeps it. Returns what is kept. Never throws. */
	record(reading: PlanReading): PlanReading {
		const all = this.newest(this.readFile());
		const previous = all[reading.provider];
		// An older reading than the one kept (another process's) never replaces it.
		const merged = previous && previous.at > reading.at ? previous : mergeReading(previous, reading);
		all[reading.provider] = merged;
		this.mine[reading.provider] = merged;
		this.cache = all;
		this.cacheAt = this.now();
		this.writing = this.writing.then(() => this.write(all)).catch(() => undefined);
		for (const listener of this.listeners) listener(merged);
		return merged;
	}

	/** Told each reading as it is kept. Returns the way to stop. */
	onReading(listener: (reading: PlanReading) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Settles once what was recorded is on disk. */
	flush(): Promise<void> {
		return this.writing;
	}

	/** Each provider's newer reading: the file's, or the one this process recorded and may not have written yet. */
	private newest(file: Partial<Record<PlanProvider, PlanReading>>): Partial<Record<PlanProvider, PlanReading>> {
		const all = { ...file };
		for (const provider of PLAN_PROVIDERS) {
			const own = this.mine[provider];
			const disk = all[provider];
			if (own && (!disk || own.at >= disk.at)) all[provider] = own;
		}
		return all;
	}

	private readFile(): Partial<Record<PlanProvider, PlanReading>> {
		if (!existsSync(this.path)) return {};
		try {
			const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<FileShape>;
			const readings: Partial<Record<PlanProvider, PlanReading>> = {};
			for (const provider of PLAN_PROVIDERS) {
				const reading = parsed.readings?.[provider];
				if (isReading(reading, provider)) readings[provider] = reading;
			}
			return readings;
		} catch {
			return {};
		}
	}

	private async write(readings: Partial<Record<PlanProvider, PlanReading>>): Promise<void> {
		const shape: FileShape = { version: VERSION, readings };
		await mkdir(dirname(this.path), { recursive: true });
		const temporary = `${this.path}.${process.pid}.tmp`;
		await writeFile(temporary, `${JSON.stringify(shape, null, "\t")}\n`, { mode: 0o600 });
		await rename(temporary, this.path);
	}
}

let sink: ((reading: PlanReading) => void) | undefined;

/** Makes `store` this process's sink for readings, or none with undefined. */
export function setPlanUsageSink(store: Pick<PlanUsageStore, "record"> | undefined): void {
	sink = store ? (reading) => store.record(reading) : undefined;
}

/** Hands a reading to this process's sink, when one is installed. Never throws. */
export function reportPlanReading(reading: PlanReading | undefined): void {
	if (!reading || !sink) return;
	try {
		sink(reading);
	} catch {
		// A meter that cannot keep a reading never stops a turn.
	}
}
