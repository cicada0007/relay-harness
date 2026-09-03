import { APP_NAME } from "../config.js";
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
 * The list a bare "/" answers with: four groups, twelve commands, in this
 * order. Everything else a user could ever have typed still works and is still
 * found by typing it; it just does not sit on the front page.
 */
export interface SlashCommandSurfaceRow {
	name: string;
	description: string;
}

export interface SlashCommandSurfaceGroup {
	label: string;
	commands: ReadonlyArray<SlashCommandSurfaceRow>;
}

export const SLASH_COMMAND_SURFACE: ReadonlyArray<SlashCommandSurfaceGroup> = [
	{
		label: "chat",
		commands: [
			{ name: "new", description: "Start a new chat" },
			{ name: "rewind", description: "Go back to an earlier message and continue there" },
			{ name: "compact", description: "Shorten this chat to free up room" },
			{ name: "usage", description: "Tokens, cost, and how full this chat is" },
			{ name: "chats", description: "Open a chat you had before" },
		],
	},
	{
		label: "work",
		commands: [
			{ name: "goal", description: "Give Relay something to keep working toward" },
			{ name: "unattended", description: "Let Relay keep working while you are away" },
		],
	},
	{
		label: "setup",
		commands: [
			{ name: "model", description: "Pick the model and how hard it thinks" },
			{ name: "connect", description: "Sign in, add providers, connect tools" },
			{ name: "settings", description: "How Relay looks and behaves" },
		],
	},
	{
		label: "relay",
		commands: [
			{ name: "help", description: "What every command does" },
			// "Relay", not APP_NAME: the row beside it says "How Relay looks and
			// behaves", and the binary is called relay-worker.
			{ name: "quit", description: "Leave Relay" },
		],
	},
];

const SURFACE_ROW_BY_NAME = new Map(
	SLASH_COMMAND_SURFACE.flatMap((group) => group.commands.map((command) => [command.name, command] as const)),
);

const SURFACE_GROUP_BY_NAME = new Map(
	SLASH_COMMAND_SURFACE.flatMap((group) => group.commands.map((command) => [command.name, group.label] as const)),
);

/** The description a surfaced command ships with, so the list and the table cannot drift apart. */
function surfaced(name: string): string {
	const row = SURFACE_ROW_BY_NAME.get(name);
	if (!row) throw new Error(`Slash command '/${name}' is not on the surface`);
	return row.description;
}

export function getSlashCommandSurfaceGroup(name: string): string | undefined {
	return SURFACE_GROUP_BY_NAME.get(name);
}

const CANONICAL_BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{
		name: "new",
		description: surfaced("new"),
		argumentHint: '[--name "session name" --] [prompt]',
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
	{
		name: "chats",
		description: surfaced("chats"),
		argumentHint: "[open|name|export|share|import]",
	},
	{
		name: "goal",
		description: surfaced("goal"),
		argumentHint: "[objective]",
		takesArgument: true,
	},
	{
		name: "model",
		description: surfaced("model"),
		argumentHint: "[thinking|priority|shortlist|search]",
		takesArgument: true,
	},
	{
		name: "connect",
		description: surfaced("connect"),
		argumentHint: "[relay|providers|tools]",
	},
	{ name: "settings", description: surfaced("settings") },
	{ name: "help", description: surfaced("help") },
	{ name: "quit", description: surfaced("quit") },
	{ name: "copy", description: "Copy the last reply to the clipboard" },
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
		description: `Update ${APP_NAME} and installed packages`,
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
		description: surfaced("unattended"),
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
];

/**
 * Older names. Every one still runs, still resolves, and still gets a row of
 * its own when typed; the ones with `args` run a verb of the command they moved
 * under. Nothing here is ever deleted, only moved off the front page.
 */
const BUILTIN_SLASH_COMMAND_ALIASES: ReadonlyArray<BuiltinSlashCommandAlias> = [
	{ name: "clear", aliasFor: "new", takesArgument: false },
	{ name: "fork", aliasFor: "rewind" },
	{ name: "clone", aliasFor: "rewind", args: "clone", takesArgument: false },
	{ name: "tree", aliasFor: "rewind", args: "tree", takesArgument: false },
	{ name: "context", aliasFor: "usage" },
	{ name: "session", aliasFor: "usage", args: "session", takesArgument: false },
	{ name: "resume", aliasFor: "chats", args: "open", takesArgument: true },
	{ name: "export", aliasFor: "chats", args: "export", takesArgument: true },
	{ name: "import", aliasFor: "chats", args: "import", takesArgument: true },
	{ name: "share", aliasFor: "chats", args: "share", takesArgument: false },
	{ name: "rename", aliasFor: "name" },
	{ name: "effort", aliasFor: "model", args: "thinking", takesArgument: false },
	{ name: "thinking", aliasFor: "model", args: "thinking", takesArgument: false },
	{ name: "fast", aliasFor: "model", args: "priority", takesArgument: false },
	{ name: "scoped-models", aliasFor: "model", args: "shortlist", takesArgument: false },
	{ name: "login", aliasFor: "connect", args: "providers", takesArgument: false },
	{ name: "logout", aliasFor: "connect", args: "signout", takesArgument: false },
	{ name: "relay", aliasFor: "connect", args: "relay", takesArgument: true },
	{ name: "mcp", aliasFor: "connect", args: "tools", takesArgument: true },
	{ name: "heartbeat", aliasFor: "repeat" },
	{ name: "heartbeats", aliasFor: "repeat", args: "list", takesArgument: false },
	{ name: "unattended", aliasFor: "autonomous" },
	{ name: "memory", aliasFor: "refine" },
	{ name: "hotkeys", aliasFor: "keys" },
	{ name: "side", aliasFor: "btw" },
];

/**
 * Where the commands that are not on the front page sit in /help, under the
 * same four headings the front page uses.
 *
 * Moving a command off the short list is only not a deletion if it is still
 * written down somewhere a reader can find it. buildBuiltinSlashCommands checks
 * that every built-in appears here or on the surface, exactly once, so the next
 * command that leaves the front page cannot leave the product with it.
 */
const SLASH_COMMAND_HELP_GROUPS: ReadonlyArray<{ label: string; commands: ReadonlyArray<string> }> = [
	{ label: "chat", commands: ["copy", "name", "btw"] },
	{ label: "work", commands: ["memory", "repeat", "rlm-max-depth"] },
	{ label: "setup", commands: ["keys", "fullscreen", "reload", "system-prompt"] },
	{ label: "relay", commands: ["update", "changelog", "logs", "traces"] },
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
		// An alias that carries a verb completes to that verb, not to the bare
		// command, so it gets its own row rather than hiding behind the target.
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
	for (const group of SLASH_COMMAND_SURFACE) {
		for (const row of group.commands) {
			const known =
				canonicalByName.has(row.name) || BUILTIN_SLASH_COMMAND_ALIASES.some((alias) => alias.name === row.name);
			if (!known) throw new Error(`Slash command surface lists unknown command '/${row.name}'`);
			if (row.description.length > 60) {
				throw new Error(`Slash command '/${row.name}' needs a shorter description`);
			}
			if (row.description.endsWith(".")) {
				throw new Error(`Slash command '/${row.name}' description should not end in a period`);
			}
		}
	}
	const listed = new Map<string, string>();
	for (const group of SLASH_COMMAND_SURFACE) {
		for (const row of group.commands) listed.set(row.name, `the ${group.label} group`);
	}
	for (const group of SLASH_COMMAND_HELP_GROUPS) {
		for (const name of group.commands) {
			const already = listed.get(name);
			if (already)
				throw new Error(`Slash command '/${name}' is listed twice: ${already} and /help's ${group.label}`);
			listed.set(name, `/help's ${group.label} group`);
		}
	}
	for (const command of CANONICAL_BUILTIN_SLASH_COMMANDS) {
		const displayName = command.displayName ?? command.name;
		if (!listed.has(displayName)) {
			throw new Error(`Slash command '/${displayName}' is on no list: add it to the surface or to a /help group`);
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

/** Old names that run a verb of the command they moved under, e.g. /fast runs /model priority. */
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
	/** Heading it sits under on the list a bare "/" answers with, when it is on that list. */
	group?: string;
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
	const surfaceOrder = new Map(
		SLASH_COMMAND_SURFACE.flatMap((group) => group.commands).map((row, index) => [row.name, index] as const),
	);
	const commands = BUILTIN_SLASH_COMMANDS.map((command) => {
		const name = command.displayName ?? command.name;
		// The protocol name becomes just another older name to type, and the name
		// now shown is not listed as an alias of itself.
		const aliases = [
			...(command.displayName ? [command.name] : []),
			...(command.aliases ?? []).filter((alias) => alias !== name),
		];
		const group = getSlashCommandSurfaceGroup(name);
		return {
			protocolName: command.name,
			name,
			...(aliases.length > 0 ? { aliases } : {}),
			description: command.description,
			argumentHint: command.argumentHint,
			takesArgument: command.takesArgument,
			...(group ? { group } : {}),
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
	/** The twelve a bare "/" answers with, grouped as it groups them. */
	surfaced: ReadonlyArray<SlashCommandHelpGroup>;
	/** Every other command, under the same four headings. */
	more: ReadonlyArray<SlashCommandHelpGroup>;
	/** Every older name, in the order of the commands they reach. */
	olderNames: ReadonlyArray<SlashCommandHelpOlderName>;
}

/**
 * Everything /help has to say, which is everything: a short list is only a short
 * list if the long one exists somewhere. Twelve commands sit on the front page,
 * and the other fourteen plus twenty-five older names would otherwise appear in
 * no list in the product.
 */
export function getSlashCommandHelp(): SlashCommandHelp {
	const displayed = getDisplayedBuiltinSlashCommands();
	const byName = new Map(displayed.map((command) => [command.name, command] as const));
	const describe = (name: string): SlashCommandHelpRow => {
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
		// The name a command moved to is the current name, not an older one.
		if (alias.name === target) continue;
		record(target, { name: alias.name, runs: alias.args ? `${target} ${alias.args}` : target });
	}
	return {
		surfaced: SLASH_COMMAND_SURFACE.map((group) => ({
			label: group.label,
			commands: group.commands.map((row) => describe(row.name)),
		})),
		more: SLASH_COMMAND_HELP_GROUPS.map((group) => ({
			label: group.label,
			commands: group.commands.map(describe),
		})),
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
