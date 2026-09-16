/**
 * `relay` commands run for the panel, as the CLI runs them, with their output followed by the page. Used for planning
 * a request and importing issues by label, so the panel and `relay queue` are one code path (D-54, D-56).
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import stripAnsi from "strip-ansi";

export interface CliJobView {
	id: string;
	label: string;
	phase: "working" | "done" | "failed";
	lines: string[];
	exitCode?: number;
}

const MAX_LINES = 400;

export class CliJobs {
	private readonly jobs = new Map<string, CliJobView>();

	constructor(
		private readonly entrypoint: string | undefined = process.argv[1],
		private readonly execArgv: readonly string[] = process.execArgv,
	) {}

	/** Runs `relay queue plan --file <request>` in the repository. */
	async plan(repoPath: string, request: string): Promise<CliJobView> {
		const text = request.trim();
		if (!text) {
			throw new Error("Describe the request to plan.");
		}
		const dir = await mkdtemp(join(tmpdir(), "relay-panel-plan-"));
		const file = join(dir, "request.md");
		await writeFile(file, `${text}\n`, { mode: 0o600 });
		return this.run("Plan the request", repoPath, ["queue", "plan", "--file", file], () =>
			rm(dir, { recursive: true, force: true }),
		);
	}

	/** Runs `relay queue add --from-label <label>` in the repository: every open issue with the label becomes a task. */
	importLabel(repoPath: string, label: string): CliJobView {
		const name = label.trim();
		if (!name || name.includes("\n")) {
			throw new Error("Give the label to import issues by.");
		}
		return this.run(
			`Import issues labelled ${name}`,
			repoPath,
			["queue", "add", `--from-label=${name}`],
			async () => {},
		);
	}

	current(id: string): CliJobView | undefined {
		const job = this.jobs.get(id);
		return job ? { ...job, lines: [...job.lines] } : undefined;
	}

	private run(label: string, cwd: string, args: string[], cleanup: () => Promise<void>): CliJobView {
		if (!this.entrypoint) {
			throw new Error("Cannot find the relay entry point to run the command.");
		}
		const id = randomBytes(9).toString("base64url");
		const job: CliJobView = { id, label, phase: "working", lines: [] };
		this.jobs.set(id, job);
		const child = spawn(process.execPath, [...this.execArgv, this.entrypoint, ...args], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: process.env,
		});
		const collect = (chunk: Buffer) => {
			for (const line of chunk.toString("utf8").split("\n")) {
				if (line.trim()) job.lines.push(stripAnsi(line));
			}
			if (job.lines.length > MAX_LINES) job.lines.splice(0, job.lines.length - MAX_LINES);
		};
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		child.on("error", (error) => {
			job.phase = "failed";
			job.lines.push(error.message);
			void cleanup();
		});
		child.on("close", (code) => {
			job.exitCode = code ?? 1;
			job.phase = code === 0 ? "done" : "failed";
			void cleanup();
		});
		return { ...job, lines: [...job.lines] };
	}
}
