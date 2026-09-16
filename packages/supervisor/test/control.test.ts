import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONTROL_FILE, ControlFollower, readControl, sendControl } from "../src/control.js";
import { scratch } from "./helpers.js";

describe("control channel", () => {
	let dir: string;

	beforeEach(() => {
		dir = scratch("queue-control-");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("appends one line per command, with an id and the time it was sent", async () => {
		const message = await sendControl(
			dir,
			{ action: "message", taskId: " t0001 ", text: "  use the v2 API  " },
			1_000,
		);
		const budget = await sendControl(dir, { action: "budget", taskId: "t0001", turns: 40 }, 2_000);
		const cancel = await sendControl(dir, { action: "cancel", taskId: "t0002", note: "  " }, 3_000);

		expect(message).toMatchObject({ action: "message", taskId: "t0001", text: "use the v2 API", at: 1_000 });
		expect(message.id).toMatch(/^c-rs-[0-9a-f]{6}$/u);
		expect(budget).toEqual({ action: "budget", taskId: "t0001", turns: 40, id: budget.id, at: 2_000 });
		expect(cancel).toEqual({ action: "cancel", taskId: "t0002", id: cancel.id, at: 3_000 });
		expect(await readControl(dir)).toEqual([message, budget, cancel]);
	});

	it("refuses commands the run could not apply", async () => {
		await expect(sendControl(dir, { action: "message", taskId: "t0001", text: " " })).rejects.toThrow(
			"needs some text",
		);
		await expect(sendControl(dir, { action: "budget", taskId: "t0001" })).rejects.toThrow("Give a turn budget");
		await expect(sendControl(dir, { action: "budget", taskId: "t0001", turns: 0 })).rejects.toThrow("whole number");
		await expect(sendControl(dir, { action: "budget", taskId: "t0001", usd: -1 })).rejects.toThrow("US dollars");
		await expect(sendControl(dir, { action: "cancel", taskId: "" })).rejects.toThrow("names the task");
		expect(await readControl(dir)).toEqual([]);
	});

	it("skips lines that do not parse", async () => {
		const sent = await sendControl(dir, { action: "cancel", taskId: "t0001" }, 5);
		appendFileSync(join(dir, CONTROL_FILE), 'not json\n{"action":"reboot","taskId":"t1","id":"x","at":1}\n');
		expect(await readControl(dir)).toEqual([sent]);
	});

	it("follows new commands once each, from the time it started, and waits for a line to be whole", async () => {
		await sendControl(dir, { action: "message", taskId: "t0001", text: "before the run" }, 100);
		const follower = new ControlFollower(dir, 200);

		expect(await follower.next()).toEqual([]);
		const first = await sendControl(dir, { action: "message", taskId: "t0001", text: "first" }, 200);
		expect(await follower.next()).toEqual([first]);
		expect(await follower.next()).toEqual([]);

		const whole = JSON.stringify({ action: "cancel", taskId: "t0001", id: "c-1", at: 300, note: "café" });
		const bytes = Buffer.from(`${whole}\n`);
		const cut = bytes.indexOf(0xc3) + 1;
		appendFileSync(join(dir, CONTROL_FILE), bytes.subarray(0, cut));
		expect(await follower.next()).toEqual([]);
		appendFileSync(join(dir, CONTROL_FILE), bytes.subarray(cut));
		const [cancel, ...rest] = await Promise.all([follower.next(), follower.next()]).then((reads) => reads.flat());
		expect(cancel).toEqual({ action: "cancel", taskId: "t0001", id: "c-1", at: 300, note: "café" });
		expect(rest).toEqual([]);
	});

	it("reads nothing while there is no file, and starts over when the file is replaced", async () => {
		const follower = new ControlFollower(dir, 0);
		expect(await follower.next()).toEqual([]);
		await sendControl(dir, { action: "message", taskId: "t0001", text: "a long first message" }, 1);
		expect(await follower.next()).toHaveLength(1);

		writeFileSync(join(dir, CONTROL_FILE), "");
		const later = await sendControl(dir, { action: "cancel", taskId: "t0001" }, 2);
		expect(await follower.next()).toEqual([later]);
	});
});
