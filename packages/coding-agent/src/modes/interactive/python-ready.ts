/**
 * PYTHON, READY BEFORE THE FIRST TASK NEEDS IT (first-run fixes, 30 Oct 2026).
 *
 * A queue task's worker has one tool, ipython, so a task cannot start until Relay's Python environment is ready, and
 * the installer lets a person skip it. First run starts getting it ready as soon as the first task is offered, in the
 * background, so it is usually done by the time a task is picked; a task picked sooner waits for it, with a line saying
 * the step it is on (the bootstrap's own steps: installing uv, downloading Python, installing packages) and the time.
 *
 * One preparation per chat: `start` is idempotent, and every `wait` hears the steps from then on and the last one said.
 */

export type PrepareKernel = (options: { onProgress: (message: string) => void }) => Promise<unknown>;

export class PythonWarmup {
	private running: Promise<void> | undefined;
	private step = "checking";
	private readonly listeners = new Set<(step: string) => void>();

	constructor(private readonly prepare: PrepareKernel) {}

	/** Starts getting Python ready, once. Never rejects here: `wait` says what went wrong. */
	start(): Promise<void> {
		this.running ??= this.prepare({
			onProgress: (message) => {
				const text = message.trim();
				if (text === "" || text.startsWith("✓")) return;
				this.step = text;
				for (const listener of this.listeners) listener(text);
			},
		}).then(() => undefined);
		this.running.catch(() => undefined);
		return this.running;
	}

	/** Resolves once Python is ready, telling `onProgress` each step; rejects with why it could not be made ready. */
	async wait(onProgress: (step: string) => void): Promise<void> {
		const running = this.start();
		this.listeners.add(onProgress);
		if (this.step !== "checking") onProgress(this.step);
		try {
			await running;
		} finally {
			this.listeners.delete(onProgress);
		}
	}
}
