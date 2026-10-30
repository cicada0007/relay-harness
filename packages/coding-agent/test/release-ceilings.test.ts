/**
 * Relay's highest limits (D-80): shipped in the release, the top layer of the policy, and as shipped a change to
 * nothing.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compareManifestShape, MANIFEST_ADDITIONS, manifestShape } from "../../../scripts/lib/local-release.mjs";
import { ceilingsModule, manifestCeilings, validateCeilings } from "../../../scripts/lib/release-trust.mjs";
import { checkTaskBudgets, clampBudgets, effectivePolicy } from "../src/core/queue/policy.js";
import {
	clampSubagentDepth,
	type ReleaseCeilings,
	releaseCeilings,
	releaseTaskTimeoutMs,
} from "../src/core/queue/release-ceilings.js";
import { DEFAULT_QUEUE_LIMITS } from "../src/core/queue/task-runner.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const shipped = (): ReleaseCeilings => ({
	maxUsdPerTask: null,
	maxMinutesPerTask: 720,
	maxSubagentDepth: null,
	egress: null,
});
const withCeilings = (overrides: Partial<ReleaseCeilings>): ReleaseCeilings => ({ ...shipped(), ...overrides });

describe("as shipped", () => {
	it("changes nothing: no spend or depth ceiling, and the 12 hours an attempt always had", () => {
		expect(releaseCeilings()).toEqual(shipped());
		expect(releaseTaskTimeoutMs()).toBe(12 * 60 * 60 * 1000);
		expect(DEFAULT_QUEUE_LIMITS.timeoutMs).toBe(12 * 60 * 60 * 1000);
		expect(clampSubagentDepth(5)).toBe(5);
	});

	it("is the file the release is built from, and the manifest carries the same values", () => {
		const file = validateCeilings(JSON.parse(readFileSync(join(repoRoot, "scripts/release-ceilings.json"), "utf-8")));
		expect(ceilingsModule(file)).toBe(
			readFileSync(join(repoRoot, "packages/coding-agent/src/core/queue/release-ceilings.generated.ts"), "utf-8"),
		);
		expect(manifestCeilings(file)).toEqual(releaseCeilings());
		const packer = readFileSync(join(repoRoot, "scripts/pack-relay-release.mjs"), "utf-8");
		expect(packer).toContain('validateCeilings(readJson(join(root, "scripts", "release-ceilings.json")))');
		expect(packer).toMatch(/sha256: tarball\.sha256,\n\t\t\}\)\),\n\t\tceilings,\n/u);
	});

	it("refuses ceilings that cannot be enforced", () => {
		const base = { ...shipped() };
		expect(() => validateCeilings({ ...base, maxMinutesPerTask: null })).toThrow(
			/maxMinutesPerTask must be a positive/u,
		);
		expect(() => validateCeilings({ ...base, maxUsdPerTask: 0 })).toThrow(/maxUsdPerTask/u);
		expect(() => validateCeilings({ ...base, maxSubagentDepth: 1.5 })).toThrow(/whole number/u);
		expect(() => validateCeilings({ ...base, egress: { allow: [] } })).toThrow(/reserved for phase 3/u);
		expect(() => validateCeilings({ ...base, maxTokens: 5 })).toThrow(/not a ceiling/u);
		expect(validateCeilings({ ...base, maxUsdPerTask: 12.5, maxSubagentDepth: 1 })).toMatchObject({
			maxUsdPerTask: 12.5,
		});
	});
});

describe("the release layer", () => {
	it("sits above the team, the organization and the repository: the lowest wins, ties go to the release", () => {
		const release = withCeilings({ maxUsdPerTask: 20 });
		expect(effectivePolicy({ version: 1, maxUsdPerTask: 50 }, undefined, undefined, release).maxUsdPerTask).toEqual({
			value: 20,
			from: "release",
		});
		expect(effectivePolicy({ version: 1, maxUsdPerTask: 10 }, undefined, undefined, release).maxUsdPerTask).toEqual({
			value: 10,
			from: "org",
		});
		expect(
			effectivePolicy({ version: 1 }, { maxUsdPerTask: 4 }, { maxUsdPerTask: 5 }, release).maxUsdPerTask,
		).toEqual({ value: 4, from: "repo" });
		expect(effectivePolicy({ version: 1 }, undefined, { maxUsdPerTask: 20 }, release).maxUsdPerTask).toEqual({
			value: 20,
			from: "release",
		});
		expect(effectivePolicy({ version: 1 }, undefined, { maxUsdPerTask: 90 }, release).maxUsdPerTask).toEqual({
			value: 20,
			from: "release",
		});
	});

	it("leaves every other ceiling where it was when it sets none", () => {
		const org = { version: 1 as const, maxUsdPerTask: 3, maxTurnsPerTask: 40 };
		const before = effectivePolicy(org, undefined, undefined, shipped());
		expect(before.maxUsdPerTask).toEqual({ value: 3, from: "org" });
		expect(before.maxTurnsPerTask).toEqual({ value: 40, from: "org" });
		expect(before.maxSubagentDepth).toBeUndefined();
		expect(before.maxMinutesPerTask).toEqual({ value: 720, from: "release" });
	});

	it("holds a task's budgets to it, and says it cannot be raised here", () => {
		const policy = effectivePolicy({ version: 1 }, undefined, undefined, withCeilings({ maxUsdPerTask: 20 }));
		expect(clampBudgets(policy, { turns: 50 })).toEqual({ turns: 50, usd: 20 });
		expect(clampBudgets(policy, { turns: 50, usd: 35 })).toEqual({ turns: 50, usd: 20 });
		expect(() => checkTaskBudgets(policy, { usd: 30 })).toThrow(
			"The spend budget of $30.00 is above the Relay release's limit of $20.00 per task. Give $20.00 or less: it is the highest this version of Relay allows, and no setting on this machine or the team's raises it.",
		);
		const orgSet = effectivePolicy({ version: 1, maxUsdPerTask: 2 }, undefined, undefined, shipped());
		expect(() => checkTaskBudgets(orgSet, { usd: 3 })).toThrow(
			/or raise the limit with `relay policy --usd <amount>`/u,
		);
	});

	it("sets the time per attempt and the sub-agent depth, which no layer below has", () => {
		const policy = effectivePolicy(
			{ version: 1 },
			undefined,
			undefined,
			withCeilings({ maxMinutesPerTask: 90, maxSubagentDepth: 1 }),
		);
		expect(policy.maxMinutesPerTask).toEqual({ value: 90, from: "release" });
		expect(policy.maxSubagentDepth).toEqual({ value: 1, from: "release" });
		expect(releaseTaskTimeoutMs(withCeilings({ maxMinutesPerTask: 90 }))).toBe(90 * 60_000);
		expect(clampSubagentDepth(2, withCeilings({ maxSubagentDepth: 1 }))).toBe(1);
		expect(clampSubagentDepth(0, withCeilings({ maxSubagentDepth: 1 }))).toBe(0);
	});

	it("is what the queue's attempts are timed by", () => {
		const runner = readFileSync(join(repoRoot, "packages/coding-agent/src/core/queue/task-runner.ts"), "utf-8");
		expect(runner).toContain("timeoutMs: releaseTaskTimeoutMs(),");
		expect(runner).not.toContain("12 * 60 * 60 * 1000");
		expect(runner).toContain("Math.max(MIN_RESUMED_TIMEOUT_MS, state.timeoutMs - usedMs)");
		const command = readFileSync(join(repoRoot, "packages/coding-agent/src/cli/queue-command.ts"), "utf-8");
		expect(command).toContain("...(policy.maxMinutesPerTask ? { minutes: policy.maxMinutesPerTask.value } : {}),");
	});
});

describe("the manifest's new field", () => {
	const manifest = (v: string, extra: Record<string, unknown> = {}) => ({
		version: `v${v}`,
		package: "relay-worker",
		tarball: `releases/v${v}/relay-worker-${v}.tgz`,
		tarballs: [{ package: "relay-worker", file: `relay-worker-${v}.tgz`, sha256: "x" }],
		...extra,
	});

	it("is not a difference the first time a release carries it, and its loss always is", () => {
		const withCeilingsField = manifest("0.6.131", { ceilings: shipped() });
		// "binaries" is the native builds' list (I2), allowed the same way.
		expect(MANIFEST_ADDITIONS).toEqual(["ceilings", "binaries"]);
		expect(
			compareManifestShape("latest.json", manifest("0.6.130"), withCeilingsField, { mayAdd: MANIFEST_ADDITIONS }),
		).toBe(undefined);
		expect(compareManifestShape("latest.json", manifest("0.6.130"), withCeilingsField)).toMatch(/live shape/u);
		expect(
			compareManifestShape("latest.json", withCeilingsField, manifest("0.6.132"), { mayAdd: MANIFEST_ADDITIONS }),
		).toMatch(/live shape/u);
		expect(
			compareManifestShape("latest.json", manifest("0.6.130"), manifest("0.6.131", { other: 1 }), {
				mayAdd: MANIFEST_ADDITIONS,
			}),
		).toMatch(/live shape/u);
		expect(manifestShape(withCeilingsField).keys).toContain("ceilings");
	});
});
