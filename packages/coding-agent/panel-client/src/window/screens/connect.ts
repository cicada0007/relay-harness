/**
 * 3 · Connect your AI (D-82): Claude, ChatGPT, GitHub Copilot, a key, or "I don't have one", in the order the terminal's
 * first run offers them. Each goes through the sign-in the panel already has: Claude Pro/Max through `relay login
 * claude`'s own steps (`/api/window/claude`), ChatGPT and Copilot through the provider sign-ins (`/api/providers/…`), a
 * key through the masked key field. A sign-in is tested with one short request, as everywhere in Relay. With an AI
 * already set up on this computer, the step is passed over.
 */

import type { PanelSetup, ProviderSignInView, WindowClaudeView, WindowState } from "../../../../src/panel/api-types.js";
import { api } from "../../api.js";
import { h, onEnter, replace } from "../../dom.js";
import { go, type Screen } from "../screen.js";
import { frame, step } from "../shell.js";
import {
	actions,
	button,
	caption,
	column,
	done,
	eyebrow,
	heading,
	lead,
	list,
	openTab,
	outLink,
	problem,
	readState,
	row,
	tick,
} from "../ui.js";

const POLL_MS = 1000;

/** The rows, in the terminal's order: the Claude plan first while its route is on, then the subscriptions. */
const SUBSCRIPTIONS = [
	{ id: "claude-plan", name: "Claude", detail: "your Claude Pro or Max plan" },
	{ id: "openai-codex", name: "ChatGPT", detail: "your ChatGPT Plus or Pro plan" },
	{ id: "github-copilot", name: "GitHub Copilot", detail: "your Copilot plan" },
] as const;

/** Sets the default model to the one Relay recommends when none is set yet, so the next steps have one to use. */
export async function chooseModelIfNone(): Promise<string | undefined> {
	const setup = await api.get<PanelSetup>("setup");
	if (setup.defaultModel) return setup.defaultModel;
	const first = setup.recommendedModels[0];
	if (!first) return undefined;
	const chosen = await api.post<PanelSetup>("setup/model", { model: `${first.provider}/${first.id}` });
	return chosen.defaultModel;
}

function signedInLine(state: WindowState): HTMLElement | null {
	return state.relay.signedIn ? done(tick(), ` You're in${state.relay.name ? `, ${state.relay.name}` : ""}.`) : null;
}

export function connectScreen(): Screen {
	let timer: number | undefined;
	const status = h("div", { class: "rw-col", "aria-live": "polite" });
	const stop = () => {
		if (timer !== undefined) window.clearInterval(timer);
		timer = undefined;
	};

	const connected = (name: string) => {
		stop();
		replace(status, done(tick(), ` ${name} connected. Choosing the model Relay uses…`));
		void chooseModelIfNone()
			.catch(() => undefined)
			.then(() => go("about"));
	};

	/**
	 * Claude Pro/Max (D-85): signed in on this computer already, it connects; signed out, Claude opens its sign-in page
	 * in the browser and this waits, then goes on by itself. The page's address and a field for the code it shows are
	 * there for when the browser did not open.
	 */
	const claude = () => {
		let showCode = false;
		let stopping = false;
		let last: WindowClaudeView | undefined;
		const field = h("input", {
			type: "text",
			class: "rw-field rw-field-line",
			id: "rw-claude-code",
			placeholder: "Paste the code here",
			autocomplete: "off",
			spellcheck: "false",
		}) as HTMLInputElement;
		const note = h("div", { class: "rw-col", "aria-live": "polite" });
		const send = () => {
			const code = field.value.trim();
			if (!code) {
				replace(note, problem("Paste the code from Claude's page first."));
				return;
			}
			// The code leaves the field as it is sent, whatever the answer.
			field.value = "";
			replace(note, caption("Sending the code to Claude…"));
			void api
				.post<WindowClaudeView>("window/claude/code", { code })
				.then(draw)
				.catch((error: Error) => replace(note, problem(error.message)));
		};
		onEnter(field, send);
		const cancel = () => {
			stopping = true;
			replace(status, caption("Stopping…"));
			void api
				.delete<WindowClaudeView>("window/claude")
				.then(draw)
				.catch((error: Error) => {
					stopping = false;
					replace(status, problem(error.message));
				});
		};
		const waiting = (view: WindowClaudeView) => {
			const key = `waiting|${view.url ?? ""}|${view.codeProblem ?? ""}|${showCode}`;
			if (status.dataset.view === key) return;
			status.dataset.view = key;
			if (view.codeProblem) replace(note);
			const again = view.url ? outLink(view.url, "Didn't open? Open Claude's sign-in page") : null;
			again?.addEventListener("click", () => {
				showCode = true;
				if (last) draw(last);
			});
			replace(
				status,
				h("p", { class: "rw-question" }, "Sign in with your Claude account"),
				caption("Claude's sign-in page opened in your browser. Sign in there, and this window goes on by itself."),
				actions(again, button("Cancel", cancel)),
				showCode
					? h(
							"div",
							{ class: "rw-col" },
							h("label", { class: "rw-label", for: "rw-claude-code" }, "The code Claude shows when you're done"),
							field,
							actions(button("Continue", send, "primary")),
						)
					: null,
				view.codeProblem ? problem(view.codeProblem) : null,
				note,
			);
			if (showCode) field.focus();
			// The list can push this below the fold: the person should see that the window is waiting for them.
			else status.scrollIntoView({ block: "nearest" });
		};
		let over = false;
		const draw = (view: WindowClaudeView) => {
			// An answer that comes after the end (a poll in flight) changes nothing.
			if (over) return;
			last = view;
			if (view.phase === "done") {
				over = true;
				connected("Claude");
				return;
			}
			if (view.phase === "failed" || view.phase === "cancelled") {
				over = true;
				stop();
				status.dataset.view = "";
				replace(
					status,
					view.phase === "failed"
						? [
								problem(view.message ?? "Claude didn't connect. Try again, or pick another way."),
								view.claudeSaid ? caption(`Claude said: ${view.claudeSaid}`) : null,
								actions(
									button("Try again", claude, "primary"),
									button("Use a key instead", () => go("key")),
								),
							]
						: caption(view.message ?? "Stopped. Choose Claude again whenever you're ready."),
				);
				return;
			}
			if (stopping) return;
			if (view.phase === "waiting") {
				waiting(view);
				return;
			}
			status.dataset.view = "";
			replace(status, caption(view.lines.at(-1) ?? "Connecting Claude…"));
		};
		status.dataset.view = "";
		replace(status, caption("Connecting Claude…"));
		void api
			.post<WindowClaudeView>("window/claude")
			.then((view) => {
				draw(view);
				stop();
				timer = window.setInterval(() => {
					void api
						.get<WindowClaudeView>("window/claude")
						.then(draw)
						.catch(() => {});
				}, POLL_MS);
			})
			.catch((error: Error) => replace(status, problem(error.message)));
	};

	const provider = (id: string, name: string) => {
		const tab = openTab();
		let sentTab = false;
		replace(status, caption(`Opening ${name}'s sign-in…`));
		const draw = (view: ProviderSignInView) => {
			if (view.url && !sentTab) {
				sentTab = true;
				if (!tab.blocked) tab.go(view.url);
			}
			if (view.phase === "done") {
				if (view.check && view.check.outcome !== "ok") {
					stop();
					replace(
						status,
						problem(`${name} is connected, but its test didn't answer: ${view.check.summary}`),
						actions(button("Go on anyway", () => connected(name), "primary")),
					);
					return;
				}
				connected(name);
				return;
			}
			if (view.phase === "failed") {
				stop();
				tab.close();
				replace(
					status,
					problem(view.message ?? `The ${name} sign-in didn't finish.`),
					actions(
						button("Try again", () => provider(id, name), "primary"),
						button("Use a key instead", () => go("key")),
					),
				);
				return;
			}
			if (view.phase === "testing") {
				replace(status, caption(view.progress ?? `Testing ${name}…`));
				return;
			}
			const code = h("input", {
				type: "text",
				class: "rw-field rw-field-line",
				id: "rw-code",
				placeholder: view.prompt?.placeholder ?? "Paste the code here",
				autocomplete: "off",
			}) as HTMLInputElement;
			const send = () => {
				void api
					.post<ProviderSignInView>(`sign-ins/${encodeURIComponent(view.id)}/answer`, { value: code.value })
					.then(draw)
					.catch((error: Error) => replace(status, problem(error.message)));
			};
			onEnter(code, send);
			if (status.dataset.view === `${view.phase}|${view.url ?? ""}|${view.prompt?.message ?? ""}`) return;
			status.dataset.view = `${view.phase}|${view.url ?? ""}|${view.prompt?.message ?? ""}`;
			replace(
				status,
				view.instructions ? h("p", { class: "rw-body" }, view.instructions) : null,
				view.url
					? caption(
							"Finish signing in in the browser tab that opened; this window notices by itself. ",
							outLink(view.url, "Open it again"),
						)
					: caption(view.progress ?? "Starting the sign-in…"),
				view.phase === "prompt" || (view.acceptsCode && view.phase === "open")
					? h(
							"div",
							{ class: "rw-col" },
							h(
								"label",
								{ class: "rw-label", for: "rw-code" },
								view.prompt?.message ?? "Or paste the code here",
							),
							code,
							actions(button("Continue", send, "primary")),
						)
					: null,
			);
		};
		void api
			.post<ProviderSignInView>(`providers/${encodeURIComponent(id)}/sign-in`)
			.then((view) => {
				draw(view);
				stop();
				timer = window.setInterval(() => {
					void api
						.get<ProviderSignInView>(`sign-ins/${encodeURIComponent(view.id)}`)
						.then(draw)
						.catch(() => {});
				}, POLL_MS);
			})
			.catch((error: Error) => {
				tab.close();
				replace(status, problem(error.message));
			});
	};

	return {
		title: "Connect your AI",
		back: "sign-in",
		async render() {
			const state = await readState();
			const rows = [
				...SUBSCRIPTIONS.filter((each) => each.id !== "claude-plan" || state.claudePlan).map((each) =>
					row({
						name: each.name,
						detail: each.detail,
						go: "Connect →",
						compact: true,
						onClick: () => (each.id === "claude-plan" ? claude() : provider(each.id, each.name)),
					}),
				),
				row({
					name: "A key",
					detail: "from Anthropic, OpenAI, Google and others",
					go: "Add →",
					compact: true,
					onClick: () => go("key"),
				}),
				row({
					name: "I don't have one",
					detail: "see the easiest way to get one",
					go: "Show me →",
					compact: true,
					onClick: () => go("no-ai"),
				}),
			];
			rows[0]?.setAttribute("data-autofocus", "");
			return frame({
				right: step("Step 2 of 4"),
				tight: true,
				body: [
					column([
						signedInLine(state),
						eyebrow("Your AI"),
						heading("Now pick the AI that does the thinking."),
						lead("Relay uses it to plan, write and check your work."),
						state.ai.connected
							? h(
									"div",
									{ class: "rw-col" },
									done(tick(), ` ${state.ai.names.join(", ") || "An AI"} is already set up on this computer.`),
									actions(button("Use it", () => connected(state.ai.names[0] ?? "Your AI"), "primary")),
								)
							: null,
						h("div", { class: "rw-gap" }, list("Which AI", rows)),
						status,
						caption("If one is already set up on this computer, Relay uses it and skips this step."),
					]),
				],
				hint: "↑ ↓ to choose · Enter to connect · Esc to go back",
			});
		},
		dispose: stop,
	};
}

/** 3a · A key: the platform, then the key in a masked field; saved where `/login` saves keys, then tested. */
export function keyScreen(): Screen {
	let timer: number | undefined;
	const stop = () => {
		if (timer !== undefined) window.clearInterval(timer);
		timer = undefined;
	};
	return {
		title: "Add a key",
		back: "connect",
		async render() {
			const setup = await api.get<PanelSetup>("setup");
			const status = h("div", { class: "rw-col", "aria-live": "polite" });
			const field = h("input", {
				type: "password",
				class: "rw-field rw-field-line",
				id: "rw-key",
				autocomplete: "off",
				spellcheck: "false",
				placeholder: "Paste the key",
			}) as HTMLInputElement;
			let chosen = setup.apiKeyProviders[0]?.id ?? "";
			const choices = setup.apiKeyProviders.map((each, index) =>
				h(
					"button",
					{
						type: "button",
						class: `rw-btn ${index === 0 ? "rw-btn-primary" : "rw-btn-ghost"}`,
						"data-choice": "",
						"aria-pressed": index === 0 ? "true" : "false",
						onclick: (event: Event) => {
							chosen = each.id;
							for (const other of choices) {
								const on = other === event.currentTarget;
								other.className = `rw-btn ${on ? "rw-btn-primary" : "rw-btn-ghost"}`;
								other.setAttribute("aria-pressed", on ? "true" : "false");
							}
							field.focus();
						},
					},
					each.name,
				),
			);
			const save = () => {
				const key = field.value;
				// The key leaves the field as it is sent, whatever the answer.
				field.value = "";
				void api
					.post<ProviderSignInView>(`providers/${encodeURIComponent(chosen)}/key`, { key })
					.then((view) => {
						const name = setup.apiKeyProviders.find((each) => each.id === chosen)?.name ?? chosen;
						replace(status, caption(`Testing the ${name} key…`));
						stop();
						timer = window.setInterval(() => {
							void api.get<ProviderSignInView>(`sign-ins/${encodeURIComponent(view.id)}`).then((next) => {
								if (next.phase === "testing") {
									replace(status, caption(next.progress ?? `Testing the ${name} key…`));
									return;
								}
								stop();
								if (next.phase === "done" && (!next.check || next.check.outcome === "ok")) {
									replace(status, done(tick(), ` The ${name} key works.`));
									void chooseModelIfNone()
										.catch(() => undefined)
										.then(() => go("about"));
									return;
								}
								replace(
									status,
									problem(
										next.check
											? `The key is saved, but its test didn't answer: ${next.check.summary}`
											: (next.message ?? "The key didn't work."),
									),
									actions(
										button("Go on anyway", () => void chooseModelIfNone().then(() => go("about")), "primary"),
									),
								);
							});
						}, POLL_MS);
					})
					.catch((error: Error) => replace(status, problem(error.message)));
			};
			onEnter(field, save);
			choices[0]?.setAttribute("data-autofocus", "");
			return frame({
				right: step("Step 2 of 4"),
				tight: true,
				body: [
					column([
						eyebrow("A key"),
						heading("Add your key."),
						lead(
							"It bills your account with that company. Relay keeps it on this computer and never shows it again.",
						),
						h("div", { class: "rw-actions", role: "group", "aria-label": "Whose key" }, choices),
						h("label", { class: "rw-label", for: "rw-key" }, "The key"),
						field,
						actions(button("Add the key", save, "primary")),
						status,
					]),
				],
				hint: "Enter to add it · Esc to go back",
			});
		},
		dispose: stop,
	};
}

/** 3b · I don't have one: the easiest ways to get an AI Relay works with, and back to the list. */
export function noAiScreen(): Screen {
	return {
		title: "Getting an AI",
		back: "connect",
		render: () =>
			frame({
				right: step("Step 2 of 4"),
				tight: true,
				body: [
					column([
						eyebrow("Your AI"),
						heading("The easiest way to get one."),
						lead("Relay works with an AI plan you may already pay for. If you have none, any of these works:"),
						h(
							"ul",
							{ class: "rw-list rw-plain" },
							h(
								"li",
								{ class: "rw-row rw-row-static" },
								h("span", { class: "rw-row-name" }, "ChatGPT Plus"),
								h("span", { class: "rw-row-detail" }, outLink("https://chatgpt.com", "chatgpt.com")),
							),
							h(
								"li",
								{ class: "rw-row rw-row-static" },
								h("span", { class: "rw-row-name" }, "Claude Pro"),
								h("span", { class: "rw-row-detail" }, outLink("https://claude.ai", "claude.ai")),
							),
							h(
								"li",
								{ class: "rw-row rw-row-static" },
								h("span", { class: "rw-row-name" }, "GitHub Copilot"),
								h(
									"span",
									{ class: "rw-row-detail" },
									outLink("https://github.com/features/copilot", "github.com/features/copilot"),
								),
							),
						),
						caption("Sign up on its site, then come back and pick it here. Relay never bills you for the AI."),
						actions(button("Back to the list", () => go("connect"), "primary", { "data-autofocus": "" })),
					]),
				],
				hint: "Enter to go back to the list · Esc to go back",
			}),
	};
}
