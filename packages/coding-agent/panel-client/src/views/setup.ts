/** Get started: the six steps a new machine goes through, each ticked from what is actually on disk. */

import type {
	OnboardingStep,
	PanelProvider,
	PanelQueue,
	PanelRunStart,
	PanelSetup,
	ProviderSignInView,
	RelaySignInView,
	RepoCloneView,
	RepoJobView,
} from "../../../src/panel/api-types.js";
import { addWork, api, type CliJob, queuePath } from "../api.js";
import { type Child, h, onEnter, replace, toast } from "../dom.js";
import { plural } from "../format.js";
import { ATTACHED_RUN_NOTE, runButton, runStarted } from "../ui.js";
import { type ContractCard, contractCard } from "./contract.js";
import { firstTasks } from "./first-tasks.js";
import { type SetupScreen, setupScreen } from "./setup-screen.js";
import type { View, ViewContext } from "./types.js";

/** What a flow saved: a subscription sign-in, or a key from the API-key row. */
type Credential = "sign-in" | "key";

export function setupView(context: ViewContext): View {
	const root = h("div", { class: "content" });
	let open: OnboardingStep["id"] | "none" | undefined;
	let setup: PanelSetup | undefined;
	let queues: PanelQueue[] = [];
	const polls = new Set<number>();
	let screen: SetupScreen | undefined;
	// Flows in progress keep their own element, so a refresh does not reset what the person is doing.
	const flows = new Map<string, HTMLElement>();
	// F4 (REPO-11): the first tasks for the repository the task step is on, kept across refreshes like a flow.
	// Its contract is not shown here: once a task is added the page moves on to the run step, which shows it (REPO-12).
	const suggestions = firstTasks({
		ownTask: "Or write your own task below.",
		onAdded: () => void refresh(),
		contract: false,
	});
	// The repository the task step was last pointed at, so a refresh does not put its picker back on the first one.
	let taskQueue: string | undefined;
	// The repository the run step was last pointed at, for the same reason.
	let runQueue: string | undefined;
	// REPO-12: each queue's first-task contract, read again only when the queue changes, so a refresh does not flicker.
	const contracts = new Map<string, { stamp: string; card: ContractCard; shown?: boolean }>();

	const poll = <T>(path: string, done: (value: T) => boolean, update: (value: T) => void): void => {
		const timer = window.setInterval(() => {
			api.get<T>(path)
				.then((value) => {
					update(value);
					if (done(value)) {
						window.clearInterval(timer);
						polls.delete(timer);
						void refresh();
					}
				})
				.catch((error: Error) => {
					window.clearInterval(timer);
					polls.delete(timer);
					toast(error.message, "error");
				});
		}, 1000);
		polls.add(timer);
	};

	async function refresh(): Promise<void> {
		[setup, queues] = await Promise.all([api.get<PanelSetup>("setup"), api.get<PanelQueue[]>("queues")]);
		context.setSetupState(setup);
		render();
	}

	function render(): void {
		if (!setup) return;
		const required = setup.steps.filter((step) => !step.optional);
		const doneCount = setup.steps.filter((step) => step.done).length;
		const current =
			setup.steps.find((step) => !step.done && !step.optional) ?? setup.steps.find((step) => !step.done);
		// A saved sign-in ticks its step at once, but its test may still be running or may have failed: the step stays
		// open until that is settled, so the page never folds away the answer it is waiting on.
		const signingIn = [...flows.keys()].some((key) => key.startsWith("provider:"));
		const expanded = open ?? (signingIn ? "connect" : current?.id);
		replace(
			root,
			h(
				"div",
				{ class: "page-head" },
				h(
					"div",
					{},
					h("p", { class: "eyebrow" }, "Get started"),
					h("h1", {}, setup.complete ? "Relay is set up on this machine" : "Set up Relay on this machine"),
					// PLAN F1's welcome line: the version, and that Relay bills nothing for an AI of the person's own.
					h("p", { class: "lede" }, `${setup.welcome.title}. ${setup.welcome.note}`),
					h(
						"p",
						{ class: "lede" },
						setup.complete
							? "Everything below is done. Come back here to connect another model or add a repository."
							: "A few steps, each checked from what is actually on this machine. Relay keeps your code here; only the checks you choose run in a sandbox.",
					),
				),
				setup.complete ? h("a", { class: "button primary", href: "#/" }, "Open the overview") : null,
			),
			h(
				"div",
				{ class: "stack" },
				h(
					"div",
					{ class: "row", style: "justify-content: space-between" },
					h("span", { class: "eyebrow" }, `${doneCount} of ${setup.steps.length} done`),
					h("span", { class: "faint mono" }, required.every((step) => step.done) ? "ready to run" : ""),
				),
				h(
					"div",
					{
						class: "progress",
						role: "progressbar",
						"aria-valuenow": doneCount,
						"aria-valuemax": setup.steps.length,
					},
					h("span", { style: `width: ${(doneCount / setup.steps.length) * 100}%` }),
				),
			),
			h(
				"ol",
				{ class: "steps card" },
				setup.steps.map((step, index) =>
					stepItem(step, index + 1, step.id === current?.id, step.id === expanded, () => {
						open = expanded === step.id ? "none" : step.id;
						render();
					}),
				),
			),
		);
	}

	function stepItem(
		step: OnboardingStep,
		number: number,
		isCurrent: boolean,
		expanded: boolean,
		toggle: () => void,
	): HTMLLIElement {
		return h(
			"li",
			{ class: `step ${step.done ? "done" : ""} ${isCurrent ? "current" : ""}` },
			h("span", { class: "mark", "aria-hidden": "true" }, step.done ? "✓" : String(number)),
			h(
				"div",
				{ class: "body" },
				h(
					"div",
					{ class: "row", style: "justify-content: space-between" },
					h(
						"h3",
						{},
						step.title,
						step.optional ? h("span", { class: "pill", style: "margin-left: 8px" }, "optional") : null,
					),
					h(
						"button",
						{ class: "quiet", type: "button", "aria-expanded": String(expanded), onclick: toggle },
						expanded ? "Hide" : step.done ? "Change" : "Open",
					),
				),
				h("p", {}, step.detail),
				expanded ? stepBody(step) : null,
			),
		);
	}

	function stepBody(step: OnboardingStep): Child {
		if (!setup) return null;
		switch (step.id) {
			case "connect":
				return connectBody(setup.providers);
			case "model":
				return modelBody();
			case "relay":
				return relayBody();
			case "repo":
				return repoBody();
			case "task":
				return taskBody();
			case "run":
				return runBody();
		}
	}

	function connectBody(providers: PanelProvider[]): Child {
		if (!setup) return null;
		const recommended = providers.filter((provider) => provider.recommended);
		// A provider signed in from a terminal (signInCommand) is listed signed in or not, with the command.
		const others = providers.filter(
			(provider) => !provider.recommended && (provider.connected || provider.signInCommand !== undefined),
		);
		return h(
			"div",
			{ class: "stack" },
			h(
				"div",
				{ class: "choices" },
				[...recommended, ...others].map((provider) =>
					h(
						"div",
						{ class: "card stack", style: "padding: 14px" },
						h(
							"div",
							{ class: "row", style: "justify-content: space-between" },
							h("span", { class: "mono", style: "font-weight: 500" }, provider.name),
							provider.connected
								? h(
										"span",
										{ class: "status verified" },
										provider.via === "key" ? "key" : (provider.via ?? "connected"),
									)
								: null,
						),
						provider.notice ? h("p", { class: "notice" }, provider.notice) : null,
						provider.connected
							? null
							: provider.signInCommand
								? h("p", { class: "mono" }, `Run in a terminal: ${provider.signInCommand}`)
								: h(
										"button",
										{ class: "primary", type: "button", onclick: () => startProvider(provider.id) },
										`Sign in with ${provider.name}`,
									),
						flows.get(`provider:${provider.id}`) ?? null,
					),
				),
				// D-64: after every subscription sign-in, and never the one offered first.
				apiKeyCard(setup.rows.apiKey),
			),
			h(
				"div",
				{ class: "row" },
				h("button", { class: "quiet", type: "button", onclick: skipSignIn }, setup.rows.skip.label),
				h("span", { class: "faint", style: "font-size: 13px" }, setup.rows.skip.detail),
			),
		);
	}

	/** Skip: not now. The step stays unticked, and the page moves on to the first step that needs no model. */
	function skipSignIn(): void {
		const later = setup?.steps.find((step) => !step.done && step.id !== "connect" && step.id !== "model");
		open = later?.id ?? "none";
		toast("Skipped for now. Sign in here, or with /login in the terminal, whenever you are ready.");
		render();
	}

	/**
	 * The API-key row: closed, it is one quiet button; open, a masked field and the platform. The open form is kept
	 * across refreshes like any flow, so a live update never wipes a key half pasted.
	 */
	function apiKeyCard(row: { label: string; detail: string }): HTMLElement {
		return h(
			"div",
			{ class: "card stack", style: "padding: 14px" },
			h(
				"div",
				{ class: "row" },
				h("span", { class: "mono", style: "font-weight: 500" }, row.label),
				h("span", { class: "faint", style: "font-size: 13px" }, `— ${row.detail}`),
			),
			flows.get("provider:key") ??
				flows.get("provider:key-form") ??
				h("div", {}, h("button", { type: "button", onclick: () => openKeyForm() }, "Use an API key")),
		);
	}

	/** The platform selling keys for the models a subscription sign-in was for, so "use a key instead" lands there. */
	function keyPlatformFor(providerId: string): string | undefined {
		return providerId === "openai-codex" ? "openai" : providerId;
	}

	function openKeyForm(preferred?: string): void {
		if (!setup) return;
		flows.delete("provider:key");
		const keyProviders = setup.apiKeyProviders;
		const select = h(
			"select",
			{ "aria-label": "Whose key" },
			keyProviders.map((provider) =>
				h(
					"option",
					{ value: provider.id, selected: provider.id === preferred },
					provider.connected ? `${provider.name} (replaces the sign-in or key already here)` : provider.name,
				),
			),
		);
		// Masked, as the terminal's key prompt is: a key must not sit on screen for a screen share or a recording.
		const key = h("input", {
			type: "password",
			class: "mono-input",
			autocomplete: "off",
			spellcheck: "false",
			placeholder: "Paste the key",
			"aria-label": "API key",
		});
		const save = () => {
			const provider = select.value;
			const value = key.value;
			// The field is emptied as the key leaves it, whatever the answer.
			key.value = "";
			const box = h("div", { class: "stack" });
			api.post<ProviderSignInView>(`providers/${encodeURIComponent(provider)}/key`, { key: value })
				.then((view) => {
					flows.delete("provider:key-form");
					flows.set("provider:key", box);
					renderProviderFlow(box, view, "key");
					render();
					followProvider("provider:key", box, view.id, "key");
				})
				.catch((error: Error) => toast(error.message, "error"));
		};
		onEnter(key, save);
		const form = h(
			"form",
			{
				class: "stack",
				onsubmit: (event: Event) => {
					event.preventDefault();
					save();
				},
			},
			h("label", { class: "field" }, "Whose key", select),
			h("label", { class: "field" }, "API key", key),
			h(
				"p",
				{ class: "faint", style: "font-size: 13px" },
				"Saved on this machine where /login saves keys, then tested with one short request. It bills your platform account, not a subscription.",
			),
			h(
				"div",
				{ class: "row" },
				h("button", { class: "primary", type: "submit" }, "Save and test"),
				h(
					"button",
					{
						class: "quiet",
						type: "button",
						onclick: () => {
							flows.delete("provider:key-form");
							render();
						},
					},
					"Cancel",
				),
			),
		);
		flows.set("provider:key-form", form);
		render();
		key.focus();
	}

	function startProvider(id: string): void {
		const box = h("div", { class: "stack" });
		flows.set(`provider:${id}`, box);
		api.post<ProviderSignInView>(`providers/${encodeURIComponent(id)}/sign-in`)
			.then((view) => {
				renderProviderFlow(box, view, "sign-in");
				render();
				followProvider(`provider:${id}`, box, view.id, "sign-in");
			})
			.catch((error: Error) => toast(error.message, "error"));
	}

	/**
	 * Follow a sign-in or a key, then its test (PROV-03), to the end. A test that passes closes the flow with its timed
	 * line; one that fails keeps the flow open with the provider's words, because the credential is saved either way.
	 */
	function followProvider(flow: string, box: HTMLElement, signInId: string, what: Credential): void {
		poll<ProviderSignInView>(
			`sign-ins/${encodeURIComponent(signInId)}`,
			(next) => next.phase === "done" || next.phase === "failed",
			(next) => {
				renderProviderFlow(box, next, what);
				if (next.phase !== "done") return;
				const saved = what === "key" ? `Saved the ${next.provider} key.` : `Signed in to ${next.provider}.`;
				if (!next.check) {
					flows.delete(flow);
					toast(`${saved} Not tested.`);
				} else if (next.check.outcome === "ok") {
					flows.delete(flow);
					toast(`${saved} ${next.check.summary}`);
				}
			},
		);
	}

	function retestProvider(flow: string, box: HTMLElement, view: ProviderSignInView, what: Credential): void {
		api.post<ProviderSignInView>(`sign-ins/${encodeURIComponent(view.id)}/retest`)
			.then((next) => {
				renderProviderFlow(box, next, what);
				followProvider(flow, box, view.id, what);
			})
			.catch((error: Error) => toast(error.message, "error"));
	}

	function renderProviderFlow(box: HTMLElement, view: ProviderSignInView, what: Credential): void {
		// Polling repeats the same state every second; redrawing it would wipe a code being typed.
		const testing = view.phase === "testing";
		const signature = [
			view.phase,
			view.url,
			view.prompt?.message,
			// The test's clock changes every second. Redrawing for it would replace the Skip button under the
			// pointer mid-click, so only the clock's own line is updated.
			testing ? "" : view.progress,
			view.message,
			view.check?.checkedAt,
		].join("|");
		if (box.dataset.signature === signature) {
			const clock = box.querySelector<HTMLElement>("[data-clock]");
			if (clock && view.progress) clock.textContent = view.progress;
			return;
		}
		box.dataset.signature = signature;
		const answer = h("input", {
			type: "text",
			class: "mono-input",
			placeholder: view.prompt?.placeholder ?? "Paste the code from the sign-in page",
			"aria-label": view.prompt?.message ?? "Code from the sign-in page",
		});
		const send = () => {
			api.post<ProviderSignInView>(`sign-ins/${encodeURIComponent(view.id)}/answer`, { value: answer.value })
				.then((next) => renderProviderFlow(box, next, what))
				.catch((error: Error) => toast(error.message, "error"));
		};
		onEnter(answer, send);
		replace(
			box,
			view.phase === "starting" ? h("p", { class: "faint mono" }, "Starting the sign-in…") : null,
			// Once the sign-in is saved the link has done its work; only the test is left to show.
			view.url && view.phase !== "testing" && view.phase !== "done"
				? h(
						"div",
						{ class: "stack" },
						view.instructions ? h("p", { class: "notice" }, view.instructions) : null,
						h(
							"div",
							{ class: "row" },
							h(
								"a",
								{ class: "button primary", href: view.url, target: "_blank", rel: "noopener noreferrer" },
								"Open the sign-in page",
							),
							h("span", { class: "faint mono", style: "font-size: 12px" }, "Finish there; this page notices."),
						),
					)
				: null,
			view.phase === "prompt" || (view.acceptsCode && view.phase === "open")
				? h(
						"form",
						{
							class: "row",
							onsubmit: (event: Event) => {
								event.preventDefault();
								send();
							},
						},
						h(
							"label",
							{ class: "field", style: "flex: 1; min-width: 220px" },
							view.prompt?.message ?? "Or paste the code here",
							answer,
						),
						h("button", { type: "submit" }, "Continue"),
					)
				: null,
			view.progress
				? h("p", { class: "faint mono", style: "font-size: 12px", "data-clock": testing }, view.progress)
				: null,
			// The sign-in or key is already saved; skipping only stops waiting for the test, as Esc does in the terminal.
			testing
				? h(
						"div",
						{},
						h(
							"button",
							{
								class: "quiet",
								type: "button",
								onclick: () => {
									api.delete<{ ok: boolean }>(`sign-ins/${encodeURIComponent(view.id)}`).catch(
										(error: Error) => toast(error.message, "error"),
									);
								},
							},
							"Skip the test",
						),
					)
				: null,
			view.phase === "failed" ? signInFailed(view) : null,
			view.phase === "done" && view.check && view.check.outcome !== "ok" ? checkFailed(box, view, what) : null,
		);
	}

	/**
	 * A sign-in that did not finish: the provider's words, and the API key named in the same place (PLAN §8), which
	 * opens the key row's form on the platform that sells keys for the same models.
	 */
	function signInFailed(view: ProviderSignInView): Child {
		return h(
			"div",
			{ class: "stack" },
			h("p", { class: "notice" }, view.message ?? "The sign-in did not finish."),
			h(
				"div",
				{ class: "row" },
				h(
					"button",
					{
						type: "button",
						onclick: () => {
							flows.delete(`provider:${view.provider}`);
							openKeyForm(keyPlatformFor(view.provider));
						},
					},
					"Use an API key instead",
				),
				h(
					"span",
					{ class: "faint", style: "font-size: 13px" },
					"It bills your platform account, not a subscription.",
				),
			),
		);
	}

	/** A sign-in or key whose test did not pass: what the provider said, that nothing was removed, and the ways on. */
	function checkFailed(box: HTMLElement, view: ProviderSignInView, what: Credential): Child {
		const check = view.check;
		if (!check) return null;
		const flow = what === "key" ? "provider:key" : `provider:${view.provider}`;
		const kept = `The ${what} is still saved; nothing was removed.`;
		return h(
			"div",
			{ class: "stack" },
			h("p", { class: "notice mono" }, check.summary),
			h(
				"p",
				{ class: "faint", style: "font-size: 13px" },
				check.outcome === "timeout" ? `The provider may be slow or out of reach from here. ${kept}` : kept,
			),
			h(
				"div",
				{ class: "row" },
				h(
					"button",
					{ class: "primary", type: "button", onclick: () => retestProvider(flow, box, view, what) },
					"Test again",
				),
				h(
					"button",
					{
						type: "button",
						onclick: () => {
							flows.delete(flow);
							// A connected provider has no sign-in button here, so the way to replace it is the terminal's.
							toast(
								`Kept the ${view.provider} ${what} although its test did not pass. In the terminal, /login replaces it and /logout removes it.`,
							);
							render();
						},
					},
					"Keep it and continue",
				),
			),
			h(
				"div",
				{ class: "row" },
				h(
					"button",
					{
						class: "quiet",
						type: "button",
						onclick: () => {
							flows.delete(flow);
							openKeyForm(keyPlatformFor(view.provider));
						},
					},
					what === "key" ? "Paste a different key" : "Use an API key instead",
				),
				h("span", { class: "faint", style: "font-size: 13px" }, "Or sign in with another provider on this page."),
			),
		);
	}

	function modelBody(): Child {
		if (!setup) return null;
		if (setup.recommendedModels.length === 0) {
			return h("p", { class: "faint" }, "Sign in to a model provider first; its models appear here.");
		}
		return h(
			"div",
			{ class: "choices" },
			setup.recommendedModels.map((model) => {
				const spec = `${model.provider}/${model.id}`;
				return h(
					"button",
					{
						class: "choice",
						type: "button",
						"aria-pressed": String(setup?.defaultModel === spec),
						onclick: () => {
							api.post<PanelSetup>("setup/model", { model: spec })
								.then(() => {
									toast(`New sessions start on ${spec}.`);
									return refresh();
								})
								.catch((error: Error) => toast(error.message, "error"));
						},
					},
					h("span", { class: "name" }, model.name),
					h("span", { class: "meta" }, spec),
					h(
						"span",
						{ class: "meta" },
						`${model.reasoning ? "reasoning · " : ""}${Math.round(model.contextWindow / 1000)}K context · $${model.costPerMillion.input}/$${model.costPerMillion.output} per M`,
					),
				);
			}),
		);
	}

	function relayBody(): Child {
		if (!setup) return null;
		if (setup.relay.signedIn) {
			return h(
				"div",
				{ class: "row" },
				h("span", { class: "status verified" }, setup.relay.githubLogin ?? "signed in"),
				h(
					"a",
					{ class: "button", href: `${setup.relay.server}/device`, target: "_blank", rel: "noopener noreferrer" },
					"Open relayevals.com",
				),
			);
		}
		const box = flows.get("relay") ?? h("div", { class: "stack" });
		if (!flows.has("relay")) {
			replace(
				box,
				h(
					"div",
					{ class: "row" },
					h("button", { class: "primary", type: "button", onclick: startRelay }, "Sign in with GitHub"),
					h(
						"button",
						{
							class: "quiet",
							type: "button",
							onclick: () => {
								open = "repo";
								render();
							},
						},
						"Skip for now",
					),
				),
			);
		}
		return box;
	}

	function startRelay(): void {
		const box = h("div", { class: "stack" });
		flows.set("relay", box);
		const show = (view: RelaySignInView) => {
			replace(
				box,
				view.phase === "starting" ? h("p", { class: "faint mono" }, "Asking relayevals.com for a code…") : null,
				view.phase === "waiting"
					? h(
							"div",
							{ class: "stack" },
							h("p", {}, "Open the page, sign in with GitHub, and enter this code:"),
							h(
								"div",
								{ class: "code-box" },
								h("span", { class: "user-code" }, view.userCode ?? ""),
								h(
									"a",
									{
										class: "button primary",
										href: view.verificationUriComplete ?? view.verificationUri ?? "#",
										target: "_blank",
										rel: "noopener noreferrer",
									},
									"Open the sign-in page",
								),
								h(
									"button",
									{
										class: "quiet",
										type: "button",
										onclick: () => {
											void navigator.clipboard
												?.writeText(view.userCode ?? "")
												.then(() => toast("Code copied."));
										},
									},
									"Copy code",
								),
							),
							h(
								"p",
								{ class: "faint mono", style: "font-size: 12px" },
								`Waiting for approval · ${view.secondsRemaining ?? 0}s left`,
							),
							h(
								"div",
								{},
								h(
									"button",
									{
										class: "quiet",
										type: "button",
										onclick: () => {
											void api.delete<RelaySignInView>("relay/sign-in").then(() => {
												flows.delete("relay");
												render();
											});
										},
									},
									"Cancel",
								),
							),
						)
					: null,
				view.phase === "failed"
					? h(
							"div",
							{ class: "stack" },
							h("p", { class: "notice" }, view.message ?? "The sign-in did not finish."),
							h("div", {}, h("button", { type: "button", onclick: startRelay }, "Try again")),
						)
					: null,
			);
		};
		api.post<RelaySignInView>("relay/sign-in")
			.then((view) => {
				show(view);
				render();
				poll<RelaySignInView>(
					"relay/sign-in",
					(next) => next.phase === "linked" || next.phase === "failed" || next.phase === "idle",
					(next) => {
						show(next);
						if (next.phase === "linked") {
							flows.delete("relay");
							toast(`Signed in${next.account ? ` as ${next.account}` : ""}.`);
						}
					},
				);
			})
			.catch((error: Error) => toast(error.message, "error"));
	}

	function repoBody(): Child {
		const box = flows.get("repo");
		const input = h("input", {
			type: "text",
			class: "mono-input",
			placeholder: "~/code/my-project",
			"aria-label": "Repository folder",
		});
		onEnter(input, () => addRepo(input.value));
		const cloneInput = h("input", {
			type: "text",
			class: "mono-input",
			placeholder: "owner/name or https://github.com/owner/name",
			"aria-label": "GitHub repository to clone",
		});
		onEnter(cloneInput, () => cloneRepo(cloneInput.value));
		return h(
			"div",
			{ class: "stack" },
			queues.length > 0
				? h(
						"ul",
						{ class: "stack", style: "list-style: none; margin: 0; padding: 0" },
						queues.map((queue) =>
							h(
								"li",
								{ class: "row" },
								h("span", { class: "status verified" }, queue.blueprint ? "blueprint" : "no blueprint"),
								h("a", { class: "mono", href: `#/${queuePath(queue.key)}` }, queue.name),
								h("span", { class: "faint mono", style: "font-size: 12px" }, queue.displayPath),
							),
						),
					)
				: null,
			h(
				"form",
				{
					class: "row",
					onsubmit: (event: Event) => {
						event.preventDefault();
						addRepo(input.value);
					},
				},
				h("label", { class: "field", style: "flex: 1; min-width: 260px" }, "Folder of a git repository", input),
				h("button", { class: "primary", type: "submit" }, "Add repository"),
			),
			h(
				"form",
				{
					class: "row",
					onsubmit: (event: Event) => {
						event.preventDefault();
						cloneRepo(cloneInput.value);
					},
				},
				h(
					"label",
					{ class: "field", style: "flex: 1; min-width: 260px" },
					"Or clone a public repository from GitHub",
					cloneInput,
				),
				h("button", { type: "submit" }, "Clone"),
			),
			h(
				"p",
				{ class: "faint", style: "font-size: 13px" },
				"A clone goes to ~/.relay/agent/repos/<owner>/<name>: the latest commit first, the rest of its history in the background. A clone already there is used as it is.",
			),
			box ?? null,
		);
	}

	/**
	 * Clone by URL (REPO-04): `relay init` clones the repository as a job the page follows, then the clone is added as a
	 * folder, which shows the setup screen. The address is read on the server first, so a refusal is said at once.
	 */
	function cloneRepo(repo: string): void {
		screen?.dispose();
		screen = undefined;
		const box = h("div", { class: "stack" });
		flows.set("repo", box);
		const show = (job: CliJob, name: string) => {
			replace(
				box,
				h(
					"p",
					{ class: "mono", style: "font-size: 13px" },
					job.phase === "working"
						? `Cloning ${name}…`
						: job.phase === "done"
							? `Cloned ${name}. Setting it up…`
							: `Could not clone ${name}.`,
				),
				job.lines.length > 0 ? h("div", { class: "term log" }, job.lines.join("\n")) : null,
			);
		};
		api.post<RepoCloneView>("repos/clone", { repo })
			.then((started) => {
				show(started, started.repo);
				render();
				poll<CliJob>(
					`jobs/${encodeURIComponent(started.id)}`,
					(next) => next.phase !== "working",
					(next) => {
						show(next, started.repo);
						if (next.phase === "done") addRepo(started.path);
					},
				);
			})
			.catch((error: Error) => {
				flows.delete("repo");
				toast(error.message, "error");
				render();
			});
	}

	/** Adding a repository shows the setup screen (REPO-03), which follows the job and offers a retry per command. */
	function addRepo(path: string): void {
		screen?.dispose();
		let added = false;
		const next = setupScreen({
			onSettled: (job) => {
				if (job.phase === "done" && !added) {
					added = true;
					toast("Repository added.");
				}
				// Setup's findings are what the first tasks come from, so they are read again once it is done.
				suggestions.reload();
				void refresh();
			},
		});
		screen = next;
		flows.set("repo", next.element);
		api.post<RepoJobView>("repos", { path })
			.then((job) => {
				next.follow(job);
				render();
			})
			.catch((error: Error) => {
				flows.delete("repo");
				toast(error.message, "error");
			});
	}

	function repoSelect(): HTMLSelectElement {
		return h(
			"select",
			{ "aria-label": "Repository" },
			queues.map((queue) => h("option", { value: queue.key }, queue.name)),
		);
	}

	function taskBody(): Child {
		if (queues.length === 0) {
			return h("p", { class: "faint" }, "Add a repository first.");
		}
		const select = repoSelect();
		if (taskQueue !== undefined && queues.some((queue) => queue.key === taskQueue)) select.value = taskQueue;
		const chosen = () => (queues.length > 1 ? select.value : (queues[0]?.key ?? ""));
		select.addEventListener("change", () => {
			taskQueue = chosen();
			suggestions.show(taskQueue);
		});
		suggestions.show(chosen());
		const textarea = h("textarea", {
			placeholder: "Fix the session expiry off-by-one, with a test that shows it.",
			"aria-label": "What to do",
		});
		const box = flows.get("task") ?? null;
		return h(
			"div",
			{ class: "stack" },
			queues.length > 1 ? h("label", { class: "field" }, "Repository", select) : null,
			suggestions.element,
			h("label", { class: "field" }, "What to do", textarea),
			h(
				"div",
				{ class: "row" },
				h(
					"button",
					{
						class: "primary",
						type: "button",
						onclick: () => {
							const key = queues.length > 1 ? select.value : (queues[0]?.key ?? "");
							addWork(key, textarea.value)
								.then((imported) => {
									toast(imported ?? "Task added.");
									return refresh();
								})
								.catch((error: Error) => toast(error.message, "error"));
						},
					},
					"Add as one task",
				),
				h(
					"button",
					{
						type: "button",
						onclick: () => {
							const key = queues.length > 1 ? select.value : (queues[0]?.key ?? "");
							planRequest(key, textarea.value);
						},
					},
					"Plan it into tasks",
				),
			),
			h(
				"p",
				{ class: "faint", style: "font-size: 13px" },
				"Planning asks the Decider model to split the request into tasks, each with done-criteria and a size. It uses your model sign-in.",
			),
			box,
		);
	}

	function planRequest(key: string, text: string): void {
		const box = h("div", { class: "stack" });
		flows.set("task", box);
		const show = (job: CliJob) => {
			replace(
				box,
				h(
					"p",
					{ class: "mono", style: "font-size: 13px" },
					job.phase === "working"
						? "Planning…"
						: job.phase === "done"
							? "Planned and added."
							: "Planning did not finish.",
				),
				job.lines.length > 0 ? h("div", { class: "term log" }, job.lines.join("\n")) : null,
			);
		};
		api.post<CliJob>(`${queuePath(key)}/plan`, { text })
			.then((job) => {
				show(job);
				render();
				poll<CliJob>(`jobs/${encodeURIComponent(job.id)}`, (next) => next.phase !== "working", show);
			})
			.catch((error: Error) => {
				flows.delete("task");
				toast(error.message, "error");
			});
	}

	/**
	 * The contract of a queue's first task (REPO-12), kept per queue like a flow and read again once the queue changes.
	 * Undefined `shown` is still reading; false is a queue past its first task, or a person who said not now.
	 */
	function contractFor(queue: PanelQueue): { card: ContractCard; shown?: boolean } {
		const stamp = `${JSON.stringify(queue.counts)}|${queue.lastRun?.id ?? ""}`;
		const kept = contracts.get(queue.key);
		if (kept && kept.stamp === stamp) return kept;
		const entry: { stamp: string; card: ContractCard; shown?: boolean } = {
			stamp,
			card: contractCard(queue.key, {
				onDone: () => {
					entry.shown = false;
					render();
				},
			}),
		};
		contracts.set(queue.key, entry);
		void entry.card.load().then((shown) => {
			entry.shown = shown;
			render();
		});
		return entry;
	}

	function runBody(): Child {
		const ready = queues.filter((queue) => queue.counts.queued > 0);
		if (ready.length === 0) {
			return h("p", { class: "faint" }, "Add a task first.");
		}
		const select = h(
			"select",
			{ "aria-label": "Repository" },
			ready.map((queue) =>
				h("option", { value: queue.key }, `${queue.name} · ${plural(queue.counts.queued, "task")} waiting`),
			),
		);
		if (runQueue !== undefined && ready.some((queue) => queue.key === runQueue)) select.value = runQueue;
		select.addEventListener("change", () => {
			runQueue = select.value;
			render();
		});
		// A queue's first run starts from its first task's contract, whose Run takes the place of the controls below.
		const chosen = ready.find((queue) => queue.key === select.value) ?? ready[0];
		const contract = chosen ? contractFor(chosen) : undefined;
		if (contract && contract.shown !== false) {
			return h(
				"div",
				{ class: "stack" },
				ready.length > 1 ? h("label", { class: "field" }, "Repository", select) : null,
				contract.shown
					? contract.card.element
					: h("p", { class: "faint small" }, "Reading what the first task is held to…"),
			);
		}
		const hours = h("input", { type: "number", min: "1", step: "1", placeholder: "no limit", "aria-label": "Hours" });
		const cap = h("input", { type: "number", min: "1", step: "1", placeholder: "no cap", "aria-label": "Spend cap" });
		// D-64: on Free, the run is attached to the panel, and the step says so before it starts.
		const attached = ready.some((queue) => queue.startsAttached);
		return h(
			"div",
			{ class: "stack" },
			h(
				"div",
				{ class: "split" },
				h("label", { class: "field" }, "Repository", select),
				h(
					"div",
					{ class: "row", style: "align-items: flex-end" },
					h("label", { class: "field", style: "flex: 1" }, "Stop starting tasks after (hours)", hours),
					h("label", { class: "field", style: "flex: 1" }, "Spend cap (USD)", cap),
				),
			),
			h(
				"div",
				{ class: "row" },
				runButton("Start the run", { attached }, (confirmed) => {
					api.post<PanelRunStart>(`${queuePath(select.value)}/run`, {
						...(hours.value ? { hours: Number(hours.value) } : {}),
						...(cap.value ? { spendCap: Number(cap.value) } : {}),
						...confirmed,
					})
						.then((started) => {
							toast(runStarted(started));
							window.location.hash = `#/${queuePath(select.value)}`;
						})
						.catch((error: Error) => toast(error.message, "error"));
				}),
				h(
					"span",
					{ class: "faint", style: "font-size: 13px" },
					attached ? ATTACHED_RUN_NOTE : "It runs in the background; closing the panel does not stop it.",
				),
			),
		);
	}

	return {
		element: root,
		async load() {
			await refresh();
		},
		onChange() {
			void refresh();
		},
		dispose() {
			for (const timer of polls) window.clearInterval(timer);
			screen?.dispose();
		},
	};
}
