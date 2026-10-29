export const IMPERSONATION_NEEDLES: ReadonlyArray<{ readonly needle: string; readonly what: string }>;
export const RELEASE_PACKAGE_DIRS: Readonly<Record<string, string>>;

export function packageDirForTarball(fileName: string): string;
export function gitBlobSha(bytes: Uint8Array): string;
export function checkPackageFiles(input: {
	files: Map<string, Buffer>;
	packageDir: string;
	tree: Map<string, string>;
	bundled?: Map<string, string>;
	prefix?: string;
}): string[];
export const LEGAL_FILES: ReadonlyArray<string>;
export function checkLegalFiles(input: { files: Map<string, Buffer>; bundled?: Map<string, string> }): string[];
export function readTarball(tgz: string): Map<string, Buffer>;
export function gitTree(ref: string, cwd: string): Map<string, string>;
export function bundledPackages(ref: string, cwd: string): Map<string, string>;
export function checkTarballs(
	tarballs: string[],
	options: { ref: string; cwd: string },
): Array<{ tarball: string; packageDir: string; files: number; problems: string[] }>;
