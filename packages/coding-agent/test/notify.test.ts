import type { TerminalFocus } from "@relay/tui";
import { describe, expect, it, vi } from "vitest";
import {
	AwayTracker,
	formatAwayDuration,
	formatNotification,
	formatWindowTitle,
	Notifier,
	type NotifyTransport,
	osc9,
	osc777,
	pickNotifyTransport,
	TitleWriter,
	tmuxPassthrough,
} from "../src/core/notify/index.js";

const MINUTE = 60_000;

function clock(start = 1_000_000) {
	let now = start;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("sequences", () => {
	it("builds OSC 9 and OSC 777 with one printable line", () => {
		expect(osc9("relay · #230 needs your answer")).toBe("\x1b]9;relay · #230 needs your answer\x07");
		expect(osc777("re;lay", "line\nbreak")).toBe("\x1b]777;notify;re,lay;line break\x07");
	});

	it("wraps for tmux passthrough with every ESC doubled", () => {
		expect(tmuxPassthrough("\x1b]9;hi\x07")).toBe("\x1bPtmux;\x1b\x1b]9;hi\x07\x1b\\");
	});
});

describe("transport, picked per terminal", () => {
	it("uses OSC 9 for iTerm2, WezTerm, Ghostty and kitty", () => {
		expect(pickNotifyTransport({ TERM_PROGRAM: "iTerm.app" }).desktop).toBe("osc9");
		expect(pickNotifyTransport({ TERM_PROGRAM: "WezTerm" }).desktop).toBe("osc9");
		expect(pickNotifyTransport({ TERM_PROGRAM: "ghostty" }).desktop).toBe("osc9");
		expect(pickNotifyTransport({ TERM: "xterm-kitty" }).desktop).toBe("osc9");
	});

	it("uses OSC 777 for foot, urxvt and VTE, and the bell alone for Apple Terminal", () => {
		expect(pickNotifyTransport({ TERM: "foot" }).desktop).toBe("osc777");
		expect(pickNotifyTransport({ TERM: "rxvt-unicode-256color" }).desktop).toBe("osc777");
		expect(pickNotifyTransport({ VTE_VERSION: "7600" }).desktop).toBe("osc777");
		expect(pickNotifyTransport({ TERM_PROGRAM: "Apple_Terminal" })).toEqual({
			bell: true,
			desktop: "none",
			tmux: false,
		});
	});

	it("reads the outer terminal inside tmux and wraps for passthrough", () => {
		expect(
			pickNotifyTransport({ TMUX: "/tmp/tmux-1/default,1,0", TERM_PROGRAM: "tmux", LC_TERMINAL: "iTerm2" }),
		).toEqual({
			bell: true,
			desktop: "osc9",
			tmux: true,
		});
		expect(pickNotifyTransport({ TMUX: "/tmp/t,1,0", TERM_PROGRAM: "tmux" }).desktop).toBe("osc9");
	});

	it("honours RELAY_NOTIFY", () => {
		expect(pickNotifyTransport({ RELAY_NOTIFY: "off", TERM_PROGRAM: "iTerm.app" })).toEqual({
			bell: false,
			desktop: "none",
			tmux: false,
		});
		expect(pickNotifyTransport({ RELAY_NOTIFY: "osc777" }).desktop).toBe("osc777");
	});
});

describe("notification text names the task and the agent", () => {
	it("matches the M03 examples", () => {
		expect(
			formatNotification({
				kind: "needs-answer",
				task: "#230",
				agent: "claude",
				question: "UTC or the viewer's timezone?",
			}),
		).toBe(`relay · #230 needs your answer (claude): "UTC or the viewer's timezone?"`);
		expect(
			formatNotification({ kind: "proven", task: "PR #231", agent: "codex", level: "L2", detail: "14 passed" }),
		).toBe("relay · PR #231 proven L2 (codex) · 14 passed");
	});
});

describe("Notifier", () => {
	const iterm: NotifyTransport = { bell: true, desktop: "osc9", tmux: false };

	function make(focus: TerminalFocus, transport = iterm, c = clock()) {
		const writes: string[] = [];
		const away = new AwayTracker({ now: c.now });
		away.setFocus(focus);
		const phone = vi.fn();
		const notifier = new Notifier({
			write: (data) => writes.push(data),
			transport,
			focus: () => focus,
			away,
			onPhonePush: phone,
		});
		return { notifier, writes, phone, away, c };
	}

	it("rings the bell and sends the desktop notice while unfocused", () => {
		const { notifier, writes } = make("unfocused");
		const result = notifier.notify({ kind: "proven", task: "PR #231", agent: "codex", level: "L2" });
		expect(result).toMatchObject({ sent: true, bell: true, desktop: true });
		expect(writes).toEqual(["\x07\x1b]9;relay · PR #231 proven L2 (codex)\x07"]);
	});

	it("only rings the bell while focused", () => {
		const { notifier, writes } = make("focused");
		notifier.notify({ kind: "stopped", task: "#224", agent: "claude", detail: "needs a package" });
		expect(writes).toEqual(["\x07"]);
	});

	it("notifies once per transition, and again after the task moves on", () => {
		const { notifier, writes } = make("unfocused");
		notifier.notify({ kind: "needs-answer", task: "#230" });
		notifier.notify({ kind: "needs-answer", task: "#230" });
		expect(writes).toHaveLength(1);
		notifier.observe("#230", "running");
		notifier.notify({ kind: "needs-answer", task: "#230" });
		expect(writes).toHaveLength(2);
	});

	it("wraps the desktop notice for tmux, and uses OSC 777 where that is the terminal's", () => {
		const tmux = make("unfocused", { bell: true, desktop: "osc9", tmux: true });
		tmux.notifier.notify({ kind: "proven", task: "#231" });
		expect(tmux.writes[0]).toBe("\x07\x1bPtmux;\x1b\x1b]9;relay · #231 proven\x07\x1b\\");
		const foot = make("unfocused", { bell: true, desktop: "osc777", tmux: false });
		foot.notifier.notify({ kind: "limit-reached", task: "#224", agent: "claude", detail: "Claude resets 21:00" });
		expect(foot.writes[0]).toBe("\x07\x1b]777;notify;relay;#224 limit reached (claude) · Claude resets 21:00\x07");
	});

	it("with no focus reports, sends the desktop notice only after 3 idle minutes", () => {
		const { notifier, writes, c } = make("unknown");
		notifier.notify({ kind: "proven", task: "#1" });
		expect(writes[0]).toBe("\x07");
		c.advance(3 * MINUTE);
		notifier.notify({ kind: "proven", task: "#2" });
		expect(writes[1]).toContain("\x1b]9;");
	});

	it("calls the phone push hook after 3 minutes away", () => {
		const { notifier, phone, c } = make("unfocused");
		notifier.notify({ kind: "proven", task: "#1" });
		expect(phone).not.toHaveBeenCalled();
		c.advance(3 * MINUTE);
		notifier.notify({ kind: "proven", task: "#2", agent: "codex" });
		expect(phone).toHaveBeenCalledWith("relay · #2 proven (codex)", expect.objectContaining({ task: "#2" }));
	});
});

describe("AwayTracker: the While you were away trigger", () => {
	it("fires on focus-in after 3+ minutes unfocused, with what happened meanwhile", () => {
		const c = clock();
		const away = new AwayTracker({ now: c.now });
		const onReturn = vi.fn();
		away.onReturn(onReturn);
		away.setFocus("focused");
		away.setFocus("unfocused");
		away.record("proven");
		away.record("needs-answer");
		away.record("stopped");
		c.advance(42 * MINUTE);
		away.setFocus("focused");
		expect(onReturn).toHaveBeenCalledWith({
			awayMs: 42 * MINUTE,
			since: 1_000_000,
			proven: 1,
			needsYou: 1,
			stopped: 1,
			limitReached: 0,
		});
		expect(formatAwayDuration(42 * MINUTE)).toBe("42m");
		expect(formatAwayDuration(65 * MINUTE)).toBe("1h 5m");
	});

	it("does not fire for a short look away", () => {
		const c = clock();
		const away = new AwayTracker({ now: c.now });
		const onReturn = vi.fn();
		away.onReturn(onReturn);
		away.setFocus("focused");
		away.setFocus("unfocused");
		c.advance(2 * MINUTE);
		away.setFocus("focused");
		expect(onReturn).not.toHaveBeenCalled();
	});

	it("without focus reports, fires on the first key after 3 idle minutes", () => {
		const c = clock();
		const away = new AwayTracker({ now: c.now });
		const onReturn = vi.fn();
		away.onReturn(onReturn);
		c.advance(MINUTE);
		away.noteKey();
		expect(onReturn).not.toHaveBeenCalled();
		c.advance(5 * MINUTE);
		away.noteKey();
		expect(onReturn).toHaveBeenCalledWith(expect.objectContaining({ awayMs: 5 * MINUTE }));
	});
});

describe("window title", () => {
	it("shows counts, drops zeros, never animates", () => {
		expect(formatWindowTitle("scriptonia")).toBe("scriptonia — relay");
		expect(formatWindowTitle("scriptonia", { working: 1 })).toBe("1 working — scriptonia — relay");
		expect(formatWindowTitle("scriptonia", { needYou: 2, working: 1 })).toBe(
			"2 need you · 1 working — scriptonia — relay",
		);
	});

	it("says one task asking in the singular (M01, M02)", () => {
		expect(formatWindowTitle("scriptonia", { needYou: 1, working: 2 })).toBe(
			"1 needs you · 2 working — scriptonia — relay",
		);
	});

	it("is written only when a count changes, with motion off too (K15)", () => {
		const setTitle = vi.fn();
		const writer = new TitleWriter({ setTitle });
		writer.update("scriptonia", { working: 1 });
		writer.update("scriptonia", { working: 1 });
		writer.update("scriptonia", { working: 0 });
		expect(setTitle.mock.calls.map((call) => call[0])).toEqual([
			"1 working — scriptonia — relay",
			"scriptonia — relay",
		]);
		writer.update("scriptonia", { working: 2 });
		expect(setTitle).toHaveBeenCalledTimes(3);
	});
});
