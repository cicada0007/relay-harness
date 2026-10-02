import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KERNEL_STOPPED_MESSAGE, KernelStoppedError, ReplKernelManager } from "../src/core/kernel/index.js";

// A JSON-lines kernel stand-in. It records its pid so the test can kill it the
// way the OS (or a stray SIGTERM to the process group) does, and it can close
// its own stdin while staying alive, which makes the host's next write fail
// with EPIPE deterministically.
function writeFakeRuntime(path: string): void {
	writeFileSync(
		path,
		`#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(process.env.FAKE_REPL_PID_FILE, String(process.pid));
fs.appendFileSync(process.env.FAKE_REPL_SPAWN_LOG, "s");
let state = {};
let boot = "missing";
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ event: "ready", protocol: 3, python: process.version });
const handle = (line) => {
  const request = JSON.parse(line);
  if (request.type === "execute") {
    if (request.code === "hang") {
      emit({ event: "stdout", id: request.id, text: "hanging" });
      return;
    }
    if (request.code === "close-stdin") {
      fs.closeSync(0);
      setInterval(() => {}, 1000);
      setTimeout(() => emit({ event: "done", id: request.id, status: "ok" }), 50);
      return "closed";
    }
    if (request.code === "bootstrap") boot = "live";
    if (request.code === "seed") state.value = "persisted";
    if (request.code === "read") emit({ event: "stdout", id: request.id, text: (state.value || "fresh") + "/" + boot });
    emit({ event: "done", id: request.id, status: "ok" });
    return;
  }
  if (request.type === "snapshot") {
    fs.writeFileSync(request.path, JSON.stringify(state));
    fs.writeFileSync(request.manifest_path, "{}");
    emit({ event: "done", id: request.id, status: "ok", saved: Object.keys(state), skipped: [], bytes: 1 });
    return;
  }
  if (request.type === "restore") {
    state = fs.existsSync(request.path) ? JSON.parse(fs.readFileSync(request.path, "utf8")) : {};
    emit({ event: "done", id: request.id, status: "ok", restored: Object.keys(state), failed: [] });
    return;
  }
  if (request.type === "shutdown") {
    emit({ event: "done", id: request.id, status: "ok" });
    process.exit(0);
  }
};
// Raw fd reads (not process.stdin) so "close-stdin" can really close fd 0.
let pending = "";
const chunk = Buffer.alloc(65536);
const pump = () =>
  fs.read(0, chunk, 0, chunk.length, null, (err, n) => {
    if (err && err.code === "EAGAIN") return setTimeout(pump, 5);
    if (err || n === 0) return;
    pending += chunk.toString("utf8", 0, n);
    let newline;
    while ((newline = pending.indexOf("\\n")) !== -1) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (handle(line) === "closed") return;
    }
    pump();
  });
pump();
`,
	);
	chmodSync(path, 0o755);
}

let tempDir = "";
let manager: ReplKernelManager | undefined;

function newManager(): { manager: ReplKernelManager; pidFile: string; spawnLog: string; snapshotPath: string } {
	const python = join(tempDir, "python");
	const pidFile = join(tempDir, "kernel.pid");
	const spawnLog = join(tempDir, "spawns");
	const snapshotPath = join(tempDir, "state.json");
	writeFakeRuntime(python);
	manager = new ReplKernelManager({
		python,
		cwd: tempDir,
		env: { FAKE_REPL_PID_FILE: pidFile, FAKE_REPL_SPAWN_LOG: spawnLog },
		snapshot: { path: snapshotPath, manifestPath: join(tempDir, "manifest.json"), debounceMs: 60_000 },
		bootstrapCode: "bootstrap",
	});
	return { manager, pidFile, spawnLog, snapshotPath };
}

function kernelPid(pidFile: string): number {
	return Number(readFileSync(pidFile, "utf8"));
}

function spawns(spawnLog: string): number {
	return existsSync(spawnLog) ? readFileSync(spawnLog, "utf8").length : 0;
}

async function waitForExit(pid: number): Promise<void> {
	for (let i = 0; i < 200; i++) {
		try {
			process.kill(pid, 0);
		} catch {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`process ${pid} did not exit`);
}

describe("ReplKernelManager after the kernel process dies", () => {
	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "relay-repl-stop-"));
	});

	afterEach(async () => {
		await manager?.kill();
		manager = undefined;
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = "";
		}
	});

	it("restarts a killed kernel on the next cell, restores its state and reports it once", async () => {
		const { manager, pidFile, spawnLog } = newManager();
		await manager.execute("bootstrap");
		await manager.execute("seed");
		await manager.snapshotState();
		const pid = kernelPid(pidFile);
		process.kill(pid, "SIGKILL");
		await waitForExit(pid);
		await new Promise((resolve) => setTimeout(resolve, 50));

		const first = await manager.execute("read");
		expect(first.status).toBe("ok");
		expect(first.stdout).toBe("persisted/live");
		expect(first.kernelRestartedAfterStop).toBe(true);
		expect(spawns(spawnLog)).toBe(2);
		expect(kernelPid(pidFile)).not.toBe(pid);

		const second = await manager.execute("read");
		expect(second.kernelRestartedAfterStop).toBeUndefined();
	});

	it("survives a write to a kernel whose stdin is gone and runs the cell on a fresh kernel", async () => {
		const { manager, spawnLog } = newManager();
		await manager.execute("bootstrap");
		await manager.execute("close-stdin");

		// Without a stdin error listener this write's EPIPE is an uncaught exception.
		const result = await manager.execute("read");
		expect(result.status).toBe("ok");
		expect(result.stdout).toBe("fresh/live");
		expect(result.kernelRestartedAfterStop).toBe(true);
		expect(spawns(spawnLog)).toBe(2);
	});

	it("fails the running cell plainly when the kernel dies under it, then recovers", async () => {
		const { manager, pidFile } = newManager();
		await manager.execute("bootstrap");
		const running = manager.execute("hang");
		await new Promise((resolve) => setTimeout(resolve, 100));
		process.kill(kernelPid(pidFile), "SIGKILL");
		await expect(running).rejects.toBeInstanceOf(KernelStoppedError);

		const next = await manager.execute("read");
		expect(next.status).toBe("ok");
		expect(next.kernelRestartedAfterStop).toBe(true);
	});

	it("shuts down cleanly when the kernel's stdin is already gone", async () => {
		const { manager } = newManager();
		await manager.execute("bootstrap");
		await manager.execute("close-stdin");
		await expect(manager.shutdown({ snapshot: true, drainHostRequests: true })).resolves.toBe(true);
		expect(manager.isRunning).toBe(false);
	});

	it("keeps the stopped-kernel notice as one plain line", () => {
		expect(KERNEL_STOPPED_MESSAGE).toBe("The Python kernel stopped; restarting it.");
	});
});
