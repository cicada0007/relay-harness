/**
 * The spend ledger (D-56): what the queues on this machine spent on models, read back from their run logs and plan
 * records, so daily and monthly ceilings hold across runs and queues without a second record that could drift from the
 * logs the reports are written from. Days and months are UTC, as the reports' dates are.
 */

import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { formatUsd, parseEventLog } from "@relay/supervisor";
import type { EffectivePolicy } from "./policy.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The events that record model spend, each once: an attempt's own, and the Decider's for routing, consults, reviews and plans. */
const SPEND_EVENTS: ReadonlySet<string> = new Set([
	"attempt.finished",
	"route.assigned",
	"consult.direction",
	"review.final",
	"plan.created",
]);

/** What one run event spent on models, in US dollars (attempt.finished, route.assigned, consult.direction, review.final, plan.created). */
export function eventCostUsd(event: { type: string; [key: string]: unknown }): number {
	if (!SPEND_EVENTS.has(event.type)) {
		return 0;
	}
	const cost = event.costUsd;
	return typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : 0;
}

/** Model spend recorded between two times, from every run log and plan record under the supervisor home, or one queue folder when `queueDir` is given. */
export async function spendBetween(options: {
	home: string;
	fromMs: number;
	toMs?: number;
	queueDir?: string;
}): Promise<number> {
	const { fromMs } = options;
	const toMs = options.toMs ?? Number.POSITIVE_INFINITY;
	const within = (at: number) => at >= fromMs && at < toMs;
	let total = 0;
	for (const queueDir of options.queueDir === undefined ? await queueDirs(options.home) : [options.queueDir]) {
		const runsDir = join(queueDir, "runs");
		for (const run of await listDirs(runsDir)) {
			const file = join(runsDir, run, "events.jsonl");
			// A log last written before the window holds nothing in it.
			const modified = await stat(file).then(
				(info) => info.mtimeMs,
				() => undefined,
			);
			if (modified === undefined || modified < fromMs) {
				continue;
			}
			const events = parseEventLog(await readFile(file, "utf8").catch(() => ""));
			let itemized = false;
			for (const event of events) {
				const cost = eventCostUsd(event);
				itemized ||= cost > 0;
				if (cost > 0 && within(Date.parse(event.ts ?? ""))) {
					total += cost;
				}
			}
			// A run logged before attempts carried their own cost recorded it once, on run.finished.
			const finished = itemized ? undefined : [...events].reverse().find((event) => event.type === "run.finished");
			const runTotal = finished ? eventCostUsd({ ...finished, type: "attempt.finished" }) : 0;
			if (finished && runTotal > 0 && within(Date.parse(finished.ts ?? ""))) {
				total += runTotal;
			}
		}
		const plansDir = join(queueDir, "plans");
		for (const name of await listFiles(plansDir)) {
			if (!name.endsWith(".json")) {
				continue;
			}
			const plan = await readJson(join(plansDir, name));
			const createdAt = plan?.createdAt;
			if (typeof createdAt === "number" && within(createdAt)) {
				total += eventCostUsd({ type: "plan.created", costUsd: plan?.costUsd });
			}
		}
	}
	return total;
}

/** Why a run must not start another task: a daily or monthly ceiling that today's or this month's spend (UTC) has reached. */
export async function ceilingReached(options: {
	home: string;
	queueDir: string;
	policy: EffectivePolicy;
	now?: number;
}): Promise<string | undefined> {
	const { home, queueDir, policy } = options;
	const now = options.now ?? Date.now();
	const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
	const today = { fromMs: dayStart, toMs: dayStart + DAY_MS };
	const date = new Date(now);
	const month = {
		fromMs: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1),
		toMs: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
	};
	if (policy.repoMaxUsdPerDay !== undefined) {
		const spent = await spendBetween({ home, queueDir, ...today });
		if (spent >= policy.repoMaxUsdPerDay) {
			return `this repository's model spend today (UTC), ${formatUsd(spent)}, reached its daily ceiling of ${formatUsd(policy.repoMaxUsdPerDay)}`;
		}
	}
	if (policy.orgMaxUsdPerDay !== undefined) {
		const spent = await spendBetween({ home, ...today });
		if (spent >= policy.orgMaxUsdPerDay) {
			return `model spend across every queue today (UTC), ${formatUsd(spent)}, reached your daily limit on this computer of ${formatUsd(policy.orgMaxUsdPerDay)}`;
		}
	}
	const monthly = policy.maxUsdPerMonth?.value;
	if (monthly !== undefined) {
		const spent = await spendBetween({ home, ...month });
		if (spent >= monthly) {
			return `model spend across every queue this month (UTC), ${formatUsd(spent)}, reached your monthly limit on this computer of ${formatUsd(monthly)}`;
		}
	}
	return undefined;
}

/** Every queue folder under the supervisor home: `<home>/<owner>/<name>`. */
async function queueDirs(home: string): Promise<string[]> {
	const dirs: string[] = [];
	for (const owner of await listDirs(home)) {
		for (const name of await listDirs(join(home, owner))) {
			dirs.push(join(home, owner, name));
		}
	}
	return dirs;
}

async function listDirs(dir: string): Promise<string[]> {
	return (await entries(dir)).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

async function listFiles(dir: string): Promise<string[]> {
	return (await entries(dir)).filter((entry) => entry.isFile()).map((entry) => entry.name);
}

async function entries(dir: string): Promise<Dirent[]> {
	return readdir(dir, { withFileTypes: true }).catch(() => []);
}

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
	try {
		const value: unknown = JSON.parse(await readFile(file, "utf8"));
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}
