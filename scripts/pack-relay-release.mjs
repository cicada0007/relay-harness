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

const releasePackages = [
	{ packageDir: "ai", publicName: undefined, artifactName: "relay-ai" },
	{ packageDir: "tui", publicName: undefined, artifactName: "relay-tui" },
	{ packageDir: "agent", publicName: undefined, artifactName: "relay-core" },
	{ packageDir: "coding-agent", publicName: publicPackageName, artifactName: publicPackageName },
];

function parseArgs(args) {
	const parsed = {
		baseUrl: defaultBaseUrl,
		channel: "stable",
		outDir: defaultOutputDir,
		version: undefined,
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
	console.log(`Usage: node scripts/pack-relay-release.mjs --base-url url [--channel stable|beta] [--version x.y.z] [--out-dir path]

Creates private npm tarballs for R2 distribution:

  <out-dir>/artifacts/relay-<version>.tgz
  <out-dir>/artifacts/relay-ai-<version>.tgz
  <out-dir>/artifacts/relay-core-<version>.tgz
  <out-dir>/artifacts/relay-tui-<version>.tgz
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
) {
	/* The CLI bundles its internal packages; everything else keeps the URL
	   rewrite, because those artifacts are consumed by URL from older
	   installers that are already published and cannot be changed. */
	const bundles = bundledNames !== undefined && bundledNames.size > 0;
	const packageJson = {
		...sourcePackage,
		name: packageName,
		version: releaseVersion,
		dependencies: bundles
			? pinBundledDependencies(sourcePackage.dependencies, bundledNames, releaseVersion)
			: rewriteInternalDependencies(sourcePackage.dependencies, internalPackageUrls),
		optionalDependencies: bundles
			? pinBundledDependencies(sourcePackage.optionalDependencies, bundledNames, releaseVersion)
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

	for (const entry of ["dist", "docs", "examples", "skills", "postinstall.cjs", "README.md", "CHANGELOG.md"]) {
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

		const packageJson = createReleasePackageJson(
			sourcePackage,
			packageName,
			releaseVersion,
			internalPackageUrls,
			args.baseUrl,
			bundledNames,
		);

		copyPackageContents(packagePath(releasePackage.packageDir), stagingDir, packageJson);

		if (isCli) {
			bundleInternalPackages(stagingDir, stagingRoot, internalDirs, sourcePackageNames);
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
	writeFileSync(
		join(artifactsDir, "SHA256SUMS"),
		tarballs.map((tarball) => `${tarball.sha256}  ${tarball.file}`).join("\n") + "\n",
	);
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
	});

	for (const tarball of tarballs) {
		console.log(`Created ${join(artifactsDir, tarball.file)}`);
	}
}

try {
	main();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
}
