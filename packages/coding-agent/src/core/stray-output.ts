import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Keeps stray stderr output off the chat's screen (decision 19). While the chat draws the terminal, a write to stderr
 * that does not come from the renderer (a library's console.error or console.warn, a runtime warning) would land on
 * whatever row the cursor is on, in the middle of the chat. It goes to `logPath` instead, with the time, so it is not
 * lost and can be read when something goes wrong. When `isLive()` says the chat has handed the terminal back (an
 * editor, an update, the exit lines), writes pass through as usual. Returns the function that puts stderr back.
 */
export function divertStrayStderr(options: { logPath: string; isLive: () => boolean }): () => void {
	const stderr = process.stderr;
	const original = stderr.write;
	const passThrough = original.bind(stderr) as (...args: unknown[]) => boolean;
	let failed = false;
	const diverted = function (this: unknown, chunk: unknown, ...rest: unknown[]): boolean {
		if (failed || !options.isLive()) return passThrough(chunk, ...rest);
		const callback = rest.find((arg): arg is (error?: Error | null) => void => typeof arg === "function");
		try {
			const text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
			mkdirSync(dirname(options.logPath), { recursive: true });
			appendFileSync(options.logPath, `[${new Date().toISOString()}] ${text.endsWith("\n") ? text : `${text}\n`}`);
		} catch {
			// The log cannot be written: say it on the screen rather than lose it.
			failed = true;
			return passThrough(chunk, ...rest);
		}
		callback?.();
		return true;
	};
	stderr.write = diverted as typeof stderr.write;
	return () => {
		if (stderr.write === diverted) stderr.write = original;
	};
}
