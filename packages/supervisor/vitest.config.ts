import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		testTimeout: 60000,
		env: { DO_NOT_TRACK: "1" },
	},
});
