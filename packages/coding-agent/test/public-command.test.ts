import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_NAME, SELF_UPDATE_INTERACTIVE_CHILD_ENV } from "../src/config.js";

const mocks = vi.hoisted(() => ({
	daemonCommands: [] as string[][],
	packageCommands: [] as string[][],
	psCalls: [] as boolean[],
	reapCalls: [] as Array<[boolean, boolean]>,
	doctorCalls: [] as Array<{ fix: boolean; all: boolean; json: boolean }>,
	shutdownCalls: [] as Array<[boolean, boolean, boolean]>,
	mcpCommands: [] as string[][],
	logoutCommands: [] as string[][],
	loginCommands: [] as string[][],
}));

// The real sign-out is relay-logout.test.ts's, against a scratch account. Here
// only the routing is checked, so nothing can reach this machine's own account.
vi.mock("../src/cli/logout-command.js", () => ({
	runLogoutCommand: async (args: string[]) => {
		mocks.logoutCommands.push(args);
		return 0;
	},
}));

// The real sign-in is relay-upgrade.test.ts's, against a stand-in server. Here only the routing is checked.
vi.mock("../src/cli/login-command.js", () => ({
	runLoginCommand: async (args: string[]) => {
		mocks.loginCommands.push(args);
		return 0;
	},
}));

vi.mock("../src/cli/daemon-command.js", () => ({
	handleDaemonCommand: async (args: string[]) => {
		mocks.daemonCommands.push(args);
		return true;
	},
}));

// Only the command that would really install something is replaced. The double
// of isSelfUpdateSource kept answering "pi" long after the real one stopped, so
// the routing tests below were checking a copy of the answer, not the answer.
vi.mock("../src/package-manager-cli.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/package-manager-cli.js")>()),
	handlePackageCommand: async (args: string[]) => {
		mocks.packageCommands.push(args);
		return true;
	},
}));

vi.mock("../src/core/mcp/mcp-command.js", () => ({
	runMcpManagementCommand: async (args: string[]) => {
		mocks.mcpCommands.push(args);
		return { action: args[0], message: "managed", changed: false };
	},
}));

vi.mock("../src/core/settings-manager.js", () => ({
	SettingsManager: {
		create: () => ({ flush: async () => {}, drainErrors: () => [], getGlobalMcpServers: () => undefined }),
	},
}));

vi.mock("../src/cli/doctor-command.js", () => ({
	runDoctorCommand: async (options: { fix: boolean; all: boolean; json: boolean }) => {
		mocks.doctorCalls.push(options);
		return 0;
	},
}));

vi.mock("../src/cli/daemon-ps.js", () => ({
	runPs: async (json: boolean) => {
		mocks.psCalls.push(json);
	},
	runReap: async (json: boolean, force: boolean) => {
		mocks.reapCalls.push([json, force]);
	},
	runShutdownAll: async (json: boolean, force: boolean, all: boolean) => {
		mocks.shutdownCalls.push([json, force, all]);
	},
}));

import { INTERNAL_RUNTIME_COMMAND_MARKER } from "../src/cli/args.js";
import { formatCommandHelp, formatTopLevelHelp, PUBLIC_COMMAND_NAMES } from "../src/cli/command-registry.js";
import { DAEMON_UPDATE_RESTART_COORDINATOR_FLAG } from "../src/cli/daemon-update-restart.js";
import { backgroundServiceLine, handlePublicCommand } from "../src/cli/public-command.js";
import { updateArgsIncludeSelf } from "../src/modes/interactive/interactive-mode.js";
import { isSelfUpdateSource } from "../src/package-manager-cli.js";

// These pin the words shown while sign in first is on, read as the modules load; vitest.config.ts turns it off.
vi.hoisted(() => {
	process.env.RELAY_SIGN_IN_FIRST = "1";
});

describe("public command routing", () => {
	beforeEach(() => {
		mocks.daemonCommands.length = 0;
		mocks.packageCommands.length = 0;
		mocks.psCalls.length = 0;
		mocks.reapCalls.length = 0;
		mocks.doctorCalls.length = 0;
		mocks.shutdownCalls.length = 0;
		mocks.mcpCommands.length = 0;
		mocks.logoutCommands.length = 0;
		mocks.loginCommands.length = 0;
		process.exitCode = undefined;
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		process.exitCode = undefined;
		vi.restoreAllMocks();
	});

	it("rewrites attach into the normal interactive resume path", async () => {
		await expect(handlePublicCommand(["attach", "worker"])).resolves.toEqual({
			handled: false,
			args: ["--resume", "worker"],
			explicitAgentsView: false,
			attachAgent: "worker",
		});
	});

	it("forwards global options when attaching", async () => {
		await expect(handlePublicCommand(["attach", "worker", "--verbose", "--provider", "anthropic"])).resolves.toEqual({
			handled: false,
			args: ["--resume", "worker", "--verbose", "--provider", "anthropic"],
			explicitAgentsView: false,
			attachAgent: "worker",
		});
	});

	it("rejects extra attach operands", async () => {
		await expect(handlePublicCommand(["attach", "worker", "extra"])).resolves.toMatchObject({ handled: true });
		expect(process.exitCode).toBe(1);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`${APP_NAME} attach <agent>`));
	});

	it("rejects conflicting session selectors when attaching", async () => {
		for (const selector of [["--resume", "other"], ["-r", "other"], ["--continue"], ["--fork", "session.jsonl"]]) {
			await expect(handlePublicCommand(["attach", "worker", ...selector])).resolves.toMatchObject({ handled: true });
		}
		expect(process.exitCode).toBe(1);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("cannot be combined"));
	});

	it("forwards global options when opening the agents view", async () => {
		await expect(handlePublicCommand(["agents", "--verbose", "--provider", "anthropic"])).resolves.toEqual({
			handled: false,
			args: ["--verbose", "--provider", "anthropic"],
			explicitAgentsView: true,
		});
	});

	it("routes the browser test commands, and suggests the nearest one for a typo", async () => {
		await expect(handlePublicCommand(["test", "browser", "verfy"])).resolves.toMatchObject({ handled: true });
		expect(process.exitCode).toBe(1);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Unknown test browser command: verfy"));
		expect(console.error).toHaveBeenCalledWith(
			expect.stringContaining(`Did you mean "${APP_NAME} test browser verify"?`),
		);

		process.exitCode = undefined;
		await expect(handlePublicCommand(["test", "browser", "--help"])).resolves.toMatchObject({ handled: true });
		const help = vi
			.mocked(console.log)
			.mock.calls.map((call) => String(call[0]))
			.join("\n");
		expect(help).toContain(`${APP_NAME} test browser <init|verify>`);
		expect(help).toMatch(/init\s+Add the profile to the Node project in this folder/u);
		expect(help).toMatch(/verify\s+Run the browser suite several times/u);
		expect(process.exitCode).toBeUndefined();
	});

	it("makes relay blueprint a command, with its three subcommands, and suggests the nearest for a typo (REPO-07)", async () => {
		expect(PUBLIC_COMMAND_NAMES.has("blueprint")).toBe(true);
		await expect(handlePublicCommand(["blueprint", "comit"])).resolves.toMatchObject({ handled: true });
		expect(process.exitCode).toBe(1);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Unknown blueprint command: comit"));
		expect(console.error).toHaveBeenCalledWith(
			expect.stringContaining(`Did you mean "${APP_NAME} blueprint commit"?`),
		);

		process.exitCode = undefined;
		await expect(handlePublicCommand(["blueprint", "--help"])).resolves.toMatchObject({ handled: true });
		const help = vi
			.mocked(console.log)
			.mock.calls.map((call) => String(call[0]))
			.join("\n");
		expect(help).toContain(`${APP_NAME} blueprint [verify|edit|commit]`);
		expect(help).toMatch(/verify\s+Run every command in a clean checkout of the base branch/u);
		expect(help).toMatch(/edit\s+Open the blueprint in \$VISUAL or \$EDITOR/u);
		expect(help).toMatch(/commit\s+Commit \.relay\/blueprint\.yaml alone on the current branch/u);
		expect(formatCommandHelp(["blueprint", "commit"])).toContain("-y, --yes  Commit without asking, for scripts");
		expect(process.exitCode).toBeUndefined();
	});

	it("routes relay logout to Relay's sign-out, as a command rather than a prompt", async () => {
		expect(PUBLIC_COMMAND_NAMES.has("logout")).toBe(true);
		await expect(handlePublicCommand(["logout"])).resolves.toMatchObject({ handled: true });
		expect(mocks.logoutCommands).toEqual([[]]);
		expect(process.exitCode).toBeUndefined();

		expect(formatTopLevelHelp({ all: true })).toMatch(
			/\n {2}logout\s+Sign this machine out of Relay and revoke its token/u,
		);
		const help = formatCommandHelp(["logout"]) ?? "";
		expect(help).toContain(`${APP_NAME} logout`);
		expect(help).toContain("Model providers stay signed in");
	});

	it("routes relay login to Relay's sign-in, as a command rather than a prompt to the agent", async () => {
		expect(PUBLIC_COMMAND_NAMES.has("login")).toBe(true);
		await expect(handlePublicCommand(["login"])).resolves.toMatchObject({ handled: true });
		expect(mocks.loginCommands).toEqual([[]]);
		expect(process.exitCode).toBeUndefined();

		expect(formatTopLevelHelp({ all: true })).toMatch(
			/\n {2}login\s+Sign this machine in to your Relay account \(free; asked for before your first task\)/u,
		);
		await expect(handlePublicCommand(["help", "login"])).resolves.toMatchObject({ handled: true });
		await expect(handlePublicCommand(["login", "--help"])).resolves.toMatchObject({ handled: true });
		const help = vi
			.mocked(console.log)
			.mock.calls.map((call) => String(call[0]))
			.join("\n");
		expect(help).toContain(`Usage:\n  ${APP_NAME} login [claude]`);
		// Help is printed, not a sign-in started.
		expect(mocks.loginCommands).toEqual([[]]);
		expect(process.exitCode).toBeUndefined();
	});

	it("says in relay help login and relay login --help what the Relay account is, and how to connect AI", async () => {
		const outputs: string[] = [];
		for (const args of [
			["help", "login"],
			["login", "--help"],
		]) {
			vi.mocked(console.log).mockClear();
			await expect(handlePublicCommand(args)).resolves.toMatchObject({ handled: true });
			outputs.push(
				vi
					.mocked(console.log)
					.mock.calls.map((call) => String(call[0]))
					.join("\n"),
			);
		}
		expect(outputs[0]).toBe(outputs[1]);
		expect(outputs[0]).toBe(formatCommandHelp(["login"]));
		const help = outputs[0]!;
		expect(help).not.toContain("Three sign-ins");
		expect(help).toContain("Your Relay account.");
		expect(help).toContain("GitHub, Google, Agent ID or an email link");
		expect(help).toContain(
			`To connect AI, use /login inside ${APP_NAME}, or run ${APP_NAME} login claude for a Claude Pro or Max plan.`,
		);
		expect(help).toMatch(/^Commands:\n {2}claude {2}Connect AI: your Claude Pro or Max plan$/mu);
		expect(help).toContain(`  ${APP_NAME} login claude`);

		// `relay login claude --help` and `relay help login claude` describe the Claude plan sign-in, and sign nothing in.
		vi.mocked(console.log).mockClear();
		await expect(handlePublicCommand(["login", "claude", "--help"])).resolves.toMatchObject({ handled: true });
		const claudeHelp = vi
			.mocked(console.log)
			.mock.calls.map((call) => String(call[0]))
			.join("\n");
		expect(claudeHelp).toContain(`Usage:\n  ${APP_NAME} login claude`);
		expect(claudeHelp).toContain("Claude Pro or Max plan");
		expect(formatCommandHelp(["login", "claude"])).toBe(claudeHelp);
		expect(mocks.loginCommands).toEqual([]);
		expect(process.exitCode).toBeUndefined();
	});

	it("routes MCP management without entering agent startup", async () => {
		await expect(
			handlePublicCommand(["mcp", "add", "local", "--", "node", "server file.js", "--stdio"]),
		).resolves.toMatchObject({ handled: true });
		expect(mocks.mcpCommands).toEqual([["add", "local", "--", "node", "server file.js", "--stdio"]]);
	});

	it("routes agent operations through the internal protocol adapter", async () => {
		await expect(handlePublicCommand(["list", "--all", "--json"])).resolves.toMatchObject({ handled: true });
		expect(mocks.daemonCommands).toEqual([["daemon", "list", "--all", "--json"]]);
	});

	it("forwards a custom daemon socket when stopping an agent", async () => {
		await expect(
			handlePublicCommand(["stop", "worker", "--daemon-socket", "/tmp/custom-daemon.sock"]),
		).resolves.toMatchObject({ handled: true });
		expect(mocks.daemonCommands).toEqual([
			["daemon", "kill", "worker", "--daemon-socket", "/tmp/custom-daemon.sock"],
		]);
	});

	it("starts a stopped agent again with relay resume, from its saved chat (V1)", async () => {
		await expect(handlePublicCommand(["resume", "worker", "--json"])).resolves.toMatchObject({ handled: true });
		expect(mocks.daemonCommands).toEqual([["daemon", "create", "--resume", "worker", "--json"]]);
	});

	it("shows the tasks with relay status, and the background service with relay service status (V1)", async () => {
		await expect(handlePublicCommand(["service", "status", "--json"])).resolves.toMatchObject({ handled: true });
		expect(mocks.psCalls).toEqual([true]);
		mocks.psCalls.length = 0;
		await expect(handlePublicCommand(["status"])).resolves.toMatchObject({ handled: true });
		expect(mocks.psCalls).toEqual([]);
		const printed = vi
			.mocked(console.log)
			.mock.calls.map((call) => String(call[0]))
			.join("\n");
		expect(printed).toContain("No tasks here yet.");
		// The background service is named only when it is down (TUI craft spec §2, 25 Nov 2026).
		expect(printed).not.toContain("Background service");
		expect(printed).not.toContain("background service");
		expect(process.exitCode).toBeUndefined();
	});

	it("names the background service under relay status only when it holds its lock and does not answer", () => {
		const owner = { pid: 4242, appVersion: "0.6.137" } as never;
		expect(backgroundServiceLine({ kind: "listening" })).toBeUndefined();
		expect(backgroundServiceLine({ kind: "absent" })).toBeUndefined();
		expect(backgroundServiceLine({ kind: "stale-socket" })).toBeUndefined();
		expect(backgroundServiceLine({ kind: "starting" })).toBeUndefined();
		expect(backgroundServiceLine({ kind: "stuck", owner })).toBe(
			`Relay's background service isn't answering · ${APP_NAME} doctor --fix`,
		);
		expect(backgroundServiceLine({ kind: "locked" })).toBe(
			`Relay's background service isn't answering · ${APP_NAME} doctor --fix`,
		);
	});

	it("prints every command and option with relay help --all, and the core verbs with relay help (V1)", async () => {
		await expect(handlePublicCommand(["help", "--all"])).resolves.toMatchObject({ handled: true });
		await expect(handlePublicCommand(["help"])).resolves.toMatchObject({ handled: true });
		const [all, core] = vi.mocked(console.log).mock.calls.map((call) => String(call[0]));
		expect(all).toContain("Run options:");
		expect(core).toContain(`Every command and option: ${APP_NAME} help --all`);
		expect(core).not.toContain("Run options:");
	});

	it("forwards a custom daemon socket when renaming an agent", async () => {
		await expect(
			handlePublicCommand(["rename", "worker", "reviewer", "--daemon-socket", "/tmp/custom-daemon.sock"]),
		).resolves.toMatchObject({ handled: true });
		expect(mocks.daemonCommands).toEqual([
			["daemon", "rename", "worker", "reviewer", "--daemon-socket", "/tmp/custom-daemon.sock"],
		]);
	});

	it("separates Relay updates from package updates", async () => {
		await handlePublicCommand(["update", "--force"]);
		await handlePublicCommand(["package", "update"]);
		await handlePublicCommand(["package", "update", "npm:@example/tools"]);

		expect(mocks.packageCommands).toEqual([
			["update", "--self", "--force"],
			["update", "--extensions"],
			["update", "npm:@example/tools"],
		]);
	});

	it("forwards hidden update restart coordinator invocations", async () => {
		const args = ["update", DAEMON_UPDATE_RESTART_COORDINATOR_FLAG, "--daemon-socket", "custom-daemon.sock"];

		await handlePublicCommand(args);

		expect(mocks.packageCommands).toEqual([args]);
	});

	it("preserves the internal interactive self-update command", async () => {
		const previousValue = process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV];
		const args = ["update", "--self", "--force", "--daemon-socket", "custom-daemon.sock"];
		process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV] = "1";

		try {
			await handlePublicCommand(args);
		} finally {
			if (previousValue === undefined) {
				delete process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV];
			} else {
				process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV] = previousValue;
			}
		}

		expect(mocks.packageCommands).toEqual([args]);
	});

	it("gives legacy update targets explicit migration guidance", async () => {
		for (const target of ["self", "--self", APP_NAME]) {
			await handlePublicCommand(["update", target]);
		}

		expect(mocks.packageCommands).toEqual([]);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`Use "${APP_NAME} update [--force]"`));
	});

	it("directs legacy package-update forms to the package command", async () => {
		await handlePublicCommand(["update", "npm:@example/tools"]);
		await handlePublicCommand(["update", "--extensions"]);
		await handlePublicCommand(["update", "--extension", "npm:@example/tools"]);

		expect(mocks.packageCommands).toEqual([]);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`Use "${APP_NAME} package update [source]"`));
	});

	it("explains that combined legacy updates are now separate", async () => {
		await handlePublicCommand(["update", "--self", "--extensions"]);

		expect(mocks.packageCommands).toEqual([]);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("separately"));
	});

	it("rejects self-update aliases on the package update path", async () => {
		for (const source of ["self", APP_NAME]) {
			await handlePublicCommand(["package", "update", source]);
		}

		expect(mocks.packageCommands).toEqual([]);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`Use "${APP_NAME} update"`));
	});

	// "pi" named this binary before it was renamed. It is a package name now, and
	// the two paths have to agree on that: the interactive /update read it as the
	// binary while the CLI read it as a package, so the same word meant two things.
	it("treats the retired name as a package source on both update paths", async () => {
		expect(isSelfUpdateSource("pi")).toBe(false);
		expect(updateArgsIncludeSelf(["pi"])).toBe(false);
		expect(isSelfUpdateSource("self")).toBe(true);
		expect(isSelfUpdateSource(APP_NAME)).toBe(true);
		expect(updateArgsIncludeSelf(["self"])).toBe(true);
		expect(updateArgsIncludeSelf([APP_NAME])).toBe(true);

		await handlePublicCommand(["package", "update", "pi"]);

		expect(mocks.packageCommands).toEqual([["update", "pi"]]);
		expect(console.error).not.toHaveBeenCalled();
	});

	it("directs package uninstall to package remove", async () => {
		await handlePublicCommand(["package", "uninstall", "npm:@example/tools"]);

		expect(mocks.packageCommands).toEqual([]);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`Use "${APP_NAME} package remove"`));
		expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining("package install"));
	});

	it("maps model listing and session export to the existing runtime flags", async () => {
		await expect(handlePublicCommand(["model", "list", "sonnet"])).resolves.toMatchObject({
			handled: false,
			args: [INTERNAL_RUNTIME_COMMAND_MARKER, "--list-models", "sonnet"],
		});
		await expect(handlePublicCommand(["session", "export", "session.jsonl", "session.html"])).resolves.toMatchObject({
			handled: false,
			args: [INTERNAL_RUNTIME_COMMAND_MARKER, "--export", "session.jsonl", "session.html"],
		});
	});

	it("preserves trailing global options for model listing and session export", async () => {
		await expect(handlePublicCommand(["model", "list", "sonnet", "--offline"])).resolves.toMatchObject({
			handled: false,
			args: [INTERNAL_RUNTIME_COMMAND_MARKER, "--list-models", "sonnet", "--offline"],
		});
		await expect(
			handlePublicCommand(["session", "export", "session.jsonl", "session.html", "--verbose"]),
		).resolves.toMatchObject({
			handled: false,
			args: [INTERNAL_RUNTIME_COMMAND_MARKER, "--export", "session.jsonl", "session.html", "--verbose"],
		});
	});

	it("rejects operands for package list", async () => {
		await handlePublicCommand(["package", "list", "ignored-source"]);

		expect(mocks.packageCommands).toEqual([]);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`${APP_NAME} package list`));
	});

	it("uses force only when explicitly requested for full shutdown", async () => {
		await handlePublicCommand(["shutdown", "--json"]);
		await handlePublicCommand(["shutdown", "--force"]);
		await handlePublicCommand(["shutdown", "--all"]);
		expect(mocks.shutdownCalls).toEqual([
			[true, false, false],
			[false, true, false],
			[false, false, true],
		]);
	});

	it("routes doctor to the doctor, with its options", async () => {
		await handlePublicCommand(["doctor", "--fix", "--json"]);
		expect(mocks.doctorCalls).toEqual([{ fix: true, all: false, json: true, verbose: false }]);
	});

	it("rejects the old daemon hierarchy with migration guidance", async () => {
		await expect(handlePublicCommand(["daemon", "list"])).resolves.toMatchObject({ handled: true });
		expect(process.exitCode).toBe(1);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`Run "${APP_NAME} help"`));
	});

	it("shows migration guidance when help targets removed commands", async () => {
		const cases: Array<[path: string[], hint: string]> = [
			[["daemon"], `Run "${APP_NAME} help"`],
			[["install"], `Use "${APP_NAME} package install"`],
			[["remove"], `Use "${APP_NAME} package remove"`],
			[["manage"], `Use "${APP_NAME} agents"`],
			[["app", "update"], `Use "${APP_NAME} update"`],
		];

		for (const [path, hint] of cases) {
			await expect(handlePublicCommand(["help", ...path])).resolves.toMatchObject({ handled: true });
			expect(console.error).toHaveBeenCalledWith(expect.stringContaining(hint));
		}
		expect(process.exitCode).toBe(1);
		expect(console.log).not.toHaveBeenCalled();
	});

	it("suggests close nested commands without executing them", async () => {
		await handlePublicCommand(["schedule", "cancell", "job-1"]);
		expect(mocks.daemonCommands).toEqual([]);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("schedule cancel"));
	});

	it("treats help-like message text after the separator literally", async () => {
		await handlePublicCommand(["send", "worker", "--", "--help"]);
		expect(mocks.daemonCommands).toEqual([["daemon", "send", "worker", "--", "--help"]]);
	});

	it("leaves natural-language prompts beginning with help on the prompt path", async () => {
		const args = ["help", "me", "fix", "this"];
		await expect(handlePublicCommand(args)).resolves.toEqual({
			handled: false,
			args,
			explicitAgentsView: false,
		});
	});

	it("rejects invalid paths below a known help command", async () => {
		await handlePublicCommand(["help", "schedule", "nonsense"]);

		expect(process.exitCode).toBe(1);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Unknown command: schedule nonsense"));
	});

	it("shows command help when options precede the help flag", async () => {
		await handlePublicCommand(["list", "--all", "--help"]);
		await handlePublicCommand(["doctor", "--fix", "--help"]);
		await handlePublicCommand(["package", "install", "--local", "--help"]);

		expect(console.log).toHaveBeenNthCalledWith(1, expect.stringContaining(`${APP_NAME} list [--all] [--json]`));
		expect(console.log).toHaveBeenNthCalledWith(
			2,
			expect.stringContaining(`${APP_NAME} doctor [--fix] [--all] [--json]`),
		);
		expect(console.log).toHaveBeenNthCalledWith(3, expect.stringContaining(`${APP_NAME} package install <source>`));
		expect(console.error).not.toHaveBeenCalled();
	});

	it("leaves top-level help flags on the full CLI help path", async () => {
		await expect(handlePublicCommand(["--help"])).resolves.toEqual({
			handled: false,
			args: ["--help"],
			explicitAgentsView: false,
		});
		await expect(handlePublicCommand(["-h"])).resolves.toEqual({
			handled: false,
			args: ["-h"],
			explicitAgentsView: false,
		});
	});

	it("formats complete top-level help under --all, including autonomous options", () => {
		const help = formatTopLevelHelp({ all: true });
		expect(help).toContain("Options:");
		expect(help).toContain("Run options:");
		expect(help).toContain("--mode <text|json|rpc|acp|daemon>");
		expect(help).toContain("Autonomous options:");
		for (const option of [
			"--autonomous",
			"--autonomous-gate <command>",
			"--autonomous-gate-retries <n>",
			"--autonomous-gate-timeout-ms <n>",
			"--autonomous-max-continuations <n>",
			"--autonomous-max-turns <n>",
			"--autonomous-max-tokens <n>",
			"--autonomous-timeout-ms <n>",
		]) {
			expect(help).toContain(option);
		}
		expect(help).toContain("default: 300000");
		expect(help).toContain("default: 1800000");
		expect(help).toContain("Commands:");
		expect(help).toContain("shutdown");
		expect(help).not.toContain("Environment Variables:");
		expect(help).not.toContain("Examples:");
		expect(help).not.toContain("Built-in Tool Names:");
	});
});
