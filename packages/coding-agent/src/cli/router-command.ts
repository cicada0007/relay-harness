/**
 * `relay router` (D-101): how Relay starts tasks in this repository, and what it learned about which arms win.
 *
 *   relay router [--json]                 this repository's router table, the starting table and the harnesses here
 *   relay router learn [--import <file>]  import benchmark results (JSONL of arm outcomes), then rebuild the table now
 *   relay router allow <harness>          let Relay start Claude Code, Codex or a harness you declared on this machine
 *   relay router disallow <harness>       take that back
 *
 * Only while the router is switched on (`RELAY_META_ROUTER`); with it off there is no `relay router`.
 *
 * Amended 25 Oct 2026 (round 3): it lists the harnesses the person declared (`core/meta/arms/declared.ts`) beside
 * Claude Code and Codex, and why any declaration is not used; `allow` takes a declared harness's name; and while
 * harness watch is on (`core/meta/router/harness-watch.ts`) it says which versions of each harness are known, proven
 * on Relay's exam, or waiting for it.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { queueDirFor, type RepoIdentity, resolveRepoIdentity } from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../config.js";
import { relayArch } from "../core/arch/arch.js";
import { type DeclaredHarnesses, readDeclaredHarnesses } from "../core/meta/arms/declared.js";
import { harnessCommandName, harnessFromWord, isDeclaredHarnessId } from "../core/meta/harness-ids.js";
import { repositoryWords } from "../core/meta/router/features.js";
import {
	HARNESS_WATCH_ENV,
	HarnessWatch,
	harnessWatchEnabled,
	versionGate,
	versionStandings,
} from "../core/meta/router/harness-watch.js";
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
	usabilityOf,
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
	startingHarnessIds,
	usd,
} from "../core/meta/router/table.js";
import type { HarnessId } from "../core/meta/types.js";
import { SettingsManager } from "../core/settings-manager.js";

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

export const ROUTER_USAGE = `${APP_NAME} router [--json] | ${APP_NAME} router learn [--import <file>]... | ${APP_NAME} router allow <claude-code|codex|a harness you declared> | ${APP_NAME} router disallow <claude-code|codex|a harness you declared>`;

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
			return allowHarness(verb, rest, agentDir, options.cwd ?? process.cwd(), print);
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
	const cwd = options.cwd ?? process.cwd();
	const repository = await repositoryOf(cwd, agentDir);
	const arch = relayArch();
	const rules = routerRules(arch);
	const minSamples = arch.selfModel.minSamples;
	const table = readRouterTable(repository.queueDir);
	const declared = declaredHarnesses(agentDir, cwd);
	const shared = readSharedOutcomes(agentDir);
	const allowed: ReadonlySet<HarnessId> = readAllowedHarnesses(agentDir);
	const allowCommand = `${APP_NAME} router allow`;
	// Round 3: harness watch, while it is on, reads each harness's version and holds a new one until the exam has it.
	const watch = harnessWatchEnabled(options.env) ? HarnessWatch.forAgentDir(agentDir) : undefined;
	const usability = await harnessUsability({
		probe: cachedProbe(
			options.probe ??
				defaultHarnessProbe({
					agentDir,
					...(options.env ? { env: options.env } : {}),
					harnesses: declared.harnesses,
					...(watch ? { versions: true } : {}),
				}),
		),
		proven: new Set<HarnessId>([...startingHarnessIds(rules), ...examWinners(shared, minSamples)]),
		allowed,
		allowCommand,
		declared: declared.harnesses.map((each) => each.id),
		...(watch
			? {
					versions: versionGate({
						watch,
						shared,
						minSamples,
						...(options.now === undefined ? {} : { now: () => options.now ?? Date.now() }),
					}),
				}
			: {}),
	});
	const others: OtherHarness[] = [...OTHER_HARNESSES, ...declared.harnesses.map((each) => each.id)];
	const versions = watch
		? Object.fromEntries(
				[...new Set<HarnessId>([...others, ...watch.harnesses()])].map((harness) => [
					harness,
					versionStandings({ harness, watch, shared, minSamples, allowed: allowed.has(harness), allowCommand }),
				]),
			)
		: undefined;
	if (values.json) {
		print(
			JSON.stringify(
				{
					projectKey: repository.projectKey,
					table: table ?? null,
					usability,
					declared: declared.harnesses.map(({ id, name, label, command, source }) => ({
						id,
						name,
						label,
						command,
						source,
					})),
					...(declared.problems.length > 0 ? { problems: declared.problems } : {}),
					...(versions ? { versions } : {}),
				},
				null,
				2,
			),
		);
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
				: arm.optional
					? [`${harnessName(arm.harness)} only when it can be used`]
					: [],
		);
		print(`  ${who}: ${setWords(arms)}${fallbacks.length > 0 ? ` (${fallbacks.join("; ")})` : ""}. ${row.words}`);
	}
	print(
		"",
		`A task keeps ${Math.round(rules.verifierShare * 100)} percent of its budget for checking the results; its attempts split the rest, at least ${usd(rules.minArmUsd)} each.`,
		"",
		"Harnesses here:",
		...others.map((harness) => `  ${usabilityOf(usability, harness).why}.`),
	);
	if (declared.harnesses.length > 0) {
		print(
			"",
			"Harnesses you declared:",
			...declared.harnesses.map(
				(each) =>
					`  ${each.name}: ${each.label}, the command \`${each.command}\`, from ${each.source === "settings" ? "your settings (meta.harnesses)" : each.source}`,
			),
		);
	}
	if (declared.problems.length > 0) {
		print("", "Declarations not used:", ...declared.problems.map((problem) => `  ${problem}.`));
	}
	if (versions) {
		const lines = Object.values(versions).flatMap((standings) => standings.map((each) => `  ${each.words}.`));
		print(
			"",
			`Harness versions (${HARNESS_WATCH_ENV}): a version found after the first one here waits for Relay's exam.`,
			...(lines.length > 0 ? lines : ["  None found yet: they are read the next time a task is routed, or now."]),
		);
	}
	return 0;
}

/** The harnesses the person declared: their own settings' `meta.harnesses`, and `<agentDir>/meta/harnesses.json`. */
function declaredHarnesses(agentDir: string, cwd: string): DeclaredHarnesses {
	let settings: unknown[] = [];
	try {
		settings = SettingsManager.create(cwd, agentDir).getMetaHarnesses();
	} catch {
		settings = [];
	}
	return readDeclaredHarnesses({ agentDir, settings });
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

function allowHarness(verb: "allow" | "disallow", args: string[], agentDir: string, cwd: string, print: Print): number {
	const word = args[0];
	const declared = declaredHarnesses(agentDir, cwd);
	const usage = `Usage: ${APP_NAME} router ${verb} <${[...OTHER_HARNESSES, ...declared.harnesses.map((each) => each.name)].join("|")}>`;
	const named = word && args.length === 1 ? harnessFromWord(word) : undefined;
	if (!named || named === "relay") throw new Error(usage);
	// Round 3: a declared harness is allowed by its name, once it is declared, so a typo is not allowed by mistake. One
	// that is no longer declared can still be disallowed.
	if (
		isDeclaredHarnessId(named) &&
		!declared.harnesses.some((each) => each.id === named) &&
		!(verb === "disallow" && readAllowedHarnesses(agentDir).has(named))
	) {
		throw new Error(
			`There is no harness ${harnessCommandName(named)} declared on this machine. Declare it in your settings (meta.harnesses) or in ${join(agentDir, "meta", "harnesses.json")}.\n\n${usage}`,
		);
	}
	const harness: OtherHarness = named;
	setHarnessAllowed(agentDir, harness, verb === "allow");
	const name = harnessName(harness);
	print(
		verb === "allow"
			? `Relay may start ${name} on this machine when it is installed and signed in. ${APP_NAME} router disallow ${harnessCommandName(harness)} takes it back.`
			: `Relay starts ${name} on this machine only once it has won on Relay's exam.`,
	);
	return 0;
}

function count(amount: number, noun: string): string {
	return `${amount} ${noun}${amount === 1 ? "" : "s"}`;
}
