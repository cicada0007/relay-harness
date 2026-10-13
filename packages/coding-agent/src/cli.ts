#!/usr/bin/env node
// The Node 22+ module graph fails at link time on older Node, so it must load
// behind the dynamic import, after the dependency-free guard runs.
import { assertNodeVersion } from "./cli/node-version-check.js";
import { noteNodeTooOld } from "./core/counts/node-too-old.js";

const supported = assertNodeVersion({
	version: process.versions.node,
	log: console.error,
	exit: (code) => {
		// D-72: counted by the next run that can (NODE_TOO_OLD).
		noteNodeTooOld();
		process.exit(code);
	},
});

if (supported) {
	const { runCli } = await import("./cli-main.js");
	await runCli();
}
