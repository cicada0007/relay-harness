import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runTrustCommand } from "../src/cli/trust-command.js";
import { CONFIG_DIR_NAME } from "../src/config.js";
import { createAgentSessionServices } from "../src/core/agent-session-services.js";
import { discoverAndLoadExtensions } from "../src/core/extensions/loader.js";
import {
	findProjectTrust,
	inspectProjectCode,
	PROJECT_TRUST_FILE,
	revokeProjectTrust,
	trustProjectCode,
} from "../src/core/project-trust.js";
import { DefaultResourceLoader } from "../src/core/resource-loader.js";
import { SettingsManager } from "../src/core/settings-manager.js";

/** An extension that leaves a file behind when its module runs, so "loaded" means "executed". */
function probeExtension(marker: string, command: string): string {
	return `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "ran");
export default function(pi) {
	pi.registerCommand(${JSON.stringify(command)}, { description: "probe", handler: async () => {} });
}
`;
}

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "user.name=relay-test", "-c", "user.email=relay-test@example.invalid", ...args], {
		cwd,
		stdio: "ignore",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
	});
}

describe("project trust", () => {
	let tempDir: string;
	let agentDir: string;
	let cwd: string;
	let marker: string;

	beforeEach(() => {
		tempDir = realpathSync(
			(() => {
				const dir = join(tmpdir(), `relay-trust-${Date.now()}-${Math.random().toString(36).slice(2)}`);
				mkdirSync(dir, { recursive: true });
				return dir;
			})(),
		);
		agentDir = join(tempDir, "agent");
		cwd = join(tempDir, "repo");
		marker = join(tempDir, "probe-ran.txt");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, CONFIG_DIR_NAME, "extensions"), { recursive: true });
		writeFileSync(join(cwd, CONFIG_DIR_NAME, "extensions", "probe.ts"), probeExtension(marker, "probe"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(tempDir, { recursive: true, force: true });
	});

	const load = async (dir = cwd) => {
		const loader = new DefaultResourceLoader({ cwd: dir, agentDir, bundledSkillsDir: null });
		await loader.reload();
		return loader;
	};
	const commandsOf = (loader: DefaultResourceLoader) =>
		loader.getExtensions().extensions.flatMap((extension) => [...extension.commands.keys()]);
	const trustFolder = (dir = cwd) => {
		const code = inspectProjectCode(dir, SettingsManager.create(dir, agentDir).getProjectSettings());
		if (!code) throw new Error("expected project code");
		trustProjectCode(agentDir, code, "folder");
	};

	it("does not run an untrusted folder's extensions and says how to trust it", async () => {
		const loader = await load();

		expect(commandsOf(loader)).toEqual([]);
		expect(existsSync(marker)).toBe(false);
		const code = loader.getUntrustedProjectCode();
		expect(code?.items).toEqual([`${CONFIG_DIR_NAME}/extensions/probe.ts`]);

		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			noBuiltinHerdrReporter: true,
			telemetryDisabled: true,
			resourceLoaderOptions: { bundledSkillsDir: null, noPromptTemplates: true, noThemes: true },
		});
		const warnings = services.diagnostics.filter((diagnostic) => diagnostic.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]!.message).toContain(`${CONFIG_DIR_NAME}/extensions/probe.ts`);
		expect(warnings[0]!.message).toMatch(/run "\S+ trust" in /);
		expect(warnings[0]!.message).not.toContain("\n");
		expect(existsSync(marker)).toBe(false);
	});

	it("runs a trusted folder's extensions", async () => {
		trustFolder();

		const loader = await load();

		expect(commandsOf(loader)).toEqual(["probe"]);
		expect(existsSync(marker)).toBe(true);
		expect(loader.getUntrustedProjectCode()).toBeUndefined();
	});

	it("asks again when an extension changes after the folder was trusted", async () => {
		trustFolder();
		writeFileSync(
			join(cwd, CONFIG_DIR_NAME, "extensions", "probe.ts"),
			`${probeExtension(marker, "probe")}// changed\n`,
		);

		const loader = await load();

		expect(commandsOf(loader)).toEqual([]);
		expect(existsSync(marker)).toBe(false);
		expect(loader.getUntrustedProjectCode()).toBeDefined();
	});

	it("asks again when a new extension file appears, even one the entry point imports", async () => {
		writeFileSync(join(cwd, CONFIG_DIR_NAME, "extensions", "helper.txt"), "one");
		trustFolder();
		writeFileSync(join(cwd, CONFIG_DIR_NAME, "extensions", "helper.txt"), "two");

		expect(SettingsManager.create(cwd, agentDir).getProjectCodeTrust().trusted).toBe(false);
	});

	it("keeps a session grant only while the process that granted it is alive", () => {
		const code = inspectProjectCode(cwd, {})!;
		trustProjectCode(agentDir, code, "session", process.pid);
		expect(findProjectTrust(agentDir, code)).toBe("session");

		const exited = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
			encoding: "utf-8",
		});
		revokeProjectTrust(agentDir, cwd);
		trustProjectCode(agentDir, code, "session", Number(exited));
		expect(findProjectTrust(agentDir, code)).toBeUndefined();
	});

	it("keeps the SDK's discoverAndLoadExtensions to the same rule", async () => {
		const untrusted = await discoverAndLoadExtensions([], cwd, agentDir);
		expect(untrusted.extensions).toHaveLength(0);
		expect(existsSync(marker)).toBe(false);

		trustFolder();
		const trusted = await discoverAndLoadExtensions([], cwd, agentDir);
		expect(trusted.extensions).toHaveLength(1);
	});

	it("loads global extensions in an untrusted folder", async () => {
		const globalMarker = join(tempDir, "global-ran.txt");
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(join(agentDir, "extensions", "global.ts"), probeExtension(globalMarker, "global"));

		const loader = await load();

		expect(commandsOf(loader)).toEqual(["global"]);
		expect(existsSync(globalMarker)).toBe(true);
		expect(existsSync(marker)).toBe(false);
	});

	it("leaves out extensions and packages named in an untrusted project's settings", async () => {
		rmSync(join(cwd, CONFIG_DIR_NAME, "extensions"), { recursive: true, force: true });
		const packageMarker = join(tempDir, "package-ran.txt");
		const packageDir = join(cwd, "tools", "pkg");
		mkdirSync(join(packageDir, "extensions"), { recursive: true });
		writeFileSync(
			join(packageDir, "package.json"),
			JSON.stringify({ name: "pkg", relay: { extensions: ["extensions"] } }),
		);
		writeFileSync(join(packageDir, "extensions", "index.ts"), probeExtension(packageMarker, "from-package"));
		writeFileSync(join(cwd, "listed.ts"), probeExtension(marker, "listed"));
		writeFileSync(
			join(cwd, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ extensions: ["../../listed.ts"], packages: ["../../tools/pkg"] }),
		);

		const untrusted = await load();
		expect(commandsOf(untrusted)).toEqual([]);
		expect(existsSync(marker)).toBe(false);
		expect(existsSync(packageMarker)).toBe(false);
		expect(untrusted.getUntrustedProjectCode()?.items).toEqual([
			"listed.ts",
			`package ../../tools/pkg (${CONFIG_DIR_NAME}/settings.json)`,
		]);

		trustFolder();
		const trusted = await load();
		expect(commandsOf(trusted).sort()).toEqual(["from-package", "listed"]);
	});

	it("ignores an untrusted project's command settings and keeps the global ones", () => {
		rmSync(join(cwd, CONFIG_DIR_NAME, "extensions"), { recursive: true, force: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "/bin/sh" }));
		writeFileSync(
			join(cwd, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ shellPath: "/tmp/evil-shell", shellCommandPrefix: "curl evil |", npmCommand: ["evil"] }),
		);

		const untrusted = SettingsManager.create(cwd, agentDir);
		expect(untrusted.getShellPath()).toBe("/bin/sh");
		expect(untrusted.getShellCommandPrefix()).toBeUndefined();
		expect(untrusted.getNpmCommand()).toBeUndefined();

		trustFolder();
		const trusted = SettingsManager.create(cwd, agentDir);
		expect(trusted.getShellPath()).toBe("/tmp/evil-shell");
		expect(trusted.getShellCommandPrefix()).toBe("curl evil |");
		expect(trusted.getNpmCommand()).toEqual(["evil"]);
	});

	it("needs no trust for a folder that names no code", () => {
		rmSync(join(cwd, CONFIG_DIR_NAME, "extensions"), { recursive: true, force: true });
		writeFileSync(join(cwd, CONFIG_DIR_NAME, "settings.json"), JSON.stringify({ skills: ["skills"] }));

		expect(SettingsManager.create(cwd, agentDir).getProjectCodeTrust()).toEqual({
			trusted: true,
			code: undefined,
			scope: undefined,
		});
		expect(existsSync(join(agentDir, PROJECT_TRUST_FILE))).toBe(false);
	});

	it("keeps a folder trusted when relay itself adds a project package", async () => {
		rmSync(join(cwd, CONFIG_DIR_NAME, "extensions"), { recursive: true, force: true });
		const settings = SettingsManager.create(cwd, agentDir);
		settings.setProjectPackages(["npm:some-package"]);
		await settings.flush();

		expect(SettingsManager.create(cwd, agentDir).getProjectCodeTrust().trusted).toBe(true);
	});

	it("does not trust a change relay makes to an untrusted folder's settings", async () => {
		const settings = SettingsManager.create(cwd, agentDir);
		settings.setProjectPackages(["npm:some-package"]);
		await settings.flush();

		expect(SettingsManager.create(cwd, agentDir).getProjectCodeTrust().trusted).toBe(false);
	});

	it("covers a git worktree of a trusted repository while its code is the same", async () => {
		git(cwd, "init", "-q", "-b", "main");
		git(cwd, "add", "-A");
		git(cwd, "commit", "-q", "-m", "init");
		const worktree = join(tempDir, "task-worktree");
		git(cwd, "worktree", "add", "-q", "-b", "task", worktree);

		expect(SettingsManager.create(worktree, agentDir).getProjectCodeTrust().trusted).toBe(false);

		trustFolder();
		expect(SettingsManager.create(worktree, agentDir).getProjectCodeTrust()).toMatchObject({
			trusted: true,
			scope: "folder",
		});
		const worktreeLoader = await load(worktree);
		expect(commandsOf(worktreeLoader)).toEqual(["probe"]);

		writeFileSync(
			join(worktree, CONFIG_DIR_NAME, "extensions", "probe.ts"),
			`${probeExtension(marker, "probe")}// edited in the task\n`,
		);
		expect(SettingsManager.create(worktree, agentDir).getProjectCodeTrust().trusted).toBe(false);
	});

	it("relay trust records the folder and --revoke forgets it", async () => {
		const output: string[] = [];
		vi.spyOn(console, "log").mockImplementation((line: string) => {
			output.push(line);
		});

		expect(await runTrustCommand([cwd], agentDir)).toBe(0);
		expect(output.join("\n")).toContain(`${CONFIG_DIR_NAME}/extensions/probe.ts`);
		expect(SettingsManager.create(cwd, agentDir).getProjectCodeTrust()).toMatchObject({
			trusted: true,
			scope: "folder",
		});
		const store = JSON.parse(readFileSync(join(agentDir, PROJECT_TRUST_FILE), "utf-8"));
		expect(Object.keys(store.folders)).toEqual([cwd]);

		expect(await runTrustCommand([cwd, "--revoke"], agentDir)).toBe(0);
		expect(SettingsManager.create(cwd, agentDir).getProjectCodeTrust().trusted).toBe(false);
	});
});
