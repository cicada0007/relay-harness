import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Blueprint, OmittedCommand } from "./blueprint.js";
import {
	defaultCommands,
	describeDetection,
	detectionSources,
	detectProject,
	type ProjectDetection,
	proposeBlueprint,
} from "./detect.js";
import { commandSucceeded, type GateRun, runCommand } from "./gates.js";
import { addDetachedWorktree, removeWorktree } from "./git.js";

export interface DetectBlueprintOptions {
	repo: string;
	/** The branch detected commands are tried on. */
	baseBranch: string;
	/** Where the throwaway checkout goes. */
	scratchDir: string;
	timeoutMs: number;
	signal?: AbortSignal;
	env?: Record<string, string>;
	log?: (line: string) => void;
}

export interface DetectedBlueprint {
	blueprint: Blueprint;
	omitted: OmittedCommand[];
	/** The files the kept commands were read from. */
	sources: string[];
	/** Everything detection read, the parts no blueprint field holds yet included (D-64). */
	detection: ProjectDetection;
}

/**
 * Proposes a blueprint from the project's own files, then runs each proposed command once, in order, in a clean
 * checkout of the base branch. A command that fails is left out with its reason, so the file never lists a gate that
 * does not pass today (D-09).
 */
export async function detectBlueprint(options: DetectBlueprintOptions): Promise<DetectedBlueprint> {
	const dir = join(options.scratchDir, `detect-${randomBytes(3).toString("hex")}`);
	await mkdir(options.scratchDir, { recursive: true });
	await addDetachedWorktree(options.repo, dir, options.baseBranch);
	try {
		const detection = await detectProject(dir);
		// Said before any command is tried, which can take minutes, so the panel and the queue log show what was read.
		options.log?.(`detected: ${describeDetection(detection)}`);
		const proposal = proposeBlueprint(detection);
		const omitted: OmittedCommand[] = [];
		const keepPassing = async (field: OmittedCommand["field"], commands: string[]): Promise<string[]> => {
			const kept: string[] = [];
			for (const command of commands) {
				options.signal?.throwIfAborted();
				options.log?.(`trying ${field}: ${command}`);
				const run = await runCommand(command, dir, {
					timeoutMs: options.timeoutMs,
					signal: options.signal,
					env: options.env,
				});
				if (commandSucceeded(run)) {
					kept.push(command);
				} else {
					omitted.push({ field, command, reason: describeFailure(run, options.baseBranch) });
				}
			}
			return kept;
		};
		const initialize = await keepPassing("initialize", proposal.initialize);
		// D-45: a test command's JUnit variant stays only when it passes and writes its file. Otherwise the plain command is
		// tried in its place.
		const plainCommands = new Map<string, string>();
		for (const candidate of Object.values(defaultCommands(detection))) {
			if (candidate?.junit) {
				plainCommands.set(candidate.junit.command, candidate.command);
			}
		}
		const junit: Record<string, string> = {};
		const test: string[] = [];
		for (const command of proposal.test) {
			const path = proposal.junit[command];
			const plain = plainCommands.get(command);
			if (!path || !plain) {
				test.push(...(await keepPassing("test", [command])));
				continue;
			}
			options.signal?.throwIfAborted();
			options.log?.(`trying test with JUnit output: ${command}`);
			const run = await runCommand(command, dir, {
				timeoutMs: options.timeoutMs,
				signal: options.signal,
				env: options.env,
			});
			if (commandSucceeded(run) && existsSync(join(dir, path))) {
				test.push(command);
				junit[command] = path;
			} else if (plain !== command) {
				test.push(...(await keepPassing("test", [plain])));
			} else if (commandSucceeded(run)) {
				// A command that writes JUnit on its own, and did not this time: kept, without a file to read.
				test.push(command);
			} else {
				omitted.push({ field: "test", command, reason: describeFailure(run, options.baseBranch) });
			}
		}
		const lint = await keepPassing("lint", proposal.lint);
		const build = await keepPassing("build", proposal.build);
		return {
			blueprint: { ...proposal, initialize, test, lint, build, junit },
			omitted,
			sources: detectionSources(detection),
			detection,
		};
	} finally {
		await removeWorktree(options.repo, dir).catch(() => undefined);
		await rm(dir, { recursive: true, force: true });
	}
}

function describeFailure(run: GateRun, base: string): string {
	const how = run.timedOut
		? `timed out after ${Math.round(run.durationMs / 1000)}s`
		: `exited ${run.exitCode ?? "without a code"}`;
	const last = run.output.trim().split("\n").at(-1)?.trim();
	return `${how} in a clean checkout of ${base}${last ? ` (${last.slice(0, 160)})` : ""}.`;
}
