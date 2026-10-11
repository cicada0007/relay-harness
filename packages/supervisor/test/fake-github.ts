/**
 * A fake of the part of GitHub's API the Actions runner uses (D-70), on localhost, and a ZIP writer for its artifacts.
 * A dispatch makes a run on the commit the branch points at in `origin`, the bare repository the test pushes to.
 */

import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { crc32, deflateRawSync } from "node:zlib";

export const FULL_NAME = "acme/widgets";
export const WORKFLOW = "relay-checks.yml";

export interface FakeRun {
	id: number;
	run_number: number;
	head_sha: string;
	head_branch: string;
	event: string;
	status: "queued" | "in_progress" | "completed";
	conclusion: string | null;
	html_url: string;
	created_at: string;
	polls: number;
}

export interface FakeGitHubOptions {
	/** The bare repository pushes go to: a dispatch runs on what its branch points at. */
	origin: string;
	workflowExists?: boolean;
	dispatchable?: boolean;
	/** False for a workflow that declares no `relay_head` input, which GitHub refuses with a 422. */
	acceptsInputs?: boolean;
	/** False for a dispatch that never shows a run. */
	createsRun?: boolean;
	/** Also starts a newer run of the same workflow on another commit, as a person's own dispatch would. */
	decoy?: boolean;
	/** The run is completed on this poll of it. Undefined: never. */
	completeAfterPolls?: number;
	/** The run's conclusion, or how a run comes to one: an end-to-end test runs the workflow's command there. */
	conclusion?: string | ((run: FakeRun) => string);
	jobs?: Array<{ name: string; conclusion: string; steps: Array<{ name: string; conclusion: string }> }>;
	/** The `relay-results` artifact's zip, when the run uploads one. */
	artifact?: Uint8Array | ((run: FakeRun) => Uint8Array | undefined);
}

export interface FakeRequest {
	method: string;
	path: string;
	authorization?: string;
	body?: unknown;
}

export class FakeGitHub {
	readonly requests: FakeRequest[] = [];
	/** Requests to the artifact storage GitHub redirects to, which must carry no token. */
	readonly storage: FakeRequest[] = [];
	readonly runs: FakeRun[] = [];
	readonly cancelled: number[] = [];
	private server?: Server;
	base = "";
	private nextRun = 1;

	constructor(readonly options: FakeGitHubOptions) {}

	async start(): Promise<string> {
		const server = createServer((request, response) => {
			void this.handle(request, response).catch((error: unknown) => {
				response.writeHead(500).end(String(error));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		this.server = server;
		this.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		return this.base;
	}

	async stop(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		if (server) {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	}

	/** API requests only: what a test means by "GitHub was asked". */
	apiCalls(): FakeRequest[] {
		return this.requests;
	}

	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const url = new URL(request.url ?? "/", this.base);
		let text = "";
		for await (const chunk of request) text += String(chunk);
		const body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
		const record: FakeRequest = {
			method: request.method ?? "GET",
			path: `${url.pathname}${url.search}`,
			...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
			...(body ? { body } : {}),
		};
		const json = (status: number, value?: unknown) => {
			response.writeHead(status, { "content-type": "application/json" });
			response.end(value === undefined ? "" : JSON.stringify(value));
		};
		if (url.pathname.startsWith("/storage/")) {
			this.storage.push(record);
			const stored = this.runs.find((candidate) => url.pathname === `/storage/artifact-${candidate.id}.zip`);
			response.writeHead(200, { "content-type": "application/zip" });
			response.end(Buffer.from((stored && this.artifactOf(stored)) ?? new Uint8Array()));
			return;
		}
		this.requests.push(record);
		const repo = `/repos/${FULL_NAME}`;
		const workflow = `${repo}/actions/workflows/${WORKFLOW}`;
		if (record.method === "POST" && url.pathname === `${workflow}/dispatches`) {
			if (this.options.workflowExists === false) return json(404, { message: "Not Found" });
			if (this.options.dispatchable === false) {
				return json(422, { message: "Workflow does not have 'workflow_dispatch' trigger" });
			}
			const inputs = body?.inputs as Record<string, unknown> | undefined;
			if (inputs && this.options.acceptsInputs === false) {
				return json(422, { message: 'Unexpected inputs provided: ["relay_head"]' });
			}
			const ref = String(body?.ref ?? "");
			if (this.options.createsRun !== false) {
				const sha = execFileSync("git", ["rev-parse", `refs/heads/${ref}`], {
					cwd: this.options.origin,
					encoding: "utf8",
				}).trim();
				this.addRun(sha, ref);
				if (this.options.decoy) {
					// Newer, and listed first: a run of the same workflow on someone else's commit.
					this.addRun("f".repeat(40), ref, 1_000);
				}
			}
			return json(204);
		}
		if (record.method === "GET" && url.pathname === `${workflow}/runs`) {
			if (this.options.workflowExists === false) return json(404, { message: "Not Found" });
			const branch = url.searchParams.get("branch");
			const event = url.searchParams.get("event");
			const runs = this.runs
				.filter((run) => (!branch || run.head_branch === branch) && (!event || run.event === event))
				.sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
			return json(200, { total_count: runs.length, workflow_runs: runs.map(publicRun) });
		}
		const runMatch = url.pathname.match(new RegExp(`^${repo}/actions/runs/(\\d+)(/jobs|/artifacts|/cancel)?$`, "u"));
		const run = runMatch ? this.runs.find((candidate) => candidate.id === Number(runMatch[1])) : undefined;
		if (runMatch && !run) return json(404, { message: "Not Found" });
		if (run && record.method === "POST" && runMatch?.[2] === "/cancel") {
			this.cancelled.push(run.id);
			run.status = "completed";
			run.conclusion = "cancelled";
			return json(202, {});
		}
		if (run && runMatch?.[2] === "/jobs") {
			return json(200, { total_count: 1, jobs: this.options.jobs ?? [] });
		}
		if (run && runMatch?.[2] === "/artifacts") {
			const zip = this.artifactOf(run);
			const artifacts = zip
				? [
						{
							id: run.id,
							name: "relay-results",
							expired: false,
							size_in_bytes: zip.byteLength,
							archive_download_url: `${this.base}${repo}/actions/artifacts/${run.id}/zip`,
						},
					]
				: [];
			return json(200, { total_count: artifacts.length, artifacts });
		}
		if (run && record.method === "GET") {
			run.polls++;
			const done = this.options.completeAfterPolls;
			if (run.status !== "completed") {
				if (done !== undefined && run.polls >= done) {
					const { conclusion } = this.options;
					run.status = "completed";
					run.conclusion = typeof conclusion === "function" ? conclusion(run) : (conclusion ?? "success");
				} else {
					run.status = "in_progress";
				}
			}
			return json(200, publicRun(run));
		}
		const download = url.pathname.match(new RegExp(`^${repo}/actions/artifacts/(\\d+)/zip$`, "u"));
		if (record.method === "GET" && download) {
			response.writeHead(302, { location: `${this.base}/storage/artifact-${download[1]}.zip?sig=signed` });
			response.end();
			return;
		}
		json(404, { message: "Not Found" });
	}

	private artifactOf(run: FakeRun): Uint8Array | undefined {
		const { artifact } = this.options;
		return typeof artifact === "function" ? artifact(run) : artifact;
	}

	private addRun(sha: string, branch: string, laterMs = 0): FakeRun {
		const id = 1000 + this.nextRun;
		const run: FakeRun = {
			id,
			run_number: this.nextRun++,
			head_sha: sha,
			head_branch: branch,
			event: "workflow_dispatch",
			status: "queued",
			conclusion: null,
			html_url: `https://github.com/${FULL_NAME}/actions/runs/${id}`,
			created_at: new Date(Date.now() + laterMs).toISOString(),
			polls: 0,
		};
		this.runs.push(run);
		return run;
	}
}

function publicRun(run: FakeRun): Omit<FakeRun, "polls"> {
	const { polls: _polls, ...rest } = run;
	return rest;
}

/** A ZIP archive of `files`, deflated, as GitHub packs an artifact. */
export function zipOf(files: Record<string, string>): Uint8Array {
	const parts: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const [name, text] of Object.entries(files)) {
		const data = Buffer.from(text);
		const deflated = deflateRawSync(data);
		const crc = crc32(data);
		const nameBytes = Buffer.from(name);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(8, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(deflated.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		parts.push(local, nameBytes, deflated);
		const entry = Buffer.alloc(46);
		entry.writeUInt32LE(0x02014b50, 0);
		entry.writeUInt16LE(20, 4);
		entry.writeUInt16LE(20, 6);
		entry.writeUInt16LE(8, 10);
		entry.writeUInt32LE(crc, 16);
		entry.writeUInt32LE(deflated.length, 20);
		entry.writeUInt32LE(data.length, 24);
		entry.writeUInt16LE(nameBytes.length, 28);
		entry.writeUInt32LE(offset, 42);
		central.push(entry, nameBytes);
		offset += 30 + nameBytes.length + deflated.length;
	}
	const directory = Buffer.concat(central);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(Object.keys(files).length, 8);
	end.writeUInt16LE(Object.keys(files).length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return new Uint8Array(Buffer.concat([...parts, directory, end]));
}
