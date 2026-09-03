import { CombinedAutocompleteProvider, Container, type SlashCommand } from "@relay/tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { InteractiveMode, resolveShareUrl } from "../src/modes/interactive/interactive-mode.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

type Prototype = {
	getBuiltinSlashCommands(): SlashCommand[];
	setupEditorSubmitHandler(this: SubmitContext): void;
	handleHelpCommand(this: { chatContainer: Container; ui: { requestRender: () => void } }): void;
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
	"handleRelayCommand",
	"handleMcpCommand",
	"handleClearCommand",
	"handleCopyCommand",
	"shutdown",
	"showError",
	"echoLocalCommand",
	"clearShortcutGuide",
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
		.replace(/\[[0-9;]*m/g, "");
}

describe("the twelve rows a bare slash answers with", () => {
	it("puts the surfaced commands first, in order, each under its group", () => {
		const commands = prototype.getBuiltinSlashCommands();

		expect(commands.slice(0, 12).map((command) => [command.group, command.name])).toEqual([
			["chat", "new"],
			["chat", "rewind"],
			["chat", "compact"],
			["chat", "usage"],
			["chat", "chats"],
			["work", "goal"],
			["work", "unattended"],
			["setup", "model"],
			["setup", "connect"],
			["setup", "settings"],
			["relay", "help"],
			["relay", "quit"],
		]);
		for (const command of commands.slice(12)) {
			expect(command.group).toBeUndefined();
		}
	});

	it("keeps every older name in the list, off the surface, saying where it went", () => {
		const commands = prototype.getBuiltinSlashCommands();
		const byName = new Map(commands.map((command) => [command.name, command]));

		expect(byName.get("unattended")?.aliases).toContain("autonomous");
		expect(byName.get("rewind")?.aliases).toContain("fork");
		expect(byName.get("usage")?.aliases).toContain("context");
		expect(byName.get("fast")).toMatchObject({ completion: "model priority", description: "Now /model priority" });
		expect(byName.get("mcp")).toMatchObject({ completion: "connect tools", description: "Now /connect tools" });
		expect(byName.get("heartbeats")).toMatchObject({ completion: "repeat list" });
	});

	it("answers a bare slash with four headings and twelve rows, and no skill among them", async () => {
		const provider = new CombinedAutocompleteProvider(
			[
				...prototype.getBuiltinSlashCommands(),
				{ name: "skill:brain", description: "Think it through", offSurface: true },
			],
			"/tmp",
		);

		const bare = await provider.getSuggestions(["/"], 0, 1, { signal: new AbortController().signal });

		expect(bare?.items.map((item) => (item.selectable === false ? `# ${item.label}` : item.label))).toEqual([
			"# chat",
			"new",
			"rewind",
			"compact",
			"usage",
			"chats",
			"# work",
			"goal",
			"unattended",
			"# setup",
			"model",
			"connect",
			"settings",
			"# relay",
			"help",
			"quit",
		]);
	});

	it("leaves the bundled skills off the list the real provider answers a bare slash with", async () => {
		const provider = makeProvider();

		const bare = await verbsAfter(provider, "/");
		expect(bare).toHaveLength(16);
		expect(bare?.filter((label) => label.startsWith("skill:"))).toEqual([]);
		expect(await verbsAfter(provider, "/skill:brain")).toEqual(["skill:brain"]);
	});

	// The rows to hide were the bundled ones. A user's own commands are few, they
	// are the ones this project wrote, and no manual lists them: taking them off
	// the bare "/" answer would leave them with nowhere to be found at all.
	it("keeps a user's prompt and extension commands on the list, under their own heading", async () => {
		const provider = makeProvider([USER_PROMPT_COMMAND, USER_EXTENSION_COMMAND, BUNDLED_SKILL]);

		const suggestions = await provider.getSuggestions(["/"], 0, 1, { signal: new AbortController().signal });
		const labels = suggestions?.items.map((item) => (item.selectable === false ? `# ${item.label}` : item.label));

		expect(labels?.slice(-3)).toEqual(["# yours", "ship", "deploy"]);
		expect(labels).not.toContain("skill:brain");
		expect(suggestions?.items.find((item) => item.label === "ship")?.description).toBe("Run the release checklist");
	});

	it("offers a command's verbs once a space is typed after it", async () => {
		const provider = makeProvider();

		expect(await verbsAfter(provider, "/chats ")).toEqual(["open", "name", "export", "share", "import"]);
		expect(await verbsAfter(provider, "/model ")).toEqual(["thinking", "priority", "shortlist"]);
		expect(await verbsAfter(provider, "/connect ")).toEqual(["relay", "providers", "tools", "signout"]);
		expect(await verbsAfter(provider, "/rewind ")).toEqual(["clone", "tree"]);
		expect(await verbsAfter(provider, "/usage ")).toEqual(["session"]);
		expect(await verbsAfter(provider, "/connect t")).toEqual(["tools"]);
	});

	// An older name is the same command: whatever the name it resolves to answers
	// after a space, it answers too, from the point it resolves to. Alias rows
	// carried no completions of their own, so the second tier stopped dead at
	// every older name a user still types.
	it("answers the second tier for an older name exactly as the name it resolves to", async () => {
		const provider = makeProvider();

		// Names with no verb of their own reach the whole list their command offers.
		expect(await verbsAfter(provider, "/fork ")).toEqual(await verbsAfter(provider, "/rewind "));
		expect(await verbsAfter(provider, "/context ")).toEqual(await verbsAfter(provider, "/usage "));
		expect(await verbsAfter(provider, "/heartbeat ")).toEqual(await verbsAfter(provider, "/repeat "));

		// Names that carry a verb continue past it: /effort is /model thinking, so
		// it offers the thinking levels rather than the verbs it has already picked.
		expect(await verbsAfter(provider, "/effort ")).toEqual(["off", "low", "medium", "high"]);
		expect(await verbsAfter(provider, "/effort ")).toEqual(await verbsAfter(provider, "/model thinking "));
		expect(await verbsAfter(provider, "/thinking h")).toEqual(["high"]);
		expect(await verbsAfter(provider, "/session ")).toEqual(await verbsAfter(provider, "/usage session "));
	});

	it("gives a hidden command a row of its own when its older name is typed", async () => {
		const provider = new CombinedAutocompleteProvider(prototype.getBuiltinSlashCommands(), "/tmp");
		const signal = new AbortController().signal;

		// The older name takes the same arguments as the name it moved to, so it
		// shows the same hint rather than looking like a command that takes none.
		const fork = await provider.getSuggestions(["/fork"], 0, 5, { signal });
		expect(fork?.items).toEqual([
			{ value: "rewind", label: "fork", description: "Now /rewind", argumentHint: "[clone|tree]" },
		]);

		const scoped = await provider.getSuggestions(["/scoped-models"], 0, 14, { signal });
		expect(scoped?.items).toEqual([
			{ value: "model shortlist", label: "scoped-models", description: "Now /model shortlist" },
		]);

		const skill = await provider.getSuggestions(["/skill"], 0, 6, { signal });
		expect(skill).toBeNull();
	});

	// Hiding a command behind a newer name is only not a deletion if typing the
	// old name still finds it. Every name that shipped before the list shrank:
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
			"fork",
			"clone",
			"tree",
			"login",
			"logout",
			"relay",
			"mcp",
			"new",
			"compact",
			"refine",
			"goal",
			"autonomous",
			"rlm-max-depth",
			"heartbeat",
			"heartbeats",
			"resume",
			"reload",
			"fullscreen",
			"quit",
			"clear",
			"usage",
			"thinking",
			"rename",
			"side",
		];

		const missing: string[] = [];
		for (const name of shipped) {
			const typed = `/${name}`;
			const suggestions = await provider.getSuggestions([typed], 0, typed.length, { signal });
			if (!suggestions?.items.some((item) => item.label === name)) missing.push(name);
		}

		expect(missing).toEqual([]);
	});
});

describe("older slash command names still run", () => {
	it("routes the names that moved under /rewind, /usage and /chats", async () => {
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

		await submit(context, "/resume 42");
		expect(context.handleResumeCommand).toHaveBeenCalledWith("42");
		await submit(context, "/export report.html");
		expect(context.handleExportCommand).toHaveBeenCalledWith("/export report.html");
		await submit(context, "/import chat.jsonl");
		expect(context.handleImportCommand).toHaveBeenCalledWith("/import chat.jsonl");
		await submit(context, "/share");
		expect(context.handleShareCommand).toHaveBeenCalledOnce();
		await submit(context, "/chats");
		expect(context.handleResumeCommand).toHaveBeenCalledWith("");
		await submit(context, "/chats name ship it");
		expect(context.handleNameCommand).toHaveBeenCalledWith("/name ship it");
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
		expect(context.handleModelCommand).toHaveBeenCalledWith(undefined);

		await submit(context, "/fast now");
		expect(context.showError).toHaveBeenCalledWith("Usage: /model priority");
		expect(context.handleFastCommand).toHaveBeenCalledTimes(2);
	});

	it("routes the names that moved under /connect, /repeat and /keys", async () => {
		const context = makeSubmitContext();

		await submit(context, "/login");
		expect(context.showConfigurationMenu).toHaveBeenCalledWith("providers");
		await submit(context, "/connect");
		expect(context.showConfigurationMenu).toHaveBeenCalledTimes(2);
		await submit(context, "/logout");
		expect(context.showLogoutSelector).toHaveBeenCalledOnce();
		await submit(context, "/relay login");
		expect(context.handleRelayCommand).toHaveBeenCalledWith("/relay login", "login");
		await submit(context, "/mcp add linear");
		expect(context.handleMcpCommand).toHaveBeenCalledWith("add linear");
		await submit(context, "/connect tools");
		expect(context.handleMcpCommand).toHaveBeenCalledWith("");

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

	it("answers /help and /quit", async () => {
		const context = makeSubmitContext();

		await submit(context, "/help");
		expect(context.handleHelpCommand).toHaveBeenCalledOnce();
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

	function renderHelp(): string {
		const context = { chatContainer: new Container(), ui: { requestRender: vi.fn() } };
		prototype.handleHelpCommand.call(context);
		expect(context.ui.requestRender).toHaveBeenCalled();
		return renderAll(context.chatContainer, 140);
	}

	it("opens with the same groups and rows as the list", () => {
		const output = renderHelp();

		expect(output).toContain("Commands");
		expect(output).toContain("Older names like /fork and /mcp still work");
		for (const group of ["chat", "work", "setup", "relay"]) {
			expect(output).toMatch(new RegExp(`^\\s+${group}\\s*$`, "m"));
		}
		expect(output).toMatch(/\/new\s+Start a new chat/);
		expect(output).toMatch(/\/unattended\s+Let Relay keep working while you are away/);
		expect(output).toMatch(/\/quit\s+Leave Relay/);
	});

	// "What every command does" has to mean every command. Twelve sit on the
	// front page; the other fourteen and the twenty-five older names would appear
	// in no list anywhere in the product if this panel did not carry them.
	it("goes on to every command that is not on the front page, and says what it does", () => {
		const output = renderHelp();

		expect(output).toContain("everything else");
		const offSurface: Array<[string, string]> = [
			["copy", "Copy the last reply to the clipboard"],
			["name", "Set or show the name of this chat"],
			["btw", "Ask a question on the side"],
			["memory", "Update what Relay remembers"],
			["repeat", "Set or view a repeating instruction"],
			["rlm-max-depth", "Set/view the per-chat persistent RLM max depth"],
			["keys", "Show every keyboard shortcut"],
			["fullscreen", "Draw over the whole terminal"],
			["reload", "Reload keybindings, extensions, skills, prompts, and themes"],
			["system-prompt", "Show the exact system prompt sent to the model"],
			["update", "Update"],
			["changelog", "Show what changed in each release"],
			["logs", "Show where daemon and client logs are saved"],
			["traces", "Preview, upload, or configure Relay traces"],
		];
		for (const [name, description] of offSurface) {
			expect(output).toContain(`/${name}`);
			expect(output).toContain(description);
		}
	});

	it("lists every older name with what it runs today", () => {
		const output = renderHelp();

		expect(output).toContain("older names");
		const olderNames: Array<[string, string]> = [
			["clear", "now /new"],
			["fork", "now /rewind"],
			["clone", "now /rewind clone"],
			["tree", "now /rewind tree"],
			["context", "now /usage"],
			["session", "now /usage session"],
			["resume", "now /chats open"],
			["export", "now /chats export"],
			["import", "now /chats import"],
			["share", "now /chats share"],
			["autonomous", "now /unattended"],
			["effort", "now /model thinking"],
			["thinking", "now /model thinking"],
			["fast", "now /model priority"],
			["scoped-models", "now /model shortlist"],
			["login", "now /connect providers"],
			["logout", "now /connect signout"],
			["relay", "now /connect relay"],
			["mcp", "now /connect tools"],
			["rename", "now /name"],
			["side", "now /btw"],
			["hotkeys", "now /keys"],
			["refine", "now /memory"],
			["heartbeat", "now /repeat"],
			["heartbeats", "now /repeat list"],
		];
		for (const [name, runs] of olderNames) {
			expect(output).toMatch(new RegExp(`/${name}\\b[^\\n]*${runs}`));
		}
		expect(olderNames).toHaveLength(25);
	});
});
