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

/** The UTC day of a moment, as YYYY-MM-DD: spend's days, and the Runs page's `from` and `to`. */
export function utcDay(at: number): string {
	return new Date(at).toISOString().slice(0, 10);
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

export function share(value: number | undefined): string {
	if (value === undefined || !Number.isFinite(value)) return DASH;
	return `${Math.round(value * 100)}%`;
}

/** A change in percentage points, with its sign. */
export function points(change: number | undefined): string {
	if (change === undefined || !Number.isFinite(change)) return DASH;
	const value = Math.round(change * 100);
	return `${value > 0 ? "+" : value < 0 ? "−" : "±"}${Math.abs(value)} pts`;
}

/** A change in dollars, with its sign. */
export function usdChange(change: number | undefined): string {
	if (change === undefined || !Number.isFinite(change)) return DASH;
	const sign = change > 0 ? "+" : change < 0 ? "−" : "±";
	return `${sign}${usd(Math.abs(change))}`;
}

export function bytes(value: number | undefined): string {
	if (value === undefined || !Number.isFinite(value)) return DASH;
	const units = ["B", "KB", "MB", "GB", "TB"];
	let amount = value;
	let unit = 0;
	while (amount >= 1024 && unit < units.length - 1) {
		amount /= 1024;
		unit++;
	}
	return `${amount >= 10 || unit === 0 ? Math.round(amount) : amount.toFixed(1)} ${units[unit]}`;
}

export function until(at: number | undefined, now = Date.now()): string {
	if (at === undefined || !Number.isFinite(at)) return DASH;
	const minutes = Math.round((at - now) / 60_000);
	if (minutes <= 0) return "now";
	if (minutes < 60) return `in ${minutes} min`;
	const hours = Math.round(minutes / 60);
	return hours < 36 ? `in ${hours} h` : `in ${Math.round(hours / 24)} d`;
}
