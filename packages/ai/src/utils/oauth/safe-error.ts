/**
 * Error text a sign-in may throw.
 *
 * A token endpoint's reply carries an access token, a refresh token and sometimes an id token, and a sign-in's error
 * message ends up in the terminal, the panel and pasted bug reports. So a failed token request is described by its
 * HTTP status and the provider's own error code and message, never by its body. Even those two are scrubbed of
 * anything shaped like a credential, because a provider that echoes what it was sent would otherwise hand the
 * refresh token straight back into the message.
 */

const REDACTED = "[redacted]";
const MAX_MESSAGE_LENGTH = 200;
// A JSON Web Token (an id token, or an access token that is one) and any long unbroken run of token characters.
// No word in an error message is 32 letters long; every access token, refresh token and code is.
const JWT_PATTERN = /eyJ[\w-]*\.[\w-]*\.[\w-]*/g;
const OPAQUE_TOKEN_PATTERN = /[A-Za-z0-9_-]{32,}/g;
const ERROR_CODE_PATTERN = /^[\w.:-]{1,64}$/;

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

/** `text` with the values we sent and anything that looks like a token replaced, on one line and kept short. */
export function scrubSecrets(text: string, sent: readonly string[] = []): string {
	let scrubbed = text;
	for (const secret of sent) {
		// A short value (a grant type, an empty string) is not a secret and would wreck the message.
		if (secret.length >= 8) scrubbed = scrubbed.split(secret).join(REDACTED);
	}
	scrubbed = scrubbed.replace(JWT_PATTERN, REDACTED).replace(OPAQUE_TOKEN_PATTERN, REDACTED);
	scrubbed = scrubbed.replace(/\s+/g, " ").trim();
	return scrubbed.length > MAX_MESSAGE_LENGTH ? `${scrubbed.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : scrubbed;
}

/**
 * The provider's error code and message from a failed token request's body, as `code: message`, or undefined when
 * the body holds neither. Understands the OAuth shape (`error`, `error_description`), the API shape
 * (`error: { type | code, message }`) and a bare `message`. The rest of the body is never read.
 */
export function describeProviderError(body: string, sent: readonly string[] = []): string | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		// Not JSON (an HTML error page, a proxy's text): nothing in it can be trusted to be safe.
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;

	const record = parsed as Record<string, unknown>;
	let code: string | undefined;
	let message: string | undefined;
	if (typeof record.error === "string") {
		code = record.error;
		message = nonEmptyString(record.error_description) ?? nonEmptyString(record.message);
	} else if (record.error && typeof record.error === "object") {
		const error = record.error as Record<string, unknown>;
		code = nonEmptyString(error.code) ?? nonEmptyString(error.type);
		message = nonEmptyString(error.message) ?? nonEmptyString(error.error_description);
	} else {
		code = nonEmptyString(record.code);
		message = nonEmptyString(record.message) ?? nonEmptyString(record.error_description);
	}

	const safeCode = code && ERROR_CODE_PATTERN.test(code) ? scrubSecrets(code, sent) : undefined;
	const safeMessage = message ? scrubSecrets(message, sent) : undefined;
	if (safeCode && safeMessage) return `${safeCode}: ${safeMessage}`;
	return safeCode ?? safeMessage;
}
