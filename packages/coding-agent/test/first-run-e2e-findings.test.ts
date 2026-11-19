/**
 * First run, as the e2e of 20 Nov 2026 found it on the native 0.6.134 build with Relay's models on:
 *
 * - Pick a repo: "❯ demo-calc      /private/tmp/e2e-u3/code/demo-calcmain · clean": a long path ran into its branch.
 * - "✓ Relay's models · ready · runs on your Relay credits" twice in a row: a second Enter on Connect agents, while the
 *   session moved to Relay's models, folded the step into the history again.
 * - "Proof commands  none found" in a repository of plain Python files whose README says "python3 -m unittest".
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Container } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { OnboardingAgentsPanel } from "../src/modes/interactive/components/onboarding-agents-panel.js";
import { OnboardingAgentsFlow, type OnboardingAgentsPorts } from "../src/modes/interactive/onboarding-agents.js";
import { repoListRows } from "../src/modes/interactive/onboarding-canvas.js";
import { readProofCommands } from "../src/modes/interactive/onboarding-repo.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

beforeAll(() => {
	initTheme("relay");
});

describe("Pick a repo", () => {
	it("keeps a space between a long path and its branch, and between a long name and its path", () => {
		const rows = repoListRows(
			140,
			[
				{
					name: "demo-calc",
					path: "/private/tmp/e2e-u3/code/demo-calc",
					detail: "main · clean · last commit 1m ago",
				},
				{ name: "a-much-longer-repo-name", path: "~/code/x", detail: "main · clean · 2h ago" },
			],
			0,
			"/private/tmp/e2e-u3/code",
		).map((row) => stripAnsi(row));
		expect(rows[2]).toMatch(
			/demo-calc +\/private\/tmp\/e2e-u3\/code\/demo-calc {2,}main · clean · last commit 1m ago/u,
		);
		expect(rows[3]).toMatch(/a-much-longer-repo-name {2,}~\/code\/x +main · clean/u);
		// The paths still start together, and so do the branches.
		expect(rows[2]?.indexOf("/private")).toBe(rows[3]?.indexOf("~/code"));
		expect(rows[2]?.indexOf("main")).toBe(rows[3]?.indexOf("main"));
	});
});

describe("Connect agents on Relay's models", () => {
	it("goes on once, however many times Enter is pressed while the next step opens", () => {
		const ports = {
			detect: async (name: string) => ({ name, installed: false, signedIn: false }),
			install: async () => ({ ok: false, ms: 0 }),
			login: async () => {},
			check: async () => ({ ok: true, ms: 0 }),
			envKey: () => undefined,
			relayModels: async () => true,
		} as unknown as OnboardingAgentsPorts;
		const flow = new OnboardingAgentsFlow(ports, { onChange: () => {} });
		flow.state.relayReady = true;
		flow.state.stage = "done";
		let continued = 0;
		const panel = new OnboardingAgentsPanel({
			header: new Container(),
			flow,
			getRows: () => 40,
			onContinue: () => {
				continued += 1;
			},
			onBack: () => {},
			onSkip: () => {
				continued += 1;
			},
		});
		panel.handleInput("\r");
		panel.handleInput("\r");
		panel.handleInput("s");
		expect(continued).toBe(1);
	});
});

describe("Proof commands", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("finds python3 -m unittest in plain Python with test_*.py files and no manifest", async () => {
		const dir = mkdtempSync(join(tmpdir(), "e2e-calc-"));
		dirs.push(dir);
		writeFileSync(join(dir, "calc.py"), "def add(a, b):\n    return a + b\n");
		writeFileSync(join(dir, "test_calc.py"), "import unittest\n");
		writeFileSync(join(dir, "README.md"), "Run the tests with `python3 -m unittest`.\n");
		const found = await readProofCommands(dir);
		expect(found.commands.map((command) => command.command)).toEqual(["python3 -m unittest"]);
		expect(found.source).toBe("test_calc.py");
	});
});
