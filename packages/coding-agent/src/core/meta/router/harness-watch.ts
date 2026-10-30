/**
 * HARNESS WATCH (D-93 and D-101, amended 25 Oct 2026, round 3): a new version of a harness sits Relay's exam before the
 * router treats it as proven, as model watch holds a new model (D-93).
 *
 * Claude Code, Codex and the harnesses a person declares update on their own, often weekly. The router starts one only
 * when it may (D-101): it won on Relay's exam, or the person allowed it. That exam was sat by a version; the next one
 * may do worse. So:
 *
 * - **Recorded.** `<agentDir>/meta/harness-watch.json` keeps, for each harness the router found installed, every version
 *   it found and when. The first version found of a harness is known, so turning harness watch on changes no route; a
 *   version found after that is new from then.
 * - **Held.** A new version is not proven until Relay's exam evidence includes it: imported benchmark results (D-101's
 *   shared outcomes) where an arm of that harness at that version (`ArmOutcome.version`) was proven and picked on at
 *   least `selfModel.minSamples` tasks. Until then the router does not start it by itself, and the plan says why ("Claude
 *   Code 2.1.301 is new here and has not won on Relay's exam yet"). A harness the person allowed (`relay router allow`)
 *   is theirs, and every version of it is used. Relay itself is not watched: it is the harness doing the watching.
 * - **Shown.** `relay router` says which versions of each harness are known, proven or waiting.
 *
 * A version that cannot be read (the command prints none) is not held: there is nothing to tell apart.
 *
 * THE SWITCH: `RELAY_HARNESS_WATCH=1` turns it on and `=0` off; unset, it is on while the meta-harness is
 * (on unless `RELAY_META=0`, D-103), else HARNESS_WATCH_DEFAULT, which is false. Off, no version is read or recorded, and the
 * router treats a harness as it did before. It acts only inside the router, which has its own switch (D-101).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { harnessCommandName, harnessLabel } from "../harness-ids.js";
import { metaPartEnabled } from "../switch.js";
import type { ArmOutcome, HarnessId } from "../types.js";
import { armProvenIn, machineRouterDir, runKey, writeJsonFile } from "./store.js";

/** What the switch is when RELAY_HARNESS_WATCH does not say. On with the meta-harness; this is only for `RELAY_META=0`. */
export const HARNESS_WATCH_DEFAULT = false;

export const HARNESS_WATCH_ENV = "RELAY_HARNESS_WATCH";

/** Whether new harness versions wait for the exam: RELAY_HARNESS_WATCH, else RELAY_META, else the default (D-103). */
export function harnessWatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return metaPartEnabled(HARNESS_WATCH_ENV, HARNESS_WATCH_DEFAULT, env);
}

export const HARNESS_WATCH_FILE = "harness-watch.json";

export function harnessWatchPath(agentDir: string): string {
	return join(machineRouterDir(agentDir), HARNESS_WATCH_FILE);
}

interface WatchedHarness {
	/** When the first version of it was found: that version is known. */
	since: number;
	known: string[];
	/** Versions found after the first, and when each was first found. */
	added: Record<string, { firstSeen: number }>;
}

interface WatchFile {
	version: 1;
	harnesses: Record<string, WatchedHarness>;
}

/** One version of one harness, as harness watch has it. */
export interface WatchedVersion {
	harness: HarnessId;
	version: string;
	/** When it was first found here. */
	firstSeen: number;
	/** The first version found of the harness: it was in use before harness watch began, so it is not held. */
	known: boolean;
}

/** The record of the versions found of each harness. Reads its file again on every question. */
export class HarnessWatch {
	private constructor(
		private readonly file: string | undefined,
		private state: WatchFile,
	) {}

	static forAgentDir(agentDir: string): HarnessWatch {
		const file = harnessWatchPath(agentDir);
		return new HarnessWatch(file, HarnessWatch.read(file) ?? { version: 1, harnesses: {} });
	}

	/** A record kept in memory, for tests. */
	static inMemory(): HarnessWatch {
		return new HarnessWatch(undefined, { version: 1, harnesses: {} });
	}

	private static read(file: string): WatchFile | undefined {
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<WatchFile> | null;
			if (!parsed || parsed.version !== 1 || typeof parsed.harnesses !== "object" || parsed.harnesses === null) {
				return undefined;
			}
			const harnesses: Record<string, WatchedHarness> = {};
			for (const [id, entry] of Object.entries(parsed.harnesses)) {
				const each = entry as Partial<WatchedHarness> | null;
				if (!each || typeof each.since !== "number" || !Array.isArray(each.known)) continue;
				const added: WatchedHarness["added"] = {};
				for (const [version, seen] of Object.entries(each.added ?? {})) {
					const firstSeen = (seen as { firstSeen?: unknown } | null)?.firstSeen;
					if (typeof firstSeen === "number") added[version] = { firstSeen };
				}
				harnesses[id] = {
					since: each.since,
					known: each.known.filter((version): version is string => typeof version === "string"),
					added,
				};
			}
			return { version: 1, harnesses };
		} catch {
			return undefined;
		}
	}

	private reload(): void {
		if (this.file) this.state = HarnessWatch.read(this.file) ?? this.state;
	}

	/**
	 * Records the version found installed. The first time a harness is found, its version is known and none is new;
	 * after that, a version not found before is new from `now`. Returns whether this call found it new.
	 */
	observe(harness: HarnessId, version: string, now = Date.now()): boolean {
		this.reload();
		const entry = this.state.harnesses[harness];
		if (!entry) {
			this.save({
				...this.state,
				harnesses: { ...this.state.harnesses, [harness]: { since: now, known: [version], added: {} } },
			});
			return false;
		}
		if (entry.known.includes(version) || version in entry.added) return false;
		this.save({
			...this.state,
			harnesses: {
				...this.state.harnesses,
				[harness]: { ...entry, added: { ...entry.added, [version]: { firstSeen: now } } },
			},
		});
		return true;
	}

	/** Whether a version came after the first one found of its harness. A harness never found has none new. */
	isNew(harness: HarnessId, version: string): boolean {
		this.reload();
		const entry = this.state.harnesses[harness];
		return entry !== undefined && !entry.known.includes(version);
	}

	/** Every version found of a harness, oldest first. */
	versions(harness: HarnessId): WatchedVersion[] {
		this.reload();
		const entry = this.state.harnesses[harness];
		if (!entry) return [];
		return [
			...entry.known.map((version) => ({ harness, version, firstSeen: entry.since, known: true })),
			...Object.entries(entry.added).map(([version, { firstSeen }]) => ({
				harness,
				version,
				firstSeen,
				known: false,
			})),
		].sort((left, right) => left.firstSeen - right.firstSeen || left.version.localeCompare(right.version));
	}

	/** The harnesses it has found. */
	harnesses(): HarnessId[] {
		this.reload();
		return Object.keys(this.state.harnesses) as HarnessId[];
	}

	private save(state: WatchFile): void {
		this.state = state;
		if (!this.file) return;
		try {
			writeJsonFile(this.file, dirname(this.file), state);
		} catch {
			// A record that could not be saved still holds for this process.
		}
	}
}

/** The bare version of an outcome's `version` for this harness: `claude-code@2.1.300` is `2.1.300`. */
export function outcomeVersion(outcome: Pick<ArmOutcome, "version">, harness: HarnessId): string | undefined {
	const prefix = `${harness}@`;
	return outcome.version?.startsWith(prefix) ? outcome.version.slice(prefix.length) : undefined;
}

/**
 * Relay's exam at each version of a harness: the imported benchmark tasks where an arm of it at that version was
 * proven and picked, counted once a task.
 */
export function examWinsByVersion(shared: readonly ArmOutcome[], harness: HarnessId): Map<string, number> {
	const runs = new Map<string, Set<string>>();
	for (const outcome of shared) {
		if (outcome.arm.harness !== harness || !outcome.picked || !armProvenIn(outcome)) continue;
		const version = outcomeVersion(outcome, harness);
		if (!version) continue;
		const each = runs.get(version) ?? new Set<string>();
		each.add(runKey(outcome));
		runs.set(version, each);
	}
	return new Map([...runs.entries()].map(([version, each]) => [version, each.size]));
}

/** Where one version of a harness stands, in plain words for `relay router`. */
export interface VersionStanding {
	version: string;
	firstSeen: number;
	state: "known" | "proven" | "waiting" | "allowed";
	/** Its proven results in Relay's exam (imported benchmark results), at this version. */
	examWins: number;
	words: string;
}

/** What the router asks of harness watch for each harness it found installed and signed in. */
export interface VersionGate {
	/**
	 * Records the version found, and says why the router may not start the harness at it yet, or undefined when it may.
	 * A harness the person allowed is never held.
	 */
	check(harness: HarnessId, version: string | undefined, allowed: boolean): string | undefined;
}

/** The gate over this machine's record and Relay's exam evidence. */
export function versionGate(input: {
	watch: HarnessWatch;
	shared: readonly ArmOutcome[];
	minSamples: number;
	now?: () => number;
}): VersionGate {
	return {
		check(harness, version, allowed) {
			if (!version || harness === "relay") return undefined;
			input.watch.observe(harness, version, input.now?.() ?? Date.now());
			if (allowed || !input.watch.isNew(harness, version)) return undefined;
			const wins = examWinsByVersion(input.shared, harness).get(version) ?? 0;
			return wins >= input.minSamples ? undefined : heldWords(harness, version);
		},
	};
}

/** "Claude Code 2.1.301 is new here and has not won on Relay's exam yet". */
export function heldWords(harness: HarnessId, version: string): string {
	return `${harnessLabel(harness)} ${version} is new here and has not won on Relay's exam yet`;
}

/** Every version found of a harness, and where each stands. */
export function versionStandings(input: {
	harness: HarnessId;
	watch: HarnessWatch;
	shared: readonly ArmOutcome[];
	minSamples: number;
	allowed: boolean;
	allowCommand: string;
}): VersionStanding[] {
	const wins = examWinsByVersion(input.shared, input.harness);
	const name = harnessLabel(input.harness);
	return input.watch.versions(input.harness).map((each) => {
		const examWins = wins.get(each.version) ?? 0;
		const since = new Date(each.firstSeen).toISOString().slice(0, 10);
		const base = { version: each.version, firstSeen: each.firstSeen, examWins };
		if (each.known) {
			return {
				...base,
				state: "known" as const,
				words: `${name} ${each.version}: used as before, the version installed when Relay began watching it (${since})`,
			};
		}
		if (examWins >= input.minSamples) {
			return {
				...base,
				state: "proven" as const,
				words: `${name} ${each.version}: proven on Relay's exam (${examWins} ${examWins === 1 ? "result" : "results"} at this version)`,
			};
		}
		if (input.allowed) {
			return {
				...base,
				state: "allowed" as const,
				words: `${name} ${each.version}: used, since you allowed ${name} (found ${since})`,
			};
		}
		return {
			...base,
			state: "waiting" as const,
			words: `${name} ${each.version}: waiting for Relay's exam since ${since} (${examWins} of the ${input.minSamples} proven results it takes at this version); ${input.allowCommand} ${harnessCommandName(input.harness)} uses it now`,
		};
	});
}
