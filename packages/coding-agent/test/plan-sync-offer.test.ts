/**
 * The two moments D-64 allows the machine to offer remote sync (PRO-08): `relay upgrade`, and `relay plan` when it
 * finds the trial has begun. Nowhere else asks, and each of them asks at most once in a machine's life.
 *
 * WHAT THIS PROTECTS. The offer sits in the middle of the two commands a person runs when money is involved, so it has
 * to be impossible for it to get in the way: the upgrade page is already open and the exit code already 0 before the
 * question is asked, `relay plan --json` stays JSON alone, a plan that is not a trial says nothing, and a run nobody is
 * watching is never asked and never counted as asked.
 *
 * Nothing reaches the network: the plan, the sign-in, the browser and the sync switch are all stand-ins, and the
 * settings are written to a scratch agent folder.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type PlanCommandOptions,
	runPlanCommand,
	runUpgradeCommand,
	type UpgradeCommandOptions,
} from "../src/cli/plan-command.js";
import { APP_NAME, ENV_AGENT_DIR } from "../src/config.js";
import { readRemoteSettings, writeRemoteSettings } from "../src/core/fleet/remote-files.js";
import { SYNC_QUESTION, SYNC_REFUSED_LINE } from "../src/core/fleet/sync-offer.js";
import { FREE_PLAN, type PlanState, type RelayPlanSource } from "../src/core/relay-account/plan.js";

let agentDir: string;
let previousAgentDir: string | undefined;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "relay-plan-offer-"));
	previousAgentDir = process.env[ENV_AGENT_DIR];
	process.env[ENV_AGENT_DIR] = agentDir;
});

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

/** A plan answer of the given source, with Pro's limits on anything but Free. */
function planState(source: RelayPlanSource): PlanState {
	if (source === "none") return { plan: FREE_PLAN, freshness: "server" };
	return {
		plan: {
			...FREE_PLAN,
			plan: "pro",
			source,
			limits: { queueRepositories: null, unattended: true, router: true, sandboxChecks: true, runners: false },
		},
		freshness: "server",
	};
}

interface Harness {
	lines: string[];
	asked: string[];
	turnOn: ReturnType<typeof vi.fn>;
	sync: {
		agentDir: string;
		askSync: (question: string) => Promise<boolean | undefined>;
		turnOnSync: () => Promise<void>;
	};
}

function harness(answer: boolean | undefined): Harness {
	const lines: string[] = [];
	const asked: string[] = [];
	const turnOn = vi.fn(async () => {
		const settings = await readRemoteSettings(agentDir);
		const { version: _version, ...rest } = settings;
		await writeRemoteSettings(agentDir, { ...rest, enabled: true });
	});
	return {
		lines,
		asked,
		turnOn,
		sync: {
			agentDir,
			askSync: async (question) => {
				asked.push(question);
				return answer;
			},
			turnOnSync: turnOn,
		},
	};
}

function upgradeOptions(run: Harness, over: UpgradeCommandOptions = {}): UpgradeCommandOptions {
	return {
		signedIn: () => true,
		interactive: false,
		openUrl: () => undefined,
		refreshPlan: () => undefined,
		log: (line) => run.lines.push(line),
		error: (line) => run.lines.push(line),
		env: {},
		...run.sync,
		...over,
	};
}

function planOptions(run: Harness, source: RelayPlanSource, over: PlanCommandOptions = {}): PlanCommandOptions {
	return {
		log: (line) => run.lines.push(line),
		plan: async () => planState(source),
		...run.sync,
		...over,
	};
}

describe("relay upgrade offers sync once", () => {
	it("asks after the page is open, and turns sync on when the answer is yes", async () => {
		const run = harness(true);
		const opened: string[] = [];

		expect(await runUpgradeCommand([], upgradeOptions(run, { openUrl: (url) => opened.push(url) }))).toBe(0);

		expect(opened).toHaveLength(1);
		expect(run.asked).toHaveLength(1);
		expect(run.asked[0]).toContain(SYNC_QUESTION);
		expect(run.turnOn).toHaveBeenCalledOnce();
		expect((await readRemoteSettings(agentDir)).syncOffer?.answer).toBe("on");
	});

	it("takes a no, says how to turn sync on later, and still exits 0", async () => {
		const run = harness(false);

		expect(await runUpgradeCommand([], upgradeOptions(run))).toBe(0);

		expect(run.turnOn).not.toHaveBeenCalled();
		expect(run.lines.join("\n")).toContain(SYNC_REFUSED_LINE);
		expect((await readRemoteSettings(agentDir)).enabled).toBe(false);
		expect((await readRemoteSettings(agentDir)).syncOffer?.answer).toBe("no");
	});

	it("does not ask a second time, however often somebody upgrades", async () => {
		expect(await runUpgradeCommand([], upgradeOptions(harness(false)))).toBe(0);
		const again = harness(true);

		expect(await runUpgradeCommand(["team"], upgradeOptions(again))).toBe(0);

		expect(again.asked).toEqual([]);
		expect(again.turnOn).not.toHaveBeenCalled();
		expect((await readRemoteSettings(agentDir)).syncOffer?.answer).toBe("no");
	});

	it("does not ask a machine that already syncs", async () => {
		await writeRemoteSettings(agentDir, { enabled: true, control: true, label: "build box" });
		const run = harness(true);

		expect(await runUpgradeCommand([], upgradeOptions(run))).toBe(0);

		expect(run.asked).toEqual([]);
		expect(run.turnOn).not.toHaveBeenCalled();
		const settings = await readRemoteSettings(agentDir);
		expect(settings).toMatchObject({ enabled: true, control: true, label: "build box" });
		expect(settings.syncOffer).toBeUndefined();
	});

	it("asks nobody at a terminal, and leaves the offer for the first person who is", async () => {
		const script = harness(undefined);

		expect(await runUpgradeCommand([], upgradeOptions(script))).toBe(0);

		expect(script.turnOn).not.toHaveBeenCalled();
		expect(script.lines.join("\n")).not.toContain(SYNC_REFUSED_LINE);
		expect((await readRemoteSettings(agentDir)).syncOffer).toBeUndefined();

		const person = harness(true);
		expect(await runUpgradeCommand([], upgradeOptions(person))).toBe(0);
		expect(person.asked).toHaveLength(1);
	});

	it("never asks when the upgrade itself did not happen", async () => {
		const refused = harness(true);

		// Signed out, with nobody to approve a sign-in code: the command refuses and opens nothing.
		expect(await runUpgradeCommand([], upgradeOptions(refused, { signedIn: () => false, interactive: false }))).toBe(
			1,
		);

		expect(refused.asked).toEqual([]);
		expect((await readRemoteSettings(agentDir)).syncOffer).toBeUndefined();
	});
});

describe("relay plan offers sync at the start of the trial", () => {
	it("asks when the answer says the trial has begun", async () => {
		const run = harness(true);

		expect(await runPlanCommand([], planOptions(run, "trial"))).toBe(0);

		expect(run.asked).toHaveLength(1);
		expect(run.asked[0]).toContain("Your Pro trial has started");
		expect(run.turnOn).toHaveBeenCalledOnce();
	});

	it("says nothing on any other plan, however often it is run", async () => {
		for (const source of ["none", "personal", "team"] as const) {
			const run = harness(true);
			expect(await runPlanCommand([], planOptions(run, source))).toBe(0);
			expect(run.asked, source).toEqual([]);
			expect(run.turnOn, source).not.toHaveBeenCalled();
			expect((await readRemoteSettings(agentDir)).syncOffer).toBeUndefined();
		}
	});

	it("does not ask again when the upgrade already asked", async () => {
		expect(await runUpgradeCommand([], upgradeOptions(harness(false)))).toBe(0);
		const trial = harness(true);

		expect(await runPlanCommand([], planOptions(trial, "trial"))).toBe(0);

		expect(trial.asked).toEqual([]);
		expect(trial.turnOn).not.toHaveBeenCalled();
	});

	it("leaves --json as JSON alone, with no question in it", async () => {
		const run = harness(true);

		expect(await runPlanCommand(["--json"], planOptions(run, "trial"))).toBe(0);

		expect(run.asked).toEqual([]);
		expect(run.lines).toHaveLength(1);
		expect(JSON.parse(run.lines[0] ?? "")).toMatchObject({ plan: "pro", source: "trial" });
	});

	it("still prints the plan when the machine already syncs", async () => {
		await writeRemoteSettings(agentDir, { enabled: true, control: false });
		const run = harness(true);

		expect(await runPlanCommand([], planOptions(run, "trial"))).toBe(0);

		expect(run.asked).toEqual([]);
		expect(run.lines.join("\n")).toContain(`${APP_NAME} downgrade`);
	});
});
