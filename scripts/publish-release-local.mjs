#!/usr/bin/env node
/**
 * Publish a Relay release from this machine, doing what the Release Relay
 * workflow (.github/workflows/build-binaries.yml) does on a push to main.
 *
 * GitHub Actions no longer runs for this repository (the account's spending
 * limit refuses every job), so a merged version bump publishes nothing. This
 * script is the workflow's production path, step for step, with two
 * substitutions: uploads go through the operator's `wrangler login` instead of
 * R2 S3 keys stored as repository secrets, and GitHub calls go through the
 * operator's `gh` login instead of the workflow token.
 *
 *   node scripts/publish-release-local.mjs            # dry run: build, check, pack, print the plan
 *   node scripts/publish-release-local.mjs --publish  # the same, then upload and create the release
 *
 * Options: --version x.y.z (must equal package.json), --beta-run <number>.<attempt>
 * (only when no workflow run exists for HEAD), --allow-unmerged-for-dry-run
 * (rehearse a HEAD that is not origin/main yet; refused with --publish),
 * --sign-key <path> (repeatable: a release key that signs each SHA256SUMS),
 * --beta (publish HEAD to the beta channel only) and --skip-soak "<reason>".
 *
 * The switch-off list (D-80), with nothing built: `--withdraw <version> --reason
 * "<words>" [--update-to <version>]` or `--restore <version>` changes
 * withdrawn.json beside the release files, signs it for withdrawn@relayevals.com
 * and, with --publish, uploads it and its signatures.
 *
 * Releasing in two steps (D-79), off unless RELAY_RELEASE_SOAK_DAYS is set:
 * `--beta --publish` puts HEAD on the beta channel and records it as a GitHub
 * deployment; the stable publish of that commit is refused until it has been
 * there that many days, unless --skip-soak says why in the release notes.
 *
 * One step the workflow never had: signing (D-78). Once release keys are pinned
 * in scripts/release-trust.json, each release's SHA256SUMS is signed with the
 * founders' hardware keys (`ssh-keygen -Y sign`, a touch each) and
 * SHA256SUMS.sig goes up beside it. docs/signing-releases.md is the how-to.
 *
 * Run it from a checkout of origin/main with no changes to tracked files. It
 * refuses otherwise. Like the workflow, it builds from a fresh copy: a
 * temporary `git worktree` of HEAD, removed at the end. Build output already in
 * the checkout (dist/ folders from older builds) never reaches a tarball — that
 * is how 0.6.104 shipped about 200 leftover files. Before anything is uploaded,
 * every file of every tarball is checked against HEAD
 * (scripts/lib/package-guard.mjs).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	ALLOW_UNMERGED_FLAG,
	betaReleaseNotes,
	betaVersion,
	CLOUDFLARE_ACCOUNT_ID,
	compareManifestShape,
	compareRelease,
	DEFAULT_BRANCH,
	extractReleaseNotes,
	failureReason,
	installBaseUrl,
	keyPrefixFromBaseUrl,
	MANIFEST_ADDITIONS,
	objectMetadata,
	parseReleaseArgs,
	parseSha256Sums,
	productionReleaseArgs,
	publicUrl,
	BETA_ENVIRONMENT,
	betaDeploymentRequest,
	parseDeployments,
	R2_BUCKET,
	isBinaryArchive,
	RELEASE_ADDITIONS,
	RELEASE_BASE_URL,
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
} from "./lib/local-release.mjs";
import { checkTarballs } from "./lib/package-guard.mjs";
import { verifyReleaseSignatures } from "./lib/release-signature.mjs";
import {
	appendSignatures,
	checkSignatureFile,
	describeSigners,
	findSshKeygen,
	SIGNATURE_SUFFIX,
	signWithKey,
	TRUST_FILE,
} from "./lib/release-signing.mjs";
import { allowedSignersLines, validateTrust } from "./lib/release-trust.mjs";
import {
	applyWithdrawal,
	emptyWithdrawnList,
	renderWithdrawnList,
	validateWithdrawnList,
	WITHDRAWN_FILE,
} from "./lib/withdrawn-list.mjs";

const WORKFLOW_FILE = "build-binaries.yml";

/* Whatever fails, print its reason and not the child's command line. */
for (const event of ["uncaughtException", "unhandledRejection"]) {
	process.on(event, (error) => {
		console.error(`\nFAILED: ${failureReason(error)}`);
		process.exit(1);
	});
}

const args = parseReleaseArgs(process.argv.slice(2));
if (args.help) {
	console.log(
		"Usage: node scripts/publish-release-local.mjs [--publish] [--version x.y.z] [--beta-run <number>.<attempt>] " +
			`[${ALLOW_UNMERGED_FLAG}] [--sign-key <path>]... [--beta] [--skip-soak "<reason>"]\n` +
			'       node scripts/publish-release-local.mjs [--publish] --withdraw <version> --reason "<words>" ' +
			"[--update-to <version>] | --restore <version> [--sign-key <path>]...\n" +
			"Without --publish: build, check, pack and print what would be uploaded. Uploads nothing.",
	);
	process.exit(0);
}
const originalEnv = { ...process.env };

/** Capture a command's stdout. Throws with the command's own reason, never its command line. */
function capture(cmd, cmdArgs, options = {}) {
	return execFileSync(cmd, cmdArgs, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
		...options,
	}).trim();
}

function succeeds(cmd, cmdArgs, options = {}) {
	try {
		return { ok: true, out: capture(cmd, cmdArgs, options) };
	} catch (error) {
		return { ok: false, out: failureReason(error) };
	}
}

const root = capture("git", ["rev-parse", "--show-toplevel"]);
const git = (...gitArgs) => capture("git", gitArgs, { cwd: root });

function repoSlug() {
	const url = git("remote", "get-url", "origin");
	const match = /github\.com[:/](.+?)(?:\.git)?$/u.exec(url);
	if (!match) throw new Error(`origin is not a GitHub remote: ${url}`);
	return match[1];
}

const repo = repoSlug();
const gh = (ghArgs) => capture("gh", ghArgs, { cwd: root, env: originalEnv });

/** wrangler from PATH, outside any project, pinned to the bucket's account. */
const wranglerOptions = {
	cwd: os.tmpdir(),
	env: { ...originalEnv, CLOUDFLARE_ACCOUNT_ID },
};

function sleep(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A GET that bypasses any cache and asks for the bytes exactly as stored. */
async function get(url, method = "GET") {
	const response = await fetch(`${url}?nocache=${Date.now()}`, {
		method,
		headers: { "accept-encoding": "identity", "cache-control": "no-cache" },
		redirect: "error",
		// A stalled download would otherwise hang the publish; verify() retries it.
		signal: AbortSignal.timeout(10 * 60_000),
	});
	const body = Buffer.from(await response.arrayBuffer());
	return { status: response.status, contentType: response.headers.get("content-type"), body };
}

async function getText(url) {
	const { status, body } = await get(url);
	if (status !== 200) throw new Error(`GET ${url} -> HTTP ${status}`);
	return body.toString("utf8");
}

const line = (text = "") => console.log(text);
const section = (title) => line(`\n== ${title}`);

/**
 * Signs each target with every --sign-key (a touch each), then, with --publish, waits at the terminal for anyone else
 * who must sign (D-78). True once every target has enough signatures.
 */
async function collectSignatures(keys, targets, namespace) {
	const sshKeygen = findSshKeygen();
	for (const [label, file] of targets) {
		for (const keyFile of args.signKeys) {
			line(`${label}: signing ${file} with ${keyFile}. Touch the key when it blinks.`);
			appendSignatures(file, signWithKey({ sshKeygen, keyFile, namespace, file }));
		}
	}
	for (;;) {
		const results = targets.map(([label, file]) => [label, checkSignatureFile(file, keys, namespace)]);
		for (const [label, result] of results) {
			line(
				result.verified
					? `ok    ${label}: signed by ${result.principals.join(", ")}`
					: `SHORT ${label}: ${result.reason}`,
			);
		}
		if (results.every(([, result]) => result.verified)) return true;
		if (!args.publish) {
			line(`DRY RUN: ${describeSigners(keys)} must sign before --publish uploads anything.`);
			return false;
		}
		if (!process.stdin.isTTY) {
			console.error(`\nREFUSING: ${describeSigners(keys)} must sign, and there is no terminal to wait at for them.`);
			process.exit(1);
		}
		line("\nWaiting for the other signatures. Nothing has been uploaded. Send each file above to whoever still has");
		line("to sign; they run, with their own key, in the folder they saved it to:");
		for (const name of new Set(targets.map(([, file]) => path.basename(file)))) {
			line(`  node scripts/sign-release.mjs sign ${name} --key ~/.ssh/id_ed25519_sk`);
		}
		line("and send back each .sig file it writes. Add each one here with:");
		for (const [label, file] of targets) {
			line(`  node scripts/sign-release.mjs add ${file} <their ${label} ${path.basename(file)}.sig>`);
		}
		line("Then press Enter to check again (Ctrl-C stops; nothing is uploaded).");
		await new Promise((resolve) => {
			process.stdin.resume();
			process.stdin.once("data", () => {
				process.stdin.pause();
				resolve();
			});
		});
	}
}

// ---------------------------------------------------------------------------
// The switch-off list (D-80): one change, signed, uploaded. Nothing is built.
// ---------------------------------------------------------------------------

if (args.withdraw !== undefined || args.restore !== undefined) {
	section("switch-off list");
	git("fetch", "-q", "origin", `+refs/heads/${DEFAULT_BRANCH}:refs/remotes/origin/${DEFAULT_BRANCH}`);
	/* The keys every released Relay trusts, as main pins them. */
	const keys = validateTrust(JSON.parse(git("show", `origin/${DEFAULT_BRANCH}:${TRUST_FILE}`)));
	const refusals = [];
	if (keys.signers.length === 0) {
		refusals.push(`no release key is pinned in ${TRUST_FILE} on origin/${DEFAULT_BRANCH}, so no Relay could trust the list`);
	}
	if (args.publish && args.signKeys.length === 0) refusals.push("the list must be signed: pass --sign-key <your key>");
	if (args.publish) {
		const who = succeeds("wrangler", ["whoami"], wranglerOptions);
		if (!who.ok || !who.out.includes(CLOUDFLARE_ACCOUNT_ID)) {
			refusals.push(`\`wrangler whoami\` is not logged in to account ${CLOUDFLARE_ACCOUNT_ID}. Run \`wrangler login\`.`);
		}
	}
	if (refusals.length > 0) {
		console.error("\nREFUSING:");
		for (const reason of refusals) console.error(`  - ${reason}`);
		process.exit(1);
	}

	const listUrl = `${RELEASE_BASE_URL}/${WITHDRAWN_FILE}`;
	const live = await get(listUrl);
	let current = emptyWithdrawnList();
	if (live.status === 200) {
		const liveSignatures = await get(`${listUrl}.sig`);
		const verdict =
			liveSignatures.status === 200
				? verifyReleaseSignatures({
						message: live.body,
						bundle: liveSignatures.body.toString("utf8"),
						allowedSigners: allowedSignersLines(keys).join("\n"),
						namespace: keys.withdrawnNamespace,
						required: keys.required,
					})
				: { verified: false, reason: "it has no signature" };
		if (!verdict.verified) {
			console.error(
				`\nREFUSING: the live ${WITHDRAWN_FILE} does not verify (${verdict.reason}), so every Relay ignores it. ` +
					"Look at it before building on it.",
			);
			process.exit(1);
		}
		current = validateWithdrawnList(JSON.parse(live.body.toString("utf8")));
	} else if (live.status !== 404) {
		throw new Error(`could not read ${listUrl}: HTTP ${live.status}`);
	}
	const next = applyWithdrawal(current, {
		withdraw: args.withdraw,
		reason: args.reason,
		updateTo: args.updateTo,
		restore: args.restore,
		now: Date.now(),
	});
	const listDir = path.join(root, "packages", "coding-agent", "release", "local-publish", "withdrawn");
	rmSync(listDir, { recursive: true, force: true });
	mkdirSync(listDir, { recursive: true });
	const listFile = path.join(listDir, WITHDRAWN_FILE);
	writeFileSync(listFile, renderWithdrawnList(next));
	line(`${listUrl} ${live.status === 200 ? "now" : "(none yet)"} lists ${current.withdrawn.length}; this change lists:`);
	for (const entry of next.withdrawn) {
		line(`  v${entry.version}${entry.updateTo ? ` -> v${entry.updateTo}` : ""}: ${entry.reason}`);
	}
	if (next.withdrawn.length === 0) line("  nothing");

	const signed = await collectSignatures(keys, [["switch-off list", listFile]], keys.withdrawnNamespace);
	if (!args.publish) {
		line(`DRY RUN — nothing uploaded. Re-run with --publish to publish ${listFile}.`);
		process.exit(0);
	}
	if (!signed) process.exit(1);

	const keyPrefix = keyPrefixFromBaseUrl(RELEASE_BASE_URL);
	for (const [name, file] of [
		[WITHDRAWN_FILE, listFile],
		[`${WITHDRAWN_FILE}.sig`, `${listFile}.sig`],
	]) {
		const entry = { key: `${keyPrefix}${name}`, file, name, ...objectMetadata(name) };
		withRetries(() => capture("wrangler", wranglerPutArgs(entry), wranglerOptions), {
			attempts: 3,
			pause: (n) => sleep(2000 * n),
		});
		const back = await get(`${RELEASE_BASE_URL}/${name}`);
		if (back.status !== 200 || sha256(back.body) !== sha256(readFileSync(file))) {
			throw new Error(`${name} did not read back from relayevals.com as it was uploaded`);
		}
		line(`  ok  ${entry.key}`);
	}
	line(`\nPublished. A Relay with the check switched on reads it within the hour (RELAY_WITHDRAWN_CHECK, D-80).`);
	process.exit(0);
}

// ---------------------------------------------------------------------------
// 1. Preflight: the same release context the workflow resolves, plus the
//    refusals that make running it from a laptop safe.
// ---------------------------------------------------------------------------

section("preflight");
/* main only: --tags would fail on the `beta` tag, which every release moves. */
git("fetch", "-q", "origin", `+refs/heads/${DEFAULT_BRANCH}:refs/remotes/origin/${DEFAULT_BRANCH}`);
const head = git("rev-parse", "HEAD");
const originMain = git("rev-parse", `origin/${DEFAULT_BRANCH}`);
const packageVersion = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const version = packageVersion;
const tag = `v${version}`;

let liveStable;
try {
	liveStable = (await getText(`${RELEASE_BASE_URL}/stable`)).trim();
} catch (error) {
	line(`could not read ${RELEASE_BASE_URL}/stable — ${failureReason(error)}`);
}

function remoteTagCommit(name) {
	const out = git("ls-remote", "origin", `refs/tags/${name}`, `refs/tags/${name}^{}`);
	const rows = out
		.split("\n")
		.filter(Boolean)
		.map((row) => row.split("\t"));
	const peeled = rows.find(([, ref]) => ref.endsWith("^{}"));
	return (peeled ?? rows[0])?.[0];
}

const whoami = succeeds("wrangler", ["whoami"], wranglerOptions);
/* Not `gh auth status`: it exits 1 when any stored account is stale, even
   when the active one works. What matters is push access to this repository. */
const ghPush = succeeds("gh", ["api", `repos/${repo}`, "--jq", ".permissions.push"], { env: originalEnv });
const ghAuth = { ok: ghPush.ok && ghPush.out === "true" };

let betaRun = args.betaRun;
if (betaRun === undefined && ghAuth.ok) {
	const found = succeeds("gh", [
		"api",
		`repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?head_sha=${head}&event=push&per_page=1`,
		"--jq",
		".workflow_runs[0] | [.run_number, .run_attempt, .id] | @tsv",
	]);
	const [number, attempt, id] = found.ok ? found.out.split("\t") : [];
	if (number && attempt) {
		betaRun = { number: Number(number), attempt: Number(attempt), source: `workflow run ${id}` };
	}
}

const facts = {
	nodeMajor: Number(process.versions.node.split(".")[0]),
	pathNodeMajor: Number(succeeds("node", ["-p", "process.versions.node"]).out.split(".")[0]),
	/* Only tracked files: the build runs in a fresh worktree of HEAD, so untracked
	   and ignored files here (old dist/ output included) cannot reach it. */
	dirty: git("status", "--porcelain", "--untracked-files=no"),
	head,
	originMain,
	packageVersion,
	requestedVersion: args.version,
	liveStable,
	tagCommit: remoteTagCommit(tag),
	wranglerOk: whoami.ok && whoami.out.includes(CLOUDFLARE_ACCOUNT_ID),
	ghOk: ghAuth.ok,
	uvOk: succeeds("uv", ["--version"]).ok,
	betaRun,
	allowUnmerged: args.allowUnmerged,
};

/* The release keys HEAD pins (D-78). A HEAD from before them pins none. */
let trust;
try {
	trust = validateTrust(JSON.parse(git("show", `${head}:${TRUST_FILE}`)));
} catch (error) {
	if (/does not exist|exists on disk, but not in/u.test(failureReason(error))) {
		trust = {
			namespace: "",
			withdrawnNamespace: "",
			required: 0,
			requireSignatureByDefault: false,
			checkWithdrawnByDefault: false,
			signers: [],
		};
	} else {
		throw new Error(`${TRUST_FILE} at ${head.slice(0, 9)}: ${failureReason(error)}`);
	}
}
facts.pinnedSigners = trust.signers.length;
facts.signKeys = args.signKeys.length;
facts.publish = args.publish;

/* Two steps (D-79). The soak is timed by GitHub: the first beta deployment of HEAD's commit. */
const soakDays = releaseSoakDays(originalEnv);
let betaDeployments = [];
if (soakDays > 0 && !args.betaOnly && ghAuth.ok) {
	const listed = succeeds(
		"gh",
		[
			"api",
			`repos/${repo}/deployments?sha=${head}&environment=${BETA_ENVIRONMENT}&per_page=100`,
			"--jq",
			'.[] | [.sha, .created_at, (.payload.beta // "")] | @tsv',
		],
		{ env: originalEnv },
	);
	if (!listed.ok) throw new Error(`could not read HEAD's beta deployments from GitHub — ${listed.out}`);
	betaDeployments = parseDeployments(listed.out);
}
const soak = args.betaOnly
	? { rule: soakDays > 0, publishBeta: true }
	: soakDecision({
			days: soakDays,
			deployments: betaDeployments,
			head,
			version,
			now: Date.now(),
			skipReason: args.skipSoak,
		});
const publishProduction = !args.betaOnly;
const publishBeta = soak.publishBeta;
facts.betaOnly = args.betaOnly;
facts.soak = args.betaOnly ? undefined : soak;
facts.skipSoakWithoutRule = args.skipSoak !== undefined && soakDays === 0;
facts.headIsAncestor = succeeds("git", ["merge-base", "--is-ancestor", head, originMain], { cwd: root }).ok;

const beta = betaRun ? betaVersion(version, betaRun.number, betaRun.attempt, head) : undefined;
if (args.betaOnly && beta) {
	facts.betaAlreadyLive = (await get(`${RELEASE_BASE_URL}/releases/v${beta}/SHA256SUMS`, "HEAD")).status === 200;
}
line(`repository        ${repo} at ${root}`);
line(`HEAD              ${head} (origin/${DEFAULT_BRANCH} ${originMain})`);
if (args.allowUnmerged && head !== originMain) {
	line(`                  not origin/${DEFAULT_BRANCH}: allowed for this dry run only (${ALLOW_UNMERGED_FLAG})`);
}
line(
	`publishes         ${
		publishProduction && publishBeta
			? "stable and beta"
			: publishProduction
				? "stable only: its beta is already out"
				: "beta only (--beta): stable, latest.json and install.sh stay as they are"
	}`,
);
line(
	`soak              ${
		soakDays === 0
			? "off (RELAY_RELEASE_SOAK_DAYS is not set)"
			: args.betaOnly
				? `${soakDays} days: this beta starts the clock for ${tag}`
				: soak.skipped !== undefined
					? `${soakDays} days, skipped: ${soak.skipped}`
					: soak.ok
						? `${soakDays} days: on beta since ${new Date(soak.since).toISOString().slice(0, 10)}`
						: `${soakDays} days: not yet`
	}`,
);
line(`production        ${tag}  (live stable: ${liveStable ?? "unknown"})`);
line(`beta              ${beta ? `v${beta}  (run ${betaRun.number}.${betaRun.attempt} from ${betaRun.source})` : "unknown"}`);
line(`tag ${tag}       ${facts.tagCommit ? `exists at ${facts.tagCommit}` : "does not exist yet"}`);
line(`node              ${process.version} (PATH: ${facts.pathNodeMajor})`);
line(`wrangler          ${facts.wranglerOk ? `logged in, account ${CLOUDFLARE_ACCOUNT_ID}` : "NOT usable"}`);
line(`gh                ${facts.ghOk ? `logged in with push access to ${repo}` : "NOT usable"}`);
line(
	`signing           ${
		trust.signers.length === 0
			? `none: no release key is pinned in ${TRUST_FILE}`
			: `${describeSigners(trust)} must sign; this run signs with ${args.signKeys.length === 0 ? "no key" : args.signKeys.join(", ")}`
	}`,
);

const reasons = refusalReasons(facts);
if (reasons.length > 0) {
	console.error("\nREFUSING:");
	for (const reason of reasons) console.error(`  - ${reason}`);
	process.exit(1);
}

// ---------------------------------------------------------------------------
// 2. Build job: npm ci, npm run build, uv, npm run check:release, pack.
//
// In a fresh worktree of HEAD, as on a CI runner's fresh checkout: `npm run
// build` adds to dist/ and never empties it, so building in this checkout would
// pack whatever older builds left there. And in the environment a fresh CI
// runner has: no credentials, CI=true, and a HOME of its own. The suite must
// not see this machine's HOME — the AI package's live tests refresh and save
// ~/.relay/agent/auth.json — and a short TMPDIR keeps socket paths under the
// platform limit the way /tmp does on Linux. Package caches stay shared so a
// release does not re-download the world.
// ---------------------------------------------------------------------------

const scratch = mkdtempSync("/tmp/relay-release-");
const buildHome = path.join(scratch, "home");
const buildTmp = path.join(scratch, "tmp");
const src = path.join(scratch, "src");
mkdirSync(buildHome, { recursive: true });
mkdirSync(buildTmp, { recursive: true });

/* Whatever happens next — success, a failed step, a refusal, Ctrl-C — the
   worktree and the scratch folder go. */
let cleanedUp = false;
function cleanUp() {
	if (cleanedUp) return;
	cleanedUp = true;
	try {
		execFileSync("git", ["worktree", "remove", "--force", src], { cwd: root, stdio: "ignore" });
	} catch {
		/* Not created, or already gone; prune below forgets it either way. */
	}
	rmSync(scratch, { recursive: true, force: true });
	try {
		execFileSync("git", ["worktree", "prune"], { cwd: root, stdio: "ignore" });
	} catch {}
}
process.on("exit", cleanUp);
for (const [signal, code] of [
	["SIGINT", 130],
	["SIGTERM", 143],
]) {
	process.on(signal, () => process.exit(code));
}

section("fresh worktree");
line(`$ git worktree add --detach ${src} ${head}`);
git("worktree", "add", "--quiet", "--detach", src, head);
const srcHead = capture("git", ["rev-parse", "HEAD"], { cwd: src });
if (srcHead !== head) throw new Error(`the build worktree is at ${srcHead}, not ${head}`);
line(`building ${head} in ${src}; this checkout's own files are not used`);

function buildEnv(extra = {}) {
	const env = {};
	for (const [name, value] of Object.entries(originalEnv)) {
		if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|^CLOUDFLARE_|^AWS_|^RELAY_/iu.test(name)) continue;
		env[name] = value;
	}
	const realHome = os.homedir();
	env.HOME = buildHome;
	env.TMPDIR = buildTmp;
	env.CI = "true";
	/* The suite and the installer checks never send anonymous counts (D-72); this says so for anything else run here. */
	env.DO_NOT_TRACK = "1";
	/* npm ci's prepare script would otherwise point this repository's shared git config at the worktree's hooks. */
	env.HUSKY = "0";
	env.npm_config_cache = originalEnv.npm_config_cache ?? path.join(realHome, ".npm");
	const uvCache = path.join(realHome, ".cache", "uv");
	if (existsSync(uvCache)) env.UV_CACHE_DIR = originalEnv.UV_CACHE_DIR ?? uvCache;
	const uvPython = path.join(realHome, ".local", "share", "uv", "python");
	if (existsSync(uvPython)) env.UV_PYTHON_INSTALL_DIR = originalEnv.UV_PYTHON_INSTALL_DIR ?? uvPython;
	return { ...env, ...extra };
}

function step(title, cmd, cmdArgs, extraEnv = {}) {
	section(title);
	line(`$ ${[cmd, ...cmdArgs].join(" ")}`);
	const result = spawnSync(cmd, cmdArgs, { cwd: src, stdio: "inherit", env: buildEnv(extraEnv) });
	if (result.status !== 0) {
		console.error(`\n${title} failed (exit ${result.status ?? result.signal}). Nothing was uploaded.`);
		process.exit(1);
	}
}

const productionOut = "packages/coding-agent/release/production";
const betaOut = "packages/coding-agent/release/beta";

step("Install dependencies", "npm", ["ci"]);
step("Build", "npm", ["run", "build"]);
step("Check", "npm", ["run", "check:release"]);
/* The native builds (I2, decision 8): one bun-compiled relay per platform, from the dist/ just built and checked,
   with every platform's native bindings so each binary carries its own. Both packs below take them. */
const binariesOut = "packages/coding-agent/binaries";
step("Build native binaries", "bash", ["scripts/build-binaries.sh", "--skip-install", "--skip-build"]);
/* 0.6.126 shipped a native build whose task card started nothing: it ran its children with the bundle's virtual entry
   path as their first argument, which tests run from source never see. Every child launch is checked inside a
   bun-compiled build before anything is packed (3 Nov 2026). */
step("Check native child launches", "node", ["scripts/check-binary-launch.mjs"]);
step(
	"Pack production release",
	"npm",
	[
		"run",
		"release:pack",
		"--",
		"--channel",
		"stable",
		"--version",
		version,
		"--base-url",
		RELEASE_BASE_URL,
		"--out-dir",
		productionOut,
		"--binaries-dir",
		binariesOut,
	],
	{ RELAY_DOWNLOAD_BASE_URL: RELEASE_BASE_URL },
);
step(
	"Pack beta release",
	"npm",
	[
		"run",
		"release:pack",
		"--",
		"--channel",
		"beta",
		"--version",
		beta,
		"--base-url",
		RELEASE_BASE_URL,
		"--out-dir",
		betaOut,
		"--binaries-dir",
		binariesOut,
	],
	{ RELAY_DOWNLOAD_BASE_URL: RELEASE_BASE_URL },
);

/* `npm run check` runs biome with --write. If it changed anything, the
   artifacts were built from something that is not HEAD. */
const dirtyAfter = capture("git", ["status", "--porcelain"], { cwd: src });
if (dirtyAfter !== "") {
	console.error(`\nREFUSING: the build changed files in the worktree, so the artifacts are not HEAD:\n${dirtyAfter}`);
	process.exit(1);
}

// ---------------------------------------------------------------------------
// 3. Publish job inputs: the artifacts (copied out of the worktree, which is
//    then removed), the package-content guard, installers, release notes, the
//    upload plan.
// ---------------------------------------------------------------------------

const local = path.join(root, "packages", "coding-agent", "release", "local-publish");
rmSync(local, { recursive: true, force: true });
mkdirSync(local, { recursive: true });
const productionDir = path.join(local, "production");
const betaDir = path.join(local, "beta");
cpSync(path.join(src, productionOut, "artifacts"), productionDir, { recursive: true });
cpSync(path.join(src, betaOut, "artifacts"), betaDir, { recursive: true });
const installerSource = readFileSync(path.join(src, "install.sh"), "utf8");
const changelog = readFileSync(path.join(src, "packages", "coding-agent", "CHANGELOG.md"), "utf8");
cleanUp();

const installers = {
	stable: path.join(local, "relay-install.sh"),
	beta: path.join(local, "relay-install-beta.sh"),
};
writeFileSync(installers.stable, renderInstaller(installerSource, RELEASE_BASE_URL, "stable"));
writeFileSync(installers.beta, renderInstaller(installerSource, RELEASE_BASE_URL, "beta"));

const notesFile = path.join(local, "release-notes.md");
writeFileSync(notesFile, soakReleaseNotes(extractReleaseNotes(changelog, version), soak, soakDays));
const betaNotesFile = path.join(local, "beta-release-notes.md");
writeFileSync(betaNotesFile, betaReleaseNotes(head));

/* What goes up under releases/v<version>/: the npm tarballs and the native builds (I2). The package guard below reads
   only the npm tarballs; a native build is checked by its SHA256SUMS line and signatures like everything else. */
const tarballsIn = (dir) => readdirSync(dir).filter((name) => name.endsWith(".tgz") || isBinaryArchive(name));
const filesIn = (dir) =>
	readdirSync(dir)
		.sort()
		.map((name) => path.join(dir, name));

/* Every file in every tarball comes from HEAD, and none presents Relay as Claude Code. */
section("package contents");
const guard = checkTarballs([...filesIn(productionDir), ...filesIn(betaDir)].filter((f) => f.endsWith(".tgz")), {
	ref: head,
	cwd: root,
});
for (const result of guard) {
	const name = path.basename(result.tarball);
	if (result.problems.length === 0) {
		line(`ok    ${name}  ${result.files} files, every one from ${head.slice(0, 9)}`);
		continue;
	}
	console.error(`FAIL  ${name}  ${result.files} files, ${result.problems.length} problems:`);
	for (const problem of result.problems) console.error(`        ${problem}`);
}
if (guard.some((result) => result.problems.length > 0)) {
	console.error("\nREFUSING: a tarball contains files that are not from HEAD. Nothing was uploaded.");
	process.exit(1);
}

/* The workflow's own guards before it uploads anything. */
const productionManifest = JSON.parse(readFileSync(path.join(productionDir, "latest.json"), "utf8"));
const betaManifest = JSON.parse(readFileSync(path.join(betaDir, "beta.json"), "utf8"));
for (const required of [
	path.join(productionDir, productionManifest.tarball.split("/").pop()),
	path.join(productionDir, "SHA256SUMS"),
	path.join(productionDir, "stable"),
	path.join(betaDir, betaManifest.tarball.split("/").pop()),
	path.join(betaDir, "SHA256SUMS"),
	path.join(betaDir, "beta"),
]) {
	if (!existsSync(required)) throw new Error(`the packer did not write ${required}`);
}

// ---------------------------------------------------------------------------
// Signatures (D-78): each SHA256SUMS signed by the keys given here, then by
// anyone else who must sign, before anything is planned or uploaded.
// ---------------------------------------------------------------------------

section("signatures");
const signatureTargets = [
	...(publishProduction ? [["production", path.join(productionDir, "SHA256SUMS")]] : []),
	...(publishBeta ? [["beta", path.join(betaDir, "SHA256SUMS")]] : []),
];
let signaturesComplete = false;
if (trust.signers.length === 0) {
	line(`not signed: no release key is pinned in ${TRUST_FILE}, so installers and \`relay update\` check nothing yet`);
} else {
	signaturesComplete = await collectSignatures(trust, signatureTargets, trust.namespace);
}
const isSigned = (dir) => signaturesComplete && existsSync(path.join(dir, `SHA256SUMS${SIGNATURE_SUFFIX}`));

const latestMainSha = () => gh(["api", `repos/${repo}/commits/${DEFAULT_BRANCH}`, "--jq", ".sha"]);
const betaAdvances = latestMainSha() === head;

const keyPrefix = keyPrefixFromBaseUrl(RELEASE_BASE_URL);
const plan = uploadPlan({
	keyPrefix,
	production: publishProduction
		? { version, dir: productionDir, tarballs: tarballsIn(productionDir), signed: isSigned(productionDir) }
		: undefined,
	beta: publishBeta
		? {
				version: beta,
				dir: betaDir,
				tarballs: tarballsIn(betaDir),
				advance: betaAdvances,
				signed: isSigned(betaDir),
			}
		: undefined,
	installers,
});
for (const entry of plan) {
	const bytes = readFileSync(entry.file);
	entry.size = statSync(entry.file).size;
	entry.sha256 = sha256(bytes);
	entry.url = publicUrl(RELEASE_BASE_URL, keyPrefix, entry.key);
}

section(`upload plan (bucket ${R2_BUCKET}, key prefix "${keyPrefix}")`);
for (const entry of plan) {
	line(
		`${entry.stage.padEnd(9)} ${entry.key}\n          ${entry.contentType} | ${entry.cacheControl} | ` +
			`${entry.size} bytes | sha256 ${entry.sha256}`,
	);
}
if (publishBeta && !betaAdvances) {
	line("\nmain has moved past HEAD: the beta pointers stay where they are, as in the workflow.");
}

// ---------------------------------------------------------------------------
// 4. Equivalence with the release the workflow last published (read-only).
// ---------------------------------------------------------------------------

section("equivalence with the live release the workflow published");
const diffs = [];

async function liveChannel(channel, manifestName) {
	const channelTag = (await getText(`${RELEASE_BASE_URL}/${channel}`)).trim();
	const channelVersion = channelTag.replace(/^v/u, "");
	const sums = parseSha256Sums(await getText(`${RELEASE_BASE_URL}/releases/${channelTag}/SHA256SUMS`));
	const names = [...releaseObjectNames(sums), "SHA256SUMS"];
	if ((await get(`${RELEASE_BASE_URL}/releases/${channelTag}/SHA256SUMS.sig`, "HEAD")).status === 200) {
		names.push("SHA256SUMS.sig");
	}
	const contentTypes = new Map();
	for (const name of names) {
		const method = name.endsWith(".tgz") || isBinaryArchive(name) ? "HEAD" : "GET";
		contentTypes.set(name, (await get(`${RELEASE_BASE_URL}/releases/${channelTag}/${name}`, method)).contentType);
	}
	const manifest = JSON.parse(await getText(`${RELEASE_BASE_URL}/${manifestName}`));
	return { tag: channelTag, version: channelVersion, names, contentTypes, manifest };
}

const liveProduction = await liveChannel("stable", "latest.json");
const liveBeta = await liveChannel("beta", "beta.json");

if (publishProduction) {
	diffs.push(
		...compareRelease(
			`releases/${liveProduction.tag}`,
			liveProduction,
			{ names: plan.filter((e) => e.key.includes(`/v${version}/`)).map((e) => e.name), version },
			{ mayAdd: RELEASE_ADDITIONS },
		),
	);
}
if (publishBeta) {
	diffs.push(
		...compareRelease(
			`releases/${liveBeta.tag}`,
			liveBeta,
			{ names: plan.filter((e) => e.key.includes(`/v${beta}/`)).map((e) => e.name), version: beta },
			{ mayAdd: RELEASE_ADDITIONS },
		),
	);
}

for (const [label, liveManifest, ours] of [
	...(publishProduction ? [["latest.json", liveProduction.manifest, productionManifest]] : []),
	...(publishBeta ? [["beta.json", liveBeta.manifest, betaManifest]] : []),
]) {
	const difference = compareManifestShape(label, liveManifest, ours, { mayAdd: MANIFEST_ADDITIONS });
	if (difference) diffs.push(difference);
}

for (const name of ["latest.json", "stable", "beta.json", "beta", "install.sh", "install-beta.sh"]) {
	const live = await get(`${RELEASE_BASE_URL}/${name}`);
	const want = objectMetadata(name).contentType;
	if (live.contentType !== want) diffs.push(`${name}: served as ${live.contentType} live, this run sets ${want}`);
}

/* The renderer, proven on the release before: rendering that tag's install.sh
   must reproduce the live installers byte for byte. install-beta.sh may come
   from the beta's own commit instead, once betas go out on their own (D-79). */
function installerAt(commit) {
	try {
		return commit
			? execFileSync("git", ["show", `${commit}:install.sh`], {
					cwd: root,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
					maxBuffer: 16 * 1024 * 1024,
				})
			: undefined;
	} catch {
		return undefined;
	}
}
const previousInstaller = installerAt(remoteTagCommit(liveProduction.tag));
const betaTagInstaller = installerAt(remoteTagCommit("beta"));
if (previousInstaller !== undefined) {
	for (const [name, channel, sources] of [
		["install.sh", "stable", [previousInstaller]],
		["install-beta.sh", "beta", [previousInstaller, betaTagInstaller]],
	]) {
		const live = (await get(`${RELEASE_BASE_URL}/${name}`)).body;
		const reproduced = sources
			.filter((source) => source !== undefined)
			.some((source) => live.equals(Buffer.from(renderInstaller(source, RELEASE_BASE_URL, channel))));
		if (!reproduced) {
			diffs.push(`${name}: rendering ${liveProduction.tag}:install.sh does not reproduce the live file`);
		}
	}
	line(`installer: rendering ${liveProduction.tag}:install.sh (or the beta tag's) reproduces both live installers`);
} else {
	diffs.push(`installer: could not read ${liveProduction.tag}:install.sh to reproduce the live installers`);
}

for (const [label, releaseTag, dir, liveVersion, ourVersion] of [
	...(publishProduction ? [["GitHub release", liveProduction.tag, productionDir, liveProduction.version, version]] : []),
	...(publishBeta ? [["GitHub beta release", "beta", betaDir, liveBeta.version, beta]] : []),
]) {
	const assets = succeeds("gh", ["release", "view", releaseTag, "--repo", repo, "--json", "assets", "--jq", ".assets[].name"]);
	if (!assets.ok) {
		diffs.push(`${label}: could not read ${releaseTag} — ${assets.out}`);
		continue;
	}
	diffs.push(
		...compareRelease(
			`${label} ${releaseTag}`,
			{ names: assets.out.split("\n").filter(Boolean), version: liveVersion },
			{ names: readdirSync(dir), version: ourVersion },
			{ mayAdd: RELEASE_ADDITIONS },
		),
	);
}

line(`compared against ${liveProduction.tag} and v${liveBeta.version}:`);
line("  object names under releases/, latest.json/beta.json shape, content types of every object,");
line("  installer rendering, GitHub release assets.");
line("  Cache-Control is not observable from outside: the router replaces it on every response");
line("  (public, max-age=300, must-revalidate, no-transform). Each object's own value is set from");
line("  the workflow's flags, as listed in the plan above.");
if (diffs.length > 0) {
	console.error("\nDIFFERENCES:");
	for (const diff of diffs) console.error(`  - ${diff}`);
	if (args.publish) {
		console.error("\nREFUSING to publish something that differs from what the workflow publishes.");
		process.exit(1);
	}
} else {
	line("result: equivalent");
}

// ---------------------------------------------------------------------------
// 5. GitHub release commands.
// ---------------------------------------------------------------------------

const productionReleaseExists = succeeds("gh", ["release", "view", tag, "--repo", repo]).ok;
const productionGh = productionReleaseArgs({
	repo,
	version,
	target: head,
	notesFile,
	files: filesIn(productionDir),
	exists: productionReleaseExists,
});

section("GitHub");
line(publishProduction ? `$ gh ${productionGh.join(" ")}` : `production release ${tag}: not this run (--beta)`);
line(
	!publishBeta
		? `beta release: unchanged (v${soak.beta ?? "?"}, this commit's beta, is already out)`
		: betaAdvances
			? `then: move tag beta to ${head}, replace the beta release's assets with ${betaDir}/*, ` +
					`title "Beta (v${beta})", prerelease`
			: "beta release: unchanged (main has moved on)",
);
if (publishBeta && betaAdvances && (args.betaOnly || soakDays > 0)) {
	line(`then: record ${head.slice(0, 9)} as a GitHub deployment to "${BETA_ENVIRONMENT}", which starts its soak`);
}
if (publishProduction) line(`\nrelease notes (${notesFile}):\n${readFileSync(notesFile, "utf8")}`);

if (!args.publish) {
	line("DRY RUN — nothing uploaded, no tag or release created. Re-run with --publish to publish.");
	process.exit(0);
}

// ---------------------------------------------------------------------------
// 6. Upload. Immutable files first, each verified from the public address;
//    then the pointers; then stable, last.
// ---------------------------------------------------------------------------

if (args.allowUnmerged) throw new Error(`${ALLOW_UNMERGED_FLAG} never publishes`);

const RETRY = { attempts: 3, pause: (n) => sleep(2000 * n) };

function put(entry) {
	withRetries(() => capture("wrangler", wranglerPutArgs(entry), wranglerOptions), {
		...RETRY,
		onRetry: (n, error) => line(`  retry ${n} for ${entry.key} — ${failureReason(error)}`),
	});
}

/*
 * Reads each upload back from the public address. A download that drops
 * mid-body ("terminated") is a slow or uneven connection, not a bad upload,
 * so it is retried like a wrong checksum is; on 20 Nov 2026 one dropped
 * read-back of a 30 MB binary stopped the 0.6.135 publish twice.
 */
const VERIFY_ATTEMPTS = 6;

async function verify(entry) {
	for (let n = 1; n <= VERIFY_ATTEMPTS; n += 1) {
		let problem;
		try {
			const live = await get(entry.url);
			const liveSha = sha256(live.body);
			if (live.status === 200 && liveSha === entry.sha256 && live.contentType === entry.contentType) return;
			problem =
				`${entry.url}: HTTP ${live.status}, sha256 ${liveSha}, content-type ${live.contentType}; ` +
				`expected sha256 ${entry.sha256}, content-type ${entry.contentType}`;
		} catch (error) {
			problem = `${entry.url}: reading it back failed: ${failureReason(error)}`;
		}
		if (n === VERIFY_ATTEMPTS) throw new Error(problem);
		line(`  read-back ${n} of ${entry.key} — ${redact(problem)}; trying again`);
		sleep(5000 * n);
	}
}

async function upload(entries) {
	for (const entry of entries) {
		try {
			put(entry);
			await verify(entry);
		} catch (error) {
			console.error(`\nFAILED: ${entry.key} — ${redact(failureReason(error))}`);
			console.error("Stopped before anything that would point at it. Fix the cause and re-run.");
			process.exit(1);
		}
		line(`  ok  ${entry.key}`);
	}
}

section("upload");
await upload(plan.filter((entry) => entry.stage === "immutable"));
const isBetaPointer = (entry) => entry.name === "beta" || entry.name === "beta.json";
await upload(plan.filter((entry) => entry.stage === "pointer" && !isBetaPointer(entry)));
/* The workflow checks main again right before it moves the beta pointers. */
const betaPointers = plan.filter(isBetaPointer);
const stillAdvances = betaAdvances && latestMainSha() === head;
if (stillAdvances) await upload(betaPointers);
else if (betaPointers.length > 0) line("  main moved on during the publish: beta pointers left in place");

if (publishProduction) {
	const stableNow = (await getText(`${RELEASE_BASE_URL}/stable`)).trim();
	if (stableNow !== liveStable) {
		console.error(`\nREFUSING to move stable: it changed from ${liveStable} to ${stableNow} during this run.`);
		process.exit(1);
	}
	await upload(plan.filter((entry) => entry.stage === "channel"));
}

// ---------------------------------------------------------------------------
// 7. GitHub releases, as the workflow creates them.
// ---------------------------------------------------------------------------

section("GitHub release");
if (publishProduction) {
	try {
		gh(productionGh);
		line(`  ok  ${tag}`);
	} catch (error) {
		console.error(`FAILED: GitHub release ${tag} — ${failureReason(error)}. R2 is published; re-run only this:`);
		console.error(`  gh ${productionGh.join(" ")}`);
		process.exitCode = 1;
	}
}

if (publishBeta && stillAdvances) {
	try {
		const tagExists = succeeds("gh", ["api", `repos/${repo}/git/ref/tags/beta`]).ok;
		if (tagExists) {
			gh(["api", "--method", "PATCH", `repos/${repo}/git/refs/tags/beta`, "-F", `sha=${head}`, "-F", "force=true"]);
		} else {
			gh(["api", "--method", "POST", `repos/${repo}/git/refs`, "-f", "ref=refs/tags/beta", "-f", `sha=${head}`]);
		}
		const releaseId = succeeds("gh", ["api", `repos/${repo}/releases/tags/beta`, "--jq", ".id"]);
		const betaMeta = ["--title", `Beta (v${beta})`, "--target", head, "--notes-file", betaNotesFile, "--prerelease"];
		if (releaseId.ok && releaseId.out !== "") {
			const assetIds = gh(["api", `repos/${repo}/releases/${releaseId.out}/assets`, "--jq", ".[].id"])
				.split("\n")
				.filter(Boolean);
			for (const id of assetIds) gh(["api", "--method", "DELETE", `repos/${repo}/releases/assets/${id}`]);
			gh(["release", "edit", "beta", ...betaMeta, "--repo", repo]);
		} else {
			gh(["release", "create", "beta", ...betaMeta, "--repo", repo]);
		}
		gh(["release", "upload", "beta", ...filesIn(betaDir), "--clobber", "--repo", repo]);
		line(`  ok  beta (v${beta})`);
	} catch (error) {
		console.error(`FAILED: GitHub beta release — ${failureReason(error)}. R2 is published.`);
		process.exitCode = 1;
	}

	/* D-79: the beta is on the channel now, so its soak starts now, on GitHub's clock. */
	if (args.betaOnly || soakDays > 0) {
		const request = path.join(local, "beta-deployment.json");
		writeFileSync(request, JSON.stringify(betaDeploymentRequest({ head, version, beta })));
		try {
			const id = gh(["api", "--method", "POST", `repos/${repo}/deployments`, "--input", request, "--jq", ".id"]);
			gh(["api", "--method", "POST", `repos/${repo}/deployments/${id}/statuses`, "-f", "state=success"]);
			line(`  ok  deployment ${id}: ${head.slice(0, 9)} on "${BETA_ENVIRONMENT}" from now`);
		} catch (error) {
			console.error(
				`FAILED: recording the beta deployment — ${failureReason(error)}. The beta is published, but its soak has ` +
					`not started; re-run only this:\n  gh api --method POST repos/${repo}/deployments --input ${request}`,
			);
			process.exitCode = 1;
		}
	}
}

// ---------------------------------------------------------------------------
// 8. What is live now.
// ---------------------------------------------------------------------------

section("live now");
if (!publishProduction) {
	const finalBeta = (await getText(`${RELEASE_BASE_URL}/beta`)).trim();
	line(`beta              ${finalBeta}${finalBeta === `v${beta}` ? "" : `  (EXPECTED v${beta})`}`);
	line(`stable            ${(await getText(`${RELEASE_BASE_URL}/stable`)).trim()}  (unchanged)`);
	if (soakDays > 0) {
		line(`${tag} can go to stable ${soakDays} days from now: node scripts/publish-release-local.mjs --publish`);
	}
	if (finalBeta !== `v${beta}` && stillAdvances) process.exitCode = 1;
	process.exit();
}
const finalStable = (await getText(`${RELEASE_BASE_URL}/stable`)).trim();
const finalLatest = JSON.parse(await getText(`${RELEASE_BASE_URL}/latest.json`));
const tarballUrl = `${installBaseUrl(RELEASE_BASE_URL)}/${finalLatest.tarball}`;
const tarballSha = sha256((await get(tarballUrl)).body);
const expectedSha = finalLatest.tarballs.find((t) => finalLatest.tarball.endsWith(`/${t.file}`))?.sha256;
const installer = (await get(`${RELEASE_BASE_URL}/install.sh`)).body;
const installerLines = installer
	.toString("utf8")
	.split("\n")
	.filter((l) => /^relay_base_url="\$\{RELAY_DOWNLOAD_BASE_URL|^relay_default_release_channel=/u.test(l));
line(`stable            ${finalStable}${finalStable === tag ? "" : `  (EXPECTED ${tag})`}`);
line(`latest.json       ${finalLatest.version}`);
line(`tarball           ${tarballUrl}`);
line(`                  sha256 ${tarballSha} ${tarballSha === expectedSha ? "matches latest.json" : "DOES NOT MATCH latest.json"}`);
line(
	`install.sh        sha256 ${sha256(installer)} ${sha256(installer) === plan.find((e) => e.name === "install.sh")?.sha256 ? "matches this build" : "DIFFERS from this build"}`,
);
for (const l of installerLines) line(`                  ${l}`);
line("                  (the installer carries no version; it installs whatever `stable` names)");
if (finalStable !== tag || tarballSha !== expectedSha) process.exitCode = 1;
