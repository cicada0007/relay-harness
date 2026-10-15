#!/usr/bin/env tsx
/**
 * REBUILD src/models.generated.ts FROM UPSTREAM'S CURATED CATALOGUE.
 *
 *   npm run sync-models -w @relay/ai                   # upstream's catalog.v1.json on GitHub
 *   npm run sync-models -w @relay/ai -- ./catalog.json # a local copy, or any https URL
 *
 * The bundled list is what a fresh install, an offline machine and the first run before any download use, so it tracks
 * the same file relay downloads at runtime: PrimeIntellect-ai/prime-agent-catalog's `models/catalog.v1.json`, curated
 * by hand within a day of launches. It replaces scripts/generate-models.ts, which scraped models.dev, openrouter.ai and
 * ai-gateway.vercel.sh itself and had stopped producing a file that compiles (TS2536, 21 Sep 2026).
 *
 * The rules, so a run is a reviewable diff and never a surprise:
 *
 * - Every entry passes `parseModelCatalog`, the parser the runtime uses, so nothing is compiled in that a download of
 *   the same file would refuse.
 * - Only providers in `KnownProvider` and apis in `KnownApi` (src/types.ts) are kept: this build has no code for the
 *   others. What is dropped is listed.
 * - Nothing is removed. A provider or model this file has and upstream lacks stays as it is, and is listed.
 * - Upstream's catalogue carries no headers, and drops compat this fork still relies on (Copilot's openai-completions
 *   flags). Both come from this file: the model's own, else what every model on its transport here shares.
 * - A transport (provider, api, baseUrl) this file did not have is listed first. The bundled transports are the ones a
 *   downloaded catalogue is pinned to at runtime, so a new one decides where a key can be sent: read those lines.
 * - Every KnownProvider must still have a model, or nothing is written. Losing one is what broke the build on 21 Sep.
 * - The file's other exports stay. `MODEL_PRICES_AS_OF` becomes today's date (UTC) when the models changed, and stays
 *   as it was when they did not, so a run that finds nothing new leaves the file untouched.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseModelCatalog } from "../src/model-catalog.js";
import { correctModelCost } from "../src/model-cost-corrections.js";
import { MODELS as CURRENT_MODELS } from "../src/models.generated.js";
import type { Api, Model } from "../src/types.js";

const UPSTREAM_CATALOG_URL =
	"https://raw.githubusercontent.com/PrimeIntellect-ai/prime-agent-catalog/main/models/catalog.v1.json";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const targetPath = join(packageRoot, "src", "models.generated.ts");
const typesPath = join(packageRoot, "src", "types.ts");

const PRICES_AS_OF_LINE = /^(?:\/\*\*[^\n]*\*\/\n)?export const MODEL_PRICES_AS_OF = "(\d{4}-\d{2}-\d{2})";$/mu;
const MODELS_START = "export const MODELS = {";

function pricesAsOfLine(day: string): string {
	return `/** The day these prices were read from upstream's model catalogue (UTC). The panel shows it beside spend. */\nexport const MODEL_PRICES_AS_OF = "${day}";`;
}

/** The string members of a union type in src/types.ts, e.g. KnownProvider. */
function unionMembers(source: string, name: string): Set<string> {
	const match = source.match(new RegExp(`export type ${name} =([^;]+);`, "u"));
	if (!match) throw new Error(`Could not find ${name} in src/types.ts`);
	return new Set([...match[1].matchAll(/"([^"]+)"/gu)].map((member) => member[1]));
}

async function readCatalog(source: string): Promise<unknown> {
	if (/^https?:\/\//u.test(source)) {
		if (!source.startsWith("https://")) throw new Error(`Refusing a catalogue over plain http: ${source}`);
		const response = await fetch(source, { signal: AbortSignal.timeout(30_000) });
		if (!response.ok) throw new Error(`${source} answered ${response.status}`);
		return response.json();
	}
	return JSON.parse(readFileSync(source, "utf8"));
}

const key = (model: Pick<Model<Api>, "provider" | "id">) => `${model.provider}/${model.id}`;
const transportOf = (model: Pick<Model<Api>, "provider" | "api" | "baseUrl">) =>
	`${model.provider} | ${model.api} | ${model.baseUrl}`;

/** What every current model on a transport shares, or undefined when they differ (or none has it). */
function sharedByTransport<TField extends "headers" | "compat">(
	models: readonly Model<Api>[],
	field: TField,
): Map<string, NonNullable<Model<Api>[TField]>> {
	const values = new Map<string, string[]>();
	for (const model of models) {
		const list = values.get(transportOf(model)) ?? [];
		list.push(JSON.stringify(model[field] ?? null));
		values.set(transportOf(model), list);
	}
	const shared = new Map<string, NonNullable<Model<Api>[TField]>>();
	for (const [transport, list] of values) {
		if (list[0] !== "null" && list.every((value) => value === list[0])) shared.set(transport, JSON.parse(list[0]));
	}
	return shared;
}

function renderModels(models: readonly Model<Api>[]): string {
	const byProvider = new Map<string, Model<Api>[]>();
	for (const model of models) {
		const list = byProvider.get(model.provider) ?? [];
		list.push(model);
		byProvider.set(model.provider, list);
	}
	let output = `${MODELS_START}\n`;
	for (const provider of [...byProvider.keys()].sort()) {
		output += `\t${JSON.stringify(provider)}: {\n`;
		for (const model of byProvider.get(provider)!.sort((left, right) => (left.id < right.id ? -1 : 1))) {
			output += `\t\t${JSON.stringify(model.id)}: {\n`;
			output += `\t\t\tid: ${JSON.stringify(model.id)},\n`;
			output += `\t\t\tname: ${JSON.stringify(model.name)},\n`;
			output += `\t\t\tapi: ${JSON.stringify(model.api)},\n`;
			output += `\t\t\tprovider: ${JSON.stringify(model.provider)},\n`;
			output += `\t\t\tbaseUrl: ${JSON.stringify(model.baseUrl)},\n`;
			if (model.headers) output += `\t\t\theaders: ${JSON.stringify(model.headers)},\n`;
			if (model.compat) output += `\t\t\tcompat: ${JSON.stringify(model.compat)},\n`;
			output += `\t\t\treasoning: ${model.reasoning},\n`;
			if (model.thinkingLevelMap) output += `\t\t\tthinkingLevelMap: ${JSON.stringify(model.thinkingLevelMap)},\n`;
			output += `\t\t\tinput: [${model.input.map((kind) => JSON.stringify(kind)).join(", ")}],\n`;
			output += "\t\t\tcost: {\n";
			output += `\t\t\t\tinput: ${model.cost.input},\n`;
			output += `\t\t\t\toutput: ${model.cost.output},\n`;
			output += `\t\t\t\tcacheRead: ${model.cost.cacheRead},\n`;
			output += `\t\t\t\tcacheWrite: ${model.cost.cacheWrite},\n`;
			if (model.cost.longContext) output += `\t\t\t\tlongContext: ${JSON.stringify(model.cost.longContext)},\n`;
			output += "\t\t\t},\n";
			output += `\t\t\tcontextWindow: ${model.contextWindow},\n`;
			output += `\t\t\tmaxTokens: ${model.maxTokens},\n`;
			if (model.featured) output += "\t\t\tfeatured: true,\n";
			output += `\t\t} satisfies Model<${JSON.stringify(model.api)}>,\n`;
		}
		output += "\t},\n";
	}
	return `${output}} as const;\n`;
}

function list(title: string, lines: readonly string[]): void {
	console.log(`\n${title} (${lines.length})`);
	for (const line of lines) console.log(`  ${line}`);
}

async function main(): Promise<void> {
	const source = process.argv[2] ?? UPSTREAM_CATALOG_URL;
	const types = readFileSync(typesPath, "utf8");
	const knownProviders = unionMembers(types, "KnownProvider");
	const knownApis = unionMembers(types, "KnownApi");

	const raw = await readCatalog(source);
	const rawCount = Array.isArray((raw as { models?: unknown }).models)
		? (raw as { models: unknown[] }).models.length
		: 0;
	const upstream = parseModelCatalog(raw, { skipInvalidModels: true }).models;

	const current = Object.values(CURRENT_MODELS).flatMap((models) => Object.values(models) as Model<Api>[]);
	const currentByKey = new Map(current.map((model) => [key(model), model]));
	const currentTransports = new Set(current.map(transportOf));
	const sharedHeaders = sharedByTransport(current, "headers");
	const sharedCompat = sharedByTransport(current, "compat");

	const output = new Map<string, Model<Api>>();
	const dropped: string[] = [];
	const added: string[] = [];
	const newTransports = new Set<string>();
	const movedTransports: string[] = [];
	let updated = 0;

	for (const model of upstream) {
		if (!knownProviders.has(model.provider)) {
			dropped.push(`${key(model)}  (provider ${model.provider} is not in KnownProvider)`);
			continue;
		}
		if (!knownApis.has(model.api)) {
			dropped.push(`${key(model)}  (api ${model.api} is not in KnownApi)`);
			continue;
		}
		const existing = currentByKey.get(key(model));
		const transport = transportOf(model);
		if (!currentTransports.has(transport)) newTransports.add(transport);
		if (existing && transportOf(existing) !== transport) {
			movedTransports.push(`${key(model)}: ${transportOf(existing)}  ->  ${transport}`);
		}
		const headers = existing?.headers ?? sharedHeaders.get(transport);
		// compat is typed per api, so a model upstream moved to another api does not keep the old api's flags.
		const ownCompat = existing && existing.api === model.api ? existing.compat : undefined;
		const compat = model.compat ?? ownCompat ?? sharedCompat.get(transport);
		const thinkingLevelMap = model.thinkingLevelMap ?? existing?.thinkingLevelMap;
		const next: Model<Api> = {
			...model,
			...(headers ? { headers: { ...headers } } : {}),
			...(compat ? { compat } : {}),
			...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		};
		output.set(key(model), next);
		if (!existing) added.push(key(model));
		else if (renderModels([existing]) !== renderModels([next])) updated++;
	}

	const kept: string[] = [];
	for (const model of current) {
		if (output.has(key(model))) continue;
		output.set(key(model), model);
		kept.push(key(model));
	}

	const providers = new Set([...output.values()].map((model) => model.provider));
	const missing = [...knownProviders].filter((provider) => !providers.has(provider));
	if (missing.length > 0) {
		console.error(`Not written: no model left for KnownProvider ${missing.join(", ")} (TS2536 would follow).`);
		process.exit(1);
	}

	const previous = existsSync(targetPath) ? readFileSync(targetPath, "utf8") : "";
	// Known price corrections (src/model-cost-corrections.ts) go in here, so a sync never writes upstream's wrong price back.
	const body = renderModels([...output.values()].map(correctModelCost));
	const previousBody = previous.slice(previous.indexOf(MODELS_START));
	const previousDay = previous.match(PRICES_AS_OF_LINE)?.[1];
	const day = previousDay && previousBody === body ? previousDay : new Date().toISOString().slice(0, 10);

	// Everything between the import and MODELS is kept, so an export added there survives a sync.
	const importLine = 'import type { Model } from "./types.js";\n';
	const preambleStart = previous.indexOf(importLine);
	const preamble =
		preambleStart >= 0 && previous.includes(MODELS_START)
			? previous.slice(preambleStart + importLine.length, previous.indexOf(MODELS_START))
			: "\n";
	const nextPreamble = PRICES_AS_OF_LINE.test(preamble)
		? preamble.replace(PRICES_AS_OF_LINE, pricesAsOfLine(day))
		: `${preamble}${pricesAsOfLine(day)}\n`;
	const file = `// This file is generated by scripts/sync-models.ts from upstream's model catalogue.
// Do not edit manually - run 'npm run sync-models' to update

${importLine}${nextPreamble}${body}`;

	console.log(`Source: ${source}`);
	console.log(
		`Upstream entries: ${rawCount}, valid: ${upstream.length}, invalid and skipped: ${rawCount - upstream.length}`,
	);
	console.log(`Models before: ${current.length}, after: ${output.size}`);
	console.log(`Updated in place: ${updated}`);
	list("NEW TRANSPORTS: these decide where a key can be sent, review each one", [...newTransports].sort());
	list("Models whose transport changed", movedTransports.sort());
	list("Added", added.sort());
	list("Kept from this file, not in upstream's catalogue", kept.sort());
	list("Dropped, unsupported by this build", dropped.sort());

	if (file === previous) {
		console.log("\nsrc/models.generated.ts is already current.");
		return;
	}
	writeFileSync(targetPath, file);
	console.log(`\nWrote src/models.generated.ts (MODEL_PRICES_AS_OF ${day}).`);
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
