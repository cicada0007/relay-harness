/** Models and accounts: what this machine is signed in to, and the default model. Values are never shown. */

import type { PanelRelaySignOut, PanelSetup } from "../../../src/panel/api-types.js";
import { api } from "../api.js";
import { confirmButton, h, replace, toast } from "../dom.js";
import { dateTime } from "../format.js";
import type { View, ViewContext } from "./types.js";

export function accountView(context: ViewContext): View {
	const root = h("div", { class: "content" });
	let setup: PanelSetup | undefined;

	async function refresh(): Promise<void> {
		setup = await api.get<PanelSetup>("setup");
		context.setSetupState(setup);
		render();
	}

	function render(): void {
		if (!setup) return;
		const connected = setup.providers.filter((provider) => provider.connected);
		replace(
			root,
			h(
				"div",
				{ class: "page-head" },
				h(
					"div",
					{},
					h("p", { class: "eyebrow" }, "Account"),
					h("h1", {}, "Models and sign-ins"),
					h(
						"p",
						{ class: "lede" },
						"How this machine reaches its models and Relay. Keys and tokens stay in their files; this page only says they are there.",
					),
				),
			),
			h(
				"section",
				{ class: "split" },
				h(
					"div",
					{ class: "card stack" },
					h("h2", {}, "Relay"),
					setup.relay.signedIn
						? [
								h(
									"dl",
									{ class: "kv" },
									h("dt", {}, "account"),
									h("dd", { class: "mono" }, setup.relay.githubLogin ?? "signed in"),
									h("dt", {}, "server"),
									h("dd", { class: "mono" }, setup.relay.server),
									h("dt", {}, "since"),
									h("dd", {}, dateTime(setup.relay.since ? Date.parse(setup.relay.since) : undefined)),
								),
								h(
									"p",
									{ class: "muted", style: "font-size: 13px" },
									"Checks run in fresh sandboxes. Session counts and spend go to your account; code, file names and prompts never do.",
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
								h("div", {}, h("a", { class: "button primary", href: "#/setup" }, "Sign in from Get started")),
							],
				),
				h(
					"div",
					{ class: "card stack" },
					h("h2", {}, "Default model"),
					h("p", { class: "mono" }, setup.defaultModel ?? "not set"),
					setup.recommendedModels.length > 0
						? h(
								"select",
								{
									"aria-label": "Default model",
									onchange: (event: Event) => {
										const model = (event.target as HTMLSelectElement).value;
										api.post<PanelSetup>("setup/model", { model })
											.then(() => {
												toast(`New sessions start on ${model}.`);
												return refresh();
											})
											.catch((error: Error) => toast(error.message, "error"));
									},
								},
								setup.recommendedModels.map((model) => {
									const spec = `${model.provider}/${model.id}`;
									return h(
										"option",
										{ value: spec, selected: spec === setup?.defaultModel },
										`${model.name} · ${spec}`,
									);
								}),
							)
						: h("p", { class: "faint" }, "Sign in to a model provider to choose one."),
					h(
						"p",
						{ class: "faint", style: "font-size: 13px" },
						"Queue tiers (Decider, strong, fast) are set in settings under models.tiers.",
					),
				),
			),
			h(
				"section",
				{ class: "stack" },
				h("h2", {}, "Model providers"),
				h(
					"div",
					{ class: "card flush table-wrap" },
					h(
						"table",
						{},
						h(
							"thead",
							{},
							h("tr", {}, h("th", {}, "Provider"), h("th", {}, "State"), h("th", {}, "How"), h("th", {}, "")),
						),
						h(
							"tbody",
							{},
							[
								...connected,
								...setup.providers.filter((provider) => provider.recommended && !provider.connected),
							].map((provider) =>
								h(
									"tr",
									{},
									h(
										"td",
										{},
										h("div", { class: "title" }, provider.name),
										provider.notice ? h("div", { class: "sub" }, provider.notice) : null,
									),
									h(
										"td",
										{},
										h(
											"span",
											{ class: `status ${provider.connected ? "verified" : "queued"}` },
											provider.connected ? "connected" : "not connected",
										),
									),
									h("td", { class: "mono" }, provider.via ?? "—"),
									h(
										"td",
										{},
										provider.connected ? null : h("a", { class: "button", href: "#/setup" }, "Connect"),
									),
								),
							),
						),
					),
				),
			),
		);
	}

	return {
		element: root,
		title: "Account",
		load: refresh,
		onChange() {},
		dispose() {},
	};
}
