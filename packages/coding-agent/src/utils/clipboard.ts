import { isInsideTmux, wrapTmuxPassthrough } from "@relay/tui";
import { execSync, spawn } from "child_process";
import { platform } from "os";
import { isWaylandSession } from "./clipboard-image.js";
import { clipboard } from "./clipboard-native.js";

type NativeClipboardExecOptions = {
	input: string;
	timeout: number;
	stdio: ["pipe", "ignore", "ignore"];
};

function copyToX11Clipboard(options: NativeClipboardExecOptions): void {
	try {
		execSync("xclip -selection clipboard", options);
	} catch {
		execSync("xsel --clipboard --input", options);
	}
}

const MAX_OSC52_ENCODED_LENGTH = 100_000;

function isRemoteSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.MOSH_CONNECTION);
}

function emitOsc52(text: string): boolean {
	const encoded = Buffer.from(text).toString("base64");
	if (encoded.length > MAX_OSC52_ENCODED_LENGTH) {
		return false;
	}
	const sequence = `\x1b]52;c;${encoded}\x07`;
	// Inside tmux, an unwrapped OSC 52 stops at tmux; its passthrough carries it to the terminal.
	process.stdout.write(isInsideTmux() ? wrapTmuxPassthrough(sequence) : sequence);
	return true;
}

/** tmux's own buffer, which `-w` also hands to the outer terminal's clipboard when tmux is set up to. */
function copyToTmuxBuffer(text: string): boolean {
	if (!isInsideTmux()) return false;
	try {
		execSync("tmux load-buffer -w -", { input: text, timeout: 5000, stdio: ["pipe", "ignore", "ignore"] });
		return true;
	} catch {
		return false;
	}
}

/**
 * Where a copy went: the system clipboard of this machine, or only the escape sequence (OSC 52) that asks the terminal
 * to set its own. Over SSH the second is the one that reaches the person's clipboard, and whether their terminal
 * honours it cannot be known from here, so a caller that tells the person should say which.
 */
export type ClipboardTarget = "system" | "tmux" | "terminal";

/** Where a copy went, in the words the toast uses (M07 §05). */
export function describeClipboardTarget(target: ClipboardTarget): string {
	return target === "system" ? "system clipboard" : target === "tmux" ? "tmux buffer" : "OSC 52";
}

/** The toast after a copy: "copied 42 lines · system clipboard". */
export function describeCopy(text: string, target: ClipboardTarget): string {
	const lines = text.length === 0 ? 0 : text.replace(/\n$/, "").split("\n").length;
	return `copied ${lines} ${lines === 1 ? "line" : "lines"} · ${describeClipboardTarget(target)}`;
}

/**
 * Asks the terminal to set its own clipboard (OSC 52), and nothing else. For a copy nobody pressed a key for, over SSH:
 * this machine's clipboard is then the far machine's desktop, not the person's. Throws when the text is too long.
 */
export async function copyToTerminalClipboard(text: string): Promise<ClipboardTarget> {
	if (!emitOsc52(text)) {
		throw new Error("Failed to copy to clipboard");
	}
	return "terminal";
}

export async function copyToClipboard(text: string): Promise<ClipboardTarget> {
	let copied = false;

	const p = platform();

	// Prefer direct clipboard writes. Emitting OSC 52 first can make terminals
	// write the same native clipboard concurrently with the addon, and very large
	// OSC 52 payloads can desynchronize terminal rendering.
	//
	// On Linux, skip the native addon. The underlying `clipboard-rs` crate is
	// X11-only and does not retain selection ownership after `set_text`
	// resolves, so on Wayland-only compositors (Hyprland, Niri, ...) and even
	// some X11 sessions the call resolves successfully without populating the
	// clipboard. The platform tools below (wl-copy, xclip, xsel) properly
	// daemonize and keep ownership.
	try {
		if (clipboard && p !== "linux") {
			await clipboard.setText(text);
			copied = true;
		}
	} catch {
		// Fall through to platform-specific clipboard tools.
	}

	const remote = isRemoteSession();
	if (copied && !remote) {
		return "system";
	}

	const options: NativeClipboardExecOptions = { input: text, timeout: 5000, stdio: ["pipe", "ignore", "ignore"] };

	if (!copied) {
		try {
			if (p === "darwin") {
				execSync("pbcopy", options);
				copied = true;
			} else if (p === "win32") {
				execSync("clip", options);
				copied = true;
			} else {
				// Linux. Try Termux, Wayland, or X11 clipboard tools.
				if (process.env.TERMUX_VERSION) {
					try {
						execSync("termux-clipboard-set", options);
						copied = true;
					} catch {
						// Fall back to Wayland or X11 tools.
					}
				}

				if (!copied) {
					const hasWaylandDisplay = Boolean(process.env.WAYLAND_DISPLAY);
					const hasX11Display = Boolean(process.env.DISPLAY);
					const isWayland = isWaylandSession();
					if (isWayland && hasWaylandDisplay) {
						try {
							// Verify wl-copy exists (spawn errors are async and won't be caught)
							execSync("which wl-copy", { stdio: "ignore" });
							// wl-copy with execSync hangs due to fork behavior; use spawn instead
							const proc = spawn("wl-copy", [], { stdio: ["pipe", "ignore", "ignore"] });
							proc.stdin.on("error", () => {
								// Ignore EPIPE errors if wl-copy exits early
							});
							proc.stdin.write(text);
							proc.stdin.end();
							proc.unref();
							copied = true;
						} catch {
							if (hasX11Display) {
								copyToX11Clipboard(options);
								copied = true;
							}
						}
					} else if (hasX11Display) {
						copyToX11Clipboard(options);
						copied = true;
					}
				}
			}
		} catch {
			// Fall through to OSC 52 fallback.
		}
	}

	// The chain (M07 §05): the native tool, then tmux's buffer, then OSC 52. Over SSH the native tool is the far
	// machine's, so the copy goes on to the tmux buffer or OSC 52 as well.
	if ((remote || !copied) && copyToTmuxBuffer(text)) {
		return "tmux";
	}

	if (remote || !copied) {
		if (emitOsc52(text)) {
			return "terminal";
		}
	}

	if (!copied) {
		throw new Error("Failed to copy to clipboard");
	}
	return "system";
}
