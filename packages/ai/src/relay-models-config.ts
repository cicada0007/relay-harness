/**
 * What the Relay provider knows of this account beyond the built-in roster (D-117): the live roster when the coding
 * agent could read it, and which models this account may use. Process-wide, set by the coding agent when it reads the
 * roster, read by the provider when a model of a tier cannot be reached and the next one is chosen.
 */

import type { RelayRosterEntry } from "./relay-models.js";

export interface RelayModelsConfig {
	/** The live roster, when it was read; the built-in one otherwise. */
	roster?: readonly RelayRosterEntry[];
	/** Whether this account may use a model, as the gateway said (its per-model `allowed`). Unset: every model that is on. */
	allowed?: (entry: RelayRosterEntry) => boolean;
}

let current: RelayModelsConfig = {};

export function configureRelayModels(config: RelayModelsConfig): void {
	current = { ...config };
}

export function relayModelsConfig(): RelayModelsConfig {
	return current;
}
