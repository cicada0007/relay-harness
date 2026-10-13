/**
 * Anonymous counts (D-72) switched on for one test: into a scratch agent dir, to an address no test reaches, through a
 * fetch that always answers 500, so every count stays in the outbox for the test to read.
 */

import { configureUsageCounts, pendingCounts, resetUsageCountsForTests } from "../src/core/counts/sender.js";
import { SettingsManager } from "../src/core/settings-manager.js";

export function countInto(agentDir: string): () => string[] {
	configureUsageCounts({
		agentDir,
		env: { RELAY_COUNTS_URL: "http://127.0.0.1:9/api/t" },
		settings: SettingsManager.inMemory(),
		fetch: async () => new Response(null, { status: 500 }),
	});
	return () => pendingCounts({ agentDir }).map((count) => (count.code ? `${count.name}:${count.code}` : count.name));
}

export const stopCounting = resetUsageCountsForTests;
