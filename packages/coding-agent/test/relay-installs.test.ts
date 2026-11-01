/**
 * Two copies of Relay (the native one in ~/.relay/bin and an older npm one) share one background service and stop
 * each other's chats; Relay finds them, says so once, and `relay doctor --fix` keeps the native one.
 */

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	findRelayInstalls,
	installToKeep,
	removeCommandFor,
	secondInstallNotice,
	secondInstallNoticeOnce,
} from "../src/cli/relay-installs.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A machine like the founder's: native 0.6.125 in ~/.relay, npm relay-worker 0.6.123 under a Homebrew prefix. */
function machine() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "rinst-")));
	roots.push(root);
	const home = join(root, "home");
	const native = join(home, ".relay", "versions", "0.6.125", "relay");
	mkdirSync(join(home, ".relay", "versions", "0.6.125"), { recursive: true });
	writeFileSync(native, "#!/bin/sh\n");
	chmodSync(native, 0o755);
	mkdirSync(join(home, ".relay", "bin"), { recursive: true });
	symlinkSync(native, join(home, ".relay", "bin", "relay"));
	const prefix = join(root, "brew");
	const pkg = join(prefix, "lib", "node_modules", "relay-worker");
	mkdirSync(join(pkg, "dist", "bundle"), { recursive: true });
	writeFileSync(
		join(pkg, "package.json"),
		JSON.stringify({ name: "relay-worker", version: "0.6.123", piConfig: { name: "relay" } }),
	);
	// A published package also carries its package.json inside dist/.
	writeFileSync(
		join(pkg, "dist", "package.json"),
		JSON.stringify({ name: "relay-worker", version: "0.6.123", piConfig: { name: "relay" } }),
	);
	writeFileSync(join(pkg, "dist", "bundle", "cli.js"), "#!/usr/bin/env node\n");
	chmodSync(join(pkg, "dist", "bundle", "cli.js"), 0o755);
	mkdirSync(join(prefix, "bin"), { recursive: true });
	symlinkSync(join(pkg, "dist", "bundle", "cli.js"), join(prefix, "bin", "relay"));
	// Another program called relay, which is not ours.
	const other = join(root, "other");
	mkdirSync(other);
	writeFileSync(join(other, "relay"), "#!/bin/sh\necho not relay\n");
	chmodSync(join(other, "relay"), 0o755);
	return { root, home, native, prefix, pkg, other };
}

describe("findRelayInstalls", () => {
	it("finds the native copy and the npm copy, in PATH order, and ignores other programs called relay", () => {
		const m = machine();
		const installs = findRelayInstalls({
			home: m.home,
			selfTarget: m.native,
			env: { PATH: [join(m.home, ".relay", "bin"), m.other, join(m.prefix, "bin")].join(":") },
		});
		expect(installs.map((install) => [install.kind, install.version, install.current, install.pathRank])).toEqual([
			["native", "0.6.125", true, 0],
			["npm", "0.6.123", false, 1],
		]);
		expect(installs[1]).toMatchObject({ packageName: "relay-worker", packageDir: m.pkg, npmPrefix: m.prefix });
		expect(removeCommandFor(installs[1]!)).toBe("npm uninstall -g relay-worker");
	});

	it("still finds ~/.relay/bin/relay when it is not on PATH", () => {
		const m = machine();
		const installs = findRelayInstalls({
			home: m.home,
			selfTarget: "/elsewhere",
			env: { PATH: join(m.prefix, "bin") },
		});
		expect(installs.map((install) => install.kind)).toEqual(["npm", "native"]);
		expect(installToKeep(installs)?.kind).toBe("native");
	});
});

describe("secondInstallNotice", () => {
	it("is one sentence naming both copies and the command that keeps one", () => {
		const m = machine();
		const installs = findRelayInstalls({
			home: m.home,
			selfTarget: m.native,
			env: { PATH: [join(m.home, ".relay", "bin"), join(m.prefix, "bin")].join(":") },
		});
		const notice = secondInstallNotice(installs);
		expect(notice).toContain("Two copies of Relay are installed: v0.6.125");
		expect(notice).toContain("(this one) and v0.6.123 from npm");
		expect(notice).toContain("Type /doctor --fix to keep just the native one (relay doctor --fix in a shell).");
		expect(secondInstallNotice(installs.slice(0, 1))).toBeUndefined();
	});

	it("says it once per set of copies", () => {
		const m = machine();
		const installs = findRelayInstalls({
			home: m.home,
			selfTarget: m.native,
			env: { PATH: [join(m.home, ".relay", "bin"), join(m.prefix, "bin")].join(":") },
		});
		const agentDir = join(m.root, "agent");
		expect(secondInstallNoticeOnce(installs, agentDir)).toBeDefined();
		expect(secondInstallNoticeOnce(installs, agentDir)).toBeUndefined();
	});
});
