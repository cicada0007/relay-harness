/**
 * The price sheet's date (DASHBOARD §4 Usage: "the price sheet and its date are shown").
 *
 * Every dollar the panel shows is a provider's price times the tokens a turn used, worked out when the turn ran. The
 * prices come from the catalogue this build of Relay ships, or from the newer one relay downloaded from relayevals.com
 * (`core/model-catalog-cache.ts`), each carrying the day it was read, and from a `models.json` in the agent folder,
 * which can set its own. The page says both, wherever it shows spend. The date is the download's only while the
 * download's prices are the ones in use: never a date for prices this machine does not have.
 */

import { stat } from "node:fs/promises";
import { join } from "node:path";
import { getModelCatalogCachePath, loadModelCatalog } from "../core/model-catalog-cache.js";
import type { PanelPriceSheet } from "./api-types.js";

export async function readPriceSheet(agentDir: string): Promise<PanelPriceSheet> {
	const custom = await stat(join(agentDir, "models.json")).catch(() => undefined);
	const { pricesAsOf } = loadModelCatalog(getModelCatalogCachePath(agentDir));
	return { asOf: pricesAsOf, ...(custom?.isFile() ? { custom: { changedAt: custom.mtimeMs } } : {}) };
}
