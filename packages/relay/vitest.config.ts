import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The packages resolve to dist/ by their package.json "main", and dist/ is only
// produced by `npm run build`, which AGENTS.md forbids running. Point the two
// imports this package uses at source instead, the way coding-agent does.
const codingAgentSrcIndex = fileURLToPath(new URL("../coding-agent/src/index.ts", import.meta.url));
const tuiSrcIndex = fileURLToPath(new URL("../tui/src/index.ts", import.meta.url));

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
	},
	resolve: {
		alias: [
			{ find: /^@earendil-works\/pi-coding-agent$/, replacement: codingAgentSrcIndex },
			{ find: /^@earendil-works\/pi-tui$/, replacement: tuiSrcIndex },
		],
	},
});
