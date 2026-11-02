#!/usr/bin/env node
// RELEASE GATE: every child Relay starts of itself works from a native build (3 Nov 2026).
//
// 0.6.126 shipped a native build whose task card started nothing: the chat ran `relay /$bunfs/root/relay queue run
// --attached-to <pid>`, and the child refused --attached-to. Tests ran from source, where argv[1] is a real script,
// so they passed. This check compiles scripts/binary-launch-probe.ts with bun, as scripts/build-binaries.sh compiles
// Relay (`bun build --compile --external koffi`), and runs it: the probe calls Relay's real launchers, each starts the
// probe again as a child, and the child's arguments must be exactly what Relay meant to run.
//
//   node scripts/check-binary-launch.mjs
//
// It needs bun on PATH; without it the check fails rather than pass silently, since a release builds with bun anyway.
// scripts/publish-release-local.mjs runs it right after "Build native binaries".
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The launchers scripts/binary-launch-probe.ts checks. */
const EXPECTED_CHECKS = 6;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "relay-binary-launch-"));
const probe = join(work, "relay-launch-probe");
let code = 1;
try {
	const build = spawnSync(
		"bun",
		["build", "--compile", "--external", "koffi", join(root, "scripts", "binary-launch-probe.ts"), "--outfile", probe],
		{ cwd: root, encoding: "utf8" },
	);
	if (build.error || build.status !== 0) {
		const reason = build.error?.code === "ENOENT" ? "bun is not on PATH" : (build.stderr || build.stdout).trim();
		console.error(`Binary launch check could not compile its probe: ${reason}`);
	} else {
		// A native build reads its package.json from the folder it sits in, as the released one does.
		copyFileSync(join(root, "packages", "coding-agent", "package.json"), join(work, "package.json"));
		const run = spawnSync(probe, [], {
			cwd: work,
			encoding: "utf8",
			timeout: 120_000,
			env: { ...process.env, HOME: work, RELAY_CODING_AGENT_DIR: join(work, "agent"), DO_NOT_TRACK: "1" },
		});
		process.stdout.write(run.stdout ?? "");
		process.stderr.write(run.stderr ?? "");
		// Every launcher checked, or it failed: a probe that stops early must not pass.
		const checked = Number(/^probe-checked: (\d+)$/mu.exec(run.stdout ?? "")?.[1] ?? 0);
		code = run.status === 0 && checked === EXPECTED_CHECKS ? 0 : 1;
		if (run.status === 0 && checked !== EXPECTED_CHECKS) {
			console.error(`The probe checked ${checked} launchers, not ${EXPECTED_CHECKS}.`);
		}
		console.log(
			code === 0
				? "Binary launch check passed: a native build starts its children with the arguments Relay meant."
				: "Binary launch check FAILED: a native build starts a child with the wrong arguments (see above).",
		);
	}
} finally {
	rmSync(work, { recursive: true, force: true });
}
process.exit(code);
