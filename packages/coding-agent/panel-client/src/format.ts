/** How numbers and times read in the panel. Missing is a dash, never a zero. */

export const DASH = "—";

export function usd(value: number | undefined): string {
	if (value === undefined || !Number.isFinite(value)) return DASH;
	if (value > 0 && value < 0.01) return "<$0.01";
	return `$${value.toFixed(2)}`;
}

export function ago(at: number | undefined, now = Date.now()): string {
	if (at === undefined || !Number.isFinite(at) || at <= 0) return DASH;
	const seconds = Math.max(0, Math.round((now - at) / 1000));
	if (seconds < 45) return "just now";
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 36) return `${hours} h ago`;
	return `${Math.round(hours / 24)} d ago`;
}

export function duration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return DASH;
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function clock(at: number | string | undefined): string {
	const time = typeof at === "string" ? Date.parse(at) : at;
	if (time === undefined || !Number.isFinite(time)) return DASH;
	return new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function dateTime(at: number | undefined): string {
	if (at === undefined || !Number.isFinite(at) || at <= 0) return DASH;
	return new Date(at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function firstLine(text: string | undefined, max = 140): string {
	const line = (text ?? "").split("\n").find((part) => part.trim()) ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function shortModel(model: string | undefined): string {
	if (!model) return DASH;
	const slash = model.indexOf("/");
	return slash >= 0 ? model.slice(slash + 1) : model;
}
