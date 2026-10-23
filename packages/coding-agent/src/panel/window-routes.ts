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
 * - `POST /api/window/claude`, `GET /api/window/claude`: Claude Pro/Max through `relay login claude`'s own steps, with
 *   the Claude login already on this computer. Claude's browser sign-in needs a terminal, so the window says so.
 */

import { hostname } from "node:os";
import { basename } from "node:path";
import { resolveRepoIdentity } from "@relay/supervisor";
import { runClaudePlanLoginCommand } from "../cli/claude-plan-login.js";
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
			const source = body.from === "about-you" ? ABOUT_YOU_SOURCES.changed : ABOUT_YOU_SOURCES.firstRun;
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
	if (section === "claude" && rest.length === 1) {
		if (method === "GET") return window.claude.current();
		if (method === "POST") {
			const view = refused(() => window.claude.start());
			await services.audit.append("provider.sign-in", "claude-plan");
			return view;
		}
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
 * Claude Pro/Max from the window: `relay login claude`'s own steps (`cli/claude-plan-login.ts`) without the browser
 * sign-in, which opens from a terminal only. With Claude already signed in on this computer with a Claude account, that
 * is the whole sign-in: Claude is set up if it is missing, the login is checked without a prompt, and its models are
 * taken on as the terminal takes them. Signed out, it says so, and how to sign in once.
 */
export class ClaudeConnect {
	private view: WindowClaudeView = { phase: "idle", lines: [] };

	constructor(
		private readonly setup: SetupServices,
		private readonly agentDir: string,
		private readonly login: ClaudeLogin = runClaudePlanLoginCommand,
	) {}

	current(): WindowClaudeView {
		return { ...this.view, lines: [...this.view.lines] };
	}

	start(): WindowClaudeView {
		if (this.view.phase === "working") return this.current();
		const view: WindowClaudeView = { phase: "working", lines: [] };
		this.view = view;
		const errors: string[] = [];
		void this.login({
			interactive: false,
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
					if (code === 0) {
						view.phase = "done";
						return;
					}
					view.phase = "failed";
					view.message = claudeFailureWords(errors.join(" "));
				},
				(error: unknown) => {
					view.phase = "failed";
					view.message = claudeFailureWords(error instanceof Error ? error.message : String(error));
				},
			)
			.catch(() => {});
		return this.current();
	}
}

/** Claude's own sentence, with the one way on that works from here when it is the terminal's browser sign-in. */
export function claudeFailureWords(message: string): string {
	const text = message.trim() || "Claude did not connect.";
	if (/isn't signed in|not signed in/iu.test(text)) {
		return `Claude isn't signed in on this computer yet. Signing in to Claude opens from a terminal for now: in a new terminal window, type ${CLAUDE_PLAN_LOGIN_COMMAND}, then choose Claude here again. Or pick another way.`;
	}
	return text;
}
