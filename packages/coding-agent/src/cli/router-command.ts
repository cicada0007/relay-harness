/**
 * `relay router` (D-101): how Relay starts tasks in this repository, and what it learned about which arms win.
 *
 *   relay router [--json]                 this repository's router table, the starting table and the harnesses here
 *   relay router learn [--import <file>]  import benchmark results (JSONL of arm outcomes), then rebuild the table now
 *   relay router allow <harness>          let Relay start Claude Code or Codex on this machine
 *   relay router disallow <harness>       take that back
 *
 * Only while the router is switched on (`RELAY_META_ROUTER`); with it off there is no `relay router`.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { queueDirFor, type RepoIdentity, resolveRepoIdentity } from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../config.js";
import { relayArch } from "../core/arch/arch.js";
import { repositoryWords } from "../core/meta/router/features.js";
import {
	cachedProbe,
	defaultHarnessProbe,
	examWinners,
	type HarnessProbe,
	harnessUsability,
	OTHER_HARNESSES,
	type OtherHarness,
	readAllowedHarnesses,
	setHarnessAllowed,
} from "../core/meta/router/harnesses.js";
import { type ArmSetStats, learnRepository, readRouterTable, type TableChange } from "../core/meta/router/learn.js";
import { importSharedOutcomes, QUEUES_DIR, readSharedOutcomes } from "../core/meta/router/store.js";
import {
	cellWords,
	doingWords,
	harnessName,
	list,
	routerRules,
	setWords,
	sortArms,
	usd,
} from "../core/meta/router/table.js";
import type { HarnessId } from "../core/meta/types.js";

type Print = (...lines: string[]) => void;

export interface RouterCommandOptions {
	agentDir?: string;
	cwd?: string;
	print?: (line: string) => void;
	now?: number;
	/** Whether a harness is installed and signed in; looks at this machine when left out. */
	probe?: HarnessProbe;
	env?: NodeJS.ProcessEnv;
}

export const ROUTER_USAGE = `${APP_NAME} router [--json] | ${APP_NAME} router learn [--import <file>]... | ${APP_NAME} router allow <claude-code|codex> | ${APP_NAME} router disallow <claude-code|codex>`;

export async function runRouterCommand(args: string[], options: RouterCommandOptions = {}): Promise<number> {
	const printLine = options.print ?? ((line: string) => console.log(line));
	const print = (...lines: string[]) => {
		for (const line of lines) printLine(line);
	};
	const agentDir = options.agentDir ?? getAgentDir();
	const [verb, ...rest] = args;
	switch (verb) {
		case undefined:
		case "--json":
		case "show":
			return showRouter(verb === "--json" ? ["--json", ...rest] : rest, agentDir, options, print);
		case "learn":
			return learnRouter(rest, agentDir, options, print);
		case "allow":
		case "disallow":
			return allowHarness(verb, rest, agentDir, print);
		case "help":
		case "--help":
		case "-h":
			print(ROUTER_USAGE);
			return 0;
		default:
			throw new Error(`There is no router command ${verb}.\n\nUsage: ${ROUTER_USAGE}`);
	}
}

interface Repository {
	projectKey: string;
	queueDir: string;
}

async function repositoryOf(cwd: string, agentDir: string): Promise<Repository> {
	let identity: RepoIdentity;
	try {
		identity = await resolveRepoIdentity(cwd);
	} catch {
		throw new Error(`The router learns per git repository, and ${cwd} is not inside one. Run it inside one.`);
	}
	return {
		projectKey: `${identity.owner}/${identity.name}`,
		queueDir: queueDirFor(join(agentDir, QUEUES_DIR), identity),
	};
}

async function showRouter(
	args: string[],
	agentDir: string,
	options: RouterCommandOptions,
	print: Print,
): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { json: { type: "boolean" } },
	});
	if (positionals.length > 0) throw new Error(`Usage: ${ROUTER_USAGE}`);
	const repository = await repositoryOf(options.cwd ?? process.cwd(), agentDir);
	const arch = relayArch();
	const rules = routerRules(arch);
	const minSamples = arch.selfModel.minSamples;
	const table = readRouterTable(repository.queueDir);
	const usability = await harnessUsability({
		probe: cachedProbe(options.probe ?? defaultHarnessProbe({ agentDir, env: options.env })),
		proven: new Set<HarnessId>([
			...rules.provenHarnesses.map((each) => each.harness),
			...examWinners(readSharedOutcomes(agentDir), minSamples),
		]),
		allowed: readAllowedHarnesses(agentDir),
		allowCommand: `${APP_NAME} router allow`,
	});
	if (values.json) {
		print(JSON.stringify({ projectKey: repository.projectKey, table: table ?? null, usability }, null, 2));
		return 0;
	}
	print(`How Relay starts tasks in ${repository.projectKey}`);
	print(
		table
			? `Learned from ${count(table.runs.local, "task")} here and ${count(table.runs.shared, "imported benchmark result")}, rebuilt ${table.builtAt.slice(0, 10)}.`
			: `Nothing learned yet: the table is rebuilt every week, or now with ${APP_NAME} router learn.`,
	);
	const learned = (table?.cells ?? []).flatMap((cell) => {
		const best = cell.sets.find((set) => set.key === cell.best);
		return best ? [`  ${cellWords(cell.kind, cell.difficulty)}: ${setWords(best.arms)} (${statsWords(best)})`] : [];
	});
	const waiting = (table?.cells ?? []).flatMap((cell) => {
		if (cell.best) return [];
		const most = Math.floor(Math.max(0, ...cell.sets.map((set) => set.sample)));
		return [
			`  ${cellWords(cell.kind, cell.difficulty)}: ${most} worked the same way have finished here, of the ${minSamples} it takes`,
		];
	});
	// Amended 25 Oct 2026 (round 3): the finer groups, by the repository's language and size, that choose a set.
	const finer = (table?.groups ?? []).flatMap((group) => {
		const best = group.sets.find((set) => set.key === group.best);
		const where = repositoryWords({
			...(group.language ? { language: group.language } : {}),
			...(group.size ? { size: group.size } : {}),
		});
		return best
			? [`  ${cellWords(group.kind, group.difficulty)} in ${where}: ${setWords(best.arms)} (${statsWords(best)})`]
			: [];
	});
	if (learned.length > 0) print("", "Learned here:", ...learned);
	if (finer.length > 0) print("", "By the repository's language and size, which the router asks first:", ...finer);
	if (waiting.length > 0) print("", "Still on the starting table:", ...waiting);
	print("", "Relay's starting table, first match wins:");
	for (const row of rules.table) {
		const kinds = row.kinds ? list(row.kinds.map((kind) => cellWords(kind, row.difficulty[0] ?? "hard"))) : undefined;
		const repositories =
			row.languages || row.sizes
				? ` in ${row.sizes ? `${list(row.sizes)} ` : ""}${row.languages ? `${list(row.languages)} ` : ""}repositories`
				: "";
		const who = `${kinds ?? `${list(row.difficulty)} tasks`}${repositories}`;
		const arms = sortArms(row.arms);
		const fallbacks = row.arms.flatMap((arm) =>
			arm.otherwise
				? [
						`${harnessName(arm.otherwise.harness)} ${doingWords(arm.otherwise.strategy)} when ${harnessName(arm.harness)} cannot be used`,
					]
				: [],
		);
		print(`  ${who}: ${setWords(arms)}${fallbacks.length > 0 ? ` (${fallbacks.join("; ")})` : ""}. ${row.words}`);
	}
	print(
		"",
		`A task keeps ${Math.round(rules.verifierShare * 100)} percent of its budget for checking the results; its attempts split the rest, at least ${usd(rules.minArmUsd)} each.`,
		"",
		"Harnesses here:",
		...OTHER_HARNESSES.map((harness) => `  ${usability[harness].why}.`),
	);
	return 0;
}

function statsWords(set: ArmSetStats): string {
	const parts: string[] = [];
	if (set.local.runs > 0) {
		parts.push(
			`proven ${set.local.proven} of ${set.local.runs} ${set.local.runs === 1 ? "time" : "times"} here${set.local.merged > 0 ? `, ${set.local.merged} merged` : ""}${set.local.reverted > 0 ? `, ${set.local.reverted} reverted` : ""}`,
		);
	}
	if (set.shared.runs > 0) parts.push(`${set.shared.proven} of ${set.shared.runs} in Relay's benchmark runs`);
	parts.push(`about ${usd(set.costUsd)} a task`);
	return parts.join("; ");
}

async function learnRouter(
	args: string[],
	agentDir: string,
	options: RouterCommandOptions,
	print: Print,
): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { import: { type: "string", multiple: true } },
	});
	if (positionals.length > 0) throw new Error(`Usage: ${APP_NAME} router learn [--import <file>]...`);
	const cwd = options.cwd ?? process.cwd();
	for (const file of values.import ?? []) {
		const path = resolve(cwd, file);
		let text: string;
		try {
			text = readFileSync(path, "utf8");
		} catch (error) {
			throw new Error(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
		}
		const imported = importSharedOutcomes(agentDir, text);
		print(
			`Imported ${count(imported.added, "benchmark result")} from ${file}${imported.already > 0 ? ` (${count(imported.already, "line")} this machine had already)` : ""}.`,
		);
		if (imported.problems.length > 0) {
			print(
				`${count(imported.problems.length, "line")} ${imported.problems.length === 1 ? "is" : "are"} not results and ${imported.problems.length === 1 ? "was" : "were"} left out: ${imported.problems.slice(0, 3).join("; ")}${imported.problems.length > 3 ? "; ..." : ""}.`,
			);
		}
	}
	let repository: Repository;
	try {
		repository = await repositoryOf(cwd, agentDir);
	} catch (error) {
		if (!values.import?.length) throw error;
		print("The weekly rebuild uses them in every repository; run this inside one to rebuild its table now.");
		return 0;
	}
	const learned = await learnRepository({
		agentDir,
		projectKey: repository.projectKey,
		queueDir: repository.queueDir,
		now: options.now ?? Date.now(),
		...(options.env ? { env: options.env } : {}),
	});
	if (learned.filled.length > 0) {
		print(
			`Filled in what became of ${count(learned.filled.length, "pull request")}: ${learned.filled.map((each) => `#${each.number} ${each.outcome.replaceAll("-", " ")}`).join(", ")}.`,
		);
	}
	print(
		`Rebuilt the router table for ${repository.projectKey} from ${count(learned.table.runs.local, "task")} here and ${count(learned.table.runs.shared, "imported benchmark result")}.`,
	);
	print(...(learned.changes.length > 0 ? learned.changes.map(changeWords) : ["Nothing changed in how tasks start."]));
	return 0;
}

function changeWords(change: TableChange): string {
	const cell = cellWords(change.kind, change.difficulty);
	return change.to
		? `  ${cell} now start ${setWords(change.to.arms)} (${statsWords(change.to)})`
		: `  ${cell} are back on the starting table`;
}

function allowHarness(verb: "allow" | "disallow", args: string[], agentDir: string, print: Print): number {
	const harness = args[0];
	if (!harness || args.length > 1 || !OTHER_HARNESSES.includes(harness as OtherHarness)) {
		throw new Error(`Usage: ${APP_NAME} router ${verb} <${OTHER_HARNESSES.join("|")}>`);
	}
	setHarnessAllowed(agentDir, harness as OtherHarness, verb === "allow");
	const name = harnessName(harness as OtherHarness);
	print(
		verb === "allow"
			? `Relay may start ${name} on this machine when it is installed and signed in. ${APP_NAME} router disallow ${harness} takes it back.`
			: `Relay starts ${name} on this machine only once it has won on Relay's exam.`,
	);
	return 0;
}

function count(amount: number, noun: string): string {
	return `${amount} ${noun}${amount === 1 ? "" : "s"}`;
}
