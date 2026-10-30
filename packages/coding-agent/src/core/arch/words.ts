/**
 * relay.arch in plain words (D-91): what `relay arch` prints, and what `relay arch diff <a> <b>` says changed.
 */

import { shortModelName } from "../model-team.js";
import { shortHash } from "./arch.js";
import type { RelayArch } from "./schema.js";

/** Every line of `relay arch`. `from` says where this architecture was read. */
export function describeArch(arch: RelayArch, from: string): string[] {
	const { routing, subAgents, queue, checks, budgets, memory, tools, selfModel } = arch;
	const ceilings = budgets.releaseCeilings;
	return [
		`Relay's architecture, version ${arch.version} (${shortHash(arch.hash)})`,
		`From ${from}.`,
		"",
		"Routing (D-46, D-60, D-61)",
		`  The Decider plans and decides: ${models(routing.tiers.decider)}.`,
		`  Strong does the work: ${models(routing.tiers.strong)}.`,
		`  Fast does small, mechanical work: ${models(routing.tiers.fast)}.`,
		"  An unset tier takes the first of its models this computer can run; a tier set in settings uses that model.",
		`  A model the team chose that a provider refuses is set aside for ${count(routing.refusalHoldHours, "hour")}, and the next one takes over.`,
		routing.newSessionsPlan
			? "  A new session starts on the Decider's tier unless a model is chosen for it."
			: "  A new session starts on the default model.",
		`  The Decider may spend ${percent(routing.deciderShare)} of a run's spend cap.`,
		"  Which tier works a queue task, first match wins:",
		...routing.suitability.map((row, index) => `    ${index + 1}. ${suitabilityWords(row)}`),
		"    No row matches: the tier the Decider suggested, else strong.",
		"",
		"Agents",
		...arch.topology.map(
			(role) =>
				`  ${role.id}: ${role.words} On ${role.runsOn}.${role.prompts.length > 0 ? ` Prompts: ${role.prompts.join(", ")}.` : ""}`,
		),
		"",
		"Sub-agents (D-46, D-60, D-80)",
		`  A child runs on the ${subAgents.childTier} tier unless its parent names one, and children nest at most ${subAgents.maxDepth} deep unless settings say otherwise.`,
		"  A queue task's children keep the task's model (D-46). On Free, a child runs on its parent's model (D-63).",
		"",
		"Queue (D-11, D-41, D-74, D-75)",
		`  At most ${count(queue.maxAttempts, "attempt")} a task; a run that dies mid-attempt is picked up at most ${count(queue.maxRecoveries, "time")}.`,
		...queue.rules.map((rule) => `  ${rule.decision} ${rule.words} (${rule.code.file}, ${rule.code.symbol})`),
		`  The request check: at most ${count(queue.requestCheck.maxChecks, "check")} an attempt, ${count(queue.requestCheck.maxUnmet, "detail")} sent back at a time, ${number(queue.requestCheck.diffChars)} characters of the diff read.`,
		`  Stuck: ${queue.stuck.idleTurns} turns without a tool call, the same call ${queue.stuck.repeatedActions} times in a row, an A-B-A-B loop in the last ${queue.stuck.alternationWindow} calls, or the same error ${queue.stuck.repeatedErrors} times in ${queue.stuck.errorWindowTurns} turns.`,
		`  A plan holds 1 to ${queue.plan.maxTasks} tasks with at most ${queue.plan.maxDoneCriteria} done-criteria each; the planner sees the first ${number(queue.plan.filesShown)} tracked files.`,
		"",
		"Checks (D-09, D-10)",
		`  The gates, in order: ${checks.gates.join(", ")}.`,
		`  A task may change ${checks.scopeAllow.join(", ")}, except ${checks.scopeDeny.join(", ")}.`,
		`  A session reruns a failing gate up to ${count(checks.inSessionRetries, "time")}; a gate gets ${count(checks.gateTimeoutMinutes, "minute")}.`,
		`  Setup puts the build off when it would take setup past ${count(checks.setupGuardMinutes, "minute")}.`,
		"",
		"Budgets (D-08, D-80)",
		`  An attempt gets ${count(budgets.turnsPerAttempt, "turn")}, ${number(budgets.tokensPerAttempt)} tokens and ${count(ceilings.maxMinutesPerTask, "minute")}.`,
		`  The release's ceilings: ${ceilings.maxUsdPerTask === null ? "no spend ceiling" : `$${ceilings.maxUsdPerTask} an attempt`}, ${ceilings.maxSubagentDepth === null ? "no depth ceiling" : `sub-agents at most ${ceilings.maxSubagentDepth} deep`}, ${count(ceilings.maxMinutesPerTask, "minute")} an attempt.`,
		`  A first run proposes $${budgets.firstRunSpendCap.perTaskUsd} a task and $${budgets.firstRunSpendCap.perDayUsd} a day.`,
		"",
		"Memory (refine)",
		`  Learning mode: ${memory.learningMode}. Refine writes ${list(memory.refineKinds.map((kind) => REFINE_KIND_WORDS[kind] ?? kind))}.`,
		memory.autoRefine.enabled
			? `  Automatic refinement: every ${count(memory.autoRefine.everyTurns, "turn")}${memory.autoRefine.onCompact ? " and at compaction" : ""}, at most once in ${count(memory.autoRefine.cooldownMinutes, "minute")}.`
			: "  Automatic refinement: off.",
		"",
		"Tools",
		`  Built in: ${tools.builtIn.join(", ")}. A queue task also gets: ${tools.queueTask.join(", ") || "nothing"}.`,
		"",
		`Prompts (${arch.prompts.length})`,
		...arch.prompts.map(
			(prompt) =>
				`  ${prompt.id}: ${prompt.words} ${number(prompt.chars)} characters, ${shortHash(prompt.sha256)} (${prompt.file}, ${prompt.symbol})`,
		),
		"",
		`Skills shipped (${arch.skills.length})`,
		...arch.skills.map(
			(skill) => `  ${skill.name}: ${count(skill.files, "file")}, ${shortHash(skill.sha256)} (${skill.dir})`,
		),
		"",
		"Self model (D-91)",
		`  Relay says how well it does a kind of task once ${count(selfModel.minSamples, "task")} of that kind have finished on this computer; before that it says it does not know.`,
		"  What it cannot see yet:",
		...selfModel.blindSpots.map((spot) => `    ${spot.what}: ${spot.why}`),
		...adapterWords(arch),
		...workflowWords(arch),
		...metaWords(arch),
		...verifyWords(arch),
		...routerWords(arch),
		...limitsWords(arch),
	];
}

/** The meta-harness's limits across tasks (D-98, amended 25 Oct 2026), for a relay.arch that has them. */
function limitsWords({ limits }: RelayArch): string[] {
	if (!limits) return [];
	return [
		"",
		"Limits across tasks (D-98)",
		`  At most ${count(limits.e2bMachines, "E2B machine")} at once on this machine, every arm and check in E2B together; one that finds none free waits.`,
		`  At most ${count(limits.providerCalls.anthropic, "model call")} at once to Anthropic and ${count(limits.providerCalls.openai, "model call")} to OpenAI from the arms in E2B; a call that finds none free waits.`,
	];
}

/** The meta-harness's parts in a task's order, and its one switch (D-98 to D-103), for a relay.arch that has them. */
function metaWords({ meta }: RelayArch): string[] {
	if (!meta) return [];
	const names: Record<string, string> = {
		understand: "understand",
		route: "route",
		"run-arms": "run arms",
		"plan-budget": "plan budget",
		questions: "questions",
		verify: "verify",
		record: "record",
		lessons: "lessons",
	};
	return [
		"",
		"Meta-harness (D-98 to D-103)",
		`  ${meta.words}`,
		...meta.parts.map(
			(part) =>
				`  ${names[part.id] ?? part.id} (${part.decision}, ${part.switch ? `off with ${part.switch}=0` : `always, while the meta-harness is on`}): ${part.words}`,
		),
	];
}

/** How the meta-harness verifies and picks between attempts (D-99), for a relay.arch that has it. */
function verifyWords({ verify }: RelayArch): string[] {
	if (!verify) return [];
	return [
		"",
		"Verifying attempts (D-99)",
		`  The verifier's model calls run on the ${verify.tier} tier and read ${number(verify.diffChars)} characters of each attempt's diff.`,
		`  A request is turned into at most ${count(verify.maxRequirements, "checkable requirement")}.`,
		`  When no attempt passes every check, one with at most ${count(verify.repairMaxFailures, "failed check")} gets one repair try.`,
		...(verify.sandboxCheckUsd === undefined
			? []
			: [
					`  A check in a sandbox that bills by the second is held at $${verify.sandboxCheckUsd} before it runs, then at what the machine's last check cost.`,
				]),
	];
}

/** The meta-harness's router (D-101), for a relay.arch that has it. */
function routerWords({ router, selfModel }: RelayArch): string[] {
	if (!router) return [];
	const names: Record<string, string> = { relay: "Relay", "claude-code": "Claude Code", codex: "Codex" };
	const arm = (each: { harness: string; strategy: string }) =>
		`${names[each.harness] ?? each.harness}${each.strategy === "direct" ? "" : ` (${each.strategy})`}`;
	return [
		"",
		"Router (D-101)",
		"  Which arms a task starts with until this repository's outcomes say otherwise, first match wins:",
		...router.table.map(
			(row) =>
				`    ${row.id}: ${list(row.difficulty)}${row.kinds ? ` ${list(row.kinds)}` : ""} tasks${rowRepositoryWords(row)} get ${list(
					row.arms.map((each) =>
						each.otherwise
							? `${arm(each)}, else ${arm(each.otherwise)}`
							: each.optional
								? `${arm(each)} (only when it can be used)`
								: arm(each),
					),
				)}. ${row.words}`,
		),
		`  Once a set of arms has ${count(selfModel.minSamples, "result")} on a kind and difficulty here, the one that proved the most within the budget is used; a dearer one must do ${percent(router.minGain)} better.`,
		...(router.repoSizes
			? [
					`  Tasks are also grouped by the repository's main language and size, and the finest group with ${count(selfModel.minSamples, "result")} chooses. A repository is medium from ${count(router.repoSizes.medium.files, "file")} or ${count(router.repoSizes.medium.lines, "line")}, large from ${count(router.repoSizes.large.files, "file")} or ${count(router.repoSizes.large.lines, "line")}, vendored and generated folders left out.`,
				]
			: []),
		`  A proven result counts ${router.values.proven}; merged ${router.values.merged}, merged after edits ${router.values.mergedAfterEdits}, closed ${router.values.closed}, reverted ${router.values.reverted}. An imported benchmark result counts ${percent(router.sharedWeight)} of one from here.`,
		`  ${percent(router.verifierShare)} of a task's budget is kept for checking; the arms split the rest, at least $${router.minArmUsd} each.`,
		...(router.exploreShare
			? [
					`  On ${percent(router.exploreShare)} of tasks, chosen by the task's id, one arm is added or swapped for a set with too few results here, to learn about it; never on a task worked one attempt at a time or too small for the extra arm.`,
				]
			: []),
		`  Harnesses that won on Relay's exam: ${router.provenHarnesses.length > 0 ? router.provenHarnesses.map((each) => `${names[each.harness] ?? each.harness} (${each.evidence})`).join("; ") : "none"}.`,
		...(router.startingHarnesses && router.startingHarnesses.length > 0
			? [
					`  Started by the table once installed and signed in here: ${router.startingHarnesses.map((each) => `${names[each.harness] ?? each.harness} (${each.why})`).join("; ")}.`,
				]
			: []),
		`  The background service relearns on "${router.learnSchedule}".`,
	];
}

/** " in Python or Go repositories", " in large repositories": what a router row names of the repository, when it does. */
function rowRepositoryWords(row: { languages?: string[]; sizes?: string[] }): string {
	if (!row.languages && !row.sizes) return "";
	const sizes = row.sizes ? `${list(row.sizes)} ` : "";
	return ` in ${sizes}${row.languages ? `${list(row.languages)} ` : ""}repositories`;
}

/** Saved workflows' limits and templates (D-97), for a relay.arch that has them. */
function workflowWords({ workflows }: RelayArch): string[] {
	if (!workflows) return [];
	const { limits } = workflows;
	return [
		"",
		"Saved workflows (D-97)",
		`  A run spends at most $${limits.maxRunUsd} and adds at most ${count(limits.maxTasks, "task")}; a task's attempt has at most ${count(limits.maxTurns, "turn")}.`,
		`  After ${count(limits.improveAfterRuns, "finished run")} of one version of a workflow, Relay may propose a change to it, never past these limits, and only the person's Keep applies it.`,
		`  An issue-label workflow looks for new issues ${limits.defaultPoll} unless its file says otherwise.`,
		"  Templates (the central loop may change these, never a person's own files):",
		...workflows.templates.map(
			(template) => `    ${template.name}: ${template.words} ${template.trigger}, ${shortHash(template.sha256)}`,
		),
	];
}

/** The adapter's rules (D-92), for a relay.arch that has them. */
function adapterWords({ adapter }: RelayArch): string[] {
	if (!adapter) return [];
	const checks = [
		adapter.checks.requestCheck ? "the request check" : undefined,
		adapter.checks.deciderAtDone ? "the Decider's look at done" : undefined,
	].filter((check): check is string => check !== undefined);
	return [
		"",
		"Adapter (D-92)",
		`  With too little evidence a queue task is ${adapter.plan === "checked" ? "a checked plan" : "a single run"} on the table's tier, with ${checks.length > 0 ? list(checks) : "no optional checks"}.`,
		`  Tasks of a kind that passed less than ${percent(adapter.lowPassRate)} of the time on fast here move to strong; under that on their tier, the worker checks its plan first.`,
		`  A small low-risk task of a kind that passed ${percent(adapter.highPassRate)} of the time or more skips the Decider's look at done.`,
		`  When tasks like it cost ${percent(adapter.tightBudgetShare)} of the task's limit or more, its sub-agents go one level deep.`,
	];
}

/** What changed from `before` to `after`, one line each; empty when nothing did. */
export function diffArch(before: RelayArch, after: RelayArch): string[] {
	const lines: string[] = [];
	walk(before, after, [], lines);
	return lines;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Fields of the file itself: the version and hash lines say them, so the walk passes them over. */
const FILE_FIELDS = new Set(["$schema", "$comment", "version", "hash"]);

/** Plain names for the fields a diff names most. Anything else is named by its path in the file. */
const LABELS: Record<string, string> = {
	prompts: "Prompt",
	skills: "Skill",
	topology: "Agent",
	"queue.rules": "Queue rule",
	"routing.suitability": "Suitability row",
	"selfModel.blindSpots": "Blind spot",
	"routing.tiers.decider": "The Decider's models",
	"routing.tiers.strong": "The strong tier's models",
	"routing.tiers.fast": "The fast tier's models",
	"routing.deciderShare": "The Decider's share of the spend cap",
	"routing.refusalHoldHours": "Hours a refused model is set aside",
	"routing.newSessionsPlan": "A new session starts on the Decider's tier",
	"subAgents.maxDepth": "How deep sub-agents nest",
	"subAgents.childTier": "The tier a child runs on",
	"queue.maxAttempts": "Attempts a task",
	"queue.maxRecoveries": "Recoveries an attempt",
	"checks.gates": "The gates",
	"budgets.turnsPerAttempt": "Turns an attempt",
	"budgets.tokensPerAttempt": "Tokens an attempt",
	"selfModel.minSamples": "Finished tasks before Relay says how well it does a kind",
	adapter: "The adapter's rules",
	workflows: "Saved workflows",
	"workflows.templates": "Workflow template",
	"workflows.limits.maxRunUsd": "The most a workflow run may spend",
	"workflows.limits.improveAfterRuns": "Finished runs before Relay proposes a change to a workflow",
	router: "The router's rules",
	"router.table": "The router's starting table",
	"router.verifierShare": "The share of a task's budget kept for checking its arms",
	"router.minArmUsd": "The least an arm is given",
	"router.exploreShare": "The share of tasks that also try a set of arms with too few results",
	"router.repoSizes": "Where a repository becomes medium and large",
	"router.minGain": "How much better a dearer set of arms must do",
	"router.sharedWeight": "What an imported benchmark result counts for",
	"router.provenHarnesses": "Harnesses that won on Relay's exam",
	"router.startingHarnesses": "Harnesses the starting table starts once installed and signed in",
	"router.learnSchedule": "When the router relearns",
	"adapter.lowPassRate": "The pass rate below which the adapter moves a task up",
	"adapter.highPassRate": "The pass rate from which the adapter skips the Decider's look at done",
	"adapter.tightBudgetShare": "The share of a task's limit that makes its budget tight",
	"adapter.plan": "A task's plan without evidence",
	"adapter.checks": "A task's optional checks without evidence",
	meta: "The meta-harness",
	"meta.switch": "The meta-harness's switch",
	"meta.words": "The meta-harness's one-switch rule",
	"meta.parts": "Meta-harness part",
	verify: "How the meta-harness verifies attempts",
	"verify.tier": "The tier the verifier runs on",
	"verify.maxRequirements": "The most requirements a request is turned into",
	"verify.repairMaxFailures": "The most failed checks an attempt may have for the repair try",
	"verify.diffChars": "Characters of each attempt's diff the verifier reads",
	"verify.sandboxCheckUsd": "What a sandbox check is held at before it runs",
	limits: "The meta-harness's limits across tasks",
	"limits.e2bMachines": "The most E2B machines at once",
	"limits.providerCalls": "The most model calls at once to each provider",
	"limits.providerCalls.anthropic": "The most model calls at once to Anthropic",
	"limits.providerCalls.openai": "The most model calls at once to OpenAI",
};

/** Lists of entries matched by a key rather than by place, so an insertion reads as one added entry. */
const KEYED: Record<string, string> = {
	prompts: "id",
	skills: "name",
	topology: "id",
	"queue.rules": "id",
	"routing.suitability": "id",
	"selfModel.blindSpots": "id",
	"router.table": "id",
	"meta.parts": "id",
};

function walk(before: unknown, after: unknown, path: string[], lines: string[]): void {
	if (path.length === 0) {
		const left = before as RelayArch;
		const right = after as RelayArch;
		if (left.version !== right.version || left.hash !== right.hash) {
			lines.push(
				`Version ${left.version} (${shortHash(left.hash)}) to version ${right.version} (${shortHash(right.hash)}).`,
			);
		}
		const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].filter((key) => !FILE_FIELDS.has(key));
		for (const key of keys) {
			walk((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], [key], lines);
		}
		return;
	}
	const at = path.join(".");
	const keyName = KEYED[at];
	if (keyName && Array.isArray(before) && Array.isArray(after)) {
		diffKeyed(before as Record<string, Json>[], after as Record<string, Json>[], keyName, at, lines);
		return;
	}
	if (isObject(before) && isObject(after)) {
		for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])]) {
			walk(before[key], after[key], [...path, key], lines);
		}
		return;
	}
	if (JSON.stringify(before) === JSON.stringify(after)) return;
	lines.push(`${LABELS[at] ?? at}: ${shown(before)} before, ${shown(after)} now.`);
}

function diffKeyed(
	before: Record<string, Json>[],
	after: Record<string, Json>[],
	keyName: string,
	at: string,
	lines: string[],
): void {
	const label = LABELS[at] ?? at;
	const keyOf = (entry: Record<string, Json>) => String(entry[keyName]);
	const old = new Map(before.map((entry) => [keyOf(entry), entry]));
	const now = new Map(after.map((entry) => [keyOf(entry), entry]));
	for (const [key, entry] of old) {
		if (!now.has(key)) lines.push(`${label} ${key} removed${entryWords(entry)}.`);
	}
	for (const [key, entry] of now) {
		const was = old.get(key);
		if (!was) {
			lines.push(`${label} ${key} added${entryWords(entry)}.`);
			continue;
		}
		const changed = [...new Set([...Object.keys(was), ...Object.keys(entry)])].filter(
			(field) => JSON.stringify(was[field]) !== JSON.stringify(entry[field]),
		);
		if (changed.length === 0) continue;
		if (at === "prompts" || at === "skills" || at === "queue.rules") {
			const sizes =
				typeof was.chars === "number" && typeof entry.chars === "number" && was.chars !== entry.chars
					? `, ${number(was.chars)} to ${number(entry.chars)} characters`
					: "";
			const moved = changed.filter((field) => field !== "sha256" && field !== "chars" && field !== "files");
			lines.push(
				`${label} ${key} changed${changed.includes("sha256") ? ` (${shortHash(String(was.sha256))} to ${shortHash(String(entry.sha256))}${sizes})` : ""}${moved.length > 0 ? `: ${moved.map((field) => `${field} ${shown(was[field])} before, ${shown(entry[field])} now`).join("; ")}` : ""}.`,
			);
			continue;
		}
		lines.push(
			`${label} ${key} changed: ${changed.map((field) => `${field} ${shown(was[field])} before, ${shown(entry[field])} now`).join("; ")}.`,
		);
	}
	const order = (list: Record<string, Json>[]) => list.map(keyOf).filter((key) => old.has(key) && now.has(key));
	if (at === "routing.suitability" && JSON.stringify(order(before)) !== JSON.stringify(order(after))) {
		lines.push(`${label}s reordered: ${order(before).join(", ")} before, ${order(after).join(", ")} now.`);
	}
}

function entryWords(entry: Record<string, Json>): string {
	const words = entry.words ?? entry.what;
	return typeof words === "string" ? `: ${words.replace(/\.$/u, "")}` : "";
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function shown(value: unknown): string {
	if (value === undefined) return "not set";
	if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
		return value.length > 0 ? value.join(", ") : "none";
	}
	return typeof value === "string" ? value : JSON.stringify(value);
}

function models(names: readonly string[]): string {
	const [first, ...rest] = [...new Set(names.map(shortModelName))];
	return rest.length > 0 ? `${first}, then ${rest.join(", ")}` : (first ?? "none");
}

function suitabilityWords(row: RelayArch["routing"]["suitability"][number]): string {
	const conditions = row.when.map((condition) =>
		[
			condition.size ? `size ${condition.size.join(" or ")}` : undefined,
			condition.risk ? `${condition.risk.join(" or ")} risk` : undefined,
			condition.kind ? `kind ${condition.kind.join(" or ")}` : undefined,
			condition.crossFile === undefined ? undefined : condition.crossFile ? "across files" : "one file",
			condition.singleLanguage === undefined
				? undefined
				: condition.singleLanguage
					? "one language"
					: "several languages",
			condition.testsExist === undefined ? undefined : condition.testsExist ? "with tests" : "no tests yet",
		]
			.filter((part) => part !== undefined)
			.join(", "),
	);
	return `${row.id}: ${conditions.join(", or ")} goes to ${row.tier}${row.reviewAtDone ? ", and the Decider reviews it at done" : ""}`;
}

const REFINE_KIND_WORDS: Record<string, string> = {
	prompt: "prompt notes",
	memory: "memories",
	skill: "skills",
	subagent: "subagents",
};

function list(items: readonly string[]): string {
	if (items.length <= 1) return items.join("");
	return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function count(value: number, unit: string): string {
	return `${number(value)} ${value === 1 ? unit : `${unit}s`}`;
}

function number(value: number): string {
	return value.toLocaleString("en-US");
}

function percent(share: number): string {
	return `${Math.round(share * 1000) / 10}%`;
}
