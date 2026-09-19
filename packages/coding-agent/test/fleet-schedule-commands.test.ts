/**
 * Schedules and tiers changed from relayevals.com (PRO-02, DASHBOARD §5).
 *
 * THE PROPERTIES UNDER TEST.
 *  - Each of the four kinds goes through the path a person's own command takes: `cron_add`, `cron_edit` and
 *    `cron_cancel` on the agent daemons, which is what `relay schedule add|edit|cancel` sends, and the panel's
 *    `setTiers` for the router's tiers.
 *  - A SCHEDULE IS STORED, NEVER RUN. Applying `schedule.add` asks a daemon to keep a job and nothing else: no
 *    `prompt`, `send`, `steer` or `follow_up` ever leaves this path, whatever the prompt says.
 *  - A command for a schedule that no longer exists is REFUSED with a sentence saying so, not quietly dropped.
 *  - The bounds the site checks are checked here too, since the site is not the only line.
 *
 * The daemons are stood in for at the one seam this module has (`OpenDaemon`), so every request it makes is visible to
 * the test. Nothing here touches a socket, a process or this machine's settings.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DaemonInfo } from "../src/cli/daemon-ps.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { applyFleetCommand, type FleetCommandDeps } from "../src/core/fleet/actions.js";
import {
	type DaemonAsk,
	daemonScheduleControl,
	type FleetScheduleControl,
	NO_DAEMON_MESSAGE,
	type OpenDaemon,
} from "../src/core/fleet/schedule-commands.js";
import type { FleetCommand } from "../src/core/fleet/snapshot.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import type { DaemonCommand, DaemonResponse } from "../src/modes/daemon/daemon-protocol.js";
import { AuditLog, panelAuditFile } from "../src/panel/audit.js";
import type { ModelsServices } from "../src/panel/models-view.js";
import { PanelState } from "../src/panel/state.js";

const JOB_ID = "0f8b5a52-3c1e-4b9e-9a51-2f1f0c7d9e11";
const OTHER_JOB = "5d2c9e0a-1b3f-4c6d-8e7f-a0b1c2d3e4f5";
const PROMPT = "Check the open pull requests and say what is waiting on me";

let commandCount = 0;

function command(action: FleetCommand["action"], args: Record<string, unknown>): FleetCommand {
	commandCount++;
	return {
		id: `fc_${commandCount.toString(16).padStart(24, "0")}`,
		createdAt: Date.now(),
		createdBy: "octo",
		action,
		args,
	};
}

/* ────────────────────────────────────────────────────────────────────────────
   A STAND-IN FOR THE MACHINE'S DAEMONS
   ──────────────────────────────────────────────────────────────────────────── */

interface FakeDaemon {
	socketPath: string;
	/** The agents it is running, by name. */
	agents?: string[];
	/** The scheduled jobs it holds. */
	jobs?: string[];
	/** It does not answer at all. */
	down?: boolean;
}

interface Asked {
	socketPath: string;
	command: DaemonCommand;
}

function daemonInfo(socketPath: string): DaemonInfo {
	return { socketPath, status: "current", isDefault: false };
}

/** A stand-in machine: its daemons, and every request the module made to them. */
function machine(daemons: readonly FakeDaemon[]): {
	control: FleetScheduleControl;
	asked: Asked[];
} {
	const asked: Asked[] = [];
	const discover = async (): Promise<DaemonInfo[]> => daemons.map((daemon) => daemonInfo(daemon.socketPath));
	const open: OpenDaemon = async (socketPath, use) => {
		const daemon = daemons.find((candidate) => candidate.socketPath === socketPath);
		if (!daemon || daemon.down) throw new Error(`Cannot reach ${socketPath}`);
		const ask: DaemonAsk = {
			async request(body: DaemonCommand): Promise<DaemonResponse> {
				asked.push({ socketPath, command: body });
				return answer(daemon, body);
			},
		};
		return use(ask);
	};
	return { control: daemonScheduleControl(discover, open), asked };
}

function answer(daemon: FakeDaemon, body: DaemonCommand): DaemonResponse {
	const ok = (data: unknown): DaemonResponse => ({ type: "response", command: body.type, success: true, data });
	const no = (error: string): DaemonResponse => ({ type: "response", command: body.type, success: false, error });
	switch (body.type) {
		case "list":
			return ok({
				sessions: (daemon.agents ?? []).map((name) => ({
					id: name,
					sessionId: `session-${name}`,
					activeSessionId: `active-${name}`,
					sessionName: name,
					lifecycle: "live",
					activity: "idle",
					isSessionActive: true,
					cwd: "/somewhere",
				})),
			});
		case "cron_add":
			return ok({ job: { id: JOB_ID, label: body.label, nextRunAt: "2026-09-21T09:00:00.000Z" } });
		case "cron_edit":
			return (daemon.jobs ?? []).includes(body.jobId)
				? ok({ job: { id: body.jobId, label: body.label } })
				: no(`No cron job found: ${body.jobId}`);
		case "cron_cancel":
			return (daemon.jobs ?? []).includes(body.jobId)
				? ok({ job: { id: body.jobId } })
				: no(`No cron job found: ${body.jobId}`);
		default:
			return no(`This test daemon was asked ${body.type}, which a schedule command must never send.`);
	}
}

/** Every daemon command that would make an agent work now, rather than later. */
const RUNS_SOMETHING = ["prompt", "send", "steer", "follow_up", "create", "heartbeat_set"];

describe("the daemons a schedule command reaches", () => {
	it("stores a schedule and never prompts the agent, whatever the prompt says", async () => {
		const { control, asked } = machine([{ socketPath: "/tmp/one.sock", agents: ["worker"] }]);

		const outcome = await control.add({ agent: "worker", when: "0 9 * * 1-5", prompt: PROMPT, label: "Morning" });

		expect(outcome).toMatchObject({ id: JOB_ID, label: "Morning", nextRunAt: "2026-09-21T09:00:00.000Z" });
		expect(asked.map((entry) => entry.command.type)).toEqual(["list", "cron_add"]);
		expect(asked.some((entry) => RUNS_SOMETHING.includes(entry.command.type))).toBe(false);
		const add = asked[1]?.command;
		expect(add).toMatchObject({
			type: "cron_add",
			activeSessionId: "active-worker",
			schedule: "0 9 * * 1-5",
			prompt: PROMPT,
			label: "Morning",
		});
	});

	it("names the agent it cannot find, and refuses one that names two", async () => {
		const one = machine([{ socketPath: "/tmp/one.sock", agents: ["worker"] }]);
		await expect(one.control.add({ agent: "nobody", when: "@daily", prompt: PROMPT })).rejects.toThrow(
			/No agent called nobody is running on this machine/u,
		);
		expect(one.asked.every((entry) => entry.command.type === "list")).toBe(true);

		const two = machine([
			{ socketPath: "/tmp/one.sock", agents: ["worker"] },
			{ socketPath: "/tmp/two.sock", agents: ["worker"] },
		]);
		await expect(two.control.add({ agent: "worker", when: "@daily", prompt: PROMPT })).rejects.toThrow(
			/More than one agent here answers to worker/u,
		);
		expect(two.asked.some((entry) => entry.command.type === "cron_add")).toBe(false);
	});

	it("asks each daemon until one has the schedule, and names one none of them has", async () => {
		const { control, asked } = machine([
			{ socketPath: "/tmp/one.sock", jobs: [OTHER_JOB] },
			{ socketPath: "/tmp/two.sock", jobs: [JOB_ID] },
		]);

		expect(await control.cancel({ id: JOB_ID })).toEqual({ id: JOB_ID });
		expect(asked.map((entry) => entry.socketPath)).toEqual(["/tmp/one.sock", "/tmp/two.sock"]);

		await expect(control.edit({ id: "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d", label: "x" })).rejects.toThrow(
			/No schedule 9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d on this machine/u,
		);
	});

	it("says a machine with no daemon has nowhere to keep a schedule", async () => {
		const none = machine([]);
		await expect(none.control.add({ agent: "worker", when: "@daily", prompt: PROMPT })).rejects.toThrow(
			NO_DAEMON_MESSAGE,
		);
		await expect(none.control.cancel({ id: JOB_ID })).rejects.toThrow(NO_DAEMON_MESSAGE);

		const down = machine([{ socketPath: "/tmp/one.sock", down: true }]);
		await expect(down.control.cancel({ id: JOB_ID })).rejects.toThrow(NO_DAEMON_MESSAGE);
	});
});

/* ────────────────────────────────────────────────────────────────────────────
   APPLYING THE COMMANDS
   ──────────────────────────────────────────────────────────────────────────── */

describe("applyFleetCommand for schedules and tiers", () => {
	let root: string;
	let agentDir: string;
	let home: string;
	let deps: FleetCommandDeps;
	let settingsManager: SettingsManager;
	let models: ModelsServices;
	let asked: Asked[];

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-schedule-commands-")));
		agentDir = join(root, "agent");
		home = join(agentDir, "supervisor");
		mkdirSync(home, { recursive: true });
		await QueueStore.init(join(home, "local", "tiny"), {
			repo: { owner: "local", name: "tiny", path: root },
			baseBranch: "main",
		});
		settingsManager = SettingsManager.inMemory();
		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		models = { authStorage, modelRegistry, settingsManager, env: {} };
		const stand = machine([{ socketPath: "/tmp/one.sock", agents: ["worker"], jobs: [JOB_ID] }]);
		asked = stand.asked;
		deps = {
			agentDir,
			state: new PanelState(home),
			settingsManager,
			audit: new AuditLog(panelAuditFile(agentDir)),
			controlEnabled: true,
			receivedAt: Date.now(),
			schedules: stand.control,
			models,
		};
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const apply = (action: FleetCommand["action"], args: Record<string, unknown>) =>
		applyFleetCommand(command(action, args), deps);

	/** A model this machine can actually use, so `setTiers` is exercised rather than its refusal. */
	function anyAvailableModel(): string {
		const model = models.modelRegistry.getAvailable()[0];
		expect(model, "the in-memory registry offers no model to set a tier to").toBeDefined();
		return `${model?.provider}/${model?.id}`;
	}

	it("adds, names and cancels a schedule, and says a prompt runs when it fires", async () => {
		const added = await apply("schedule.add", {
			agent: "worker",
			when: "0 9 * * 1-5",
			prompt: PROMPT,
			label: "Morning check",
		});
		expect(added).toMatchObject({ status: "applied" });
		expect(added.message).toContain(JOB_ID);
		expect(added.message).toContain("runs when it fires, not now");

		expect(await apply("schedule.edit", { id: JOB_ID, label: "Morning" })).toEqual({
			status: "applied",
			message: `Named ${JOB_ID} "Morning".`,
		});
		expect(await apply("schedule.edit", { id: JOB_ID, label: "" })).toEqual({
			status: "applied",
			message: `Cleared the name of ${JOB_ID}.`,
		});
		expect(await apply("schedule.cancel", { id: JOB_ID })).toEqual({
			status: "applied",
			message: `Cancelled ${JOB_ID}.`,
		});

		// The whole path, and nothing that makes an agent work now.
		expect(asked.map((entry) => entry.command.type)).toEqual([
			"list",
			"cron_add",
			"cron_edit",
			"cron_edit",
			"cron_cancel",
		]);

		const audit = await deps.audit.read();
		expect(audit.intact).toBe(true);
		expect(audit.entries.map((entry) => [entry.action, entry.detail?.status]).reverse()).toEqual([
			["remote.schedule.add", "applied"],
			["remote.schedule.edit", "applied"],
			["remote.schedule.edit", "applied"],
			["remote.schedule.cancel", "applied"],
		]);
	});

	it("refuses a command for a schedule this machine no longer has, saying why", async () => {
		const gone = await apply("schedule.cancel", { id: OTHER_JOB });

		expect(gone.status).toBe("refused");
		expect(gone.message).toContain(`No schedule ${OTHER_JOB} on this machine`);
		expect(gone.message).toContain("cancelled since this page last saw it");
		const audit = await deps.audit.read();
		expect(audit.entries.at(-1)).toMatchObject({ action: "remote.schedule.cancel", detail: { status: "refused" } });
	});

	it("holds the text to its bounds, and the ids and selectors to their shape", async () => {
		const long = await apply("schedule.add", { agent: "worker", when: "@daily", prompt: "x".repeat(2001) });
		expect(long).toMatchObject({ status: "refused", message: "prompt is longer than 2000 characters." });

		const named = await apply("schedule.add", {
			agent: "worker",
			when: "@daily",
			prompt: PROMPT,
			label: "x".repeat(201),
		});
		expect(named).toMatchObject({ status: "refused", message: "label is longer than 200 characters." });

		expect(await apply("schedule.add", { agent: "worker", when: "x".repeat(81), prompt: PROMPT })).toMatchObject({
			status: "refused",
			message: "when is longer than 80 characters.",
		});
		expect(await apply("schedule.add", { agent: "../etc", when: "@daily", prompt: PROMPT })).toMatchObject({
			status: "refused",
			message: "agent is not one this machine knows.",
		});
		expect(await apply("schedule.add", { agent: "worker", when: "@daily", prompt: "   " })).toMatchObject({
			status: "refused",
			message: "A schedule needs the prompt it sends.",
		});
		expect(await apply("schedule.cancel", { id: "not-a-uuid" })).toMatchObject({
			status: "refused",
			message: "id is not one this machine knows.",
		});
		expect(await apply("schedule.edit", { id: JOB_ID, label: "x".repeat(201) })).toMatchObject({
			status: "refused",
			message: "label is longer than 200 characters.",
		});

		// Nothing that was refused reached a daemon.
		expect(asked).toEqual([]);
	});

	it("sets the tiers through the panel's own function, and refuses a model this machine cannot use", async () => {
		const model = anyAvailableModel();

		const set = await apply("models.tiers", { strong: model, fast: "" });
		expect(set.status).toBe("applied");
		expect(set.message).toContain(`strong ${model}`);
		expect(set.message).toContain("fast back to the default model");
		expect(settingsManager.getModelsSettings().tiers).toEqual({ strong: model });

		const unusable = await apply("models.tiers", { decider: "acme/not-a-model" });
		expect(unusable).toMatchObject({
			status: "refused",
			message: "acme/not-a-model is not a model this machine can use, so it cannot be the decider tier.",
		});
		expect(settingsManager.getModelsSettings().tiers).toEqual({ strong: model });

		expect(await apply("models.tiers", {})).toMatchObject({
			status: "refused",
			message: "Name a model for at least one tier.",
		});
		expect(await apply("models.tiers", { strong: "not a model id" })).toMatchObject({
			status: "refused",
			message: "strong must be a model as the catalogue names it, provider/id.",
		});
	});

	it("refuses every one of them while control is off", async () => {
		const off = { ...deps, controlEnabled: false };
		for (const [action, args] of [
			["schedule.add", { agent: "worker", when: "@daily", prompt: PROMPT }],
			["schedule.edit", { id: JOB_ID, label: "x" }],
			["schedule.cancel", { id: JOB_ID }],
			["models.tiers", { strong: "anthropic/claude-opus-5" }],
		] as const) {
			expect(await applyFleetCommand(command(action, args), off)).toMatchObject({ status: "refused" });
		}
		expect(asked).toEqual([]);
		expect(settingsManager.getModelsSettings().tiers).toBeUndefined();
	});
});
