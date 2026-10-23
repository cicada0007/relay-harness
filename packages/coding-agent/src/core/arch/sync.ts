/**
 * The generator and the checker of relay.arch (D-91).
 *
 * `npm run arch` writes relay.arch.json as the code says it, records a new version when that changed anything, and
 * writes the files made from it: its JSON Schema, the module Relay reads it from (`relay-arch.generated.ts`), and the
 * engine's part of it (`packages/supervisor/src/relay-arch.generated.ts`). `npm run arch -- --check`, and the drift
 * test, fail when any of them is out of date, naming what differs and where the code holds it.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { archContentHash, archHashHolds, parseArch, RELAY_ARCH_FILE, RELAY_ARCH_SCHEMA_FILE } from "./arch.js";
import { type Observed, observeArchitecture } from "./observe.js";
import { type RelayArch, RelayArchSchema } from "./schema.js";

/** Every file made from relay.arch, from the harness's root. */
export const ARCH_OUTPUTS = {
	json: RELAY_ARCH_FILE,
	schema: RELAY_ARCH_SCHEMA_FILE,
	agentModule: "packages/coding-agent/src/core/arch/relay-arch.generated.ts",
	engineModule: "packages/supervisor/src/relay-arch.generated.ts",
} as const;

/** A hash of zeros: a file whose version has not been recorded yet. The generator records it without moving it. */
export const UNRECORDED_HASH = "0".repeat(64);

/** The file as the code says it: every value read from the code replaced by the code's, the rest kept as written. */
export function applyObserved(current: RelayArch, observed: Observed): RelayArch {
	const next = structuredClone(current);
	for (const { path, value } of observed.values) setAt(next, path, structuredClone(value));
	next.prompts = observed.prompts.map((prompt) => ({ ...prompt }));
	next.skills = observed.skills.map((skill) => ({ ...skill }));
	next.queue.rules = next.queue.rules.map((rule) => ({
		...rule,
		sha256: observed.codeHash(rule.code.file, rule.code.symbol),
	}));
	return next;
}

/** Where relay.arch and the code differ, one line each, saying where the code holds the value. */
export function archDrift(current: RelayArch, observed: Observed): string[] {
	const lines: string[] = [];
	for (const { path, value, from } of observed.values) {
		const written = getAt(current, path);
		if (JSON.stringify(written) !== JSON.stringify(value)) {
			lines.push(
				`${path.join(".")}: relay.arch has ${JSON.stringify(written)}, the code has ${JSON.stringify(value)} (${from}).`,
			);
		}
	}
	diffEntries(lines, "prompt", current.prompts, observed.prompts, (entry) => entry.id, [
		"file",
		"symbol",
		"chars",
		"sha256",
	]);
	diffEntries(lines, "skill", current.skills, observed.skills, (entry) => entry.name, ["dir", "files", "sha256"]);
	for (const rule of current.queue.rules) {
		let hash: string;
		try {
			hash = observed.codeHash(rule.code.file, rule.code.symbol);
		} catch (error) {
			lines.push(`queue rule ${rule.id}: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		if (hash !== rule.sha256) {
			lines.push(
				`queue rule ${rule.id} (${rule.decision}): ${rule.code.symbol} in ${rule.code.file} changed. Read the rule's words against it, then record it.`,
			);
		}
	}
	const prompts = new Set(observed.prompts.map((prompt) => prompt.id));
	for (const role of current.topology) {
		for (const id of role.prompts) {
			if (!prompts.has(id)) lines.push(`agent ${role.id} names prompt ${id}, which relay.arch does not list.`);
		}
	}
	return lines;
}

/** `next` with the hash of its content, and its version moved on by one when that content is not `previous`'s. */
export function recordVersion(next: RelayArch, previous: RelayArch): RelayArch {
	const hash = archContentHash(next);
	const unchanged = previous.hash === UNRECORDED_HASH || previous.hash === hash;
	return { ...next, version: unchanged ? previous.version : previous.version + 1, hash };
}

/** relay.arch.json as the generator writes it: the file's own fields first, then the architecture in its order. */
export function renderArchJson(arch: RelayArch): string {
	const { $schema, $comment, version, hash, ...content } = arch;
	const ordered = {
		$schema: $schema ?? `./${RELAY_ARCH_SCHEMA_FILE}`,
		...($comment === undefined ? {} : { $comment }),
		version,
		hash,
		...content,
	};
	return `${JSON.stringify(ordered, null, "\t")}\n`;
}

export function renderSchema(): string {
	return `${JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", ...RelayArchSchema }, null, "\t")}\n`;
}

const MODULE_HEADER =
	"// Written by `npm run arch` (scripts/sync-relay-arch.ts) from relay.arch.json. Do not edit here: edit relay.arch.json (D-91).";

export function renderAgentModule(arch: RelayArch): string {
	return `${MODULE_HEADER}

import type { RelayArch } from "./schema.js";

export const RELAY_ARCH: RelayArch = ${JSON.stringify(arch, null, "\t")};
`;
}

/** The engine cannot depend on the agent (D-03), so it gets its own copy of the parts it reads. */
export function renderEngineModule(arch: RelayArch): string {
	const engine = {
		suitability: arch.routing.suitability,
		deciderShare: arch.routing.deciderShare,
		stuck: arch.queue.stuck,
	};
	return `${MODULE_HEADER}

import type { SuitabilityRow } from "./route.js";
import type { StuckThresholds } from "./stuck.js";

/** The parts of relay.arch the engine reads: the default suitability table, the Decider's share, and what counts as stuck. */
export const ENGINE_ARCH: {
	suitability: readonly SuitabilityRow[];
	deciderShare: number;
	stuck: StuckThresholds;
} = ${JSON.stringify(engine, null, "\t")};
`;
}

/** Every file made from `arch`, by its path from the harness's root. */
export function renderOutputs(arch: RelayArch): Record<string, string> {
	return {
		[ARCH_OUTPUTS.json]: renderArchJson(arch),
		[ARCH_OUTPUTS.schema]: renderSchema(),
		[ARCH_OUTPUTS.agentModule]: renderAgentModule(arch),
		[ARCH_OUTPUTS.engineModule]: renderEngineModule(arch),
	};
}

export interface ArchCheck {
	/** relay.arch as it is on disk. */
	arch?: RelayArch;
	/** Every reason the check fails; empty when relay.arch, the code and the files made from it agree. */
	problems: string[];
}

/** The checker: whether relay.arch is valid, recorded, matches the code, and the files made from it are current. */
export function checkArch(root: string, observed: Observed = observeArchitecture(root)): ArchCheck {
	const read = (file: string) => {
		try {
			return readFileSync(join(root, file), "utf8");
		} catch {
			return undefined;
		}
	};
	const text = read(ARCH_OUTPUTS.json);
	if (text === undefined) return { problems: [`There is no ${ARCH_OUTPUTS.json} at ${root}.`] };
	let arch: RelayArch;
	try {
		arch = parseArch(text);
	} catch (error) {
		return { problems: [error instanceof Error ? error.message : String(error)] };
	}
	const problems: string[] = [];
	if (!archHashHolds(arch)) {
		problems.push(`${ARCH_OUTPUTS.json} changed without a new version being recorded.`);
	}
	problems.push(...archDrift(arch, observed));
	for (const [file, wanted] of Object.entries(renderOutputs(arch))) {
		if (read(file) !== wanted) problems.push(`${file} is not what relay.arch.json makes.`);
	}
	return { arch, problems };
}

export interface ArchSync {
	arch: RelayArch;
	/** The files written, by their path from the harness's root. */
	written: string[];
	/** What the code said differently from the file before it was written. */
	drift: string[];
}

/** The generator: relay.arch.json as the code says it, its version recorded, and every file made from it. */
export function syncArch(root: string, observed: Observed = observeArchitecture(root)): ArchSync {
	const current = parseArch(readFileSync(join(root, ARCH_OUTPUTS.json), "utf8"));
	const drift = archDrift(current, observed);
	const arch = recordVersion(applyObserved(current, observed), current);
	const written: string[] = [];
	for (const [file, wanted] of Object.entries(renderOutputs(arch))) {
		let now: string | undefined;
		try {
			now = readFileSync(join(root, file), "utf8");
		} catch {
			now = undefined;
		}
		if (now === wanted) continue;
		writeFileSync(join(root, file), wanted);
		written.push(file);
	}
	return { arch, written, drift };
}

function diffEntries<T extends Record<string, unknown>>(
	lines: string[],
	what: string,
	written: readonly T[],
	observed: readonly T[],
	keyOf: (entry: T) => string,
	fields: readonly string[],
): void {
	const before = new Map(written.map((entry) => [keyOf(entry), entry]));
	const now = new Map(observed.map((entry) => [keyOf(entry), entry]));
	for (const key of before.keys()) {
		if (!now.has(key)) lines.push(`${what} ${key}: in relay.arch, but not in the code.`);
	}
	for (const [key, entry] of now) {
		const was = before.get(key);
		if (!was) {
			lines.push(`${what} ${key}: in the code (${String(entry.file ?? entry.dir)}), but not in relay.arch.`);
			continue;
		}
		const changed = fields.filter((field) => JSON.stringify(was[field]) !== JSON.stringify(entry[field]));
		if (changed.length > 0) {
			lines.push(
				`${what} ${key} changed in the code (${String(entry.file ?? entry.dir)}${entry.symbol ? ` ${String(entry.symbol)}` : ""}): ${changed.join(", ")}.`,
			);
		}
	}
	const order = (list: readonly T[]) => list.map(keyOf).join(",");
	if (
		before.size === now.size &&
		[...before.keys()].every((key) => now.has(key)) &&
		order(written) !== order(observed)
	) {
		lines.push(`The ${what}s are listed in another order than the code's.`);
	}
}

function getAt(value: unknown, path: readonly string[]): unknown {
	let at: unknown = value;
	for (const key of path) {
		if (at === null || typeof at !== "object") return undefined;
		at = (at as Record<string, unknown>)[key];
	}
	return at;
}

function setAt(value: object, path: readonly string[], item: unknown): void {
	let at = value as Record<string, unknown>;
	for (const key of path.slice(0, -1)) {
		if (at[key] === null || typeof at[key] !== "object") at[key] = {};
		at = at[key] as Record<string, unknown>;
	}
	const last = path.at(-1);
	if (last !== undefined) at[last] = item;
}
