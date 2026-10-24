/**
 * THE HARNESSES' NAMES (D-98, D-101; amended 25 Oct 2026, round 3).
 *
 * Relay knows three harnesses by name: its own, the person's Claude Code and the person's Codex. Since round 3 a
 * person may also declare any command-line harness of their own (`arms/declared.ts`), which the meta-harness names
 * `cli:<name>`: the prefix keeps a declared harness apart from Relay's own names, today's and any later one, so a
 * person's `codex` declaration never takes the place of Relay's Codex.
 *
 * What a person reads for each: "Relay", "Claude Code", "Codex", and for a declared harness the label its declaration
 * gives, else its name. Declared labels are remembered here once the declarations are read, for the words of the
 * router's plan, the report's table and the proof.
 */

import type { BuiltInHarnessId, DeclaredHarnessId, HarnessId } from "./types.js";

/** Relay's own names, in the order the router lists them. */
export const BUILT_IN_HARNESSES = ["relay", "claude-code", "codex"] as const satisfies readonly BuiltInHarnessId[];

const BUILT_IN_NAMES: Readonly<Record<BuiltInHarnessId, string>> = {
	relay: "Relay",
	"claude-code": "Claude Code",
	codex: "Codex",
};

/** What a declared harness's id starts with. */
export const DECLARED_PREFIX = "cli:";

/** A declared harness's name: a lowercase letter, then lowercase letters, digits and dashes, 40 at most. */
export const DECLARED_NAME = /^[a-z][a-z0-9-]{0,39}$/u;

export function isBuiltInHarness(value: unknown): value is BuiltInHarnessId {
	return typeof value === "string" && (BUILT_IN_HARNESSES as readonly string[]).includes(value);
}

export function isDeclaredHarnessId(value: unknown): value is DeclaredHarnessId {
	return (
		typeof value === "string" &&
		value.startsWith(DECLARED_PREFIX) &&
		DECLARED_NAME.test(value.slice(DECLARED_PREFIX.length))
	);
}

/** Whether a value names a harness: one of Relay's, or a declared one's id. */
export function isHarnessId(value: unknown): value is HarnessId {
	return isBuiltInHarness(value) || isDeclaredHarnessId(value);
}

/** `aider` is `cli:aider`. */
export function declaredHarnessId(name: string): DeclaredHarnessId {
	return `${DECLARED_PREFIX}${name}`;
}

/** `cli:aider` is `aider`; Relay's names are themselves. What a person types after `relay router allow`. */
export function harnessCommandName(id: HarnessId): string {
	return isDeclaredHarnessId(id) ? id.slice(DECLARED_PREFIX.length) : id;
}

/**
 * The harness a person named on the command line: one of Relay's, a declared one's name (`aider`) or its id
 * (`cli:aider`). Undefined when it names neither form.
 */
export function harnessFromWord(word: string): HarnessId | undefined {
	if (isHarnessId(word)) return word;
	return DECLARED_NAME.test(word) ? declaredHarnessId(word) : undefined;
}

const declaredLabels = new Map<DeclaredHarnessId, string>();

/** Remembers how a declared harness is named to a person, once its declaration is read. */
export function rememberHarnessLabel(id: DeclaredHarnessId, label: string): void {
	declaredLabels.set(id, label);
}

/** "Relay", "Claude Code", "Codex", or a declared harness's label (else its name). */
export function harnessLabel(id: HarnessId): string {
	if (isBuiltInHarness(id)) return BUILT_IN_NAMES[id];
	return declaredLabels.get(id) ?? harnessCommandName(id);
}

/** Relay's harnesses first, in their order, then declared ones by name: the order sets of arms are written in. */
export function compareHarnesses(left: HarnessId, right: HarnessId): number {
	const rank = (id: HarnessId) => {
		const index = (BUILT_IN_HARNESSES as readonly string[]).indexOf(id);
		return index >= 0 ? index : BUILT_IN_HARNESSES.length;
	};
	return rank(left) - rank(right) || (left < right ? -1 : left > right ? 1 : 0);
}
