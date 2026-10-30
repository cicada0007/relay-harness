/**
 * The decisions behind scripts/publish-release-local.mjs, with no I/O.
 *
 * That script does what .github/workflows/build-binaries.yml does on a push to
 * main, from the founder's Mac, because GitHub Actions no longer runs. Every
 * rule here is a transcription of a line in that workflow, and each function
 * names the step it copies. If the workflow changes, this file has to change
 * with it: packages/coding-agent/test/publish-release-local.test.ts reads the
 * YAML and fails when the two disagree on a content type, a cache header or the
 * pack command.
 */

/** vars.R2_PUBLIC_BASE_URL, the value the workflow builds every address from. */
export const RELEASE_BASE_URL = "https://relayevals.com/harness";

/** The bucket behind relayevals.com (relay_reliable infra/cloudflare/relay-downloads-router/wrangler.toml). */
export const R2_BUCKET = "relay-downloads";

/** The Cloudflare account that owns the bucket (relay_reliable scripts/publish-web-surface.mjs). */
export const CLOUDFLARE_ACCOUNT_ID = "84e47b16ab0c4d834474dfcadf74e6a3";

export const DEFAULT_BRANCH = "main";

/** The workflow's node-version. */
export const REQUIRED_NODE_MAJOR = 22;

const IMMUTABLE = "public, max-age=31536000, immutable";
const NO_CACHE = "no-cache";

/**
 * "Derive the R2 key prefix":
 *   KEY_PREFIX="$(printf '%s' "${R2_PUBLIC_BASE_URL#*://}" | cut -s -d/ -f2-)"
 *   KEY_PREFIX="${KEY_PREFIX%/}"; non-empty -> append "/"
 */
export function keyPrefixFromBaseUrl(baseUrl) {
	const schemeAt = baseUrl.indexOf("://");
	const afterScheme = schemeAt === -1 ? baseUrl : baseUrl.slice(schemeAt + 3);
	const slash = afterScheme.indexOf("/");
	let prefix = slash === -1 ? "" : afterScheme.slice(slash + 1);
	if (prefix.endsWith("/")) prefix = prefix.slice(0, -1);
	return prefix === "" ? "" : `${prefix}/`;
}

/** "Prepare installer": INSTALL_BASE_URL="${R2_PUBLIC_BASE_URL%/}" (one slash, as the shell strips it). */
export function installBaseUrl(baseUrl) {
	return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
}

/** The public address of an object, through the router that serves the bucket. */
export function publicUrl(baseUrl, keyPrefix, key) {
	if (!key.startsWith(keyPrefix)) throw new Error(`${key} is outside the key prefix ${keyPrefix}`);
	return `${installBaseUrl(baseUrl)}/${key.slice(keyPrefix.length)}`;
}

/** "Prepare installer": the two replaceAll calls, per channel. */
export function renderInstaller(source, baseUrl, channel) {
	return source
		.replaceAll("__RELAY_DOWNLOAD_BASE_URL__", installBaseUrl(baseUrl))
		.replaceAll("__RELAY_DEFAULT_RELEASE_CHANNEL__", channel);
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * "Extract production release notes":
 *   awk "/^## \[${V}\]/{flag=1; next} /^## \[/{flag=0} flag" CHANGELOG.md
 *   empty -> "Release v${V}"
 */
export function extractReleaseNotes(changelog, version) {
	const start = new RegExp(`^## \\[${escapeRegExp(version)}\\]`, "u");
	const lines = changelog.split("\n");
	/* awk reads records, so a trailing newline does not make an extra empty line. */
	if (lines.at(-1) === "") lines.pop();
	let flag = false;
	let out = "";
	for (const line of lines) {
		if (start.test(line)) {
			flag = true;
			continue;
		}
		if (line.startsWith("## [")) flag = false;
		if (flag) out += `${line}\n`;
	}
	return out === "" ? `Release v${version}\n` : out;
}

/** "Resolve release context": "${production_version}-beta.${RUN_NUMBER}.${RUN_ATTEMPT}.${GITHUB_SHA_VALUE::7}" */
export function betaVersion(version, runNumber, runAttempt, sha) {
	return `${version}-beta.${runNumber}.${runAttempt}.${sha.slice(0, 7)}`;
}

export function isPlainSemver(version) {
	return /^[0-9]+\.[0-9]+\.[0-9]+$/u.test(version);
}

/** Negative, zero or positive, for plain x.y.z versions with or without a leading v. */
export function compareSemver(a, b) {
	const parts = (v) => v.replace(/^v/u, "").split(/[.-]/u).slice(0, 3).map(Number);
	const [x, y] = [parts(a), parts(b)];
	for (let i = 0; i < 3; i += 1) {
		if (x[i] !== y[i]) return x[i] - y[i];
	}
	return 0;
}

/**
 * The Content-Type and Cache-Control the workflow's `aws s3 cp` flags give each
 * object, by file name. Anything else is not something the workflow uploads.
 */
export function objectMetadata(name) {
	if (name.endsWith(".tgz")) return { contentType: "application/gzip", cacheControl: IMMUTABLE };
	/* The native builds (I2): relay-<version>-<platform>.tar.gz, immutable like the tarballs beside them. */
	if (isBinaryArchive(name)) return { contentType: "application/gzip", cacheControl: IMMUTABLE };
	switch (name) {
		case "SHA256SUMS":
		/* The release keys' signatures over SHA256SUMS (D-78). Not in the workflow: a CI runner cannot touch a
		   hardware key, so only this script signs. */
		case "SHA256SUMS.sig":
			return { contentType: "text/plain", cacheControl: IMMUTABLE };
		case "latest.json":
		case "beta.json":
			return { contentType: "application/json", cacheControl: NO_CACHE };
		case "stable":
		case "beta":
			return { contentType: "text/plain", cacheControl: NO_CACHE };
		case "install.sh":
		case "install-beta.sh":
			return { contentType: "text/x-shellscript", cacheControl: NO_CACHE };
		/* The switch-off list and its signatures (D-80): pointers, read hourly. Not in the workflow either. */
		case "withdrawn.json":
			return { contentType: "application/json", cacheControl: NO_CACHE };
		case "withdrawn.json.sig":
			return { contentType: "text/plain", cacheControl: NO_CACHE };
		default:
			throw new Error(`the release workflow uploads no object named ${name}`);
	}
}

/**
 * Every object to upload, in the order this script uploads them.
 *
 * The workflow's order is production, then beta. This keeps every upload it
 * makes and changes only the order, so that nothing points at a file before the
 * file is there:
 *
 *   1. immutable  — each release's tarballs and SHA256SUMS (verified one by one)
 *   2. pointer    — latest.json, beta.json, beta, install.sh, install-beta.sh
 *   3. channel    — stable, LAST: the moment it changes, every installer and
 *                   every `relay update` starts fetching this release.
 *
 * `production` and `beta` are { version, dir, tarballs, signed } where `dir`
 * holds the packer's artifacts, `tarballs` their file names, and `signed` says
 * the release keys signed its SHA256SUMS, so SHA256SUMS.sig goes up beside it.
 * `beta.advance` is the workflow's "Advance beta release" condition (main has not moved on);
 * without it the beta release's immutable files still go up and its pointers do
 * not, exactly as there.
 *
 * Releasing in two steps (D-79), either half can be left out: `--beta` passes no
 * `production` (latest.json, install.sh and stable stay where they are), and a
 * promotion whose beta is already out passes no `beta` (so install-beta.sh,
 * which belongs to the newest beta, is not rolled back either).
 */
export function uploadPlan({ keyPrefix, production, beta, installers }) {
	const entry = (stage, key, file, name) => ({ stage, name, key, file, ...objectMetadata(name) });
	const immutable = (release) => [
		...[...release.tarballs]
			.sort()
			.map((name) =>
				entry("immutable", `${keyPrefix}releases/v${release.version}/${name}`, `${release.dir}/${name}`, name),
			),
		entry(
			"immutable",
			`${keyPrefix}releases/v${release.version}/SHA256SUMS`,
			`${release.dir}/SHA256SUMS`,
			"SHA256SUMS",
		),
		...(release.signed
			? [
					entry(
						"immutable",
						`${keyPrefix}releases/v${release.version}/SHA256SUMS.sig`,
						`${release.dir}/SHA256SUMS.sig`,
						"SHA256SUMS.sig",
					),
				]
			: []),
	];

	const plan = [];
	if (production) plan.push(...immutable(production));
	if (beta) plan.push(...immutable(beta));
	if (production) plan.push(entry("pointer", `${keyPrefix}latest.json`, `${production.dir}/latest.json`, "latest.json"));
	if (beta?.advance) {
		plan.push(entry("pointer", `${keyPrefix}beta.json`, `${beta.dir}/beta.json`, "beta.json"));
		plan.push(entry("pointer", `${keyPrefix}beta`, `${beta.dir}/beta`, "beta"));
	}
	if (production) plan.push(entry("pointer", `${keyPrefix}install.sh`, installers.stable, "install.sh"));
	if (beta) plan.push(entry("pointer", `${keyPrefix}install-beta.sh`, installers.beta, "install-beta.sh"));
	if (production) plan.push(entry("channel", `${keyPrefix}stable`, `${production.dir}/stable`, "stable"));
	return plan;
}

/** `wrangler r2 object put` arguments for one plan entry. No credential is ever an argument. */
export function wranglerPutArgs(entry, bucket = R2_BUCKET) {
	return [
		"r2",
		"object",
		"put",
		`${bucket}/${entry.key}`,
		"--file",
		entry.file,
		"--content-type",
		entry.contentType,
		"--cache-control",
		entry.cacheControl,
		"--remote",
	];
}

/** Lines of SHA256SUMS ("<hex>  <file>") as a Map of file -> hex. */
export function parseSha256Sums(text) {
	const sums = new Map();
	for (const line of text.split("\n")) {
		const match = /^([0-9a-f]{64}) {2}(\S+)$/u.exec(line.trim());
		if (match) sums.set(match[2], match[1]);
	}
	return sums;
}

/** A file name with its release version replaced, so two releases can be compared. */
export function versionless(name, version) {
	return name.replaceAll(version, "<version>");
}

/**
 * The objects SHA256SUMS names that live under releases/v<version>/: the
 * tarballs. Since D-78 it also lists the channel manifest, which is published at
 * the root (latest.json, beta.json), not beside it.
 */
export function releaseObjectNames(sums) {
	return [...sums.keys()].filter((name) => name.endsWith(".tgz") || isBinaryArchive(name));
}

/** The platforms a release carries a native build for (I2), in scripts/pack-relay-release.mjs's order. */
export const BINARY_PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"];

/** Whether a release file is one of its native builds: relay-<version>-<platform>.tar.gz. */
export function isBinaryArchive(name) {
	return BINARY_PLATFORMS.some((platform) => name.endsWith(`-${platform}.tar.gz`)) && /^relay-[0-9A-Za-z.-]+\.tar\.gz$/u.test(name);
}

/**
 * What a release may carry that the release before it did not: its signatures, the first time it is signed, and its
 * native builds, the first time it has them (I2). Names are versionless, as compareRelease compares them.
 */
export const RELEASE_ADDITIONS = [
	"SHA256SUMS.sig",
	...BINARY_PLATFORMS.map((platform) => `relay-<version>-${platform}.tar.gz`),
];

/**
 * Same names (modulo version) and the same content types as a release that the
 * workflow published. `live` and `planned` are { names: string[], contentTypes:
 * Map(name -> type) | undefined, version }. Returns human-readable differences;
 * an empty list means equivalent. A name in `mayAdd` that only `planned` has is
 * not a difference; one that only `live` has still is.
 */
export function compareRelease(label, live, planned, { mayAdd = [] } = {}) {
	const diffs = [];
	const liveNames = new Set(live.names.map((n) => versionless(n, live.version)));
	const plannedNames = new Set(planned.names.map((n) => versionless(n, planned.version)));
	for (const name of liveNames) {
		if (!plannedNames.has(name)) diffs.push(`${label}: live has ${name}, this run would not upload it`);
	}
	for (const name of plannedNames) {
		if (!liveNames.has(name) && !mayAdd.includes(name)) {
			diffs.push(`${label}: this run would upload ${name}, live has no such object`);
		}
	}
	if (live.contentTypes) {
		for (const [name, type] of live.contentTypes) {
			const generic = versionless(name, live.version);
			const ours = planned.names.find((n) => versionless(n, planned.version) === generic);
			if (ours === undefined) continue;
			const want = objectMetadata(ours).contentType;
			if (type !== want) diffs.push(`${label}: ${generic} is served as ${type} live, this run sets ${want}`);
		}
	}
	return diffs;
}

/** Manifest fields a release may add that the release before it did not have (D-80). */
export const MANIFEST_ADDITIONS = ["ceilings", "binaries"];

/**
 * The difference between a live manifest's shape and this run's, or undefined when they match. A top-level key in
 * `mayAdd` that only this run's manifest has is not a difference; one the live manifest has and this run drops is.
 */
export function compareManifestShape(label, liveManifest, ours, { mayAdd = [] } = {}) {
	const live = manifestShape(liveManifest);
	const planned = manifestShape(ours);
	const added = planned.keys.filter((key) => !live.keys.includes(key));
	if (added.every((key) => mayAdd.includes(key))) planned.keys = planned.keys.filter((key) => !added.includes(key));
	const [a, b] = [JSON.stringify(live), JSON.stringify(planned)];
	return a === b ? undefined : `${label}: live shape ${a}, this run ${b}`;
}

/** The fields of latest.json / beta.json, so a shape change is a visible difference. */
export function manifestShape(manifest) {
	return {
		keys: Object.keys(manifest).sort(),
		tarballKeys: [...new Set((manifest.tarballs ?? []).flatMap((t) => Object.keys(t)))].sort(),
		tarballPath: versionless(manifest.tarball ?? "", String(manifest.version ?? "").replace(/^v/u, "")),
		packages: (manifest.tarballs ?? []).map((t) => t.package).sort(),
	};
}

export const ALLOW_UNMERGED_FLAG = "--allow-unmerged-for-dry-run";

/**
 * The command line. `--allow-unmerged-for-dry-run` lets a dry run build a HEAD
 * that is not origin/main yet (a release branch, to rehearse it before merging);
 * it is refused together with --publish, so nothing unmerged is ever published.
 */
export function parseReleaseArgs(argv) {
	const parsed = {
		publish: false,
		version: undefined,
		betaRun: undefined,
		allowUnmerged: false,
		signKeys: [],
		betaOnly: false,
		skipSoak: undefined,
		withdraw: undefined,
		reason: undefined,
		updateTo: undefined,
		restore: undefined,
		help: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--publish") parsed.publish = true;
		else if (arg === ALLOW_UNMERGED_FLAG) parsed.allowUnmerged = true;
		else if (arg === "--version") parsed.version = String(argv[++i] ?? "").replace(/^v/u, "");
		else if (arg === "--beta-run") {
			const match = /^(\d+)\.(\d+)$/u.exec(String(argv[++i] ?? ""));
			if (!match) throw new Error("--beta-run takes <run_number>.<run_attempt>, e.g. 164.2");
			parsed.betaRun = { number: Number(match[1]), attempt: Number(match[2]), source: "--beta-run" };
		} else if (arg === "--sign-key") {
			const keyFile = String(argv[++i] ?? "");
			if (keyFile === "" || keyFile.startsWith("--")) throw new Error("--sign-key takes the path of your key, e.g. ~/.ssh/id_ed25519_sk");
			parsed.signKeys.push(keyFile);
		} else if (arg === "--beta") parsed.betaOnly = true;
		else if (arg === "--skip-soak") {
			const reason = String(argv[++i] ?? "").trim();
			if (reason === "" || reason.startsWith("--")) {
				throw new Error('--skip-soak takes the reason, in words, e.g. --skip-soak "fixes the 0.6.130 crash on start"');
			}
			parsed.skipSoak = reason;
		} else if (arg === "--withdraw" || arg === "--restore" || arg === "--update-to") {
			const value = String(argv[++i] ?? "").replace(/^v/u, "");
			if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/u.test(value)) {
				throw new Error(`${arg} takes a Relay version, e.g. ${arg} 0.6.130`);
			}
			parsed[arg === "--withdraw" ? "withdraw" : arg === "--restore" ? "restore" : "updateTo"] = value;
		} else if (arg === "--reason") {
			const reason = String(argv[++i] ?? "").trim();
			if (reason === "" || reason.startsWith("--")) throw new Error('--reason takes the reason, in plain words, in quotes');
			parsed.reason = reason;
		} else if (arg === "--help" || arg === "-h") parsed.help = true;
		else throw new Error(`unknown argument: ${arg}`);
	}
	const listChange = parsed.withdraw !== undefined || parsed.restore !== undefined;
	if (parsed.withdraw !== undefined && parsed.restore !== undefined) {
		throw new Error("--withdraw and --restore are one change each; run them one at a time");
	}
	if (parsed.withdraw !== undefined && parsed.reason === undefined) {
		throw new Error('--withdraw needs --reason "<why, in plain words>": it is what people whose Relay it is will read');
	}
	if (!listChange && (parsed.reason !== undefined || parsed.updateTo !== undefined)) {
		throw new Error("--reason and --update-to go with --withdraw");
	}
	if (listChange && (parsed.betaOnly || parsed.skipSoak !== undefined || parsed.allowUnmerged)) {
		throw new Error("--withdraw and --restore change the switch-off list only; they build and release nothing");
	}
	if (parsed.betaOnly && parsed.skipSoak !== undefined) {
		throw new Error("--skip-soak is for a stable release; --beta publishes to the beta channel only");
	}
	if (parsed.publish && parsed.allowUnmerged) {
		throw new Error(`${ALLOW_UNMERGED_FLAG} is for dry runs only; --publish publishes origin/${DEFAULT_BRANCH} and nothing else`);
	}
	return parsed;
}

/**
 * Every reason not to run, from facts the caller gathered. An empty list means
 * go. Applied to the dry run too: a dry run that would be refused for real is a
 * rehearsal of something that cannot happen.
 */
export function refusalReasons(facts) {
	const reasons = [];
	const version = facts.packageVersion;
	if (facts.nodeMajor !== REQUIRED_NODE_MAJOR || facts.pathNodeMajor !== REQUIRED_NODE_MAJOR) {
		reasons.push(
			`Node ${REQUIRED_NODE_MAJOR} is required (the workflow builds on node-version ${REQUIRED_NODE_MAJOR}); ` +
				`this script runs on Node ${facts.nodeMajor} and \`node\` on PATH is ${facts.pathNodeMajor}. ` +
				`Put ~/.nvm/versions/node/v22.*/bin first on PATH.`,
		);
	}
	if (facts.dirty !== "") reasons.push(`the working tree is not clean:\n${facts.dirty}`);
	/* D-79: promoting a beta that has soaked builds that beta's own commit, which main may have moved past. */
	const promotesSoakedBeta = facts.soak?.ok === true && facts.soak.beta !== undefined && facts.soak.skipped === undefined;
	if (facts.head !== facts.originMain && !facts.allowUnmerged && !(promotesSoakedBeta && facts.headIsAncestor)) {
		reasons.push(`HEAD (${facts.head}) is not origin/${DEFAULT_BRANCH} (${facts.originMain}). Check out origin/main.`);
	}
	if (facts.soak?.ok === false) reasons.push(facts.soak.reason);
	if (facts.skipSoakWithoutRule) {
		reasons.push("--skip-soak was given, but no soak rule is on (RELAY_RELEASE_SOAK_DAYS is not set): there is nothing to skip.");
	}
	if (facts.betaOnly && facts.betaAlreadyLive) {
		reasons.push("this beta is already published: a beta goes out once. Merge a change, or wait for the next run number.");
	}
	if (facts.requestedVersion !== undefined && facts.requestedVersion !== version) {
		reasons.push(`--version ${facts.requestedVersion} does not match the root package.json version ${version}`);
	}
	if (!isPlainSemver(version)) reasons.push(`Production version must be plain semver like 0.0.1: ${version}`);
	if (facts.liveStable === undefined) {
		reasons.push("could not read the live stable channel, so cannot tell whether this version is already out");
	} else if (facts.liveStable === `v${version}`) {
		reasons.push(`v${version} is already the live stable channel. Nothing to publish.`);
	} else if (isPlainSemver(facts.liveStable.replace(/^v/u, "")) && compareSemver(facts.liveStable, version) > 0) {
		reasons.push(`the live stable channel is ${facts.liveStable}, newer than v${version}; publishing would move it back`);
	}
	if (facts.tagCommit && facts.tagCommit !== facts.head) {
		reasons.push(`Production v${version} already points to ${facts.tagCommit}, not ${facts.head}.`);
	}
	if (!facts.wranglerOk) {
		reasons.push(
			`\`wrangler whoami\` failed or is not logged in to account ${CLOUDFLARE_ACCOUNT_ID}. Run \`wrangler login\`.`,
		);
	}
	if (!facts.ghOk) reasons.push("`gh` is not logged in with push access to the repository. Run `gh auth login`.");
	if (!facts.uvOk) reasons.push("`uv` is not on PATH; `npm run check:release` provisions a Python kernel with it.");
	/* D-78: once a release key is pinned, every release is signed, or installers that check would warn or refuse. */
	const pinned = facts.pinnedSigners ?? 0;
	if (pinned > 0 && facts.publish && (facts.signKeys ?? 0) === 0) {
		reasons.push(
			"release keys are pinned in scripts/release-trust.json, so this release must be signed: pass --sign-key <your key> (docs/signing-releases.md).",
		);
	}
	if (pinned === 0 && (facts.signKeys ?? 0) > 0) {
		reasons.push(
			"--sign-key was given, but no release key is pinned in scripts/release-trust.json: nothing would check the signature. Pin the keys first.",
		);
	}
	if (facts.betaRun === undefined) {
		reasons.push(
			`no Release Relay workflow run exists for ${facts.head}, so the beta version has no run number. ` +
				"Pass --beta-run <run_number>.<run_attempt>.",
		);
	}
	return reasons;
}

/**
 * The gh invocations of "Create production GitHub release", as argument arrays.
 * `exists` is whether `gh release view v<ver>` succeeded.
 */
export function productionReleaseArgs({ repo, version, target, notesFile, files, exists }) {
	const tag = `v${version}`;
	if (exists) return ["release", "upload", tag, ...files, "--clobber", "--repo", repo];
	return [
		"release",
		"create",
		tag,
		"--title",
		tag,
		"--target",
		target,
		"--notes-file",
		notesFile,
		...files,
		"--repo",
		repo,
	];
}

/** "Advance beta release": notes text, exactly as its printf writes it. */
export function betaReleaseNotes(sha) {
	return `Automated beta build from \`${DEFAULT_BRANCH}\` (\`${sha}\`).\n`;
}

/** One printable line about a failure, with any bearer credential scrubbed. */
export function redact(text) {
	return String(text).replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 [redacted]");
}

/**
 * Never the first line of an execFileSync error, which is the child's command
 * line. Prefers a line that names an error; redacts whichever it keeps.
 */
export function failureReason(error) {
	const lines = [String(error?.stderr ?? ""), String(error?.message ?? error ?? "")]
		.join("\n")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("Command failed:"));
	const line = lines.find((l) => /error/iu.test(l)) ?? lines[0] ?? `exit ${error?.status}`;
	return redact(line);
}

/** Up to `attempts` tries, pausing between them. Throws the last failure. */
export function withRetries(attempt, { attempts = 3, pause = () => {}, onRetry = () => {} } = {}) {
	let failure;
	for (let n = 1; n <= attempts; n += 1) {
		try {
			return attempt(n);
		} catch (error) {
			failure = error;
			if (n === attempts) break;
			onRetry(n, error);
			pause(n);
		}
	}
	throw failure;
}

/**
 * THE SWITCH for releasing in two steps (D-79): the days a version must spend on
 * the beta channel before it may go to stable. 0, the default, is no rule at
 * all, and the release flow is the one it always was. RELAY_RELEASE_SOAK_DAYS
 * overrides it; the founders flip it by setting this to 7.
 */
export const RELEASE_SOAK_DAYS_DEFAULT = 0;

export function releaseSoakDays(env = process.env) {
	const raw = String(env.RELAY_RELEASE_SOAK_DAYS ?? "").trim();
	if (raw === "") return RELEASE_SOAK_DAYS_DEFAULT;
	if (!/^[0-9]+$/u.test(raw)) throw new Error(`RELAY_RELEASE_SOAK_DAYS is a whole number of days, not "${raw}"`);
	return Number(raw);
}

/** The GitHub deployment environment that records when a commit went to the beta channel. */
export const BETA_ENVIRONMENT = "beta";

/**
 * The deployment a beta publish records (POST /repos/{repo}/deployments). GitHub
 * stamps its created_at, so the soak is timed by GitHub's clock, not this
 * laptop's. `required_contexts: []` because no status check runs any more.
 */
export function betaDeploymentRequest({ head, version, beta }) {
	return {
		ref: head,
		environment: BETA_ENVIRONMENT,
		auto_merge: false,
		required_contexts: [],
		production_environment: false,
		transient_environment: false,
		description: `Relay v${beta} on the beta channel`,
		payload: { version, beta },
	};
}

/** Rows of `gh api .../deployments --jq '.[] | [.sha, .created_at, (.payload.beta // "")] | @tsv'`. */
export function parseDeployments(text) {
	return String(text)
		.split("\n")
		.filter(Boolean)
		.map((row) => {
			const [sha, createdAt, beta] = row.split("\t");
			return { sha, createdAt, beta: beta || undefined };
		})
		.filter((row) => /^[0-9a-f]{40}$/u.test(row.sha ?? "") && !Number.isNaN(Date.parse(row.createdAt ?? "")));
}

const DAY_MS = 24 * 60 * 60 * 1000;
const dayOf = (ms) =>
	new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/**
 * Whether HEAD may go to stable (D-79). `deployments` are the beta deployments
 * GitHub has for HEAD. The first one starts the clock: HEAD's commit, not just
 * its version, has to have been on beta `days` days. A skip goes ahead and is
 * written into the release notes. `publishBeta` says whether this publish still
 * has to put HEAD's beta out itself (it has none yet).
 *
 * { rule: false } when the switch is off.
 */
export function soakDecision({ days, deployments, head, version, now, skipReason }) {
	if (!days) return { rule: false, publishBeta: true };
	const first = deployments
		.filter((deployment) => deployment.sha === head)
		.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
	const since = first ? Date.parse(first.createdAt) : undefined;
	if (skipReason !== undefined) {
		return {
			rule: true,
			ok: true,
			skipped: skipReason,
			...(first ? { beta: first.beta, since } : {}),
			publishBeta: first === undefined,
		};
	}
	const skip = 'or pass --skip-soak "<reason>" to release it now and say why in its notes';
	if (since === undefined) {
		return {
			rule: true,
			ok: false,
			publishBeta: true,
			reason:
				`v${version} (${head.slice(0, 7)}) has not been on the beta channel. Publish it there first ` +
				`(node scripts/publish-release-local.mjs --beta --publish); it can go to stable ${days} days later, ${skip}.`,
		};
	}
	const ready = since + days * DAY_MS;
	if (now < ready) {
		const age = Math.floor((now - since) / DAY_MS);
		return {
			rule: true,
			ok: false,
			publishBeta: false,
			reason:
				`v${version}'s beta${first.beta ? ` (v${first.beta})` : ""} went out on ${dayOf(since)}, ` +
				`${age} day${age === 1 ? "" : "s"} ago. It can go to stable on ${dayOf(ready)} (after ${days} days), ${skip}.`,
		};
	}
	return { rule: true, ok: true, beta: first.beta, since, publishBeta: false };
}

/** The production release notes with the soak's line: why it skipped the beta, or how long it was there. */
export function soakReleaseNotes(notes, decision, days) {
	if (!decision.rule) return notes;
	if (decision.skipped !== undefined) {
		return `Released to stable without its ${days}-day beta: ${decision.skipped}\n\n${notes}`;
	}
	const as = decision.beta ? ` as v${decision.beta}` : "";
	return `${notes}\nOn the beta channel${as} from ${dayOf(decision.since)}.\n`;
}
