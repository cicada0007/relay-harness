/** This machine: its daemons, the queue runs working its repositories, what their history takes, and provider waits. */

import type { PanelDaemon, PanelFleet } from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { confirmButton, h, replace, statusChip } from "../dom.js";
import { ago, bytes, DASH, dateTime, duration, until } from "../format.js";
import { act, flag, kv, pageHead, section, table, tile } from "../ui.js";
import type { View } from "./types.js";

export function fleetView(): View {
	const root = h("div", { class: "content" });
	let fleet: PanelFleet | undefined;

	async function refresh(): Promise<void> {
		fleet = await api.get<PanelFleet>("fleet");
		render();
	}

	function render(): void {
		if (!fleet) return;
		const current = fleet.daemons.filter((daemon) => daemon.status === "current");
		replace(
			root,
			pageHead(
				"Fleet",
				fleet.machine.hostname,
				"One machine: the panel runs on it and reads only it. A view across machines comes with the hosted control plane.",
			),
			h(
				"div",
				{ class: "tiles" },
				tile(
					"Queue runs",
					String(fleet.queueRuns.length),
					fleet.queueRuns.length ? "working a repository now" : "none running",
					null,
				),
				tile("Daemons", String(current.length), `${fleet.daemons.length - current.length} stale or unreachable`),
				tile("Capacity", `${fleet.capacity.concurrentTasksPerRun} task`, "per queue run, one repository per run"),
				tile(
					"History on disk",
					bytes(fleet.disk.reduce((sum, place) => sum + place.bytes, 0)),
					"runs, sessions, worktrees and learning",
				),
			),
			kv([
				["relay", fleet.machine.relayVersion],
				["node", fleet.machine.nodeVersion],
				["platform", `${fleet.machine.platform}, ${fleet.machine.cpus} cores`],
			]),
			section(
				"Queue runs",
				table(
					[
						{
							label: "Repository",
							cell: (run: PanelFleet["queueRuns"][number]) =>
								h("a", { class: "title", href: `#/${queuePath(run.queueKey)}` }, run.queueName),
						},
						{ label: "Process", class: "mono", cell: (run) => `pid ${run.pid}` },
						{
							label: "Heartbeat",
							cell: (run) =>
								run.responding
									? `${ago(run.heartbeatAt)}`
									: flag("warn", `silent since ${ago(run.heartbeatAt)}`),
						},
						{
							label: "Run",
							cell: (run) =>
								run.runId
									? h(
											"a",
											{ href: `#/${queuePath(run.queueKey)}/runs/${encodeURIComponent(run.runId)}` },
											`started ${ago(run.startedAt)}`,
										)
									: DASH,
						},
						{
							label: "Until",
							class: "num",
							cell: (run) =>
								run.until ? `${dateTime(run.until)} (${until(run.until)})` : "the backlog is done",
						},
						{
							label: "",
							cell: (run) =>
								h(
									"div",
									{ class: "row" },
									h(
										"button",
										{
											type: "button",
											class: "quiet",
											title: "Pause its queue: the running attempt stops at the end of its turn, and resumes on the next run",
											onclick: () =>
												act(
													() =>
														api.post(`${queuePath(run.queueKey)}/pause`, {
															reason: "paused from the Fleet page",
														}),
													`Pausing ${run.queueName}: its attempt stops at the end of its turn.`,
													refresh,
												),
										},
										"Pause",
									),
									confirmButton("Stop", "Click again to stop", () =>
										act(
											() => api.post(`${queuePath(run.queueKey)}/stop`),
											`Stopping ${run.queueName}. Its attempt goes back to the queue.`,
											refresh,
										),
									),
								),
						},
					],
					fleet.queueRuns,
					{ empty: "No queue run is working a repository." },
				),
			),
			section(
				"Daemons",
				h(
					"p",
					{ class: "muted" },
					"Background processes that keep interactive sessions alive after a terminal closes. Restarting one resumes its sessions from their checkpoints.",
				),
				fleet.daemonsNote ? h("p", { class: "notice" }, fleet.daemonsNote) : null,
				table(
					[
						{
							label: "Socket",
							cell: (daemon: PanelDaemon) => [
								h("div", { class: "mono small" }, daemon.socketPath),
								daemon.isDefault ? h("div", { class: "sub" }, "default") : null,
							],
						},
						{ label: "State", cell: (daemon) => daemonState(daemon) },
						{ label: "Version", class: "mono", cell: (daemon) => daemon.version ?? DASH },
						{
							label: "Up",
							class: "num",
							cell: (daemon) =>
								daemon.uptimeSeconds === undefined ? DASH : duration(daemon.uptimeSeconds * 1000),
						},
						{
							label: "Sessions",
							class: "num",
							cell: (daemon) => (daemon.sessionCount === undefined ? DASH : String(daemon.sessionCount)),
						},
						{ label: "Process", class: "mono", cell: (daemon) => (daemon.pid ? `pid ${daemon.pid}` : DASH) },
						{
							label: "",
							cell: (daemon) =>
								daemon.status === "current"
									? h(
											"div",
											{ class: "row" },
											confirmButton(
												"Restart",
												"Click again to restart",
												() =>
													act(
														() => api.post("fleet/daemons/restart", { socketPath: daemon.socketPath }),
														"Restarting. Sessions resume from their checkpoints.",
														refresh,
													),
												"",
											),
											confirmButton("Shut down", "Click again to shut down", () =>
												act(
													() => api.post("fleet/daemons/shutdown", { socketPath: daemon.socketPath }),
													"Shutting down.",
													refresh,
												),
											),
										)
									: null,
						},
					],
					fleet.daemons,
					{ empty: "No daemon is running." },
				),
			),
			section(
				"Waiting on a provider",
				h(
					"p",
					{ class: "muted" },
					"Runs that stopped on a provider's usage limit. Their tasks went back to the queue without spending an attempt.",
				),
				table(
					[
						{ label: "Repository", cell: (wait: PanelFleet["providerWaits"][number]) => wait.queueName },
						{ label: "When", class: "num", cell: (wait) => dateTime(wait.at) },
						{ label: "What the provider said", class: "small", cell: (wait) => wait.message },
						{
							label: "Lifts",
							class: "num",
							cell: (wait) => (wait.retryAt ? `${dateTime(wait.retryAt)} (${until(wait.retryAt)})` : "not said"),
						},
					],
					fleet.providerWaits,
					{ empty: "No run has stopped on a usage limit recently." },
				),
			),
			section(
				"Disk",
				table(
					[
						{ label: "What", cell: (place: PanelFleet["disk"][number]) => place.label },
						{ label: "Where", class: "mono small", cell: (place) => place.path },
						{ label: "Size", class: "num", cell: (place) => bytes(place.bytes) },
					],
					fleet.disk,
				),
				h(
					"p",
					{ class: "faint small" },
					"Old runs and sessions are removed by the retention period in ",
					h("a", { href: "#/policies" }, "Budgets & Policies"),
					".",
				),
			),
		);
	}

	return {
		element: root,
		title: "Fleet",
		load: refresh,
		onChange() {
			void refresh();
		},
		dispose() {},
	};
}

function daemonState(daemon: PanelDaemon): HTMLElement {
	switch (daemon.status) {
		case "current":
			return statusChip("running", "running");
		case "stale":
			return flag("warn", "older build");
		case "unreachable":
			return flag("warn", "not answering");
		default:
			return flag("none", "leftover socket");
	}
}
