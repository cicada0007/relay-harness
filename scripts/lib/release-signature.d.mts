export const REASONS: Readonly<Record<"unreadable" | "unknownKey" | "mismatch" | "namespace" | "touch", string>>;
export interface AllowedSigner {
	principal: string;
	keyType: string;
	blob: Buffer;
	namespaces?: string[];
}
export function parseAllowedSigners(text: string): AllowedSigner[];
export function splitSignatureBundle(text: string): string[];
export function parseSshSignature(armored: string): {
	publicKey: Buffer;
	namespace: string;
	reserved: Buffer;
	hashAlgorithm: string;
	signature: Buffer;
};
export function verifySshSignature(
	message: Buffer,
	armored: string,
	signers: readonly AllowedSigner[],
	namespace: string,
): { ok: true; principal: string } | { ok: false; reason: string };
export function verifyReleaseSignatures(input: {
	message: Buffer;
	bundle: string;
	allowedSigners: string | readonly AllowedSigner[];
	namespace: string;
	required: number;
}): { verified: true; principals: string[] } | { verified: false; principals: string[]; reason: string };
