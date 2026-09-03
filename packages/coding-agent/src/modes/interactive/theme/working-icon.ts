// Shared "still working" indicator used across the agents view, the chat
// subagent tray, and in-progress tool markers so motion reads consistently.
//
// Braille rather than the diamonds it replaced: a ten-frame rotation reads as
// one object turning, where a four-frame diamond read as a shape being swapped.
// The queued marker is `○`, which appears in no frame here — a queued tool that
// borrowed a running frame looked running, and one pin below exists to catch
// that recurring.
export const WORKING_ICON_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

// 120ms, not the 90ms the mockup's CSS uses: there, one glyph animates in a
// browser. Here every tick calls requestRender() and re-diffs the whole
// transcript — the surface this indicator exists to sit on top of is a long one.
// 120ms still reads as smooth rotation (a full turn takes 1.2s) at two thirds
// the repaint rate.
export const WORKING_ICON_INTERVAL_MS = 120;

export function workingIconFrame(frame: number): string {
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
