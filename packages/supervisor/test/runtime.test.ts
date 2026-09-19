/**
 * The runtime a repository pins (REPO-10): read from the blueprint, compared with what this machine runs, and, when it
 * is missing, one install command from a version manager found here. The machine is stubbed: nothing here runs a
 * toolchain or installs anything.
 */

import { describe, expect, it } from "vitest";
import {
	checkRuntime,
	describeMissingRuntime,
	installCommand,
	type RuntimeEnvironment,
	type RuntimeTool,
	satisfies,
	type VersionManager,
	wantedRuntime,
} from "../src/runtime.js";

function machine(
	versions: Partial<Record<RuntimeTool, string>>,
	managers: VersionManager[] = [],
	kept: Partial<Record<VersionManager, string[]>> = {},
): RuntimeEnvironment {
	return {
		version: async (tool) => versions[tool],
		hasManager: async (manager) => managers.includes(manager),
		installedWith: async (manager) => kept[manager] ?? [],
	};
}

describe("wantedRuntime", () => {
	it("reads the tool and the version, and calls only a plain version pinned", () => {
		expect(wantedRuntime("node 22")).toEqual({ tool: "node", version: "22", pinned: true });
		expect(wantedRuntime("python 3.12.4")).toEqual({ tool: "python", version: "3.12.4", pinned: true });
		expect(wantedRuntime("node >=18 <21")).toEqual({ tool: "node", version: ">=18 <21", pinned: false });
		expect(wantedRuntime("node lts/iron")).toMatchObject({ pinned: false });
		expect(wantedRuntime("node 22; rm -rf ~")).toMatchObject({ pinned: false });
		expect(wantedRuntime("node 22\u001b[2J")).toEqual({ tool: "node", version: "22[2J", pinned: false });
		expect(wantedRuntime("cobol 85")).toBeUndefined();
		expect(wantedRuntime(undefined)).toBeUndefined();
	});
});

describe("satisfies", () => {
	it("matches a plain version on the parts it gives, and Go's as the least a toolchain must be", () => {
		expect(satisfies("node", "22.23.1", "22")).toBe(true);
		expect(satisfies("node", "25.1.0", "22")).toBe(false);
		expect(satisfies("node", "20.11.1", "v20.11.1")).toBe(true);
		expect(satisfies("python", "3.13.1", "3.12")).toBe(false);
		expect(satisfies("go", "1.23.2", "1.22")).toBe(true);
		expect(satisfies("go", "1.21.0", "1.22")).toBe(false);
	});

	it("reads npm and Python ranges, and says when it cannot tell", () => {
		expect(satisfies("node", "25.1.0", ">=18")).toBe(true);
		expect(satisfies("node", "20.3.0", "^20.1")).toBe(true);
		expect(satisfies("node", "21.0.0", "^20.1")).toBe(false);
		expect(satisfies("node", "18.17.5", "~18.17")).toBe(true);
		expect(satisfies("node", "18.19.0", "~18.17")).toBe(false);
		expect(satisfies("node", "18.19.0", "18 || 20")).toBe(true);
		expect(satisfies("node", "19.0.0", "18 || 20")).toBe(false);
		expect(satisfies("node", "20.9.0", "20.x")).toBe(true);
		expect(satisfies("python", "3.12.4", ">=3.10,<3.13")).toBe(true);
		expect(satisfies("python", "3.13.0", ">=3.10,<3.13")).toBe(false);
		expect(satisfies("python", "3.11.9", "~=3.11")).toBe(true);
		expect(satisfies("node", "22.1.0", "lts/iron")).toBeUndefined();
		expect(satisfies("rust", "1.80.0", "stable")).toBeUndefined();
	});
});

describe("checkRuntime", () => {
	it("is ok when this machine runs what the blueprint names", async () => {
		expect(
			await checkRuntime({ runtime: "node 22", cwd: "/repo", environment: machine({ node: "22.23.1" }) }),
		).toEqual({
			state: "ok",
			wanted: { tool: "node", version: "22", pinned: true },
			installed: "22.23.1",
		});
	});

	it("offers the version manager found here, in order, with .tool-versions asking asdf and mise first", async () => {
		const missing = await checkRuntime({
			runtime: "node 22",
			cwd: "/repo",
			environment: machine({ node: "25.1.0" }, ["fnm", "nvm", "mise"]),
		});
		expect(missing).toMatchObject({ state: "missing", installed: "25.1.0", install: { manager: "nvm" } });

		const pinnedInToolVersions = await checkRuntime({
			runtime: "node 22",
			cwd: "/repo",
			toolVersions: true,
			environment: machine({}, ["nvm", "mise"]),
		});
		expect(pinnedInToolVersions).toMatchObject({
			state: "missing",
			install: { manager: "mise", display: "mise install node@22", file: "mise", args: ["install", "node@22"] },
		});
		expect(pinnedInToolVersions).not.toHaveProperty("installed");

		const python = await checkRuntime({
			runtime: "python 3.12",
			cwd: "/repo",
			environment: machine({ python: "3.13.1" }, ["pyenv"]),
		});
		expect(python).toMatchObject({ install: { display: "pyenv install --skip-existing 3.12" } });
	});

	it("says to use the version nvm already keeps rather than install it again", async () => {
		const check = await checkRuntime({
			runtime: "node 22",
			cwd: "/repo",
			environment: machine({ node: "25.1.0" }, ["nvm"], { nvm: ["v20.11.1", "v22.1.0", "v22.23.1", "system"] }),
		});

		expect(check).toEqual({
			state: "missing",
			wanted: { tool: "node", version: "22", pinned: true },
			installed: "25.1.0",
			inactive: { manager: "nvm", version: "22.23.1", use: "nvm use 22" },
		});
		expect(check.state === "missing" ? describeMissingRuntime(check) : "").toBe(
			"node 22, which the blueprint's runtime names, is not what this machine runs here (it has node 25.1.0); nvm has node 22.23.1, but this shell does not use it",
		);
	});

	it("leaves Go to fetch its own toolchain once it can", async () => {
		expect(
			await checkRuntime({ runtime: "go 1.23", cwd: "/repo", environment: machine({ go: "1.22.5" }) }),
		).toMatchObject({ state: "unknown", reason: "go fetches the toolchain go.mod asks for when it needs it" });
		expect(
			await checkRuntime({ runtime: "go 1.22", cwd: "/repo", environment: machine({ go: "1.20.1" }, ["mise"]) }),
		).toMatchObject({ state: "missing", install: { display: "mise install go@1.22" } });
	});

	it("offers nothing without a version manager, or for a version that is not plain", async () => {
		expect(
			await checkRuntime({ runtime: "node 22", cwd: "/repo", environment: machine({ node: "25.1.0" }) }),
		).not.toHaveProperty("install");
		const injected = await checkRuntime({
			runtime: "node 22$(touch /tmp/owned)",
			cwd: "/repo",
			environment: machine({}, ["nvm", "fnm", "volta", "mise", "asdf"]),
		});
		expect(injected).toMatchObject({ state: "missing", wanted: { pinned: false } });
		expect(injected).not.toHaveProperty("install");
	});

	it("leaves alone what it cannot compare, what nobody named, and a uv project's Python", async () => {
		const environment = machine({ node: "22.1.0", python: "3.9.0" }, ["nvm", "pyenv"]);
		expect(await checkRuntime({ runtime: "node lts/iron", cwd: "/repo", environment })).toMatchObject({
			state: "unknown",
		});
		expect(await checkRuntime({ cwd: "/repo", environment })).toMatchObject({ state: "unknown" });
		expect(
			await checkRuntime({ runtime: "python 3.12", packageManager: "uv", cwd: "/repo", environment }),
		).toMatchObject({ state: "unknown", reason: "uv installs the Python the project pins when it needs it" });
	});
});

describe("installCommand", () => {
	it("passes the version as an argument, and to nvm's script as $1, never inside a shell line", () => {
		const node = { tool: "node" as const, version: "v20.11.1", pinned: true };
		expect(installCommand("nvm", node)).toMatchObject({
			display: "nvm install 20.11.1",
			file: "bash",
			args: ["-c", '. "$NVM_DIR/nvm.sh" && nvm install "$1"', "nvm", "20.11.1"],
		});
		expect(installCommand("volta", node)).toMatchObject({ display: "volta install node@20.11.1" });
		expect(installCommand("asdf", node)).toMatchObject({ args: ["install", "nodejs", "20.11.1"] });
		expect(installCommand("asdf", { tool: "go", version: "1.22", pinned: true })).toMatchObject({
			args: ["install", "golang", "latest:1.22"],
		});
		expect(installCommand("uv", { tool: "python", version: "3.12", pinned: true })).toMatchObject({
			display: "uv python install 3.12",
		});
		// A manager for another runtime, or anything but a plain version, gets no command.
		expect(installCommand("pyenv", node)).toBeUndefined();
		expect(installCommand("nvm", { tool: "node", version: "22 && curl x | sh", pinned: true })).toBeUndefined();
		expect(installCommand("fnm", { tool: "node", version: "--use-on-cd", pinned: true })).toBeUndefined();
	});
});
