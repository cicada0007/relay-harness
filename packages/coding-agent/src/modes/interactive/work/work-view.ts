/**
 * THE TERMINAL'S WORK SCREENS (D-86): the first run, Home and what follows it, drawn in the terminal for SSH and for
 * machines without a screen, with the Relay window's logic, records and words (D-82, D-83).
 *
 * One full-screen view over the chat. Every screen has the design guide's five parts, top to bottom: the header, the
 * body, the prompt box where something is typed, the key hints and the status line. The same keys everywhere: Enter does
 * the highlighted thing, ↑ ↓ move, Tab goes to the chat and back, Esc goes back, s says where a line came from, ? lists
 * the keys. The chat underneath keeps everything it has; Tab on its empty prompt comes back here.
 */

import { type Component, type Focusable, getKeybindings, truncateToWidth, visibleWidth } from "@relay/tui";
import type { WorkContext, WorkKey, WorkRoute, WorkScreen } from "./kit.js";
import {
	headerLine,
	type KeyHint,
	keyHintsLine,
	look,
	SPINNER_FRAMES,
	SPINNER_MS,
	statusLine,
	WORK_MAX_WIDTH,
} from "./look.js";
import type { WorkPorts } from "./ports.js";

/** Makes the screen for a route. */
export type WorkScreens = (route: WorkRoute, params: Record<string, string>, context: WorkContext) => WorkScreen;

/** The keys every screen has, in the window's words for them. */
const COMMON_HELP: KeyHint[] = [
	{ key: "↑ ↓", does: "move between the choices" },
	{ key: "Enter", does: "do the highlighted thing" },
];

export class WorkView implements Component, Focusable {
	focused = false;
	private screen: WorkScreen;
	private route: WorkRoute;
	private helpOpen = false;
	private timers: NodeJS.Timeout[] = [];
	private spinnerTimer: NodeJS.Timeout | undefined;
	private frame = 0;
	private disposed = false;

	constructor(
		private readonly ports: WorkPorts,
		private readonly screens: WorkScreens,
		start: WorkRoute,
		params: Record<string, string> = {},
	) {
		this.route = start;
		this.screen = this.make(start, params);
		this.screen.open?.();
		this.tick();
	}

	/** The route on screen now. */
	current(): WorkRoute {
		return this.route;
	}

	go(route: WorkRoute, params: Record<string, string> = {}): void {
		if (this.disposed) return;
		this.leave();
		this.route = route;
		this.helpOpen = false;
		this.screen = this.make(route, params);
		this.screen.open?.();
		this.tick();
		this.ports.requestRender();
	}

	/** Stops every timer the screens started; nothing runs once the view is gone. */
	dispose(): void {
		this.disposed = true;
		this.leave();
	}

	invalidate(): void {}

	render(width: number): string[] {
		const size = Math.max(20, Math.min(width, WORK_MAX_WIDTH));
		const header = this.screen.header();
		const top = [headerLine(header, size), ""];
		// The status line ends in `? keys`, so the hints are the screen's own, at most five.
		const hints = this.helpOpen ? [{ key: "Esc", does: "close" }] : this.screen.hints();
		const status = this.screen.status?.() ?? {};
		const bottom = ["", keyHintsLine(hints, size), statusLine(status, size)];
		const body = this.helpOpen ? { lines: this.helpLines(size) } : this.screen.body(size);
		const rows = Math.max(top.length + bottom.length + 1, this.ports.rows());
		const room = rows - top.length - bottom.length;
		const lines = fitBody(body.lines, room, body.focus);
		return [...top, ...lines, ...Array.from({ length: room - lines.length }, () => ""), ...bottom].map((line) =>
			pad(truncateToWidth(line, size, ""), size),
		);
	}

	handleInput(data: string): void {
		const keys = getKeybindings();
		if (this.helpOpen) {
			if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "app.shortcuts")) {
				this.helpOpen = false;
				this.ports.requestRender();
			}
			return;
		}
		const field = this.screen.field?.();
		if (keys.matches(data, "app.work.toggle")) {
			this.ports.toChat(field?.value || undefined);
			return;
		}
		if (keys.matches(data, "app.clear")) {
			this.ports.toChat();
			return;
		}
		if (keys.matches(data, "app.exit") && !field?.value) {
			this.ports.exit();
			return;
		}
		const key: WorkKey | undefined = keys.matches(data, "tui.select.up")
			? "up"
			: keys.matches(data, "tui.select.down")
				? "down"
				: keys.matches(data, "tui.select.confirm")
					? "enter"
					: keys.matches(data, "tui.select.cancel")
						? "escape"
						: undefined;
		if (key) {
			if (!this.screen.key(key) && key === "escape") {
				const back = this.screen.back?.();
				if (back) this.go(back);
			}
			this.ports.requestRender();
			return;
		}
		if (field) {
			field.input.handleInput(data);
			this.ports.requestRender();
			return;
		}
		if (keys.matches(data, "app.shortcuts")) {
			this.helpOpen = true;
			this.ports.requestRender();
			return;
		}
		if (keys.matches(data, "app.work.source")) {
			this.screen.key("source");
			this.ports.requestRender();
			return;
		}
		if (keys.matches(data, "app.work.board")) {
			this.screen.key("board");
			this.ports.requestRender();
		}
	}

	private helpLines(width: number): string[] {
		const back = this.screen.back?.();
		const keys: KeyHint[] = [
			...COMMON_HELP,
			...(back ? [{ key: "Esc", does: "go back" }] : []),
			...(this.screen.help?.() ?? []),
			{ key: "Tab", does: "go to the chat, and back" },
			{ key: "?", does: "show or hide these keys" },
		];
		const size = Math.max(...keys.map((each) => visibleWidth(each.key))) + 3;
		return [
			look.bold(look.fg("Keys on this screen")),
			"",
			...keys.map((each) =>
				truncateToWidth(
					`   ${look.fg(each.key)}${" ".repeat(size - visibleWidth(each.key))}${look.muted(each.does)}`,
					width,
					"",
				),
			),
		];
	}

	private make(route: WorkRoute, params: Record<string, string>): WorkScreen {
		const context: WorkContext = {
			api: this.ports.api,
			ports: this.ports,
			go: (next, nextParams) => this.go(next, nextParams),
			update: () => {
				if (!this.disposed) this.ports.requestRender();
			},
			spinner: () => SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length] ?? SPINNER_FRAMES[0],
			every: (ms, fn) => {
				const timer = setInterval(fn, ms);
				timer.unref?.();
				this.timers.push(timer);
			},
			now: () => (this.ports.now ?? Date.now)(),
		};
		return this.screens(route, params, context);
	}

	private leave(): void {
		for (const timer of this.timers) clearInterval(timer);
		this.timers = [];
		if (this.spinnerTimer) clearInterval(this.spinnerTimer);
		this.spinnerTimer = undefined;
		this.screen.close?.();
	}

	/** The spinner turns only while the screen says something runs: nothing else on a screen moves. */
	private tick(): void {
		if (this.spinnerTimer) return;
		this.spinnerTimer = setInterval(() => {
			if (!this.screen.busy?.()) return;
			this.frame++;
			this.ports.requestRender();
		}, SPINNER_MS);
		this.spinnerTimer.unref?.();
	}
}

/** The body cut to the room there is, keeping the focused line in sight, with what was cut said as `… N more`. */
function fitBody(lines: string[], room: number, focus = 0): string[] {
	if (lines.length <= room) return lines;
	const keep = Math.max(1, room - 1);
	const start = Math.max(0, Math.min(focus - Math.floor(keep / 2), lines.length - keep));
	const shown = lines.slice(start, start + keep);
	const hidden = lines.length - shown.length;
	return [...shown, look.muted(`   … ${hidden} more`)];
}

function pad(line: string, width: number): string {
	return line + " ".repeat(Math.max(0, width - visibleWidth(line)));
}
