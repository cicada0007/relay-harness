/**
 * Credential storage for API keys and OAuth tokens.
 * Handles loading, saving, and refreshing credentials from auth.json.
 *
 * Uses file locking to prevent race conditions when multiple pi instances
 * try to refresh tokens simultaneously.
 */

import { createHash, randomBytes } from "node:crypto";
import {
	findEnvKeys,
	getEnvApiKey,
	getLogger,
	type OAuthCredentials,
	type OAuthLoginCallbacks,
	type OAuthProviderId,
} from "@relay/ai";
import { getOAuthApiKey, getOAuthProvider, getOAuthProviders } from "@relay/ai/oauth";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { basename, dirname, join } from "path";
import lockfile from "proper-lockfile";
import { getAgentDir } from "../config.js";
import { writeFileAtomicSync } from "../utils/atomic-write.js";
import { resolveConfigValue, resolveConfigValueUncached } from "./resolve-config-value.js";

export type ApiKeyCredential = {
	type: "api_key";
	key: string;
};

export type OAuthCredential = {
	type: "oauth";
} & OAuthCredentials;

/**
 * A sign-in another program owns, recorded so Relay knows to use it: no secret is stored. Today only the Claude plan
 * route (`claude-plan`), whose login is the person's own Claude Code login (core/claude-plan/auth.ts).
 */
export type ExternalCredential = {
	type: "external";
	source: "claude-code";
};

export type AuthCredential = ApiKeyCredential | OAuthCredential | ExternalCredential;

/**
 * What getApiKey returns for an external credential, as getEnvApiKey does for ambient Vertex and Bedrock credentials:
 * a non-empty value that says "configured" to every caller and is never sent anywhere as a key.
 */
export const EXTERNAL_CREDENTIAL_API_KEY = "<authenticated>";

export type AuthStorageData = Record<string, AuthCredential>;

export type AuthStatus = {
	configured: boolean;
	source?: "stored" | "runtime" | "environment" | "fallback" | "models_json_key" | "models_json_command" | "stale";
	label?: string;
};

type LockResult<T> = {
	result: T;
	next?: string;
};

type ActiveAuthStatusSource = Exclude<NonNullable<AuthStatus["source"]>, "stale">;

export type AuthSourceToken = {
	provider: string;
	source: ActiveAuthStatusSource;
	identityFingerprint: string;
	valueFingerprint: string;
};

type AuthSourceCandidate = {
	source: ActiveAuthStatusSource;
	configured: boolean;
	label?: string;
	identityFingerprint: string;
	valueFingerprint?: string;
	resolveValueFingerprint?: () => string | undefined;
};

type AuthApiKeyResult = {
	apiKey?: string;
	sourceToken?: AuthSourceToken;
};

export interface AuthStorageBackend {
	withLock<T>(fn: (current: string | undefined) => LockResult<T>): T;
	withLockAsync<T>(fn: (current: string | undefined) => Promise<LockResult<T>>): Promise<T>;
	/**
	 * Reads the stored content without the lock, for a backend whose writes are atomic. Without it, reading takes
	 * the lock, and fails while another process holds it.
	 */
	read?(): string | undefined;
	/**
	 * Keeps an unreadable credential file's bytes beside it and records a notice for the next interactive start.
	 * Called under the lock. Returns the copy's path. Backends without a file throw instead of resetting.
	 */
	quarantineCorrupt?(content: string, reason: string): string;
	/** The pending notice about a credential file that was set aside, claimed once across processes. */
	takeCorruptionNotice?(): AuthCorruptionNotice | undefined;
}

export interface AuthCorruptionNotice {
	authPath: string;
	backupPath: string;
	reason: string;
}

/**
 * Whether a change to auth.json reached the disk. A change that did not still applies in memory, so this session
 * keeps working; every caller says so (formatAuthSaveFailure, formatAuthRemoveFailure) rather than staying silent.
 */
export type AuthSaveResult = { saved: true } | { saved: false; error: Error };

const log = getLogger("coding-agent.auth-storage");

/** What /login says when a sign-in worked but could not be written to disk. */
export function formatAuthSaveFailure(error: Error): string {
	return `Relay couldn't save your sign-in: ${error.message}. You're signed in for this session only.`;
}

/** What /logout says when a sign-in was dropped in memory but could not be removed from disk. */
export function formatAuthRemoveFailure(error: Error): string {
	return `Relay couldn't remove the saved sign-in: ${error.message}. It's signed out for this session only, and comes back the next time Relay starts.`;
}

/** What an interactive start says, once, after a damaged auth.json was set aside. */
export function formatAuthCorruptionNotice(notice: AuthCorruptionNotice): string {
	return `Relay couldn't read its sign-in file ${notice.authPath} (${notice.reason}). It kept a copy as ${basename(notice.backupPath)} and started the file again, so sign in again with /connect.`;
}

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code?: unknown }).code)
		: undefined;
}

/** How long a write waits for a lock another process holds, e.g. across an OAuth token refresh. */
const SYNC_LOCK_WAIT_MS = 5_000;

/** Sleeps the thread without spinning the CPU, for the synchronous lock's retries. */
function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class FileAuthStorageBackend implements AuthStorageBackend {
	constructor(private authPath: string = join(getAgentDir(), "auth.json")) {}

	private ensureParentDir(): void {
		const dir = dirname(this.authPath);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		}
	}

	private ensureFileExists(): void {
		if (existsSync(this.authPath)) return;
		// Exclusive create: another process may write its sign-in between the check and here, and must not lose it.
		let fd: number | undefined;
		try {
			fd = openSync(this.authPath, "wx", 0o600);
			writeFileSync(fd, "{}", "utf-8");
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	}

	private get corruptionNoticePath(): string {
		return `${this.authPath}.notice.json`;
	}

	quarantineCorrupt(content: string, reason: string): string {
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const backupPath = `${this.authPath}.corrupt-${stamp}`;
		writeFileAtomicSync(backupPath, content);
		const notice: AuthCorruptionNotice = { authPath: this.authPath, backupPath, reason };
		try {
			writeFileAtomicSync(this.corruptionNoticePath, JSON.stringify(notice));
		} catch {
			// The copy is safe; without the notice the next start just does not mention it.
		}
		return backupPath;
	}

	takeCorruptionNotice(): AuthCorruptionNotice | undefined {
		// Renaming claims the notice, so two starts at the same moment do not both show it.
		const claimed = `${this.corruptionNoticePath}.${process.pid}.${randomBytes(4).toString("hex")}`;
		try {
			renameSync(this.corruptionNoticePath, claimed);
		} catch {
			return undefined;
		}
		try {
			const parsed = JSON.parse(readFileSync(claimed, "utf-8")) as Partial<AuthCorruptionNotice>;
			if (typeof parsed.backupPath !== "string" || typeof parsed.reason !== "string") return undefined;
			return { authPath: this.authPath, backupPath: parsed.backupPath, reason: parsed.reason };
		} catch {
			return undefined;
		} finally {
			rmSync(claimed, { force: true });
		}
	}

	/*
	 * WAITS SECONDS, NOT MILLISECONDS. An OAuth refresh holds the lock across a network request, and the
	 * 200 ms this used to wait made a /login saved during one fail, with the error recorded where nothing
	 * read it: the sign-in was gone at the next start.
	 */
	private acquireLockSyncWithRetry(path: string): () => void {
		const deadline = Date.now() + SYNC_LOCK_WAIT_MS;
		let delayMs = 20;
		for (;;) {
			try {
				return lockfile.lockSync(path, { realpath: false });
			} catch (error) {
				if (errorCode(error) !== "ELOCKED" || Date.now() >= deadline) {
					throw error;
				}
				sleepSync(Math.min(delayMs, Math.max(1, deadline - Date.now())));
				delayMs = Math.min(delayMs * 2, 250);
			}
		}
	}

	/** Writes go through writeFileAtomicSync (utils/atomic-write.ts), so this read never sees half a file. */
	read(): string | undefined {
		return existsSync(this.authPath) ? readFileSync(this.authPath, "utf-8") : undefined;
	}

	withLock<T>(fn: (current: string | undefined) => LockResult<T>): T {
		this.ensureParentDir();
		this.ensureFileExists();

		let release: (() => void) | undefined;
		try {
			release = this.acquireLockSyncWithRetry(this.authPath);
			const current = existsSync(this.authPath) ? readFileSync(this.authPath, "utf-8") : undefined;
			const { result, next } = fn(current);
			if (next !== undefined) {
				writeFileAtomicSync(this.authPath, next);
			}
			return result;
		} finally {
			if (release) {
				release();
			}
		}
	}

	async withLockAsync<T>(fn: (current: string | undefined) => Promise<LockResult<T>>): Promise<T> {
		this.ensureParentDir();
		this.ensureFileExists();

		let release: (() => Promise<void>) | undefined;
		let lockCompromised = false;
		let lockCompromisedError: Error | undefined;
		const throwIfCompromised = () => {
			if (lockCompromised) {
				throw lockCompromisedError ?? new Error("Auth storage lock was compromised");
			}
		};

		try {
			release = await lockfile.lock(this.authPath, {
				retries: {
					retries: 10,
					factor: 2,
					minTimeout: 100,
					maxTimeout: 10000,
					randomize: true,
				},
				stale: 30000,
				onCompromised: (err) => {
					lockCompromised = true;
					lockCompromisedError = err;
				},
			});

			throwIfCompromised();
			const current = existsSync(this.authPath) ? readFileSync(this.authPath, "utf-8") : undefined;
			const { result, next } = await fn(current);
			throwIfCompromised();
			if (next !== undefined) {
				writeFileAtomicSync(this.authPath, next);
			}
			throwIfCompromised();
			return result;
		} finally {
			if (release) {
				try {
					await release();
				} catch {
					// Ignore unlock errors when lock is compromised.
				}
			}
		}
	}
}

export class InMemoryAuthStorageBackend implements AuthStorageBackend {
	private value: string | undefined;

	withLock<T>(fn: (current: string | undefined) => LockResult<T>): T {
		const { result, next } = fn(this.value);
		if (next !== undefined) {
			this.value = next;
		}
		return result;
	}

	async withLockAsync<T>(fn: (current: string | undefined) => Promise<LockResult<T>>): Promise<T> {
		const { result, next } = await fn(this.value);
		if (next !== undefined) {
			this.value = next;
		}
		return result;
	}
}

/**
 * Credential storage backed by a JSON file.
 */
export class AuthStorage {
	private data: AuthStorageData = {};
	private runtimeOverrides: Map<string, string> = new Map();
	private staleAuthSources: Map<string, AuthSourceToken[]> = new Map();
	private fallbackResolver?: (provider: string) => string | undefined;
	private errors: Error[] = [];
	/**
	 * Changes this process made that did not reach the disk (undefined: a removal). Laid over every later read, so a
	 * sign-in or sign-out reported as "for this session only" stays that way when the registry reloads auth.json;
	 * dropped once a later change to that provider is saved.
	 */
	private unsaved = new Map<string, AuthCredential | undefined>();

	private constructor(private storage: AuthStorageBackend) {
		this.reload();
	}

	static create(authPath?: string): AuthStorage {
		return new AuthStorage(new FileAuthStorageBackend(authPath ?? join(getAgentDir(), "auth.json")));
	}

	static fromStorage(storage: AuthStorageBackend): AuthStorage {
		return new AuthStorage(storage);
	}

	static inMemory(data: AuthStorageData = {}): AuthStorage {
		const storage = new InMemoryAuthStorageBackend();
		storage.withLock(() => ({ result: undefined, next: JSON.stringify(data, null, 2) }));
		return AuthStorage.fromStorage(storage);
	}

	/**
	 * Set a runtime API key override (not persisted to disk).
	 * Used for CLI --api-key flag.
	 */
	setRuntimeApiKey(provider: string, apiKey: string): void {
		this.clearStaleAuthSource(provider, "runtime");
		this.runtimeOverrides.set(provider, apiKey);
	}

	/**
	 * Remove a runtime API key override.
	 */
	removeRuntimeApiKey(provider: string): void {
		this.clearStaleAuthSource(provider, "runtime");
		this.runtimeOverrides.delete(provider);
	}

	/**
	 * Set a fallback resolver for API keys not found in auth.json or env vars.
	 * Used for custom provider keys from models.json.
	 */
	setFallbackResolver(resolver: (provider: string) => string | undefined): void {
		this.fallbackResolver = resolver;
	}

	private recordError(error: unknown): void {
		const normalizedError = error instanceof Error ? error : new Error(String(error));
		this.errors.push(normalizedError);
	}

	private fingerprintAuthSource(source: ActiveAuthStatusSource, material: string): string {
		const digest = createHash("sha256").update(source).update("\0").update(material).digest("hex");
		return `${source}:${digest}`;
	}

	private createAuthSourceCandidate(options: {
		source: ActiveAuthStatusSource;
		configured: boolean;
		identityMaterial: string;
		valueMaterial?: string;
		label?: string;
		resolveValueMaterial?: () => string | undefined;
	}): AuthSourceCandidate {
		return {
			configured: options.configured,
			source: options.source,
			...(options.label ? { label: options.label } : {}),
			identityFingerprint: this.fingerprintAuthSource(options.source, `identity:${options.identityMaterial}`),
			...(options.valueMaterial !== undefined
				? {
						valueFingerprint: this.fingerprintAuthSource(
							options.source,
							`value:${options.identityMaterial}\0${options.valueMaterial}`,
						),
					}
				: {}),
			...(options.resolveValueMaterial
				? {
						resolveValueFingerprint: () => {
							const valueMaterial = options.resolveValueMaterial?.();
							return valueMaterial === undefined
								? undefined
								: this.fingerprintAuthSource(
										options.source,
										`value:${options.identityMaterial}\0${valueMaterial}`,
									);
						},
					}
				: {}),
		};
	}

	private getStoredCredentialValueMaterial(providerId: string, credential: AuthCredential): string | undefined {
		if (credential.type === "api_key") {
			if (credential.key.startsWith("!")) {
				const resolvedKey = resolveConfigValueUncached(credential.key);
				return resolvedKey === undefined ? undefined : `api_key:command:${credential.key}\0${resolvedKey}`;
			}
			return `api_key:${credential.key}\0${resolveConfigValue(credential.key) ?? ""}`;
		}
		if (credential.type === "external") {
			return `external:${credential.source}`;
		}
		const provider = getOAuthProvider(providerId);
		const apiKey = provider?.getApiKey(credential) ?? credential.access;
		return `oauth:${apiKey}\0${credential.refresh}\0${credential.expires}`;
	}

	private getRuntimeAuthCandidate(provider: string): AuthSourceCandidate | undefined {
		const apiKey = this.runtimeOverrides.get(provider);
		if (!apiKey) {
			return undefined;
		}
		return {
			label: "--api-key",
			...this.createAuthSourceCandidate({
				configured: false,
				source: "runtime",
				identityMaterial: provider,
				valueMaterial: apiKey,
			}),
		};
	}

	private getStoredAuthCandidate(
		provider: string,
		options?: { resolveCommandValue?: boolean; resolvedCommandValue?: string },
	): AuthSourceCandidate | undefined {
		const credential = this.data[provider];
		if (!credential) {
			return undefined;
		}
		const isCommandApiKey = credential.type === "api_key" && credential.key.startsWith("!");
		const identityMaterial = isCommandApiKey ? `api_key:command:${credential.key}` : `${provider}:${credential.type}`;
		const commandValueMaterial =
			isCommandApiKey && options?.resolvedCommandValue !== undefined
				? `api_key:command:${credential.key}\0${options.resolvedCommandValue}`
				: undefined;
		return this.createAuthSourceCandidate({
			configured: true,
			source: "stored",
			identityMaterial,
			valueMaterial:
				commandValueMaterial ??
				(isCommandApiKey && !options?.resolveCommandValue
					? undefined
					: this.getStoredCredentialValueMaterial(provider, credential)),
			resolveValueMaterial: isCommandApiKey
				? () => this.getStoredCredentialValueMaterial(provider, credential)
				: undefined,
		});
	}

	private getEnvironmentAuthCandidate(provider: string): AuthSourceCandidate | undefined {
		const envKeys = findEnvKeys(provider);
		const envKey = envKeys?.[0];
		const apiKey = getEnvApiKey(provider);
		if (!apiKey) {
			return undefined;
		}
		const label = envKey ?? "ambient credentials";
		const identityMaterial = envKey ?? this.getAmbientEnvironmentIdentityMaterial(provider);
		return this.createAuthSourceCandidate({
			configured: false,
			source: "environment",
			label,
			identityMaterial,
			valueMaterial: `${identityMaterial}\0${apiKey}`,
		});
	}

	private getAmbientEnvironmentIdentityMaterial(provider: string): string {
		if (provider === "amazon-bedrock") {
			if (process.env.AWS_PROFILE) return `amazon-bedrock:profile:${process.env.AWS_PROFILE}`;
			if (process.env.AWS_ACCESS_KEY_ID) {
				return `amazon-bedrock:access-key:${process.env.AWS_ACCESS_KEY_ID}:${process.env.AWS_SECRET_ACCESS_KEY ?? ""}:${process.env.AWS_SESSION_TOKEN ?? ""}`;
			}
			if (process.env.AWS_BEARER_TOKEN_BEDROCK) {
				return `amazon-bedrock:bearer:${process.env.AWS_BEARER_TOKEN_BEDROCK}`;
			}
			if (process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI) {
				return `amazon-bedrock:ecs-relative:${process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}`;
			}
			if (process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI) {
				return `amazon-bedrock:ecs-full:${process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI}`;
			}
			if (process.env.AWS_WEB_IDENTITY_TOKEN_FILE) {
				return `amazon-bedrock:web-identity:${process.env.AWS_WEB_IDENTITY_TOKEN_FILE}`;
			}
		}
		if (provider === "google-vertex") {
			const project = process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT ?? "";
			const location = process.env.GOOGLE_CLOUD_LOCATION ?? "";
			const credentialsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS ?? "application-default";
			return `google-vertex:${project}:${location}:${credentialsPath}`;
		}
		return provider;
	}

	private getFallbackAuthCandidate(provider: string): AuthSourceCandidate | undefined {
		const apiKey = this.fallbackResolver?.(provider);
		if (!apiKey) {
			return undefined;
		}
		return this.createAuthSourceCandidate({
			configured: false,
			source: "fallback",
			label: "custom provider config",
			identityMaterial: provider,
			valueMaterial: apiKey,
		});
	}

	private getAuthSourceCandidates(provider: string, options?: { includeFallback?: boolean }): AuthSourceCandidate[] {
		const fallbackCandidate =
			options?.includeFallback === false ? undefined : this.getFallbackAuthCandidate(provider);
		const candidates = [
			this.getRuntimeAuthCandidate(provider),
			this.getStoredAuthCandidate(provider),
			this.getEnvironmentAuthCandidate(provider),
			fallbackCandidate,
		];
		return candidates.filter((candidate): candidate is AuthSourceCandidate => candidate !== undefined);
	}

	private isAuthSourceStale(provider: string, candidate: AuthSourceCandidate): boolean {
		const matchingStale = this.getMatchingStaleAuthSources(provider, candidate);
		if (matchingStale.length === 0) {
			return false;
		}
		const valueFingerprint = candidate.valueFingerprint ?? candidate.resolveValueFingerprint?.();
		return Boolean(valueFingerprint && matchingStale.some((token) => token.valueFingerprint === valueFingerprint));
	}

	private getMatchingStaleAuthSources(provider: string, candidate: AuthSourceCandidate): AuthSourceToken[] {
		const stale = this.staleAuthSources.get(provider);
		if (!stale) {
			return [];
		}
		return stale.filter(
			(token) => token.source === candidate.source && token.identityFingerprint === candidate.identityFingerprint,
		);
	}

	private getAvailableAuthCandidate(
		provider: string,
		options?: { includeFallback?: boolean },
	): { candidate?: AuthSourceCandidate; hasStaleCandidate: boolean } {
		let hasStaleCandidate = false;
		for (const candidate of this.getAuthSourceCandidates(provider, options)) {
			if (this.isAuthSourceStale(provider, candidate)) {
				hasStaleCandidate = true;
				continue;
			}
			return { candidate, hasStaleCandidate };
		}
		return { hasStaleCandidate };
	}

	private toAuthStatus(candidate: AuthSourceCandidate): AuthStatus {
		return {
			configured: candidate.configured,
			source: candidate.source,
			...(candidate.label ? { label: candidate.label } : {}),
		};
	}

	private getAuthStatusFromCandidates(provider: string): AuthStatus {
		const { candidate, hasStaleCandidate } = this.getAvailableAuthCandidate(provider);
		if (candidate) {
			return this.toAuthStatus(candidate);
		}
		if (hasStaleCandidate) {
			return { configured: false, source: "stale", label: "expired" };
		}
		return { configured: false };
	}

	markAuthStale(provider: string): boolean {
		const token = this.getCurrentAuthSourceToken(provider);
		return token ? this.markAuthSourceStale(token) : false;
	}

	private getAuthSourceTokenForCandidate(
		provider: string,
		candidate: AuthSourceCandidate,
	): AuthSourceToken | undefined {
		const valueFingerprint = candidate.valueFingerprint ?? candidate.resolveValueFingerprint?.();
		if (!valueFingerprint) {
			return undefined;
		}
		return {
			provider,
			source: candidate.source,
			identityFingerprint: candidate.identityFingerprint,
			valueFingerprint,
		};
	}

	getCurrentAuthSourceToken(provider: string): AuthSourceToken | undefined {
		const { candidate } = this.getAvailableAuthCandidate(provider);
		if (!candidate) {
			return undefined;
		}
		return this.getAuthSourceTokenForCandidate(provider, candidate);
	}

	markAuthSourceStale(token: AuthSourceToken): boolean {
		if (token.provider.length === 0) {
			return false;
		}
		const stale = this.staleAuthSources.get(token.provider) ?? [];
		if (
			!stale.some(
				(existing) =>
					existing.source === token.source &&
					existing.identityFingerprint === token.identityFingerprint &&
					existing.valueFingerprint === token.valueFingerprint,
			)
		) {
			stale.push(token);
		}
		this.staleAuthSources.set(token.provider, stale);
		return true;
	}

	private clearStaleAuthSource(provider: string, source: ActiveAuthStatusSource): void {
		const stale = this.staleAuthSources.get(provider);
		if (!stale) {
			return;
		}
		const next = stale.filter((token) => token.source !== source);
		if (next.length === 0) {
			this.staleAuthSources.delete(provider);
		} else {
			this.staleAuthSources.set(provider, next);
		}
	}

	private parseStorageData(content: string | undefined): AuthStorageData {
		if (!content) {
			return {};
		}
		const parsed: unknown = JSON.parse(content);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new SyntaxError("it does not hold a JSON object");
		}
		return parsed as AuthStorageData;
	}

	/**
	 * Parses the file read under the lock. A file that is not valid JSON is kept beside it as auth.json.corrupt-<time>
	 * and treated as empty, so the next write starts it again instead of every sign-in failing to save; `quarantined`
	 * says so. A backend with no file to set aside throws as before.
	 */
	private parseOrQuarantine(current: string | undefined): { data: AuthStorageData; quarantined: boolean } {
		try {
			return { data: this.parseStorageData(current), quarantined: false };
		} catch (error) {
			if (current === undefined || !this.storage.quarantineCorrupt) throw error;
			const reason =
				error instanceof SyntaxError && error.message === "it does not hold a JSON object"
					? error.message
					: "it is not valid JSON";
			const backupPath = this.storage.quarantineCorrupt(current, reason);
			const quarantineError = new Error(`auth.json could not be read (${reason}); a copy was kept at ${backupPath}`);
			this.recordError(quarantineError);
			log.error("auth.json could not be read and was set aside", { backupPath, reason });
			return { data: {}, quarantined: true };
		}
	}

	/**
	 * Reload credentials from storage.
	 */
	reload(): void {
		try {
			if (this.storage.read) {
				// Writes are atomic, so a read needs no lock, and cannot fail because a refresh holds it.
				const content = this.storage.read();
				let parsed: AuthStorageData | undefined;
				try {
					parsed = this.parseStorageData(content);
				} catch {
					// Damaged: set aside below, under the lock, where no writer is mid-change.
				}
				if (parsed) {
					this.data = this.withUnsaved(parsed);
					return;
				}
			}
			const data = this.storage.withLock((current) => {
				const { data, quarantined } = this.parseOrQuarantine(current);
				// Start the file again from what this process last read, which is empty in a fresh one.
				return quarantined
					? { result: { ...this.data }, next: JSON.stringify(this.data, null, 2) }
					: { result: data };
			});
			this.data = this.withUnsaved(data);
		} catch (error) {
			this.recordError(error);
			log.error("auth.json could not be loaded", { error: (error as Error).message });
		}
	}

	private withUnsaved(data: AuthStorageData): AuthStorageData {
		if (this.unsaved.size === 0) return data;
		const merged: AuthStorageData = { ...data };
		for (const [provider, credential] of this.unsaved) {
			if (credential) merged[provider] = credential;
			else delete merged[provider];
		}
		return merged;
	}

	/**
	 * Writes one provider's change, merged into what is on disk now. Never throws: the result says whether it reached
	 * the disk, and every caller tells the person when it did not (a sign-in that only lived in memory used to come back
	 * signed out at the next start, with nothing said).
	 */
	private persistProviderChange(provider: string, credential: AuthCredential | undefined): AuthSaveResult {
		try {
			// Merged under the lock with what is on disk now, so another process's sign-ins are kept.
			this.storage.withLock((current) => {
				const { data, quarantined } = this.parseOrQuarantine(current);
				// After setting a damaged file aside, what this process last read is the best copy left to keep.
				const merged: AuthStorageData = { ...(quarantined ? this.data : data) };
				if (credential) {
					merged[provider] = credential;
				} else {
					delete merged[provider];
				}
				return { result: undefined, next: JSON.stringify(merged, null, 2) };
			});
			this.unsaved.delete(provider);
			return { saved: true };
		} catch (error) {
			const normalized = error instanceof Error ? error : new Error(String(error));
			this.unsaved.set(provider, credential);
			this.recordError(normalized);
			log.error("auth.json could not be saved", { provider, error: normalized.message });
			return { saved: false, error: normalized };
		}
	}

	/**
	 * The notice about a damaged auth.json that some Relay process set aside, for an interactive start to show once.
	 */
	takeCorruptionNotice(): AuthCorruptionNotice | undefined {
		return this.storage.takeCorruptionNotice?.();
	}

	/**
	 * Get credential for a provider.
	 */
	get(provider: string): AuthCredential | undefined {
		return this.data[provider] ?? undefined;
	}

	/**
	 * Set credential for a provider.
	 */
	set(provider: string, credential: AuthCredential): AuthSaveResult {
		this.clearStaleAuthSource(provider, "stored");
		this.data[provider] = credential;
		return this.persistProviderChange(provider, credential);
	}

	/**
	 * Remove credential for a provider.
	 */
	remove(provider: string): AuthSaveResult {
		this.clearStaleAuthSource(provider, "stored");
		delete this.data[provider];
		return this.persistProviderChange(provider, undefined);
	}

	/**
	 * Remove a provider's credential with the disk write verified: throws on any
	 * load or write failure instead of recording it, so callers can refuse to
	 * proceed while the credential may still exist on disk. Disk-authoritative
	 * and idempotent — in-memory state is only updated after the write succeeds.
	 */
	removeVerified(provider: string): void {
		this.storage.withLock((current) => {
			const currentData = this.parseStorageData(current);
			if (!(provider in currentData)) return { result: undefined };
			const merged: AuthStorageData = { ...currentData };
			delete merged[provider];
			return { result: undefined, next: JSON.stringify(merged, null, 2) };
		});
		delete this.data[provider];
		this.unsaved.delete(provider);
		// Post-success only: a failed removal must not make a stale-marked credential selectable again.
		this.clearStaleAuthSource(provider, "stored");
	}

	/**
	 * List all providers with credentials.
	 */
	list(): string[] {
		return Object.keys(this.data);
	}

	/**
	 * Check if credentials exist for a provider in auth.json.
	 */
	has(provider: string): boolean {
		return provider in this.data;
	}

	/**
	 * Check if any form of auth is configured for a provider.
	 * Unlike getApiKey(), this doesn't refresh OAuth tokens.
	 */
	hasAuth(provider: string): boolean {
		return this.getAvailableAuthCandidate(provider).candidate !== undefined;
	}

	/**
	 * Return auth status without exposing credential values or refreshing tokens.
	 */
	getAuthStatus(provider: string): AuthStatus {
		return this.getAuthStatusFromCandidates(provider);
	}

	/**
	 * Get all credentials (for passing to getOAuthApiKey).
	 */
	getAll(): AuthStorageData {
		return { ...this.data };
	}

	drainErrors(): Error[] {
		const drained = [...this.errors];
		this.errors = [];
		return drained;
	}

	/**
	 * Login to an OAuth provider.
	 */
	async login(providerId: OAuthProviderId, callbacks: OAuthLoginCallbacks): Promise<AuthSaveResult> {
		const provider = getOAuthProvider(providerId);
		if (!provider) {
			throw new Error(`Unknown OAuth provider: ${providerId}`);
		}

		const credentials = await provider.login(callbacks);
		return this.set(providerId, { type: "oauth", ...credentials });
	}

	/**
	 * Logout from a provider.
	 */
	logout(provider: string): AuthSaveResult {
		return this.remove(provider);
	}

	/**
	 * Refresh OAuth token with backend locking to prevent race conditions.
	 * Multiple pi instances may try to refresh simultaneously when tokens expire.
	 */
	private async refreshOAuthTokenWithLock(
		providerId: OAuthProviderId,
	): Promise<{ apiKey: string; newCredentials: OAuthCredentials } | null> {
		const provider = getOAuthProvider(providerId);
		if (!provider) {
			return null;
		}

		const result = await this.storage.withLockAsync(async (current) => {
			const { data: currentData, quarantined } = this.parseOrQuarantine(current);
			this.data = this.withUnsaved(currentData);

			const cred = currentData[providerId];
			if (cred?.type !== "oauth") {
				return quarantined ? { result: null, next: "{}" } : { result: null };
			}

			if (Date.now() < cred.expires) {
				return { result: { apiKey: provider.getApiKey(cred), newCredentials: cred } };
			}

			const oauthCreds: Record<string, OAuthCredentials> = {};
			for (const [key, value] of Object.entries(currentData)) {
				if (value.type === "oauth") {
					oauthCreds[key] = value;
				}
			}

			const refreshed = await getOAuthApiKey(providerId, oauthCreds);
			if (!refreshed) {
				return { result: null };
			}

			const merged: AuthStorageData = {
				...currentData,
				[providerId]: { type: "oauth", ...refreshed.newCredentials },
			};
			this.data = this.withUnsaved(merged);
			return { result: refreshed, next: JSON.stringify(merged, null, 2) };
		});

		return result;
	}

	/**
	 * Get API key for a provider.
	 * Priority:
	 * 1. Runtime override (CLI --api-key)
	 * 2. auth.json, then environment variable
	 * 3. Fallback resolver (models.json custom providers)
	 */
	async getApiKeyWithSourceToken(
		providerId: string,
		options?: { includeFallback?: boolean },
	): Promise<AuthApiKeyResult> {
		// Runtime overrides take precedence over stored credentials and environment keys.
		const runtimeCandidate = this.getRuntimeAuthCandidate(providerId);
		const runtimeKey = this.runtimeOverrides.get(providerId);
		if (runtimeKey && runtimeCandidate && !this.isAuthSourceStale(providerId, runtimeCandidate)) {
			return {
				apiKey: runtimeKey,
				sourceToken: this.getAuthSourceTokenForCandidate(providerId, runtimeCandidate),
			};
		}

		const envCandidate = this.getEnvironmentAuthCandidate(providerId);
		const envKey = getEnvApiKey(providerId);
		const cred = this.data[providerId];

		if (cred?.type === "api_key") {
			const storedCandidate = this.getStoredAuthCandidate(providerId);
			if (storedCandidate && !this.isAuthSourceStale(providerId, storedCandidate)) {
				const hasStaleRecord = this.getMatchingStaleAuthSources(providerId, storedCandidate).length > 0;
				const apiKey =
					cred.key.startsWith("!") && hasStaleRecord
						? resolveConfigValueUncached(cred.key)
						: resolveConfigValue(cred.key);
				const sourceToken =
					apiKey === undefined
						? undefined
						: this.getAuthSourceTokenForCandidate(
								providerId,
								cred.key.startsWith("!")
									? (this.getStoredAuthCandidate(providerId, { resolvedCommandValue: apiKey }) ??
											storedCandidate)
									: storedCandidate,
							);
				return { apiKey, sourceToken };
			}
		}

		if (cred?.type === "oauth") {
			const storedCandidate = this.getStoredAuthCandidate(providerId);
			if (storedCandidate && !this.isAuthSourceStale(providerId, storedCandidate)) {
				const provider = getOAuthProvider(providerId);
				if (!provider) {
					return {};
				}
				// Lock refreshes so concurrent instances cannot race on the credential file.
				const needsRefresh = Date.now() >= cred.expires;

				if (needsRefresh) {
					try {
						const result = await this.refreshOAuthTokenWithLock(providerId);
						if (result) {
							const refreshedCandidate = this.getStoredAuthCandidate(providerId);
							return {
								apiKey: result.apiKey,
								sourceToken: refreshedCandidate
									? this.getAuthSourceTokenForCandidate(providerId, refreshedCandidate)
									: undefined,
							};
						}
					} catch (error) {
						this.recordError(error);
						// A peer may have refreshed successfully; reload before treating this refresh as failed.
						this.reload();
						const updatedCred = this.data[providerId];

						if (updatedCred?.type === "oauth" && Date.now() < updatedCred.expires) {
							const updatedCandidate = this.getStoredAuthCandidate(providerId);
							return {
								apiKey: provider.getApiKey(updatedCred),
								sourceToken: updatedCandidate
									? this.getAuthSourceTokenForCandidate(providerId, updatedCandidate)
									: undefined,
							};
						}

						// Preserve credentials for a later /login retry while discovery skips this provider.
						return {};
					}
				} else {
					return {
						apiKey: provider.getApiKey(cred),
						sourceToken: this.getAuthSourceTokenForCandidate(providerId, storedCandidate),
					};
				}
			}
		}
		if (cred?.type === "external") {
			const storedCandidate = this.getStoredAuthCandidate(providerId);
			if (storedCandidate && !this.isAuthSourceStale(providerId, storedCandidate)) {
				return {
					apiKey: EXTERNAL_CREDENTIAL_API_KEY,
					sourceToken: this.getAuthSourceTokenForCandidate(providerId, storedCandidate),
				};
			}
		}
		// Stored auth wins over environment variables.
		if (envKey && envCandidate && !this.isAuthSourceStale(providerId, envCandidate)) {
			return {
				apiKey: envKey,
				sourceToken: this.getAuthSourceTokenForCandidate(providerId, envCandidate),
			};
		}
		if (options?.includeFallback !== false) {
			const fallbackCandidate = this.getFallbackAuthCandidate(providerId);
			if (fallbackCandidate && !this.isAuthSourceStale(providerId, fallbackCandidate)) {
				return {
					apiKey: this.fallbackResolver?.(providerId) ?? undefined,
					sourceToken: this.getAuthSourceTokenForCandidate(providerId, fallbackCandidate),
				};
			}
		}

		return {};
	}

	async getApiKey(providerId: string, options?: { includeFallback?: boolean }): Promise<string | undefined> {
		const result = await this.getApiKeyWithSourceToken(providerId, options);
		return result.apiKey;
	}

	/**
	 * Get all registered OAuth providers
	 */
	getOAuthProviders() {
		return getOAuthProviders();
	}
}
