/**
 * relay.arch (D-91): Relay's own composition as one versioned file, `relay.arch.json` at the harness's root.
 *
 * Relay ships the file compiled in (`relay-arch.generated.ts`, written by `npm run arch` like the release ceilings,
 * D-80), so an installed Relay knows what it is without the repository. The code reads its "set here" values from it:
 * the tiers' models, the suitability table and the Decider's share, how long a refused model is set aside, the request
 * check's limits, what counts as stuck, how deep sub-agents nest and the tier a child runs on, and the self model's own
 * rules. Everything else in it is read from the code by the generator, and the checker fails when the two differ.
 */

import { createHash } from "node:crypto";
import { Value } from "typebox/value";
import { RELAY_ARCH } from "./relay-arch.generated.js";
import { type RelayArch, RelayArchSchema } from "./schema.js";

/** The file's name at the harness's root. */
export const RELAY_ARCH_FILE = "relay.arch.json";
export const RELAY_ARCH_SCHEMA_FILE = "relay.arch.schema.json";

/** The architecture this Relay was built with. */
export function relayArch(): RelayArch {
	return RELAY_ARCH;
}

/** Keys that are about the file rather than the architecture, and so are not hashed. */
const UNHASHED = new Set(["$schema", "$comment", "version", "hash"]);

/** JSON with every object's keys sorted, so equal architectures hash equally however the file orders them. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, item]) => item !== undefined)
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
		return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

/** SHA-256 of the architecture itself: everything but `$schema`, `$comment`, `version` and `hash`. */
export function archContentHash(arch: Omit<RelayArch, "version" | "hash"> | RelayArch): string {
	const content = Object.fromEntries(Object.entries(arch).filter(([key]) => !UNHASHED.has(key)));
	return createHash("sha256").update(canonicalJson(content)).digest("hex");
}

/** The first 12 hex digits of a hash, as a route's policy version is shown (D-46). */
export function shortHash(hash: string): string {
	return hash.slice(0, 12);
}

/** Why a value is not a relay.arch, one line per problem; empty when it is one. */
export function archProblems(value: unknown): string[] {
	if (Value.Check(RelayArchSchema, value)) return [];
	return Value.Errors(RelayArchSchema, value)
		.slice(0, 20)
		.map((error) => `${error.instancePath || "(the file)"}: ${error.message}`);
}

/** A relay.arch from its JSON text. Throws, naming every problem, when it is not one. */
export function parseArch(text: string, where = RELAY_ARCH_FILE): RelayArch {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new Error(`${where} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	const problems = archProblems(value);
	if (problems.length > 0) {
		throw new Error(`${where} is not a relay.arch:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
	}
	return value as RelayArch;
}

/** Whether the file's hash is its content's: false when it was changed without the generator recording a version. */
export function archHashHolds(arch: RelayArch): boolean {
	return arch.hash === archContentHash(arch);
}
