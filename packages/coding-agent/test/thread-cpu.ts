/**
 * The CPU time of the calling thread, for timing tests on a shared machine. Unlike wall time it leaves out the time the
 * thread waited for a core while other processes (other test files) had them, so a panel that has not changed measures
 * about the same however busy the machine is.
 */

/** This thread's CPU time so far in milliseconds, or undefined on a Node that cannot say (before 22.19). */
export function threadCpuMs(): number | undefined {
	if (typeof process.threadCpuUsage !== "function") return undefined;
	const { user, system } = process.threadCpuUsage();
	return (user + system) / 1_000;
}

/** The CPU time between two readings, or `wallMs` when either is missing. */
export function cpuSpan(start: number | undefined, end: number | undefined, wallMs: number): number {
	return start === undefined || end === undefined ? wallMs : end - start;
}
