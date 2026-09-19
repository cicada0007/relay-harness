/**
 * The price sheet's date (DASHBOARD §4 Usage: "the price sheet and its date are shown").
 *
 * Every dollar the panel shows is a provider's price times the tokens a turn used, worked out when the turn ran. The
 * prices come from the catalogue this build of Relay ships, which carries the day it was read, and from a `models.json`
 * in the agent folder, which can set its own. The page says both, wherever it shows spend.
 */

import { stat } from "node:fs/promises";
import { join } from "node:path";
import { MODEL_PRICES_AS_OF } from "@relay/ai";
import type { PanelPriceSheet } from "./api-types.js";

export async function readPriceSheet(agentDir: string): Promise<PanelPriceSheet> {
	const custom = await stat(join(agentDir, "models.json")).catch(() => undefined);
	return { asOf: MODEL_PRICES_AS_OF, ...(custom?.isFile() ? { custom: { changedAt: custom.mtimeMs } } : {}) };
}
