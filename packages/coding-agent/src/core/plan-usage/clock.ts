/**
 * The clock a waiting arm reads (D-107): the time now, and a wait until a time that a stop ends early. Tests give a
 * fake one, so a wait for a 5-hour window's reset takes no time.
 */

export interface PlanClock {
	now(): number;
	/** Settles at `at`, or when `signal` aborts (then it rejects with the signal's reason). */
	sleepUntil(at: number, signal: AbortSignal): Promise<void>;
}

/** The longest single timer: Node clamps longer ones, so a long wait is taken in steps. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export const realClock: PlanClock = {
	now: () => Date.now(),
	sleepUntil(at, signal) {
		return new Promise<void>((resolve, reject) => {
			if (signal.aborted) {
				reject(signal.reason);
				return;
			}
			let timer: NodeJS.Timeout | undefined;
			const onAbort = () => {
				if (timer) clearTimeout(timer);
				reject(signal.reason);
			};
			const step = () => {
				const left = at - Date.now();
				if (left <= 0) {
					signal.removeEventListener("abort", onAbort);
					resolve();
					return;
				}
				timer = setTimeout(step, Math.min(left, MAX_TIMER_MS));
			};
			signal.addEventListener("abort", onAbort, { once: true });
			step();
		});
	},
};
