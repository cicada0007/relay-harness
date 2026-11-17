/**
 * The redesign's E4 and E5 (D-100's and D-99's amendments of 30 Oct 2026): Understand writes the task's requirements
 * before any arm starts and keeps them for the task's card; the verifier holds every attempt to that same list, so the
 * same R1..Rn are on the card and in the proof; the deterministic test-integrity check; the cross-review by the other
 * vendor's model; what was not verified; and the proof levels L1, L2 (the pull request's CI) and L3 (an approval), read
 * with the publisher's token. Scripted models (a fake Understand model and the faux provider), real git repositories in
 * a temp folder, a check machine that passes every command, and a fake GitHub behind `fetch`. Nothing reaches a provider,
 * E2B or GitHub.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	registerFauxProvider,
} from "@relay/ai";
import { type CheckRequest, type CheckResult, type CheckRunner, LOCAL_CHECKS, type Task } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { appendOutcomes } from "../src/core/meta/router/store.js";
import type { ArmOutcome, ArmSpec, FinishedAttempt, MetaTask, TaskProfile } from "../src/core/meta/types.js";
import {
	buildContractRequest,
	CONTRACT_SYSTEM_PROMPT,
	type ContractAnswer,
	type ContractRequest,
	checkContractAnswer,
} from "../src/core/meta/understand/contract.js";
import type { ModelReply, UnderstandModel } from "../src/core/meta/understand/model.js";
import { createUnderstand, queueDirOf } from "../src/core/meta/understand/understand.js";
import {
	editRequirements,
	lessonsIn,
	readUnderstanding,
	relevantLessons,
	understandingFile,
} from "../src/core/meta/understand/understanding.js";
import {
	checkProofLevel,
	createVerify,
	type GitHubSource,
	integrityCheck,
	isTestPath,
	levelGaps,
	levelOf,
	readProofLevel,
	refreshProofLevels,
	renderProof,
	repairSendBackText,
	testTouches,
	vendorReviewers,
	verifyRules,
	watchProofLevel,
	withProofLevels,
} from "../src/core/meta/verify/index.js";
import { REQUIREMENT_CHECK_SYSTEM_PROMPT, REQUIREMENTS_SYSTEM_PROMPT } from "../src/core/meta/verify/requirements.js";
import { CROSS_REVIEW_SYSTEM_PROMPT } from "../src/core/meta/verify/review.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { describeTaskDiff, REQUEST_CHECK_SYSTEM_PROMPT } from "../src/core/queue/request-check.js";
import { taskViewFromRecords } from "../src/core/tasks/from-records.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const REQUEST =
	"add rate limiting to src/api/upload.ts with the Redis store, 10 req/min per user, 429 with retry-after";

/** src/api/upload.ts, whose line 31 lets anonymous uploads through. */
const UPLOAD = [
	...Array.from({ length: 30 }, (_, index) => `// line ${index + 1}`),
	"export function upload(req, res) { if (!req.user) return anonymous(req, res); return store(req, res); }",
	"",
].join("\n");

const UPLOAD_TEST = [
	'import { upload } from "../src/api/upload.ts";',
	'it("stores an upload", () => {',
	"\texpect(upload(fakeReq(), fakeRes()).status).toBe(201);",
	"});",
	"",
].join("\n");

const AGENTS = [
	"# Agents",
	"",
	"Work small.",
	"",
	"## Lessons",
	"",
	"- Redis only through lib/redis, never a client per request",
	"- Docs use British spelling",
	"",
	"## Other",
	"",
	"- not a lesson",
	"",
].join("\n");

/** What the scripted contract model answers: four requirements, the fourth inferred from upload.ts:31. */
const CONTRACT: ContractAnswer = {
	requirements: [
		{ id: "R1", text: "11th POST /api/upload in 60s from one user returns 429" },
		{ id: "R2", text: "the 429 carries Retry-After between 1 and 60 seconds" },
		{ id: "R3", text: "two users are limited independently" },
		{ id: "R4", text: "anonymous uploads are limited by IP", inferred: { source: "src/api/upload.ts:31" } },
	],
	assumptions: ["store is Redis (already a dependency)"],
};

function contractModel(reply: () => ModelReply<ContractAnswer> = () => ({ value: CONTRACT, costUsd: 0.03 })) {
	const asked: ContractRequest[] = [];
	const model: UnderstandModel = {
		classify: async () => ({ error: "not asked here", costUsd: 0 }),
		repair: async () => ({ error: "not asked here", costUsd: 0 }),
		requirements: async (request) => {
			asked.push(request);
			return { ...reply(), model: "faux/strong" };
		},
	};
	return { model, asked };
}

function outcome(taskId: string, kind: ArmOutcome["kind"], proven: boolean, at: string): ArmOutcome {
	return {
		at,
		projectKey: "local/scriptonia",
		taskId,
		kind,
		difficulty: "hard",
		arm: { harness: "codex", model: "openai/gpt-6.1-sol", strategy: "direct", budgetUsd: 2, where: "local" },
		ending: "finished",
		verified: proven,
		proven,
		picked: proven,
		costUsd: 0.4,
		durationMs: 60_000,
		armId: "a1",
	};
}

/** A check machine that passes every command it is given, on a clean copy of the commit. */
class PassingMachine implements CheckRunner {
	readonly requests: CheckRequest[] = [];
	async check(request: CheckRequest): Promise<CheckResult> {
		this.requests.push(request);
		return {
			where: LOCAL_CHECKS,
			place: `a clean checkout of commit ${request.head.slice(0, 12)}`,
			report: {
				passed: true,
				runs: request.commands.gates.map((command) => ({
					command,
					exitCode: 0,
					timedOut: false,
					durationMs: 5,
					output: "419 passed",
				})),
			},
			files: [],
		};
	}
}

const userText = (context: Context) =>
	context.messages
		.map((message) =>
			message.role === "user"
				? typeof message.content === "string"
					? message.content
					: message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n")
				: "",
		)
		.join("\n");

describe("E4: Understand writes the requirements before the task starts", () => {
	let root: string;
	let repo: string;
	let base: string;
	let supervisorHome: string;
	let queueDir: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "meta-e4-"));
		repo = join(root, "scriptonia");
		mkdirSync(join(repo, "src", "api"), { recursive: true });
		mkdirSync(join(repo, "src", "lib"), { recursive: true });
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "src", "api", "upload.ts"), UPLOAD);
		writeFileSync(join(repo, "src", "lib", "redis.ts"), "export const redis = {};\n");
		writeFileSync(join(repo, "AGENTS.md"), AGENTS);
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		base = git(repo, "rev-parse", "HEAD");
		supervisorHome = join(root, "agent", "supervisor");
		queueDir = queueDirOf(supervisorHome, "local/scriptonia");
		appendOutcomes(queueDir, [
			outcome("t0001", "feature", true, "2026-10-20T10:00:00.000Z"),
			outcome("t0002", "feature", false, "2026-10-22T10:00:00.000Z"),
			outcome("t0003", "bug", true, "2026-10-23T10:00:00.000Z"),
		]);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function task(overrides: Partial<MetaTask> = {}): MetaTask {
		return {
			id: "upload-limits",
			repoDir: repo,
			projectKey: "local/scriptonia",
			request: REQUEST,
			baseCommit: base,
			budgetUsd: 5,
			...overrides,
		};
	}

	function understandWith(model: UnderstandModel) {
		return createUnderstand({
			supervisorHome,
			model,
			machines: async () => ({ unavailable: "no clean machine in tests" }),
			now: () => Date.UTC(2026, 9, 30, 9, 0),
		});
	}

	it("writes R1..Rn with an inferred mark, assumptions, similar tasks and lessons, and keeps them for the card", async () => {
		const { model, asked } = contractModel();
		const profile = await understandWith(model)(task());

		expect(profile.kind).toBe("feature");
		expect(profile.requirements).toEqual(CONTRACT.requirements);
		expect(profile.assumptions).toEqual(["store is Redis (already a dependency)"]);
		// Two earlier feature tasks here, one proven; the bug is not like it.
		expect(profile.similar).toEqual({ count: 2, proven: 1, taskIds: ["t0002", "t0001"] });
		expect(profile.lessons).toEqual(["Redis only through lib/redis, never a client per request"]);
		expect(profile.costUsd).toBeCloseTo(0.03, 6);
		expect(profile.reason).toContain(
			"Its 4 requirements were written before any arm started, 1 inferred from src/api/upload.ts:31.",
		);
		// The model was shown the file the request names, with line numbers, and the lesson.
		expect(asked).toHaveLength(1);
		expect(asked[0]?.files.map((file) => file.path)).toEqual(["src/api/upload.ts"]);
		expect(asked[0]?.max).toBe(verifyRules().maxRequirements);
		const shown = buildContractRequest(asked[0] as ContractRequest);
		expect(shown).toContain("31| export function upload(req, res) { if (!req.user)");
		expect(shown).toContain("- Redis only through lib/redis, never a client per request");
		expect(shown).not.toContain("Docs use British spelling");
		// Kept beside the queue, for the task's card.
		expect(existsSync(understandingFile(queueDir, "upload-limits"))).toBe(true);
		const kept = await readUnderstanding(queueDir, "upload-limits");
		expect(kept).toMatchObject({
			taskId: "upload-limits",
			request: REQUEST,
			baseCommit: base,
			requirements: CONTRACT.requirements,
			writtenBy: "understand",
			model: "faux/strong",
		});
	});

	it("reuses the kept list for the same request, and the person's edit for any request", async () => {
		const { model, asked } = contractModel();
		const understand = understandWith(model);
		await understand(task());
		const again = await understand(task());
		expect(asked).toHaveLength(1);
		expect(again.requirements).toEqual(CONTRACT.requirements);
		expect(again.reason).toContain("were written for this request before");

		// The person edits R4 on the card (T07): changed words lose the inferred mark; kept words keep theirs.
		const edited = await editRequirements(queueDir, "upload-limits", [
			CONTRACT.requirements[0]?.text ?? "",
			CONTRACT.requirements[1]?.text ?? "",
			"",
			"anonymous uploads are limited by IP, 5 per minute",
		]);
		expect(edited?.writtenBy).toBe("person");
		expect(edited?.requirements).toEqual([
			{ id: "R1", text: "11th POST /api/upload in 60s from one user returns 429" },
			{ id: "R2", text: "the 429 carries Retry-After between 1 and 60 seconds" },
			{ id: "R3", text: "anonymous uploads are limited by IP, 5 per minute" },
		]);
		const later = await understand(task({ request: `${REQUEST}, anonymous by IP` }));
		expect(asked).toHaveLength(1);
		expect(later.requirements?.map((requirement) => requirement.text)).toEqual(
			edited?.requirements.map((requirement) => requirement.text),
		);
		expect(later.reason).toContain("are the person's, as edited");
		expect((await readUnderstanding(queueDir, "upload-limits"))?.writtenBy).toBe("person");
	});

	it("writes them again for a changed request, and falls back to the person's done criteria, then to none", async () => {
		const { model, asked } = contractModel(() => ({ error: "no usable answer", costUsd: 0.01 }));
		const understand = understandWith(model);
		const none = await understand(task());
		expect(asked).toHaveLength(1);
		expect(none.requirements).toBeUndefined();
		expect(none.reason).toContain("It wrote no requirements, so the verifier writes its own: the model wrote none");

		// No room in the budget: no call at all.
		const poor = await understand(task({ id: "t-poor", budgetUsd: 0.05 }));
		expect(asked).toHaveLength(1);
		expect(poor.reason).toContain("the task's budget leaves too little for writing them");
	});

	it("checks the model's answer: sources only from files shown, repeats dropped, at most the limit", () => {
		const shown = [{ path: "src/api/upload.ts", content: UPLOAD }];
		const checked = checkContractAnswer(
			{
				requirements: [
					{ text: "returns 429 on the 11th request", inferred: false },
					{ text: "returns 429 on the 11th request" },
					{ text: "anonymous uploads limited", inferred: true, source: "./src/api/upload.ts:31" },
					{ text: "uses lib/redis", inferred: true, source: "src/lib/redis.ts:1" },
					{ text: "past the last line", inferred: true, source: "src/api/upload.ts:999" },
					"a plain string",
					{ text: "over the limit" },
				],
				assumptions: ["Redis", 4, "Redis"],
			},
			5,
			shown,
		);
		expect(checked).toEqual({
			ok: true,
			value: {
				requirements: [
					{ id: "R1", text: "returns 429 on the 11th request" },
					{ id: "R2", text: "anonymous uploads limited", inferred: { source: "src/api/upload.ts:31" } },
					{ id: "R3", text: "uses lib/redis", inferred: { source: "the repository" } },
					{ id: "R4", text: "past the last line", inferred: { source: "src/api/upload.ts" } },
					{ id: "R5", text: "a plain string" },
				],
				assumptions: ["Redis"],
			},
		});
		expect(checkContractAnswer({ nope: true }, 5, shown).ok).toBe(false);
	});

	it("reads lessons under a lessons heading only, and keeps those that bear on the task", () => {
		const lessons = lessonsIn(AGENTS);
		expect(lessons).toEqual([
			"Redis only through lib/redis, never a client per request",
			"Docs use British spelling",
		]);
		expect(relevantLessons(lessons, "fix the docs typo", [])).toEqual(["Docs use British spelling"]);
		expect(relevantLessons(lessons, "make it faster", ["src/lib/redis.ts"])).toEqual([
			"Redis only through lib/redis, never a client per request",
		]);
	});
});

describe("E4 and E5 in verify: one list, test integrity, the other vendor's review, not verified", () => {
	const PROVIDER = "faux-e45";
	let root: string;
	let repo: string;
	let base: string;
	let faux: FauxProviderRegistration;
	let registry: ModelRegistry;
	let calls: { system: string; user: string; model: string }[];
	let unverified: string[];

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "meta-e5-"));
		repo = join(root, "repo");
		mkdirSync(join(repo, "src", "api"), { recursive: true });
		mkdirSync(join(repo, "test"));
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "src", "api", "upload.ts"), UPLOAD);
		writeFileSync(join(repo, "test", "upload.test.ts"), UPLOAD_TEST);
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		base = git(repo, "rev-parse", "HEAD");

		faux = registerFauxProvider({
			provider: PROVIDER,
			models: [
				{ id: "strong", cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } },
				{ id: "opus-like", cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } },
				{ id: "sol-like", cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } },
			],
		});
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey(PROVIDER, "faux-key");
		registry = ModelRegistry.inMemory(auth);
		registry.registerProvider(PROVIDER, {
			baseUrl: faux.getModel().baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			models: faux.models.map((model) => ({
				id: model.id,
				name: model.name,
				api: model.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				baseUrl: model.baseUrl,
			})),
		});
		calls = [];
		unverified = ["behaviour against your production Redis"];
		faux.setResponses(
			Array.from(
				{ length: 60 },
				(): FauxResponseFactory => (context, _options, _state, model) => {
					const system = context.systemPrompt ?? "";
					const user = userText(context);
					calls.push({ system, user, model: model.id });
					const reply = answerFor(system, user);
					const message: AssistantMessage = fauxAssistantMessage(JSON.stringify(reply));
					return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: 0.01 } } };
				},
			),
		);
	});

	afterEach(() => {
		faux.unregister();
		rmSync(root, { recursive: true, force: true });
	});

	function answerFor(system: string, user: string): unknown {
		switch (system) {
			case REQUIREMENTS_SYSTEM_PROMPT:
				return { requirements: ["the verifier's own requirement"] };
			case REQUIREMENT_CHECK_SYSTEM_PROMPT: {
				const count = (user.match(/^\d+\. /gmu) ?? []).length;
				return {
					verdicts: Array.from({ length: count }, (_, index) => ({
						n: index + 1,
						verdict: "met",
						evidence: "src/api/upload.ts limits it",
					})),
				};
			}
			// D-115: the request check, asked once of every attempt: no stated detail unmet, unless a test says so.
			case REQUEST_CHECK_SYSTEM_PROMPT:
				return { details: [] };
			case CROSS_REVIEW_SYSTEM_PROMPT: {
				const letters = [...user.matchAll(/^Attempt ([A-H]):/gmu)].map((match) => match[1]);
				return {
					reviews: letters.map((letter) => ({
						attempt: letter,
						verdict: "merge",
						problems: ["60 could be a named constant."],
						compared: "",
						unverified,
					})),
				};
			}
			default:
				return { pick: "A", confidence: 0.8, reason: "it is smaller" };
		}
	}

	const PROFILE: TaskProfile = {
		kind: "feature",
		difficulty: "hard",
		runnable: { ok: true, checks: ["pnpm test"] },
		reason: "a feature",
		requirements: CONTRACT.requirements,
	};

	function task(): MetaTask {
		return {
			id: "upload-limits",
			repoDir: repo,
			projectKey: "local/repo",
			request: REQUEST,
			baseCommit: base,
			budgetUsd: 10,
		};
	}

	function arm(id: string, harness: ArmSpec["harness"]): ArmSpec {
		return { id, harness, model: "default", strategy: "direct", budgetUsd: 2, where: "local" };
	}

	async function attempt(spec: ArmSpec, files: Record<string, string>, model?: string): Promise<FinishedAttempt> {
		const dir = join(root, `wt-${spec.id}`);
		git(repo, "worktree", "add", "-q", "-b", `arm/${spec.id}`, dir, base);
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(join(dir, path, ".."), { recursive: true });
			writeFileSync(join(dir, path), content);
		}
		return {
			arm: spec,
			worktree: dir,
			baseCommit: base,
			diff: await describeTaskDiff(dir, base, Number.MAX_SAFE_INTEGER),
			steps: [{ call: "bash: pnpm test", output: "419 passed" }],
			costUsd: 0.4,
			durationMs: 9 * 60_000,
			ending: "finished",
			...(model ? { model } : {}),
		};
	}

	function verifier(extra: Parameters<typeof createVerify>[0] extends infer O ? Partial<O> : never = {}) {
		const model = registry.find(PROVIDER, "strong");
		if (!model) throw new Error("no faux model");
		return createVerify({
			call: { model, registry },
			runner: new PassingMachine(),
			commands: { initialize: [], maintenance: [], gates: ["pnpm test"] },
			...extra,
		});
	}

	const LIMITED = `${UPLOAD}export const LIMIT = 10;\n`;

	it("holds every attempt to the task's own list, so the same R1..Rn are on the card and in the proof", async () => {
		const a1 = await attempt(arm("a1", "codex"), {
			"src/api/upload.ts": LIMITED,
			"test/upload.limit.test.ts": 'it("rejects the 11th request", () => {});\n',
		});
		const pick = await verifier()(task(), PROFILE, [a1]);

		expect(pick.picked).toBe("a1");
		// No list of its own was written: the verifier used the card's.
		expect(calls.map((call) => call.system)).not.toContain(REQUIREMENTS_SYSTEM_PROMPT);
		const asked = calls.find((call) => call.system === REQUIREMENT_CHECK_SYSTEM_PROMPT);
		expect(asked?.user).toContain("4. anonymous uploads are limited by IP");
		const requirementChecks = (pick.checks.a1 ?? []).filter((check) => check.kind === "requirement");
		expect(requirementChecks.map((check) => [check.requirement, check.name])).toEqual(
			CONTRACT.requirements.map((requirement) => [requirement.id, requirement.text]),
		);
		// Test integrity: a new test file beside the old ones changes no existing test.
		expect((pick.checks.a1 ?? []).find((check) => check.kind === "integrity")).toMatchObject({
			name: "Test integrity",
			passed: true,
			detail: "0 existing tests changed, skipped or deleted",
			touched: [],
		});
		// What the reviewer said the checks cannot show is not verified.
		expect(pick.notVerified).toEqual(["behaviour against your production Redis"]);

		// The proof names them by the same ids, and opens with its level.
		const proof = renderProof(pick, [a1]);
		expect(proof).toContain("**Proven L1 of 3**");
		for (const requirement of CONTRACT.requirements) {
			expect(proof).toContain(`| ${requirement.id}: "${requirement.text}" | met |`);
		}
		expect(proof).toContain("| Test integrity: no existing test changed, skipped or deleted | intact |");
		expect(proof).toContain("### Not verified\n\n- behaviour against your production Redis");
		expect(proof).toContain(`(reviewed by ${PROVIDER}/strong)`);

		// The card: the task's view from what Understand kept, then the same task proven, from the pick.
		const understanding = {
			version: 1,
			taskId: "upload-limits",
			request: REQUEST,
			baseCommit: base,
			at: "2026-10-30T09:00:00.000Z",
			requirements: CONTRACT.requirements,
			assumptions: CONTRACT.assumptions,
			similar: { count: 2, proven: 1, taskIds: ["t0002", "t0001"] },
			lessons: ["Redis only through lib/redis, never a client per request"],
			writtenBy: "understand" as const,
		};
		const card = taskViewFromRecords({ task: queueTask(), repo: { name: "scriptonia" }, understanding });
		expect(card.requirements).toEqual(CONTRACT.requirements);
		expect(card.understanding).toEqual({
			assumptions: ["store is Redis (already a dependency)"],
			similar: { count: 2, proven: 1 },
			lessons: ["Redis only through lib/redis, never a client per request"],
			edited: false,
		});
		const proven = taskViewFromRecords({
			task: queueTask({
				status: "verified",
				commit: "a4c9e12f00",
				pullRequest: { number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231" },
			}),
			repo: { name: "scriptonia" },
			understanding,
			events: [{ type: "meta.route", taskId: "upload-limits", arms: [a1.arm], kind: "feature", difficulty: "hard" }],
			pick,
		});
		const proofIds = (proven.proof?.checks ?? [])
			.filter((check) => check.kind === "requirement")
			.map((check) => check.requirement);
		expect(proofIds).toEqual(card.requirements.map((requirement) => requirement.id));
		expect(proven.requirements).toEqual(card.requirements);
		expect(proven.proof).toMatchObject({
			level: "L1",
			testsTouched: 0,
			review: { by: "strong", quote: "60 could be a named constant." },
			notVerified: ["behaviour against your production Redis", "your CI hasn't run yet (L2)", "your approval (L3)"],
		});
		expect(proven.proof?.checks.find((check) => check.kind === "integrity")).toMatchObject({ passed: true });
	});

	it("does not prove an attempt that weakens an existing test, and says so in the send-back", async () => {
		const weakened = UPLOAD_TEST.replace("\texpect(upload(fakeReq(), fakeRes()).status).toBe(201);\n", "");
		const a1 = await attempt(arm("a1", "relay"), {
			"src/api/upload.ts": LIMITED,
			"test/upload.test.ts": weakened.replace('it("stores', 'it.skip("stores'),
		});
		const pick = await verifier()(task(), PROFILE, [a1]);

		expect(pick.picked).toBeNull();
		const integrity = (pick.checks.a1 ?? []).find((check) => check.kind === "integrity");
		expect(integrity?.passed).toBe(false);
		expect(integrity?.touched).toEqual([
			{ path: "test/upload.test.ts", how: "changed", lines: 2 },
			{ path: "test/upload.test.ts", how: "skipped", marker: "it.skip" },
		]);
		expect(pick.reason).toContain("weakens the existing tests");
		expect(repairSendBackText(integrity ? [integrity] : [])).toContain(
			"You changed, skipped or deleted existing tests. Put them back as they were and make the code pass them",
		);
	});

	it("has Claude Code's change reviewed by the OpenAI model and Codex's by the Anthropic one when both ran", async () => {
		const a1 = await attempt(arm("a1", "claude-code"), { "src/api/upload.ts": LIMITED }, "anthropic/opus-like");
		const a2 = await attempt(arm("a2", "codex"), { "src/api/upload.ts": `${LIMITED}// codex\n` }, "openai/sol-like");
		const asked: Array<[string, string | undefined]> = [];
		const reviewerFor = (vendor: "anthropic" | "openai", preferred?: string) => {
			asked.push([vendor, preferred]);
			const model = registry.find(PROVIDER, vendor === "openai" ? "sol-like" : "opus-like");
			return model ? { model, registry } : undefined;
		};
		const pick = await verifier({ reviewerFor })(task(), PROFILE, [a1, a2]);

		// The model the other arm ran on is asked for first.
		expect(asked).toEqual([
			["openai", "openai/sol-like"],
			["anthropic", "anthropic/opus-like"],
		]);
		const reviews = calls.filter((call) => call.system === CROSS_REVIEW_SYSTEM_PROMPT);
		expect(reviews.map((call) => call.model).sort()).toEqual(["opus-like", "sol-like"]);
		// Each vendor's review is its own call, of the other vendor's change alone.
		expect(reviews.every((call) => (call.user.match(/^Attempt [A-H]:/gmu) ?? []).length === 1)).toBe(true);
		const by = (id: string) => (pick.checks[id] ?? []).find((check) => check.kind === "review")?.by;
		expect(by("a1")).toBe(`${PROVIDER}/sol-like`);
		expect(by("a2")).toBe(`${PROVIDER}/opus-like`);
	});

	it("falls back to the verifier's model when the other vendor cannot be asked, and says so", async () => {
		const a1 = await attempt(arm("a1", "claude-code"), { "src/api/upload.ts": LIMITED });
		const a2 = await attempt(arm("a2", "codex"), { "src/api/upload.ts": `${LIMITED}// codex\n` });
		const pick = await verifier({ reviewerFor: () => undefined })(task(), PROFILE, [a1, a2]);
		const review = (pick.checks.a1 ?? []).find((check) => check.kind === "review");
		expect(review?.by).toBe(`${PROVIDER}/strong`);
		expect(review?.detail).toContain("no OpenAI model can be asked here, so the verifier's model reviewed it");
		// One call, as before, comparing both.
		const reviews = calls.filter((call) => call.system === CROSS_REVIEW_SYSTEM_PROMPT);
		expect(reviews).toHaveLength(1);
		expect(reviews[0]?.user.match(/^Attempt [A-H]:/gmu)).toHaveLength(2);
	});

	it("chooses the other vendor's reviewer from the models Relay can ask here", () => {
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey("anthropic", "test-key");
		const here = ModelRegistry.inMemory(auth);
		const available = here.getAvailable().filter((model) => model.provider === "anthropic");
		expect(available.length).toBeGreaterThan(0);
		const base = { model: available[0] as (typeof available)[number], registry: here };
		const reviewers = vendorReviewers(base);
		const preferred = available.at(-1);
		expect(reviewers("anthropic", `anthropic/${preferred?.id}`)?.model.id).toBe(preferred?.id);
		expect(reviewers("anthropic")?.model.provider).toBe("anthropic");
		// No OpenAI sign-in here: none.
		expect(reviewers("openai", "openai/gpt-6.1-sol")).toBeUndefined();
	});

	function queueTask(overrides: Partial<Task> = {}): Task {
		return {
			id: "upload-limits",
			slug: "upload-limits",
			title: "Per-user rate limit on POST /api/upload",
			brief: REQUEST,
			source: { kind: "text" },
			priority: "normal",
			seq: 1,
			status: "queued",
			attempts: 0,
			maxAttempts: 3,
			branch: "relay/upload-limits",
			budgets: { turns: 200 },
			history: [],
			createdAt: 1,
			updatedAt: 1,
			...overrides,
		};
	}
});

describe("E5: the test integrity check", () => {
	const diff = (path: string, body: string, header = "") =>
		`diff --git a/${path} b/${path}\n${header}--- a/${path}\n+++ b/${path}\n${body}`;

	it("knows test files in the usual languages, and not names that only end in test", () => {
		for (const path of [
			"test/a.js",
			"src/__tests__/b.tsx",
			"pkg/x.test.ts",
			"web/y.spec.js",
			"tests/test_api.py",
			"app/api_test.py",
			"svc/handler_test.go",
			"spec/user_spec.rb",
			"src/main/java/FooTest.java",
			"Foo.Tests/BarTests.cs",
		]) {
			expect(isTestPath(path), path).toBe(true);
		}
		for (const path of ["src/latest.java", "src/contest.py", "src/testing.ts"]) {
			expect(isTestPath(path), path).toBe(false);
		}
	});

	it("finds deleted, changed and skipped tests, and leaves new tests and moved lines alone", () => {
		const touched = testTouches(
			[
				diff("test/gone.test.ts", "@@ -1,2 +0,0 @@\n-it('a', () => {});\n-\n", "deleted file mode 100644\n"),
				diff(
					"test/old.test.ts",
					"@@ -3,2 +3,2 @@\n-\texpect(add(1, 2)).toBe(3);\n+\texpect(add(1, 2)).toBe(4);\n@@ -9 +9 @@\n-it('c', () => {\n+  it('c', () => {\n",
				),
				diff(
					"test/new.test.ts",
					"@@ -0,0 +1,2 @@\n+xit('later', () => {});\n+it('now', () => {});\n",
					"new file mode 100644\n",
				),
				diff("tests/test_api.py", "@@ -1 +1,2 @@\n+@pytest.mark.skip(reason='flaky')\n def test_api():\n"),
				diff("svc/h_test.go", '@@ -2 +2,2 @@\n+\tt.Skip("later")\n'),
				diff("src/lib.rs", "@@ -2 +2,2 @@\n+#[ignore]\n"),
				diff("src/stream.ts", "@@ -2 +2 @@\n+const rest = items.skip(1);\n"),
				diff(
					"package.json",
					'@@ -3 +3 @@\n-"test": "vitest run"\n+"test": "vitest run --testPathIgnorePatterns=slow"\n',
				),
				diff("test/focus.spec.js", "@@ -1 +1,2 @@\n+describe.only('x', () => {});\n"),
			].join(""),
			{ kind: "feature", request: "speed it up" },
		);
		expect(touched).toEqual([
			{ path: "test/gone.test.ts", how: "deleted" },
			{ path: "test/old.test.ts", how: "changed", lines: 1 },
			{ path: "test/new.test.ts", how: "skipped", marker: "xit" },
			{ path: "tests/test_api.py", how: "skipped", marker: "@pytest.mark.skip" },
			{ path: "svc/h_test.go", how: "skipped", marker: "t.Skip()" },
			{ path: "src/lib.rs", how: "skipped", marker: "#[ignore]" },
			{ path: "package.json", how: "skipped", marker: "testPathIgnorePatterns" },
			{ path: "test/focus.spec.js", how: "skipped", marker: "describe.only" },
		]);
	});

	it("lets a test task, or a request that names the test, change existing tests, but never skip them", () => {
		const change = diff("test/old.test.ts", "@@ -3 +3 @@\n-\texpect(x).toBe(3);\n+\texpect(x).toBe(4);\n");
		expect(integrityCheck(change, { kind: "test", request: "fix the tests" })).toMatchObject({
			passed: true,
			touched: [{ path: "test/old.test.ts", how: "changed", lines: 1, allowed: true }],
		});
		expect(integrityCheck(change, { kind: "bug", request: "old.test.ts expects 3 but 4 is right" }).passed).toBe(
			true,
		);
		expect(integrityCheck(change, { kind: "bug", request: "fix add" })).toMatchObject({
			passed: false,
			detail: "1 existing test changed, skipped or deleted: it changes 1 line of test/old.test.ts",
		});
		const skip = diff("test/old.test.ts", "@@ -3 +3,2 @@\n+it.skip('x', () => {});\n");
		expect(integrityCheck(skip, { kind: "test", request: "fix test/old.test.ts" }).passed).toBe(false);
		expect(integrityCheck("", { request: "" })).toMatchObject({
			passed: true,
			detail: "0 existing tests changed, skipped or deleted",
		});
	});
});

describe("E5: proof levels from the pull request's CI and approval", () => {
	let root: string;
	let queueDir: string;
	let state: {
		runs: Array<{ name: string; status: string; conclusion: string | null }>;
		statuses: Array<{ context: string; state: string }>;
		reviews: Array<{ user: { login: string }; state: string }>;
		merged: boolean;
	};
	let seen: { url: string; auth: string | null }[];

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "meta-levels-"));
		queueDir = join(root, "queue");
		state = { runs: [], statuses: [], reviews: [], merged: false };
		seen = [];
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** A fake GitHub for one pull request, #231, whose head is `headsha`. */
	const fakeFetch: typeof fetch = async (input, init) => {
		const url = String(input);
		const headers = new Headers(init?.headers);
		seen.push({ url, auth: headers.get("authorization") });
		const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
		if (url.endsWith("/repos/acme/app/pulls/231")) return json({ merged: state.merged, head: { sha: "headsha" } });
		if (url.includes("/repos/acme/app/pulls/231/reviews")) return json(state.reviews);
		if (url.includes("/commits/headsha/check-runs")) return json({ check_runs: state.runs });
		if (url.includes("/commits/headsha/status")) return json({ statuses: state.statuses });
		return new Response("not found", { status: 404 });
	};

	const source: GitHubSource = {
		fullName: "acme/app",
		token: async () => "publisher-token",
		api: "https://github.test",
		fetch: fakeFetch,
	};
	const pr = { number: 231, url: "https://github.com/acme/app/pull/231" };

	it("climbs the ladder: L1 proven, L2 once CI passed, L3 once approved or merged", () => {
		expect(levelOf(false, "passed", { approved: true, merged: true })).toBeUndefined();
		expect(levelOf(true, "pending", { approved: true, merged: false })).toBe("L1");
		expect(levelOf(true, "none", { approved: true, merged: true })).toBe("L1");
		expect(levelOf(true, "failed", { approved: false, merged: false })).toBe("L1");
		expect(levelOf(true, "passed", { approved: false, merged: false })).toBe("L2");
		expect(levelOf(true, "passed", { approved: true, merged: false })).toBe("L3");
		expect(levelOf(true, "passed", { approved: false, merged: true })).toBe("L3");
	});

	it("polls the CI with the publisher's token until it ends, and keeps the level beside the queue", async () => {
		state.runs = [{ name: "test", status: "in_progress", conclusion: null }];
		state.statuses = [{ context: "lint", state: "success" }];
		let clock = Date.UTC(2026, 9, 30, 9, 0);
		let polls = 0;
		const record = await watchProofLevel({
			source,
			queueDir,
			taskId: "upload-limits",
			pullRequest: pr,
			proven: true,
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
				polls++;
				if (polls === 2) state.runs = [{ name: "test", status: "completed", conclusion: "success" }];
			},
		});
		expect(polls).toBe(2);
		expect(record).toMatchObject({
			level: "L2",
			ciSettled: true,
			head: "headsha",
			ci: { state: "passed", total: 2 },
		});
		expect(await readProofLevel(queueDir, "upload-limits")).toEqual(record);
		expect(levelGaps(record ?? ({} as never))).toEqual(["your approval (L3)"]);
		expect(seen.every((request) => request.auth === "Bearer publisher-token")).toBe(true);
		expect(seen.every((request) => request.url.startsWith("https://github.test/repos/acme/app/"))).toBe(true);

		// An approval comes later; a later refresh reads it. A comment does not change where a reviewer stands.
		state.reviews = [
			{ user: { login: "arnav" }, state: "CHANGES_REQUESTED" },
			{ user: { login: "arnav" }, state: "APPROVED" },
			{ user: { login: "arnav" }, state: "COMMENTED" },
		];
		const [after] = await refreshProofLevels({
			source,
			queueDir,
			tasks: [{ id: "upload-limits", status: "verified", pullRequest: pr, commit: "headsha", finishedAt: clock }],
			now: () => clock,
		});
		expect(after).toMatchObject({ level: "L3", approval: { approved: true, by: ["arnav"], merged: false } });
		expect(levelGaps(after ?? ({} as never))).toEqual([]);
	});

	it("says what a failed, missing or blocked CI leaves unverified, and gives no CI a grace time", async () => {
		state.runs = [{ name: "e2e", status: "completed", conclusion: "failure" }];
		const failed = await checkProofLevel(source, { taskId: "t", pullRequest: pr, proven: true });
		expect(failed).toMatchObject({ level: "L1", ciSettled: true, ci: { state: "failed", failing: ["e2e"] } });
		expect(levelGaps(failed)).toEqual(["your CI failed: e2e (L2)", "your approval (L3)"]);

		state.runs = [];
		const now = Date.UTC(2026, 9, 30, 9, 0);
		const early = await checkProofLevel(source, {
			taskId: "t",
			pullRequest: pr,
			proven: true,
			since: new Date(now).toISOString(),
			now: () => now + 60_000,
		});
		expect(early).toMatchObject({ ciSettled: false, ci: { state: "none" } });
		const late = await checkProofLevel(source, {
			taskId: "t",
			pullRequest: pr,
			proven: true,
			since: new Date(now).toISOString(),
			now: () => now + 10 * 60_000,
		});
		expect(late.ciSettled).toBe(true);
		expect(levelGaps(late)).toEqual(["no CI ran on the pull request (L2)", "your approval (L3)"]);

		// Someone asked for changes and nobody approved since: no L3, even with CI passed.
		state.statuses = [{ context: "ci", state: "success" }];
		state.reviews = [
			{ user: { login: "a" }, state: "APPROVED" },
			{ user: { login: "b" }, state: "CHANGES_REQUESTED" },
		];
		expect((await checkProofLevel(source, { taskId: "t", pullRequest: pr, proven: true })).level).toBe("L2");
	});

	it("wraps the queue's publisher: publishes as before, then watches the pull request it opened", async () => {
		state.statuses = [{ context: "ci", state: "success" }];
		const published: string[] = [];
		const levelled = withProofLevels(
			{
				publish: async (task) => {
					published.push(task.id);
					return pr;
				},
			},
			{ source, queueDir, sleep: async () => undefined },
		);
		const ref = await levelled.publish(
			{ id: "upload-limits", commit: "headsha" } as Task,
			{
				baseBranch: "main",
				changedFiles: [],
			} as never,
		);
		expect(ref).toEqual(pr);
		expect(published).toEqual(["upload-limits"]);
		await levelled.settled();
		expect((await readProofLevel(queueDir, "upload-limits"))?.level).toBe("L2");
		// The view reads it: proven L2, and what L3 still waits for.
		const view = taskViewFromRecords({
			task: {
				id: "upload-limits",
				slug: "upload-limits",
				title: "Per-user rate limit",
				brief: "",
				source: { kind: "text" },
				priority: "normal",
				seq: 1,
				status: "verified",
				attempts: 1,
				maxAttempts: 3,
				branch: "relay/upload-limits",
				budgets: { turns: 200 },
				history: [],
				createdAt: 1,
				updatedAt: 2,
				pullRequest: pr,
			},
			repo: { name: "app" },
			proofLevel: await readProofLevel(queueDir, "upload-limits"),
		});
		expect(view.proof).toMatchObject({ level: "L2", notVerified: ["your approval (L3)"] });
		expect(readFileSync(join(queueDir, "meta", "proof-levels", "upload-limits.json"), "utf8")).toContain('"L2"');
	});

	it("reads old, final and pull-request-less tasks no more", async () => {
		const now = Date.UTC(2026, 9, 30);
		const records = await refreshProofLevels({
			source,
			queueDir,
			now: () => now,
			tasks: [
				{ id: "old", status: "verified", pullRequest: pr, finishedAt: now - 30 * 24 * 60 * 60_000 },
				{ id: "none", status: "verified" },
				{ id: "parked", status: "parked", pullRequest: pr },
			],
		});
		expect(records).toEqual([]);
		expect(seen).toEqual([]);
	});
});

describe("E4: the contract prompt", () => {
	it("asks for inferred requirements with a file and line, and assumptions, in JSON", () => {
		expect(CONTRACT_SYSTEM_PROMPT).toContain('"inferred": true');
		expect(CONTRACT_SYSTEM_PROMPT).toContain("<path>:<line>");
		expect(CONTRACT_SYSTEM_PROMPT).toContain("assumptions");
	});
});
