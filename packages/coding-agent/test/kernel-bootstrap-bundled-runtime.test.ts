import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The kernel bootstrap must install relay-runtime only from the copy bundled with
// Relay. Nobody owns `relay-runtime` on PyPI, so a bare-name install would hand code
// execution to whoever publishes it. Every process is mocked: nothing here touches
// the network or a real uv.

const mocks = vi.hoisted(() => ({
	spawnCalls: [] as { command: string; args: string[] }[],
	hiddenPathPattern: undefined as RegExp | undefined,
	failSpawn: undefined as ((command: string, args: string[]) => boolean) | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: (command: string, args: string[]) => {
			mocks.spawnCalls.push({ command, args: [...args] });
			const child = new EventEmitter();
			let code = 0;
			if (args[0] === "venv") {
				mkdirSync(join(args[1], "bin"), { recursive: true });
			} else if (args[0] === "-c") {
				// Readiness probes run the venv python; report "not ready" so bootstrap proceeds.
				code = 1;
			}
			if (mocks.failSpawn?.(command, args)) code = 1;
			setImmediate(() => child.emit("exit", code, null));
			return child;
		},
	};
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		access: async (...args: Parameters<typeof actual.access>) => {
			if (mocks.hiddenPathPattern?.test(String(args[0]))) {
				throw Object.assign(new Error(`ENOENT: ${String(args[0])}`), { code: "ENOENT" });
			}
			return actual.access(...args);
		},
	};
});

const { DEFAULT_RLM_EXTRA_UV_ARGS, ensureKernelPython, resolveRuntimeSource } = await import(
	"../src/core/kernel/bootstrap.js"
);

const REINSTALL = "curl -fsSL https://relayevals.com/install.sh | bash";
const RUNTIME_DIR_PATTERN = /[\\/]relay-runtime[\\/]/;

let tempDir = "";
let originalEnv: NodeJS.ProcessEnv;

function uvCalls(): string[][] {
	return mocks.spawnCalls.filter((call) => call.command.endsWith("uv")).map((call) => call.args);
}

describe("kernel bootstrap installs relay-runtime only from the bundled source", () => {
	beforeEach(() => {
		originalEnv = { ...process.env };
		tempDir = mkdtempSync(join(tmpdir(), "relay-kernel-bundled-"));
		const binDir = join(tempDir, "bin");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(binDir, "uv"), "#!/bin/sh\nexit 0\n");
		chmodSync(join(binDir, "uv"), 0o755);
		process.env.HOME = tempDir;
		process.env.PATH = binDir;
		process.env.RELAY_KERNEL_VENV = join(tempDir, "kernel-venv");
		delete process.env.RELAY_KERNEL_PYTHON;
		delete process.env.XDG_DATA_HOME;
		mocks.spawnCalls.length = 0;
		mocks.hiddenPathPattern = undefined;
		mocks.failSpawn = undefined;
	});

	afterEach(() => {
		process.env = originalEnv;
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("fails with a reinstall message and runs no install command when the bundled runtime is missing", async () => {
		mocks.hiddenPathPattern = RUNTIME_DIR_PATTERN;

		const error = await ensureKernelPython({ onProgress: () => {} }).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("bundled Python runtime is missing");
		expect((error as Error).message).toContain("never from a package index");
		expect((error as Error).message).toContain(REINSTALL);
		expect(mocks.spawnCalls).toEqual([]);
	});

	it("fails with a reinstall message when the bundled runtime has no hash-pinned lock", async () => {
		mocks.hiddenPathPattern = /requirements\.lock\.txt$/;

		const error = await ensureKernelPython({ onProgress: () => {} }).catch((caught: unknown) => caught);

		expect((error as Error).message).toContain("requirements.lock.txt is missing");
		expect((error as Error).message).toContain(REINSTALL);
		expect(mocks.spawnCalls).toEqual([]);
	});

	it("fails with a reinstall message and no index fallback when the bundled runtime does not install", async () => {
		const runtime = await resolveRuntimeSource();
		mocks.failSpawn = (_command, args) => args[0] === "pip" && args.includes(runtime.dir);

		const error = await ensureKernelPython({ onProgress: () => {} }).catch((caught: unknown) => caught);

		expect((error as Error).message).toContain(`bundled Python runtime at ${runtime.dir} failed to install`);
		expect((error as Error).message).toContain(REINSTALL);
		const pipCalls = uvCalls().filter((args) => args[0] === "pip");
		expect(pipCalls.at(-1)).toContain(runtime.dir);
		expect(pipCalls.flat()).not.toContain("relay-runtime");
	});

	it("installs pinned packages with hashes, then the runtime from its local path without dependencies", async () => {
		const runtime = await resolveRuntimeSource();
		const venv = join(tempDir, "kernel-venv");
		const python = join(venv, "bin", "python");

		await expect(ensureKernelPython({ onProgress: () => {} })).resolves.toBe(python);

		expect(uvCalls()).toEqual([
			["python", "install", "3.11"],
			["venv", venv, "--python", "3.11", "--seed"],
			["pip", "install", "--python", python, "--require-hashes", "-r", runtime.lockFile],
			["pip", "install", "--python", python, "--no-deps", runtime.dir],
		]);
		expect(existsSync(join(runtime.dir, "pyproject.toml"))).toBe(true);
	});

	it("ships a lock that pins every kernel package with hashes", async () => {
		const runtime = await resolveRuntimeSource();
		const lock = readFileSync(runtime.lockFile, "utf8");
		const entries = lock.split(/\n(?=[a-z0-9])/i).filter((entry) => /^[a-z0-9]/i.test(entry));
		const pinned = new Map(entries.map((entry) => [entry.split("==")[0].toLowerCase(), entry]));

		for (const name of ["dill", "mcp", "tyro", ...DEFAULT_RLM_EXTRA_UV_ARGS]) {
			expect(pinned.has(name), `${name} is not pinned in ${runtime.lockFile}`).toBe(true);
		}
		for (const entry of entries) {
			expect(entry).toMatch(/^[A-Za-z0-9._-]+==[^\s;]+/);
			expect(entry).toContain("--hash=sha256:");
		}
		expect(pinned.has("relay-runtime")).toBe(false);
	});
});
