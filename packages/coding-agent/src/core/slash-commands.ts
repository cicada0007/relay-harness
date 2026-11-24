import { APP_NAME } from "../config.js";
import { clientModelEnabled } from "./client/switch.js";
import type { SourceInfo } from "./source-info.js";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

export const SESSION_SLASH_COMMAND_NAMES = ["compact", "refine", "goal", "autonomous"] as const;

export type SessionSlashCommandName = (typeof SESSION_SLASH_COMMAND_NAMES)[number];

const SESSION_SLASH_COMMAND_NAME_SET: ReadonlySet<string> = new Set(SESSION_SLASH_COMMAND_NAMES);

export function isSessionSlashCommandName(value: unknown): value is SessionSlashCommandName {
	return typeof value === "string" && SESSION_SLASH_COMMAND_NAME_SET.has(value);
}

export interface SessionSlashCommand {
	name: SessionSlashCommandName;
	args: string;
	text: string;
}

export interface RefineCommandOptions {
	instructions?: string;
	rollbackId?: string;
	global?: boolean;
}

export function parseRefineCommandOptions(args: string): RefineCommandOptions {
	let rest = args.trim();
	let global = false;
	if (/^--global(?=\s|$)/.test(rest)) {
		global = true;
		rest = rest.replace(/^--global(?=\s|$)/, "").trim();
	}
	if (rest === "rollback") throw new Error("Usage: /refine rollback <refinement-id>");
	// Slash-command args keep their original separators (tabs, Unicode spaces);
	// match the subcommand with the same class parseSlashCommand splits on.
	const rollbackMatch = /^rollback[\t\p{Zs}]/u.exec(rest);
	if (rollbackMatch) {
		let rollbackId = rest.slice(rollbackMatch[0].length).trim();
		if (rollbackId === "--global") {
			throw new Error("Usage: /refine rollback <refinement-id>");
		}
		if (/\s--global$/.test(rollbackId)) {
			global = true;
			rollbackId = rollbackId.replace(/\s--global$/, "").trim();
		}
		if (!rollbackId) throw new Error("Usage: /refine rollback <refinement-id>");
		return { rollbackId, global };
	}
	return { instructions: rest || undefined, global };
}

export interface BuiltinSlashCommand {
	/** The name the session protocol and stored transcripts use. Never renamed. */
	name: string;
	/**
	 * The name a user sees and types, where the command moved to a newer one.
	 * `name` stays typeable and gets a row of its own, like any older name.
	 */
	displayName?: string;
	description: string;
	execution?: "client" | "session";
	/** Shown in autocomplete before the description, e.g. "[instructions]" */
	argumentHint?: string;
	/** Older names that resolve to this command. Each one gets its own row when typed. */
	aliases?: readonly string[];
	takesArgument?: boolean;
}

export interface ParsedSlashCommand {
	name: string;
	args: string;
}

export interface ResolvedSlashCommand extends ParsedSlashCommand {
	originalName: string;
	isAlias: boolean;
}

interface BuiltinSlashCommandAlias {
	name: string;
	aliasFor: string;
	/** Leading argument the old name implies, e.g. /fast runs /model priority. */
	args?: string;
	/** Overrides the target's flag when the implied argument already completes the command. */
	takesArgument?: boolean;
}

/**
 * THE COMMAND SET (decision 20, 1 Nov 2026: "make it how a developer would design this harness"). What a bare "/"
 * lists, what /help prints and what the prompt's completion offers first: a short core, grouped, each row one plain
 * line, with the `relay <verb>` that does the same thing from a shell where there is one. Claude Code, Codex, gh and
 * git are the bar: the verbs a developer reaches for every week, and nothing they would have to read the manual for.
 *
 * Every other command still runs when typed and is written down under "/help all"; it just is not on the front page.
 * Replaces the thirteen-row surface of 24 Oct 2026 and the canvas's palette (decision 12).
 */
export interface SlashCommandSurfaceRow {
	name: string;
	description: string;
	/** What the command takes, as its completion and /help show it: "<task>", "[chat|claude|codex] [model]". */
	args?: string;
	/** The shell command that does the same thing, without its arguments: "relay why". */
	shell?: string;
}

export interface SlashCommandGroup {
	label: string;
	commands: ReadonlyArray<SlashCommandSurfaceRow>;
}

const shell = (verb: string): string => `${APP_NAME} ${verb}`;

export const SLASH_COMMAND_GROUPS: ReadonlyArray<SlashCommandGroup> = [
	{
		label: "Chat",
		commands: [
			{ name: "new", description: "Start a new chat" },
			{ name: "clear", description: "Clear the screen and start a new chat" },
			{ name: "resume", args: "[chat]", description: "Pick a past chat in this repo and continue it" },
			{ name: "chat", args: "[question]", description: "Ask about the code; nothing is changed" },
			{ name: "rewind", description: "Go back to an earlier message" },
			{ name: "compact", description: "Shorten this chat to free up room" },
			{ name: "copy", description: "Copy the last answer" },
		],
	},
	{
		label: "Tasks",
		commands: [
			{ name: "status", description: "Tasks, the background service and your sign-ins", shell: shell("status") },
			{ name: "watch", args: "[task]", description: "Follow a task as it works", shell: shell("watch") },
			{ name: "diff", args: "<task>", description: "Review a task's change", shell: shell("diff") },
			{ name: "merge", args: "<task>", description: "Merge a proven task's pull request", shell: shell("merge") },
			{ name: "stop", args: "<task>", description: "Stop a task; its branch is kept", shell: shell("stop") },
			{ name: "retry", args: "<task>", description: "Run a stopped task again", shell: shell("retry") },
			{
				name: "answer",
				args: "<task> <answer>",
				description: "Answer a question an agent asked",
				shell: shell("answer"),
			},
			{ name: "why", args: "<task>", description: "Why this agent, and what was proven", shell: shell("why") },
			{ name: "log", args: "<task>", description: "Every command a task ran, with exit codes", shell: shell("log") },
		],
	},
	{
		label: "Account and models",
		commands: [
			{
				name: "login",
				description: "Sign in to Relay, connect Claude, ChatGPT or an API key",
				shell: shell("login"),
			},
			{ name: "logout", description: "Sign out of Relay or a connected AI", shell: shell("logout") },
			{
				name: "model",
				args: "[chat|claude|codex] [model]",
				description: "Chat and agent models; /effort sets how hard they think",
			},
			{ name: "usage", description: "How full this chat is" },
		],
	},
	{
		label: "Relay",
		commands: [
			{ name: "settings", description: "Settings for this repo and this machine, saved as you go" },
			{
				name: "doctor",
				description: "Check Relay's setup and say how to fix what is wrong",
				shell: shell("doctor"),
			},
			{ name: "update", description: "Update Relay", shell: shell("update") },
			{ name: "help", description: "Every command" },
			{ name: "quit", description: "Leave Relay" },
		],
	},
];

/** The command set as one flat list, in the order the groups list it. */
export const SLASH_COMMAND_SURFACE: ReadonlyArray<SlashCommandSurfaceRow> = SLASH_COMMAND_GROUPS.flatMap(
	(group) => group.commands,
);

const SURFACE_ROW_BY_NAME = new Map(SLASH_COMMAND_SURFACE.map((row) => [row.name, row] as const));

/** The description a surfaced command ships with, so the list and the table cannot drift apart. */
function surfaced(name: string): string {
	const row = SURFACE_ROW_BY_NAME.get(name);
	if (!row) throw new Error(`Slash command '/${name}' is not on the surface`);
	return row.description;
}

/** Whether a name sits on the flat list a bare "/" answers with. */
export function isSlashCommandOnSurface(name: string): boolean {
	return SURFACE_ROW_BY_NAME.has(name);
}

/** `/me` (D-96), only while the client model is switched on: with it off there is no such command. */
const CLIENT_MODEL_ON = clientModelEnabled();

const ME_SLASH_COMMAND: BuiltinSlashCommand = {
	name: "me",
	description: "What Relay knows about you, and where it came from",
	argumentHint: "[--all|keep <n>|forget <n>|forget --all]",
	takesArgument: true,
};

/**
 * The task verbs (V1 of the redesign, C11 and T18): each runs the shell verb of the same name, so /why 231 is
 * `relay why 231`. Kept off the front page; /help lists them, and C11's palette will group them.
 */
const TASK_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{ name: "status", description: surfaced("status") },
	{ name: "watch", description: surfaced("watch"), argumentHint: "[task]", takesArgument: true },
	{ name: "log", description: surfaced("log"), argumentHint: "<task>", takesArgument: true },
	{ name: "answer", description: surfaced("answer"), argumentHint: "<task> <answer>", takesArgument: true },
	{ name: "why", description: surfaced("why"), argumentHint: "<task>", takesArgument: true },
	{ name: "diff", description: surfaced("diff"), argumentHint: "<task>", takesArgument: true },
	{ name: "merge", description: surfaced("merge"), argumentHint: "<task>", takesArgument: true },
	{ name: "retry", description: surfaced("retry"), argumentHint: "<task>", takesArgument: true },
	{ name: "stop", description: surfaced("stop"), argumentHint: "<task>", takesArgument: true },
	{
		name: "lessons",
		description: "Accept or drop what Relay learned",
		argumentHint: "[accept <n> [words]|drop <n>]",
		takesArgument: true,
	},
];

/**
 * The commands C11's and T18's palette lists that came with matching the canvas (30 Oct 2026). The chat's own parts
 * run them (`chat-commands.ts`); each is also what the shell verb of the same name does where there is one.
 */
const CANVAS_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{
		name: "queue",
		description: "Hand a task to Relay and keep going",
		argumentHint: "<what to do>",
		takesArgument: true,
	},
	{
		name: "undo",
		description: "Turn: retract last message · files: restore snapshot · effects: what can't be undone",
		argumentHint: "[turn|files|effects]",
		takesArgument: true,
	},
	{
		name: "theme",
		description: "Auto, follows your terminal background · colour-blind safe diffs",
		argumentHint: "[auto|light|dark|high-contrast|colour-blind|default]",
		takesArgument: true,
	},
	{ name: "open", description: "Open a task's pull request", argumentHint: "[task]", takesArgument: true },
	{ name: "snapshot", description: "Build or check the snapshot" },
];

/** The names of the task verbs' slash commands: /status, /watch, … */
export const TASK_SLASH_COMMAND_NAMES: readonly string[] = TASK_SLASH_COMMANDS.map((command) => command.name);

const CANONICAL_BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{
		name: "new",
		description: surfaced("new"),
		argumentHint: '[--name "session name" --] [prompt]',
		takesArgument: true,
	},
	// Decision 20: /clear is a command of its own (it was an older name of /new): clears the screen, starts a new chat.
	{ name: "clear", description: surfaced("clear") },
	{
		// The whole chats flow under the word people reach for: its verbs, plus a
		// direct jump — an argument that is not a verb is a chat id or path to open.
		name: "resume",
		description: surfaced("resume"),
		argumentHint: "[id|open|name|export|share|import]",
		takesArgument: true,
	},
	{
		name: "rewind",
		description: surfaced("rewind"),
		argumentHint: "[clone|tree]",
	},
	{
		name: "compact",
		description: surfaced("compact"),
		argumentHint: "[instructions]",
	},
	{ name: "usage", description: surfaced("usage"), argumentHint: "[session]" },
	// Decision 20 (1 Nov 2026): /login is one flow again, for the Relay account and every AI it uses. /connect, the
	// name D-81 showed for connecting AI, still runs it as an older name.
	{ name: "login", description: surfaced("login"), argumentHint: "[relay|claude|codex|api]", takesArgument: true },
	{
		name: "account",
		description: "Your Relay account: who is signed in, and its reporting",
		argumentHint: "[status|login|logout|reporting]",
		takesArgument: true,
	},
	{ name: "logout", description: surfaced("logout") },
	{
		name: "model",
		description: surfaced("model"),
		argumentHint: "[chat|claude|codex] [model]",
		takesArgument: true,
	},
	{ name: "mcp", description: "Connect and manage MCP tools", takesArgument: true },
	{ name: "settings", description: surfaced("settings"), argumentHint: "[all]", takesArgument: true },
	{ name: "help", description: surfaced("help"), argumentHint: "[all]" },
	{ name: "quit", description: surfaced("quit") },
	// Decision 20: Relay's own checks, in the chat (`relay doctor`'s report), and /chat (T20) as a command of the set.
	{ name: "doctor", description: surfaced("doctor") },
	{ name: "chat", description: surfaced("chat"), argumentHint: "[question]", takesArgument: true },
	{
		name: "goal",
		description: "Give Relay something to keep working toward",
		argumentHint: "[objective]",
		takesArgument: true,
	},
	{ name: "copy", description: surfaced("copy") },
	{
		name: "btw",
		description: "Ask a question on the side; the answer stays out of this chat",
		argumentHint: "<question>",
		takesArgument: true,
	},
	{
		name: "name",
		description: "Set or show the name of this chat",
		argumentHint: "[name]",
		takesArgument: true,
	},
	{ name: "keys", description: "Show every keyboard shortcut" },
	// C-f (T24): this repository's .relay/config.toml, in an Esc overlay. The chat's overlays part opens it.
	{ name: "config", description: "Agents, budgets, notifications and look for this repo" },
	{ name: "system-prompt", description: "Show the exact system prompt sent to the model" },
	{ name: "logs", description: "Show where daemon and client logs are saved" },
	{
		name: "traces",
		description: "Preview, upload, or configure Relay traces",
		argumentHint: "[status|on|off|preview|upload|upload-current|upload-all|login]",
	},
	{ name: "changelog", description: "Show what changed in each release" },
	{
		name: "update",
		description: surfaced("update"),
		argumentHint: "[source|--self|--extensions]",
		takesArgument: true,
	},
	{
		name: "refine",
		displayName: "memory",
		description: "Update what Relay remembers, and its notes, skills, and subagents",
	},
	{
		name: "autonomous",
		displayName: "unattended",
		description: "Let Relay keep working while you are away",
		argumentHint: "[status|on|off]",
		takesArgument: true,
	},
	{
		name: "rlm-max-depth",
		description:
			"Set/view the per-chat persistent RLM max depth immediately; never interrupts or queues the running turn",
		argumentHint: "[<int> [--global]]",
		takesArgument: true,
	},
	{
		name: "repeat",
		description:
			"Set or view a repeating instruction; delivery defaults to steer, use --follow-up to queue; supports pause, resume, stop, clear, and list",
		argumentHint: "[status|list|pause|resume|stop|[every <duration>] [--steer|--follow-up] <instruction>]",
		takesArgument: true,
	},
	{ name: "reload", description: "Reload keybindings, extensions, skills, prompts, and themes" },
	{
		name: "fullscreen",
		description: "Draw over the whole terminal, with a scrollable transcript",
		argumentHint: "[on|off]",
		takesArgument: true,
	},
	{
		name: "screen",
		description: "Inline (the default) or fullscreen; inline keeps everything in your scrollback",
		argumentHint: "[inline|fullscreen]",
		takesArgument: true,
	},
	{
		name: "motion",
		description: "How much moves: full, reduced or off; reduced freezes the spinner, never timers",
		argumentHint: "[full|reduced|off]",
		takesArgument: true,
	},
	...(CLIENT_MODEL_ON ? [ME_SLASH_COMMAND] : []),
	...TASK_SLASH_COMMANDS,
	...CANVAS_SLASH_COMMANDS,
];

/**
 * Older names. Every one still runs, still resolves, and still gets a row of
 * its own when typed; the ones with `args` run a verb of the command they moved
 * under. Nothing here is ever deleted, only moved off the front page.
 */
const BUILTIN_SLASH_COMMAND_ALIASES: ReadonlyArray<BuiltinSlashCommandAlias> = [
	{ name: "fork", aliasFor: "rewind" },
	{ name: "clone", aliasFor: "rewind", args: "clone", takesArgument: false },
	{ name: "tree", aliasFor: "rewind", args: "tree", takesArgument: false },
	{ name: "context", aliasFor: "usage" },
	{ name: "session", aliasFor: "usage", args: "session", takesArgument: false },
	{ name: "chats", aliasFor: "resume" },
	{ name: "export", aliasFor: "resume", args: "export", takesArgument: true },
	{ name: "import", aliasFor: "resume", args: "import", takesArgument: true },
	{ name: "share", aliasFor: "resume", args: "share", takesArgument: false },
	{ name: "rename", aliasFor: "name" },
	{ name: "effort", aliasFor: "model", args: "thinking", takesArgument: false },
	{ name: "thinking", aliasFor: "model", args: "thinking", takesArgument: false },
	{ name: "fast", aliasFor: "model", args: "priority", takesArgument: false },
	{ name: "scoped-models", aliasFor: "model", args: "shortlist", takesArgument: false },
	// Bare /connect opened the provider menu, which is /login now. Its verbs
	// reached other places, so the login dispatch still reads them:
	// "/connect signout" and "/connect tools …" arrive as login's verbs and run
	// /logout and /mcp.
	{ name: "connect", aliasFor: "login" },
	{ name: "heartbeat", aliasFor: "repeat" },
	{ name: "heartbeats", aliasFor: "repeat", args: "list", takesArgument: false },
	{ name: "unattended", aliasFor: "autonomous" },
	{ name: "memory", aliasFor: "refine" },
	{ name: "hotkeys", aliasFor: "keys" },
	{ name: "side", aliasFor: "btw" },
];

/** How /help lays the surfaced commands out: the command set's own groups (decision 20). */
const SLASH_COMMAND_HELP_GROUPS: ReadonlyArray<{ label: string; commands: ReadonlyArray<string> }> =
	SLASH_COMMAND_GROUPS.map((group) => ({ label: group.label, commands: group.commands.map((row) => row.name) }));

/** Surfaced rows /help's headings deliberately leave out: none, since /help and /quit sit under Relay. */
const SLASH_COMMAND_HELP_UNGROUPED: ReadonlyArray<string> = [];

/**
 * Every command that is off the front page, in the order /help all lists them.
 *
 * Moving a command off the short list is only not a deletion if it is still
 * written down somewhere a reader can find it. buildBuiltinSlashCommands checks
 * that every built-in appears here or on the surface, exactly once, so the next
 * command that leaves the front page cannot leave the product with it.
 */
const SLASH_COMMAND_MORE: ReadonlyArray<string> = [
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
	...(CLIENT_MODEL_ON ? ["me"] : []),
];

function buildBuiltinSlashCommands(): ReadonlyArray<BuiltinSlashCommand> {
	const canonicalByName = new Map(CANONICAL_BUILTIN_SLASH_COMMANDS.map((command) => [command.name, command]));
	const aliasesByTarget = new Map<string, string[]>();
	for (const alias of BUILTIN_SLASH_COMMAND_ALIASES) {
		const target = canonicalByName.get(alias.aliasFor);
		if (!target) {
			throw new Error(`Slash command alias '/${alias.name}' targets unknown command '/${alias.aliasFor}'`);
		}
		if (canonicalByName.has(alias.name)) {
			throw new Error(`Slash command alias '/${alias.name}' collides with a command of the same name`);
		}
		// An alias that carries a verb resolves past the bare command, so it needs
		// plumbing of its own (BUILTIN_SLASH_COMMAND_ALIAS_ROWS) rather than a
		// place in the target's alias list.
		if (alias.args !== undefined) continue;
		const targetAliases = aliasesByTarget.get(alias.aliasFor);
		if (targetAliases) {
			targetAliases.push(alias.name);
		} else {
			aliasesByTarget.set(alias.aliasFor, [alias.name]);
		}
	}
	for (const command of CANONICAL_BUILTIN_SLASH_COMMANDS) {
		const displayName = command.displayName;
		if (displayName === undefined) continue;
		// The newer name has to be one the alias table already resolves, or the
		// surface would show a name that does nothing when typed.
		if (!(aliasesByTarget.get(command.name) ?? []).includes(displayName)) {
			throw new Error(`Slash command '/${command.name}' shows '/${displayName}', which is not an alias of it`);
		}
	}
	for (const row of SLASH_COMMAND_SURFACE) {
		const known =
			canonicalByName.has(row.name) || BUILTIN_SLASH_COMMAND_ALIASES.some((alias) => alias.name === row.name);
		if (!known) throw new Error(`Slash command surface lists unknown command '/${row.name}'`);
		if (row.description.length > 64) {
			throw new Error(`Slash command '/${row.name}' needs a shorter description`);
		}
		if (row.description.endsWith(".")) {
			throw new Error(`Slash command '/${row.name}' description should not end in a period`);
		}
	}
	// /help shows the surfaced rows under its headings. A surfaced command that
	// sits in no heading, and was not deliberately left out, would be on the
	// front page and missing from the page that explains it.
	const grouped = new Map<string, string>();
	for (const group of SLASH_COMMAND_HELP_GROUPS) {
		for (const name of group.commands) {
			const already = grouped.get(name);
			if (already) throw new Error(`/help lists '/${name}' twice: under ${already} and ${group.label}`);
			grouped.set(name, group.label);
		}
	}
	for (const name of SLASH_COMMAND_HELP_UNGROUPED) {
		const already = grouped.get(name);
		if (already) throw new Error(`/help lists '/${name}' twice: under ${already} and outside the groups`);
		grouped.set(name, "outside the groups");
	}
	for (const row of SLASH_COMMAND_SURFACE) {
		if (!grouped.has(row.name)) {
			throw new Error(`Surfaced command '/${row.name}' is under no /help heading`);
		}
	}
	for (const name of grouped.keys()) {
		if (!SURFACE_ROW_BY_NAME.has(name)) {
			throw new Error(`/help groups '/${name}', which is not on the surface`);
		}
	}
	// Every built-in sits on exactly one list: the surface, or /help's more.
	const listed = new Map<string, string>();
	for (const row of SLASH_COMMAND_SURFACE) {
		const already = listed.get(row.name);
		if (already) throw new Error(`Slash command '/${row.name}' is listed twice: ${already} and the surface`);
		listed.set(row.name, "the surface");
	}
	for (const name of SLASH_COMMAND_MORE) {
		const already = listed.get(name);
		if (already) throw new Error(`Slash command '/${name}' is listed twice: ${already} and /help's more`);
		listed.set(name, "/help's more");
	}
	for (const command of CANONICAL_BUILTIN_SLASH_COMMANDS) {
		const displayName = command.displayName ?? command.name;
		if (!listed.has(displayName)) {
			throw new Error(`Slash command '/${displayName}' is on no list: add it to the surface or to /help's more`);
		}
	}
	for (const name of listed.keys()) {
		const displayed = canonicalByName.has(name) || BUILTIN_SLASH_COMMAND_ALIASES.some((alias) => alias.name === name);
		if (!displayed) throw new Error(`/help lists unknown command '/${name}'`);
	}
	return CANONICAL_BUILTIN_SLASH_COMMANDS.map((command) => ({
		...command,
		...(isSessionSlashCommandName(command.name) ? { execution: "session" as const } : {}),
		...(aliasesByTarget.has(command.name) ? { aliases: aliasesByTarget.get(command.name) } : {}),
	}));
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = buildBuiltinSlashCommands();

const BUILTIN_SLASH_COMMAND_BY_NAME = new Map(BUILTIN_SLASH_COMMANDS.map((command) => [command.name, command]));
const BUILTIN_SLASH_COMMAND_ALIAS_BY_NAME = new Map(
	BUILTIN_SLASH_COMMAND_ALIASES.map((alias) => [alias.name, alias] as const),
);

/**
 * Old names that run a verb of the command they moved under, e.g. /fast runs
 * /model priority. These feed the autocomplete as match keys and argument
 * plumbing: typing one surfaces the row of the command it reaches, and its
 * arguments continue that command's from past the verb it carries.
 */
export interface BuiltinSlashCommandAliasRow {
	name: string;
	/** The name it runs today, and the row whose arguments are also this one's. */
	aliasFor: string;
	completion: string;
	takesArgument: boolean;
}

export const BUILTIN_SLASH_COMMAND_ALIAS_ROWS: ReadonlyArray<BuiltinSlashCommandAliasRow> =
	BUILTIN_SLASH_COMMAND_ALIASES.filter((alias) => alias.args !== undefined).map((alias) => ({
		name: alias.name,
		aliasFor: getBuiltinSlashCommandDisplayName(alias.aliasFor),
		completion: `${getBuiltinSlashCommandDisplayName(alias.aliasFor)} ${alias.args}`,
		takesArgument: builtinSlashCommandTakesArgument(alias.name),
	}));

/** A built-in under the name it is shown and typed under today, older names attached. */
export interface DisplayedBuiltinSlashCommand {
	/** The name the protocol and stored transcripts use, which never changes. */
	protocolName: string;
	name: string;
	aliases?: ReadonlyArray<string>;
	description: string;
	argumentHint?: string;
	takesArgument?: boolean;
	/** On the flat list a bare "/" answers with. */
	onSurface?: boolean;
}

/**
 * The built-ins in the shape every command surface needs: the name shown today
 * first, with the protocol name and every older name behind it, in the order the
 * front page lists them.
 *
 * Two surfaces built this shape separately once. The agents view kept offering
 * /autonomous and /refine after the main TUI had moved them to /unattended and
 * /memory, so the same product answered a bare "/" with two different vocabularies.
 */
export function getDisplayedBuiltinSlashCommands(): DisplayedBuiltinSlashCommand[] {
	const surfaceOrder = new Map(SLASH_COMMAND_SURFACE.map((row, index) => [row.name, index] as const));
	const commands = BUILTIN_SLASH_COMMANDS.map((command) => {
		const name = command.displayName ?? command.name;
		// The protocol name becomes just another older name to type, and the name
		// now shown is not listed as an alias of itself.
		const aliases = [
			...(command.displayName ? [command.name] : []),
			...(command.aliases ?? []).filter((alias) => alias !== name),
		];
		return {
			protocolName: command.name,
			name,
			...(aliases.length > 0 ? { aliases } : {}),
			description: command.description,
			argumentHint: command.argumentHint,
			takesArgument: command.takesArgument,
			...(surfaceOrder.has(name) ? { onSurface: true } : {}),
		};
	});
	// Off-surface commands keep their declared order: sort is stable, and every
	// one of them answers with the same rank.
	const rank = (name: string): number => surfaceOrder.get(name) ?? surfaceOrder.size;
	commands.sort((a, b) => rank(a.name) - rank(b.name));
	return commands;
}

export interface SlashCommandHelpRow {
	name: string;
	description: string;
}

export interface SlashCommandHelpGroup {
	label: string;
	commands: ReadonlyArray<SlashCommandHelpRow>;
}

export interface SlashCommandHelpOlderName {
	name: string;
	/** What typing the older name runs today, e.g. "model priority" for /fast. */
	runs: string;
}

export interface SlashCommandHelp {
	/** The surfaced commands under /help's headings, minus the two left ungrouped. */
	surfaced: ReadonlyArray<SlashCommandHelpGroup>;
	/** The surfaced rows the headings leave out: /help itself, and /quit. */
	ungrouped: ReadonlyArray<SlashCommandHelpRow>;
	/** Every command that is off the front page, in /help's order. */
	more: ReadonlyArray<SlashCommandHelpRow>;
	/** Every older name, in the order of the commands they reach. */
	olderNames: ReadonlyArray<SlashCommandHelpOlderName>;
}

/**
 * Everything /help has to say, which is everything: a short list is only a short
 * list if the long one exists somewhere. Thirteen commands sit on the front
 * page, and the other sixteen plus every older name would otherwise appear in
 * no list in the product.
 */
export function getSlashCommandHelp(): SlashCommandHelp {
	const displayed = getDisplayedBuiltinSlashCommands();
	const byName = new Map(displayed.map((command) => [command.name, command] as const));
	const describe = (name: string): SlashCommandHelpRow => {
		// A row of the command set says what it does in the set's words, older name or not (/clear runs /new).
		const row = SURFACE_ROW_BY_NAME.get(name);
		if (row) return { name, description: row.description };
		const command = byName.get(name);
		if (!command) throw new Error(`/help lists unknown command '/${name}'`);
		return { name, description: command.description };
	};
	const olderNamesByTarget = new Map<string, SlashCommandHelpOlderName[]>();
	const record = (target: string, older: SlashCommandHelpOlderName): void => {
		const existing = olderNamesByTarget.get(target);
		if (existing) existing.push(older);
		else olderNamesByTarget.set(target, [older]);
	};
	for (const command of BUILTIN_SLASH_COMMANDS) {
		if (command.displayName) record(command.displayName, { name: command.name, runs: command.displayName });
	}
	for (const alias of BUILTIN_SLASH_COMMAND_ALIASES) {
		const target = getBuiltinSlashCommandDisplayName(alias.aliasFor);
		// The name a command moved to is the current name, not an older one; a name in the command set is a command.
		if (alias.name === target || SURFACE_ROW_BY_NAME.has(alias.name)) continue;
		record(target, { name: alias.name, runs: alias.args ? `${target} ${alias.args}` : target });
	}
	return {
		surfaced: SLASH_COMMAND_HELP_GROUPS.map((group) => ({
			label: group.label,
			commands: group.commands.map(describe),
		})),
		ungrouped: SLASH_COMMAND_HELP_UNGROUPED.map(describe),
		more: SLASH_COMMAND_MORE.map(describe),
		olderNames: displayed.flatMap((command) => olderNamesByTarget.get(command.name) ?? []),
	};
}

/** The name a command is shown and typed under today, which is its own unless it moved. */
export function getBuiltinSlashCommandDisplayName(name: string): string {
	return BUILTIN_SLASH_COMMAND_BY_NAME.get(name)?.displayName ?? name;
}

export function parseSlashCommand(text: string): ParsedSlashCommand | undefined {
	if (!text.startsWith("/")) return undefined;
	const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
	if (!match) return undefined;
	return { name: match[1], args: (match[2] ?? "").trim() };
}

export function resolveBuiltinSlashCommandName(name: string): string {
	return BUILTIN_SLASH_COMMAND_ALIAS_BY_NAME.get(name)?.aliasFor ?? name;
}

export function isBuiltinSlashCommandName(name: string): boolean {
	return BUILTIN_SLASH_COMMAND_BY_NAME.has(name) || BUILTIN_SLASH_COMMAND_ALIAS_BY_NAME.has(name);
}

export function builtinSlashCommandTakesArgument(name: string): boolean {
	// An old name can be complete on its own even where the command it runs is
	// not: /clear takes nothing, though /new does.
	const alias = BUILTIN_SLASH_COMMAND_ALIAS_BY_NAME.get(name);
	if (alias?.takesArgument !== undefined) return alias.takesArgument;
	return BUILTIN_SLASH_COMMAND_BY_NAME.get(resolveBuiltinSlashCommandName(name))?.takesArgument === true;
}

export function resolveSlashCommand(command: ParsedSlashCommand): ResolvedSlashCommand {
	const alias = BUILTIN_SLASH_COMMAND_ALIAS_BY_NAME.get(command.name);
	const name = alias?.aliasFor ?? command.name;
	const args = alias?.args ? [alias.args, command.args].filter(Boolean).join(" ") : command.args;
	return {
		...command,
		name,
		args,
		originalName: command.name,
		isAlias: name !== command.name,
	};
}

export function parseSessionSlashCommand(text: string): SessionSlashCommand | undefined {
	if (/[\r\n\u2028\u2029]/u.test(text)) return undefined;
	const parsed = parseSlashCommand(text);
	if (!parsed) return undefined;
	const name = resolveBuiltinSlashCommandName(parsed.name);
	const command = BUILTIN_SLASH_COMMAND_BY_NAME.get(name);
	if (command?.execution !== "session" || !isSessionSlashCommandName(name)) return undefined;
	return { name, args: parsed.args, text };
}
