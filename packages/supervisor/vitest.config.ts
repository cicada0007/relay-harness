import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
	test: {
		environment: "node",
		testTimeout: 60000,
		env: { DO_NOT_TRACK: "1" },
		server: {
			deps: {
				external: [/@silvia-odwyer\/photon-node/],
			},
		},
	},
	resolve: {
		alias: [
			{ find: /^@relay\/ai$/, replacement: source("../ai/src/index.ts") },
			{ find: /^@relay\/ai\/oauth$/, replacement: source("../ai/src/oauth.ts") },
			{ find: /^@relay\/ai\/mcp$/, replacement: source("../ai/src/mcp.ts") },
			{ find: /^@relay\/agent-core$/, replacement: source("../agent/src/index.ts") },
			{ find: /^@relay\/tui$/, replacement: source("../tui/src/index.ts") },
			{ find: /^@relay\/coding-agent$/, replacement: source("../coding-agent/src/index.ts") },
		],
	},
});
