/**
 * Sets the process's motion mode at start (M01): `--motion <mode>` or
 * `--reduced-motion`, then RELAY_MOTION, then `terminal.motion` in settings,
 * then macOS Reduce motion. `--screen-reader` implies off and outranks all
 * of them.
 */

import { type MotionMode, type MotionSource, readMacReduceMotion, resolveMotionMode, setMotionMode } from "@relay/tui";

export interface MotionFlags {
	/** `--motion <mode>` */
	motion?: MotionMode;
	/** `--reduced-motion` */
	reducedMotion?: boolean;
	/** `--screen-reader` (or RELAY_SCREEN_READER=1): motion is off. */
	screenReader?: boolean;
}

export function resolveStartupMotion(options: {
	flags?: MotionFlags;
	env?: NodeJS.ProcessEnv;
	configMotion?: string;
	osReduceMotion?: () => boolean | undefined;
}): { mode: MotionMode; source: MotionSource } {
	const flags = options.flags ?? {};
	const flag: MotionMode | undefined = flags.screenReader
		? "off"
		: (flags.motion ?? (flags.reducedMotion ? "reduced" : undefined));
	return resolveMotionMode({
		flag,
		env: options.env,
		config: options.configMotion,
		osReduceMotion: options.osReduceMotion ?? (() => readMacReduceMotion()),
	});
}

/** Resolves and applies the motion mode to the shared clock. */
export function applyStartupMotion(options: Parameters<typeof resolveStartupMotion>[0]): {
	mode: MotionMode;
	source: MotionSource;
} {
	const resolved = resolveStartupMotion(options);
	setMotionMode(resolved.mode);
	return resolved;
}
