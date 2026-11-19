// Written by `npm run arch` (scripts/sync-relay-arch.ts) from relay.arch.json. Do not edit here: edit relay.arch.json (D-91).

import type { RelayArch } from "./schema.js";

export const RELAY_ARCH: RelayArch = {
	"$schema": "./relay.arch.schema.json",
	"$comment": "Relay's architecture as code (D-91). A value marked \"Set here\" in relay.arch.schema.json is read by Relay from this file: change it here, then run npm run arch. Every other value is read from the code by npm run arch: change it in the code. npm run arch records a new version whenever the architecture changed.",
	"version": 27,
	"hash": "427769498bd0716806c5682a334443277bd69fbb7c0f2ef2298de132ec11fbe8",
	"prompts": [
		{
			"id": "session.base",
			"words": "The system prompt of a top-level session, with the shipped skills installed.",
			"file": "packages/coding-agent/src/core/prompts/rlm.ts",
			"symbol": "buildRlmPrompt",
			"chars": 11861,
			"sha256": "fc0b0c2a3477f71cfb720c550a5a55357f8efa162e00a038ce034ff4b87144fb"
		},
		{
			"id": "session.child",
			"words": "The system prompt of a child agent one level down.",
			"file": "packages/coding-agent/src/core/prompts/rlm.ts",
			"symbol": "buildRlmPrompt",
			"chars": 11552,
			"sha256": "10cb4b718d064e4da66e0eda4e302c8a1ee10299fbdb7ed9f3c8f8268e565485"
		},
		{
			"id": "session.delegation",
			"words": "When and how a session hands work to sub-agents.",
			"file": "packages/coding-agent/src/core/prompts/rlm.ts",
			"symbol": "buildSubagentGuidance",
			"chars": 1295,
			"sha256": "85f7fa3fdc3b3cf145a2129e32e55d517e05f2670fdbac4a673ff7cef347a7fe"
		},
		{
			"id": "session.continue",
			"words": "What an autonomous session is told when it stops before its checks pass.",
			"file": "packages/coding-agent/src/core/autonomous.ts",
			"symbol": "DEFAULT_AUTONOMOUS_CONTINUATION_PROMPT",
			"chars": 481,
			"sha256": "b96eb2b0b4f81bc7b679334742e94f0e85a1b8a0cdfefa2ac8c24774dac70c2d"
		},
		{
			"id": "tool.ipython",
			"words": "The ipython tool as the model sees it: its description and parameters.",
			"file": "packages/coding-agent/src/core/tools/ipython.ts",
			"symbol": "createIpythonToolDefinition",
			"chars": 1193,
			"sha256": "b277ea2eda88d57ea1c48cf3872316d9cb644112861e6614c7d8fc6765f0bac9"
		},
		{
			"id": "tool.askDecider",
			"words": "The ask_decider tool a queue task gets when a Decider oversees it (D-48).",
			"file": "packages/coding-agent/src/core/queue/consults.ts",
			"symbol": "askDeciderTool",
			"chars": 528,
			"sha256": "5b99e0774208759feb690da16bf887a4add6615d165285ca132f9d66c69761fe"
		},
		{
			"id": "queue.plan",
			"words": "The Decider's instructions for planning a request into tasks (D-47).",
			"file": "packages/coding-agent/src/core/queue/decider.ts",
			"symbol": "PLAN_SYSTEM_PROMPT",
			"chars": 2678,
			"sha256": "c8f9621fe5cce3e6f564f847cb22ed4d3a070fe6d3a42b90bab80d8a53805295"
		},
		{
			"id": "queue.assess",
			"words": "The Decider's instructions for sizing a task added as text or from an issue (D-46).",
			"file": "packages/coding-agent/src/core/queue/decider.ts",
			"symbol": "ASSESS_SYSTEM_PROMPT",
			"chars": 1044,
			"sha256": "dadefa7a4f94c7eb9ab67e4aae6223f27e1190f6feaeeb82e8280fb868ef4afb"
		},
		{
			"id": "queue.attempt",
			"words": "A task's first prompt: the request, the task, where to work and what the checks are.",
			"file": "packages/coding-agent/src/core/queue/task-runner.ts",
			"symbol": "buildAttemptPrompt",
			"chars": 1305,
			"sha256": "5b8a82858b8dc4849a23beec0bc35244e7f7c5f49ea8316b45ca8863697e70da"
		},
		{
			"id": "queue.retry",
			"words": "A second attempt's prompt after a failed check (D-11).",
			"file": "packages/coding-agent/src/core/queue/task-runner.ts",
			"symbol": "buildAttemptPrompt",
			"chars": 1509,
			"sha256": "61de55bdc478780926b996aa74473d7e88ce78d567a9fa0f3a81ac5cce1db88e"
		},
		{
			"id": "queue.blockedRetry",
			"words": "A second attempt's prompt after the first wrote BLOCKED.md (D-74).",
			"file": "packages/coding-agent/src/core/queue/task-runner.ts",
			"symbol": "buildAttemptPrompt",
			"chars": 2001,
			"sha256": "2c0cbee486bf6fa59d64a2fdc489f90dd77c8f25e72f587b32945b7e172911f6"
		},
		{
			"id": "queue.handoff",
			"words": "The first prompt of a fresh session after a stuck one was stopped (D-43).",
			"file": "packages/coding-agent/src/core/queue/task-runner.ts",
			"symbol": "buildHandoffPrompt",
			"chars": 1749,
			"sha256": "637178bfc66d4cbbc7bb518ecdcd78f126b118f363d86b74b80cebe6bf6c42c8"
		},
		{
			"id": "queue.checkedPlan",
			"words": "What a task the adapter gave a checked plan is told: plan first, check the plan with the Decider (D-92).",
			"file": "packages/coding-agent/src/core/queue/task-runner.ts",
			"symbol": "checkedPlanText",
			"chars": 315,
			"sha256": "f8e0bde522a63be8581e60df1c37345a80269bc928bbbfef94d617e7ffa3973d"
		},
		{
			"id": "queue.consult",
			"words": "The Decider's instructions when a working session consults it (D-48).",
			"file": "packages/coding-agent/src/core/queue/decider.ts",
			"symbol": "CONSULT_SYSTEM_PROMPT",
			"chars": 950,
			"sha256": "0ed1ad95ab037e6934d2c6256ce025e8d0d3cff47a9bc06d79d6c3b2c789ffb5"
		},
		{
			"id": "queue.taskReview",
			"words": "The Decider's review of a task when it claims done (D-49).",
			"file": "packages/coding-agent/src/core/queue/decider.ts",
			"symbol": "TASK_REVIEW_SYSTEM_PROMPT",
			"chars": 1090,
			"sha256": "82aadefc7fcb33826393e582351bc6a68f9a232df2179d6e8dd0c0661259c596"
		},
		{
			"id": "queue.runReview",
			"words": "The Decider's review of a whole run (D-49).",
			"file": "packages/coding-agent/src/core/queue/decider.ts",
			"symbol": "RUN_REVIEW_SYSTEM_PROMPT",
			"chars": 732,
			"sha256": "48d3e35816920696968a60b2873ba0955457b4d05e99bde695696be96bff8bfe"
		},
		{
			"id": "queue.viability",
			"words": "Whether a stuck task can still be finished, asked of its own model (D-43).",
			"file": "packages/coding-agent/src/core/queue/unstick.ts",
			"symbol": "VIABILITY_SYSTEM_PROMPT",
			"chars": 443,
			"sha256": "d8bab93f7e26713459efedbdf5c25d4af9de6ac3a338d0cfeedda3e44eb08d34"
		},
		{
			"id": "queue.requestCheck",
			"words": "The check of a claim of done against the request (D-75), which the verifier also asks of every attempt (D-115).",
			"file": "packages/coding-agent/src/core/queue/request-check.ts",
			"symbol": "REQUEST_CHECK_SYSTEM_PROMPT",
			"chars": 1589,
			"sha256": "e23949516846e701818bb415848c2635da0d6a4264d0205cf67ac352685563d8"
		},
		{
			"id": "queue.finalCheck",
			"words": "The one check of a planned request's combined result against the whole request, before a run's final summary (D-115).",
			"file": "packages/coding-agent/src/core/queue/final-check.ts",
			"symbol": "FINAL_CHECK_SYSTEM_PROMPT",
			"chars": 1837,
			"sha256": "fae290beea419c4fd725a60416090b6d424b15dd33dc5df19e7f0a63d2202e48"
		},
		{
			"id": "setup.proposals",
			"words": "Setup's request for the commands a repository's files do not name (D-09, REPO-05).",
			"file": "packages/coding-agent/src/core/queue/decider.ts",
			"symbol": "SETUP_PROPOSALS_SYSTEM_PROMPT",
			"chars": 1764,
			"sha256": "0b0fafcf9a6c4a10188b0c08fa53cf08136789794d3ec32a6286bb5859351f76"
		},
		{
			"id": "setup.fix",
			"words": "Setup's request for one fix to a command that failed (D-09, REPO-05).",
			"file": "packages/coding-agent/src/core/queue/decider.ts",
			"symbol": "SETUP_FIX_SYSTEM_PROMPT",
			"chars": 1511,
			"sha256": "a19ffccfb9c683d854b6e597eb6364f18232cdb5ca292c199543e79de147a97b"
		},
		{
			"id": "understand.classify",
			"words": "Understand's question about a task's kind and difficulty, asked only when its rules are not sure (D-100).",
			"file": "packages/coding-agent/src/core/meta/understand/model.ts",
			"symbol": "CLASSIFY_SYSTEM_PROMPT",
			"chars": 797,
			"sha256": "4d8359157df19547c29e0b719cacabf870339996be8d0329dbc07cf805752299"
		},
		{
			"id": "understand.requirements",
			"words": "Understand's requirements for a task, R1 to Rn with what it assumed, written before any arm starts; the verifier holds every attempt to them (D-100, amended 30 Oct 2026).",
			"file": "packages/coding-agent/src/core/meta/understand/contract.ts",
			"symbol": "CONTRACT_SYSTEM_PROMPT",
			"chars": 1638,
			"sha256": "4c4bde4afb495a948df5f81ca4c47f964a7ecb1cef512f15208291832e588f5a"
		},
		{
			"id": "understand.repair",
			"words": "Understand's one repair of a setup that failed in a clean machine (D-100).",
			"file": "packages/coding-agent/src/core/meta/understand/model.ts",
			"symbol": "REPAIR_SYSTEM_PROMPT",
			"chars": 2122,
			"sha256": "e5b01a1a13eb9996868445789e5ecd202164e75d67ae73cee0ff4a7c1ad30883"
		},
		{
			"id": "refine.refine",
			"words": "Refine's instructions for turning a session into prompt notes, memories, skills and subagents.",
			"file": "packages/coding-agent/src/core/refinement/refinement.ts",
			"symbol": "REFINEMENT_SYSTEM_PROMPT",
			"chars": 4896,
			"sha256": "4aba73e24329d5253874dfd4efd205388edafbd616445a37be265fa14acb2bd7"
		},
		{
			"id": "refine.review",
			"words": "Whether a checkpoint is worth refining, asked before automatic refinement runs.",
			"file": "packages/coding-agent/src/core/refinement/refinement.ts",
			"symbol": "AUTO_REFINE_REVIEW_SYSTEM_PROMPT",
			"chars": 635,
			"sha256": "6098b9e6ad632b95c014f66772a91470441cd0b92befc3f152937c406a107651"
		},
		{
			"id": "compaction.system",
			"words": "The summarizer's role when a long session is compacted.",
			"file": "packages/coding-agent/src/core/compaction/utils.ts",
			"symbol": "SUMMARIZATION_SYSTEM_PROMPT",
			"chars": 317,
			"sha256": "78c24210d5ba3e2fbcb8b13289c2488d52f3d5317fe5bfc4055dfc126e4b8570"
		},
		{
			"id": "compaction.summary",
			"words": "The format of a compaction summary.",
			"file": "packages/coding-agent/src/core/compaction/compaction.ts",
			"symbol": "SUMMARIZATION_PROMPT",
			"chars": 879,
			"sha256": "9b00aa68df1a64279bc36e9093367f638701d48ec82e3d08436f65092a515f9b"
		},
		{
			"id": "compaction.update",
			"words": "How a later compaction folds new messages into the last summary.",
			"file": "packages/coding-agent/src/core/compaction/compaction.ts",
			"symbol": "UPDATE_SUMMARIZATION_PROMPT",
			"chars": 1257,
			"sha256": "240c52982209146eae47d73c7172f6ba1dab60f44520bcb6a6ec1a883fef2ec7"
		},
		{
			"id": "compaction.branch",
			"words": "The summary of a branch of the conversation left behind.",
			"file": "packages/coding-agent/src/core/compaction/branch-summarization.ts",
			"symbol": "BRANCH_SUMMARY_PROMPT",
			"chars": 689,
			"sha256": "76cf34f4204cc5465282460c9a3099301d9c8c0a672eda0e9d48ee7af422cec1"
		},
		{
			"id": "daemon.status",
			"words": "The status line the agents view shows for a session.",
			"file": "packages/coding-agent/src/modes/daemon/daemon-session-summarizer.ts",
			"symbol": "AGENT_STATUS_SYSTEM_PROMPT",
			"chars": 895,
			"sha256": "d2f72f4d9cb21e9a6ee6795e5a872e1f663c959dd3b09e7010157edb04c8ec12"
		},
		{
			"id": "client.session",
			"words": "About the person: what Relay knows about the person it works for, at most 600 characters of its surest facts, after the project's own instructions in a top-level session's system prompt, while the client model is on (D-96).",
			"file": "packages/coding-agent/src/core/client/block.ts",
			"symbol": "aboutThePersonBlock",
			"chars": 223,
			"sha256": "de7efe8a07d23096562cc021b41922158301c53aaad10ec91c4a8b0e793ad405"
		},
		{
			"id": "client.plan",
			"words": "About the person for the planner: the same facts after the Decider's planning instructions, and a request to say which shaped the plan (D-96).",
			"file": "packages/coding-agent/src/core/client/block.ts",
			"symbol": "aboutThePersonBlock",
			"chars": 316,
			"sha256": "6c98b96a49fa980dab5afecd1131d8837b85c4c2836ac91246f3afb5dd39a5b1"
		},
		{
			"id": "meta.reproduce",
			"words": "The meta-harness verifier's request for one failing test that shows a bug, from the request alone, before any attempt is read (D-99).",
			"file": "packages/coding-agent/src/core/meta/verify/reproduce.ts",
			"symbol": "REPRODUCE_SYSTEM_PROMPT",
			"chars": 1106,
			"sha256": "ef38e46fbdd86904686afb32151757407cb2fee8341ecc76001c0b051d9f9e1c"
		},
		{
			"id": "meta.reproduceJudge",
			"words": "Whether a reproducing test fails on the base commit because of the bug or because the test is wrong (D-99).",
			"file": "packages/coding-agent/src/core/meta/verify/reproduce.ts",
			"symbol": "REPRODUCE_JUDGE_SYSTEM_PROMPT",
			"chars": 620,
			"sha256": "54f28e40a3d8c38328f6ee0cd0d6859fec4126e99da753b1ac62744795bb5be3"
		},
		{
			"id": "meta.testCommand",
			"words": "The command that runs only the tests an arm that works test first wrote (D-99).",
			"file": "packages/coding-agent/src/core/meta/verify/reproduce.ts",
			"symbol": "TEST_COMMAND_SYSTEM_PROMPT",
			"chars": 433,
			"sha256": "73937fb2354b0ba69eeae5ff706c75adb5fe70662add0e739c8c390eabd41f2e"
		},
		{
			"id": "meta.requirements",
			"words": "The request turned into a short list of checkable requirements, before any attempt is read (D-99).",
			"file": "packages/coding-agent/src/core/meta/verify/requirements.ts",
			"symbol": "REQUIREMENTS_SYSTEM_PROMPT",
			"chars": 870,
			"sha256": "4511c5d9c5eb8c2a9a84f65a1e6714ef48c61ccf5d5400b3ab5aa65a3a4855f6"
		},
		{
			"id": "meta.requirementCheck",
			"words": "One attempt judged on every requirement, with the evidence for each (D-99).",
			"file": "packages/coding-agent/src/core/meta/verify/requirements.ts",
			"symbol": "REQUIREMENT_CHECK_SYSTEM_PROMPT",
			"chars": 1067,
			"sha256": "9f3b533fc3f99317b7ac91fc9ba769d0fed83b5a6b6ebefa24f4b5eef29f3860"
		},
		{
			"id": "meta.lessons",
			"words": "At most two one-sentence lessons about the repository from what happened to a task, proposed for the person to accept (D-109).",
			"file": "packages/coding-agent/src/core/meta/lessons/propose.ts",
			"symbol": "LESSON_SYSTEM_PROMPT",
			"chars": 1008,
			"sha256": "f83c9c79d97eab0ca4d6b94b707e30ed8507444f4f0da054a92c0062f48dda42"
		},
		{
			"id": "meta.crossReview",
			"words": "Every attempt's change reviewed without being told which harness made it, and compared (D-99).",
			"file": "packages/coding-agent/src/core/meta/verify/review.ts",
			"symbol": "CROSS_REVIEW_SYSTEM_PROMPT",
			"chars": 1592,
			"sha256": "b14126967327d8062fe2eaeb7614254c6efddc926e44a6286f04d0836de3e935"
		},
		{
			"id": "meta.pick",
			"words": "The blind picker: attempts that pass the same checks, shown only what each did and its result (D-99).",
			"file": "packages/coding-agent/src/core/meta/verify/pick.ts",
			"symbol": "PICK_SYSTEM_PROMPT",
			"chars": 1134,
			"sha256": "3ff16fd5abf30da99860ac299e4aa1789320f913e47bbf56062c03967a8bf9fa"
		},
		{
			"id": "meta.arm",
			"words": "What the person's Claude Code or Codex is asked when it works an arm of a meta-harness task, unattended in its own copy of the repository; Relay's own arm is asked as a queue attempt is (D-98).",
			"file": "packages/coding-agent/src/core/meta/arms/run-arms.ts",
			"symbol": "armPrompt",
			"chars": 649,
			"sha256": "e2abf753411a312fe63a00d704e5148bff6bb12e4b01faa9d1d41153f266c26b"
		},
		{
			"id": "meta.reproduceFirst",
			"words": "What an arm that works test first is told, whichever harness it is: a failing test that shows the problem, confirmed failing, then the fix, with the test left in (D-98).",
			"file": "packages/coding-agent/src/core/meta/arms/strategy.ts",
			"symbol": "REPRODUCE_FIRST_INSTRUCTIONS",
			"chars": 326,
			"sha256": "a03ddd3f8a63dc120acfdefab428c127fd30200418fff19a8536f67879555d49"
		},
		{
			"id": "meta.planFirst",
			"words": "What an arm that plans first is told, whichever harness it is: a short plan of the change in its own notes, left out of its change, then the work, following it (D-98).",
			"file": "packages/coding-agent/src/core/meta/arms/strategy.ts",
			"symbol": "PLAN_FIRST_INSTRUCTIONS",
			"chars": 364,
			"sha256": "fc6c0d17b936bc6a1ba39fa8b55e2b01f1ceb0904c9930c583155e65a19e03fc"
		}
	],
	"skills": [
		{
			"name": "agent-message",
			"dir": "packages/coding-agent/skills/agent-message",
			"files": 3,
			"sha256": "19953d001aad019250d1b53432817f15136cf09697616955c507c16c549fa5c3"
		},
		{
			"name": "agent-observe",
			"dir": "packages/coding-agent/skills/agent-observe",
			"files": 3,
			"sha256": "ca62a8a808514f1dcdf703335bd29cb4474961277a9bb4a59374230fe1a3ea28"
		},
		{
			"name": "attach-image",
			"dir": "packages/coding-agent/skills/attach-image",
			"files": 4,
			"sha256": "85ab126472caa150d8baa08422f1e2d9d5e6d8c65c9ebcf566aee19a358390d8"
		},
		{
			"name": "compact",
			"dir": "packages/coding-agent/skills/compact",
			"files": 3,
			"sha256": "141f74ecacbdf440742066fc3bd653f0454c2e1d34785b9d2b8cc3d3660c6a7a"
		},
		{
			"name": "edit",
			"dir": "packages/coding-agent/skills/edit",
			"files": 4,
			"sha256": "71cdd168894367329211940975509a8a78fb7db9469f7bbb4560134087d01f23"
		},
		{
			"name": "goal",
			"dir": "packages/coding-agent/skills/goal",
			"files": 3,
			"sha256": "7376d7f99a46eed392ca9d2b09afdcba90cd3c0acf85b592e00a073a8ef9d04f"
		},
		{
			"name": "linear",
			"dir": "packages/coding-agent/skills/linear",
			"files": 3,
			"sha256": "fe0322c68c88ca2fec27760d1be90a21c3384a841e3bb7cf9226896cd2313823"
		},
		{
			"name": "notion",
			"dir": "packages/coding-agent/skills/notion",
			"files": 3,
			"sha256": "aee1c91a107b684aa09d670822976f4b9a45fe9545ced27d7c0c40748cb59794"
		},
		{
			"name": "refine",
			"dir": "packages/coding-agent/skills/refine",
			"files": 3,
			"sha256": "2327449e04547b620dabd34cc0bf5ea2c4c19d24cedd2449c8fc6f11062798e1"
		},
		{
			"name": "rlm-heartbeat",
			"dir": "packages/coding-agent/skills/rlm-heartbeat",
			"files": 3,
			"sha256": "e57ad87d847228608f90743e80ee42fbdbe87efe189678e244a6f8e5fb38eb3c"
		},
		{
			"name": "skill-creator",
			"dir": "packages/coding-agent/skills/skill-creator",
			"files": 2,
			"sha256": "a16d7927103483281c53eb6333f219160e4810b5b5bdfc49baaa5cc515e6d388"
		},
		{
			"name": "websearch",
			"dir": "packages/coding-agent/skills/websearch",
			"files": 4,
			"sha256": "f7170d6c28b9222d14e90d7e3f5855c1d91f7b9f69fb434d9fae93665f60499e"
		}
	],
	"tools": {
		"builtIn": [
			"ipython"
		],
		"queueTask": [
			"ask_decider"
		]
	},
	"routing": {
		"tiers": {
			"decider": [
				"anthropic/claude-fable-5-1",
				"anthropic/claude-fable-5",
				"anthropic/claude-opus-5-5",
				"openai-codex/gpt-6-astra",
				"openai/gpt-6-astra",
				"anthropic/claude-opus-5",
				"openai-codex/gpt-5.5",
				"relay/kimi-k3.1",
				"relay/glm-5"
			],
			"strong": [
				"anthropic/claude-sonnet-5-5",
				"anthropic/claude-sonnet-5",
				"anthropic/claude-opus-4-7",
				"openai-codex/gpt-5.6-sol",
				"openai-codex/gpt-5.6-terra",
				"relay/glm-4.7",
				"relay/minimax-m2.5"
			],
			"fast": [
				"anthropic/claude-haiku-4-5",
				"openai-codex/gpt-5.6-luna",
				"openai-codex/gpt-5.6-terra",
				"relay/kimi-k2.5",
				"relay/minimax-m2.5"
			]
		},
		"suitability": [
			{
				"id": "high-risk",
				"when": [
					{
						"risk": [
							"high"
						]
					}
				],
				"tier": "strong",
				"reviewAtDone": true
			},
			{
				"id": "tests",
				"when": [
					{
						"kind": [
							"tests"
						]
					}
				],
				"tier": "strong"
			},
			{
				"id": "research",
				"when": [
					{
						"kind": [
							"research"
						]
					}
				],
				"tier": "fast"
			},
			{
				"id": "small-low-risk",
				"when": [
					{
						"size": [
							"S",
							"M"
						],
						"risk": [
							"low"
						],
						"singleLanguage": true,
						"testsExist": true
					}
				],
				"tier": "fast"
			},
			{
				"id": "large-or-cross-file",
				"when": [
					{
						"size": [
							"L"
						]
					},
					{
						"crossFile": true
					},
					{
						"risk": [
							"medium"
						]
					}
				],
				"tier": "strong"
			}
		],
		"deciderShare": 0.15,
		"refusalHoldHours": 6,
		"newSessionsPlan": true
	},
	"subAgents": {
		"maxDepth": 2,
		"childTier": "strong"
	},
	"memory": {
		"learningMode": "on",
		"refineKinds": [
			"prompt",
			"memory",
			"skill",
			"subagent"
		],
		"autoRefine": {
			"enabled": true,
			"everyTurns": 25,
			"onCompact": true,
			"cooldownMinutes": 20
		}
	},
	"queue": {
		"maxAttempts": 2,
		"maxRecoveries": 2,
		"requestCheck": {
			"maxChecks": 2,
			"maxUnmet": 8,
			"diffChars": 60000
		},
		"stuck": {
			"idleTurns": 3,
			"repeatedActions": 3,
			"alternationWindow": 6,
			"repeatedErrors": 3,
			"errorWindowTurns": 8
		},
		"plan": {
			"maxTasks": 12,
			"maxDoneCriteria": 8,
			"filesShown": 400
		},
		"rules": [
			{
				"id": "retry-once",
				"decision": "D-11",
				"words": "A task whose checks fail gets one more attempt, shown the failing check and told to change only what it needs; a second failure parks it.",
				"code": {
					"file": "packages/coding-agent/src/core/queue/task-runner.ts",
					"symbol": "retryText"
				},
				"sha256": "0409a81bff1b43fb957906f994a397b6d15c2c3a2b25a5f566373e9403e78c78"
			},
			{
				"id": "blocked-second-look",
				"decision": "D-74",
				"words": "A first BLOCKED.md is taken out of the branch and the task gets its second attempt, told what BLOCKED.md is for; a second report, or one the Decider wrote, parks it.",
				"code": {
					"file": "packages/coding-agent/src/core/queue/task-runner.ts",
					"symbol": "blockedRetryText"
				},
				"sha256": "32d054ff7b911cd3828f76a71dfc86fbb5581250f0805fd6cfc235be99031a80"
			},
			{
				"id": "parked-upstream",
				"decision": "D-74",
				"words": "A task built on a parked task of its own plan builds on that task's upstreams instead; one built on a parked task outside its plan, or on one that is gone, is parked too. A task built on one held for a different release of Relay (D-88) waits for it. A task built on several (D-97) waits for all of them, and each is settled by these rules.",
				"code": {
					"file": "packages/supervisor/src/store.ts",
					"symbol": "settleOrphanedDependents"
				},
				"sha256": "2a0d6b76064718306fd02f5428f1da330c7630614636a971c971edf55e3a3572"
			},
			{
				"id": "merged-start",
				"decision": "D-97",
				"words": "A task built on several tasks starts from a commit merging their branches, and only what it changes after that counts as its work; its pull request targets the first one's branch. When the branches do not merge cleanly it is set aside at once, without spending an attempt.",
				"code": {
					"file": "packages/supervisor/src/supervisor.ts",
					"symbol": "mergeUpstreams"
				},
				"sha256": "6efce79179bad06abd43683030bf224bea08a3e6eaf8d57e5f0cf37d6b291fe1"
			},
			{
				"id": "workflow-run",
				"decision": "D-97",
				"words": "A saved workflow's run reads its file again and adds an ordinary queue plan whose tasks name the workflow: a request planned by the Decider, tasks as written, or the open issues with its label not in the queue yet. Its budget, added checks and draft setting go on every task; a fire for a trigger the file no longer has does nothing.",
				"code": {
					"file": "packages/coding-agent/src/core/workflows/run.ts",
					"symbol": "runWorkflow"
				},
				"sha256": "7b5c6e479f35fb3c89e5b0304d2dbd36880ca697d5b01a5a0e226716ce35c11f"
			},
			{
				"id": "workflow-improve",
				"decision": "D-97",
				"words": "After enough finished runs of one version of a workflow file, Relay may propose one change to it from their outcomes, within relay.arch's limits: run less often, add a step or ask for a check its tasks keep failing, or raise or lower its budget. Only the person's Keep applies it, to that version of the file.",
				"code": {
					"file": "packages/coding-agent/src/core/workflows/improve.ts",
					"symbol": "proposeChange"
				},
				"sha256": "8b42a36869b072ad377d8eb46c18030418fe72a6da0e01317852dc8de8392298"
			},
			{
				"id": "plan-chain",
				"decision": "D-62",
				"words": "Planned tasks that change the same file are put on one line, each building on the one before, so their branches merge cleanly.",
				"code": {
					"file": "packages/supervisor/src/route.ts",
					"symbol": "chainSharedFiles"
				},
				"sha256": "b13db9f4385b33521e58d0c80e1f3c8a3331c8c179e3817dada33f46d9752d22"
			},
			{
				"id": "request-check",
				"decision": "D-75",
				"words": "When a session says its task is done and its checks pass, the task's own model reads the request against the changes, and each detail not met goes back to the session.",
				"code": {
					"file": "packages/coding-agent/src/core/queue/request-check.ts",
					"symbol": "checkRequest"
				},
				"sha256": "7fd3eb93850aa1bea30285710c9bd4b2085b2fcb9578e8faa1c17b80f3ea0afd"
			},
			{
				"id": "router-choice",
				"decision": "D-101",
				"words": "A set of arms the outcomes of tasks like it here choose is used only once it has selfModel.minSamples results; a dearer set must have done router.minGain better, and every set must fit the task's budget with the checks' share kept back.",
				"code": {
					"file": "packages/coding-agent/src/core/meta/router/learn.ts",
					"symbol": "chooseArmSet"
				},
				"sha256": "ce7435f4d9aee378c7480c21f2e17760ce810f16ab37ce762746a034bdf6d230"
			},
			{
				"id": "router-explore",
				"decision": "D-101",
				"words": "On router.exploreShare of tasks, chosen by the task's id alone, the router adds one arm to the set it chose, or swaps one of a set of two or more (never the only arm), for a set with fewer than selfModel.minSamples results here, and says so in the plan's reason; never on a task worked one attempt at a time, nor one whose budget, with the checks' share kept back, cannot give one more arm than the chosen set router.minArmUsd each.",
				"code": {
					"file": "packages/coding-agent/src/core/meta/router/explore.ts",
					"symbol": "explorationFor"
				},
				"sha256": "863a20680ca27e85de120e0368012047b6198fd8bc19fe59eeeabbdc91552352"
			},
			{
				"id": "router-groups",
				"decision": "D-101",
				"words": "The router chooses from tasks of the same kind and difficulty in repositories of the same main language and size, else the same language, else the same size, else all of them here, taking the first group whose results choose a set (selfModel.minSamples of them, and one that fits the task), and its plan's reason says which group and why the finer ones were passed over.",
				"code": {
					"file": "packages/coding-agent/src/core/meta/router/learn.ts",
					"symbol": "chooseFromGroups"
				},
				"sha256": "45225f5a86d956053eb06fbbe6ebe40a49f3caba2a8e8a803655adcca529182e"
			},
			{
				"id": "meta-switch",
				"decision": "D-103",
				"words": "A part of the meta-harness is on when its own variable says so, else when RELAY_META does, else by its own default: RELAY_META=1 turns on every part its own variable does not turn off, and with RELAY_META off no queue task is worked by the meta-harness.",
				"code": {
					"file": "packages/coding-agent/src/core/meta/switch.ts",
					"symbol": "metaPartEnabled"
				},
				"sha256": "a3511bf33de3a957050723455f1066f2e743758198807b5c08f9ac1f0e624c5d"
			}
		]
	},
	"checks": {
		"gates": [
			"test",
			"lint",
			"build"
		],
		"scopeAllow": [
			"**"
		],
		"scopeDeny": [
			".git/**",
			".relay/blueprint.yaml",
			"**/.env",
			"**/.env.*",
			"**/*.pem",
			"**/*.key"
		],
		"inSessionRetries": 3,
		"gateTimeoutMinutes": 20,
		"setupGuardMinutes": 10
	},
	"budgets": {
		"turnsPerAttempt": 80,
		"tokensPerAttempt": 50000000,
		"firstRunSpendCap": {
			"perTaskUsd": 25,
			"perDayUsd": 100
		},
		"releaseCeilings": {
			"maxUsdPerTask": null,
			"maxMinutesPerTask": 720,
			"maxSubagentDepth": null,
			"egress": null
		}
	},
	"adapter": {
		"lowPassRate": 0.5,
		"highPassRate": 0.8,
		"tightBudgetShare": 0.75,
		"plan": "single",
		"checks": {
			"requestCheck": true,
			"deciderAtDone": true
		}
	},
	"workflows": {
		"limits": {
			"maxRunUsd": 50,
			"minRunUsd": 0.5,
			"maxTurns": 400,
			"minTurns": 10,
			"maxTasks": 20,
			"improveAfterRuns": 5,
			"defaultPoll": "every 1h"
		},
		"templates": [
			{
				"name": "nightly",
				"trigger": "schedule",
				"words": "Every night: triage and fix the new open issues with a label.",
				"file": "packages/coding-agent/src/core/workflows/templates.ts",
				"symbol": "NIGHTLY_TEMPLATE",
				"chars": 628,
				"sha256": "1a14b3423d07cd1ddbcfea56d961c8038ff79bbd5dc6c8fe0992643a0ffd5410"
			},
			{
				"name": "weekly",
				"trigger": "schedule",
				"words": "Every week: update the dependencies and keep the checks passing.",
				"file": "packages/coding-agent/src/core/workflows/templates.ts",
				"symbol": "WEEKLY_TEMPLATE",
				"chars": 714,
				"sha256": "776e18266a4f7d1c12834df99dee2eaf452507473396014bc39cb09cc6754b7a"
			},
			{
				"name": "on-label",
				"trigger": "issue-label",
				"words": "When an issue gets a label: fix the bug it describes, test first.",
				"file": "packages/coding-agent/src/core/workflows/templates.ts",
				"symbol": "ON_LABEL_TEMPLATE",
				"chars": 513,
				"sha256": "f36f97e65e4d31a67408cd0b7d850a0f5a21fa3c1099d9edfa3545c71de2f36f"
			}
		]
	},
	"verify": {
		"tier": "strong",
		"maxRequirements": 8,
		"repairMaxFailures": 1,
		"diffChars": 60000,
		"sandboxCheckUsd": 0.05
	},
	"router": {
		"table": [
			{
				"id": "easy",
				"difficulty": [
					"easy"
				],
				"arms": [
					{
						"harness": "codex",
						"strategy": "direct",
						"otherwise": {
							"harness": "claude-code",
							"strategy": "direct"
						}
					}
				],
				"words": "One agent: codex when it is signed in here, else claude, else Relay's own. On easy tasks a second attempt added nothing in Relay's tests and doubled the cost."
			},
			{
				"id": "medium",
				"difficulty": [
					"medium"
				],
				"arms": [
					{
						"harness": "codex",
						"strategy": "direct",
						"otherwise": {
							"harness": "claude-code",
							"strategy": "direct"
						}
					}
				],
				"words": "One agent: codex when it is signed in here, else claude, else Relay's own, until this repository's own results show a second one pays on tasks like it."
			},
			{
				"id": "hard-bug",
				"difficulty": [
					"hard"
				],
				"kinds": [
					"bug",
					"test"
				],
				"arms": [
					{
						"harness": "codex",
						"strategy": "direct",
						"otherwise": {
							"harness": "claude-code",
							"strategy": "reproduce-first"
						}
					},
					{
						"harness": "claude-code",
						"strategy": "direct",
						"otherwise": {
							"harness": "codex",
							"strategy": "reproduce-first"
						}
					}
				],
				"words": "Two agents race, codex and claude, each signed in as you: on hard tasks a second attempt and a good pick did better than one in Relay's tests. With one of them signed in it races itself, reproducing the bug first the second time; with neither, Relay's own agent does."
			},
			{
				"id": "hard",
				"difficulty": [
					"hard"
				],
				"arms": [
					{
						"harness": "codex",
						"strategy": "direct",
						"otherwise": {
							"harness": "claude-code",
							"strategy": "plan-first"
						}
					},
					{
						"harness": "claude-code",
						"strategy": "direct",
						"otherwise": {
							"harness": "codex",
							"strategy": "plan-first"
						}
					}
				],
				"words": "Two agents race, codex and claude, each signed in as you: on hard tasks a second attempt and a good pick did better than one in Relay's tests. With one of them signed in it races itself, planning first the second time; with neither, Relay's own agent does."
			}
		],
		"verifierShare": 0.2,
		"minArmUsd": 0.5,
		"exploreShare": 0.1,
		"repoSizes": {
			"medium": {
				"files": 100,
				"lines": 10000
			},
			"large": {
				"files": 2000,
				"lines": 200000
			}
		},
		"minGain": 0.05,
		"sharedWeight": 0.25,
		"values": {
			"proven": 1,
			"merged": 1.5,
			"mergedAfterEdits": 1.25,
			"closed": 0.5,
			"reverted": -1
		},
		"provenHarnesses": [
			{
				"harness": "claude-code",
				"evidence": "Round 1 of Relay's benchmark (October 2026), Terminal-Bench: Relay plus Claude Code with a good pick solved 86 to 87 percent, Claude Code alone 83 percent."
			}
		],
		"startingHarnesses": [
			{
				"harness": "codex",
				"why": "Relay's start rule since 30 Oct 2026 (decision 10, race by default): tasks go to codex and claude, each signed in as you, and to Relay's own agent only when neither is."
			}
		],
		"learnSchedule": "0 6 * * 1",
		"relayModels": {
			"picks": {
				"easy": {
					"coder": "glm-4.7",
					"retry": "minimax-m2.5",
					"reviewer": [
						"kimi-k2.5",
						"deepseek-v3.2"
					]
				},
				"medium": {
					"coder": "glm-4.7",
					"retry": "minimax-m2.5",
					"reviewer": [
						"deepseek-v3.2",
						"kimi-k2.5"
					],
					"reviewerByKind": {
						"refactor": [
							"kimi-k2.5",
							"deepseek-v3.2"
						]
					}
				},
				"hard": {
					"coder": "kimi-k3.1",
					"retry": "glm-4.7",
					"reviewer": [
						"glm-5",
						"deepseek-v3.2"
					]
				}
			},
			"free": {
				"hard": {
					"coder": "glm-4.7",
					"retry": "minimax-m2.5",
					"reviewer": [
						"deepseek-v3.2",
						"kimi-k2.5"
					]
				}
			},
			"planner": [
				"kimi-k3.1",
				"glm-5"
			],
			"finalCheck": [
				"glm-5",
				"deepseek-v3.2"
			],
			"chat": [
				"glm-4.7",
				"minimax-m2.5"
			],
			"helpers": [
				"kimi-k2.5",
				"minimax-m2.5"
			]
		}
	},
	"meta": {
		"switch": "RELAY_META",
		"words": "On unless RELAY_META=0. With it on, every part is on unless its own variable says off (RELAY_META_UNDERSTAND=0 and so on), and a part that is off is replaced by its plain stand-in; with it off, no queue task is worked by the meta-harness, whatever the parts' variables say.",
		"parts": [
			{
				"id": "understand",
				"decision": "D-100",
				"switch": "RELAY_META_UNDERSTAND",
				"words": "Says what kind of task it is and how hard, by plain rules first and the fast model only when they are not sure, what the repository is written in and how big it is, and whether the repository's own checks run in a clean machine.",
				"file": "packages/coding-agent/src/core/meta/understand/understand.ts"
			},
			{
				"id": "route",
				"decision": "D-101",
				"switch": "RELAY_META_ROUTER",
				"words": "Chooses which attempts work the task and what each may spend, by its kind and difficulty and the repository's language and size, from the starting table until this repository's own outcomes say otherwise.",
				"file": "packages/coding-agent/src/core/meta/router/route.ts"
			},
			{
				"id": "run-arms",
				"decision": "D-98",
				"words": "Works every attempt at once, each in its own copy of the repository: Relay's own worker, or the person's Claude Code or Codex on their own install and login.",
				"file": "packages/coding-agent/src/core/meta/arms/run-arms.ts"
			},
			{
				"id": "plan-budget",
				"decision": "D-107",
				"words": "Holds every attempt on the person's Claude or ChatGPT plan to its share: 25% of each 5-hour window a task, never into the last 20% of the week, paused at a plan limit and resumed at its reset; a dollar cap only where an API key pays.",
				"file": "packages/coding-agent/src/core/plan-usage/plan-arm.ts"
			},
			{
				"id": "questions",
				"decision": "D-108",
				"words": "Lets an agent ask the person when only they can decide, parks the question on the task and tells them once, while the other attempts keep working; the answer, an allowed command or a stop goes back to that agent.",
				"file": "packages/coding-agent/src/core/meta/arms/question-desk.ts"
			},
			{
				"id": "verify",
				"decision": "D-99",
				"switch": "RELAY_META_VERIFY",
				"words": "Checks every finished attempt on a clean copy and keeps the proven one, or none; a close one gets one more try with what failed, and the pull request carries the proof.",
				"file": "packages/coding-agent/src/core/meta/verify/verify.ts"
			},
			{
				"id": "record",
				"decision": "D-101",
				"switch": "RELAY_META_ROUTER",
				"words": "Writes down what every attempt did, picked or not, and later what became of the pull request, for the router to learn from.",
				"file": "packages/coding-agent/src/core/meta/router/store.ts"
			},
			{
				"id": "lessons",
				"decision": "D-109",
				"switch": "RELAY_META_LESSONS",
				"words": "Proposes one-sentence lessons from what happened to a task; the ones the person accepts are written to AGENTS.md, with CLAUDE.md kept in sync, and given to every agent of every later task here.",
				"file": "packages/coding-agent/src/core/meta/lessons/record.ts"
			}
		]
	},
	"limits": {
		"e2bMachines": 20,
		"providerCalls": {
			"anthropic": 8,
			"openai": 8
		}
	},
	"topology": [
		{
			"id": "session",
			"words": "A person's session: it plans, hands parts of the work to sub-agents, and checks and joins what comes back.",
			"runsOn": "the decider tier, unless a model is chosen for it",
			"prompts": [
				"session.base",
				"session.delegation",
				"tool.ipython",
				"session.continue",
				"client.session"
			]
		},
		{
			"id": "child",
			"words": "A sub-agent a session starts with rlm(): it does one part of the work.",
			"runsOn": "the tier its parent names, else the child tier; a queue task's children keep the task's model",
			"prompts": [
				"session.child",
				"tool.ipython"
			]
		},
		{
			"id": "planner",
			"words": "The queue's Decider splits a request into tasks, each with done-criteria, a size, a risk and a kind.",
			"runsOn": "the decider tier",
			"prompts": [
				"queue.plan",
				"client.plan"
			]
		},
		{
			"id": "router",
			"words": "The Decider sizes a task added as text or from an issue, and the suitability table picks the tier that works it.",
			"runsOn": "the decider tier",
			"prompts": [
				"queue.assess"
			]
		},
		{
			"id": "worker",
			"words": "A queue task's session, in its own git worktree, on the model its route fixed before its first attempt.",
			"runsOn": "the strong or fast tier, as the suitability table chose, or the adapter when it is on (D-92)",
			"prompts": [
				"queue.attempt",
				"queue.retry",
				"queue.blockedRetry",
				"queue.handoff",
				"queue.checkedPlan",
				"session.base",
				"tool.ipython",
				"tool.askDecider",
				"client.session"
			]
		},
		{
			"id": "decider",
			"words": "The Decider answers a working session's consult, and reviews a task that claims done and the run.",
			"runsOn": "the decider tier",
			"prompts": [
				"queue.consult",
				"queue.taskReview",
				"queue.runReview"
			]
		},
		{
			"id": "request-checker",
			"words": "Checks a claim of done against the request before the supervisor verifies it.",
			"runsOn": "the task's own model",
			"prompts": [
				"queue.requestCheck"
			]
		},
		{
			"id": "unsticker",
			"words": "Is asked whether a stuck task can still be finished.",
			"runsOn": "the task's own model, or the Decider when one oversees the task",
			"prompts": [
				"queue.viability"
			]
		},
		{
			"id": "setup",
			"words": "Proposes the setup commands a repository's files leave out, and one fix for a command that fails.",
			"runsOn": "the fast tier",
			"prompts": [
				"setup.proposals",
				"setup.fix"
			]
		},
		{
			"id": "refiner",
			"words": "Turns what a session did into prompt notes, memories, skills and subagents.",
			"runsOn": "the session's model",
			"prompts": [
				"refine.refine",
				"refine.review"
			]
		},
		{
			"id": "compactor",
			"words": "Summarizes a long session so it can go on.",
			"runsOn": "the session's model",
			"prompts": [
				"compaction.system",
				"compaction.summary",
				"compaction.update",
				"compaction.branch"
			]
		},
		{
			"id": "status-line",
			"words": "Writes the one-line status the agents view shows for a session.",
			"runsOn": "the model RELAY_SUMMARY_MODEL_PROVIDER and RELAY_SUMMARY_MODEL_ID name; off without one",
			"prompts": [
				"daemon.status"
			]
		},
		{
			"id": "understander",
			"words": "Sizes up a meta-harness task the plain rules are not sure of, and proposes one repair to a setup that fails in a clean machine.",
			"runsOn": "the fast tier",
			"prompts": [
				"understand.classify",
				"understand.repair"
			]
		},
		{
			"id": "verifier",
			"words": "Checks each attempt a meta-harness task's arms finished and picks the proven one: for a bug, a failing test written from the request alone; the request as requirements, judged on each attempt; a review that is not told which harness made each change; and, between attempts that pass the same checks, the blind picker.",
			"runsOn": "the tier relay.arch's verify section names: strong",
			"prompts": [
				"meta.reproduce",
				"meta.reproduceJudge",
				"meta.testCommand",
				"meta.requirements",
				"meta.requirementCheck",
				"meta.crossReview",
				"meta.pick"
			]
		}
	],
	"selfModel": {
		"minSamples": 5,
		"blindSpots": [
			{
				"id": "architecture-mix",
				"what": "Which architecture did each task",
				"why": "Tasks do not record relay.arch's hash yet, so the numbers mix every version of Relay that ran on this computer."
			},
			{
				"id": "what-was-wanted",
				"what": "Whether a verified task was what the person wanted",
				"why": "Verified means the project's own checks passed and the request check found nothing unmet (D-75). Whether its pull request was merged and kept is counted per project, not per kind of task."
			},
			{
				"id": "lesson-lift",
				"what": "Whether what refine learned helped",
				"why": "Refine records what each lesson expected, not whether it helped. The learning ablation that would measure it is off unless a person turns it on (TEAM-15)."
			},
			{
				"id": "other-computers",
				"what": "Work on other computers",
				"why": "Only this computer's queues are read; a teammate's runs are not."
			},
			{
				"id": "person-time",
				"what": "The time a person spends on Relay's work",
				"why": "Only Relay's own attempt times are recorded, not the time spent reviewing or fixing its pull requests."
			}
		]
	}
};
