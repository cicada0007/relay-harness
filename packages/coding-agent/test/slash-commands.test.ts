import { describe, expect, test } from "vitest";
import { parseNewSessionCommand } from "../src/core/new-session-command.js";
import {
	BUILTIN_SLASH_COMMAND_ALIAS_ROWS,
	BUILTIN_SLASH_COMMANDS,
	builtinSlashCommandTakesArgument,
	getBuiltinSlashCommandDisplayName,
	getDisplayedBuiltinSlashCommands,
	getSlashCommandHelp,
	isBuiltinSlashCommandName,
	isSessionSlashCommandName,
	isSlashCommandOnSurface,
	parseRefineCommandOptions,
	parseSessionSlashCommand,
	parseSlashCommand,
	resolveBuiltinSlashCommandName,
	resolveSlashCommand,
	SESSION_SLASH_COMMAND_NAMES,
	SLASH_COMMAND_GROUPS,
	SLASH_COMMAND_SURFACE,
} from "../src/core/slash-commands.js";

/** Decision 20 (1 Nov 2026): the command set, in its groups, as a developer would design it. */
const SET: Array<[string, string]> = [
	["new", "Start a new chat"],
	["clear", "Clear the screen and start a new chat"],
	["resume", "Pick a past chat in this repo and continue it"],
	["chat", "Ask about the code; nothing is changed"],
	["rewind", "Go back to an earlier message"],
	["compact", "Shorten this chat to free up room"],
	["copy", "Copy the last answer"],
	["status", "Tasks, the background service and your sign-ins"],
	["watch", "Follow a task as it works"],
	["diff", "Review a task's change"],
	["merge", "Merge a proven task's pull request"],
	["stop", "Stop a task; its branch is kept"],
	["retry", "Run a stopped task again"],
	["answer", "Answer a question an agent asked"],
	["why", "Why this agent, and what was proven"],
	["log", "Every command a task ran, with exit codes"],
	["login", "Sign in to Relay, connect Claude, ChatGPT or an API key"],
	["logout", "Sign out of Relay or a connected AI"],
	["model", "Chat and agent models; /effort sets how hard they think"],
	["usage", "How full this chat is"],
	["settings", "Settings for this repo and this machine, saved as you go"],
	["doctor", "Check Relay's setup and say how to fix what is wrong"],
	["update", "Update Relay"],
	["help", "Every command"],
	["quit", "Leave Relay"],
];

describe("the command set a bare slash answers with (decision 20)", () => {
	test("is four groups of plain one-line commands, in a developer's order", () => {
		expect(SLASH_COMMAND_GROUPS.map((group) => [group.label, group.commands.map((row) => row.name)])).toEqual([
			["Chat", ["new", "clear", "resume", "chat", "rewind", "compact", "copy"]],
			["Tasks", ["status", "watch", "diff", "merge", "stop", "retry", "answer", "why", "log"]],
			["Account and models", ["login", "logout", "model", "usage"]],
			["Relay", ["settings", "doctor", "update", "help", "quit"]],
		]);
		expect(SLASH_COMMAND_SURFACE.map((row) => [row.name, row.description])).toEqual(SET);
		for (const row of SLASH_COMMAND_SURFACE) {
			expect(row.description.length).toBeLessThanOrEqual(64);
			expect(row.description.endsWith(".")).toBe(false);
			expect(row.description.toLowerCase()).not.toMatch(/session|context window|tier|toggle/);
		}
	});

	test("names the shell command that does the same, only where there is one", () => {
		const shells = Object.fromEntries(
			SLASH_COMMAND_SURFACE.filter((row) => row.shell).map((row) => [row.name, row.shell]),
		);
		expect(shells).toEqual({
			status: "relay status",
			watch: "relay watch",
			diff: "relay diff",
			merge: "relay merge",
			stop: "relay stop",
			retry: "relay retry",
			answer: "relay answer",
			why: "relay why",
			log: "relay log",
			login: "relay login",
			logout: "relay logout",
			doctor: "relay doctor",
			update: "relay update",
		});
	});

	test("every row on it is a name that runs, and nothing else claims the surface", () => {
		for (const row of SLASH_COMMAND_SURFACE) {
			expect(isBuiltinSlashCommandName(row.name)).toBe(true);
			expect(isSlashCommandOnSurface(row.name)).toBe(true);
		}
		for (const command of BUILTIN_SLASH_COMMANDS) {
			const displayName = getBuiltinSlashCommandDisplayName(command.name);
			const onSurface = SLASH_COMMAND_SURFACE.some((row) => row.name === displayName);
			expect(isSlashCommandOnSurface(displayName)).toBe(onSurface);
		}
	});

	test("keeps the commands and names that moved off it typeable and findable", () => {
		const offSurface = [
			"fork",
			"clone",
			"tree",
			"session",
			"context",
			"chats",
			"connect",
			"account",
			"mcp",
			"name",
			"rename",
			"import",
			"export",
			"share",
			"effort",
			"thinking",
			"fast",
			"scoped-models",
			"goal",
			"heartbeat",
			"heartbeats",
			"autonomous",
			"unattended",
			"refine",
			"memory",
			"hotkeys",
			"keys",
			"config",
			"fullscreen",
			"screen",
			"motion",
			"theme",
			"rlm-max-depth",
			"logs",
			"reload",
			"system-prompt",
			"side",
			"btw",
			"changelog",
			"traces",
			"queue",
			"open",
			"lessons",
			"snapshot",
			"undo",
		];
		for (const name of offSurface) {
			expect(isBuiltinSlashCommandName(name)).toBe(true);
			expect(isSlashCommandOnSurface(name)).toBe(false);
		}
	});
});

describe("built-in slash commands", () => {
	test("exposes repeat under its own name, without exposing a cron slash command", () => {
		const commandNames = BUILTIN_SLASH_COMMANDS.map((command) => command.name);

		expect(commandNames).toContain("repeat");
		expect(commandNames).not.toContain("cron");
		expect(isBuiltinSlashCommandName("heartbeat")).toBe(true);
		expect(resolveBuiltinSlashCommandName("heartbeat")).toBe("repeat");
	});

	test("describes the fine-grained /rlm-max-depth semantics", () => {
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "rlm-max-depth")).toMatchObject({
			description:
				"Set/view the per-chat persistent RLM max depth immediately; never interrupts or queues the running turn",
			argumentHint: "[<int> [--global]]",
			takesArgument: true,
		});
	});

	test("exposes repeat syntax guidance", () => {
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "repeat")).toMatchObject({
			description:
				"Set or view a repeating instruction; delivery defaults to steer, use --follow-up to queue; supports pause, resume, stop, clear, and list",
			argumentHint: "[status|list|pause|resume|stop|[every <duration>] [--steer|--follow-up] <instruction>]",
			takesArgument: true,
		});
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "repeat")?.aliases).toEqual(["heartbeat"]);
	});

	test("keeps /effort and /thinking typeable as the thinking verb of /model", () => {
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "effort")).toBeUndefined();
		for (const name of ["effort", "thinking"]) {
			expect(resolveSlashCommand(parseSlashCommand(`/${name}`)!)).toEqual({
				name: "model",
				args: "thinking",
				originalName: name,
				isAlias: true,
			});
		}
		expect(BUILTIN_SLASH_COMMAND_ALIAS_ROWS).toContainEqual({
			name: "effort",
			// The row names the command it reaches, so its arguments continue that
			// command's instead of stopping at a name that answers nothing.
			aliasFor: "model",
			completion: "model thinking",
			takesArgument: false,
		});
	});

	test("exposes /btw as an argument command with /side as an alias", () => {
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "btw")).toMatchObject({
			argumentHint: "<question>",
			aliases: ["side"],
			takesArgument: true,
		});
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "side")).toBeUndefined();
		expect(builtinSlashCommandTakesArgument("side")).toBe(true);
	});

	test("reaches MCP through /mcp, with /connect tools still typeable", () => {
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "mcp")).toMatchObject({
			description: "Connect and manage MCP tools",
			takesArgument: true,
		});
		expect(resolveSlashCommand(parseSlashCommand("/mcp add linear")!)).toEqual({
			name: "mcp",
			args: "add linear",
			originalName: "mcp",
			isAlias: false,
		});
		// The 0.6.76 spelling resolves to /login, whose tools verb runs /mcp.
		expect(resolveSlashCommand(parseSlashCommand("/connect tools add linear")!)).toEqual({
			name: "login",
			args: "tools add linear",
			originalName: "connect",
			isAlias: true,
		});
		expect(builtinSlashCommandTakesArgument("mcp")).toBe(true);
	});

	test("moves the provider commands onto conventional names", () => {
		// Decision 20: /login is the one sign-in again (Relay, claude, codex, the chat's AI); /connect still runs it.
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "login")).toMatchObject({
			description: "Sign in to Relay, connect Claude, ChatGPT or an API key",
			argumentHint: "[relay|claude|codex|api]",
			aliases: ["connect"],
		});
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "login")?.displayName).toBeUndefined();
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "logout")).toMatchObject({
			description: "Sign out of Relay or a connected AI",
		});
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "connect")).toBeUndefined();
		// Sign-in and session cost reporting came back under /account; /relay did not.
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "account")).toMatchObject({
			description: "Your Relay account: who is signed in, and its reporting",
			argumentHint: "[status|login|logout|reporting]",
			takesArgument: true,
		});
		expect(isBuiltinSlashCommandName("relay")).toBe(false);
	});

	test("exposes trace preview and backfill syntax", () => {
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "traces")).toMatchObject({
			description: "Preview, upload, or configure Relay traces",
			argumentHint: "[status|on|off|preview|upload|upload-current|upload-all|login]",
		});
	});

	test("marks argument commands as taking a free-form argument", () => {
		for (const [name, argumentHint] of [
			["model", "[chat|claude|codex] [model]"],
			["name", "[name]"],
			["new", '[--name "session name" --] [prompt]'],
			["resume", "[id|open|name|export|share|import]"],
		] as const) {
			expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === name)).toMatchObject({
				argumentHint,
				takesArgument: true,
			});
		}
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "goal")).toMatchObject({
			takesArgument: true,
		});
		expect(builtinSlashCommandTakesArgument("goal")).toBe(true);
		expect(builtinSlashCommandTakesArgument("effort")).toBe(false);
		expect(builtinSlashCommandTakesArgument("thinking")).toBe(false);
		expect(builtinSlashCommandTakesArgument("fast")).toBe(false);
		expect(builtinSlashCommandTakesArgument("heartbeat")).toBe(true);
		expect(builtinSlashCommandTakesArgument("mcp")).toBe(true);
		expect(builtinSlashCommandTakesArgument("new")).toBe(true);
		expect(builtinSlashCommandTakesArgument("clear")).toBe(false);
		expect(builtinSlashCommandTakesArgument("export")).toBe(true);
		expect(builtinSlashCommandTakesArgument("share")).toBe(false);
		expect(builtinSlashCommandTakesArgument("resume")).toBe(true);
		expect(builtinSlashCommandTakesArgument("login")).toBe(true);
		expect(builtinSlashCommandTakesArgument("logout")).toBe(false);
		expect(builtinSlashCommandTakesArgument("account")).toBe(true);
	});
});

describe("slash command aliases", () => {
	test("lists an older name on the command it resolves to, never as a command of its own", () => {
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "rename")).toBeUndefined();
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "chats")).toBeUndefined();
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "new")).toMatchObject({
			description: "Start a new chat",
			argumentHint: '[--name "session name" --] [prompt]',
		});
		// Decision 20: /clear is a command of the set, no longer an older name of /new.
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "clear")).toMatchObject({
			description: "Clear the screen and start a new chat",
		});
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "usage")).toMatchObject({
			description: "How full this chat is",
			aliases: ["context"],
		});
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "resume")).toMatchObject({
			description: "Pick a past chat in this repo and continue it",
			aliases: ["chats"],
		});
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "name")).toMatchObject({
			description: "Set or show the name of this chat",
			argumentHint: "[name]",
			takesArgument: true,
			aliases: ["rename"],
		});
	});

	test("shows the newer name for a command the protocol still calls by its old one", () => {
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "autonomous")).toMatchObject({
			displayName: "unattended",
			description: "Let Relay keep working while you are away",
		});
		expect(getBuiltinSlashCommandDisplayName("autonomous")).toBe("unattended");
		expect(getBuiltinSlashCommandDisplayName("refine")).toBe("memory");
		expect(resolveBuiltinSlashCommandName("unattended")).toBe("autonomous");
		expect(resolveBuiltinSlashCommandName("memory")).toBe("refine");
		expect(parseSessionSlashCommand("/unattended on")).toEqual({
			name: "autonomous",
			args: "on",
			text: "/unattended on",
		});
	});

	test("hands an older name the verb of the command it moved under", () => {
		expect(Object.fromEntries(BUILTIN_SLASH_COMMAND_ALIAS_ROWS.map((row) => [row.name, row.completion]))).toEqual({
			clone: "rewind clone",
			tree: "rewind tree",
			session: "usage session",
			export: "resume export",
			import: "resume import",
			share: "resume share",
			effort: "model thinking",
			thinking: "model thinking",
			fast: "model priority",
			"scoped-models": "model shortlist",
			heartbeats: "repeat list",
		});
		expect(resolveSlashCommand(parseSlashCommand("/export report.html")!)).toEqual({
			name: "resume",
			args: "export report.html",
			originalName: "export",
			isAlias: true,
		});
		expect(resolveSlashCommand(parseSlashCommand("/heartbeats")!)).toEqual({
			name: "repeat",
			args: "list",
			originalName: "heartbeats",
			isAlias: true,
		});
	});

	test("resolves /chats and its verbs to /resume, keeping the direct jump", () => {
		expect(resolveSlashCommand(parseSlashCommand("/chats")!)).toEqual({
			name: "resume",
			args: "",
			originalName: "chats",
			isAlias: true,
		});
		expect(resolveSlashCommand(parseSlashCommand("/chats open 42")!)).toEqual({
			name: "resume",
			args: "open 42",
			originalName: "chats",
			isAlias: true,
		});
		expect(resolveSlashCommand(parseSlashCommand("/resume 42")!)).toEqual({
			name: "resume",
			args: "42",
			originalName: "resume",
			isAlias: false,
		});
	});

	test("resolves /connect and its verb forms to the commands that replaced them", () => {
		expect(resolveSlashCommand(parseSlashCommand("/connect")!)).toEqual({
			name: "login",
			args: "",
			originalName: "connect",
			isAlias: true,
		});
		for (const verb of ["providers", "signout", "tools"]) {
			expect(resolveSlashCommand(parseSlashCommand(`/connect ${verb}`)!)).toEqual({
				name: "login",
				args: verb,
				originalName: "connect",
				isAlias: true,
			});
		}
	});

	test("resolves /rename to /name through the alias path", () => {
		const parsed = parseSlashCommand("/rename my session");

		expect(isBuiltinSlashCommandName("rename")).toBe(true);
		expect(resolveBuiltinSlashCommandName("rename")).toBe("name");
		expect(resolveSlashCommand(parsed!)).toEqual({
			name: "name",
			args: "my session",
			originalName: "rename",
			isAlias: true,
		});
	});

	test("keeps /clear a command of its own, and parses /new's options", () => {
		const parsed = parseSlashCommand("/clear");

		expect(parsed).toEqual({ name: "clear", args: "" });
		expect(parseSlashCommand("/new\n  multiline prompt")).toEqual({ name: "new", args: "multiline prompt" });
		expect(isBuiltinSlashCommandName("clear")).toBe(true);
		expect(resolveBuiltinSlashCommandName("clear")).toBe("clear");
		expect(resolveSlashCommand(parsed!)).toEqual({ name: "clear", args: "", originalName: "clear", isAlias: false });
		expect(parseNewSessionCommand(" write a\n  multiline prompt  ")).toEqual({
			prompt: "write a\n  multiline prompt  ",
		});
		expect(parseNewSessionCommand(" --name stable")).toEqual({ name: "stable" });
		expect(parseNewSessionCommand(' --name "stable name" --  \n  --keep\nformat  ')).toEqual({
			name: "stable name",
			prompt: "  --keep\nformat  ",
		});
		expect(() => parseNewSessionCommand(" --name")).toThrow("Missing value");
		expect(() => parseNewSessionCommand(' --name "one" --name "two"')).toThrow("Duplicate");
		expect(() => parseNewSessionCommand(" --other value")).toThrow("Unknown /new option");
		expect(() => parseNewSessionCommand(' --name "broken')).toThrow("Unterminated quote");
	});

	test("resolves /fork to /rewind through the alias path", () => {
		const parsed = parseSlashCommand("/fork");

		expect(isBuiltinSlashCommandName("fork")).toBe(true);
		expect(resolveBuiltinSlashCommandName("fork")).toBe("rewind");
		expect(resolveSlashCommand(parsed!)).toEqual({
			name: "rewind",
			args: "",
			originalName: "fork",
			isAlias: true,
		});
	});

	test("preserves arguments when resolving aliases", () => {
		const parsed = parseSlashCommand("/context latest turn");

		expect(resolveSlashCommand(parsed!)).toEqual({
			name: "usage",
			args: "latest turn",
			originalName: "context",
			isAlias: true,
		});
	});

	test("resolves /side to /btw", () => {
		const parsed = parseSlashCommand("/side Is this cached?");

		expect(resolveSlashCommand(parsed!)).toEqual({
			name: "btw",
			args: "Is this cached?",
			originalName: "side",
			isAlias: true,
		});
	});
});

describe("session slash commands", () => {
	test("keeps the authoritative names and built-in execution metadata in sync", () => {
		expect(
			BUILTIN_SLASH_COMMANDS.filter((command) => command.execution === "session")
				.map((command) => command.name)
				.sort(),
		).toEqual([...SESSION_SLASH_COMMAND_NAMES].sort());
		for (const name of SESSION_SLASH_COMMAND_NAMES) expect(isSessionSlashCommandName(name)).toBe(true);
		expect(isSessionSlashCommandName("settings")).toBe(false);
	});

	test("splits at the first horizontal Unicode whitespace and preserves the raw text", () => {
		for (const text of ["/goal ship it", "/goal\tship it", "/goal\u00a0ship it", "/goal\u2003ship it"]) {
			expect(parseSlashCommand(text)).toEqual({ name: "goal", args: "ship it" });
			expect(parseSessionSlashCommand(text)).toEqual({ name: "goal", args: "ship it", text });
		}
		expect(parseSlashCommand("/goal\t  ship it  ")).toEqual({ name: "goal", args: "ship it" });
		for (const lineTerminator of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
			expect(parseSessionSlashCommand(`/goal${lineTerminator}ship it`)).toBeUndefined();
			expect(parseSessionSlashCommand(`/goal\t${lineTerminator}ship it`)).toBeUndefined();
			expect(parseSessionSlashCommand(`/autonomous\t${lineTerminator}on`)).toBeUndefined();
		}
	});

	test("parses refine rollback ids and --global placement without consuming instruction text", () => {
		expect(parseRefineCommandOptions("rollback refine_123")).toEqual({ rollbackId: "refine_123", global: false });
		expect(parseRefineCommandOptions("rollback refine_456 --global")).toEqual({
			rollbackId: "refine_456",
			global: true,
		});
		expect(parseRefineCommandOptions("--global rollback refine_789")).toEqual({
			rollbackId: "refine_789",
			global: true,
		});
		expect(parseRefineCommandOptions("--global focus on validation")).toEqual({
			instructions: "focus on validation",
			global: true,
		});
		expect(parseRefineCommandOptions("update docs to explain --global")).toEqual({
			instructions: "update docs to explain --global",
			global: false,
		});
		for (const args of ["rollback", "rollback --global"]) {
			expect(() => parseRefineCommandOptions(args)).toThrow("Usage: /refine rollback <refinement-id>");
		}
	});

	test("classifies only exact leading session-owned commands", () => {
		expect(parseSessionSlashCommand("/compact focus on tests")).toEqual({
			name: "compact",
			args: "focus on tests",
			text: "/compact focus on tests",
		});
		expect(parseSessionSlashCommand("/refine")).toEqual({ name: "refine", args: "", text: "/refine" });
		expect(parseSessionSlashCommand("/goal ship it")).toEqual({
			name: "goal",
			args: "ship it",
			text: "/goal ship it",
		});
		expect(parseSessionSlashCommand("/autonomous status")).toEqual({
			name: "autonomous",
			args: "status",
			text: "/autonomous status",
		});
		expect(parseSessionSlashCommand("/rlm-max-depth 3 --global")).toBeUndefined();
		expect(parseSessionSlashCommand("Explain /compact")).toBeUndefined();
		expect(parseSessionSlashCommand(" /compact")).toBeUndefined();
		expect(parseSessionSlashCommand("/compaction")).toBeUndefined();
		expect(parseSessionSlashCommand("/settings")).toBeUndefined();
	});
});

describe("what /help has to answer with", () => {
	// A command off the front page is only moved, not deleted, if some list still
	// carries it. This is that list, and nothing gets to be missing from it.
	test("carries every built-in exactly once, surfaced or not", () => {
		const help = getSlashCommandHelp();
		const surfacedNames = SLASH_COMMAND_SURFACE.map((row) => row.name);
		const listed = [...surfacedNames, ...help.more.map((row) => row.name)];

		expect(new Set(listed).size).toBe(listed.length);
		expect([...listed].sort()).toEqual(
			getDisplayedBuiltinSlashCommands()
				.map((command) => command.name)
				.sort(),
		);
		expect(SLASH_COMMAND_SURFACE).toHaveLength(25);
		expect(help.more).toHaveLength(25);
		for (const row of [...help.more, ...help.ungrouped, ...help.surfaced.flatMap((group) => group.commands)]) {
			expect(row.description.length).toBeGreaterThan(0);
		}
	});

	test("lays the surfaced commands out under the command set's own groups", () => {
		const help = getSlashCommandHelp();

		expect(help.surfaced.map((group) => [group.label, group.commands.map((row) => row.name)])).toEqual(
			SLASH_COMMAND_GROUPS.map((group) => [group.label, group.commands.map((row) => row.name)]),
		);
		expect(help.ungrouped).toEqual([]);
		expect(help.surfaced.flatMap((group) => group.commands).map((row) => row.name)).toEqual(
			SLASH_COMMAND_SURFACE.map((row) => row.name),
		);
	});

	test("lists the off-surface names in /help all's order", () => {
		const help = getSlashCommandHelp();

		expect(help.more.map((row) => row.name)).toEqual([
			"account",
			"mcp",
			"queue",
			"open",
			"lessons",
			"snapshot",
			"undo",
			"btw",
			"name",
			"goal",
			"unattended",
			"memory",
			"repeat",
			"keys",
			"config",
			"theme",
			"motion",
			"screen",
			"fullscreen",
			"logs",
			"traces",
			"system-prompt",
			"changelog",
			"reload",
			"rlm-max-depth",
		]);
	});

	test("carries every older name with the command it runs today", () => {
		const help = getSlashCommandHelp();
		const older = new Map(help.olderNames.map((row) => [row.name, row.runs]));

		expect(older.size).toBe(help.olderNames.length);
		// Both protocol names that moved, and every name in the alias table.
		expect(older.get("autonomous")).toBe("unattended");
		expect(older.get("refine")).toBe("memory");
		expect(older.get("fast")).toBe("model priority");
		expect(older.get("chats")).toBe("resume");
		expect(older.get("connect")).toBe("login");
		expect(older.has("login")).toBe(false);
		expect(older.has("relay")).toBe(false);
		expect(older.get("export")).toBe("resume export");
		expect(older.has("clear")).toBe(false);
		expect(older.size).toBe(21);
		for (const [name, runs] of older) {
			expect(isBuiltinSlashCommandName(name)).toBe(true);
			expect(isBuiltinSlashCommandName(runs.split(" ")[0])).toBe(true);
			// A name is listed as older only where it is not the name shown today.
			expect(runs.split(" ")[0]).not.toBe(name);
		}
	});

	test("shows every command under the name it is typed under today", () => {
		const displayed = getDisplayedBuiltinSlashCommands();
		const byName = new Map(displayed.map((command) => [command.name, command]));

		expect(byName.get("unattended")).toMatchObject({ protocolName: "autonomous" });
		expect(byName.get("memory")).toMatchObject({ protocolName: "refine" });
		expect(byName.get("memory")?.aliases).toContain("refine");
		expect(byName.get("resume")?.aliases).toContain("chats");
		expect(byName.get("autonomous")).toBeUndefined();
		expect(byName.get("refine")).toBeUndefined();
		expect(byName.get("chats")).toBeUndefined();
		expect(displayed.slice(0, 25).map((command) => command.name)).toEqual(
			SLASH_COMMAND_SURFACE.map((row) => row.name),
		);
		expect(displayed.slice(0, 25).every((command) => command.onSurface === true)).toBe(true);
		expect(displayed.slice(25).every((command) => command.onSurface === undefined)).toBe(true);
	});
});
