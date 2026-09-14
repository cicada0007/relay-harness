import { minimatch } from "minimatch";
import type { BlueprintScope } from "./blueprint.js";

/** A changed file the blueprint's scope does not permit. */
export interface ScopeViolation {
	path: string;
	reason: "denied" | "not_allowed";
	/** The deny pattern it matched, for a denied path. */
	pattern?: string;
}

const GLOB_OPTIONS = { dot: true } as const;

/**
 * Checks every changed path against the scope (D-10): it must match an allow pattern and no deny pattern. Deny wins,
 * so `**` with `**\/.env` denied still keeps every `.env` out.
 */
export function checkScope(paths: readonly string[], scope: BlueprintScope): ScopeViolation[] {
	const violations: ScopeViolation[] = [];
	for (const path of paths) {
		const denied = scope.deny.find((pattern) => minimatch(path, pattern, GLOB_OPTIONS));
		if (denied !== undefined) {
			violations.push({ path, reason: "denied", pattern: denied });
			continue;
		}
		if (!scope.allow.some((pattern) => minimatch(path, pattern, GLOB_OPTIONS))) {
			violations.push({ path, reason: "not_allowed" });
		}
	}
	return violations;
}

/** The first line says what failed and where; one line per path follows. */
export function describeScopeViolations(violations: readonly ScopeViolation[], where: string): string {
	const count = violations.length;
	const lines = violations.map((violation) =>
		violation.reason === "denied"
			? `- ${violation.path} (matches the deny pattern \`${violation.pattern}\`)`
			: `- ${violation.path} (matches no allow pattern)`,
	);
	return [
		`The change touches ${count} ${count === 1 ? "file" : "files"} outside the task's scope in ${where}.`,
		"",
		...lines,
		"",
		"The scope is set in .relay/blueprint.yaml.",
	].join("\n");
}
