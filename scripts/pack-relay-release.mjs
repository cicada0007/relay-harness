#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	renameSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { manifestCeilings, validateCeilings } from "./lib/release-trust.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaultOutputDir = join(root, "packages", "coding-agent", "release");
const defaultBaseUrl = process.env.RELAY_DOWNLOAD_BASE_URL;
const publicPackageName = process.env.RELAY_PACKAGE_NAME || "relay-worker";
const publicCommandName = process.env.RELAY_CMD || "relay";
/**
 * Kept so that anything already typed or scripted keeps working.
 *
 * The command was `relay-worker` from 0.6.72 to 0.6.81. Shipping only the new
 * name would break every script, alias and CI step that names the old one, for
 * no benefit — a second bin pointing at the same file costs nothing.
 */
const legacyCommandNames = ["relay-worker"].filter((name) => name !== publicCommandName);
const releaseChannels = new Set(["stable", "beta"]);
/**
 * The native builds a release carries (I2, decision 8), one archive per platform install.sh installs into
 * ~/.relay/bin with no Node or npm. Windows runs Relay through WSL, which is Linux, so it has none of its own.
 */
const binaryPlatforms = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"];

/** The archive a release names for one platform's native build: relay-<version>-<platform>.tar.gz. */
function binaryArchiveName(commandName, version, platform) {
	return `${commandName}-${version}-${platform}.tar.gz`;
}

const releasePackages = [
	{ packageDir: "ai", publicName: undefined, artifactName: "relay-ai" },
	{ packageDir: "tui", publicName: undefined, artifactName: "relay-tui" },
	{ packageDir: "agent", publicName: undefined, artifactName: "relay-core" },
	{ packageDir: "supervisor", publicName: undefined, artifactName: "relay-supervisor" },
	{ packageDir: "coding-agent", publicName: publicPackageName, artifactName: publicPackageName },
];

function parseArgs(args) {
	const parsed = {
		baseUrl: defaultBaseUrl,
		channel: "stable",
		outDir: defaultOutputDir,
		version: undefined,
		binariesDir: undefined,
	};

	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		switch (arg) {
			case "--channel": {
				const value = args[i + 1];
				if (!value || !releaseChannels.has(value)) {
					throw new Error("--channel must be stable or beta");
				}
				parsed.channel = value;
				i += 1;
				break;
			}
			case "--base-url": {
				const value = args[i + 1];
				if (!value) throw new Error("--base-url requires a value");
				parsed.baseUrl = value;
				i += 1;
				break;
			}
			case "--out-dir": {
				const value = args[i + 1];
				if (!value) throw new Error("--out-dir requires a value");
				parsed.outDir = resolve(root, value);
				i += 1;
				break;
			}
			case "--version": {
				const value = args[i + 1];
				if (!value) throw new Error("--version requires a value");
				parsed.version = normalizeVersion(value);
				i += 1;
				break;
			}
			case "--binaries-dir": {
				const value = args[i + 1];
				if (!value) throw new Error("--binaries-dir requires a value");
				parsed.binariesDir = resolve(root, value);
				i += 1;
				break;
			}
			case "--help":
			case "-h":
				printHelp();
				process.exit(0);
				break;
			default:
				throw new Error(`Unknown argument: ${arg}`);
		}
	}

	if (!parsed.baseUrl) {
		throw new Error("--base-url or RELAY_DOWNLOAD_BASE_URL is required");
	}

	parsed.baseUrl = parsed.baseUrl.replace(/\/+$/, "");
	return parsed;
}

function printHelp() {
	console.log(`Usage: node scripts/pack-relay-release.mjs --base-url url [--channel stable|beta] [--version x.y.z] [--out-dir path] [--binaries-dir path]

Creates private npm tarballs for R2 distribution:

  <out-dir>/artifacts/relay-<version>.tgz
  <out-dir>/artifacts/relay-ai-<version>.tgz
  <out-dir>/artifacts/relay-core-<version>.tgz
  <out-dir>/artifacts/relay-tui-<version>.tgz
  <out-dir>/artifacts/relay-supervisor-<version>.tgz
  <out-dir>/artifacts/relay-<version>-<platform>.tar.gz (with --binaries-dir: the native builds that
      scripts/build-binaries.sh left in <path>/<platform>/, one per platform found)
  <out-dir>/artifacts/SHA256SUMS
  <out-dir>/artifacts/<channel>
  <out-dir>/artifacts/latest.json (stable) or beta.json (beta)
`);
}

function normalizeVersion(version) {
	const normalized = version.startsWith("v") ? version.slice(1) : version;
	if (!/^[0-9A-Za-z.-]+$/.test(normalized)) {
		throw new Error(`Invalid release version: ${version}`);
	}
	return normalized;
}

function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function packagePath(packageDir) {
	return join(root, "packages", packageDir);
}

function assertSafeOutputDir(outDir) {
	const relativeToReleaseRoot = relative(defaultOutputDir, outDir);
	if (relativeToReleaseRoot === "" || (!relativeToReleaseRoot.startsWith("..") && !isAbsolute(relativeToReleaseRoot))) {
		return;
	}
	throw new Error(`Refusing to remove output directory outside ${defaultOutputDir}: ${outDir}`);
}

function packageJsonPath(packageDir) {
	return join(packagePath(packageDir), "package.json");
}

function requireBuiltPackage(packageDir) {
	const dist = join(packagePath(packageDir), "dist");
	if (!existsSync(dist)) {
		throw new Error(`Missing ${dist}. Run npm run build before packing a release.`);
	}
}

function copyIfExists(source, target) {
	if (existsSync(source)) {
		cpSync(source, target, { recursive: true });
	}
}

function npmTarballName(packageName, version) {
	return `${packageName.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
}

function releaseTarballUrl(baseUrl, version, tarballFile) {
	return `${baseUrl}/releases/v${version}/${tarballFile}`;
}

/**
 * THE SHIPPED CLI CARRIES ITS OWN INTERNAL PACKAGES, it does not point at them.
 *
 * The three internal dependencies used to be rewritten to this release's own
 * HTTPS tarball URLs. npm 12 refuses that outright — error code EALLOWREMOTE,
 * "Fetching packages of type remote have been disabled" — so installing the
 * published CLI tarball failed on every machine with a current npm, which is
 * every machine on Node 24 and up. The user log named the first one it hit and
 * stopped there:
 *
 *     Refusing to fetch "@relay/agent-core@https://…/relay-core-0.6.85.tgz"
 *
 * Reproduced against npm 12.0.2 before this change, and again after it to
 * prove the fix rather than assume it.
 *
 * So the internal packages are BUNDLED: copied into the staged node_modules
 * and listed in bundledDependencies, which npm packs into the tarball and
 * installs without resolving anything. The dependency range stops being a URL
 * and becomes the exact release version, which is what a bundled dependency
 * should say — a statement about what is inside the tarball, not an address to
 * go and fetch.
 *
 * The separate relay-core / relay-ai / relay-tui tarballs are still published.
 * Installers already in the wild reference them by URL, and withdrawing them
 * would break the versions this change cannot reach.
 */
function rewriteInternalDependencies(dependencies, internalPackageUrls) {
	if (!dependencies) return undefined;
	const rewritten = {};
	for (const [name, range] of Object.entries(dependencies)) {
		rewritten[name] = internalPackageUrls.get(name) || range;
	}
	return rewritten;
}

/** A bundled dependency states the version it is bundled at, never a URL. */
function pinBundledDependencies(dependencies, internalPackageNames, releaseVersion) {
	if (!dependencies) return undefined;
	const pinned = {};
	for (const [name, range] of Object.entries(dependencies)) {
		pinned[name] = internalPackageNames.has(name) ? releaseVersion : range;
	}
	return pinned;
}

/**
 * THE DEPENDENCIES OF A BUNDLED PACKAGE ARE NOBODY'S JOB UNLESS WE MAKE THEM OURS.
 *
 * 0.6.86 shipped an install that npm reported as successful and that crashed on
 * its first command. Bundling the internal packages (7a1fbd9, to get past npm
 * 12 refusing HTTPS-URL deps) created two holes at once, and neither one makes
 * npm exit non-zero:
 *
 *   1. npm treats a bundled package's whole subtree as arriving inside the
 *      tarball, so it installs NONE of that package's dependencies. @relay/ai
 *      needs openai, the Anthropic/Bedrock/Google/Mistral SDKs and proxy-agent;
 *      none of them were installed, and the tarball does not carry them either.
 *   2. Worse and stranger: any name declared BOTH by the CLI and by a bundled
 *      package gets a directory created under relay-worker/node_modules and
 *      nothing extracted into it. An EMPTY directory. Node then resolves the
 *      package, reads "main": "index.js", and fails with ERR_MODULE_NOT_FOUND
 *      naming a file rather than a package. That hit undici, chalk, marked and
 *      typebox — undici first, because the CLI imports it unconditionally.
 *
 * Only a FRESH install breaks. Where a previous version already populated those
 * directories npm leaves the contents alone, which is why every upgrade looked
 * healthy and the first pristine container did not.
 *
 * The fix is to stop the CLI and its bundled packages from ever naming the same
 * dependency: hoist every bundled package's dependencies into the CLI, which is
 * where they have to be installed anyway for a bare `import "openai"` inside
 * node_modules/@relay/ai to resolve, and then empty the bundled packages' own
 * dependency maps so npm has nothing to mistake for bundle content.
 */
function collectBundledDependencies(sourcePackages, internalDirs, internalNames, cliDependencies) {
	const dependencies = {};
	const optionalDependencies = {};
	const origin = new Map();

	for (const packageDir of internalDirs) {
		const source = sourcePackages.get(packageDir);
		for (const [field, target] of [
			["dependencies", dependencies],
			["optionalDependencies", optionalDependencies],
		]) {
			for (const [name, range] of Object.entries(source?.[field] ?? {})) {
				/* A bundled package depending on another bundled package needs
				   nothing installed — the sibling is already in the tarball. */
				if (internalNames.has(name)) continue;
				/* The CLI's own range wins when it has one. Both come from the
				   same workspace and the same lockfile, so this is a tie-break,
				   not a policy — and it keeps the published manifest's ranges
				   identical to the ones the CLI was tested against. */
				if (cliDependencies?.[name] !== undefined) continue;
				const previous = target[name];
				if (previous !== undefined && previous !== range) {
					throw new Error(
						`bundled packages disagree on ${name}: ${origin.get(name)} wants ${previous}, ` +
							`${packageDir} wants ${range}. Reconcile them in the workspace, or declare ` +
							`${name} on the CLI so its range decides.`,
					);
				}
				target[name] = range;
				origin.set(name, packageDir);
			}
		}
	}

	return { dependencies, optionalDependencies };
}

/**
 * Strip the dependency maps from the bundled copies.
 *
 * They were hoisted onto the CLI, so the information is not lost — and leaving
 * them here is what made npm create empty directories for every shared name.
 */
function stripBundledPackageDependencies(stagingDir, internalNames) {
	for (const name of internalNames) {
		const manifest = join(stagingDir, "node_modules", ...name.split("/"), "package.json");
		const packageJson = readJson(manifest);
		delete packageJson.dependencies;
		delete packageJson.optionalDependencies;
		writeJson(manifest, packageJson);
	}
}

/**
 * The guard for the bug above, run on every pack.
 *
 * A comment cannot fail a build. This can: if a bundled package declares a
 * dependency again — because someone removed the strip, or added a package that
 * is bundled without going through it — the release stops here instead of
 * shipping an install that npm calls successful and that dies on first run.
 */
function assertBundleDeclaresNoDependencies(stagingDir, internalNames) {
	for (const name of internalNames) {
		const manifest = join(stagingDir, "node_modules", ...name.split("/"), "package.json");
		const packageJson = readJson(manifest);
		for (const field of ["dependencies", "optionalDependencies"]) {
			const declared = Object.keys(packageJson[field] ?? {});
			if (declared.length > 0) {
				throw new Error(
					`bundled ${name} still declares ${field}: ${declared.join(", ")}. ` +
						`npm would create an empty directory for every name the CLI also declares.`,
				);
			}
		}
	}

	/* A bundled name legitimately appears in `dependencies` too — that is how
	   npm knows which declared dependency the tarball satisfies — so there is
	   nothing to assert there. What must not happen is the reverse: a bundled
	   package naming something the CLI also names, which is the case above. */
}

/**
 * Copy each staged internal package into the CLI's node_modules.
 *
 * The STAGED copy, not the source tree: it already carries the release name,
 * version and trimmed file list, so what lands inside the tarball is exactly
 * the package that would otherwise have been fetched from the URL.
 */
function bundleInternalPackages(stagingDir, stagingRoot, internalDirs, sourcePackageNames) {
	for (const packageDir of internalDirs) {
		const name = sourcePackageNames.get(packageDir);
		const target = join(stagingDir, "node_modules", ...name.split("/"));
		mkdirSync(dirname(target), { recursive: true });
		cpSync(join(stagingRoot, packageDir), target, { recursive: true });
	}
}

function releaseScripts(sourceScripts) {
	if (!sourceScripts?.postinstall) return undefined;
	return {
		postinstall: sourceScripts.postinstall,
	};
}

function createReleasePackageJson(
	sourcePackage,
	packageName,
	releaseVersion,
	internalPackageUrls,
	baseUrl,
	bundledNames,
	hoistedDependencies,
) {
	/* The CLI bundles its internal packages; everything else keeps the URL
	   rewrite, because those artifacts are consumed by URL from older
	   installers that are already published and cannot be changed. */
	const bundles = bundledNames !== undefined && bundledNames.size > 0;
	/* The bundled packages' dependencies are merged in here rather than left on
	   the packages themselves. They have to be installed at this level anyway —
	   a bare `import "openai"` from node_modules/@relay/ai resolves by walking
	   up to relay-worker/node_modules — and naming them in both places is the
	   empty-directory bug this release exists to fix. */
	const packageJson = {
		...sourcePackage,
		name: packageName,
		version: releaseVersion,
		dependencies: bundles
			? {
					...hoistedDependencies?.dependencies,
					...pinBundledDependencies(sourcePackage.dependencies, bundledNames, releaseVersion),
				}
			: rewriteInternalDependencies(sourcePackage.dependencies, internalPackageUrls),
		optionalDependencies: bundles
			? {
					...hoistedDependencies?.optionalDependencies,
					...pinBundledDependencies(sourcePackage.optionalDependencies, bundledNames, releaseVersion),
				}
			: rewriteInternalDependencies(sourcePackage.optionalDependencies, internalPackageUrls),
		scripts: releaseScripts(sourcePackage.scripts),
	};

	if (bundles) {
		packageJson.bundledDependencies = [...bundledNames].sort();
	}

	delete packageJson.devDependencies;
	delete packageJson.overrides;
	delete packageJson.private;

	if (packageName === publicPackageName) {
		/* THE SHIPPED COMMAND NAME IS DECIDED HERE, not in package.json — this
		   block overwrites whatever the workspace declared. That is why renaming
		   the command in package.json alone produced a release that still called
		   itself the old name: the tag was right and the artifact was not. */
		packageJson.bin = {
			[publicCommandName]: "dist/bundle/cli.js",
			...Object.fromEntries(
				legacyCommandNames.map((name) => [name, "dist/bundle/cli.js"]),
			),
		};
		packageJson.piConfig = {
			...(packageJson.piConfig || {}),
			name: publicCommandName,
			configDir: ".relay/agent",
			// Stamp the channel this artifact was published to so the installed CLI can
			// find its own updates without a base URL hardcoded in source. It is the
			// same value the dependency tarball URLs are built from, so an artifact can
			// never advertise a channel it was not packed against.
			downloadBaseUrl: baseUrl,
		};
	}

	return packageJson;
}

function copyPackageContents(sourceDir, targetDir, packageJson) {
	mkdirSync(targetDir, { recursive: true });
	writeJson(join(targetDir, "package.json"), packageJson);

	// LICENSE is Relay's own terms; THIRD_PARTY_NOTICES carries the notices the MIT licence of included code requires
	// every copy to keep (D-76).
	for (const entry of [
		"dist",
		"docs",
		"examples",
		"skills",
		"postinstall.cjs",
		"README.md",
		"CHANGELOG.md",
		"LICENSE",
		"THIRD_PARTY_NOTICES",
	]) {
		copyIfExists(join(sourceDir, entry), join(targetDir, entry));
	}
}

function run(command, args, cwd) {
	const result = spawnSync(command, args, {
		cwd,
		stdio: "pipe",
		encoding: "utf8",
	});

	if (result.status !== 0) {
		if (result.stdout) process.stdout.write(result.stdout);
		if (result.stderr) process.stderr.write(result.stderr);
		throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
	}

	if (result.stderr) process.stderr.write(result.stderr);
	return result.stdout.trim();
}

function sha256File(path) {
	const hash = createHash("sha256");
	hash.update(readFileSync(path));
	return hash.digest("hex");
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const sourcePackages = new Map(
		releasePackages.map((releasePackage) => [
			releasePackage.packageDir,
			readJson(packageJsonPath(releasePackage.packageDir)),
		]),
	);
	const cliPackage = sourcePackages.get("coding-agent");
	const releaseVersion = args.version || normalizeVersion(process.env.RELAY_VERSION || cliPackage.version);

	for (const releasePackage of releasePackages) {
		requireBuiltPackage(releasePackage.packageDir);
	}

	// Dependency keys stay on the source package names so existing compiled imports
	// keep resolving, while release package names and artifact filenames are branded.
	const sourcePackageNames = new Map();
	const packageNames = new Map();
	const artifactFiles = new Map();
	for (const releasePackage of releasePackages) {
		const sourcePackage = sourcePackages.get(releasePackage.packageDir);
		const packageName = releasePackage.publicName || releasePackage.artifactName || sourcePackage.name;
		sourcePackageNames.set(releasePackage.packageDir, sourcePackage.name);
		packageNames.set(releasePackage.packageDir, packageName);
		artifactFiles.set(
			releasePackage.packageDir,
			npmTarballName(releasePackage.artifactName || packageName, releaseVersion),
		);
	}

	const internalPackageUrls = new Map();
	for (const releasePackage of releasePackages) {
		if (releasePackage.packageDir === "coding-agent") continue;
		const sourcePackageName = sourcePackageNames.get(releasePackage.packageDir);
		const artifactFile = artifactFiles.get(releasePackage.packageDir);
		internalPackageUrls.set(sourcePackageName, releaseTarballUrl(args.baseUrl, releaseVersion, artifactFile));
	}

	const stagingRoot = join(args.outDir, "packages");
	const artifactsDir = join(args.outDir, "artifacts");
	assertSafeOutputDir(args.outDir);
	rmSync(args.outDir, { force: true, recursive: true });
	mkdirSync(stagingRoot, { recursive: true });
	mkdirSync(artifactsDir, { recursive: true });

	const tarballs = [];
	for (const releasePackage of releasePackages) {
		const sourcePackage = sourcePackages.get(releasePackage.packageDir);
		const packageName = packageNames.get(releasePackage.packageDir);
		const stagingDir = join(stagingRoot, releasePackage.packageDir);
		/* Internal packages are staged before the CLI (they precede it in
		   releasePackages), so by the time this runs their staged directories
		   exist and can be copied in whole. */
		const isCli = releasePackage.packageDir === "coding-agent";
		const internalDirs = releasePackages
			.filter((entry) => entry.packageDir !== "coding-agent")
			.map((entry) => entry.packageDir);
		const bundledNames = isCli
			? new Set(internalDirs.map((packageDir) => sourcePackageNames.get(packageDir)))
			: undefined;
		const hoistedDependencies = isCli
			? collectBundledDependencies(
					sourcePackages,
					internalDirs,
					bundledNames,
					sourcePackage.dependencies,
				)
			: undefined;

		const packageJson = createReleasePackageJson(
			sourcePackage,
			packageName,
			releaseVersion,
			internalPackageUrls,
			args.baseUrl,
			bundledNames,
			hoistedDependencies,
		);

		copyPackageContents(packagePath(releasePackage.packageDir), stagingDir, packageJson);

		if (isCli) {
			bundleInternalPackages(stagingDir, stagingRoot, internalDirs, sourcePackageNames);
			stripBundledPackageDependencies(stagingDir, bundledNames);
			assertBundleDeclaresNoDependencies(stagingDir, bundledNames);
		}

		const tarballName = run("npm", ["pack", stagingDir, "--pack-destination", artifactsDir, "--silent"], root)
			.split("\n")
			.at(-1);
		if (!tarballName) {
			throw new Error(`npm pack did not report a tarball name for ${packageName}`);
		}

		const tarballPath = join(artifactsDir, basename(tarballName));
		if (!existsSync(tarballPath) || !statSync(tarballPath).isFile()) {
			throw new Error(`npm pack did not create ${tarballPath}`);
		}

		const artifactFile = artifactFiles.get(releasePackage.packageDir);
		const artifactPath = join(artifactsDir, artifactFile);
		if (tarballPath !== artifactPath) {
			rmSync(artifactPath, { force: true });
			renameSync(tarballPath, artifactPath);
		}

		tarballs.push({
			name: packageName,
			file: artifactFile,
			sha256: sha256File(artifactPath),
		});
	}

	tarballs.sort((left, right) => left.file.localeCompare(right.file));
	const binaries = args.binariesDir
		? packBinaries(args.binariesDir, join(stagingRoot, "coding-agent", "package.json"), releaseVersion, artifactsDir)
		: [];
	/* Relay's highest limits (D-80). The CLI compiles in the same file, so the
	   manifest only says what the signed tarball already enforces. */
	const ceilings = manifestCeilings(validateCeilings(readJson(join(root, "scripts", "release-ceilings.json"))));
	writeFileSync(join(artifactsDir, args.channel), `v${releaseVersion}\n`);
	const manifestName = args.channel === "stable" ? "latest.json" : "beta.json";
	writeJson(join(artifactsDir, manifestName), {
		version: `v${releaseVersion}`,
		package: publicPackageName,
		tarball: `releases/v${releaseVersion}/${artifactFiles.get("coding-agent")}`,
		tarballs: tarballs.map((tarball) => ({
			package: tarball.name,
			file: tarball.file,
			sha256: tarball.sha256,
		})),
		ceilings,
		...(binaries.length > 0
			? {
					binaries: binaries.map((binary) => ({
						platform: binary.platform,
						file: binary.file,
						sha256: binary.sha256,
						bytes: binary.bytes,
					})),
				}
			: {}),
	});
	/* SHA256SUMS lists the channel manifest too, after the tarballs, so the
	   release's signatures (SHA256SUMS.sig, D-78) cover it: `relay update`
	   checks the latest.json or beta.json it read against this line. */
	writeFileSync(
		join(artifactsDir, "SHA256SUMS"),
		[
			...tarballs.map((tarball) => `${tarball.sha256}  ${tarball.file}`),
			...binaries.map((binary) => `${binary.sha256}  ${binary.file}`),
			`${sha256File(join(artifactsDir, manifestName))}  ${manifestName}`,
		].join("\n") + "\n",
	);

	for (const tarball of tarballs) {
		console.log(`Created ${join(artifactsDir, tarball.file)}`);
	}
	for (const binary of binaries) {
		console.log(`Created ${join(artifactsDir, binary.file)}`);
	}
}

/**
 * The release's native builds (I2): each platform folder scripts/build-binaries.sh extracted into `binariesDir`,
 * archived as one `relay/` folder with the release's own package.json in place of the workspace's, since the binary
 * reads its version and release channel from the package.json beside it. A platform with no folder is left out, and
 * install.sh installs that platform with npm. Returns what it wrote, sorted by file.
 */
function packBinaries(binariesDir, releasePackageJsonPath, version, artifactsDir) {
	const commandName = publicCommandName;
	const binaries = [];
	for (const platform of binaryPlatforms) {
		const source = join(binariesDir, platform);
		if (!existsSync(join(source, commandName))) continue;
		const stage = join(artifactsDir, "..", "binaries", platform);
		rmSync(stage, { force: true, recursive: true });
		mkdirSync(stage, { recursive: true });
		cpSync(source, join(stage, commandName), { recursive: true });
		cpSync(releasePackageJsonPath, join(stage, commandName, "package.json"));
		const file = binaryArchiveName(commandName, version, platform);
		/* COPYFILE_DISABLE keeps macOS's tar from adding ._ files for extended attributes. */
		const packed = spawnSync("tar", ["-czf", join(artifactsDir, file), "-C", stage, commandName], {
			cwd: root,
			stdio: "pipe",
			encoding: "utf8",
			env: { ...process.env, COPYFILE_DISABLE: "1" },
		});
		if (packed.status !== 0) throw new Error(`tar could not archive ${platform}'s native build: ${packed.stderr}`);
		rmSync(stage, { force: true, recursive: true });
		const archive = join(artifactsDir, file);
		binaries.push({ platform, file, sha256: sha256File(archive), bytes: statSync(archive).size });
	}
	if (binariesDir && binaries.length === 0) {
		throw new Error(`--binaries-dir ${binariesDir} has no native build in it (expected <platform>/${commandName})`);
	}
	return binaries.sort((left, right) => left.file.localeCompare(right.file));
}

try {
	main();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
}
