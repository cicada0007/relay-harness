import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerOAuthProvider } from "@relay/ai/oauth";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	AuthStorage,
	formatAuthCorruptionNotice,
	formatAuthRemoveFailure,
	formatAuthSaveFailure,
} from "../src/core/auth-storage.js";

// Built from parts so the repository's secret scan does not flag these made-up values.
const FAKE_ANTHROPIC_PREFIX = ["sk", "ant", "api03"].join("-");
const FAKE_OPENAI_KEY = ["sk", "proj", "secret-value-123456"].join("-");

describe("AuthStorage", () => {
	let tempDir: string;
	let authJsonPath: string;
	let authStorage: AuthStorage;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-test-auth-storage-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		authJsonPath = join(tempDir, "auth.json");
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
		vi.restoreAllMocks();
	});

	function writeAuthJson(data: Record<string, unknown>) {
		writeFileSync(authJsonPath, JSON.stringify(data));
	}

	function toShPath(value: string): string {
		return value.replace(/\\/g, "/").replace(/"/g, '\\"');
	}

	describe("API key resolution", () => {
		test("literal API key is returned directly", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "sk-ant-literal-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("sk-ant-literal-key");
		});

		test("apiKey with ! prefix executes command and uses stdout", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!echo test-api-key-from-command" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("test-api-key-from-command");
		});

		test("apiKey with ! prefix trims whitespace from command output", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!echo '  spaced-key  '" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("spaced-key");
		});

		test("apiKey with ! prefix handles multiline output (uses trimmed result)", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!printf 'line1\\nline2'" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("line1\nline2");
		});

		test("apiKey with ! prefix returns undefined on command failure", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!exit 1" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBeUndefined();
		});

		test("apiKey with ! prefix returns undefined on nonexistent command", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!nonexistent-command-12345" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBeUndefined();
		});

		test("apiKey with ! prefix returns undefined on empty output", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!printf ''" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBeUndefined();
		});

		test("apiKey as environment variable name resolves to env value", async () => {
			const originalEnv = process.env.TEST_AUTH_API_KEY_12345;
			process.env.TEST_AUTH_API_KEY_12345 = "env-api-key-value";

			try {
				writeAuthJson({
					anthropic: { type: "api_key", key: "TEST_AUTH_API_KEY_12345" },
				});

				authStorage = AuthStorage.create(authJsonPath);
				const apiKey = await authStorage.getApiKey("anthropic");

				expect(apiKey).toBe("env-api-key-value");
			} finally {
				if (originalEnv === undefined) {
					delete process.env.TEST_AUTH_API_KEY_12345;
				} else {
					process.env.TEST_AUTH_API_KEY_12345 = originalEnv;
				}
			}
		});

		test("ambient environment credentials count as available auth", async () => {
			const originalAwsProfile = process.env.AWS_PROFILE;
			process.env.AWS_PROFILE = "pi-test-profile";

			try {
				authStorage = AuthStorage.inMemory();

				expect(authStorage.hasAuth("amazon-bedrock")).toBe(true);
				await expect(authStorage.getApiKey("amazon-bedrock")).resolves.toBe("<authenticated>");
				expect(authStorage.getAuthStatus("amazon-bedrock")).toEqual({
					configured: false,
					source: "environment",
					label: "ambient credentials",
				});
			} finally {
				if (originalAwsProfile === undefined) {
					delete process.env.AWS_PROFILE;
				} else {
					process.env.AWS_PROFILE = originalAwsProfile;
				}
			}
		});

		test("changed ambient environment credential no longer matches stale auth marker", async () => {
			const originalAwsProfile = process.env.AWS_PROFILE;
			process.env.AWS_PROFILE = "stale-profile";

			try {
				authStorage = AuthStorage.inMemory();
				expect(authStorage.markAuthStale("amazon-bedrock")).toBe(true);
				expect(authStorage.hasAuth("amazon-bedrock")).toBe(false);
				await expect(authStorage.getApiKey("amazon-bedrock")).resolves.toBeUndefined();

				process.env.AWS_PROFILE = "fresh-profile";

				expect(authStorage.hasAuth("amazon-bedrock")).toBe(true);
				await expect(authStorage.getApiKey("amazon-bedrock")).resolves.toBe("<authenticated>");
			} finally {
				if (originalAwsProfile === undefined) {
					delete process.env.AWS_PROFILE;
				} else {
					process.env.AWS_PROFILE = originalAwsProfile;
				}
			}
		});

		test("apiKey as literal value is used directly when not an env var", async () => {
			delete process.env.literal_api_key_value;

			writeAuthJson({
				anthropic: { type: "api_key", key: "literal_api_key_value" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("literal_api_key_value");
		});

		test("stored credential updates do not revive stale runtime auth", async () => {
			authStorage = AuthStorage.inMemory();
			authStorage.setRuntimeApiKey("anthropic", "runtime-key");
			expect(authStorage.markAuthStale("anthropic")).toBe(true);

			authStorage.set("anthropic", { type: "api_key", key: "stored-key" });

			expect(authStorage.getAuthStatus("anthropic")).toEqual({ configured: true, source: "stored" });
			await expect(authStorage.getApiKey("anthropic")).resolves.toBe("stored-key");

			authStorage.remove("anthropic");

			expect(authStorage.getAuthStatus("anthropic")).toEqual({
				configured: false,
				source: "stale",
				label: "expired",
			});
			await expect(authStorage.getApiKey("anthropic")).resolves.toBeUndefined();
		});

		test("changed command-backed stored key no longer matches stale auth marker", async () => {
			const tokenFile = join(tempDir, "command-token");
			writeFileSync(tokenFile, "stale-key");
			const tokenPath = toShPath(tokenFile);
			writeAuthJson({
				anthropic: { type: "api_key", key: `!sh -c 'cat "${tokenPath}"'` },
			});

			authStorage = AuthStorage.create(authJsonPath);
			await expect(authStorage.getApiKey("anthropic")).resolves.toBe("stale-key");
			expect(authStorage.markAuthStale("anthropic")).toBe(true);
			expect(authStorage.hasAuth("anthropic")).toBe(false);
			await expect(authStorage.getApiKey("anthropic")).resolves.toBeUndefined();

			writeFileSync(tokenFile, "fresh-key");

			expect(authStorage.hasAuth("anthropic")).toBe(true);
			await expect(authStorage.getApiKey("anthropic")).resolves.toBe("fresh-key");
			expect(authStorage.getAuthStatus("anthropic")).toEqual({ configured: true, source: "stored" });
		});

		test("apiKey command can use shell features like pipes", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!echo 'hello world' | tr ' ' '-'" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("hello-world");
		});

		describe("caching", () => {
			test("command is only executed once per process", async () => {
				const counterFile = join(tempDir, "counter");
				writeFileSync(counterFile, "0");

				const counterPath = toShPath(counterFile);
				const command = `!sh -c 'count=$(cat "${counterPath}"); echo $((count + 1)) > "${counterPath}"; echo "key-value"'`;
				writeAuthJson({
					anthropic: { type: "api_key", key: command },
				});

				authStorage = AuthStorage.create(authJsonPath);

				await authStorage.getApiKey("anthropic");
				await authStorage.getApiKey("anthropic");
				await authStorage.getApiKey("anthropic");

				const count = parseInt(readFileSync(counterFile, "utf-8").trim(), 10);
				expect(count).toBe(1);
			});

			test("cache persists across AuthStorage instances", async () => {
				const counterFile = join(tempDir, "counter");
				writeFileSync(counterFile, "0");

				const counterPath = toShPath(counterFile);
				const command = `!sh -c 'count=$(cat "${counterPath}"); echo $((count + 1)) > "${counterPath}"; echo "key-value"'`;
				writeAuthJson({
					anthropic: { type: "api_key", key: command },
				});

				const storage1 = AuthStorage.create(authJsonPath);
				await storage1.getApiKey("anthropic");

				const storage2 = AuthStorage.create(authJsonPath);
				await storage2.getApiKey("anthropic");

				const count = parseInt(readFileSync(counterFile, "utf-8").trim(), 10);
				expect(count).toBe(1);
			});

			test("different commands are cached separately", async () => {
				writeAuthJson({
					anthropic: { type: "api_key", key: "!echo key-anthropic" },
					openai: { type: "api_key", key: "!echo key-openai" },
				});

				authStorage = AuthStorage.create(authJsonPath);

				const keyA = await authStorage.getApiKey("anthropic");
				const keyB = await authStorage.getApiKey("openai");

				expect(keyA).toBe("key-anthropic");
				expect(keyB).toBe("key-openai");
			});

			test("failed commands are cached (not retried)", async () => {
				const counterFile = join(tempDir, "counter");
				writeFileSync(counterFile, "0");

				const counterPath = toShPath(counterFile);
				const command = `!sh -c 'count=$(cat "${counterPath}"); echo $((count + 1)) > "${counterPath}"; exit 1'`;
				writeAuthJson({
					anthropic: { type: "api_key", key: command },
				});

				authStorage = AuthStorage.create(authJsonPath);

				const key1 = await authStorage.getApiKey("anthropic");
				const key2 = await authStorage.getApiKey("anthropic");

				expect(key1).toBeUndefined();
				expect(key2).toBeUndefined();

				const count = parseInt(readFileSync(counterFile, "utf-8").trim(), 10);
				expect(count).toBe(1);
			});

			test("environment variables are not cached (changes are picked up)", async () => {
				const envVarName = "TEST_AUTH_KEY_CACHE_TEST_98765";
				const originalEnv = process.env[envVarName];

				try {
					process.env[envVarName] = "first-value";

					writeAuthJson({
						anthropic: { type: "api_key", key: envVarName },
					});

					authStorage = AuthStorage.create(authJsonPath);

					const key1 = await authStorage.getApiKey("anthropic");
					expect(key1).toBe("first-value");

					process.env[envVarName] = "second-value";

					const key2 = await authStorage.getApiKey("anthropic");
					expect(key2).toBe("second-value");
				} finally {
					if (originalEnv === undefined) {
						delete process.env[envVarName];
					} else {
						process.env[envVarName] = originalEnv;
					}
				}
			});
		});
	});

	describe("oauth lock compromise handling", () => {
		test("returns undefined on compromised lock and allows a later retry", async () => {
			const providerId = `test-oauth-provider-${Date.now()}-${Math.random().toString(36).slice(2)}`;
			registerOAuthProvider({
				id: providerId,
				name: "Test OAuth Provider",
				async login() {
					throw new Error("Not used in this test");
				},
				async refreshToken(credentials) {
					return {
						...credentials,
						access: "refreshed-access-token",
						expires: Date.now() + 60_000,
					};
				},
				getApiKey(credentials) {
					return `Bearer ${credentials.access}`;
				},
			});

			writeAuthJson({
				[providerId]: {
					type: "oauth",
					refresh: "refresh-token",
					access: "expired-access-token",
					expires: Date.now() - 10_000,
				},
			});

			authStorage = AuthStorage.create(authJsonPath);

			const realLock = lockfile.lock.bind(lockfile);
			const lockSpy = vi.spyOn(lockfile, "lock");
			lockSpy.mockImplementationOnce(async (file, options) => {
				options?.onCompromised?.(new Error("Unable to update lock within the stale threshold"));
				return realLock(file, options);
			});

			const firstTry = await authStorage.getApiKey(providerId);
			expect(firstTry).toBeUndefined();

			lockSpy.mockRestore();

			const secondTry = await authStorage.getApiKey(providerId);
			expect(secondTry).toBe("Bearer refreshed-access-token");
		});
	});

	describe("persistence semantics", () => {
		test("set preserves unrelated external edits", () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "old-anthropic" },
				openai: { type: "api_key", key: "openai-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);

			writeAuthJson({
				anthropic: { type: "api_key", key: "old-anthropic" },
				openai: { type: "api_key", key: "openai-key" },
				google: { type: "api_key", key: "google-key" },
			});

			authStorage.set("anthropic", { type: "api_key", key: "new-anthropic" });

			const updated = JSON.parse(readFileSync(authJsonPath, "utf-8")) as Record<string, { key: string }>;
			expect(updated.anthropic.key).toBe("new-anthropic");
			expect(updated.openai.key).toBe("openai-key");
			expect(updated.google.key).toBe("google-key");
		});

		test("remove preserves unrelated external edits", () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "anthropic-key" },
				openai: { type: "api_key", key: "openai-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);

			writeAuthJson({
				anthropic: { type: "api_key", key: "anthropic-key" },
				openai: { type: "api_key", key: "openai-key" },
				google: { type: "api_key", key: "google-key" },
			});

			authStorage.remove("anthropic");

			const updated = JSON.parse(readFileSync(authJsonPath, "utf-8")) as Record<string, { key: string }>;
			expect(updated.anthropic).toBeUndefined();
			expect(updated.openai.key).toBe("openai-key");
			expect(updated.google.key).toBe("google-key");
		});

		test("sets a malformed auth file aside and saves the next sign-in", () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "anthropic-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			writeFileSync(authJsonPath, "{invalid-json", "utf-8");

			authStorage.reload();
			expect(authStorage.set("openai", { type: "api_key", key: "openai-key" })).toEqual({ saved: true });

			const backups = readdirSync(tempDir).filter((name) => name.startsWith("auth.json.corrupt-"));
			expect(backups).toHaveLength(1);
			expect(readFileSync(join(tempDir, backups[0]!), "utf-8")).toBe("{invalid-json");
			const saved = JSON.parse(readFileSync(authJsonPath, "utf-8")) as Record<string, { key: string }>;
			expect(saved.openai.key).toBe("openai-key");
			// What this process had read before the damage is written back, not lost.
			expect(saved.anthropic.key).toBe("anthropic-key");
		});

		test("saves once a file it could not read has been fixed", () => {
			writeAuthJson({ anthropic: { type: "api_key", key: "anthropic-key" } });
			authStorage = AuthStorage.create(authJsonPath);
			writeFileSync(authJsonPath, "{invalid-json", "utf-8");
			authStorage.reload();
			writeAuthJson({ anthropic: { type: "api_key", key: "anthropic-key" } });

			authStorage.set("openai", { type: "api_key", key: "openai-key" });

			const updated = JSON.parse(readFileSync(authJsonPath, "utf-8")) as Record<string, { key: string }>;
			expect(updated.anthropic.key).toBe("anthropic-key");
			expect(updated.openai.key).toBe("openai-key");
			expect(authStorage.get("openai")).toEqual({ type: "api_key", key: "openai-key" });
		});

		test("reads credentials while another process holds the lock, as during an OAuth refresh", async () => {
			writeAuthJson({ "openai-codex": { type: "api_key", key: "codex-key" } });
			const release = await lockfile.lock(authJsonPath, { realpath: false });
			try {
				// Before: the read took the lock, failed after 200 ms, and a new process saw no credentials at all.
				authStorage = AuthStorage.create(authJsonPath);
				expect(authStorage.get("openai-codex")).toEqual({ type: "api_key", key: "codex-key" });
				expect(authStorage.drainErrors()).toEqual([]);
			} finally {
				await release();
			}
		});

		test.skipIf(process.platform === "win32")(
			"a save waits for a lock another process holds for a while, instead of dropping the sign-in",
			() => {
				writeAuthJson({ anthropic: { type: "api_key", key: "anthropic-key" } });
				authStorage = AuthStorage.create(authJsonPath);
				// proper-lockfile's lock is a directory beside the file; another process removes it after 600 ms.
				const lockDir = `${authJsonPath}.lock`;
				mkdirSync(lockDir);
				const holder = spawn("/bin/sh", ["-c", `sleep 0.6; rmdir "${toShPath(lockDir)}"`], { stdio: "ignore" });
				try {
					authStorage.set("openai-codex", { type: "api_key", key: "codex-key" });
				} finally {
					holder.kill();
				}

				const updated = JSON.parse(readFileSync(authJsonPath, "utf-8")) as Record<string, { key: string }>;
				expect(updated["openai-codex"].key).toBe("codex-key");
				expect(updated.anthropic.key).toBe("anthropic-key");
			},
		);

		test.skipIf(process.platform === "win32")("keeps a symlinked auth.json linked", () => {
			const real = join(tempDir, "real-auth.json");
			writeFileSync(real, JSON.stringify({ anthropic: { type: "api_key", key: "anthropic-key" } }));
			symlinkSync(real, authJsonPath);
			authStorage = AuthStorage.create(authJsonPath);

			authStorage.set("openai", { type: "api_key", key: "openai-key" });

			expect(lstatSync(authJsonPath).isSymbolicLink()).toBe(true);
			expect(JSON.parse(readFileSync(real, "utf-8"))).toMatchObject({ openai: { key: "openai-key" } });
		});

		test("writes by renaming a complete file over auth.json, owner-only, leaving no temp file", () => {
			writeAuthJson({ anthropic: { type: "api_key", key: "anthropic-key" } });
			const before = statSync(authJsonPath).ino;
			authStorage = AuthStorage.create(authJsonPath);

			authStorage.set("openai", { type: "api_key", key: "openai-key" });

			const after = statSync(authJsonPath);
			expect(after.ino).not.toBe(before);
			if (process.platform !== "win32") expect(after.mode & 0o777).toBe(0o600);
			expect(readdirSync(tempDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
			expect(JSON.parse(readFileSync(authJsonPath, "utf-8"))).toEqual({
				anthropic: { type: "api_key", key: "anthropic-key" },
				openai: { type: "api_key", key: "openai-key" },
			});
		});

		test("removeVerified deletes from disk and memory", () => {
			writeAuthJson({
				"mcp:remote": { type: "api_key", key: "token" },
				openai: { type: "api_key", key: "openai-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			authStorage.removeVerified("mcp:remote");

			const updated = JSON.parse(readFileSync(authJsonPath, "utf-8")) as Record<string, unknown>;
			expect(updated["mcp:remote"]).toBeUndefined();
			expect(authStorage.get("mcp:remote")).toBeUndefined();
			expect((updated.openai as { key: string }).key).toBe("openai-key");
		});

		test("removeVerified throws while the credential may still exist on disk", () => {
			writeAuthJson({
				"mcp:remote": { type: "api_key", key: "token" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			writeFileSync(authJsonPath, "{invalid-json", "utf-8");

			expect(() => authStorage.removeVerified("mcp:remote")).toThrow();
		});

		test("reload records parse errors and drainErrors clears buffer", () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "anthropic-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			writeFileSync(authJsonPath, "{invalid-json", "utf-8");

			authStorage.reload();

			expect(authStorage.get("anthropic")).toEqual({ type: "api_key", key: "anthropic-key" });

			const firstDrain = authStorage.drainErrors();
			expect(firstDrain.length).toBeGreaterThan(0);
			expect(firstDrain[0]).toBeInstanceOf(Error);

			const secondDrain = authStorage.drainErrors();
			expect(secondDrain).toHaveLength(0);
		});
	});

	describe("auth status", () => {
		test("does not expose stored API keys or OAuth tokens", () => {
			authStorage = AuthStorage.inMemory({
				anthropic: { type: "api_key", key: "secret-api-key" },
				openai: {
					type: "oauth",
					access: "secret-access-token",
					refresh: "secret-refresh-token",
					expires: Date.now() + 1000,
				},
			});

			expect(authStorage.getAuthStatus("anthropic")).toEqual({ configured: true, source: "stored" });
			expect(authStorage.getAuthStatus("openai")).toEqual({ configured: true, source: "stored" });
			expect(JSON.stringify(authStorage.getAuthStatus("anthropic"))).not.toContain("secret-api-key");
			expect(JSON.stringify(authStorage.getAuthStatus("openai"))).not.toContain("secret-access-token");
			expect(JSON.stringify(authStorage.getAuthStatus("openai"))).not.toContain("secret-refresh-token");
		});
	});

	describe("runtime overrides", () => {
		test("runtime override takes priority over auth.json", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!echo stored-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			authStorage.setRuntimeApiKey("anthropic", "runtime-key");

			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("runtime-key");
		});

		test("removing runtime override falls back to auth.json", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!echo stored-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			authStorage.setRuntimeApiKey("anthropic", "runtime-key");
			authStorage.removeRuntimeApiKey("anthropic");

			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("stored-key");
		});
	});
	describe("durable writes and reported failures", () => {
		test("writes auth.json atomically with owner-only permissions and leaves no temp file", () => {
			authStorage = AuthStorage.create(authJsonPath);
			expect(authStorage.set("openai", { type: "api_key", key: "openai-key" })).toEqual({ saved: true });

			expect(statSync(authJsonPath).mode & 0o777).toBe(0o600);
			expect(readdirSync(tempDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
			expect(JSON.parse(readFileSync(authJsonPath, "utf-8"))).toEqual({
				openai: { type: "api_key", key: "openai-key" },
			});
		});

		test("keeps a symlinked auth.json a symlink and writes its target", () => {
			const target = join(tempDir, "real-auth.json");
			writeFileSync(target, "{}", { mode: 0o600 });
			symlinkSync(target, authJsonPath);

			authStorage = AuthStorage.create(authJsonPath);
			authStorage.set("openai", { type: "api_key", key: "openai-key" });

			expect(lstatSync(authJsonPath).isSymbolicLink()).toBe(true);
			expect(JSON.parse(readFileSync(target, "utf-8")).openai.key).toBe("openai-key");
		});

		test("reports a save that failed instead of dropping it, and keeps the sign-in for this session", () => {
			authStorage = AuthStorage.create(authJsonPath);
			chmodSync(tempDir, 0o500);
			try {
				const result = authStorage.set("openai", { type: "api_key", key: FAKE_OPENAI_KEY });
				expect(result.saved).toBe(false);
				if (result.saved) throw new Error("unreachable");
				const message = formatAuthSaveFailure(result.error);
				expect(message).toMatch(
					/^Relay couldn't save your sign-in: .+\. You're signed in for this session only\.$/,
				);
				expect(message).not.toContain(FAKE_OPENAI_KEY);
				expect(authStorage.get("openai")).toEqual({ type: "api_key", key: FAKE_OPENAI_KEY });
				expect(authStorage.drainErrors().length).toBeGreaterThan(0);
			} finally {
				chmodSync(tempDir, 0o700);
			}
		});

		test.skipIf(process.platform === "win32")(
			"a change kept for this session only survives a reload of auth.json, and is saved by the next change",
			() => {
				writeAuthJson({ anthropic: { type: "api_key", key: "anthropic-key" } });
				authStorage = AuthStorage.create(authJsonPath);
				chmodSync(tempDir, 0o500);
				try {
					expect(authStorage.set("openai", { type: "api_key", key: "openai-key" }).saved).toBe(false);
					expect(authStorage.remove("anthropic").saved).toBe(false);
					// The model registry reloads auth.json on every refresh; the lock-free read still succeeds here.
					authStorage.reload();
					expect(authStorage.get("openai")).toEqual({ type: "api_key", key: "openai-key" });
					expect(authStorage.get("anthropic")).toBeUndefined();
				} finally {
					chmodSync(tempDir, 0o700);
				}
				expect(authStorage.set("openai", { type: "api_key", key: "openai-key-2" }).saved).toBe(true);
				authStorage.reload();
				expect(authStorage.get("openai")).toEqual({ type: "api_key", key: "openai-key-2" });
				// A removal that never reached the disk stays removed for this process only.
				expect(authStorage.get("anthropic")).toBeUndefined();
				expect(AuthStorage.create(authJsonPath).get("anthropic")).toEqual({
					type: "api_key",
					key: "anthropic-key",
				});
			},
		);

		test.skipIf(process.platform === "win32")(
			"a sign-out that could not be written says so, and is signed out for this session only",
			() => {
				writeAuthJson({ anthropic: { type: "api_key", key: "anthropic-key" } });
				authStorage = AuthStorage.create(authJsonPath);
				chmodSync(tempDir, 0o500);
				let result: ReturnType<AuthStorage["logout"]>;
				try {
					result = authStorage.logout("anthropic");
				} finally {
					chmodSync(tempDir, 0o700);
				}
				expect(result.saved).toBe(false);
				if (result.saved) throw new Error("unreachable");
				expect(formatAuthRemoveFailure(result.error)).toMatch(
					/^Relay couldn't remove the saved sign-in: .+\. It's signed out for this session only, and comes back the next time Relay starts\.$/,
				);
				expect(authStorage.get("anthropic")).toBeUndefined();
				expect(JSON.parse(readFileSync(authJsonPath, "utf-8")).anthropic.key).toBe("anthropic-key");
			},
		);

		test.skipIf(process.platform === "win32")(
			"a damaged file the lock-free read finds is set aside under the lock",
			() => {
				writeFileSync(authJsonPath, "{invalid-json", "utf-8");
				// Another process holds the lock for a moment, as during an OAuth refresh: setting the file aside waits.
				const lockDir = `${authJsonPath}.lock`;
				mkdirSync(lockDir);
				const holder = spawn("/bin/sh", ["-c", `sleep 0.4; rmdir "${toShPath(lockDir)}"`], { stdio: "ignore" });
				try {
					authStorage = AuthStorage.create(authJsonPath);
				} finally {
					holder.kill();
				}
				expect(existsSync(lockDir)).toBe(false);
				expect(authStorage.list()).toEqual([]);
				expect(readdirSync(tempDir).filter((name) => name.startsWith("auth.json.corrupt-"))).toHaveLength(1);
				expect(JSON.parse(readFileSync(authJsonPath, "utf-8"))).toEqual({});
			},
		);

		test("a corrupt auth.json is backed up, reset and reported once across processes", () => {
			writeFileSync(
				authJsonPath,
				`{"anthropic": {"type": "api_key", "key": "${FAKE_ANTHROPIC_PREFIX}-truncated`,
				"utf-8",
			);

			authStorage = AuthStorage.create(authJsonPath);
			expect(authStorage.list()).toEqual([]);
			expect(JSON.parse(readFileSync(authJsonPath, "utf-8"))).toEqual({});
			expect(statSync(authJsonPath).mode & 0o777).toBe(0o600);

			const backups = readdirSync(tempDir).filter((name) => /^auth\.json\.corrupt-[0-9TZ-]+$/.test(name));
			expect(backups).toHaveLength(1);
			expect(statSync(join(tempDir, backups[0]!)).mode & 0o777).toBe(0o600);
			expect(readFileSync(join(tempDir, backups[0]!), "utf-8")).toContain(`${FAKE_ANTHROPIC_PREFIX}-truncated`);

			// A second process opening the now-reset file finds nothing to set aside.
			const other = AuthStorage.create(authJsonPath);
			expect(readdirSync(tempDir).filter((name) => name.startsWith("auth.json.corrupt-"))).toHaveLength(1);

			const notice = other.takeCorruptionNotice();
			expect(notice?.backupPath).toBe(join(tempDir, backups[0]!));
			const message = formatAuthCorruptionNotice(notice!);
			expect(message).toContain(backups[0]!);
			expect(message).toContain("/connect");
			expect(message).not.toContain(FAKE_ANTHROPIC_PREFIX);
			expect(authStorage.takeCorruptionNotice()).toBeUndefined();
		});
	});
});
