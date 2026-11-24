/**
 * THE COMMAND SET'S WORDS (decision 20, 1 Nov 2026). The rows /login, /logout, /model, /resume and /status print, and
 * the argument completions of the command set (tasks, models, chats), as plain functions over plain data, so each is
 * tested without a terminal. `interactive-mode.ts` reads the real state and runs what a row picks.
 *
 *   /login    Relay account · claude · codex · chat AI, each with where it stands, in one list; Enter signs in or connects
 *   /logout   the same places, the ones signed in
 *   /model    chat · claude · codex, each with the model it runs on and the plan it pays with; Enter picks a model
 *   /resume   this repository's past chats, newest first: "2h ago · first line of the chat"
 *   /status   after the tasks: the background service and the sign-ins
 */

import { homedir } from "node:os";
import { getModels } from "@relay/ai";
import type { AutocompleteItem } from "@relay/tui";
import { APP_NAME } from "../../../config.js";
import { type SessionInfo, SessionManager } from "../../../core/session-manager.js";
import type { TaskView } from "../../../core/tasks/view.js";

export type AgentName = "claude" | "codex";

/** Where one sign-in stands. */
export interface SignInState {
	/** Relay account: "@relayevals" when signed in. Agent: its plan ("Claude Max") or "API key". */
	detail?: string;
	signedIn: boolean;
	/** An agent CLI that is not on this machine. */
	missing?: boolean;
	/** An agent too old to run: the command that updates it ("claude update"). Whether it is signed in is unknown. */
	updateCommand?: string;
}

export interface SignIns {
	relay: SignInState;
	claude?: SignInState;
	codex?: SignInState;
	/** The chat's own model, as "model · provider", when one is connected. */
	chat?: string;
}

/** One row of a picker: what Enter acts on, and the line it shows. */
export interface PickerRow<T extends string = string> {
	id: T;
	line: string;
}

const LABEL = 16;
const label = (text: string): string => text.padEnd(LABEL);

/** "✓ Claude Max plan", "✗ not signed in · runs claude's own login here", "✗ not installed · …". */
function agentWords(name: AgentName, state: SignInState | undefined): string {
	if (!state) return "looking…";
	if (state.missing) return `✗ not installed · installs ${name} (asks first), then its own login`;
	if (state.updateCommand) return `✗ needs an update · run ${state.updateCommand}`;
	if (!state.signedIn) return `✗ not signed in · runs ${name}'s own login here; Relay never sees it`;
	return `✓ ${state.detail ? (state.detail === "API key" ? "API key" : `${state.detail} plan`) : "signed in"}`;
}

export type LoginTarget = "relay" | "claude" | "codex" | "api";

/** /login's rows: everything Relay signs in to, in one list. */
export function loginRows(signIns: SignIns): PickerRow<LoginTarget>[] {
	const relay = signIns.relay.signedIn
		? `✓ signed in${signIns.relay.detail ? ` as ${signIns.relay.detail}` : ""} · Enter signs in again`
		: "✗ not signed in · free, needed before your first task";
	return [
		{ id: "relay", line: `${label("Relay account")}${relay}` },
		{ id: "claude", line: `${label("claude")}${agentWords("claude", signIns.claude)}` },
		{ id: "codex", line: `${label("codex")}${agentWords("codex", signIns.codex)}` },
		{
			id: "api",
			line: `${label("chat AI")}${signIns.chat ? `${signIns.chat} · ` : "none yet · "}an API key, Copilot or another provider`,
		},
	];
}

export type LogoutTarget = "relay" | "claude" | "codex" | "api";

/** /logout's rows: only what is signed in, and the chat's providers and services. */
export function logoutRows(signIns: SignIns): PickerRow<LogoutTarget>[] {
	const rows: PickerRow<LogoutTarget>[] = [];
	if (signIns.relay.signedIn) {
		rows.push({
			id: "relay",
			line: `${label("Relay account")}${signIns.relay.detail ? `${signIns.relay.detail} · ` : ""}this machine runs as Free after`,
		});
	}
	for (const name of ["claude", "codex"] as const) {
		const state = signIns[name];
		if (state?.signedIn && !state.missing) {
			rows.push({ id: name, line: `${label(name)}runs ${name}'s own logout · tasks stop using it` });
		}
	}
	rows.push({ id: "api", line: `${label("chat AI")}a provider, API key or connected service` });
	return rows;
}

/** What one /model row says: who, the model, the plan it pays with. */
export interface ModelRowFacts {
	chat?: string;
	/** How hard the chat's model thinks (its /effort level), or why it has none to set. Absent: no row. */
	effort?: string;
	agents: Partial<Record<AgentName, { model?: string; state?: SignInState }>>;
}

export type ModelTarget = "chat" | "effort" | AgentName;

/** /model's rows: the chat's model and each agent's, with the plan each runs on. */
export function modelRows(facts: ModelRowFacts): PickerRow<ModelTarget>[] {
	const rows: PickerRow<ModelTarget>[] = [
		{ id: "chat", line: `${label("chat")}${facts.chat ?? "none yet · Enter connects one"}` },
	];
	// 24 Nov 2026: how hard the chat's model thinks sits under its model, so /effort is found where the model is.
	if (facts.effort) rows.push({ id: "effort", line: `${label("effort")}${facts.effort}` });
	for (const name of ["claude", "codex"] as const) {
		const agent = facts.agents[name];
		const model = agent?.model ?? `default (what ${name} is set to)`;
		const state = agent?.state;
		const plan = !state
			? ""
			: state.missing
				? " · not installed: /login"
				: !state.signedIn
					? " · not signed in: /login"
					: state.detail
						? ` · ${state.detail === "API key" ? "API key" : `your ${state.detail} plan`}`
						: "";
		rows.push({ id: name, line: `${label(name)}${model}${plan}` });
	}
	return rows;
}

/** The models an agent can be set to: its CLI's own setting first, its short names, then the catalogue's, newest first. */
export function agentModelChoices(name: AgentName): AutocompleteItem[] {
	const own: AutocompleteItem = {
		value: "default",
		label: "default",
		description: `what ${name} itself is set to`,
	};
	if (name === "claude") {
		const aliases: AutocompleteItem[] = [
			{ value: "opus", label: "opus", description: "claude's newest Opus" },
			{ value: "sonnet", label: "sonnet", description: "claude's newest Sonnet" },
			{ value: "haiku", label: "haiku", description: "claude's newest Haiku" },
		];
		const ids = getModels("anthropic")
			.map((model) => model.id)
			.filter((id) => id.startsWith("claude-") && !/-\d{8}$/u.test(id))
			.reverse();
		return [own, ...aliases, ...ids.map((id) => ({ value: id, label: id }))];
	}
	const ids = getModels("openai-codex")
		.map((model) => model.id)
		.reverse();
	return [own, ...ids.map((id) => ({ value: id, label: id }))];
}

/** The agent model a typed word names, when it is one /model offers; undefined otherwise. */
export function matchAgentModel(name: AgentName, word: string): string | undefined {
	const wanted = word.trim().toLowerCase();
	return agentModelChoices(name).find((choice) => choice.value.toLowerCase() === wanted)?.value;
}

/** Completions for `/model `: the three places, then each place's models. */
export function modelTargetCompletions(prefix: string): AutocompleteItem[] | null {
	const trimmed = prefix.trimStart();
	const space = trimmed.search(/\s/u);
	if (space === -1) {
		const word = trimmed.toLowerCase();
		const places: AutocompleteItem[] = [
			{ value: "chat ", label: "chat", description: "The chat's own model" },
			{ value: "claude ", label: "claude", description: "The model claude runs tasks on" },
			{ value: "codex ", label: "codex", description: "The model codex runs tasks on" },
		];
		const matches = places.filter((place) => place.label.startsWith(word));
		return matches.length === 0 ? null : matches;
	}
	const place = trimmed.slice(0, space).toLowerCase();
	if (place !== "claude" && place !== "codex") return null;
	const rest = trimmed
		.slice(space + 1)
		.trimStart()
		.toLowerCase();
	const matches = agentModelChoices(place)
		.filter((choice) => choice.value.toLowerCase().startsWith(rest))
		.map((choice) => ({ ...choice, value: `${place} ${choice.value}` }));
	return matches.length === 0 ? null : matches;
}

/** How a task is typed in a command: its pull request's number, else its name. */
function taskWord(view: TaskView): string {
	return view.pullRequest ? String(view.pullRequest.number) : view.name;
}

/** Which tasks a task verb may act on: merge a proven one, retry a stopped one, answer a question, stop a live one. */
function verbFits(verb: string, view: TaskView): boolean {
	switch (verb) {
		case "merge":
			return view.state === "proven";
		case "retry":
			return view.state === "stopped";
		case "answer":
			return view.state === "needs-answer";
		case "stop":
			return view.state !== "proven" && view.state !== "stopped";
		default:
			return true;
	}
}

const STATE_WORDS: Record<TaskView["state"], string> = {
	queued: "queued",
	running: "running",
	waiting: "waiting",
	"needs-answer": "needs your answer",
	stopped: "stopped",
	proven: "proven",
};

/** Completions for a task verb's first word: this repository's tasks it fits, each with its state and title. */
export function taskCompletions(verb: string, views: readonly TaskView[], prefix: string): AutocompleteItem[] | null {
	const trimmed = prefix.trimStart();
	if (/\s/u.test(trimmed)) return null;
	const word = trimmed.toLowerCase();
	const matches = views
		.filter((view) => verbFits(verb, view))
		.map((view) => ({ view, word: taskWord(view) }))
		.filter(
			({ view, word: typed }) => typed.toLowerCase().startsWith(word) || view.name.toLowerCase().startsWith(word),
		)
		.map(({ view, word: typed }) => ({
			value: verb === "answer" ? `${typed} ` : typed,
			label: typed,
			description:
				view.title && view.title !== typed && view.title !== view.name
					? `${STATE_WORDS[view.state]} · ${view.title}`
					: view.name !== typed
						? `${STATE_WORDS[view.state]} · ${view.name}`
						: STATE_WORDS[view.state],
		}));
	return matches.length === 0 ? null : matches;
}

/** "just now", "5m ago", "2h ago", "yesterday", "3d ago", "12 Oct". */
export function ago(at: number, now: number): string {
	const minutes = Math.floor((now - at) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	if (days === 1) return "yesterday";
	if (days < 7) return `${days}d ago`;
	return new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** A past chat, as /resume lists it. */
export interface PastChat {
	path: string;
	id: string;
	name?: string;
	modified: Date;
	messageCount: number;
	firstMessage: string;
	/** Added 6 Nov 2026: the folder it was started in, when that is not the folder Relay is in now. */
	elsewhere?: string;
}

/** One line of a chat: its name when it has one, else its first message, on one line. */
function chatTitle(chat: PastChat): string {
	const text = (chat.name?.trim() || chat.firstMessage.trim() || "(no messages yet)").replace(/\s+/gu, " ");
	return text.length > 72 ? `${text.slice(0, 71)}…` : text;
}

/**
 * /resume's rows: this folder's chats first, newest first, "2h ago   12 msg   first line"; then every other chat on
 * this machine, with the folder it belongs to (6 Nov 2026: most chats were started in ~, and a list of only this
 * folder's was empty). The chat open now is left out.
 */
export function resumeRows(chats: readonly PastChat[], now: number, current?: string): PickerRow[] {
	return chats
		.filter((chat) => chat.path !== current && chat.messageCount > 0)
		.map((chat) => ({
			id: chat.path,
			line: `${ago(chat.modified.getTime(), now).padEnd(11)}${`${chat.messageCount} msg`.padEnd(9)}${chatTitle(chat)}${chat.elsewhere ? `  · ${tildeFolder(chat.elsewhere)}` : ""}`,
		}));
}

/** "~/linkly" for a folder under the home folder. */
function tildeFolder(path: string): string {
	const home = homedir();
	return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Completions for `/resume `: the same chats, by id, each with when and its first line. */
export function resumeCompletions(
	chats: readonly PastChat[],
	prefix: string,
	now: number,
	current?: string,
): AutocompleteItem[] | null {
	const word = prefix.trim().toLowerCase();
	if (/\s/u.test(word)) return null;
	const matches = chats
		.filter((chat) => chat.path !== current && chat.messageCount > 0)
		.filter((chat) => !word || chat.id.toLowerCase().startsWith(word) || chatTitle(chat).toLowerCase().includes(word))
		.slice(0, 20)
		.map((chat) => ({
			value: chat.id,
			label: chat.id.slice(0, 8),
			description: `${ago(chat.modified.getTime(), now)} · ${chatTitle(chat)}`,
		}));
	return matches.length === 0 ? null : matches;
}

/** What /status adds under the tasks: the background service and the sign-ins, one line each. */
export interface MachineFacts {
	/** `chatAttached`: this chat runs in the service (false: in this terminal only, after the service did not answer). */
	service: { running: boolean; detail?: string; chatAttached?: boolean };
	signIns: SignIns;
}

export function machineLines(facts: MachineFacts): string[] {
	const service = facts.service.running
		? `✓ running${facts.service.detail ? ` · ${facts.service.detail}` : ""}${facts.service.chatAttached === false ? ` · this chat is not in it; quit and run ${APP_NAME} again` : ""}`
		: `✗ not running · tasks run only while this chat is open · ${APP_NAME} doctor says why`;
	const relay = facts.signIns.relay.signedIn
		? `✓ ${facts.signIns.relay.detail ?? "signed in"}`
		: "✗ not signed in · /login";
	const agent = (name: AgentName) => {
		const state = facts.signIns[name];
		if (!state) return `${name} ?`;
		if (state.missing) return `${name} ✗ not installed`;
		if (!state.signedIn) return `${name} ✗ not signed in`;
		return `${name} ✓ ${state.detail ?? "signed in"}`;
	};
	return [
		"This machine",
		`  ${label("background")}${service}`,
		`  ${label("Relay account")}${relay}`,
		`  ${label("agents")}${agent("claude")} · ${agent("codex")}${facts.signIns.claude?.signedIn && facts.signIns.codex?.signedIn ? "" : " · /login"}`,
		...(facts.signIns.chat ? [`  ${label("chat AI")}${facts.signIns.chat}`] : []),
	];
}

/** The task verbs that act on one named task: typed bare, they say which tasks they fit rather than a usage line. */
export const VERBS_NEEDING_A_TASK: readonly string[] = ["diff", "merge", "stop", "retry", "answer", "why", "log"];

/**
 * What a bare task verb says in the chat: the tasks here it fits, by the name it takes ("/why 231 · /why #214"), or
 * that there is none to act on and how to start one. One line, never a usage error.
 */
export function bareVerbLine(verb: string, views: readonly TaskView[]): string {
	const fits = taskCompletions(verb, views, "") ?? [];
	if (fits.length === 0) {
		return views.length === 0
			? `No tasks here yet. Describe one in the chat to start it; /${verb} works on it after.`
			: `No task here to ${verb === "log" ? "show the log of" : verb} right now. /status lists them all.`;
	}
	const named = fits
		.slice(0, 4)
		.map((item) => `/${verb} ${item.label}${item.description ? ` (${item.description.split(" · ")[0]})` : ""}`)
		.join(" · ");
	return `/${verb} needs a task: ${named}${fits.length > 4 ? ` · ${fits.length - 4} more` : ""}. Type /${verb} and a space to pick one.`;
}

/**
 * The past chats /resume offers, from the session files on this machine (as `continue-hint.ts` reads them): this
 * folder's first, then, unless `hereOnly`, every other folder's (6 Nov 2026), each newest first. Top-level chats only (a
 * sub-agent's session is not a chat) and never one the person archived, so the "Last chat here" line's chat is always
 * the first row.
 */
export async function listPastChats(
	cwd: string,
	sessionDir?: string,
	options: { hereOnly?: boolean } = {},
): Promise<PastChat[]> {
	const shown = (session: SessionInfo) => (session.rlmDepth ?? 0) === 0 && session.state?.status !== "archived";
	const asChat = (session: SessionInfo, elsewhere: boolean): PastChat => ({
		path: session.path,
		id: session.id,
		...(session.name ? { name: session.name } : {}),
		modified: session.modified,
		messageCount: session.messageCount,
		firstMessage: session.firstMessage,
		...(elsewhere && session.cwd ? { elsewhere: session.cwd } : {}),
	});
	const here = (await SessionManager.list(cwd, sessionDir)).filter(shown);
	if (options.hereOnly) return here.map((session) => asChat(session, false));
	const seen = new Set(here.map((session) => session.path));
	const others = (await SessionManager.listAll(undefined, sessionDir).catch(() => [] as SessionInfo[])).filter(
		(session) => shown(session) && !seen.has(session.path),
	);
	return [...here.map((session) => asChat(session, false)), ...others.map((session) => asChat(session, true))];
}
