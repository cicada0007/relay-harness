import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.js";
import {
	type ExecuteOptions,
	type ExecuteResult,
	KernelBusyAfterInterruptError,
	type KernelClient,
} from "../src/core/kernel/index.js";
import {
	cellTimeoutSeconds,
	createIpythonToolDefinition,
	DEFAULT_CELL_TIMEOUT_SECONDS,
	IpythonKernelProvisioner,
	MAX_CELL_TIMEOUT_SECONDS,
} from "../src/core/tools/ipython.js";
import { resolveKernelPython } from "./kernel-python.js";

/** A cell that runs until it is interrupted, then reports what an interrupted cell reports. */
function hangsUntilInterrupted(_code: string, opts: ExecuteOptions = {}): Promise<ExecuteResult> {
	return new Promise((resolve) => {
		opts.signal?.addEventListener(
			"abort",
			() => resolve({ stdout: "partial", stderr: "", status: "aborted", durationMs: 1 }),
			{
				once: true,
			},
		);
	});
}

function resolveAfter(ms: number, result: ExecuteResult): Promise<ExecuteResult> {
	return new Promise((resolve) => setTimeout(() => resolve(result), ms));
}

const ok = (stdout = "ok"): ExecuteResult => ({ stdout, stderr: "", status: "ok", durationMs: 1 });

function fakeProvisioner(execute: KernelClient["execute"], hostActivity = { inFlight: 0, lastAt: 0 }) {
	const manager = { execute } as unknown as KernelClient;
	const provisioner = {
		ensure: vi.fn(async () => manager),
		kill: vi.fn(async () => {}),
		hostActivity,
		stoppedCellPending: false,
	};
	return provisioner as typeof provisioner & IpythonKernelProvisioner;
}

const noUi = { hasUI: false } as unknown as ExtensionContext;

describe("the ipython cell's time limit", () => {
	it("stops a cell that has gone quiet and tells the model why", async () => {
		const provisioner = fakeProvisioner(vi.fn(hangsUntilInterrupted));
		const tool = createIpythonToolDefinition(".", { provisioner, cellTimeoutSeconds: 1 });

		const result = await tool.execute(
			"call",
			{ code: "subprocess.run(['npm', 'test'])" },
			undefined,
			undefined,
			noUi,
		);

		expect(result.details.status).toBe("aborted");
		expect(result.details.timedOutAfterSeconds).toBe(1);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text.startsWith("<cell_timeout>")).toBe(true);
		expect(text).toContain("h = bash('cmd')");
		expect(text).toContain("partial");
		expect(provisioner.stoppedCellPending).toBe(true);
	});

	it("does not stop a cell while a sub-agent or other host call is running", async () => {
		const provisioner = fakeProvisioner(
			vi.fn(() => resolveAfter(2500, ok("sub-agent finished"))),
			{ inFlight: 1, lastAt: Date.now() },
		);
		const tool = createIpythonToolDefinition(".", { provisioner, cellTimeoutSeconds: 1 });

		const result = await tool.execute("call", { code: "await rlm.run('part 2')" }, undefined, undefined, noUi);

		expect(result.details.status).toBe("ok");
		expect(result.details.timedOutAfterSeconds).toBeUndefined();
	});

	it("does not stop a cell that keeps printing", async () => {
		const provisioner = fakeProvisioner(
			vi.fn((_code: string, opts: ExecuteOptions = {}) => {
				const ticker = setInterval(() => opts.onStream?.("compiling...\n", "stdout"), 300);
				return resolveAfter(2500, ok("built")).finally(() => clearInterval(ticker));
			}),
		);
		const tool = createIpythonToolDefinition(".", { provisioner, cellTimeoutSeconds: 1 });

		const result = await tool.execute("call", { code: "await bash('make')" }, undefined, undefined, noUi);

		expect(result.details.status).toBe("ok");
		expect(result.details.timedOutAfterSeconds).toBeUndefined();
	});

	it("restarts a kernel still busy with a stopped cell when nobody can be asked", async () => {
		const execute = vi
			.fn<KernelClient["execute"]>()
			.mockImplementationOnce(hangsUntilInterrupted)
			.mockRejectedValueOnce(new KernelBusyAfterInterruptError())
			.mockResolvedValueOnce(ok("fresh"));
		const provisioner = fakeProvisioner(execute);
		const tool = createIpythonToolDefinition(".", { provisioner, cellTimeoutSeconds: 1 });

		await tool.execute("call-1", { code: "wait_forever()" }, undefined, undefined, noUi);
		const next = await tool.execute("call-2", { code: "print('fresh')" }, undefined, undefined, noUi);

		expect(provisioner.kill).toHaveBeenCalledTimes(1);
		expect(next.details.kernelRestarted).toBe(true);
		expect(provisioner.stoppedCellPending).toBe(false);
	});

	it("takes a call's own limit within bounds", () => {
		expect(cellTimeoutSeconds(undefined)).toBe(DEFAULT_CELL_TIMEOUT_SECONDS);
		expect(cellTimeoutSeconds(90)).toBe(90);
		expect(cellTimeoutSeconds(0)).toBe(DEFAULT_CELL_TIMEOUT_SECONDS);
		expect(cellTimeoutSeconds(10 * MAX_CELL_TIMEOUT_SECONDS)).toBe(MAX_CELL_TIMEOUT_SECONDS);
		expect(cellTimeoutSeconds(undefined, 30)).toBe(30);
	});
});

const python = resolveKernelPython("import rlm.repl, dill");
const describeIfKernel = python ? describe : describe.skip;

describeIfKernel("the ipython cell's time limit (real runtime)", { tags: ["kernel-heavy"] }, () => {
	for (const [label, code] of [
		["a blocking subprocess", "import subprocess\nsubprocess.run(['sleep', '97'])"],
		["an awaited bash() command", "await bash('sleep 98')"],
	] as const) {
		it(`stops ${label} and the process with it`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "relay-cell-limit-"));
			const provisioner = new IpythonKernelProvisioner(dir, { python: python as string });
			try {
				const tool = createIpythonToolDefinition(dir, { provisioner, cellTimeoutSeconds: 2 });
				const started = Date.now();
				const result = await tool.execute("call", { code }, undefined, undefined, noUi);

				expect(result.details.timedOutAfterSeconds).toBe(2);
				expect(Date.now() - started).toBeLessThan(30_000);
				const left = spawnSync("pgrep", ["-f", code.includes("97") ? "sleep 97" : "sleep 98"], {
					encoding: "utf8",
				});
				expect(left.stdout.trim()).toBe("");

				const next = await tool.execute("call-2", { code: "print(6 * 7)" }, undefined, undefined, noUi);
				expect(next.details.status).toBe("ok");
			} finally {
				await provisioner.dispose();
				rmSync(dir, { recursive: true, force: true });
			}
		}, 90_000);
	}
});
