import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { getKernelVenvDir } from "../src/core/kernel/bootstrap.js";

/**
 * Locate a Python interpreter that can import the relay runtime, or null.
 *
 * The venv location is derived from `getKernelVenvDir()` rather than written out
 * again here. Five suites used to carry their own copy of that path, and when the
 * config dir was renamed the copies were missed: every real-kernel suite quietly
 * became `describe.skip` and the kernel CI job kept reporting success while running
 * nothing. Those are the only tests that boot a real kernel and round-trip the
 * display MIME payloads, so a silent skip removed the guard against exactly the
 * kind of cross-language protocol split that had already shipped once.
 *
 * `probe` is the import statement a caller needs to succeed — suites depend on
 * different parts of the runtime, so each one states its own requirement.
 *
 * The probe is spawned during module evaluation, before any test exists, so a
 * wedged interpreter would hang the worker where no test timeout can reach it —
 * one file stuck at 0% CPU with the run never finishing. It gets an explicit
 * timeout for that reason: an interpreter that cannot answer promptly is treated
 * as unusable rather than waited on forever. The budget is generous because a
 * cold import of the runtime is legitimately slow.
 */
const PROBE_TIMEOUT_MS = 60_000;

export function resolveKernelPython(probe: string): string | null {
	const candidates = [
		process.env.RELAY_KERNEL_PYTHON,
		resolve(__dirname, "..", "..", "..", "relay-runtime", ".venv", "bin", "python"),
		join(getKernelVenvDir(), "bin", "python"),
	].filter((candidate): candidate is string => Boolean(candidate));
	for (const python of candidates) {
		if (!existsSync(python)) continue;
		const check = spawnSync(python, ["-c", probe], { encoding: "utf8", timeout: PROBE_TIMEOUT_MS });
		if (check.status === 0) return python;
	}
	return null;
}
