/**
 * THE SWITCH FOR GITHUB TASKS (D-102): an issue assigned to Relay, or a comment saying `@relay` on it, handed to this
 * machine by relayevals.com's GitHub App, worked here, and answered with a pull request.
 *
 * `RELAY_GITHUB_TASKS=1` turns it on and `=0` off; unset takes GITHUB_TASKS_DEFAULT, which is false. It is read by the
 * process that syncs with relayevals.com (`relay remote run`), so it goes in that process's environment.
 *
 * Off, nothing a person sees or pays for changes: the snapshot carries no `github` block, so relayevals.com never sends
 * this machine an issue; a `github.issue` command that arrives anyway is refused with one sentence and nothing is read,
 * cloned, queued or written; and no `github-tasks.json` is read or written.
 */

/** What the switch is when RELAY_GITHUB_TASKS does not say. Off until the founders turn it on. */
export const GITHUB_TASKS_DEFAULT = false;

export const GITHUB_TASKS_ENV = "RELAY_GITHUB_TASKS";

/** Whether this machine takes GitHub tasks: RELAY_GITHUB_TASKS, else GITHUB_TASKS_DEFAULT. */
export function githubTasksEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[GITHUB_TASKS_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return GITHUB_TASKS_DEFAULT;
}

/** What a machine with the switch off answers a `github.issue` command. */
export const GITHUB_TASKS_OFF_MESSAGE = `This machine does not take GitHub tasks. Turn them on with ${GITHUB_TASKS_ENV}=1 in the environment of its sync.`;
