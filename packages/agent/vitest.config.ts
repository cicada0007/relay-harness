import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const aiSrcIndex = fileURLToPath(new URL("../ai/src/index.ts", import.meta.url));
const aiSrcOAuth = fileURLToPath(new URL("../ai/src/oauth.ts", import.meta.url));

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		testTimeout: 30000, // 30 seconds for API calls
	},
	resolve: {
		// These aliases exist so the suite runs against ../ai/src instead of its built
		// dist. The package was renamed to @relay/ai and these patterns were not, so
		// none of them matched: the tests silently resolved the built output and only
		// stayed green because dist happened to be in sync with src.
		alias: [
			{ find: /^@relay\/ai$/, replacement: aiSrcIndex },
			{ find: /^@relay\/ai\/oauth$/, replacement: aiSrcOAuth },
		],
	},
});
