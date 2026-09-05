import { generateKeyPairSync } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findGitPaths } from "../../utils/git.js";
import { CI_AUDIENCE_DEFAULT, exchangeForAttestation, requestOidcToken } from "./oidc-client.js";
import { SERVER_KEYS } from "./server-keys.js";

/**
 * `relay ci auth` — trade this job's GitHub OIDC token for a short-lived
 * signing credential.
 *
 * WHY THIS LIVES IN THE AGENT'S BINARY. The console used to hand people
 * `relayevals ci auth`, a command for a binary the site no longer offers an
 * install for: a reader who ran the one install command and signed in had no
 * way to run the next instruction they were given. The command moved to the
 * binary the front door actually installs.
 *
 * WHAT IT DOES NOT DO, stated here so nobody has to discover it. It mints a
 * credential and writes it down; it does not verify anything. The files below
 * are consumed by the gate, which runs in CI from the Relay action. This
 * binary contains no verdict producer, so `relay ci auth` on a laptop is a
 * credential with nothing to sign.
 */

export type CiAuthOutcome =
	| {
			readonly kind: "authenticated";
			readonly credentialId: string;
			readonly expiresIn: number;
			readonly privateKeyPath: string;
			readonly attestationPath: string;
			readonly authorityKeyPath: string;
			readonly exitCode: 0;
	  }
	/** Not in a CI job that can request a token — usually a missing permission. */
	| { readonly kind: "no-oidc"; readonly detail: string; readonly exitCode: 30 }
	/** Reached the server and was refused, or could not reach it. */
	| { readonly kind: "refused"; readonly detail: string; readonly exitCode: 31 }
	/** A local precondition failed. Nothing was sent anywhere. */
	| { readonly kind: "unusable"; readonly detail: string; readonly exitCode: 32 };

export interface CiAuthInput {
	readonly server: string;
	/** Where credentials are written. Defaults to the runner's temp directory. */
	readonly outputDirectory?: string;
	/** The checkout, so the attestation lands where the verifier reads it. */
	readonly repositoryRoot?: string;
	readonly env?: NodeJS.ProcessEnv;
}

/**
 * The directory credentials are written to.
 *
 * RUNNER_TEMP is cleaned up by the runner between jobs, which is the property
 * we want: the key must not outlive the run it was minted for.
 */
export function credentialDirectory(env: NodeJS.ProcessEnv = process.env): string {
	const base = env.RUNNER_TEMP ?? env.TMPDIR ?? "/tmp";
	return path.join(base, "relay-ci");
}

/** The checkout this job is running in, or undefined outside one. */
export function repositoryRootFrom(cwd: string): string | undefined {
	try {
		return findGitPaths(cwd)?.repoDir;
	} catch {
		return undefined;
	}
}

export async function runCiAuth(input: CiAuthInput): Promise<CiAuthOutcome> {
	const env = input.env ?? process.env;

	/* THE AUTHORITY KEY IS CHECKED BEFORE ANYTHING IS SENT. The original writes
      `SERVER_KEYS[0]?.spkiPem ?? ""`, so an emptied array produces a zero-byte
      authority.pem, exit 0, and the words "authenticated" — and the failure
      surfaces much later as an unverifiable receipt. A credential whose
      authority we cannot name is not a credential. */
	const authorityKey = SERVER_KEYS[0]?.spkiPem;
	if (authorityKey === undefined || authorityKey.length === 0) {
		return {
			kind: "unusable",
			detail: "This build has no pinned server key, so a receipt it signs could not be verified.",
			exitCode: 32,
		};
	}

	/* THE KEYPAIR IS GENERATED FIRST, before anything is sent anywhere. The
      server is asked to vouch for a key that already exists rather than to
      issue one — an issued key would be a key someone else has held. */
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const publicKeySpki = publicKey.export({ format: "der", type: "spki" }).toString("base64");

	const audience = env.RELAY_CI_AUDIENCE ?? input.server ?? CI_AUDIENCE_DEFAULT;
	const requested = await requestOidcToken({ audience, env });
	if ("error" in requested) {
		return { kind: "no-oidc", detail: requested.error, exitCode: 30 };
	}

	const exchanged = await exchangeForAttestation({
		server: input.server,
		token: requested.token,
		publicKeySpki,
	});
	if ("error" in exchanged) {
		return { kind: "refused", detail: exchanged.error, exitCode: 31 };
	}

	const directory = input.outputDirectory ?? credentialDirectory(env);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	try {
		chmodSync(directory, 0o700);
	} catch {
		// Filesystems without POSIX modes. The 0600 write below still applies.
	}

	/* `producer.pem` IS A CONTRACT, NOT A FILENAME. The gate's `setup --profile
      ci` is pointed at this exact path by the action, so renaming it breaks a
      workflow rather than a test. */
	const privateKeyPath = path.join(directory, "producer.pem");
	writeFileSync(privateKeyPath, privateKey.export({ format: "pem", type: "pkcs8" }).toString(), { mode: 0o600 });
	try {
		chmodSync(privateKeyPath, 0o600);
	} catch {
		// As above.
	}

	const attestationPath = path.join(directory, "attestation.json");
	writeFileSync(attestationPath, `${JSON.stringify(exchanged.attestation, null, 2)}\n`, { mode: 0o600 });

	/* The org baseline, cached into the workspace so the gate can enforce it
      with NO NETWORK. Best-effort on purpose: a gate with no baseline enforces
      the repository policy alone, which is correct for a team that has
      published none. */
	if (input.repositoryRoot !== undefined && exchanged.orgPolicy !== undefined) {
		try {
			mkdirSync(path.join(input.repositoryRoot, ".relay"), { recursive: true, mode: 0o755 });
			writeFileSync(
				path.join(input.repositoryRoot, ".relay", "org-policy.json"),
				`${JSON.stringify(exchanged.orgPolicy, null, 2)}\n`,
				{ mode: 0o644 },
			);
		} catch {
			// See above: an absent baseline is a supported state, not a failure.
		}
	}

	/* AND INTO THE REPOSITORY, where the verifier looks. An attestation is
      meaningful only alongside the receipts it vouches for, and those are
      produced in this same job, in this workspace — writing it only to the
      runner's temp directory would leave every CI receipt unverifiable by the
      step that has to check it.

      Best-effort: `ci auth` may legitimately run before a checkout, or outside
      a repository entirely, and neither is a reason to fail. */
	if (input.repositoryRoot !== undefined) {
		try {
			const repoDirectory = path.join(input.repositoryRoot, ".relay", "attestations");
			mkdirSync(repoDirectory, { recursive: true, mode: 0o755 });
			writeFileSync(
				path.join(repoDirectory, `${exchanged.credentialId}.json`),
				`${JSON.stringify(exchanged.attestation, null, 2)}\n`,
				{ mode: 0o644 },
			);
		} catch {
			// The temp copy above still exists; a workflow can place it by hand.
		}
	}

	/* The AUTHORITY for a CI receipt is the server that signed the attestation,
      so the next step is handed the pinned server key rather than a second key
      somebody would have to manage. */
	const authorityKeyPath = path.join(directory, "authority.pem");
	writeFileSync(authorityKeyPath, authorityKey, { mode: 0o644 });

	return {
		kind: "authenticated",
		credentialId: exchanged.credentialId,
		expiresIn: exchanged.expiresIn,
		privateKeyPath,
		attestationPath,
		authorityKeyPath,
		exitCode: 0,
	};
}

/** One `key<<EOF ... EOF` block, which is the only form a value may not escape. */
function heredoc(key: string, value: string): string {
	const delimiter = `RELAY_CI_${key.toUpperCase().replace(/[^A-Z0-9]/gu, "_")}_EOF`;
	return `${key}<<${delimiter}\n${value}\n${delimiter}\n`;
}

/**
 * GitHub Actions step outputs, when running inside one.
 *
 * Written to $GITHUB_OUTPUT rather than printed, so the next step consumes
 * PATHS from the runner rather than a person copying them — and so the key
 * itself never appears in a log.
 *
 * THE HEREDOC FORM, NOT `key=value`. The values are filesystem paths and the
 * output directory is user-controlled, so a directory name containing a
 * newline injects arbitrary step outputs into the job. The original writes
 * bare `key=value` lines with no escaping at all.
 */
export function writeStepOutputs(input: {
	readonly outcome: Extract<CiAuthOutcome, { kind: "authenticated" }>;
	readonly env?: NodeJS.ProcessEnv;
}): boolean {
	const file = (input.env ?? process.env).GITHUB_OUTPUT;
	if (file === undefined || file.length === 0) return false;
	try {
		appendFileSync(
			file,
			[
				heredoc("producer-key", input.outcome.privateKeyPath),
				heredoc("attestation", input.outcome.attestationPath),
				heredoc("authority-key", input.outcome.authorityKeyPath),
				heredoc("credential-id", input.outcome.credentialId),
			].join(""),
		);
		return true;
	} catch {
		return false;
	}
}
