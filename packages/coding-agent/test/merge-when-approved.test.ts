/**
 * P4 option 2, "Fine as is — merge once @api-team approves": Relay asks GitHub to merge the pull request once it is
 * approved and CI is green (auto-merge, squash), and never merges it itself before then.
 */

import { describe, expect, it } from "vitest";
import { mergePullRequestWhenApproved } from "../src/cli/task-ports.js";

function fakeFetch(answers: Array<{ status: number; body: unknown }>) {
	const asked: Array<{ url: string; method: string; body?: unknown }> = [];
	const impl = (async (url: string, init?: RequestInit) => {
		asked.push({
			url,
			method: init?.method ?? "GET",
			...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
		});
		const answer = answers.shift() ?? { status: 500, body: {} };
		return new Response(JSON.stringify(answer.body), { status: answer.status });
	}) as unknown as typeof fetch;
	return { asked, impl };
}

describe("merge once approved", () => {
	it("turns on GitHub's auto-merge (squash) for the pull request, and merges nothing itself", async () => {
		const { asked, impl } = fakeFetch([
			{ status: 200, body: { node_id: "PR_kw231" } },
			{ status: 200, body: { data: { enablePullRequestAutoMerge: { pullRequest: { number: 231 } } } } },
		]);
		await mergePullRequestWhenApproved("tok", "scriptonia/scriptonia", 231, impl);
		expect(asked.map((each) => `${each.method} ${each.url}`)).toEqual([
			"GET https://api.github.com/repos/scriptonia/scriptonia/pulls/231",
			"POST https://api.github.com/graphql",
		]);
		const query = asked[1]?.body as { query: string; variables: { id: string } };
		expect(query.query).toContain("enablePullRequestAutoMerge");
		expect(query.query).toContain("SQUASH");
		expect(query.variables).toEqual({ id: "PR_kw231" });
		expect(asked.some((each) => each.url.endsWith("/merge"))).toBe(false);
	});

	it("says GitHub's reason when it won't, and that nothing was merged", async () => {
		const { impl } = fakeFetch([
			{ status: 200, body: { node_id: "PR_kw231" } },
			{ status: 200, body: { errors: [{ message: "Auto merge is not allowed for this repository" }] } },
		]);
		await expect(mergePullRequestWhenApproved("tok", "scriptonia/scriptonia", 231, impl)).rejects.toThrow(
			"GitHub won't merge PR #231 once it is approved: Auto merge is not allowed for this repository. Nothing was merged.",
		);
	});
});
