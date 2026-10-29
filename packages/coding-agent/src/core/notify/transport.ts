/**
 * Which desktop-notification sequence a terminal understands (M03 transport chain).
 *
 * Support varies, so the choice is per terminal:
 * - OSC 9: iTerm2, WezTerm, Ghostty, kitty;
 * - OSC 777: foot, urxvt, VTE terminals (GNOME Terminal, Tilix, Terminator);
 * - none: Apple Terminal and anything unknown, which get the bell only.
 *
 * Inside tmux, TERM_PROGRAM names tmux, so the outer terminal is read from what
 * survives into the pane (LC_TERMINAL, KITTY_WINDOW_ID, WEZTERM_PANE, …) and
 * the sequence is wrapped for passthrough. An unknown outer terminal inside
 * tmux gets OSC 9: terminals that do not know it ignore it.
 *
 * RELAY_NOTIFY overrides the choice: osc9, osc777, bell (bell only) or off.
 */

export type DesktopTransport = "osc9" | "osc777" | "none";

export interface NotifyTransport {
	/** Ring BEL on each notification. False only with RELAY_NOTIFY=off. */
	bell: boolean;
	desktop: DesktopTransport;
	/** Wrap desktop sequences in tmux DCS passthrough. */
	tmux: boolean;
}

function outerTerminal(env: NodeJS.ProcessEnv): DesktopTransport | undefined {
	const program = env.TERM_PROGRAM ?? "";
	const lcTerminal = env.LC_TERMINAL ?? "";
	const term = env.TERM ?? "";
	if (program === "iTerm.app" || lcTerminal === "iTerm2") return "osc9";
	if (program === "WezTerm" || env.WEZTERM_PANE !== undefined) return "osc9";
	if (program === "ghostty" || env.GHOSTTY_RESOURCES_DIR !== undefined || term === "xterm-ghostty") return "osc9";
	if (env.KITTY_WINDOW_ID !== undefined || term === "xterm-kitty") return "osc9";
	if (term === "foot" || term.startsWith("foot-")) return "osc777";
	if (term.startsWith("rxvt")) return "osc777";
	if (env.VTE_VERSION !== undefined) return "osc777";
	if (program === "Apple_Terminal") return "none";
	return undefined;
}

export function pickNotifyTransport(env: NodeJS.ProcessEnv = process.env): NotifyTransport {
	const tmux = env.TMUX !== undefined && env.TMUX !== "";
	const override = (env.RELAY_NOTIFY ?? "").trim().toLowerCase();
	if (override === "off") return { bell: false, desktop: "none", tmux };
	if (override === "bell") return { bell: true, desktop: "none", tmux };
	if (override === "osc9" || override === "osc777") return { bell: true, desktop: override, tmux };
	const outer = outerTerminal(env);
	return { bell: true, desktop: outer ?? (tmux ? "osc9" : "none"), tmux };
}
