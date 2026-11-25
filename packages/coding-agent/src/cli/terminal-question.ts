/**
 * A yes-or-no question at the terminal, for commands that may be run where nobody can answer: a script, a pipe, a run
 * left working overnight.
 */

import { createInterface } from "node:readline";
import { yesNoAnswer } from "../utils/yes-no.js";

/**
 * Asks a yes-or-no question at the terminal; anything but yes is no. Undefined when nobody can answer: stdin or stdout
 * is not a terminal, the input ends, Ctrl+C is pressed, `timeoutMs` passes first, or `signal` aborts, as a queue run
 * asked to stop does.
 *
 * Ctrl+C is passed on as the signal it would have been, since the terminal's raw mode turns it into a keypress while
 * the question waits: a queue run asking still stops as it would have.
 */
export function askInTerminal(
	question: string,
	timeoutMs?: number,
	signal?: AbortSignal,
): Promise<boolean | undefined> {
	if (!process.stdin.isTTY || !process.stdout.isTTY || signal?.aborted) {
		return Promise.resolve(undefined);
	}
	return new Promise((resolve) => {
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		let settled = false;
		const settle = (value: boolean | undefined) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			rl.close();
			resolve(value);
		};
		const timer =
			timeoutMs === undefined
				? undefined
				: setTimeout(() => {
						process.stdout.write("\n");
						settle(undefined);
					}, timeoutMs);
		const onAbort = () => {
			process.stdout.write("\n");
			settle(undefined);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		rl.on("close", () => settle(undefined));
		rl.on("SIGINT", () => {
			settle(undefined);
			process.kill(process.pid, "SIGINT");
		});
		// A question that already shows its keys in the TUI's style ("y yes · n no") gets no "[y/N]" as well.
		rl.question(/\by yes · n no$/u.test(question) ? `${question}  ` : `${question} [y/N] `, (answer) => {
			settle(yesNoAnswer(answer, false));
		});
	});
}
