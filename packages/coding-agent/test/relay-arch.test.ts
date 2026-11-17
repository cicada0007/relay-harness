/**
 * relay.arch (D-91): one versioned file that says how Relay is put together. These tests hold it to the code: it
 * matches what the code says, the code reads its "set here" values from it, the checker catches every kind of drift,
 * and the generator records a new version only when the architecture changed.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_DECIDER_SHARE, DEFAULT_STUCK_THRESHOLDS, DEFAULT_SUITABILITY } from "@relay/supervisor";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readArch, runArchCommand } from "../src/cli/arch-command.js";
import { ARCH_COMMAND_SPECS, COMMAND_SPECS } from "../src/cli/command-registry.js";
import {
	archContentHash,
	archHashHolds,
	archProblems,
	canonicalJson,
	parseArch,
	relayArch,
} from "../src/core/arch/arch.js";
import {
	declarationSource,
	harnessRoot,
	type Observed,
	observeArchitecture,
	templateLiteral,
	typeLiterals,
} from "../src/core/arch/observe.js";
import { RELAY_ARCH } from "../src/core/arch/relay-arch.generated.js";
import type { RelayArch } from "../src/core/arch/schema.js";
import {
	ARCH_OUTPUTS,
	applyObserved,
	archDrift,
	checkArch,
	recordVersion,
	renderArchJson,
	syncArch,
	UNRECORDED_HASH,
} from "../src/core/arch/sync.js";
import { describeArch, diffArch } from "../src/core/arch/words.js";
import { DEFAULT_REFUSAL_HOLD_MS, TEAM_CANDIDATES } from "../src/core/model-team.js";
import { MAX_REQUEST_CHECKS, MAX_UNMET, REQUEST_CHECK_DIFF_CHARS } from "../src/core/queue/request-check.js";

const root = harnessRoot();
let observed: Observed;

beforeAll(() => {
	observed = observeArchitecture(root);
});

/** relay.arch as it is committed, a fresh copy each time. */
function committed(): RelayArch {
	return parseArch(readFileSync(join(root, ARCH_OUTPUTS.json), "utf8"));
}

/** `observed` with one change, as if the code had changed. */
function withCode(change: (copy: Observed) => void): Observed {
	const copy: Observed = {
		values: observed.values.map((value) => ({
			...value,
			path: [...value.path],
			value: structuredClone(value.value),
		})),
		prompts: observed.prompts.map((prompt) => ({ ...prompt })),
		skills: observed.skills.map((skill) => ({ ...skill })),
		codeHash: observed.codeHash,
	};
	change(copy);
	return copy;
}

describe("relay.arch matches the code (D-91)", () => {
	it("is valid, recorded, matches the code, and every file made from it is current", () => {
		const { arch, problems } = checkArch(root, observed);
		expect(problems).toEqual([]);
		expect(arch?.version).toBeGreaterThanOrEqual(1);
		expect(archHashHolds(committed())).toBe(true);
	});

	it("is what Relay was built with", () => {
		expect(relayArch()).toEqual(committed());
	});

	it("has the code read its set-here values from it", () => {
		expect(TEAM_CANDIDATES).toBe(RELAY_ARCH.routing.tiers);
		expect(DEFAULT_REFUSAL_HOLD_MS).toBe(RELAY_ARCH.routing.refusalHoldHours * 60 * 60 * 1000);
		expect(DEFAULT_SUITABILITY).toEqual(RELAY_ARCH.routing.suitability);
		expect(DEFAULT_DECIDER_SHARE).toBe(RELAY_ARCH.routing.deciderShare);
		expect(DEFAULT_STUCK_THRESHOLDS).toEqual(RELAY_ARCH.queue.stuck);
		expect({ MAX_REQUEST_CHECKS, MAX_UNMET, REQUEST_CHECK_DIFF_CHARS }).toEqual({
			MAX_REQUEST_CHECKS: RELAY_ARCH.queue.requestCheck.maxChecks,
			MAX_UNMET: RELAY_ARCH.queue.requestCheck.maxUnmet,
			REQUEST_CHECK_DIFF_CHARS: RELAY_ARCH.queue.requestCheck.diffChars,
		});
		// The session's own defaults live in a class too large to construct here: the source names relay.arch.
		const session = readFileSync(join(root, "packages/coding-agent/src/core/agent-session.ts"), "utf8");
		expect(session).toContain('maxDepth: RELAY_ARCH.subAgents.maxDepth, source: "default"');
		expect(session).toContain("const role = tier ?? RELAY_ARCH.subAgents.childTier;");
	});

	it("lists every system prompt the code exports", () => {
		const listed = new Set(RELAY_ARCH.prompts.map((prompt) => `${prompt.file} ${prompt.symbol}`));
		const missing: string[] = [];
		const walk = (dir: string) => {
			for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
				const path = `${dir}/${entry.name}`;
				if (entry.isDirectory()) walk(path);
				else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".generated.ts")) {
					const text = readFileSync(join(root, path), "utf8");
					for (const match of text.matchAll(/^export const ([A-Z_]+_SYSTEM_PROMPT)\b/gmu)) {
						if (!listed.has(`${path} ${match[1]}`)) missing.push(`${path} ${match[1]}`);
					}
				}
			}
		};
		walk("packages/coding-agent/src");
		expect(missing).toEqual([]);
	});

	it("names a place in the code for every prompt and rule, and a prompt for every agent", () => {
		for (const prompt of RELAY_ARCH.prompts) {
			expect(readFileSync(join(root, prompt.file), "utf8"), prompt.id).toContain(prompt.symbol);
		}
		for (const rule of RELAY_ARCH.queue.rules) {
			expect(() =>
				declarationSource(readFileSync(join(root, rule.code.file), "utf8"), rule.code.symbol),
			).not.toThrow();
		}
		const ids = new Set(RELAY_ARCH.prompts.map((prompt) => prompt.id));
		for (const role of RELAY_ARCH.topology) {
			for (const id of role.prompts) expect(ids.has(id), `${role.id} names ${id}`).toBe(true);
		}
	});

	it("hashes the same architecture the same way whatever order its keys are in", () => {
		const arch = committed();
		const reordered = Object.fromEntries(Object.entries(arch).reverse()) as RelayArch;
		expect(archContentHash(reordered)).toBe(archContentHash(arch));
		expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
		// The file's own fields are not the architecture.
		expect(archContentHash({ ...arch, version: 99, $comment: "other words" })).toBe(arch.hash);
	});
});

describe("the checker catches drift (D-91)", () => {
	it("names a prompt whose text changed in the code", () => {
		const drift = archDrift(
			committed(),
			withCode((code) => {
				const plan = code.prompts.find((prompt) => prompt.id === "queue.plan");
				if (!plan) throw new Error("no queue.plan prompt");
				plan.sha256 = "f".repeat(64);
				plan.chars += 12;
			}),
		);
		expect(drift).toEqual([
			"prompt queue.plan changed in the code (packages/coding-agent/src/core/queue/decider.ts PLAN_SYSTEM_PROMPT): chars, sha256.",
		]);
	});

	it("names a value the code holds differently, and where", () => {
		const drift = archDrift(
			committed(),
			withCode((code) => {
				const attempts = code.values.find((value) => value.path.join(".") === "queue.maxAttempts");
				if (!attempts) throw new Error("no queue.maxAttempts");
				attempts.value = 3;
			}),
		);
		expect(drift).toEqual([
			"queue.maxAttempts: relay.arch has 2, the code has 3 (packages/supervisor/src/store.ts MAX_ATTEMPTS).",
		]);
	});

	it("names a prompt, a skill or a rule the code added, dropped or changed", () => {
		const drift = archDrift(
			committed(),
			withCode((code) => {
				code.prompts.push({ ...code.prompts[0]!, id: "queue.new", symbol: "NEW_SYSTEM_PROMPT" });
				code.skills = code.skills.filter((skill) => skill.name !== "websearch");
				code.skills[0] = { ...code.skills[0]!, sha256: "e".repeat(64) };
				code.codeHash = (file, symbol) =>
					symbol === "retryText" ? "d".repeat(64) : observed.codeHash(file, symbol);
			}),
		);
		expect(drift).toContain(
			"prompt queue.new: in the code (packages/coding-agent/src/core/prompts/rlm.ts), but not in relay.arch.",
		);
		expect(drift).toContain("skill websearch: in relay.arch, but not in the code.");
		expect(drift).toContain(
			`skill ${observed.skills[0]?.name} changed in the code (${observed.skills[0]?.dir}): sha256.`,
		);
		expect(drift).toContain(
			"queue rule retry-once (D-11): retryText in packages/coding-agent/src/core/queue/task-runner.ts changed. Read the rule's words against it, then record it.",
		);
	});

	it("names an agent that is given a prompt relay.arch does not list", () => {
		const arch = committed();
		arch.topology[0]?.prompts.push("session.gone");
		expect(archDrift(arch, observed)).toEqual([
			"agent session names prompt session.gone, which relay.arch does not list.",
		]);
	});

	describe("on disk", () => {
		let scratch: string;

		beforeEach(() => {
			scratch = realpathSync(mkdtempSync(join(tmpdir(), "relay-arch-")));
			for (const file of Object.values(ARCH_OUTPUTS)) {
				mkdirSync(dirname(join(scratch, file)), { recursive: true });
				writeFileSync(join(scratch, file), readFileSync(join(root, file)));
			}
		});

		afterEach(() => {
			rmSync(scratch, { recursive: true, force: true });
		});

		const edit = (change: (arch: RelayArch) => void) => {
			const arch = committed();
			change(arch);
			writeFileSync(join(scratch, ARCH_OUTPUTS.json), renderArchJson(arch));
		};

		it("passes a copy of the committed files", () => {
			expect(checkArch(scratch, observed).problems).toEqual([]);
		});

		it("fails a hand edit that recorded no version, and a module that was not made from the file", () => {
			edit((arch) => {
				arch.routing.deciderShare = 0.2;
			});
			expect(checkArch(scratch, observed).problems).toEqual([
				"relay.arch.json changed without a new version being recorded.",
				`${ARCH_OUTPUTS.agentModule} is not what relay.arch.json makes.`,
				`${ARCH_OUTPUTS.engineModule} is not what relay.arch.json makes.`,
			]);
		});

		it("fails a file that is not a relay.arch, saying why", () => {
			edit((arch) => {
				(arch.routing.suitability[0] as { tier: string }).tier = "medium";
			});
			const [problem] = checkArch(scratch, observed).problems;
			expect(problem).toMatch(/^relay\.arch\.json is not a relay\.arch:\n {2}\/routing\/suitability\/0\/tier: /u);
		});

		it("records a set-here change as a new version, writes the files made from it, and then passes", () => {
			edit((arch) => {
				arch.routing.tiers.fast = ["anthropic/claude-haiku-4-5"];
			});
			const { arch, written } = syncArch(scratch, observed);
			expect(arch.version).toBe(committed().version + 1);
			expect(arch.hash).toBe(archContentHash(arch));
			expect(written.sort()).toEqual([ARCH_OUTPUTS.agentModule, ARCH_OUTPUTS.json].sort());
			expect(readFileSync(join(scratch, ARCH_OUTPUTS.agentModule), "utf8")).toContain(
				'"fast": [\n\t\t\t\t"anthropic/claude-haiku-4-5"\n\t\t\t]',
			);
			expect(checkArch(scratch, observed).problems).toEqual([]);
			// Nothing changed since: the next run writes nothing and keeps the version.
			expect(syncArch(scratch, observed)).toMatchObject({ written: [], arch: { version: arch.version } });
		});

		it("writes what the code says over a hand edit of a value read from the code, and says it did", () => {
			edit((arch) => {
				arch.queue.maxAttempts = 5;
			});
			const { arch, drift } = syncArch(scratch, observed);
			expect(drift).toEqual([
				"queue.maxAttempts: relay.arch has 5, the code has 2 (packages/supervisor/src/store.ts MAX_ATTEMPTS).",
			]);
			expect(arch.queue.maxAttempts).toBe(2);
			expect(arch.version).toBe(committed().version);
		});
	});
});

describe("the generator (D-91)", () => {
	it("keeps the version when nothing changed, and moves it on by one when something did", () => {
		const arch = committed();
		expect(recordVersion(arch, arch)).toEqual(arch);
		const changed = recordVersion({ ...arch, queue: { ...arch.queue, maxRecoveries: 3 } }, arch);
		expect(changed.version).toBe(arch.version + 1);
		expect(changed.hash).not.toBe(arch.hash);
		// A file whose version was never recorded keeps the version it was written with.
		expect(recordVersion(arch, { ...arch, hash: UNRECORDED_HASH })).toMatchObject({ version: arch.version });
	});

	it("is what the code says when applied to the committed file", () => {
		expect(applyObserved(committed(), observed)).toEqual(committed());
	});
});

describe("reading the code (D-91)", () => {
	it("reads an unexported template literal as Relay sends it, and refuses one it cannot", () => {
		// B holds an interpolation, written in pieces so this file has none of its own.
		const source = `const A = \`one \\\`two\\\` three\\\\\`;\nconst B = \`${"$"}{x}\`;\n`;
		expect(templateLiteral(source, "A")).toBe("one `two` three\\");
		expect(() => templateLiteral(source, "B")).toThrow("which relay.arch cannot read from the source");
		expect(() => templateLiteral(source, "C")).toThrow("has no");
	});

	it("reads a top-level declaration to the line that closes it", () => {
		const source = [
			"export const ONE = 1;",
			"",
			"function two(): number {",
			"\treturn 2;",
			"}",
			"",
			'export type Three = "a" | "b";',
		].join("\n");
		expect(declarationSource(source, "ONE")).toBe("export const ONE = 1;");
		expect(declarationSource(source, "two")).toBe("function two(): number {\n\treturn 2;\n}");
		expect(typeLiterals(source, "Three")).toEqual(["a", "b"]);
		expect(() => declarationSource(source, "four")).toThrow("declares no four");
	});
});

describe("relay.arch in plain words (D-91)", () => {
	it("says what each part of the architecture is", () => {
		const lines = describeArch(RELAY_ARCH, "relay.arch.json, compiled into Relay 0.0.0");
		expect(lines[0]).toBe(`Relay's architecture, version ${RELAY_ARCH.version} (${RELAY_ARCH.hash.slice(0, 12)})`);
		expect(lines).toContain(
			"  The Decider plans and decides: Fable 5.1, then Fable 5, Opus 5.5, GPT-6 Astra, Opus 5, GPT-5.5, Kimi K3.1, GLM-5.",
		);
		expect(lines).toContain("    4. small-low-risk: size S or M, low risk, one language, with tests goes to fast");
		expect(lines).toContain("  The Decider may spend 15% of a run's spend cap.");
		expect(lines).toContain("  At most 2 attempts a task; a run that dies mid-attempt is picked up at most 2 times.");
		expect(lines).toContain("  The gates, in order: test, lint, build.");
		expect(lines.some((line) => line.startsWith("  queue.plan: The Decider's instructions for planning"))).toBe(true);
		expect(lines).toContain(`Prompts (${RELAY_ARCH.prompts.length})`);
	});

	it("says what changed between two architectures, entry by entry", () => {
		const before = committed();
		const after = structuredClone(before);
		after.version += 1;
		after.hash = "a".repeat(64);
		after.routing.tiers.strong = ["anthropic/claude-opus-5-5"];
		after.routing.suitability = [...after.routing.suitability].reverse();
		const plan = after.prompts.find((prompt) => prompt.id === "queue.plan");
		if (!plan) throw new Error("no queue.plan prompt");
		plan.sha256 = "b".repeat(64);
		plan.chars = 2000;
		after.queue.rules = after.queue.rules.filter((rule) => rule.id !== "plan-chain");
		after.selfModel.minSamples = 10;
		const was = before.prompts.find((prompt) => prompt.id === "queue.plan");
		expect(diffArch(before, after)).toEqual([
			`Version ${before.version} (${before.hash.slice(0, 12)}) to version ${after.version} (aaaaaaaaaaaa).`,
			`Prompt queue.plan changed (${was?.sha256.slice(0, 12)} to bbbbbbbbbbbb, ${was?.chars.toLocaleString("en-US")} to 2,000 characters).`,
			`The strong tier's models: ${before.routing.tiers.strong.join(", ")} before, anthropic/claude-opus-5-5 now.`,
			`Suitability rows reordered: ${before.routing.suitability.map((row) => row.id).join(", ")} before, ${after.routing.suitability.map((row) => row.id).join(", ")} now.`,
			"Queue rule plan-chain removed: Planned tasks that change the same file are put on one line, each building on the one before, so their branches merge cleanly.",
			"Finished tasks before Relay says how well it does a kind: 5 before, 10 now.",
		]);
		expect(diffArch(before, before)).toEqual([]);
	});

	it("refuses a file that is not a relay.arch, naming the problems", () => {
		expect(archProblems({ ...committed(), surprise: true })).not.toEqual([]);
		expect(() => parseArch("{", "a.json")).toThrow("a.json is not JSON");
	});
});

describe("relay arch (D-91)", () => {
	let scratch: string;

	beforeEach(() => {
		scratch = realpathSync(mkdtempSync(join(tmpdir(), "relay-arch-cmd-")));
	});

	afterEach(() => {
		rmSync(scratch, { recursive: true, force: true });
	});

	it("is not a command while the self model is off", () => {
		expect(process.env.RELAY_SELF_MODEL).toBeUndefined();
		expect(COMMAND_SPECS.some((spec) => spec.path[0] === "arch")).toBe(false);
		expect(ARCH_COMMAND_SPECS.map((spec) => spec.path.join(" "))).toEqual(["arch", "arch diff"]);
	});

	it("prints the architecture this Relay was built with, or its file", async () => {
		const lines: string[] = [];
		expect(await runArchCommand([], { print: (line) => lines.push(line) })).toBe(0);
		expect(lines[0]).toMatch(/^Relay's architecture, version \d+ \([0-9a-f]{12}\)$/u);
		expect(lines[1]).toMatch(/^From relay\.arch\.json, compiled into Relay /u);
		const json: string[] = [];
		await runArchCommand(["--json"], { print: (line) => json.push(line) });
		expect(JSON.parse(json.join("\n"))).toEqual(RELAY_ARCH);
	});

	it("says what changed between two relay.arch files, or between a file and this Relay's own", async () => {
		const after = structuredClone(RELAY_ARCH);
		after.queue.requestCheck.maxChecks = 3;
		writeFileSync(join(scratch, "after.json"), renderArchJson(recordVersion(after, RELAY_ARCH)));
		writeFileSync(join(scratch, "before.json"), renderArchJson(RELAY_ARCH));
		const lines: string[] = [];
		await runArchCommand(["diff", "before.json", "after.json"], { cwd: scratch, print: (line) => lines.push(line) });
		expect(lines).toEqual([
			"before.json to after.json:",
			`  Version ${RELAY_ARCH.version} (${RELAY_ARCH.hash.slice(0, 12)}) to version ${RELAY_ARCH.version + 1} (${archContentHash(after).slice(0, 12)}).`,
			"  queue.requestCheck.maxChecks: 2 before, 3 now.",
		]);
		const same: string[] = [];
		await runArchCommand(["diff", "installed", "before.json"], { cwd: scratch, print: (line) => same.push(line) });
		expect(same).toEqual([expect.stringContaining("own to before.json:"), "  No difference."]);
		await expect(readArch("HEAD~0", scratch)).rejects.toThrow("is not a relay.arch file");
		await expect(runArchCommand(["diff", "before.json"], { cwd: scratch })).rejects.toThrow("Usage:");
	});
});
