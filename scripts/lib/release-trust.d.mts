export interface TrustSigner {
	principal: string;
	key: string;
	note?: string;
}
export interface TrustFile {
	namespace: string;
	withdrawnNamespace: string;
	required: number;
	requireSignatureByDefault: boolean;
	checkWithdrawnByDefault: boolean;
	signers: TrustSigner[];
}
export interface CeilingsFile {
	maxUsdPerTask: number | null;
	maxMinutesPerTask: number;
	maxSubagentDepth: number | null;
	egress: null;
}
export const TRUST_FILE: string;
export const VERIFIER_FILE: string;
export const INSTALLER_FILE: string;
export const TRUST_MODULE_FILE: string;
export const CEILINGS_FILE: string;
export const CEILINGS_MODULE_FILE: string;
export const TRUST_BEGIN: string;
export const TRUST_END: string;
export const VERIFIER_BEGIN: string;
export const VERIFIER_END: string;
export function validateTrust(trust: unknown, options?: { allowSoftwareKeys?: boolean }): TrustFile;
export function allowedSignersLines(trust: TrustFile): string[];
export function installerTrustBlock(trust: TrustFile): string;
export function installerVerifierBlock(verifierSource: string): string;
export function syncInstaller(installerSource: string, trust: TrustFile, verifierSource: string): string;
export function trustModule(trust: TrustFile): string;
export function validateCeilings(ceilings: unknown): CeilingsFile;
export function manifestCeilings(ceilings: CeilingsFile): CeilingsFile;
export function ceilingsModule(ceilings: CeilingsFile): string;
