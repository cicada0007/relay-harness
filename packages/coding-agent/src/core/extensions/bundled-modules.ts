/**
 * Modules made available to extensions via jiti virtualModules in the compiled
 * Bun binary.
 *
 * These imports MUST be static so Bun bundles them into the compiled binary;
 * the module itself is loaded lazily (dynamic import with a literal specifier,
 * which Bun also bundles) so that merely importing the extension loader does
 * not pull in the entire package graph at startup.
 */

import * as _bundledPiAgentCore from "@relay/agent-core";
import * as _bundledPiAi from "@relay/ai";
import * as _bundledPiAiOauth from "@relay/ai/oauth";
import * as _bundledPiTui from "@relay/tui";
import * as _bundledTypebox from "typebox";
import * as _bundledTypeboxCompile from "typebox/compile";
import * as _bundledTypeboxValue from "typebox/value";
// NOTE: This import works because loader.ts exports are NOT re-exported from index.ts,
// avoiding a circular dependency. Extensions can import from @relay/coding-agent.
import * as _bundledPiCodingAgent from "../../index.js";

export const VIRTUAL_MODULES: Record<string, unknown> = {
	typebox: _bundledTypebox,
	"typebox/compile": _bundledTypeboxCompile,
	"typebox/value": _bundledTypeboxValue,
	"@sinclair/typebox": _bundledTypebox,
	"@sinclair/typebox/compile": _bundledTypeboxCompile,
	"@sinclair/typebox/value": _bundledTypeboxValue,
	"@relay/agent-core": _bundledPiAgentCore,
	"@relay/tui": _bundledPiTui,
	"@relay/ai": _bundledPiAi,
	"@relay/ai/oauth": _bundledPiAiOauth,
	"@relay/coding-agent": _bundledPiCodingAgent,
};
