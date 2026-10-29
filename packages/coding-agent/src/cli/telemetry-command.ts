/**
 * `relay telemetry show` prints exactly what Relay sends (decision 6, 30 Oct 2026): whether the anonymous counts are
 * on and what turned them off, where they go, the hashed name they go under, whether the one notice was shown (nothing
 * is sent before it), and every count waiting in the outbox in the exact JSON that will be sent, the installer's
 * included. `relay telemetry on` and `off` change the setting for this machine; DO_NOT_TRACK=1 and RELAY_TELEMETRY=0
 * still win over it. Nothing here sends anything.
 */

import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import {
	absorbInstallCounts,
	COUNTS_URL_ENV,
	countsEndpoint,
	countsNoticeShownAt,
	pendingCounts,
	producerOf,
	usageCountsEnabled,
	type WireCount,
} from "../core/counts/sender.js";
import { SettingsManager } from "../core/settings-manager.js";
import { getOrCreateTelemetryInstallationId } from "../core/telemetry.js";

export interface TelemetryCommandOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
	settings?: Pick<SettingsManager, "getTelemetryEnabled" | "setTelemetryEnabled">;
}

/** What turned the counts off, in the order isTelemetryEnabled reads it, or undefined while they are on. */
export function telemetryOffReason(
	env: NodeJS.ProcessEnv,
	settings: Pick<SettingsManager, "getTelemetryEnabled">,
): string | undefined {
	const flag = (value: string | undefined) => value?.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(flag(env.RELAY_OFFLINE ?? env.PI_OFFLINE) ?? "")) return "RELAY_OFFLINE=1";
	if (["1", "true", "yes", "on"].includes(flag(env.DO_NOT_TRACK) ?? "")) return "DO_NOT_TRACK=1";
	const override = flag(env.RELAY_TELEMETRY);
	if (["0", "false", "no", "off"].includes(override ?? "")) return "RELAY_TELEMETRY=0";
	if (["1", "true", "yes", "on"].includes(override ?? "")) return undefined;
	if (!settings.getTelemetryEnabled()) return `${APP_NAME} telemetry off`;
	if (env[COUNTS_URL_ENV] !== undefined && env[COUNTS_URL_ENV]?.trim() === "") return `${COUNTS_URL_ENV} is empty`;
	return undefined;
}

/** The lines `relay telemetry show` prints. */
export function formatTelemetryShow(input: {
	on: boolean;
	offReason?: string;
	endpoint?: string;
	producer?: string;
	noticeShownAt?: string;
	waiting: readonly WireCount[];
}): string[] {
	const lines: string[] = [];
	if (input.on) {
		lines.push(`Anonymous counts: on · off any time: ${APP_NAME} telemetry off, or DO_NOT_TRACK=1`);
		lines.push(`  sent to     ${input.endpoint ?? "nowhere"}`);
		if (input.producer) {
			lines.push(
				`  named       ${input.producer.slice(0, 8)}…${input.producer.slice(-4)} · the sha256 of this machine's random install id; the id never leaves it`,
			);
		}
		lines.push(
			input.noticeShownAt
				? `  notice      shown ${input.noticeShownAt.slice(0, 10)} · counts go in batches, at most every 10 seconds`
				: "  notice      not shown yet · nothing is sent until it is",
		);
	} else {
		lines.push(`Anonymous counts: off (${input.offReason ?? "off"}) · nothing is counted or sent`);
		lines.push(
			`  on again: ${APP_NAME} telemetry on${input.offReason?.includes("=") ? `, and unset ${input.offReason.split("=")[0]}` : ""}`,
		);
	}
	lines.push(
		"  each count is a name, the Relay version, the OS family, and at most a code or a whole number",
		"  never your code, paths, prompts, logins, or anything that names you",
		"",
	);
	if (!input.on) return lines.slice(0, -1);
	if (input.waiting.length === 0) {
		lines.push("Waiting to be sent: nothing.");
		return lines;
	}
	lines.push(`Waiting to be sent (${input.waiting.length}), exactly as each will be sent:`);
	for (const count of input.waiting) lines.push(`  ${JSON.stringify(count)}`);
	return lines;
}

/** Runs `relay telemetry [show|on|off] [--json]`. Returns the exit code. */
export async function runTelemetryCommand(args: string[], options: TelemetryCommandOptions = {}): Promise<number> {
	const { positionals, values } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { json: { type: "boolean" } },
	});
	const log = options.log ?? ((line: string) => console.log(line));
	const agentDir = options.agentDir ?? getAgentDir();
	const env = options.env ?? process.env;
	const settings = options.settings ?? SettingsManager.create(process.cwd(), agentDir);
	const action = positionals[0] ?? "show";
	if (positionals.length > 1 || !["show", "on", "off"].includes(action)) {
		log(`Usage: ${APP_NAME} telemetry [show|on|off] [--json]`);
		return 2;
	}
	if (action === "on" || action === "off") {
		settings.setTelemetryEnabled(action === "on");
		if ("flush" in settings && typeof settings.flush === "function") await settings.flush();
		const still = telemetryOffReason(env, settings);
		log(
			action === "off"
				? "Anonymous counts are off on this machine. Nothing more is counted or sent."
				: still
					? `Turned on in settings, but ${still} still keeps them off.`
					: `Anonymous counts are on. ${APP_NAME} telemetry show prints exactly what is sent.`,
		);
		return 0;
	}
	const counts = { agentDir, env, settings };
	const on = usageCountsEnabled(counts);
	// What the installer left is shown as it will be sent, so take it into the outbox first.
	if (on) absorbInstallCounts(counts);
	const waiting = on ? pendingCounts(counts) : [];
	const producer = on ? producerOf(getOrCreateTelemetryInstallationId(agentDir)) : undefined;
	const noticeShownAt = countsNoticeShownAt(counts);
	const offReason = on ? undefined : telemetryOffReason(env, settings);
	const endpoint = countsEndpoint(env);
	if (values.json) {
		log(JSON.stringify({ on, offReason, endpoint, producer, noticeShownAt, waiting }, null, 2));
		return 0;
	}
	for (const line of formatTelemetryShow({
		on,
		...(offReason ? { offReason } : {}),
		...(endpoint ? { endpoint } : {}),
		...(producer ? { producer } : {}),
		...(noticeShownAt ? { noticeShownAt } : {}),
		waiting,
	})) {
		log(line);
	}
	return 0;
}
