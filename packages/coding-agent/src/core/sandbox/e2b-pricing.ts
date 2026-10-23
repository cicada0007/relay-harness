/**
 * What an E2B sandbox costs (D-89). E2B bills a running sandbox by the second for the CPUs and memory it is provisioned
 * with. The rates are E2B's published usage prices, read from e2b.dev/pricing on 23 Oct 2026; every amount Relay shows
 * from them is an estimate, since the invoice is E2B's.
 */

import type { SandboxSize } from "./e2b-api.js";

/** US dollars per vCPU per second. */
export const E2B_USD_PER_VCPU_SECOND = 0.000014;
/** US dollars per GiB of memory per second. */
export const E2B_USD_PER_GIB_SECOND = 0.0000045;

/** The size assumed before a sandbox is seen: E2B's base image, 2 vCPUs and 512 MB (D-50's spike). */
export const DEFAULT_SANDBOX_SIZE: SandboxSize = { cpuCount: 2, memoryMB: 512 };

/** What a sandbox of `size` costs for `seconds`, in US dollars. */
export function sandboxUsd(seconds: number, size: SandboxSize = DEFAULT_SANDBOX_SIZE): number {
	if (!(seconds > 0)) return 0;
	const perSecond = size.cpuCount * E2B_USD_PER_VCPU_SECOND + (size.memoryMB / 1024) * E2B_USD_PER_GIB_SECOND;
	return Math.round(seconds * perSecond * 1e6) / 1e6;
}

/** `$0.12`, or `<$0.01` for a cost too small to show in cents, so a real cost never reads as nothing. */
export function usdText(value: number): string {
	return value > 0 && value < 0.005 ? "<$0.01" : `$${value.toFixed(2)}`;
}

/** "$0.11 an hour" for a sandbox of `size`. */
export function hourlyRateText(size: SandboxSize = DEFAULT_SANDBOX_SIZE): string {
	return `${usdText(sandboxUsd(3600, size))} an hour`;
}
