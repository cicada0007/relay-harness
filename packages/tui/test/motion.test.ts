import assert from "node:assert";
import { afterEach, describe, it } from "node:test";
import { Loader } from "../src/components/loader.js";
import {
	COUNTER_EVERY_TICKS,
	counterSlot,
	elapsedSlot,
	formatSilence,
	isPlainOutput,
	MOTION_TICK_MS,
	MotionClock,
	motionClock,
	resolveMotionMode,
	runningGlyph,
	SPINNER_FRAMES,
	STALL_AFTER_MS,
	setMotionMode,
	TIMER_EVERY_TICKS,
} from "../src/motion.js";
import { formatPlainLine, PlainStatusLog } from "../src/plain-log.js";
import { TUI } from "../src/tui.js";
import { VirtualTerminal } from "./virtual-terminal.js";

afterEach(() => setMotionMode("full"));

describe("motion mode precedence (M01: flag, env, config, OS)", () => {
	it("takes the flag first", () => {
		assert.deepStrictEqual(
			resolveMotionMode({ flag: "off", env: { RELAY_MOTION: "full" }, config: "full", osReduceMotion: () => false }),
			{ mode: "off", source: "flag" },
		);
	});
	it("then RELAY_MOTION", () => {
		assert.deepStrictEqual(resolveMotionMode({ env: { RELAY_MOTION: "Reduced" }, config: "off" }), {
			mode: "reduced",
			source: "env",
		});
	});
	it("then the config", () => {
		assert.deepStrictEqual(resolveMotionMode({ env: { RELAY_MOTION: "bogus" }, config: "off" }), {
			mode: "off",
			source: "config",
		});
	});
	it("then macOS Reduce motion, read only when nothing above decided", () => {
		let asked = 0;
		const os = () => {
			asked++;
			return true;
		};
		assert.deepStrictEqual(resolveMotionMode({ env: {}, osReduceMotion: os }), { mode: "reduced", source: "os" });
		resolveMotionMode({ env: {}, config: "full", osReduceMotion: os });
		assert.strictEqual(asked, 1);
	});
	it("defaults to full", () => {
		assert.deepStrictEqual(resolveMotionMode({ env: {} }), { mode: "full", source: "default" });
	});
});

describe("the one clock (M01)", () => {
	it("ticks at 100 ms, timers every 10th tick and counters every 5th", () => {
		assert.strictEqual(MOTION_TICK_MS, 100);
		assert.strictEqual(TIMER_EVERY_TICKS, 10);
		assert.strictEqual(COUNTER_EVERY_TICKS, 5);
		const clock = new MotionClock({ setInterval: () => 1, clearInterval: () => {} });
		const seen: { timers: number; counters: number; ticks: number } = { timers: 0, counters: 0, ticks: 0 };
		clock.subscribe((t) => {
			seen.ticks++;
			if (t.timers) seen.timers++;
			if (t.counters) seen.counters++;
		});
		for (let i = 0; i < 100; i++) clock.advance();
		assert.deepStrictEqual(seen, { ticks: 100, timers: 10, counters: 20 });
	});

	it("runs one interval for any number of rows, and stops when the last leaves", () => {
		let intervals = 0;
		let cleared = 0;
		const clock = new MotionClock({
			setInterval: () => {
				intervals++;
				return intervals;
			},
			clearInterval: () => {
				cleared++;
			},
		});
		const offs = Array.from({ length: 8 }, () => clock.subscribe(() => {}));
		assert.strictEqual(intervals, 1);
		assert.ok(clock.running);
		for (const off of offs) off();
		assert.strictEqual(cleared, 1);
		assert.ok(!clock.running);
	});

	it("draws ⠹-style frames under full motion, offset per row, and a static ● otherwise", () => {
		assert.strictEqual(runningGlyph(2, { mode: "full" }), SPINNER_FRAMES[2]);
		assert.strictEqual(runningGlyph(2, { mode: "full", offset: 3 }), SPINNER_FRAMES[5]);
		assert.strictEqual(runningGlyph(2, { mode: "reduced" }), "●");
		assert.strictEqual(runningGlyph(7, { mode: "off" }), "●");
	});

	it("keeps timers and counters in fixed slots so nothing to their right moves", () => {
		assert.strictEqual(elapsedSlot(252_000), " 4m 12s");
		assert.strictEqual(elapsedSlot(5_000).length, 7);
		assert.strictEqual(counterSlot(31_200), " 31.2k");
		assert.strictEqual(counterSlot(7).length, 6);
		assert.strictEqual(formatSilence(90_000), "1m30s");
	});
});

describe("Loader on the shared clock", () => {
	function loaderText(loader: Loader): string {
		return loader.render(80).join("\n");
	}

	it("turns under full motion and freezes to ● under reduced, while its message keeps updating", () => {
		const tui = new TUI(new VirtualTerminal(80, 10));
		setMotionMode("full");
		const loader = new Loader(
			tui,
			(s) => s,
			(s) => s,
			"Working 1s",
		);
		const frames = new Set<string>();
		for (let i = 0; i < 10; i++) {
			motionClock.advance();
			frames.add(loaderText(loader).trim().charAt(0));
		}
		assert.ok(frames.size > 1, "the spinner turns");

		setMotionMode("reduced");
		loader.setMessage("Working 2s");
		const before = loaderText(loader);
		for (let i = 0; i < 10; i++) motionClock.advance();
		assert.strictEqual(loaderText(loader), before, "nothing moves on spinner ticks");
		assert.ok(before.includes("● Working 2s"));
		loader.setMessage("Working 3s");
		assert.ok(loaderText(loader).includes("● Working 3s"), "the timer never freezes");
		loader.stop();
	});

	it("reads as stalled after 90 s of silence, keeps counting, and recovers on output", () => {
		const tui = new TUI(new VirtualTerminal(80, 10));
		const loader = new Loader(
			tui,
			(s) => s,
			(s) => s,
			"Working 4m 12s",
		);
		loader.setStall({ stallAfterMs: STALL_AFTER_MS });
		const realNow = Date.now;
		const start = realNow();
		try {
			Date.now = () => start + STALL_AFTER_MS;
			loader.markActivity(start);
			for (let i = 0; i < TIMER_EVERY_TICKS; i++) motionClock.advance();
			assert.ok(loader.isStalled());
			assert.match(loaderText(loader), /◌ no output for 1m30s · Working 4m 12s/);
			Date.now = () => start + STALL_AFTER_MS + 5_000;
			for (let i = 0; i < TIMER_EVERY_TICKS; i++) motionClock.advance();
			assert.match(loaderText(loader), /no output for 1m35s/, "the silence keeps counting at 1 Hz");
			loader.markActivity();
			assert.ok(!loader.isStalled());
			assert.ok(!loaderText(loader).includes("◌"));
		} finally {
			Date.now = realNow;
			loader.stop();
		}
	});
});

describe("plain log lines when not a TTY (M01)", () => {
	it("knows when output is plain", () => {
		assert.ok(isPlainOutput({ isTTY: false, env: {} }));
		assert.ok(isPlainOutput({ isTTY: true, env: { TERM: "dumb" } }));
		assert.ok(isPlainOutput({ isTTY: true, env: { CI: "true" } }));
		assert.ok(isPlainOutput({ isTTY: true, env: {}, headless: true }));
		assert.ok(!isPlainOutput({ isTTY: true, env: { CI: "0", TERM: "xterm-256color" } }));
	});

	it("prints one line per state change plus a 60 s heartbeat per running task", () => {
		const at = (h: number, m: number, s: number) => new Date(2026, 9, 30, h, m, s).getTime();
		const log = new PlainStatusLog();
		const upload = { id: "231", name: "upload-limits", agent: "codex", state: "running", startedAt: at(17, 47, 52) };
		const tz = {
			id: "230",
			name: "export-tz",
			agent: "claude",
			state: "needs-answer",
			detail: '"UTC or the viewer\'s timezone?"',
		};
		assert.deepStrictEqual(log.update([upload, tz], at(17, 52, 4)), [
			"17:52:04 upload-limits codex running 4m12s",
			'17:52:04 export-tz claude needs-answer "UTC or the viewer\'s timezone?"',
		]);
		assert.deepStrictEqual(log.update([upload, tz], at(17, 52, 30)), [], "nothing changed, no heartbeat yet");
		assert.deepStrictEqual(log.update([upload, tz], at(17, 53, 4)), ["17:53:04 upload-limits codex running 5m12s"]);
		assert.strictEqual(
			formatPlainLine(
				{ id: "227", name: "search-index", agent: "claude", state: "said-done", detail: "not-verified" },
				at(17, 53, 31),
			),
			"17:53:31 search-index claude said-done not-verified",
		);
		for (const line of log.update([{ ...upload, state: "proven" }], at(17, 54, 0))) {
			assert.ok(!line.includes("\x1b"), "no escape sequences in a plain line");
		}
	});
});
