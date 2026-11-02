/**
 * The entry `scripts/check-binary-launch.mjs` compiles with bun, the way scripts/build-binaries.sh compiles Relay, to
 * check every way Relay starts itself as a child from inside a native build (3 Nov 2026).
 *
 * As the parent it calls the real launchers (the queue's run attached to the chat and unattended, the remote agent,
 * a workflow fire, the panel's jobs, the background service's command), each of which starts this same binary again.
 * As the child (RELAY_LAUNCH_PROBE_CHILD=1) it prints the arguments it was given and exits, so the parent can compare
 * them with what Relay meant to run. 0.6.126 passed the bundle's virtual entry path (`/$bunfs/root/relay`) first, and
 * the queue's run refused `--attached-to`.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCliSubprocessLaunchSpec } from "../packages/coding-agent/src/cli/subprocess-launch.js";
import { isBunBinary } from "../packages/coding-agent/src/config.js";
import { startRemoteAgent } from "../packages/coding-agent/src/core/fleet/remote.js";
import { startUnattendedRun } from "../packages/coding-agent/src/core/queue/control.js";
import { spawnWorkflowFire } from "../packages/coding-agent/src/core/workflows/schedule.js";
import { spawnRelay } from "../packages/coding-agent/src/panel/cli-jobs.js";

const CHILD = "RELAY_LAUNCH_PROBE_CHILD";
const MARK = "probe-argv:";

if (process.env[CHILD] === "1") {
	console.log(`${MARK}${JSON.stringify(process.argv.slice(2))}`);
	process.exit(0);
}

interface Check {
	name: string;
	want: string[];
	got?: string[];
}

/** The arguments the child printed into `file`, waiting for it to write them. */
async function argvIn(file: string): Promise<string[] | undefined> {
	for (let i = 0; i < 100; i++) {
		const text = (() => {
			try {
				return readFileSync(file, "utf8");
			} catch {
				return "";
			}
		})();
		const line = text.split("\n").find((each) => each.startsWith(MARK));
		if (line) return JSON.parse(line.slice(MARK.length)) as string[];
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return undefined;
}

async function main(): Promise<number> {
	// The launchers unref their children, so nothing else would keep this process alive while it waits for them.
	const alive = setInterval(() => {}, 1_000);
	const root = mkdtempSync(join(tmpdir(), "relay-launch-probe-"));
	const checks: Check[] = [];
	try {
		process.env[CHILD] = "1";
		if (!isBunBinary) {
			console.error("This probe is not running as a native build, so it checks nothing. Compile it with bun.");
			return 1;
		}
		const repo = join(root, "repo");
		mkdirSync(repo, { recursive: true });

		const attachedQueue = join(root, "attached");
		const attached = await startUnattendedRun({
			repoPath: repo,
			queueDir: attachedQueue,
			attachedTo: process.pid,
			model: "standin/standin-1",
		});
		await attached.exited;
		checks.push({
			name: "the chat's task start (queue run --attached-to)",
			want: ["queue", "run", "--attached-to", String(process.pid), "--model", "standin/standin-1"],
			got: await argvIn(attached.logFile),
		});

		const unattendedQueue = join(root, "unattended");
		const unattended = await startUnattendedRun({ repoPath: repo, queueDir: unattendedQueue });
		await unattended.exited;
		checks.push({
			name: "an unattended run (queue run --started-unattended)",
			want: ["queue", "run", "--started-unattended"],
			got: await argvIn(unattended.logFile),
		});

		const agentDir = join(root, "agent");
		const remote = await startRemoteAgent({ agentDir });
		checks.push({ name: "the remote agent (remote run)", want: ["remote", "run"], got: await argvIn(remote.logFile) });

		spawnWorkflowFire(agentDir, { repo, name: "nightly", firedBy: "schedule" });
		checks.push({
			name: "a workflow fire (workflow run)",
			want: ["workflow", "run", "nightly", "--fired-by", "schedule"],
			got: await argvIn(join(agentDir, "workflows", "fires.log")),
		});

		const lines: string[] = [];
		await spawnRelay()(["queue", "list"], repo, (text) => lines.push(text));
		const printed = lines.find((each) => each.startsWith(MARK));
		checks.push({
			name: "the panel's jobs (spawnRelay)",
			want: ["queue", "list"],
			...(printed ? { got: JSON.parse(printed.slice(MARK.length)) as string[] } : {}),
		});

		// The background service, its workers, `/update` and its relaunch build their command with the helper itself.
		const service = createCliSubprocessLaunchSpec(["--mode", "daemon", "--daemon-socket", "/tmp/s.sock"]);
		checks.push({
			name: "the background service's command (--mode daemon)",
			want: ["--mode", "daemon", "--daemon-socket", "/tmp/s.sock"],
			got: service.args,
		});
	} finally {
		clearInterval(alive);
		rmSync(root, { recursive: true, force: true });
	}
	let failed = 0;
	for (const check of checks) {
		const ok = JSON.stringify(check.got) === JSON.stringify(check.want);
		if (!ok) failed += 1;
		console.log(
			`${ok ? "ok  " : "FAIL"} ${check.name}${ok ? "" : `\n     want ${JSON.stringify(check.want)}\n     got  ${JSON.stringify(check.got)}`}`,
		);
	}
	// The checker counts this line: a probe that ended early, without it, fails the check.
	console.log(`probe-checked: ${checks.length}`);
	return failed === 0 ? 0 : 1;
}

main().then(
	(code) => process.exit(code),
	(error) => {
		console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
		process.exit(1);
	},
);
