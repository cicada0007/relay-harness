/**
 * A fake Relay sandbox service (D-50) for tests: the broker on relayevals.com that holds Relay's own E2B key, here on
 * top of the fake E2B (`fake-e2b.ts`). It makes, snapshots and kills sandboxes through the fake E2B's control plane with
 * that key, as the real one does with plain `fetch`, and hands this machine only each sandbox's own token. Templates are
 * kept by key, and each finished check books `minutesPerCheck`. Requests to E2B's envd go straight to the fake E2B, as
 * they would from this machine. Nothing reaches the network.
 */

import { FAKE_E2B_API, FAKE_E2B_KEY, type FakeE2BCloud } from "./fake-e2b.js";

export const FAKE_RELAY_SERVER = "https://relay.test";
export const FAKE_SIGN_IN_TOKEN = "relay-sign-in-token";
const QUOTA = { task_minutes: 0, task_limit: 60, day_minutes: 10, day_limit: 600 };

interface Template {
	id: string;
	key: string;
	build: string;
	snapshotId?: string;
	commit?: string;
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export class FakeBroker {
	readonly calls: { path: string; body: Record<string, unknown>; authorization: string | null }[] = [];
	readonly templates = new Map<string, Template>();
	/** Check id to its sandbox. */
	readonly checks = new Map<string, string>();
	minutesPerCheck = 1;
	/** An answer that replaces the service's, for the paths it returns one for. */
	answer?: (path: string) => Response | undefined;
	private count = 0;

	constructor(private readonly cloud: FakeE2BCloud) {}

	readonly fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
		init.signal?.throwIfAborted();
		const url = new URL(input);
		if (url.origin !== FAKE_RELAY_SERVER) return this.cloud.fetch(input, init);
		const path = url.pathname.replace(/^\/api\/sandbox/u, "");
		const body = (typeof init.body === "string" ? JSON.parse(init.body) : {}) as Record<string, unknown>;
		const authorization = new Headers(init.headers).get("authorization");
		this.calls.push({ path, body, authorization });
		if (authorization !== `Bearer ${FAKE_SIGN_IN_TOKEN}`) return json({ error: "signed_out" }, 401);
		const replaced = this.answer?.(path);
		if (replaced) return replaced;
		if (path === "/templates") {
			const key = String(body.key);
			const kept = this.templates.get(key);
			if (kept?.snapshotId) return json({ state: "ready", template: this.describe(kept) });
			const sandbox = await this.e2b("POST", "/sandboxes", {
				templateID: "base",
				timeout: 2_700,
				secure: true,
				autoPause: false,
				metadata: { relay: "template", repo: String(body.repo) },
			});
			this.count += 1;
			const template: Template = { id: `tpl-${this.count}`, key, build: String(sandbox.sandboxID) };
			this.templates.set(key, template);
			return json({
				state: "build",
				build: { id: template.id, sandbox: this.connection(sandbox), timeout_ms: 2_700_000 },
			});
		}
		const built = /^\/templates\/(.+)$/u.exec(path)?.[1];
		if (built) {
			const template = [...this.templates.values()].find((each) => each.id === built);
			if (!template) return json({ error: "unknown_build" }, 409);
			if (body.state === "failed") {
				await this.e2b("DELETE", `/sandboxes/${template.build}`);
				this.templates.delete(template.key);
				return json({});
			}
			const snapshot = await this.e2b("POST", `/sandboxes/${template.build}/snapshots`, {});
			await this.e2b("DELETE", `/sandboxes/${template.build}`);
			template.snapshotId = String(snapshot.snapshotID);
			template.commit = String(body.commit);
			return json({ template: this.describe(template) });
		}
		if (path === "/checks") {
			const template = [...this.templates.values()].find((each) => each.id === body.template);
			if (!template?.snapshotId) return json({ error: "unknown_template" }, 409);
			const sandbox = await this.e2b("POST", "/sandboxes", {
				templateID: template.snapshotId,
				timeout: 1_800,
				secure: true,
				autoPause: false,
				metadata: { relay: "check", repo: String(body.repo), task: String(body.task) },
			});
			const id = `chk-${String(sandbox.sandboxID)}`;
			this.checks.set(id, String(sandbox.sandboxID));
			return json({ check: { id, sandbox: this.connection(sandbox), timeout_ms: 1_800_000 }, quota: QUOTA });
		}
		const finished = /^\/checks\/(.+)\/finish$/u.exec(path)?.[1];
		const sandbox = finished ? this.checks.get(finished) : undefined;
		if (sandbox) {
			await this.e2b("DELETE", `/sandboxes/${sandbox}`);
			return json({
				minutes: this.minutesPerCheck,
				quota: { ...QUOTA, task_minutes: this.minutesPerCheck, day_minutes: 10 + this.minutesPerCheck },
			});
		}
		return json({ error: "not_found" }, 404);
	};

	/** Relay's own key, which never leaves the service. */
	private async e2b(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
		const response = await this.cloud.fetch(`${FAKE_E2B_API}${path}`, {
			method,
			headers: { "X-API-Key": FAKE_E2B_KEY, "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		if (!response.ok) throw new Error(`the fake E2B refused ${method} ${path}: HTTP ${response.status}`);
		return response.status === 204 ? {} : ((await response.json()) as Record<string, unknown>);
	}

	private connection(sandbox: Record<string, unknown>): Record<string, unknown> {
		return {
			id: sandbox.sandboxID,
			domain: null,
			envd_version: sandbox.envdVersion,
			access_token: sandbox.envdAccessToken,
		};
	}

	private describe(template: Template): Record<string, unknown> {
		return { id: template.id, snapshot_id: template.snapshotId, commit: template.commit };
	}
}
