// Shared "still working" indicator used across the agents view, the chat
// subagent tray, and in-progress tool markers so motion reads consistently.
//
// Braille rather than the diamonds it replaced: a ten-frame rotation reads as
// one object turning, where a four-frame diamond read as a shape being swapped.
// The queued marker is `○`, which appears in no frame here — a queued tool that
// borrowed a running frame looked running, and one pin below exists to catch
// that recurring.
import { getMotionMode, MOTION_TICK_MS, STATIC_RUNNING_GLYPH } from "@relay/tui";

export const WORKING_ICON_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

// One frame per tick of the shared 100 ms motion clock: 10 fps, the cap M01
// sets. Every spinner turns on that one clock, so N running rows cost one
// redraw per tick, not N.
export const WORKING_ICON_INTERVAL_MS = MOTION_TICK_MS;

/** The marker for a frame: a turning braille cell, or a static ● under reduced or off motion. */
export function workingIconFrame(frame: number): string {
	if (getMotionMode() !== "full") return STATIC_RUNNING_GLYPH;
	const frames = WORKING_ICON_FRAMES;
	return frames[((frame % frames.length) + frames.length) % frames.length] ?? frames[0];
}

// Process-wide frame counter for in-place chat tool markers, advanced by the
// interactive mode's single ticker and read during render.
let pulseFrame = 0;

export function getWorkingPulseFrame(): number {
	return pulseFrame;
}

export function setWorkingPulseFrame(frame: number): void {
	pulseFrame = frame;
}
