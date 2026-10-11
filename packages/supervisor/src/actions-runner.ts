/**
 * CHECKS ON GITHUB ACTIONS (D-70). The team's own workflow runs the checks: Relay pushes the commit to the task's branch,
 * dispatches the workflow there, finds the run for exactly that commit, waits for it to finish, and brings back the
 * `relay-results` artifact's JUnit files and browser results. The run's conclusion is the verdict: `success` passes and
 * anything else fails. Only a workflow that could not be started sends the check to this machine, saying what to fix.
 *
 * The token is the one pull requests use (GH_TOKEN, GITHUB_TOKEN, `gh auth token`). It goes to GitHub's API and to git's
 * github.com credential helper, and nowhere else: an artifact's download, which GitHub redirects to its storage, is
 * fetched from there without it.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CheckFile,
	type CheckRequest,
	type CheckResult,
	type CheckRunner,
	capFiles,
	collectCheckFiles,
	gatesNeedServices,
	LocalCheckRunner,
	MAX_CHECK_FILE_BYTES,
	MAX_CHECK_FILES_BYTES,
	type RunnerUse,
} from "./checks.js";
import type { GateRun } from "./gates.js";
import { pushBranch } from "./git.js";
import { ENV_CREDENTIAL_HELPER, GITHUB_API } from "./github.js";
import { actionsWhere, RUNNER_SERVICES, type RunnerOptions } from "./runners.js";
import { unzipTo } from "./zip.js";

/** The artifact a workflow uploads for Relay: `junit/*.xml` and `browser/` (D-70). */
export const ACTIONS_RESULTS_ARTIFACT = "relay-results";
/** A check on GitHub Actions waits this long for its run without the blueprint's `timeout`. */
export const ACTIONS_DEFAULT_TIMEOUT_MS = 60 * 60_000;

/** How long a dispatched workflow has to show a run for the commit before the check falls back. */
const APPEAR_MS = 3 * 60_000;
const FIRST_POLL_MS = 5_000;
const MAX_POLL_MS = 30_000;
/** A run's `created_at` is GitHub's clock and the dispatch time this machine's, so the two may disagree a little. */
const CLOCK_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ARTIFACT_BYTES = 2 * MAX_CHECK_FILES_BYTES;
const MAX_REASON_CHARS = 300;

export interface ActionsCheckRunnerOptions extends RunnerOptions {
	/** The workflow's file in `.github/workflows/`, as the blueprint names it: `relay-checks.yml`. */
	workflow: string;
	/** `owner/name` on github.com. */
	fullName: string;
	/** The token pull requests use. Undefined when there is none; the check then runs on this machine. */
	token: () => Promise<string | undefined>;
	/** FOR TESTS ONLY: the API's address, never read from the blueprint. */
	api?: string;
	/** FOR TESTS ONLY: shorter waits. */
	timing?: { firstPollMs?: number; maxPollMs?: number; appearMs?: number };
}

interface WorkflowRun {
	id: number;
	run_number?: number;
	head_sha?: string;
	status?: string;
	conclusion?: string | null;
	html_url?: string;
	created_at?: string;
}

interface ApiAnswer {
	status: number;
	body: unknown;
	text: string;
}

/** Why a step could not be taken: the check falls back to this machine with `reason`. */
class Unusable extends Error {}

/** Checks a GitHub Actions workflow runs on the task's commit (D-70). */
export class ActionsCheckRunner implements CheckRunner {
	private readonly local: LocalCheckRunner;
	private readonly api: string;
	/** Runs already counted for a check, so a second check of the same commit never takes the first one's run. */
	private readonly taken = new Set<number>();

	constructor(private readonly options: ActionsCheckRunnerOptions) {
		this.local = new LocalCheckRunner({
			repo: options.repo,
			worktreesDir: options.worktreesDir,
			...(options.docker ? { docker: options.docker } : {}),
			...(options.log ? { log: options.log } : {}),
		});
		this.api = (options.api ?? GITHUB_API).replace(/\/+$/u, "");
	}

	async check(request: CheckRequest): Promise<CheckResult> {
		const { workflow, fullName } = this.options;
		const { task, head, signal } = request;
		if (gatesNeedServices(request.commands)) {
			return this.fallback(request, RUNNER_SERVICES);
		}
		const token = await this.options.token().catch(() => undefined);
		if (!token) {
			return this.fallback(
				request,
				`there is no GitHub token to push ${task.branch} and start ${workflow}: set GH_TOKEN or GITHUB_TOKEN, or run \`gh auth login\``,
			);
		}
		const startedAt = Date.now();
		const deadline = startedAt + (this.options.timeoutMs ?? ACTIONS_DEFAULT_TIMEOUT_MS);
		let run: WorkflowRun;
		try {
			await this.push(request, token);
			const dispatchedAt = Date.now();
			await this.dispatch(request, token);
			run = await this.findRun(request, token, dispatchedAt);
		} catch (error) {
			signal?.throwIfAborted();
			if (error instanceof Unusable) {
				return this.fallback(request, error.message);
			}
			throw error;
		}
		this.taken.add(run.id);
		const where = actionsWhere(workflow, run.run_number);
		const place = `GitHub Actions run${run.run_number === undefined ? "" : ` #${run.run_number}`} of ${workflow} at commit ${head.slice(0, 12)}`;
		const use = (): RunnerUse => ({
			kind: "github_actions",
			target: workflow,
			durationMs: Date.now() - startedAt,
			...(run.html_url ? { url: run.html_url } : {}),
		});
		const finished = await this.waitFor(run, token, deadline, signal);
		if (finished.kind !== "completed") {
			// Best effort: a run left going would go on using the team's minutes.
			await this.call(token, "POST", `/repos/${fullName}/actions/runs/${run.id}/cancel`).catch(() => undefined);
			const gate: GateRun = {
				command: workflow,
				exitCode: null,
				timedOut: finished.kind === "timed out",
				durationMs: Date.now() - startedAt,
				output: `${finished.kind === "timed out" ? `The run timed out after ${Math.round((deadline - startedAt) / 60_000)} min` : "The run was stopped"}, and Relay cancelled it: ${run.html_url ?? `run ${run.id}`}`,
			};
			return { where, place, report: { passed: false, runs: [gate] }, files: [], runner: use() };
		}
		const passed = finished.run.conclusion === "success";
		const gate: GateRun = {
			command: workflow,
			exitCode: passed ? 0 : 1,
			timedOut: false,
			durationMs: Date.now() - startedAt,
			output: passed
				? `The run concluded success: ${finished.run.html_url ?? `run ${run.id}`}`
				: await this.describeFailure(finished.run, token),
		};
		const files = signal?.aborted ? [] : await this.collect(request, run, token);
		return { where, place, report: { passed, runs: [gate] }, files: capFiles(files), runner: use() };
	}

	/** The commit to the task's branch, with the token through git's github.com helper only (D-26). */
	private async push(request: CheckRequest, token: string): Promise<void> {
		const { branch } = request.task;
		try {
			await pushBranch(
				this.options.repo,
				branch,
				{ helper: ENV_CREDENTIAL_HELPER, env: { RELAY_GITHUB_TOKEN: token } },
				request.head,
			);
		} catch (error) {
			throw new Unusable(
				`the push of ${branch} to origin was refused (${gitFailure(error)}): the token needs push access to ${this.options.fullName}`,
			);
		}
	}

	/**
	 * `workflow_dispatch` on the task's branch, with `relay_head` as an input. A workflow that declares no such input
	 * refuses it with a 422, and is dispatched again without it.
	 */
	private async dispatch(request: CheckRequest, token: string): Promise<void> {
		const { workflow, fullName } = this.options;
		const path = `/repos/${fullName}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
		const ref = request.task.branch;
		const post = (body: unknown) =>
			this.call(token, "POST", path, body, request.signal).catch((error: unknown) => {
				throw new Unusable(`GitHub could not be reached to start ${workflow}: ${errorText(error)}`);
			});
		let answer = await post({ ref, inputs: { relay_head: request.head } });
		if (answer.status === 422 && /unexpected inputs/iu.test(answer.text)) {
			answer = await post({ ref });
		}
		if (answer.status === 204 || answer.status === 200) {
			return;
		}
		if (answer.status === 404) {
			throw new Unusable(
				`${workflow} was not found in ${fullName}: commit it to .github/workflows/ on the default branch`,
			);
		}
		if (answer.status === 422 && /workflow_dispatch/iu.test(answer.text)) {
			throw new Unusable(`${workflow} must list \`workflow_dispatch\` under \`on:\``);
		}
		throw new Unusable(`GitHub answered ${answer.status} to starting ${workflow}: ${messageOf(answer)}`);
	}

	/** The run the dispatch made: on the task's branch, created since, and on exactly this commit. */
	private async findRun(request: CheckRequest, token: string, dispatchedAt: number): Promise<WorkflowRun> {
		const { workflow, fullName } = this.options;
		const since = new Date(dispatchedAt - CLOCK_SKEW_MS);
		const query = [
			"event=workflow_dispatch",
			`branch=${encodeURIComponent(request.task.branch)}`,
			`created=${encodeURIComponent(`>=${since.toISOString()}`)}`,
			"per_page=50",
		].join("&");
		const path = `/repos/${fullName}/actions/workflows/${encodeURIComponent(workflow)}/runs?${query}`;
		const appearBy = dispatchedAt + (this.options.timing?.appearMs ?? APPEAR_MS);
		const wait = this.backoff();
		while (Date.now() < appearBy) {
			await sleep(Math.min(wait(), Math.max(0, appearBy - Date.now())), request.signal);
			const answer = await this.call(token, "GET", path, undefined, request.signal).catch(() => undefined);
			const runs = (answer?.body as { workflow_runs?: WorkflowRun[] } | undefined)?.workflow_runs ?? [];
			const found = runs
				.filter(
					(run) =>
						typeof run.id === "number" &&
						run.head_sha === request.head &&
						!this.taken.has(run.id) &&
						Date.parse(run.created_at ?? "") >= since.getTime(),
				)
				.sort((left, right) => Date.parse(left.created_at ?? "") - Date.parse(right.created_at ?? ""))[0];
			if (found) {
				return found;
			}
		}
		throw new Unusable(
			`no run of ${workflow} for commit ${request.head.slice(0, 12)} appeared within ${Math.round((appearBy - dispatchedAt) / 60_000) || 1} min of the dispatch: check that it runs on \`workflow_dispatch\` and that Actions is turned on for ${fullName}`,
		);
	}

	private async waitFor(
		run: WorkflowRun,
		token: string,
		deadline: number,
		signal: AbortSignal | undefined,
	): Promise<{ kind: "completed"; run: WorkflowRun } | { kind: "timed out" } | { kind: "stopped" }> {
		const path = `/repos/${this.options.fullName}/actions/runs/${run.id}`;
		const wait = this.backoff();
		let current = run;
		while (current.status !== "completed") {
			if (Date.now() >= deadline) {
				return { kind: "timed out" };
			}
			try {
				await sleep(Math.min(wait(), Math.max(0, deadline - Date.now())), signal);
			} catch (error) {
				if (signal?.aborted) return { kind: "stopped" };
				throw error;
			}
			// A failed request is GitHub having a bad moment: the run is asked about again until the timeout.
			const answer = await this.call(token, "GET", path, undefined, signal).catch(() => undefined);
			if (signal?.aborted) return { kind: "stopped" };
			if (answer?.status === 200 && answer.body && typeof answer.body === "object") {
				current = { ...current, ...(answer.body as WorkflowRun) };
			}
		}
		return { kind: "completed", run: current };
	}

	/** The run's conclusion, its page, and each failed job with the steps that failed in it. */
	private async describeFailure(run: WorkflowRun, token: string): Promise<string> {
		const lines = [
			`The run concluded ${run.conclusion ?? "without a conclusion"}: ${run.html_url ?? `run ${run.id}`}`,
		];
		const answer = await this.call(
			token,
			"GET",
			`/repos/${this.options.fullName}/actions/runs/${run.id}/jobs?per_page=100`,
		).catch(() => undefined);
		const jobs =
			(
				answer?.body as
					| {
							jobs?: Array<{
								name?: string;
								conclusion?: string | null;
								steps?: Array<{ name?: string; conclusion?: string | null }>;
							}>;
					  }
					| undefined
			)?.jobs ?? [];
		for (const job of jobs) {
			if (!job.conclusion || job.conclusion === "success" || job.conclusion === "skipped") continue;
			const steps = (job.steps ?? [])
				.filter((step) => step.conclusion && step.conclusion !== "success" && step.conclusion !== "skipped")
				.map((step) => `\`${step.name ?? "a step"}\``);
			lines.push(
				`- job \`${job.name ?? "a job"}\` ${job.conclusion}${steps.length > 0 ? ` at step ${steps.join(", ")}` : ""}`,
			);
		}
		return lines.join("\n");
	}

	/** The `relay-results` artifact's JUnit files and browser results, when the run uploaded one (D-45, D-51). */
	private async collect(request: CheckRequest, run: WorkflowRun, token: string): Promise<CheckFile[]> {
		const { workflow, fullName, log } = this.options;
		const answer = await this.call(
			token,
			"GET",
			`/repos/${fullName}/actions/runs/${run.id}/artifacts?name=${ACTIONS_RESULTS_ARTIFACT}&per_page=100`,
		).catch(() => undefined);
		const artifact = (
			(
				answer?.body as
					| {
							artifacts?: Array<{
								name?: string;
								expired?: boolean;
								size_in_bytes?: number;
								archive_download_url?: string;
							}>;
					  }
					| undefined
			)?.artifacts ?? []
		).find((item) => item.name === ACTIONS_RESULTS_ARTIFACT && item.expired !== true && item.archive_download_url);
		if (!artifact?.archive_download_url) {
			return [];
		}
		if ((artifact.size_in_bytes ?? 0) > MAX_ARTIFACT_BYTES) {
			log?.(`${request.task.id} left out the ${ACTIONS_RESULTS_ARTIFACT} artifact: it is larger than Relay keeps`);
			return [];
		}
		const scratch = await mkdtemp(join(tmpdir(), "relay-actions-"));
		try {
			const zip = await this.download(artifact.archive_download_url, token);
			await unzipTo(zip, scratch, { maxEntryBytes: MAX_CHECK_FILE_BYTES, maxTotalBytes: MAX_ARTIFACT_BYTES });
			return await collectCheckFiles(scratch, workflow, { [workflow]: "junit" }, new Set(), "browser");
		} catch (error) {
			log?.(`${request.task.id} could not read the ${ACTIONS_RESULTS_ARTIFACT} artifact: ${errorText(error)}`);
			return [];
		} finally {
			await rm(scratch, { recursive: true, force: true });
		}
	}

	/** The artifact's zip. GitHub's API answers with a redirect to its storage, which is fetched without the token. */
	private async download(url: string, token: string): Promise<Uint8Array> {
		if (!url.startsWith(`${this.api}/`)) {
			throw new Error("its address is not GitHub's API");
		}
		const first = await fetch(url, {
			headers: this.headers(token),
			redirect: "manual",
			signal: AbortSignal.timeout(10 * 60_000),
		});
		const location = first.headers.get("location");
		const response =
			first.status >= 300 && first.status < 400 && location
				? await fetch(new URL(location, url), { redirect: "follow", signal: AbortSignal.timeout(10 * 60_000) })
				: first;
		if (!response.ok) {
			throw new Error(`the download answered ${response.status}`);
		}
		return new Uint8Array(await response.arrayBuffer());
	}

	private async call(
		token: string,
		method: string,
		path: string,
		body?: unknown,
		signal?: AbortSignal,
	): Promise<ApiAnswer> {
		const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		const response = await fetch(`${this.api}${path}`, {
			method,
			headers: {
				...this.headers(token),
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		const text = await response.text();
		let parsed: unknown;
		try {
			parsed = text ? JSON.parse(text) : undefined;
		} catch {
			parsed = undefined;
		}
		return { status: response.status, body: parsed, text };
	}

	private headers(token: string): Record<string, string> {
		return {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${token}`,
			"User-Agent": "relay-queue",
			"X-GitHub-Api-Version": "2022-11-28",
		};
	}

	/** Waits that start at about 5 s and grow to about 30 s. */
	private backoff(): () => number {
		let next = this.options.timing?.firstPollMs ?? FIRST_POLL_MS;
		const max = this.options.timing?.maxPollMs ?? MAX_POLL_MS;
		return () => {
			const now = next;
			next = Math.min(max, Math.round(next * 1.5));
			return now;
		};
	}

	private async fallback(request: CheckRequest, reason: string): Promise<CheckResult> {
		const result = await this.local.check(request);
		return { ...result, fallback: reason, fallbackFrom: "github_actions" };
	}
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", stop);
			resolve();
		}, ms);
		const stop = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", stop, { once: true });
	});
}

/** What git said when a push failed, in one line, without the command it ran. */
function gitFailure(error: unknown): string {
	const stderr = (error as { stderr?: unknown }).stderr;
	const lines = (typeof stderr === "string" ? stderr : errorText(error))
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("Command failed:") && !line.startsWith("To "));
	const line = lines.find((text) => /^(remote:|!|error:|fatal:)/u.test(text)) ?? lines[0] ?? "git push failed";
	return line.length > MAX_REASON_CHARS ? `${line.slice(0, MAX_REASON_CHARS)}…` : line;
}

function messageOf(answer: ApiAnswer): string {
	const message = (answer.body as { message?: unknown } | undefined)?.message;
	const text = typeof message === "string" ? message : answer.text;
	const line = text.replace(/\s+/gu, " ").trim() || "no message";
	return line.length > MAX_REASON_CHARS ? `${line.slice(0, MAX_REASON_CHARS)}…` : line;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
