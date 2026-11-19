import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const aiSrcIndex = fileURLToPath(new URL("../ai/src/index.ts", import.meta.url));
const aiSrcOAuth = fileURLToPath(new URL("../ai/src/oauth.ts", import.meta.url));
const aiSrcMcp = fileURLToPath(new URL("../ai/src/mcp.ts", import.meta.url));
const agentSrcIndex = fileURLToPath(new URL("../agent/src/index.ts", import.meta.url));
const tuiSrcIndex = fileURLToPath(new URL("../tui/src/index.ts", import.meta.url));
const supervisorSrcIndex = fileURLToPath(new URL("../supervisor/src/index.ts", import.meta.url));

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		testTimeout: 30000,
		// Nothing a test runs, CLIs it spawns included, sends telemetry or anonymous counts (D-72). Sign in first (D-81)
		// holds every machine that is not signed in, so a test about anything else opts out; its own tests set the switch.
		// D-117: no test asks Relay's model service; the tests of Relay models turn them on themselves.
		env: { DO_NOT_TRACK: "1", RELAY_COUNTS_URL: "", RELAY_SIGN_IN_FIRST: "0", RELAY_MODELS: "0" },
		tags: [
			{
				name: "process-stress",
				description: "Slow real-process stress and wall-clock scheduling coverage",
			},
			{
				name: "kernel-heavy",
				description: "Boots a real Python kernel and syncs skills into the shared venv",
			},
		],
		// Kernel-heavy tests are excluded from the default sharded run: several files
		// booting real kernels in one shard starve the neighbouring kernel tests that
		// rely on the 30s default timeout. `test:kernel` runs them on their own.
		tagsFilter: ["!process-stress", "!kernel-heavy"],
		server: {
			deps: {
				external: [/@silvia-odwyer\/photon-node/],
			},
		},
	},
	resolve: {
		alias: [
			{ find: /^@relay\/ai$/, replacement: aiSrcIndex },
			{ find: /^@relay\/ai\/oauth$/, replacement: aiSrcOAuth },
			{ find: /^@relay\/ai\/mcp$/, replacement: aiSrcMcp },
			{ find: /^@relay\/agent-core$/, replacement: agentSrcIndex },
			{ find: /^@relay\/tui$/, replacement: tuiSrcIndex },
			{ find: /^@relay\/supervisor$/, replacement: supervisorSrcIndex },
		],
	},
});
