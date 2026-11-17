import { describe, expect, test } from "vitest";
import { armModel, CLAUDE_CODE, CODEX } from "../src/core/meta/arms/harnesses.js";
import { autoModelFor, autoModelWords } from "../src/core/meta/router/auto-model.js";
import { autoModelLabel, draftRoute } from "../src/core/tasks/draft.js";

describe("auto model (6 Nov 2026)", () => {
	test("claude runs sonnet on easy tasks and opus on harder ones; codex thinks harder on harder tasks", () => {
		expect(autoModelFor("claude-code", "easy")).toEqual({ model: "sonnet" });
		expect(autoModelFor("claude-code", "medium")).toEqual({ model: "opus" });
		expect(autoModelFor("claude-code", "hard")).toEqual({ model: "opus" });
		expect(autoModelFor("codex", "easy")).toEqual({ effort: "medium" });
		expect(autoModelFor("codex", "hard")).toEqual({ effort: "high" });
		expect(autoModelFor("relay", "hard")).toBeUndefined();
		expect(autoModelWords("codex", { effort: "high" })).toBe("codex at high effort");
	});

	test("a model set with /model wins over the pick, and runs without the pick's effort", () => {
		const arm = { model: "default", auto: { effort: "high" as const } };
		expect(armModel(arm, undefined)).toEqual({ effort: "high" });
		expect(armModel(arm, "gpt-5.5")).toEqual({ model: "gpt-5.5" });
		expect(armModel({ model: "default", auto: { model: "opus" } }, "sonnet")).toEqual({ model: "sonnet" });
		expect(armModel({ model: "default" }, undefined)).toEqual({});
	});

	test("the agents' command lines carry the pick", () => {
		const run = { prompt: "p", cwd: "/w", budgetUsd: 1 };
		expect(CLAUDE_CODE.args({ ...run, model: "opus" }).join(" ")).toContain("--model opus");
		const codex = CODEX.args({ ...run, effort: "high" });
		expect(codex).toContain('model_reasoning_effort="high"');
		expect(codex[codex.length - 1]).toBe("p");
		expect(CODEX.args(run).join(" ")).not.toContain("model_reasoning_effort");
	});

	test("codex keeps its own sandbox unless the machine says it is one already (RELAY_EXTERNAL_SANDBOX=1)", () => {
		const run = { prompt: "p", cwd: "/w", budgetUsd: 1 };
		const before = process.env.RELAY_EXTERNAL_SANDBOX;
		try {
			delete process.env.RELAY_EXTERNAL_SANDBOX;
			const own = CODEX.args(run);
			expect(own.join(" ")).toContain("--sandbox workspace-write");
			expect(own).toContain("sandbox_workspace_write.network_access=false");
			expect(own).not.toContain("--dangerously-bypass-approvals-and-sandbox");
			process.env.RELAY_EXTERNAL_SANDBOX = "1";
			const external = CODEX.args(run);
			expect(external).toContain("--dangerously-bypass-approvals-and-sandbox");
			expect(external).not.toContain("--sandbox");
			// Any other value is not a yes.
			process.env.RELAY_EXTERNAL_SANDBOX = "true";
			expect(CODEX.args(run)).toContain("--sandbox");
		} finally {
			if (before === undefined) delete process.env.RELAY_EXTERNAL_SANDBOX;
			else process.env.RELAY_EXTERNAL_SANDBOX = before;
		}
	});

	test("the card shows the model each agent will run on", () => {
		const rows = draftRoute("hard", [{ name: "codex" }, { name: "claude", model: "haiku" }], true);
		expect(rows.map((row) => row.model)).toEqual(["high effort", "haiku"]);
		expect(autoModelLabel("claude", "easy")).toBe("sonnet");
	});
});

describe("a plan run asked for a short name (6 Nov 2026)", () => {
	test("opus is claude-opus-5-5, not a switch; a different family still is", async () => {
		const { sameModel } = await import("../src/core/plan-usage/plan-arm.js");
		expect(sameModel("opus", "claude-opus-5-5")).toBe(true);
		expect(sameModel("anthropic/claude-sonnet-5-5", "sonnet")).toBe(true);
		expect(sameModel("opus", "claude-sonnet-5-5")).toBe(false);
		expect(sameModel("claude-opus-5-5", "claude-opus-5-5-20261001")).toBe(true);
	});
});
