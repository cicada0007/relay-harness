/**
 * The first run's questions in the terminal (D-86): 1 · Welcome, 2 · Sign in, 3 · Connect your AI (with a key, and
 * "I don't have one"), 4 · About you, 5 · Your idea. The window's screens, its words and its order
 * (`core/window/first-run.ts`), through the same routes of the panel's API: Relay's device sign-in, the provider key
 * and its test, the default model, the About you record.
 *
 * Signing in to a model provider is the one step done the terminal's way: the chat's own sign-in (what `/login` does),
 * whose codes and pages are drawn in the terminal and which knows when no browser can open here.
 */

import { ABOUT_YOU_GOALS, GOAL_WORDS } from "../../../../core/self/about-you.js";
import { whatIHeard } from "../../../../core/self/heard.js";
import {
	afterSignIn,
	afterWelcome,
	alreadySetUp,
	beforeAbout,
	chooseModelIfNone,
	codeCaption,
	connectedChoosing,
	FIRST_RUN_STEPS,
	FIRST_RUN_WORDS,
	keyNoAnswer,
	keyWorks,
	OPEN_SIGN_IN_AGAIN,
	signedInAs,
	TERMINAL_WORDS,
	testingKey,
	youreIn,
} from "../../../../core/window/first-run.js";
import type {
	PanelKeyProvider,
	PanelSetup,
	ProviderSignInView,
	RelaySignInView,
	SelfAboutYou,
	WindowState,
} from "../../../../panel/api-types.js";
import { doneLine, Field, Menu, messageOf, problemLines, type WorkContext, type WorkScreen } from "../kit.js";
import { GLYPH, label, look, wrap } from "../look.js";

const POLL_MS = 1000;

/** The window's lists of choices draw the name in a column this wide. */
const NAME_COLUMN = 18;

function readState(context: WorkContext): Promise<WindowState> {
	return context.api.get<WindowState>("window");
}

/** "✓ maya   ✓ ChatGPT connected": what the first run has done so far, over the About you question. */
function soFar(state: WindowState | undefined): string[] {
	if (!state) return [];
	const parts = [
		state.relay.signedIn ? doneLine(state.relay.name ?? "Signed in") : undefined,
		state.ai.connected ? doneLine(`${state.ai.names[0] ?? "Your AI"} connected`) : undefined,
	].filter((part) => part !== undefined);
	return parts.length > 0 ? [parts.join("   "), ""] : [];
}

function heading(text: string): string {
	return look.bold(look.fg(text));
}

// ── 1 · Welcome ──

export function welcomeScreen(context: WorkContext): WorkScreen {
	const words = FIRST_RUN_WORDS.welcome;
	const menu = new Menu(8).set([{ id: "start", name: words.start, detail: words.length }]);
	let state: WindowState | undefined;
	let problem: string | undefined;
	const start = () => {
		void (state ? Promise.resolve(state) : readState(context))
			.then((read) => context.go(afterWelcome(read)))
			.catch((error: unknown) => {
				problem = messageOf(error);
				context.update();
			});
	};
	return {
		header: () => ({ right: FIRST_RUN_STEPS.welcome }),
		open() {
			void readState(context)
				.then((read) => {
					state = read;
					context.update();
				})
				.catch(() => {});
		},
		body(width) {
			const shown = menu.render(width);
			const lines = [
				label(words.eyebrow),
				"",
				look.bold(look.green(words.hello)),
				look.bold(look.fg(words.promise)),
				"",
				...wrap(look.fg(words.lead), width),
				"",
			];
			return {
				lines: [...lines, ...shown.lines, ...(problem ? ["", ...problemLines(problem, width)] : [])],
				focus: lines.length + shown.focus,
			};
		},
		hints: () => [
			{ key: "Enter", does: "start" },
			{ key: "Tab", does: "chat instead" },
		],
		key(key) {
			if (key === "enter") {
				start();
				return true;
			}
			return false;
		},
	};
}

// ── 2 · Sign in to Relay ──

export function signInScreen(context: WorkContext): WorkScreen {
	const words = FIRST_RUN_WORDS.signIn;
	let state: WindowState | undefined;
	let view: RelaySignInView = { phase: "idle" };
	let opened = false;
	let polling = false;
	let problem: string | undefined;
	const menu = new Menu(12);
	const ways = () =>
		words.ways.map((way) => ({ id: `way:${way.name}`, name: way.name, detail: way.detail, go: words.go }));
	const refreshMenu = () => {
		if (state?.relay.signedIn) menu.set([{ id: "continue", name: words.continue }]);
		else if (view.phase === "failed") menu.set([{ id: "again", name: words.tryAgain }, ...ways()]);
		else menu.set(ways());
	};
	const show = (next: RelaySignInView) => {
		view = next;
		const url = next.verificationUriComplete ?? next.verificationUri;
		if (next.phase === "waiting" && url && !opened && !context.ports.noBrowser) {
			opened = true;
			context.ports.openUrl(url);
		}
		if (next.phase === "linked") {
			void readState(context)
				.then((read) => context.go(afterSignIn(read)))
				.catch(() => {});
		}
		refreshMenu();
		context.update();
	};
	const follow = () => {
		if (polling) return;
		polling = true;
		context.every(POLL_MS, () => {
			if (view.phase !== "starting" && view.phase !== "waiting") return;
			void context.api
				.get<RelaySignInView>("relay/sign-in")
				.then(show)
				.catch((error: unknown) => {
					problem = messageOf(error);
					context.update();
				});
		});
	};
	const start = () => {
		problem = undefined;
		opened = false;
		void context.api
			.post<RelaySignInView>("relay/sign-in")
			.then((next) => {
				show(next);
				follow();
			})
			.catch((error: unknown) => {
				problem = messageOf(error);
				context.update();
			});
	};
	return {
		header: () => ({ right: FIRST_RUN_STEPS.signIn }),
		open() {
			refreshMenu();
			void Promise.all([readState(context), context.api.get<RelaySignInView>("relay/sign-in")])
				.then(([read, current]) => {
					state = read;
					// A sign-in started since this was asked is newer than what it says.
					if (view.phase !== "idle") {
						refreshMenu();
						context.update();
						return;
					}
					show(current);
					if (current.phase === "waiting" || current.phase === "starting") follow();
				})
				.catch((error: unknown) => {
					problem = messageOf(error);
					context.update();
				});
		},
		body(width) {
			// The window's lead says the browser opens; where none does, the terminal says where the page is opened.
			const lead = context.ports.noBrowser ? TERMINAL_WORDS.signInLead : words.lead;
			const head = [label(words.eyebrow), heading(words.heading), ...wrap(look.muted(lead), width), ""];
			const shown = menu.render(width);
			return {
				lines: [...head, ...shown.lines, "", ...statusLines(width)],
				focus: head.length + shown.focus,
			};
		},
		hints: () =>
			state?.relay.signedIn
				? [{ key: "Enter", does: "continue" }]
				: [
						{ key: "Enter", does: "sign in" },
						{ key: "↑↓", does: "choose" },
						{ key: "Esc", does: "back" },
					],
		key(key) {
			if (key === "up" || key === "down") return menu.move(key === "up" ? -1 : 1);
			if (key === "enter") {
				const chosen = menu.selected();
				if (!chosen) return true;
				if (chosen.id === "continue" && state) context.go(afterSignIn(state));
				else start();
				return true;
			}
			if (key === "escape" && (view.phase === "waiting" || view.phase === "starting")) {
				// Back from a sign-in on its way stops it, as the terminal's own sign-in does.
				void context.api.delete("relay/sign-in").catch(() => {});
			}
			return false;
		},
		back: () => "welcome",
	};

	function statusLines(width: number): string[] {
		if (problem) return problemLines(problem, width);
		if (state?.relay.signedIn) return [doneLine(signedInAs(state.relay.name))];
		switch (view.phase) {
			case "starting":
				return [`${look.green(context.spinner())} ${look.muted(words.asking)}`];
			case "waiting": {
				const url = view.verificationUriComplete ?? view.verificationUri;
				return [
					...(state?.machine ? [`   ${look.muted(words.signingIn.padEnd(12))}${look.fg(state.machine)}`] : []),
					`   ${look.muted(words.code.padEnd(12))}${look.bold(look.green(view.userCode ?? ""))}`,
					"",
					...wrap(look.muted(codeCaption(view.userCode ?? "")), width),
					...(url
						? context.ports.noBrowser
							? ["", ...wrap(look.fg(TERMINAL_WORDS.noBrowser), width), `   ${look.blue(url)}`]
							: ["", `${look.muted(`${OPEN_SIGN_IN_AGAIN}:`)} ${look.blue(url)}`]
						: []),
				];
			}
			case "linked":
				return [doneLine(youreIn(view.account ?? undefined))];
			case "failed":
				return problemLines(view.message ?? words.didNotFinish, width);
			default:
				return [];
		}
	}
}

// ── 3 · Connect your AI ──

export function connectScreen(context: WorkContext): WorkScreen {
	const words = FIRST_RUN_WORDS.connect;
	let state: WindowState | undefined;
	let said: string[] = [];
	let working = false;
	const menu = new Menu(NAME_COLUMN);
	const refreshMenu = () => {
		const subscriptions = words.subscriptions.filter((each) => each.id !== "claude-plan" || state?.claudePlan);
		menu.set([
			...(state?.ai.connected ? [{ id: "use", name: words.useIt, detail: alreadySetUp(state.ai.names) }] : []),
			...subscriptions.map((each) => ({ id: each.id, name: each.name, detail: each.detail, go: words.connectGo })),
			{ id: "key", name: words.key.name, detail: words.key.detail, go: words.addGo },
			{ id: "none", name: words.none.name, detail: words.none.detail, go: words.showGo },
		]);
	};
	const connected = (name: string) => {
		said = [doneLine(connectedChoosing(name))];
		context.update();
		void chooseModelIfNone(context.api)
			.catch(() => undefined)
			.then(() => context.go("about"));
	};
	const signIn = (id: string, name: string) => {
		working = true;
		said = [];
		context.update();
		void context.ports
			.connect(id)
			.then((result) => {
				working = false;
				if (result.connected) {
					connected(name);
					return;
				}
				said = result.message ? [result.message] : [];
				context.update();
			})
			.catch((error: unknown) => {
				working = false;
				said = [messageOf(error)];
				context.update();
			});
	};
	return {
		header: () => ({ right: FIRST_RUN_STEPS.connect }),
		open() {
			// The rows wait for what this computer has, so the first row is the one selected, as in the window.
			void readState(context)
				.then((read) => {
					state = read;
					refreshMenu();
					context.update();
				})
				.catch((error: unknown) => {
					said = [messageOf(error)];
					context.update();
				});
		},
		body(width) {
			const head = [
				...(state?.relay.signedIn ? [doneLine(youreIn(state.relay.name)), ""] : []),
				label(words.eyebrow),
				heading(words.heading),
				...wrap(look.muted(words.lead), width),
				"",
			];
			const shown = menu.render(width);
			const status = said.flatMap((line, index) =>
				index === 0 && !line.includes(GLYPH.done) ? problemLines(line, width) : [line],
			);
			return {
				lines: [
					...head,
					...shown.lines,
					"",
					...status,
					...(status.length > 0 ? [""] : []),
					...wrap(look.muted(words.skips), width),
				],
				focus: head.length + shown.focus,
			};
		},
		hints: () => [
			{ key: "Enter", does: "connect" },
			{ key: "↑↓", does: "choose" },
			{ key: "Esc", does: "back" },
		],
		key(key) {
			if (key === "up" || key === "down") return menu.move(key === "up" ? -1 : 1);
			if (key !== "enter" || working) return key === "enter";
			const chosen = menu.selected();
			if (!chosen) return true;
			if (chosen.id === "use") connected(state?.ai.names[0] ?? "Your AI");
			else if (chosen.id === "key") context.go("key");
			else if (chosen.id === "none") context.go("no-ai");
			else signIn(chosen.id, chosen.name);
			return true;
		},
		back: () => "sign-in",
	};
}

/** 3a · A key: whose it is, then the key in a masked field; saved where `/login` saves keys, then tested. */
export function keyScreen(context: WorkContext): WorkScreen {
	const words = FIRST_RUN_WORDS.key;
	const field = new Field(words.placeholder, { label: words.label, masked: true });
	const menu = new Menu(NAME_COLUMN);
	let providers: PanelKeyProvider[] = [];
	let chosen = "";
	let said: string[] = [];
	let failed = false;
	let testing: string | undefined;
	const nameOf = (id: string) => providers.find((each) => each.id === id)?.name ?? id;
	const refreshMenu = () => {
		menu.set([
			...providers.map((each) => ({
				id: `provider:${each.id}`,
				name: each.name,
				go: each.id === chosen ? GLYPH.done : "",
			})),
			field,
			{ id: "add", name: words.add },
			...(failed ? [{ id: "anyway", name: words.goOn }] : []),
		]);
	};
	const goOn = () => {
		void chooseModelIfNone(context.api)
			.catch(() => undefined)
			.then(() => context.go("about"));
	};
	const save = () => {
		const key = field.value;
		// The key leaves the field as it is sent, whatever the answer.
		field.value = "";
		if (!key.trim()) return;
		failed = false;
		said = [];
		const name = nameOf(chosen);
		void context.api
			.post<ProviderSignInView>(`providers/${encodeURIComponent(chosen)}/key`, { key })
			.then((view) => {
				testing = testingKey(name);
				context.update();
				let done = false;
				context.every(POLL_MS, () => {
					if (done) return;
					void context.api
						.get<ProviderSignInView>(`sign-ins/${encodeURIComponent(view.id)}`)
						.then((next) => {
							if (next.phase === "testing") {
								testing = next.progress ?? testingKey(name);
								context.update();
								return;
							}
							done = true;
							testing = undefined;
							if (next.phase === "done" && (!next.check || next.check.outcome === "ok")) {
								said = [doneLine(keyWorks(name))];
								context.update();
								goOn();
								return;
							}
							failed = true;
							said = [next.check ? keyNoAnswer(next.check.summary) : (next.message ?? "The key didn't work.")];
							refreshMenu();
							menu.select("anyway");
							context.update();
						})
						.catch(() => {});
				});
			})
			.catch((error: unknown) => {
				said = [messageOf(error)];
				context.update();
			});
	};
	return {
		header: () => ({ right: FIRST_RUN_STEPS.connect }),
		open() {
			refreshMenu();
			void context.api
				.get<PanelSetup>("setup")
				.then((setup) => {
					providers = setup.apiKeyProviders;
					chosen = providers[0]?.id ?? "";
					refreshMenu();
					context.update();
				})
				.catch((error: unknown) => {
					said = [messageOf(error)];
					context.update();
				});
		},
		body(width) {
			const head = [label(words.eyebrow), heading(words.heading), ...wrap(look.muted(words.lead), width), ""];
			const shown = menu.render(width);
			const status = testing
				? [`${look.green(context.spinner())} ${look.muted(testing)}`]
				: said.flatMap((line) => (line.includes(GLYPH.done) ? [line] : problemLines(line, width)));
			return { lines: [...head, ...shown.lines, "", ...status], focus: head.length + shown.focus };
		},
		hints: () =>
			menu.field()
				? [
						{ key: "Enter", does: "add it" },
						{ key: "↑↓", does: "whose key" },
						{ key: "Esc", does: "back" },
					]
				: [
						{ key: "Enter", does: "choose" },
						{ key: "↑↓", does: "move" },
						{ key: "Esc", does: "back" },
					],
		field: () => menu.field(),
		busy: () => testing !== undefined,
		key(key) {
			if (key === "up" || key === "down") return menu.move(key === "up" ? -1 : 1);
			if (key !== "enter") return false;
			if (menu.field()) {
				save();
				return true;
			}
			const selected = menu.selected();
			if (!selected) return true;
			if (selected.id === "add") save();
			else if (selected.id === "anyway") goOn();
			else {
				chosen = selected.id.slice("provider:".length);
				refreshMenu();
				menu.select(field);
			}
			return true;
		},
		back: () => "connect",
	};
}

/** 3b · I don't have one: the easiest ways to get an AI Relay works with, and back to the list. */
export function noAiScreen(context: WorkContext): WorkScreen {
	const words = FIRST_RUN_WORDS.noAi;
	const menu = new Menu(NAME_COLUMN).set([
		{ id: "back", name: words.back },
		...words.plans.map((plan) => ({ id: plan.url, name: plan.name, detail: plan.site })),
	]);
	return {
		header: () => ({ right: FIRST_RUN_STEPS.connect }),
		body(width) {
			const head = [
				label(FIRST_RUN_WORDS.connect.eyebrow),
				heading(words.heading),
				...wrap(look.muted(words.lead), width),
				"",
			];
			const shown = menu.render(width);
			return {
				lines: [...head, ...shown.lines, "", ...wrap(look.muted(words.after), width)],
				focus: head.length + shown.focus,
			};
		},
		hints: () => [
			{ key: "Enter", does: menu.selected()?.id === "back" ? "back to the list" : "open its site" },
			{ key: "↑↓", does: "move" },
			{ key: "Esc", does: "back" },
		],
		key(key) {
			if (key === "up" || key === "down") return menu.move(key === "up" ? -1 : 1);
			if (key !== "enter") return false;
			const chosen = menu.selected();
			if (chosen?.id === "back") context.go("connect");
			else if (chosen && !context.ports.noBrowser) context.ports.openUrl(chosen.id);
			return true;
		},
		back: () => "connect",
	};
}

// ── 4 · About you ──

export function aboutScreen(context: WorkContext): WorkScreen {
	const words = FIRST_RUN_WORDS.about;
	let state: WindowState | undefined;
	let problem: string | undefined;
	const menu = new Menu(26);
	const refreshMenu = () => {
		const current = state?.aboutYou.goal?.value;
		menu.set(
			ABOUT_YOU_GOALS.map((goal) => ({
				id: goal,
				name: GOAL_WORDS[goal].name,
				detail: GOAL_WORDS[goal].detail,
				go: current === goal ? words.yours : "→",
			})),
		);
		if (current) menu.select(current);
	};
	return {
		header: () => ({ right: FIRST_RUN_STEPS.about }),
		open() {
			refreshMenu();
			void readState(context)
				.then((read) => {
					state = read;
					refreshMenu();
					context.update();
				})
				.catch(() => {});
		},
		body(width) {
			const head = [
				...soFar(state),
				label(words.eyebrow),
				heading(words.heading),
				...wrap(look.muted(words.lead), width),
				"",
			];
			const shown = menu.render(width);
			return {
				lines: [...head, ...shown.lines, ...(problem ? ["", ...problemLines(problem, width)] : [])],
				focus: head.length + shown.focus,
			};
		},
		hints: () => [
			{ key: "Enter", does: "continue" },
			{ key: "↑↓", does: "choose" },
			{ key: "Esc", does: "back" },
		],
		key(key) {
			if (key === "up" || key === "down") return menu.move(key === "up" ? -1 : 1);
			if (key !== "enter") return false;
			const chosen = menu.selected();
			if (!chosen) return true;
			void context.api
				.put<SelfAboutYou>("window/about-you", { goal: chosen.id, from: "terminal" })
				.then(() => context.go("idea"))
				.catch((error: unknown) => {
					problem = messageOf(error);
					context.update();
				});
			return true;
		},
		back: () => (state ? beforeAbout(state) : "connect"),
	};
}

// ── 5 · Your idea ──

export function ideaScreen(context: WorkContext, params: Record<string, string>): WorkScreen {
	const words = FIRST_RUN_WORDS.idea;
	// From the plan, a changed idea goes straight back to be planned again.
	const replanning = params.from === "plan";
	const idea = new Field(words.placeholder);
	let where: { kind: "github" | "folder"; field: Field } | undefined;
	let state: WindowState | undefined;
	let problem: string | undefined;
	const menu = new Menu(NAME_COLUMN);
	const refreshMenu = () => {
		menu.set([
			idea,
			{ id: "fresh", name: words.fresh },
			{ id: "github", name: words.github },
			{ id: "folder", name: words.folder },
			...(where ? [where.field] : []),
		]);
	};
	refreshMenu();
	const send = (change: Record<string, unknown>) => {
		problem = undefined;
		void context.api
			.put<SelfAboutYou>("window/about-you", { idea: idea.value, ...change, from: "terminal" })
			.then(() => context.go(replanning ? "plan" : "setup"))
			.catch((error: unknown) => {
				problem = messageOf(error);
				context.update();
			});
	};
	const ask = (kind: "github" | "folder") => {
		const have = state?.aboutYou.have;
		const field = new Field(kind === "github" ? words.githubPlaceholder : words.folderPlaceholder, {
			label: kind === "github" ? words.githubLabel : words.folderLabel,
			value:
				kind === "github"
					? (have?.github ?? "")
					: (have?.folder ?? state?.here.repository?.path ?? state?.here.path ?? ""),
		});
		where = { kind, field };
		refreshMenu();
		menu.select(field);
	};
	return {
		header: () => ({ right: FIRST_RUN_STEPS.idea }),
		open() {
			void readState(context)
				.then((read) => {
					state = read;
					if (read.aboutYou.idea?.words && idea.value === "") idea.value = read.aboutYou.idea.words;
					context.update();
				})
				.catch(() => {});
		},
		body(width) {
			const head = [label(words.eyebrow), heading(words.heading), look.muted(words.lead), ""];
			const shown = menu.render(width);
			// The idea's box is the menu's first item; what was heard goes under it, before the question.
			const boxEnd = idea.render(width, false).length;
			const heard = whatIHeard(idea.value);
			const heardLines =
				heard.length > 0
					? [label(words.heard), ...heard.map((part) => `${look.green(GLYPH.done)}  ${look.fg(part)}`)]
					: [];
			const between = [...heardLines, "", look.fg(words.question)];
			const lines = [
				...head,
				...shown.lines.slice(0, boxEnd),
				...between,
				...shown.lines.slice(boxEnd),
				...(problem ? ["", ...problemLines(problem, width)] : []),
			];
			const focus = head.length + shown.focus + (shown.focus >= boxEnd ? between.length : 0);
			return { lines, focus };
		},
		hints: () =>
			menu.field() === idea
				? [
						{ key: "Enter", does: "go on" },
						{ key: "↓", does: "the question" },
						{ key: "Esc", does: "back" },
					]
				: [
						{ key: "Enter", does: "continue" },
						{ key: "↑↓", does: "choose" },
						{ key: "Esc", does: "back" },
					],
		field: () => menu.field(),
		key(key) {
			if (key === "up" || key === "down") return menu.move(key === "up" ? -1 : 1);
			if (key !== "enter") return false;
			const field = menu.field();
			if (field === idea) {
				// Enter in the idea's box goes on to the question under it, as in the window.
				menu.select("fresh");
				return true;
			}
			if (field && where) {
				send({ have: where.kind, [where.kind]: field.value });
				return true;
			}
			const chosen = menu.selected();
			if (chosen?.id === "fresh") send({ have: "fresh" });
			else if (chosen?.id === "github" || chosen?.id === "folder") ask(chosen.id);
			return true;
		},
		back: () => (replanning ? "plan" : "about"),
	};
}
