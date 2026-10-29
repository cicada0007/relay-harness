export const RELEASE_BASE_URL: string;
export const R2_BUCKET: string;
export const CLOUDFLARE_ACCOUNT_ID: string;
export const DEFAULT_BRANCH: string;
export const REQUIRED_NODE_MAJOR: number;

export interface ObjectMetadata {
	contentType: string;
	cacheControl: string;
}

export interface PlanRelease {
	version: string;
	dir: string;
	tarballs: string[];
	advance?: boolean;
	/** The release keys signed its SHA256SUMS: SHA256SUMS.sig goes up beside it (D-78). */
	signed?: boolean;
}

export interface SoakDecision {
	rule: boolean;
	ok?: boolean;
	reason?: string;
	skipped?: string;
	beta?: string;
	since?: number;
	publishBeta: boolean;
}

export interface BetaDeployment {
	sha: string;
	createdAt: string;
	beta?: string;
}

export interface PlanEntry extends ObjectMetadata {
	stage: "immutable" | "pointer" | "channel";
	name: string;
	key: string;
	file: string;
}

export interface ReleaseFacts {
	nodeMajor: number;
	pathNodeMajor: number;
	dirty: string;
	head: string;
	originMain: string;
	packageVersion: string;
	requestedVersion?: string;
	liveStable?: string;
	tagCommit?: string;
	wranglerOk: boolean;
	ghOk: boolean;
	uvOk: boolean;
	betaRun?: { number: number; attempt: number; source: string };
	/** Dry run only: build a HEAD that is not origin/main yet. */
	allowUnmerged?: boolean;
	/** D-78: release keys pinned in scripts/release-trust.json at HEAD, and --sign-key paths given. */
	pinnedSigners?: number;
	signKeys?: number;
	publish?: boolean;
	/** D-79: the soak's verdict, whether HEAD is in origin/main's history, and --beta's own refusal. */
	soak?: SoakDecision;
	headIsAncestor?: boolean;
	betaOnly?: boolean;
	betaAlreadyLive?: boolean;
	skipSoakWithoutRule?: boolean;
}

export interface ReleaseArgs {
	publish: boolean;
	version?: string;
	betaRun?: { number: number; attempt: number; source: string };
	allowUnmerged: boolean;
	signKeys: string[];
	betaOnly: boolean;
	skipSoak?: string;
	/** D-80: one change to the switch-off list, and nothing built or released. */
	withdraw?: string;
	reason?: string;
	updateTo?: string;
	restore?: string;
	help: boolean;
}

export interface ReleaseListing {
	names: string[];
	version: string;
	contentTypes?: Map<string, string | null>;
}

export function keyPrefixFromBaseUrl(baseUrl: string): string;
export function installBaseUrl(baseUrl: string): string;
export function publicUrl(baseUrl: string, keyPrefix: string, key: string): string;
export function renderInstaller(source: string, baseUrl: string, channel: "stable" | "beta"): string;
export function extractReleaseNotes(changelog: string, version: string): string;
export function betaVersion(version: string, runNumber: number, runAttempt: number, sha: string): string;
export function isPlainSemver(version: string): boolean;
export function compareSemver(a: string, b: string): number;
export function objectMetadata(name: string): ObjectMetadata;
export function uploadPlan(input: {
	keyPrefix: string;
	production?: PlanRelease;
	beta?: PlanRelease;
	installers: { stable: string; beta: string };
}): PlanEntry[];
export function wranglerPutArgs(entry: PlanEntry, bucket?: string): string[];
export function parseSha256Sums(text: string): Map<string, string>;
export function versionless(name: string, version: string): string;
export function releaseObjectNames(sums: Map<string, string>): string[];
export const RELEASE_ADDITIONS: string[];
export const BINARY_PLATFORMS: string[];
export function isBinaryArchive(name: string): boolean;
export function compareRelease(
	label: string,
	live: ReleaseListing,
	planned: ReleaseListing,
	options?: { mayAdd?: string[] },
): string[];
export function manifestShape(manifest: Record<string, unknown>): {
	keys: string[];
	tarballKeys: string[];
	tarballPath: string;
	packages: string[];
};
export const MANIFEST_ADDITIONS: string[];
export function compareManifestShape(
	label: string,
	liveManifest: Record<string, unknown>,
	ours: Record<string, unknown>,
	options?: { mayAdd?: string[] },
): string | undefined;
export const ALLOW_UNMERGED_FLAG: string;
export function parseReleaseArgs(argv: string[]): ReleaseArgs;
export function refusalReasons(facts: ReleaseFacts): string[];
export function productionReleaseArgs(input: {
	repo: string;
	version: string;
	target: string;
	notesFile: string;
	files: string[];
	exists: boolean;
}): string[];
export function betaReleaseNotes(sha: string): string;
export function redact(text: unknown): string;
export function failureReason(error: unknown): string;
export function withRetries<T>(
	attempt: (n: number) => T,
	options?: { attempts?: number; pause?: (n: number) => void; onRetry?: (n: number, error: unknown) => void },
): T;
export const RELEASE_SOAK_DAYS_DEFAULT: number;
export function releaseSoakDays(env?: Record<string, string | undefined>): number;
export const BETA_ENVIRONMENT: string;
export function betaDeploymentRequest(input: { head: string; version: string; beta: string }): Record<string, unknown>;
export function parseDeployments(text: string): BetaDeployment[];
export function soakDecision(input: {
	days: number;
	deployments: BetaDeployment[];
	head: string;
	version: string;
	now: number;
	skipReason?: string;
}): SoakDecision;
export function soakReleaseNotes(notes: string, decision: SoakDecision, days: number): string;
