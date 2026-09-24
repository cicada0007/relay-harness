/**
 * Settings: the Relay account and its plan, sync with relayevals.com's control room, retention and pruning,
 * integrations, notifications, and the benchmark folder the Experiments page reads.
 *
 * UPGRADE (ACCT-03). The plan is read from this machine's copy and changed on relayevals.com, as `relay upgrade` does:
 * the link opens the same page, and the panel names no price. A plan reaches a machine only through its Relay sign-in,
 * so on a signed-out machine Upgrade runs the sign-in first, here, and offers the page once it is done.
 */

import type {
	PanelPlanLink,
	PanelRelaySignOut,
	PanelSettingsView,
	RelaySignInView,
} from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { confirmButton, h, replace, toast } from "../dom.js";
import { ago, bytes, DASH, dateTime } from "../format.js";
import { act, FieldSet, flag, kv, pageHead, section, table } from "../ui.js";
import type { View, ViewContext } from "./types.js";

export function settingsView(context: ViewContext): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let data: PanelSettingsView | undefined;
	// The Relay sign-in Upgrade started, kept across redraws so a refresh does not reset it, and the poll that follows it.
	let signIn: HTMLElement | undefined;
	let signInPoll: number | undefined;

	async function refresh(): Promise<void> {
		data = await api.get<PanelSettingsView>("settings");
		render();
	}

	function render(): void {
		if (!data) return;
		const settings = data;
		const bench = fields.input("bench", { class: "mono-input", placeholder: "/absolute/path/to/bench/results" });
		if (!fields.focused && bench.dataset.saved !== (settings.benchDir ?? "")) {
			bench.value = settings.benchDir ?? "";
			bench.dataset.saved = settings.benchDir ?? "";
		}
		replace(
			root,
			pageHead(
				"Settings",
				"This machine",
				h("span", { class: "mono small" }, settings.agentDir),
				h("a", { class: "button", href: "#/setup" }, "Get started"),
			),
			h(
				"div",
				{ class: "split" },
				section(
					"Relay account",
					settings.relay.signedIn
						? [
								kv([
									["account", h("span", { class: "mono" }, settings.relay.githubLogin ?? "signed in")],
									["server", h("span", { class: "mono" }, settings.relay.server)],
									["since", dateTime(settings.relay.since ? Date.parse(settings.relay.since) : undefined)],
									["plan", settings.plan.label],
								]),
								planLinks(settings.plan),
								h(
									"p",
									{ class: "muted small" },
									"Checks can run in fresh sandboxes. Session counts and spend go to your account; code, file names and prompts never do.",
								),
								h(
									"div",
									{},
									confirmButton("Sign out of Relay", "Click again to sign out", () => {
										api.post<PanelRelaySignOut>("relay/sign-out")
											.then((result) => {
												// Signed out either way; a token the server did not revoke is said louder.
												toast(
													result.message,
													result.kind === "signed-out" && !result.revoked ? "error" : "info",
												);
												context.refreshShell();
												return refresh();
											})
											.catch((error: Error) => toast(error.message, "error"));
									}),
								),
							]
						: [
								h(
									"p",
									{ class: "muted" },
									"Not signed in. Relay works fully without it; checks then run on this machine.",
								),
								signIn ??
									h(
										"div",
										{ class: "row" },
										h("a", { class: "button primary", href: "#/setup" }, "Sign in from Get started"),
										h("button", { type: "button", onclick: startSignIn }, "Upgrade"),
									),
							],
				),
				section(
					"Learning",
					h(
						"p",
						{ class: "muted small" },
						settings.autoRefine
							? "Refine writes what sessions learn."
							: "Refine is paused: sessions read what it wrote, and it writes nothing new.",
					),
					h(
						"div",
						{},
						h(
							"a",
							{ class: "button", href: "#/learning" },
							settings.autoRefine ? "Open Learning" : "Resume on Learning",
						),
					),
				),
			),
			remoteSection(settings),
			section(
				"Retention",
				h(
					"p",
					{ class: "muted" },
					settings.retentionDays === undefined
						? "Run history is kept forever. "
						: `Finished runs, their reports, and the sessions of finished tasks are removed after ${settings.retentionDays} days, when a queue run starts. `,
					h(
						"a",
						{ href: "#/policies" },
						settings.retentionDays === undefined ? "Set a retention period" : "Change it",
					),
					".",
				),
				settings.retentionDays === undefined
					? null
					: table(
							[
								{ label: "Repository", cell: (row: PanelSettingsView["prunable"][number]) => row.name },
								{
									label: "Older than the period",
									cell: (row) => `${row.runs} runs · ${row.reports} reports · ${row.sessions} sessions`,
								},
								{ label: "Size", class: "num", cell: (row) => bytes(row.bytes) },
								{
									label: "",
									cell: (row) =>
										confirmButton("Prune now", "Click again to delete", () =>
											act(() => api.post(`${queuePath(row.key)}/prune`), `Pruned ${row.name}.`, refresh),
										),
								},
							],
							settings.prunable,
							{ empty: "Nothing is older than the retention period." },
						),
				h(
					"p",
					{ class: "faint small" },
					"Pruning never touches a queue while a run works it, the newest run, or a task that is still waiting or parked.",
				),
			),
			section(
				"Integrations",
				table(
					[
						{ label: "Integration", cell: (row: PanelSettingsView["integrations"][number]) => row.name },
						{
							label: "",
							cell: (row) => (row.state === "connected" ? flag("on", "connected") : flag("off", "not set up")),
						},
						{ label: "", class: "small", cell: (row) => row.detail },
					],
					settings.integrations,
				),
			),
			section(
				"Notifications",
				table(
					[
						{ label: "Notification", cell: (row: PanelSettingsView["notifications"][number]) => row.name },
						{ label: "", cell: (row) => (row.available ? flag("on", "on") : flag("none", "not built")) },
						{ label: "", class: "small", cell: (row) => row.detail },
					],
					settings.notifications,
				),
			),
			section(
				"Benchmark folder",
				h(
					"p",
					{ class: "muted small" },
					"Where benchmark studies write their results.jsonl, for the Experiments page. Leave it empty to show none.",
				),
				h(
					"div",
					{ class: "row grow" },
					bench,
					h(
						"button",
						{
							type: "button",
							class: "primary",
							onclick: () =>
								act(() => api.put("settings/bench", { benchDir: fields.value("bench") }), "Saved.", refresh),
						},
						"Save",
					),
				),
				h("p", { class: "faint small" }, settings.benchDir ? `Now: ${settings.benchDir}` : `Now: ${DASH}`),
			),
		);
	}

	/**
	 * Where the plan changes: Upgrade on Free, the plan page on a paid plan. Both open relayevals.com in a new tab, the
	 * pages `relay upgrade` and `relay downgrade` open.
	 */
	function planLinks(plan: PanelPlanLink): HTMLElement {
		const paid = plan.plan !== "free";
		return h(
			"div",
			{ class: "stack" },
			paid
				? h(
						"div",
						{},
						h(
							"a",
							{ class: "button", href: plan.planUrl, target: "_blank", rel: "noopener noreferrer" },
							"Your plan",
						),
					)
				: h(
						"div",
						{},
						h(
							"a",
							{ class: "button primary", href: plan.upgradeUrl, target: "_blank", rel: "noopener noreferrer" },
							"Upgrade",
						),
					),
			plan.unknown
				? h(
						"p",
						{ class: "faint small" },
						"This machine has not heard from Relay which plan your account is on, so it runs as Free. If the account already has a plan, the page says so.",
					)
				: null,
		);
	}

	/**
	 * Upgrade on a signed-out machine: the Relay sign-in first, drawn here and followed until it ends. Once linked, the
	 * page redraws signed in, with the Upgrade link.
	 */
	function startSignIn(): void {
		// One sign-in followed at a time: a second click, or Try again, replaces the one before and its poll.
		stopSignInPoll();
		const box = h("div", { class: "stack" });
		signIn = box;
		const stop = stopSignInPoll;
		const end = () => {
			stop();
			if (signIn === box) signIn = undefined;
			void refresh();
		};
		const show = (view: RelaySignInView) => {
			replace(
				box,
				h("p", { class: "muted small" }, "Upgrading starts with signing in, so the plan reaches this machine."),
				view.phase === "starting" ? h("p", { class: "faint mono" }, "Asking relayevals.com for a code…") : null,
				view.phase === "waiting"
					? [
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
						]
					: null,
				view.phase === "failed" ? h("p", { class: "notice" }, view.message ?? "The sign-in did not finish.") : null,
				h(
					"div",
					{ class: "row" },
					view.phase === "failed" ? h("button", { type: "button", onclick: startSignIn }, "Try again") : null,
					h(
						"button",
						{
							class: "quiet",
							type: "button",
							onclick: () => {
								void api.delete<RelaySignInView>("relay/sign-in").finally(end);
							},
						},
						view.phase === "failed" ? "Close" : "Cancel",
					),
				),
			);
		};
		// On the page at once, so the Upgrade button it replaces cannot be clicked again while the request is out.
		show({ phase: "starting" });
		render();
		api.post<RelaySignInView>("relay/sign-in")
			.then((view) => {
				if (signIn !== box) return;
				show(view);
				signInPoll = window.setInterval(() => {
					api.get<RelaySignInView>("relay/sign-in")
						.then((next) => {
							if (signIn !== box) return;
							if (next.phase === "linked") {
								toast(
									`Signed in${next.account ? ` as ${next.account}` : ""}. Upgrade now opens relayevals.com.`,
								);
								context.refreshShell();
								end();
								return;
							}
							if (next.phase === "idle") {
								end();
								return;
							}
							show(next);
							if (next.phase === "failed") stop();
						})
						.catch((error: Error) => {
							stop();
							toast(error.message, "error");
						});
				}, 1000);
			})
			.catch((error: Error) => {
				if (signIn === box) signIn = undefined;
				render();
				toast(error.message, "error");
			});
	}

	function stopSignInPoll(): void {
		if (signInPoll !== undefined) window.clearInterval(signInPoll);
		signInPoll = undefined;
	}

	/** `relay remote`: the same switches as the terminal, with control needing a second click to turn on. */
	function remoteSection(settings: PanelSettingsView): HTMLElement {
		const remote = settings.remote;
		const change = (body: { enabled?: boolean; control?: boolean }, done: string) =>
			act(
				() => api.put<PanelSettingsView>("settings/remote", body),
				done,
				(next) => {
					data = next;
					render();
				},
			);
		return section(
			"relayevals.com control room",
			h(
				"p",
				{ class: "muted small" },
				"When sync is on, this machine sends task titles, statuses, budgets, spend, run outcomes, one-line parked reasons and indicators about every 30 seconds. Never a brief, a log, a diff, a file path, a command, a report or a prompt. With control on, commands sent from relayevals.com are applied through the same checks as this panel, and each is written to the audit log. You see the machine at relayevals.com/control; Relay's staff see its counts, never its task titles.",
			),
			kv([
				["sync", remote.enabled ? flag("on", "on") : flag("off", "off")],
				["control", remote.control ? flag("warn", "takes commands") : flag("off", "off")],
				["label", remote.label ?? DASH],
				["agent", remote.running ? `running, pid ${remote.pid ?? DASH}` : "not running"],
				[
					"last sync",
					remote.lastSyncAt === undefined ? "never" : `${dateTime(remote.lastSyncAt)} (${ago(remote.lastSyncAt)})`,
				],
				["last error", remote.lastError ?? DASH],
				["to send", remote.pendingAcks === 0 ? DASH : `${remote.pendingAcks} command results`],
			]),
			remote.signedIn
				? null
				: h(
						"p",
						{ class: "muted small" },
						"Sync needs the Relay account. ",
						h("a", { href: "#/setup" }, "Sign in from Get started"),
						".",
					),
			h(
				"div",
				{ class: "row" },
				remote.enabled
					? confirmButton("Turn sync off", "Click again to turn sync off", () =>
							change({ enabled: false }, "Sync is off. Nothing more is sent."),
						)
					: h(
							"button",
							{
								type: "button",
								class: "primary",
								disabled: !remote.signedIn,
								onclick: () => change({ enabled: true }, "Sync is on. The first snapshot goes out now."),
							},
							"Turn sync on",
						),
				remote.control
					? h(
							"button",
							{
								type: "button",
								onclick: () =>
									change({ control: false }, "Control is off. Commands from relayevals.com are refused."),
							},
							"Turn control off",
						)
					: confirmButton(
							"Turn control on",
							"Click again to let relayevals.com change this machine",
							() =>
								change(
									{ control: true },
									"Control is on. Commands from relayevals.com are applied and audited.",
								),
							"",
						),
			),
			h(
				"p",
				{ class: "faint small" },
				"The same from the terminal: relay remote on [--control], relay remote off [--forget], relay remote status.",
			),
		);
	}

	return {
		element: root,
		title: "Settings",
		load: refresh,
		onChange() {},
		dispose() {
			// Leaving the page stops following the sign-in; the panel's process keeps it, and Get started shows it.
			stopSignInPoll();
		},
	};
}
