/**
 * Every workflow file must actually parse, and declare a trigger and a job.
 *
 * THE DEFECT THIS IS WRITTEN AGAINST. refresh-models.yml shipped to main with a
 * multi-line shell string whose continuation lines sat at column 0. That closed
 * the enclosing `run: |` block scalar, so the file was not valid YAML. GitHub's
 * response to an unparseable workflow is quiet in the worst way: it registers
 * NO triggers — `workflow_dispatch` returned "Workflow does not have
 * 'workflow_dispatch' trigger" — and it creates a run with zero jobs that fails
 * instantly on every push. A scheduled job that can never fire, and a red mark
 * on main for anyone who looks.
 *
 * It shipped because it was checked with regexes over the text — steps counted,
 * actions confirmed SHA-pinned, tabs rejected — and every one of those passed
 * on a file that no YAML parser would accept. A structural proxy is not a
 * parse.
 *
 * It also checks one wiring rule that logic tests cannot see. A gate whose
 * script reads `pr.labels` — every label-based opt-out we have — is inert
 * unless the workflow also listens for `labeled` and `unlabeled`: applying the
 * label changes nothing, and the failed check sits there with no way to re-run
 * it short of pushing a commit. The Linear gate shipped in exactly that state,
 * and scripts/check-workflow-gates.mjs would still have passed every case,
 * because the logic was right and only the wiring was missing.
 *
 * This uses the real parser the repo already depends on, so it costs nothing
 * and needs no network.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const dir = join(process.cwd(), ".github", "workflows");
const files = readdirSync(dir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));

if (files.length === 0) {
	console.error("No workflow files found — this check is looking in the wrong place.");
	process.exit(1);
}

let failed = 0;
for (const file of files) {
	const path = join(dir, file);
	let doc;
	try {
		doc = parse(readFileSync(path, "utf8"));
	} catch (error) {
		console.error(`${file}: does not parse — ${error instanceof Error ? error.message : String(error)}`);
		failed += 1;
		continue;
	}

	/* YAML 1.1 reads a bare `on` as the boolean true, which is why this looks
	   for both. GitHub accepts the file either way; the check must too. */
	const triggers = doc?.on ?? doc?.[true];
	if (triggers === undefined || triggers === null) {
		console.error(`${file}: declares no triggers. GitHub would register it and never run it.`);
		failed += 1;
	}

	const jobs = doc?.jobs;
	if (jobs === undefined || Object.keys(jobs).length === 0) {
		console.error(`${file}: declares no jobs.`);
		failed += 1;
		continue;
	}

	/* A script that reads pr.labels is a label-driven gate, and a label-driven
	   gate that does not wake on label changes cannot be opted out of. */
	const scripts = Object.values(jobs).flatMap((job) =>
		(job?.steps ?? []).map((step) => step?.with?.script).filter((script) => typeof script === "string"),
	);
	const readsLabels = scripts.some((script) => script.includes("pr.labels"));
	if (readsLabels) {
		const types = triggers?.pull_request?.types ?? [];
		const missing = ["labeled", "unlabeled"].filter((type) => !types.includes(type));
		if (missing.length > 0) {
			console.error(
				`${file}: its script reads pr.labels, but pull_request.types is missing ${missing.join(" and ")}. ` +
					"Applying the label would not re-run the check, so the opt-out cannot be used.",
			);
			failed += 1;
		}
	}
}

if (failed > 0) {
	console.error(`\n${failed} workflow problem(s).`);
	process.exit(1);
}
console.log(`Workflow check passed (${files.length} files).`);
