import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { copyToClipboard, openUrl } from "@relay/coding-agent";
import { DEFAULT_AGENT_LIMITS } from "../agent-runner.js";
import { commandSucceeded, type GateRun, runCommand } from "../gates.js";
import {
	addDetachedWorktree,
	cloneRepository,
	fetchOrigin,
	removeWorktree,
	resolveSupervisorPaths,
	setCredentialHelper,
} from "../git.js";
import { DEFAULT_MAX_ATTEMPTS, QueueStore } from "../store.js";
import type { Task } from "../types.js";
import { applyBlueprint, type Blueprint, loadBlueprint, saveBlueprint } from "./blueprint.js";
import {
	blueprintPath,
	clearGitHubToken,
	githubTokenFile,
	type HarnessConfig,
	loadConfig,
	type RepoConfig,
	repoCheckoutPath,
	resolveGitHubToken,
	saveConfig,
	saveGitHubToken,
} from "./config.js";
import { type CommandKind, type DetectedCommand, defaultCommands, detectProject } from "./detect.js";
import {
	DeviceLoginError,
	ENV_CREDENTIAL_HELPER,
	envGitHubToken,
	fetchViewer,
	fileCredentialHelper,
	GH_CREDENTIAL_HELPER,
	GitHubError,
	type GitHubTokenSource,
	type GitHubViewer,
	getIssue,
	getRepository,
	ghCliToken,
	listOpenIssues,
	listRepositories,
	pollDeviceToken,
	type RepoSummary,
	requestDeviceCode,
} from "./github.js";
import {
	checkModel,
	type ModelEnvironment,
	modelSpec,
	openModelEnvironment,
	pickDefaultModel,
	signInProviders,
} from "./model.js";
import { type Choice, confirm, isInteractive, out, PromptCancelled, select, spin, text } from "./prompts.js";
import { formatDuration } from "./publish.js";
import {
	issuePrompt,
	suggestFromIssues,
	suggestFromSetup,
	type TaskSuggestion,
	type VerifiedCommand,
} from "./suggest.js";

const GITHUB_SCOPES = ["repo", "read:org", "workflow"];
const VERIFY_TIMEOUT_MS = 15 * 60 * 1000;
const VERIFY_ORDER: CommandKind[] = ["setup", "test", "lint", "typecheck"];
const CHECK_KINDS: CommandKind[] = ["test", "lint", "typecheck"];
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

const SOURCE_LABELS: Record<GitHubTokenSource, string> = {
	gh: "via GitHub CLI",
	env: "via environment token",
	device: "via browser login",
	token: "via pasted token",
};

const KIND_LABELS: Record<CommandKind, string> = {
	setup: "Setup",
	test: "Test",
	lint: "Lint",
	typecheck: "Typecheck",
	build: "Build",
};

export type StartChoice = "now" | "detach" | "queue";

export interface OnboardOptions {
	home: string;
	/** `owner/name`; skips the picker. */
	repo?: string;
	/** Accept every detected default. Needs a GitHub login that does not require a browser. */
	yes?: boolean;
}

export interface OnboardResult {
	fullName: string;
	repoPath: string;
	task?: Task;
	start?: StartChoice;
}

export interface GitHubLogin {
	token: string;
	source: GitHubTokenSource;
	viewer: GitHubViewer;
}

interface ChosenRepository extends RepoConfig {
	canPush: boolean;
}

interface Environment {
	blueprint: Blueprint;
	suggestions: TaskSuggestion[];
}

/** GitHub, repository, model, environment, first task. Each step reuses what an earlier run already established. */
export async function onboard(options: OnboardOptions): Promise<OnboardResult> {
	if (!options.yes && !isInteractive()) {
		throw new Error(
			"Onboarding needs an interactive terminal. Without one, run:\n" +
				"  relay-supervisor onboard --repo owner/name --yes\n" +
				"with GitHub CLI logged in or RELAY_GITHUB_TOKEN set, and a relay model sign-in or provider API key.",
		);
	}
	const config = await loadConfig(options.home);
	const github = await connectGitHub(options.home, config, options);
	const repo = await chooseRepository(options.home, config, github, options);
	const paths = await resolveSupervisorPaths(repo.path);
	const store = await QueueStore.init(paths.stateDir, { baseBranch: `origin/${repo.defaultBranch}` });
	await store.mutate((queue) => {
		queue.baseBranch = `origin/${repo.defaultBranch}`;
		queue.githubRepo = repo.canPush ? repo.fullName : undefined;
	});
	await ensureModel(repo.path, options);
	const environment = await setUpEnvironment(options.home, repo, paths.worktreesDir, store, options);
	const first = await chooseFirstTask(github, repo, store, environment, options);
	return { fullName: repo.fullName, repoPath: repo.path, ...first };
}

export async function connectGitHub(
	home: string,
	config: HarnessConfig,
	options: { yes?: boolean },
): Promise<GitHubLogin> {
	out.heading("GitHub");
	if (config.github) {
		const saved = await verifyToken(await resolveGitHubToken(home, config.github.source), config.github.source);
		if (saved) {
			reportLogin(saved);
			return saved;
		}
		out.warn(`The saved GitHub login (${SOURCE_LABELS[config.github.source]}) no longer works.`);
	}

	const envToken = envGitHubToken();
	const ghToken = await ghCliToken();
	const detected = [
		await verifyToken(envToken, "env"),
		ghToken !== envToken ? await verifyToken(ghToken, "gh") : undefined,
	];
	for (const login of detected) {
		if (!login) continue;
		if (options.yes || (await confirm(`Use GitHub account @${login.viewer.login}? ${SOURCE_LABELS[login.source]}`))) {
			return rememberLogin(home, config, login);
		}
	}
	if (options.yes) {
		throw new Error("No GitHub login found. Run `gh auth login` or set RELAY_GITHUB_TOKEN, then run again.");
	}

	while (true) {
		const method = await select({ message: "How should Relay connect to GitHub?", choices: loginMethods() });
		const login = method === "device" ? await deviceLogin() : method === "gh" ? await ghLogin() : await pastedToken();
		if (!login) continue;
		if (login.source === "device" || login.source === "token") {
			await saveGitHubToken(home, login.token);
		}
		return rememberLogin(home, config, login);
	}
}

export async function disconnectGitHub(home: string): Promise<GitHubTokenSource | undefined> {
	const config = await loadConfig(home);
	const source = config.github?.source;
	config.github = undefined;
	await saveConfig(home, config);
	await clearGitHubToken(home);
	return source;
}

function loginMethods(): Array<Choice<"device" | "gh" | "token">> {
	const methods: Array<Choice<"device" | "gh" | "token">> = [];
	if (process.env.RELAY_GITHUB_CLIENT_ID) {
		methods.push({ value: "device", label: "Log in with a code", description: "approve in the browser" });
	}
	if (ghInstalled()) {
		methods.push({ value: "gh", label: "Log in with GitHub CLI", description: "runs gh auth login" });
	}
	methods.push({
		value: "token",
		label: "Paste a token",
		description: "fine-grained or classic, with repository access",
	});
	return methods;
}

async function deviceLogin(): Promise<GitHubLogin | undefined> {
	const clientId = process.env.RELAY_GITHUB_CLIENT_ID ?? "";
	while (true) {
		const device = await requestDeviceCode(clientId, GITHUB_SCOPES);
		const copied = await copyToClipboard(device.userCode).then(
			() => true,
			() => false,
		);
		out.info(`Code ${out.code(device.userCode)}${copied ? out.muted("  copied to clipboard") : ""}`);
		out.dim(`Enter it at ${device.verificationUri}`);
		if (!remoteSession()) openUrl(device.verificationUri);
		try {
			const token = await spin(
				"Waiting for approval on GitHub",
				() => pollDeviceToken(clientId, device),
				() => "Approved on GitHub",
			);
			return verifyToken(token, "device");
		} catch (error) {
			if (!(error instanceof DeviceLoginError)) throw error;
			if (error.code === "expired" && (await confirm("The code expired. Get a new one?"))) continue;
			return undefined;
		}
	}
}

async function ghLogin(): Promise<GitHubLogin | undefined> {
	const exitCode = await new Promise<number | null>((resolve) => {
		const child = spawn(
			"gh",
			[
				"auth",
				"login",
				"--hostname",
				"github.com",
				"--git-protocol",
				"https",
				"--web",
				"--scopes",
				GITHUB_SCOPES.join(","),
			],
			{ stdio: "inherit" },
		);
		child.on("close", resolve);
		child.on("error", () => resolve(null));
	});
	if (exitCode !== 0) {
		out.fail("GitHub CLI login did not finish.");
		return undefined;
	}
	return verifyToken(await ghCliToken(), "gh");
}

async function pastedToken(): Promise<GitHubLogin | undefined> {
	out.dim("Create one at https://github.com/settings/personal-access-tokens/new");
	out.dim("with Contents and Pull requests set to read and write.");
	const login = await verifyToken(
		await text({ message: "GitHub token", placeholder: "github_pat_…", secret: true }),
		"token",
	);
	if (!login) out.fail("GitHub did not accept that token.");
	return login;
}

async function verifyToken(token: string | undefined, source: GitHubTokenSource): Promise<GitHubLogin | undefined> {
	if (!token) return undefined;
	try {
		return { token, source, viewer: await fetchViewer(token) };
	} catch (error) {
		if (error instanceof GitHubError && (error.status === 401 || error.status === 403)) return undefined;
		throw error;
	}
}

async function rememberLogin(home: string, config: HarnessConfig, login: GitHubLogin): Promise<GitHubLogin> {
	config.github = { source: login.source, login: login.viewer.login };
	await saveConfig(home, config);
	reportLogin(login);
	return login;
}

function reportLogin(login: GitHubLogin): void {
	out.ok(`@${login.viewer.login}`, SOURCE_LABELS[login.source]);
	if (login.viewer.scopes.length > 0 && !login.viewer.scopes.includes("repo")) {
		out.warn(
			"This login cannot reach private repositories or push branches.",
			login.source === "gh" ? "fix: gh auth refresh -s repo" : "use a token with repository access",
		);
	}
}

async function chooseRepository(
	home: string,
	config: HarnessConfig,
	github: GitHubLogin,
	options: OnboardOptions,
): Promise<ChosenRepository> {
	out.heading("Repository");
	let fullName = options.repo;
	if (!fullName && config.lastRepo && !options.yes && (await confirm(`Keep working on ${config.lastRepo}?`))) {
		fullName = config.lastRepo;
	}
	if (!fullName) {
		if (options.yes) throw new Error("Pass --repo owner/name to onboard without prompts.");
		fullName = await pickRepository(github);
	}
	const name = fullName;
	const summary = await spin(
		`Checking access to ${name}`,
		() => getRepository(github.token, name),
		(repo) => `${repo.fullName}  ${out.muted(describeRepository(repo))}`,
	);
	if (!summary.canPush) {
		out.warn("You can read but not push to this repository.", "tasks will commit locally; no pull requests");
	}

	const path = repoCheckoutPath(home, name);
	const helper = credentialHelperFor(home, github.source);
	if (existsSync(join(path, ".git"))) {
		await setCredentialHelper(path, helper);
		await spin(
			`Updating ${name}`,
			() => fetchOrigin(path),
			() => `Updated ${name}`,
		);
	} else {
		await mkdir(dirname(path), { recursive: true });
		await spin(
			`Cloning ${name}`,
			() => cloneRepository(`https://github.com/${name}.git`, path, helper),
			() => `Cloned ${name}`,
		);
	}

	const repo: RepoConfig = {
		fullName: name,
		path,
		defaultBranch: summary.defaultBranch,
		addedAt: config.repos[name]?.addedAt ?? Date.now(),
	};
	config.repos[name] = repo;
	config.lastRepo = name;
	await saveConfig(home, config);
	return { ...repo, canPush: summary.canPush };
}

async function pickRepository(github: GitHubLogin): Promise<string> {
	const repos = await spin(
		"Listing your repositories",
		() => listRepositories(github.token),
		(list) => `Found ${list.length} repositories`,
	);
	if (repos.length === 0) {
		out.warn("GitHub returned no repositories for this login.");
		out.dim(
			github.source === "gh"
				? "If your organization uses SSO: gh auth refresh -s repo,read:org"
				: "The token may need repository access, or SSO authorization for your organization.",
		);
	}
	const manual = ":manual";
	const choice = await select({
		message: "Which repository should Relay work on?",
		filterable: true,
		maxVisible: 10,
		hint: "type to filter · enter to choose · esc to stop",
		choices: [
			...repos.map((repo) => ({
				value: repo.fullName,
				label: repo.fullName,
				description: describeRepository(repo),
			})),
			{ value: manual, label: "Enter owner/name…" },
		],
	});
	if (choice !== manual) return choice;
	return text({
		message: "Repository",
		placeholder: "owner/name",
		validate: (value) => (REPO_NAME.test(value) ? undefined : "Use the form owner/name."),
	});
}

function describeRepository(repo: RepoSummary): string {
	return [
		repo.language,
		repo.private ? "private" : "public",
		repo.pushedAt ? `pushed ${timeAgo(repo.pushedAt)}` : undefined,
		repo.canPush ? undefined : "read-only",
	]
		.filter(Boolean)
		.join(" · ");
}

function credentialHelperFor(home: string, source: GitHubTokenSource): string {
	switch (source) {
		case "gh":
			return GH_CREDENTIAL_HELPER;
		case "env":
			return ENV_CREDENTIAL_HELPER;
		case "device":
		case "token":
			return fileCredentialHelper(githubTokenFile(home));
	}
}

async function ensureModel(repoPath: string, options: OnboardOptions): Promise<string> {
	out.heading("Model");
	let env = openModelEnvironment(repoPath);
	while (true) {
		const model = await pickDefaultModel(env);
		if (model) {
			try {
				const check = await spin(
					`Checking ${modelSpec(model)}`,
					async () => {
						const result = await checkModel(env, model);
						if (!result.ok) throw new Error(result.error ?? "no answer");
						return result;
					},
					(result) => `${result.spec}  ${out.muted(`answered in ${formatDuration(result.latencyMs)}`)}`,
				);
				return check.spec;
			} catch {
				// The failure line is already on screen; offer a sign-in.
			}
		} else {
			out.warn("Relay has no model sign-in or provider API key yet.");
		}
		if (options.yes) {
			throw new Error("No working model. Sign in with `relay` (/login) or set a provider API key, then run again.");
		}
		const stop = ":stop";
		const provider = await select({
			message: "Sign in to a model provider",
			choices: [
				...signInProviders(env).map((candidate) => ({ value: candidate.id, label: candidate.name })),
				{ value: stop, label: "Stop here", description: "set a provider API key, then run onboard again" },
			],
		});
		if (provider === stop) throw new PromptCancelled();
		await signIn(env, provider);
		env = openModelEnvironment(repoPath);
	}
}

async function signIn(env: ModelEnvironment, providerId: string): Promise<void> {
	out.dim("Waiting for the sign-in to finish in the browser…");
	await env.authStorage.login(providerId, {
		onAuth: ({ url, instructions }) => {
			if (instructions) out.info(instructions);
			out.dim(`Open ${url}`);
			if (!remoteSession()) openUrl(url);
		},
		onPrompt: (prompt) =>
			text({ message: prompt.message, placeholder: prompt.placeholder, allowEmpty: prompt.allowEmpty }),
		onProgress: (message) => out.dim(message),
		onSelect: (prompt) =>
			select({
				message: prompt.message,
				choices: prompt.options.map((option) => ({ value: option.id, label: option.label })),
			}).catch((error: unknown) => {
				if (error instanceof PromptCancelled) return undefined;
				throw error;
			}),
	});
	out.ok(`Signed in to ${providerId}`);
}

async function setUpEnvironment(
	home: string,
	repo: ChosenRepository,
	worktreesDir: string,
	store: QueueStore,
	options: OnboardOptions,
): Promise<Environment> {
	out.heading("Environment");
	const file = blueprintPath(home, repo.fullName);
	const saved = await loadBlueprint(file);
	if (
		saved &&
		(options.yes || (await confirm(`Use the saved setup for ${repo.fullName}? gates: ${saved.gates.join(", ")}`)))
	) {
		await store.mutate((queue) => applyBlueprint(queue, saved));
		out.ok("Using saved setup", file);
		return { blueprint: saved, suggestions: [] };
	}

	const detection = await detectProject(repo.path);
	if (detection.stack.length > 0) {
		out.ok(`Detected ${detection.stack.join(", ")}`, detection.runtime);
	} else {
		out.warn("Could not recognise this project's tooling.");
	}
	const detected = defaultCommands(detection);
	const commands: Partial<Record<CommandKind, string>> = {};
	for (const kind of [...VERIFY_ORDER, "build"] as CommandKind[]) {
		commands[kind] = detected[kind]?.command;
	}
	showCommands(commands, detected);

	let verified: VerifiedCommand[] = [];
	while (true) {
		const hasCheck = CHECK_KINDS.some((kind) => commands[kind]);
		if (options.yes && !hasCheck) {
			throw new Error("No test, lint or typecheck command was detected; run onboard interactively to add one.");
		}
		const action = options.yes
			? "run"
			: await select<"run" | "edit" | "skip">({
					message: hasCheck
						? "Run these commands now to check they work?"
						: "No test, lint or typecheck command found.",
					hint: "They run with your permissions, in a separate checkout of the default branch.",
					choices: hasCheck
						? [
								{ value: "run", label: "Run them", description: "recommended" },
								{ value: "edit", label: "Edit the commands first" },
								{
									value: "skip",
									label: "Skip the check",
									description: "problems surface in the first task instead",
								},
							]
						: [{ value: "edit", label: "Add commands" }],
				});
		if (action === "edit") {
			await editCommands(commands);
			showCommands(commands);
			continue;
		}
		if (action === "skip") break;
		verified = await verifyCommands(repo, worktreesDir, commands);
		const setup = verified.find((entry) => entry.kind === "setup");
		if (!setup || commandSucceeded(setup.run)) break;
		if (options.yes) throw new Error(`Setup failed: ${setup.command}`);
		const next = await select<"edit" | "stop">({
			message: "Setup failed, so the checks could not run.",
			choices: [
				{ value: "edit", label: "Edit the setup command and try again" },
				{ value: "stop", label: "Stop here", description: "fix the machine, then run onboard again" },
			],
		});
		if (next === "stop") throw new PromptCancelled();
		await editCommands(commands);
	}

	const gates: string[] = [];
	for (const kind of CHECK_KINDS) {
		const command = commands[kind];
		if (!command) continue;
		const result = verified.find((entry) => entry.kind === kind);
		if (!result || commandSucceeded(result.run)) {
			gates.push(command);
		} else if (
			!options.yes &&
			(await confirm(`Keep \`${command}\` as a gate? It fails today, so the first task should fix it.`))
		) {
			gates.push(command);
		}
	}
	if (gates.length === 0) {
		if (options.yes) throw new Error("No passing check to use as a gate.");
		gates.push(await text({ message: "Which command proves a task is done?", placeholder: "npm test" }));
	}

	const blueprint: Blueprint = {
		version: 1,
		repo: repo.fullName,
		runtime: detection.runtime,
		setup: commands.setup ? [commands.setup] : [],
		gates,
		build: commands.build,
		services: detection.services,
		secrets: detection.secrets,
		notes: detection.notes,
		verifiedAt: verified.length > 0 ? new Date().toISOString() : undefined,
	};
	await saveBlueprint(file, blueprint);
	await store.mutate((queue) => applyBlueprint(queue, blueprint));
	out.ok(`Saved setup with ${gates.length} gate${gates.length === 1 ? "" : "s"}`, file);
	if (detection.secrets.length > 0) {
		out.warn(`Tasks may need ${detection.secrets.join(", ")}`, "export them before running the supervisor");
	}
	if (detection.services.length > 0) {
		out.dim(`Not started automatically: ${detection.services.join(", ")}`);
	}
	return { blueprint, suggestions: suggestFromSetup(verified) };
}

function showCommands(
	commands: Partial<Record<CommandKind, string>>,
	detected: Partial<Record<CommandKind, DetectedCommand>> = {},
): void {
	for (const kind of [...VERIFY_ORDER, "build"] as CommandKind[]) {
		const command = commands[kind];
		if (!command) continue;
		const source = detected[kind]?.command === command ? detected[kind]?.source : undefined;
		out.info(`${kind.padEnd(9)} ${out.code(command)}${source ? `  ${out.muted(source)}` : ""}`);
	}
}

async function editCommands(commands: Partial<Record<CommandKind, string>>): Promise<void> {
	for (const kind of VERIFY_ORDER) {
		const value = await text({
			message: `${KIND_LABELS[kind]} command`,
			initial: commands[kind],
			placeholder: "leave empty to skip",
			allowEmpty: true,
		});
		commands[kind] = value || undefined;
	}
}

class CommandFailed extends Error {
	constructor(readonly run: GateRun) {
		super(run.timedOut ? "timed out" : `exit ${run.exitCode ?? "unknown"}`);
	}
}

async function verifyCommands(
	repo: ChosenRepository,
	worktreesDir: string,
	commands: Partial<Record<CommandKind, string>>,
): Promise<VerifiedCommand[]> {
	const dir = join(worktreesDir, "_verify");
	await removeWorktree(repo.path, dir).catch(() => undefined);
	await rm(dir, { recursive: true, force: true });
	await spin(
		"Preparing a clean checkout",
		() => addDetachedWorktree(repo.path, dir, `origin/${repo.defaultBranch}`),
		() => `Checked out ${repo.defaultBranch}`,
	);

	const controller = new AbortController();
	const interrupt = () => controller.abort();
	process.on("SIGINT", interrupt);
	const results: VerifiedCommand[] = [];
	try {
		for (const kind of VERIFY_ORDER) {
			const command = commands[kind];
			if (!command) continue;
			const run = await runVisibly(kind, command, dir, controller.signal);
			if (controller.signal.aborted) throw new PromptCancelled();
			results.push({ kind, command, run });
			if (kind === "setup" && !commandSucceeded(run)) break;
		}
	} finally {
		process.off("SIGINT", interrupt);
		await removeWorktree(repo.path, dir).catch(() => undefined);
	}
	return results;
}

async function runVisibly(kind: CommandKind, command: string, cwd: string, signal: AbortSignal): Promise<GateRun> {
	const label = `${kind.padEnd(9)} ${command}`;
	try {
		return await spin(label, async (update) => {
			const run = await runCommand(command, cwd, {
				timeoutMs: VERIFY_TIMEOUT_MS,
				signal,
				onOutput: (chunk) => {
					const line = lastLine(chunk);
					if (line) update(`${label}  ${line}`);
				},
			});
			if (!commandSucceeded(run)) throw new CommandFailed(run);
			return run;
		});
	} catch (error) {
		if (!(error instanceof CommandFailed)) throw error;
		for (const line of error.run.output.trimEnd().split("\n").slice(-12)) {
			out.dim(`│ ${line}`);
		}
		return error.run;
	}
}

async function chooseFirstTask(
	github: GitHubLogin,
	repo: ChosenRepository,
	store: QueueStore,
	environment: Environment,
	options: OnboardOptions,
): Promise<{ task?: Task; start?: StartChoice }> {
	if (options.yes) return {};
	out.heading("First task");
	const waiting = (await store.read()).tasks.filter((task) => task.status === "pending").length;
	if (waiting > 0) {
		out.info(`${waiting} task${waiting === 1 ? " is" : "s are"} already queued.`);
	}
	const issues = await spin(
		"Looking for a good first task",
		() => listOpenIssues(github.token, repo.fullName).catch(() => []),
		(list) => `Read ${list.length} open issues`,
	);
	const suggestions = [...environment.suggestions, ...suggestFromIssues(issues)];
	const typed = ":type";
	const later = ":later";
	const choice = await select({
		message: "What should Relay do first?",
		choices: [
			...suggestions.map((suggestion, index) => ({
				value: String(index),
				label: suggestion.title,
				description: suggestion.reason,
			})),
			{ value: typed, label: "Type a task…" },
			{ value: later, label: "Nothing yet", description: "add tasks later with relay-supervisor add" },
		],
	});
	if (choice === later) return {};
	const prompt =
		choice === typed
			? await text({ message: "Describe the task", placeholder: "Add pagination to GET /v1/invoices" })
			: await promptFor(suggestions[Number(choice)], github, repo);

	out.info(`goal       ${prompt.split("\n", 1)[0]}`);
	out.info(`done when  ${environment.blueprint.gates.map((gate) => out.code(gate)).join(", ")} all exit 0`);
	out.info(
		`limits     ${DEFAULT_MAX_ATTEMPTS} attempts, each up to ${DEFAULT_AGENT_LIMITS.maxTurns} turns and ${formatDuration(DEFAULT_AGENT_LIMITS.timeoutMs)}`,
	);
	out.info(
		`result     ${repo.canPush ? `a pull request on ${repo.fullName}, never merged` : "commits on a local branch"}`,
	);

	const start = await select<StartChoice>({
		message: "Start it?",
		choices: [
			{ value: "now", label: "Run now", description: "in this terminal; Ctrl+C puts it back in the queue" },
			{ value: "detach", label: "Run in the background", description: "keeps working after this terminal closes" },
			{ value: "queue", label: "Just queue it" },
		],
	});
	const task = await store.addTask({ prompt });
	out.ok(`Queued ${task.id}`, task.branch);
	return { task, start };
}

async function promptFor(suggestion: TaskSuggestion, github: GitHubLogin, repo: ChosenRepository): Promise<string> {
	if (suggestion.prompt) return suggestion.prompt;
	if (suggestion.issueNumber === undefined) return suggestion.title;
	const issue = await getIssue(github.token, repo.fullName, suggestion.issueNumber);
	return issuePrompt(repo.fullName, { number: suggestion.issueNumber, ...issue });
}

function lastLine(chunk: string): string | undefined {
	return chunk
		.split(/\r?\n|\r/)
		.map((line) => line.trim())
		.filter(Boolean)
		.at(-1)
		?.slice(0, 100);
}

function timeAgo(iso: string): string {
	const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
	const units: Array<[string, number]> = [
		["y", 31_536_000],
		["mo", 2_592_000],
		["d", 86_400],
		["h", 3_600],
		["m", 60],
	];
	for (const [unit, size] of units) {
		if (seconds >= size) return `${Math.floor(seconds / size)}${unit} ago`;
	}
	return "just now";
}

function remoteSession(): boolean {
	return Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
}

function ghInstalled(): boolean {
	try {
		execFileSync("gh", ["--version"], { stdio: "ignore", timeout: 5000 });
		return true;
	} catch {
		return false;
	}
}
