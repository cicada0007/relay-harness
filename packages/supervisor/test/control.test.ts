import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	CONTROL_FILE,
	ControlFollower,
	pauseQueueNow,
	pausesAsked,
	pausingAttempts,
	readControl,
	resumeQueueWork,
	sendControl,
} from "../src/control.js";
import { QueueStore } from "../src/store.js";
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
		await expect(sendControl(dir, { action: "pause", taskId: " " })).rejects.toThrow("names the task");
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

	it("carries a pause and a resume for a task, and reads what was sent at once, in step with a turn's end", async () => {
		const follower = new ControlFollower(dir, 0);
		const pause = await sendControl(dir, { action: "pause", taskId: "t0001", reason: "  lunch  " }, 10);
		const resume = await sendControl(dir, { action: "resume", taskId: "t0001" }, 20);
		const bare = await sendControl(dir, { action: "pause", taskId: "t0002", reason: " " }, 30);

		expect(pause).toEqual({ action: "pause", taskId: "t0001", reason: "lunch", id: pause.id, at: 10 });
		expect(bare).toEqual({ action: "pause", taskId: "t0002", id: bare.id, at: 30 });
		// Synchronous: a run reads it at the moment a turn ends, before another starts.
		expect(follower.take()).toEqual([pause, resume, bare]);
		expect(follower.take()).toEqual([]);
		// The latest of each task's pause or resume: t0001 was told to go on, t0002 is still asked to pause.
		expect([...pausesAsked(await readControl(dir))]).toEqual([["t0002", bare]]);
	});

	it("pauses now the attempts a live run is working with the queue, and resumes the ones still pausing", async () => {
		const store = await QueueStore.init(join(dir, "queue"), {
			repo: { owner: "local", name: "repo", path: dir },
			baseBranch: "main",
		});
		const queueDir = store.dir;
		await store.addTask({ title: "Running", brief: "Running" });
		await store.addTask({ title: "Waiting", brief: "Waiting" });
		await store.update("t0001", (task) => {
			task.status = "running";
		});

		// No run works the queue: only the queue pauses, since nothing would read a command.
		expect(await pauseQueueNow(store, "before the run", 100)).toEqual({
			paused: { at: 100, reason: "before the run" },
			commands: [],
		});
		expect(await resumeQueueWork(store, 150)).toEqual({ resumed: true, commands: [] });

		// A live run: this process stands in for it. Its running attempt is asked to pause, the waiting task is not.
		writeFileSync(join(queueDir, "supervisor.pid"), `${process.pid}\n`);
		const paused = await pauseQueueNow(store, "lunch", 200);
		expect(paused.paused).toEqual({ at: 200, reason: "lunch" });
		expect(paused.commands).toEqual([
			{ action: "pause", taskId: "t0001", reason: "lunch", id: expect.any(String), at: 200 },
		]);
		expect([...(await pausingAttempts(store)).keys()]).toEqual(["t0001"]);
		const resumed = await resumeQueueWork(store, 300);
		expect(resumed).toEqual({
			resumed: true,
			commands: [{ action: "resume", taskId: "t0001", id: expect.any(String), at: 300 }],
		});
		// A drain sends nothing, so nothing is pausing and its resume sends nothing either.
		expect(await pausingAttempts(store)).toEqual(new Map());
		await store.pause("again", 400);
		expect((await resumeQueueWork(store, 500)).commands).toEqual([]);
		expect((await readControl(queueDir)).map((command) => command.action)).toEqual(["pause", "resume"]);

		await store.quarantine("a leaked key");
		await expect(resumeQueueWork(store)).rejects.toThrow("quarantined");
	});

	it("counts a pause as pausing only for the attempt it was sent to, not the one that resumes its session", async () => {
		const store = await QueueStore.init(join(dir, "queue"), {
			repo: { owner: "local", name: "repo", path: dir },
			baseBranch: "main",
		});
		await store.addTask({ title: "Running", brief: "Running" });
		await store.update("t0001", (task) => {
			task.status = "running";
			task.startedAt = 100;
		});
		writeFileSync(join(store.dir, "supervisor.pid"), `${process.pid}\n`);
		await pauseQueueNow(store, "lunch", 200);
		expect([...(await pausingAttempts(store)).keys()]).toEqual(["t0001"]);

		// That attempt stopped at its turn's end; the queue was resumed with no run working it, and a new run claimed the
		// task again. The old pause stopped the old session: it is not this one's, and a resume sends it nothing.
		await store.resume();
		await store.update("t0001", (task) => {
			task.startedAt = 300;
		});
		expect(await pausingAttempts(store)).toEqual(new Map());
		await store.pause("drained", 400);
		expect(await resumeQueueWork(store, 500)).toEqual({ resumed: true, commands: [] });
		expect((await readControl(store.dir)).map((command) => command.action)).toEqual(["pause"]);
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
