/**
 * scripts/publish-release-local.mjs publishes releases from a laptop because
 * GitHub Actions no longer runs. It is only safe while it does exactly what
 * .github/workflows/build-binaries.yml does, so most of these tests read the
 * workflow itself: a change to a content type, a cache header or the pack
 * command there fails here until the local path changes with it.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
	ALLOW_UNMERGED_FLAG,
	BETA_ENVIRONMENT,
	betaDeploymentRequest,
	betaReleaseNotes,
	betaVersion,
	compareRelease,
	extractReleaseNotes,
	failureReason,
	installBaseUrl,
	keyPrefixFromBaseUrl,
	manifestShape,
	objectMetadata,
	parseDeployments,
	parseReleaseArgs,
	parseSha256Sums,
	productionReleaseArgs,
	publicUrl,
	RELEASE_ADDITIONS,
	RELEASE_BASE_URL,
	RELEASE_SOAK_DAYS_DEFAULT,
	type ReleaseFacts,
	redact,
	refusalReasons,
	releaseObjectNames,
	releaseSoakDays,
	renderInstaller,
	soakDecision,
	soakReleaseNotes,
	uploadPlan,
	withRetries,
	wranglerPutArgs,
} from "../../../scripts/lib/local-release.mjs";
import {
	addSignature,
	appendSignatures,
	checkSignatureFile,
	describeSigners,
	findSshKeygen,
	namespaceFor,
	signWithKey,
} from "../../../scripts/lib/release-signing.mjs";
import { type TrustFile, validateTrust } from "../../../scripts/lib/release-trust.mjs";
import {
	applyWithdrawal,
	emptyWithdrawnList,
	renderWithdrawnList,
	validateWithdrawnList,
} from "../../../scripts/lib/withdrawn-list.mjs";
import { parseWithdrawnList, refreshWithdrawnList, withdrawnEntryFor } from "../src/utils/withdrawn-versions.js";
import {
	hardwareEd25519Key,
	hasSshKeygen,
	NAMESPACE,
	softwareKey,
	trustFor,
	WITHDRAWN_NAMESPACE,
} from "./release-signature-keys.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const workflowText = readFileSync(join(repoRoot, ".github/workflows/build-binaries.yml"), "utf8");
const workflow = parse(workflowText) as {
	jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>;
};
const runOf = (job: string, step: string): string => {
	const found = workflow.jobs[job].steps.find((s) => s.name === step);
	if (!found?.run) throw new Error(`workflow step "${step}" not found in job ${job}`);
	return found.run;
};

/** Every `aws s3 cp` in the publish job: destination file name, content type, cache control. */
function workflowUploads(): Array<{ name: string; contentType: string; cacheControl: string }> {
	const uploads: Array<{ name: string; contentType: string; cacheControl: string }> = [];
	for (const step of workflow.jobs.publish.steps) {
		const run = (step.run ?? "").replace(/\\\n\s*/gu, " ");
		const re =
			/aws s3 cp \S+ +"s3:\/\/\$\{R2_BUCKET\}\/\$\{KEY_PREFIX\}(.*?)" +--endpoint-url "\$R2_ENDPOINT_URL" +--content-type (\S+) +--cache-control ('[^']*'|\S+)/gu;
		for (const match of run.matchAll(re)) {
			const destination = match[1];
			const name = destination.includes("basename") ? "artifact.tgz" : destination.split("/").pop()!;
			uploads.push({ name, contentType: match[2], cacheControl: match[3].replace(/^'|'$/gu, "") });
		}
	}
	return uploads;
}

const facts = (overrides: Partial<ReleaseFacts> = {}): ReleaseFacts => ({
	nodeMajor: 22,
	pathNodeMajor: 22,
	dirty: "",
	head: "f6280ad0232f88d14444af40b89a11a9e26586a2",
	originMain: "f6280ad0232f88d14444af40b89a11a9e26586a2",
	packageVersion: "0.6.104",
	liveStable: "v0.6.103",
	tagCommit: undefined,
	wranglerOk: true,
	ghOk: true,
	uvOk: true,
	betaRun: { number: 164, attempt: 2, source: "test" },
	...overrides,
});

describe("matches the workflow", () => {
	it("uses the same object metadata as every aws s3 cp in the publish job", () => {
		const uploads = workflowUploads();
		expect(uploads.length).toBeGreaterThanOrEqual(12);
		for (const upload of uploads) {
			expect(objectMetadata(upload.name), upload.name).toEqual({
				contentType: upload.contentType,
				cacheControl: upload.cacheControl,
			});
		}
		expect(new Set(uploads.map((u) => u.name))).toEqual(
			new Set([
				"artifact.tgz",
				"SHA256SUMS",
				"latest.json",
				"stable",
				"install.sh",
				"install-beta.sh",
				"beta.json",
				"beta",
			]),
		);
	});

	it("packs with the workflow's flags", () => {
		const script = readFileSync(join(repoRoot, "scripts/publish-release-local.mjs"), "utf8");
		const production = runOf("build", "Pack production release");
		expect(production).toContain("--channel stable");
		expect(production).toContain("--out-dir packages/coding-agent/release/production");
		expect(script).toContain('const productionOut = "packages/coding-agent/release/production"');
		expect(runOf("build", "Pack beta release")).toContain("--out-dir packages/coding-agent/release/beta");
		expect(script).toContain('const betaOut = "packages/coding-agent/release/beta"');
		for (const command of ["npm ci", "npm run build", "npm run check:release"]) {
			expect(workflowText).toContain(`run: ${command}`);
		}
		expect(script).toContain('step("Install dependencies", "npm", ["ci"])');
		expect(script).toContain('step("Build", "npm", ["run", "build"])');
		expect(script).toContain('step("Check", "npm", ["run", "check:release"])');
	});

	it("derives the key prefix exactly as the shell does", () => {
		expect(keyPrefixFromBaseUrl("https://relayevals.com/harness")).toBe("harness/");
		expect(keyPrefixFromBaseUrl("https://relayevals.com/harness/")).toBe("harness/");
		expect(keyPrefixFromBaseUrl("https://relayevals.com")).toBe("");
		expect(keyPrefixFromBaseUrl("https://relayevals.com/")).toBe("");
		expect(keyPrefixFromBaseUrl("https://host/a/b")).toBe("a/b/");
		expect(keyPrefixFromBaseUrl(RELEASE_BASE_URL)).toBe("harness/");
	});

	it("renders the installer with the workflow's two substitutions", () => {
		const source = 'base="__RELAY_DOWNLOAD_BASE_URL__"\nchannel="__RELAY_DEFAULT_RELEASE_CHANNEL__"\n';
		expect(renderInstaller(source, "https://relayevals.com/harness/", "beta")).toBe(
			'base="https://relayevals.com/harness"\nchannel="beta"\n',
		);
		expect(installBaseUrl("https://relayevals.com/harness")).toBe("https://relayevals.com/harness");
		const real = readFileSync(join(repoRoot, "install.sh"), "utf8");
		const rendered = renderInstaller(real, RELEASE_BASE_URL, "stable");
		expect(rendered).toContain(':-https://relayevals.com/harness}"\nrelay_base_url=');
		expect(rendered).toContain('relay_default_release_channel="stable"');
	});

	it("names the beta version as the release context does", () => {
		expect(betaVersion("0.6.104", 164, 2, "f6280ad0232f88d14444af40b89a11a9e26586a2")).toBe(
			"0.6.104-beta.164.2.f6280ad",
		);
		expect(betaReleaseNotes("abc")).toBe("Automated beta build from `main` (`abc`).\n");
	});
});

describe("release notes", () => {
	const changelog = [
		"# Changelog",
		"",
		"## [0.6.104] - 2026-10-02",
		"",
		"- Changed one.",
		"- Fixed two.",
		"",
		"## [0.6.103] - 2026-10-01",
		"",
		"- Older.",
		"",
	].join("\n");

	it("takes the version's section and stops at the next one", () => {
		expect(extractReleaseNotes(changelog, "0.6.104")).toBe("\n- Changed one.\n- Fixed two.\n\n");
		expect(extractReleaseNotes(changelog, "0.6.103")).toBe("\n- Older.\n");
	});

	it("falls back to the workflow's one-line note", () => {
		expect(extractReleaseNotes(changelog, "0.6.105")).toBe("Release v0.6.105\n");
	});

	it("does not take a longer version for a shorter one", () => {
		expect(extractReleaseNotes(changelog, "0.6.10")).toBe("Release v0.6.10\n");
	});

	it("finds the real changelog's current section", () => {
		const real = readFileSync(join(repoRoot, "packages/coding-agent/CHANGELOG.md"), "utf8");
		const version = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version as string;
		expect(extractReleaseNotes(real, version)).not.toBe(`Release v${version}\n`);
	});
});

describe("upload plan", () => {
	const tarballs = (v: string) =>
		["relay-worker", "relay-ai", "relay-core", "relay-tui", "relay-supervisor"].map((n) => `${n}-${v}.tgz`);
	const plan = uploadPlan({
		keyPrefix: "harness/",
		production: { version: "0.6.104", dir: "/p", tarballs: tarballs("0.6.104") },
		beta: {
			version: "0.6.104-beta.164.2.f6280ad",
			dir: "/b",
			tarballs: tarballs("0.6.104-beta.164.2.f6280ad"),
			advance: true,
		},
		installers: { stable: "/i/stable.sh", beta: "/i/beta.sh" },
	});

	it("uploads immutable files first and stable last", () => {
		const stages = plan.map((e) => e.stage);
		expect(stages.lastIndexOf("immutable")).toBeLessThan(stages.indexOf("pointer"));
		expect(plan.at(-1)).toMatchObject({ key: "harness/stable", file: "/p/stable", stage: "channel" });
		expect(plan.filter((e) => e.stage === "channel")).toHaveLength(1);
	});

	it("puts every object under the release prefix the workflow uses", () => {
		expect(plan.map((e) => e.key)).toEqual([
			"harness/releases/v0.6.104/relay-ai-0.6.104.tgz",
			"harness/releases/v0.6.104/relay-core-0.6.104.tgz",
			"harness/releases/v0.6.104/relay-supervisor-0.6.104.tgz",
			"harness/releases/v0.6.104/relay-tui-0.6.104.tgz",
			"harness/releases/v0.6.104/relay-worker-0.6.104.tgz",
			"harness/releases/v0.6.104/SHA256SUMS",
			"harness/releases/v0.6.104-beta.164.2.f6280ad/relay-ai-0.6.104-beta.164.2.f6280ad.tgz",
			"harness/releases/v0.6.104-beta.164.2.f6280ad/relay-core-0.6.104-beta.164.2.f6280ad.tgz",
			"harness/releases/v0.6.104-beta.164.2.f6280ad/relay-supervisor-0.6.104-beta.164.2.f6280ad.tgz",
			"harness/releases/v0.6.104-beta.164.2.f6280ad/relay-tui-0.6.104-beta.164.2.f6280ad.tgz",
			"harness/releases/v0.6.104-beta.164.2.f6280ad/relay-worker-0.6.104-beta.164.2.f6280ad.tgz",
			"harness/releases/v0.6.104-beta.164.2.f6280ad/SHA256SUMS",
			"harness/latest.json",
			"harness/beta.json",
			"harness/beta",
			"harness/install.sh",
			"harness/install-beta.sh",
			"harness/stable",
		]);
	});

	it("leaves the beta pointers alone when main has moved on, as the workflow does", () => {
		const held = uploadPlan({
			keyPrefix: "harness/",
			production: { version: "0.6.104", dir: "/p", tarballs: tarballs("0.6.104") },
			beta: {
				version: "0.6.104-beta.1.1.abcdef0",
				dir: "/b",
				tarballs: tarballs("0.6.104-beta.1.1.abcdef0"),
				advance: false,
			},
			installers: { stable: "/i/stable.sh", beta: "/i/beta.sh" },
		});
		expect(held.map((e) => e.name)).not.toContain("beta.json");
		expect(held.map((e) => e.name)).not.toContain("beta");
		expect(held.filter((e) => e.key.includes("-beta.1.1.abcdef0/"))).toHaveLength(6);
	});

	it("maps keys to public addresses through the router", () => {
		expect(publicUrl(RELEASE_BASE_URL, "harness/", "harness/releases/v0.6.104/SHA256SUMS")).toBe(
			"https://relayevals.com/harness/releases/v0.6.104/SHA256SUMS",
		);
		expect(() => publicUrl(RELEASE_BASE_URL, "harness/", "site/x")).toThrow();
	});

	it("passes metadata to wrangler as flags and no credential", () => {
		const args = wranglerPutArgs(plan[0]);
		expect(args).toEqual([
			"r2",
			"object",
			"put",
			"relay-downloads/harness/releases/v0.6.104/relay-ai-0.6.104.tgz",
			"--file",
			"/p/relay-ai-0.6.104.tgz",
			"--content-type",
			"application/gzip",
			"--cache-control",
			"public, max-age=31536000, immutable",
			"--remote",
		]);
		expect(args.join(" ")).not.toMatch(/token|bearer|secret/iu);
	});

	it("refuses to invent metadata for an object the workflow never uploads", () => {
		expect(() => objectMetadata("notes.md")).toThrow(/uploads no object/u);
	});
});

describe("refusals", () => {
	it("goes when everything holds", () => {
		expect(refusalReasons(facts())).toEqual([]);
	});

	it.each([
		["a dirty tree", { dirty: " M install.sh" }, /not clean/u],
		["HEAD behind origin/main", { originMain: "0".repeat(40) }, /is not origin\/main/u],
		["Node 25", { nodeMajor: 25 }, /Node 22 is required/u],
		["Node 25 on PATH", { pathNodeMajor: 25 }, /Node 22 is required/u],
		["a version that is already stable", { liveStable: "v0.6.104" }, /already the live stable/u],
		["a version older than stable", { liveStable: "v0.6.105" }, /newer than v0\.6\.104/u],
		["an unreadable stable", { liveStable: undefined }, /could not read the live stable/u],
		["a requested version that is not package.json's", { requestedVersion: "0.6.105" }, /does not match/u],
		["a non-plain version", { packageVersion: "0.6.104-rc.1" }, /plain semver/u],
		["a tag on another commit", { tagCommit: "1".repeat(40) }, /already points to/u],
		["no wrangler login", { wranglerOk: false }, /wrangler login/u],
		["no gh login", { ghOk: false }, /gh auth login/u],
		["no uv", { uvOk: false }, /uv/u],
		["no beta run number", { betaRun: undefined }, /--beta-run/u],
	] as const)("refuses %s", (_label, overrides, pattern) => {
		const reasons = refusalReasons(facts(overrides as Partial<ReleaseFacts>));
		expect(reasons).toHaveLength(1);
		expect(reasons[0]).toMatch(pattern);
	});

	it("allows a retry when the tag already points at HEAD", () => {
		expect(refusalReasons(facts({ tagCommit: facts().head }))).toEqual([]);
	});

	it("lets a dry run rehearse an unmerged HEAD, and nothing else", () => {
		const unmerged = { originMain: "0".repeat(40), allowUnmerged: true };
		expect(refusalReasons(facts(unmerged))).toEqual([]);
		expect(refusalReasons(facts({ ...unmerged, dirty: " M install.sh" }))).toHaveLength(1);
	});
});

describe("command line", () => {
	it("is a dry run by default", () => {
		expect(parseReleaseArgs([])).toMatchObject({ publish: false, allowUnmerged: false });
		expect(parseReleaseArgs(["--publish", "--version", "v0.6.105"])).toMatchObject({
			publish: true,
			version: "0.6.105",
		});
		expect(parseReleaseArgs(["--beta-run", "164.2"]).betaRun).toEqual({
			number: 164,
			attempt: 2,
			source: "--beta-run",
		});
	});

	it("never publishes an unmerged HEAD", () => {
		expect(parseReleaseArgs([ALLOW_UNMERGED_FLAG]).allowUnmerged).toBe(true);
		expect(() => parseReleaseArgs([ALLOW_UNMERGED_FLAG, "--publish"])).toThrow(/dry runs only/u);
		expect(() => parseReleaseArgs(["--publish", ALLOW_UNMERGED_FLAG])).toThrow(/dry runs only/u);
	});

	it("refuses what it does not know", () => {
		expect(() => parseReleaseArgs(["--force"])).toThrow(/unknown argument/u);
		expect(() => parseReleaseArgs(["--beta-run", "164"])).toThrow(/run_number/u);
	});
});

describe("clean build", () => {
	const script = readFileSync(join(repoRoot, "scripts/publish-release-local.mjs"), "utf8");

	it("builds, checks and packs in a fresh worktree of HEAD, never in the checkout", () => {
		expect(script).toContain('git("worktree", "add", "--quiet", "--detach", src, head);');
		expect(script).toMatch(/spawnSync\(cmd, cmdArgs, \{ cwd: src,/u);
		expect(script).toContain('process.on("exit", cleanUp);');
		expect(script).toContain('"worktree", "remove", "--force", src');
	});

	it("checks every tarball against HEAD before the first upload", () => {
		const guard = script.indexOf("checkTarballs(");
		expect(guard).toBeGreaterThan(-1);
		expect(guard).toBeLessThan(script.indexOf('section("upload")'));
		expect(guard).toBeLessThan(script.indexOf("section(`upload plan"));
	});
});

describe("equivalence with a live release", () => {
	const live = {
		version: "0.6.103",
		names: ["relay-ai-0.6.103.tgz", "relay-worker-0.6.103.tgz", "SHA256SUMS"],
		contentTypes: new Map<string, string | null>([
			["relay-ai-0.6.103.tgz", "application/gzip"],
			["relay-worker-0.6.103.tgz", "application/gzip"],
			["SHA256SUMS", "text/plain"],
		]),
	};

	it("matches names modulo version", () => {
		expect(
			compareRelease("r", live, {
				version: "0.6.104",
				names: ["relay-ai-0.6.104.tgz", "relay-worker-0.6.104.tgz", "SHA256SUMS"],
			}),
		).toEqual([]);
	});

	it("reports a missing or extra object", () => {
		const diffs = compareRelease("r", live, {
			version: "0.6.104",
			names: ["relay-ai-0.6.104.tgz", "SHA256SUMS", "x.tgz"],
		});
		expect(diffs).toHaveLength(2);
	});

	it("reports a content type the live object does not have", () => {
		const changed = { ...live, contentTypes: new Map([["SHA256SUMS", "application/octet-stream"]]) };
		expect(
			compareRelease("r", changed, {
				version: "0.6.104",
				names: live.names.map((n) => n.replace("0.6.103", "0.6.104")),
			}),
		).toEqual(["r: SHA256SUMS is served as application/octet-stream live, this run sets text/plain"]);
	});

	it("compares manifest shapes without versions", () => {
		const manifest = (v: string) => ({
			version: `v${v}`,
			package: "relay-worker",
			tarball: `releases/v${v}/relay-worker-${v}.tgz`,
			tarballs: [{ package: "relay-ai", file: `relay-ai-${v}.tgz`, sha256: "x" }],
		});
		expect(manifestShape(manifest("0.6.103"))).toEqual(manifestShape(manifest("0.6.104")));
	});

	it("parses SHA256SUMS", () => {
		const sums = parseSha256Sums(`${"a".repeat(64)}  relay-ai-0.6.103.tgz\n${"b".repeat(64)}  SHA\n\n`);
		expect([...sums.keys()]).toEqual(["relay-ai-0.6.103.tgz", "SHA"]);
	});
});

describe("GitHub release", () => {
	it("creates the release at the main commit with the extracted notes", () => {
		expect(
			productionReleaseArgs({
				repo: "o/r",
				version: "0.6.104",
				target: "abc",
				notesFile: "/n.md",
				files: ["/p/a.tgz", "/p/stable"],
				exists: false,
			}),
		).toEqual([
			"release",
			"create",
			"v0.6.104",
			"--title",
			"v0.6.104",
			"--target",
			"abc",
			"--notes-file",
			"/n.md",
			"/p/a.tgz",
			"/p/stable",
			"--repo",
			"o/r",
		]);
	});

	it("re-uploads with --clobber when the release exists", () => {
		expect(
			productionReleaseArgs({
				repo: "o/r",
				version: "0.6.104",
				target: "abc",
				notesFile: "/n.md",
				files: ["/p/a"],
				exists: true,
			}),
		).toEqual(["release", "upload", "v0.6.104", "/p/a", "--clobber", "--repo", "o/r"]);
	});
});

describe("failure output", () => {
	it("never prints a bearer credential or the child's command line", () => {
		const error = Object.assign(new Error("Command failed: curl -H Authorization: Bearer abc.def"), {
			stderr: "✘ [ERROR] upload failed: Bearer sekrit-token-123",
		});
		const reason = failureReason(error);
		expect(reason).not.toContain("sekrit");
		expect(reason).not.toContain("Command failed");
		expect(redact("Authorization: Bearer x.y_z")).toBe("Authorization: Bearer [redacted]");
	});

	it("retries, then throws the last failure", () => {
		let calls = 0;
		expect(() =>
			withRetries(
				() => {
					calls += 1;
					throw new Error(`try ${calls}`);
				},
				{ attempts: 3 },
			),
		).toThrow("try 3");
		expect(calls).toBe(3);
		expect(
			withRetries(
				(n) =>
					n < 2
						? (() => {
								throw new Error("x");
							})()
						: n,
				{ attempts: 3 },
			),
		).toBe(2);
	});
});

describe("release signatures (D-78)", () => {
	const tarballs = (v: string) => ["relay-ai", "relay-worker"].map((n) => `${n}-${v}.tgz`);

	it("uploads SHA256SUMS.sig beside a signed release's SHA256SUMS, as an immutable text file", () => {
		expect(objectMetadata("SHA256SUMS.sig")).toEqual({
			contentType: "text/plain",
			cacheControl: "public, max-age=31536000, immutable",
		});
		const plan = uploadPlan({
			keyPrefix: "harness/",
			production: { version: "0.6.130", dir: "/p", tarballs: tarballs("0.6.130"), signed: true },
			beta: { version: "0.6.130-beta.1.1.abcdef0", dir: "/b", tarballs: tarballs("0.6.130-beta.1.1.abcdef0") },
			installers: { stable: "/i/stable.sh", beta: "/i/beta.sh" },
		});
		const keys = plan.map((e) => e.key);
		expect(keys).toContain("harness/releases/v0.6.130/SHA256SUMS.sig");
		expect(keys.filter((k) => k.endsWith(".sig"))).toHaveLength(1);
		const sig = plan.find((e) => e.name === "SHA256SUMS.sig");
		expect(sig).toMatchObject({ stage: "immutable", file: "/p/SHA256SUMS.sig" });
		expect(keys.indexOf("harness/releases/v0.6.130/SHA256SUMS.sig")).toBeLessThan(
			keys.indexOf("harness/latest.json"),
		);
	});

	it("uploads nothing new for a release that is not signed", () => {
		const plan = uploadPlan({
			keyPrefix: "harness/",
			production: { version: "0.6.130", dir: "/p", tarballs: tarballs("0.6.130") },
			installers: { stable: "/i/stable.sh", beta: "/i/beta.sh" },
		});
		expect(plan.map((e) => e.name)).not.toContain("SHA256SUMS.sig");
	});

	it("lets the first signed release add its signatures, and never drop them later", () => {
		const live = { version: "0.6.129", names: ["relay-worker-0.6.129.tgz", "SHA256SUMS"] };
		const signed = { version: "0.6.130", names: ["relay-worker-0.6.130.tgz", "SHA256SUMS", "SHA256SUMS.sig"] };
		expect(compareRelease("r", live, signed, { mayAdd: RELEASE_ADDITIONS })).toEqual([]);
		expect(compareRelease("r", live, signed)).toHaveLength(1);
		const liveSigned = { version: "0.6.130", names: signed.names };
		expect(
			compareRelease(
				"r",
				liveSigned,
				{ version: "0.6.131", names: ["relay-worker-0.6.131.tgz", "SHA256SUMS"] },
				{
					mayAdd: RELEASE_ADDITIONS,
				},
			),
		).toEqual(["r: live has SHA256SUMS.sig, this run would not upload it"]);
	});

	it("reads the release's own objects from a SHA256SUMS that also lists its manifest", () => {
		const sums = parseSha256Sums(
			`${"a".repeat(64)}  relay-ai-0.6.130.tgz\n${"b".repeat(64)}  relay-worker-0.6.130.tgz\n${"c".repeat(64)}  latest.json\n`,
		);
		expect(releaseObjectNames(sums)).toEqual(["relay-ai-0.6.130.tgz", "relay-worker-0.6.130.tgz"]);
	});

	it("has the packer list the channel manifest in SHA256SUMS, after the tarballs", () => {
		const packer = readFileSync(join(repoRoot, "scripts/pack-relay-release.mjs"), "utf8");
		const manifestWritten = packer.indexOf("writeJson(join(artifactsDir, manifestName)");
		const sumsWritten = packer.indexOf('join(artifactsDir, "SHA256SUMS")');
		expect(manifestWritten).toBeGreaterThan(-1);
		expect(sumsWritten).toBeGreaterThan(manifestWritten);
		expect(packer).toContain(["`$", "{sha256File(join(artifactsDir, manifestName))}  $", "{manifestName}`"].join(""));
	});

	it("takes each --sign-key, and refuses one with no path", () => {
		expect(parseReleaseArgs([]).signKeys).toEqual([]);
		expect(parseReleaseArgs(["--sign-key", "/k/a", "--sign-key", "/k/b"]).signKeys).toEqual(["/k/a", "/k/b"]);
		expect(() => parseReleaseArgs(["--sign-key"])).toThrow(/takes the path/u);
		expect(() => parseReleaseArgs(["--sign-key", "--publish"])).toThrow(/takes the path/u);
	});

	it("refuses to publish unsigned once keys are pinned, and to sign before they are", () => {
		expect(refusalReasons(facts({ pinnedSigners: 3, signKeys: 0, publish: true }))).toEqual([
			expect.stringMatching(/must be signed: pass --sign-key/u),
		]);
		expect(refusalReasons(facts({ pinnedSigners: 3, signKeys: 0, publish: false }))).toEqual([]);
		expect(refusalReasons(facts({ pinnedSigners: 3, signKeys: 1, publish: true }))).toEqual([]);
		expect(refusalReasons(facts({ pinnedSigners: 0, signKeys: 1 }))).toEqual([
			expect.stringMatching(/no release key is pinned/u),
		]);
		expect(refusalReasons(facts({ pinnedSigners: 0, signKeys: 0, publish: true }))).toEqual([]);
	});

	it("finds an ssh-keygen that can use a hardware key", () => {
		expect(findSshKeygen({ env: { RELAY_SSH_KEYGEN: "/x/ssh-keygen" } })).toBe("/x/ssh-keygen");
		expect(findSshKeygen({ env: {}, platform: "darwin", exists: (p) => p === "/opt/homebrew/bin/ssh-keygen" })).toBe(
			"/opt/homebrew/bin/ssh-keygen",
		);
		expect(findSshKeygen({ env: {}, platform: "darwin", exists: () => false })).toBe("ssh-keygen");
		expect(findSshKeygen({ env: {}, platform: "linux", exists: () => true })).toBe("ssh-keygen");
	});

	describe.skipIf(!hasSshKeygen)("signing with ssh-keygen", () => {
		let dir: string;
		let sums: string;
		let trust: TrustFile;
		let first: ReturnType<typeof softwareKey>;
		let second: ReturnType<typeof softwareKey>;

		beforeAll(() => {
			dir = mkdtempSync(join(tmpdir(), "relay-release-sign-"));
			first = softwareKey(dir, "first", "arnav@relayevals.com");
			second = softwareKey(dir, "second", "cofounder@relayevals.com");
			trust = validateTrust(
				{
					namespace: NAMESPACE,
					withdrawnNamespace: "withdrawn@relayevals.com",
					required: 2,
					requireSignatureByDefault: false,
					checkWithdrawnByDefault: false,
					signers: [
						{ principal: first.principal, key: first.key },
						{ principal: second.principal, key: second.key },
					],
				},
				{ allowSoftwareKeys: true },
			);
			sums = join(dir, "SHA256SUMS");
			writeFileSync(sums, `${"a".repeat(64)}  relay-worker-0.6.130.tgz\n`);
		});

		afterAll(() => rmSync(dir, { recursive: true, force: true }));

		it("adds each founder's signature to SHA256SUMS.sig, and counts both", () => {
			expect(checkSignatureFile(sums, trust)).toMatchObject({ verified: false, reason: "it has no signature yet" });
			const one = signWithKey({ keyFile: first.keyFile!, namespace: NAMESPACE, file: sums, stdio: "ignore" });
			expect(appendSignatures(sums, one)).toBe(1);
			expect(appendSignatures(sums, one)).toBe(0);
			expect(checkSignatureFile(sums, trust)).toMatchObject({
				verified: false,
				reason: "it is signed by 1 of the 2 people who must sign (arnav@relayevals.com)",
			});
			appendSignatures(
				sums,
				signWithKey({ keyFile: second.keyFile!, namespace: NAMESPACE, file: sums, stdio: "ignore" }),
			);
			expect(checkSignatureFile(sums, trust)).toEqual({
				verified: true,
				principals: ["arnav@relayevals.com", "cofounder@relayevals.com"],
			});
			expect(describeSigners(trust)).toBe("2 of 2 (arnav@relayevals.com, cofounder@relayevals.com)");
			expect(existsSync(join(dir, "SHA256SUMS.sig"))).toBe(true);
		});

		it("never signs over the file's existing signatures", () => {
			const before = readFileSync(`${sums}.sig`, "utf8");
			signWithKey({ keyFile: first.keyFile!, namespace: NAMESPACE, file: sums, stdio: "ignore" });
			expect(readFileSync(`${sums}.sig`, "utf8")).toBe(before);
		});

		it("fails plainly when ssh-keygen cannot sign", () => {
			expect(() =>
				signWithKey({ keyFile: join(dir, "missing-key"), namespace: NAMESPACE, file: sums, stdio: "ignore" }),
			).toThrow(/-Y sign with .*missing-key failed/u);
		});
	});

	it("keeps a signature file free of duplicates", () => {
		const key = hardwareEd25519Key("arnav@relayevals.com");
		const signature = key.sign(Buffer.from("x"));
		expect(addSignature("", signature)).toBe(signature);
		expect(addSignature(signature, signature)).toBe(signature);
		expect(addSignature(signature, key.sign(Buffer.from("y"))).match(/BEGIN SSH SIGNATURE/gu)).toHaveLength(2);
	});
});

describe("releasing in two steps (D-79)", () => {
	const head = "f6280ad0232f88d14444af40b89a11a9e26586a2";
	const day = 24 * 60 * 60 * 1000;
	const now = Date.parse("2026-11-02T12:00:00Z");
	const deployment = (daysAgo: number, sha = head, beta = "0.6.130-beta.170.1.f6280ad") => ({
		sha,
		createdAt: new Date(now - daysAgo * day).toISOString(),
		beta,
	});
	const decide = (deployments: ReturnType<typeof deployment>[], skipReason?: string, days = 7) =>
		soakDecision({ days, deployments, head, version: "0.6.130", now, skipReason });

	it("is off unless RELAY_RELEASE_SOAK_DAYS is set, and then changes nothing", () => {
		expect(RELEASE_SOAK_DAYS_DEFAULT).toBe(0);
		expect(releaseSoakDays({})).toBe(0);
		expect(releaseSoakDays({ RELAY_RELEASE_SOAK_DAYS: " " })).toBe(0);
		expect(releaseSoakDays({ RELAY_RELEASE_SOAK_DAYS: "7" })).toBe(7);
		expect(() => releaseSoakDays({ RELAY_RELEASE_SOAK_DAYS: "a week" })).toThrow(/whole number of days/u);
		const off = soakDecision({ days: 0, deployments: [], head, version: "0.6.130", now });
		expect(off).toEqual({ rule: false, publishBeta: true });
		expect(soakReleaseNotes("- Fixed a thing.\n", off, 0)).toBe("- Fixed a thing.\n");
		expect(refusalReasons(facts({ soak: off }))).toEqual([]);
	});

	it("refuses a version that has not been on beta, and says how to put it there", () => {
		const decision = decide([deployment(30, "1".repeat(40))]);
		expect(decision).toMatchObject({ rule: true, ok: false, publishBeta: true });
		expect(decision.reason).toMatch(/v0\.6\.130 \(f6280ad\) has not been on the beta channel/u);
		expect(decision.reason).toContain("--beta --publish");
		expect(decision.reason).toContain('--skip-soak "<reason>"');
	});

	it("refuses a beta younger than the rule, naming the day it can go", () => {
		const decision = decide([deployment(3)]);
		expect(decision).toMatchObject({ ok: false, publishBeta: false });
		expect(decision.reason).toContain(
			"went out on 30 Oct 2026, 3 days ago. It can go to stable on 6 Nov 2026 (after 7 days)",
		);
		expect(refusalReasons(facts({ soak: decision }))).toEqual([decision.reason]);
	});

	it("lets the commit go once its first beta has been out long enough", () => {
		const decision = decide([deployment(2), deployment(8), deployment(7.5)]);
		expect(decision).toMatchObject({ rule: true, ok: true, publishBeta: false, beta: "0.6.130-beta.170.1.f6280ad" });
		expect(decision.since).toBe(now - 8 * day);
		expect(decide([deployment(7)])).toMatchObject({ ok: true });
	});

	it("skips the rule only with a reason, and writes the reason into the release notes", () => {
		const skipped = decide([], "fixes the crash on start in 0.6.129");
		expect(skipped).toMatchObject({ ok: true, skipped: "fixes the crash on start in 0.6.129", publishBeta: true });
		expect(soakReleaseNotes("- Fixed the crash.\n", skipped, 7)).toBe(
			"Released to stable without its 7-day beta: fixes the crash on start in 0.6.129\n\n- Fixed the crash.\n",
		);
		expect(decide([deployment(1)], "urgent")).toMatchObject({ ok: true, publishBeta: false });
		const soaked = decide([deployment(9)]);
		expect(soakReleaseNotes("- Added a thing.\n", soaked, 7)).toBe(
			"- Added a thing.\n\nOn the beta channel as v0.6.130-beta.170.1.f6280ad from 24 Oct 2026.\n",
		);
	});

	it("takes the reason in words, and only for a stable release", () => {
		expect(parseReleaseArgs(["--skip-soak", "hotfix for 0.6.129"]).skipSoak).toBe("hotfix for 0.6.129");
		expect(() => parseReleaseArgs(["--skip-soak"])).toThrow(/takes the reason/u);
		expect(() => parseReleaseArgs(["--skip-soak", "  "])).toThrow(/takes the reason/u);
		expect(() => parseReleaseArgs(["--skip-soak", "--publish"])).toThrow(/takes the reason/u);
		expect(parseReleaseArgs(["--beta", "--publish"])).toMatchObject({ betaOnly: true, publish: true });
		expect(() => parseReleaseArgs(["--beta", "--skip-soak", "x"])).toThrow(/beta channel only/u);
		expect(refusalReasons(facts({ skipSoakWithoutRule: true }))).toEqual([expect.stringMatching(/nothing to skip/u)]);
	});

	it("promotes a soaked beta's own commit after main has moved on, and nothing else that is not main", () => {
		const behind = { originMain: "0".repeat(40), headIsAncestor: true };
		expect(refusalReasons(facts({ ...behind, soak: decide([deployment(9)]) }))).toEqual([]);
		expect(refusalReasons(facts({ ...behind, headIsAncestor: false, soak: decide([deployment(9)]) }))).toEqual([
			expect.stringMatching(/is not origin\/main/u),
		]);
		expect(refusalReasons(facts({ ...behind, soak: decide([deployment(9)], "hotfix") }))).toEqual([
			expect.stringMatching(/is not origin\/main/u),
		]);
		expect(refusalReasons(facts({ ...behind, soak: { rule: false, publishBeta: true } }))).toEqual([
			expect.stringMatching(/is not origin\/main/u),
		]);
	});

	it("publishes a beta once", () => {
		expect(refusalReasons(facts({ betaOnly: true, betaAlreadyLive: true }))).toEqual([
			expect.stringMatching(/already published/u),
		]);
		expect(refusalReasons(facts({ betaOnly: true, betaAlreadyLive: false }))).toEqual([]);
	});

	const tarballs = (v: string) => ["relay-ai", "relay-worker"].map((n) => `${n}-${v}.tgz`);
	const installers = { stable: "/i/stable.sh", beta: "/i/beta.sh" };

	it("--beta leaves stable, latest.json and install.sh alone", () => {
		const plan = uploadPlan({
			keyPrefix: "harness/",
			beta: {
				version: "0.6.130-beta.170.1.f6280ad",
				dir: "/b",
				tarballs: tarballs("0.6.130-beta.170.1.f6280ad"),
				advance: true,
			},
			installers,
		});
		expect(plan.map((e) => e.key)).toEqual([
			"harness/releases/v0.6.130-beta.170.1.f6280ad/relay-ai-0.6.130-beta.170.1.f6280ad.tgz",
			"harness/releases/v0.6.130-beta.170.1.f6280ad/relay-worker-0.6.130-beta.170.1.f6280ad.tgz",
			"harness/releases/v0.6.130-beta.170.1.f6280ad/SHA256SUMS",
			"harness/beta.json",
			"harness/beta",
			"harness/install-beta.sh",
		]);
	});

	it("promoting a beta that is already out uploads stable's half only", () => {
		const plan = uploadPlan({
			keyPrefix: "harness/",
			production: { version: "0.6.130", dir: "/p", tarballs: tarballs("0.6.130") },
			installers,
		});
		expect(plan.map((e) => e.name)).toEqual([
			"relay-ai-0.6.130.tgz",
			"relay-worker-0.6.130.tgz",
			"SHA256SUMS",
			"latest.json",
			"install.sh",
			"stable",
		]);
	});

	it("records the beta as a GitHub deployment, which GitHub timestamps", () => {
		expect(betaDeploymentRequest({ head, version: "0.6.130", beta: "0.6.130-beta.170.1.f6280ad" })).toEqual({
			ref: head,
			environment: BETA_ENVIRONMENT,
			auto_merge: false,
			required_contexts: [],
			production_environment: false,
			transient_environment: false,
			description: "Relay v0.6.130-beta.170.1.f6280ad on the beta channel",
			payload: { version: "0.6.130", beta: "0.6.130-beta.170.1.f6280ad" },
		});
		expect(BETA_ENVIRONMENT).toBe("beta");
		expect(
			parseDeployments(
				`${head}\t2026-10-24T12:00:00Z\t0.6.130-beta.170.1.f6280ad\n${head}\t2026-10-25T12:00:00Z\t\nnot a row\n`,
			),
		).toEqual([
			{ sha: head, createdAt: "2026-10-24T12:00:00Z", beta: "0.6.130-beta.170.1.f6280ad" },
			{ sha: head, createdAt: "2026-10-25T12:00:00Z", beta: undefined },
		]);
	});

	it("reads the switch in the script, and records deployments only for --beta or with the rule on", () => {
		const script = readFileSync(join(repoRoot, "scripts/publish-release-local.mjs"), "utf8");
		expect(script).toContain("const soakDays = releaseSoakDays(originalEnv);");
		expect(script).toContain("if (args.betaOnly || soakDays > 0) {");
		expect(script).toContain("soakReleaseNotes(extractReleaseNotes(changelog, version), soak, soakDays)");
	});
});

describe("the switch-off list (D-80)", () => {
	const now = Date.parse("2026-11-02T12:00:00Z");

	it("adds a withdrawal with its reason and the version to update to, and takes one off", () => {
		const one = applyWithdrawal(emptyWithdrawnList(), {
			withdraw: "v0.6.130",
			reason: "  It can delete files outside the project folder.  ",
			updateTo: "0.6.131",
			now,
		});
		expect(one).toEqual({
			version: 1,
			issuedAt: "2026-11-02T12:00:00.000Z",
			withdrawn: [
				{ version: "0.6.130", reason: "It can delete files outside the project folder.", updateTo: "0.6.131" },
			],
		});
		const two = applyWithdrawal(one, { withdraw: "0.6.129", reason: "Same bug.", now });
		expect(two.withdrawn.map((entry) => entry.version)).toEqual(["0.6.129", "0.6.130"]);
		expect(Date.parse(two.issuedAt)).toBeGreaterThan(Date.parse(one.issuedAt));
		const replaced = applyWithdrawal(two, { withdraw: "0.6.130", reason: "Clearer words.", now: now + 5 });
		expect(replaced.withdrawn).toHaveLength(2);
		expect(replaced.withdrawn[1]).toEqual({ version: "0.6.130", reason: "Clearer words." });
		const restored = applyWithdrawal(replaced, { restore: "0.6.129", now: now + 6 });
		expect(restored.withdrawn.map((entry) => entry.version)).toEqual(["0.6.130"]);
		expect(() => applyWithdrawal(restored, { restore: "0.6.129", now })).toThrow(/not on the list/u);
	});

	it("refuses what Relay would refuse", () => {
		expect(() => applyWithdrawal(emptyWithdrawnList(), { withdraw: "0.6.130", reason: " ", now })).toThrow(
			/needs a reason/u,
		);
		expect(() =>
			applyWithdrawal(emptyWithdrawnList(), { withdraw: "0.6.130", reason: "x", updateTo: "0.6.130", now }),
		).toThrow(/cannot be the one to update to/u);
		expect(() => validateWithdrawnList({ version: 2, issuedAt: "2026-11-02T00:00:00Z", withdrawn: [] })).toThrow();
		for (const list of [
			{ version: 1, issuedAt: "2026-11-02T00:00:00Z", withdrawn: [{ version: "0.6", reason: "x" }] },
			{ version: 1, issuedAt: "never", withdrawn: [] },
		]) {
			expect(() => validateWithdrawnList(list)).toThrow();
			expect(() => parseWithdrawnList(list)).toThrow();
		}
	});

	it("publishes a list that a Relay with the check on reads, once both founders signed it", async () => {
		const arnav = hardwareEd25519Key("arnav@relayevals.com");
		const cofounder = hardwareEd25519Key("cofounder@relayevals.com");
		const list = applyWithdrawal(emptyWithdrawnList(), {
			withdraw: "0.6.130",
			reason: "It can delete files outside the project folder.",
			updateTo: "0.6.131",
			now,
		});
		const body = Buffer.from(renderWithdrawnList(list));
		const signature = [arnav, cofounder].map((key) => key.sign(body, { namespace: WITHDRAWN_NAMESPACE })).join("");
		const url = "https://downloads.example.test/harness/withdrawn.json";
		const dir = mkdtempSync(join(tmpdir(), "relay-withdrawn-publish-"));
		try {
			const cachePath = join(dir, "withdrawn.json");
			const result = await refreshWithdrawnList({
				cachePath,
				url,
				fetch: async (input) =>
					String(input) === url ? new Response(new Uint8Array(body)) : new Response(signature),
				trust: trustFor([arnav, cofounder], 2),
				env: { RELAY_WITHDRAWN_CHECK: "1" },
			});
			expect(result).toEqual({ status: "updated" });
			const kept = JSON.parse(readFileSync(cachePath, "utf8")).list;
			expect(withdrawnEntryFor("0.6.130", kept)?.updateTo).toBe("0.6.131");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("is uploaded as two pointers, and signed for its own purpose", () => {
		expect(objectMetadata("withdrawn.json")).toEqual({ contentType: "application/json", cacheControl: "no-cache" });
		expect(objectMetadata("withdrawn.json.sig")).toEqual({ contentType: "text/plain", cacheControl: "no-cache" });
		const keys = { namespace: NAMESPACE, withdrawnNamespace: WITHDRAWN_NAMESPACE } as TrustFile;
		expect(namespaceFor("/x/local-publish/withdrawn/withdrawn.json", keys)).toBe(WITHDRAWN_NAMESPACE);
		expect(namespaceFor("/x/production/SHA256SUMS", keys)).toBe(NAMESPACE);
	});

	it("takes one change from the command line, with a reason in words", () => {
		expect(
			parseReleaseArgs([
				"--withdraw",
				"v0.6.130",
				"--reason",
				"crashes on start",
				"--update-to",
				"0.6.131",
				"--publish",
			]),
		).toMatchObject({ withdraw: "0.6.130", reason: "crashes on start", updateTo: "0.6.131", publish: true });
		expect(parseReleaseArgs(["--restore", "0.6.130"]).restore).toBe("0.6.130");
		expect(() => parseReleaseArgs(["--withdraw", "0.6.130"])).toThrow(/needs --reason/u);
		expect(() => parseReleaseArgs(["--withdraw", "latest", "--reason", "x"])).toThrow(/takes a Relay version/u);
		expect(() => parseReleaseArgs(["--withdraw", "0.6.130", "--reason", "x", "--restore", "0.6.129"])).toThrow(
			/one at a time/u,
		);
		expect(() => parseReleaseArgs(["--reason", "x"])).toThrow(/go with --withdraw/u);
		expect(() => parseReleaseArgs(["--withdraw", "0.6.130", "--reason", "x", "--beta"])).toThrow(/release nothing/u);
	});
});
