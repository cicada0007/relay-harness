import type { TrustFile } from "./release-trust.mjs";

export const SIGNATURE_SUFFIX: string;
export const TRUST_FILE: string;
export function findSshKeygen(options?: {
	env?: Record<string, string | undefined>;
	platform?: string;
	exists?: (path: string) => boolean;
}): string;
export function readTrust(file: string, options?: { allowSoftwareKeys?: boolean }): TrustFile;
export function signWithKey(input: {
	sshKeygen?: string;
	keyFile: string;
	namespace: string;
	file: string;
	stdio?: "inherit" | "ignore" | "pipe";
}): string;
export function addSignature(bundle: string, armored: string): string;
export function appendSignatures(file: string, armored: string): number;
export function checkSignatureFile(
	file: string,
	trust: TrustFile,
	namespace?: string,
): { verified: true; principals: string[] } | { verified: false; principals: string[]; reason: string };
export function describeSigners(trust: TrustFile): string;
export function namespaceFor(file: string, trust: TrustFile): string;
