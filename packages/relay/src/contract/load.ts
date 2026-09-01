import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ParseResult, parseContract } from "./schema.js";

export const CONTRACT_FILENAME = "relay.contract.json";

/**
 * Load `relay.contract.json` from the working directory.
 *
 * A missing file is not an error: most sessions do not have a contract, and
 * the panels are designed to say so. Only a file that exists and cannot be
 * used produces an error, because that is the case where someone tried.
 */
export function loadContract(cwd: string, defaultTaskId: string): ParseResult | null {
	let text: string;
	try {
		text = readFileSync(join(cwd, CONTRACT_FILENAME), "utf-8");
	} catch {
		return null;
	}

	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { ok: false, error: `${CONTRACT_FILENAME} is not valid JSON: ${(error as Error).message}` };
	}

	return parseContract(raw, defaultTaskId);
}
