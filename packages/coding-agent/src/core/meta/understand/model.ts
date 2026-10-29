/**
 * UNDERSTAND'S MODEL CALLS (D-100): the fast tier, asked only when the rules cannot tell, and once to repair a setup
 * that failed in a clean machine.
 *
 * Both are one request each, through the planner's own plumbing (`askForJson`, D-46), never sent back: a reply that
 * fails its check is reported, and Understand goes on without it. The model is the light one, as setup's model pass
 * uses (REPO-05): the routed fast tier, or the default model on a plan without the router (D-63). Nothing is asked when
 * offline mode is on or no model is signed in, and the repair is not asked when `setupProposals` is off in settings.
 * What each call cost is counted against the task's budget.
 *
 * What leaves the machine: only the request to the person's own provider, which sees their code during tasks anyway.
 * The repair shows the failing command's last lines and what setup's model pass shows (the manifests, CI workflows,
 * README and AGENTS.md or CLAUDE.md, the tracked files' names), never a file of secrets or a line naming one.
 */

import type { Api, Model } from "@relay/ai";
import { type Checked, isSecretPath, oneLine, readSetupFiles, redactSecrets } from "@relay/supervisor";
import type { ModelRegistry } from "../../model-registry.js";
import { ModelHealth, modelName } from "../../model-team.js";
import { askForJson, type DeciderAnswer, readSetupContext } from "../../queue/decider.js";
import { resolveModel } from "../../queue/models.js";
import { loadRouting } from "../../queue/router.js";
import type { SettingsManager } from "../../settings-manager.js";
import type { TaskDifficulty, TaskKind } from "../types.js";
import { verifierModel } from "../verify/switch.js";
import {
	buildContractRequest,
	CONTRACT_MAX_TOKENS,
	CONTRACT_SYSTEM_PROMPT,
	type ContractAnswer,
	type ContractRequest,
	checkContractAnswer,
} from "./contract.js";
import type { MachineRun } from "./machines.js";
import type { Recipe } from "./recipe.js";
import type { RuleGuess, TouchedArea } from "./rules.js";

/** What a model call came to: its answer once it passed its check, or why there is none, and what it cost. */
export interface ModelReply<T> {
	value?: T;
	error?: string;
	costUsd: number;
	/** `provider/id` of the model that answered. */
	model?: string;
}

/** What the fast model is shown to say what a task is. */
export interface ClassifyRequest {
	request: string;
	kind: RuleGuess<TaskKind>;
	difficulty: RuleGuess<TaskDifficulty>;
	area?: TouchedArea;
}

export interface ClassifyAnswer {
	kind: TaskKind;
	difficulty: TaskDifficulty;
	because: string;
}

/** What the fast model is shown to repair a setup once. */
export interface RepairRequest {
	/** A checkout of the commit tried, for the files the model is shown. */
	dir: string;
	recipe: Recipe;
	/** The first command that failed, and whether it was a setup command or a check. */
	failed: { stage: "setup" | "check"; run: MachineRun };
	/** The checks that passed, which the repair must keep. */
	passed: string[];
	/** The other checks that failed. */
	alsoFailed: MachineRun[];
}

export interface RepairAnswer {
	/** False when the model sees nothing wrong with the setup: the code itself fails. */
	fix: boolean;
	systemPackages: string[];
	setup: string[];
	checks: string[];
	because: string;
}

/**
 * The calls Understand makes. The fast tier in use for the first two; fake replies in tests.
 *
 * `requirements` was added by D-100's amendment of 30 Oct 2026 (E4): the task's contract, R1 to Rn and what was
 * assumed, on the verifier's tier (strong), since the verifier holds every attempt to it (`contract.ts`). A model
 * without it writes none, and the verifier writes its own, as before.
 */
export interface UnderstandModel {
	classify(request: ClassifyRequest, signal?: AbortSignal): Promise<ModelReply<ClassifyAnswer>>;
	repair(request: RepairRequest, signal?: AbortSignal): Promise<ModelReply<RepairAnswer>>;
	requirements?(request: ContractRequest, signal?: AbortSignal): Promise<ModelReply<ContractAnswer>>;
}

const KINDS: readonly TaskKind[] = ["bug", "feature", "refactor", "test", "docs", "chore", "other"];
const DIFFICULTIES: readonly TaskDifficulty[] = ["easy", "medium", "hard"];

const CLASSIFY_MAX_TOKENS = 600;
const REPAIR_MAX_TOKENS = 1_500;
const MAX_REQUEST_CHARS = 8_000;
const MAX_OUTPUT_LINES = 40;
const MAX_LISTED_FILES = 200;
const MAX_CONTEXT_CHARS = 8_000;
/** The most system packages one repair may install. */
export const MAX_SYSTEM_PACKAGES = 20;

export const CLASSIFY_SYSTEM_PROMPT = [
	"You sort coding tasks for an unattended coding queue, so it can choose how to work each one. Read the request and say what kind of change it asks for and how hard it is.",
	'- kind: "bug" (something works wrongly and must be fixed), "feature" (new behaviour), "refactor" (the code changes and its behaviour does not), "test" (tests only), "docs" (documentation only), "chore" (dependencies, tooling, CI or configuration) or "other".',
	'- difficulty: "easy" (a small, well-specified change in one place, under an hour of focused work), "medium" (a few hours over a few files) or "hard" (a day or more, many files, or risky: security, data, concurrency, public interfaces).',
	'Answer with one JSON object and nothing else: {"kind": "...", "difficulty": "...", "reason": "..."}, where reason is one short line.',
].join("\n");

const REPAIR_RULES =
	"Each command is one line of shell, run from the folder the setup runs in. Name only files the listing shows or the setup makes. No sudo: a system package goes in system_packages, which Relay installs with apt-get first. No downloads (curl, wget), nothing that publishes, deploys, pushes, releases or uploads, and nothing that writes outside the repository. Join commands only with `&&`: no `;`, `||`, pipes or `&`, and never write a command so it cannot fail, as with `|| true`. Run the project's own scripts and installed tools, never code written into the command (`node -e`, `python -c`, `sh -c`), never a package fetched to run (`npx --yes`, `pnpm dlx`, `uvx`) and never an install of a package the project's files do not list.";

export const REPAIR_SYSTEM_PROMPT = [
	"You help make a repository's own checks run in a clean machine, so every change to it can be checked there. The machine is a fresh Debian-based Linux sandbox (E2B's base image) with git, Python 3 and Node.js, holding the repository's files at one commit and nothing else. Relay ran the setup commands, then each check, once, and one of them failed. Read its output and say what to change so the setup passes and the checks run what the project means to run.",
	"You may change:",
	"- system_packages: Debian packages to install with apt-get before the setup, such as a library a build needs or a toolchain the machine lacks. Package names only.",
	"- setup: the whole list of setup commands, in order: what installs the project's dependencies in a fresh copy.",
	"- checks: the whole list of checks, in order: its test, lint, type and build commands.",
	"Keep every check that passed exactly as it is. If a check ran and the code itself failed, as with failing tests, lint errors or a compile error in the code, that check is right: keep it as it is, and do not try to make it pass. Never skip, deselect or ignore tests or files, and never make a check check less than it did.",
	REPAIR_RULES,
	'Answer with one JSON object and nothing else: {"fix": true, "system_packages": [...], "setup": [...], "checks": [...], "reason": "..."}, or {"fix": false, "reason": "..."} when nothing in the setup is wrong. reason is one short line.',
].join("\n");

/** Reads `{"kind", "difficulty", "reason"}`. */
export function checkClassifyAnswer(value: unknown): Checked<ClassifyAnswer> {
	if (!isRecord(value)) return { ok: false, problems: ["The answer must be one JSON object."] };
	const problems: string[] = [];
	const kind = typeof value.kind === "string" ? value.kind.trim().toLowerCase() : "";
	const difficulty = typeof value.difficulty === "string" ? value.difficulty.trim().toLowerCase() : "";
	if (!KINDS.includes(kind as TaskKind)) problems.push(`"kind" must be one of ${KINDS.join(", ")}.`);
	if (!DIFFICULTIES.includes(difficulty as TaskDifficulty)) {
		problems.push(`"difficulty" must be one of ${DIFFICULTIES.join(", ")}.`);
	}
	if (problems.length > 0) return { ok: false, problems };
	return {
		ok: true,
		value: {
			kind: kind as TaskKind,
			difficulty: difficulty as TaskDifficulty,
			because: oneLine(typeof value.reason === "string" ? value.reason : ""),
		},
	};
}

/** Reads `{"fix", "system_packages", "setup", "checks", "reason"}`. Only the shape: the snapshot judges the commands. */
export function checkRepairAnswer(value: unknown): Checked<RepairAnswer> {
	if (!isRecord(value) || typeof value.fix !== "boolean") {
		return { ok: false, problems: ['The answer must be one JSON object with "fix": true or false.'] };
	}
	const because = oneLine(typeof value.reason === "string" ? value.reason : "");
	if (!value.fix) return { ok: true, value: { fix: false, systemPackages: [], setup: [], checks: [], because } };
	const problems: string[] = [];
	const list = (field: string): string[] => {
		const raw = value[field] ?? [];
		if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
			problems.push(`"${field}" must be a list of strings.`);
			return [];
		}
		return raw.map((item) => item.trim()).filter(Boolean);
	};
	const systemPackages = list("system_packages");
	const setup = list("setup");
	const checks = list("checks");
	if (problems.length > 0) return { ok: false, problems };
	return { ok: true, value: { fix: true, systemPackages, setup, checks, because } };
}

/** What the fast model is asked to sort a task: the request, and what the rules made of it. */
export function buildClassifyRequest(input: ClassifyRequest): string {
	const request = input.request.trim();
	const area = input.area;
	return [
		`The request:\n<request>\n${request.length > MAX_REQUEST_CHARS ? `${request.slice(0, MAX_REQUEST_CHARS - 3)}...` : request}\n</request>`,
		`Relay's rules read it as kind ${input.kind.value} (${input.kind.sure ? "sure" : "not sure"}: ${input.kind.why}) and difficulty ${input.difficulty.value} (${input.difficulty.sure ? "sure" : "not sure"}: ${input.difficulty.why}).`,
		...(area && area.files.length > 0
			? [
					`In the repository: ${[
						area.named.length > 0 ? `it names ${area.named.slice(0, 10).join(", ")}` : "",
						area.symbols.length > 0
							? `${area.symbols.map((symbol) => `${symbol.name} is in ${symbol.files} files`).join(", ")}`
							: "",
						`about ${area.files.length} files in all`,
					]
						.filter(Boolean)
						.join("; ")}.`,
				]
			: []),
	].join("\n\n");
}

/** What the fast model is asked to repair a setup: the recipe, how it failed, and the repository's setup files. */
export async function buildRepairRequest(input: RepairRequest): Promise<string> {
	const { recipe, failed } = input;
	const secrets = recipe.secrets;
	const context = await readSetupContext(input.dir).catch(() => undefined);
	const files = await readSetupFiles(input.dir, secrets).catch(() => []);
	const listed = (context?.files ?? []).filter((path) => !isSecretPath(path, secrets)).slice(0, MAX_LISTED_FILES);
	const output = redactSecrets(tail(failed.run.output), secrets).trim();
	const where = recipe.workingDirectory ? `the folder ${recipe.workingDirectory}` : "the repository root";
	return [
		`The setup ran in ${where}, read from ${recipe.read}.`,
		`System packages: ${recipe.systemPackages.join(", ") || "none"}.`,
		`Setup commands, in order:\n${numbered(recipe.setup)}`,
		`Checks, in order:\n${numbered(recipe.checks)}`,
		`The ${failed.stage === "setup" ? "setup command" : "check"} \`${failed.run.command}\` failed (${outcomeOf(failed.run)}). The end of its output:\n<output>\n${output || "(no output)"}\n</output>`,
		...(input.alsoFailed.length > 0
			? [
					`These checks failed too: ${input.alsoFailed.map((run) => `\`${run.command}\` (${outcomeOf(run)})`).join("; ")}.`,
				]
			: []),
		input.passed.length > 0
			? `These checks passed, and must stay as they are: ${input.passed.map((command) => `\`${command}\``).join("; ")}.`
			: "No check passed.",
		...(context?.contextFile
			? [
					`The repository's ${context.contextFile.name}:\n<context>\n${cut(redactSecrets(context.contextFile.content.trim(), secrets))}\n</context>`,
				]
			: []),
		...(context?.readme
			? [
					`The repository's ${context.readme.name}:\n<readme>\n${cut(redactSecrets(context.readme.content.trim(), secrets))}\n</readme>`,
				]
			: []),
		`${context && listed.length < context.fileCount ? `The first ${listed.length} of the ${context.fileCount} tracked files:` : "The tracked files:"}\n${listed.join("\n") || "(none)"}`,
		...files.map((file) => `<file path="${file.path}">\n${file.content}\n</file>`),
	].join("\n\n");
}

/** `exit 1`, `timed out`. */
export function outcomeOf(run: Pick<MachineRun, "exitCode" | "timedOut">): string {
	if (run.timedOut) return "timed out";
	return run.exitCode === null ? "stopped without an exit code" : `exit ${run.exitCode}`;
}

export interface FastModelOptions {
	/** Settings and the model registry, read only when a call is needed. */
	services: () => Promise<{ settingsManager: SettingsManager; modelRegistry: ModelRegistry }>;
	/** Whether the plan includes the router (D-63). Without it the default model answers. */
	router?: boolean;
	/** Where `model-health.json` is, so a model a provider refused lately is passed over (D-60). */
	agentDir?: string;
	/** Where `RELAY_OFFLINE` is read. */
	env?: NodeJS.ProcessEnv;
}

interface Ready {
	model: Model<Api>;
	/** The verifier's tier, for the task's requirements (E4). */
	contractModel: Model<Api>;
	registry: ModelRegistry;
	setupProposals: boolean;
}

/** Understand's calls on the fast tier. A model that cannot be had answers every call with why, at no cost. */
export function fastTierModel(options: FastModelOptions): UnderstandModel {
	let ready: Promise<Ready | { unavailable: string }> | undefined;
	const resolve = async (): Promise<Ready | { unavailable: string }> => {
		const env = options.env ?? process.env;
		const offline = (env.RELAY_OFFLINE ?? env.PI_OFFLINE ?? "").trim().toLowerCase();
		if (offline === "1" || offline === "true" || offline === "yes") {
			return { unavailable: "offline mode is on (RELAY_OFFLINE)" };
		}
		try {
			const services = await options.services();
			const registry = services.modelRegistry;
			if (registry.getAvailable().length === 0) {
				return { unavailable: "no model is signed in" };
			}
			const routing = await loadRouting({
				settings: services.settingsManager,
				registry,
				...(options.agentDir ? { health: ModelHealth.create(options.agentDir) } : {}),
				...(options.router === undefined ? {} : { router: options.router }),
			});
			return {
				model: resolveModel(registry, routing.policy.tiers.fast),
				contractModel: resolveModel(registry, verifierModel(routing.policy.tiers)),
				registry,
				setupProposals: services.settingsManager.getSetupProposals(),
			};
		} catch (error) {
			return { unavailable: error instanceof Error ? error.message.replace(/\.$/u, "") : String(error) };
		}
	};
	const model = () => {
		ready ??= resolve();
		return ready;
	};
	const ask = async <T>(
		prompt: string,
		request: () => Promise<string>,
		maxTokens: number,
		check: (value: unknown) => Checked<T>,
		signal: AbortSignal | undefined,
		forRepair: boolean,
		forContract = false,
	): Promise<ModelReply<T>> => {
		const got = await model();
		if ("unavailable" in got) return { error: got.unavailable, costUsd: 0 };
		if (forRepair && !got.setupProposals) return { error: "setupProposals is off in settings", costUsd: 0 };
		const chosen = forContract ? got.contractModel : got.model;
		let answer: DeciderAnswer<T>;
		try {
			answer = await askForJson(
				{ model: chosen, registry: got.registry, ...(signal ? { signal } : {}) },
				prompt,
				await request(),
				maxTokens,
				check,
				1,
			);
		} catch (error) {
			signal?.throwIfAborted();
			return {
				error: error instanceof Error ? error.message : String(error),
				costUsd: 0,
				model: modelName(chosen),
			};
		}
		return {
			...(answer.value === undefined ? {} : { value: answer.value }),
			...(answer.error ? { error: answer.error } : {}),
			costUsd: answer.costUsd,
			model: answer.model,
		};
	};
	return {
		classify: (request, signal) =>
			ask(
				CLASSIFY_SYSTEM_PROMPT,
				async () => buildClassifyRequest(request),
				CLASSIFY_MAX_TOKENS,
				checkClassifyAnswer,
				signal,
				false,
			),
		repair: (request, signal) =>
			ask(
				REPAIR_SYSTEM_PROMPT,
				() => buildRepairRequest(request),
				REPAIR_MAX_TOKENS,
				checkRepairAnswer,
				signal,
				true,
			),
		requirements: (request, signal) =>
			ask(
				CONTRACT_SYSTEM_PROMPT,
				async () => buildContractRequest(request),
				CONTRACT_MAX_TOKENS,
				(value) => checkContractAnswer(value, request.max, request.files),
				signal,
				false,
				true,
			),
	};
}

function numbered(commands: readonly string[]): string {
	return commands.length === 0 ? "(none)" : commands.map((command, index) => `${index + 1}. ${command}`).join("\n");
}

function tail(output: string): string {
	return output.trimEnd().split("\n").slice(-MAX_OUTPUT_LINES).join("\n");
}

function cut(text: string): string {
	return text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS - 3)}...` : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
