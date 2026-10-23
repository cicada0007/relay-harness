/**
 * The client model (D-96): what Relay knows about the person it works for and each of their projects, learned from
 * what they say in chat, their About you answers, repeated corrections and what happens to Relay's pull requests, and
 * used in the planner's and sessions' prompts, the adapter and the run report. Everything here runs on scratch folders
 * with a faux model and a stand-in GitHub: nothing is paid for and nothing leaves the machine.
 */

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AssistantMessage,
	type FauxProviderRegistration,
	fauxAssistantMessage,
	registerFauxProvider,
} from "@relay/ai";
import type { QueueFile, Task, TaskProfile, TaskRoute } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMAND_SPECS, ME_COMMAND_SPECS, PUBLIC_COMMAND_NAMES } from "../src/cli/command-registry.js";
import { runMeCommand } from "../src/cli/me-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { relayArch } from "../src/core/arch/arch.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import {
	ABOUT_THE_PERSON_HEADING,
	ABOUT_THE_PERSON_MAX_CHARS,
	aboutThePersonBlock,
	blockFacts,
	followedOf,
	usedWords,
} from "../src/core/client/block.js";
import { chatLearnedLine, learnFromChat } from "../src/core/client/chat.js";
import { detectChatFindings } from "../src/core/client/detect.js";
import {
	type ClientFact,
	type ClientProjectRef,
	clientModelPath,
	clientProjectOf,
	emptyClientModel,
	factId,
	forgetClientFact,
	keepClientFact,
	learnClientFacts,
	readClientModel,
	writeClientModel,
} from "../src/core/client/model.js";
import {
	factsFromEditDiff,
	learnFromPullRequests,
	lessonsFromPull,
	type PullReader,
} from "../src/core/client/pulls.js";
import { CLIENT_MODEL_DEFAULT, clientModelEnabled } from "../src/core/client/switch.js";
import {
	aboutThePerson,
	budgetHabitUsd,
	meLines,
	runClientWords,
	sessionAboutThePerson,
} from "../src/core/client/view.js";
import { ChatFiles } from "../src/core/fleet/sessions.js";
import { buildFleetSnapshot } from "../src/core/fleet/snapshot.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { type AdapterContext, adaptTask } from "../src/core/queue/adapter.js";
import { PLAN_SYSTEM_PROMPT, planRequest } from "../src/core/queue/decider.js";
import { resolveModel } from "../src/core/queue/task-runner.js";
import { relayAccountPath } from "../src/core/relay-account/store.js";
import { writeAboutYou } from "../src/core/self/about-you.js";
import { buildSelfRecord, SelfMemory, type SelfSources } from "../src/core/self/self-record.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { BUILTIN_SLASH_COMMANDS } from "../src/core/slash-commands.js";
import { buildSystemPrompt } from "../src/core/system-prompt.js";
import { PanelState, tildePath } from "../src/panel/state.js";
import { TaskSuggestions } from "../src/panel/suggestions.js";
import { createHarness } from "./suite/harness.js";

const NOW = Date.parse("2026-10-24T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=Relay Test", "-c", "user.email=test@example.com", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	}).trim();
}

function gitRepo(path: string, origin?: string): void {
	mkdirSync(path, { recursive: true });
	git(path, "init", "-q", "-b", "main");
	writeFileSync(join(path, "README.md"), "# app\n");
	git(path, "add", "README.md");
	git(path, "commit", "-q", "-m", "init");
	if (origin) git(path, "remote", "add", "origin", origin);
}

const ENV = [ENV_AGENT_DIR, "RELAY_CLIENT_MODEL"];
let saved: Record<string, string | undefined> = {};
let root: string;
let agentDir: string;

beforeEach(() => {
	saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
	delete process.env.RELAY_CLIENT_MODEL;
	root = realpathSync(mkdtempSync(join(tmpdir(), "client-model-")));
	agentDir = join(root, "agent");
	process.env[ENV_AGENT_DIR] = agentDir;
});

afterEach(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

const project: ClientProjectRef = { key: "acme/app", name: "acme/app", path: "/work/app" };

function said(message: string) {
	return detectChatFindings(message).statements.map((each) => [each.topic, each.value, each.scope]);
}

describe("statements in chat (D-96)", () => {
	it("finds what the person says about how they work", () => {
		expect(said("Use pnpm, not npm.")).toEqual([["package-manager", "pnpm", "project"]]);
		expect(said("In general, I use pnpm")).toEqual([["package-manager", "pnpm", "person"]]);
		expect(said("I like small PRs")).toEqual([["pr-size", "small", "person"]]);
		expect(said("Keep pull requests small please.")).toEqual([["pr-size", "small", "person"]]);
		expect(said("Write tests with vitest")).toEqual([["test-framework", "vitest", "project"]]);
		expect(said("From now on, no comments in the code")).toEqual([["comments", "fewer", "person"]]);
		expect(said("Never add comments")).toEqual([["comments", "fewer", "person"]]);
		expect(said("Use snake_case for names")).toEqual([["naming", "snake_case", "project"]]);
		expect(said("Write it in TypeScript")).toEqual([["language", "TypeScript", "project"]]);
		expect(said("Reply in Spanish")).toEqual([["reply-language", "Spanish", "person"]]);
		expect(said("Keep your answers short.")).toEqual([["report-length", "short", "person"]]);
		expect(said("Use tabs, not spaces")).toEqual([["indentation", "tabs", "project"]]);
		expect(said("Never touch vendor/ because it is generated")).toEqual([
			["never-touch:vendor/", "never", "project"],
		]);
		expect(said("The deadline is Friday")).toEqual([["deadline", "friday", "project"]]);
		expect(said("Keep each task under $2")).toEqual([["budget-task", "2.00", "person"]]);
		expect(said("I'm on a tight budget")).toEqual([["budget-style", "low", "person"]]);
		expect(said("Always run the tests before committing")).toEqual([
			["rule:run the tests before committing", "always", "person"],
		]);
		expect(said("I prefer functional components over classes")).toEqual([
			["prefer:functional components over classes", "yes", "person"],
		]);
		expect(said("I hate long functions")).toEqual([["dislike:long functions", "avoid", "person"]]);
		expect(said("My goal is to launch the booking site")).toEqual([
			["goal:launch the booking site", "yes", "project"],
		]);
	});

	it("words each fact so it reads as an instruction", () => {
		const facts = detectChatFindings(
			"Use pnpm, not npm. Never touch vendor/. I don't like it when you rename things. Keep each task under $2.",
		).statements.map((each) => each.text);
		expect(facts).toEqual([
			"Use pnpm for packages",
			"Never touch vendor/",
			"Do not rename things",
			"Keep a task under $2.00",
		]);
	});

	it("says nothing for questions, conditions, doubts, negations, code, quotes and one-off requests", () => {
		for (const message of [
			"Should we use pnpm?",
			"Can you use pnpm",
			"If you use npm, the lockfile breaks.",
			"Maybe use pnpm",
			"Don't use npm",
			"```\nnpm install\nalways use pnpm\n```",
			"> always use yarn",
			"Fix the login bug in src/auth.ts",
			"Never mind",
			"Always the same error.",
			"This is a small PR.",
			"Add a test for the parser",
		]) {
			expect(said(message), message).toEqual([]);
		}
	});

	it("counts a correction, and makes it a fact only when it is made again", () => {
		expect(detectChatFindings("Stop adding comments").corrections.map((each) => each.topic)).toEqual(["comments"]);
		expect(detectChatFindings("too many emojis").corrections.map((each) => each.topic)).toEqual(["dislike:emojis"]);
		expect(detectChatFindings("That's too long").corrections.map((each) => each.topic)).toEqual(["report-length"]);
		const context = { agentDir, cwd: root, enabled: true, sessionId: "a1b2c3d4e5f6" };
		expect(learnFromChat("Stop adding comments", { ...context, now: NOW })).toEqual([]);
		expect(readClientModel(agentDir).person).toEqual([]);
		expect(readClientModel(agentDir).signals.map((signal) => [signal.topic, signal.count])).toEqual([
			["comments", 1],
		]);
		const second = learnFromChat("Remove the comments", { ...context, sessionId: "f6e5d4c3b2a1", now: NOW + HOUR });
		expect(second.map((each) => [each.fact.text, each.held])).toEqual([["Write few code comments", false]]);
		const [fact] = readClientModel(agentDir).person;
		expect(fact).toMatchObject({
			kind: "preference",
			topic: "comments",
			confidence: 0.65,
			source: { kind: "correction", words: "you corrected Relay this way 2 times in chat", session: "f6e5d4c3" },
		});
	});
});

describe("learning facts (D-96)", () => {
	it("records each fact with its text, kind, source, confidence, when it was learned and last confirmed", () => {
		const learned = learnFromChat("I like small PRs", {
			agentDir,
			cwd: root,
			enabled: true,
			sessionId: "s1",
			now: NOW,
		});
		expect(learned).toHaveLength(1);
		const model = readClientModel(agentDir);
		expect(model.person).toEqual([
			{
				id: factId("person", undefined, "pr-size", "small"),
				text: "Keep pull requests small",
				kind: "preference",
				topic: "pr-size",
				value: "small",
				scope: "person",
				source: {
					kind: "chat",
					words: 'you said "I like small PRs" in chat',
					session: "s1",
					said: "I like small PRs",
				},
				confidence: 0.85,
				at: NOW,
				confirmedAt: NOW,
				confirmations: 0,
			},
		]);
		expect(statSync(clientModelPath(agentDir)).mode & 0o777).toBe(0o600);
		learnFromChat("Keep PRs small.", { agentDir, cwd: root, enabled: true, now: NOW + DAY });
		const [again] = readClientModel(agentDir).person;
		expect(again).toMatchObject({ confirmations: 1, confirmedAt: NOW + DAY, at: NOW, confidence: 0.87 });
		expect(chatLearnedLine(learned)).toBe(
			"Relay will remember: keep pull requests small. /me shows what Relay knows about you.",
		);
	});

	it("keeps a project's facts with the project, keyed as the queue keys the repository", () => {
		const repo = join(root, "app");
		gitRepo(repo, "git@github.com:acme/app.git");
		mkdirSync(join(repo, "src"));
		learnFromChat("We use yarn. Never touch src/legacy/", {
			agentDir,
			cwd: join(repo, "src"),
			enabled: true,
			now: NOW,
		});
		const model = readClientModel(agentDir);
		expect(model.person).toEqual([]);
		expect(model.projects["acme/app"]).toMatchObject({ name: "acme/app", path: repo });
		expect(model.projects["acme/app"]?.facts.map((fact) => fact.text)).toEqual([
			"Use yarn for packages",
			"Never touch src/legacy/",
		]);
		expect(clientProjectOf(join(root, "nowhere"))).toBeUndefined();
	});

	it("replaces an older fact that a newer one contradicts, and keeps the older one in the history", () => {
		const context = { agentDir, cwd: root, enabled: true };
		learnFromChat("In general, use npm", { ...context, now: NOW });
		const learned = learnFromChat("In general, use pnpm, not npm", { ...context, now: NOW + DAY });
		expect(chatLearnedLine(learned)).toBe(
			"Relay will remember: use pnpm for packages (instead of: use npm for packages). /me shows what Relay knows about you.",
		);
		const model = readClientModel(agentDir);
		expect(model.person.map((fact) => fact.text)).toEqual(["Use pnpm for packages"]);
		expect(model.history).toMatchObject([
			{
				fact: { text: "Use npm for packages", value: "npm" },
				replacedAt: NOW + DAY,
				replacedBy: model.person[0]?.id,
			},
		]);
		learnFromChat("Always use tests first", { ...context, now: NOW });
		learnFromChat("Never use tests first", { ...context, now: NOW + HOUR });
		expect(
			readClientModel(agentDir)
				.person.filter((fact) => fact.topic.startsWith("rule:"))
				.map((f) => f.text),
		).toEqual(["Never use tests first"]);
	});

	it("holds what may have come from someone else until the person keeps it, and only then lets it replace", () => {
		const model = emptyClientModel(NOW);
		learnClientFacts(
			model,
			[
				{
					text: "Use npm for packages",
					kind: "preference",
					topic: "package-manager",
					value: "npm",
					scope: "project",
					confidence: 0.9,
					explicit: true,
					source: { kind: "chat", words: "you said so" },
				},
			],
			{ project, now: NOW },
		);
		const held = learnClientFacts(
			model,
			[
				{
					text: "Use pnpm for packages",
					kind: "preference",
					topic: "package-manager",
					value: "pnpm",
					scope: "project",
					confidence: 0.55,
					explicit: false,
					held: "commits by mallory, not you, changed it",
					source: { kind: "pr", words: "you changed Relay's work before merging #3" },
				},
			],
			{ project, now: NOW + HOUR },
		);
		expect(held.held.map((fact) => fact.text)).toEqual(["Use pnpm for packages"]);
		const facts = model.projects["acme/app"]?.facts ?? [];
		expect(facts.map((fact) => [fact.value, fact.held ?? "in use"])).toEqual([
			["npm", "in use"],
			["pnpm", "commits by mallory, not you, changed it"],
		]);
		expect(blockFacts([], facts).map((fact) => fact.value)).toEqual(["npm"]);

		const kept = keepClientFact(model, held.held[0]?.id ?? "", NOW + DAY);
		expect(kept).toMatchObject({ value: "pnpm", keptAt: NOW + DAY, confidence: 0.8 });
		expect(kept.held).toBeUndefined();
		expect(model.projects["acme/app"]?.facts.map((fact) => fact.value)).toEqual(["pnpm"]);
		expect(model.history.map((entry) => entry.fact.value)).toEqual(["npm"]);
	});

	it("holds what a long message says, since it may hold pasted text", () => {
		const pasted = `Here is the issue:\n${"Steps to reproduce the crash on the settings page.\n".repeat(20)}Always run the linter before you commit.`;
		const learned = learnFromChat(pasted, { agentDir, cwd: root, enabled: true, now: NOW });
		expect(learned.map((each) => [each.fact.text, each.held])).toEqual([
			["Always run the linter before you commit", true],
		]);
		expect(readClientModel(agentDir).person[0]?.held).toBe(
			"it was in a long message, which may hold text someone else wrote",
		);
		expect(chatLearnedLine(learned)).toBe(
			"Relay noted always run the linter before you commit, and waits for you to keep it before using it: /me.",
		);
	});

	it("forgets a fact's words, does not learn it again from what is inferred, and learns it when it is said again", () => {
		const context = { agentDir, cwd: root, enabled: true };
		learnFromChat("I like small PRs", { ...context, now: NOW });
		const model = readClientModel(agentDir);
		const id = model.person[0]?.id ?? "";
		forgetClientFact(model, id);
		writeClientModel(agentDir, model);
		const text = readFileSync(clientModelPath(agentDir), "utf8");
		expect(text).not.toContain("small");
		expect(readClientModel(agentDir).forgotten).toEqual([id]);
		const inferred = learnClientFacts(
			readClientModel(agentDir),
			[
				{
					text: "Keep pull requests small",
					kind: "preference",
					topic: "pr-size",
					value: "small",
					scope: "person",
					confidence: 0.5,
					explicit: false,
					source: { kind: "pr", words: "edits" },
				},
			],
			{ now: NOW },
		);
		expect(inferred.learned).toEqual([]);
		learnFromChat("I like small PRs", { ...context, now: NOW + DAY });
		expect(readClientModel(agentDir)).toMatchObject({ forgotten: [], person: [{ id, at: NOW + DAY }] });
	});
});

const PATCH_WITH_COMMENTS = [
	"@@ -1,9 +1,6 @@",
	"-// Parses the header.",
	"-// It reads the first line.",
	"-// Then it splits it on commas.",
	" export function parseHeader(line) {",
	"-  const firstPart = line.split(',')[0];",
	"-  const secondPart = line.split(',')[1];",
	"+  const first_part = line.split(',')[0];",
	"+  const second_part = line.split(',')[1];",
	"   return firstPart;",
	" }",
].join("\n");

const PATCH_WITH_COMMANDS = ["@@ -1,3 +1,3 @@", '-  "test": "npm run vitest"', '+  "test": "pnpm run vitest"'].join(
	"\n",
);

describe("pull requests (D-96)", () => {
	const relayTask = (overrides: Partial<Task> = {}): Task =>
		({
			id: "t0001",
			slug: "parse-headers",
			title: "Parse headers",
			brief: "Parse headers.",
			source: { kind: "text" },
			priority: "normal",
			seq: 1,
			status: "verified",
			attempts: 1,
			maxAttempts: 2,
			branch: "relay/parse-headers",
			budgets: { turns: 80 },
			history: [],
			commit: "a".repeat(40),
			pullRequest: { number: 12, url: "https://github.com/acme/app/pull/12" },
			createdAt: NOW - 3 * DAY,
			updatedAt: NOW - 2 * DAY,
			startedAt: NOW - 3 * DAY,
			...overrides,
		}) as Task;

	it("reads what the person changed before merging: comments taken out, names renamed, commands switched", () => {
		const found = factsFromEditDiff([
			{ filename: "src/header.js", status: "modified", patch: PATCH_WITH_COMMENTS },
			{ filename: "package.json", status: "modified", patch: PATCH_WITH_COMMANDS },
			{ filename: "NOTES.md", status: "removed" },
		]);
		expect(found.map((each) => [each.topic, each.value, each.what])).toEqual([
			["comments", "fewer", "took out 3 comment lines"],
			["package-manager", "pnpm", "switched commands or the lockfile to pnpm"],
			["naming", "snake_case", "renamed 2 names to snake_case"],
			["dislike:extra-notes", "avoid", "deleted NOTES.md"],
		]);
		expect(factsFromEditDiff([{ filename: "src/a.js", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }])).toEqual(
			[],
		);
	});

	it("learns from a pull request merged after the person's edits, and holds what someone else's edits say", () => {
		const after = {
			authors: ["maya"],
			files: [{ filename: "src/header.js", status: "modified", patch: PATCH_WITH_COMMENTS }],
		};
		const pull = { state: "merged" as const, headSha: "b".repeat(40), mergeSha: "c".repeat(40), mergedAt: NOW - DAY };
		const mine = lessonsFromPull({ task: relayTask(), repo: "acme/app", number: 12, pull, after, me: "maya" });
		expect(mine.outcome).toBe("edited");
		expect(mine.confirms).toBe(false);
		expect(mine.candidates.map((each) => [each.text, each.held, each.source.words])).toEqual([
			[
				"Write few code comments",
				undefined,
				"you changed Relay's work before merging #12: took out 3 comment lines",
			],
			[
				"Use snake_case names",
				undefined,
				"you changed Relay's work before merging #12: renamed 2 names to snake_case",
			],
		]);
		const theirs = lessonsFromPull({
			task: relayTask(),
			repo: "acme/app",
			number: 12,
			pull,
			after: { ...after, authors: ["mallory"] },
			me: "maya",
		});
		expect(theirs.candidates.every((each) => each.held === "commits by mallory, not you, changed it")).toBe(true);
		const asIs = lessonsFromPull({
			task: relayTask(),
			repo: "acme/app",
			number: 12,
			pull: { ...pull, headSha: "a".repeat(40) },
			me: "maya",
		});
		expect(asIs).toMatchObject({ outcome: "merged", confirms: true, candidates: [] });
	});

	it("names a closed or reverted pull request as a dislike, held when someone else did it or an issue wrote its title", () => {
		const closed = lessonsFromPull({
			task: relayTask(),
			repo: "acme/app",
			number: 12,
			pull: { state: "closed", closedAt: NOW, closedBy: "maya" },
			me: "maya",
		});
		expect(closed.candidates).toMatchObject([
			{
				text: 'Closed Relay\'s pull request #12 without merging: "Parse headers"',
				kind: "dislike",
				confidence: 0.4,
			},
		]);
		expect(closed.candidates[0]?.held).toBeUndefined();
		const fromIssue = lessonsFromPull({
			task: relayTask({
				source: { kind: "issue", repo: "acme/app", number: 7, url: "https://github.com/acme/app/issues/7" },
			}),
			repo: "acme/app",
			number: 12,
			pull: { state: "merged", headSha: "a".repeat(40), mergedAt: NOW - DAY },
			revert: { at: NOW, by: "maya" },
			me: "maya",
		});
		expect(fromIssue.candidates).toMatchObject([
			{
				text: 'Reverted Relay\'s pull request #12 within 14 days: "Parse headers"',
				held: "its title came from issue #7, which anyone can write",
			},
		]);
		expect(fromIssue.confirms).toBe(false);
	});

	it("reads each of Relay's pull requests through GitHub once its outcome is final, and watches a merge for a revert", async () => {
		const queue: QueueFile = {
			version: 2,
			repo: { owner: "acme", name: "app", path: "/work/app", github: "acme/app" },
			baseBranch: "main",
			nextSeq: 3,
			tasks: [
				relayTask(),
				relayTask({ id: "t0002", pullRequest: { number: 13, url: "u" }, commit: "d".repeat(40) }),
			],
		};
		const asked: string[] = [];
		let reverted = false;
		const reader: PullReader = {
			me: async () => "maya",
			pull: async (_name, number) => {
				asked.push(`pull ${number}`);
				return number === 12
					? { state: "merged", headSha: "b".repeat(40), mergeSha: "c".repeat(40), mergedAt: NOW - DAY }
					: { state: "open", headSha: "d".repeat(40) };
			},
			compare: async (_name, base, head) => {
				asked.push(`compare ${base.slice(0, 1)}...${head.slice(0, 1)}`);
				return {
					authors: ["maya"],
					files: [{ filename: "src/header.js", status: "modified", patch: PATCH_WITH_COMMENTS }],
				};
			},
			reverts: async () => (reverted ? [{ reverts: ["ccccccc"], at: NOW, by: "maya" }] : []),
		};
		const first = await learnFromPullRequests({ agentDir, project, queue, reader, now: NOW });
		expect(first.read).toBe(1);
		expect(first.learned.map((fact) => fact.text)).toEqual(["Write few code comments", "Use snake_case names"]);
		expect(asked).toEqual(["pull 12", "pull 13", "compare a...b"]);
		expect(readClientModel(agentDir).projects["acme/app"]?.pulls?.["12"]).toEqual({
			outcome: "edited",
			at: NOW - DAY,
			watchUntil: NOW - DAY + 14 * DAY,
		});

		asked.length = 0;
		reverted = true;
		const second = await learnFromPullRequests({ agentDir, project, queue, reader, now: NOW + HOUR });
		expect(second.learned.map((fact) => fact.text)).toEqual([
			'Reverted Relay\'s pull request #12 within 14 days: "Parse headers"',
		]);
		expect(asked).toEqual(["pull 12", "pull 13", "compare a...b"]);
		expect(readClientModel(agentDir).person.map((fact) => fact.text)).toEqual(["Write few code comments"]);
		expect(readClientModel(agentDir).projects["acme/app"]?.facts.map((fact) => fact.text)).toEqual([
			"Use snake_case names",
			'Reverted Relay\'s pull request #12 within 14 days: "Parse headers"',
		]);

		asked.length = 0;
		const third = await learnFromPullRequests({ agentDir, project, queue, reader, now: NOW + 2 * HOUR });
		expect(third.read).toBe(0);
		expect(asked).toEqual(["pull 13"]);
	});
});

describe("the About the person block (D-96)", () => {
	const fact = (text: string, confidence: number, overrides: Partial<ClientFact> = {}): ClientFact => ({
		id: `f_${text}`,
		text,
		kind: "preference",
		topic: text,
		value: "yes",
		scope: "person",
		source: { kind: "chat", words: "you said so" },
		confidence,
		at: NOW,
		confirmedAt: NOW,
		confirmations: 0,
		...overrides,
	});

	it("holds the facts Relay is surest of, at most 600 characters with its heading, and leaves the rest out", () => {
		const facts = Array.from({ length: 40 }, (_, index) =>
			fact(`Fact number ${String(index).padStart(2, "0")} with a few more words to fill it`, 0.5 + index / 100),
		);
		const block = aboutThePersonBlock(blockFacts(facts, []), { audience: "session" });
		expect(block.text.length).toBeLessThanOrEqual(ABOUT_THE_PERSON_MAX_CHARS);
		expect(block.text.startsWith(`${ABOUT_THE_PERSON_HEADING}\n\n`)).toBe(true);
		const lines = block.text.split("\n").filter((line) => line.startsWith("- "));
		expect(lines.length).toBe(block.used);
		expect(lines[0]).toBe("- Fact number 39 with a few more words to fill it (preference)");
		expect(lines.at(-1)).toContain(`Fact number ${39 - block.used + 1}`);
		const plan = aboutThePersonBlock(blockFacts(facts, []), { audience: "plan" });
		expect(plan.text.length).toBeLessThanOrEqual(ABOUT_THE_PERSON_MAX_CHARS);
		expect(plan.text).toContain('"followed"');
		expect(aboutThePersonBlock([], { audience: "session" })).toEqual({ text: "", used: 0 });
	});

	it("leaves held facts out, and takes a project's fact over the person's on the same topic", () => {
		const person = [
			fact("Use pnpm for packages", 0.9, { topic: "package-manager" }),
			fact("Never touch vendor/", 0.95, { kind: "constraint", held: "someone else said it" }),
		];
		const here = [fact("Use npm for packages", 0.6, { topic: "package-manager", scope: "project" })];
		expect(blockFacts(person, here).map((each) => each.text)).toEqual(["Use npm for packages"]);
	});

	it("is said in the run report's words, and reads what the planner said it followed", () => {
		expect(usedWords(fact("Keep pull requests small", 0.9))).toBe("keep pull requests small, as you prefer");
		expect(usedWords(fact("Never touch vendor/", 0.9, { kind: "constraint" }))).toBe(
			"never touch vendor/, as you asked",
		);
		expect(followedOf({ tasks: [], followed: [" small PRs ", 3, ""] })).toEqual(["small PRs"]);
		expect(followedOf({ tasks: [] })).toEqual([]);
	});
});

describe("relay me (D-96)", () => {
	const lines = async (args: string[] = [], cwd = root) => {
		const printed: string[] = [];
		await runMeCommand(args, { agentDir, cwd, print: (line) => printed.push(line), now: NOW });
		return printed;
	};

	it("says what Relay knows about you, each fact with where it came from and how to forget it", async () => {
		expect(await lines()).toEqual([
			"What Relay knows about you",
			`Kept on this computer only, and never sent anywhere: not with shared lessons, counts or pull requests. ${tildePath(clientModelPath(agentDir))}`,
			"",
			'Nothing yet. Relay learns from what you tell it in chat ("I prefer small PRs", "use pnpm", "never touch vendor/"), your About you answers, and what happens to its pull requests.',
		]);
		await writeAboutYou(agentDir, {
			version: 1,
			goal: { value: "build", source: "you, in the Relay window's first run", at: NOW - DAY },
		});
		learnFromChat("I like small PRs", { agentDir, cwd: root, enabled: true, now: NOW });
		const pasted = `${"A line of pasted text.\n".repeat(20)}Never touch vendor/`;
		learnFromChat(pasted, { agentDir, cwd: root, enabled: true, now: NOW });

		const printed = await lines();
		expect(printed.slice(2)).toEqual([
			"",
			"Waiting for you",
			"  1. Never touch vendor/  ·  rule, sure",
			expect.stringMatching(
				/^ {5}You said "Never touch vendor\/" in chat, 24 Oct 2026\. Not used until you keep it: it was in a long message, which may hold text someone else wrote\.$/u,
			),
			"     Keep: relay me keep 1  ·  Forget: relay me forget 1",
			"",
			"About you",
			"  2. Wants to build their idea: an app, a website or a tool  ·  goal, sure",
			"     Your About you answers in the Relay window, 23 Oct 2026.",
			"     Forget: relay me forget 2",
			"  3. Keep pull requests small  ·  preference, sure",
			'     You said "I like small PRs" in chat, 24 Oct 2026.',
			"     Forget: relay me forget 3",
			"",
			"Forget everything: relay me forget --all",
		]);

		expect(await lines(["keep", "1"])).toEqual([
			"Kept: Never touch vendor/. Relay uses it from the next plan or chat.",
		]);
		expect(await lines(["forget", "1"])).toEqual([
			"Forgot: Wants to build their idea: an app, a website or a tool. Your About you answer stays on its page; Relay leaves it out until you change it.",
		]);
		expect((await lines()).filter((line) => /^ {2}\d\./u.test(line))).toEqual([
			"  1. Never touch vendor/  ·  rule, sure",
			"  2. Keep pull requests small  ·  preference, sure",
		]);
		await expect(lines(["forget", "9"])).rejects.toThrow("There is no number 9 in the list.");

		expect(await lines(["forget", "--all"])).toEqual([
			"Relay forgot everything it knew about you. Your About you answers stay on their own page; Relay uses one again once you change it.",
		]);
		const cleared = readClientModel(agentDir);
		expect(cleared).toMatchObject({
			person: [],
			projects: {},
			history: [],
			forgotten: [],
			signals: [],
			clearedAt: NOW,
		});
		expect((await lines()).at(-1)).toContain("Nothing yet.");
	});

	it("shows this project's facts under its name, and every project's with --all", async () => {
		const repo = join(root, "app");
		gitRepo(repo, "https://github.com/acme/app.git");
		learnFromChat("Use pnpm here", { agentDir, cwd: repo, enabled: true, now: NOW });
		const here = await lines([], repo);
		expect(here).toContain("About this project (acme/app)");
		expect(here).toContain("  1. Use pnpm for packages  ·  preference, likely");
		const elsewhere = await lines([], root);
		expect(elsewhere).toContain("Relay also knows about 1 other project: relay me --all.");
		expect(await lines(["--all"], root)).toContain("  1. Use pnpm for packages  ·  preference, likely, acme/app");
	});

	it("is said with /me in the chat", () => {
		learnFromChat("I like small PRs", { agentDir, cwd: root, enabled: true, now: NOW });
		expect(meLines(readClientModel(agentDir), { agentDir, command: "/me" })).toContain("     Forget: /me forget 1");
	});
});

describe("the switch (D-96)", () => {
	it("is off unless RELAY_CLIENT_MODEL turns it on", () => {
		expect(CLIENT_MODEL_DEFAULT).toBe(false);
		expect(clientModelEnabled({})).toBe(false);
		expect(clientModelEnabled({ RELAY_CLIENT_MODEL: "1" })).toBe(true);
		expect(clientModelEnabled({ RELAY_CLIENT_MODEL: "0" })).toBe(false);
	});

	it("off, writes no file, adds no command, and leaves every prompt as it was", async () => {
		expect(process.env.RELAY_CLIENT_MODEL).toBeUndefined();
		expect(learnFromChat("I like small PRs. Use pnpm.", { agentDir, cwd: root })).toEqual([]);
		expect(existsSync(clientModelPath(agentDir))).toBe(false);
		expect(COMMAND_SPECS.some((spec) => spec.path[0] === "me")).toBe(false);
		expect(PUBLIC_COMMAND_NAMES.has("me")).toBe(false);
		expect(ME_COMMAND_SPECS.map((spec) => spec.path.join(" "))).toEqual(["me", "me keep", "me forget"]);
		expect(BUILTIN_SLASH_COMMANDS.some((command) => command.name === "me")).toBe(false);

		writeClientModel(agentDir, {
			...emptyClientModel(NOW),
			person: [
				{
					id: "f_1",
					text: "Keep pull requests small",
					kind: "preference",
					topic: "pr-size",
					value: "small",
					scope: "person",
					source: { kind: "chat", words: "you said so" },
					confidence: 0.9,
					at: NOW,
					confirmedAt: NOW,
					confirmations: 0,
				},
			],
		});
		const off = await createHarness({ agentDir });
		try {
			expect(off.session.systemPrompt).not.toContain(ABOUT_THE_PERSON_HEADING);
		} finally {
			off.cleanup();
		}
		process.env.RELAY_CLIENT_MODEL = "1";
		const on = await createHarness({ agentDir });
		const child = await createHarness({ agentDir, rlmDepth: 1, rlmMaxDepth: 2 });
		try {
			expect(on.session.systemPrompt).toContain(
				`${ABOUT_THE_PERSON_HEADING}\n\nWhat Relay knows about the person you work for, from what they said and did. Follow it unless they ask otherwise:\n- Keep pull requests small (preference)`,
			);
			expect(child.session.systemPrompt).not.toContain(ABOUT_THE_PERSON_HEADING);
		} finally {
			on.cleanup();
			child.cleanup();
		}
		expect(buildSystemPrompt({ cwd: root, aboutThePerson: "" })).toBe(buildSystemPrompt({ cwd: root }));
		expect(sessionAboutThePerson(agentDir, root)).toContain("- Keep pull requests small (preference)");
	});
});

describe("Relay's self record knows the person (D-96)", () => {
	it("has a client part, with counts and the surest facts with their sources, only with the switch on", async () => {
		const repo = join(root, "app");
		gitRepo(repo, "https://github.com/acme/app.git");
		const state = new PanelState(join(agentDir, "supervisor"));
		const sources = (client: boolean): SelfSources => ({
			state,
			agentDir,
			github: { history: async () => ({ ok: false, reason: "No GitHub in this test." }) },
			suggestions: new TaskSuggestions(async () => ({ suggestions: [], excluded: [], notes: [] })),
			memory: new SelfMemory(),
			client,
			now: () => NOW,
		});
		learnFromChat("I like small PRs. Use pnpm here.", { agentDir, cwd: repo, enabled: true, now: NOW - HOUR });
		learnFromChat(`${"pasted line\n".repeat(20)}Never touch vendor/`, {
			agentDir,
			cwd: repo,
			enabled: true,
			now: NOW,
		});

		expect((await buildSelfRecord(repo, sources(false))).client).toBeUndefined();
		const record = await buildSelfRecord(repo, sources(true));
		expect(record.client).toMatchObject({
			counts: { person: 1, project: 1, held: 1, replaced: 0 },
			top: [
				{ text: "Keep pull requests small", kind: "preference", scope: "person", confidence: 0.85, at: NOW - HOUR },
				{ text: "Use pnpm for packages", kind: "preference", scope: "project", confidence: 0.8, at: NOW - HOUR },
			],
			at: NOW,
		});
		expect(record.client?.top.map((each) => each.source)).toEqual([
			expect.stringMatching(/^You said "I like small PRs\." in chat, /u),
			expect.stringMatching(/^You said "Use pnpm here\." in chat, /u),
		]);
		expect(record.client?.source).toContain("client.json");
		expect(record.unread.some((gap) => gap.parts.includes("client"))).toBe(false);
	});
});

describe("the queue uses it (D-96)", () => {
	it("gives the planner the block, and keeps what it said it followed", async () => {
		const provider = "faux-client";
		const faux: FauxProviderRegistration = registerFauxProvider({ provider, models: [{ id: "decider" }] });
		try {
			const auth = AuthStorage.inMemory();
			auth.setRuntimeApiKey(provider, "faux-key");
			const registry = ModelRegistry.inMemory(auth);
			registry.registerProvider(provider, {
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
			const prompts: string[] = [];
			const answer = (text: string): AssistantMessage => fauxAssistantMessage(text);
			const planned = {
				key: "a",
				title: "Add repeat",
				brief: "Add repeat to src/strings.js.",
				files: ["src/strings.js"],
				depends_on: null,
				parts: [],
				done_criteria: ["repeat works"],
				size: "S",
				risk: "low",
				kind: "code",
				cross_file: false,
				single_language: true,
				tests_exist: true,
				suggested_tier: "fast",
			};
			faux.setResponses([
				(context) => {
					prompts.push(context.systemPrompt ?? "");
					return answer(JSON.stringify({ tasks: [planned], followed: ["small pull requests"] }));
				},
			]);
			learnFromChat("I like small PRs", { agentDir, cwd: root, enabled: true, now: NOW });
			const block = aboutThePerson(agentDir, undefined, "plan").text;
			const result = await planRequest(
				{ model: resolveModel(registry, `${provider}/decider`), registry },
				"Add a repeat helper.",
				{ files: ["src/strings.js"], fileCount: 1 },
				block,
			);
			expect(result.value?.map((task) => task.key)).toEqual(["a"]);
			expect(result.followed).toEqual(["small pull requests"]);
			expect(prompts).toEqual([`${PLAN_SYSTEM_PROMPT}\n\n${block}`]);
			expect(block).toContain("- Keep pull requests small (preference)");
		} finally {
			faux.unregister();
		}
	});

	it("names the facts a run's sessions get in the run report's words, and gives the adapter the budget habit", () => {
		learnFromChat("I like small PRs. Keep each task under $1.50.", { agentDir, cwd: root, enabled: true, now: NOW });
		expect(runClientWords(agentDir, undefined)).toEqual([
			"keep a task under $1.50, as you asked",
			"keep pull requests small, as you prefer",
		]);
		expect(budgetHabitUsd(agentDir, undefined)).toBe(1.5);

		const SMALL: TaskProfile = {
			size: "S",
			risk: "low",
			kind: "code",
			crossFile: false,
			singleLanguage: true,
			testsExist: true,
		};
		const route: TaskRoute = {
			tier: "fast",
			row: "small-low-risk",
			reviewAtDone: false,
			model: "faux/fast",
			decider: "faux/decider",
			policyVersion: "abc123def456",
			routedAt: 1,
		};
		const finished = Array.from(
			{ length: 6 },
			(_, index): Task => ({
				id: `t${index + 10}`,
				slug: `s${index}`,
				title: `Task ${index}`,
				brief: "Do it.",
				source: { kind: "text" },
				priority: "normal",
				seq: index + 10,
				status: index < 5 ? "verified" : "parked",
				attempts: 1,
				maxAttempts: 2,
				branch: `relay/s${index}`,
				budgets: { turns: 80 },
				history: [{ attempt: 1, startedAt: 0, finishedAt: 60_000, outcome: "verified", costUsd: 1.2 }],
				profile: SMALL,
				route,
				createdAt: 0,
				updatedAt: 0,
			}),
		);
		const subject: Task = { ...finished[0]!, id: "t0001", status: "queued", attempts: 0, history: [] };
		const queue: QueueFile = {
			version: 2,
			repo: { owner: "acme", name: "app", path: "/work/app" },
			baseBranch: "main",
			nextSeq: 20,
			tasks: [...finished, subject],
		};
		const context: AdapterContext = {
			oneModel: false,
			tiers: { strong: "faux/strong", fast: "faux/fast" },
			ownTable: false,
			decider: true,
			requestCheck: true,
			depth: { max: 2, from: "relay.arch's default" },
			source: "queue.json",
			arch: relayArch(),
			now: () => NOW,
		};
		expect(adaptTask(subject, queue, context).subagentDepth).toBe(2);
		const fitted = adaptTask(subject, queue, { ...context, habitUsd: () => budgetHabitUsd(agentDir, undefined) });
		expect(fitted.subagentDepth).toBe(1);
		expect(fitted.reasons.subagentDepth).toBe(
			"sub-agents one level deep: tasks like this cost $1.20 on fast here, close to the budget you usually keep a task to",
		);
		expect(fitted.evidence).toMatchObject({ limitUsd: 1.5, habitUsd: 1.5 });
	});
});

describe("privacy (D-96)", () => {
	it("is read by nothing that sends: teaching, counts, sync, traces and the Relay account never import it", () => {
		const src = fileURLToPath(new URL("../src", import.meta.url));
		const senders = ["core/teaching", "core/counts", "core/relay-account", "core/agent-traces.ts", "panel/fleet.ts"];
		const files = senders.flatMap((entry) => {
			const path = join(src, entry);
			return statSync(path).isDirectory()
				? readdirSync(path, { recursive: true })
						.map(String)
						.filter((name) => name.endsWith(".ts"))
						.map((name) => join(path, name))
				: [path];
		});
		expect(files.length).toBeGreaterThan(5);
		for (const file of files) {
			expect(readFileSync(file, "utf8"), relative(src, file)).not.toMatch(
				/client\/(?:model|view|chat|pulls|block)\.js|client\.json/u,
			);
		}
	});

	it("is not in what relay remote sends, though the Learning page it reads shows it", async () => {
		process.env.RELAY_CLIENT_MODEL = "1";
		learnFromChat("I prefer zanzibarian naming. Keep each task under $3.", { agentDir, cwd: root, now: NOW });
		expect(readClientModel(agentDir).person).toHaveLength(2);
		const authStorage = AuthStorage.inMemory();
		const snapshot = await buildFleetSnapshot({
			agentDir,
			home: join(agentDir, "supervisor"),
			services: {
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				settingsManager: SettingsManager.inMemory(),
				accountPath: relayAccountPath(agentDir),
				env: {},
				github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
				discoverDaemons: async () => [],
				state: new PanelState(join(agentDir, "supervisor")),
				chatFiles: new ChatFiles(),
			},
			acks: [],
			machine: { controlEnabled: false },
			now: NOW,
		});
		const body = JSON.stringify(snapshot);
		for (const leak of ["zanzibarian", "3.00", "Keep a task", "client.json", "f_"]) expect(body).not.toContain(leak);
	});
});
