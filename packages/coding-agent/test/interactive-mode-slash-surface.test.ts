import { CombinedAutocompleteProvider, Container, type SlashCommand } from "@relay/tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SLASH_COMMAND_SURFACE } from "../src/core/slash-commands.js";
import { InteractiveMode, resolveShareUrl } from "../src/modes/interactive/interactive-mode.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

type Prototype = {
	getBuiltinSlashCommands(): SlashCommand[];
	setupEditorSubmitHandler(this: SubmitContext): void;
	handleHelpCommand(this: { chatContainer: Container; ui: { requestRender: () => void } }, all?: boolean): void;
	createBaseAutocompleteProvider(this: ProviderContext): CombinedAutocompleteProvider;
	getAutocompleteSourceLabel(sourceInfo?: unknown): string | undefined;
	getModelVerbCompletions(prefix: string): unknown;
	getThinkingLevelCompletions(prefix: string): unknown;
	getAvailableThinkingLevels(): string[];
	getHeartbeatArgumentCompletions(prefix: string): unknown;
};

type ConnectionCommand = { name: string; description: string; source: string; sourceInfo: unknown };

type ProviderContext = {
	connectionCommands: ReadonlyArray<ConnectionCommand>;
	connectionState: { availableThinkingLevels: string[]; thinkingLevel: string };
	skillCommands: Map<string, unknown>;
	settingsManager: { getEnableSkillCommands: () => boolean };
	fdPath: null;
	bindLocalSessionExtensions: false;
	getCurrentCwd: () => string;
	currentModelSupportsFastMode: () => boolean;
	getCachedModelCandidates: () => never[];
	getBuiltinSlashCommands: () => SlashCommand[];
	getAutocompleteSourceLabel: (sourceInfo?: unknown) => string | undefined;
	getModelVerbCompletions: (prefix: string) => unknown;
	getThinkingLevelCompletions: (prefix: string) => unknown;
	getAvailableThinkingLevels: () => string[];
	getHeartbeatArgumentCompletions: (prefix: string) => unknown;
	pastChatsForCompletion: () => never[];
	taskBoard: undefined;
};

const BUNDLED_SKILL: ConnectionCommand = {
	name: "skill:brain",
	description: "Think it through",
	source: "skill",
	sourceInfo: { scope: "user", source: "builtin", path: "brain" },
};

const USER_PROMPT_COMMAND: ConnectionCommand = {
	name: "ship",
	description: "Run the release checklist",
	source: "prompt",
	sourceInfo: { scope: "project", source: "local", path: ".relay/commands/ship.md" },
};

const USER_EXTENSION_COMMAND: ConnectionCommand = {
	name: "deploy",
	description: "Deploy the current branch",
	source: "extension",
	sourceInfo: { scope: "user", source: "local", path: "deploy.ts" },
};

function makeProvider(
	connectionCommands: ReadonlyArray<ConnectionCommand> = [BUNDLED_SKILL],
): CombinedAutocompleteProvider {
	const context: ProviderContext = {
		connectionCommands,
		connectionState: { availableThinkingLevels: ["off", "low", "medium", "high"], thinkingLevel: "medium" },
		skillCommands: new Map(),
		settingsManager: { getEnableSkillCommands: () => true },
		fdPath: null,
		bindLocalSessionExtensions: false,
		getCurrentCwd: () => "/tmp",
		currentModelSupportsFastMode: () => true,
		getCachedModelCandidates: () => [],
		getBuiltinSlashCommands: () => prototype.getBuiltinSlashCommands(),
		getAutocompleteSourceLabel: (sourceInfo?: unknown) => prototype.getAutocompleteSourceLabel(sourceInfo),
		getModelVerbCompletions: (prefix: string) => prototype.getModelVerbCompletions.call(context, prefix),
		getThinkingLevelCompletions: (prefix: string) => prototype.getThinkingLevelCompletions.call(context, prefix),
		getAvailableThinkingLevels: () => prototype.getAvailableThinkingLevels.call(context),
		getHeartbeatArgumentCompletions: (prefix: string) =>
			prototype.getHeartbeatArgumentCompletions.call(context, prefix),
		pastChatsForCompletion: () => [],
		taskBoard: undefined,
	};
	return prototype.createBaseAutocompleteProvider.call(context);
}

async function verbsAfter(provider: CombinedAutocompleteProvider, line: string): Promise<string[] | undefined> {
	const suggestions = await provider.getSuggestions([line], 0, line.length, {
		signal: new AbortController().signal,
	});
	return suggestions?.items.map((item) => item.label);
}

type SubmitContext = {
	defaultEditor: { onSubmit?: (text: string) => Promise<void> };
	editor: { getText: () => string; setText: (text: string) => void; addToHistory?: (text: string) => void };
	[key: string]: unknown;
};

const prototype = InteractiveMode.prototype as unknown as Prototype;

const HANDLERS = [
	"handleModelCommand",
	"handleEffortCommand",
	"handleFastCommand",
	"showModelsSelector",
	"handleResumeCommand",
	"handleNameCommand",
	"handleExportCommand",
	"handleImportCommand",
	"handleShareCommand",
	"handleSessionCommand",
	"handleContextCommand",
	"handleHeartbeatCommand",
	"showHeartbeatManager",
	"handleHotkeysCommand",
	"handleHelpCommand",
	"showUserMessageSelector",
	"handleCloneCommand",
	"showTreeSelector",
	"showConfigurationMenu",
	"showLogoutSelector",
	"handleAccountCommand",
	"handleMcpCommand",
	"handleClearCommand",
	"handleCopyCommand",
	"shutdown",
	"showError",
	"echoLocalCommand",
	"clearShortcutGuide",
	"handleModelPlaceCommand",
	"showResumePicker",
	"requestAgentsView",
	"handleLoginCommand",
	"handleLogoutCommand",
] as const;

type HandlerName = (typeof HANDLERS)[number];

function makeSubmitContext(): SubmitContext & Record<HandlerName, ReturnType<typeof vi.fn>> {
	let editorText = "";
	const context = {
		defaultEditor: {},
		editor: {
			getText: () => editorText,
			setText: (text: string) => {
				editorText = text;
			},
			addToHistory: vi.fn(),
		},
		submittedInputBehavior: "steer",
		inputSubmissionGeneration: 0,
		inputSubmissionsPending: 0,
		pendingPromptStashReleases: [],
		promptStashState: {},
	} as unknown as SubmitContext & Record<HandlerName, ReturnType<typeof vi.fn>>;
	for (const handler of HANDLERS) {
		context[handler] = vi.fn();
	}
	// Decision 20: /model's places (none, chat, claude, codex) are its own; any other word is the older model search.
	context.handleModelPlaceCommand = vi.fn(async (word: string) => ["", "chat", "claude", "codex"].includes(word));
	prototype.setupEditorSubmitHandler.call(context);
	return context;
}

async function submit(context: SubmitContext, text: string): Promise<void> {
	await context.defaultEditor.onSubmit?.(text);
}

function renderAll(container: Container, width = 100): string {
	return container.children
		.flatMap((child) => child.render(width))
		.join("\n")
		.replace(/\u001b\[[0-9;]*m/g, "")
		.replace(/\u001b/g, "");
}

/** The command set (decision 20), in order, with its descriptions. */
const SURFACE_ROWS: Array<[string, string]> = SLASH_COMMAND_SURFACE.map((row) => [row.name, row.description]);

describe("the command set a bare slash answers with (decision 20)", () => {
	it("puts the surfaced commands first, flat, in order, with the fixed descriptions", () => {
		const commands = prototype.getBuiltinSlashCommands();

		expect(commands.slice(0, 25).map((command) => [command.name, command.description])).toEqual(SURFACE_ROWS);
		// Flat surface: no row carries a group, on the front page or off it.
		for (const command of commands) {
			expect(command.group).toBeUndefined();
		}
		for (const command of commands.slice(25)) {
			expect(command.offSurface).toBe(true);
		}
	});

	it("keeps every older name attached to the command it reaches, with no alias rows", () => {
		const commands = prototype.getBuiltinSlashCommands();
		const byName = new Map(commands.map((command) => [command.name, command]));

		expect(byName.get("unattended")?.aliases).toContain("autonomous");
		expect(byName.get("rewind")?.aliases).toContain("fork");
		expect(byName.get("usage")?.aliases).toContain("context");
		expect(byName.get("resume")?.aliases).toContain("chats");
		expect(byName.get("login")?.aliases).toContain("connect");
		// Names that carry a verb stay as match keys and argument plumbing, with
		// no description of their own: nothing renders them as rows.
		expect(byName.get("fast")).toMatchObject({ completion: "model priority", aliasFor: "model" });
		expect(byName.get("fast")?.description).toBeUndefined();
		expect(byName.get("heartbeats")).toMatchObject({ completion: "repeat list" });
		for (const command of commands) {
			expect(command.description ?? "").not.toContain("Now /");
		}
	});

	it("answers a bare slash with exactly the command set: no headings, no alias rows", async () => {
		const provider = new CombinedAutocompleteProvider(
			[
				...prototype.getBuiltinSlashCommands(),
				{ name: "skill:brain", description: "Think it through", offSurface: true },
			],
			"/tmp",
		);

		const bare = await provider.getSuggestions(["/"], 0, 1, { signal: new AbortController().signal });

		expect(bare?.items.map((item) => item.label)).toEqual(SURFACE_ROWS.map(([name]) => name));
		expect(bare?.items.every((item) => item.selectable !== false)).toBe(true);
	});

	it("leaves the bundled skills off the list the real provider answers a bare slash with", async () => {
		const provider = makeProvider();

		const bare = await verbsAfter(provider, "/");
		expect(bare).toHaveLength(25);
		expect(bare?.filter((label) => label.startsWith("skill:"))).toEqual([]);
		expect(await verbsAfter(provider, "/skill:brain")).toEqual(["skill:brain"]);
	});

	// The rows to hide were the bundled ones. A user's own commands are few, they
	// are the ones this project wrote, and no manual lists them: taking them off
	// the bare "/" answer would leave them with nowhere to be found at all.
	it("keeps a user's prompt and extension commands on the list, after the command set", async () => {
		const provider = makeProvider([USER_PROMPT_COMMAND, USER_EXTENSION_COMMAND, BUNDLED_SKILL]);

		const suggestions = await provider.getSuggestions(["/"], 0, 1, { signal: new AbortController().signal });
		const labels = suggestions?.items.map((item) => item.label);

		expect(labels).toEqual([...SURFACE_ROWS.map(([name]) => name), "ship", "deploy"]);
		expect(suggestions?.items.every((item) => item.selectable !== false)).toBe(true);
		expect(labels).not.toContain("skill:brain");
		expect(suggestions?.items.find((item) => item.label === "ship")?.description).toBe("Run the release checklist");
	});

	it("offers a command's verbs once a space is typed after it", async () => {
		const provider = makeProvider();

		expect(await verbsAfter(provider, "/resume ")).toEqual(["open", "name", "export", "share", "import", "all"]);
		expect(await verbsAfter(provider, "/model ")).toEqual([
			"chat",
			"claude",
			"codex",
			"thinking",
			"priority",
			"shortlist",
		]);
		expect(await verbsAfter(provider, "/login ")).toEqual([
			"relay",
			"claude",
			"codex",
			"api",
			"providers",
			"tools",
			"signout",
			"--device",
		]);
		expect(await verbsAfter(provider, "/rewind ")).toEqual(["clone", "tree"]);
		expect(await verbsAfter(provider, "/usage ")).toEqual(["session"]);
		expect(await verbsAfter(provider, "/login t")).toEqual(["tools"]);
	});

	// An older name is the same command: whatever the name it resolves to answers
	// after a space, it answers too, from the point it resolves to. This is the
	// 0.6.76 second tier, and taxonomy v3 keeps it working exactly.
	it("answers the second tier for an older name exactly as the name it resolves to", async () => {
		const provider = makeProvider();

		// Names with no verb of their own reach the whole list their command offers.
		expect(await verbsAfter(provider, "/fork ")).toEqual(await verbsAfter(provider, "/rewind "));
		expect(await verbsAfter(provider, "/context ")).toEqual(await verbsAfter(provider, "/usage "));
		expect(await verbsAfter(provider, "/heartbeat ")).toEqual(await verbsAfter(provider, "/repeat "));
		expect(await verbsAfter(provider, "/chats ")).toEqual(await verbsAfter(provider, "/resume "));
		expect(await verbsAfter(provider, "/connect ")).toEqual(await verbsAfter(provider, "/login "));
		expect(await verbsAfter(provider, "/connect t")).toEqual(["tools"]);

		// Names that carry a verb continue past it: /effort is /model thinking, so
		// it offers the thinking levels rather than the verbs it has already picked.
		expect(await verbsAfter(provider, "/effort ")).toEqual(["off", "low", "medium", "high"]);
		expect(await verbsAfter(provider, "/effort ")).toEqual(await verbsAfter(provider, "/model thinking "));
		expect(await verbsAfter(provider, "/thinking h")).toEqual(["high"]);
		expect(await verbsAfter(provider, "/session ")).toEqual(await verbsAfter(provider, "/usage session "));
	});

	it("surfaces the target row, not an alias row, when an older name is typed", async () => {
		const provider = new CombinedAutocompleteProvider(prototype.getBuiltinSlashCommands(), "/tmp");
		const signal = new AbortController().signal;

		// The row is the command's own: its description, its hint, its completion.
		// The dim margin says which name matched.
		const fork = await provider.getSuggestions(["/fork"], 0, 5, { signal });
		expect(fork?.items).toEqual([
			{
				value: "rewind",
				label: "rewind",
				description: "Go back to an earlier message",
				argumentHint: "[clone|tree]",
				sourceTag: "also /fork",
			},
		]);

		const chats = await provider.getSuggestions(["/chats"], 0, 6, { signal });
		expect(chats?.items).toEqual([
			{
				value: "resume",
				label: "resume",
				description: "Pick a past chat in this repo and continue it",
				argumentHint: "[id|open|name|export|share|import]",
				sourceTag: "also /chats",
				takesArgument: true,
			},
		]);

		// An older name with a verb shows /model's row but completes with its verb, so Enter runs it (24 Nov 2026: Enter on
		// /effort or /thinking inserted "/model " and waited, so neither reached the thinking levels).
		const scoped = await provider.getSuggestions(["/scoped-models"], 0, 14, { signal });
		expect(scoped?.items).toEqual([
			{
				value: "model shortlist",
				label: "model",
				description: "Chat and agent models; /effort sets how hard they think",
				sourceTag: "also /scoped-models",
			},
		]);
		for (const name of ["effort", "thinking"]) {
			const typed = `/${name}`;
			const items = (await provider.getSuggestions([typed], 0, typed.length, { signal }))?.items;
			expect(items).toEqual([expect.objectContaining({ value: "model thinking", label: "model" })]);
			expect(items?.[0]?.takesArgument).toBeUndefined();
			expect(provider.applyCompletion([typed], 0, typed.length, items![0]!, typed).lines).toEqual([
				"/model thinking ",
			]);
		}

		const skill = await provider.getSuggestions(["/skill"], 0, 6, { signal });
		expect(skill).toBeNull();
	});

	it("never renders a popup item that lectures about what a name is now", async () => {
		const provider = makeProvider();
		const signal = new AbortController().signal;
		const everyName = prototype
			.getBuiltinSlashCommands()
			.flatMap((command) => [command.name, ...(command.aliases ?? [])]);

		for (const name of everyName) {
			const typed = `/${name}`;
			const suggestions = await provider.getSuggestions([typed], 0, typed.length, { signal });
			for (const item of suggestions?.items ?? []) {
				expect(item.description ?? "").not.toContain("Now /");
			}
		}
	});

	// Hiding a command behind a newer name is only not a deletion if typing the
	// old name still finds it. Every name that shipped in 0.6.75 and 0.6.76:
	it("finds every name a user could already type", async () => {
		const provider = makeProvider();
		const signal = new AbortController().signal;
		const shipped = [
			"settings",
			"model",
			"effort",
			"fast",
			"scoped-models",
			"export",
			"import",
			"share",
			"copy",
			"btw",
			"name",
			"session",
			"system-prompt",
			"logs",
			"traces",
			"context",
			"changelog",
			"update",
			"hotkeys",
			"keys",
			"fork",
			"clone",
			"tree",
			"login",
			"logout",
			"account",
			"mcp",
			"new",
			"compact",
			"refine",
			"memory",
			"goal",
			"autonomous",
			"unattended",
			"rlm-max-depth",
			"heartbeat",
			"heartbeats",
			"repeat",
			"resume",
			"chats",
			"connect",
			"reload",
			"fullscreen",
			"quit",
			"clear",
			"usage",
			"rewind",
			"thinking",
			"rename",
			"side",
			"help",
		];

		const missing: string[] = [];
		for (const name of shipped) {
			const typed = `/${name}`;
			const suggestions = await provider.getSuggestions([typed], 0, typed.length, { signal });
			// The row shown is the command the name reaches: its own row when the
			// name is current, the target's row (naming the match) when it is older.
			const found = suggestions?.items.some((item) => item.label === name || item.sourceTag === `also /${name}`);
			if (!found) missing.push(name);
		}

		expect(missing).toEqual([]);
	});
});

describe("older slash command names still run", () => {
	it("routes the names that moved under /rewind, /usage and /resume", async () => {
		const context = makeSubmitContext();

		await submit(context, "/fork");
		expect(context.showUserMessageSelector).toHaveBeenCalledOnce();
		await submit(context, "/clone");
		expect(context.handleCloneCommand).toHaveBeenCalledOnce();
		await submit(context, "/tree");
		expect(context.showTreeSelector).toHaveBeenCalledOnce();
		await submit(context, "/rewind");
		expect(context.showUserMessageSelector).toHaveBeenCalledTimes(2);

		await submit(context, "/context");
		expect(context.handleContextCommand).toHaveBeenCalledOnce();
		await submit(context, "/session");
		expect(context.handleSessionCommand).toHaveBeenCalledOnce();
		await submit(context, "/usage");
		expect(context.handleContextCommand).toHaveBeenCalledTimes(2);
		await submit(context, "/usage session");
		expect(context.handleSessionCommand).toHaveBeenCalledTimes(2);

		// Decision 20: a bare /resume picks one of this repo's past chats inline; /resume all is the agents view.
		await submit(context, "/resume");
		expect(context.showResumePicker).toHaveBeenCalledOnce();
		await submit(context, "/resume all");
		expect(context.requestAgentsView).toHaveBeenCalledOnce();
		await submit(context, "/resume 42");
		expect(context.handleResumeCommand).toHaveBeenCalledWith("42");
		await submit(context, "/resume open 42");
		expect(context.handleResumeCommand).toHaveBeenCalledTimes(2);
		await submit(context, "/export report.html");
		expect(context.handleExportCommand).toHaveBeenCalledWith("/export report.html");
		await submit(context, "/import chat.jsonl");
		expect(context.handleImportCommand).toHaveBeenCalledWith("/import chat.jsonl");
		await submit(context, "/share");
		expect(context.handleShareCommand).toHaveBeenCalledOnce();
		await submit(context, "/chats");
		expect(context.showResumePicker).toHaveBeenCalledTimes(2);
		await submit(context, "/chats open 42");
		expect(context.handleResumeCommand).toHaveBeenCalledWith("42");
		await submit(context, "/chats name ship it");
		expect(context.handleNameCommand).toHaveBeenCalledWith("/name ship it");
		await submit(context, "/resume name ship it");
		expect(context.handleNameCommand).toHaveBeenCalledTimes(2);
		await submit(context, "/chats export out.html");
		expect(context.handleExportCommand).toHaveBeenCalledWith("/export out.html");
	});

	it("routes the names that moved under /model", async () => {
		const context = makeSubmitContext();

		await submit(context, "/effort");
		expect(context.handleEffortCommand).toHaveBeenCalledWith("");
		await submit(context, "/thinking");
		expect(context.handleEffortCommand).toHaveBeenCalledTimes(2);
		await submit(context, "/model thinking high");
		expect(context.handleEffortCommand).toHaveBeenCalledWith("high");
		await submit(context, "/fast");
		expect(context.handleFastCommand).toHaveBeenCalledOnce();
		await submit(context, "/model priority");
		expect(context.handleFastCommand).toHaveBeenCalledTimes(2);
		await submit(context, "/scoped-models");
		expect(context.showModelsSelector).toHaveBeenCalledOnce();
		await submit(context, "/model shortlist");
		expect(context.showModelsSelector).toHaveBeenCalledTimes(2);
		await submit(context, "/model haiku");
		expect(context.handleModelCommand).toHaveBeenCalledWith("haiku");
		await submit(context, "/model");
		expect(context.handleModelPlaceCommand).toHaveBeenLastCalledWith("", undefined);
		await submit(context, "/model claude opus");
		expect(context.handleModelPlaceCommand).toHaveBeenLastCalledWith("claude", "opus");
		expect(context.handleModelCommand).toHaveBeenCalledTimes(1);

		await submit(context, "/fast now");
		expect(context.showError).toHaveBeenCalledWith("Usage: /model priority");
		expect(context.handleFastCommand).toHaveBeenCalledTimes(2);
	});

	it("routes /login, /account, /logout and /mcp, and every /connect spelling onto them", async () => {
		const context = makeSubmitContext();

		// Decision 20: /login is one list (Relay, claude, codex, chat AI), or one place by name.
		await submit(context, "/login");
		expect(context.handleLoginCommand).toHaveBeenLastCalledWith(undefined);
		await submit(context, "/connect");
		expect(context.handleLoginCommand).toHaveBeenCalledTimes(2);
		await submit(context, "/login claude");
		expect(context.handleLoginCommand).toHaveBeenLastCalledWith("claude");
		await submit(context, "/connect providers");
		expect(context.showConfigurationMenu).toHaveBeenCalledWith("providers");
		// PROV-06: the same list, as if no browser were here.
		await submit(context, "/login --device");
		expect(context.showConfigurationMenu).toHaveBeenLastCalledWith("providers", undefined, { device: true });
		expect(context.showConfigurationMenu).toHaveBeenCalledTimes(2);

		await submit(context, "/logout");
		expect(context.handleLogoutCommand).toHaveBeenCalledOnce();
		await submit(context, "/connect signout");
		expect(context.showLogoutSelector).toHaveBeenCalledOnce();

		await submit(context, "/account");
		expect(context.handleAccountCommand).toHaveBeenCalledWith("/account", "");
		await submit(context, "/account reporting off");
		expect(context.handleAccountCommand).toHaveBeenCalledWith("/account reporting off", "reporting off");

		await submit(context, "/mcp");
		expect(context.handleMcpCommand).toHaveBeenCalledWith("");
		await submit(context, "/mcp add linear");
		expect(context.handleMcpCommand).toHaveBeenCalledWith("add linear");
		await submit(context, "/connect tools");
		expect(context.handleMcpCommand).toHaveBeenCalledTimes(3);
		await submit(context, "/connect tools add linear");
		expect(context.handleMcpCommand).toHaveBeenCalledWith("add linear");
	});

	it("routes the names that moved under /repeat and /keys", async () => {
		const context = makeSubmitContext();

		await submit(context, "/heartbeat every 5m ping");
		expect(context.handleHeartbeatCommand).toHaveBeenCalledWith("/heartbeat every 5m ping");
		await submit(context, "/heartbeats");
		expect(context.showHeartbeatManager).toHaveBeenCalledOnce();
		await submit(context, "/repeat list");
		expect(context.showHeartbeatManager).toHaveBeenCalledTimes(2);

		await submit(context, "/hotkeys");
		expect(context.handleHotkeysCommand).toHaveBeenCalledOnce();
		await submit(context, "/keys");
		expect(context.handleHotkeysCommand).toHaveBeenCalledTimes(2);
	});

	it("answers /help, /help all and /quit", async () => {
		const context = makeSubmitContext();

		await submit(context, "/help");
		expect(context.handleHelpCommand).toHaveBeenCalledWith(false);
		await submit(context, "/help all");
		expect(context.handleHelpCommand).toHaveBeenCalledWith(true);
		await submit(context, "/quit");
		expect(context.shutdown).toHaveBeenCalledOnce();
	});
});

describe("/share", () => {
	const originalRelayViewer = process.env.RELAY_SHARE_VIEWER_URL;
	const originalPiViewer = process.env.PI_SHARE_VIEWER_URL;
	const GIST_URL = "https://gist.github.com/octocat/abc123";

	afterEach(() => {
		if (originalRelayViewer === undefined) delete process.env.RELAY_SHARE_VIEWER_URL;
		else process.env.RELAY_SHARE_VIEWER_URL = originalRelayViewer;
		if (originalPiViewer === undefined) delete process.env.PI_SHARE_VIEWER_URL;
		else process.env.PI_SHARE_VIEWER_URL = originalPiViewer;
	});

	// It printed two URLs, and the one under the more official label was the
	// synthesized one: a gist link rebuilt from the id alone, without the owner
	// segment that makes it resolve.
	it("prints the URL gh returned when no viewer is configured", () => {
		delete process.env.RELAY_SHARE_VIEWER_URL;
		delete process.env.PI_SHARE_VIEWER_URL;

		expect(resolveShareUrl(GIST_URL, "abc123")).toBe(GIST_URL);
	});

	it("prints the configured viewer's URL when there is one", () => {
		process.env.RELAY_SHARE_VIEWER_URL = "https://viewer.example/session/";

		expect(resolveShareUrl(GIST_URL, "abc123")).toBe("https://viewer.example/session/#abc123");
	});
});

describe("/help", () => {
	beforeAll(() => initTheme("dark"));

	function renderHelp(all = false): string {
		const context = { chatContainer: new Container(), ui: { requestRender: vi.fn() } };
		prototype.handleHelpCommand.call(context, all);
		expect(context.ui.requestRender).toHaveBeenCalled();
		return renderAll(context.chatContainer, 140);
	}

	it("answers by default with the command set: its groups, each row with what it takes and its shell form", () => {
		const output = renderHelp();

		expect(output).toContain("Commands");
		for (const group of ["Chat", "Tasks", "Account and models", "Relay"]) {
			expect(output).toMatch(new RegExp(`^\\s+${group}\\s*$`, "m"));
		}
		expect(output).toMatch(/\/new\s+Start a new chat/);
		expect(output).toMatch(/\/resume \[chat\]\s+Pick a past chat in this repo and continue it/);
		expect(output).toMatch(/\/why <task>\s+Why this agent, and what was proven\s+relay why/);
		expect(output).toMatch(/\/login\s+Sign in to Relay, connect Claude, ChatGPT or an API key\s+relay login/);
		expect(output).toMatch(/\/model \[chat\|claude\|codex\] \[model\]\s+Chat and agent models; \/effort sets/);
		expect(output).toMatch(/\/doctor\s+Check Relay's setup and say how to fix what is wrong\s+relay doctor/);
		// Commands with no customer value are off the page; one line says they still run.
		for (const name of ["/goal", "/unattended", "/memory", "/rlm-max-depth", "/mcp", "/account", "/queue"]) {
			expect(output).not.toContain(`${name} `);
		}
		expect(output).toContain("Other commands and older names still run when typed: /help all lists them.");
		expect(output).not.toContain("Now /");
	});

	it("at 80 columns drops the shell forms so every description fits", () => {
		const context = {
			chatContainer: new Container(),
			ui: { requestRender: vi.fn(), terminal: { columns: 80 } },
		};
		prototype.handleHelpCommand.call(context as never, false);
		const output = renderAll(context.chatContainer, 80);
		expect(output).not.toContain("relay why");
		expect(output).toContain("Sign in to Relay, connect Claude, ChatGPT or an API key");
		for (const line of output.split("\n").filter((row) => row.trimStart().startsWith("/"))) {
			expect(line.length).toBeLessThanOrEqual(80);
		}
	});

	it("fits the default page on one 40-row screen", () => {
		const output = renderHelp();

		expect(output.split("\n").length).toBeLessThanOrEqual(40);
	});

	// "What every command does" has to mean every command: the set, everything off it, and every older name.
	it("lists every command and what it does under /help all", () => {
		const output = renderHelp(true);

		for (const [name, description] of SURFACE_ROWS) {
			expect(output).toMatch(new RegExp(`/${name}\\s`));
			expect(output).toContain(description.slice(0, 40));
		}
		expect(output).toContain("more");
		const offSurface: Array<[string, string]> = [
			["account", "Your Relay account: who is signed in"],
			["mcp", "Connect and manage MCP tools"],
			["goal", "Give Relay something to keep working toward"],
			["unattended", "Let Relay keep working while you are away"],
			["memory", "Update what Relay remembers"],
			["repeat", "Set or view a repeating instruction"],
			["keys", "Show every keyboard shortcut"],
			["logs", "Show where daemon and client logs are saved"],
			["traces", "Preview, upload, or configure Relay traces"],
			["system-prompt", "Show the exact system prompt sent to the model"],
			["changelog", "Show what changed in each release"],
			["reload", "Reload keybindings, extensions, skills, prompts, and themes"],
			["fullscreen", "Draw over the whole terminal"],
			["screen", "Inline (the default) or fullscreen"],
			["motion", "How much moves"],
			["rlm-max-depth", "Set/view the per-chat persistent RLM max depth"],
			["btw", "Ask a question on the side"],
			["name", "Set or show the name of this chat"],
		];
		for (const [name, description] of offSurface) {
			expect(output).toContain(`/${name}`);
			expect(output).toContain(description);
		}
	});

	it("lists every older name with what it runs today under /help all", () => {
		const output = renderHelp(true);

		expect(output).toContain("older names");
		const olderNames: Array<[string, string]> = [
			["chats", "runs /resume"],
			["fork", "runs /rewind"],
			["clone", "runs /rewind clone"],
			["tree", "runs /rewind tree"],
			["context", "runs /usage"],
			["session", "runs /usage session"],
			["export", "runs /resume export"],
			["import", "runs /resume import"],
			["share", "runs /resume share"],
			["connect", "runs /login"],
			["autonomous", "runs /unattended"],
			["effort", "runs /model thinking"],
			["thinking", "runs /model thinking"],
			["fast", "runs /model priority"],
			["scoped-models", "runs /model shortlist"],
			["rename", "runs /name"],
			["side", "runs /btw"],
			["hotkeys", "runs /keys"],
			["refine", "runs /memory"],
			["heartbeat", "runs /repeat"],
			["heartbeats", "runs /repeat list"],
		];
		for (const [name, runs] of olderNames) {
			expect(output).toMatch(new RegExp(`/${name}\\b[^\\n]*${runs}`));
		}
		expect(olderNames).toHaveLength(21);
	});
});
