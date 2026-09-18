/** Get started: the six steps a new machine goes through, each ticked from what is actually on disk. */

import type {
	OnboardingStep,
	PanelProvider,
	PanelQueue,
	PanelRunStart,
	PanelSetup,
	ProviderSignInView,
	RelaySignInView,
	RepoJobView,
} from "../../../src/panel/api-types.js";
import { addWork, api, type CliJob, queuePath } from "../api.js";
import { type Child, h, onEnter, replace, toast } from "../dom.js";
import { plural } from "../format.js";
import { ATTACHED_RUN_NOTE, runButton, runStarted } from "../ui.js";
import type { View, ViewContext } from "./types.js";

export function setupView(context: ViewContext): View {
	const root = h("div", { class: "content" });
	let open: OnboardingStep["id"] | "none" | undefined;
	let setup: PanelSetup | undefined;
	let queues: PanelQueue[] = [];
	const polls = new Set<number>();
	// Flows in progress keep their own element, so a refresh does not reset what the person is doing.
	const flows = new Map<string, HTMLElement>();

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
		const recommended = providers.filter((provider) => provider.recommended);
		const others = providers.filter((provider) => !provider.recommended && provider.connected);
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
							: h(
									"button",
									{ class: "primary", type: "button", onclick: () => startProvider(provider.id) },
									`Sign in with ${provider.name}`,
								),
						flows.get(`provider:${provider.id}`) ?? null,
					),
				),
			),
			h(
				"p",
				{ class: "faint", style: "font-size: 13px" },
				"Only subscription sign-ins are offered here. An API key stays possible from the terminal: ",
				h("code", {}, "relay"),
				" then ",
				h("code", {}, "/login"),
				".",
			),
		);
	}

	function startProvider(id: string): void {
		const box = h("div", { class: "stack" });
		flows.set(`provider:${id}`, box);
		api.post<ProviderSignInView>(`providers/${encodeURIComponent(id)}/sign-in`)
			.then((view) => {
				renderProviderFlow(box, view);
				render();
				followProvider(id, box, view.id);
			})
			.catch((error: Error) => toast(error.message, "error"));
	}

	/**
	 * Follow a sign-in, then its test (PROV-03), to the end. A test that passes closes the flow with its timed line; one
	 * that fails keeps the flow open with the provider's words, because the sign-in is saved either way.
	 */
	function followProvider(id: string, box: HTMLElement, signInId: string): void {
		poll<ProviderSignInView>(
			`sign-ins/${encodeURIComponent(signInId)}`,
			(next) => next.phase === "done" || next.phase === "failed",
			(next) => {
				renderProviderFlow(box, next);
				if (next.phase !== "done") return;
				if (!next.check) {
					flows.delete(`provider:${id}`);
					toast(`Connected ${id}. Not tested.`);
				} else if (next.check.outcome === "ok") {
					flows.delete(`provider:${id}`);
					toast(`Connected ${id}. ${next.check.summary}`);
				}
			},
		);
	}

	function retestProvider(id: string, box: HTMLElement, signInId: string): void {
		api.post<ProviderSignInView>(`sign-ins/${encodeURIComponent(signInId)}/retest`)
			.then((view) => {
				renderProviderFlow(box, view);
				followProvider(id, box, signInId);
			})
			.catch((error: Error) => toast(error.message, "error"));
	}

	function renderProviderFlow(box: HTMLElement, view: ProviderSignInView): void {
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
				.then((next) => renderProviderFlow(box, next))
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
			// The sign-in is already saved; skipping only stops waiting for the test, as Esc does in the terminal.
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
			view.phase === "failed" ? h("p", { class: "notice" }, view.message ?? "The sign-in did not finish.") : null,
			view.phase === "done" && view.check && view.check.outcome !== "ok" ? checkFailed(box, view) : null,
		);
	}

	/** A sign-in whose test did not pass: what the provider said, that nothing was removed, and the ways on. */
	function checkFailed(box: HTMLElement, view: ProviderSignInView): Child {
		const check = view.check;
		if (!check) return null;
		return h(
			"div",
			{ class: "stack" },
			h("p", { class: "notice mono" }, check.summary),
			h(
				"p",
				{ class: "faint", style: "font-size: 13px" },
				check.outcome === "timeout"
					? "The provider may be slow or out of reach from here. The sign-in is still saved; nothing was removed."
					: "The sign-in is still saved; nothing was removed.",
			),
			h(
				"div",
				{ class: "row" },
				h(
					"button",
					{ class: "primary", type: "button", onclick: () => retestProvider(view.provider, box, view.id) },
					"Test again",
				),
				h(
					"button",
					{
						type: "button",
						onclick: () => {
							flows.delete(`provider:${view.provider}`);
							// A connected provider has no sign-in button here, so the way to replace it is the terminal's.
							toast(
								`Kept the ${view.provider} sign-in although its test did not pass. In the terminal, /login replaces it and /logout removes it.`,
							);
							render();
						},
					},
					"Keep it and continue",
				),
			),
			h(
				"p",
				{ class: "faint", style: "font-size: 13px" },
				"Or sign in with another provider on this page, or use an API key from the terminal: ",
				h("code", {}, "relay"),
				" then ",
				h("code", {}, "/login"),
				".",
			),
		);
	}

	function modelBody(): Child {
		if (!setup) return null;
		if (setup.recommendedModels.length === 0) {
			return h("p", { class: "faint" }, "Connect a model first; its models appear here.");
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
										href: view.verificationUri ?? "#",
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
			box ?? null,
		);
	}

	function addRepo(path: string): void {
		const box = h("div", { class: "stack" });
		flows.set("repo", box);
		const show = (job: RepoJobView) => {
			replace(
				box,
				h(
					"p",
					{ class: "mono", style: "font-size: 13px" },
					job.phase === "working"
						? "Working out how to install, test, lint and build it. Each command is tried on the base branch…"
						: job.phase === "done"
							? "Ready."
							: "It did not finish.",
				),
				job.lines.length > 0 ? h("div", { class: "term log" }, job.lines.join("\n")) : null,
				job.message ? h("p", { class: "notice" }, job.message) : null,
			);
		};
		api.post<RepoJobView>("repos", { path })
			.then((job) => {
				show(job);
				render();
				poll<RepoJobView>(
					`repos/jobs/${encodeURIComponent(job.id)}`,
					(next) => next.phase !== "working",
					(next) => {
						show(next);
						if (next.phase === "done") toast("Repository added.");
					},
				);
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
		const textarea = h("textarea", {
			placeholder: "Fix the session expiry off-by-one, with a test that shows it.",
			"aria-label": "What to do",
		});
		const box = flows.get("task") ?? null;
		return h(
			"div",
			{ class: "stack" },
			queues.length > 1 ? h("label", { class: "field" }, "Repository", select) : null,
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
		},
	};
}
