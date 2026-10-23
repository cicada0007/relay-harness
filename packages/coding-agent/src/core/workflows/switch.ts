/**
 * SAVED WORKFLOWS (D-97): the switch.
 *
 * A workflow is a plan saved in the repository (`.relay/workflows/<name>.yaml`) that Relay runs again: on a schedule,
 * when issues get a label, or when a person asks. Each run becomes an ordinary queue plan. A task of the queue may build
 * on several tasks, not just one.
 *
 * It is built switched off. With it off there is no `relay workflow` command, no `/workflow` in the chat, nothing on the
 * panel, no workflow file is read, nothing is scheduled, and `--after` takes one task as before.
 *
 * `RELAY_WORKFLOWS=1` turns it on and `=0` off; unset takes `WORKFLOWS_DEFAULT`, which is false. A scheduled workflow
 * fires from Relay's background service, so that process needs the switch too.
 */

/** What the switch is when RELAY_WORKFLOWS does not say. Off until the founders turn it on. */
export const WORKFLOWS_DEFAULT = false;

export const WORKFLOWS_ENV = "RELAY_WORKFLOWS";

/** Whether saved workflows exist in this process: RELAY_WORKFLOWS, else WORKFLOWS_DEFAULT. */
export function workflowsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[WORKFLOWS_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return WORKFLOWS_DEFAULT;
}

/**
 * The tasks `--after` names: one, or with the switch on several, as repeated flags or one list (`t0001,t0002`). Off,
 * more than one is refused in the words `--after` always had.
 */
export function afterIds(
	values: readonly string[] | string | undefined,
	enabled = workflowsEnabled(),
): string[] | undefined {
	const given = values === undefined ? [] : typeof values === "string" ? [values] : values;
	const ids = [
		...new Set(
			given
				.flatMap((value) => value.split(","))
				.map((id) => id.trim())
				.filter(Boolean),
		),
	];
	if (given.length === 0) return undefined;
	if (ids.length === 0) throw new Error("--after needs the id of a task to build on.");
	if (ids.length > 1 && !enabled) {
		throw new Error("A task builds on one task: give one --after.");
	}
	return ids;
}
