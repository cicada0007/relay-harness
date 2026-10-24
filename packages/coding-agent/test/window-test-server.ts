/**
 * A panel server with the Relay window on (D-82), for the window's tests: a free loopback port over a scratch folder,
 * signed in, with no daemon, no GitHub, no network and no model. Each test passes the stand-ins its screens need.
 */

import { join } from "node:path";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { relayAccountPath } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess } from "../src/panel/access.js";
import { FleetReader } from "../src/panel/fleet.js";
import { createPanelServer, type PanelServer, type PanelServerOptions } from "../src/panel/server.js";
import { PanelState } from "../src/panel/state.js";
import { get } from "./panel-test-server.js";

export interface WindowPanel {
	panel: PanelServer;
	state: PanelState;
	port: number;
	cookie: string;
	agentDir: string;
	authStorage: AuthStorage;
	settingsManager: SettingsManager;
}

export async function startWindowPanel(
	root: string,
	options: {
		home?: string;
		cwd?: string;
		enabled?: boolean;
		authStorage?: AuthStorage;
		modelRegistry?: ModelRegistry;
		settingsManager?: SettingsManager;
		accountPath?: string;
		/** The environment the panel's setup and switches read. Default: none at all. */
		env?: NodeJS.ProcessEnv;
		overrides?: Partial<PanelServerOptions>;
	} = {},
): Promise<WindowPanel> {
	const agentDir = join(root, "agent");
	const authStorage = options.authStorage ?? AuthStorage.inMemory();
	const settingsManager = options.settingsManager ?? SettingsManager.inMemory();
	const state = new PanelState(options.home ?? join(root, "supervisor"), agentDir);
	const token = "window-test-token";
	const panel = createPanelServer({
		access: createPanelAccess(token),
		state,
		setup: {
			authStorage,
			modelRegistry: options.modelRegistry ?? ModelRegistry.inMemory(authStorage),
			settingsManager,
			env: options.env ?? {},
			// Where a device sign-in saves the account when the agent folder is this one (RELAY_CODING_AGENT_DIR).
			accountPath: options.accountPath ?? relayAccountPath(agentDir),
		},
		agentDir,
		auditFile: join(agentDir, "audit.jsonl"),
		github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
		fleet: new FleetReader(state, agentDir, async () => []),
		setupAdvisor: () => ({ proposeCommands: async () => [], proposeFix: async () => undefined }),
		window: { enabled: options.enabled ?? true, cwd: options.cwd ?? root },
		...options.overrides,
	});
	const port = await panel.listen(0);
	const login = await get(port, "", `/login?token=${token}&to=window`);
	const setCookie = login.headers["set-cookie"];
	const cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0] ?? "";
	return { panel, state, port, cookie, agentDir, authStorage, settingsManager };
}
