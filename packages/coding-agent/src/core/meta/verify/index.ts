/**
 * The meta-harness verifier (D-99): checks every finished attempt and picks the proven one, or none. Behind
 * RELAY_META_VERIFY; see `verify.ts` for what it does and `switch.ts` for the switch.
 */

export { VerifyBudget, worstCallUsd } from "./budget.js";
export type { CheckMachineInfo } from "./context.js";
export {
	INTEGRITY_CHECK_NAME,
	type IntegrityAllowance,
	integrityCheck,
	integrityWords,
	isTestPath,
	testTouches,
} from "./integrity.js";
export {
	type Approval,
	CI_GRACE_MS,
	type CiState,
	type CiStatus,
	checkProofLevel,
	type GitHubSource,
	type Level,
	type LevelledPublisher,
	levelGaps,
	levelOf,
	type ProofLevelRecord,
	proofLevelFile,
	readApproval,
	readCiStatus,
	readProofLevel,
	refreshProofLevels,
	saveProofLevel,
	watchProofLevel,
	withProofLevels,
} from "./levels.js";
export { ACTIONS_NOTE, checkEstimateUsd, OWN_COMMAND_NOTE, verifierMachine } from "./machine.js";
export {
	ATTEMPT_BUDGET_CHARS,
	PICK_SYSTEM_PROMPT,
	patchEvidence,
	showOrder,
	stepsFromClaudeStream,
	stepsFromRelaySession,
	stepsFromTrajectory,
	workLog,
} from "./pick.js";
export { clearProof, proofFile, proofForPullRequest, readProof, renderProof, saveProof } from "./proof.js";
export { repairSendBackText } from "./repair.js";
export { reproducingTestName } from "./reproduce.js";
export { provenWords, REQUEST_CHECK_NAME, requestCheck, requirementsProofOf } from "./request.js";
export { crossReview, type ReviewerFor, type ReviewResult, type Vendor, vendorReviewers } from "./review.js";
export { META_VERIFY_DEFAULT, META_VERIFY_ENV, metaVerifyEnabled, verifierModel, verifyRules } from "./switch.js";
export {
	createVerify,
	projectGates,
	type RepairAttempt,
	stripNoise,
	type VerifyOptions,
	verifyPart,
} from "./verify.js";
