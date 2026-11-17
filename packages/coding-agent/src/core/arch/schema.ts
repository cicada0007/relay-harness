/**
 * The shape of relay.arch (D-91): Relay's own composition, one versioned file at the harness's root (`relay.arch.json`).
 *
 * Two kinds of field. "Set here" fields are read by the code from relay.arch, so changing the file changes Relay. "Read
 * from the code" fields are written by the generator (`npm run arch`) from what the code holds, and the checker fails when
 * they differ, naming where in the code the value lives. Each field's description says which it is.
 *
 * The JSON Schema beside the file (`relay.arch.schema.json`) is this one, written by the generator.
 */

import { type Static, Type } from "typebox";

const SET_HERE = "Set here: Relay reads this value from relay.arch.";
const FROM_CODE = "Read from the code: the generator writes it, and the checker fails when the code says otherwise.";
/** The router's values the central improvement loop's routing lane may propose changes to (D-101, amended 25 Oct 2026). */
const ROUTING_LANE = "The central improvement loop's routing lane may propose a change to it.";

const Tier = Type.Union([Type.Literal("strong"), Type.Literal("fast")]);
const Size = Type.Union([Type.Literal("S"), Type.Literal("M"), Type.Literal("L")]);
const Risk = Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")]);
const Kind = Type.Union([Type.Literal("code"), Type.Literal("tests"), Type.Literal("research")]);

/** Where in the code a value or a rule lives. */
const CodeRef = Type.Object(
	{
		file: Type.String({ description: "Path from the harness's root." }),
		symbol: Type.String({ description: "The constant or function that holds it." }),
	},
	{ additionalProperties: false },
);

const Prompt = Type.Object(
	{
		id: Type.String(),
		words: Type.String({ description: "What the prompt is for, in plain words." }),
		file: Type.String(),
		symbol: Type.String(),
		chars: Type.Integer({ minimum: 0 }),
		sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
	},
	{
		additionalProperties: false,
		description: `${FROM_CODE} The text as Relay sends it, or the source text when unexported.`,
	},
);

const Skill = Type.Object(
	{
		name: Type.String(),
		dir: Type.String(),
		files: Type.Integer({ minimum: 1 }),
		sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
	},
	{ additionalProperties: false, description: FROM_CODE },
);

const Condition = Type.Object(
	{
		size: Type.Optional(Type.Array(Size)),
		risk: Type.Optional(Type.Array(Risk)),
		kind: Type.Optional(Type.Array(Kind)),
		crossFile: Type.Optional(Type.Boolean()),
		singleLanguage: Type.Optional(Type.Boolean()),
		testsExist: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

const SuitabilityRow = Type.Object(
	{
		id: Type.String(),
		when: Type.Array(Condition, { minItems: 1 }),
		tier: Tier,
		reviewAtDone: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

const Rule = Type.Object(
	{
		id: Type.String(),
		decision: Type.String({ pattern: "^D-\\d+$" }),
		words: Type.String(),
		code: CodeRef,
		sha256: Type.String({
			pattern: "^[0-9a-f]{64}$",
			description: `${FROM_CODE} The source text of the code that carries the rule, so a change to it is seen.`,
		}),
	},
	{ additionalProperties: false },
);

const Role = Type.Object(
	{
		id: Type.String(),
		words: Type.String(),
		runsOn: Type.String({ description: "The tier or model it runs on." }),
		prompts: Type.Array(Type.String(), { description: "Ids of the prompts it is given." }),
	},
	{ additionalProperties: false },
);

const BlindSpot = Type.Object(
	{
		id: Type.String(),
		what: Type.String(),
		why: Type.String(),
	},
	{ additionalProperties: false },
);

/** A Relay model, by its roster slug (D-117). */
const RelaySlug = Type.String({ minLength: 1, pattern: "^[a-z0-9][a-z0-9.-]*$" });

/** Who codes, tries again and reviews a task of one difficulty on Relay models (D-117). */
const RelayModelsRow = Type.Object(
	{
		coder: RelaySlug,
		retry: RelaySlug,
		reviewer: Type.Array(RelaySlug, {
			minItems: 1,
			description: "In order: the first this account may use whose family is not the family of the code it reviews.",
		}),

		reviewerByKind: Type.Optional(
			Type.Record(Type.String(), Type.Array(RelaySlug, { minItems: 1 }), {
				description:
					"A kind of task's own reviewers, in the same order rule, where it differs (a refactor's, D-119).",
			}),
		),
	},
	{ additionalProperties: false },
);

const RelayModelsRows = Type.Object(
	{ easy: RelayModelsRow, medium: RelayModelsRow, hard: RelayModelsRow },
	{ additionalProperties: false },
);

/** The meta-harness's shapes (core/meta/types.ts), as the router's table names them (D-101). */
const Harness = Type.Union([Type.Literal("relay"), Type.Literal("claude-code"), Type.Literal("codex")]);
const ArmStrategy = Type.Union([Type.Literal("direct"), Type.Literal("reproduce-first"), Type.Literal("plan-first")]);
const TaskKind = Type.Union([
	Type.Literal("bug"),
	Type.Literal("feature"),
	Type.Literal("refactor"),
	Type.Literal("test"),
	Type.Literal("docs"),
	Type.Literal("chore"),
	Type.Literal("other"),
]);
const Difficulty = Type.Union([Type.Literal("easy"), Type.Literal("medium"), Type.Literal("hard")]);
/** How big a repository is, as Understand buckets it (D-100, amended 25 Oct 2026). */
const RepoSizeBucket = Type.Union([Type.Literal("small"), Type.Literal("medium"), Type.Literal("large")]);
const RepoSizeEdge = Type.Object(
	{
		files: Type.Integer({ minimum: 1, description: "Tracked files, vendored and generated folders left out." }),
		lines: Type.Integer({ minimum: 1, description: "Their lines of text." }),
	},
	{ additionalProperties: false },
);

const RouterArm = Type.Object(
	{
		harness: Harness,
		strategy: ArmStrategy,
		otherwise: Type.Optional(
			Type.Object(
				{ harness: Harness, strategy: ArmStrategy },
				{
					additionalProperties: false,
					description: "The arm that takes this one's place when its harness cannot be used here.",
				},
			),
		),
		optional: Type.Optional(
			Type.Boolean({
				description:
					"Left out, not replaced, when its harness cannot be used here: the row's other arms work the task without it (D-101, amended 30 Oct 2026).",
			}),
		),
	},
	{ additionalProperties: false },
);

const RouterRow = Type.Object(
	{
		id: Type.String(),
		difficulty: Type.Array(Difficulty, { minItems: 1 }),
		kinds: Type.Optional(Type.Array(TaskKind, { minItems: 1, description: "Every kind when left out." })),
		languages: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				minItems: 1,
				description:
					"The repository's main language is one of these, as Understand names it (TypeScript, Python, Go, ...; any case). Every language when left out; a row that names languages never matches a task whose language is not known (D-101, amended 25 Oct 2026).",
			}),
		),
		sizes: Type.Optional(
			Type.Array(RepoSizeBucket, {
				minItems: 1,
				description:
					"The repository's size is one of these. Every size when left out; a row that names sizes never matches a task whose size is not known (D-101, amended 25 Oct 2026).",
			}),
		),
		arms: Type.Array(RouterArm, { minItems: 1 }),
		words: Type.String({ description: "Why, in plain words: the evidence behind the row." }),
	},
	{ additionalProperties: false },
);

/** One part of the meta-harness, as `core/meta/switch.ts` lists it (D-103). */
const MetaPart = Type.Object(
	{
		id: Type.Union([
			Type.Literal("understand"),
			Type.Literal("route"),
			Type.Literal("run-arms"),
			Type.Literal("plan-budget"),
			Type.Literal("questions"),
			Type.Literal("verify"),
			Type.Literal("record"),
			Type.Literal("lessons"),
		]),
		decision: Type.String({ pattern: "^D-\\d+$" }),
		switch: Type.Optional(
			Type.String({
				description:
					"The part's own variable, which can turn it off while the meta-harness is on. Absent: always on with it.",
			}),
		),
		words: Type.String({ description: "What the part does, in plain words." }),
		file: Type.String({ description: "Where the part is made, from the harness's root." }),
	},
	{ additionalProperties: false },
);

export const RelayArchSchema = Type.Object(
	{
		$schema: Type.Optional(Type.String()),
		$comment: Type.Optional(Type.String()),
		version: Type.Integer({
			minimum: 1,
			description: "Goes up by one each time the architecture changes. The generator moves it.",
		}),
		hash: Type.String({
			pattern: "^[0-9a-f]{64}$",
			description:
				"SHA-256 of everything below, as canonical JSON. The generator writes it; a file changed without a new version fails the check.",
		}),
		prompts: Type.Array(Prompt),
		skills: Type.Array(Skill),
		tools: Type.Object(
			{
				builtIn: Type.Array(Type.String(), { description: FROM_CODE }),
				queueTask: Type.Array(Type.String(), {
					description: `${FROM_CODE} Tools a queue task's session gets beside the built-in ones.`,
				}),
			},
			{ additionalProperties: false },
		),
		routing: Type.Object(
			{
				tiers: Type.Object(
					{
						decider: Type.Array(Type.String(), { minItems: 1 }),
						strong: Type.Array(Type.String(), { minItems: 1 }),
						fast: Type.Array(Type.String(), { minItems: 1 }),
					},
					{
						additionalProperties: false,
						description: `${SET_HERE} Each tier's models, best first (D-60).`,
					},
				),
				suitability: Type.Array(SuitabilityRow, {
					minItems: 1,
					description: `${SET_HERE} The default suitability table, first match wins (D-46).`,
				}),
				deciderShare: Type.Number({
					exclusiveMinimum: 0,
					maximum: 1,
					description: `${SET_HERE} The Decider's share of a run's spend cap (D-46).`,
				}),
				refusalHoldHours: Type.Number({
					exclusiveMinimum: 0,
					description: `${SET_HERE} How long a refused model the team chose is set aside (D-60, D-61).`,
				}),
				newSessionsPlan: Type.Boolean({
					description: `${FROM_CODE} A new session starts on the decider tier unless models.autoPlanner is false.`,
				}),
			},
			{ additionalProperties: false },
		),
		subAgents: Type.Object(
			{
				maxDepth: Type.Integer({
					minimum: 0,
					description: `${SET_HERE} How deep sub-agents may nest when nothing else sets it.`,
				}),
				childTier: Type.Union([Type.Literal("decider"), Tier], {
					description: `${SET_HERE} The tier a child runs on when its parent names none (D-60).`,
				}),
			},
			{ additionalProperties: false },
		),
		memory: Type.Object(
			{
				learningMode: Type.String({ description: `${FROM_CODE} What a session may do with what was learned.` }),
				refineKinds: Type.Array(Type.String(), { description: FROM_CODE }),
				autoRefine: Type.Object(
					{
						enabled: Type.Boolean(),
						everyTurns: Type.Integer({ minimum: 1 }),
						onCompact: Type.Boolean(),
						cooldownMinutes: Type.Number({ minimum: 0 }),
					},
					{ additionalProperties: false, description: FROM_CODE },
				),
			},
			{ additionalProperties: false },
		),
		queue: Type.Object(
			{
				maxAttempts: Type.Integer({ minimum: 1, description: `${FROM_CODE} One attempt and one retry (D-11).` }),
				maxRecoveries: Type.Integer({ minimum: 0, description: FROM_CODE }),
				requestCheck: Type.Object(
					{
						maxChecks: Type.Integer({ minimum: 0 }),
						maxUnmet: Type.Integer({ minimum: 1 }),
						diffChars: Type.Integer({ minimum: 1 }),
					},
					{ additionalProperties: false, description: `${SET_HERE} The request check's limits (D-75).` },
				),
				stuck: Type.Object(
					{
						idleTurns: Type.Integer({ minimum: 1 }),
						repeatedActions: Type.Integer({ minimum: 1 }),
						alternationWindow: Type.Integer({ minimum: 1 }),
						repeatedErrors: Type.Integer({ minimum: 1 }),
						errorWindowTurns: Type.Integer({ minimum: 1 }),
					},
					{ additionalProperties: false, description: `${SET_HERE} What counts as stuck (D-17, D-39, D-43).` },
				),
				plan: Type.Object(
					{
						maxTasks: Type.Integer({ minimum: 1 }),
						maxDoneCriteria: Type.Integer({ minimum: 1 }),
						filesShown: Type.Integer({ minimum: 0 }),
					},
					{ additionalProperties: false, description: `${FROM_CODE} A plan's limits (D-47).` },
				),
				rules: Type.Array(Rule, { description: "How the queue retries, parks and checks, each tied to its code." }),
			},
			{ additionalProperties: false },
		),
		checks: Type.Object(
			{
				gates: Type.Array(Type.String(), { description: `${FROM_CODE} The blueprint's gates, in order (D-09).` }),
				scopeAllow: Type.Array(Type.String(), { description: FROM_CODE }),
				scopeDeny: Type.Array(Type.String(), { description: `${FROM_CODE} (D-10)` }),
				inSessionRetries: Type.Integer({ minimum: 0, description: FROM_CODE }),
				gateTimeoutMinutes: Type.Number({ exclusiveMinimum: 0, description: FROM_CODE }),
				setupGuardMinutes: Type.Number({ exclusiveMinimum: 0, description: `${FROM_CODE} (D-09, REPO-03)` }),
			},
			{ additionalProperties: false },
		),
		budgets: Type.Object(
			{
				turnsPerAttempt: Type.Integer({ minimum: 1, description: `${FROM_CODE} (D-08)` }),
				tokensPerAttempt: Type.Integer({ minimum: 1, description: FROM_CODE }),
				firstRunSpendCap: Type.Object(
					{ perTaskUsd: Type.Number(), perDayUsd: Type.Number() },
					{ additionalProperties: false, description: `${FROM_CODE} (D-08, D-64)` },
				),
				releaseCeilings: Type.Object(
					{
						maxUsdPerTask: Type.Union([Type.Number(), Type.Null()]),
						maxMinutesPerTask: Type.Number(),
						maxSubagentDepth: Type.Union([Type.Integer(), Type.Null()]),
						egress: Type.Null(),
					},
					{
						additionalProperties: false,
						description: `${FROM_CODE} scripts/release-ceilings.json, compiled into the signed release (D-80).`,
					},
				),
			},
			{ additionalProperties: false },
		),
		adapter: Type.Optional(
			Type.Object(
				{
					lowPassRate: Type.Number({
						exclusiveMinimum: 0,
						maximum: 1,
						description: `${SET_HERE} Below this share passed on a tier, tasks like it move up from fast and plan first (D-92).`,
					}),
					highPassRate: Type.Number({
						exclusiveMinimum: 0,
						maximum: 1,
						description: `${SET_HERE} At or above this share passed, a small low-risk task skips the Decider's look at done (D-92).`,
					}),
					tightBudgetShare: Type.Number({
						exclusiveMinimum: 0,
						maximum: 1,
						description: `${SET_HERE} When tasks like it cost this share of the task's limit or more, its sub-agents go one level deep (D-92).`,
					}),
					plan: Type.Union([Type.Literal("single"), Type.Literal("checked")], {
						description: `${SET_HERE} A task's plan when there is too little evidence: a single run, or a checked plan (D-92).`,
					}),
					checks: Type.Object(
						{
							requestCheck: Type.Boolean(),
							deciderAtDone: Type.Boolean(),
						},
						{
							additionalProperties: false,
							description: `${SET_HERE} The optional checks a task runs when there is too little evidence (D-92).`,
						},
					),
				},
				{
					additionalProperties: false,
					description:
						"How the adapter fits each queue task (D-92). Every relay.arch from version 3 on has it; an older one, read by relay arch diff, does not.",
				},
			),
		),
		workflows: Type.Optional(
			Type.Object(
				{
					limits: Type.Object(
						{
							maxRunUsd: Type.Number({
								exclusiveMinimum: 0,
								description: "The most one run may spend, in US dollars.",
							}),
							minRunUsd: Type.Number({
								exclusiveMinimum: 0,
								description: "The least an improvement may lower a run's budget to, in US dollars.",
							}),
							maxTurns: Type.Integer({
								minimum: 1,
								description: "The most turns a task's attempt may be given.",
							}),
							minTurns: Type.Integer({ minimum: 1, description: "The fewest turns an improvement may leave." }),
							maxTasks: Type.Integer({ minimum: 1, description: "The most tasks one run may add." }),
							improveAfterRuns: Type.Integer({
								minimum: 1,
								description:
									"Finished runs of one version of a workflow before Relay may propose a change to it.",
							}),
							defaultPoll: Type.String({
								description:
									"How often an issue-label workflow looks for new issues when its file does not say.",
							}),
						},
						{
							additionalProperties: false,
							description: `${SET_HERE} What every workflow, and every change Relay proposes to one, is held to (D-97).`,
						},
					),
					templates: Type.Array(
						Type.Object(
							{
								name: Type.String(),
								trigger: Type.Union([
									Type.Literal("manual"),
									Type.Literal("schedule"),
									Type.Literal("issue-label"),
								]),
								words: Type.String(),
								file: Type.String(),
								symbol: Type.String(),
								chars: Type.Integer({ minimum: 0 }),
								sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
							},
							{ additionalProperties: false },
						),
						{
							description: `${FROM_CODE} The built-in workflow templates. The central improvement loop may propose changes to these; a person's own workflow files are theirs, changed only by their Keep.`,
						},
					),
				},
				{
					additionalProperties: false,
					description:
						"Saved workflows (D-97). Every relay.arch from the version that added them has it; an older one, read by relay arch diff, does not.",
				},
			),
		),
		verify: Type.Optional(
			Type.Object(
				{
					tier: Type.Union([Type.Literal("decider"), Tier], {
						description: `${SET_HERE} The tier the meta-harness verifier's model calls run on (D-99).`,
					}),
					maxRequirements: Type.Integer({
						minimum: 1,
						description: `${SET_HERE} The most checkable requirements a request is turned into (D-99).`,
					}),
					repairMaxFailures: Type.Integer({
						minimum: 1,
						description: `${SET_HERE} The most failed checks an attempt may have and still get the one repair try (D-99).`,
					}),
					diffChars: Type.Integer({
						minimum: 1,
						description: `${SET_HERE} How much of each attempt's diff the verifier's model calls read (D-99).`,
					}),
					sandboxCheckUsd: Type.Optional(
						Type.Number({
							exclusiveMinimum: 0,
							description: `${SET_HERE} What one check in a sandbox that bills by the second is held at before it runs, until the check machine has run one (D-99, amended 25 Oct 2026). A relay.arch from before it has none.`,
						}),
					),
				},
				{
					additionalProperties: false,
					description:
						"How the meta-harness verifies and picks between attempts (D-99). Every relay.arch from the version that added it has it; an older one, read by relay arch diff, does not.",
				},
			),
		),
		router: Type.Optional(
			Type.Object(
				{
					table: Type.Array(RouterRow, {
						minItems: 1,
						description: `${SET_HERE} The arms a task starts with until this repository's own outcomes say otherwise, first match wins (D-101). ${ROUTING_LANE}`,
					}),
					verifierShare: Type.Number({
						minimum: 0,
						exclusiveMaximum: 1,
						description: `${SET_HERE} The share of a task's budget kept for checking the arms' results; the arms split the rest (D-101). ${ROUTING_LANE}`,
					}),
					minArmUsd: Type.Number({
						exclusiveMinimum: 0,
						description: `${SET_HERE} The least an arm is given, in US dollars: a task too small for two arms gets one (D-101). ${ROUTING_LANE}`,
					}),
					exploreShare: Type.Optional(
						Type.Number({
							minimum: 0,
							maximum: 1,
							description: `${SET_HERE} The share of tasks on which the router also tries a set of arms with too few results here, to learn about it, chosen by the task's id: never a task worked one attempt at a time, nor one whose budget cannot give the extra arm its least with the checks' share kept (D-101, amended 25 Oct 2026). Every relay.arch from the version that added it has it; an older one, read by relay arch diff, does not.`,
						}),
					),
					repoSizes: Type.Optional(
						Type.Object(
							{ medium: RepoSizeEdge, large: RepoSizeEdge },
							{
								additionalProperties: false,
								description: `${SET_HERE} Where a repository stops being small and where it becomes large, as Understand sizes it for the router's table and its learning: medium from either of medium's edges, large from either of large's (D-100, D-101, amended 25 Oct 2026). Every relay.arch from the version that added it has it; an older one, read by relay arch diff, does not.`,
							},
						),
					),
					minGain: Type.Number({
						minimum: 0,
						description: `${SET_HERE} How much better a dearer set of arms must have done here before Relay spends on it (D-101).`,
					}),
					sharedWeight: Type.Number({
						exclusiveMinimum: 0,
						maximum: 1,
						description: `${SET_HERE} What one result imported from Relay's benchmark runs counts for, beside one from this repository (D-101).`,
					}),
					values: Type.Object(
						{
							proven: Type.Number(),
							merged: Type.Number(),
							mergedAfterEdits: Type.Number(),
							closed: Type.Number(),
							reverted: Type.Number(),
						},
						{
							additionalProperties: false,
							description: `${SET_HERE} What a task's result counts for when the router learns: a verified and picked result, then by what became of its pull request (D-101).`,
						},
					),
					provenHarnesses: Type.Array(
						Type.Object({ harness: Harness, evidence: Type.String() }, { additionalProperties: false }),
						{
							description: `${SET_HERE} Harnesses beside Relay that have won on Relay's exam, with the evidence; any other is used only once the person allows it or imported benchmark results show it winning (D-101).`,
						},
					),
					startingHarnesses: Type.Optional(
						Type.Array(Type.Object({ harness: Harness, why: Type.String() }, { additionalProperties: false }), {
							description: `${SET_HERE} Harnesses beside Relay the starting table starts by itself once they are installed and signed in here, without the person allowing them or a win on Relay's exam, with why (D-101, amended 30 Oct 2026).`,
						}),
					),
					learnSchedule: Type.String({
						description: `${SET_HERE} When the background service rebuilds each repository's router table and writes the week's note, as relay schedule reads a cron (D-101).`,
					}),
					relayModels: Type.Optional(
						Type.Object(
							{
								picks: RelayModelsRows,
								free: Type.Optional(
									Type.Partial(RelayModelsRows, {
										description: "Free plans' own rows, where they differ: Free plans use no frontier model.",
									}),
								),
								planner: Type.Array(RelaySlug, {
									minItems: 1,
									description: "Who plans a long request into pieces: the first this account may use.",
								}),
								finalCheck: Type.Array(RelaySlug, {
									minItems: 1,
									description:
										"Who checks the combined result against the whole request (D-115): the first of a family none of the pieces was written in.",
								}),
								chat: Type.Optional(
									Type.Array(RelaySlug, {
										minItems: 1,
										description: "Who answers in the chat: questions, explanations and small edits (D-119).",
									}),
								),
								helpers: Type.Array(RelaySlug, {
									minItems: 1,
									description:
										"Who does the small jobs inside a task (finding files, reading code, summaries, titles, commit messages, the request check).",
								}),
							},
							{
								additionalProperties: false,
								description: `${SET_HERE} Which Relay model does each job of a task, when Relay's own agent works on Relay models because the person has no model of their own (D-117). Every relay.arch from the version that added it has it; an older one, read by relay arch diff, does not. ${ROUTING_LANE}`,
							},
						),
					),
				},
				{
					additionalProperties: false,
					description:
						"The meta-harness's router (D-101). Every relay.arch from the version that added it has it; an older one, read by relay arch diff, does not.",
				},
			),
		),
		meta: Type.Optional(
			Type.Object(
				{
					switch: Type.String({
						description: `${FROM_CODE} The one variable a person turns the meta-harness on with (D-98, D-103).`,
					}),
					words: Type.String({ description: `${FROM_CODE} The one-switch rule, in plain words (D-103).` }),
					parts: Type.Array(MetaPart, {
						description: `${FROM_CODE} The meta-harness's parts in a task's order, each with the variable that can turn it off (D-103).`,
					}),
				},
				{
					additionalProperties: false,
					description:
						"The meta-harness's parts and its one switch (D-98 to D-103). Every relay.arch from the version that added it has it; an older one, read by relay arch diff, does not.",
				},
			),
		),
		limits: Type.Optional(
			Type.Object(
				{
					e2bMachines: Type.Integer({
						minimum: 1,
						description: `${SET_HERE} The most E2B machines the meta-harness runs at once on this machine, for every task and every repository together: each arm in E2B and each check in E2B takes one, and one that finds none free waits (D-98, amended 25 Oct 2026). E2B's Hobby plan runs 20 sandboxes at once, the plan D-89 assumes; the meta.machines setting changes it here.`,
					}),
					providerCalls: Type.Object(
						{
							anthropic: Type.Integer({ minimum: 1 }),
							openai: Type.Integer({ minimum: 1 }),
						},
						{
							additionalProperties: false,
							description: `${SET_HERE} The most model calls the arms in E2B make at once through the model proxy to each provider, for every task together, so parallel tasks stay within the person's rate limits; a call that finds none free waits (D-98, amended 25 Oct 2026). A starting choice, not a measured one; the meta.providerCalls setting changes it here.`,
						},
					),
				},
				{
					additionalProperties: false,
					description:
						"Limits across the meta-harness's tasks (D-98, amended 25 Oct 2026). Every relay.arch from the version that added them has them; an older one, read by relay arch diff, does not.",
				},
			),
		),
		topology: Type.Array(Role, { description: "Who does what, on which tier, with which prompts." }),
		selfModel: Type.Object(
			{
				minSamples: Type.Integer({
					minimum: 1,
					description: `${SET_HERE} Finished tasks of a kind before Relay says how well it does them.`,
				}),
				blindSpots: Type.Array(BlindSpot, { description: `${SET_HERE} What Relay knows it cannot measure yet.` }),
			},
			{ additionalProperties: false },
		),
	},
	{ additionalProperties: false, title: "relay.arch" },
);

export type RelayArch = Static<typeof RelayArchSchema>;
export type RelayArchPrompt = RelayArch["prompts"][number];
export type RelayArchRule = RelayArch["queue"]["rules"][number];
export type RelayArchBlindSpot = RelayArch["selfModel"]["blindSpots"][number];
export type RelayArchAdapter = NonNullable<RelayArch["adapter"]>;
export type RelayArchWorkflows = NonNullable<RelayArch["workflows"]>;
export type RelayArchVerify = NonNullable<RelayArch["verify"]>;
export type RelayArchRouter = NonNullable<RelayArch["router"]>;
export type RelayArchRouterRow = RelayArchRouter["table"][number];
export type RelayArchMeta = NonNullable<RelayArch["meta"]>;
export type RelayArchLimits = NonNullable<RelayArch["limits"]>;
