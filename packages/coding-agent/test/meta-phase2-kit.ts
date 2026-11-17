/**
 * What the phase 2 tests share (D-113 to D-116): a real git repository shaped like the benchmark's node-package-resolver
 * task, a scripted verifier model (the faux provider) whose every answer a test can replace, and a check machine that
 * passes or fails each command as the test says. Nothing reaches a provider, a sandbox or GitHub.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	registerFauxProvider,
} from "@relay/ai";
import { type CheckRequest, type CheckResult, type CheckRunner, LOCAL_CHECKS } from "@relay/supervisor";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { ArmSpec, FinishedAttempt, MetaTask, TaskProfile } from "../src/core/meta/types.js";
import { createVerify, type VerifyOptions } from "../src/core/meta/verify/index.js";
import { REQUIREMENT_CHECK_SYSTEM_PROMPT, REQUIREMENTS_SYSTEM_PROMPT } from "../src/core/meta/verify/requirements.js";
import { CROSS_REVIEW_SYSTEM_PROMPT } from "../src/core/meta/verify/review.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import type { DeciderCall } from "../src/core/queue/decider.js";
import { FINAL_CHECK_SYSTEM_PROMPT } from "../src/core/queue/final-check.js";
import { describeTaskDiff, REQUEST_CHECK_SYSTEM_PROMPT } from "../src/core/queue/request-check.js";

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** `test/lockfile.test.js` as the benchmark's node-package-resolver repository starts with it (its first lines). */
export const LOCKFILE_TEST = [
	'import assert from "node:assert/strict";',
	'import { existsSync } from "node:fs";',
	'import { join } from "node:path";',
	'import { test } from "node:test";',
	'import { LockfileError, formatLockfile, parseLockfile, readLockfile, resolve, writeLockfile } from "../src/index.js";',
	'import { doc, manifestOf, registryOf, tempDir } from "./helpers.js";',
	"",
	'test("text that is not a lockfile", () => {',
	'\tassert.throws(() => parseLockfile(""), LockfileError);',
	'\tassert.throws(() => parseLockfile("hello", "other.lock"), /^LockfileError: other\\.lock: /);',
	"});",
	"",
].join("\n");

export const INDEX = "export class LockfileError extends Error {}\nexport function parseLockfile() {}\n";

/** One call the scripted model was asked. */
export interface KitCall {
	system: string;
	user: string;
	model: string;
}

/** The scripted model's answers, each replaceable by a test. */
export interface KitAnswers {
	/** The verifier's own list, when the profile has none. */
	requirements: (user: string) => string[];
	/** One verdict for each numbered requirement shown. */
	verdicts: (user: string, count: number) => Array<{ verdict: "met" | "not met" | "unsure"; evidence: string }>;
	/** One review for each letter shown. */
	reviews: (user: string, letters: string[]) => Array<{ verdict: "merge" | "do not merge"; problems: string[] }>;
	/** The request check's details for one attempt (D-115). */
	details: (user: string) => Array<{ requirement: string; verdict: "met" | "not met" | "unsure"; problem?: string }>;
	/** The final check's details for a whole request (D-115). */
	final: (user: string) => Array<{ requirement: string; verdict: "met" | "not met" | "unsure"; problem?: string }>;
}

/** A check machine that passes every command, unless the test says a commit's command fails. */
export class KitMachine implements CheckRunner {
	readonly requests: CheckRequest[] = [];
	/** Whether a command passes on a commit. Default: every one does. */
	passes: (request: CheckRequest, command: string) => boolean = () => true;
	async check(request: CheckRequest): Promise<CheckResult> {
		this.requests.push(request);
		const runs = request.commands.gates.map((command) => {
			const passed = this.passes(request, command);
			return {
				command,
				exitCode: passed ? 0 : 1,
				timedOut: false,
				durationMs: 5,
				output: passed ? "12 passed" : "1 failed\nnot ok 3 - locked versions are kept",
			};
		});
		return {
			where: LOCAL_CHECKS,
			place: `a clean checkout of commit ${request.head.slice(0, 12)}`,
			report: { passed: runs.every((run) => run.exitCode === 0), runs },
			files: [],
		};
	}
}

export const userText = (context: Context) =>
	context.messages
		.map((message) =>
			message.role === "user"
				? typeof message.content === "string"
					? message.content
					: message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n")
				: "",
		)
		.join("\n");

export interface Kit {
	root: string;
	repo: string;
	/** The commit the run starts from: the queue's base. */
	base: string;
	machine: KitMachine;
	calls: KitCall[];
	answers: KitAnswers;
	profile: TaskProfile;
	task(extra?: Partial<MetaTask>): MetaTask;
	arm(id: string, harness?: ArmSpec["harness"]): ArmSpec;
	/** A commit on top of `from` holding `files`, as an earlier task of the run left it (a null removes the file). */
	commit(from: string, files: Record<string, string | null>, message: string): string;
	/** An arm's finished attempt: a worktree at `from` (default: the base) with `files` written into it. */
	attempt(
		spec: ArmSpec,
		files: Record<string, string | null>,
		options?: { from?: string; name?: string },
	): Promise<FinishedAttempt>;
	verifier(extra?: Partial<VerifyOptions>): ReturnType<typeof createVerify>;
	/** The scripted model, as any of Relay's own checks asks it. */
	call(): DeciderCall;
	dispose(): void;
}

const PROVIDER = "faux-phase2";

export function makeKit(): Kit {
	const root = mkdtempSync(join(tmpdir(), "p2-"));
	const repo = join(root, "repo");
	mkdirSync(join(repo, "src"), { recursive: true });
	mkdirSync(join(repo, "test"));
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	git(repo, "config", "user.name", "Test");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "commit.gpgsign", "false");
	writeFileSync(join(repo, "src", "index.js"), INDEX);
	writeFileSync(join(repo, "test", "lockfile.test.js"), LOCKFILE_TEST);
	writeFileSync(join(repo, "test", "helpers.js"), "export const doc = () => ({});\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "base");
	const base = git(repo, "rev-parse", "HEAD");

	const faux: FauxProviderRegistration = registerFauxProvider({
		provider: PROVIDER,
		models: [{ id: "strong", cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } }],
	});
	const auth = AuthStorage.inMemory();
	auth.setRuntimeApiKey(PROVIDER, "faux-key");
	const registry = ModelRegistry.inMemory(auth);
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
	const calls: KitCall[] = [];
	const answers: KitAnswers = {
		requirements: () => ["tern.lock is written as format 2 JSON"],
		verdicts: (_user, count) =>
			Array.from({ length: count }, () => ({ verdict: "met" as const, evidence: "src/index.js does it" })),
		reviews: (_user, letters) => letters.map(() => ({ verdict: "merge" as const, problems: [] })),
		details: () => [{ requirement: "tern.lock is format 2 JSON", verdict: "met" }],
		final: () => [{ requirement: "tern.lock is format 2 JSON", verdict: "met" }],
	};
	const answerFor = (system: string, user: string): unknown => {
		switch (system) {
			case REQUIREMENTS_SYSTEM_PROMPT:
				return { requirements: answers.requirements(user) };
			case REQUIREMENT_CHECK_SYSTEM_PROMPT: {
				// Only the numbered requirements: a request may number its own parts too.
				const listed = /The requirements:\n([\s\S]*?)\n\nThe project's checks/u.exec(user)?.[1] ?? "";
				const count = (listed.match(/^\d+\. /gmu) ?? []).length;
				return { verdicts: answers.verdicts(user, count).map((verdict, index) => ({ n: index + 1, ...verdict })) };
			}
			case CROSS_REVIEW_SYSTEM_PROMPT: {
				const letters = [...user.matchAll(/^Attempt ([A-H]):/gmu)].map((match) => match[1] ?? "");
				return {
					reviews: answers.reviews(user, letters).map((review, index) => ({
						attempt: letters[index],
						compared: "",
						unverified: [],
						...review,
					})),
				};
			}
			case REQUEST_CHECK_SYSTEM_PROMPT:
				return { details: answers.details(user) };
			case FINAL_CHECK_SYSTEM_PROMPT:
				return { details: answers.final(user) };
			default:
				return { pick: "A", confidence: 0.8, reason: "it is smaller" };
		}
	};
	faux.setResponses(
		Array.from(
			{ length: 200 },
			(): FauxResponseFactory => (context, _options, _state, model) => {
				const system = context.systemPrompt ?? "";
				const user = userText(context);
				calls.push({ system, user, model: model.id });
				const message: AssistantMessage = fauxAssistantMessage(JSON.stringify(answerFor(system, user)));
				return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: 0.01 } } };
			},
		),
	);

	const machine = new KitMachine();
	const profile: TaskProfile = {
		kind: "feature",
		difficulty: "hard",
		runnable: { ok: true, checks: ["npm test"] },
		reason: "a feature",
		requirements: [
			{ id: "R1", text: "tern.lock is written as format 2 JSON" },
			{ id: "R2", text: "a format 1 lockfile is still read" },
		],
	};
	const write = (dir: string, files: Record<string, string | null>) => {
		for (const [path, content] of Object.entries(files)) {
			if (content === null) {
				rmSync(join(dir, path), { force: true });
				continue;
			}
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), content);
		}
	};
	let made = 0;
	return {
		root,
		repo,
		base,
		machine,
		calls,
		answers,
		profile,
		task: (extra = {}) => ({
			id: "t0004",
			repoDir: repo,
			projectKey: "local/tern",
			request: "Implement the deterministic lockfile format 2.",
			baseCommit: base,
			budgetUsd: 10,
			...extra,
		}),
		arm: (id, harness = "codex") => ({
			id,
			harness,
			model: "default",
			strategy: "direct",
			budgetUsd: 2,
			where: "local",
		}),
		commit: (from, files, message) => {
			const dir = join(root, `piece-${++made}`);
			git(repo, "worktree", "add", "-q", "--detach", dir, from);
			write(dir, files);
			git(dir, "add", "-A");
			git(dir, "commit", "-q", "-m", message);
			return git(dir, "rev-parse", "HEAD");
		},
		attempt: async (spec, files, options = {}) => {
			const from = options.from ?? base;
			const dir = join(root, `wt-${options.name ?? spec.id}-${++made}`);
			git(repo, "worktree", "add", "-q", "--detach", dir, from);
			write(dir, files);
			return {
				arm: spec,
				worktree: dir,
				baseCommit: from,
				diff: await describeTaskDiff(dir, from, Number.MAX_SAFE_INTEGER),
				steps: [{ call: "bash: npm test", output: "12 passed" }],
				costUsd: 0.2,
				durationMs: 6 * 60_000,
				ending: "finished",
			};
		},
		verifier: (extra = {}) => {
			const model = registry.find(PROVIDER, "strong");
			if (!model) throw new Error("no faux model");
			return createVerify({
				call: { model, registry },
				runner: machine,
				commands: { initialize: [], maintenance: [], gates: ["npm test"] },
				...extra,
			});
		},
		call: () => {
			const model = registry.find(PROVIDER, "strong");
			if (!model) throw new Error("no faux model");
			return { model, registry };
		},
		dispose: () => {
			faux.unregister();
			rmSync(root, { recursive: true, force: true });
		},
	};
}
