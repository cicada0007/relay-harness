import { describe, expect, it } from "vitest";
import { DEFAULT_SCOPE_ALLOW, DEFAULT_SCOPE_DENY } from "../src/blueprint.js";
import { checkScope, describeScopeViolations } from "../src/scope.js";

const DEFAULTS = { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] };

describe("checkScope", () => {
	it("lets ordinary files through the default scope", () => {
		expect(
			checkScope(["src/a.ts", ".github/workflows/ci.yml", "README.md", ".relay/reports/x.md"], DEFAULTS),
		).toEqual([]);
	});

	it("keeps secrets and the blueprint out of the default scope, naming the pattern each one matched", () => {
		const violations = checkScope(
			[".env", "config/.env.local", "certs/server.pem", "keys/id.key", ".relay/blueprint.yaml"],
			DEFAULTS,
		);

		expect(violations.map((violation) => [violation.path, violation.reason, violation.pattern])).toEqual([
			[".env", "denied", "**/.env"],
			["config/.env.local", "denied", "**/.env.*"],
			["certs/server.pem", "denied", "**/*.pem"],
			["keys/id.key", "denied", "**/*.key"],
			[".relay/blueprint.yaml", "denied", ".relay/blueprint.yaml"],
		]);
	});

	it("refuses a path no allow pattern matches, and lets deny win over allow", () => {
		const scope = { allow: ["src/**", "test/**"], deny: ["src/generated/**"] };

		expect(checkScope(["src/a.ts", "test/a.test.ts", "package.json", "src/generated/x.ts"], scope)).toEqual([
			{ path: "package.json", reason: "not_allowed" },
			{ path: "src/generated/x.ts", reason: "denied", pattern: "src/generated/**" },
		]);
	});
});

describe("describeScopeViolations", () => {
	it("says how many files, where, and why each one", () => {
		const text = describeScopeViolations(
			[
				{ path: ".env", reason: "denied", pattern: "**/.env" },
				{ path: "package.json", reason: "not_allowed" },
			],
			"commit 0123456789ab",
		);

		expect(text.split("\n")[0]).toBe("The change touches 2 files outside the task's scope in commit 0123456789ab.");
		expect(text).toContain("- .env (matches the deny pattern `**/.env`)");
		expect(text).toContain("- package.json (matches no allow pattern)");
		expect(text).toContain("The scope is set in .relay/blueprint.yaml.");
	});
});
