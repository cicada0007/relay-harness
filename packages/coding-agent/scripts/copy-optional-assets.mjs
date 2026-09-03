#!/usr/bin/env node
/**
 * Copies every file with the given extension from one directory to another, and
 * exits quietly when there are none.
 *
 * Why: the build copied src/modes/interactive/assets/*.png with a shell glob.
 * Removing the last PNG in that directory left three build steps globbing a path
 * that no longer exists, so `npm run build` failed on a package whose source was
 * fine. A bundled asset is optional in both directions: absent today, and copied
 * again the moment one is added back, without another edit to the build.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

const [sourceDir, destinationDir, extension = ".png"] = process.argv.slice(2);
if (!sourceDir || !destinationDir) {
	console.error("Usage: copy-optional-assets.mjs <source-dir> <destination-dir> [extension]");
	process.exit(2);
}

const files = existsSync(sourceDir) ? readdirSync(sourceDir).filter((name) => name.endsWith(extension)) : [];
if (files.length === 0) process.exit(0);

mkdirSync(destinationDir, { recursive: true });
for (const name of files) {
	copyFileSync(join(sourceDir, name), join(destinationDir, name));
}
