/**
 * The Relay window's own routes (D-82), under `/api/window`, served only while the window's switch is on. Everything
 * else the window does goes through the panel's existing routes: Relay's device sign-in (`/api/relay/sign-in`), the
 * provider sign-ins and keys (`/api/providers/…`, `/api/sign-ins/…`), the default model (`/api/setup/model`).
 *
 * - `GET /api/window`: where the window should open, from what is on disk: the Relay account, the models that can run,
 *   the person's About you record, and where `relay` was typed.
 * - `PUT /api/window/about-you`: one change to the About you record, from the first run or the About you page.
 * - `GET|POST /api/window/setup`: what Relay will set up for the project, then setting it up (D-83).
 * - `GET /api/window/plan?key=&since=`: the first plan the queue's planner made, in plain words (D-83).
 * - `GET /api/window/board?key=`: the Board, every task in plain words with its time and cost (D-87).
 * - `GET /api/window/morning?key=`, `POST /api/window/morning`: the Morning note, whether it is due, and marking it shown
 *   or the person seen on Home (D-87).
 * - `POST|GET|DELETE /api/window/claude`, `POST /api/window/claude/code`: Claude Pro/Max through `relay login claude`'s
 *   own steps, Claude's browser sign-in included (D-85): started, followed, stopped, and the code Claude's page shows
 *   when the page was opened from its address.
 */

import { hostname } from "node:os";
import { basename } from "node:path";
import { resolveRepoIdentity } from "@relay/supervisor";
import { runClaudePlanLoginCommand } from "../cli/claude-plan-login.js";
import { CLAUDE_CODE_NOT_WHOLE, ClaudeLoginWithoutTerminal } from "../core/claude-plan/login-without-terminal.js";
import { CLAUDE_PLAN_LOGIN_COMMAND, claudePlanSwitch } from "../core/claude-plan/provider.js";
import { getModelCatalogCachePath } from "../core/model-catalog-cache.js";
import { machineLabel } from "../core/relay-account/device-login.js";
import { cachedPlan } from "../core/relay-account/plan.js";
import {
	ABOUT_YOU_SOURCES,
	type AboutYouChange,
	aboutYouPath,
	changeAboutYou,
	readAboutYou,
	toSelfAboutYou,
	writeAboutYou,
} from "../core/self/about-you.js";
import type { SelfAboutYou, WindowClaudeView, WindowState } from "./api-types.js";
import { HttpError, refused, refusedAsync, text } from "./http.js";
import type { Body, RouteServices } from "./routes.js";
import { listProviders, readSetup, type SetupServices } from "./setup.js";
import { tildePath } from "./state.js";
import { readWindowPlan, type WindowSetup } from "./window-project.js";
import { noteSeen, noteShown, readMorningNote, readWorkBoard } from "./window-work.js";

/** Runs `relay login claude`'s steps for the window; tests replace it so nothing asks Claude. */
export type ClaudeLogin = typeof runClaudePlanLoginCommand;

export interface WindowServices {
	/** Where `relay` was typed. */
	cwd: string;
	claude: ClaudeConnect;
	/** Relay sets itself up for the project (D-83). */
	setup: WindowSetup;
	now?: () => number;
}

/** The default model for the self record's settings part, when Relay's settings name one that this machine knows. */
export function windowModelOf(setup: SetupServices): { model?: { id: string; name: string; source: string } } {
	const provider = setup.settingsManager.getDefaultProvider();
	const id = setup.settingsManager.getDefaultModel();
	if (!provider || !id) return {};
	const model = setup.modelRegistry.getAll().find((each) => each.provider === provider && each.id === id);
	return {
		model: { id: `${provider}/${id}`, name: model?.name ?? id, source: "the default model in Relay's settings" },
	};
}

export async function windowRoute(
	services: RouteServices,
	window: WindowServices,
	method: string,
	rest: string[],
	body: Body,
	url: URL,
): Promise<unknown> {
	const [section] = rest;
	if (section === undefined && method === "GET") return windowState(services, window);
	if (section === "about-you" && rest.length === 1) {
		if (method === "GET") return readAboutYouView(services.agentDir, nowOf(window));
		if (method === "PUT") {
			const change = aboutYouChangeOf(body);
			// The terminal's first run (D-86) says so, so the record says where each answer was given.
			const source =
				body.from === "about-you"
					? ABOUT_YOU_SOURCES.changed
					: body.from === "terminal"
						? ABOUT_YOU_SOURCES.terminal
						: ABOUT_YOU_SOURCES.firstRun;
			const record = await refusedAsync(async () =>
				changeAboutYou(await readAboutYou(services.agentDir), change, { source, now: nowOf(window) }),
			);
			await writeAboutYou(services.agentDir, record);
			// Which answers changed, never the person's words.
			await services.audit.append("window.about-you", undefined, { changed: Object.keys(change).join(",") });
			return toSelfAboutYou(record, tildePath(aboutYouPath(services.agentDir)), nowOf(window));
		}
	}
	if (section === "setup" && rest.length === 1) {
		if (method === "GET") return refusedAsync(() => window.setup.current());
		if (method === "POST") {
			const view = await refusedAsync(() => window.setup.start());
			await services.audit.append("window.setup", view.path);
			return view;
		}
	}
	if (section === "plan" && rest.length === 1 && method === "GET") {
		const key = text(url.searchParams.get("key"), "key");
		const since = Number(url.searchParams.get("since") ?? "0");
		return refusedAsync(() =>
			readWindowPlan(services.state, services.agentDir, key, Number.isFinite(since) ? since : 0),
		);
	}
	// D-87: the Board and the Morning note, from the queue's records.
	if (section === "board" && rest.length === 1 && method === "GET") {
		const key = text(url.searchParams.get("key"), "key");
		return refusedAsync(() => readWorkBoard(services.state, key, nowOf(window)));
	}
	if (section === "morning" && rest.length === 1) {
		const key = method === "GET" ? text(url.searchParams.get("key"), "key") : text(body.key, "key");
		if (method === "GET") return refusedAsync(() => readMorningNote(services.state, services.agentDir, key));
		if (method === "POST") {
			if (typeof body.shown === "string") await noteShown(services.agentDir, key, body.shown);
			if (body.seen === true) await noteSeen(services.agentDir, key, nowOf(window));
			return { ok: true };
		}
	}
	if (section === "claude" && rest.length === 1) {
		if (method === "GET") return window.claude.current();
		if (method === "POST") {
			const view = refused(() => window.claude.start());
			await services.audit.append("provider.sign-in", "claude-plan");
			return view;
		}
		if (method === "DELETE") return window.claude.cancel();
	}
	if (section === "claude" && rest[1] === "code" && rest.length === 2 && method === "POST") {
		// The code goes to Claude only: not into the view, the audit log or an error.
		return refused(() => window.claude.sendCode(text(body.code, "code")));
	}
	throw new HttpError(404, "Not found.");
}

async function windowState(services: RouteServices, window: WindowServices): Promise<WindowState> {
	const { setup } = services;
	const setupView = await readSetup(setup);
	const connected = listProviders(setup).filter((provider) => provider.connected);
	const here = await repositoryAt(window.cwd);
	const machine = machineLabel(hostname());
	return {
		relay: {
			signedIn: setupView.relay.signedIn,
			...(setupView.relay.githubLogin ? { name: setupView.relay.githubLogin } : {}),
		},
		ai: {
			connected: setupView.steps.some((step) => step.id === "connect" && step.done),
			names: connected.map((provider) => provider.name),
			...(setupView.defaultModel ? { model: setupView.defaultModel } : {}),
		},
		claudePlan: claudePlanSwitch({
			env: setup.env ?? process.env,
			catalogPath: getModelCatalogCachePath(services.agentDir),
		}).active,
		aboutYou: await readAboutYouView(services.agentDir, nowOf(window)),
		here: {
			path: window.cwd,
			display: tildePath(window.cwd),
			...(here ? { repository: here } : {}),
		},
		...(machine ? { machine } : {}),
		attached: !cachedPlan(services.agentDir).plan.limits.unattended,
	};
}

async function readAboutYouView(agentDir: string, now: number): Promise<SelfAboutYou> {
	const record = await refusedAsync(() => readAboutYou(agentDir));
	return toSelfAboutYou(record, tildePath(aboutYouPath(agentDir)), now);
}

async function repositoryAt(path: string): Promise<{ name: string; path: string } | undefined> {
	try {
		const identity = await resolveRepoIdentity(path);
		// As the self record names a project: its GitHub name, else its folder's.
		return { name: identity.github ?? basename(identity.path), path: identity.path };
	} catch {
		return undefined;
	}
}

function aboutYouChangeOf(body: Body): AboutYouChange {
	const change: AboutYouChange = {};
	for (const key of ["goal", "idea", "have", "github", "folder", "name"] as const) {
		if (body[key] !== undefined) change[key] = body[key];
	}
	if (Object.keys(change).length === 0) {
		throw new HttpError(400, "Say what to change: goal, idea, have or name.");
	}
	return change;
}

function nowOf(window: WindowServices): number {
	return (window.now ?? Date.now)();
}

/**
 * Claude Pro/Max from the window (D-85): `relay login claude`'s own steps (`cli/claude-plan-login.ts`), with Claude's
 * browser sign-in run from here (`core/claude-plan/login-without-terminal.ts`) instead of on a terminal. Claude is set
 * up if it is missing; Claude's own login on this computer is used when it is a Claude account; signed out, Claude opens
 * its sign-in page in the browser and the window waits, then goes on by itself; the login is checked without a prompt
 * and its models are taken on as the terminal takes them. The person can stop it, and paste the code Claude's page shows
 * when the page was opened from its address.
 */
export class ClaudeConnect {
	private view: WindowClaudeView = { phase: "idle", lines: [] };
	private signIn: ClaudeLoginWithoutTerminal | undefined;

	constructor(
		private readonly setup: SetupServices,
		private readonly agentDir: string,
		private readonly login: ClaudeLogin = runClaudePlanLoginCommand,
		/** How long Claude's sign-in page is waited for; tests shorten it. */
		private readonly signInTimeoutMs?: number,
	) {}

	current(): WindowClaudeView {
		return { ...this.view, lines: [...this.view.lines] };
	}

	start(): WindowClaudeView {
		if (this.view.phase === "working" || this.view.phase === "waiting") return this.current();
		const view: WindowClaudeView = { phase: "working", lines: [] };
		this.view = view;
		const errors: string[] = [];
		const signIn = new ClaudeLoginWithoutTerminal({
			onPage: (url) => {
				if (view.phase !== "working") return;
				view.phase = "waiting";
				view.url = url;
			},
			onCodeRefused: () => {
				view.codeProblem = CLAUDE_CODE_NOT_WHOLE;
			},
			...(this.signInTimeoutMs !== undefined ? { timeoutMs: this.signInTimeoutMs } : {}),
		});
		this.signIn = signIn;
		const end = (failure?: string) => {
			delete view.url;
			delete view.codeProblem;
			if (failure === undefined) {
				view.phase = "done";
			} else if (signIn.cancelled) {
				view.phase = "cancelled";
				view.message = CLAUDE_SIGN_IN_STOPPED;
			} else {
				view.phase = "failed";
				view.message = signIn.timedOut ? CLAUDE_SIGN_IN_TIMED_OUT : claudeFailureWords(failure);
				if (signIn.claudeSaid && !signIn.timedOut) view.claudeSaid = signIn.claudeSaid;
			}
			if (this.signIn === signIn) this.signIn = undefined;
		};
		void this.login({
			interactive: false,
			runLogin: signIn.run,
			env: this.setup.env ?? process.env,
			agentDir: this.agentDir,
			authStorage: this.setup.authStorage,
			settings: this.setup.settingsManager,
			modelRegistry: this.setup.modelRegistry,
			log: (line) => view.lines.push(line),
			error: (line) => errors.push(line),
		})
			.then(
				(code) => {
					this.setup.modelRegistry.refresh();
					end(code === 0 ? undefined : errors.join("\n"));
				},
				(error: unknown) => end(error instanceof Error ? error.message : String(error)),
			)
			.catch(() => {});
		return this.current();
	}

	/** The code Claude's page shows, sent to Claude; never kept, logged or said back. */
	sendCode(code: string): WindowClaudeView {
		if (this.view.phase !== "waiting" || !this.signIn) {
			throw new Error("There's no Claude sign-in waiting for a code. Choose Claude to start one.");
		}
		delete this.view.codeProblem;
		this.signIn.sendCode(code);
		return this.current();
	}

	/** Stops the sign-in the person started; the view says so once Claude has stopped. */
	cancel(): WindowClaudeView {
		this.signIn?.cancel();
		return this.current();
	}

	/** The window is closing: a sign-in still waiting stops with it. */
	dispose(): void {
		this.signIn?.cancel();
	}
}

/** Said when the person stopped the Claude sign-in. */
export const CLAUDE_SIGN_IN_STOPPED = "Stopped. Choose Claude again whenever you're ready.";

/** Said when Claude's sign-in page waited longer than the window waits. */
export const CLAUDE_SIGN_IN_TIMED_OUT =
	"The Claude sign-in waited too long. Try again, and finish signing in on the page that opens.";

/**
 * What went wrong and the one thing to do next, in the window's words: `relay login claude`'s own sentences, less every
 * command to type, since the window does that part itself. The detail lines a bug report wants are left out.
 */
export function claudeFailureWords(message: string): string {
	const text = message.trim().split("\n")[0]?.trim() || "Claude did not connect.";
	if (/isn't signed in|not signed in/iu.test(text)) {
		return "Claude isn't signed in yet. Try again, and finish signing in on the page that opens.";
	}
	if (/sign-in didn't finish/iu.test(text)) {
		return "The Claude sign-in didn't finish. Try again, and finish signing in on the page that opens.";
	}
	if (text.startsWith("Signed in, but Claude did not answer the check")) {
		return `${text.replace(/[.\s]*$/u, ".")} Try again in a minute.`;
	}
	const words = text
		.replace(/\s*\(exit code [^)]*\)/u, "")
		.replace(
			"To use an Anthropic API key instead, choose Anthropic in /login.",
			"To use an Anthropic key instead, choose A key.",
		)
		.replace(`Fix that, then run ${CLAUDE_PLAN_LOGIN_COMMAND} again.`, "Fix that, then try again.");
	if (words.includes(CLAUDE_PLAN_LOGIN_COMMAND) || words.includes("/login")) {
		return "Claude didn't connect. Try again, or pick another way.";
	}
	return words;
}
