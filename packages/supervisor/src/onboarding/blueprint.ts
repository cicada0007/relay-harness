import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parse, stringify } from "yaml";
import type { QueueFile } from "../types.js";

/** How to prepare and verify one repository, learned once during onboarding and reused by every task. */
export interface Blueprint {
	version: 1;
	repo: string;
	runtime?: string;
	/** Run in each new task worktree before the agent starts. */
	setup: string[];
	/** Every task must pass all of these before it is committed. */
	gates: string[];
	/** Verified but not a gate, because builds are slow. */
	build?: string;
	services: string[];
	/** Names only. Values never go in this file. */
	secrets: string[];
	notes: string[];
	verifiedAt?: string;
}

export async function saveBlueprint(path: string, blueprint: Blueprint): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const header = `# How relay-supervisor prepares and verifies ${blueprint.repo}.\n# Edit freely. Secret values never belong here.\n`;
	await writeFile(path, `${header}${stringify(blueprint)}`);
}

export async function loadBlueprint(path: string): Promise<Blueprint | undefined> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
	const value: unknown = parse(text);
	if (!isBlueprint(value)) {
		throw new Error(`Invalid blueprint: ${path}`);
	}
	return value;
}

export function applyBlueprint(queue: QueueFile, blueprint: Blueprint): void {
	queue.setup = [...blueprint.setup];
	queue.defaultGates = [...blueprint.gates];
}

function isBlueprint(value: unknown): value is Blueprint {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	const strings = (field: unknown) => Array.isArray(field) && field.every((item) => typeof item === "string");
	return (
		record.version === 1 &&
		typeof record.repo === "string" &&
		strings(record.setup) &&
		strings(record.gates) &&
		strings(record.services) &&
		strings(record.secrets) &&
		strings(record.notes)
	);
}
