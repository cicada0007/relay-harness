/**
 * Whether a sign-in on this machine can count on a browser (LOGIN_BUILD §2.2, PROV-06).
 *
 * WHY IT MATTERS. A browser sign-in opens a page here and waits for it here. Over SSH that page opens on the far
 * machine's screen, or nowhere; in CI there is nobody to look at it; on a Linux box with no display there is no browser
 * at all. A device code is entered on any device instead, so where one exists it is offered first, and where none
 * exists (Claude) the screen says so and offers an API key rather than a page nobody will see.
 *
 * Read from the environment only: no probe, no process started, nothing asked of the network. It errs towards "no
 * browser", because the cost of that mistake is a sign-in list in another order, and `/login` still offers every row.
 */

/** Why this machine has no browser a sign-in can use. */
export type NoBrowserReason = "ssh" | "ci" | "no-display";

/** The machine's own reason, or the person asked for a device code (`/login --device`). */
export type NoBrowser = NoBrowserReason | "asked";

/**
 * The variables CI services set. `CI` covers most of them; the rest are the services that do not set it, or not
 * everywhere. `CI=false` and `CI=0` are how people switch it off locally, and read as unset.
 */
export const CI_VARIABLES = [
	"CI",
	"CONTINUOUS_INTEGRATION",
	"GITHUB_ACTIONS",
	"GITLAB_CI",
	"BUILDKITE",
	"CIRCLECI",
	"TRAVIS",
	"TF_BUILD",
	"JENKINS_URL",
	"CODEBUILD_BUILD_ID",
	"BITBUCKET_BUILD_NUMBER",
	"TEAMCITY_VERSION",
] as const;

function isSet(value: string | undefined): boolean {
	if (value === undefined) return false;
	const normalized = value.trim().toLowerCase();
	return normalized !== "" && normalized !== "false" && normalized !== "0";
}

/** A CI run: nobody is at this terminal to read a code or look at a page. */
export function isCiRun(env: NodeJS.ProcessEnv = process.env): boolean {
	return CI_VARIABLES.some((name) => isSet(env[name]));
}

/**
 * A remote shell. SSH_CONNECTION and SSH_CLIENT are set by sshd for every session; SSH_TTY only when it allocated a
 * terminal; MOSH_CONNECTION where the clipboard code already reads it. A tmux started over SSH keeps them, which is the
 * right answer: its panes are still read from afar.
 */
export function isRemoteShell(env: NodeJS.ProcessEnv = process.env): boolean {
	return isSet(env.SSH_CONNECTION) || isSet(env.SSH_CLIENT) || isSet(env.SSH_TTY) || isSet(env.MOSH_CONNECTION);
}

/**
 * Why a sign-in here cannot count on a browser, or undefined when it can.
 *
 * SSH first: it is the case a person is actually at, and it holds on a Mac or a Linux desktop reached from afar, where a
 * display exists but is not theirs. CI next. Then a Unix without X or Wayland, which is where `xdg-open` has nothing to
 * open. macOS and Windows always have a browser to open locally. Termux has none of the display variables but opens
 * links through Android, so it is not counted.
 */
export function detectNoBrowser(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): NoBrowserReason | undefined {
	if (isRemoteShell(env)) return "ssh";
	if (isCiRun(env)) return "ci";
	if (platform === "darwin" || platform === "win32") return undefined;
	if (isSet(env.TERMUX_VERSION)) return undefined;
	if (isSet(env.DISPLAY) || isSet(env.WAYLAND_DISPLAY)) return undefined;
	return "no-display";
}

/** Why no browser, as the end of a sentence: "This is an SSH session, so no browser opens here." */
export function describeNoBrowser(reason: NoBrowser): string {
	switch (reason) {
		case "ssh":
			return "This is an SSH session, so no browser opens here.";
		case "ci":
			return "This looks like a CI run, so no browser opens here.";
		case "no-display":
			return "This machine has no display, so no browser opens here.";
		case "asked":
			return "You asked for a device-code sign-in.";
	}
}
