import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, ThinkingLevel } from "@relay/agent-core";
import {
	type Api,
	type AssistantMessage,
	getLogger,
	type ImageContent,
	type Message,
	type Model,
	RELAY_MODELS_DEFAULT_SLUG,
	RELAY_MODELS_PROVIDER,
	type ServiceTier,
	supportsFastMode,
	type ToolCall,
} from "@relay/ai";
import { BUILTIN_MCP_CATALOG, createMcpOAuthProvider } from "@relay/ai/mcp";
import { registerOAuthProvider } from "@relay/ai/oauth";
import type {
	AutocompleteItem,
	AutocompleteProvider,
	EditorComponent,
	Keybinding,
	KeyId,
	MarkdownTheme,
	OverlayHandle,
	OverlayOptions,
	SlashCommand,
} from "@relay/tui";
import {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	Loader,
	type LoaderIndicatorOptions,
	Markdown,
	matchesKey,
	motionClock,
	ProcessTerminal,
	Spacer,
	STALL_AFTER_MS,
	setKeybindings,
	Text,
	TruncatedText,
	TUI,
	truncateToWidth,
	visibleWidth,
} from "@relay/tui";
import { spawn, spawnSync } from "child_process";
import {
	buildDaemonUpdateRestartReport,
	launchDaemonUpdateRestartCoordinator,
	resolveDaemonUpdateRestartSocketPath,
} from "../../cli/daemon-update-restart.js";
import { runMeCommand } from "../../cli/me-command.js";
import { createCliSubprocessLaunchSpec } from "../../cli/subprocess-launch.js";
import { queueTaskPorts } from "../../cli/task-ports.js";
import type { TaskBoard } from "../../cli/task-verbs.js";
import { runTaskVerb, splitSlashArgs, type TaskVerb } from "../../cli/task-verbs.js";
import {
	APP_NAME,
	getAgentDir,
	getAgentTracesLogPath,
	getDebugLogPath,
	getLogsDir,
	getSessionsDir,
	getShareViewerUrl,
	SELF_UPDATE_INTERACTIVE_CHILD_ENV,
	SELF_UPDATE_NOT_ATTEMPTED_EXIT_CODE,
	VERSION,
} from "../../config.js";
import {
	AGENT_MESSAGE_RECEIVED_PREVIEW_LABEL,
	isAgentSessionMessage,
	startsAgentRun,
} from "../../core/agent-messages.js";
import {
	type AgentTracePreviewResult,
	type AgentTraceUploadAllResult,
	type AgentTraceUploadResult,
	getRelayTraceCredential,
	previewAgentTraceFile,
	resolveRelayTracesBaseUrl,
	uploadAgentTraceFile,
	uploadAllAgentTraces,
} from "../../core/agent-traces.js";
import {
	formatNoModelsAvailableMessage,
	isNoModelsAvailableMessage,
	RELAY_MODELS_READY_LINE,
} from "../../core/auth-guidance.js";
import { formatAuthCorruptionNotice, formatAuthRemoveFailure } from "../../core/auth-storage.js";
import { CLAUDE_PLAN_NOTICE } from "../../core/claude-plan/auth.js";
import {
	adoptClaudePlanModels,
	anthropicSignInRemovedNotice,
	claudePlanSwitchQuestion,
	describeClaudePlanSwitchRemap,
	readExistingClaudePlanLogin,
	remapAfterClaudePlanSwitch,
	takeAnthropicSignInRemovedMoment,
} from "../../core/claude-plan/migrate.js";
import { CLAUDE_PLAN_PROVIDER, isClaudePlanActive } from "../../core/claude-plan/provider.js";
import { claudePlanModelLabel, pickClaudePlanModel } from "../../core/claude-plan/remap.js";
import { CLAUDE_PLAN_COST_LABEL, isClaudePlanModel } from "../../core/claude-plan/unattended.js";
import { chatLearnedLine, learnFromChat } from "../../core/client/chat.js";
import { clientModelEnabled } from "../../core/client/switch.js";
import { checkMcpServer } from "../../core/connections/mcp-probe.js";
import { type ConnectionNotice, type NoticeWatcher, watchNotices } from "../../core/connections/notices.js";
import { firstRunStepCode } from "../../core/counts/codes.js";
import {
	countBlocked,
	countFirstRunEnd,
	countFirstRunStep,
	flushUsageCountsBeforeExit,
	markCountsNoticeShown,
	pendingCountsNotice,
} from "../../core/counts/sender.js";
import {
	type AgentCronJob,
	type AgentHeartbeatManagementAction,
	DEFAULT_HEARTBEAT_DELIVERY_MODE,
	parseHeartbeatCommand,
} from "../../core/cron-jobs.js";
import type {
	AutocompleteProviderFactory,
	ContextUsage,
	EditorFactory,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionRunner,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
} from "../../core/extensions/index.js";
import { nudgeRemoteSync } from "../../core/fleet/nudge.js";
import { FooterDataProvider, type ReadonlyFooterDataProvider } from "../../core/footer-data-provider.js";
import {
	claudeLoginOnThisComputer,
	codexLoginExists,
	type FoundAi,
	findExistingAi,
	foundAiName,
} from "../../core/found-ai.js";
import {
	BACKGROUND_SERVICE_RECONNECTED,
	BACKGROUND_SERVICE_RECONNECTING,
	chatConnectionClosedMessage,
	errorLine,
	plainFailure,
} from "../../core/friendly-errors.js";
import { emptyGoalState, formatGoalUsage, GOAL_CONTEXT_PREVIEW_LABEL, type GoalState } from "../../core/goals.js";
import { ensureKernelPython } from "../../core/kernel/bootstrap.js";
import type { KernelSentAgentMessage } from "../../core/kernel/index.js";
import { type AppKeybinding, KeybindingsManager } from "../../core/keybindings.js";
import { runMcpManagementCommand } from "../../core/mcp/mcp-command.js";
import {
	bashOutputToText,
	COMPACTION_OUTCOME_CUSTOM_TYPE,
	type CustomMessage,
	createHeartbeatPromptMessage,
	HEARTBEAT_PROMPT_PREVIEW_LABEL,
	isCompactionOutcomeMessage,
	isRefinementOutcomeMessage,
	isSessionSlashCommandMessage,
	isSessionSlashCommandResultMessage,
	REFINEMENT_OUTCOME_CUSTOM_TYPE,
	SESSION_SLASH_COMMAND_CUSTOM_TYPE,
	SESSION_SLASH_COMMAND_RESULT_CUSTOM_TYPE,
} from "../../core/messages.js";
import { findOnPath } from "../../core/meta/router/harnesses.js";
import { takeLearnedNote } from "../../core/meta/router/note.js";
import { metaRouterEnabled } from "../../core/meta/router/switch.js";
import { getModelCatalogCachePath, type ModelCatalogUpdater } from "../../core/model-catalog-cache.js";
import { catalogUnavailableReason, describeUnavailableModel } from "../../core/model-registry.js";
import { findExactModelReferenceMatch, resolveModelScopeFromModels } from "../../core/model-resolver.js";
import { parseNewSessionCommand } from "../../core/new-session-command.js";
import { disposeNotifyHub, formatWindowTitle, getNotifyHub, installNotifyHub } from "../../core/notify/index.js";
import { isPlanModel } from "../../core/plan-usage/budget.js";
import { latestCodexReading } from "../../core/plan-usage/codex.js";
import { planReadingsNow } from "../../core/plan-usage/readings.js";
import { type CloudTime, cloudTimeSegment, formatPlanMeter, type MeterRole } from "../../core/plan-usage/status.js";
import { PlanUsageStore, setPlanUsageSink } from "../../core/plan-usage/store.js";
import { creditsWords, usdWords } from "../../core/plan-usage/words.js";
import { parseCommandArgs } from "../../core/prompt-templates.js";
import { checkProviderConnection } from "../../core/provider-check.js";
import { startUnattendedRun } from "../../core/queue/control.js";
import { readOrgPolicy, writeOrgPolicy, writeSpendCeilings } from "../../core/queue/policy.js";
import type { DeviceLoginPorts, DeviceLoginReason, SignInProvider } from "../../core/relay-account/device-login.js";
import { describeRelayLogout, logOutOfRelay } from "../../core/relay-account/logout.js";
import { firstName, greetingName } from "../../core/relay-account/name.js";
import { cachedPlan } from "../../core/relay-account/plan.js";
import { signInFirstEnabled } from "../../core/relay-account/sign-in-first.js";
import { resolveRelayAccountStatus } from "../../core/relay-account/status.js";
import {
	isRelayAccountLinked,
	loadRelayAccount,
	type RelayAccount,
	takeRelaySignInExpiryNotice,
} from "../../core/relay-account/store.js";
import {
	RELAY_SIGN_IN_EXPIRED_NOTICE,
	type RelayAccountStatus,
	USAGE_REPORT_CONTENTS,
} from "../../core/relay-account/summary.js";
import {
	type CreditsState,
	cachedCredits,
	isRunningLow,
	refreshCredits,
	takeWelcomeBonus,
} from "../../core/relay-credits/credits.js";
import { isRelayModelProvider } from "../../core/relay-credits/gateway.js";
import { relayEffortUnavailableLine } from "../../core/relay-models/registry.js";
import {
	type RelayModelsReadiness,
	relayModelsKnownOn,
	relayModelsReadiness,
	relayModelsState,
} from "../../core/relay-models/roster.js";
import { ChatScreen, type ChatScreenFlags } from "../../core/screen/chat-screen.js";
import { formatMissingSessionCwdPrompt, MissingSessionCwdError } from "../../core/session-cwd.js";
import { SessionImportFileNotFoundError } from "../../core/session-import-errors.js";
import { resolveSessionPath, SessionSelectorError, SessionSelectorNotFoundError } from "../../core/session-resolver.js";
import type { ThinkingDisplay } from "../../core/settings-manager.js";
import { takeUnshownResourceWarnings } from "../../core/shown-resource-warnings.js";
import { parseSkillBlock } from "../../core/skill-blocks.js";
import {
	BUILTIN_SLASH_COMMAND_ALIAS_ROWS,
	builtinSlashCommandTakesArgument,
	getDisplayedBuiltinSlashCommands,
	getSlashCommandHelp,
	isBuiltinSlashCommandName,
	parseSlashCommand,
	resolveSlashCommand,
	SLASH_COMMAND_GROUPS,
	SLASH_COMMAND_SURFACE,
	TASK_SLASH_COMMAND_NAMES,
} from "../../core/slash-commands.js";
import { divertStrayStderr } from "../../core/stray-output.js";
import { finishedFile, finishedOf, finishedOffBoard, noteFinished, readFinished } from "../../core/tasks/finished.js";
import type { TaskView } from "../../core/tasks/view.js";
import {
	captureAgentCommandUsed,
	captureOnboardingCompleted,
	type TelemetryOnboardingOutcome,
} from "../../core/telemetry.js";
import { thinkingOffUnavailableMessage } from "../../core/thinking-levels.js";
import { type TruncationResult, truncateTail } from "../../core/tools/truncate.js";
import { isSelfUpdateSource } from "../../package-manager-cli.js";
import { RELAY_MARK } from "../../themes/relay-mark.js";
import { getChangelogPath, parseChangelog } from "../../utils/changelog.js";
import { copyToClipboard, describeCopy } from "../../utils/clipboard.js";
import { readClipboardImage } from "../../utils/clipboard-image.js";
import { copyDeviceCode } from "../../utils/device-code-clipboard.js";
import { findGitPaths, parseGitUrl } from "../../utils/git.js";
import { detectNoBrowser, type NoBrowser } from "../../utils/headless.js";
import { resizeImage } from "../../utils/image-resize.js";
import { openUrl } from "../../utils/open-url.js";
import { getCwdRelativePath } from "../../utils/paths.js";
import { killTrackedDetachedChildren } from "../../utils/shell.js";
import { ensureTool, ensureToolWithStatus, formatMissingRipgrepMessage } from "../../utils/tools-manager.js";
import { checkForNewPiVersion } from "../../utils/version-check.js";
import {
	checkWithdrawnVersion,
	WITHDRAWN_REFRESH_INTERVAL_MS,
	type WithdrawnCheck,
	withdrawnCheckEnabled,
} from "../../utils/withdrawn-versions.js";
import type {
	AgentConnection,
	AgentConnectionCatalogModel,
	AgentConnectionExtensionUiRequest,
	AgentConnectionExtensionUiResponse,
	AgentConnectionHeartbeat,
	AgentConnectionModel,
	AgentConnectionModelCatalog,
	AgentConnectionQueuedMessageMutationStatus,
	AgentConnectionQueueState,
	AgentConnectionResourceDiagnostic,
	AgentConnectionResourceSnapshot,
	AgentConnectionRlmChildAgentSnapshot,
	AgentConnectionSessionContext,
	AgentConnectionSessionEvent,
	AgentConnectionSessionTreeNode,
	AgentConnectionSideQuestionEvent,
	AgentConnectionSlashCommand,
	AgentConnectionSnapshot,
	AgentConnectionSourceInfo,
	AgentConnectionState,
	AgentConnectionToolDefinition,
} from "../agent-connection/index.js";
import { AgentConnectionPromptAdmissionError } from "../agent-connection/index.js";
import type { SessionSummary } from "../daemon/daemon-session-list.js";
import { getModelArgumentCompletions } from "../model-autocomplete.js";
import {
	checkForPackageUpdates,
	checkTmuxKeyboardSetup,
	formatPackageUpdateNotice,
	formatUpdateAvailableNotice,
	formatWithdrawnListWarning,
	formatWithdrawnNotice,
	shouldShowUpdateHint,
} from "../shared/startup-notices.js";
import { AGENT_ACTIVITY_LABELS, AgentActivityTracker } from "./agent-activity.js";
import {
	type AuthenticationResult,
	getAnthropicSubscriptionTokenWarning,
	noBrowserLead,
	noBrowserSubtitle,
	ProviderAuthFlows,
} from "./auth-flows.js";
import { type AutoSetupChat, autoSetupDoneLines, decideAutoAi } from "./auto-setup.js";
import { AgentMessageComponent } from "./components/agent-message.js";
import { detachNoteGivenOnExit } from "./components/arm-blocks.js";
import { AssistantMessageComponent } from "./components/assistant-message.js";
import { BashExecutionComponent } from "./components/bash-execution.js";
import { BorderedLoader } from "./components/bordered-loader.js";
import { BranchSummaryMessageComponent } from "./components/branch-summary-message.js";
import { type FullPaneOverlayOptions, showFullPaneOverlay } from "./components/centered-overlay.js";
import { ChatBanner, type HeaderAgent, welcomeKind, whatsNewLines } from "./components/chat-header.js";
import {
	type ChatAgentEvent,
	ChatSurface,
	type ChatSurfaceHost,
	type KeyContext,
	LiveRegionComponent,
} from "./components/chat-surface.js";
import { CHAT_SURFACE_PARTS } from "./components/chat-surface-parts.js";
import {
	agentModelChoices,
	bareVerbLine,
	type LoginTarget,
	type LogoutTarget,
	listPastChats,
	loginRows,
	logoutRows,
	type ModelTarget,
	machineLines,
	matchAgentModel,
	modelRows,
	modelTargetCompletions,
	type PastChat,
	resumeCompletions,
	resumeRows,
	type SignInState,
	type SignIns,
	taskCompletions,
	VERBS_NEEDING_A_TASK,
} from "./components/command-set.js";
import {
	CompactionOutcomeMessageComponent,
	MalformedCompactionOutcomeMessageComponent,
} from "./components/compaction-outcome-message.js";
import { CompactionSummaryMessageComponent } from "./components/compaction-summary-message.js";
import { ConfigurationMenuComponent, type ConfigurationMenuTab } from "./components/configuration-menu.js";
import { formatContextTree } from "./components/context-tree-format.js";
import { isCompactAgentMessageNeighbor } from "./components/conversation-components.js";
import type { CountdownTimer } from "./components/countdown-timer.js";
import { noteRelaySignIn } from "./components/credits-part.js";
import { CustomEditor, promptPlaceholder } from "./components/custom-editor.js";
import { CustomMessageComponent } from "./components/custom-message.js";
import { DynamicBorder } from "./components/dynamic-border.js";
import { type FileChangeSummary, mergeTurnFileChanges } from "./components/edit-summary.js";
import { ExtensionEditorComponent } from "./components/extension-editor.js";
import { ExtensionInputComponent } from "./components/extension-input.js";
import { ExtensionSelectorComponent } from "./components/extension-selector.js";
import { FEATURE_HINT_ANIMATION_INTERVAL_MS, FeatureHintComponent } from "./components/feature-hint.js";
import { FooterComponent } from "./components/footer.js";
import { formatClockDuration } from "./components/format-duration.js";
import { HeartbeatManagerComponent } from "./components/heartbeat-manager.js";
import { homePart } from "./components/home-block.js";
import { historyOf, rowLabel } from "./components/home-render.js";
import { readSeen, writeSeen } from "./components/home-seen.js";
import { readHomeSuggestions } from "./components/home-suggestions.js";
import { InjectedPromptMessageComponent, isInjectedPromptMessage } from "./components/injected-prompt-message.js";
import { formatKeyText, keyHint, keyText, rawKeyHint } from "./components/keybinding-hints.js";
import { MenuList, MenuPanel, MenuRow } from "./components/menu-panel.js";
import { createMermaidMarkdownTransform } from "./components/mermaid.js";
import type { AuthSelectorProvider } from "./components/oauth-selector.js";
import { OnboardingMenuComponent, type PickerRelayModels } from "./components/onboarding-menu.js";
import { chatOverlayPorts } from "./components/overlay-ports.js";
import { openTaskOverlay } from "./components/overlays-part.js";
import { providerRetryHub } from "./components/provider-retry.js";
import {
	MalformedRefinementOutcomeMessageComponent,
	RefinementOutcomeMessageComponent,
} from "./components/refinement-outcome-message.js";
import {
	type RelaySignInAction,
	RelaySignInComponent,
	type RelaySignInState,
	SIGN_IN_WAYS,
} from "./components/relay-sign-in.js";
import { ScopedModelsSelectorComponent } from "./components/scoped-models-selector.js";
import { SettingsSelectorComponent } from "./components/settings-selector.js";
import { SideQuestionComponent } from "./components/side-question.js";
import { SkillInvocationMessageComponent } from "./components/skill-invocation-message.js";
import {
	isLeadingSlashCommand,
	SlashCommandMessageComponent,
	styleSlashCommandText,
} from "./components/slash-command-message.js";
import { SlashCommandResultMessageComponent } from "./components/slash-command-result-message.js";
import { StatusLineComponent, taskCounts } from "./components/status-line.js";
import {
	countDirectSubagentStatuses,
	countRosterSubagentStatuses,
	SubagentSummaryLine,
	subagentRowsFromRoster,
	subagentRowsFromSnapshots,
} from "./components/subagent-summary-line.js";
import { ThinkingSelectorComponent } from "./components/thinking-selector.js";
import {
	selectLatestToolExpandHint,
	ToolExecutionComponent,
	type ToolExecutionDefinition,
} from "./components/tool-execution.js";
import { TreeSelectorComponent } from "./components/tree-selector.js";
import {
	flattenExpandableChildren,
	summarizeTurnLabel,
	TurnFoldComponent,
	type TurnFoldStats,
} from "./components/turn-fold.js";
import { UserMessageComponent } from "./components/user-message.js";
import { UserMessageSelectorComponent } from "./components/user-message-selector.js";
import { USER_PROMPT_PREFIX } from "./components/user-row.js";
import { findSessionToContinue, formatLastChat } from "./continue-hint.js";
import { CtrlCLadder, LADDER_ARM_MS } from "./control/ctrl-c-ladder.js";
import { exitLines, runningAgents } from "./control/exit-words.js";
import { INTERRUPTED_WORDS } from "./control/interrupted.js";
import { FeatureHintDeck } from "./feature-hints.js";
import { FirstTaskController } from "./first-task.js";
import { scopeHeartbeatsToSession } from "./heartbeat-scope.js";
import {
	collectMarkedImages,
	evictImagesToBudget,
	formatImageMarker,
	imageMarkerIds,
	remapImageMarkers,
} from "./image-markers.js";
import type {
	InteractiveModeLocalSessionHost,
	InteractiveModeLocalToolRendererDefinition,
	InteractiveModeUiServices,
} from "./interactive-mode-services.js";
import { isOnboardingModelReady, type OnboardingStartupState, shouldRunOnboarding } from "./onboarding.js";
import {
	AGENT_NAMES,
	AGENT_PACKAGES,
	type AgentName,
	defaultAgentsPorts,
	needsNodeMessage,
	npmNotFound,
	type OnboardingAgentsPorts,
} from "./onboarding-agents.js";
import { firstTaskPlaceholder, signedInLine } from "./onboarding-canvas.js";
import { displayPath, readRepo } from "./onboarding-repo.js";
import { motionFromEnv } from "./onboarding-stepper.js";
import {
	FIRST_RUN_SPEND_CAP,
	firstRunPutOffLine,
	getConnectProviderOptions,
	getRecommendedModels,
	type MoneyMode,
	type OnboardingFlowOutcome,
	type OnboardingStep,
	onboardingSteps,
	proposedSpendCap,
	resumeOnboardingStep,
	statusMoneyMode,
} from "./onboarding-steps.js";
import type { ClientPromptStashStore, PromptStash, PromptStashState } from "./prompt-stash-state.js";
import { PythonWarmup } from "./python-ready.js";
import { QueueSelection, type QueueSelectionItem } from "./queue-selection.js";
import { RelaySignInDriver } from "./relay-sign-in-flow.js";
import { statusMoneyWords } from "./relay-spend-status.js";
import { setRelayWelcome } from "./relay-welcome.js";
import { backInWords, cannotOpenWords, savedChatInfo, setBrokenChatAside } from "./resume-words.js";
import { markShown, shownBefore, takeOnce } from "./shown-once.js";
import { SpendGateController } from "./spend-gate.js";
import { resolveDisplayOptions } from "./theme/display.js";
import {
	applyDisplayOptions,
	getAvailableThemes,
	getAvailableThemesWithPaths,
	getEditorTheme,
	getMarkdownTheme,
	getPromptEditorTheme,
	getThemeByName,
	initTheme,
	onThemeChange,
	setRegisteredThemes,
	setTheme,
	setThemeInstance,
	stopThemeWatcher,
	Theme,
	type ThemeColor,
	theme,
} from "./theme/theme.js";
import { setWorkingPulseFrame } from "./theme/working-icon.js";

interface Expandable {
	setExpanded(expanded: boolean): void;
}

interface PendingToolCallRenderInput {
	id: string;
	name: string;
	arguments: ToolCall["arguments"];
}

const HEARTBEAT_LEGACY_PROMPT_MIN_TOLERANCE_MS = 15_000;
const HEARTBEAT_LEGACY_PROMPT_MAX_TOLERANCE_MS = 120_000;
const MODEL_CATALOG_REFRESH_TTL_MS = 60_000;
const FEATURE_HINT_DELAY_MS = 5_000;
/** The busy line shows how long a reply has taken only once it has taken this long (spec §1.6). */
const WORKING_ELAPSED_AFTER_MS = 5_000;
/** D-107: how often the plan meter looks at Codex's newest session file. */
const PLAN_USAGE_REFRESH_MS = 60_000;
/** C01: whether this process's chats open with the welcome banner, decided by the first one. */
let processWelcome: { kind: ReturnType<typeof welcomeKind> } | undefined;

/** C-a: how often the chat reads this repository's tasks again for the Home block and the status line. */
const TASK_BOARD_REFRESH_MS = 3_000;
/** How often the status line reads again whether Relay's models are on, when the registry says off. */
const RELAY_MODELS_STATUS_READ_MS = 5_000;
/** The plan whose reading the meter shows, for a chat model that runs on one. */
const PLAN_READING_OF: Readonly<Record<string, string | undefined>> = {
	"claude-plan": "claude",
	"openai-codex": "codex",
};
/** The plan meter's and the cloud time's colours, in the theme's roles. */
const METER_ROLES: Record<MeterRole, "dim" | "muted" | "warning" | "error" | "text"> = {
	quiet: "muted",
	warn: "warning",
	alert: "error",
	dim: "dim",
	bright: "text",
};
const PROMPT_DRAFT_SAVE_DELAY_MS = 300;

export const START_HINTS = [
	'Try "refactor @<filepath>"',
	'Try "fix bugs in @<filepath>"',
	'Try "add tests for @<filepath>"',
	'Try "explain how @<filepath> works"',
	'Try "improve performance in @<filepath>"',
] as const;

export function getRandomStartHint(random = Math.random): (typeof START_HINTS)[number] {
	return START_HINTS[Math.floor(random() * START_HINTS.length)] ?? START_HINTS[0];
}

function isLabeledQueuedPreview(message: string): boolean {
	return (
		message.startsWith(`${HEARTBEAT_PROMPT_PREVIEW_LABEL}: `) ||
		message.startsWith(`${GOAL_CONTEXT_PREVIEW_LABEL}: `) ||
		message.startsWith(`${AGENT_MESSAGE_RECEIVED_PREVIEW_LABEL}: `)
	);
}

export function formatQueuedMessagePreview(message: string, label: "Steering" | "Follow-up"): string {
	return isLabeledQueuedPreview(message) ? message : `${label}: ${message}`;
}

export function styleQueuedMessagePreview(
	message: string,
	label: "Steering" | "Follow-up",
	isRecognizedSlashCommand: (name: string) => boolean,
): string {
	const preview = formatQueuedMessagePreview(message, label);
	if (!isLeadingSlashCommand(message, isRecognizedSlashCommand)) return theme.fg("dim", preview);
	const prefix = preview.slice(0, preview.length - message.length);
	return `${theme.fg("dim", prefix)}${styleSlashCommandText(message, (rest) => theme.fg("dim", rest))}`;
}

function isExpandable(obj: unknown): obj is Expandable {
	return typeof obj === "object" && obj !== null && "setExpanded" in obj && typeof obj.setExpanded === "function";
}

interface AgentMessagesExpandable {
	setAgentMessagesExpanded(expanded: boolean): void;
}

function hasAgentMessagesExpansion(obj: unknown): obj is AgentMessagesExpandable {
	return (
		typeof obj === "object" &&
		obj !== null &&
		"setAgentMessagesExpanded" in obj &&
		typeof (obj as AgentMessagesExpandable).setAgentMessagesExpanded === "function"
	);
}

interface EditDiffsExpandable {
	setEditDiffsExpanded(expanded: boolean): void;
}

function hasEditDiffsExpansion(obj: unknown): obj is EditDiffsExpandable {
	return (
		typeof obj === "object" &&
		obj !== null &&
		"setEditDiffsExpanded" in obj &&
		typeof (obj as EditDiffsExpandable).setEditDiffsExpanded === "function"
	);
}

class ExpandableText extends Text implements Expandable {
	constructor(
		private readonly getCollapsedText: () => string,
		private readonly getExpandedText: () => string,
		expanded = false,
		paddingX = 0,
		paddingY = 0,
	) {
		super(expanded ? getExpandedText() : getCollapsedText(), paddingX, paddingY);
	}

	setExpanded(expanded: boolean): void {
		this.setText(expanded ? this.getExpandedText() : this.getCollapsedText());
	}
}

export function formatSplashCwd(cwd: string): string {
	const normalized = cwd.replace(/\\/g, "/");
	const home = os.homedir().replace(/\\/g, "/");
	if (home && normalized === home) {
		return "~";
	}
	if (home && normalized.startsWith(`${home}/`)) {
		return `~${normalized.slice(home.length)}`;
	}

	return normalized;
}

function mergeSubagentSnapshot(
	previous: AgentConnectionRlmChildAgentSnapshot,
	incoming: AgentConnectionRlmChildAgentSnapshot,
): AgentConnectionRlmChildAgentSnapshot {
	const active = incoming.status === "running" || incoming.status === "queued";
	return {
		...previous,
		...incoming,
		parentId: incoming.parentId ?? previous.parentId,
		// Active updates may omit a previously known daemon session id, but a
		// terminal update without one means the child is no longer resident.
		activeSessionId: active ? (incoming.activeSessionId ?? previous.activeSessionId) : incoming.activeSessionId,
		// A completed retained child can become active again when it receives a
		// follow-up. Its RLM run status stays terminal, so activity must remain an
		// independent projection of the live session state.
		activity: active ? (incoming.activity ?? previous.activity) : incoming.activity,
	};
}

export function truncatePathMiddle(value: string, width: number): string {
	if (visibleWidth(value) <= width) {
		return value;
	}
	if (width <= 1) {
		return truncateToWidth(value, width, "");
	}

	const ellipsis = "…";
	const normalized = value.replace(/\\/g, "/");
	const prefix = normalized.startsWith("~/") ? "~/" : normalized.startsWith("/") ? "/" : "";
	const body = prefix ? normalized.slice(prefix.length) : normalized;
	const parts = body.split("/").filter((part) => part.length > 0);
	const last = parts.pop() ?? "";
	const previous = parts.pop();
	const suffix = previous ? `${previous}/${last}` : last;
	const candidate = `${prefix}${ellipsis}/${suffix}`;
	if (visibleWidth(candidate) <= width) {
		return candidate;
	}

	return truncateToWidth(candidate, width);
}

export interface BrandSplashMetadataLine {
	label: string;
	value: string;
}

export interface BrandSplashHeaderOptions {
	logo?: string;
	topPadding?: boolean;
	getExtraMetadata?: () => readonly BrandSplashMetadataLine[];
	getHideStartHint?: () => boolean;
	getStartHint?: () => string;
}

export class BrandSplashHeader implements Component {
	private readonly markRaw: string[];
	private readonly markWidth: number;
	private readonly gutter = 3;

	constructor(
		private readonly version: string,
		private readonly getModelId: () => string | undefined,
		private readonly getCwd: () => string,
		private readonly verboseInstructions?: string,
		private readonly options: BrandSplashHeaderOptions = {},
	) {
		this.markRaw = (options.logo ?? RELAY_MARK).split("\n");
		this.markWidth = this.markRaw.reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
	}

	invalidate(): void {
		// Render output is derived from current theme/session state.
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		const paddingX = safeWidth > 1 ? 1 : 0;
		const contentWidth = Math.max(1, safeWidth - paddingX * 2);
		const metaWidth = contentWidth - this.markWidth - this.gutter;
		const showMeta = metaWidth >= 16;
		const metaLines: string[] = [];
		if (showMeta) {
			// Line 1: the product name and version. Line 2: what this session runs on
			// and where. Everything else the splash used to spell out lives in the
			// footer tray now.
			metaLines.push(`${theme.bold(theme.fg("text", "Relay"))} ${theme.fg("muted", `v${this.version}`)}`);
			const model = this.getModelId() ?? "—";
			const cwdWidth = Math.max(1, metaWidth - visibleWidth(model) - 3);
			const cwd = truncatePathMiddle(formatSplashCwd(this.getCwd()), cwdWidth);
			metaLines.push(theme.fg("muted", truncateToWidth(`${model} · ${cwd}`, metaWidth)));
			for (const line of this.options.getExtraMetadata?.() ?? []) {
				metaLines.push(theme.fg("muted", truncateToWidth(`${line.label} ${line.value}`, metaWidth)));
			}
			const hideStartHint = this.options.getHideStartHint?.() ?? false;
			if (!hideStartHint) {
				const startHint = this.options.getStartHint?.() ?? "type to search sessions";
				metaLines.push("", theme.fg("dim", truncateToWidth(startHint, metaWidth)));
			}
		}
		const rowCount = Math.max(this.markRaw.length, metaLines.length);
		const metaStart = Math.max(0, Math.floor((rowCount - metaLines.length) / 2));
		const lines = this.options.topPadding ? [""] : [];
		for (let index = 0; index < rowCount; index++) {
			const mark = this.markRaw[index] ?? "";
			const colored = theme.fg("accent", mark);
			const meta =
				index >= metaStart && index < metaStart + metaLines.length ? (metaLines[index - metaStart] ?? "") : "";
			const padding = showMeta ? " ".repeat(Math.max(0, this.markWidth - visibleWidth(mark) + this.gutter)) : "";
			const content = truncateToWidth(colored + padding + meta, contentWidth, "");
			lines.push(
				" ".repeat(paddingX) + content + " ".repeat(Math.max(0, safeWidth - paddingX - visibleWidth(content))),
			);
		}

		if (this.verboseInstructions) {
			lines.push(" ".repeat(safeWidth));
			for (const instruction of this.verboseInstructions.split("\n")) {
				const content = truncateToWidth(instruction, contentWidth);
				lines.push(
					" ".repeat(paddingX) + content + " ".repeat(Math.max(0, safeWidth - paddingX - visibleWidth(content))),
				);
			}
		}

		return lines;
	}
}

type StartupPromptBarrierOutcome = "admitted" | "retained" | "lifecycle-cancelled";

type GoalAnnouncementSnapshot = {
	goalId?: string;
	status: GoalState["status"];
	objective?: string;
	lastReason?: string;
	lastError?: string;
};

type ModelFallbackWarningAction = "show" | "suppress";

const THINKING_LEVEL_DESCRIPTIONS: Record<ThinkingLevel, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning",
	low: "Light reasoning",
	medium: "Moderate reasoning",
	high: "Deep reasoning",
	xhigh: "Very deep reasoning",
	max: "Maximum reasoning",
};

const HEARTBEAT_ARGUMENT_COMPLETIONS: AutocompleteItem[] = [
	{
		value: "every ",
		label: "every <duration> <instruction>",
		description: "Set an interval, then add an instruction: /repeat every 10s Scan the logs",
	},
	{
		value: "--steer ",
		label: "--steer <instruction>",
		description: "Deliver by interrupting the current turn (default)",
	},
	{
		value: "--follow-up ",
		label: "--follow-up <instruction>",
		description: "Deliver as a follow-up after the current turn finishes",
	},
];

/**
 * The second tier. A space after a surfaced command lists its verbs, which is
 * what lets thirteen rows carry the whole product: the older names are still
 * typeable, and they are also reachable here without knowing them.
 */
const RESUME_VERB_COMPLETIONS: AutocompleteItem[] = [
	{ value: "open ", label: "open", description: "Open a chat you had before" },
	{ value: "name ", label: "name", description: "Set or show the name of this chat" },
	{ value: "export ", label: "export", description: "Save this chat to a file" },
	{ value: "share", label: "share", description: "Put this chat up as a gist" },
	{ value: "import ", label: "import", description: "Replace this chat with one from a file" },
	{ value: "all", label: "all", description: "Every chat on this machine, in the agents view" },
];

const MODEL_VERB_COMPLETIONS: AutocompleteItem[] = [
	{ value: "thinking ", label: "thinking", description: "How hard the model thinks" },
	{ value: "priority", label: "priority", description: "Trade cost for speed on models that offer it" },
	{ value: "shortlist", label: "shortlist", description: "Pick which models you want to choose from" },
];

/** Decision 20: /login's places, each one step: `/login claude` runs claude's own login here. */
const LOGIN_PLACE_COMPLETIONS: AutocompleteItem[] = [
	{ value: "relay", label: "relay", description: "Your Relay account" },
	{ value: "claude", label: "claude", description: "claude's own login, for your Claude plan" },
	{ value: "codex", label: "codex", description: "codex's own login, for your ChatGPT plan" },
	{ value: "api", label: "api", description: "The chat's AI: an API key, Copilot or another provider" },
];

const CONNECT_VERB_COMPLETIONS: AutocompleteItem[] = [
	{ value: "providers", label: "providers", description: "Add or remove a model provider" },
	{ value: "tools ", label: "tools", description: "Connect the tools Relay can use" },
	{ value: "signout", label: "signout", description: "Sign out of a provider" },
	{ value: "--device", label: "--device", description: "Sign in with a device code, for a machine with no browser" },
];

const REWIND_VERB_COMPLETIONS: AutocompleteItem[] = [
	{ value: "clone", label: "clone", description: "Copy this chat and keep going in the copy" },
	{ value: "tree", label: "tree", description: "See every branch of this chat and pick one" },
];

const USAGE_VERB_COMPLETIONS: AutocompleteItem[] = [
	{ value: "session", label: "session", description: "Where this chat is stored, and what it cost" },
];

/** The first word of a command's arguments, and whatever follows it. */
function splitLeadingWord(text: string): { word: string; rest: string | undefined } {
	const trimmed = text.trimStart();
	const separator = trimmed.search(/[ \t]/);
	if (separator === -1) return { word: trimmed.toLowerCase(), rest: undefined };
	return { word: trimmed.slice(0, separator).toLowerCase(), rest: trimmed.slice(separator + 1).trimStart() };
}

function filterVerbCompletions(verbs: AutocompleteItem[], prefix: string): AutocompleteItem[] | null {
	// Only the first word picks a verb; once past it the command reads the rest.
	const { word, rest } = splitLeadingWord(prefix);
	if (rest !== undefined) return null;
	const matches = word ? verbs.filter((verb) => verb.label.startsWith(word)) : verbs;
	return matches.length === 0 ? null : matches;
}

const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN"]);

// Cap on retained pasted-image bytes (base64). Images are resized below the
// inline limit before storing, so this holds many recent pastes; the oldest are
// evicted past the cap to keep a long session bounded.
const MAX_PASTED_IMAGE_BYTES = 64 * 1024 * 1024;
const INITIAL_TRANSCRIPT_RENDER_MESSAGE_LIMIT = 400;

function initialRenderMessages(messages: AgentMessage[]): AgentMessage[] {
	if (messages.length <= INITIAL_TRANSCRIPT_RENDER_MESSAGE_LIMIT) {
		return messages;
	}
	const toolCallMessages = new Map<string, { index: number; message: Extract<AgentMessage, { role: "assistant" }> }>();
	for (const [index, message] of messages.entries()) {
		if (message.role !== "assistant") {
			continue;
		}
		for (const content of message.content) {
			if (content.type === "toolCall") {
				toolCallMessages.set(content.id, { index, message });
			}
		}
	}

	const initialStartIndex = messages.length - INITIAL_TRANSCRIPT_RENDER_MESSAGE_LIMIT;
	for (let startIndex = initialStartIndex; startIndex < messages.length; startIndex++) {
		const visibleMessages = messages.slice(startIndex);
		const visibleToolCallIds = new Set<string>();
		for (const message of visibleMessages) {
			if (message.role !== "assistant") {
				continue;
			}
			for (const content of message.content) {
				if (content.type === "toolCall") {
					visibleToolCallIds.add(content.id);
				}
			}
		}

		const requiredToolCallIdsByMessage = new Map<
			number,
			{ message: Extract<AgentMessage, { role: "assistant" }>; toolCallIds: Set<string> }
		>();
		for (const message of visibleMessages) {
			if (message.role !== "toolResult" || visibleToolCallIds.has(message.toolCallId)) {
				continue;
			}
			const toolCallMessage = toolCallMessages.get(message.toolCallId);
			if (!toolCallMessage || toolCallMessage.index >= startIndex) {
				continue;
			}
			const requiredMessage = requiredToolCallIdsByMessage.get(toolCallMessage.index) ?? {
				message: toolCallMessage.message,
				toolCallIds: new Set<string>(),
			};
			requiredMessage.toolCallIds.add(message.toolCallId);
			requiredToolCallIdsByMessage.set(toolCallMessage.index, requiredMessage);
		}

		if (visibleMessages.length + requiredToolCallIdsByMessage.size > INITIAL_TRANSCRIPT_RENDER_MESSAGE_LIMIT) {
			continue;
		}

		const requiredToolCallMessages = [...requiredToolCallIdsByMessage.entries()]
			.sort(([leftIndex], [rightIndex]) => leftIndex - rightIndex)
			.map(([, { message, toolCallIds }]) => ({
				...message,
				content: message.content.filter((content) => content.type !== "toolCall" || toolCallIds.has(content.id)),
			}));
		return omitOrphanToolResults([...requiredToolCallMessages, ...visibleMessages]);
	}

	return [];
}

function omitOrphanToolResults(messages: AgentMessage[]): AgentMessage[] {
	const renderedToolCallIds = new Set<string>();
	const renderableMessages: AgentMessage[] = [];
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const content of message.content) {
				if (content.type === "toolCall") {
					renderedToolCallIds.add(content.id);
				}
			}
			renderableMessages.push(message);
		} else if (message.role === "toolResult") {
			if (renderedToolCallIds.has(message.toolCallId)) {
				renderableMessages.push(message);
			}
		} else {
			renderableMessages.push(message);
		}
	}
	return renderableMessages;
}

function isDeadTerminalError(error: unknown): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) {
		return false;
	}
	const code = (error as NodeJS.ErrnoException).code;
	return code !== undefined && DEAD_TERMINAL_ERROR_CODES.has(code);
}

function getPayloadString(payload: Record<string, unknown>, key: string): string | undefined {
	const value = payload[key];
	return typeof value === "string" ? value : undefined;
}

function getPayloadNumber(payload: Record<string, unknown>, key: string): number | undefined {
	const value = payload[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function getPayloadBoolean(payload: Record<string, unknown>, key: string): boolean | undefined {
	const value = payload[key];
	return typeof value === "boolean" ? value : undefined;
}

function getPayloadStringArray(payload: Record<string, unknown>, key: string): string[] | undefined {
	const value = payload[key];
	if (value === undefined) {
		return undefined;
	}
	return Array.isArray(value) && value.every((item): item is string => typeof item === "string") ? value : undefined;
}

function getPayloadNotifyType(payload: Record<string, unknown>, key: string): "info" | "warning" | "error" | undefined {
	const value = payload[key];
	return value === "info" || value === "warning" || value === "error" ? value : undefined;
}

function getPayloadWidgetPlacement(
	payload: Record<string, unknown>,
	key: string,
): "aboveEditor" | "belowEditor" | undefined {
	const value = payload[key];
	return value === "aboveEditor" || value === "belowEditor" ? value : undefined;
}

function getPayloadWorkingIndicatorOptions(
	payload: Record<string, unknown>,
	key: string,
): LoaderIndicatorOptions | undefined {
	const value = payload[key];
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const optionsPayload = value as Record<string, unknown>;
	const frames = getPayloadStringArray(optionsPayload, "frames");
	const intervalMs = getPayloadNumber(optionsPayload, "intervalMs");
	return {
		...(frames === undefined ? {} : { frames }),
		...(intervalMs === undefined ? {} : { intervalMs }),
	};
}

/**
 * The one link /share prints.
 *
 * gh prints the gist's real URL, owner segment and all. getShareViewerUrl has
 * only the id, so with no viewer configured it rebuilds that same URL without
 * the owner — printing both put a fabricated link beside a working one, under
 * the more official-looking label. Send people to the viewer when someone has
 * configured one, and to the gist itself when nobody has.
 */
export function resolveShareUrl(gistUrl: string, gistId: string): string {
	const viewerUrl = getShareViewerUrl(gistId);
	return viewerUrl.endsWith(`#${gistId}`) ? viewerUrl : gistUrl;
}

export function updateArgsIncludeSelf(args: readonly string[]): boolean {
	let selfFlag = false;
	let extensionsOnlyFlag = false;
	let positional: string | undefined;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--self") {
			selfFlag = true;
		} else if (arg === "--extensions") {
			extensionsOnlyFlag = true;
		} else if (arg === "--extension") {
			extensionsOnlyFlag = true;
			index++;
		} else if (arg === "--daemon-socket") {
			index++;
		} else if (arg && !arg.startsWith("-") && positional === undefined) {
			positional = arg;
		}
	}
	if (selfFlag) {
		return true;
	}
	if (extensionsOnlyFlag) {
		return false;
	}
	if (!positional) {
		return true;
	}
	// One answer to "does this name mean us", shared with the CLI. Two copies of
	// it drifted once already: the CLI dropped "pi" and this one kept it, so the
	// same word meant a package on one path and this binary on the other.
	return isSelfUpdateSource(positional.toLowerCase());
}

function argsIncludeSessionSelection(args: readonly string[]): boolean {
	for (const arg of args) {
		if (arg === "--resume" || arg === "-r" || arg === "--continue" || arg === "-c" || arg === "--fork") {
			return true;
		}
	}
	return false;
}

export function buildUpdateRelaunchArgs(args: readonly string[], sessionFile: string | undefined): string[] {
	const relaunchArgs = [...args];
	if (sessionFile && !argsIncludeSessionSelection(relaunchArgs)) {
		relaunchArgs.push("--resume", sessionFile);
	}
	return relaunchArgs;
}

export function buildUpdateChildArgs(args: readonly string[], daemonSocketPath: string): string[] {
	return args.includes("--daemon-socket") ? [...args] : [...args, "--daemon-socket", daemonSocketPath];
}

export function resolveInteractiveUpdateDaemonSocketPath(
	args: readonly string[],
	activeDaemonSocketPath: string,
): string {
	const socketFlagIndex = args.indexOf("--daemon-socket");
	return socketFlagIndex === -1 ? activeDaemonSocketPath : (args[socketFlagIndex + 1] ?? activeDaemonSocketPath);
}

export interface InteractiveInitialPrompt {
	text: string;
	images?: ImageContent[];
}

export interface InteractiveModeOptions {
	/** Providers that were migrated to auth.json (shows warning) */
	migratedProviders?: string[];
	/** Warning message if session model couldn't be restored */
	modelFallbackMessage?: string;
	/** One-off warning shown on startup. */
	startupNotice?: string;
	/** Initial message to send on startup (can include @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Additional text-only messages to send after the initial message. */
	initialMessages?: string[];
	/** Additional image-bearing prompts to send after the initial messages. */
	initialPrompts?: InteractiveInitialPrompt[];
	/** Force verbose startup (overrides quietStartup setting) */
	verbose?: boolean;
	/** Agent execution boundary. InteractiveMode never talks directly to AgentSession for core execution. */
	agentConnection: AgentConnection;
	/** Exact daemon socket to preserve across an interactive self-update restart. */
	daemonSocketPath?: string;
	/**
	 * Local-only host for in-process extension binding and callback-bearing session operations.
	 * This must remain optional adapter glue, not a generic execution dependency.
	 */
	localSessionHost?: InteractiveModeLocalSessionHost;
	/** Bind extension handlers in the local session host. Disabled for daemon/gateway-backed clients. */
	bindLocalSessionExtensions?: boolean;
	/** UI-local services used for settings, auth, resources, and rendering. Defaults to services from localSessionHost. */
	uiServices?: InteractiveModeUiServices;
	/** Extra cleanup for externally-owned UI service hosts. Runs after the connection is disposed and before process exit. */
	onShutdown?: () => void | Promise<void>;
	/** Allow returning from a full session to the agents view without stopping the daemon-owned agent. */
	returnToAgentsView?: boolean;
	/** Enter fullscreen regardless of the persisted fullscreen preference. */
	forceFullscreen?: boolean;
	/** `--fullscreen`, `--screen-reader`, `--motion` and `--reduced-motion` from the command line. */
	screenFlags?: ChatScreenFlags;
	/**
	 * The agents view already surfaced global startup notices (app/extension updates, tmux setup),
	 * so this session must not repeat them in its chat stream. Distinct from `returnToAgentsView`,
	 * which also covers direct daemon attaches where the agents view was never shown.
	 */
	agentsViewOwnsStartupNotices?: boolean;
	/** Persisted RLM depth supplied by the daemon SessionSummary. */
	sessionDepth?: number;
	/** Whether the unified daemon/catalog projection had any direct children. */
	sessionHasChildren?: boolean;
	/** Client-owned stash store shared across chat views in this TUI process. */
	promptStashStore?: ClientPromptStashStore;
	/** Initial stable session id used to scope prompt stash state. */
	promptStashSessionId?: string;
	/**
	 * The downloaded model catalogue (core/model-catalog-cache.ts). Asked in the background at startup and when the
	 * model list opens, at most hourly; when the copy on disk changes, the model list reloads. Left out, nothing is
	 * fetched, which is what tests want.
	 */
	modelCatalog?: ModelCatalogUpdater;
}

export interface InteractiveModeRunResult {
	type: "agents_view" | "scoped_agents_view";
	source: Pick<AgentConnectionState, "activeSessionId" | "sessionFile" | "sessionId" | "sessionName" | "cwd">;
	/** A session for the agents view to select instead of the chat being left: the one an empty chat offered. */
	select?: { sessionId: string };
}

/**
 * Where this chat sits among helper agents, in plain words (25 Nov 2026): "a helper agent", "a helper, 3 levels down".
 * The top chat says nothing; its helpers are the tray's own rows.
 */
export function formatAgentDepthLabel(depth: number | undefined, _hasChildren: boolean): string | undefined {
	if (depth === undefined || depth <= 0) return undefined;
	return depth === 1 ? "a helper agent" : `a helper, ${depth} levels down`;
}

/** A goal that reached its budget (25 Nov 2026): "Goal paused at its limit", never "Goal budget limited". */
export const GOAL_AT_LIMIT = "Goal paused at its limit";

/** The tray while a goal is worked on: "Working toward: <goal>", its words cut short; never "Pursuing goal". */
export function goalWorkingWords(objective: string | undefined): string {
	const text = objective?.replace(/\s+/gu, " ").trim();
	if (!text) return "Working toward the goal";
	return `Working toward: ${text.length > 40 ? `${text.slice(0, 39).trimEnd()}…` : text}`;
}

export class InteractiveMode {
	private static readonly EXIT_HINT_DURATION_MS = LADDER_ARM_MS;
	private static readonly ESCAPE_REPEAT_WINDOW_MS = 500;

	private uiServices: InteractiveModeUiServices;
	private agentConnection: AgentConnection;
	private localSessionHost: InteractiveModeLocalSessionHost | undefined;
	private bindLocalSessionExtensions: boolean;
	private ui: TUI;
	private chatContainer: Container;
	private shortcutGuideContainer: Container;
	private pendingMessagesContainer: Container;
	private statusContainer: Container;
	private queuedMessagesContainer: Container;
	private sideQuestionContainer: Container;
	private featureHintContainer: Container;
	private defaultEditor: CustomEditor;
	private editor: EditorComponent;
	private readonly promptStashStore: ClientPromptStashStore | undefined;
	private promptStashSessionId: string | undefined;
	private promptStashState: PromptStashState;
	private editorComponentFactory: EditorFactory | undefined;
	private autocompleteProvider: AutocompleteProvider | undefined;
	private autocompleteProviderWrappers: AutocompleteProviderFactory[] = [];
	private fdPath: string | undefined;
	private mainContainer: Container;
	private mainViewContainer: Container;
	// prompt bar (editor + footer slot) — the only thing pinned to the bottom in fullscreen
	private promptDock: Container;
	// wraps the active footer so custom-footer swaps reflect in both layouts
	private footerSlot: Container;
	/** Dollars spent, refreshed with the context snapshot at each turn's end. */
	private sessionCostUsd: number | undefined;
	/** C-a (wave 2): the status line under the prompt, in place of the session strip (M03). */
	private statusLine: StatusLineComponent;
	/**
	 * C-a (wave 2): the chat surface every redesigned chat piece registers into (`components/chat-surface.ts`), the live
	 * region it draws above the prompt, and this repository's tasks as last read (`TaskView`s through `queueTaskPorts`).
	 */
	private readonly chatSurface = new ChatSurface();
	/** The host the chat's parts were attached with, so a command can open one of their views (/settings). */
	private chatSurfaceHost: ChatSurfaceHost | undefined;
	private readonly liveRegion = new LiveRegionComponent(this.chatSurface);
	/** C11: what a part draws between the prompt and the status line (the / palette while it is open). */
	private readonly liveRegionBelow = new LiveRegionComponent(this.chatSurface, "below");
	private taskBoard: TaskBoard | undefined;
	private taskBoardTimer: NodeJS.Timeout | undefined;
	private taskBoardReading: Promise<TaskBoard | undefined> | undefined;
	/** C01: the agents the one-line header names, read once after the chat opens. */
	private headerAgents: HeaderAgent[] = [];
	/** C01: why the welcome banner shows this start, or undefined for the one-line header. */
	private welcome: ReturnType<typeof welcomeKind>;
	private fullscreenEnabled = false;
	private editorContainer: Container;
	private footer: FooterComponent;
	private footerDataProvider: FooterDataProvider;
	// Stored so the same manager can be injected into custom editors, selectors, and extension UI.
	private keybindings: KeybindingsManager;
	private version: string;
	private isInitialized = false;
	private onInputCallback?: (text: string | undefined) => void;
	private submittedInputBehavior: "steer" | "followUp" = "steer";
	private latestEditorPromptStash: PromptStash | undefined;
	/** Pending write of the unsent prompt to disk, debounced while typing. */
	private promptDraftTimer: ReturnType<typeof setTimeout> | undefined;
	/** Set once the editor text moved into the stash for the agents view, so it is not written twice. */
	private promptDraftEditorInStash = false;
	/** The folder's last recent session, selected in the agents view that ← opens from this empty chat. */
	private continueTarget: { id: string; name?: string; firstMessage: string; modified: Date } | undefined;
	private pendingSubmittedPromptStash: PromptStash | undefined;
	private inputSubmissionGeneration = 0;
	private inputSubmissionsPending = 0;
	private pendingPromptStashReleases: { sessionId: string; state: PromptStashState }[] = [];
	private readonly retainedSubmissionGenerations = new WeakMap<PromptStash, number>();
	private admitPendingStartupPrompts: (() => Promise<StartupPromptBarrierOutcome>) | undefined;
	private agentsViewRequest: InteractiveModeRunResult["type"] | undefined;
	private loadingAnimation: Loader | undefined = undefined;
	private workingMessage: string | undefined = undefined;
	private workingVisible = true;
	private workingIndicatorOptions: LoaderIndicatorOptions | undefined = undefined;
	private workingStartedAt: number | undefined = undefined;
	// Start of the in-flight run; survives loader teardown so the elapsed display doesn't reset on re-entry.
	private turnStartedAt: number | undefined = undefined;
	private workingTimer: NodeJS.Timeout | undefined = undefined;
	private readonly featureHintDeck = new FeatureHintDeck();
	private currentFeatureHint: string | undefined;
	private featureHintEligibleAt = 0;
	private featureHintTimer: NodeJS.Timeout | undefined;
	private featureHintAnimationTimer: NodeJS.Timeout | undefined;
	private featureHintComponent: FeatureHintComponent | undefined;
	private featureHintRunPending = false;
	private featureHintSuppressedByQueue = false;
	private pulseTimer: (() => void) | undefined = undefined;
	// Inline by default, fullscreen opt-in, linear for screen readers; also owns motion and the startup probe.
	private chatScreen: ChatScreen | undefined;
	private screenNotice: string | undefined;
	private pulseFrame = 0;
	private readonly activityTracker = new AgentActivityTracker();
	// activityTracker token count already folded into the context snapshot; only output beyond
	// this counts as live in-flight (keeps auto-retries from re-adding a failed attempt).
	private contextUsageTokenBaseline = 0;
	// Refresh ordering: a stale failure must never clobber a newer success.
	private contextUsageRefresh = { generation: 0, lastSuccessGeneration: 0 };
	private readonly defaultHiddenThinkingLabel = "Thinking...";
	private hiddenThinkingLabel = this.defaultHiddenThinkingLabel;
	/** "Ctrl+T shows it" beside "Thinking" on the busy line: once per machine, for the run that first thinks. */
	private thinkingHint: "unread" | "now" | "done" = "unread";

	private ctrlCExitHintExpiresAt = 0;
	private ctrlCExitHintTimer: ReturnType<typeof setTimeout> | undefined = undefined;
	private escapeRepeatAction: "tree" | "clear" | undefined;
	private escapeRepeatExpiresAt = 0;
	private escapeRepeatTimer: ReturnType<typeof setTimeout> | undefined = undefined;
	private anthropicSubscriptionTokenWarningShown = false;

	private lastStatusSpacer: Spacer | undefined = undefined;
	private lastStatusText: Text | undefined = undefined;
	/** What the chat runs on once first run set itself up, for the line that says so (auto-setup.ts). */
	private firstRunChat: AutoSetupChat | undefined;
	/** The credits the site sent as first run signed in, asked for at once (auto-setup.ts). */
	private firstRunCredits: Promise<CreditsState | undefined> | undefined;
	/** This start's first run reached its end, so the chat says what was set up and offers a first task. */
	private firstRunCompleted = false;
	/** The status line's last read of whether Relay's models are on (`relayModelsOnForStatus`). */
	private relayModelsOnRead: { at: number; on: boolean } | undefined;
	/** Connection changes applied by the sync agent, shown here once each (`core/connections/notices.ts`). */
	private connectionNotices: NoticeWatcher | undefined;
	/** An MCP change arrived from relayevals.com during a turn: the servers reload when it ends. */
	private connectionReloadPending = false;
	private pendingConnectionNotices: ConnectionNotice[] = [];
	private connectionNoticesFlushing = false;
	private lastGoalAnnouncement: GoalAnnouncementSnapshot | undefined = undefined;
	private goalTrayTimer: NodeJS.Timeout | undefined = undefined;
	/** D-80: asks again every hour in a session left open, only while the switch-off list check is on. */
	private withdrawnTimer: NodeJS.Timeout | undefined = undefined;
	/** D-107: the machine's plan meter, which the status line's right side shows, and its look at Codex's sessions. */
	private planUsage: PlanUsageStore | undefined;
	private planUsageTimer: NodeJS.Timeout | undefined;
	private withdrawnShown = false;

	private streamingComponent: AssistantMessageComponent | undefined = undefined;
	private streamingMessage: AssistantMessage | undefined = undefined;
	private sideQuestionComponent: SideQuestionComponent | undefined;
	private sideQuestionEvent: AgentConnectionSideQuestionEvent | undefined;
	/** T20: the /chat turns running, by id, and who hears their events (`ChatSurfaceHost.askChat`). */
	private readonly readOnlyChatListeners = new Map<string, (event: AgentConnectionSideQuestionEvent) => void>();
	private sideQuestionTurns: AgentConnectionSideQuestionEvent[] = [];
	private activeSideQuestionId: string | undefined;
	// Set while a ! bash command runs inside the side conversation: its
	// BashExecutionComponent renders inside the pane instead of the main chat.
	// bash_* events broadcast to every attached client, so runs correlate by
	// runId — the runId we generate here is echoed on our run's events.
	private sideQuestionBash: { runId: string; input: string; seedTranscript: boolean } | undefined;
	// The pane-mounted component of our own side run; bash_end seeds the side
	// transcript only when it ends this exact component.
	private sideQuestionBashComponent: BashExecutionComponent | undefined;
	// Holds the runId of a side bash abandoned at pane close: that run's
	// remaining bash_* events are swallowed (until its bash_end) instead of
	// leaking into the main transcript.
	private sideQuestionBashDiscarded: string | undefined;

	// User bash execution tracking (! / !! prefix), driven by bash_* session events
	private activeBashComponent: BashExecutionComponent | undefined = undefined;
	private pendingBashComponents: BashExecutionComponent[] = [];

	// Serializes session event handling; see subscribeToAgent
	private sessionEventQueue: Promise<void> = Promise.resolve();
	private sessionEventGeneration = 0;
	private fastModeToggleQueue: Promise<void> = Promise.resolve();

	private pendingTools = new Map<string, ToolExecutionComponent>();
	private ipythonToolComponents = new Map<string, ToolExecutionComponent>();
	private lateIpythonSentAgentMessages = new Map<string, KernelSentAgentMessage[]>();
	private pendingToolCreations = new Set<string>();
	private startedToolCalls = new Set<string>();
	private pendingToolGeneration = 0;
	private toolDefinitionCache = new Map<string, ToolExecutionDefinition | undefined>();
	private agentRunFileChanges = new Map<string, FileChangeSummary>();

	// One summary line below the editor, backed by the existing child-status stream.
	private subagentSummaryLine: SubagentSummaryLine;
	private subagentSnapshots = new Map<string, AgentConnectionRlmChildAgentSnapshot>();
	private rlmNodeId: string | undefined;
	private rosterBar: { summaries(): SessionSummary[]; dispose(): Promise<void> } | undefined;

	private toolOutputExpanded = false;
	/* Finished turns arrive folded. The mockup's history is a column of one-line
	   summaries with the live turn open at the bottom, and a long run is only
	   readable that way. ctrl+f opens every one of them. */
	private turnsFolded = true;
	/** Where in the chat container the turn being streamed began. */
	private turnFoldStartIndex: number | undefined;
	private agentMessagesExpanded = false;
	private editDiffsExpanded = false;

	private thinkingDisplay: ThinkingDisplay = "hidden";
	private readonly mermaidMarkdownTransform = createMermaidMarkdownTransform({
		getMode: () => this.settingsManager.getMermaidRenderingMode(),
		theme,
	});

	private skillCommands = new Map<string, string>();
	private connectionCommands: AgentConnectionSlashCommand[] = [];
	/** Every model the connection lists, the ones the credential in use cannot run included (with their reason). */
	private connectionModelCatalog: AgentConnectionCatalogModel[] = [];
	private connectionConfiguredProviders = new Set<string>();
	private connectionModelsFetchedAt = 0;
	private connectionModelsRefreshVersion = 0;
	private connectionModelsRefreshInFlight: { version: number; promise: Promise<AgentConnectionModel[]> } | undefined;
	private unsubscribeModelCatalog?: () => void;
	/** Set while the configuration menu is open, so a catalogue that changes under it shows at once. */
	private refreshOpenModelList?: () => void;
	private connectionState: AgentConnectionState | undefined;
	private connectionResourceSnapshot: AgentConnectionResourceSnapshot | undefined;
	private heartbeatCatalog: AgentConnectionHeartbeat[] = [];
	private heartbeatRefreshPromise: Promise<void> | undefined;
	private heartbeatRefreshRequested = false;
	private heartbeatManager: HeartbeatManagerComponent | undefined;
	private heartbeatManagerHandle: OverlayHandle | undefined;
	private heartbeatManagerRefreshTimer: ReturnType<typeof setTimeout> | undefined;
	private heartbeatManagerRefreshAt: number | undefined;

	// Registry of images pasted this session, keyed by the `[image #N]` marker
	// shown to the user. Insertion-ordered; the bytes persist (bounded by
	// MAX_PASTED_IMAGE_BYTES) so a marker resolves to its image whenever the text
	// reappears — on submit, undo, history recall, retry, or dequeue. A submission
	// attaches only the images whose markers are present in the sent text.
	private pastedImages = new Map<number, ImageContent>();
	private nextImageMarkerId = 1;

	private unsubscribe?: () => void;
	private signalCleanupHandlers: Array<() => void> = [];

	private autoCompactionLoader: Loader | undefined = undefined;
	private refineLoader: Loader | undefined = undefined;

	private retryLoader: Loader | undefined = undefined;
	private retryCountdown: CountdownTimer | undefined = undefined;
	private traceUploadAllAbortController: AbortController | undefined = undefined;

	private readonly queueSelection = new QueueSelection();
	private isApplyingQueueSelectionText = false;
	private queueMutationChain: Promise<void> = Promise.resolve();
	private pendingQueueEdit: symbol | undefined;
	private pendingQueueMove = false;

	private shutdownRequested = false;

	private extensionSelector: ExtensionSelectorComponent | undefined = undefined;
	private extensionInput: ExtensionInputComponent | undefined = undefined;
	private extensionEditor: ExtensionEditorComponent | undefined = undefined;
	private extensionTerminalInputUnsubscribers = new Set<() => void>();
	private activeConnectionExtensionUiRequests = new Map<string, { cancelLocal: () => void }>();

	private extensionWidgetsAbove = new Map<string, Component & { dispose?(): void }>();
	private extensionWidgetsBelow = new Map<string, Component & { dispose?(): void }>();
	private widgetContainerAbove!: Container;
	private widgetContainerBelow!: Container;

	// One-line recap of the agent's recent work, rendered just above the editor.
	private recapContainer!: Container;
	/** Where "sign in after $20 of work" puts its notes and panels, right above the editor (D-71). */
	private spendGateContainer = new Container();
	private spendGate: SpendGateController | undefined;
	/** First run's first task in the chat (D-81, amended 24 Oct 2026); only after a first run that connected an AI. */
	private firstTask: FirstTaskController | undefined;
	/** What stands in the prompt's place now (`ChatSurfaceHost.replacePrompt`), if anything. */
	private promptReplacement: Component | undefined;
	private sessionRecap: string | undefined;

	private customFooter: (Component & { dispose?(): void }) | undefined = undefined;

	private headerContainer: Container;

	/** Puts stderr back after the chat diverted stray writes to a log (decision 19). */
	private restoreStderr: (() => void) | undefined;
	private builtInHeader: Component | undefined = undefined;

	private customHeader: (Component & { dispose?(): void }) | undefined = undefined;

	private getLocalSessionHost(): InteractiveModeLocalSessionHost {
		if (!this.localSessionHost) {
			throw new Error("Local session host is not available in connection-backed interactive mode");
		}
		return this.localSessionHost;
	}
	private get settingsManager() {
		return this.uiServices.settingsManager;
	}
	private get modelRegistry() {
		return this.uiServices.modelRegistry;
	}

	constructor(private options: InteractiveModeOptions) {
		const uiServices = options.uiServices ?? options.localSessionHost?.createUiServices();
		if (!uiServices) {
			throw new Error("InteractiveMode requires uiServices when no localSessionHost is supplied");
		}
		this.uiServices = uiServices;
		this.agentConnection = options.agentConnection;
		this.promptStashStore = options.promptStashStore;
		this.promptStashSessionId = options.promptStashSessionId;
		this.promptStashState =
			this.promptStashStore && this.promptStashSessionId
				? this.promptStashStore.forSession(this.promptStashSessionId)
				: {};
		this.hydratePromptStash();
		this.localSessionHost = options.localSessionHost;
		this.bindLocalSessionExtensions = options.bindLocalSessionExtensions ?? options.localSessionHost !== undefined;
		if (this.bindLocalSessionExtensions && !options.localSessionHost) {
			throw new Error("Local extension binding requires localSessionHost");
		}
		this.agentConnection.onBeforeSessionInvalidate(() => {
			this.resetExtensionUI();
			this.resetSideQuestion();
		});
		this.version = VERSION;
		this.ui = new TUI(new ProcessTerminal(), this.settingsManager.getShowHardwareCursor());
		this.ui.setClearOnShrink(this.settingsManager.getClearOnShrink());
		// Decision 19: the chat owns the whole terminal. The transcript fills it and the composer and status line are
		// always its last rows, at any size; output stays inline, so the terminal's own scrollback keeps the past.
		this.ui.setAnchorBottom(true);
		this.ui.onCopy = (text) => {
			void this.copyFullscreenSelection(text);
		};
		this.headerContainer = new Container();
		this.chatContainer = new Container();
		this.shortcutGuideContainer = new Container();
		this.pendingMessagesContainer = new Container();
		this.statusContainer = new Container();
		this.queuedMessagesContainer = new Container();
		this.sideQuestionContainer = new Container();
		this.featureHintContainer = new Container();
		this.widgetContainerAbove = new Container();
		this.widgetContainerBelow = new Container();
		this.recapContainer = new Container();
		this.keybindings = KeybindingsManager.create();
		setKeybindings(this.keybindings);
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor = new CustomEditor(this.ui, getPromptEditorTheme(), this.keybindings, {
			paddingX: editorPaddingX,
			autocompleteMaxVisible,
			isArgumentCommand: builtinSlashCommandTakesArgument,
			placeholder: promptPlaceholder,
			placeholderColor: (text) => theme.fg("muted", text),
			// T00, the bottom three rows: the input between two rules, the status line under it.
			frameStyle: "rules",
			// T05: the @ list right above the prompt, the chat above it still in view.
			autocompleteInline: true,
			promptPrefix: USER_PROMPT_PREFIX,
		});
		this.editor = this.defaultEditor;
		this.mainContainer = new Container();
		this.mainViewContainer = new Container();
		this.promptDock = new Container();
		this.footerSlot = new Container();
		this.mainViewContainer.addChild(this.chatContainer);
		this.mainViewContainer.addChild(this.shortcutGuideContainer);
		this.mainViewContainer.addChild(this.pendingMessagesContainer);
		this.mainViewContainer.addChild(this.statusContainer);
		this.editorContainer = new Container();
		this.editorContainer.addChild(this.editor as Component);
		this.spendGate = new SpendGateController({
			container: this.spendGateContainer,
			requestRender: () => this.ui.requestRender(),
			focus: (component) => {
				this.ui.setFocus(component);
				this.ui.requestRender();
			},
			focusEditor: () => this.focusEditor(),
			typeIntoEditor: (key) => {
				this.focusEditor();
				this.editor.handleInput(key);
			},
			setPlaceholder: (text) => {
				this.defaultEditor.setPlaceholder(text ?? promptPlaceholder);
				this.ui.requestRender();
			},
			createDriver: (setState, onLinked, reason) => this.createRelaySignInDriver(setState, onLinked, reason),
			browserAvailable: detectNoBrowser() === undefined,
			send: (text, images) =>
				this.agentConnection.prompt(text, { streamingBehavior: "steer", queueIfBusy: true, images }),
			say: (line, tone) => this.showSpendGateLine(line, tone),
			quit: () => void this.shutdown(),
		});
		this.subagentSummaryLine = new SubagentSummaryLine(
			() => this.getTrayLocationLabel(),
			() => this.getTrayContextLabel(),
			() => this.getTrayOverrideLabel(),
			() => this.spendGate?.footerLabel(),
		);
		this.subagentSummaryLine.setOpenable(this.options.returnToAgentsView === true);
		this.subagentSummaryLine.onOpen = () => void this.openScopedAgentsView();
		this.subagentSummaryLine.onCancel = () => this.focusEditor();
		this.subagentSummaryLine.onChatAction = (data) => this.handleSubagentSummaryChatAction(data);
		this.footerDataProvider = new FooterDataProvider(this.uiServices.getInitialCwd());
		this.footer = new FooterComponent(this.footerDataProvider);
		this.footer.setAutoCompactEnabled(this.settingsManager.getCompactionEnabled());
		this.statusLine = new StatusLineComponent(this.chatSurface, {
			cwd: () => this.workRepoCwd(),
			branch: () => this.footerDataProvider.getGitBranch() ?? undefined,
			board: () => this.taskBoard,
			// D-107 / M03: the plan meter on the right.
			planMeter: (columns, room) => this.renderPlanMeter(columns, room),
			// T05: while something is typed, the prompt's keys move to the status line.
		});
		// Tui-craft-spec §1.7 and §6 (25 Nov 2026): the right side's money in one fixed phrase, chosen once the chat's model
		// is known ("$9.55 credits", "$1.80 of $5 this task · $9.55 credits", "$0.42 at list price"); on a plan the meter
		// is the phrase ("Claude 12% of 5h"). Nothing before the model is known, so it never flips while loading.
		this.chatSurface.addStatusSegment({
			id: "money",
			side: "right",
			order: 10,
			render: (context) => this.statusMoney(context.board?.views),
		});
		// §6: "4h 55m of cloud time left", only while a cloud run goes or under an hour is left; the first to go when short.
		this.chatSurface.addStatusSegment({
			id: "cloud",
			side: "right",
			order: 90,
			render: (context) => {
				const going = (context.board?.views ?? []).some(
					(view) => view.state === "running" && view.phase === "verifying",
				);
				return cloudTimeSegment(this.cloudTime(), going, (role, text) => theme.fg(METER_ROLES[role], text));
			},
		});
		// Decision 28 (tui-craft-spec §1.7): the status line says where you are and what it costs; the account, the same all
		// session, is not on it (/account shows it).
		this.startPlanUsage();
		// Repaint the branch in place rather than waiting for the next keystroke.
		this.footerDataProvider.onBranchChange(() => this.ui.requestRender());
		this.setGoalAnnouncementBaseline(emptyGoalState());

		this.thinkingDisplay = this.settingsManager.getThinkingDisplay();

		setRegisteredThemes(this.uiServices.getThemes());
		// NO_COLOR / --no-color per stream, --ascii, and the diff palette, before the first frame.
		applyDisplayOptions(resolveDisplayOptions({}, this.settingsManager.getDiffColors()));
		initTheme(this.settingsManager.getTheme(), true);
		// Title (OSC 2, counts only), bell and desktop notifications, and the "While you were away" trigger.
		installNotifyHub({
			write: (data) => this.ui.terminal.write(data),
			setTitle: (title) => this.ui.terminal.setTitle(title),
		});
		this.ui.addInputListener(() => {
			getNotifyHub()?.noteKey();
			return undefined;
		});
	}

	private get promptStash(): PromptStash | undefined {
		return this.promptStashState.stash;
	}

	private set promptStash(stash: PromptStash | undefined) {
		this.promptStashState.stash = stash;
	}

	private hydratePromptStash(): void {
		for (const stash of [this.promptStash, ...(this.promptStashState?.queuedStashes ?? [])]) {
			if (!stash) continue;
			for (const [markerId, image] of stash.images ?? []) {
				this.pastedImages.set(markerId, image);
				this.nextImageMarkerId = Math.max(this.nextImageMarkerId, markerId + 1);
			}
			for (const markerId of imageMarkerIds(stash.text)) {
				this.nextImageMarkerId = Math.max(this.nextImageMarkerId, markerId + 1);
			}
		}
	}

	/** Writes the unsent prompt to disk shortly after the last change, so a crash or a closed terminal keeps it. */
	private schedulePromptDraftSave(): void {
		if (!this.promptStashStore?.persistsDrafts || !this.promptStashSessionId) return;
		if (this.promptDraftTimer) clearTimeout(this.promptDraftTimer);
		this.promptDraftTimer = setTimeout(() => {
			this.promptDraftTimer = undefined;
			this.savePromptDraftNow();
		}, PROMPT_DRAFT_SAVE_DELAY_MS);
		this.promptDraftTimer.unref?.();
	}

	private savePromptDraftNow(): void {
		if (this.promptDraftTimer) {
			clearTimeout(this.promptDraftTimer);
			this.promptDraftTimer = undefined;
		}
		const store = this.promptStashStore;
		const sessionId = this.promptStashSessionId;
		if (!store?.persistsDrafts || !sessionId) return;
		// While a queued message is open for editing, the editor holds that message; the draft saved before stays.
		if (this.queueSelection.isBrowsing) return;
		const text = this.promptDraftEditorInStash ? "" : this.editor.getText();
		store.saveDraft(sessionId, {
			...(text.trim() ? { editor: this.snapshotPromptStash(text) } : {}),
			state: this.promptStashState,
			cwd: this.getCurrentCwd(),
			...(this.connectionState?.sessionFile ? { sessionFile: this.connectionState.sessionFile } : {}),
		});
	}

	/** Looks up, after the first frame, whether this empty chat should offer the folder's last session. */
	private async loadContinueHint(): Promise<void> {
		// ← reaches the session through the agents view, which only a daemon-backed chat has; the line under the header
		// that says where you left off (1 Nov 2026) shows either way.
		if (!this.isNewChat()) return;
		const cwd = this.getCurrentCwd();
		const info = await findSessionToContinue({
			sessionDir: this.connectionState?.sessionDir ?? getSessionsDir(),
			cwd,
			currentSessionFile: this.connectionState?.sessionFile,
		});
		if (!info || !this.isNewChat()) return;
		this.continueTarget = info;
		this.ui.requestRender();
	}

	/** A new chat takes over what was typed, unsent, in this folder's last new chat that never sent a prompt. */
	private adoptOrphanPromptDraft(): void {
		const store = this.promptStashStore;
		const sessionId = this.promptStashSessionId;
		if (!store?.persistsDrafts || !sessionId || !this.isNewChat()) return;
		if (this.promptStash !== undefined || this.editor.getText().trim()) return;
		const adopted = store.adoptOrphanDraft(sessionId, this.getCurrentCwd());
		if (!adopted) return;
		this.promptStashState = adopted;
		this.hydratePromptStash();
	}

	private bindPromptStashSession(sessionId: string): void {
		if (!this.promptStashStore || this.promptStashSessionId === sessionId) {
			return;
		}
		this.savePromptDraftNow();
		this.releasePromptStashSession();
		this.promptStashSessionId = sessionId;
		this.promptStashState = this.promptStashStore.forSession(sessionId);
		this.hydratePromptStash();
	}

	private releasePromptStashSession(): void {
		if (this.inputSubmissionsPending > 0) {
			// Capture the pair: a rebind may repoint the fields before the deferred
			// release fires, and repeated rebinds/teardowns each defer their own pair.
			if (
				this.promptStashSessionId &&
				!this.pendingPromptStashReleases.some((pending) => pending.sessionId === this.promptStashSessionId)
			) {
				this.pendingPromptStashReleases.push({
					sessionId: this.promptStashSessionId,
					state: this.promptStashState,
				});
			}
			return;
		}
		const pending = this.pendingPromptStashReleases;
		this.pendingPromptStashReleases = [];
		if (!this.promptStashStore) return;
		for (const release of pending) {
			this.promptStashStore.release(release.sessionId, release.state);
		}
		if (this.promptStashSessionId) {
			this.promptStashStore.release(this.promptStashSessionId, this.promptStashState);
		}
	}

	private completeDeferredPromptStashRelease(): void {
		const pending = this.pendingPromptStashReleases;
		if (pending.length === 0) return;
		this.pendingPromptStashReleases = [];
		if (!this.promptStashStore) return;
		for (const release of pending) {
			this.promptStashStore.release(release.sessionId, release.state);
		}
	}

	private getAutocompleteSourceTag(sourceInfo?: AgentConnectionSourceInfo): string | undefined {
		if (!sourceInfo) {
			return undefined;
		}

		const scopePrefix =
			sourceInfo.scope === "user" ? "user" : sourceInfo.scope === "project" ? "project" : "temporary";
		const source = sourceInfo.source.trim();

		if (source === "builtin") {
			return "builtin";
		}

		if (source === "auto" || source === "local" || source === "cli") {
			return scopePrefix;
		}

		if (source.startsWith("npm:")) {
			return `${scopePrefix}:${source}`;
		}

		const gitSource = parseGitUrl(source);
		if (gitSource) {
			const ref = gitSource.ref ? `@${gitSource.ref}` : "";
			return `${scopePrefix}:git:${gitSource.host}/${gitSource.path}${ref}`;
		}

		return scopePrefix;
	}

	private getAutocompleteSourceLabel(sourceInfo?: AgentConnectionSourceInfo): string | undefined {
		const sourceTag = this.getAutocompleteSourceTag(sourceInfo);
		return sourceTag ? `#${sourceTag}` : undefined;
	}

	private getBuiltInCommandConflictDiagnostics(
		commands: readonly AgentConnectionSlashCommand[],
	): AgentConnectionResourceDiagnostic[] {
		return commands
			.filter((command) => command.source === "extension")
			.filter((command) => isBuiltinSlashCommandName(command.registeredName ?? command.name))
			.map((command) => ({
				type: "warning" as const,
				message:
					command.name === (command.registeredName ?? command.name)
						? `Extension command '/${command.name}' conflicts with built-in interactive command. Skipping in autocomplete.`
						: `Extension command '/${command.registeredName}' conflicts with built-in interactive command. Available as '/${command.name}'.`,
				path: command.sourceInfo.path,
			}));
	}

	private isRecognizedSlashCommand(name: string): boolean {
		return isBuiltinSlashCommandName(name) || this.connectionCommands.some((command) => command.name === name);
	}

	/**
	 * The built-ins, in the order a bare "/" shows them: the thirteen surfaced
	 * commands first, flat, then everything else, which is off the list but
	 * still found by typing its name.
	 */
	private getBuiltinSlashCommands(): SlashCommand[] {
		const commands: SlashCommand[] = getDisplayedBuiltinSlashCommands().map((command) => ({
			name: command.name,
			...(command.aliases ? { aliases: command.aliases } : {}),
			description: command.description,
			argumentHint: command.argumentHint,
			takesArgument: command.takesArgument,
			// A built-in is on the front page only where the surface puts it; the
			// rest are found by typing, and /help writes every one of them down.
			...(command.onSurface ? {} : { offSurface: true }),
		}));
		// Older names that run a verb of the command they moved under: match keys
		// and argument plumbing, never rows of their own. Typing one surfaces the
		// row of the command it runs, and its arguments continue that command's
		// from past the verb it carries.
		for (const row of BUILTIN_SLASH_COMMAND_ALIAS_ROWS) {
			commands.push({
				name: row.name,
				completion: row.completion,
				aliasFor: row.aliasFor,
				takesArgument: row.takesArgument,
				offSurface: true,
			});
		}
		return commands;
	}

	private createBaseAutocompleteProvider(): AutocompleteProvider {
		const slashCommands = this.getBuiltinSlashCommands().filter(
			(command) => command.name !== "fast" || this.currentModelSupportsFastMode(),
		);

		const modelCommand = slashCommands.find((command) => command.name === "model");
		if (modelCommand) {
			modelCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
				this.getModelVerbCompletions(prefix);
		}

		// Decision 20: /resume completes this repository's past chats (when, and the first line), then its verbs.
		const resumeCommand = slashCommands.find((command) => command.name === "resume");
		if (resumeCommand) {
			resumeCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null => {
				const chats = this.pastChatsForCompletion();
				const items = [
					...(resumeCompletions(chats, prefix, Date.now(), this.connectionState?.sessionFile) ?? []),
					...(filterVerbCompletions(RESUME_VERB_COMPLETIONS, prefix) ?? []),
				];
				return items.length === 0 ? null : items;
			};
		}

		// Decision 20: /login's places, then the verbs /connect carried (D-81), which still run.
		const loginCommand = slashCommands.find((command) => command.name === "login");
		if (loginCommand) {
			loginCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
				filterVerbCompletions([...LOGIN_PLACE_COMPLETIONS, ...CONNECT_VERB_COMPLETIONS], prefix);
		}

		// Decision 20: each task verb completes the tasks of this repository it can act on, with their state and title.
		for (const verb of ["watch", "diff", "merge", "stop", "retry", "answer", "why", "log"]) {
			const command = slashCommands.find((each) => each.name === verb);
			if (command) {
				command.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
					taskCompletions(verb, this.taskBoard?.views ?? [], prefix);
			}
		}

		const rewindCommand = slashCommands.find((command) => command.name === "rewind");
		if (rewindCommand) {
			rewindCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
				filterVerbCompletions(REWIND_VERB_COMPLETIONS, prefix);
		}

		const usageCommand = slashCommands.find((command) => command.name === "usage");
		if (usageCommand) {
			usageCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
				filterVerbCompletions(USAGE_VERB_COMPLETIONS, prefix);
		}

		const repeatCommand = slashCommands.find((command) => command.name === "repeat");
		if (repeatCommand) {
			repeatCommand.getArgumentCompletions = (prefix: string): AutocompleteItem[] | null =>
				this.getHeartbeatArgumentCompletions(prefix);
		}

		const connectionCommands = this.connectionCommands;
		// A user's own commands stay on the front page, after the thirteen. There
		// are a handful of them, they are the ones this project or this user
		// wrote, and nobody can look them up in a manual: the short list is the
		// only place they exist.
		const templateCommands: SlashCommand[] = connectionCommands
			.filter((cmd) => cmd.source === "prompt")
			.map((cmd) => ({
				name: cmd.name,
				description: cmd.description,
				sourceTag: this.getAutocompleteSourceLabel(cmd.sourceInfo),
				...(cmd.argumentHint && { argumentHint: cmd.argumentHint }),
			}));

		const extensionCommands: SlashCommand[] = connectionCommands
			.filter((cmd) => cmd.source === "extension")
			.filter((cmd) => !isBuiltinSlashCommandName(cmd.name))
			.map((cmd) => ({
				name: cmd.name,
				description: cmd.description,
				sourceTag: this.getAutocompleteSourceLabel(cmd.sourceInfo),
				getArgumentCompletions: this.bindLocalSessionExtensions
					? this.getLocalSessionHost().getExtensionRunner().getCommand(cmd.name)?.getArgumentCompletions
					: undefined,
			}));

		this.skillCommands.clear();
		const skillCommandList: SlashCommand[] = [];
		if (this.settingsManager.getEnableSkillCommands()) {
			for (const skill of connectionCommands.filter((cmd) => cmd.source === "skill")) {
				const commandName = skill.name;
				skillCommandList.push({
					name: commandName,
					description: skill.description,
					sourceTag: this.getAutocompleteSourceLabel(skill.sourceInfo),
					// Skills are many and bundled: they stay off the list and are found
					// by typing "/skill:" or the skill's own name.
					offSurface: true,
				});
			}
		}

		return new CombinedAutocompleteProvider(
			[...slashCommands, ...templateCommands, ...extensionCommands, ...skillCommandList],
			this.getCurrentCwd(),
			this.fdPath,
		);
	}

	private setupAutocompleteProvider(): void {
		let provider = this.createBaseAutocompleteProvider();
		for (const wrapProvider of this.autocompleteProviderWrappers) {
			provider = wrapProvider(provider);
		}

		this.autocompleteProvider = provider;
		this.defaultEditor.setAutocompleteProvider(provider);
		if (this.editor !== this.defaultEditor) {
			this.editor.setAutocompleteProvider?.(provider);
		}
	}

	async init(): Promise<void> {
		if (this.isInitialized) return;

		this.registerSignalHandlers();
		this.watchConnectionNotices();

		// Ensure fd and rg are available (downloads if missing, adds to PATH via getBinDir)
		// fd powers autocomplete, and rg is available for shell commands.
		const [fdPath, rgResult] = await Promise.all([ensureTool("fd"), ensureToolWithStatus("rg")]);
		this.fdPath = fdPath;
		if (rgResult.status === "unavailable") {
			// One quiet line: ripgrep is optional (first-run fixes, 30 Oct 2026).
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(new Text(theme.fg("dim", formatMissingRipgrepMessage(rgResult)), 1, 0));
		}

		this.ui.addChild(this.headerContainer);

		// Brand splash: side-panel layout with structured runtime metadata on the right.
		// The model/cwd are read through live getters, so they fill in once the
		// connection state loads (rebindCurrentSession below). Onboarding, when
		// required, renders as a full-screen overlay on top of this header.
		if (this.options.verbose || !this.settingsManager.getQuietStartup()) {
			// Verbose: include the full keybinding cheatsheet under the brand mark.
			const hint = (keybinding: AppKeybinding, description: string) => keyHint(keybinding, description);
			const verboseInstructions = this.options.verbose
				? [
						hint("app.clear", "to interrupt, then clear, then exit"),
						hint("app.input.clear", "to clear input"),
						hint("app.exit", "to exit (empty)"),
						hint("app.suspend", "to suspend"),
						keyHint("tui.editor.deleteToLineEnd", "to delete to end"),
						rawKeyHint("/effort", "to set thinking level"),
						hint("app.model.select", "to select model"),
						hint("app.tools.expand", "to expand tools"),
						hint("app.messages.expand", "to expand agent messages"),
						hint("app.edits.expand", "to expand edit diffs"),
						hint("app.thinking.toggle", "to expand thinking"),
						hint("app.subagents.focus", "to inspect subagents"),
						hint("app.editor.external", "for external editor"),
						hint("app.prompt.stash", "to stash prompt"),
						rawKeyHint("/", "for commands"),
						hint("app.message.followUp", "to queue follow-up"),
						hint("app.message.navigateOlder", "to browse queued messages"),
						hint("app.clipboard.pasteImage", "to paste image"),
						rawKeyHint("drop files", "to attach"),
					].join("\n")
				: undefined;
			// C01: the banner on the first run and after an update, else one line (T03). The verbose cheatsheet follows.
			// Decided once per process: a chat that is opened again in the same process (from the agents view) shows the
			// same top, so a banner is never used up by a screen the person did not stay on.
			processWelcome ??= { kind: welcomeKind(this.settingsManager.getLastWelcomeVersion(), this.version) };
			this.welcome = processWelcome.kind;
			const headerData = this.chatHeaderData();
			// On a banner start the Home block draws the banner (its right half is Home's Needs you and Running).
			const header = new Container();
			// 12 Nov 2026 ("make it tasteful"): where there is room the top is the banner, the capsule with its baton,
			// a greeting by name, the agents and the folder; the baton slides in once under full motion.
			// 17 Nov 2026 (plan.md item 22): the first start after an update is the banner too, with "What's new" as three
			// short lines under it, in place of C01's box.
			// 20 Nov 2026: the first run is the banner too. C01's box drew only what Home had (agents, the folder, tasks), so
			// with no claude or codex and no task yet it was an empty frame around a path; the banner always has the capsule,
			// the greeting and the folder. A first run that just finished here keeps its steps as the top instead (O09).
			// The greeting says the first name only, with no "@" (the TUI craft spec §3.4, decision 28); read again every
			// few seconds, as the banner draws on every frame.
			let greeted: { at: number; name: string | undefined } | undefined;
			const firstNameNow = () => {
				const now = Date.now();
				if (!greeted || now - greeted.at >= 5_000) greeted = { at: now, name: greetingName(undefined, now) };
				return greeted.name;
			};
			const news = this.welcome === "updated" ? this.whatsNewShort() : [];
			header.addChild(
				new ChatBanner(headerData, {
					rows: () => this.ui.terminal.rows,
					account: firstNameNow,
					...(news.length > 0 ? { news: { version: this.version, lines: news } } : {}),
					...(motionFromEnv() === "full" ? { slide: { requestRender: () => this.ui.requestRender() } } : {}),
				}),
			);
			if (verboseInstructions) header.addChild(new Text(verboseInstructions, 1, 0));
			this.builtInHeader = header;
			if (this.welcome) this.settingsManager.setLastWelcomeVersion(this.version);
			this.headerContainer.addChild(this.builtInHeader);
		} else {
			// Quiet startup: skip the splash and surrounding padding entirely.
			this.builtInHeader = new Text("", 0, 0);
			this.headerContainer.addChild(this.builtInHeader);
		}

		this.mainContainer.addChild(this.mainViewContainer);
		this.renderWidgets(); // Initialize with default spacer
		this.mainContainer.addChild(this.widgetContainerAbove);
		this.renderRecap();
		for (const container of this.getPromptContextContainers()) {
			this.mainContainer.addChild(container);
		}
		this.mainContainer.addChild(this.liveRegion);
		this.mainContainer.addChild(this.editorContainer);
		this.mainContainer.addChild(this.liveRegionBelow);
		this.mainContainer.addChild(this.subagentSummaryLine);
		this.mainContainer.addChild(this.widgetContainerBelow);
		this.footerSlot.addChild(this.statusLine);
		this.footerSlot.addChild(this.footer);
		this.mainContainer.addChild(this.footerSlot);
		for (const component of this.getPromptDockComponents()) {
			this.promptDock.addChild(component);
		}
		this.ui.addChild(this.mainContainer);
		this.ui.setFocus(this.editor);

		this.setupKeyHandlers();
		this.setupEditorSubmitHandler();

		this.ui.start();
		// Decision 19: a stray stderr write while the chat draws the terminal would land mid-screen; it goes to a log.
		if (process.stderr.isTTY && process.stdout.isTTY) {
			this.restoreStderr = divertStrayStderr({
				logPath: path.join(getLogsDir(), "chat-stderr.log"),
				isLive: () => this.isInitialized && !this.ui.isStopped,
			});
		}
		this.chatScreen = new ChatScreen(
			{
				isTTY: process.stdout.isTTY === true,
				settings: this.settingsManager,
				enterFullscreen: () => this.applyFullscreen(true),
				exitFullscreen: () => this.applyFullscreen(false),
				enterLinear: () =>
					this.ui.enterLinear({ scroll: [this.headerContainer, this.chatContainer], dock: this.editorContainer }),
				probe: (cachePath) => this.ui.probeCapabilities({ cachePath }),
			},
			{
				...this.options.screenFlags,
				fullscreen: this.options.forceFullscreen === true || this.options.screenFlags?.fullscreen === true,
			},
		);
		this.screenNotice = this.chatScreen.start();
		this.fullscreenEnabled = this.chatScreen.mode === "fullscreen";
		this.isInitialized = true;

		await this.rebindCurrentSession();

		await this.renderInitialMessages();
		this.startChatSurface();
		if (this.screenNotice) {
			this.showStatus(this.screenNotice);
			this.screenNotice = undefined;
		}

		onThemeChange(() => {
			this.ui.invalidate();
			this.updateEditorBorderColor();
			this.ui.requestRender();
		});

		this.footerDataProvider.onBranchChange(() => {
			this.ui.requestRender();
		});

		await this.updateAvailableProviderCount();
	}

	/**
	 * "1 working — scriptonia — relay" (M03): static counts, written only when
	 * they change, never a spinner. `working` is passed at a turn's start and end,
	 * where the connection state may not have caught up yet.
	 */
	private updateTerminalTitle(working: boolean = this.isAgentStreaming()): void {
		const place = this.taskBoard?.repo ?? path.basename(this.getCurrentCwd());
		// C-a: this repository's tasks count too: "2 need you · 1 working — scriptonia — relay".
		const tasks = this.taskBoard ? taskCounts(this.taskBoard.views) : undefined;
		const counts = { needYou: tasks?.needYou ?? 0, working: (working ? 1 : 0) + (tasks?.working ?? 0) };
		const hub = getNotifyHub();
		if (hub) {
			hub.setTitle(place, counts);
		} else {
			// Before init (and in a bare test double) there is no terminal yet.
			this.ui?.terminal?.setTitle(formatWindowTitle(place, counts));
		}
	}

	async run(): Promise<InteractiveModeRunResult> {
		await this.init();
		this.adoptOrphanPromptDraft();
		this.restorePromptStashOnOpen();
		void this.loadContinueHint();

		// Global, environment-scoped notices (app update, extension updates, tmux setup)
		// belong on the agents view, not in a conversation. When the agents view already
		// showed them, skip the checks here entirely. (This is narrower than
		// `returnToAgentsView`, which is also set for direct daemon attaches that never
		// rendered the agents view and still want the in-session fallback.)
		const ownsGlobalStartupNotices = !this.options.agentsViewOwnsStartupNotices;
		const newVersionPromise = ownsGlobalStartupNotices ? checkForNewPiVersion(this.version) : undefined;
		// D-80: off unless the switch-off list check is switched on, and then at most an hourly request.
		const withdrawnPromise = ownsGlobalStartupNotices ? checkWithdrawnVersion(this.version) : undefined;
		const packageUpdatesPromise = ownsGlobalStartupNotices
			? checkForPackageUpdates({
					cwd: this.getCurrentCwd(),
					agentDir: getAgentDir(),
					settingsManager: this.settingsManager,
				})
			: undefined;
		const tmuxKeyboardWarningPromise = ownsGlobalStartupNotices ? checkTmuxKeyboardSetup() : undefined;
		this.watchModelCatalog();
		void this.options.modelCatalog?.refresh();

		const {
			migratedProviders,
			modelFallbackMessage,
			initialMessage,
			initialImages,
			initialMessages,
			initialPrompts,
		} = this.options;

		if (migratedProviders && migratedProviders.length > 0) {
			this.showWarning(`Migrated credentials to auth.json: ${migratedProviders.join(", ")}`);
		}

		if (this.options.startupNotice) {
			this.showWarning(this.options.startupNotice);
		}
		this.showRelaySignInExpiryOnce();
		this.spendGate?.atStart();

		// A damaged auth.json that any Relay process set aside is said here once, by whichever start claims the notice.
		const authCorruption = this.modelRegistry.authStorage.takeCorruptionNotice();
		if (authCorruption) {
			this.showWarning(formatAuthCorruptionNotice(authCorruption));
		}

		const modelsJsonError = this.modelRegistry.getError();
		if (modelsJsonError) {
			this.showError(`models.json error: ${modelsJsonError}`);
		}

		const startupPrompts: InteractiveInitialPrompt[] = [
			...(initialMessage ? [{ text: initialMessage, images: initialImages }] : []),
			...(initialMessages ?? []).map((text) => ({ text })),
			...(initialPrompts ?? []),
		];
		// One drive loop owns startup-prompt delivery: it retries on a 250ms cadence
		// while a model is missing or admission fails transiently, shows every
		// admission error, and skips a prompt after three failed attempts.
		// `startupPromptsSettled` is the user-submission barrier (startup prompts
		// stay ahead of user prompts). Its outcome distinguishes completed admission
		// from lifecycle cancellation so a resumed submit does not mutate torn-down
		// editor state or consume the client-owned durable stash.
		let startupPromptsDone = false;
		const startupAdmissionAbort = new AbortController();
		let settleStartupPrompts = (_outcome: StartupPromptBarrierOutcome) => {};
		const startupPromptsSettled = new Promise<StartupPromptBarrierOutcome>((resolve) => {
			settleStartupPrompts = (outcome) => {
				startupPromptsDone = true;
				resolve(outcome);
			};
		});
		/** Resolves false when the run lifecycle ended before the 250ms retry delay elapsed. */
		const startupRetryDelay = () =>
			new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => resolve(true), 250);
				timer.unref?.();
				void startupPromptsSettled.then(() => {
					clearTimeout(timer);
					resolve(false);
				});
			});
		const deliverStartupPrompts = async () => {
			let failures = 0;
			for (let next = 0; next < startupPrompts.length; ) {
				// The run lifecycle can settle the barrier while a prompt is being
				// admitted; stop instead of prompting a session we already left.
				if (startupPromptsDone) return;
				if (!this.getCurrentModel()) {
					if (!(await startupRetryDelay())) return;
					continue;
				}
				const prompt = startupPrompts[next]!;
				try {
					await this.agentConnection.prompt(prompt.text, {
						images: prompt.images,
						streamingBehavior: next === 0 ? "steer" : "followUp",
						queueIfBusy: true,
						signal: startupAdmissionAbort.signal,
					});
					failures = 0;
					next++;
				} catch (error) {
					if (startupPromptsDone || startupAdmissionAbort.signal.aborted) return;
					// An uncertain daemon admission may already be session-owned. Retrying
					// would duplicate it; only an acknowledged pre-ownership cancellation is safe.
					if (error instanceof AgentConnectionPromptAdmissionError && error.status === "owned") {
						failures = 0;
						next++;
						continue;
					}
					if (error instanceof AgentConnectionPromptAdmissionError && !error.cancelled) {
						// This attempt may already be session-owned, so never retry it. Preserve
						// it and every not-yet-attempted startup prompt in original order.
						this.retainStartupPromptDrafts(startupPrompts.slice(next));
						this.showError(error.message);
						settleStartupPrompts("retained");
						return;
					}
					const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
					if (++failures < 3) {
						this.showError(errorMessage);
						if (!(await startupRetryDelay())) return;
						continue;
					}
					this.showError(`Skipping startup prompt after 3 failed attempts: ${errorMessage}`);
					failures = 0;
					next++;
				}
			}
		};
		this.admitPendingStartupPrompts = startupPrompts.length > 0 ? () => startupPromptsSettled : undefined;

		let deferredStartupNotificationsShown = false;
		const showDeferredStartupNotifications = () => {
			if (deferredStartupNotificationsShown) {
				return;
			}
			deferredStartupNotificationsShown = true;

			// The agents view owns these for daemon sessions. When there is no agents view,
			// show them once at the top of a fresh session, but never append them under a
			// restored conversation where they read as disconnected clutter.
			if (!ownsGlobalStartupNotices || !this.isNewChat()) {
				return;
			}

			void withdrawnPromise?.then((withdrawn) => this.showWithdrawn(withdrawn)).catch(() => {});
			if (ownsGlobalStartupNotices && withdrawnCheckEnabled() && !this.withdrawnTimer) {
				this.withdrawnTimer = setInterval(() => {
					void checkWithdrawnVersion(this.version)
						.then((withdrawn) => this.showWithdrawn(withdrawn))
						.catch(() => {});
				}, WITHDRAWN_REFRESH_INTERVAL_MS);
				this.withdrawnTimer.unref?.();
			}

			void newVersionPromise
				?.then((newVersion) => {
					// H13: the update hint once per version, never at every start.
					if (newVersion && shouldShowUpdateHint(newVersion)) {
						this.showNewVersionNotification(newVersion);
					}
				})
				.catch(() => {});

			void packageUpdatesPromise
				?.then((updates) => {
					if (updates.length > 0) {
						this.showPackageUpdateNotification(updates);
					}
				})
				.catch(() => {});

			void tmuxKeyboardWarningPromise
				?.then((warning) => {
					if (warning) {
						this.showWarning(warning);
					}
				})
				.catch(() => {});
		};

		let modelFallbackWarningShown = false;
		const showModelFallbackWarning = () => {
			if (modelFallbackWarningShown) {
				return;
			}
			const action = this.getModelFallbackWarningAction(modelFallbackMessage);
			modelFallbackWarningShown = true;
			if (action === "show" && modelFallbackMessage) {
				// "No AI connected yet" was written before first run signed in: said again now, it names Relay's own models
				// when they are on for the account (20 Nov 2026), and is never said while they have just not answered yet.
				if (isNoModelsAvailableMessage(modelFallbackMessage)) this.sayNoAiUnlessRelayModelsAnswer();
				else this.showWarning(modelFallbackMessage);
			} else if (!modelFallbackMessage && !this.hasUsableModel()) {
				// A chat in the background service brings no fallback message with it: no model is said the same way.
				this.sayNoAiUnlessRelayModelsAnswer();
			}
		};

		// Before first run: a machine whose Claude sign-in was just removed is asked to continue on the Claude plan.
		await this.continueOnClaudePlanAfterSignInRemoval();
		// D-72 and decision 6: the anonymous counts' notice, once per install, in first run's last step or as a note in the
		// chat; nothing is sent until it has been shown.
		const countsNotice = pendingCountsNotice();
		await this.runStartupOnboarding();
		// Relay is not usable until it is signed in: anything first run left unsigned stops here.
		await this.spendGate?.requireSignIn();
		// First run set itself up: one line says what, then the normal chat (auto-setup.ts).
		if (this.firstRunCompleted) await this.showFirstRunDone();
		if (countsNotice) {
			this.showCountsNotice(countsNotice);
			markCountsNoticeShown();
		}
		// A sign-in during first run changes what the footer says: read the gate again rather than wait out its cache.
		this.spendGate?.state(true);
		// D-81 (amended 24 Oct 2026): in a repository, first run ends on a first task from it, read in the background.
		if (this.firstRunCompleted && isOnboardingModelReady(this.getOnboardingState())) {
			void readRepo(this.getCurrentCwd()).then((repo) => {
				if (repo) this.offerFirstTask();
			});
		}
		// D-101: the week's "what Relay learned" note for this repository, once, while the router is switched on.
		if (metaRouterEnabled()) {
			void takeLearnedNote({ cwd: this.getCurrentCwd() }).then((note) => note && this.showLearnedNote(note));
		}
		showDeferredStartupNotifications();
		showModelFallbackWarning();
		void this.maybeWarnAboutAnthropicSubscriptionToken();
		void deliverStartupPrompts().then(
			() => settleStartupPrompts("admitted"),
			() => settleStartupPrompts("admitted"),
		);

		// Enter/Alt+Enter submit directly through AgentConnection. Wait for the
		// lifecycle signal exactly once; a returned editor value has already been
		// admitted and must never be submitted again here.
		try {
			await this.getUserInput();
		} finally {
			startupAdmissionAbort.abort();
			settleStartupPrompts("lifecycle-cancelled");
			this.admitPendingStartupPrompts = undefined;
		}

		const state = this.connectionState;
		// ← from an empty new chat that offered the folder's last session lands on that session in the agents view,
		// so Enter continues it. The empty chat itself is a draft the agents view does not list.
		const continueTarget =
			this.agentsViewRequest === "agents_view" && this.isNewChat() ? this.continueTarget : undefined;
		return {
			type: this.agentsViewRequest ?? "agents_view",
			source: {
				activeSessionId: state?.activeSessionId,
				sessionFile: state?.sessionFile,
				sessionId: state?.sessionId ?? this.promptStashSessionId ?? "",
				sessionName: state?.sessionName,
				cwd: state?.cwd ?? this.getCurrentCwd(),
			},
			...(continueTarget ? { select: { sessionId: continueTarget.id } } : {}),
		};
	}

	/** Whether the chat has said "no AI" (or that Relay's models are ready) this session: it is said once. */
	private noAiSaid = false;

	/**
	 * What the chat says when no AI is ready (25 Nov 2026). A signed-in person whose Relay models have not answered yet has
	 * an AI: Relay asks the model service again and, when it answers, puts the chat on Relay's models and says so in one
	 * line. Only when they are off, need credits or still do not answer does it say how to connect one. Said once a session.
	 */
	private sayNoAiUnlessRelayModelsAnswer(): void {
		if (this.noAiSaid) return;
		this.noAiSaid = true;
		const readiness = this.relayModelsReadinessHere();
		if (readiness !== "no-answer" && readiness !== "ready") {
			this.showStatus(formatNoModelsAvailableMessage({ relayModels: readiness }));
			return;
		}
		void (async () => {
			// Asked now, then every 30 s for 5 minutes while there is still no AI: the line said the chat would switch.
			let said = false;
			for (let ask = 0; ask < 11 && !this.isShuttingDown; ask++) {
				if (ask > 0) await new Promise((resolve) => setTimeout(resolve, 30_000).unref());
				if (this.hasUsableModel()) return;
				const now = await this.relayModelsForFirstRun().catch((): RelayModelsReadiness => "off");
				if (this.hasUsableModel()) return;
				if (now === "ready") {
					await this.useRelayModelsAtFirstRun().catch(() => undefined);
					if (this.hasUsableModel()) {
						this.showStatus(RELAY_MODELS_READY_LINE);
						this.ui.requestRender();
						return;
					}
				}
				if (!said) {
					said = true;
					this.showStatus(formatNoModelsAvailableMessage({ relayModels: now }));
					this.ui.requestRender();
				}
				// Off or out of credits is an answer: asking again changes nothing.
				if (now !== "no-answer") return;
			}
		})();
	}

	/** Whether Relay's own models can run for this account now, from files only: "ready", "needs-credits" or "off". */
	private relayModelsReadinessHere(): RelayModelsReadiness {
		try {
			const agentDir = getAgentDir();
			return relayModelsReadiness(relayModelsState({ agentDir }), cachedCredits(agentDir)?.credits.balance);
		} catch {
			return "off";
		}
	}

	private getModelFallbackWarningAction(modelFallbackMessage: string | undefined): ModelFallbackWarningAction {
		if (!modelFallbackMessage) {
			return "suppress";
		}
		// The no-models warning is a snapshot from whichever process created the
		// session; trust the live connection over it (e.g. credentials only
		// visible to the daemon, or added after the snapshot was taken).
		if (isNoModelsAvailableMessage(modelFallbackMessage) && this.hasUsableModel()) {
			return "suppress";
		}
		return "show";
	}

	private getOnboardingState(): OnboardingStartupState {
		return {
			settingsManager: this.settingsManager,
			modelRegistry: this.modelRegistry,
			model: this.getCurrentModel(),
			signInFirstPending: signInFirstEnabled() && !isRelayAccountLinked(),
		};
	}

	private shouldRunOnboarding(): boolean {
		return shouldRunOnboarding(this.getOnboardingState());
	}

	/**
	 * First run is settled for good: finished, or put off with Skip or "not now". The step it was on is forgotten, so
	 * the next start does not resume it.
	 */
	private settleOnboarding(): void {
		if (!this.settingsManager.getOnboardingShown()) {
			this.settingsManager.setOnboardingShown(true);
		}
		if (this.settingsManager.getOnboardingStep() !== undefined) {
			this.settingsManager.setOnboardingStep(undefined);
		}
	}

	/** The step first run is on, kept in settings so a start after the terminal closed opens on it again. */
	private rememberOnboardingStep(step: OnboardingStep): void {
		if (this.settingsManager.getOnboardingStep() !== step) {
			this.settingsManager.setOnboardingStep(step);
		}
	}

	/**
	 * The spend cap, set without asking (D-81, amended 24 Oct 2026): $25 a task and $100 a day, as first run's question
	 * used to propose, keeping any ceiling already in policies.json. Never fails first run.
	 */
	private async setDefaultSpendCap(): Promise<void> {
		// D-107 (the founder's decision 4): on a Claude or ChatGPT plan, a task's budget is 25% of the 5-hour window with
		// 20% of the week kept (written to .relay/config.toml by first run), so no dollar cap is written. Any other plan
		// sign-in writes none either. A dollar cap is for an API key alone.
		if (this.budgetOnPlan()) return;
		try {
			const policy = await readOrgPolicy();
			if (policy.maxUsdPerTask === undefined || policy.maxUsdPerDay === undefined) {
				const cap = proposedSpendCap(policy);
				await writeSpendCeilings({ maxUsdPerTask: cap.perTaskUsd, maxUsdPerDay: cap.perDayUsd });
			}
		} catch {
			// A policies file that cannot be read is left as it is; the queue says why when it reads it.
		}
	}

	/**
	 * Decision 4's unit for a task's budget (first-run fixes, 30 Oct 2026): a share of the plan, unless an API key the
	 * person gave is in use. The chat on a plan sign-in is on a plan; the chat on a key (stored, in the environment or
	 * in models.json) is not; any other chat is on a plan when claude or codex is connected with one, as the header's
	 * "up to 25% of a 5-hour window per task" already says.
	 */
	private budgetOnPlan(): boolean {
		const model = this.getCurrentModel();
		if (this.chatRunsOnPlan() || isPlanModel(model)) return true;
		const agentsOnPlan = this.headerAgents.some((agent) => agent.ready && agent.plan !== undefined);
		// Decision 10 (canvas round 2): with the race on, tasks run on claude and codex, so when either is connected on a
		// plan a task's budget is a share of that plan whatever the chat runs on (O09 has no "cap $25 a task" row).
		if (agentsOnPlan && metaRouterEnabled()) return true;
		if (model && this.chatUsesApiKey(model.provider)) return false;
		return agentsOnPlan;
	}

	/**
	 * Whether the chat's provider is paid with an API key the person gave: stored with /connect, in the environment, or
	 * in models.json. A provider an extension registers brings its own way to pay, so its key is not counted.
	 */
	private chatUsesApiKey(provider: string): boolean {
		if (this.modelRegistry.authStorage.get(provider)?.type === "api_key") return true;
		const source = this.modelRegistry.getProviderAuthStatus(provider).source;
		if (source === "environment") return true;
		if (this.modelRegistry.isExtensionProvider(provider)) return false;
		return source === "models_json_key" || source === "models_json_command";
	}

	/** Whether the chat's AI is a plan sign-in (Claude Pro/Max, ChatGPT, Copilot), not an API key. */
	private chatRunsOnPlan(): boolean {
		const model = this.getCurrentModel();
		if (!model) return false;
		if (model.provider === CLAUDE_PLAN_PROVIDER) return true;
		return this.modelRegistry.authStorage.get(model.provider)?.type === "oauth";
	}

	/** /settings' spending limit: a task's cap, with the day's raised to it when it would be lower; null clears both. */
	private async setSpendCap(perTaskUsd: number | null): Promise<void> {
		try {
			const policy = await readOrgPolicy();
			if (perTaskUsd === null) {
				const {
					version: _version,
					updatedAt: _updatedAt,
					maxUsdPerTask: _task,
					maxUsdPerDay: _day,
					...rest
				} = policy;
				await writeOrgPolicy(rest);
			} else {
				await writeSpendCeilings({
					maxUsdPerTask: perTaskUsd,
					maxUsdPerDay: Math.max(policy.maxUsdPerDay ?? FIRST_RUN_SPEND_CAP.perDayUsd, perTaskUsd),
				});
			}
		} catch (error) {
			this.showError(`The spending limit was not saved: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** C01: what the header and banner show, read live so the agents and branch fill in once known. */
	private chatHeaderData() {
		return {
			version: this.version,
			cwd: () => this.getCurrentCwd(),
			// T01's words outside a repository ("~ · not a repo"), never a branch of the home folder (1 Nov 2026).
			branch: () =>
				this.footerDataProvider.getGitBranch() ??
				(fs.existsSync(this.getCurrentCwd()) && findGitPaths(this.getCurrentCwd()) === null
					? "not a repo"
					: undefined),
			agents: () => this.headerAgents,
			// Design spec H13 (1 Nov 2026): no tips at rest. **Amendment, 1 Nov 2026 (developer-grade round):** where you
			// left off is not a tip: reopening Relay in a folder says its last chat, how long ago, and how to pick it up
			// ("Last chat here: “…” · 2h ago · /resume picks it up"), while this chat is still new. Home shows the tasks.
			hint: () =>
				this.continueTarget && this.isNewChat() ? formatLastChat(this.continueTarget, Date.now()) : undefined,
		};
	}

	/**
	 * C-a (wave 2): starts the chat surface. The Home block goes into the chat after what is already there (with C01's
	 * What's new under it on a banner start), then every part in `CHAT_SURFACE_PARTS`; the tasks are read now and
	 * every `TASK_BOARD_REFRESH_MS`, and keys go to the parts' handlers before the prompt. Never fails the chat.
	 */
	private startChatSurface(): void {
		const host: ChatSurfaceHost = {
			requestRender: () => this.ui.requestRender(),
			columns: () => this.ui.terminal.columns,
			rows: () => this.ui.terminal.rows,
			cwd: () => this.getCurrentCwd(),
			now: () => Date.now(),
			board: () => this.taskBoard,
			refreshBoard: () => this.refreshTaskBoard(),
			appendToChat: (component) => {
				this.chatContainer.addChild(component);
				this.ui.requestRender();
			},
			// Latest means last: anything at all put in the chat after it (a message, a command's output, a notice).
			isLatestInChat: (component) => this.chatContainer.children.at(-1) === component,
			focus: (component) => {
				this.ui.setFocus(component);
				this.ui.requestRender();
			},
			focusEditor: () => this.focusEditor(),
			editorText: () => this.editor.getText(),
			setEditorText: (text) => {
				this.editor.setText(text);
				this.focusEditor();
			},
			typeIntoEditor: (data) => {
				this.focusEditor();
				this.editor.handleInput(data);
			},
			replacePrompt: (component) => {
				// P3's choices take the prompt's place (T00: the prompt is the bottom three rows' first two).
				this.promptReplacement = component;
				this.editorContainer.clear();
				if (component) {
					this.editorContainer.addChild(component);
					this.ui.setFocus(component);
				} else {
					this.editorContainer.addChild(this.editor as Component);
					this.focusEditor();
				}
				this.ui.requestRender();
			},
			promptReplacement: () => this.promptReplacement,
			openUrl: (url) => openUrl(url),
			runTaskVerb: (verb, args) => this.handleTaskVerbCommand(verb, args ?? ""),
			showOverlay: (component, options) => this.ui.showOverlay(component, options),
			showStatus: (text) => this.showStatus(text),
			isStreaming: () => this.isAgentStreaming(),
			planMeter: (columns, room) => this.renderPlanMeter(columns, room),
			branch: () => this.footerDataProvider.getGitBranch() ?? undefined,
			handOver: (run) => this.runWithTerminalHandedOver(run),
			// T20, decision 15: a /chat turn runs on the chat's own model with read-only tools (core/chat-mode).
			askChat: async (turn, onEvent) => {
				this.readOnlyChatListeners.set(turn.id, onEvent);
				try {
					await this.agentConnection.startSideQuestion(turn.id, turn.question, turn.previousTurns, {
						mode: "chat",
					});
				} catch (error) {
					this.readOnlyChatListeners.delete(turn.id);
					throw error;
				}
			},
			abortChat: (id) => {
				void this.agentConnection.abortSideQuestion(id).catch(() => undefined);
			},
			chatModel: () => {
				const model = this.getCurrentModel();
				return model ? { provider: model.provider, id: model.id, name: model.name } : undefined;
			},
		};
		try {
			// Item 22 and 20 Nov 2026: the banner above is the top on every start, the first run's too; Home draws no box.
			const kind = this.welcome === "first-run" ? this.welcome : undefined;
			this.chatSurfaceHost = host;
			this.chatSurface.attach(host, [
				homePart({
					// T04/T23: the week counts the finished tasks this machine kept, not only those still on the board.
					history: (views, now) =>
						historyOf(views, now, finishedOffBoard(readFinished(this.finishedFile()), views, now)),
					// O09: the first task first run ends on is the screen; Home says nothing above it.
					quiet: () => this.firstRunCompleted && this.taskBoard?.views.length === 0,
					suggestions: () => readHomeSuggestions(this.getCurrentCwd()),
					// P3: no recap on a banner start; the banner already says what is going on.
					lastSeen: () => (kind ? undefined : readSeen(this.getCurrentCwd())),
					markSeen: (seen) => writeSeen(this.getCurrentCwd(), seen),
				}),
				...CHAT_SURFACE_PARTS,
			]);
		} catch {
			return;
		}
		this.ui.addInputListener((data) => {
			const editorFocused = (this.editor as { focused?: boolean }).focused === true;
			const context: KeyContext = {
				editorFocused,
				editorEmpty: editorFocused && this.editor.getText().length === 0,
				streaming: this.isAgentStreaming(),
			};
			return this.chatSurface.routeKey(data, context) ? { consume: true } : undefined;
		});
		void this.refreshTaskBoard();
		this.taskBoardTimer = setInterval(() => void this.refreshTaskBoard(), TASK_BOARD_REFRESH_MS);
		this.taskBoardTimer.unref?.();
		void this.readHeaderAgents();
	}

	private stopChatSurface(): void {
		if (this.taskBoardTimer) clearInterval(this.taskBoardTimer);
		this.taskBoardTimer = undefined;
		this.chatSurface.dispose();
	}

	/** Reads this repository's tasks through the task verbs' port, as `relay status` does. One read at a time. */
	private refreshTaskBoard(): Promise<TaskBoard | undefined> {
		// The home folder, or any folder in no repository, has no tasks (1 Nov 2026): never read ~ as a repository.
		const read = (): Promise<TaskBoard | undefined> => {
			const repo = this.workRepoCwd();
			return fs.existsSync(repo) && findGitPaths(repo) === null
				? Promise.resolve(undefined)
				: queueTaskPorts(repo, { chat: true }).board();
		};
		this.taskBoardReading ??= read()
			.catch(() => undefined)
			.then((board) => {
				this.taskBoard = board;
				if (board) noteFinished(this.finishedFile(), finishedOf(board.views, rowLabel), Date.now());
				this.chatSurface.publishBoard(board);
				this.updateTerminalTitle();
				return board;
			})
			.finally(() => {
				this.taskBoardReading = undefined;
			});
		return this.taskBoardReading;
	}

	/** C01: the agents for the header, as first run finds them: installed, signed in, and the plan. */
	private async readHeaderAgents(): Promise<void> {
		try {
			const ports = this.firstRunAgentsPorts();
			const found = await Promise.all(AGENT_NAMES.map((name) => ports.detect(name).catch(() => undefined)));
			this.headerAgents = found
				.filter((status) => status?.installed === true)
				.map((status) => ({
					name: status!.name,
					ready: status!.signedIn,
					...(status!.plan ? { plan: status!.plan } : {}),
				}));
			this.ui.requestRender();
		} catch {
			// The header shows without the agents.
		}
	}

	/** Item 22's "What's new": three short lines from this version's changelog entry, under the banner. */
	private whatsNewShort(): string[] {
		try {
			const entry = parseChangelog(getChangelogPath()).find(
				(each) => `${each.major}.${each.minor}.${each.patch}` === this.version,
			);
			return entry ? whatsNewLines(entry.content, 3) : [];
		} catch {
			return [];
		}
	}

	/**
	 * D-107: the machine's plan meter. The chat's own turns on the Claude plan report into it; Codex says its windows
	 * only in its session files, so the newest one is read at start and once a minute. Never fails the chat.
	 */
	private startPlanUsage(): void {
		try {
			this.planUsage = new PlanUsageStore(getAgentDir());
			setPlanUsageSink(this.planUsage);
		} catch {
			return;
		}
		const lookAtCodex = () => {
			void latestCodexReading(process.env)
				.then((reading) => {
					const kept = reading ? this.planUsage?.latest("codex") : undefined;
					if (reading && (!kept || reading.at > kept.at)) {
						this.planUsage?.record(reading);
						this.ui.requestRender();
					}
				})
				.catch(() => undefined);
		};
		lookAtCodex();
		this.planUsageTimer = setInterval(lookAtCodex, PLAN_USAGE_REFRESH_MS);
		this.planUsageTimer.unref?.();
	}

	private stopPlanUsage(): void {
		if (this.planUsageTimer) clearInterval(this.planUsageTimer);
		this.planUsageTimer = undefined;
		setPlanUsageSink(undefined);
	}

	/** The status line's right side: "claude 5h 34% · wk 52% │ codex 5h 18% · wk 30%", coloured by M03's rules. */
	/** The Relay plan's cloud minutes this month, read from the plan cache at most once a minute (no network). */
	private cloudTime(): CloudTime | undefined {
		const now = Date.now();
		if (!this.cloudTimeRead || now - this.cloudTimeRead.at >= 60_000) {
			let cloud: CloudTime | undefined;
			try {
				const sandbox = cachedPlan(undefined, now).plan.sandbox;
				cloud = sandbox
					? { availableMinutes: sandbox.availableMinutes, usedMinutes: sandbox.usedMinutes }
					: undefined;
			} catch {
				cloud = undefined;
			}
			this.cloudTimeRead = { at: now, cloud };
		}
		return this.cloudTimeRead.cloud;
	}

	private cloudTimeRead: { at: number; cloud: CloudTime | undefined } | undefined;

	/**
	 * The plan meter, "Claude 12% of 5h · ChatGPT 3% of 5h": the status line's money while the chat runs on a plan
	 * (tui-craft-spec §6), and nothing on Relay's models or a key, where the money segment speaks instead.
	 */
	private renderPlanMeter(columns: number, room: number): string | undefined {
		if (this.statusMoneyMode() !== "plan") return undefined;
		// One source with first run's check and `relay plans` (`readings.ts`): the stand-in's numbers where it sets any.
		// The chat's own plan when it is one Relay reads ("Claude 12% of 5h"), so the phrase stays one fixed phrase.
		const own = PLAN_READING_OF[this.getCurrentModel()?.provider ?? ""];
		const all = planReadingsNow(this.planUsage);
		const readings =
			own && all.some((reading) => reading.provider === own)
				? all.filter((reading) => reading.provider === own)
				: all;
		if (readings.length === 0) return undefined;
		return formatPlanMeter(readings, {
			columns,
			room,
			paint: (role, text) => theme.fg(METER_ROLES[role], text),
		});
	}

	/**
	 * What the status line's money speaks of, decided once the chat's model is known and kept while the chat's AI stays
	 * the same (its model, a plan sign-in, a key of its own), so a read of Relay's models a moment later never flips the
	 * phrase (25 Nov 2026: "cap $25 a task" turned into "limit $5 a task" while the model loaded). Undecided ("nothing
	 * yet") is decided again on the next frame.
	 */
	private statusMoneyMode(): MoneyMode | undefined {
		const model = this.getCurrentModel();
		if (!model) return undefined;
		const onPlan = isPlanModel(model) || this.chatRunsOnPlan();
		const ownConnected = !isRelayModelProvider(model.provider) && this.modelRegistry.hasConfiguredAuth(model);
		const key = `${model.provider}/${model.id}/${onPlan}/${ownConnected}`;
		const kept = this.moneyModeKept;
		if (kept && kept.key === key && kept.mode !== undefined) return kept.mode;
		const mode = statusMoneyMode({
			provider: model.provider,
			onPlan,
			ownConnected,
			relayModelsOn: () => this.relayModelsOnForStatus(),
		});
		this.moneyModeKept = { key, mode };
		return mode;
	}

	private moneyModeKept: { key: string; mode: MoneyMode | undefined } | undefined;

	/** The highest credits balance seen this session: the amount turns amber once it runs low against it. */
	private creditsPeak = 0;

	/** The credits balance as this machine last read it (`cachedCredits`, files only); undefined before the site sent one. */
	private statusCreditsBalance(): number | undefined {
		try {
			return cachedCredits()?.credits.balance;
		} catch {
			return undefined;
		}
	}

	/** The money segment, coloured: the amount bright (credits amber when low), the words around it muted. */
	private statusMoney(views: readonly TaskView[] | undefined): string | undefined {
		const mode = this.statusMoneyMode();
		if (mode === undefined || mode === "plan") return undefined;
		let balance: number | undefined;
		let low = false;
		if (mode === "relay") {
			balance = this.statusCreditsBalance();
			if (balance !== undefined) {
				this.creditsPeak = Math.max(this.creditsPeak, balance);
				low = balance <= 0 || isRunningLow(balance, this.creditsPeak);
			}
		}
		const words = statusMoneyWords({ mode, views, balance, sessionCostUsd: this.sessionCostUsd });
		if (!words) return undefined;
		if (!low || balance === undefined) return theme.fg("muted", words);
		const credits = creditsWords(balance);
		const at = words.lastIndexOf(credits);
		return at < 0
			? theme.fg("muted", words)
			: `${theme.fg("muted", words.slice(0, at))}${theme.fg("warning", usdWords(balance))}${theme.fg("muted", " credits")}`;
	}

	private async runStartupOnboarding(): Promise<boolean> {
		if (!this.shouldRunOnboarding()) {
			return false;
		}

		const startedAt = Date.now();
		let outcome: TelemetryOnboardingOutcome = "aborted";
		let flow: OnboardingFlowOutcome | undefined;
		try {
			// D-119: whether Relay's models are known to be on, asked beside the first screen, never before it; any failure
			// is off. Only the ways in (listed after Esc stops a wait) read it: the welcome is one text either way (25 Nov
			// 2026), so nothing already drawn changes under the reader when the answer comes.
			setRelayWelcome(false);
			void relayModelsKnownOn({ agentDir: getAgentDir() })
				.then((on) => {
					if (!on) return;
					setRelayWelcome(true);
					this.ui.requestRender();
				})
				.catch(() => undefined);
			flow = await this.runOnboardingFlow();
			// Finished or put off on purpose settles first run. Left part-way (the interrupt key) keeps the step it was
			// on, as a terminal closed mid-way does, and the next start opens there (PLAN §8).
			if (flow.completed || flow.notNow) {
				this.settleOnboarding();
				// No spend-cap question (D-81, amended 24 Oct 2026): the cap is set without asking, shown in the status line.
				await this.setDefaultSpendCap();
			}
			this.firstRunCompleted = flow.completed;
			await this.settingsManager.flush();
			outcome = flow.completed && isOnboardingModelReady(this.getOnboardingState()) ? "success" : "aborted";
			return true;
		} catch (error) {
			outcome = "error";
			countFirstRunEnd("ERROR");
			// A flow that throws would throw again at every start; settling it keeps the terminal usable.
			this.settleOnboarding();
			throw error;
		} finally {
			const model = this.getCurrentModel();
			const authStatus = model ? this.modelRegistry.getProviderAuthStatus(model.provider) : undefined;
			const storedCredential = model ? this.modelRegistry.authStorage.get(model.provider) : undefined;
			void captureOnboardingCompleted({
				agentDir: getAgentDir(),
				settingsManager: this.settingsManager,
				durationMs: Date.now() - startedAt,
				outcome,
				provider: model?.provider,
				authSource: authStatus?.source,
				storedCredentialType: storedCredential?.type,
				lastStep: flow?.lastStep,
				providerConnected: flow?.providerConnected,
			}).catch(() => {});
		}
	}

	/**
	 * First run sets itself up (auto-setup.ts, 23 Nov 2026). The one thing it asks of the person is approving the Relay
	 * sign-in in the browser, which it starts by itself; then it decides the chat's AI with no question (claude signed in,
	 * else Relay's own models, else ChatGPT or a key found here) and ends in the chat. Connect AI is shown, as one list,
	 * only when there is nothing to use; the model list only when no model can be chosen for the AI connected.
	 *
	 * The step it is on is remembered in settings. Finishing and Esc ("not now") on Connect AI settle first run; the
	 * interrupt key, or the terminal closing, leaves it part-way, and the next start opens there again.
	 *
	 * One overlay is mounted for the whole flow and its body is swapped per step. There is deliberately no
	 * conceal()/show() pair as in showConfigurationMenu: ENG-4658 pins that an onboarding overlay is never hidden while
	 * a login is in flight, and with setHidden unreachable that invariant holds by construction rather than by ordering.
	 */
	private runOnboardingFlow(): Promise<OnboardingFlowOutcome> {
		// Load-bearing: re-registers the built-in OAuth providers before the
		// selector reads them.
		this.modelRegistry.refresh();
		const noBrowser = detectNoBrowser();
		const authFlows = this.createAuthFlows(noBrowser);
		const allProviderOptions = authFlows
			.getLoginProviderOptions()
			.filter((option) => (option.category ?? "provider") === "provider");
		// Present only while the Claude plan route is on; first run lists it first.
		const claudePlanOption = allProviderOptions.find((option) => option.id === CLAUDE_PLAN_PROVIDER);
		// Three choices, then Other…: Claude Pro/Max, one sign-in and a key while the route is on; two sign-ins and a key
		// while it is off.
		const connectOptions = getConnectProviderOptions(allProviderOptions, claudePlanOption ? 1 : 2);
		const chatgptOption = allProviderOptions.find(
			(option) => option.id === "openai-codex" && option.authType === "oauth",
		);

		return new Promise((resolve) => {
			let handle: Pick<OverlayHandle, "hide" | "focus"> | undefined;
			let settled = false;
			let removed = false;
			// With sign in first on (D-81, the default), a machine not signed in signs in first.
			const steps = onboardingSteps(isRelayAccountLinked(), signInFirstEnabled());
			const relayFirst = steps[0] === "relay";
			const initialStep: OnboardingStep = resumeOnboardingStep(steps);
			let lastStep: OnboardingStep = initialStep;
			let providerConnected = false;
			// A fresh first run (nothing saved yet) plays the welcome banner on its first screen; a resume never does (O03).
			const freshRun = this.settingsManager.getOnboardingStep() === undefined;
			// The Relay account step's sign-in: started as the screen opens, and stopped whenever the flow ends.
			let relayDriver: RelaySignInDriver | undefined;
			// Why that sign-in did not finish, said in the chat when the person goes on from the failure.
			let relayProblem: string | undefined;
			// What the chat runs on once first run ends, for its one line (auto-setup.ts).
			let chatName: string | undefined;
			let menu: OnboardingMenuComponent;
			this.rememberOnboardingStep(initialStep);
			// D-72: each step reached, once per run of first run.
			const countedSteps = new Set<string>();
			const countStep = (step: OnboardingStep) => {
				const code = firstRunStepCode(step);
				if (countedSteps.has(code)) return;
				countedSteps.add(code);
				countFirstRunStep(code);
			};
			countStep(initialStep);
			// Look at this computer for an AI it already has, now, so the answer is there once the sign-in is approved: the
			// person is usually still in the browser.
			const found = this.findFirstRunAi(claudePlanOption !== undefined);

			const hide = () => {
				if (removed) return;
				removed = true;
				handle?.hide();
				this.ui.requestRender();
			};
			const finish = (end: "completed" | "not_now" | "left") => {
				if (settled) return;
				settled = true;
				// Leaving must never leave a Relay sign-in polling behind it.
				relayDriver?.dispose();
				menu.dispose();
				hide();
				countFirstRunEnd(end === "completed" ? "COMPLETED" : end === "not_now" ? "NOT_NOW" : "LEFT");
				if (end === "not_now") {
					if (isOnboardingModelReady(this.getOnboardingState())) this.showStatus(firstRunPutOffLine(true));
					else this.sayNoAiUnlessRelayModelsAnswer();
				} else if (end === "left") {
					this.showStatus(`Setup paused. It opens at the same step the next time ${APP_NAME} starts.`);
				} else {
					const model = this.getCurrentModel();
					this.firstRunChat =
						model?.provider === RELAY_MODELS_PROVIDER
							? { kind: "relay" }
							: model
								? { kind: "own", name: chatName ?? model.name }
								: undefined;
				}
				// The sign-in gate asks straight after (requireSignIn, right after first run), so the line says so.
				if (relayFirst && !isRelayAccountLinked() && end !== "left") {
					this.showStatus(
						relayProblem
							? `Not signed in to Relay: ${relayProblem} Sign in to start.`
							: "Not signed in to Relay yet. Sign in to start.",
					);
				}
				resolve({ completed: end === "completed", notNow: end === "not_now", lastStep, providerConnected });
			};
			/** Reached a step: remembered and counted. Its screen opens only when it asks something (`goTo`). */
			const reach = (step: OnboardingStep) => {
				lastStep = step;
				this.rememberOnboardingStep(step);
				countStep(step);
			};
			const goTo = (step: OnboardingStep) => {
				reach(step);
				menu.setActiveStep(step);
			};

			/** The model is ready: first run is done. */
			const afterModel = () => {
				if (settled) return;
				menu.markStepComplete("connect");
				menu.markStepComplete("choose");
				finish("completed");
			};
			/**
			 * The AI is connected: its recommended model is taken unless the model in use already runs on it, so nobody is
			 * asked to choose. Only when neither is there does the model list open.
			 */
			const chooseFor = async (providerId: string | undefined) => {
				const current = this.getCurrentModel();
				if (current && (providerId === undefined || current.provider === providerId)) {
					if (this.isModelProviderConfigured(current)) {
						afterModel();
						return;
					}
				}
				const catalog = this.getCachedModelCandidates();
				const own = providerId ? new Set([providerId]) : this.connectionConfiguredProviders;
				const pick =
					getRecommendedModels(own, catalog)[0] ??
					getRecommendedModels(this.connectionConfiguredProviders, catalog)[0];
				if (pick) {
					try {
						await this.completeModelSelection(pick);
						if (!settled) afterModel();
						return;
					} catch (error) {
						if (!settled) this.showError(error instanceof Error ? error.message : String(error));
					}
				}
				if (settled) return;
				menu.updateModels(
					this.getCurrentModel(),
					getRecommendedModels(this.connectionConfiguredProviders, catalog),
					this.connectionConfiguredProviders,
				);
				goTo("choose");
			};

			/** A sign-in or a key that worked: on to its model. Anything else stays on the screen that asked. */
			const connected = (result: AuthenticationResult) => {
				if (settled) return;
				// Reclaim focus before anything else: the sign-in mounts its own
				// overlay above this one and pops it on completion, and showOverlay
				// snapshots the focus target at push time.
				handle?.focus();
				menu.refreshAuthentication();
				if (result.status !== "success") return;
				providerConnected = true;
				if (result.providerId === CLAUDE_PLAN_PROVIDER) {
					// The sign-in already chose the model (Claude Sonnet 5.5 when there was none that runs).
					if (this.getCurrentModel()?.provider === CLAUDE_PLAN_PROVIDER) {
						afterModel();
						return;
					}
				}
				void chooseFor(result.providerId);
			};
			const failed = (error: unknown) => {
				handle?.focus();
				if (!settled) this.showError(error instanceof Error ? error.message : String(error));
			};
			/* D-72: a model provider that could not be connected during first run. The Claude and ChatGPT plans count their
			   own, more precise codes where the sign-in fails (auth-flows.ts), so one failure is one count. */
			const countConnectFailed = (providerId: string | undefined) => {
				if (providerId === CLAUDE_PLAN_PROVIDER || providerId === "openai-codex") return;
				countBlocked("ONBOARDING_CONNECT_FAILED");
			};
			const loginWith = (provider: AuthSelectorProvider): Promise<AuthenticationResult> =>
				authFlows.loginProvider(provider).then(
					(result) => {
						if (result.status === "failed") countConnectFailed(provider.id);
						return result;
					},
					(error: unknown) => {
						countConnectFailed(provider.id);
						throw error;
					},
				);
			const connect = (provider: AuthSelectorProvider) => {
				if (settled) return;
				void loginWith(provider).then(connected, failed);
			};
			// The API-key row: the key providers, then the masked key entry that says which bill a key lands on.
			const connectWithKey = () => {
				if (settled) return;
				void authFlows
					.runLogin({
						authType: "api_key",
						modelProvidersOnly: true,
						title: "Connect AI with an API key",
						subtitle: "A key bills your platform account, not a subscription. Choose whose key it is.",
					})
					.then((result) => {
						if (result.status === "failed") countConnectFailed(undefined);
						connected(result);
					})
					.catch((error: unknown) => {
						countConnectFailed(undefined);
						failed(error);
					});
			};

			/**
			 * The picker, "Which AI should do the work?": nothing on this computer or the account could be used by itself
			 * (auto-setup.ts). Relay's models lead it whenever they are on for the account, said before it opens so the list
			 * never changes under the reader (the TUI craft spec §3.3).
			 */
			const askForAi = (relay: RelayModelsReadiness = this.relayModelsReadinessHere()) => {
				if (settled) return;
				const agentDir = getAgentDir();
				menu.setRelayModels(
					relay === "ready"
						? { state: "ready", balance: cachedCredits(agentDir)?.credits.balance }
						: relay === "needs-credits"
							? { state: "needs-credits" }
							: undefined,
				);
				goTo("connect");
			};
			/** The Relay's models row: on them now, or (no credits yet) the chat opens and says how to add some. */
			const useRelayModelsRow = (relay: PickerRelayModels) => {
				if (settled) return;
				if (relay.state === "needs-credits") {
					finish("not_now");
					return;
				}
				void (async () => {
					await this.useRelayModelsAtFirstRun().catch(() => undefined);
					if (settled) return;
					handle?.focus();
					if (isOnboardingModelReady(this.getOnboardingState())) afterModel();
					else this.showError("Relay's models did not answer. Try again in a moment, or choose another AI.");
				})();
			};
			/**
			 * Uses an AI with no question: the sign-in first run already has for it, which finds it signed in. Resolves
			 * whether the chat is ready on it; a sign-in that did not finish is no failure here, the next way is tried.
			 */
			const useWithoutAsking = async (provider: AuthSelectorProvider, name: string): Promise<boolean> => {
				const result = await loginWith(provider).catch(() => undefined);
				handle?.focus();
				if (settled || result?.status !== "success") return false;
				providerConnected = true;
				chatName = name;
				return true;
			};
			/** The AI, decided for the person (auto-setup.ts): asks only when there is nothing to use. */
			const setUpAi = async (signedIn?: { first: string | undefined }) => {
				if (settled) return;
				reach("connect");
				// The first name only, or "✓ Signed in." with none: never the machine's id (the TUI craft spec §3.2).
				menu.showWorking(`${signedIn ? `✓ ${signedInLine(signedIn.first)} ` : ""}Getting Relay ready…`);
				const decision = await decideAutoAi({
					modelReady: () => isOnboardingModelReady(this.getOnboardingState()),
					found: () => found,
					claudePlanRoute: claudePlanOption !== undefined,
					relayModels: () => this.relayModelsForFirstRun(),
				});
				if (settled) return;
				switch (decision.kind) {
					case "ready":
						afterModel();
						return;
					case "claude-plan":
						if (claudePlanOption && (await useWithoutAsking(claudePlanOption, foundAiName(decision.found)))) {
							if (this.getCurrentModel()?.provider === CLAUDE_PLAN_PROVIDER) afterModel();
							else await chooseFor(CLAUDE_PLAN_PROVIDER);
							return;
						}
						// claude could not run the chat after all: Relay's models, else the list.
						if (await this.useRelayModelsIfReady()) afterModel();
						else askForAi();
						return;
					case "relay":
						await this.useRelayModelsAtFirstRun().catch(() => undefined);
						if (isOnboardingModelReady(this.getOnboardingState())) afterModel();
						else askForAi();
						return;
					case "found": {
						const ai = decision.found;
						if (ai.kind === "chatgpt" && ai.source === "codex" && chatgptOption) {
							if (await useWithoutAsking(chatgptOption, "your ChatGPT plan")) await chooseFor("openai-codex");
							else askForAi();
							return;
						}
						providerConnected = true;
						chatName = foundAiName(ai);
						await chooseFor(ai.kind === "key" ? ai.provider : "openai-codex");
						return;
					}
					case "ask":
						askForAi(decision.needsCredits ? "needs-credits" : "off");
						return;
				}
			};

			/* THE RELAY ACCOUNT STEP NEVER BLOCKS ON A QUESTION. The sign-in starts as the screen opens and opens the browser;
			   approving it there goes on by itself. A sign-in that fails stays on its screen, which says why and offers Try
			   again (or a new code). Esc stops a wait and lists the ways in; it never skips signing in (decision 9). */
			const relayState = (state: RelaySignInState) => {
				if (settled) return;
				menu.setRelaySignInState(state);
				if (state.phase === "linked") {
					relayProblem = undefined;
					// The credits are asked for now, so the line at the end says them (auto-setup.ts).
					this.firstRunCredits = refreshCredits({ agentDir: getAgentDir() }).catch(() => undefined);
					menu.markStepComplete("relay");
					void setUpAi({ first: firstName(state.name ?? state.account) });
				} else if (state.phase === "failed") {
					relayProblem = state.message;
				}
			};
			const relayAction = (action: RelaySignInAction, provider?: SignInProvider, text?: string) => {
				if (settled) return;
				switch (action) {
					case "email-address":
						void relayDriver?.submitEmail(text ?? "");
						return;
					case "email-code":
						void relayDriver?.submitCode(text ?? "");
						return;
					case "back":
						// Esc on the email way: back to the ways in, with the attempt stopped.
						relayDriver?.cancel();
						return;
					case "sign-in":
						relayDriver ??= this.createRelaySignInDriver(
							relayState,
							// First run says what was set up itself, credits included, so the chat says nothing more.
							() => {},
							"first-run",
						);
						void relayDriver.start(provider);
						return;
					case "open-browser":
						relayDriver?.openVerificationPage();
						return;
					case "cancel":
						// Signing in is required (the founder's rule): stopping a wait goes back to the ways in.
						relayDriver?.cancel();
						return;
					case "skip":
					case "continue":
						return;
				}
			};

			menu = new OnboardingMenuComponent({
				tui: this.ui,
				authStorage: this.modelRegistry.authStorage,
				modelRegistry: this.modelRegistry,
				connectOptions,
				allProviderOptions,
				recommendedModels: getRecommendedModels(
					this.connectionConfiguredProviders,
					this.getCachedModelCandidates(),
				),
				allAvailableModels: this.getCachedModelCandidates(),
				configuredProviders: this.connectionConfiguredProviders,
				currentModel: this.getCurrentModel(),
				steps,
				...(relayFirst ? { signInFirst: true } : {}),
				initialStep,
				// The banner is the welcome on the first screen, the sign-in (O03); not on a resume.
				showBanner: freshRun && relayFirst,
				motion: motionFromEnv(),
				// The keys row's right part: where Relay is.
				getWhere: () => {
					let here = "~";
					try {
						here = displayPath(this.getCurrentCwd(), os.homedir());
					} catch {
						// A folder that cannot be read back keeps "~": the keys row only says where Relay is.
					}
					return `${here} · relay ${VERSION}`;
				},
				getRows: () => this.ui.terminal.rows,
				// Drawn under the installer's lines or the shell's `relay`, not over the screen (O03).
				inline: true,
				requestRender: () => this.ui.requestRender(),
				onSelectProvider: connect,
				onApiKey: connectWithKey,
				onRelayModels: useRelayModelsRow,
				...(claudePlanOption ? { onClaudePlan: () => connect(claudePlanOption) } : {}),
				...(noBrowser ? { noBrowserSubtitle: noBrowserLead(noBrowser) } : {}),
				onSelectModel: (model) => {
					void (async () => {
						try {
							const ready = await this.ensureModelProviderConfigured(model, authFlows, allProviderOptions);
							handle?.focus();
							menu.refreshAuthentication();
							if (!ready || settled) return;
							await this.completeModelSelection(model);
							if (settled) return;
							afterModel();
						} catch (error) {
							failed(error);
						}
					})();
				},
				onRelayAction: relayAction,
				relayOpenBrowser: noBrowser === undefined,
				onBack: () => {
					if (lastStep === "choose") goTo("connect");
					// Back from a sign-in in flight stops it; the step lists the ways in. There is nothing before it.
					else if (lastStep === "relay") relayDriver?.cancel();
				},
				// Esc ("not now") on Connect AI or the model: the chat opens with no AI yet, and says how to connect one.
				onCancel: () => finish("not_now"),
				onLeave: () => finish("left"),
			});
			// Last statement but one: first run must mount synchronously (ENG-4658). Inline, under what the terminal
			// already shows (O03); nothing of it is kept above the chat, whose own banner comes back.
			handle = this.showInlineFirstRun(menu, () => false);
			// The only question: the sign-in, started at once, in the browser. Signed in already, straight to the AI.
			if (initialStep === "relay") relayAction("sign-in");
			else void setUpAi();
		});
	}

	/** Whether Relay's models are on for this account now, asking Relay's model service: "off" when not signed in. */
	private async relayModelsForFirstRun(): Promise<RelayModelsReadiness> {
		if (!isRelayAccountLinked()) return "off";
		const answer = await this.firstRunAgentsPorts()
			.relayModels?.()
			.catch(() => "off" as const);
		return answer === true ? "ready" : answer === false || answer === undefined ? "off" : answer;
	}

	/** Relay's models for the chat when they are on for the account (D-119): whether the chat is ready on them. */
	private async useRelayModelsIfReady(): Promise<boolean> {
		if ((await this.relayModelsForFirstRun()) !== "ready") return false;
		await this.useRelayModelsAtFirstRun().catch(() => undefined);
		return isOnboardingModelReady(this.getOnboardingState());
	}

	/** The agents' ports (O05/O06): the real CLIs, their own logins on this terminal. Tests stand in for them. */
	private firstRunAgentsPorts(): OnboardingAgentsPorts {
		const npmCommand = this.settingsManager.getNpmCommand();
		return defaultAgentsPorts({
			agentDir: getAgentDir(),
			...(npmCommand ? { npmCommand } : {}),
			runInTerminal: (run) => this.runWithTerminalHandedOver(run),
			runOnTerminal: (file, args) =>
				new Promise((resolveRun) => {
					const child = spawn(file, args, { stdio: "inherit" });
					child.on("error", () => resolveRun(null));
					child.on("close", (code) => resolveRun(code));
				}),
		});
	}

	/**
	 * What this computer already has (core/found-ai.ts): Claude Code signed in with a Claude account while the route is
	 * on, a ChatGPT sign-in (Relay's or Codex's), or a key in the environment. Five seconds at most for Claude; never
	 * throws.
	 */
	private async findFirstRunAi(claudePlanActive: boolean): Promise<FoundAi | undefined> {
		const providers = [...this.connectionConfiguredProviders];
		const environmentKeys = providers.flatMap((provider) => {
			const status = this.modelRegistry.getProviderAuthStatus(provider);
			if (status.source !== "environment") return [];
			return [
				{
					provider,
					providerName: this.modelRegistry.getProviderDisplayName(provider),
					...(status.label ? { envVar: status.label } : {}),
				},
			];
		});
		const chatgptInRelay =
			this.connectionConfiguredProviders.has("openai-codex") &&
			this.modelRegistry.getProviderAuthStatus("openai-codex").source === "stored";
		return findExistingAi({
			claudePlanActive,
			claudeLogin: () => claudeLoginOnThisComputer(),
			chatgptInRelay,
			codexSignedIn: () => codexLoginExists(),
			environmentKeys,
		}).catch(() => undefined);
	}

	/**
	 * The end of first run, in the chat (auto-setup.ts): one line saying what was set up ("You have $10 in credits, for
	 * 30 days. Auto picks the model for each task."), one dim line saying where to change it, then the normal chat. The
	 * credits are the ones the site sent at sign-in (three seconds at most); the welcome bonus they hold is said here, so
	 * the chat does not say it again.
	 */
	private async showFirstRunDone(): Promise<void> {
		const chat = this.firstRunChat;
		if (!chat) return;
		const agentDir = getAgentDir();
		const asked = this.firstRunCredits ?? Promise.resolve(undefined);
		const state = await Promise.race([
			asked,
			new Promise<undefined>((resolveWait) => setTimeout(() => resolveWait(undefined), 3_000).unref?.()),
		]).catch(() => undefined);
		const credits = (state ?? cachedCredits(agentDir))?.credits;
		if (credits) takeWelcomeBonus(credits, agentDir);
		const lines = autoSetupDoneLines({ chat, credits, now: Date.now() });
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(`${theme.fg("success", "✓")} ${theme.fg("text", lines.done)}`, 1, 0));
		this.chatContainer.addChild(new Text(theme.fg("dim", `  ${lines.later}`), 1, 0));
		this.ui.requestRender();
	}

	/**
	 * After first run, in a repository: a first task from it (first-task.ts), read in the background. A number picks one
	 * and runs it as a queue task here; anything typed is a prompt, as always.
	 */
	private offerFirstTask(): void {
		// The worker's tool is ipython: Python starts getting ready now, while the person reads the offer.
		const python = new PythonWarmup((options) => ensureKernelPython(options));
		this.firstTask = new FirstTaskController({
			container: this.chatContainer,
			requestRender: () => this.ui.requestRender(),
			focus: (component) => {
				this.ui.setFocus(component);
				this.ui.requestRender();
			},
			focusEditor: () => this.focusEditor(),
			typeIntoEditor: (key) => {
				this.focusEditor();
				this.editor.handleInput(key);
			},
			// Relay opens where it was started (9 Nov 2026), and never jumps to another repository.
			cwd: this.getCurrentCwd(),
			supervisorHome: path.join(getAgentDir(), "supervisor"),
			perTaskUsd: () =>
				readOrgPolicy().then(
					(policy) => policy.maxUsdPerTask,
					() => undefined,
				),
			// D-107: on a Claude or ChatGPT plan, the plan says the task's share of the plan instead of dollars.
			onPlan: () => this.budgetOnPlan(),
			// The queue's own run, attached to this terminal (D-64): it stops, handing its attempt back, when Relay closes.
			startRun: (input) => startUnattendedRun({ ...input, attachedTo: process.pid }),
			// On the model the chat is connected to (first-run fixes, 30 Oct 2026), not only the saved default.
			chatModel: () => {
				const model = this.getCurrentModel();
				return model ? `${model.provider}/${model.id}` : undefined;
			},
			preparePython: (onProgress) => python.wait(onProgress),
			// While the starters are offered, the prompt says how to pick one.
			onOffer: (open, count) => {
				this.defaultEditor.setPlaceholder(open ? firstTaskPlaceholder(count) : promptPlaceholder);
				this.ui.requestRender();
			},
		});
		void python.start();
		void this.firstTask.offer();
	}

	/** One definition of the sign-in ports, so every sign-in polls the same way. */
	private createRelaySignInPorts(): DeviceLoginPorts {
		return {
			fetch: globalThis.fetch,
			// Abortable, so cancelling is felt immediately rather than after the
			// remaining poll interval.
			sleep: (ms: number, signal?: AbortSignal) =>
				new Promise<void>((resolveSleep) => {
					const timer = setTimeout(resolveSleep, ms);
					signal?.addEventListener(
						"abort",
						() => {
							clearTimeout(timer);
							resolveSleep();
						},
						{ once: true },
					);
				}),
			now: () => Date.now(),
		};
	}

	/**
	 * The Relay device sign-in wired to this terminal, for `/account login` and first run's Relay account step: the page
	 * opened only where a browser can be used (PROV-06), and the code put on the clipboard.
	 */
	private createRelaySignInDriver(
		setState: (state: RelaySignInState) => void,
		onLinked: (account: RelayAccount) => void,
		reason: DeviceLoginReason = "login",
	): RelaySignInDriver {
		return new RelaySignInDriver({
			ports: this.createRelaySignInPorts(),
			setState,
			openUrl: detectNoBrowser() === undefined ? openUrl : () => {},
			copyCode: (code) => copyDeviceCode(code),
			onLinked: (account) => {
				onLinked(account);
				// D-118: the credits are asked for at once, so the welcome bonus is said right after the sign-in. First run
				// says them in its own last line instead (auto-setup.ts).
				if (reason !== "first-run") noteRelaySignIn();
			},
			reason,
		});
	}

	/** The anonymous counts' one-time notice (D-72), as its own dim line that a later status line does not replace. */
	private showCountsNotice(notice: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("dim", notice), 1, 0));
		this.ui.requestRender();
	}

	/** The week's "what Relay learned" note (D-101), as its own dim line that a later status line does not replace. */
	private showLearnedNote(note: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("dim", note), 1, 0));
		this.ui.requestRender();
	}

	/** One line from "sign in after $20 of work" in the chat (D-71); a sign-in that worked leads with a green dot. */
	private showSpendGateLine(line: string, tone: "success" | "warning" | "dim"): void {
		const text = tone === "success" ? `${theme.fg("success", "●")} ${theme.fg("text", line)}` : theme.fg(tone, line);
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(text, 1, 0));
		this.ui.requestRender();
	}

	/**
	 * `/account login`: the device sign-in screen, as its own overlay.
	 *
	 * Opens on "linked" when the machine is already signed in, so the same screen
	 * answers who this machine is signed in as and offers "Sign in again" for a
	 * token the server has since revoked.
	 */
	private showRelaySignIn(): Promise<void> {
		return new Promise((resolve) => {
			let handle: OverlayHandle | undefined;
			let settled = false;
			const existing = loadRelayAccount();
			// Over SSH, in CI or with no display, the page is opened on any device and nothing is opened here (PROV-06).
			const browser = detectNoBrowser() === undefined;

			const finish = () => {
				if (settled) return;
				settled = true;
				// Leaving must never leave a poll running behind it.
				driver.dispose();
				handle?.hide();
				this.ui.requestRender();
				resolve();
			};

			const driver = this.createRelaySignInDriver(
				(state) => {
					if (!settled) component.setState(state);
				},
				(account) => {
					if (!settled) {
						this.showStatus(`Signed in to Relay as ${account.githubLogin ?? account.producerId}.`);
					}
				},
			);

			const component = new RelaySignInComponent(
				existing
					? { phase: "linked", account: existing.githubLogin, producerId: existing.producerId }
					: { phase: "idle" },
				(action, provider, text) => {
					if (settled) return;
					switch (action) {
						case "sign-in":
							void driver.start(provider);
							return;
						case "email-address":
							void driver.submitEmail(text ?? "");
							return;
						case "email-code":
							void driver.submitCode(text ?? "");
							return;
						case "back":
							driver.cancel();
							return;
						case "open-browser":
							driver.openVerificationPage();
							return;
						case "cancel":
							driver.cancel();
							return;
						case "skip":
						case "continue":
							finish();
							return;
					}
				},
				{
					getRows: () => this.ui.terminal.rows,
					openBrowser: browser,
					// D-81: with sign in first on, the sign-in is not about $20, and there are four ways in.
					...(signInFirstEnabled()
						? {
								title: "Your Relay account",
								subtitle: "Free, with GitHub, Google, Agent ID or an email link.",
								ways: SIGN_IN_WAYS,
								compactWaiting: true,
							}
						: {}),
				},
			);

			handle = this.showFullPaneOverlay(component, 78);
		});
	}

	private getMarkdownThemeWithSettings(): MarkdownTheme {
		return {
			...getMarkdownTheme(),
			codeBlockIndent: this.settingsManager.getCodeBlockIndent(),
		};
	}

	private formatDisplayPath(p: string): string {
		const home = os.homedir();
		let result = p;

		// Replace home directory with ~
		if (result.startsWith(home)) {
			result = `~${result.slice(home.length)}`;
		}

		return result;
	}

	private formatExtensionDisplayPath(path: string): string {
		let result = this.formatDisplayPath(path);
		result = result.replace(/\/index\.ts$/, "").replace(/\/index\.js$/, "");
		return result;
	}

	private formatContextPath(p: string): string {
		const cwd = path.resolve(this.getCurrentCwd());
		const absolutePath = path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p);
		const relativePath = getCwdRelativePath(absolutePath, cwd);
		if (relativePath !== undefined) {
			return relativePath;
		}

		return this.formatDisplayPath(absolutePath);
	}

	private getStartupExpansionState(): boolean {
		return this.options.verbose || this.toolOutputExpanded;
	}

	private getShortPath(fullPath: string, sourceInfo?: AgentConnectionSourceInfo): string {
		const baseDir = sourceInfo?.baseDir;
		if (baseDir && this.isPackageSource(sourceInfo)) {
			const relativePath = path.relative(path.resolve(baseDir), path.resolve(fullPath));
			if (
				relativePath &&
				relativePath !== "." &&
				!relativePath.startsWith("..") &&
				!relativePath.startsWith(`..${path.sep}`) &&
				!path.isAbsolute(relativePath)
			) {
				return relativePath.replace(/\\/g, "/");
			}
		}

		const source = sourceInfo?.source ?? "";
		const npmMatch = fullPath.match(/node_modules\/(@?[^/]+(?:\/[^/]+)?)\/(.*)/);
		if (npmMatch && source.startsWith("npm:")) {
			return npmMatch[2];
		}

		const gitMatch = fullPath.match(/git\/[^/]+\/[^/]+\/(.*)/);
		if (gitMatch && source.startsWith("git:")) {
			return gitMatch[1];
		}

		return this.formatDisplayPath(fullPath);
	}

	private getCompactPathLabel(resourcePath: string, sourceInfo?: AgentConnectionSourceInfo): string {
		const shortPath = this.getShortPath(resourcePath, sourceInfo);
		const normalizedPath = shortPath.replace(/\\/g, "/");
		const segments = normalizedPath.split("/").filter((segment) => segment.length > 0 && segment !== "~");
		if (segments.length > 0) {
			return segments[segments.length - 1]!;
		}
		return shortPath;
	}

	private getCompactPackageSourceLabel(sourceInfo?: AgentConnectionSourceInfo): string {
		const source = sourceInfo?.source ?? "";
		if (source.startsWith("npm:")) {
			return source.slice("npm:".length) || source;
		}

		const gitSource = parseGitUrl(source);
		if (gitSource) {
			return gitSource.path || source;
		}

		return source;
	}

	private getCompactExtensionLabel(resourcePath: string, sourceInfo?: AgentConnectionSourceInfo): string {
		if (!this.isPackageSource(sourceInfo)) {
			return this.getCompactPathLabel(resourcePath, sourceInfo);
		}

		const sourceLabel = this.getCompactPackageSourceLabel(sourceInfo);
		if (!sourceLabel) {
			return this.getCompactPathLabel(resourcePath, sourceInfo);
		}

		const shortPath = this.getShortPath(resourcePath, sourceInfo).replace(/\\/g, "/");
		const packagePath = shortPath.startsWith("extensions/") ? shortPath.slice("extensions/".length) : shortPath;
		const parsedPath = path.posix.parse(packagePath);

		if (parsedPath.name === "index") {
			return !parsedPath.dir || parsedPath.dir === "." ? sourceLabel : `${sourceLabel}:${parsedPath.dir}`;
		}

		return `${sourceLabel}:${packagePath}`;
	}

	private getCompactDisplayPathSegments(resourcePath: string): string[] {
		return this.formatDisplayPath(resourcePath)
			.replace(/\\/g, "/")
			.split("/")
			.filter((segment) => segment.length > 0 && segment !== "~");
	}

	private getCompactNonPackageExtensionLabel(
		resourcePath: string,
		index: number,
		allPaths: Array<{ path: string; segments: string[] }>,
	): string {
		const segments = allPaths[index]?.segments;
		if (!segments || segments.length === 0) {
			return this.getCompactPathLabel(resourcePath);
		}

		for (let segmentCount = 1; segmentCount <= segments.length; segmentCount += 1) {
			const candidate = segments.slice(-segmentCount).join("/");
			const isUnique = allPaths.every((item, itemIndex) => {
				if (itemIndex === index) {
					return true;
				}
				return item.segments.slice(-segmentCount).join("/") !== candidate;
			});

			if (isUnique) {
				return candidate;
			}
		}

		return segments.join("/");
	}

	private getCompactExtensionLabels(
		extensions: Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>,
	): string[] {
		const nonPackageExtensions = extensions
			.map((extension) => {
				const segments = this.getCompactDisplayPathSegments(extension.path);
				const lastSegment = segments[segments.length - 1];
				if (segments.length > 1 && (lastSegment === "index.ts" || lastSegment === "index.js")) {
					segments.pop();
				}
				return {
					path: extension.path,
					sourceInfo: extension.sourceInfo,
					segments,
				};
			})
			.filter((extension) => !this.isPackageSource(extension.sourceInfo));

		return extensions.map((extension) => {
			if (this.isPackageSource(extension.sourceInfo)) {
				return this.getCompactExtensionLabel(extension.path, extension.sourceInfo);
			}

			const nonPackageIndex = nonPackageExtensions.findIndex((item) => item.path === extension.path);
			if (nonPackageIndex === -1) {
				return this.getCompactPathLabel(extension.path, extension.sourceInfo);
			}

			return this.getCompactNonPackageExtensionLabel(extension.path, nonPackageIndex, nonPackageExtensions);
		});
	}

	private getDisplaySourceInfo(sourceInfo?: AgentConnectionSourceInfo): {
		label: string;
		scopeLabel?: string;
		color: "accent" | "muted";
	} {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "local") {
			if (scope === "user") {
				return { label: "user", color: "muted" };
			}
			if (scope === "project") {
				return { label: "project", color: "muted" };
			}
			if (scope === "temporary") {
				return { label: "path", scopeLabel: "temp", color: "muted" };
			}
			return { label: "path", color: "muted" };
		}

		if (source === "cli") {
			return { label: "path", scopeLabel: scope === "temporary" ? "temp" : undefined, color: "muted" };
		}

		const scopeLabel =
			scope === "user" ? "user" : scope === "project" ? "project" : scope === "temporary" ? "temp" : undefined;
		return { label: source, scopeLabel, color: "accent" };
	}

	private getScopeGroup(sourceInfo?: AgentConnectionSourceInfo): "user" | "project" | "path" {
		const source = sourceInfo?.source ?? "local";
		const scope = sourceInfo?.scope ?? "project";
		if (source === "cli" || scope === "temporary") return "path";
		if (scope === "user") return "user";
		if (scope === "project") return "project";
		return "path";
	}

	private isPackageSource(sourceInfo?: AgentConnectionSourceInfo): boolean {
		const source = sourceInfo?.source ?? "";
		return source.startsWith("npm:") || source.startsWith("git:");
	}

	private buildScopeGroups(items: Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>): Array<{
		scope: "user" | "project" | "path";
		paths: Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>;
		packages: Map<string, Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>>;
	}> {
		const groups: Record<
			"user" | "project" | "path",
			{
				scope: "user" | "project" | "path";
				paths: Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>;
				packages: Map<string, Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>>;
			}
		> = {
			user: { scope: "user", paths: [], packages: new Map() },
			project: { scope: "project", paths: [], packages: new Map() },
			path: { scope: "path", paths: [], packages: new Map() },
		};

		for (const item of items) {
			const groupKey = this.getScopeGroup(item.sourceInfo);
			const group = groups[groupKey];
			const source = item.sourceInfo?.source ?? "local";

			if (this.isPackageSource(item.sourceInfo)) {
				const list = group.packages.get(source) ?? [];
				list.push(item);
				group.packages.set(source, list);
			} else {
				group.paths.push(item);
			}
		}

		return [groups.project, groups.user, groups.path].filter(
			(group) => group.paths.length > 0 || group.packages.size > 0,
		);
	}

	private formatScopeGroups(
		groups: Array<{
			scope: "user" | "project" | "path";
			paths: Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>;
			packages: Map<string, Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>>;
		}>,
		options: {
			formatPath: (item: { path: string; sourceInfo?: AgentConnectionSourceInfo }) => string;
			formatPackagePath: (item: { path: string; sourceInfo?: AgentConnectionSourceInfo }, source: string) => string;
		},
	): string {
		const lines: string[] = [];

		for (const group of groups) {
			lines.push(`  ${theme.fg("accent", group.scope)}`);

			const sortedPaths = [...group.paths].sort((a, b) => a.path.localeCompare(b.path));
			for (const item of sortedPaths) {
				lines.push(theme.fg("dim", `    ${options.formatPath(item)}`));
			}

			const sortedPackages = Array.from(group.packages.entries()).sort(([a], [b]) => a.localeCompare(b));
			for (const [source, items] of sortedPackages) {
				lines.push(`    ${theme.fg("mdLink", source)}`);
				const sortedPackagePaths = [...items].sort((a, b) => a.path.localeCompare(b.path));
				for (const item of sortedPackagePaths) {
					lines.push(theme.fg("dim", `      ${options.formatPackagePath(item, source)}`));
				}
			}
		}

		return lines.join("\n");
	}

	private findSourceInfoForPath(
		p: string,
		sourceInfos: Map<string, AgentConnectionSourceInfo>,
	): AgentConnectionSourceInfo | undefined {
		const exact = sourceInfos.get(p);
		if (exact) return exact;

		let current = p;
		while (current.includes("/")) {
			current = current.substring(0, current.lastIndexOf("/"));
			const parent = sourceInfos.get(current);
			if (parent) return parent;
		}

		return undefined;
	}

	private formatPathWithSource(p: string, sourceInfo?: AgentConnectionSourceInfo): string {
		if (sourceInfo) {
			const shortPath = this.getShortPath(p, sourceInfo);
			const { label, scopeLabel } = this.getDisplaySourceInfo(sourceInfo);
			const labelText = scopeLabel ? `${label} (${scopeLabel})` : label;
			return `${labelText} ${shortPath}`;
		}
		return this.formatDisplayPath(p);
	}

	private formatDiagnostics(
		diagnostics: readonly AgentConnectionResourceDiagnostic[],
		sourceInfos: Map<string, AgentConnectionSourceInfo>,
	): string {
		const lines: string[] = [];

		// Group collision diagnostics by name
		const collisions = new Map<string, AgentConnectionResourceDiagnostic[]>();
		const otherDiagnostics: AgentConnectionResourceDiagnostic[] = [];

		for (const d of diagnostics) {
			if (d.type === "collision" && d.collision) {
				const list = collisions.get(d.collision.name) ?? [];
				list.push(d);
				collisions.set(d.collision.name, list);
			} else {
				otherDiagnostics.push(d);
			}
		}

		// Format collision diagnostics grouped by name
		for (const [name, collisionList] of collisions) {
			const first = collisionList[0]?.collision;
			if (!first) continue;
			lines.push(theme.fg("warning", `  "${name}" collision:`));
			lines.push(
				theme.fg(
					"dim",
					`    ${theme.fg("success", "✓")} ${this.formatPathWithSource(first.winnerPath, this.findSourceInfoForPath(first.winnerPath, sourceInfos))}`,
				),
			);
			for (const d of collisionList) {
				if (d.collision) {
					lines.push(
						theme.fg(
							"dim",
							`    ${theme.fg("warning", "✗")} ${this.formatPathWithSource(d.collision.loserPath, this.findSourceInfoForPath(d.collision.loserPath, sourceInfos))} (skipped)`,
						),
					);
				}
			}
		}

		const formatMessageLines = (diagnostic: AgentConnectionResourceDiagnostic, indent: number): string[] => {
			const color = diagnostic.type === "error" ? "error" : "warning";
			const prefix = " ".repeat(indent);
			return diagnostic.message.split("\n").map((line) => theme.fg(color, `${prefix}${line}`));
		};

		for (const d of otherDiagnostics) {
			if (d.path) {
				const formattedPath = this.formatPathWithSource(d.path, this.findSourceInfoForPath(d.path, sourceInfos));
				lines.push(theme.fg(d.type === "error" ? "error" : "warning", `  ${formattedPath}`));
				lines.push(...formatMessageLines(d, 4));
			} else {
				lines.push(...formatMessageLines(d, 2));
			}
		}

		return lines.join("\n");
	}

	private showLoadedResources(options?: {
		extensions?: Array<{ path: string; sourceInfo?: AgentConnectionSourceInfo }>;
		force?: boolean;
		showDiagnosticsWhenQuiet?: boolean;
		/** A start, not /reload: a skill, prompt or theme warning already shown for its file as it is now is not repeated. */
		onlyUnshownWarnings?: boolean;
	}): void {
		const showListing = options?.force === true || this.options.verbose === true;
		const showDiagnostics = showListing || options?.showDiagnosticsWhenQuiet === true;
		if (!showListing && !showDiagnostics) {
			return;
		}

		const sectionHeader = (name: string, color: ThemeColor = "mdHeading") => theme.fg(color, `[${name}]`);
		const diagnosticsHeader = (name: string, diagnostics: readonly AgentConnectionResourceDiagnostic[]): string => {
			if (diagnostics.some((diagnostic) => diagnostic.type === "collision")) {
				return `${name} conflicts`;
			}

			const errorCount = diagnostics.filter((diagnostic) => diagnostic.type === "error").length;
			const warningCount = diagnostics.filter((diagnostic) => diagnostic.type === "warning").length;
			if (errorCount > 0 && warningCount > 0) {
				return `${name} diagnostics`;
			}
			if (errorCount > 0) {
				return `${name} error${errorCount === 1 ? "" : "s"}`;
			}
			if (warningCount > 0) {
				return `${name} warning${warningCount === 1 ? "" : "s"}`;
			}

			return `${name} diagnostics`;
		};
		const formatCompactList = (items: string[], options?: { sort?: boolean }): string => {
			const labels = items.map((item) => item.trim()).filter((item) => item.length > 0);
			if (options?.sort !== false) {
				labels.sort((a, b) => a.localeCompare(b));
			}
			return theme.fg("dim", `  ${labels.join(", ")}`);
		};
		const addLoadedSection = (
			name: string,
			collapsedBody: string,
			expandedBody = collapsedBody,
			color: ThemeColor = "mdHeading",
		): void => {
			const section = new ExpandableText(
				() => `${sectionHeader(name, color)}\n${collapsedBody}`,
				() => `${sectionHeader(name, color)}\n${expandedBody}`,
				this.getStartupExpansionState(),
				0,
				0,
			);
			this.chatContainer.addChild(section);
			this.chatContainer.addChild(new Spacer(1));
		};

		const resourceSnapshot = this.connectionResourceSnapshot;
		const skills = resourceSnapshot?.skills ?? [];
		const prompts = resourceSnapshot?.prompts ?? [];
		const loadedThemes = resourceSnapshot?.themes ?? [];
		const contextFiles = resourceSnapshot?.contextFiles ?? [];
		const extensions = options?.extensions ?? resourceSnapshot?.extensions ?? [];
		const sourceInfos = new Map<string, AgentConnectionSourceInfo>();
		for (const extension of extensions) {
			if (extension.sourceInfo) {
				sourceInfos.set(extension.path, extension.sourceInfo);
			}
		}
		for (const skill of skills) {
			if (skill.sourceInfo) {
				sourceInfos.set(skill.filePath, skill.sourceInfo);
			}
		}
		for (const prompt of prompts) {
			if (prompt.sourceInfo) {
				sourceInfos.set(prompt.filePath, prompt.sourceInfo);
			}
		}
		for (const loadedTheme of loadedThemes) {
			if (loadedTheme.sourcePath && loadedTheme.sourceInfo) {
				sourceInfos.set(loadedTheme.sourcePath, loadedTheme.sourceInfo);
			}
		}

		if (showListing) {
			if (contextFiles.length > 0) {
				this.chatContainer.addChild(new Spacer(1));
				const contextList = contextFiles
					.map((f) => theme.fg("dim", `  ${this.formatDisplayPath(f.path)}`))
					.join("\n");
				const contextCompactList = formatCompactList(
					contextFiles.map((contextFile) => this.formatContextPath(contextFile.path)),
					{ sort: false },
				);
				addLoadedSection("Context", contextCompactList, contextList);
			}

			if (skills.length > 0) {
				const groups = this.buildScopeGroups(
					skills.map((skill) => ({ path: skill.filePath, sourceInfo: skill.sourceInfo })),
				);
				const skillList = this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatDisplayPath(item.path),
					formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
				});
				const skillCompactList = formatCompactList(skills.map((skill) => skill.name));
				addLoadedSection("Skills", skillCompactList, skillList);
			}

			if (prompts.length > 0) {
				const groups = this.buildScopeGroups(
					prompts.map((template) => ({ path: template.filePath, sourceInfo: template.sourceInfo })),
				);
				const templateByPath = new Map(prompts.map((t) => [t.filePath, t]));
				const templateList = this.formatScopeGroups(groups, {
					formatPath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : this.formatDisplayPath(item.path);
					},
					formatPackagePath: (item) => {
						const template = templateByPath.get(item.path);
						return template ? `/${template.name}` : this.formatDisplayPath(item.path);
					},
				});
				const promptCompactList = formatCompactList(prompts.map((template) => `/${template.name}`));
				addLoadedSection("Prompts", promptCompactList, templateList);
			}

			if (extensions.length > 0) {
				const groups = this.buildScopeGroups(extensions);
				const extList = this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatExtensionDisplayPath(item.path),
					formatPackagePath: (item) =>
						this.formatExtensionDisplayPath(this.getShortPath(item.path, item.sourceInfo)),
				});
				const extensionCompactList = formatCompactList(this.getCompactExtensionLabels(extensions));
				addLoadedSection("Extensions", extensionCompactList, extList, "mdHeading");
			}

			// Show loaded themes (excluding built-in)
			const customThemes = loadedThemes.filter((t) => t.sourcePath);
			if (customThemes.length > 0) {
				const groups = this.buildScopeGroups(
					customThemes.map((loadedTheme) => ({
						path: loadedTheme.sourcePath!,
						sourceInfo: loadedTheme.sourceInfo,
					})),
				);
				const themeList = this.formatScopeGroups(groups, {
					formatPath: (item) => this.formatDisplayPath(item.path),
					formatPackagePath: (item) => this.getShortPath(item.path, item.sourceInfo),
				});
				const themeCompactList = formatCompactList(
					customThemes.map(
						(loadedTheme) =>
							loadedTheme.name ?? this.getCompactPathLabel(loadedTheme.sourcePath!, loadedTheme.sourceInfo),
					),
				);
				addLoadedSection("Themes", themeCompactList, themeList);
			}
		}

		if (showDiagnostics) {
			const fileDiagnostics = [
				...(resourceSnapshot?.diagnostics.skills ?? []),
				...(resourceSnapshot?.diagnostics.prompts ?? []),
				...(resourceSnapshot?.diagnostics.themes ?? []),
			];
			const toShow =
				options?.onlyUnshownWarnings === true && !showListing
					? new Set(takeUnshownResourceWarnings(fileDiagnostics))
					: new Set(fileDiagnostics);
			const shown = (diagnostics: readonly AgentConnectionResourceDiagnostic[] | undefined) =>
				(diagnostics ?? []).filter((diagnostic) => toShow.has(diagnostic));
			const skillDiagnostics = shown(resourceSnapshot?.diagnostics.skills);
			if (skillDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(skillDiagnostics, sourceInfos);
				this.chatContainer.addChild(
					new Text(
						`${sectionHeader(diagnosticsHeader("Skill", skillDiagnostics), "warning")}\n${warningLines}`,
						0,
						0,
					),
				);
				this.chatContainer.addChild(new Spacer(1));
			}

			const promptDiagnostics = shown(resourceSnapshot?.diagnostics.prompts);
			if (promptDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(promptDiagnostics, sourceInfos);
				this.chatContainer.addChild(
					new Text(
						`${sectionHeader(diagnosticsHeader("Prompt", promptDiagnostics), "warning")}\n${warningLines}`,
						0,
						0,
					),
				);
				this.chatContainer.addChild(new Spacer(1));
			}

			const extensionDiagnostics: AgentConnectionResourceDiagnostic[] = [
				...(resourceSnapshot?.diagnostics.extensions ?? []),
			];

			if (this.bindLocalSessionExtensions) {
				const commandDiagnostics = this.getLocalSessionHost().getExtensionRunner().getCommandDiagnostics();
				extensionDiagnostics.push(...commandDiagnostics);
			}
			extensionDiagnostics.push(...this.getBuiltInCommandConflictDiagnostics(this.connectionCommands));

			if (this.bindLocalSessionExtensions) {
				const shortcutDiagnostics = this.getLocalSessionHost().getExtensionRunner().getShortcutDiagnostics();
				extensionDiagnostics.push(...shortcutDiagnostics);
			}

			if (extensionDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(extensionDiagnostics, sourceInfos);
				this.chatContainer.addChild(
					new Text(
						`${sectionHeader(diagnosticsHeader("Extension", extensionDiagnostics), "warning")}\n${warningLines}`,
						0,
						0,
					),
				);
				this.chatContainer.addChild(new Spacer(1));
			}

			const themeDiagnostics = shown(resourceSnapshot?.diagnostics.themes);
			if (themeDiagnostics.length > 0) {
				const warningLines = this.formatDiagnostics(themeDiagnostics, sourceInfos);
				this.chatContainer.addChild(
					new Text(
						`${sectionHeader(diagnosticsHeader("Theme", themeDiagnostics), "warning")}\n${warningLines}`,
						0,
						0,
					),
				);
				this.chatContainer.addChild(new Spacer(1));
			}
		}
	}

	/**
	 * Initialize the extension system with TUI-based UI context.
	 */
	private async bindCurrentSessionExtensions(): Promise<void> {
		const localSessionHost = this.getLocalSessionHost();
		const uiContext = this.createExtensionUIContext();
		await localSessionHost.bindExtensions({
			uiContext,
			commandContextActions: {
				waitForIdle: () => this.agentConnection.waitForIdle(),
				newSession: async (options) => {
					this.stopWorkingLoader();
					try {
						const result =
							options?.setup || options?.withSession
								? await localSessionHost.newSession(options)
								: await this.agentConnection.newSession(
										options?.parentSession ? { parentSession: options.parentSession } : undefined,
									);
						if (!result.cancelled) {
							await this.renderCurrentSessionState();
							this.ui.requestRender();
						}
						return result;
					} catch (error: unknown) {
						return this.handleFatalRuntimeError("Failed to create session", error);
					}
				},
				fork: async (entryId, options) => {
					try {
						const result = options?.withSession
							? await localSessionHost.fork(entryId, options)
							: await this.agentConnection.fork(entryId, { position: options?.position });
						if (!result.cancelled) {
							await this.renderCurrentSessionState();
							this.editor.setText("selectedText" in result ? (result.selectedText ?? "") : "");
							this.showStatus("Forked to new session");
						}
						return { cancelled: result.cancelled };
					} catch (error: unknown) {
						return this.handleFatalRuntimeError("Failed to fork session", error);
					}
				},
				navigateTree: async (targetId, options) => {
					const result = await this.agentConnection.navigateTree(targetId, {
						summarize: options?.summarize,
						customInstructions: options?.customInstructions,
						replaceInstructions: options?.replaceInstructions,
						label: options?.label,
					});
					if (result.cancelled) {
						return { cancelled: true };
					}

					await this.renderTreeNavigation(result);
					return { cancelled: false };
				},
				switchSession: async (sessionPath, options) => {
					return this.handleResumeSession(sessionPath, options);
				},
				reload: async () => {
					await this.handleReloadCommand();
				},
			},
			shutdownHandler: () => {
				this.shutdownRequested = true;
				if (!this.isAgentStreaming()) {
					void this.shutdown();
				}
			},
			onError: (error) => {
				this.showExtensionError(error.extensionPath, error.error, error.stack);
			},
		});

		setRegisteredThemes(this.uiServices.getThemes());
		// Relay's own commands are there before the catalog loads, so "/" never opens on nothing (24 Nov 2026).
		this.setupAutocompleteProvider();
		await this.refreshConnectionCatalog();
		this.setupAutocompleteProvider();

		const extensionRunner = localSessionHost.getExtensionRunner();
		this.setupExtensionShortcuts(extensionRunner);
		this.showLoadedResources({ force: false, showDiagnosticsWhenQuiet: true, onlyUnshownWarnings: true });
	}

	private applyRuntimeSettings(): void {
		this.footer.setAutoCompactEnabled(
			this.connectionState?.autoCompactionEnabled ?? this.settingsManager.getCompactionEnabled(),
		);
		this.footerDataProvider.setCwd(this.getCurrentCwd());
		this.thinkingDisplay = this.settingsManager.getThinkingDisplay();
		this.ui.setShowHardwareCursor(this.settingsManager.getShowHardwareCursor());
		this.ui.setClearOnShrink(this.settingsManager.getClearOnShrink());
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor.setPaddingX(editorPaddingX);
		this.defaultEditor.setAutocompleteMaxVisible(autocompleteMaxVisible);
		if (this.editor !== this.defaultEditor) {
			this.editor.setPaddingX?.(editorPaddingX);
			this.editor.setAutocompleteMaxVisible?.(autocompleteMaxVisible);
		}
	}

	private getConnectionQueue(): AgentConnectionQueueState {
		return {
			steering: [...(this.connectionState?.sessionActions.steering ?? [])],
			followUp: [...(this.connectionState?.sessionActions.followUps ?? [])],
		};
	}

	private async refreshConnectionCatalog(): Promise<void> {
		this.invalidateConnectionModelRefresh();
		// A model list that fails to load (a Claude too old to answer, a service down) keeps the one already here,
		// and never stops the commands from loading: "/" showed no list when it threw (24 Nov 2026).
		const [state, commands, modelCatalog, resources] = await Promise.all([
			this.agentConnection.getState(),
			this.agentConnection.getCommands().catch(() => []),
			this.agentConnection.getModelCatalog().catch(() => undefined),
			this.agentConnection.getResourceSnapshot(),
		]);
		this.applyConnectionStateSnapshot(state);
		this.connectionCommands = commands;
		if (modelCatalog) {
			this.applyConnectionModelCatalog(modelCatalog);
			this.connectionModelsFetchedAt = Date.now();
		}
		this.connectionResourceSnapshot = resources;
	}

	private refreshHeartbeatCatalog(): Promise<void> {
		if (this.heartbeatRefreshPromise) {
			this.heartbeatRefreshRequested = true;
			return this.heartbeatRefreshPromise;
		}
		const connection = this.agentConnection;
		const refresh = (async () => {
			do {
				this.heartbeatRefreshRequested = false;
				const heartbeats = await connection.listHeartbeats();
				if (this.agentConnection !== connection) return;
				this.applyHeartbeatCatalog(heartbeats);
			} while (this.heartbeatRefreshRequested);
		})().finally(() => {
			if (this.heartbeatRefreshPromise === refresh) {
				this.heartbeatRefreshPromise = undefined;
			}
		});
		this.heartbeatRefreshPromise = refresh;
		return refresh;
	}

	private applyHeartbeatCatalog(heartbeats: AgentConnectionHeartbeat[]): void {
		this.heartbeatCatalog = heartbeats;
		this.scheduleHeartbeatManagerRefresh();
		this.updateSubagentSummaryLine();
		this.ui.requestRender();
	}

	private getScopedHeartbeats(): AgentConnectionHeartbeat[] {
		return scopeHeartbeatsToSession(this.heartbeatCatalog, this.connectionState, this.subagentSnapshots.values());
	}

	private applyConnectionStateSnapshot(state: AgentConnectionState): void {
		this.bindPromptStashSession(state.sessionId);
		this.connectionState = state;
		this.scheduleHeartbeatManagerRefresh();
		// Don't touch contextUsageTokenBaseline: a mid-stream snapshot reflects only completed
		// turns (the in-flight message isn't persisted yet), so the in-flight delta must keep
		// accumulating. The baseline is managed at turn end (refreshConnectionContextUsage) and
		// reset on a new user message.
		this.footer.setAutoCompactEnabled(state.autoCompactionEnabled);
		this.sessionRecap = state.recap;
		this.renderRecap();
		this.updateWorkingPulse();
	}

	private patchConnectionState(patch: Partial<AgentConnectionState>): void {
		if (!this.connectionState) {
			return;
		}
		this.connectionState = { ...this.connectionState, ...patch };
		this.updateWorkingPulse();
	}

	// Bake this attempt's output into the snapshot so the tray doesn't dip in the gap between
	// isStreaming clearing and the async refresh landing.
	private applyOptimisticContextUsage(): void {
		const snapshot = this.connectionState?.contextUsage;
		if (!snapshot || snapshot.tokens === null || snapshot.contextWindow <= 0) return;
		const completed = Math.max(0, this.activityTracker.getStatus().tokens - this.contextUsageTokenBaseline);
		if (completed <= 0) return;
		const tokens = snapshot.tokens + completed;
		this.patchConnectionState({
			contextUsage: {
				tokens,
				contextWindow: snapshot.contextWindow,
				percent: (tokens / snapshot.contextWindow) * 100,
			},
		});
	}

	/** Refresh the tray's context usage from the session after a turn or compaction completes. */
	private async refreshConnectionContextUsage(): Promise<void> {
		const generation = ++this.contextUsageRefresh.generation;
		const connection = this.agentConnection;
		const sessionId = this.connectionState?.sessionId;
		const stats = await connection?.getSessionStats?.().catch(() => undefined);
		if (!stats) return;
		// Drop results superseded by a newer successful refresh as well as results for a replaced session.
		if (
			generation < this.contextUsageRefresh.lastSuccessGeneration ||
			this.agentConnection !== connection ||
			this.connectionState?.sessionId !== sessionId
		) {
			return;
		}
		this.contextUsageRefresh.lastSuccessGeneration = generation;
		// Anything counted so far is now reflected in the snapshot; only later output is in-flight.
		this.contextUsageTokenBaseline = this.activityTracker.getStatus().tokens;
		// The strip shows spend, and this is the only place the session is asked for
		// stats. Reading `cost` here costs nothing extra; asking per frame would
		// walk every message in the session on every repaint.
		this.sessionCostUsd = stats.cost;
		this.patchConnectionState({ contextUsage: stats.contextUsage });
	}

	private refreshQueueSelectionFromState(): void {
		const selected = this.queueSelection.selected;
		if (selected && !this.pendingQueueEdit && !this.pendingQueueMove) {
			this.refreshQueueSelectionAt(this.getConnectionQueue(), selected, selected.index);
		}
	}

	private updateConnectionStateFromEvent(event: AgentConnectionSessionEvent): void {
		if (!this.connectionState) {
			return;
		}
		switch (event.type) {
			case "agent_start": {
				const wasNewChat = this.isNewChat();
				this.patchConnectionState({ isStreaming: true, activeToolNames: [] });
				if (wasNewChat) {
					this.builtInHeader?.invalidate();
					this.subagentSummaryLine.invalidate();
				}
				break;
			}
			case "message_end": {
				const wasNewChat = this.isNewChat();
				this.patchConnectionState({ messageCount: this.connectionState.messageCount + 1 });
				if (wasNewChat) {
					this.builtInHeader?.invalidate();
					this.subagentSummaryLine.invalidate();
				}
				break;
			}
			case "agent_end":
				this.patchConnectionState({ isStreaming: false, activeToolNames: [] });
				break;
			case "session_action_update":
				this.patchConnectionState({ sessionActions: event.actions });
				this.refreshQueueSelectionFromState();
				break;
			case "compaction_start":
				this.patchConnectionState({ isCompacting: true });
				break;
			case "compaction_end":
				this.patchConnectionState({ isCompacting: false });
				break;
			case "session_info_changed":
				this.patchConnectionState({ sessionName: event.name });
				break;
			case "thinking_level_changed":
				this.patchConnectionState({ thinkingLevel: event.level });
				break;
			case "service_tier_changed":
				this.patchConnectionState({ serviceTier: event.serviceTier });
				break;
			case "auto_retry_start":
				this.patchConnectionState({ retryAttempt: event.attempt });
				break;
			case "auto_retry_end":
				this.patchConnectionState({ retryAttempt: 0 });
				break;
			case "goal_update":
				this.patchConnectionState({ goal: event.goal });
				break;
			case "bash_start":
				this.patchConnectionState({ isBashRunning: true });
				break;
			case "bash_end":
				this.patchConnectionState({ isBashRunning: false });
				break;
		}
	}

	private getCurrentCwd(): string {
		return this.connectionState?.cwd ?? this.uiServices.getInitialCwd();
	}

	/** Where this repository's finished tasks are kept on this machine (T04's week, T23's "… 4 more"). */
	private finishedFile(): string {
		return finishedFile(getAgentDir(), this.workRepoCwd());
	}

	/** The repository the chat's tasks are about: where the chat runs (Relay opens where it was started, 9 Nov 2026). */
	private workRepoCwd(): string {
		return this.getCurrentCwd();
	}

	private getCurrentSessionName(): string | undefined {
		return this.connectionState?.sessionName ?? this.uiServices.getInitialSessionName();
	}

	private applyAuthStaleEvent(event: Extract<AgentConnectionSessionEvent, { type: "auth_stale" }>): void {
		let marked = false;
		for (const token of event.sourceTokens ?? []) {
			marked = this.modelRegistry.markProviderAuthSourceStale(token) || marked;
		}
		if (!marked) {
			this.modelRegistry.markProviderAuthStale(event.provider);
		}
		this.footer.invalidate();
		this.updateEditorBorderColor();
	}

	private getCurrentModel(): AgentConnectionModel | undefined {
		return this.connectionState?.model;
	}

	/** Whether the chat has a model that can answer: the "unknown" placeholder a session gets with none does not count. */
	private hasUsableModel(): boolean {
		const model = this.getCurrentModel();
		return model !== undefined && model.provider !== "unknown";
	}

	private isAgentStreaming(): boolean {
		return this.connectionState?.isStreaming ?? false;
	}

	private isAgentCompacting(): boolean {
		return this.connectionState?.isCompacting ?? false;
	}

	private isBashRunning(): boolean {
		return this.connectionState?.isBashRunning ?? false;
	}

	private hasInterruptibleWork(): boolean {
		return (
			this.isAgentStreaming() ||
			this.isAgentCompacting() ||
			this.isBashRunning() ||
			this.getRetryAttempt() > 0 ||
			this.connectionState?.sessionActions.active !== undefined ||
			this.traceUploadAllAbortController !== undefined ||
			this.sideQuestionEvent?.status === "running"
		);
	}

	private getRetryAttempt(): number {
		return this.connectionState?.retryAttempt ?? 0;
	}

	private getQueuedActionCount(): number {
		return this.connectionState?.sessionActions.queuedCount ?? 0;
	}

	private getGoalState(): GoalState {
		return this.connectionState?.goal ?? emptyGoalState();
	}

	private getConnectionContextUsage(): AgentConnectionState["contextUsage"] {
		const snapshot = this.connectionState?.contextUsage;
		if (!snapshot || snapshot.tokens === null || snapshot.contextWindow <= 0) {
			return snapshot;
		}
		// Add only the output produced since the snapshot was last refreshed. The activity
		// tracker accumulates across auto-retries within a turn, so subtract the baseline
		// captured at the last refresh to avoid re-adding a failed attempt's tokens.
		const inFlight = this.isAgentStreaming()
			? Math.max(0, this.activityTracker.getStatus().tokens - this.contextUsageTokenBaseline)
			: 0;
		if (inFlight <= 0) {
			return snapshot;
		}
		const tokens = snapshot.tokens + inFlight;
		return {
			tokens,
			contextWindow: snapshot.contextWindow,
			percent: (tokens / snapshot.contextWindow) * 100,
		} satisfies ContextUsage;
	}

	private getScopedModelState(): AgentConnectionState["scopedModels"] {
		return this.connectionState?.scopedModels ?? [];
	}

	private async rebindCurrentSession(): Promise<void> {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		void this.rosterBar?.dispose();
		this.rosterBar = undefined;
		if (this.localSessionHost) {
			this.uiServices = this.localSessionHost.createUiServices();
		}
		this.toolDefinitionCache.clear();
		this.applyRuntimeSettings();
		if (this.bindLocalSessionExtensions) {
			await this.bindCurrentSessionExtensions();
		} else {
			setRegisteredThemes(this.uiServices.getThemes());
			await this.refreshConnectionCatalog();
			this.setupAutocompleteProvider();
			this.showLoadedResources({ force: false, showDiagnosticsWhenQuiet: true, onlyUnshownWarnings: true });
		}
		this.subscribeToAgent();
		await this.subscribeToRosterBar();
		// A session_action_update in the unsubscribed gap above is lost; re-sync the queue post-subscription.
		this.patchConnectionState({ sessionActions: (await this.agentConnection.getState()).sessionActions });
		this.refreshQueueSelectionFromState();
		this.updatePendingMessagesDisplay();
		await this.refreshHeartbeatCatalog().catch(() => undefined);
		await this.updateAvailableProviderCount();
		this.updateEditorBorderColor();
		this.updateTerminalTitle();
		this.setGoalAnnouncementBaseline(this.getGoalState());
		this.syncGoalTray(this.getGoalState());
		this.syncWorkingLoader();
	}

	private async handleFatalRuntimeError(prefix: string, error: unknown): Promise<never> {
		const message = error instanceof Error ? error.message : String(error);
		this.showError(`${prefix}: ${message}`);
		stopThemeWatcher();
		this.stop();
		process.exit(1);
	}

	private resetCurrentSessionRenderState(options?: { clearPromptStash?: boolean }): void {
		this.endFeatureHintRun();
		this.chatContainer.clear();
		this.shortcutGuideContainer.clear();
		this.pendingMessagesContainer.clear();
		this.queuedMessagesContainer.clear();
		this.pendingQueueEdit = undefined;
		this.pendingQueueMove = false;
		// The selection and its stashed draft belong to the previous session;
		// every editor draft is cleared below, so discard rather than restore.
		this.queueSelection.reset();
		this.featureHintSuppressedByQueue = false;
		if (options?.clearPromptStash) {
			this.promptStash = undefined;
			if (this.promptStashState) this.promptStashState.queuedStashes = undefined;
		}
		// Clear every editor's prompt history, draft text, and queues, then prune
		// any pasted images no longer referenced by the remaining stashed draft.
		this.defaultEditor.clearHistory?.();
		this.defaultEditor.setText("");
		if (this.editor !== this.defaultEditor) {
			this.editor.clearHistory?.();
			this.editor.setText("");
		}
		const keepImageIds = this.liveImageMarkerIds();
		for (const markerId of this.pastedImages.keys()) {
			if (!keepImageIds.has(markerId)) {
				this.pastedImages.delete(markerId);
			}
		}
		this.streamingComponent = undefined;
		this.streamingMessage = undefined;
		// The discarded component's loader interval keeps firing otherwise; no
		// bash_end will reach it once the reference is dropped.
		this.activeBashComponent?.setComplete(undefined, true);
		this.activeBashComponent = undefined;
		// Likewise: the next session's view may never see this refine settle.
		this.discardRefineLoader();
		this.pendingBashComponents = [];
		this.activityTracker.reset();
		this.contextUsageTokenBaseline = 0;
		this.resetPendingToolState();
		this.agentRunFileChanges.clear();
		this.renderRecap();
		this.ipythonToolComponents.clear();
		this.lateIpythonSentAgentMessages.clear();
		this.resetSubagentSummary();
		this.setGoalAnnouncementBaseline(this.getGoalState());
		this.syncGoalTray(this.getGoalState());
	}

	private resetPendingToolState(): void {
		this.pendingToolGeneration++;
		this.pendingTools.clear();
		this.pendingToolCreations.clear();
		this.startedToolCalls.clear();
	}

	private async renderCurrentSessionState(): Promise<void> {
		// Replacement events own the session-scoped command catalog. The daemon
		// sends that event before its command response, but its handler may still
		// be refreshing commands when the response resolves.
		await this.sessionEventQueue;
		this.resetCurrentSessionRenderState();
		await this.renderInitialMessages();
		this.updatePendingMessagesDisplay();
		this.syncWorkingLoader();
	}

	private async refreshCommandCatalogForCurrentSession(): Promise<void> {
		try {
			this.connectionCommands = await this.agentConnection.getCommands();
		} catch {
			this.connectionCommands = [];
		}
		this.setupAutocompleteProvider();
	}

	private async renderResyncedSession(snapshot: AgentConnectionSnapshot): Promise<void> {
		const bashFinished = this.isBashRunning() && !snapshot.state.isBashRunning;
		this.applyConnectionStateSnapshot(snapshot.state);
		this.refreshQueueSelectionFromState();
		this.restoreTurnStartFromMessages(this.getSessionContextFromConnectionSnapshot(snapshot).messages);
		this.streamingComponent = undefined;
		this.streamingMessage = undefined;
		this.rlmNodeId = snapshot.parent?.childId;
		this.replaceSubagentSummary(snapshot.children);
		await this.renderSessionContext(this.getSessionContextFromConnectionSnapshot(snapshot), {
			clearChat: true,
			updateFooter: true,
		});
		await this.restoreStreamingMessageFromSnapshot(snapshot.streamingMessage);
		this.updatePendingMessagesDisplay();
		if (bashFinished) {
			if (this.activeBashComponent) {
				this.activeBashComponent.setComplete(undefined, false);
				this.activeBashComponent = undefined;
				if (!snapshot.state.isStreaming) {
					this.flushPendingBashComponents();
				}
			}
			// A transient side bash is not persisted in the session snapshot, so a
			// reconnect cannot replay its missed bash_end event. Release the pane's
			// local running state when the authoritative snapshot says bash ended.
			if (this.sideQuestionBash) {
				this.sideQuestionComponent?.finishBash();
				this.sideQuestionBash = undefined;
				this.sideQuestionBashComponent = undefined;
			}
			this.sideQuestionBashDiscarded = undefined;
		}
		this.updateTerminalTitle();
		this.setGoalAnnouncementBaseline(this.getGoalState());
		this.syncGoalTray(this.getGoalState());
		this.syncWorkingLoader();
	}

	private getCachedToolDefinition(toolName: string): ToolExecutionDefinition | undefined {
		return this.toolDefinitionCache.get(toolName);
	}

	private async loadToolDefinition(toolName: string): Promise<ToolExecutionDefinition | undefined> {
		if (this.toolDefinitionCache.has(toolName)) {
			return this.toolDefinitionCache.get(toolName);
		}
		const definition = this.createToolExecutionDefinition(
			toolName,
			await this.agentConnection.getToolDefinition(toolName),
			this.localSessionHost?.getToolRendererDefinition(toolName),
		);
		this.toolDefinitionCache.set(toolName, definition);
		return definition;
	}

	private getLatestStreamingToolCall(toolCallId: string): ToolCall | undefined {
		return this.streamingMessage?.content.find(
			(content): content is ToolCall => content.type === "toolCall" && content.id === toolCallId,
		);
	}

	private registerIpythonToolComponent(toolName: string, toolCallId: string, component: ToolExecutionComponent): void {
		if (toolName !== "ipython") {
			return;
		}
		this.ipythonToolComponents.set(toolCallId, component);
		for (const lateMessage of this.lateIpythonSentAgentMessages.get(toolCallId) ?? []) {
			component.appendSentAgentMessage(lateMessage);
		}
	}

	private async getOrCreatePendingToolComponent(
		toolCall: PendingToolCallRenderInput,
	): Promise<ToolExecutionComponent | undefined> {
		const existingComponent = this.pendingTools.get(toolCall.id);
		if (existingComponent) {
			existingComponent.updateArgs(toolCall.arguments);
			return existingComponent;
		}
		if (this.pendingToolCreations.has(toolCall.id)) {
			return undefined;
		}

		this.pendingToolCreations.add(toolCall.id);
		const generation = this.pendingToolGeneration;
		try {
			const toolDefinition = await this.loadToolDefinition(toolCall.name);
			if (generation !== this.pendingToolGeneration) {
				// Pending tool state was reset (abort/error) while loading; drop the stale component.
				return undefined;
			}
			const latestToolCall = this.getLatestStreamingToolCall(toolCall.id) ?? toolCall;
			const componentAfterLoad = this.pendingTools.get(latestToolCall.id);
			if (componentAfterLoad) {
				componentAfterLoad.updateArgs(latestToolCall.arguments);
				return componentAfterLoad;
			}

			const component = new ToolExecutionComponent(
				latestToolCall.name,
				latestToolCall.id,
				latestToolCall.arguments,
				{
					showImages: this.settingsManager.getShowImages(),
				},
				toolDefinition,
				this.ui,
				this.getCurrentCwd(),
			);
			component.setExpanded(this.toolOutputExpanded);
			component.setAgentMessagesExpanded(this.agentMessagesExpanded);
			component.setEditDiffsExpanded(this.editDiffsExpanded);
			if (this.startedToolCalls.has(latestToolCall.id)) {
				component.markExecutionStarted();
			}
			selectLatestToolExpandHint(flattenExpandableChildren(this.chatContainer.children), component);
			this.chatContainer.addChild(component);
			this.pendingTools.set(latestToolCall.id, component);
			this.registerIpythonToolComponent(latestToolCall.name, latestToolCall.id, component);
			return component;
		} finally {
			this.pendingToolCreations.delete(toolCall.id);
		}
	}

	private createToolExecutionDefinition(
		toolName: string,
		connectionDefinition: AgentConnectionToolDefinition | undefined,
		localRendererDefinition: InteractiveModeLocalToolRendererDefinition | undefined,
	): ToolExecutionDefinition | undefined {
		if (!connectionDefinition && !localRendererDefinition) {
			return undefined;
		}

		const definition: ToolExecutionDefinition = {
			...(connectionDefinition ?? {
				name: toolName,
				label: toolName,
				description: "",
				parameters: {},
			}),
		};
		if (localRendererDefinition?.renderShell !== undefined) {
			definition.renderShell = localRendererDefinition.renderShell;
		}
		if (localRendererDefinition?.renderCall !== undefined) {
			definition.renderCall = localRendererDefinition.renderCall;
		}
		if (localRendererDefinition?.renderResult !== undefined) {
			definition.renderResult = localRendererDefinition.renderResult;
		}
		return definition;
	}

	private async preloadToolDefinitions(toolNames: Iterable<string>): Promise<void> {
		const missingToolNames = Array.from(new Set(toolNames)).filter(
			(toolName) => !this.toolDefinitionCache.has(toolName),
		);
		if (missingToolNames.length === 0) {
			return;
		}
		await Promise.all(
			missingToolNames.map(async (toolName) => {
				const definition = this.createToolExecutionDefinition(
					toolName,
					await this.agentConnection.getToolDefinition(toolName),
					this.localSessionHost?.getToolRendererDefinition(toolName),
				);
				this.toolDefinitionCache.set(toolName, definition);
			}),
		);
	}

	private setupExtensionShortcuts(extensionRunner: ExtensionRunner): void {
		const shortcuts = extensionRunner.getShortcuts(this.keybindings.getEffectiveConfig());
		if (shortcuts.size === 0) return;

		const localSessionHost = this.getLocalSessionHost();
		const createContext = (): ExtensionContext => ({
			ui: this.createExtensionUIContext(),
			hasUI: true,
			cwd: this.getCurrentCwd(),
			sessionManager: localSessionHost.getSessionManager(),
			modelRegistry: this.modelRegistry,
			model: this.getCurrentModel(),
			isIdle: () => !this.isAgentStreaming(),
			signal: localSessionHost.getAbortSignal(),
			abort: () => this.agentConnection.abort(),
			hasPendingMessages: () => this.getQueuedActionCount() > 0,
			shutdown: () => {
				this.shutdownRequested = true;
			},
			getContextUsage: () => this.getConnectionContextUsage(),
			compact: (options) => {
				void (async () => {
					try {
						const result = await this.agentConnection.compact(options?.customInstructions);
						options?.onComplete?.(result);
					} catch (error) {
						const err = error instanceof Error ? error : new Error(String(error));
						options?.onError?.(err);
					}
				})();
			},
			getSystemPrompt: () => localSessionHost.getSystemPrompt(),
		});

		this.defaultEditor.onExtensionShortcut = (data: string) => {
			for (const [shortcutStr, shortcut] of shortcuts) {
				if (matchesKey(data, shortcutStr as KeyId)) {
					Promise.resolve(shortcut.handler(createContext())).catch((err) => {
						this.showError(`Shortcut handler error: ${err instanceof Error ? err.message : String(err)}`);
					});
					return true;
				}
			}
			return false;
		};
	}

	private setExtensionStatus(key: string, text: string | undefined): void {
		this.footerDataProvider.setExtensionStatus(key, text);
		this.ui.requestRender();
	}

	/**
	 * The busy line (TUI craft spec §1.6, 25 Nov 2026): "Working · 1m 06s" beside the one spinner. Elapsed time only
	 * after 5 s; no token counts (/context has them).
	 */
	private getWorkingLoaderMessage(): string {
		const elapsedMs = this.workingStartedAt === undefined ? undefined : Date.now() - this.workingStartedAt;
		const elapsed =
			elapsedMs === undefined || elapsedMs < WORKING_ELAPSED_AFTER_MS
				? undefined
				: this.formatWorkingElapsed(elapsedMs);
		const status = this.activityTracker.getStatus();
		// The subagent count/recaps live in the tree above the loader, so the loader
		// message itself no longer repeats "N subagents running".
		if (!this.isAgentStreaming()) {
			return "";
		}
		let label = this.workingMessage ?? AGENT_ACTIVITY_LABELS[status.activity];
		if (this.workingMessage === undefined && status.activity === "thinking" && this.thinkingDisplay === "hidden") {
			if (this.thinkingHint === "unread") this.thinkingHint = takeOnce("thinking-toggle") ? "now" : "done";
			const key = keyText("app.thinking.toggle");
			if (this.thinkingHint === "now" && key) label = `${label} · ${key} shows it`;
		}
		return elapsed === undefined ? label : `${label} · ${elapsed}`;
	}

	private createWorkingLoader(): Loader {
		const loader = new Loader(
			this.ui,
			(spinner) => theme.fg("accent", spinner),
			(text) => theme.fg("muted", text),
			this.getWorkingLoaderMessage(),
			this.workingIndicatorOptions,
		);
		// M02: 90 s without output and the row reads "◌ no output for 1m30s", in the attention colour.
		loader.setStall({ stallAfterMs: STALL_AFTER_MS, stalledColorFn: (glyph) => theme.fg("warning", glyph) });
		return loader;
	}

	/** Kept as a method because tests reach it through the prototype. */
	private formatWorkingElapsed(elapsedMs: number): string {
		return formatClockDuration(elapsedMs);
	}

	private updateWorkingLoaderMessage(): void {
		this.loadingAnimation?.setMessage(this.getWorkingLoaderMessage());
	}

	private startWorkingTimer(): void {
		if (this.workingTimer) {
			clearInterval(this.workingTimer);
		}
		this.workingTimer = setInterval(() => this.updateWorkingLoaderMessage(), 1000);
		this.workingTimer.unref?.();
	}

	// Recover the in-flight run's start from a restored transcript so the elapsed timer survives re-attach.
	private restoreTurnStartFromMessages(messages: readonly AgentMessage[]): void {
		this.turnStartedAt = undefined;
		if (!this.isAgentStreaming()) return;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i]!;
			if (startsAgentRun(message)) {
				this.turnStartedAt = message.timestamp;
			} else if (message.role === "assistant" && message.stopReason !== "toolUse") {
				break;
			}
		}
		if (this.turnStartedAt !== undefined && this.workingStartedAt !== undefined) {
			this.workingStartedAt = this.turnStartedAt;
			this.updateWorkingLoaderMessage();
		}
	}

	private startWorkingLoader(): void {
		this.stopWorkingLoader();
		this.workingStartedAt = this.turnStartedAt ?? Date.now();
		this.loadingAnimation = this.createWorkingLoader();
		this.statusContainer.addChild(this.loadingAnimation);
		this.startWorkingTimer();
		this.startFeatureHintPresentation();
	}

	private stopWorkingLoader(): void {
		if (this.thinkingHint === "now") this.thinkingHint = "done";
		this.clearFeatureHintPresentation();
		if (this.workingTimer) {
			clearInterval(this.workingTimer);
			this.workingTimer = undefined;
		}
		this.workingStartedAt = undefined;
		if (this.loadingAnimation) {
			this.loadingAnimation.stop();
			this.loadingAnimation = undefined;
		}
		this.statusContainer.clear();
	}

	private startFeatureHintPresentation(): void {
		this.clearFeatureHintPresentation();
		if (this.shouldSuppressFeatureHint()) {
			return;
		}
		if (this.featureHintEligibleAt === 0) {
			this.featureHintEligibleAt = Date.now() + FEATURE_HINT_DELAY_MS;
		}
		const delay = Math.max(0, this.featureHintEligibleAt - Date.now());
		if (delay === 0) {
			this.showFeatureHint();
			return;
		}
		this.featureHintTimer = setTimeout(() => {
			this.featureHintTimer = undefined;
			this.showFeatureHint();
		}, delay);
		this.featureHintTimer.unref?.();
	}

	private showFeatureHint(): void {
		if (
			this.shouldSuppressFeatureHint() ||
			!this.loadingAnimation ||
			!this.shouldShowWorkingLoader() ||
			!this.statusContainer.children.includes(this.loadingAnimation)
		) {
			return;
		}
		if (!this.currentFeatureHint) {
			const hint = this.featureHintDeck.next({
				getKeybinding: (action) => {
					const key = keyText(action);
					return key ? this.capitalizeKey(key) : undefined;
				},
				isResidentSession: this.options.returnToAgentsView === true,
				shownBefore: (id) => shownBefore(id),
				markShown: (id) => markShown(id),
			});
			this.currentFeatureHint = hint?.text;
		}
		if (!this.currentFeatureHint) {
			return;
		}
		this.featureHintComponent = new FeatureHintComponent(this.currentFeatureHint);
		this.featureHintContainer.addChild(this.featureHintComponent);
		this.renderRecap();
		this.featureHintAnimationTimer = setInterval(() => {
			this.featureHintComponent?.advance();
			this.ui.requestRender();
		}, FEATURE_HINT_ANIMATION_INTERVAL_MS);
		this.featureHintAnimationTimer.unref?.();
		this.ui.requestRender();
	}

	private clearFeatureHintPresentation(): void {
		if (this.featureHintTimer) {
			clearTimeout(this.featureHintTimer);
			this.featureHintTimer = undefined;
		}
		if (this.featureHintAnimationTimer) {
			clearInterval(this.featureHintAnimationTimer);
			this.featureHintAnimationTimer = undefined;
		}
		if (this.featureHintComponent) {
			this.featureHintContainer.removeChild(this.featureHintComponent);
			this.featureHintComponent = undefined;
			this.renderRecap();
		}
	}

	private resumeFeatureHintPresentation(): void {
		if (
			!this.shouldSuppressFeatureHint() &&
			this.loadingAnimation &&
			this.shouldShowWorkingLoader() &&
			this.statusContainer.children.includes(this.loadingAnimation)
		) {
			this.startFeatureHintPresentation();
		}
	}

	private shouldSuppressFeatureHint(): boolean {
		const { steering, followUp } = this.getAllQueuedMessages();
		return steering.length > 0 || followUp.length > 0;
	}

	private endFeatureHintRun(): void {
		this.clearFeatureHintPresentation();
		this.currentFeatureHint = undefined;
		this.featureHintEligibleAt = 0;
		this.featureHintRunPending = false;
	}

	private prepareFeatureHintRun(message: AgentMessage): void {
		if (!this.featureHintRunPending) return;
		if (message.role === "assistant") {
			this.featureHintRunPending = false;
			return;
		}
		if (!startsAgentRun(message)) return;

		this.endFeatureHintRun();
		if (this.shouldShowWorkingLoader()) {
			this.startFeatureHintPresentation();
		}
	}

	private updateWorkingPulse(): void {
		const active = this.isAgentStreaming();
		if (!active) {
			this.stopWorkingPulse();
			return;
		}
		if (!this.pulseTimer) {
			// The one shared clock (M01): tool markers turn with every other spinner, and not at all under reduced motion.
			this.pulseTimer = motionClock.subscribe(({ mode }) => {
				if (mode === "full") this.tickWorkingPulse();
			});
		}
	}

	private tickWorkingPulse(): void {
		this.pulseFrame += 1;
		setWorkingPulseFrame(this.pulseFrame);
		this.ui.requestRender();
	}

	private stopWorkingPulse(): void {
		if (this.pulseTimer) {
			this.pulseTimer();
			this.pulseTimer = undefined;
		}
	}

	private shouldShowWorkingLoader(): boolean {
		// Background subagents (agent turn done, asyncio tasks still running) would
		// otherwise show a textless spinner; the subagent tree above the loader carries
		// that state, so the loader only shows while the main agent is itself streaming.
		return this.workingVisible && this.isAgentStreaming();
	}

	// Reconcile the loader with current state for transitions that fire no live
	// agent_start edge (returning from agents view, resuming mid-stream).
	private startCompactionLoader(
		reason: "manual" | "requested" | "overflow" | "threshold",
		customInstructions?: string,
	): void {
		if (this.settingsManager.getShowTerminalProgress()) {
			this.ui.terminal.setProgress(true);
		}
		// Keep editor active; submissions are queued during compaction.
		// Fully stop the working loader (not just detach) so it isn't orphaned.
		this.stopWorkingLoader();
		this.statusContainer.clear();
		const cancelHint = `(${keyText("app.clear")} to cancel)`;
		const focus = customInstructions ? ` (focus: ${truncateToWidth(customInstructions, 60, "…")})` : "";
		const label =
			reason === "manual"
				? `Compacting context${focus}... ${cancelHint}`
				: reason === "requested"
					? `Agent requested compaction, compacting context${focus}... ${cancelHint}`
					: `${reason === "overflow" ? "Context overflow detected, " : ""}Auto-compacting... ${cancelHint}`;
		this.autoCompactionLoader = new Loader(
			this.ui,
			(spinner) => theme.fg("muted", spinner),
			(text) => theme.fg("muted", text),
			label,
		);
		this.statusContainer.addChild(this.autoCompactionLoader);
		this.ui.requestRender();
	}

	/** Live status for a user-issued /refine, mirroring the compaction loader. */
	private startRefineLoader(): void {
		this.stopWorkingLoader();
		this.statusContainer.clear();
		this.refineLoader = new Loader(
			this.ui,
			(spinner) => theme.fg("muted", spinner),
			(text) => theme.fg("muted", text),
			"Refining continual harness state...",
		);
		this.statusContainer.addChild(this.refineLoader);
		this.ui.requestRender();
	}

	private stopRefineLoader(): void {
		if (!this.refineLoader) return;
		this.discardRefineLoader();
		this.statusContainer.clear();
		this.syncWorkingLoader();
	}

	/** Stops and removes the loader without remounting old-session state. */
	private discardRefineLoader(): void {
		if (!this.refineLoader) return;
		this.refineLoader.stop();
		this.statusContainer.removeChild(this.refineLoader);
		this.refineLoader = undefined;
	}

	private syncWorkingLoader(): void {
		// A compaction that started before this client attached (or while another
		// view was open) has no start-event edge; restore its loader from state.
		if (!this.autoCompactionLoader && this.isAgentCompacting()) {
			this.startCompactionLoader("manual");
			return;
		}
		// Compaction/retry own the status container while active; don't fight them.
		if (this.autoCompactionLoader || this.retryLoader || providerRetryHub.retry) {
			return;
		}
		// Remount the refine loader if another owner (e.g. a compaction) cleared it.
		if (this.refineLoader) {
			if (!this.statusContainer.children.includes(this.refineLoader)) {
				this.statusContainer.clear();
				this.statusContainer.addChild(this.refineLoader);
			}
			return;
		}
		if (this.shouldShowWorkingLoader()) {
			// A bare `loadingAnimation != null` check isn't proof it's on screen:
			// other paths clear statusContainer without nulling it, orphaning the
			// loader. Re-attach unless it is actually mounted.
			if (!this.loadingAnimation || !this.statusContainer.children.includes(this.loadingAnimation)) {
				this.startWorkingLoader();
			}
		} else if (this.loadingAnimation) {
			this.stopWorkingLoader();
		}
		this.ui.requestRender();
	}

	private setWorkingVisible(visible: boolean): void {
		this.workingVisible = visible;
		if (!visible) {
			this.stopWorkingLoader();
			this.ui.requestRender();
			return;
		}
		if (this.shouldShowWorkingLoader() && !this.loadingAnimation) {
			this.statusContainer.clear();
			this.startWorkingLoader();
		}
		this.ui.requestRender();
	}

	private setWorkingIndicator(options?: LoaderIndicatorOptions): void {
		this.workingIndicatorOptions = options;
		this.loadingAnimation?.setIndicator(options);
		this.ui.requestRender();
	}

	private setHiddenThinkingLabel(label?: string): void {
		this.hiddenThinkingLabel = label ?? this.defaultHiddenThinkingLabel;
		for (const child of this.chatContainer.children) {
			if (child instanceof AssistantMessageComponent) {
				child.setHiddenThinkingLabel(this.hiddenThinkingLabel);
			}
		}
		if (this.streamingComponent) {
			this.streamingComponent.setHiddenThinkingLabel(this.hiddenThinkingLabel);
		}
		this.ui.requestRender();
	}

	private setExtensionWidget(
		key: string,
		content: string[] | ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined,
		options?: ExtensionWidgetOptions,
	): void {
		const placement = options?.placement ?? "aboveEditor";
		const removeExisting = (map: Map<string, Component & { dispose?(): void }>) => {
			const existing = map.get(key);
			if (existing?.dispose) existing.dispose();
			map.delete(key);
		};

		removeExisting(this.extensionWidgetsAbove);
		removeExisting(this.extensionWidgetsBelow);

		if (content === undefined) {
			this.renderWidgets();
			return;
		}

		let component: Component & { dispose?(): void };

		if (Array.isArray(content)) {
			const container = new Container();
			for (const line of content.slice(0, InteractiveMode.MAX_WIDGET_LINES)) {
				container.addChild(new Text(line, 1, 0));
			}
			if (content.length > InteractiveMode.MAX_WIDGET_LINES) {
				container.addChild(new Text(theme.fg("muted", "... (widget truncated)"), 1, 0));
			}
			component = container;
		} else {
			component = content(this.ui, theme);
		}

		const targetMap = placement === "belowEditor" ? this.extensionWidgetsBelow : this.extensionWidgetsAbove;
		targetMap.set(key, component);
		this.renderWidgets();
	}

	private clearExtensionWidgets(): void {
		for (const widget of this.extensionWidgetsAbove.values()) {
			widget.dispose?.();
		}
		for (const widget of this.extensionWidgetsBelow.values()) {
			widget.dispose?.();
		}
		this.extensionWidgetsAbove.clear();
		this.extensionWidgetsBelow.clear();
		this.renderWidgets();
	}

	private resetExtensionUI(): void {
		this.cancelActiveConnectionExtensionUiRequests();
		this.closeHeartbeatManager();
		if (this.extensionSelector) {
			this.hideExtensionSelector();
		}
		if (this.extensionInput) {
			this.hideExtensionInput();
		}
		if (this.extensionEditor) {
			this.hideExtensionEditor();
		}
		this.ui.hideOverlay();
		this.clearExtensionTerminalInputListeners();
		this.setExtensionFooter(undefined);
		this.setExtensionHeader(undefined);
		this.clearExtensionWidgets();
		this.footerDataProvider.clearExtensionStatuses();
		this.footer.invalidate();
		this.autocompleteProviderWrappers = [];
		this.setCustomEditorComponent(undefined);
		this.setupAutocompleteProvider();
		this.defaultEditor.onExtensionShortcut = undefined;
		this.updateTerminalTitle();
		this.workingMessage = undefined;
		this.workingVisible = true;
		this.setWorkingIndicator();
		if (this.loadingAnimation) {
			this.updateWorkingLoaderMessage();
		}
		this.setHiddenThinkingLabel();
	}

	private static readonly MAX_WIDGET_LINES = 10;

	private renderWidgets(): void {
		if (!this.widgetContainerAbove || !this.widgetContainerBelow) return;
		this.renderWidgetContainer(this.widgetContainerAbove, this.extensionWidgetsAbove, true, true);
		this.renderWidgetContainer(this.widgetContainerBelow, this.extensionWidgetsBelow, false, false);
		this.ui.requestRender();
	}

	private renderRecap(): void {
		if (!this.recapContainer) return;
		this.recapContainer.clear();
		const recap = this.sessionRecap?.trim();
		// The files a reply changed are said once, on the row under it (`answer-line.ts`, spec §3.5, 25 Nov 2026),
		// not again here as "1 file changed | +4 -0".
		if (recap) {
			this.recapContainer.addChild(new TruncatedText(theme.fg("dim", `Recap: ${recap}`), 1, 0));
		}
		if (recap && !this.featureHintComponent) {
			this.recapContainer.addChild(new Spacer(1));
		}
		this.ui.requestRender();
	}

	private renderWidgetContainer(
		container: Container,
		widgets: Map<string, Component & { dispose?(): void }>,
		spacerWhenEmpty: boolean,
		leadingSpacer: boolean,
	): void {
		container.clear();

		if (widgets.size === 0) {
			if (spacerWhenEmpty) {
				container.addChild(new Spacer(1));
			}
			return;
		}

		if (leadingSpacer) {
			container.addChild(new Spacer(1));
		}
		for (const component of widgets.values()) {
			container.addChild(component);
		}
	}

	private setExtensionFooter(
		factory:
			| ((tui: TUI, thm: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose?(): void })
			| undefined,
	): void {
		if (this.customFooter?.dispose) {
			this.customFooter.dispose();
		}

		if (this.customFooter) {
			this.footerSlot.removeChild(this.customFooter);
		} else {
			this.footerSlot.removeChild(this.footer);
		}

		if (factory) {
			this.customFooter = factory(this.ui, theme, this.footerDataProvider);
			this.footerSlot.addChild(this.customFooter);
		} else {
			this.customFooter = undefined;
			this.footerSlot.addChild(this.footer);
		}

		this.ui.requestRender();
	}

	private setExtensionHeader(factory: ((tui: TUI, thm: Theme) => Component & { dispose?(): void }) | undefined): void {
		// Header may not be initialized yet if called during early initialization
		if (!this.builtInHeader) {
			return;
		}

		if (this.customHeader?.dispose) {
			this.customHeader.dispose();
		}

		// Find the index of the current header in the header container
		const currentHeader = this.customHeader || this.builtInHeader;
		const index = this.headerContainer.children.indexOf(currentHeader);

		if (factory) {
			this.customHeader = factory(this.ui, theme);
			if (isExpandable(this.customHeader)) {
				this.customHeader.setExpanded(this.toolOutputExpanded);
			}
			if (index !== -1) {
				this.headerContainer.children[index] = this.customHeader;
			} else {
				// If not found (e.g. builtInHeader was never added), add at the top
				this.headerContainer.children.unshift(this.customHeader);
			}
		} else {
			this.customHeader = undefined;
			if (isExpandable(this.builtInHeader)) {
				this.builtInHeader.setExpanded(this.toolOutputExpanded);
			}
			if (index !== -1) {
				this.headerContainer.children[index] = this.builtInHeader;
			}
		}

		this.ui.requestRender();
	}

	private addExtensionTerminalInputListener(
		handler: (data: string) => { consume?: boolean; data?: string } | undefined,
	): () => void {
		const unsubscribe = this.ui.addInputListener(handler);
		this.extensionTerminalInputUnsubscribers.add(unsubscribe);
		return () => {
			unsubscribe();
			this.extensionTerminalInputUnsubscribers.delete(unsubscribe);
		};
	}

	private clearExtensionTerminalInputListeners(): void {
		for (const unsubscribe of this.extensionTerminalInputUnsubscribers) {
			unsubscribe();
		}
		this.extensionTerminalInputUnsubscribers.clear();
	}

	private createExtensionUIContext(): ExtensionUIContext {
		return {
			select: (title, options, opts) => this.showExtensionSelector(title, options, opts),
			confirm: (title, message, opts) => this.showExtensionConfirm(title, message, opts),
			input: (title, placeholder, opts) => this.showExtensionInput(title, placeholder, opts),
			notify: (message, type) => this.showExtensionNotify(message, type),
			onTerminalInput: (handler) => this.addExtensionTerminalInputListener(handler),
			setStatus: (key, text) => this.setExtensionStatus(key, text),
			setWorkingMessage: (message) => {
				this.workingMessage = message;
				if (this.loadingAnimation) {
					this.updateWorkingLoaderMessage();
				}
			},
			setWorkingVisible: (visible) => this.setWorkingVisible(visible),
			setWorkingIndicator: (options) => this.setWorkingIndicator(options),
			setHiddenThinkingLabel: (label) => this.setHiddenThinkingLabel(label),
			setWidget: (key, content, options) => this.setExtensionWidget(key, content, options),
			setFooter: (factory) => this.setExtensionFooter(factory),
			setHeader: (factory) => this.setExtensionHeader(factory),
			setTitle: (title) => this.ui.terminal.setTitle(title),
			custom: (factory, options) => this.showExtensionCustom(factory, options),
			pasteToEditor: (text) => this.editor.handleInput(`\x1b[200~${text}\x1b[201~`),
			setEditorText: (text) => this.editor.setText(text),
			getEditorText: () => this.editor.getExpandedText?.() ?? this.editor.getText(),
			editor: (title, prefill) => this.showExtensionEditor(title, prefill),
			addAutocompleteProvider: (factory) => {
				this.autocompleteProviderWrappers.push(factory);
				this.setupAutocompleteProvider();
			},
			setEditorComponent: (factory) => this.setCustomEditorComponent(factory),
			getEditorComponent: () => this.editorComponentFactory,
			get theme() {
				return theme;
			},
			getAllThemes: () => getAvailableThemesWithPaths(),
			getTheme: (name) => getThemeByName(name),
			setTheme: (themeOrName) => {
				if (themeOrName instanceof Theme) {
					setThemeInstance(themeOrName);
					this.ui.requestRender();
					return { success: true };
				}
				const result = setTheme(themeOrName, true);
				if (result.success) {
					if (this.settingsManager.getTheme() !== themeOrName) {
						this.settingsManager.setTheme(themeOrName);
					}
					this.ui.requestRender();
				}
				return result;
			},
			getToolsExpanded: () => this.toolOutputExpanded,
			setToolsExpanded: (expanded) => this.setToolsExpanded(expanded),
		};
	}

	private showExtensionSelector(
		title: string,
		options: string[],
		opts?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return new Promise((resolve) => {
			if (opts?.signal?.aborted) {
				resolve(undefined);
				return;
			}

			const onAbort = () => {
				this.hideExtensionSelector();
				resolve(undefined);
			};
			opts?.signal?.addEventListener("abort", onAbort, { once: true });

			this.extensionSelector = new ExtensionSelectorComponent(
				title,
				options,
				(option) => {
					opts?.signal?.removeEventListener("abort", onAbort);
					this.hideExtensionSelector();
					resolve(option);
				},
				() => {
					opts?.signal?.removeEventListener("abort", onAbort);
					this.hideExtensionSelector();
					resolve(undefined);
				},
				{ tui: this.ui, timeout: opts?.timeout },
			);

			this.editorContainer.clear();
			this.editorContainer.addChild(this.extensionSelector);
			this.ui.setFocus(this.extensionSelector);
			this.ui.requestRender();
		});
	}

	private hideExtensionSelector(): void {
		this.extensionSelector?.dispose();
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.extensionSelector = undefined;
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
	}

	private async showExtensionConfirm(
		title: string,
		message: string,
		opts?: ExtensionUIDialogOptions,
	): Promise<boolean> {
		const result = await this.showExtensionSelector(`${title}\n${message}`, ["Yes", "No"], opts);
		return result === "Yes";
	}

	private async promptForMissingSessionCwd(error: MissingSessionCwdError): Promise<string | undefined> {
		const confirmed = await this.showExtensionConfirm(
			"Session cwd not found",
			formatMissingSessionCwdPrompt(error.issue),
		);
		return confirmed ? error.issue.fallbackCwd : undefined;
	}

	private showExtensionInput(
		title: string,
		placeholder?: string,
		opts?: ExtensionUIDialogOptions,
	): Promise<string | undefined> {
		return new Promise((resolve) => {
			if (opts?.signal?.aborted) {
				resolve(undefined);
				return;
			}

			const onAbort = () => {
				this.hideExtensionInput();
				resolve(undefined);
			};
			opts?.signal?.addEventListener("abort", onAbort, { once: true });

			this.extensionInput = new ExtensionInputComponent(
				title,
				placeholder,
				(value) => {
					opts?.signal?.removeEventListener("abort", onAbort);
					this.hideExtensionInput();
					resolve(value);
				},
				() => {
					opts?.signal?.removeEventListener("abort", onAbort);
					this.hideExtensionInput();
					resolve(undefined);
				},
				{ tui: this.ui, timeout: opts?.timeout },
			);

			this.editorContainer.clear();
			this.editorContainer.addChild(this.extensionInput);
			this.ui.setFocus(this.extensionInput);
			this.ui.requestRender();
		});
	}

	private hideExtensionInput(): void {
		this.extensionInput?.dispose();
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.extensionInput = undefined;
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
	}

	private showExtensionEditor(title: string, prefill?: string): Promise<string | undefined> {
		return new Promise((resolve) => {
			this.extensionEditor = new ExtensionEditorComponent(
				this.ui,
				this.keybindings,
				title,
				prefill,
				(value) => {
					this.hideExtensionEditor();
					resolve(value);
				},
				() => {
					this.hideExtensionEditor();
					resolve(undefined);
				},
			);

			this.editorContainer.clear();
			this.editorContainer.addChild(this.extensionEditor);
			this.ui.setFocus(this.extensionEditor);
			this.ui.requestRender();
		});
	}

	private hideExtensionEditor(): void {
		this.editorContainer.clear();
		this.editorContainer.addChild(this.editor);
		this.extensionEditor = undefined;
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
	}

	private setCustomEditorComponent(factory: EditorFactory | undefined): void {
		this.editorComponentFactory = factory;
		// Snapshot the current editor before replacing it. Paste markers are only
		// meaningful while their originating editor still owns the paste snapshot.
		const currentEditor = this.editor;
		const currentPromptStash = this.snapshotPromptStashFrom(currentEditor, currentEditor.getText());

		this.editorContainer.clear();

		if (factory) {
			// Create the custom editor with tui, theme, and keybindings
			const newEditor = factory(this.ui, getEditorTheme(), this.keybindings);

			// Restore before wiring the shared onChange callback: setText may emit a
			// change, and an empty custom editor cannot reconstruct the old snapshot.
			const canRestorePasteSnapshot =
				currentPromptStash.pasteSnapshot === undefined || newEditor.restorePasteSnapshot !== undefined;
			newEditor.setText(
				canRestorePasteSnapshot
					? currentPromptStash.text
					: (currentPromptStash.expandedText ?? currentPromptStash.text),
			);
			if (currentPromptStash.pasteSnapshot && newEditor.restorePasteSnapshot) {
				newEditor.restorePasteSnapshot(currentPromptStash.pasteSnapshot);
			}

			// Wire up callbacks from the default editor. onChange snapshots the
			// active editor while it still owns paste markers and attachments, so
			// submit remains exact even when an editor clears before calling onSubmit.
			newEditor.onSubmit = this.defaultEditor.onSubmit;
			newEditor.onChange = this.defaultEditor.onChange;

			// Copy appearance settings if supported
			if (newEditor.borderColor !== undefined) {
				newEditor.borderColor = this.defaultEditor.borderColor;
			}
			if (newEditor.setPaddingX !== undefined) {
				newEditor.setPaddingX(this.defaultEditor.getPaddingX());
			}

			// Set autocomplete if supported
			if (newEditor.setAutocompleteProvider && this.autocompleteProvider) {
				newEditor.setAutocompleteProvider(this.autocompleteProvider);
			}

			// If extending CustomEditor, copy app-level handlers
			// Use duck typing since instanceof fails across jiti module boundaries
			const customEditor = newEditor as unknown as Record<string, unknown>;
			if ("actionHandlers" in customEditor && customEditor.actionHandlers instanceof Map) {
				if (!customEditor.onEscape) {
					customEditor.onEscape = () => this.defaultEditor.onEscape?.();
				}
				if (!customEditor.onCtrlD) {
					customEditor.onCtrlD = () => this.defaultEditor.onCtrlD?.();
				}
				if (!customEditor.onPasteImage) {
					customEditor.onPasteImage = () => this.defaultEditor.onPasteImage?.();
				}
				if (!customEditor.onMoveBelowPrompt) {
					customEditor.onMoveBelowPrompt = () => this.defaultEditor.onMoveBelowPrompt?.();
				}
				if (!customEditor.onAgentsBack) {
					customEditor.onAgentsBack = () => this.defaultEditor.onAgentsBack?.();
				}
				if (!customEditor.onExtensionShortcut) {
					customEditor.onExtensionShortcut = (data: string) => this.defaultEditor.onExtensionShortcut?.(data);
				}
				// Copy action handlers (clear, suspend, model switching, etc.)
				for (const [action, handler] of this.defaultEditor.actionHandlers) {
					(customEditor.actionHandlers as Map<string, () => void>).set(action, handler);
				}
			}

			this.editor = newEditor;
		} else {
			// Restore the default editor with the same rich snapshot (or expanded
			// fallback text if this editor implementation cannot restore it).
			const canRestorePasteSnapshot =
				currentPromptStash.pasteSnapshot === undefined || this.defaultEditor.restorePasteSnapshot !== undefined;
			this.defaultEditor.setText(
				canRestorePasteSnapshot
					? currentPromptStash.text
					: (currentPromptStash.expandedText ?? currentPromptStash.text),
			);
			if (currentPromptStash.pasteSnapshot && this.defaultEditor.restorePasteSnapshot) {
				this.defaultEditor.restorePasteSnapshot(currentPromptStash.pasteSnapshot);
			}
			this.editor = this.defaultEditor;
		}
		this.latestEditorPromptStash = currentPromptStash;

		this.editorContainer.addChild(this.editor as Component);
		this.ui.setFocus(this.editor as Component);
		this.ui.requestRender();
	}

	private showExtensionNotify(message: string, type?: "info" | "warning" | "error"): void {
		if (type === "error") {
			this.showError(message);
		} else if (type === "warning") {
			this.showWarning(message);
		} else {
			this.showStatus(message);
		}
	}

	/** Show a custom component with keyboard focus. Overlay mode renders on top of existing content. */
	private async showExtensionCustom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: {
			overlay?: boolean;
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			onHandle?: (handle: OverlayHandle) => void;
		},
	): Promise<T> {
		const savedText = this.editor.getText();
		const isOverlay = options?.overlay ?? false;

		const restoreEditor = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.editor.setText(savedText);
			this.ui.setFocus(this.editor);
			this.ui.requestRender();
		};

		return new Promise((resolve, reject) => {
			let component: Component & { dispose?(): void };
			let closed = false;

			const close = (result: T) => {
				if (closed) return;
				closed = true;
				if (isOverlay) this.ui.hideOverlay();
				else restoreEditor();
				// Note: both branches above already call requestRender
				resolve(result);
				try {
					component?.dispose?.();
				} catch {
					/* ignore dispose errors */
				}
			};

			Promise.resolve(factory(this.ui, theme, this.keybindings, close))
				.then((c) => {
					if (closed) return;
					component = c;
					if (isOverlay) {
						// Resolve overlay options - can be static or dynamic function
						const resolveOptions = (): OverlayOptions | undefined => {
							if (options?.overlayOptions) {
								const opts =
									typeof options.overlayOptions === "function"
										? options.overlayOptions()
										: options.overlayOptions;
								return opts;
							}
							// Fallback: use component's width property if available
							const w = (component as { width?: number }).width;
							return w ? { width: w } : undefined;
						};
						const handle = this.ui.showOverlay(component, resolveOptions());
						// Expose handle to caller for visibility control
						options?.onHandle?.(handle);
					} else {
						this.editorContainer.clear();
						this.editorContainer.addChild(component);
						this.ui.setFocus(component);
						this.ui.requestRender();
					}
				})
				.catch((err) => {
					if (closed) return;
					if (!isOverlay) restoreEditor();
					reject(err);
				});
		});
	}

	/**
	 * Show an extension error in the UI.
	 */
	private showExtensionError(extensionPath: string, error: string, stack?: string): void {
		const errorMsg = `Extension "${extensionPath}" error: ${error}`;
		const errorText = new Text(theme.fg("error", errorMsg), 1, 0);
		this.chatContainer.addChild(errorText);
		if (stack) {
			// Show stack trace in dim color, indented
			const stackLines = stack
				.split("\n")
				.slice(1) // Skip first line (duplicates error message)
				.map((line) => theme.fg("dim", `  ${line.trim()}`))
				.join("\n");
			if (stackLines) {
				this.chatContainer.addChild(new Text(stackLines, 1, 0));
			}
		}
		this.ui.requestRender();
	}

	private setupKeyHandlers(): void {
		this.defaultEditor.getHeaderLine = () => this.getQueueSelectionHeader();
		// Set up handlers on defaultEditor - they use this.editor for text access
		// so they work correctly regardless of which editor is active
		this.defaultEditor.onEscape = () => {
			this.handleEscape();
		};

		this.defaultEditor.onAction("app.clear", () => this.handleCtrlC());
		this.defaultEditor.onAction("app.interrupt", () => this.handleInterruptKey());
		this.defaultEditor.onAction("app.shortcuts", () => this.showShortcutGuide());
		this.defaultEditor.onCtrlD = () => this.handleCtrlD();
		this.defaultEditor.onAction("app.suspend", () => this.handleCtrlZ());

		// Global debug handler on TUI (works regardless of focus)
		this.ui.onDebug = () => {
			void this.handleDebugCommand();
		};
		this.defaultEditor.onAction("app.model.select", () => this.showModelSelector());
		this.defaultEditor.onAction("app.tools.expand", () => this.toggleToolOutputExpansion());
		this.defaultEditor.onAction("app.messages.expand", () => this.toggleAgentMessageExpansion());
		this.defaultEditor.onAction("app.edits.expand", () => this.toggleEditDiffExpansion());
		this.defaultEditor.onAction("app.turns.expand", () => this.toggleTurnFolds());
		this.defaultEditor.onAction("app.thinking.toggle", () => this.toggleThinkingBlockVisibility());
		this.defaultEditor.onAction("app.subagents.focus", () => this.focusSubagentSummary());
		this.defaultEditor.onAction("app.heartbeats.open", () => {
			void this.showHeartbeatManager();
		});
		this.defaultEditor.onAction("app.editor.external", () => this.openExternalEditor());
		this.defaultEditor.onAction("app.history.search", () => {
			this.defaultEditor.searchHistory();
			this.ui.requestRender();
		});
		this.defaultEditor.onAction("app.screen.clear", () => this.clearScreenKeepScrollback());
		this.defaultEditor.onAction("app.prompt.stash", () => this.handlePromptStash());
		this.defaultEditor.onAction("app.message.followUp", () => this.handleFollowUp());
		this.defaultEditor.onAction("app.message.navigateOlder", () => this.browseQueueSelection(-1));
		this.defaultEditor.onAction("app.message.navigateNewer", () => this.browseQueueSelection(1));
		this.defaultEditor.onAction("app.message.moveEarlier", () => this.moveQueueSelection(-1));
		this.defaultEditor.onAction("app.message.moveLater", () => this.moveQueueSelection(1));
		this.defaultEditor.onAction("app.session.new", () => this.handleClearCommand());
		this.defaultEditor.onAction("app.session.tree", () => {
			void this.showTreeSelector();
		});
		this.defaultEditor.onAction("app.session.fork", () => {
			void this.showUserMessageSelector();
		});
		this.defaultEditor.onAction("app.session.resume", () => {
			void this.requestAgentsView();
		});
		this.defaultEditor.onAgentsBack = () => this.handleAgentsBack();
		this.defaultEditor.onMoveBelowPrompt = () => this.focusSubagentSummary();

		this.defaultEditor.onChange = (text: string) => {
			if (text.length > 0 && !this.isApplyingQueueSelectionText) {
				this.latestEditorPromptStash = this.snapshotPromptStashFrom(this.editor, text);
			}
			// Sent or cleared: forget the saved draft at once, so a kill right after sending cannot bring it back.
			if (text.length === 0) this.savePromptDraftNow();
			else this.schedulePromptDraftSave();
			if (this.escapeRepeatAction && !this.isApplyingQueueSelectionText) {
				this.clearEscapeRepeat();
			}
			if (text.length > 0) {
				this.clearCtrlCExitHint();
			}
		};

		this.defaultEditor.onPasteImage = () => {
			this.handleClipboardImagePaste();
		};
	}

	private snapshotPromptStashFrom(editor: EditorComponent, text: string): PromptStash {
		const pasteSnapshot = editor.getPasteSnapshot?.();
		const images = this.getPromptStashImages(text);
		return {
			text,
			expandedText: pasteSnapshot ? (editor.getExpandedText?.() ?? text) : undefined,
			pasteSnapshot,
			...(images.length > 0 ? { images } : {}),
		};
	}

	private snapshotPromptStash(text: string): PromptStash {
		return this.snapshotPromptStashFrom(this.editor, text);
	}

	private restorePromptStashOnOpen(): void {
		if (!this.promptStash?.restoreOnOpen) return;
		// Land the restore notice in its own status block: init may have just posted
		// a notice (e.g. compaction) that showStatus would otherwise replace.
		this.lastStatusText = undefined;
		this.lastStatusSpacer = undefined;
		this.restorePromptStashIfEditorEmpty();
	}

	private stashDraftForAgentsView(): void {
		const text = this.editor.getText();
		if (!text.trim()) return;
		// Head of the durable queue so it restores first on return; an existing
		// manual stash stays queued behind it and keeps its manual-stash semantics.
		const existing = [this.promptStashState.stash, ...(this.promptStashState.queuedStashes ?? [])].filter(
			(stash): stash is PromptStash => stash !== undefined,
		);
		this.promptStashState.stash = { ...this.snapshotPromptStash(text), restoreOnOpen: true };
		this.promptStashState.queuedStashes = existing.length > 0 ? existing : undefined;
		this.promptDraftEditorInStash = true;
		this.savePromptDraftNow();
	}

	/**
	 * ^L (T19, "clear the screen · scrollback is kept"): everything above the prompt scrolls into the terminal's
	 * scrollback and the screen starts empty, with the prompt and the status line. An answer still streaming stays, so
	 * it goes on in view. Nothing is erased and nothing in the session changes.
	 */
	private clearScreenKeepScrollback(): void {
		const streaming = this.streamingComponent;
		this.headerContainer.clear();
		this.chatContainer.clear();
		if (streaming) this.chatContainer.addChild(streaming);
		this.ui.clearScreen();
	}

	private handlePromptStash(): void {
		const text = this.editor.getText();
		if (!text.trim()) {
			if (!this.restorePromptStashIfEditorEmpty()) {
				this.showStatus("No prompt to stash");
			}
			return;
		}
		if (this.promptStash !== undefined) {
			this.showStatus("Prompt stash already has a draft");
			return;
		}
		this.promptStash = this.snapshotPromptStash(text);
		this.editor.setText("");
		this.schedulePromptDraftSave();
		this.showStatus("Stashed prompt");
	}

	private restorePromptStashIfEditorEmpty(stash = this.promptStash): boolean {
		if (stash === undefined || this.editor.getText().trim()) {
			return false;
		}
		if (this.promptStash !== stash) {
			return false;
		}
		this.promptStash = this.promptStashState?.queuedStashes?.shift();
		if (this.promptStashState?.queuedStashes?.length === 0) this.promptStashState.queuedStashes = undefined;
		const canRestorePasteSnapshot =
			stash.pasteSnapshot === undefined || this.editor.restorePasteSnapshot !== undefined;
		this.editor.setText(canRestorePasteSnapshot ? stash.text : (stash.expandedText ?? stash.text));
		if (stash.pasteSnapshot && this.editor.restorePasteSnapshot) {
			this.editor.restorePasteSnapshot(stash.pasteSnapshot);
		}
		this.latestEditorPromptStash = this.snapshotPromptStash(this.editor.getText());
		this.schedulePromptDraftSave();
		this.showStatus("Your unsent message is back in the editor.");
		return true;
	}

	private retainSubmittedDraft(
		stash: PromptStash,
		submissionGeneration: number,
		state: PromptStashState = this.promptStashState,
	): void {
		this.retainedSubmissionGenerations.set(stash, submissionGeneration);
		const ordered = [state.stash, ...(state.queuedStashes ?? [])].filter(
			(candidate): candidate is PromptStash => candidate !== undefined,
		);
		const insertAt = ordered.findIndex((candidate) => {
			const generation = this.retainedSubmissionGenerations.get(candidate);
			return generation !== undefined && generation > submissionGeneration;
		});
		ordered.splice(insertAt === -1 ? ordered.length : insertAt, 0, stash);
		state.stash = ordered.shift();
		state.queuedStashes = ordered.length > 0 ? ordered : undefined;
		if (state === this.promptStashState) this.schedulePromptDraftSave();
	}

	private retainStartupPromptDrafts(prompts: readonly InteractiveInitialPrompt[]): void {
		// Reserve every marker visible anywhere in the retained batch before assigning
		// any image. This prevents an early prompt's attachment from making a literal
		// marker in a later prompt resolve to the wrong image.
		const reserved = new Set(this.pastedImages.keys());
		for (const stash of [this.promptStash, ...(this.promptStashState.queuedStashes ?? [])]) {
			if (stash) for (const markerId of imageMarkerIds(stash.text)) reserved.add(markerId);
		}
		for (const prompt of prompts) {
			for (const markerId of imageMarkerIds(prompt.text)) reserved.add(markerId);
		}
		for (const markerId of reserved) {
			this.nextImageMarkerId = Math.max(this.nextImageMarkerId, markerId + 1);
		}
		const allocateMarker = () => {
			while (reserved.has(this.nextImageMarkerId)) this.nextImageMarkerId++;
			const markerId = this.nextImageMarkerId++;
			reserved.add(markerId);
			return markerId;
		};

		const retained: PromptStash[] = [];
		for (const prompt of prompts) {
			let text = prompt.text;
			// A startup prompt owns only the images passed with it. Remap literal
			// markers that already name registry data so restoring this draft cannot
			// accidentally attach an old or another prompt's image.
			const literalRemaps = new Map<number, number>();
			for (const markerId of imageMarkerIds(text)) {
				if (this.pastedImages.has(markerId) && !literalRemaps.has(markerId)) {
					literalRemaps.set(markerId, allocateMarker());
				}
			}
			text = remapImageMarkers(text, literalRemaps);

			const images: Array<readonly [number, ImageContent]> = [];
			for (const image of prompt.images ?? []) {
				const markerId = allocateMarker();
				images.push([markerId, image]);
				text += `${text.length > 0 && !/\s$/.test(text) ? " " : ""}${formatImageMarker(markerId)}`;
			}
			retained.push({
				text,
				...(images.length > 0 ? { images } : {}),
			});
			for (const [markerId, image] of images) this.pastedImages.set(markerId, image);
		}

		// Startup drafts form the head of the durable queue. Preserve any older
		// client draft after them, and let submissions released by the barrier append.
		const existing = [this.promptStashState.stash, ...(this.promptStashState.queuedStashes ?? [])].filter(
			(stash): stash is PromptStash => stash !== undefined,
		);
		const ordered = [...retained, ...existing];
		this.promptStashState.stash = ordered.shift();
		this.promptStashState.queuedStashes = ordered.length > 0 ? ordered : undefined;
		this.schedulePromptDraftSave();
	}

	private getPromptStashImages(text: string): readonly (readonly [number, ImageContent])[] {
		const images: Array<readonly [number, ImageContent]> = [];
		for (const markerId of imageMarkerIds(text)) {
			const image = this.pastedImages.get(markerId);
			if (image) {
				images.push([markerId, image]);
			}
		}
		return images;
	}

	private async handleClipboardImagePaste(): Promise<void> {
		try {
			const image = await readClipboardImage();
			if (!image) {
				return;
			}

			// Resize down to the inline image size limit, mirroring the CLI @file
			// path, so large screenshots don't exceed provider limits. Fall back to
			// the raw bytes if resizing is unavailable.
			const raw: ImageContent = {
				type: "image",
				data: Buffer.from(image.bytes).toString("base64"),
				mimeType: image.mimeType,
			};
			const resized = await resizeImage(raw);
			const attachment: ImageContent = resized
				? { type: "image", data: resized.data, mimeType: resized.mimeType }
				: raw;

			// Register the image and insert a visible marker. The image is attached to
			// the prompt as multimodal content rather than written to disk, so a vision
			// model receives it directly.
			const markerId = this.nextImageMarkerId++;
			this.rememberPastedImage(markerId, attachment);
			this.editor.insertTextAtCursor?.(formatImageMarker(markerId));
			this.ui.requestRender();

			const model = this.getCurrentModel();
			if (model && !model.input.includes("image")) {
				this.showStatus("Current model does not support images; the attachment will be omitted.");
			}
		} catch {
			// Silently ignore clipboard errors (may not have permission, etc.)
		}
	}

	/**
	 * Record a pasted image, evicting the oldest entries once the retained bytes
	 * exceed {@link MAX_PASTED_IMAGE_BYTES} so a long session stays bounded. The
	 * just-added image and any whose marker is still referenced (editor or queues)
	 * are never evicted, so a live marker never loses its image.
	 */
	private rememberPastedImage(id: number, image: ImageContent): void {
		this.pastedImages.set(id, image);
		const keep = this.liveImageMarkerIds();
		keep.add(id);
		evictImagesToBudget(this.pastedImages, (img) => img.data.length, MAX_PASTED_IMAGE_BYTES, keep);
	}

	/**
	 * Marker ids still reachable — current editor text, prompt history (recallable
	 * with the up arrow), the compaction queue, and the connection queue. These are
	 * never evicted so a recall or resend never finds a marker with no image.
	 */
	private liveImageMarkerIds(): Set<number> {
		const ids = new Set<number>();
		const add = (text: string) => {
			for (const markerId of imageMarkerIds(text)) {
				ids.add(markerId);
			}
		};
		add(this.editor.getText());
		for (const stash of [this.promptStash, ...(this.promptStashState?.queuedStashes ?? [])]) {
			if (stash) add(stash.text);
		}
		for (const entry of this.editor.getHistory?.() ?? []) {
			add(entry);
		}
		const queue = this.getConnectionQueue();
		for (const msg of [...queue.steering, ...queue.followUp]) {
			add(msg);
		}
		return ids;
	}

	/**
	 * The images whose `[image #N]` markers are present in `text`, or undefined if
	 * none. Read-only: the registry is never cleared here, so deleting a marker
	 * simply drops its image while restoring the marker (undo, history, retry,
	 * dequeue) brings it back. Marker presence in the sent text is the single
	 * source of truth.
	 *
	 * Resolved against the current model: if it has no image input, attachments
	 * are dropped here (matching the paste-time hint) rather than sent and
	 * downgraded downstream.
	 */
	private collectImagesFor(text: string): ImageContent[] | undefined {
		const model = this.getCurrentModel();
		if (model && !model.input.includes("image")) {
			return undefined;
		}
		const images = collectMarkedImages(this.pastedImages, text);
		return images.length > 0 ? images : undefined;
	}

	private hasPastedImagesFor(text: string): boolean {
		return imageMarkerIds(text).some((id) => this.pastedImages.has(id));
	}

	private async handleSideQuestion(question: string): Promise<void> {
		if (!question) {
			this.showWarning("Usage: /btw <question>");
			return;
		}
		if (this.activeSideQuestionId) {
			this.showWarning("Wait for the current side question to finish or cancel it first.");
			return;
		}

		// Turns already answered in the open pane seed the follow-up's context.
		const previousTurns = this.sideQuestionTurns
			.filter((turn) => turn.answer)
			.map((turn) => ({ question: turn.question, answer: turn.answer }));
		const event: AgentConnectionSideQuestionEvent = {
			id: randomUUID(),
			question,
			answer: "",
			status: "running",
		};
		this.activeSideQuestionId = event.id;
		this.sideQuestionEvent = event;
		this.sideQuestionTurns.push(event);
		if (this.sideQuestionComponent) {
			this.sideQuestionComponent.addTurn(event);
		} else {
			this.sideQuestionComponent = new SideQuestionComponent(event, this.settingsManager.getEditorPaddingX());
			this.sideQuestionContainer.addChild(new Spacer(1));
			this.sideQuestionContainer.addChild(this.sideQuestionComponent);
		}
		this.ui.requestRender();

		try {
			await this.agentConnection.startSideQuestion(
				event.id,
				question,
				previousTurns.length > 0 ? previousTurns : undefined,
			);
		} catch (error) {
			this.handleSideQuestionEvent({
				...event,
				status: "error",
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private handleSideQuestionEvent(event: AgentConnectionSideQuestionEvent): void {
		// T20: a /chat turn's events go to the chat mode that asked, not to the /btw pane.
		const chatListener = this.readOnlyChatListeners.get(event.id);
		if (chatListener) {
			if (event.status !== "running") this.readOnlyChatListeners.delete(event.id);
			chatListener(event);
			return;
		}
		if (event.id === this.activeSideQuestionId && event.status !== "running") {
			this.activeSideQuestionId = undefined;
		}
		if (event.id !== this.sideQuestionEvent?.id || !this.sideQuestionComponent) {
			return;
		}
		this.sideQuestionEvent = event;
		const turnIndex = this.sideQuestionTurns.findIndex((turn) => turn.id === event.id);
		if (turnIndex !== -1) {
			this.sideQuestionTurns[turnIndex] = event;
		}
		this.sideQuestionComponent.update(event);
		this.ui.requestRender();
	}

	private finishSideQuestionBash(
		event: Extract<AgentConnectionSessionEvent, { type: "bash_end" }>,
		rawOutput: string,
	): void {
		// Release the pane's running state before any early return so the cancel
		// hint cannot stay stuck if the pending state was already cleared.
		this.sideQuestionComponent?.finishBash();
		const bash = this.sideQuestionBash;
		if (!bash) {
			return;
		}
		this.sideQuestionBash = undefined;
		// The pane already rendered the run; this only seeds follow-up turns.
		if (!bash.seedTranscript || event.cancelled || event.errorMessage) {
			return;
		}
		const truncation = truncateTail(rawOutput);
		const output = truncation.content.replace(/\n+$/, "");
		this.sideQuestionTurns.push({
			id: `side-bash-${randomUUID()}`,
			question: bash.input,
			answer: bashOutputToText({
				output,
				exitCode: event.exitCode,
				cancelled: false,
				truncated: event.truncated || truncation.truncated,
				fullOutputPath: event.fullOutputPath,
			}),
			status: "complete",
		});
	}

	private clearSideQuestion(options: { abort?: boolean } = {}): void {
		const event = this.sideQuestionEvent;
		if (options.abort && event?.status === "running") {
			this.abortSideQuestion(event.id);
		}
		if (this.sideQuestionBash) {
			// A side-conversation bash run dies with its pane. Its bash_* events may
			// still be in flight (even bash_start), so swallow them until bash_end.
			const ownsRunningBash = this.sideQuestionBashComponent !== undefined;
			this.sideQuestionBashDiscarded = this.sideQuestionBash.runId;
			this.sideQuestionBash = undefined;
			this.sideQuestionBashComponent = undefined;
			// abort_bash is session-scoped. Before our matching bash_start arrives,
			// another client may own the slot, so only abort a run we have observed.
			if (ownsRunningBash) {
				void this.agentConnection.abortBash().catch(() => undefined);
			}
		}
		this.sideQuestionEvent = undefined;
		this.sideQuestionTurns = [];
		this.sideQuestionComponent = undefined;
		this.sideQuestionContainer.clear();
		if (this.isInitialized) {
			this.ui.requestRender();
		}
	}

	private resetSideQuestion(): void {
		this.clearSideQuestion({ abort: true });
		this.activeSideQuestionId = undefined;
	}

	private abortSideQuestion(id: string, reportError = false): void {
		void this.agentConnection
			.abortSideQuestion(id)
			.then((aborted) => {
				if (!aborted && this.activeSideQuestionId === id) {
					this.activeSideQuestionId = undefined;
				}
			})
			.catch((error) => {
				if (reportError) {
					this.showError(error instanceof Error ? error.message : String(error));
				}
			});
	}

	private async renderTreeNavigation(result: { editorText?: string }): Promise<void> {
		this.clearSideQuestion({ abort: true });
		this.chatContainer.clear();
		await this.renderInitialMessages();
		if (result.editorText && !this.editor.getText().trim()) {
			this.editor.setText(result.editorText);
		}
		this.showStatus("Navigated to selected point");
	}

	private setupEditorSubmitHandler(): void {
		this.defaultEditor.onSubmit = async (text: string) => {
			const streamingBehavior = this.submittedInputBehavior;
			this.submittedInputBehavior = "steer";
			if (this.queueSelection?.isBrowsing && !this.pendingQueueEdit) {
				const targetLane = streamingBehavior === "followUp" ? "followUp" : "steering";
				try {
					if (await this.applyQueueSelection(text, targetLane)) return;
				} catch (error) {
					this.showError(error instanceof Error ? error.message : String(error));
					return;
				}
			}
			text = text.trim();
			if (!text) return;
			const submissionGeneration = ++this.inputSubmissionGeneration;
			this.inputSubmissionsPending++;
			this.clearShortcutGuide();
			// A barrier wait can resume after /new repointed the live session fields.
			const submissionStashState = this.promptStashState;
			const submissionSessionId = this.promptStashSessionId;
			const promptStashToRestore = this.promptStash;
			const liveEditorText = this.editor.getText();
			const submittedDraft =
				this.pendingSubmittedPromptStash ??
				(liveEditorText.trim() ? this.snapshotPromptStash(liveEditorText) : this.latestEditorPromptStash);
			this.pendingSubmittedPromptStash = undefined;
			let restorePromptStashAfterSubmit = true;
			let submissionOutcome: StartupPromptBarrierOutcome = "admitted";

			try {
				const slashCommand = parseSlashCommand(text);
				// An older name carries the verb it moved under: /fast arrives here as
				// "model priority", so one branch per command reads both spellings.
				const resolvedCommand = slashCommand ? resolveSlashCommand(slashCommand) : undefined;
				const commandName = resolvedCommand?.name;
				const commandArgs = resolvedCommand?.args ?? "";
				const commandVerb = splitLeadingWord(commandArgs);
				const canonicalCommandText = commandName ? `/${commandName}${commandArgs ? ` ${commandArgs}` : ""}` : text;

				// Slash commands are disabled while a side conversation is open: they
				// act on the main session, which is confusing mid-side-chat. The notice
				// renders as a pane response and never reaches the model. A reply that
				// merely starts with "/" (e.g. an absolute path) is not a command and
				// falls through to the side-conversation capture below.
				if (
					this.sideQuestionComponent &&
					slashCommand !== undefined &&
					(isBuiltinSlashCommandName(slashCommand.name) ||
						this.connectionCommands.some((command) => command.name === slashCommand.name))
				) {
					this.editor.addToHistory?.(text);
					this.sideQuestionComponent.addTurn({
						id: `side-notice-${randomUUID()}`,
						question: text,
						answer:
							"Slash commands are not available in side conversations. Press esc to return to the main thread.",
						status: "complete",
					});
					this.ui.requestRender();
					return;
				}
				if (commandName) {
					void captureAgentCommandUsed({
						agentDir: getAgentDir(),
						settingsManager: this.settingsManager,
						commandName,
					}).catch(() => {});
				}

				if (commandName === "btw") {
					this.editor.setText("");
					// D-71: a side question is a new request to the model too, and waits for the sign-in the same way.
					if (
						commandArgs.trim() &&
						this.spendGate?.submitPrompt(text, undefined, () => this.handleSideQuestion(commandArgs))
					) {
						this.editor.addToHistory?.(text);
						return;
					}
					await this.handleSideQuestion(commandArgs);
					return;
				}
				// Decision 20: /settings is the one place (the repo's settings block, which the overlays part opens on Enter);
				// "/settings all" is every other setting, the list /settings showed before. Reached here, the block could not
				// open (no chat surface), so the list stands in.
				if (commandName === "settings" && (!commandArgs || commandArgs.trim().toLowerCase() === "all")) {
					this.editor.setText("");
					if (!commandArgs && this.chatSurfaceHost) {
						const host = this.chatSurfaceHost;
						openTaskOverlay(host, chatOverlayPorts(host), { command: "config" }, this.chatSurface);
						return;
					}
					await this.showSettingsSelector();
					return;
				}
				// Decision 20: Relay's own checks in the chat, the same report as `relay doctor`.
				if (commandName === "doctor") {
					this.echoLocalCommand(text);
					this.editor.setText("");
					await this.handleDoctorCommand(commandArgs);
					return;
				}
				// /chat is run by the chat's own part; reached here, there is no chat surface to run it on.
				if (commandName === "chat") {
					this.editor.setText("");
					this.showWarning(
						"/chat needs the chat view, which is not open here. Ask your question as a message instead.",
					);
					return;
				}
				// "/model", and the three verbs the older names now run: /effort and
				// /thinking arrive as "thinking", /fast as "priority", /scoped-models
				// as "shortlist". Anything else is still a model to search for.
				if (commandName === "model") {
					this.editor.setText("");
					// Decision 20: /model is the chat's model and each agent's, with the plan each runs on.
					if (await this.handleModelPlaceCommand(commandVerb.word, commandVerb.rest)) return;
					if (commandVerb.word === "thinking") {
						this.handleEffortCommand(commandVerb.rest ?? "");
						return;
					}
					if (commandVerb.word === "priority" || commandVerb.word === "shortlist") {
						if (commandVerb.rest !== undefined) {
							this.showError(`Usage: /model ${commandVerb.word}`);
							return;
						}
						if (commandVerb.word === "priority") {
							this.handleFastCommand();
						} else {
							await this.showModelsSelector();
						}
						return;
					}
					await this.handleModelCommand(commandArgs || undefined);
					return;
				}
				// "/resume", which /chats ran before it: its verbs, and a direct jump —
				// an argument that is not a verb is a chat id or path to open. Each
				// verb hands its own older name the text it already parses.
				if (commandName === "resume") {
					// Decision 20: a bare /resume picks one of this repository's past chats, inline; "all" is the agents view.
					if (commandVerb.word === "" && commandVerb.rest === undefined) {
						this.editor.setText("");
						await this.showResumePicker();
						return;
					}
					if (commandVerb.word === "all" && commandVerb.rest === undefined) {
						this.editor.setText("");
						await this.requestAgentsView();
						return;
					}
					if (commandVerb.word === "" || commandVerb.word === "open") {
						this.editor.setText("");
						await this.handleResumeCommand(commandVerb.word === "open" ? (commandVerb.rest ?? "") : "");
						return;
					}
					if (commandVerb.word === "name") {
						await this.handleNameCommand(`/name${commandVerb.rest ? ` ${commandVerb.rest}` : ""}`);
						this.editor.setText("");
						return;
					}
					if (commandVerb.word === "export") {
						await this.handleExportCommand(`/export${commandVerb.rest ? ` ${commandVerb.rest}` : ""}`);
						this.editor.setText("");
						return;
					}
					if (commandVerb.word === "import") {
						await this.handleImportCommand(`/import${commandVerb.rest ? ` ${commandVerb.rest}` : ""}`);
						this.editor.setText("");
						return;
					}
					if (commandVerb.word === "share" && commandVerb.rest === undefined) {
						await this.handleShareCommand();
						this.editor.setText("");
						return;
					}
					this.editor.setText("");
					await this.handleResumeCommand(commandArgs);
					return;
				}
				if (commandName === "copy" && !commandArgs) {
					await this.handleCopyCommand();
					this.editor.setText("");
					return;
				}
				if (commandName === "name") {
					await this.handleNameCommand(canonicalCommandText);
					this.editor.setText("");
					return;
				}
				if (commandName === "rlm-max-depth") {
					this.editor.setText("");
					await this.handleRlmMaxDepthCommand(commandArgs);
					return;
				}
				// "/usage" reads the chat; "/usage session", which /session runs, reads
				// where it is stored.
				if (commandName === "usage" && commandVerb.rest === undefined) {
					if (commandVerb.word === "" || commandVerb.word === "session") {
						this.echoLocalCommand(text);
						if (commandVerb.word === "session") {
							await this.handleSessionCommand();
						} else {
							await this.handleContextCommand();
						}
						this.editor.setText("");
						return;
					}
				}
				if (commandName === "system-prompt" && !commandArgs) {
					this.echoLocalCommand(text);
					await this.handleSystemPromptCommand();
					this.editor.setText("");
					return;
				}
				if (commandName === "traces") {
					await this.handleTracesCommand(canonicalCommandText);
					this.editor.setText("");
					return;
				}
				if (commandName === "logs" && !commandArgs) {
					this.echoLocalCommand(text);
					this.handleLogsCommand();
					this.editor.setText("");
					return;
				}
				// "/repeat", which /heartbeat runs; "/repeat list", which /heartbeats
				// runs, opens the manager. The parser below still reads /heartbeat text.
				if (commandName === "repeat") {
					if (commandVerb.word === "list" && commandVerb.rest === undefined) {
						this.editor.setText("");
						await this.showHeartbeatManager();
						return;
					}
					await this.handleHeartbeatCommand(`/heartbeat${commandArgs ? ` ${commandArgs}` : ""}`);
					this.editor.setText("");
					return;
				}
				if (commandName === "changelog" && !commandArgs) {
					this.echoLocalCommand(text);
					this.handleChangelogCommand();
					this.editor.setText("");
					return;
				}
				if (commandName === "keys" && !commandArgs) {
					this.echoLocalCommand(text);
					this.handleHotkeysCommand();
					this.editor.setText("");
					return;
				}
				// V1: the task verbs, /status, /why, /log, …: the same code as `relay status`, `relay why`, …
				if (commandName && TASK_SLASH_COMMAND_NAMES.includes(commandName)) {
					this.echoLocalCommand(text);
					this.editor.setText("");
					// Decision 20: a bare verb that needs a task names the tasks it fits, never a shell usage error.
					if (!commandArgs && VERBS_NEEDING_A_TASK.includes(commandName)) {
						const board = this.taskBoard ?? (await this.refreshTaskBoard().catch(() => undefined));
						this.showStatus(bareVerbLine(commandName, board?.views ?? []));
						return;
					}
					await this.handleTaskVerbCommand(commandName as TaskVerb, commandArgs);
					// Decision 20: /status is the tasks, then this machine: the background service and the sign-ins.
					if (commandName === "status" && !commandArgs) await this.printMachineStatus();
					return;
				}
				// D-96: "/me", what Relay knows about the person. It is a command only while the client model is on.
				if (commandName === "me" && clientModelEnabled()) {
					this.echoLocalCommand(text);
					this.editor.setText("");
					await this.handleMeCommand(commandArgs);
					return;
				}
				// "/rewind", which /fork runs, plus the clone and tree verbs.
				if (commandName === "rewind" && commandVerb.rest === undefined) {
					if (commandVerb.word === "") {
						this.editor.setText("");
						await this.showUserMessageSelector();
						return;
					}
					if (commandVerb.word === "clone") {
						this.editor.setText("");
						await this.handleCloneCommand();
						return;
					}
					// M04: "/undo turn" retracts the last message and its reply, with /rewind's own fork.
					if (commandVerb.word === "last") {
						this.editor.setText("");
						await this.rewindLastMessage();
						return;
					}
					if (commandVerb.word === "tree") {
						this.editor.setText("");
						restorePromptStashAfterSubmit = false;
						await this.showTreeSelector();
						return;
					}
				}
				// "/login" opens the provider menu. The verbs are the ones /connect
				// carried, and /connect resolves here, so every older spelling still
				// runs: "/connect signout" and "/connect tools …" arrive as login's verbs
				// and run /logout and /mcp.
				if (commandName === "login") {
					// Decision 20: one /login for the Relay account, claude, codex and the chat's AI.
					if (
						commandVerb.rest === undefined &&
						(commandVerb.word === "" || ["relay", "claude", "codex", "api"].includes(commandVerb.word))
					) {
						this.editor.setText("");
						await this.handleLoginCommand((commandVerb.word || undefined) as LoginTarget | undefined);
						return;
					}
					if (commandVerb.rest === undefined && commandVerb.word === "providers") {
						this.editor.setText("");
						await this.showConfigurationMenu("providers");
						return;
					}
					// "/login --device": the same list, as if no browser were here (PROV-06).
					if (commandVerb.word === "--device" && commandVerb.rest === undefined) {
						this.editor.setText("");
						await this.showConfigurationMenu("providers", undefined, { device: true });
						return;
					}
					if (commandVerb.word === "signout" && commandVerb.rest === undefined) {
						this.editor.setText("");
						await this.showLogoutSelector();
						return;
					}
					if (commandVerb.word === "tools") {
						this.editor.setText("");
						await this.handleMcpCommand(commandVerb.rest ?? "");
						return;
					}
				}
				// "/account": sign in to Relay, see who is signed in, and switch session
				// cost reporting on or off.
				if (commandName === "account") {
					this.editor.setText("");
					await this.handleAccountCommand(canonicalCommandText, commandArgs);
					return;
				}
				if (commandName === "logout" && !commandArgs) {
					this.editor.setText("");
					await this.handleLogoutCommand();
					return;
				}
				// "/mcp", which "/connect tools" also reaches through the login verbs.
				if (commandName === "mcp") {
					this.editor.setText("");
					await this.handleMcpCommand(commandArgs);
					return;
				}
				if (slashCommand?.name === "clear") {
					if (commandArgs) {
						this.editor.setText(text);
						this.showError("Usage: /clear");
					} else {
						this.editor.setText("");
						await this.handleClearCommand();
					}
					return;
				}
				if (slashCommand?.name === "new") {
					let options: ReturnType<typeof parseNewSessionCommand>;
					try {
						options = parseNewSessionCommand(text.slice(4));
					} catch (error) {
						this.editor.setText(text);
						this.showError(error instanceof Error ? error.message : String(error));
						return;
					}
					this.editor.setText("");
					await this.handleClearCommand(options);
					return;
				}
				if (commandName === "reload" && !commandArgs) {
					this.editor.setText("");
					await this.handleReloadCommand();
					return;
				}
				if (commandName === "update") {
					this.editor.setText("");
					const updateArgs = parseCommandArgs(commandArgs);
					if (
						!updateArgsIncludeSelf(updateArgs) &&
						(this.isAgentCompacting() || this.isAgentStreaming() || this.isBashRunning())
					) {
						this.showWarning("Wait for the current work to finish before updating.");
						return;
					}
					await this.handleUpdateCommand(commandArgs);
					return;
				}
				if (commandName === "screen" || commandName === "motion") {
					this.editor.setText("");
					if (!this.chatScreen) return;
					const result =
						commandName === "screen"
							? this.chatScreen.screenCommand(commandArgs)
							: this.chatScreen.motionCommand(commandArgs);
					this.fullscreenEnabled = this.chatScreen.mode === "fullscreen";
					if (result.error) this.showError(result.text);
					else this.showStatus(result.text);
					this.ui.requestRender();
					return;
				}
				if (commandName === "fullscreen") {
					this.editor.setText("");
					const arg = commandArgs?.trim().toLowerCase();
					if (arg && arg !== "on" && arg !== "off") {
						this.showError("Usage: /fullscreen [on|off]");
						return;
					}
					const enable = arg === "on" ? true : arg === "off" ? false : !this.fullscreenEnabled;
					this.setFullscreenMode(enable);
					return;
				}
				if (commandName === "debug" && !commandArgs) {
					await this.handleDebugCommand();
					this.editor.setText("");
					return;
				}
				// "/help" is the page; "/help all" is the manual.
				if (
					commandName === "help" &&
					(!commandArgs || (commandVerb.word === "all" && commandVerb.rest === undefined))
				) {
					this.echoLocalCommand(text);
					this.handleHelpCommand(commandVerb.word === "all");
					this.editor.setText("");
					return;
				}
				if (commandName === "quit" && !commandArgs) {
					this.editor.setText("");
					await this.shutdown();
					return;
				}

				// Handle bash command (! for normal, !! for excluded from context)
				if (text.startsWith("!")) {
					const isExcluded = text.startsWith("!!");
					const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
					if (!command) {
						// Bare ! / !! is bash mode with nothing to run; don't send it as a prompt
						return;
					}
					if (this.isBashRunning()) {
						this.showWarning(
							`A bash command is already running. Press ${keyText("app.clear")} to cancel it first.`,
						);
						return;
					}
					// A streaming side turn blocks bash just like it blocks follow-up
					// replies: overlapping pane turns would seed out of order.
					if (this.sideQuestionComponent && this.activeSideQuestionId) {
						this.editor.setText(text);
						this.showWarning("Wait for the current side question to finish or cancel it first.");
						return;
					}
					// Inside a side conversation the command runs inside the pane (its
					// bash_start event mounts the usual BashExecutionComponent there),
					// stays out of the main-session context, and (for !, not !!) seeds
					// follow-up side questions.
					const sideBash = this.sideQuestionComponent
						? { runId: randomUUID(), input: text, seedTranscript: !isExcluded }
						: undefined;
					if (sideBash) {
						this.sideQuestionBash = sideBash;
					} else {
						this.clearSideQuestion({ abort: true });
					}
					this.editor.addToHistory?.(text);
					this.editor.setText("");
					// Optimistic: bash_start only fires after extension dispatch, and the
					// clear key must already route to abortBash in that window.
					this.patchConnectionState({ isBashRunning: true });
					try {
						await this.agentConnection.executeBash(command, {
							excludeFromContext: isExcluded || sideBash !== undefined,
							...(sideBash ? { transient: true, runId: sideBash.runId } : {}),
						});
					} catch (error) {
						// Re-sync rather than assume idle: the rejection may mean another
						// client's bash run already holds the slot.
						try {
							const state = await this.agentConnection.getState();
							this.patchConnectionState({ isBashRunning: state.isBashRunning });
						} catch {
							this.patchConnectionState({ isBashRunning: false });
						}
						if (this.sideQuestionBash === sideBash) {
							this.sideQuestionBash = undefined;
						}
						if (sideBash && this.sideQuestionBashDiscarded === sideBash.runId) {
							// The pane discarded this run, but it never started, so no
							// bash_end will arrive to consume the marker.
							this.sideQuestionBashDiscarded = undefined;
						}
						this.showError(error instanceof Error ? error.message : String(error));
					}
					return;
				}

				// An open side-question pane captures replies as follow-up side
				// questions; ! bash routed above and slash commands were rejected
				// earlier with a notice. Esc returns to the main thread.
				if (this.sideQuestionComponent) {
					// A follow-up submitted mid-bash would seed the transcript ahead of
					// the output it reacts to; make it wait like a running side turn.
					// The editor cleared its buffer before onSubmit fired, so blocked
					// paths put the draft back rather than merely skip clearing it.
					if (this.sideQuestionBash) {
						this.editor.setText(text);
						this.showWarning("Wait for the running command to finish or cancel it first.");
						return;
					}
					// D-71: a follow-up side question waits for the sign-in like any new request.
					if (this.spendGate?.submitPrompt(text, undefined, () => this.handleSideQuestion(text))) {
						this.editor.addToHistory?.(text);
						return;
					}
					if (this.activeSideQuestionId) {
						this.editor.setText(text);
						await this.handleSideQuestion(text);
						return;
					}
					// Side questions are text-only end to end; a reply with pasted
					// images gets an in-pane notice instead of silently dropping them.
					if (this.hasPastedImagesFor(text)) {
						this.editor.setText(text);
						this.sideQuestionComponent.addTurn({
							id: `side-notice-${randomUUID()}`,
							question: text,
							answer: "Images are not supported in side conversations. Press esc to return to the main thread.",
							status: "complete",
						});
						this.ui.requestRender();
						return;
					}
					this.editor.addToHistory?.(text);
					await this.handleSideQuestion(text);
					return;
				}

				// D-81 (amended 24 Oct 2026): a number picks one of first run's first tasks, run as a queue task in this chat.
				// Starting it is new work, so it waits for the sign-in like a prompt. Anything else puts the offer aside.
				if (this.firstTask?.isPick(text)) {
					const pick = () => this.firstTask?.pick(text) ?? Promise.resolve();
					this.editor.addToHistory?.(text);
					this.editor.setText("");
					if (this.spendGate?.submitPrompt(text, undefined, pick)) return;
					await pick();
					return;
				}

				// D-71: past $20 of work without a sign-in, a new prompt is saved and waits for one. The commands above (signing
				// in, help, settings, quitting) still work.
				if (this.spendGate?.submitPrompt(text, this.collectImagesFor(text))) {
					this.editor.addToHistory?.(text);
					this.editor.setText("");
					return;
				}
				this.clearSideQuestion({ abort: true });
				this.flushPendingBashComponents();
				const images = this.collectImagesFor(text);
				this.editor.addToHistory?.(text);
				this.editor.setText("");
				const promptStashAfterClear = this.promptStash;
				submissionOutcome = (await this.admitPendingStartupPrompts?.()) ?? "admitted";
				// Retention is not admission. Startup drafts were inserted synchronously
				// before the barrier settled, so append this blocked submission behind them
				// and never let it prompt or overtake them.
				if (submissionOutcome === "retained") {
					this.retainSubmittedDraft(submittedDraft ?? { text }, submissionGeneration);
					return;
				}
				// The barrier also settles when the run lifecycle ends; a submit resumed
				// by teardown must neither prompt nor mutate the editor/durable stash.
				if (
					submissionOutcome === "lifecycle-cancelled" ||
					this.isShuttingDown ||
					this.agentsViewRequest ||
					this.promptStashSessionId !== submissionSessionId
				) {
					// The editor is already torn down, but its shared session stash outlives
					// this view. Preserve the submitted draft in the stash of the session it
					// was typed for, without overwriting an explicit older stash.
					this.retainSubmittedDraft(submittedDraft ?? { text }, submissionGeneration, submissionStashState);
					submissionOutcome = "lifecycle-cancelled";
					return;
				}
				// No AI yet, but signed in to Relay: its own models may only have answered late. Ask once before the message is
				// refused with "no AI" (25 Nov 2026).
				const relayHere =
					!this.hasUsableModel() && isRelayAccountLinked() ? this.relayModelsReadinessHere() : "off";
				if (relayHere === "no-answer" || relayHere === "ready") {
					this.showStatus("Getting Relay's own models…");
					this.ui.requestRender();
					if (await this.useRelayModelsIfReady().catch(() => false)) this.showStatus(RELAY_MODELS_READY_LINE);
				}
				try {
					await this.agentConnection.prompt(text, {
						streamingBehavior,
						queueIfBusy: true,
						images,
					});
					// D-96: what the person typed may say how they like to work. Read after the prompt is accepted.
					this.noteClientWords(text);
				} catch (error) {
					// Generation guards editor ownership, not draft durability: a stale
					// rejection must be retained rather than overwrite newer input or vanish.
					const rejectedDraft = submittedDraft ?? { text };
					const canRestore =
						!this.isShuttingDown &&
						!this.agentsViewRequest &&
						submissionGeneration === this.inputSubmissionGeneration &&
						this.editor.getText().length === 0;
					if (canRestore) {
						const canRestorePasteSnapshot =
							rejectedDraft.pasteSnapshot === undefined || this.editor.restorePasteSnapshot !== undefined;
						this.editor.setText(
							canRestorePasteSnapshot ? rejectedDraft.text : (rejectedDraft.expandedText ?? rejectedDraft.text),
						);
						if (rejectedDraft.pasteSnapshot && this.editor.restorePasteSnapshot) {
							this.editor.restorePasteSnapshot(rejectedDraft.pasteSnapshot);
						}
						this.latestEditorPromptStash = this.snapshotPromptStash(this.editor.getText());
						if (this.promptStash === promptStashAfterClear) this.promptStash = promptStashToRestore;
					} else {
						this.retainSubmittedDraft(rejectedDraft, submissionGeneration, submissionStashState);
					}
					this.showError(error instanceof Error ? error.message : String(error));
					return;
				}
				this.updatePendingMessagesDisplay();
				this.ui.requestRender();
			} finally {
				if (this.isShuttingDown || this.agentsViewRequest) {
					submissionOutcome = "lifecycle-cancelled";
				}
				if (
					submissionOutcome === "admitted" &&
					restorePromptStashAfterSubmit &&
					promptStashToRestore !== undefined &&
					submissionGeneration === this.inputSubmissionGeneration
				) {
					this.restorePromptStashIfEditorEmpty(promptStashToRestore);
				}
				this.inputSubmissionsPending--;
				if (this.inputSubmissionsPending === 0 && this.pendingPromptStashReleases.length > 0) {
					this.completeDeferredPromptStashRelease();
				}
			}
		};
	}

	private async subscribeToRosterBar(): Promise<void> {
		if (!this.agentConnection.subscribeAgentRoster) return;
		try {
			this.rosterBar = await this.agentConnection.subscribeAgentRoster(() => {
				this.updateSubagentSummaryLine();
				this.ui.requestRender();
			});
		} catch {
			this.rosterBar = undefined;
		}
		this.updateSubagentSummaryLine();
	}

	private subscribeToAgent(): void {
		this.unsubscribe = this.agentConnection.subscribe(async (event) => {
			try {
				if (event.type === "session_event") {
					// Connection adapters dispatch without awaiting, so serialize events.
					// Replacement advances the generation before entering this queue, which
					// prevents already-queued source events from mutating the target UI.
					const generation = this.sessionEventGeneration;
					const run = this.sessionEventQueue.then(() =>
						generation === this.sessionEventGeneration ? this.handleEvent(event.event) : undefined,
					);
					this.sessionEventQueue = run.catch(() => {});
					await run;
				} else if (event.type === "session_replaced") {
					const generation = ++this.sessionEventGeneration;
					const run = this.sessionEventQueue.then(async () => {
						if (generation !== this.sessionEventGeneration) return;
						this.resetSideQuestion();
						this.resetExtensionUI();
						this.applyConnectionStateSnapshot(event.state);
						this.resetCurrentSessionRenderState();
						await this.rebindCurrentSession();
						await this.renderInitialMessages();
						this.ui.requestRender();
					});
					this.sessionEventQueue = run.catch(() => {});
					await run;
				} else if (event.type === "session_resynced") {
					const generation = this.sessionEventGeneration;
					const run = this.sessionEventQueue.then(async () => {
						if (generation !== this.sessionEventGeneration) return false;
						await this.refreshCommandCatalogForCurrentSession?.();
						if (generation !== this.sessionEventGeneration) return false;
						await this.renderResyncedSession(event.snapshot);
						return true;
					});
					this.sessionEventQueue = run.then(() => undefined).catch(() => {});
					if (await run) this.ui.requestRender();
				} else if (event.type === "session_status") {
					this.sessionRecap = event.recap;
					this.patchConnectionState({ recap: event.recap });
					this.renderRecap();
				} else if (event.type === "side_question_event") {
					this.handleSideQuestionEvent(event.event);
				} else if (event.type === "extension_ui_request") {
					await this.handleConnectionExtensionUiRequest(event.request);
				} else if (event.type === "connection_status") {
					this.showStatus(
						event.status === "connected" ? BACKGROUND_SERVICE_RECONNECTED : BACKGROUND_SERVICE_RECONNECTING,
						event.status === "reconnecting" ? "warning" : "dim",
					);
					if (event.status === "connected") {
						await this.refreshHeartbeatCatalog();
					}
				} else if (event.type === "heartbeats_changed") {
					await this.refreshHeartbeatCatalog();
				} else if (event.type === "closed") {
					this.showError(event.error ?? chatConnectionClosedMessage());
				}
			} catch (error) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
		});
	}

	private async handleConnectionExtensionUiRequest(request: AgentConnectionExtensionUiRequest): Promise<void> {
		let response: AgentConnectionExtensionUiResponse | undefined;
		const expectsResponse = this.expectsConnectionExtensionUiResponse(request);

		try {
			if (expectsResponse) {
				let cancelLocal: (response: AgentConnectionExtensionUiResponse) => void = () => {};
				const cancelled = new Promise<AgentConnectionExtensionUiResponse>((resolve) => {
					cancelLocal = resolve;
				});
				this.activeConnectionExtensionUiRequests.set(request.id, {
					cancelLocal: () => cancelLocal({ cancelled: true }),
				});
				response = await Promise.race([this.resolveConnectionExtensionUiRequest(request), cancelled]);
			} else {
				response = await this.resolveConnectionExtensionUiRequest(request);
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			response = { cancelled: true };
		}

		if (response === undefined) {
			this.activeConnectionExtensionUiRequests.delete(request.id);
			return;
		}

		if (!this.activeConnectionExtensionUiRequests.delete(request.id)) {
			return;
		}

		try {
			await this.agentConnection.respondToExtensionUiRequest(request.id, response);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private expectsConnectionExtensionUiResponse(request: AgentConnectionExtensionUiRequest): boolean {
		return (
			request.method === "select" ||
			request.method === "confirm" ||
			request.method === "input" ||
			request.method === "editor"
		);
	}

	private cancelActiveConnectionExtensionUiRequests(): void {
		const requestIds = [...this.activeConnectionExtensionUiRequests.keys()];
		for (const requestId of requestIds) {
			const activeRequest = this.activeConnectionExtensionUiRequests.get(requestId);
			if (!activeRequest) {
				continue;
			}
			this.activeConnectionExtensionUiRequests.delete(requestId);
			activeRequest.cancelLocal();
			void this.agentConnection.respondToExtensionUiRequest(requestId, { cancelled: true }).catch((error) => {
				this.showError(error instanceof Error ? error.message : String(error));
			});
		}
	}

	private async resolveConnectionExtensionUiRequest(
		request: AgentConnectionExtensionUiRequest,
	): Promise<AgentConnectionExtensionUiResponse | undefined> {
		const { payload } = request;
		switch (request.method) {
			case "select": {
				const title = getPayloadString(payload, "title");
				const options = getPayloadStringArray(payload, "options");
				if (!title || !options) {
					return { cancelled: true };
				}
				const value = await this.showExtensionSelector(title, options, {
					timeout: getPayloadNumber(payload, "timeout"),
				});
				return value === undefined ? { cancelled: true } : { value };
			}
			case "confirm": {
				const title = getPayloadString(payload, "title");
				const message = getPayloadString(payload, "message");
				if (!title || message === undefined) {
					return { cancelled: true };
				}
				const confirmed = await this.showExtensionConfirm(title, message, {
					timeout: getPayloadNumber(payload, "timeout"),
				});
				return { confirmed };
			}
			case "input": {
				const title = getPayloadString(payload, "title");
				if (!title) {
					return { cancelled: true };
				}
				const value = await this.showExtensionInput(title, getPayloadString(payload, "placeholder"), {
					timeout: getPayloadNumber(payload, "timeout"),
				});
				return value === undefined ? { cancelled: true } : { value };
			}
			case "editor": {
				const title = getPayloadString(payload, "title");
				if (!title) {
					return { cancelled: true };
				}
				const value = await this.showExtensionEditor(title, getPayloadString(payload, "prefill"));
				return value === undefined ? { cancelled: true } : { value };
			}
			case "notify": {
				const message = getPayloadString(payload, "message");
				if (message) {
					this.showExtensionNotify(message, getPayloadNotifyType(payload, "notifyType"));
				}
				return undefined;
			}
			case "setStatus": {
				const key = getPayloadString(payload, "statusKey");
				if (key) {
					this.setExtensionStatus(key, getPayloadString(payload, "statusText"));
				}
				return undefined;
			}
			case "setWorkingMessage": {
				this.workingMessage = getPayloadString(payload, "message");
				if (this.loadingAnimation) {
					this.updateWorkingLoaderMessage();
				}
				return undefined;
			}
			case "setWorkingVisible": {
				const visible = getPayloadBoolean(payload, "visible");
				if (visible !== undefined) {
					this.setWorkingVisible(visible);
				}
				return undefined;
			}
			case "setWorkingIndicator": {
				this.setWorkingIndicator(getPayloadWorkingIndicatorOptions(payload, "options"));
				return undefined;
			}
			case "setHiddenThinkingLabel": {
				this.setHiddenThinkingLabel(getPayloadString(payload, "label"));
				return undefined;
			}
			case "setWidget": {
				const key = getPayloadString(payload, "widgetKey");
				if (key) {
					const placement = getPayloadWidgetPlacement(payload, "widgetPlacement");
					this.setExtensionWidget(
						key,
						getPayloadStringArray(payload, "widgetLines"),
						placement ? { placement } : undefined,
					);
				}
				return undefined;
			}
			case "setTitle": {
				const title = getPayloadString(payload, "title");
				if (title) {
					this.ui.terminal.setTitle(title);
				}
				return undefined;
			}
			case "setEditorText": {
				const text = getPayloadString(payload, "text");
				if (text !== undefined) {
					this.editor.setText(text);
				}
				return undefined;
			}
			default:
				this.showStatus(`Unsupported extension UI request: ${request.method}`);
				return undefined;
		}
	}

	private async handleEvent(event: AgentConnectionSessionEvent): Promise<void> {
		if (!this.isInitialized) {
			await this.init();
		}

		this.footer.invalidate();
		this.loadingAnimation?.markActivity();
		this.updateConnectionStateFromEvent(event);
		// C02: the chat's parts are told what its own agent does (the answer line under a reply). Optional: a mode
		// built without its chat surface (the event tests build one from the prototype) has no parts to tell.
		this.chatSurface?.publishAgentEvent(event as ChatAgentEvent);
		// A new user message resets the activity tracker to 0, so the in-flight baseline must
		// reset with it. (agent_start on auto-retry does not reset the tracker.)
		if (event.type === "message_start") {
			this.prepareFeatureHintRun(event.message);
		}
		if (event.type === "message_start" && (event.message.role === "user" || isAgentSessionMessage(event.message))) {
			this.contextUsageTokenBaseline = 0;
			this.clearShortcutGuide();
			this.agentRunFileChanges.clear();
			this.renderRecap();
		}
		this.activityTracker.handleEvent(event);
		this.updateWorkingLoaderMessage();

		switch (event.type) {
			case "agent_start":
				this.featureHintRunPending = this.getRetryAttempt() === 0;
				this.resetPendingToolState();
				this.updateTerminalTitle(true);
				this.renderRecap();
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(true);
				}
				if (this.retryCountdown) {
					this.retryCountdown.dispose();
					this.retryCountdown = undefined;
				}
				if (this.retryLoader) {
					this.retryLoader.stop();
					this.retryLoader = undefined;
				}
				this.stopWorkingLoader();
				if (this.workingVisible) {
					this.startWorkingLoader();
				}
				this.ui.requestRender();
				break;

			case "session_action_update": {
				this.updatePendingMessagesDisplay();
				this.ui.requestRender();
				break;
			}

			case "session_info_changed":
				this.updateTerminalTitle();
				this.footer.invalidate();
				this.ui.requestRender();
				break;

			case "thinking_level_changed":
				this.footer.invalidate();
				this.subagentSummaryLine.invalidate();
				this.updateEditorBorderColor();
				break;

			case "service_tier_changed":
				this.footer.invalidate();
				this.subagentSummaryLine.invalidate();
				break;

			case "bash_start": {
				if (this.sideQuestionBashDiscarded !== undefined) {
					if (event.runId === this.sideQuestionBashDiscarded) {
						// The discarded side run now owns the bash slot. Abort only
						// after matching its identity so a foreign run is never killed.
						void this.agentConnection.abortBash().catch(() => undefined);
						break;
					}
					// A different run claimed the slot, so the discarded run lost the
					// race and can never start (its execute_bash will reject); render
					// this run normally instead of swallowing it.
					this.sideQuestionBashDiscarded = undefined;
				}
				const ownSideBash = this.sideQuestionBash !== undefined && event.runId === this.sideQuestionBash.runId;
				if (event.transient && !ownSideBash) {
					// Another client's side-conversation run: it renders only in that
					// client's pane, never in this window's chat.
					break;
				}
				const component = new BashExecutionComponent(event.command, this.ui, event.excludeFromContext, {
					suppressLeadingSpace: this.chatContainer.children.at(-1) instanceof AgentMessageComponent,
				});
				if (ownSideBash && this.sideQuestionComponent) {
					// Same component as the main thread, mounted inside the pane.
					this.sideQuestionComponent.addBash(component);
					this.sideQuestionBashComponent = component;
				} else if (this.isAgentStreaming()) {
					this.pendingMessagesContainer.addChild(component);
					this.pendingBashComponents.push(component);
				} else {
					this.chatContainer.addChild(component);
				}
				this.activeBashComponent = component;
				this.ui.requestRender();
				break;
			}

			case "bash_output":
				if (this.sideQuestionBashDiscarded !== undefined) {
					break;
				}
				if (this.activeBashComponent) {
					this.activeBashComponent.appendOutput(event.chunk);
					this.ui.requestRender();
				}
				break;

			case "bash_end": {
				if (this.sideQuestionBashDiscarded !== undefined) {
					// Only the discarded run's own end consumes the marker; bash_start
					// already cleared it for any other run that claimed the slot.
					this.sideQuestionBashDiscarded = undefined;
					this.activeBashComponent = undefined;
					this.ui.requestRender();
					break;
				}
				const component = this.activeBashComponent;
				if (component) {
					if (event.errorMessage) {
						component.setFailed(event.errorMessage);
					} else {
						component.setComplete(
							event.exitCode,
							event.cancelled,
							event.truncated ? ({ truncated: true } as TruncationResult) : undefined,
							event.fullOutputPath,
						);
					}
					this.activeBashComponent = undefined;
				} else if (event.errorMessage && !event.transient) {
					// Transient failures surface in the owning client's pane, not here.
					this.showError(`Bash command failed: ${event.errorMessage}`);
				}
				// Seed the side transcript only when our own pane-mounted run ended.
				if (component !== undefined && component === this.sideQuestionBashComponent) {
					this.sideQuestionBashComponent = undefined;
					this.finishSideQuestionBash(event, component.getOutput());
				}
				this.ui.requestRender();
				break;
			}

			case "message_start":
				// The run's first starter anchors the elapsed display; mid-turn steering must not restart it.
				if (this.turnStartedAt === undefined && startsAgentRun(event.message)) {
					this.turnStartedAt = event.message.timestamp;
					if (this.workingStartedAt !== undefined) {
						this.workingStartedAt = event.message.timestamp;
						this.updateWorkingLoaderMessage();
					}
				}
				if (event.message.role === "custom") {
					if (isSessionSlashCommandMessage(event.message) && event.message.details.command.name === "refine") {
						this.startRefineLoader();
					}
					// The /refine result row is the user refine's settle edge; refine_complete
					// alone can belong to an agent/auto refinement the queued /refine waited on.
					if (
						isSessionSlashCommandResultMessage(event.message) &&
						event.message.details.command.name === "refine"
					) {
						this.stopRefineLoader();
					}
					this.addMessageToChat(event.message);
					this.ui.requestRender();
				} else if (event.message.role === "user") {
					this.addMessageToChat(event.message);
					this.ui.requestRender();
				} else if (event.message.role === "assistant") {
					this.startAssistantStreamingMessage(event.message);
					this.ui.requestRender();
				}
				break;

			case "message_update":
				if (event.message.role === "assistant") {
					this.streamingMessage = event.message;
					this.ensureAssistantStreamingComponent(event.message).updateContent(this.streamingMessage, true);

					for (const content of this.streamingMessage.content) {
						if (content.type === "toolCall") {
							await this.getOrCreatePendingToolComponent(content);
						}
					}
					this.ui.requestRender();
				}
				break;

			case "message_end":
				if (event.message.role === "user") break;
				if (event.message.role === "assistant") {
					this.streamingMessage = event.message;
					let errorMessage: string | undefined;
					if (this.streamingMessage.stopReason === "aborted") {
						const retryAttempt = this.getRetryAttempt();
						const elapsedSuffix =
							this.workingStartedAt === undefined
								? ""
								: ` · ${this.formatWorkingElapsed(Date.now() - this.workingStartedAt)}`;
						// M04: an interrupt keeps the draft and the chat can carry on: "● Interrupted · resumable".
						errorMessage =
							retryAttempt > 0
								? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}${elapsedSuffix}`
								: INTERRUPTED_WORDS;
						this.streamingMessage.errorMessage = errorMessage;
					}
					this.ensureAssistantStreamingComponent(event.message).updateContent(this.streamingMessage, false);

					if (this.streamingMessage.stopReason === "aborted" || this.streamingMessage.stopReason === "error") {
						if (!errorMessage) {
							errorMessage = this.streamingMessage.errorMessage || "Error";
						}
						for (const [, component] of this.pendingTools.entries()) {
							component.updateResult({
								content: [{ type: "text", text: errorMessage }],
								isError: true,
							});
						}
						this.resetPendingToolState();
					} else {
						// Args are now complete - trigger diff computation for edit tools
						for (const [, component] of this.pendingTools.entries()) {
							component.setArgsComplete();
						}
					}
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
					this.footer.invalidate();
				}
				this.ui.requestRender();
				break;

			case "tool_execution_start": {
				this.startedToolCalls.add(event.toolCallId);
				let component = this.pendingTools.get(event.toolCallId);
				if (!component) {
					component = await this.getOrCreatePendingToolComponent({
						id: event.toolCallId,
						name: event.toolName,
						arguments: event.args,
					});
				}
				if (component) {
					component.markExecutionStarted();
				}
				this.ui.requestRender();
				break;
			}

			case "tool_execution_update": {
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					component.updateResult({ ...event.partialResult, isError: false }, true);
					this.ui.requestRender();
				}
				break;
			}

			case "tool_execution_end": {
				const component = this.pendingTools.get(event.toolCallId);
				if (component) {
					component.updateResult({ ...event.result, isError: event.isError });
					this.pendingTools.delete(event.toolCallId);
					this.startedToolCalls.delete(event.toolCallId);
					this.ui.requestRender();
				}
				break;
			}

			case "ipython_sent_agent_message": {
				const messages = this.lateIpythonSentAgentMessages.get(event.toolCallId) ?? [];
				if (!messages.some((message) => message.id === event.message.id)) {
					messages.push(event.message);
					this.lateIpythonSentAgentMessages.set(event.toolCallId, messages);
				}
				this.ipythonToolComponents.get(event.toolCallId)?.appendSentAgentMessage(event.message);
				this.ui.requestRender();
				break;
			}

			case "turn_end": {
				mergeTurnFileChanges(this.agentRunFileChanges, event.message, event.toolResults, this.getCurrentCwd());
				const turnChanges = new Map<string, FileChangeSummary>();
				mergeTurnFileChanges(turnChanges, event.message, event.toolResults, this.getCurrentCwd());
				this.foldFinishedTurn(event.message, [...turnChanges.values()], Date.now() - event.message.timestamp);
				break;
			}

			case "agent_end":
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(false);
				}
				this.updateTerminalTitle(false);
				this.turnStartedAt = undefined;
				this.showRelaySignInExpiryOnce();
				// D-71: the heads-up and the grace reminder wait for a reply to end, never mid-answer.
				this.spendGate?.afterReply();
				void this.runPendingConnectionReload();
				// Drops the loader; background subagents are shown by the tree, not the loader.
				this.syncWorkingLoader();
				if (this.streamingComponent) {
					if (this.streamingMessage) {
						this.streamingComponent.updateContent(this.streamingMessage, false);
					} else {
						this.chatContainer.removeChild(this.streamingComponent);
					}
					this.streamingComponent = undefined;
					this.streamingMessage = undefined;
				}
				this.flushPendingBashComponents();
				this.resetPendingToolState();
				this.renderRecap();

				this.applyOptimisticContextUsage();
				// Auto-compaction can start server-side while this event is being handled.
				// Do not hold its start event behind a stats RPC; stale refreshes are discarded.
				void this.refreshConnectionContextUsage();

				await this.checkShutdownRequested();

				this.ui.requestRender();
				break;

			case "compaction_start": {
				this.startCompactionLoader(event.reason, event.customInstructions);
				break;
			}

			case "compaction_end": {
				if (this.settingsManager.getShowTerminalProgress()) {
					this.ui.terminal.setProgress(false);
				}
				if (this.autoCompactionLoader) {
					this.autoCompactionLoader.stop();
					this.autoCompactionLoader = undefined;
					this.statusContainer.clear();
				}
				// Restore the working loader if streaming/subagents still warrant it.
				this.syncWorkingLoader();
				if (event.aborted) {
					if (event.reason === "manual") this.showError("Compaction cancelled");
				} else if (event.result) {
					try {
						await this.rebuildChatFromMessages();
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						this.showError(`Compaction succeeded, but the transcript could not be refreshed: ${message}`);
					}
					await this.refreshConnectionContextUsage();
					this.footer.invalidate();
				} else if (event.errorMessage && event.reason === "manual") {
					if (event.errorSeverity === "warning") this.showWarning(event.errorMessage);
					else this.showError(event.errorMessage);
				}
				this.ui.requestRender();
				break;
			}

			case "auto_retry_start": {
				// M04: the provider-retry box in the live region (control-part.ts), a countdown and no spinner.
				this.stopWorkingLoader();
				this.statusContainer.clear();
				this.retryCountdown?.dispose();
				const connection = this.agentConnection as { retryNow?: () => Promise<void> };
				providerRetryHub.retryNow = connection.retryNow ? () => void connection.retryNow?.() : undefined;
				providerRetryHub.start({
					who: "relay",
					provider: this.getCurrentModel()?.provider,
					errorMessage: event.errorMessage,
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					retryAt: Date.now() + event.delayMs,
				});
				this.ui.requestRender();
				break;
			}

			case "auto_retry_end": {
				providerRetryHub.end();
				if (this.retryCountdown) {
					this.retryCountdown.dispose();
					this.retryCountdown = undefined;
				}
				if (this.retryLoader) {
					this.retryLoader.stop();
					this.retryLoader = undefined;
					this.statusContainer.clear();
				}
				// Restore the working loader if streaming/subagents still warrant it.
				this.syncWorkingLoader();
				// Show error only on final failure (success shows normal response)
				if (!event.success) {
					this.showError(`Retry failed after ${event.attempt} attempts: ${event.finalError || "Unknown error"}`);
				}
				this.ui.requestRender();
				break;
			}

			case "auth_stale": {
				this.applyAuthStaleEvent(event);
				this.ui.requestRender();
				break;
			}

			case "model_fallback": {
				this.showStatus(
					`${event.from} was refused (${event.reason.slice(0, 120)}). Continuing on ${event.to}.`,
					"warning",
				);
				this.ui.requestRender();
				break;
			}

			case "rlm_child_update":
				this.updateSubagentSummary(event.child);
				break;

			case "goal_update":
				this.handleGoalUpdate(event.goal);
				break;

			case "refine_failed":
				// This event has no request identity; the matching command result settles its loader.
				this.showError(`Refinement failed: ${event.error}`);
				break;

			case "refine_complete":
				break;
		}
	}

	private startAssistantStreamingMessage(message: AssistantMessage): void {
		this.streamingComponent = new AssistantMessageComponent(
			undefined,
			this.thinkingDisplay,
			this.getMarkdownThemeWithSettings(),
			this.hiddenThinkingLabel,
			{
				expanded: this.toolOutputExpanded,
				precededByToolActivity:
					this.chatContainer.children.at(-1) instanceof ToolExecutionComponent ||
					this.chatContainer.children.at(-1) instanceof AgentMessageComponent,
				mermaidTransform: this.mermaidMarkdownTransform,
			},
		);
		this.streamingMessage = message;
		// Everything appended from here until turn_end belongs to this turn.
		this.turnFoldStartIndex = this.chatContainer.children.length;
		this.chatContainer.addChild(this.streamingComponent);
		this.streamingComponent.updateContent(this.streamingMessage, true);
	}

	private ensureAssistantStreamingComponent(message: AssistantMessage): AssistantMessageComponent {
		let component = this.streamingComponent;
		if (!component) {
			this.startAssistantStreamingMessage(message);
			component = this.streamingComponent;
		}
		if (!component) {
			throw new Error("Failed to create assistant streaming component");
		}
		return component;
	}

	private handleGoalUpdate(goal: GoalState): void {
		this.syncGoalTray(goal);
		if (this.shouldAnnounceGoalUpdate(goal)) {
			this.showStatus(this.formatGoalStatus(goal));
		} else {
			this.ui.requestRender();
		}
	}

	private syncGoalTray(goal: GoalState): void {
		this.subagentSummaryLine.invalidate();
		this.updateGoalTrayTimer(goal);
	}

	private updateGoalTrayTimer(goal: GoalState): void {
		if (goal.status === "active") {
			if (!this.goalTrayTimer) {
				this.goalTrayTimer = setInterval(() => {
					this.subagentSummaryLine.invalidate();
					this.ui.requestRender();
				}, 1000);
				this.goalTrayTimer.unref?.();
			}
			return;
		}
		this.stopGoalTrayTimer();
	}

	private stopGoalTrayTimer(): void {
		if (!this.goalTrayTimer) {
			return;
		}
		clearInterval(this.goalTrayTimer);
		this.goalTrayTimer = undefined;
	}

	private setGoalAnnouncementBaseline(goal: GoalState): void {
		this.lastGoalAnnouncement = this.goalAnnouncementSnapshot(goal);
	}

	private goalAnnouncementSnapshot(goal: GoalState): GoalAnnouncementSnapshot {
		return {
			goalId: goal.goalId,
			status: goal.status,
			objective: goal.objective,
			lastReason: goal.lastReason,
			lastError: goal.lastError,
		};
	}

	private shouldAnnounceGoalUpdate(goal: GoalState): boolean {
		const previous = this.lastGoalAnnouncement;
		const next = this.goalAnnouncementSnapshot(goal);
		this.lastGoalAnnouncement = next;
		if (!previous) {
			return goal.status !== "idle";
		}
		if (previous.status !== next.status) {
			return true;
		}
		if (previous.goalId !== next.goalId) {
			return goal.status !== "idle";
		}
		switch (goal.status) {
			case "active":
				return false;
			case "paused":
			case "budget_limited":
			case "complete":
				return previous.lastReason !== next.lastReason;
			case "error":
				return previous.lastError !== next.lastError;
			case "idle":
				return false;
			default: {
				const _exhaustive: never = goal.status;
				return _exhaustive;
			}
		}
	}

	private formatGoalStatus(goal: GoalState): string {
		const usage = formatGoalUsage(goal);
		const usageText = usage ? ` (${usage})` : "";
		switch (goal.status) {
			case "idle":
				return "No active goal";
			case "active":
				return goal.objective
					? `Goal${this.formatGoalDetailSuffix(goal.objective, visibleWidth("Goal"))}`
					: goalWorkingWords(undefined);
			case "paused":
				return goal.lastReason
					? `Goal paused${this.formatGoalDetailSuffix(goal.lastReason, visibleWidth("Goal paused"))}`
					: "Goal paused (/goal resume)";
			case "budget_limited":
				if (goal.lastReason) {
					const prefix = `${GOAL_AT_LIMIT}${usageText}`;
					return prefix + this.formatGoalDetailSuffix(goal.lastReason, visibleWidth(prefix));
				}
				return `${GOAL_AT_LIMIT}${usageText}`;
			case "complete":
				return goal.lastReason
					? `Goal complete${this.formatGoalDetailSuffix(goal.lastReason, visibleWidth("Goal complete"))}`
					: "Goal complete";
			case "error":
				return goal.lastError
					? `Goal error${this.formatGoalDetailSuffix(goal.lastError, visibleWidth("Goal error"))}`
					: "Goal error";
			default: {
				const _exhaustive: never = goal.status;
				return _exhaustive;
			}
		}
	}

	private formatGoalDetailSuffix(value: string | undefined, prefixWidth: number): string {
		const detail = value?.replace(/\s+/g, " ").trim();
		if (!detail) {
			return "";
		}
		const availableWidth = Math.min(120, Math.max(1, this.ui.terminal.columns - prefixWidth - 2));
		if (availableWidth < 8) {
			return "";
		}
		return `: ${truncateToWidth(detail, availableWidth)}`;
	}

	private seedSubagentSummary(children: readonly AgentConnectionRlmChildAgentSnapshot[] | undefined): void {
		for (const child of children ?? []) {
			// Live updates can arrive before the initial snapshot; do not replace them
			// with the snapshot's older state.
			if (!this.subagentSnapshots.has(child.id) && child.status !== "cancelled") {
				this.subagentSnapshots.set(child.id, child);
			}
		}
		this.refreshSubagentSummary();
	}

	private replaceSubagentSummary(children: readonly AgentConnectionRlmChildAgentSnapshot[] | undefined): void {
		const next = new Map<string, AgentConnectionRlmChildAgentSnapshot>();
		for (const child of children ?? []) {
			if (child.status === "cancelled") continue;
			const previous = this.subagentSnapshots.get(child.id);
			next.set(child.id, previous ? mergeSubagentSnapshot(previous, child) : child);
		}
		this.subagentSnapshots = next;
		this.refreshSubagentSummary();
	}

	private updateSubagentSummary(child: AgentConnectionRlmChildAgentSnapshot): void {
		// "cancelled" also covers never-bound terminal runs; AgentSession owns that rule.
		if (child.status === "cancelled") {
			this.removeSubagentSnapshot(child.id);
		} else {
			const previous = this.subagentSnapshots.get(child.id);
			this.subagentSnapshots.set(child.id, previous ? mergeSubagentSnapshot(previous, child) : child);
		}
		this.refreshSubagentSummary();
	}

	private refreshSubagentSummary(): void {
		this.scheduleHeartbeatManagerRefresh();
		this.updateSubagentSummaryLine();
		this.updateWorkingPulse();
		this.syncWorkingLoader();
		this.updateWorkingLoaderMessage();
		this.ui.requestRender();
	}

	private updateSubagentSummaryLine(): void {
		const activeHeartbeatSessionIds = new Set(
			this.heartbeatCatalog
				.filter((heartbeat) => heartbeat.job.status === "active")
				.map((heartbeat) => heartbeat.job.activeSessionId),
		);
		const rosterSummaries = this.rosterBar?.summaries();
		// A client-owned session has no row on the public roster; only then do the
		// snapshots carry the bar. A public parent with zero roster children shows zero.
		const sessionOnRoster =
			rosterSummaries?.some((row) => row.sessionId === this.connectionState?.sessionId) === true;
		const self = {
			activeSessionId: this.connectionState?.activeSessionId,
			sessionId: this.connectionState?.sessionId,
			sessionFile: this.connectionState?.sessionFile,
		};
		// Counts and rows come from the same source, so the box can never say
		// "2 running" above rows that disagree with it.
		if (rosterSummaries && sessionOnRoster) {
			this.subagentSummaryLine.setSubagentCounts(
				countRosterSubagentStatuses(rosterSummaries, self, activeHeartbeatSessionIds),
			);
			this.subagentSummaryLine.setSubagentRows(
				subagentRowsFromRoster(rosterSummaries, self, activeHeartbeatSessionIds),
			);
		} else {
			this.subagentSummaryLine.setSubagentCounts(
				countDirectSubagentStatuses(this.subagentSnapshots.values(), this.rlmNodeId, activeHeartbeatSessionIds),
			);
			this.subagentSummaryLine.setSubagentRows(
				subagentRowsFromSnapshots(this.subagentSnapshots.values(), this.rlmNodeId, activeHeartbeatSessionIds),
			);
		}
		if (!this.subagentSummaryLine.isSelectable() && this.subagentSummaryLine.focused) this.focusEditor();
	}

	private removeSubagentSnapshot(id: string): void {
		this.subagentSnapshots.delete(id);
		for (const child of [...this.subagentSnapshots.values()]) {
			if (child.parentId === id) this.removeSubagentSnapshot(child.id);
		}
	}

	private resetSubagentSummary(): void {
		this.subagentSnapshots.clear();
		this.rlmNodeId = undefined;
		this.updateSubagentSummaryLine();
		this.scheduleHeartbeatManagerRefresh();
		// Clearing snapshots can drop the last running subagent; reconcile the
		// pulse and loader so neither lingers when nothing is in flight.
		this.updateWorkingPulse();
		this.syncWorkingLoader();
	}

	private focusEditor(): void {
		this.ui.setFocus(this.editor);
		this.ui.requestRender();
	}

	private focusSubagentSummary(): boolean {
		if (!this.subagentSummaryLine.isSelectable() || this.getTrayOverrideLabel()) return false;
		this.ui.setFocus(this.subagentSummaryLine);
		this.ui.requestRender();
		return true;
	}

	private async openScopedAgentsView(): Promise<void> {
		if (!this.options.returnToAgentsView) {
			this.focusEditor();
			this.showStatus("The agents view needs the daemon; start without --no-daemon to browse sessions");
			return;
		}
		await this.returnToAgentsView("scoped_agents_view");
	}

	private handleSubagentSummaryChatAction(data: string): void {
		if (this.keybindings.matches(data, "app.tools.expand")) {
			this.toggleToolOutputExpansion();
			return;
		}
		if (this.keybindings.matches(data, "app.messages.expand")) {
			this.toggleAgentMessageExpansion();
			return;
		}
		// A raw "\n" is a newline for the editor, not ctrl+j.
		if (data !== "\n" && this.keybindings.matches(data, "app.edits.expand")) {
			this.toggleEditDiffExpansion();
			return;
		}
		if (this.keybindings.matches(data, "app.turns.expand")) {
			this.toggleTurnFolds();
			return;
		}
		if (this.keybindings.matches(data, "app.thinking.toggle")) {
			this.toggleThinkingBlockVisibility();
			return;
		}
		this.focusEditor();
		this.editor.handleInput(data);
	}

	private getTrayOverrideLabel(): string | undefined {
		if (this.isCtrlCExitHintVisible()) {
			/* Deliberately unstyled. The tray wraps this in its own role, and the
			   getters here are read by callers that never initialise the theme —
			   styling at the source made this method throw "Theme not initialized"
			   for anyone asking what the tray says. */
			// M04: "ctrl+c again to exit", key names lower case as every hint writes them.
			const clearKey = keyText("app.clear");
			return clearKey ? `${clearKey.toLowerCase()} again to exit` : "again to exit";
		}
		const text = this.editor.getExpandedText?.() ?? this.editor.getText();
		if (!this.isAgentStreaming() || !text.trim()) {
			return undefined;
		}
		return keyHint("app.message.followUp", "to queue message");
	}

	private getTrayLocationLabel(): string | undefined {
		const hasChildren = this.options.sessionHasChildren === true || (this.subagentSnapshots?.size ?? 0) > 0;
		// Read and left unsaid, as before: the model, the shortcuts hint and the way back to the agents view (←, which
		// still works) are not on T00's bottom rows.
		void this.getModelTrayLabel();
		void this.getShortcutsTrayHint();
		void this.getAgentsViewTrayHint();
		// T00's bottom three rows carry no model name and no shortcuts hint (the status line ends in "? keys"): the tray
		// says only what is news. Since 25 Nov 2026 (tui-craft-spec §6, "one fact, one place") the money is the status
		// line's alone: no "limit $5 a task", "cap $25 a task" or "task 25% of 5h · 20% wk kept" above it.
		return formatAgentDepthLabel(this.options.sessionDepth, hasChildren) ?? "";
	}

	/**
	 * Whether Relay's models are on, for the status line (20 Nov 2026): this window's registry when it says on, else the
	 * files, read at most every few seconds, since the registry may have been read before the first run signed in.
	 */
	private relayModelsOnForStatus(): boolean {
		if (this.modelRegistry.getRelayModelsState().on) return true;
		const now = Date.now();
		const kept = this.relayModelsOnRead;
		if (kept && now - kept.at < RELAY_MODELS_STATUS_READ_MS) return kept.on;
		let on = false;
		try {
			on = relayModelsState({ agentDir: getAgentDir() }).on;
		} catch {
			on = false;
		}
		this.relayModelsOnRead = { at: now, on };
		return on;
	}

	private getShortcutsTrayHint(): string | undefined {
		if (!this.isNewChat() || this.editor.getText().length > 0) {
			return undefined;
		}
		return keyText("app.shortcuts") ? keyHint("app.shortcuts", "for shortcuts") : "/keys for shortcuts";
	}

	private isNewChat(): boolean {
		return (this.connectionState?.messageCount ?? 0) === 0 && this.connectionState?.isStreaming !== true;
	}

	private getModelTrayLabel(): string {
		const model = this.getCurrentModel();
		if (!model) {
			return "—";
		}
		const parts = [model.name];
		if (model.reasoning) {
			const level = this.connectionState?.thinkingLevel ?? "off";
			if (level !== "off") {
				parts.push(level);
			}
		}
		if (this.connectionState?.serviceTier === "priority") {
			parts.push("fast");
		}
		return parts.join(" · ");
	}

	private getAgentsViewTrayHint(): string | undefined {
		if (!this.options.returnToAgentsView) {
			return undefined;
		}
		return keyHint("app.agents.back", "agents/resume");
	}

	private getTrayContextLabel(): string | undefined {
		const goalLabel = this.getTrayGoalLabel();
		const heartbeatLabel = this.getTrayHeartbeatLabel();
		const usage = this.getConnectionContextUsage();
		// How many tokens, not how full: the strip below carries occupancy as a
		// meter, and the same number twice on adjacent rows is one row wasted.
		// T00: the bottom rows show plan usage, never a token count; the context tokens stay in /usage.
		void usage;
		const joined = [goalLabel, heartbeatLabel].filter((label) => label !== undefined).join(" · ");
		// The tray wraps this line in its own role; see subagent-summary-line.
		return joined ? joined : undefined;
	}

	private getTrayHeartbeatLabel(): string | undefined {
		const heartbeats = this.getScopedHeartbeats();
		if (heartbeats.length === 0) {
			return undefined;
		}
		const paused = heartbeats.filter((heartbeat) => heartbeat.job.status === "paused").length;
		const count = `${heartbeats.length} repeating instruction${heartbeats.length === 1 ? "" : "s"}`;
		const pausedLabel = paused ? ` · ${paused} paused` : "";
		const shortcut = keyText("app.heartbeats.open");
		return `${count}${pausedLabel}${shortcut ? ` (${shortcut})` : ""}`;
	}

	private getTrayGoalLabel(): string | undefined {
		const goal = this.getGoalState();
		switch (goal.status) {
			case "active":
				return `${goalWorkingWords(goal.objective)} (${this.formatGoalElapsed(goal.timeUsedSeconds)})`;
			case "paused":
				return `Goal paused (${this.formatGoalElapsed(goal.timeUsedSeconds)})`;
			case "budget_limited":
				return `${GOAL_AT_LIMIT} (${this.formatGoalElapsed(goal.timeUsedSeconds)})`;
			case "idle":
			case "complete":
			case "error":
				return undefined;
			default: {
				const _exhaustive: never = goal.status;
				return _exhaustive;
			}
		}
	}

	private formatGoalElapsed(seconds: number): string {
		const totalSeconds = Math.max(0, Math.trunc(seconds));
		if (totalSeconds < 60) {
			return `${totalSeconds}s`;
		}
		const minutes = Math.floor(totalSeconds / 60);
		const remainingSeconds = totalSeconds % 60;
		if (minutes < 60) {
			return `${minutes}m ${remainingSeconds.toString().padStart(2, "0")}s`;
		}
		const hours = Math.floor(minutes / 60);
		const remainingMinutes = minutes % 60;
		return `${hours}h ${remainingMinutes.toString().padStart(2, "0")}m`;
	}

	private getUserMessageText(message: Message): string {
		if (message.role !== "user") return "";
		const textBlocks =
			typeof message.content === "string"
				? [{ type: "text", text: message.content }]
				: message.content.filter((c: { type: string }) => c.type === "text");
		return textBlocks.map((c) => (c as { text: string }).text).join("");
	}

	private createLegacyHeartbeatPromptMessage(
		message: Message,
		textContent: string,
	): ReturnType<typeof createHeartbeatPromptMessage> | undefined {
		const heartbeat = this.connectionState?.heartbeat;
		if (
			message.role !== "user" ||
			!heartbeat ||
			!this.isTextOnlyUserMessage(message) ||
			textContent.trim() !== heartbeat.prompt.trim() ||
			!this.isLikelyHeartbeatPromptTimestamp(heartbeat, message.timestamp)
		) {
			return undefined;
		}

		return createHeartbeatPromptMessage(heartbeat, message.timestamp);
	}

	private isTextOnlyUserMessage(message: Message): boolean {
		if (message.role !== "user") {
			return false;
		}
		if (typeof message.content === "string") {
			return true;
		}
		return message.content.every((content) => content.type === "text");
	}

	private isLikelyHeartbeatPromptTimestamp(job: AgentCronJob, timestamp: number): boolean {
		const directRunTimes = [job.lastRunAt, job.nextRunAt]
			.map((value) => (value ? Date.parse(value) : Number.NaN))
			.filter((value) => Number.isFinite(value));
		const tolerance = this.heartbeatLegacyPromptToleranceMs(job);
		if (directRunTimes.some((runAt) => Math.abs(timestamp - runAt) <= tolerance)) {
			return true;
		}
		return false;
	}

	private heartbeatLegacyPromptToleranceMs(job: AgentCronJob): number {
		const intervalMs = job.schedule.intervalMs;
		if (!intervalMs || intervalMs <= 0) {
			return HEARTBEAT_LEGACY_PROMPT_MAX_TOLERANCE_MS;
		}
		return Math.min(
			HEARTBEAT_LEGACY_PROMPT_MAX_TOLERANCE_MS,
			Math.max(HEARTBEAT_LEGACY_PROMPT_MIN_TOLERANCE_MS, intervalMs / 3),
		);
	}

	/**
	 * Connection changes made from relayevals.com reach this terminal as notices (Connections §4): each is shown once as
	 * a status line, and what it changed is picked up without a restart. A provider's key or sign-in is re-read now; MCP
	 * servers reload now, or when the running turn ends; an environment variable needs nothing here, since the kernel
	 * reads the store again before each cell.
	 */
	private watchConnectionNotices(): void {
		if (this.connectionNotices) return;
		try {
			this.connectionNotices = watchNotices(getAgentDir(), (notice) => {
				this.pendingConnectionNotices.push(notice);
				if (this.connectionNoticesFlushing) return;
				this.connectionNoticesFlushing = true;
				void Promise.resolve().then(() => this.flushConnectionNotices());
			});
		} catch {
			// A terminal that cannot watch the file still works; it just is not told.
		}
	}

	/**
	 * Shows the notices that arrived together as one status line each, after picking up what they changed: a reload
	 * clears the chat's status lines, so it runs first, and one change never hides another's line.
	 */
	private async flushConnectionNotices(): Promise<void> {
		try {
			while (this.pendingConnectionNotices.length > 0) {
				const batch = this.pendingConnectionNotices.splice(0);
				const lines = batch.map((notice) => notice.text);
				if (batch.some((notice) => notice.kind === "provider")) {
					try {
						this.modelRegistry.refresh();
						await this.refreshConnectionModelsAfterAuthChange();
						await this.updateAvailableProviderCount();
						this.footer.invalidate();
						this.updateEditorBorderColor();
					} catch {
						// The next model list or turn reads the sign-ins again anyway.
					}
				}
				if (batch.some((notice) => notice.kind === "mcp")) {
					// The sync agent wrote settings.json; this terminal's own copy (what /mcp reads) is read again first.
					await this.settingsManager.reload().catch(() => undefined);
					this.uiServices.refreshMcpProviders?.();
					const busy = this.isAgentStreaming() || this.isAgentCompacting();
					if (busy || !(await this.handleReloadCommand())) {
						this.connectionReloadPending = true;
						lines.push("The MCP change takes effect when this turn ends.");
					}
				}
				// A line of its own, never folded into the status line before it.
				this.lastStatusText = undefined;
				this.showStatus(lines.join("\n"));
			}
		} finally {
			this.connectionNoticesFlushing = false;
		}
	}

	/** The MCP reload a notice asked for during a turn, run once the turn has ended. */
	private async runPendingConnectionReload(): Promise<void> {
		if (!this.connectionReloadPending || this.isAgentStreaming() || this.isAgentCompacting()) return;
		this.connectionReloadPending = false;
		if (!(await this.handleReloadCommand())) this.connectionReloadPending = true;
	}

	/**
	 * Show a status message in the chat.
	 *
	 * If multiple status messages are emitted back-to-back (without anything else being added to the chat),
	 * we update the previous status line instead of appending new ones to avoid log spam.
	 */
	private showStatus(message: string, tone: "dim" | "warning" = "dim"): void {
		const children = this.chatContainer.children;
		const last = children.length > 0 ? children[children.length - 1] : undefined;
		const secondLast = children.length > 1 ? children[children.length - 2] : undefined;

		if (last && secondLast && last === this.lastStatusText && secondLast === this.lastStatusSpacer) {
			this.lastStatusText.setText(theme.fg(tone, message));
			this.ui.requestRender();
			return;
		}

		const spacer = new Spacer(1);
		const text = new Text(theme.fg(tone, message), 1, 0);
		this.chatContainer.addChild(spacer);
		this.chatContainer.addChild(text);
		this.lastStatusSpacer = spacer;
		this.lastStatusText = text;
		this.ui.requestRender();
	}

	private async copyFullscreenSelection(text: string): Promise<void> {
		try {
			this.showStatus(describeCopy(text, await copyToClipboard(text)));
		} catch (error) {
			this.showError(`Failed to copy selection: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	// Local slash commands (/context, /system-prompt, …) print into the chat
	// without round-tripping through the agent, so no user message event echoes
	// the typed command. Render the turn ourselves, mirroring the "user" case
	// above, so the output is anchored to a visible command instead of floating.
	private echoLocalCommand(text: string): void {
		if (this.chatContainer.children.length > 0) {
			this.chatContainer.addChild(new Spacer(1));
		}
		this.chatContainer.addChild(
			new UserMessageComponent(
				text,
				this.getMarkdownThemeWithSettings(),
				(name) => this.isRecognizedSlashCommand(name),
				Date.now(),
			),
		);
	}

	private addMessageToEditorHistory(message: AgentMessage): void {
		if (message.role !== "user") {
			return;
		}
		const textContent = this.getUserMessageText(message);
		if (textContent && !this.createLegacyHeartbeatPromptMessage(message, textContent)) {
			this.editor.addToHistory?.(textContent);
		}
	}

	private createDisplayedCustomMessageComponent(message: CustomMessage): Component {
		if (isSessionSlashCommandMessage(message))
			return new SlashCommandMessageComponent(message.content, message.timestamp);
		if (isSessionSlashCommandResultMessage(message)) return new SlashCommandResultMessageComponent(message);
		if (
			message.customType === SESSION_SLASH_COMMAND_CUSTOM_TYPE ||
			message.customType === SESSION_SLASH_COMMAND_RESULT_CUSTOM_TYPE
		) {
			return new UserMessageComponent(
				"[Malformed session command message]",
				this.getMarkdownThemeWithSettings(),
				undefined,
				message.timestamp,
			);
		}
		if (isCompactionOutcomeMessage(message)) return new CompactionOutcomeMessageComponent(message);
		if (message.customType === COMPACTION_OUTCOME_CUSTOM_TYPE) {
			return new MalformedCompactionOutcomeMessageComponent();
		}
		if (isRefinementOutcomeMessage(message)) return new RefinementOutcomeMessageComponent(message);
		if (message.customType === REFINEMENT_OUTCOME_CUSTOM_TYPE) {
			return new MalformedRefinementOutcomeMessageComponent();
		}
		if (isAgentSessionMessage(message)) {
			return new AgentMessageComponent(message, this.getMarkdownThemeWithSettings(), {
				suppressLeadingSpace: isCompactAgentMessageNeighbor(this.chatContainer.children.at(-1)),
			});
		}
		if (isInjectedPromptMessage(message)) {
			return new InjectedPromptMessageComponent(message, this.getMarkdownThemeWithSettings());
		}
		return new CustomMessageComponent(
			message,
			this.bindLocalSessionExtensions
				? this.getLocalSessionHost().getExtensionRunner().getMessageRenderer(message.customType)
				: undefined,
			this.getMarkdownThemeWithSettings(),
		);
	}

	private addMessageToChat(message: AgentMessage, options?: { populateHistory?: boolean }): void {
		switch (message.role) {
			case "bashExecution": {
				const component = new BashExecutionComponent(message.command, this.ui, message.excludeFromContext, {
					suppressLeadingSpace: this.chatContainer.children.at(-1) instanceof AgentMessageComponent,
				});
				if (message.output) {
					component.appendOutput(message.output);
				}
				component.setComplete(
					message.exitCode,
					message.cancelled,
					message.truncated ? ({ truncated: true } as TruncationResult) : undefined,
					message.fullOutputPath,
				);
				this.chatContainer.addChild(component);
				break;
			}
			case "custom": {
				if (message.display) {
					const component = this.createDisplayedCustomMessageComponent(message);
					if (isExpandable(component)) {
						component.setExpanded(this.expansionStateFor(component));
					}
					if (hasEditDiffsExpansion(component)) {
						component.setEditDiffsExpanded(this.editDiffsExpanded);
					}
					if (isSessionSlashCommandMessage(message) && this.chatContainer.children.length > 0) {
						this.chatContainer.addChild(new Spacer(1));
					}
					this.chatContainer.addChild(component);
				}
				break;
			}
			case "compactionSummary": {
				this.chatContainer.addChild(new Spacer(1));
				const component = new CompactionSummaryMessageComponent(message, this.getMarkdownThemeWithSettings());
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(component);
				break;
			}
			case "branchSummary": {
				this.chatContainer.addChild(new Spacer(1));
				const component = new BranchSummaryMessageComponent(message, this.getMarkdownThemeWithSettings());
				component.setExpanded(this.toolOutputExpanded);
				this.chatContainer.addChild(component);
				break;
			}
			case "user": {
				const textContent = this.getUserMessageText(message);
				if (textContent) {
					const heartbeatMessage = this.createLegacyHeartbeatPromptMessage(message, textContent);
					if (heartbeatMessage) {
						if (this.chatContainer.children.length > 0) {
							this.chatContainer.addChild(new Spacer(1));
						}
						const component = new InjectedPromptMessageComponent(
							heartbeatMessage,
							this.getMarkdownThemeWithSettings(),
						);
						component.setExpanded(this.toolOutputExpanded);
						this.chatContainer.addChild(component);
						break;
					}

					if (this.chatContainer.children.length > 0) {
						this.chatContainer.addChild(new Spacer(1));
					}
					const skillBlock = parseSkillBlock(textContent);
					if (skillBlock) {
						const component = new SkillInvocationMessageComponent(
							skillBlock,
							this.getMarkdownThemeWithSettings(),
						);
						component.setExpanded(this.toolOutputExpanded);
						this.chatContainer.addChild(component);
						if (skillBlock.userMessage) {
							const userComponent = new UserMessageComponent(
								skillBlock.userMessage,
								this.getMarkdownThemeWithSettings(),
								(name) => this.isRecognizedSlashCommand(name),
								message.timestamp,
							);
							this.chatContainer.addChild(userComponent);
						}
					} else {
						const userComponent = new UserMessageComponent(
							textContent,
							this.getMarkdownThemeWithSettings(),
							(name) => this.isRecognizedSlashCommand(name),
							message.timestamp,
						);
						this.chatContainer.addChild(userComponent);
					}
					if (options?.populateHistory) {
						this.editor.addToHistory?.(textContent);
					}
				}
				break;
			}
			case "assistant": {
				const assistantComponent = new AssistantMessageComponent(
					message,
					this.thinkingDisplay,
					this.getMarkdownThemeWithSettings(),
					this.hiddenThinkingLabel,
					{
						expanded: this.toolOutputExpanded,
						precededByToolActivity:
							this.chatContainer.children.at(-1) instanceof ToolExecutionComponent ||
							this.chatContainer.children.at(-1) instanceof AgentMessageComponent,
						mermaidTransform: this.mermaidMarkdownTransform,
					},
				);
				this.chatContainer.addChild(assistantComponent);
				break;
			}
			case "toolResult": {
				break;
			}
			default: {
				const _exhaustive: never = message;
			}
		}
	}

	/**
	 * Render session context to chat. Used for initial load and rebuild after compaction.
	 * @param sessionContext Session context to render
	 * @param options.updateFooter Update footer state
	 * @param options.populateHistory Add user messages to editor history
	 * @param options.clearChat Clear the current transcript immediately before rendering
	 * @param options.limitTranscript Limit transcript replay to the recent tail
	 */
	private orderMessagesForTranscript(messages: AgentMessage[]): AgentMessage[] {
		const summaryIndex = messages.findIndex((message) => message.role === "compactionSummary");
		if (summaryIndex === -1) return messages;
		const summary = messages[summaryIndex];
		if (summary.role !== "compactionSummary") return messages;
		const remaining = messages.filter((_, index) => index !== summaryIndex);
		if (Number.isSafeInteger(summary.retainedMessageCount) && summary.retainedMessageCount! >= 0) {
			const boundary = Math.min(summary.retainedMessageCount!, remaining.length);
			return [...remaining.slice(0, boundary), summary, ...remaining.slice(boundary)];
		}

		// Compatibility for summaries created before retainedMessageCount was added.
		const retained: AgentMessage[] = [];
		const later: AgentMessage[] = [];
		for (const message of remaining) {
			(message.timestamp < summary.timestamp ? retained : later).push(message);
		}
		return [...retained, summary, ...later];
	}

	private async renderSessionContext(
		sessionContext: AgentConnectionSessionContext,
		options: {
			updateFooter?: boolean;
			populateHistory?: boolean;
			clearChat?: boolean;
			limitTranscript?: boolean;
		} = {},
	): Promise<void> {
		this.resetPendingToolState();
		const transcriptMessages = this.orderMessagesForTranscript(sessionContext.messages);
		const messagesToRender = options.limitTranscript ? initialRenderMessages(transcriptMessages) : transcriptMessages;
		this.ipythonToolComponents.clear();
		this.lateIpythonSentAgentMessages.clear();
		const renderedPendingTools = new Map<string, ToolExecutionComponent>();
		const toolNames: string[] = [];
		for (const message of messagesToRender) {
			if (message.role !== "assistant") {
				continue;
			}
			for (const content of message.content) {
				if (content.type === "toolCall") {
					toolNames.push(content.name);
				}
			}
		}
		await this.preloadToolDefinitions(toolNames);

		if (options.clearChat) {
			this.chatContainer.clear();
		}

		if (options.updateFooter) {
			this.footer.invalidate();
			this.updateEditorBorderColor();
		}

		if (options.populateHistory) {
			for (const message of sessionContext.messages) {
				this.addMessageToEditorHistory(message);
			}
		}

		const renderOptions = { ...options, populateHistory: false };

		if (messagesToRender.length < sessionContext.messages.length) {
			this.chatContainer.addChild(
				new Text(
					theme.fg(
						"dim",
						`Showing latest ${messagesToRender.length} of ${sessionContext.messages.length} messages for faster open.`,
					),
					1,
					0,
				),
			);
			this.chatContainer.addChild(new Spacer(1));
		}

		/* Folding on the rebuild path closes a turn when the next one opens, because
		   a turn's tool results arrive as their own messages after it and update
		   components already in the container. The newest turn is left open: it is
		   where attention is, and on a session still streaming it is not finished. */
		let openFold: { startIndex: number; message: AgentMessage } | undefined;
		const closeOpenFold = (endTimestamp: number | undefined): void => {
			const pending = openFold;
			openFold = undefined;
			if (!pending || pending.message.role !== "assistant") return;
			const toolCalls = pending.message.content.filter(
				(content): content is Extract<typeof content, { type: "toolCall" }> => content.type === "toolCall",
			);
			if (toolCalls.length === 0) return;
			const text = pending.message.content
				.filter((content): content is Extract<typeof content, { type: "text" }> => content.type === "text")
				.map((content) => content.text)
				.join("\n");
			const changes = new Map<string, FileChangeSummary>();
			mergeTurnFileChanges(changes, pending.message, [], this.getCurrentCwd());
			this.wrapChatTailInFold(pending.startIndex, {
				label: summarizeTurnLabel(text, toolCalls, [...changes.values()], { cwd: this.getCurrentCwd() }),
				toolCount: toolCalls.length,
				fileCount: changes.size,
				durationMs: endTimestamp === undefined ? undefined : endTimestamp - pending.message.timestamp,
			});
		};

		for (const message of messagesToRender) {
			// Assistant messages need special handling for tool calls
			if (message.role === "assistant") {
				closeOpenFold(message.timestamp);
				openFold = { startIndex: this.chatContainer.children.length, message };
				this.addMessageToChat(message);
				// Render tool call components
				for (const content of message.content) {
					if (content.type === "toolCall") {
						const component = new ToolExecutionComponent(
							content.name,
							content.id,
							content.arguments,
							{
								showImages: this.settingsManager.getShowImages(),
								includeImageDimensions: false,
							},
							this.getCachedToolDefinition(content.name),
							this.ui,
							this.getCurrentCwd(),
						);
						component.setExpanded(this.toolOutputExpanded);
						component.setAgentMessagesExpanded(this.agentMessagesExpanded);
						component.setEditDiffsExpanded(this.editDiffsExpanded);
						selectLatestToolExpandHint(flattenExpandableChildren(this.chatContainer.children), component);
						this.chatContainer.addChild(component);
						this.registerIpythonToolComponent(content.name, content.id, component);

						if (message.stopReason === "aborted" || message.stopReason === "error") {
							let errorMessage: string;
							if (message.stopReason === "aborted") {
								const retryAttempt = this.getRetryAttempt();
								errorMessage =
									retryAttempt > 0
										? `Aborted after ${retryAttempt} retry attempt${retryAttempt > 1 ? "s" : ""}`
										: message.errorMessage && message.errorMessage !== "Request was aborted"
											? message.errorMessage
											: "Operation aborted";
							} else {
								errorMessage = message.errorMessage || "Error";
							}
							component.updateResult({ content: [{ type: "text", text: errorMessage }], isError: true });
						} else {
							renderedPendingTools.set(content.id, component);
						}
					}
				}
			} else if (message.role === "toolResult") {
				// Match tool results to pending tool components
				const component = renderedPendingTools.get(message.toolCallId);
				if (component) {
					component.updateResult(message);
					renderedPendingTools.delete(message.toolCallId);
				}
			} else {
				// All other messages use standard rendering
				closeOpenFold(message.timestamp);
				this.addMessageToChat(message, renderOptions);
			}
		}
		// The newest turn stays open — see closeOpenFold's note.
		openFold = undefined;

		for (const [toolCallId, component] of renderedPendingTools) {
			component.setIncludeImageDimensions(true);
			this.pendingTools.set(toolCallId, component);
		}
		this.ui.requestRender();
	}

	async renderInitialMessages(): Promise<void> {
		const snapshot = await this.agentConnection.getInitialSnapshot();
		const context = this.getSessionContextFromConnectionSnapshot(snapshot);
		const state = snapshot.state;
		const streamingMessage = snapshot.streamingMessage;
		this.rlmNodeId = snapshot.parent?.childId;
		this.seedSubagentSummary(snapshot.children);
		this.applyConnectionStateSnapshot(state);
		this.restoreTurnStartFromMessages(context.messages);
		await this.renderSessionContext(context, {
			updateFooter: true,
			populateHistory: true,
			limitTranscript: true,
		});
		await this.restoreStreamingMessageFromSnapshot(streamingMessage);

		// Show compaction info if session was compacted
		const compactionCount = state.compactionCount;
		if (compactionCount > 0) {
			const times = compactionCount === 1 ? "1 time" : `${compactionCount} times`;
			this.showStatus(`Session compacted ${times}`);
		}
	}

	private async restoreStreamingMessageFromSnapshot(message: AgentMessage | undefined): Promise<void> {
		if (message?.role === "assistant") {
			this.startAssistantStreamingMessage(message);
			for (const content of message.content) {
				if (content.type === "toolCall") {
					this.startedToolCalls.add(content.id);
					await this.getOrCreatePendingToolComponent(content);
				}
			}
		}
	}

	private getSessionContextFromConnectionSnapshot(snapshot: AgentConnectionSnapshot): AgentConnectionSessionContext {
		if (snapshot.sessionContext) {
			return snapshot.sessionContext;
		}
		return {
			messages: snapshot.messages,
			thinkingLevel: snapshot.state.thinkingLevel,
			serviceTier: snapshot.state.serviceTier,
			model: snapshot.state.model
				? { provider: snapshot.state.model.provider, modelId: snapshot.state.model.id }
				: null,
		};
	}

	async getUserInput(): Promise<string | undefined> {
		if (this.agentsViewRequest) {
			return undefined;
		}
		return new Promise((resolve) => {
			this.onInputCallback = (text: string | undefined) => {
				this.onInputCallback = undefined;
				resolve(text);
			};
		});
	}

	private async rebuildChatFromMessages(): Promise<void> {
		const context = await this.agentConnection.getSessionContext();
		await this.renderSessionContext(context, { clearChat: true });
	}

	private handleEscape(): void {
		this.clearCtrlCExitHint();
		// esc is rung 1 of the ladder, and is absorbed within a second of an interrupt.
		const step = this.getCtrlCLadder().press("escape", {
			working: this.hasInterruptibleWork(),
			hasText: (this.editor?.getText().length ?? 0) > 0,
		});
		if (step === "absorb") return;
		if (this.sideQuestionEvent) {
			this.clearEscapeRepeat();
			this.clearSideQuestion({ abort: true });
			return;
		}
		const action = this.takeEscapeRepeatAction();
		if (action === "tree") {
			void this.showTreeSelector();
			return;
		}
		if (action === "clear") {
			this.clearInputBar();
			return;
		}

		this.armEscapeRepeat(this.hasInterruptibleWork() || this.editor.getText().length === 0 ? "tree" : "clear");
		this.interruptOrClearInput();
	}

	private armEscapeRepeat(action: "tree" | "clear"): void {
		this.clearEscapeRepeat();
		this.escapeRepeatAction = action;
		this.escapeRepeatExpiresAt = Date.now() + InteractiveMode.ESCAPE_REPEAT_WINDOW_MS;
		this.escapeRepeatTimer = setTimeout(() => {
			this.clearEscapeRepeat();
		}, InteractiveMode.ESCAPE_REPEAT_WINDOW_MS);
		this.escapeRepeatTimer.unref?.();
	}

	private takeEscapeRepeatAction(): "tree" | "clear" | undefined {
		if (!this.escapeRepeatAction || this.escapeRepeatExpiresAt <= Date.now()) {
			this.clearEscapeRepeat();
			return undefined;
		}
		const action = this.escapeRepeatAction;
		this.clearEscapeRepeat();
		return action;
	}

	private clearEscapeRepeat(): void {
		if (this.escapeRepeatTimer) {
			clearTimeout(this.escapeRepeatTimer);
			this.escapeRepeatTimer = undefined;
		}
		this.escapeRepeatAction = undefined;
		this.escapeRepeatExpiresAt = 0;
	}

	/** The ctrl+c ladder (M04); the instance is made on first use so a bare prototype works too. */
	private getCtrlCLadder(): CtrlCLadder {
		const self = this as unknown as { ctrlCLadder?: CtrlCLadder };
		self.ctrlCLadder ??= new CtrlCLadder();
		return self.ctrlCLadder;
	}

	/**
	 * ctrl+c, one rung per press (M04): cancel the running work and keep the
	 * draft; else clear the prompt into history (↑ restores it); else arm exit
	 * for a second; armed, exit. Presses within a second of an interrupt are
	 * absorbed. Background agents are never stopped by it.
	 */
	private handleCtrlC(): void {
		this.clearEscapeRepeat();
		const step = this.getCtrlCLadder().press("ctrl+c", {
			working: this.hasInterruptibleWork(),
			hasText: this.editor.getText().length > 0,
		});
		switch (step) {
			case "absorb":
				return;
			case "exit":
				void this.shutdown();
				return;
			case "interrupt":
				this.clearCtrlCExitHint();
				this.interruptOrClearInput();
				return;
			case "clear":
				this.clearPromptIntoHistory();
				return;
			default:
				this.showCtrlCExitHint();
		}
	}

	private handleInterruptKey(): void {
		this.clearEscapeRepeat();
		this.interruptOrClearInput();
	}

	/** Rung 2: the draft goes into prompt history, so ↑ brings it back. */
	private clearPromptIntoHistory(): void {
		const text = this.editor.getExpandedText?.() ?? this.editor.getText();
		this.editor.addToHistory?.(text);
		this.clearInputBar();
		this.showStatus(`input cleared · ${keyText("tui.editor.cursorUp") || "up"} brings it back`);
	}

	private interruptOrClearInput(): void {
		this.traceUploadAllAbortController?.abort(new Error("Trace upload cancelled"));
		if (this.sideQuestionEvent?.status === "running") {
			this.abortSideQuestion(this.sideQuestionEvent.id, true);
		}
		if (this.getRetryAttempt() > 0) {
			void this.agentConnection.abortRetry();
		}
		if (this.isAgentCompacting()) {
			void this.agentConnection.abortCompaction();
			void this.agentConnection.abortBranchSummary();
		}
		if (this.isBashRunning()) {
			void this.agentConnection.abortBash();
		}
		if (this.isAgentStreaming()) {
			// The queue is preserved server-side; draining resumes on the next
			// submit or queued-message edit.
			void this.agentConnection.abort().catch((error) => {
				this.showError(error instanceof Error ? error.message : String(error));
			});
		}
	}

	private showCtrlCExitHint(): void {
		if (this.ctrlCExitHintTimer) {
			clearTimeout(this.ctrlCExitHintTimer);
		}
		this.ctrlCExitHintExpiresAt = Date.now() + InteractiveMode.EXIT_HINT_DURATION_MS;
		this.ctrlCExitHintTimer = setTimeout(() => {
			this.ctrlCExitHintTimer = undefined;
			if (!this.isCtrlCExitHintVisible()) {
				this.ctrlCExitHintExpiresAt = 0;
				this.subagentSummaryLine.invalidate();
				this.ui.requestRender();
			}
		}, InteractiveMode.EXIT_HINT_DURATION_MS);
		this.ctrlCExitHintTimer.unref?.();
		this.subagentSummaryLine.invalidate();
		this.ui.requestRender();
	}

	private clearCtrlCExitHint(options: { render?: boolean } = {}): void {
		// Any other key disarms exit, not just the hint.
		(this as unknown as { ctrlCLadder?: CtrlCLadder }).ctrlCLadder?.disarm();
		if (!this.ctrlCExitHintTimer && this.ctrlCExitHintExpiresAt === 0) {
			return;
		}
		if (this.ctrlCExitHintTimer) {
			clearTimeout(this.ctrlCExitHintTimer);
			this.ctrlCExitHintTimer = undefined;
		}
		this.ctrlCExitHintExpiresAt = 0;
		if (options.render !== false) {
			this.subagentSummaryLine.invalidate();
			this.ui.requestRender();
		}
	}

	private isCtrlCExitHintVisible(): boolean {
		return this.ctrlCExitHintExpiresAt > Date.now();
	}

	private handleCtrlD(): void {
		void this.shutdown();
	}

	/**
	 * Gracefully shutdown the agent.
	 * Stops the TUI before emitting shutdown events so extension UI cleanup cannot
	 * repaint the final frame while the process is exiting.
	 */
	private isShuttingDown = false;

	private async shutdown(): Promise<void> {
		if (this.isShuttingDown) return;
		this.isShuttingDown = true;
		this.unregisterSignalHandlers();
		this.clearCtrlCExitHint({ render: false });

		// Drain any in-flight Kitty key release events before stopping.
		// This prevents escape sequences from leaking to the parent shell over slow SSH.
		await this.ui.terminal.drainInput(1000);

		this.stop();
		try {
			await this.agentConnection.dispose();
		} finally {
			await this.options.onShutdown?.();
		}
		// D-72: what this terminal counted and has not sent yet, given its two seconds; the next run sends anything left.
		await flushUsageCountsBeforeExit();
		// Design spec (1 Nov 2026, §7, M04, T11): the shell is told only what the boards draw. The "Resume this session
		// with: relay --resume <id>" line is drawn on none of them, so it is no longer printed (`/resume` and
		// `relay --resume` still work); and after T11's "Detached. …" note the ladder's words are not said again.
		// M04, rung 4: the screen closes, background agents keep running, and the shell is told so.
		const agents = detachNoteGivenOnExit() ? 0 : runningAgents(this.taskBoard?.views);
		for (const line of exitLines(agents, {
			dim: (text) => theme.fg("muted", text),
			bright: (text) => theme.bold(theme.fg("text", text)),
		})) {
			console.log(line);
		}
		process.exit(0);
	}

	/**
	 * Tear down the session's terminal UI before handing the terminal back to the
	 * agents view. Drains in-flight Kitty/SSH key-release sequences so they don't
	 * leak into the parent UI, then stops the renderer and theme watcher. Safe to
	 * call from a crash path too; idempotent via stop().
	 */
	async teardownSessionUi(options: { preserveAltScreen?: boolean } = {}): Promise<void> {
		await this.ui.terminal.drainInput(1000).catch(() => undefined);
		this.releasePromptStashSession();
		this.stop({ preserveAltScreen: options.preserveAltScreen });
		stopThemeWatcher();
	}

	private handleAgentsBack(): boolean {
		if (this.editor.getText().trim()) {
			return false;
		}
		if (!this.options.returnToAgentsView) {
			void this.requestAgentsView();
			return true;
		}
		void this.returnToAgentsView();
		return true;
	}

	private async requestAgentsView(): Promise<void> {
		if (!this.options.returnToAgentsView) {
			this.showStatus("The agents view needs the daemon; start without --no-daemon to browse sessions");
			return;
		}
		await this.returnToAgentsView();
	}

	private async returnToAgentsView(request: InteractiveModeRunResult["type"] = "agents_view"): Promise<void> {
		if (this.isShuttingDown || this.agentsViewRequest) return;
		this.stashDraftForAgentsView();
		this.agentsViewRequest = request;
		this.isShuttingDown = true;
		this.unregisterSignalHandlers();

		await this.teardownSessionUi({ preserveAltScreen: true });
		let handoffComplete = false;
		try {
			try {
				await this.agentConnection.dispose();
			} finally {
				await this.options.onShutdown?.();
				this.onInputCallback?.(undefined);
				handoffComplete = true;
			}
		} finally {
			if (!handoffComplete) {
				this.ui.terminal.leaveAltScreen();
				this.ui.terminal.showCursor();
			}
		}
	}

	private emergencyTerminalExit(): never {
		this.isShuttingDown = true;
		this.savePromptDraftNow();
		this.unregisterSignalHandlers();
		killTrackedDetachedChildren();
		// The terminal is gone. Do not run normal shutdown because TUI and
		// extension cleanup can write restore sequences and re-trigger EIO.
		process.exit(129);
	}

	/**
	 * Check if shutdown was requested and perform shutdown if so.
	 */
	private async checkShutdownRequested(): Promise<void> {
		if (!this.shutdownRequested) return;
		await this.shutdown();
	}

	private registerSignalHandlers(): void {
		this.unregisterSignalHandlers();

		const signals: NodeJS.Signals[] = ["SIGTERM"];
		if (process.platform !== "win32") {
			signals.push("SIGHUP");
		}

		for (const signal of signals) {
			const handler = () => {
				if (signal === "SIGHUP") {
					this.emergencyTerminalExit();
				}
				killTrackedDetachedChildren();
				void this.shutdown();
			};
			process.prependListener(signal, handler);
			this.signalCleanupHandlers.push(() => process.off(signal, handler));
		}

		const terminalErrorHandler = (error: Error) => {
			if (isDeadTerminalError(error)) {
				this.emergencyTerminalExit();
			}
			throw error;
		};
		process.stdout.on("error", terminalErrorHandler);
		process.stderr.on("error", terminalErrorHandler);
		this.signalCleanupHandlers.push(() => process.stdout.off("error", terminalErrorHandler));
		this.signalCleanupHandlers.push(() => process.stderr.off("error", terminalErrorHandler));
	}

	private unregisterSignalHandlers(): void {
		for (const cleanup of this.signalCleanupHandlers) {
			cleanup();
		}
		this.signalCleanupHandlers = [];
	}

	private handleCtrlZ(): void {
		if (process.platform === "win32") {
			this.showStatus("Suspend to background is not supported on Windows");
			return;
		}

		// Keep the event loop alive while suspended. Without this, stopping the TUI
		// can leave Node with no ref'ed handles, causing the process to exit on fg
		// before the SIGCONT handler gets a chance to restore the terminal.
		const suspendKeepAlive = setInterval(() => {}, 2 ** 30);

		// Ignore SIGINT while suspended so Ctrl+C in the terminal does not
		// kill the backgrounded process. The handler is removed on resume.
		const ignoreSigint = () => {};
		process.on("SIGINT", ignoreSigint);

		// Set up handler to restore TUI when resumed
		process.once("SIGCONT", () => {
			clearInterval(suspendKeepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			this.ui.start();
			// ui.stop() left the alt screen before suspending; re-enter it
			if (this.fullscreenEnabled) {
				this.applyFullscreen(true);
			}
			this.ui.requestRender(true);
		});

		try {
			// Stop the TUI (restore terminal to normal mode)
			this.ui.stop();

			// Send SIGTSTP to process group (pid=0 means all processes in group)
			process.kill(0, "SIGTSTP");
		} catch (error) {
			clearInterval(suspendKeepAlive);
			process.removeListener("SIGINT", ignoreSigint);
			throw error;
		}
	}

	private async handleFollowUp(): Promise<void> {
		const editorText = this.editor.getText();
		const text = (this.editor.getExpandedText?.() ?? editorText).trim();
		if (this.queueSelection?.isBrowsing && !this.pendingQueueEdit) {
			await this.applyQueueSelection(text, "followUp").catch((error) =>
				this.showError(error instanceof Error ? error.message : String(error)),
			);
			return;
		}
		if (!text || !this.editor.onSubmit) return;

		// Unlike Enter, Alt+Enter does not go through Editor.submitValue(), so
		// capture and clear synchronously before an async/local handler can yield.
		this.pendingSubmittedPromptStash = this.snapshotPromptStash(editorText);
		this.editor.setText("");
		this.submittedInputBehavior = "followUp";
		// onSubmit consumes the behavior flag and bumps the generation synchronously;
		// capture the generation so an older failed submit never clobbers newer
		// typing or submissions.
		const submission = this.editor.onSubmit(text);
		this.submittedInputBehavior = "steer";
		const submissionGeneration = this.inputSubmissionGeneration;
		try {
			await submission;
		} catch (error) {
			if (submissionGeneration === this.inputSubmissionGeneration && this.editor.getText().length === 0) {
				this.editor.setText(text);
			}
			throw error;
		}
	}

	private refreshQueueSelectionAt(
		queue: AgentConnectionQueueState,
		selected: QueueSelectionItem,
		index: number,
	): void {
		const dropped = this.queueSelection.refreshAt(queue, selected.lane, index, selected.text);
		if (dropped !== undefined && this.editor.getText() === selected.text) {
			this.setEditorTextFromQueueSelection(dropped);
		}
	}

	private browseQueueSelection(direction: -1 | 1): void {
		if (this.pendingQueueEdit || this.pendingQueueMove) return;
		const text = this.queueSelection.move(this.getConnectionQueue(), this.editor.getText(), direction);
		if (text === undefined) return;
		this.setEditorTextFromQueueSelection(text);
		this.ui.requestRender();
	}

	/** Serializes queue mutations so rapid keypresses never race each other or use stale indices. */
	private enqueueQueueMutation<T>(run: () => Promise<T>): Promise<T> {
		const next = this.queueMutationChain.then(run, run);
		this.queueMutationChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	private moveQueueSelection(direction: -1 | 1): void {
		if (this.pendingQueueEdit || !this.queueSelection.selected) return;
		const sessionGeneration = this.sessionEventGeneration;
		void this.enqueueQueueMutation(async () => {
			if (sessionGeneration !== this.sessionEventGeneration) return;
			const selected = this.queueSelection.selected;
			if (!selected) return;
			this.pendingQueueMove = true;
			const actionsBefore = this.connectionState?.sessionActions;
			try {
				const status = await this.agentConnection.mutateQueuedMessage(
					selected.lane,
					selected.index,
					selected.text,
					{
						type: "move",
						direction,
					},
				);
				if (sessionGeneration !== this.sessionEventGeneration) return;
				await this.sessionEventQueue;
				if (sessionGeneration !== this.sessionEventGeneration) return;
				// The move's event can land after the response; mirror it locally (events assign a fresh sessionActions).
				if (status === "applied" && actionsBefore && this.connectionState?.sessionActions === actionsBefore) {
					const queue = this.getConnectionQueue();
					const lane = queue[selected.lane];
					const target = selected.index + direction;
					if (lane[selected.index] === selected.text && target >= 0 && target < lane.length) {
						[lane[selected.index], lane[target]] = [lane[target] as string, selected.text];
						this.patchConnectionState({
							sessionActions: { ...actionsBefore, steering: queue.steering, followUps: queue.followUp },
						});
						this.updatePendingMessagesDisplay();
					}
				}
				this.refreshQueueSelectionAt(
					this.getConnectionQueue(),
					selected,
					status === "applied" ? selected.index + direction : selected.index,
				);
				if (status === "applied") this.ui.requestRender();
				else if (status === "unsupported") this.showStatus("Queue editing requires a newer daemon");
				else this.showStatus("Queue changed; reorder not applied");
			} finally {
				this.pendingQueueMove = false;
			}
		}).catch((error) => {
			if (sessionGeneration === this.sessionEventGeneration) {
				this.refreshQueueSelectionFromState();
				this.showError(error instanceof Error ? error.message : String(error));
			}
		});
	}

	/**
	 * Applies the edited text to the selected queued message. Returns true when
	 * the submission was consumed (the caller must not treat it as a new prompt).
	 * Empty text deletes; otherwise replaces, moving the item to `targetLane`.
	 */
	private applyQueueSelection(text: string, targetLane: "steering" | "followUp"): Promise<boolean> {
		if (this.pendingQueueEdit || !this.queueSelection.selected) return Promise.resolve(false);
		const pendingQueueEdit = Symbol("pending-queue-edit");
		this.pendingQueueEdit = pendingQueueEdit;
		const sessionGeneration = this.sessionEventGeneration;
		const submissionGeneration = this.inputSubmissionGeneration;
		const trimmed = text.trim();
		const mutation =
			trimmed.length === 0
				? ({ type: "delete" } as const)
				: ({
						type: "replace",
						text: trimmed,
						images: this.collectQueueReplaceImages(trimmed),
						lane: targetLane,
					} as const);
		const editorTextBefore = this.editor.getText();
		const discardStaleSelection = (): boolean => {
			if (sessionGeneration === this.sessionEventGeneration) return false;
			if (this.pendingQueueEdit === pendingQueueEdit) {
				this.pendingQueueEdit = undefined;
				this.queueSelection.reset();
				if (submissionGeneration === this.inputSubmissionGeneration && this.editor.getText() === editorTextBefore) {
					this.setEditorTextFromQueueSelection("");
				}
				this.ui.requestRender();
			}
			return true;
		};
		return this.enqueueQueueMutation(async () => {
			if (discardStaleSelection()) return true;
			const selected = this.queueSelection.selected;
			let status: AgentConnectionQueuedMessageMutationStatus;
			if (selected) {
				try {
					status = await this.agentConnection.mutateQueuedMessage(
						selected.lane,
						selected.index,
						selected.text,
						mutation,
					);
				} catch (error) {
					if (discardStaleSelection()) return true;
					// The editor was already cleared by Enter; restore the edit before surfacing the error.
					const editorUntouched =
						submissionGeneration === this.inputSubmissionGeneration && this.editor.getText() === editorTextBefore;
					if (editorUntouched) {
						this.setEditorTextFromQueueSelection(text);
					}
					if (!this.queueSelection.isBrowsing) {
						this.queueSelection.replaceDraft(editorUntouched ? text : this.editor.getText());
					}
					throw error;
				}
			} else {
				status = "rejected";
			}
			if (discardStaleSelection()) return true;
			const editorUntouched =
				submissionGeneration === this.inputSubmissionGeneration && this.editor.getText() === editorTextBefore;
			if (status === "applied") {
				if (trimmed) this.editor.addToHistory?.(trimmed);
				const draft = this.queueSelection.reset();
				if (editorUntouched) this.setEditorTextFromQueueSelection(draft);
			} else {
				// Enter submissions clear the editor before onSubmit runs; restore the
				// edit so a failed mutation never swallows it.
				if (editorUntouched) this.setEditorTextFromQueueSelection(text);
				if (!this.queueSelection.isBrowsing) {
					this.queueSelection.replaceDraft(editorUntouched ? text : this.editor.getText());
				}
				if (status === "invalid")
					this.showStatus("Edited command is not a valid session command; edit kept in the editor");
				else if (status === "unsupported") this.showStatus("Queue editing requires a newer daemon");
				else this.showStatus("Queue changed; edit kept in the editor");
			}
			this.updatePendingMessagesDisplay();
			this.ui.requestRender();
			return true;
		}).finally(() => {
			if (this.pendingQueueEdit === pendingQueueEdit) {
				this.pendingQueueEdit = undefined;
				// Queue events were not reconciled while the edit was pending; drop a now-stale selection.
				this.refreshQueueSelectionFromState();
			}
		});
	}

	/**
	 * Images for a queue replace: undefined preserves the server's images (some
	 * markers cannot be resolved by this client), [] clears, a list replaces.
	 */
	private collectQueueReplaceImages(text: string): ImageContent[] | undefined {
		const markers = [...new Set(imageMarkerIds(text))];
		if (markers.length === 0) return [];
		const resolved = markers.map((markerId) => this.pastedImages.get(markerId));
		return resolved.every((image) => image !== undefined)
			? resolved.map((image) => ({ ...(image as ImageContent) }))
			: undefined;
	}

	private setEditorTextFromQueueSelection(text: string): void {
		this.isApplyingQueueSelectionText = true;
		try {
			this.editor.setText(text);
		} finally {
			this.isApplyingQueueSelectionText = false;
		}
	}

	private getQueueSelectionHeader(): string | undefined {
		const selected = this.queueSelection.selected;
		if (!selected) return undefined;
		const lane = selected.lane === "steering" ? "steering" : "follow-up";
		const older = this.getAppKeyDisplay("app.message.navigateOlder");
		const newer = this.getAppKeyDisplay("app.message.navigateNewer");
		const earlier = this.getAppKeyDisplay("app.message.moveEarlier");
		const later = this.getAppKeyDisplay("app.message.moveLater");
		const queue = this.getAppKeyDisplay("app.message.followUp");
		return theme.fg(
			"dim",
			`${lane} ${selected.index + 1} · ${older}/${newer} browse · ${earlier}/${later} reorder · enter steers · ${queue} queues · empty deletes`,
		);
	}

	private updateEditorBorderColor(): void {
		const editorTheme = this.editor === this.defaultEditor ? getPromptEditorTheme() : getEditorTheme();
		this.editor.borderColor = editorTheme.borderColor;
		this.editor.backgroundColor = editorTheme.backgroundColor;
		this.ui.requestRender();
	}

	private getPromptContextContainers(): Container[] {
		return [
			this.recapContainer,
			this.featureHintContainer,
			this.queuedMessagesContainer,
			this.sideQuestionContainer,
			this.spendGateContainer,
		];
	}

	private getPromptDockComponents(): Component[] {
		return [this.editorContainer, this.subagentSummaryLine, this.footerSlot];
	}

	/** Enter or leave fullscreen rendering without touching the persisted setting. */
	private applyFullscreen(enabled: boolean): void {
		if (enabled) {
			if (!process.stdout.isTTY) return;
			this.ui.enterFullscreen({
				scroll: [
					this.headerContainer,
					this.mainViewContainer,
					this.widgetContainerAbove,
					...this.getPromptContextContainers(),
					this.widgetContainerBelow,
				],
				dock: this.promptDock,
				mouse: this.settingsManager.getFullscreenMouse(),
			});
		} else {
			this.ui.exitFullscreen();
		}
	}

	private setFullscreenMode(enabled: boolean): void {
		if (enabled && !process.stdout.isTTY) {
			this.settingsManager.setFullscreen(enabled);
			this.fullscreenEnabled = false;
			this.showStatus("Fullscreen rendering requires an interactive terminal");
			return;
		}
		if (this.chatScreen) {
			const result = this.chatScreen.setScreen(enabled ? "fullscreen" : "inline");
			this.fullscreenEnabled = this.chatScreen.mode === "fullscreen";
			if (result.error) {
				this.showError(result.text);
				return;
			}
		} else {
			this.settingsManager.setFullscreen(enabled);
			this.fullscreenEnabled = enabled;
			this.applyFullscreen(enabled);
		}
		const followKey = this.getEditorKeyDisplay("tui.viewport.follow");
		this.showStatus(
			enabled
				? `Fullscreen rendering on — wheel/pageUp scroll, ${followKey} follows output`
				: "Fullscreen rendering off",
		);
	}

	private toggleToolOutputExpansion(): void {
		this.setToolsExpanded(!this.toolOutputExpanded);
	}

	private toggleAgentMessageExpansion(): void {
		this.agentMessagesExpanded = !this.agentMessagesExpanded;
		this.applyChatExpansion();
	}

	private toggleEditDiffExpansion(): void {
		this.editDiffsExpanded = !this.editDiffsExpanded;
		this.applyChatExpansion();
	}

	private setToolsExpanded(expanded: boolean): void {
		this.toolOutputExpanded = expanded;
		this.applyChatExpansion();
	}

	/** Expansion state for a chat component: agent messages toggle separately from tools. */
	/**
	 * Collapse the turn that just ended into one row.
	 *
	 * Only turns that called tools fold: the agent loop stops when the model
	 * stops asking for them, so a turn without tool calls is the answer, and
	 * folding it would replace the reply with a summary of itself.
	 */
	private foldFinishedTurn(message: AgentMessage, changes: readonly FileChangeSummary[], durationMs: number): void {
		const startIndex = this.turnFoldStartIndex;
		this.turnFoldStartIndex = undefined;
		if (startIndex === undefined || message.role !== "assistant") return;
		const toolCalls = message.content.filter(
			(content): content is Extract<typeof content, { type: "toolCall" }> => content.type === "toolCall",
		);
		if (toolCalls.length === 0) return;
		const text = message.content
			.filter((content): content is Extract<typeof content, { type: "text" }> => content.type === "text")
			.map((content) => content.text)
			.join("\n");
		this.wrapChatTailInFold(startIndex, {
			label: summarizeTurnLabel(text, toolCalls, changes, { cwd: this.getCurrentCwd() }),
			toolCount: toolCalls.length,
			fileCount: changes.length,
			durationMs,
		});
	}

	/**
	 * Move the chat container's tail into a fold.
	 *
	 * Tail-only, so this is remove-then-add rather than a splice the container
	 * has no API for. A turn is always the newest thing in the transcript when
	 * it ends, which is what makes that safe.
	 */
	private wrapChatTailInFold(startIndex: number, stats: TurnFoldStats): void {
		const children = this.chatContainer.children;
		if (startIndex < 0 || startIndex >= children.length) return;
		const tail = children.slice(startIndex);
		for (const child of tail) this.chatContainer.removeChild(child);
		// The expand key is said once, on the transcript's first folded row (TUI craft spec §6).
		const firstFold = !this.chatContainer.children.some((child) => child instanceof TurnFoldComponent);
		const fold = new TurnFoldComponent({ ...stats, showHint: firstFold }, this.turnsFolded);
		for (const child of tail) fold.addChild(child);
		this.chatContainer.addChild(fold);
	}

	private toggleTurnFolds(): void {
		this.turnsFolded = !this.turnsFolded;
		for (const child of this.chatContainer.children) {
			if (child instanceof TurnFoldComponent) child.setFolded(this.turnsFolded);
		}
		this.applyChatExpansion();
	}

	private expansionStateFor(component: unknown): boolean {
		return component instanceof AgentMessageComponent ? this.agentMessagesExpanded : this.toolOutputExpanded;
	}

	private applyChatExpansion(): void {
		const activeHeader = this.customHeader ?? this.builtInHeader;
		if (isExpandable(activeHeader)) {
			activeHeader.setExpanded(this.toolOutputExpanded);
		}
		for (const child of flattenExpandableChildren(this.chatContainer.children)) {
			if (isExpandable(child)) {
				child.setExpanded(this.expansionStateFor(child));
			}
			if (hasAgentMessagesExpansion(child)) {
				child.setAgentMessagesExpanded(this.agentMessagesExpanded);
			}
			if (hasEditDiffsExpansion(child)) {
				child.setEditDiffsExpanded(this.editDiffsExpanded);
			}
		}
		// Expanding/collapsing changes blocks above the viewport, which would
		// otherwise force a full redraw that scrolls to the top and replays the
		// whole transcript. Keep the user anchored at their current position.
		// Fullscreen frames have no scrollback to preserve.
		if (this.ui.isFullscreen()) {
			this.ui.requestRender();
		} else {
			this.ui.requestRenderPreservingViewport();
		}
	}

	/** Ctrl+T: the full thinking, or none (spec tweak 3). The one-line recap stays a choice in /settings. */
	private toggleThinkingBlockVisibility(): void {
		this.applyThinkingDisplay(this.thinkingDisplay === "expanded" ? "hidden" : "expanded");
	}

	private applyThinkingDisplay(mode: ThinkingDisplay): void {
		this.thinkingDisplay = mode;
		this.settingsManager.setThinkingDisplay(mode);

		void (async () => {
			// Rebuild chat from session messages
			await this.rebuildChatFromMessages();

			// If streaming, re-add the streaming component with updated visibility and re-render
			if (this.streamingComponent && this.streamingMessage) {
				this.streamingComponent.setThinkingDisplay(mode);
				this.streamingComponent.updateContent(this.streamingMessage);
				this.chatContainer.addChild(this.streamingComponent);
			}

			this.showStatus(
				mode === "expanded"
					? "Showing the thinking"
					: mode === "hidden"
						? "Thinking hidden"
						: "Thinking as one line",
			);
		})().catch((error) => {
			this.showError(error instanceof Error ? error.message : String(error));
		});
	}

	private openExternalEditor(): void {
		// Determine editor (respect $VISUAL, then $EDITOR)
		const editorCmd = process.env.VISUAL || process.env.EDITOR;
		if (!editorCmd) {
			this.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			return;
		}

		const currentText = this.editor.getExpandedText?.() ?? this.editor.getText();
		const tmpFile = path.join(os.tmpdir(), `pi-editor-${Date.now()}.pi.md`);

		try {
			// Write current content to temp file
			fs.writeFileSync(tmpFile, currentText, "utf-8");

			// Stop TUI to release terminal
			this.ui.stop();

			// Split by space to support editor arguments (e.g., "code --wait")
			const [editor, ...editorArgs] = editorCmd.split(" ");

			// Spawn editor synchronously with inherited stdio for interactive editing
			const result = spawnSync(editor, [...editorArgs, tmpFile], {
				stdio: "inherit",
				shell: process.platform === "win32",
			});

			// On successful exit (status 0), replace editor content
			if (result.status === 0) {
				const newContent = fs.readFileSync(tmpFile, "utf-8").replace(/\n$/, "");
				this.editor.setText(newContent);
			}
			// On non-zero exit, keep original text (no action needed)
		} finally {
			// Clean up temp file
			try {
				fs.unlinkSync(tmpFile);
			} catch {
				// Ignore cleanup errors
			}

			// Restart TUI
			this.ui.start();
			// ui.stop() left fullscreen so the editor got a clean terminal
			if (this.fullscreenEnabled) {
				this.applyFullscreen(true);
			}
			// Force full re-render since external editor uses alternate screen
			this.ui.requestRender(true);
		}
	}

	private clearInputBar(): void {
		this.clearEscapeRepeat();
		this.clearCtrlCExitHint({ render: false });
		// Leaving browse mode restores the stashed draft instead of arming an
		// accidental empty-submit delete of the selected queued message.
		this.editor.setText(this.queueSelection.hasDraft ? this.queueSelection.reset() : "");
		this.ui.requestRender();
	}

	showError(errorMessage: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("error", errorLine(errorMessage)), 1, 0));
		this.ui.requestRender();
	}

	showWarning(warningMessage: string): void {
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("warning", `⚠ ${warningMessage}`), 1, 0));
		this.ui.requestRender();
	}

	/** The switch-off list's line for this version, once per session, and a list that could not be trusted (D-80). */
	private showWithdrawn(withdrawn: WithdrawnCheck): void {
		const entry = this.withdrawnShown ? undefined : withdrawn.entry;
		if (entry) {
			this.withdrawnShown = true;
			this.chatContainer.addChild(new Text(formatWithdrawnNotice(this.version, entry), 1, 0));
		}
		if (withdrawn.warning) {
			this.chatContainer.addChild(new Text(formatWithdrawnListWarning(withdrawn.warning), 1, 0));
		}
		if (entry || withdrawn.warning) this.ui.requestRender();
	}

	showNewVersionNotification(newVersion: string): void {
		this.chatContainer.addChild(new Text(formatUpdateAvailableNotice(newVersion), 1, 0));
		this.ui.requestRender();
	}

	showPackageUpdateNotification(packages: string[]): void {
		this.chatContainer.addChild(new Text(formatPackageUpdateNotice(packages), 1, 0));
		this.ui.requestRender();
	}

	private getAllQueuedMessages(): { steering: string[]; followUp: string[] } {
		return this.getConnectionQueue();
	}

	private updatePendingMessagesDisplay(): void {
		// pendingMessagesContainer holds only in-flight bash output for the current
		// turn, so it stays above the execution indicator. clear() detaches the
		// components but they stay tracked in pendingBashComponents until flushed.
		this.pendingMessagesContainer.clear();
		for (const component of this.pendingBashComponents) {
			this.pendingMessagesContainer.addChild(component);
		}
		// Queued steering/follow-up previews are future turns, so they render in
		// their own container below the execution indicator and recap.
		this.queuedMessagesContainer.clear();
		const { steering: steeringMessages, followUp: followUpMessages } = this.getAllQueuedMessages();
		const hasQueuedMessages = steeringMessages.length > 0 || followUpMessages.length > 0;
		if (hasQueuedMessages) {
			this.queuedMessagesContainer.addChild(new Spacer(1));
			for (const message of steeringMessages) {
				const text = styleQueuedMessagePreview(message, "Steering", (name) => this.isRecognizedSlashCommand(name));
				this.queuedMessagesContainer.addChild(new TruncatedText(text, 1, 0));
			}
			for (const message of followUpMessages) {
				const text = styleQueuedMessagePreview(message, "Follow-up", (name) => this.isRecognizedSlashCommand(name));
				this.queuedMessagesContainer.addChild(new TruncatedText(text, 1, 0));
			}
			const dequeueHint = this.getAppKeyDisplay("app.message.navigateOlder");
			const hintText = theme.fg("dim", `╰─ ${dequeueHint} to browse and edit queued messages`);
			this.queuedMessagesContainer.addChild(new TruncatedText(hintText, 1, 0));
		}
		if (hasQueuedMessages && !this.featureHintSuppressedByQueue) {
			this.featureHintSuppressedByQueue = true;
			this.clearFeatureHintPresentation();
		} else if (!hasQueuedMessages && this.featureHintSuppressedByQueue) {
			this.featureHintSuppressedByQueue = false;
			this.resumeFeatureHintPresentation();
		}
	}

	private flushPendingBashComponents(): void {
		for (const component of this.pendingBashComponents) {
			this.pendingMessagesContainer.removeChild(component);
			this.chatContainer.addChild(component);
		}
		this.pendingBashComponents = [];
	}

	/**
	 * Shows a selector component in place of the editor.
	 * @param create Factory that receives a `done` callback and returns the component and focus target
	 */
	private showSelector(create: (done: () => void) => { component: Component; focus: Component }): void {
		const done = () => {
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
		};
		const { component, focus } = create(done);
		this.editorContainer.clear();
		this.editorContainer.addChild(component);
		this.ui.setFocus(focus);
		this.ui.requestRender();
	}

	/**
	 * First run drawn inline (O03): in the terminal's own flow, under the installer's answered block or the shell's
	 * `relay`, in place of the chat (its header, prompt and status line come back when first run ends). Nothing is
	 * cleared and nothing is padded to the screen's height. When first run finishes, what its finished steps kept stays
	 * above the chat, as the terminal's history (O09), unless `keep` says otherwise.
	 */
	private showInlineFirstRun(
		menu: OnboardingMenuComponent,
		keep: () => boolean,
	): Pick<OverlayHandle, "hide" | "focus"> {
		const chat = [...this.ui.children];
		this.ui.clear();
		this.ui.addChild(menu);
		this.ui.setFocus(menu);
		this.ui.requestRender();
		let shown = true;
		return {
			hide: () => {
				if (!shown) return;
				shown = false;
				this.ui.clear();
				const kept = keep() ? menu.getHistory() : [];
				if (kept.length > 0) this.ui.addChild(new Text(kept.join("\n"), 0, 0));
				for (const child of chat) this.ui.addChild(child);
				if (this.ui.hasOverlay() === false) this.focusEditor();
				this.ui.requestRender();
			},
			focus: () => {
				if (shown) this.ui.setFocus(menu);
			},
		};
	}

	private showFullPaneOverlay(component: Component, options: number | FullPaneOverlayOptions = 80): OverlayHandle {
		return showFullPaneOverlay(this.ui, component, options);
	}

	private async showSettingsSelector(): Promise<void> {
		let state: AgentConnectionState;
		try {
			state = await this.agentConnection.getState();
			this.applyConnectionStateSnapshot(state);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		// The spending limit (D-81, amended 24 Oct 2026): first run sets it without asking; here is where it changes.
		const spendPolicy = await readOrgPolicy().catch(() => undefined);
		this.showSelector((done) => {
			const selector = new SettingsSelectorComponent(
				{
					autoCompact: state.autoCompactionEnabled,
					idleEvictionMinutes: this.settingsManager.getIdleEvictionMinutes(),
					showImages: this.settingsManager.getShowImages(),
					autoResizeImages: this.settingsManager.getImageAutoResize(),
					blockImages: this.settingsManager.getBlockImages(),
					enableSkillCommands: this.settingsManager.getEnableSkillCommands(),
					enableBuiltinSkills: this.settingsManager.getEnableBuiltinSkills(),
					steeringMode: state.steeringMode,
					followUpMode: state.followUpMode,
					transport: this.settingsManager.getTransport(),
					thinkingLevel: state.thinkingLevel,
					availableThinkingLevels: state.availableThinkingLevels,
					currentTheme: this.settingsManager.getTheme() || "relay",
					availableThemes: getAvailableThemes(),
					thinkingDisplay: this.thinkingDisplay,
					mermaidRenderingMode: this.settingsManager.getMermaidRenderingMode(),
					treeFilterMode: this.settingsManager.getTreeFilterMode(),
					showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
					editorPaddingX: this.settingsManager.getEditorPaddingX(),
					autocompleteMaxVisible: this.settingsManager.getAutocompleteMaxVisible(),
					quietStartup: this.settingsManager.getQuietStartup(),
					clearOnShrink: this.settingsManager.getClearOnShrink(),
					showTerminalProgress: this.settingsManager.getShowTerminalProgress(),
					fullscreen: this.fullscreenEnabled,
					warnings: this.settingsManager.getWarnings(),
					...(spendPolicy ? { spendCapPerTaskUsd: spendPolicy.maxUsdPerTask ?? null } : {}),
				},
				{
					onSpendCapChange: (perTaskUsd) => {
						void this.setSpendCap(perTaskUsd);
					},
					onAutoCompactChange: (enabled) => {
						this.patchConnectionState({ autoCompactionEnabled: enabled });
						void this.agentConnection.setAutoCompactionEnabled(enabled).catch((error) => {
							this.showError(error instanceof Error ? error.message : String(error));
						});
						this.footer.setAutoCompactEnabled(enabled);
					},
					onIdleEvictionMinutesChange: (value) => {
						this.settingsManager.setIdleEvictionMinutes(value);
					},
					onShowImagesChange: (enabled) => {
						this.settingsManager.setShowImages(enabled);
						for (const child of this.chatContainer.children) {
							if (child instanceof ToolExecutionComponent) {
								child.setShowImages(enabled);
							}
						}
					},
					onAutoResizeImagesChange: (enabled) => {
						this.settingsManager.setImageAutoResize(enabled);
					},
					onBlockImagesChange: (blocked) => {
						this.settingsManager.setBlockImages(blocked);
					},
					onEnableSkillCommandsChange: (enabled) => {
						this.settingsManager.setEnableSkillCommands(enabled);
						this.setupAutocompleteProvider();
					},
					onEnableBuiltinSkillsChange: (enabled) => {
						this.settingsManager.setEnableBuiltinSkills(enabled);
						void this.handleReloadCommand();
					},
					onSteeringModeChange: (mode) => {
						this.patchConnectionState({ steeringMode: mode });
						void this.agentConnection.setSteeringMode(mode).catch((error) => {
							this.showError(error instanceof Error ? error.message : String(error));
						});
					},
					onFollowUpModeChange: (mode) => {
						this.patchConnectionState({ followUpMode: mode });
						void this.agentConnection.setFollowUpMode(mode).catch((error) => {
							this.showError(error instanceof Error ? error.message : String(error));
						});
					},
					onTransportChange: (transport) => {
						void this.agentConnection.setTransport(transport).catch((error) => {
							this.showError(error instanceof Error ? error.message : String(error));
						});
					},
					onThinkingLevelChange: (level) => {
						void this.agentConnection
							.setThinkingLevel(level)
							.then(() => {
								this.patchConnectionState({ thinkingLevel: level });
								this.footer.invalidate();
								this.updateEditorBorderColor();
							})
							.catch((error) => {
								this.showError(error instanceof Error ? error.message : String(error));
							});
					},
					onThemeChange: (themeName) => {
						const result = setTheme(themeName, true);
						this.settingsManager.setTheme(themeName);
						this.ui.invalidate();
						if (!result.success) {
							this.showError(`Failed to load theme "${themeName}": ${result.error}\nFell back to dark theme.`);
						}
					},
					onThemePreview: (themeName) => {
						const result = setTheme(themeName, true);
						if (result.success) {
							this.ui.invalidate();
							this.ui.requestRender();
						}
					},
					onThinkingDisplayChange: (mode) => {
						this.thinkingDisplay = mode;
						this.settingsManager.setThinkingDisplay(mode);
						for (const child of this.chatContainer.children) {
							if (child instanceof AssistantMessageComponent) {
								child.setThinkingDisplay(mode);
							}
						}
						void this.rebuildChatFromMessages().catch((error) => {
							this.showError(error instanceof Error ? error.message : String(error));
						});
					},
					onMermaidRenderingModeChange: (mode) => {
						this.settingsManager.setMermaidRenderingMode(mode);
						this.chatContainer.invalidate();
						this.ui.requestRender();
					},
					onQuietStartupChange: (enabled) => {
						this.settingsManager.setQuietStartup(enabled);
					},
					onTreeFilterModeChange: (mode) => {
						this.settingsManager.setTreeFilterMode(mode);
					},
					onShowHardwareCursorChange: (enabled) => {
						this.settingsManager.setShowHardwareCursor(enabled);
						this.ui.setShowHardwareCursor(enabled);
					},
					onEditorPaddingXChange: (padding) => {
						this.settingsManager.setEditorPaddingX(padding);
						this.defaultEditor.setPaddingX(padding);
						if (this.editor !== this.defaultEditor && this.editor.setPaddingX !== undefined) {
							this.editor.setPaddingX(padding);
						}
					},
					onAutocompleteMaxVisibleChange: (maxVisible) => {
						this.settingsManager.setAutocompleteMaxVisible(maxVisible);
						this.defaultEditor.setAutocompleteMaxVisible(maxVisible);
						if (this.editor !== this.defaultEditor && this.editor.setAutocompleteMaxVisible !== undefined) {
							this.editor.setAutocompleteMaxVisible(maxVisible);
						}
					},
					onClearOnShrinkChange: (enabled) => {
						this.settingsManager.setClearOnShrink(enabled);
						this.ui.setClearOnShrink(enabled);
					},
					onShowTerminalProgressChange: (enabled) => {
						this.settingsManager.setShowTerminalProgress(enabled);
					},
					onFullscreenChange: (enabled) => {
						this.setFullscreenMode(enabled);
					},
					onWarningsChange: (warnings) => {
						this.settingsManager.setWarnings(warnings);
					},
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
				},
			);
			return { component: selector, focus: selector.getSettingsList() };
		});
	}

	private async handleModelCommand(searchTerm?: string): Promise<void> {
		if (!searchTerm) {
			this.showModelSelector();
			return;
		}

		const model = await this.findExactModelMatch(searchTerm);
		const listedReason = model ? catalogUnavailableReason(model) : undefined;
		if (model && listedReason) {
			// Listed so a person sees it, but the credential in use cannot run it: say why and stay on the current model.
			this.showError(describeUnavailableModel(model, listedReason));
			return;
		}
		if (model) {
			try {
				const authFlows = this.createAuthFlows();
				const providerOptions = authFlows.getLoginProviderOptions();
				if (!(await this.ensureModelProviderConfigured(model, authFlows, providerOptions))) return;
				await this.completeModelSelection(model);
			} catch (error) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
			return;
		}

		// An older daemon leaves out a model the credential in use cannot run; asked for by name, say why.
		const unavailable = findExactModelReferenceMatch(searchTerm, this.modelRegistry.getAll());
		const reason = unavailable ? this.modelRegistry.getUnavailableReason(unavailable) : undefined;
		if (unavailable && reason) {
			this.showError(describeUnavailableModel(unavailable, reason));
			return;
		}

		this.showModelSelector(searchTerm);
	}

	private async findExactModelMatch(searchTerm: string): Promise<Model<Api> | undefined> {
		const cachedMatch = findExactModelReferenceMatch(searchTerm, this.getCachedModelCandidates());
		if (cachedMatch) {
			return cachedMatch;
		}

		const refreshPromise = this.getModelSelectorRefreshPromise({ force: true });
		if (!refreshPromise) {
			return undefined;
		}

		try {
			return findExactModelReferenceMatch(searchTerm, await refreshPromise);
		} catch {
			return undefined;
		}
	}

	/**
	 * D-119: first run's model when Relay's models are all a person has: auto's chat model (GLM-4.7), set on the session
	 * and marked as auto's (`relayAutoDefault`), so it is never treated as one the person picked by hand.
	 */
	private async useRelayModelsAtFirstRun(): Promise<void> {
		// This window's registry was read before the sign-in: read it again, so it lists Relay's models too (the session
		// may live in the background service, whose own registry the model change refreshes).
		this.modelRegistry.refresh();
		const connection = this.agentConnection;
		const model = await connection.setModel(RELAY_MODELS_PROVIDER, RELAY_MODELS_DEFAULT_SLUG);
		this.settingsManager.setRelayAutoDefault(true);
		const state = await connection.getState();
		this.patchConnectionState({
			model: state.model ?? model,
			serviceTier: state.serviceTier,
			availableThinkingLevels: state.availableThinkingLevels,
		});
		this.footer.invalidate();
		this.updateEditorBorderColor();
	}

	private async applySelectedModel(model: AgentConnectionModel): Promise<void> {
		const connection = this.agentConnection;
		const sessionId = this.connectionState?.sessionId;
		await connection.setModel(model.provider, model.id);
		const state = await connection.getState();
		if (
			this.agentConnection !== connection ||
			this.connectionState?.sessionId !== sessionId ||
			(sessionId !== undefined && state.sessionId !== sessionId)
		) {
			return;
		}
		this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
		this.patchConnectionState({
			model: state.model ?? model,
			serviceTier: state.serviceTier,
			availableThinkingLevels: state.availableThinkingLevels,
		});
		this.footer.invalidate();
		this.subagentSummaryLine.invalidate();
		this.updateEditorBorderColor();
		// Rebuild so the /effort argument hint reflects the new model's levels.
		this.setupAutocompleteProvider();
	}

	private async completeModelSelection(model: AgentConnectionModel): Promise<void> {
		this.showStatus(`Switching model: ${model.id}`);
		await this.applySelectedModel(model);
		this.showStatus(`Model: ${model.id}`);
		void this.maybeWarnAboutAnthropicSubscriptionToken(model);
	}

	private async ensureModelProviderConfigured(
		model: AgentConnectionModel,
		authFlows: ProviderAuthFlows,
		providerOptions: ReadonlyArray<AuthSelectorProvider>,
	): Promise<boolean> {
		if (this.isModelProviderConfigured(model)) return true;

		const provider = providerOptions.find(
			(option) => option.id === model.provider && (option.category ?? "provider") === "provider",
		);
		if (!provider) {
			this.showError(`Authentication for ${model.provider} must be configured externally.`);
			return false;
		}

		const result = await authFlows.loginProvider(provider);
		if (result.status !== "success") return false;

		this.invalidateConnectionModels();
		await this.getConnectionAvailableModels();
		if (this.isModelProviderConfigured(model)) return true;

		this.showError(`Authentication completed, but ${model.provider} is still unavailable.`);
		return false;
	}

	private isModelProviderConfigured(model: AgentConnectionModel): boolean {
		return this.connectionConfiguredProviders.has(model.provider) || this.modelRegistry.hasConfiguredAuth(model);
	}

	private applyConnectionModelCatalog(catalog: AgentConnectionModelCatalog): void {
		this.connectionModelCatalog = [...catalog.models];
		this.connectionConfiguredProviders = new Set(catalog.configuredProviders);
	}

	/** What can run now: a configured provider, and not a model the credential in use cannot run. */
	private getAvailableConnectionModels(): AgentConnectionModel[] {
		return this.connectionModelCatalog.filter(
			(model) => this.connectionConfiguredProviders.has(model.provider) && !catalogUnavailableReason(model),
		);
	}

	private async getConnectionAvailableModels(): Promise<AgentConnectionModel[]> {
		const inFlight = this.connectionModelsRefreshInFlight;
		if (inFlight && inFlight.version === this.connectionModelsRefreshVersion) {
			return [...(await inFlight.promise)];
		}

		const version = this.connectionModelsRefreshVersion;
		const promise = this.agentConnection.getModelCatalog().then((catalog) => {
			if (version !== this.connectionModelsRefreshVersion) {
				return this.getAvailableConnectionModels();
			}
			this.applyConnectionModelCatalog(catalog);
			this.connectionModelsFetchedAt = Date.now();
			return this.getAvailableConnectionModels();
		});
		this.connectionModelsRefreshInFlight = { version, promise };

		try {
			return [...(await promise)];
		} finally {
			if (this.connectionModelsRefreshInFlight?.promise === promise) {
				this.connectionModelsRefreshInFlight = undefined;
			}
		}
	}

	private async getConnectionModelCatalog(): Promise<AgentConnectionCatalogModel[]> {
		await this.getConnectionAvailableModels();
		return [...this.connectionModelCatalog];
	}

	private getCachedModelCandidates(): AgentConnectionCatalogModel[] {
		const modelsById = new Map<string, AgentConnectionCatalogModel>();
		for (const scoped of this.getScopedModelState()) {
			modelsById.set(`${scoped.model.provider}/${scoped.model.id}`, scoped.model);
		}
		for (const model of this.connectionModelCatalog) {
			modelsById.set(`${model.provider}/${model.id}`, model);
		}
		return [...modelsById.values()];
	}

	private getModelSelectorRefreshPromise(
		options: { force?: boolean } = {},
	): Promise<AgentConnectionCatalogModel[]> | undefined {
		const refreshCatalog = () => this.getConnectionAvailableModels().then(() => this.getCachedModelCandidates());
		if (this.connectionModelsRefreshInFlight) {
			return refreshCatalog();
		}
		if (options.force || this.connectionModelsFetchedAt === 0) {
			return refreshCatalog();
		}
		if (Date.now() - this.connectionModelsFetchedAt > MODEL_CATALOG_REFRESH_TTL_MS) {
			return refreshCatalog();
		}
		return undefined;
	}

	private invalidateConnectionModelRefresh(): void {
		this.connectionModelsRefreshVersion++;
		this.connectionModelsRefreshInFlight = undefined;
	}

	private invalidateConnectionModels(): void {
		this.connectionConfiguredProviders = new Set();
		this.connectionModelsFetchedAt = 0;
		this.invalidateConnectionModelRefresh();
	}

	private async refreshConnectionModelsAfterAuthChange(): Promise<void> {
		this.invalidateConnectionModels();
		await this.getConnectionAvailableModels();
	}

	private async getModelCandidates(): Promise<AgentConnectionModel[]> {
		const scopedModels = this.getScopedModelState();
		if (scopedModels.length > 0) {
			return scopedModels.map((scoped) => scoped.model);
		}

		try {
			return await this.getConnectionAvailableModels();
		} catch {
			return [];
		}
	}

	private getScopedModelsFromModelIds(
		enabledIds: readonly string[],
		allModels: readonly AgentConnectionModel[],
	): AgentConnectionState["scopedModels"] {
		const modelsById = new Map(allModels.map((model) => [`${model.provider}/${model.id}`, model]));
		const selectedIds = new Set<string>();
		const scopedModels: AgentConnectionState["scopedModels"] = [];

		for (const id of enabledIds) {
			if (selectedIds.has(id)) {
				continue;
			}

			const model = modelsById.get(id);
			if (!model) {
				continue;
			}

			selectedIds.add(id);
			scopedModels.push({ model });
		}

		return scopedModels;
	}

	private async updateAvailableProviderCount(): Promise<void> {
		const models = await this.getModelCandidates();
		const uniqueProviders = new Set(models.map((m) => m.provider));
		this.footerDataProvider.setAvailableProviderCount(uniqueProviders.size);
	}

	/**
	 * Once, on the first interactive start after the migration deleted the stored Claude Pro/Max sign-in
	 * (claude-plan/migrate.ts): while the Claude plan route is on, one Y/n question with Yes first, naming the Claude plan
	 * when Claude is already signed in here. Yes runs the one-step Claude Pro/Max sign-in, which moves saved
	 * anthropic/<id> choices and this session's model to the plan and says so in one line. No, a failed sign-in or the
	 * route off shows the notice with `relay login claude`. On every other start, a machine signed in to the plan moves
	 * what is left of those choices with one line and no question.
	 */
	private async continueOnClaudePlanAfterSignInRemoval(): Promise<void> {
		if (!takeAnthropicSignInRemovedMoment()) {
			await this.moveSavedChoicesToClaudePlan().catch(() => undefined);
			return;
		}
		const notice = anthropicSignInRemovedNotice();
		if (!isClaudePlanActive({ catalogPath: getModelCatalogCachePath() })) {
			this.showWarning(notice);
			return;
		}
		try {
			const existing = await readExistingClaudePlanLogin({
				executableOverride: this.settingsManager.getClaudeExecutable(),
			});
			if (!(await this.showExtensionConfirm(claudePlanSwitchQuestion(existing), CLAUDE_PLAN_NOTICE))) {
				this.showWarning(notice);
				return;
			}
			const connected = (await this.createAuthFlows().connectClaudePlanConfirmed()).status === "success";
			if (!connected) this.showWarning(notice);
		} catch {
			this.showWarning(notice);
		}
	}

	/**
	 * Right after a Claude Pro/Max sign-in, with no question (auth-flows adoptClaudePlan): saved anthropic/<id> picks
	 * Anthropic cannot run here move to claude-plan/<id>, and a session model that is missing or cannot run becomes the
	 * same model on the plan, else the saved default (moved to the plan, or Claude Sonnet 5.5 when it could not run).
	 */
	private async adoptClaudePlan(): Promise<{ using?: string; moved?: string }> {
		const adoption = adoptClaudePlanModels({
			settings: this.settingsManager,
			registry: this.modelRegistry,
			agentDir: getAgentDir(),
		});
		const available = this.modelRegistry.getAvailable();
		const runs = (model: { provider: string; id: string }) =>
			available.some((candidate) => candidate.provider === model.provider && candidate.id === model.id);
		const current = this.getCurrentModel();
		let using: string | undefined;
		if (!current || !runs(current)) {
			const sameOnPlan =
				current?.provider === "anthropic"
					? available.find((model) => model.provider === CLAUDE_PLAN_PROVIDER && model.id === current.id)
					: undefined;
			// Else the saved default, which the adoption just made runnable (moved to the plan, or Claude Sonnet 5.5).
			const savedDefault = available.find(
				(model) =>
					model.provider === this.settingsManager.getDefaultProvider() &&
					model.id === this.settingsManager.getDefaultModel(),
			);
			const target = sameOnPlan ?? savedDefault ?? pickClaudePlanModel(available);
			if (target) {
				try {
					await this.applySelectedModel(target);
					using = claudePlanModelLabel(target);
				} catch {
					// The session keeps its model; /model switches it.
				}
			}
		}
		await this.settingsManager.flush();
		return {
			...(using ? { using } : {}),
			...(adoption.moved.length > 0 ? { moved: describeClaudePlanSwitchRemap(adoption.moved) } : {}),
		};
	}

	/**
	 * A machine that used Relay's removed Claude sign-in and is signed in to the Claude plan: saved anthropic/<id>
	 * choices move to the plan with one line, as a run without a terminal moves them (migrate.ts
	 * remapAfterClaudePlanSwitch). An earlier no to the old question stands.
	 */
	private async moveSavedChoicesToClaudePlan(): Promise<void> {
		const moved = remapAfterClaudePlanSwitch({
			settings: this.settingsManager,
			authStorage: this.modelRegistry.authStorage,
			agentDir: getAgentDir(),
		});
		if (!moved) return;
		await this.settingsManager.flush();
		// The session started on the old anthropic/<id> pick, which cannot run here: the same model on the plan.
		const current = this.getCurrentModel();
		const available = this.modelRegistry.getAvailable();
		const target =
			current?.provider === "anthropic" &&
			!available.some((model) => model.provider === current.provider && model.id === current.id)
				? available.find((model) => model.provider === CLAUDE_PLAN_PROVIDER && model.id === current.id)
				: undefined;
		if (target) await this.applySelectedModel(target).catch(() => undefined);
		this.showStatus(describeClaudePlanSwitchRemap(moved));
	}

	/** Once per run: the Anthropic key in use is a Claude subscription token, which Anthropic refuses as an API key. */
	private async maybeWarnAboutAnthropicSubscriptionToken(
		model: Model<any> | undefined = this.getCurrentModel(),
	): Promise<void> {
		if (this.anthropicSubscriptionTokenWarningShown) {
			return;
		}
		const warning = await getAnthropicSubscriptionTokenWarning(this.modelRegistry, model);
		if (!warning) {
			return;
		}
		this.anthropicSubscriptionTokenWarningShown = true;
		this.showWarning(warning);
	}

	private getAvailableThinkingLevels(): ThinkingLevel[] {
		const levels = this.connectionState?.availableThinkingLevels ?? [];
		const supportsThinking = levels.length > 0 && !(levels.length === 1 && levels[0] === "off");
		return supportsThinking ? levels : [];
	}

	private getThinkingLevelCompletions(prefix: string): AutocompleteItem[] | null {
		const levels = this.getAvailableThinkingLevels();
		if (levels.length === 0) return null;
		const current = this.connectionState?.thinkingLevel;
		const term = prefix.trim().toLowerCase();
		const matches = term ? levels.filter((level) => level.startsWith(term)) : levels;
		if (matches.length === 0) return null;
		return matches.map((level) => ({
			value: level,
			label: level,
			description:
				level === current ? `${THINKING_LEVEL_DESCRIPTIONS[level]} (current)` : THINKING_LEVEL_DESCRIPTIONS[level],
		}));
	}

	/**
	 * "/model " offers the three verbs and the models at once, so the shortlist
	 * and the thinking level are reachable without knowing their older names.
	 */
	private getModelVerbCompletions(prefix: string): AutocompleteItem[] | null {
		const { word, rest } = splitLeadingWord(prefix);
		if (rest !== undefined) {
			// Decision 20: "/model claude op" completes claude's models; "/model chat …" the chat's.
			if (word === "claude" || word === "codex") return modelTargetCompletions(prefix);
			if (word === "chat") {
				return (
					getModelArgumentCompletions(rest, this.getCachedModelCandidates())?.map((item) => ({
						...item,
						value: `chat ${item.value}`,
					})) ?? null
				);
			}
			if (word === "thinking") return this.getThinkingLevelCompletions(rest);
			if (word === "priority" || word === "shortlist") return null;
			return getModelArgumentCompletions(prefix, this.getCachedModelCandidates());
		}
		const items = [
			...(modelTargetCompletions(prefix) ?? []),
			...(filterVerbCompletions(MODEL_VERB_COMPLETIONS, prefix) ?? []),
			...(getModelArgumentCompletions(prefix, this.getCachedModelCandidates()) ?? []),
		];
		return items.length === 0 ? null : items;
	}

	private getHeartbeatArgumentCompletions(prefix: string): AutocompleteItem[] | null {
		const term = prefix.trim().toLowerCase();
		const filtered = term
			? HEARTBEAT_ARGUMENT_COMPLETIONS.filter(
					(item) => item.value.toLowerCase().startsWith(term) || item.label.toLowerCase().startsWith(term),
				)
			: HEARTBEAT_ARGUMENT_COMPLETIONS;
		return filtered.length === 0 ? null : filtered;
	}

	private currentModelSupportsFastMode(): boolean {
		const model = this.getCurrentModel();
		return model !== undefined && supportsFastMode(model);
	}

	private handleFastCommand(): void {
		const unavailableMessage =
			"Fast mode requires GPT-5.4, GPT-5.5, or GPT-5.6 with ChatGPT or OpenAI API key authentication";
		if (!this.currentModelSupportsFastMode()) {
			this.showStatus(unavailableMessage);
			return;
		}
		const connection = this.agentConnection;
		const sessionId = this.connectionState?.sessionId;
		this.fastModeToggleQueue = this.fastModeToggleQueue
			.then(async () => {
				if (this.agentConnection !== connection || this.connectionState?.sessionId !== sessionId) {
					return;
				}
				if (!this.currentModelSupportsFastMode()) {
					this.showStatus(unavailableMessage);
					return;
				}
				const enabled = this.connectionState?.serviceTier === "priority";
				const serviceTier: ServiceTier = enabled ? "default" : "priority";
				await connection.setServiceTier(serviceTier);
				if (this.agentConnection !== connection || this.connectionState?.sessionId !== sessionId) {
					return;
				}
				const state = await connection.getState();
				if (
					this.agentConnection !== connection ||
					this.connectionState?.sessionId !== sessionId ||
					state.sessionId !== sessionId
				) {
					return;
				}
				this.patchConnectionState({ serviceTier: state.serviceTier });
				this.footer.invalidate();
				this.subagentSummaryLine.invalidate();
				this.showStatus(`Fast mode: ${state.serviceTier === "priority" ? "on" : "off"}`);
			})
			.catch((error) => {
				this.showError(error instanceof Error ? error.message : String(error));
			});
	}

	/**
	 * What /effort says when the chat's model has no levels to set (24 Nov 2026), in place of "Current model does not
	 * support thinking": a Relay model whose reasoning Bedrock does not let a caller set thinks at its own level, and the
	 * line names the Relay models where /effort works.
	 */
	private noThinkingLevelsMessage(): string {
		const model = this.getCurrentModel();
		// The agent's placeholder before any model is chosen is called "unknown" (packages/agent/src/agent.ts).
		if (!model || model.provider === "unknown") {
			return "No chat model yet. Pick one with /model chat; then /effort sets how hard it thinks.";
		}
		if (model.provider === RELAY_MODELS_PROVIDER) {
			const state = relayModelsState({ agentDir: getAgentDir() });
			return relayEffortUnavailableLine(model.id, state.on ? state.models : []);
		}
		return `${model.name || model.id} has no thinking levels, so there is no effort to set. /model chat picks a model that has them.`;
	}

	/** The /model menu's effort row: the chat's level, or that its model has none to set. */
	private effortRowFact(): string {
		const levels = this.getAvailableThinkingLevels();
		if (levels.length === 0) return "fixed for this model · Enter says which models let you choose";
		const current = this.connectionState?.thinkingLevel ?? levels[0];
		return `${current} · how hard the chat's model thinks (${levels.join(", ")}) · also /effort`;
	}

	private handleEffortCommand(arg: string): void {
		const levels = this.getAvailableThinkingLevels();
		if (levels.length === 0) {
			this.showStatus(this.noThinkingLevelsMessage());
			return;
		}
		const requested = arg.trim().toLowerCase();
		if (!requested) {
			this.showThinkingSelector(levels);
			return;
		}
		if (requested === "off" && !levels.includes("off") && levels[0]) {
			this.applyThinkingLevel(levels[0], thinkingOffUnavailableMessage(levels[0]));
			return;
		}
		if (!levels.includes(requested as ThinkingLevel)) {
			this.showError(`Unknown thinking level '${requested}'. Available: ${levels.join(", ")}`);
			return;
		}
		this.applyThinkingLevel(requested as ThinkingLevel);
	}

	private showThinkingSelector(levels: ThinkingLevel[] = this.getAvailableThinkingLevels()): void {
		const currentLevel = this.connectionState?.thinkingLevel ?? levels[0];
		if (!currentLevel) {
			this.showStatus(this.noThinkingLevelsMessage());
			return;
		}
		this.showSelector((done) => {
			const selector = new ThinkingSelectorComponent(
				currentLevel,
				levels,
				(level) => {
					done();
					this.applyThinkingLevel(level);
				},
				() => {
					done();
					this.ui.requestRender();
				},
			);
			return { component: selector, focus: selector.getSelectList() };
		});
	}

	private applyThinkingLevel(level: ThinkingLevel, status = `Thinking level: ${level}`): void {
		void this.agentConnection
			.setThinkingLevel(level)
			.then(() => {
				this.patchConnectionState({ thinkingLevel: level });
				this.footer.invalidate();
				this.updateEditorBorderColor();
				this.showStatus(status);
			})
			.catch((error) => {
				this.showError(error instanceof Error ? error.message : String(error));
			});
	}

	private showModelSelector(initialSearchInput?: string): void {
		void this.options.modelCatalog?.refresh();
		void this.showConfigurationMenu("models", initialSearchInput);
	}

	/**
	 * A downloaded catalogue reaches this list through the connection's registry, which reads the catalogue from disk
	 * whenever it reloads. So when the copy on disk changes, the cached list is dropped and the connection asked again,
	 * which reloads the registry, and a menu that is open shows the new models in place.
	 */
	private watchModelCatalog(): void {
		const catalog = this.options.modelCatalog;
		if (!catalog || this.unsubscribeModelCatalog) return;
		this.unsubscribeModelCatalog = catalog.onChange(() => {
			this.invalidateConnectionModelRefresh();
			this.connectionModelsFetchedAt = 0;
			void this.getConnectionAvailableModels().then(
				() => this.refreshOpenModelList?.(),
				() => undefined,
			);
		});
	}

	private showConfigurationMenu(
		initialTab: ConfigurationMenuTab,
		initialModelSearch?: string,
		options: { device?: boolean } = {},
	): Promise<void> {
		const modelCatalog = this.getCachedModelCandidates();
		// The machine's own reason wins over "asked": it says more about why no browser opens.
		const noBrowser = detectNoBrowser() ?? (options.device ? "asked" : undefined);
		const authFlows = this.createAuthFlows(noBrowser);
		const providerOptions = authFlows.getLoginProviderOptions();

		return new Promise((resolve) => {
			let handle: OverlayHandle | undefined;
			let settled = false;
			let hidden = false;
			let removed = false;
			let menu: ConfigurationMenuComponent;
			const hide = () => {
				if (removed) return;
				removed = true;
				hidden = true;
				handle?.hide();
				this.ui.requestRender();
			};
			const conceal = () => {
				if (hidden || removed) return;
				hidden = true;
				handle?.setHidden(true);
				this.ui.requestRender();
			};
			const show = () => {
				if (!hidden || removed || settled) return;
				hidden = false;
				handle?.setHidden(false);
				handle?.focus();
				this.ui.requestRender();
			};
			const finish = () => {
				if (settled) return;
				settled = true;
				if (this.refreshOpenModelList === updateOpenModelList) this.refreshOpenModelList = undefined;
				hide();
				resolve();
			};
			const updateOpenModelList = () => {
				if (!settled)
					menu.updateModels(
						this.getCurrentModel(),
						this.getCachedModelCandidates(),
						this.connectionConfiguredProviders,
					);
			};
			const refreshModels = (force: boolean) => {
				const refreshPromise = this.getModelSelectorRefreshPromise({ force });
				if (!refreshPromise) return;
				void refreshPromise
					.then((models) => {
						if (!settled) menu.updateModels(this.getCurrentModel(), models, this.connectionConfiguredProviders);
					})
					.catch((error) => {
						if (!settled) this.showError(error instanceof Error ? error.message : String(error));
					});
			};
			const authenticate = (provider: AuthSelectorProvider, tab: "providers" | "mcp-connections") => {
				if (settled) return;
				void authFlows
					.loginProvider(provider)
					.then(async (authResult) => {
						if (settled) return;
						handle?.focus();
						menu.refreshAuthentication();
						if (authResult.status !== "success") return;

						if (tab === "mcp-connections") {
							if (!authResult.providerId.startsWith("mcp:")) return;
							if (this.isAgentStreaming() || this.isAgentCompacting()) {
								this.showStatus("Connected. Run /reload (after the current turn) to activate the integration.");
								return;
							}
							finish();
							await this.handleReloadCommand();
							return;
						}

						menu.updateModels(
							this.getCurrentModel(),
							this.getCachedModelCandidates(),
							this.connectionConfiguredProviders,
						);
						menu.setActiveTab("models");
						refreshModels(true);
					})
					.catch((error) => {
						handle?.focus();
						this.showError(error instanceof Error ? error.message : String(error));
					});
			};

			menu = new ConfigurationMenuComponent({
				initialTab,
				tui: this.ui,
				authStorage: this.modelRegistry.authStorage,
				providerOptions,
				modelRegistry: this.modelRegistry,
				currentModel: this.getCurrentModel(),
				scopedModels: this.getScopedModelState(),
				availableModels: modelCatalog,
				configuredProviders: this.connectionConfiguredProviders,
				recentModels: this.settingsManager.getRecentModels(),
				initialModelSearch,
				getRows: () => this.ui.terminal.rows,
				requestRender: () => this.ui.requestRender(),
				onSelectProvider: (provider) => authenticate(provider, "providers"),
				onSelectMcpConnection: (provider) => authenticate(provider, "mcp-connections"),
				...(noBrowser ? { noBrowserSubtitle: noBrowserSubtitle(noBrowser) } : {}),
				onSelectModel: (model) => {
					void (async () => {
						let completed = false;
						try {
							const ready = await this.ensureModelProviderConfigured(model, authFlows, providerOptions);
							handle?.focus();
							menu.refreshAuthentication();
							menu.updateModels(
								this.getCurrentModel(),
								this.getCachedModelCandidates(),
								this.connectionConfiguredProviders,
							);
							if (!ready || settled) return;
							conceal();
							await this.completeModelSelection(model);
							completed = true;
						} catch (error) {
							show();
							this.showError(error instanceof Error ? error.message : String(error));
						} finally {
							if (completed) finish();
						}
					})();
				},
				onCancel: finish,
			});
			// Full width, flush left, as drawn (O03–O08).
			handle = this.showFullPaneOverlay(menu, { fullWidth: true });
			this.refreshOpenModelList = updateOpenModelList;
			refreshModels(initialModelSearch !== undefined);
		});
	}

	private async showModelsSelector(): Promise<void> {
		let allModels: AgentConnectionModel[];
		try {
			// The cycling list: a model the credential in use cannot run is never cycled to, so it is not offered here.
			allModels = (await this.getConnectionModelCatalog()).filter((model) => !catalogUnavailableReason(model));
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}

		if (allModels.length === 0) {
			this.showStatus("No models available");
			return;
		}

		// Check if session has scoped models (from previous session-only changes or CLI --models)
		const sessionScopedModels = this.getScopedModelState();
		const hasSessionScope = sessionScopedModels.length > 0;

		// Build enabled model IDs from session state or settings
		let currentEnabledIds: string[] | null = null;

		if (hasSessionScope) {
			// Use current session's scoped models
			currentEnabledIds = sessionScopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`);
		} else {
			// Fall back to settings
			const patterns = this.settingsManager.getEnabledModels();
			if (patterns !== undefined && patterns.length > 0) {
				const scopedModels = resolveModelScopeFromModels(patterns, allModels);
				currentEnabledIds = scopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`);
			}
		}

		// Helper to update session's scoped models (session-only, no persist)
		const updateSessionModels = async (enabledIds: string[] | null) => {
			currentEnabledIds = enabledIds === null ? null : [...enabledIds];
			if (enabledIds && enabledIds.length > 0 && enabledIds.length < allModels.length) {
				const scopedModels = this.getScopedModelsFromModelIds(enabledIds, allModels);
				await this.agentConnection.setScopedModels(scopedModels);
				this.patchConnectionState({ scopedModels });
			} else {
				// All enabled or none enabled = no filter
				await this.agentConnection.setScopedModels([]);
				this.patchConnectionState({ scopedModels: [] });
			}
			await this.updateAvailableProviderCount();
			this.ui.requestRender();
		};

		this.showSelector((done) => {
			const selector = new ScopedModelsSelectorComponent(
				{
					allModels,
					enabledModelIds: currentEnabledIds,
				},
				{
					onChange: async (enabledIds) => {
						await updateSessionModels(enabledIds);
					},
					onPersist: (enabledIds) => {
						// Persist to settings
						const newPatterns =
							enabledIds === null || enabledIds.length === allModels.length
								? undefined // All enabled = clear filter
								: enabledIds;
						this.settingsManager.setEnabledModels(newPatterns ? [...newPatterns] : undefined);
						this.showStatus("Model selection saved to settings");
					},
					onCancel: () => {
						done();
						this.ui.requestRender();
					},
				},
			);
			return { component: selector, focus: selector };
		});
	}

	private async showUserMessageSelector(): Promise<void> {
		let userMessages: Array<{ entryId: string; text: string }>;
		try {
			userMessages = await this.agentConnection.getUserMessagesForForking();
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}

		if (userMessages.length === 0) {
			this.showStatus("No messages to fork from");
			return;
		}

		const initialSelectedId = userMessages[userMessages.length - 1]?.entryId;

		this.showSelector((done) => {
			const selector = new UserMessageSelectorComponent(
				userMessages.map((m) => ({ id: m.entryId, text: m.text })),
				async (entryId) => {
					try {
						const result = await this.agentConnection.fork(entryId);
						if (result.cancelled) {
							done();
							this.ui.requestRender();
							return;
						}

						await this.renderCurrentSessionState();
						this.editor.setText(result.selectedText ?? "");
						done();
						this.showStatus("Forked to new session");
					} catch (error: unknown) {
						done();
						this.showError(error instanceof Error ? error.message : String(error));
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				initialSelectedId,
			);
			return { component: selector, focus: selector.getMessageList() };
		});
	}

	/** `/rewind last` (M04's `/undo turn`): back to before the last message, which comes back into the prompt. */
	private async rewindLastMessage(): Promise<void> {
		try {
			const userMessages = await this.agentConnection.getUserMessagesForForking();
			const last = userMessages.at(-1);
			if (!last) {
				this.showStatus("No messages to fork from");
				return;
			}
			const result = await this.agentConnection.fork(last.entryId);
			if (result.cancelled) {
				this.ui.requestRender();
				return;
			}
			await this.renderCurrentSessionState();
			this.editor.setText(result.selectedText ?? last.text);
		} catch (error: unknown) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async handleCloneCommand(): Promise<void> {
		try {
			const { leafId } = await this.agentConnection.getSessionTree();
			if (!leafId) {
				this.showStatus("Nothing to clone yet");
				return;
			}

			const result = await this.agentConnection.fork(leafId, { position: "at" });
			if (result.cancelled) {
				this.ui.requestRender();
				return;
			}

			await this.renderCurrentSessionState();
			this.editor.setText("");
			this.showStatus("Cloned to new session");
		} catch (error: unknown) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async showTreeSelector(initialSelectedId?: string): Promise<void> {
		let tree: AgentConnectionSessionTreeNode[];
		let realLeafId: string | null;
		try {
			const sessionTree = await this.agentConnection.getSessionTree();
			tree = sessionTree.tree;
			realLeafId = sessionTree.leafId;
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		const initialFilterMode = this.settingsManager.getTreeFilterMode();

		if (tree.length === 0) {
			this.showStatus("No entries in session");
			return;
		}

		this.showSelector((done) => {
			const selector = new TreeSelectorComponent(
				tree,
				realLeafId,
				this.ui.terminal.rows,
				async (entryId) => {
					// Selecting the current leaf is a no-op (already there)
					if (entryId === realLeafId) {
						done();
						this.showStatus("Already at this point");
						return;
					}

					// Ask about summarization
					done(); // Close selector first

					// Loop until user makes a complete choice or cancels to tree
					let wantsSummary = false;
					let customInstructions: string | undefined;

					// Check if we should skip the prompt (user preference to always default to no summary)
					if (!this.settingsManager.getBranchSummarySkipPrompt()) {
						while (true) {
							const summaryChoice = await this.showExtensionSelector("Summarize branch?", [
								"No summary",
								"Summarize",
								"Summarize with custom prompt",
							]);

							if (summaryChoice === undefined) {
								// User pressed escape - re-show tree selector with same selection
								void this.showTreeSelector(entryId);
								return;
							}

							wantsSummary = summaryChoice !== "No summary";

							if (summaryChoice === "Summarize with custom prompt") {
								customInstructions = await this.showExtensionEditor("Custom summarization instructions");
								if (customInstructions === undefined) {
									// User cancelled - loop back to summary selector
									continue;
								}
							}

							// User made a complete choice
							break;
						}
					}

					// Set up escape handler and loader if summarizing
					let summaryLoader: Loader | undefined;
					if (wantsSummary) {
						this.chatContainer.addChild(new Spacer(1));
						summaryLoader = new Loader(
							this.ui,
							(spinner) => theme.fg("muted", spinner),
							(text) => theme.fg("muted", text),
							`Summarizing branch... (${keyText("app.clear")} to cancel)`,
						);
						this.statusContainer.addChild(summaryLoader);
						this.ui.requestRender();
					}

					try {
						const result = await this.agentConnection.navigateTree(entryId, {
							summarize: wantsSummary,
							customInstructions,
						});

						if (result.aborted) {
							// Summarization aborted - re-show tree selector with same selection
							this.showStatus("Branch summarization cancelled");
							void this.showTreeSelector(entryId);
							return;
						}
						if (result.cancelled) {
							this.showStatus("Navigation cancelled");
							return;
						}

						await this.renderTreeNavigation(result);
					} catch (error) {
						this.showError(error instanceof Error ? error.message : String(error));
					} finally {
						if (summaryLoader) {
							summaryLoader.stop();
							this.statusContainer.clear();
						}
					}
				},
				() => {
					done();
					this.ui.requestRender();
				},
				(entryId, label) => {
					void this.agentConnection
						.setSessionEntryLabel(entryId, label)
						.then(() => {
							this.ui.requestRender();
						})
						.catch((error) => {
							this.showError(error instanceof Error ? error.message : String(error));
						});
				},
				initialSelectedId,
				initialFilterMode,
			);
			return { component: selector, focus: selector };
		});
	}

	private async handleResumeCommand(args: string): Promise<void> {
		const selector = args.trim();
		if (!selector) {
			await this.requestAgentsView();
			return;
		}
		let sessionPath: string;
		try {
			sessionPath = (await resolveSessionPath(selector, this.getCurrentCwd(), this.connectionState?.sessionDir))
				.path;
		} catch (error) {
			if (error instanceof SessionSelectorError) {
				const suggestion =
					error instanceof SessionSelectorNotFoundError && error.suggestion
						? ` Did you mean '${error.suggestion}'?`
						: "";
				this.showError(`${error.message}.${suggestion}`);
				return;
			}
			throw error;
		}
		await this.handleResumeSession(sessionPath);
	}

	private async handleResumeSession(
		sessionPath: string,
		options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
	): Promise<{ cancelled: boolean }> {
		this.stopWorkingLoader();
		const cwdBefore = this.getCurrentCwd();
		// Read before the switch: opening a chat can write to its file and move its time.
		const info = await savedChatInfo(sessionPath);
		try {
			const result = options?.withSession
				? await this.getLocalSessionHost().switchSession(sessionPath, {
						withSession: options.withSession,
					})
				: await this.agentConnection.switchSession(sessionPath);
			if (result.cancelled) {
				return result;
			}
			await this.renderCurrentSessionState();
			// A chat belongs to the folder it was started in; resuming one from another folder moves this chat there.
			// Never silently (1 Nov 2026): say where it works now, and how to start fresh where the person was.
			const cwdAfter = this.getCurrentCwd();
			if (cwdAfter !== cwdBefore) {
				this.showWarning(
					`This chat belongs to ${tildePath(cwdAfter)}, so it now works there, not in ${tildePath(cwdBefore)}. To work in ${tildePath(cwdBefore)}, quit and run relay there.`,
				);
			} else {
				this.showStatus(backInWords(info, Date.now()));
			}
			return result;
		} catch (error: unknown) {
			try {
				if (error instanceof MissingSessionCwdError) {
					const selectedCwd = await this.promptForMissingSessionCwd(error);
					if (!selectedCwd) {
						this.showStatus("Resume cancelled");
						return { cancelled: true };
					}
					const result = options?.withSession
						? await this.getLocalSessionHost().switchSession(sessionPath, {
								cwdOverride: selectedCwd,
								withSession: options.withSession,
							})
						: await this.agentConnection.switchSession(sessionPath, { cwdOverride: selectedCwd });
					if (result.cancelled) {
						return result;
					}
					await this.renderCurrentSessionState();
					this.showStatus(backInWords(info, Date.now()));
					return result;
				}
				throw error;
			} catch (failure: unknown) {
				return this.openFreshChatAfterResumeFailure(sessionPath, failure);
			}
		}
	}

	/**
	 * Product call 2 (25 Nov 2026): a saved chat that cannot be opened never quits Relay. A fresh chat opens in the same
	 * folder, the broken one is kept out of the way, and the raw error goes to the log only. Only when even a fresh chat
	 * cannot be made does Relay stop, as before.
	 */
	private async openFreshChatAfterResumeFailure(sessionPath: string, error: unknown): Promise<{ cancelled: boolean }> {
		getLogger("resume").warn("A saved chat could not be opened", {
			sessionPath,
			error: error instanceof Error ? error.message : String(error),
		});
		const setAside = setBrokenChatAside(sessionPath);
		let fresh: { cancelled: boolean };
		try {
			fresh = await this.agentConnection.newSession();
			if (!fresh.cancelled) await this.renderCurrentSessionState();
		} catch {
			return this.handleFatalRuntimeError("Failed to resume session", error);
		}
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("text", cannotOpenWords(setAside, !fresh.cancelled)), 1, 0));
		this.ui.requestRender();
		return { cancelled: true };
	}

	/** `noBrowser` is the machine's own reason unless a caller says otherwise (`/login --device`). */
	private createAuthFlows(noBrowser: NoBrowser | undefined = detectNoBrowser()): ProviderAuthFlows {
		return new ProviderAuthFlows({
			ui: this.ui,
			...(noBrowser ? { noBrowser } : {}),
			// A person is at this terminal; copyDeviceCode still skips a CI run.
			copyDeviceCode: (code) => copyDeviceCode(code),
			modelRegistry: this.modelRegistry,
			showStatus: (message) => this.showStatus(message),
			showError: (message) => this.showError(message),
			getAvailableModels: () => this.getConnectionAvailableModels(),
			onAuthChanged: async () => {
				// relayevals.com shows this machine's sign-ins: tell the sync agent, so it does not wait for its timer.
				nudgeRemoteSync("connections");
				await this.refreshConnectionModelsAfterAuthChange();
				await this.updateAvailableProviderCount();
				this.footer.invalidate();
				this.updateEditorBorderColor();
			},
			onLoginCompleted: () => {
				void this.maybeWarnAboutAnthropicSubscriptionToken();
			},
			adoptClaudePlan: () => this.adoptClaudePlan(),
			// A person is at the sign-in screen, so a connection is tested there (PROV-03). Print mode and the daemon
			// never create these flows.
			checkProvider: (providerId, options) =>
				checkProviderConnection({
					registry: this.modelRegistry,
					provider: providerId,
					agentDir: getAgentDir(),
					claudeExecutable: this.settingsManager.getClaudeExecutable(),
					...options,
				}),
			// Only reachable while the Claude plan route is on (the default): its /login row exists only then.
			claudePlan: {
				agentDir: getAgentDir(),
				executableOverride: () => this.settingsManager.getClaudeExecutable(),
				npmCommand: () => this.settingsManager.getNpmCommand(),
				runInTerminal: (run) => this.runWithTerminalHandedOver(run),
			},
		});
	}

	/** Stops the TUI so a child program owns the terminal (Claude Code's own sign-in), then restores it. */
	private async runWithTerminalHandedOver<T>(run: () => Promise<T>): Promise<T> {
		await this.ui.terminal.drainInput(1000).catch(() => undefined);
		this.ui.stop();
		try {
			return await run();
		} finally {
			this.ui.start();
			if (this.fullscreenEnabled) {
				this.applyFullscreen(true);
			}
			this.ui.requestRender(true);
		}
	}

	private async handleMcpCommand(args: string | undefined): Promise<void> {
		const argv = parseCommandArgs((args ?? "").trim());
		const [sub, server] = argv;
		if (!sub) {
			await this.showConfigurationMenu("mcp-connections");
			return;
		}

		const authStorage = this.modelRegistry.authStorage;
		const isAuthed = (name: string) => authStorage.get(`mcp:${name}`) !== undefined;
		if (sub === "login") {
			if (!server || argv.length !== 2) {
				this.showError("Usage: /mcp login <name> (e.g. /mcp login linear)");
				return;
			}
			const result = await this.createAuthFlows().runMcpLogin(server);
			if (result.status === "success") {
				nudgeRemoteSync("connections");
				await this.reloadAfterMcpChange(`Connected ${server}.`);
			}
			return;
		}

		if (sub === "logout") {
			if (!server || argv.length !== 2) {
				this.showError("Usage: /mcp logout <name>");
				return;
			}
			if (!isAuthed(server)) {
				this.showStatus(`${server} is not connected.`);
				return;
			}
			const removed = authStorage.logout(`mcp:${server}`);
			if (!removed.saved) this.showError(formatAuthRemoveFailure(removed.error));
			nudgeRemoteSync("connections");
			await this.reloadAfterMcpChange(`Disconnected ${server}.`);
			return;
		}

		try {
			const result = await runMcpManagementCommand(argv, this.settingsManager, this.modelRegistry.authStorage);
			if (result.changed && result.serverChange) {
				nudgeRemoteSync("connections");
				const { name, transport, verb, usesOAuth } = result.serverChange;
				const hasMcpProviderRefresh = this.uiServices.refreshMcpProviders !== undefined;
				this.uiServices.refreshMcpProviders?.();
				const notes = result.notes && result.notes.length > 0 ? `${result.notes.join("\n")}\n` : "";
				if (result.signInNext) {
					// One step: added with no auth flag, the server turned out to sign in, so the sign-in runs now.
					await this.signInAfterMcpAdd(result.signInNext, verb === "replaced" ? "Replaced" : "Added", notes);
					return;
				}
				const successMessage =
					verb === "removed"
						? `Removed MCP server "${name}" (${transport}). It is no longer available through mcp.`
						: result.answers !== undefined
							? `Connected ${name}. It answers with ${result.answers} ${result.answers === 1 ? "tool" : "tools"}.`
							: usesOAuth
								? `${verb === "replaced" ? "Replaced" : "Added"} MCP server "${name}" (${transport}). ${hasMcpProviderRefresh ? "Run" : "Restart Relay, then run"} /mcp login ${name} to connect.`
								: `${verb === "replaced" ? "Replaced" : "Added"} MCP server "${name}" (${transport}). Available next turn through mcp.`;
				await this.reloadAfterMcpChange(
					`${notes}${usesOAuth ? successMessage : result.message}`,
					`${notes}${successMessage}`,
				);
			} else if (result.action === "list") {
				const builtins = BUILTIN_MCP_CATALOG.map(
					(entry) => `${entry.label} (${entry.server}): ${isAuthed(entry.server) ? "connected" : "not connected"}`,
				).join("\n");
				this.showStatus(
					`Built-in MCP integrations:\n${builtins}\n\nUser-configured MCP servers:\n${result.message}`,
				);
			} else {
				this.showStatus(result.message);
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	/**
	 * The `/mcp login` flow for a server `/mcp add` just saved, then a real check of it: "Connected <name>. It answers
	 * with N tools." A sign-in that does not finish leaves the server saved, and says how to sign in later.
	 */
	private async signInAfterMcpAdd(
		next: { name: string; url: string },
		verb: "Added" | "Replaced",
		notes = "",
	): Promise<void> {
		const { name, url } = next;
		// Registered here as well, so the sign-in finds it whatever this host's provider refresh does.
		registerOAuthProvider(createMcpOAuthProvider({ server: name, label: name, url }));
		this.showStatus(`${notes}${verb} MCP server "${name}". It signs in: opening its sign-in…`);
		const login = await this.createAuthFlows().runMcpLogin(name, name);
		if (login.status !== "success") {
			this.showWarning(`MCP server "${name}" is saved, but not signed in. Run /mcp login ${name} to connect.`);
			return;
		}
		nudgeRemoteSync("connections");
		const check = await checkMcpServer(
			{ name, url, auth: "oauth", bindToUrl: true },
			{ agentDir: getAgentDir(), authStorage: this.modelRegistry.authStorage },
		);
		if (check.status === "failed") countBlocked("MCP_UNREACHABLE");
		else if (check.status === "needs_signin") countBlocked("MCP_SIGNIN_FAILED");
		const tools = check.tools ?? 0;
		const message =
			check.status === "connected"
				? `Connected ${name}. It answers with ${tools} ${tools === 1 ? "tool" : "tools"}.`
				: `Signed in to ${name}, but it is not working yet: ${check.message ?? "it did not answer"}`;
		await this.reloadAfterMcpChange(message);
	}

	private async reloadAfterMcpChange(message: string, successMessage = message): Promise<void> {
		if (this.isAgentStreaming() || this.isAgentCompacting()) {
			this.showStatus(`${message} The change was saved. Run /reload after the current turn to activate it.`);
			return;
		}
		const reloaded = await this.handleReloadCommand();
		if (reloaded) {
			this.showStatus(successMessage);
		} else {
			this.showWarning(`${message} The change remains saved, but it is not active in this session.`);
		}
	}

	private async showLogoutSelector(): Promise<void> {
		// Only reload when an MCP integration was actually removed (its skill must
		// be disabled); a cancelled or non-MCP logout needs no reload.
		const loggedOut = await this.createAuthFlows().runLogout();
		if (loggedOut?.startsWith("mcp:")) {
			await this.handleReloadCommand();
		}
	}

	private async handleUpdateCommand(args: string): Promise<void> {
		const updateArgs = parseCommandArgs(args);
		const includesSelf = updateArgsIncludeSelf(updateArgs);
		const updateCwd = this.getCurrentCwd();
		const daemonSocketPath = resolveInteractiveUpdateDaemonSocketPath(
			updateArgs,
			resolveDaemonUpdateRestartSocketPath(this.options.daemonSocketPath),
		);
		const updateChildArgs = includesSelf ? buildUpdateChildArgs(updateArgs, daemonSocketPath) : updateArgs;
		// Through the one launch helper: a native build is started without its virtual entry path, which it took as
		// its first argument (3 Nov 2026).
		let updateLaunch: { command: string; args: string[] };
		try {
			updateLaunch = createCliSubprocessLaunchSpec(["update", ...updateChildArgs]);
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		this.stopWorkingLoader();
		await this.ui.terminal.drainInput(1000).catch(() => undefined);
		this.ui.stop();

		const updateEnv = includesSelf ? { ...process.env, [SELF_UPDATE_INTERACTIVE_CHILD_ENV]: "1" } : process.env;
		const updateResult = spawnSync(updateLaunch.command, updateLaunch.args, {
			stdio: "inherit",
			cwd: updateCwd,
			env: updateEnv,
		});
		const updateExitCode = updateResult.status ?? (updateResult.signal ? 1 : 0);
		const selfUpdateNotAttempted =
			includesSelf && !updateResult.error && updateExitCode === SELF_UPDATE_NOT_ATTEMPTED_EXIT_CODE;

		if (includesSelf && !selfUpdateNotAttempted) {
			const relaunchArgs = buildUpdateRelaunchArgs(process.argv.slice(2), this.connectionState?.sessionFile);
			if (updateResult.error) {
				console.error(`Update failed: ${updateResult.error.message}`);
				console.error(`Relaunching ${APP_NAME}...`);
			} else if (updateExitCode !== 0) {
				console.error(
					updateResult.signal
						? `Update terminated by signal ${updateResult.signal}`
						: `Update exited with code ${updateExitCode}`,
				);
				console.error(`Relaunching ${APP_NAME}...`);
			}
			this.stop();
			await this.agentConnection.dispose().catch(() => undefined);
			try {
				await this.options.onShutdown?.();
			} catch {
				// The update already completed; do not block relaunch on local teardown.
			}
			if (!updateResult.error && updateExitCode === 0) {
				try {
					const status = await launchDaemonUpdateRestartCoordinator({
						socketPath: daemonSocketPath,
						agentDir: getAgentDir(),
						cwd: updateCwd,
						originActiveSessionId: this.connectionState?.activeSessionId,
					});
					const report = buildDaemonUpdateRestartReport(status);
					for (const message of report.info) {
						console.log(message);
					}
					for (const warning of report.warnings) {
						console.error(`Warning: ${warning}`);
					}
				} catch (error: unknown) {
					console.error(
						`Warning: updated, but could not coordinate the daemon restart (${error instanceof Error ? error.message : String(error)}).`,
					);
				}
			}
			// A native build relaunches through its link, which the update just moved to the new version (I2), with its
			// arguments alone (3 Nov 2026): the launch helper does both.
			const relaunch = createCliSubprocessLaunchSpec(relaunchArgs);
			const relaunchResult = spawnSync(relaunch.command, relaunch.args, {
				stdio: "inherit",
				cwd: updateCwd,
				env: process.env,
			});
			if (relaunchResult.error) {
				console.error(`Failed to relaunch ${APP_NAME}: ${relaunchResult.error.message}`);
				process.exit(1);
			}
			process.exit(relaunchResult.status ?? (relaunchResult.signal ? 1 : 0));
		}

		this.ui.start();
		if (this.fullscreenEnabled) {
			this.applyFullscreen(true);
		}
		this.ui.requestRender(true);

		if (selfUpdateNotAttempted) {
			this.showStatus(`Update did not change ${APP_NAME}. Reloading resources...`);
			await this.handleReloadCommand();
			return;
		}
		if (updateResult.error) {
			this.showError(`Update failed: ${updateResult.error.message}`);
			return;
		}
		if (updateExitCode !== 0) {
			this.showError(
				updateResult.signal
					? `Update terminated by signal ${updateResult.signal}`
					: `Update exited with code ${updateExitCode}`,
			);
			return;
		}
		this.showStatus("Packages updated. Reloading resources...");
		await this.handleReloadCommand();
	}

	private async handleReloadCommand(): Promise<boolean> {
		if (this.isAgentStreaming()) {
			this.showWarning("Wait for the current response to finish before reloading.");
			return false;
		}
		if (this.isAgentCompacting()) {
			this.showWarning("Wait for compaction to finish before reloading.");
			return false;
		}

		this.resetExtensionUI();

		const reloadBox = new Container();
		const borderColor = (s: string) => theme.fg("border", s);
		reloadBox.addChild(new DynamicBorder(borderColor));
		reloadBox.addChild(new Spacer(1));
		reloadBox.addChild(
			new Text(theme.fg("muted", "Reloading keybindings, extensions, skills, prompts, themes..."), 1, 0),
		);
		reloadBox.addChild(new Spacer(1));
		reloadBox.addChild(new DynamicBorder(borderColor));

		const previousEditor = this.editor;
		this.editorContainer.clear();
		this.editorContainer.addChild(reloadBox);
		this.ui.setFocus(reloadBox);
		this.ui.requestRender(true);
		await new Promise((resolve) => process.nextTick(resolve));

		const dismissReloadBox = (editor: Component) => {
			this.editorContainer.clear();
			this.editorContainer.addChild(editor);
			this.ui.setFocus(editor);
			this.ui.requestRender();
		};

		try {
			await this.agentConnection.reload();
			this.toolDefinitionCache.clear();
			this.keybindings.reload();
			const activeHeader = this.customHeader ?? this.builtInHeader;
			if (isExpandable(activeHeader)) {
				activeHeader.setExpanded(this.toolOutputExpanded);
			}
			setRegisteredThemes(this.uiServices.getThemes());
			this.thinkingDisplay = this.settingsManager.getThinkingDisplay();
			const themeName = this.settingsManager.getTheme();
			const themeResult = themeName ? setTheme(themeName, true) : { success: true };
			if (!themeResult.success) {
				this.showError(`Failed to load theme "${themeName}": ${themeResult.error}\nFell back to dark theme.`);
			}
			const editorPaddingX = this.settingsManager.getEditorPaddingX();
			const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
			this.defaultEditor.setPaddingX(editorPaddingX);
			this.defaultEditor.setAutocompleteMaxVisible(autocompleteMaxVisible);
			if (this.editor !== this.defaultEditor) {
				this.editor.setPaddingX?.(editorPaddingX);
				this.editor.setAutocompleteMaxVisible?.(autocompleteMaxVisible);
			}
			this.ui.setShowHardwareCursor(this.settingsManager.getShowHardwareCursor());
			this.ui.setClearOnShrink(this.settingsManager.getClearOnShrink());
			await this.refreshConnectionCatalog();
			this.setupAutocompleteProvider();
			if (this.bindLocalSessionExtensions) {
				const runner = this.getLocalSessionHost().getExtensionRunner();
				this.setupExtensionShortcuts(runner);
			}
			await this.rebuildChatFromMessages();
			dismissReloadBox(this.editor as Component);
			this.showLoadedResources({
				force: false,
				showDiagnosticsWhenQuiet: true,
			});
			const modelsJsonError = this.modelRegistry.getError();
			if (modelsJsonError) {
				this.showError(`models.json error: ${modelsJsonError}`);
			}
			this.showStatus("Reloaded keybindings, extensions, skills, prompts, themes");
			return true;
		} catch (error) {
			dismissReloadBox(previousEditor as Component);
			this.showError(`Reload failed: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		}
	}

	private async handleExportCommand(text: string): Promise<void> {
		const outputPath = this.getPathCommandArgument(text, "/export");

		try {
			if (outputPath?.endsWith(".jsonl")) {
				const filePath = await this.agentConnection.exportToJsonl(outputPath);
				this.showStatus(`Session exported to: ${filePath}`);
			} else {
				const filePath = await this.agentConnection.exportToHtml(outputPath);
				this.showStatus(`Session exported to: ${filePath}`);
			}
		} catch (error: unknown) {
			this.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
		}
	}

	private getPathCommandArgument(text: string, command: "/export" | "/import"): string | undefined {
		if (text === command) {
			return undefined;
		}
		if (!text.startsWith(`${command} `)) {
			return undefined;
		}

		const argsString = text.slice(command.length + 1).trimStart();
		if (!argsString) {
			return undefined;
		}

		const firstChar = argsString[0];
		if (firstChar === '"' || firstChar === "'") {
			const closingQuoteIndex = argsString.indexOf(firstChar, 1);
			if (closingQuoteIndex < 0) {
				return undefined;
			}
			return argsString.slice(1, closingQuoteIndex);
		}

		const firstWhitespaceIndex = argsString.search(/\s/);
		if (firstWhitespaceIndex < 0) {
			return argsString;
		}
		return argsString.slice(0, firstWhitespaceIndex);
	}

	private async handleImportCommand(text: string): Promise<void> {
		const inputPath = this.getPathCommandArgument(text, "/import");
		if (!inputPath) {
			this.showError("Usage: /import <path.jsonl>");
			return;
		}

		const confirmed = await this.showExtensionConfirm("Import session", `Replace current session with ${inputPath}?`);
		if (!confirmed) {
			this.showStatus("Import cancelled");
			return;
		}

		try {
			this.stopWorkingLoader();
			const result = await this.agentConnection.importFromJsonl(inputPath);
			if (result.cancelled) {
				this.showStatus("Import cancelled");
				return;
			}
			await this.renderCurrentSessionState();
			this.showStatus(`Session imported from: ${inputPath}`);
		} catch (error: unknown) {
			if (error instanceof MissingSessionCwdError) {
				const selectedCwd = await this.promptForMissingSessionCwd(error);
				if (!selectedCwd) {
					this.showStatus("Import cancelled");
					return;
				}
				const result = await this.agentConnection.importFromJsonl(inputPath, selectedCwd);
				if (result.cancelled) {
					this.showStatus("Import cancelled");
					return;
				}
				await this.renderCurrentSessionState();
				this.showStatus(`Session imported from: ${inputPath}`);
				return;
			}
			if (error instanceof SessionImportFileNotFoundError) {
				this.showError(`Failed to import session: ${error.message}`);
				return;
			}
			await this.handleFatalRuntimeError("Failed to import session", error);
		}
	}

	private async handleShareCommand(): Promise<void> {
		// Check if gh is available and logged in
		try {
			const authResult = spawnSync("gh", ["auth", "status"], { encoding: "utf-8" });
			if (authResult.status !== 0) {
				this.showError("GitHub CLI is not logged in. Run 'gh auth login' first.");
				return;
			}
		} catch {
			this.showError("GitHub CLI (gh) is not installed. Install it from https://cli.github.com/");
			return;
		}

		// Export to a temp file
		const tmpFile = path.join(os.tmpdir(), "session.html");
		try {
			await this.agentConnection.exportToHtml(tmpFile);
		} catch (error: unknown) {
			this.showError(`Failed to export session: ${error instanceof Error ? error.message : "Unknown error"}`);
			return;
		}

		// Show cancellable loader, replacing the editor
		const loader = new BorderedLoader(this.ui, theme, "Creating gist...");
		this.editorContainer.clear();
		this.editorContainer.addChild(loader);
		this.ui.setFocus(loader);
		this.ui.requestRender();

		const restoreEditor = () => {
			loader.dispose();
			this.editorContainer.clear();
			this.editorContainer.addChild(this.editor);
			this.ui.setFocus(this.editor);
			try {
				fs.unlinkSync(tmpFile);
			} catch {
				// Ignore cleanup errors
			}
		};

		// Create a secret gist asynchronously
		let proc: ReturnType<typeof spawn> | null = null;

		loader.onAbort = () => {
			proc?.kill();
			restoreEditor();
			this.showStatus("Share cancelled");
		};

		try {
			const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve) => {
				proc = spawn("gh", ["gist", "create", "--public=false", tmpFile]);
				let stdout = "";
				let stderr = "";
				proc.stdout?.on("data", (data) => {
					stdout += data.toString();
				});
				proc.stderr?.on("data", (data) => {
					stderr += data.toString();
				});
				proc.on("close", (code) => resolve({ stdout, stderr, code }));
			});

			if (loader.signal.aborted) return;

			restoreEditor();

			if (result.code !== 0) {
				const errorMsg = result.stderr?.trim() || "Unknown error";
				this.showError(`Failed to create gist: ${errorMsg}`);
				return;
			}

			// Extract gist ID from the URL returned by gh
			// gh returns something like: https://gist.github.com/username/GIST_ID
			const gistUrl = result.stdout?.trim();
			const gistId = gistUrl?.split("/").pop();
			if (!gistId) {
				this.showError("Failed to parse gist ID from gh output");
				return;
			}

			this.showStatus(`Share URL: ${resolveShareUrl(gistUrl, gistId)}`);
		} catch (error: unknown) {
			if (!loader.signal.aborted) {
				restoreEditor();
				this.showError(`Failed to create gist: ${error instanceof Error ? error.message : "Unknown error"}`);
			}
		}
	}

	private async handleCopyCommand(): Promise<void> {
		const text = await this.agentConnection.getLastAssistantText();
		if (!text) {
			this.showError("No agent messages to copy yet.");
			return;
		}

		try {
			this.showStatus(describeCopy(text, await copyToClipboard(text)));
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async handleNameCommand(text: string): Promise<void> {
		const name = text.replace(/^\/name\s*/, "").trim();
		if (!name) {
			const currentName = this.getCurrentSessionName();
			if (currentName) {
				this.chatContainer.addChild(new Spacer(1));
				this.chatContainer.addChild(new Text(theme.fg("dim", `Session name: ${currentName}`), 1, 0));
			} else {
				this.showWarning("Usage: /name <name>");
			}
			this.ui.requestRender();
			return;
		}

		await this.agentConnection.setSessionName(name);
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(theme.fg("dim", `Session name set: ${name}`), 1, 0));
		this.ui.requestRender();
	}

	private async handleRlmMaxDepthCommand(args: string): Promise<void> {
		const tokens = args ? args.split(/\s+/) : [];
		if (tokens.length === 0) {
			try {
				const status = await this.agentConnection.getRlmMaxDepthStatus();
				this.chatContainer.addChild(new Spacer(1));
				this.chatContainer.addChild(
					new Text(theme.fg("dim", `RLM max depth: ${status.maxDepth} (${status.source})`), 1, 0),
				);
				this.ui.requestRender();
			} catch (error) {
				this.showError(error instanceof Error ? error.message : String(error));
			}
			return;
		}

		const global = tokens[1] === "--global";
		if (tokens.length > (global ? 2 : 1) || !/^\d+$/.test(tokens[0] ?? "")) {
			this.showWarning("Usage: /rlm-max-depth [<non-negative integer> [--global]]");
			return;
		}
		const maxDepth = Number(tokens[0]);
		if (!Number.isSafeInteger(maxDepth)) {
			this.showWarning("RLM max depth must be a non-negative integer.");
			return;
		}

		try {
			const result = await this.agentConnection.setRlmMaxDepth(maxDepth, { global });
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(
				new Text(
					theme.fg(
						"dim",
						`RLM max depth set: ${result.maxDepth}${result.globalSaved ? " and saved as global default" : ""}`,
					),
					1,
					0,
				),
			);
			this.ui.requestRender();
			if (result.globalError) {
				this.showError(
					`RLM max depth set for this chat, but the global default was not saved: ${result.globalError}`,
				);
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async handleSessionCommand(): Promise<void> {
		const stats = await this.agentConnection.getSessionStats();
		const sessionName = this.getCurrentSessionName();

		let info = `${theme.bold("Session Info")}\n\n`;
		if (sessionName) {
			info += `${theme.fg("dim", "Name:")} ${sessionName}\n`;
		}
		info += `${theme.fg("dim", "File:")} ${stats.sessionFile ?? "In-memory"}\n`;
		info += `${theme.fg("dim", "ID:")} ${stats.sessionId}\n\n`;
		info += `${theme.bold("Messages")}\n`;
		info += `${theme.fg("dim", "User:")} ${stats.userMessages}\n`;
		info += `${theme.fg("dim", "Assistant:")} ${stats.assistantMessages}\n`;
		info += `${theme.fg("dim", "Tool Calls:")} ${stats.toolCalls}\n`;
		info += `${theme.fg("dim", "Tool Results:")} ${stats.toolResults}\n`;
		info += `${theme.fg("dim", "Total:")} ${stats.totalMessages}\n\n`;
		info += theme.fg("dim", "Use /usage for token, cost, and context usage.");

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(info, 1, 0));
		this.ui.requestRender();
	}

	/**
	 * `/account` — sign in, see who is signed in, and switch session cost reporting.
	 *
	 * Nothing here can fail in a way the user has to resolve. No account at all is
	 * a supported, complete state and reads like one, and nothing here contacts the
	 * server except a sign-in or a sign-out the user started.
	 */
	private async handleAccountCommand(text: string, args: string): Promise<void> {
		const command = args.trim().toLowerCase().replace(/\s+/gu, " ") || "status";

		if (command === "login") {
			await this.showRelaySignIn();
			// A message saved for the sign-in goes out now that the machine is signed in (D-71).
			this.spendGate?.resumeIfSignedIn();
			return;
		}

		if (command === "logout") {
			// What a sign-out IS lives in core/relay-account/logout.ts, where a test
			// can reach it: the server revokes the token, then the files go whatever
			// it answered. This branch owns only when the user reads the sentence.
			if (isRelayAccountLinked()) this.showStatus("Signing out of Relay...");
			const result = await logOutOfRelay();
			this.showStatus(
				describeRelayLogout(result),
				result.kind === "signed-out" && !result.revoked ? "warning" : "dim",
			);
			return;
		}

		/* An opt-out nobody can reach is not an opt-out. One command, both
		   directions, and it says what it did rather than only that it worked. */
		if (command === "reporting on" || command === "reporting off") {
			const enabled = command === "reporting on";
			this.settingsManager.setRelayUsageReporting(enabled);
			this.showStatus(
				enabled
					? `This machine will report what each session costs: ${USAGE_REPORT_CONTENTS}.`
					: "Stopped. This machine will not report what its sessions cost. Nothing about how the agent runs changes.",
			);
			return;
		}

		if (command === "status") {
			this.echoLocalCommand(text);
			this.printRelayAccountStatus(
				resolveRelayAccountStatus({ usageReporting: this.settingsManager.getRelayUsageReporting() }),
			);
			return;
		}

		this.showError("Usage: /account [status|login|logout|reporting on|reporting off]");
	}

	/**
	 * Once per expired Relay sign-in. The 401 may reach the daemon rather than this process, so this reads the
	 * account file (core/relay-account/store.ts) instead of waiting for an event: at start and after each run.
	 */
	private showRelaySignInExpiryOnce(): void {
		if (takeRelaySignInExpiryNotice()) this.showWarning(RELAY_SIGN_IN_EXPIRED_NOTICE);
	}

	private printRelayAccountStatus(status: RelayAccountStatus): void {
		const width = status.rows.reduce((max, row) => Math.max(max, row.label.length), 0) + 1;

		let info = `${theme.bold("Relay account")}\n\n`;
		for (const row of status.rows) {
			info += `${theme.fg("dim", `${row.label}:`.padEnd(width))} ${row.value}\n`;
		}
		info += `\n${status.notes.map((line) => theme.fg("dim", line)).join("\n")}`;

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(info, 1, 0));
		this.ui.requestRender();
	}

	private handleLogsCommand(): void {
		const logsDir = getLogsDir();
		let info = `${theme.bold("Logs")}\n\n`;
		info += `${theme.fg("dim", "Directory:")} ${logsDir}\n\n`;

		let files: string[] = [];
		try {
			if (fs.existsSync(logsDir)) {
				files = fs.readdirSync(logsDir).filter((name) => !name.startsWith("."));
			}
		} catch {
			// Fall through to the empty-state line below.
		}
		if (files.length === 0) {
			info += `${theme.fg("dim", "No logs written yet.")}\n`;
		} else {
			for (const name of files.sort()) {
				let size = "";
				try {
					size = ` ${theme.fg("dim", `(${(fs.statSync(path.join(logsDir, name)).size / 1024).toFixed(1)} KB)`)}`;
				} catch {
					// Skip the size if the file vanished between readdir and stat.
				}
				info += `${theme.fg("dim", "•")} ${name}${size}\n`;
			}
		}
		info += `\n${theme.fg("dim", "Daemon crashes log to <socket>.log; agent-open failures log to client-errors.log.")}`;

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(info, 1, 0));
		this.ui.requestRender();
	}

	private async handleSystemPromptCommand(): Promise<void> {
		const prompt = await this.agentConnection.getSystemPrompt();
		const header = `${theme.bold("System Prompt")} ${theme.fg("dim", `(${prompt.length} chars)`)}`;

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(header, 1, 0));
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(prompt, 1, 0));
		this.ui.requestRender();
	}

	private formatTraceUploadResult(result: AgentTraceUploadResult): string {
		switch (result.status) {
			case "uploaded":
				return `Trace uploaded (${result.bytesStored.toLocaleString()} bytes).`;
			case "disabled":
				return "Trace sharing is disabled.";
			case "not_configured":
				return "Trace sharing has no endpoint. Set RELAY_TRACES_BASE_URL to the trace API you want to upload to.";
			case "missing_credentials":
				return "Trace sharing needs a trace credential. Set RELAY_TRACES_API_KEY (and RELAY_TRACES_BASE_URL).";
			case "no_session_file":
				return "Current session has no persisted trace yet.";
			case "empty_session":
				return "Current session trace is empty.";
			case "invalid_session":
				return `Trace upload skipped: ${result.message}.`;
			case "too_large":
				return `Trace upload skipped: session file is ${result.size.toLocaleString()} bytes; limit is ${result.maxBytes.toLocaleString()} bytes.`;
			case "failed":
				if (result.statusCode === 404) {
					return "Trace upload endpoint was not found. The platform API may not be deployed yet, or RELAY_TRACES_BASE_URL points at the wrong API.";
				}
				return `Trace upload failed: ${result.statusCode ? `HTTP ${result.statusCode}: ` : ""}${result.message}. See ${getAgentTracesLogPath()} for details.`;
		}
	}

	private async uploadCurrentTraceOnce(): Promise<AgentTraceUploadResult> {
		const state = await this.agentConnection.getState();
		return uploadAgentTraceFile({
			sessionFile: state.sessionFile,
			authStorage: this.modelRegistry.authStorage,
			settingsManager: this.settingsManager,
			requireEnabled: false,
			reloadConfig: false,
		});
	}

	private async previewCurrentTrace(): Promise<void> {
		const state = await this.agentConnection.getState();
		const result = await previewAgentTraceFile({ sessionFile: state.sessionFile });
		let info: string;
		switch (result.status) {
			case "no_session_file":
				info = "Trace preview is unavailable until the current session has a persisted assistant response.";
				break;
			case "empty_session":
				info = "The current trace is empty.";
				break;
			case "invalid_session":
			case "failed":
				info = `Trace preview failed: ${result.message}.`;
				break;
			case "ready":
				info = this.formatTracePreview(result);
				break;
		}
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(info, 1, 0));
		this.ui.requestRender();
	}

	private formatTracePreview(result: Extract<AgentTracePreviewResult, { status: "ready" }>): string {
		const lines = [
			theme.bold("Trace Preview"),
			theme.fg("dim", "Nothing has been uploaded by this command."),
			"",
			`${theme.fg("dim", "File:")} ${result.sessionFile}`,
			`${theme.fg("dim", "Size:")} ${result.size.toLocaleString()} bytes`,
			`${theme.fg("dim", "Uploadable:")} ${result.uploadable ? "Yes" : `No (limit ${result.maxBytes.toLocaleString()} bytes)`}`,
			`${theme.fg("dim", "Endpoint:")} ${result.endpoint}`,
			`${theme.fg("dim", "Session ID:")} ${result.sessionId}`,
			`${theme.fg("dim", "Trace ID:")} ${result.traceId}`,
		];
		if (result.parentSessionId) {
			lines.push(`${theme.fg("dim", "Parent session:")} ${result.parentSessionId}`);
		}
		if (result.gitRepo) {
			lines.push(`${theme.fg("dim", "Git repository:")} ${result.gitRepo}`);
		}
		if (result.gitCommit) {
			lines.push(`${theme.fg("dim", "Git commit:")} ${result.gitCommit}`);
		}
		lines.push("", theme.bold("Raw JSONL payload preview"));
		if (result.contentPreview) {
			lines.push(result.contentPreview);
			if (result.truncated) {
				lines.push("", theme.fg("dim", "Preview truncated; upload sends the complete file."));
			}
		} else {
			lines.push(theme.fg("dim", "Payload omitted because the trace exceeds the upload limit."));
		}
		return lines.join("\n");
	}

	private async uploadAllTraces(sessionDir?: string, signal?: AbortSignal): Promise<AgentTraceUploadAllResult> {
		return uploadAllAgentTraces({
			authStorage: this.modelRegistry.authStorage,
			settingsManager: this.settingsManager,
			sessionDir,
			requireEnabled: false,
			reloadConfig: false,
			signal,
			onProgress: ({ completed, total }) => {
				if (total > 0 && (completed === 0 || completed === total || completed % 10 === 0)) {
					this.showStatus(
						`Uploading traces: ${completed.toLocaleString()}/${total.toLocaleString()} (${keyText("app.clear")} to cancel)`,
					);
				}
			},
		});
	}

	private async handleTracesCommand(text: string): Promise<void> {
		const command =
			text
				.replace(/^\/traces\b/, "")
				.trim()
				.toLowerCase() || "status";

		if (command === "status") {
			await this.settingsManager.reload().catch(() => undefined);
			const credential = await getRelayTraceCredential(this.modelRegistry.authStorage);
			const state = await this.agentConnection.getState();
			const info = [
				theme.bold("Trace Sharing"),
				"",
				`${theme.fg("dim", "Automatic uploads:")} ${this.settingsManager.getAgentTracesEnabled() ? "Enabled" : "Disabled"}`,
				`${theme.fg("dim", "Credential:")} ${credential?.label ?? "Not configured"}`,
				`${theme.fg("dim", "Endpoint:")} ${resolveRelayTracesBaseUrl() || "not configured (set RELAY_TRACES_BASE_URL)"}`,
				`${theme.fg("dim", "Session file:")} ${state.sessionFile ?? "In-memory"}`,
				"",
				theme.fg(
					"dim",
					"Commands: /traces on, /traces off, /traces preview, /traces upload-current, /traces upload-all, /traces login",
				),
			].join("\n");
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(new Text(info, 1, 0));
			this.ui.requestRender();
			return;
		}

		if (command === "off" || command === "disable") {
			this.settingsManager.setAgentTracesEnabled(false);
			await this.settingsManager.flush();
			this.showStatus("Trace sharing disabled.");
			return;
		}

		if (command === "preview") {
			await this.previewCurrentTrace();
			return;
		}

		if (command === "on" || command === "enable") {
			const credential = await getRelayTraceCredential(this.modelRegistry.authStorage);
			if (!credential) {
				this.showError(
					"Trace sharing needs a trace credential. Set RELAY_TRACES_API_KEY (and RELAY_TRACES_BASE_URL).",
				);
				return;
			}

			this.settingsManager.setAgentTracesEnabled(true);
			await this.settingsManager.flush();
			const uploadResult = await this.uploadCurrentTraceOnce();
			const uploadMessage =
				uploadResult.status === "no_session_file" || uploadResult.status === "empty_session"
					? "Current session will upload after the first assistant response."
					: this.formatTraceUploadResult(uploadResult);
			this.showStatus(`Trace sharing enabled. ${uploadMessage}`);
			return;
		}

		if (command === "upload" || command === "upload-current") {
			const credential = await getRelayTraceCredential(this.modelRegistry.authStorage);
			if (!credential) {
				this.showError(
					"Trace sharing needs a trace credential. Set RELAY_TRACES_API_KEY (and RELAY_TRACES_BASE_URL).",
				);
				return;
			}
			const uploadResult = await this.uploadCurrentTraceOnce();
			const message = this.formatTraceUploadResult(uploadResult);
			if (uploadResult.status === "failed") {
				this.showError(message);
			} else {
				this.showStatus(message);
			}
			return;
		}

		if (command === "upload-all") {
			const credential = await getRelayTraceCredential(this.modelRegistry.authStorage);
			if (!credential) {
				this.showError(
					"Trace sharing needs a trace credential. Set RELAY_TRACES_API_KEY (and RELAY_TRACES_BASE_URL).",
				);
				return;
			}
			if (this.traceUploadAllAbortController) {
				this.showWarning("A trace upload is already running. Cancel it before starting another.");
				return;
			}
			const state = await this.agentConnection.getState();
			const abortController = new AbortController();
			this.traceUploadAllAbortController = abortController;
			let result: AgentTraceUploadAllResult;
			try {
				result = await this.uploadAllTraces(state.sessionDir, abortController.signal);
			} finally {
				if (this.traceUploadAllAbortController === abortController) {
					this.traceUploadAllAbortController = undefined;
				}
			}
			if (abortController.signal.aborted) {
				this.showStatus("Trace upload cancelled.");
				return;
			}
			if (result.total === 0) {
				this.showStatus("No persisted traces were found.");
				return;
			}
			const summary = [
				`Uploaded ${result.uploaded.toLocaleString()} of ${result.total.toLocaleString()} traces`,
				result.skipped > 0 ? `${result.skipped.toLocaleString()} skipped` : undefined,
				result.failed > 0 ? `${result.failed.toLocaleString()} failed` : undefined,
				`${result.bytesStored.toLocaleString()} bytes stored`,
			]
				.filter((part): part is string => part !== undefined)
				.join("; ");
			if (result.failed > 0) {
				this.showWarning(`${summary}. See ${getAgentTracesLogPath()} for details.`);
			} else {
				this.showStatus(`${summary}.`);
			}
			return;
		}

		this.showWarning("Usage: /traces [status|on|off|preview|upload|upload-current|upload-all|login]");
	}

	private async handleContextCommand(): Promise<void> {
		let info: string;
		try {
			const tree = await this.agentConnection.getContextTree();
			const width = Math.max(60, Math.min(this.ui.terminal.columns - 2, 120));
			info = formatContextTree(tree, width);
			if (isClaudePlanModel(this.getCurrentModel())) {
				info += `\n${theme.fg("dim", `Claude plan dollar figures are an ${CLAUDE_PLAN_COST_LABEL}: you pay through your Claude plan.`)}`;
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(info, 1, 0));
		this.ui.requestRender();
	}

	private async handleHeartbeatCommand(text: string): Promise<void> {
		try {
			const command = parseHeartbeatCommand(text);
			switch (command.type) {
				case "status": {
					const heartbeat = await this.agentConnection.getHeartbeat();
					this.patchConnectionState({ heartbeat: heartbeat ?? null });
					await this.refreshHeartbeatCatalog();
					this.showHeartbeat(heartbeat);
					return;
				}
				case "set": {
					const heartbeat = await this.agentConnection.setHeartbeat(
						command.schedule,
						command.instruction,
						command.deliveryMode,
					);
					this.patchConnectionState({ heartbeat });
					await this.refreshHeartbeatCatalog();
					this.showStatus(
						`Heartbeat set\nDelivery: ${heartbeat.deliveryMode ?? DEFAULT_HEARTBEAT_DELIVERY_MODE}\nNext run: ${heartbeat.nextRunAt ?? "-"}`,
					);
					return;
				}
				case "pause": {
					const heartbeat = await this.agentConnection.updateHeartbeat("pause");
					if (!heartbeat) {
						this.showStatus("No active heartbeat");
						return;
					}
					this.patchConnectionState({ heartbeat });
					await this.refreshHeartbeatCatalog();
					this.showStatus("Heartbeat paused");
					return;
				}
				case "resume": {
					const heartbeat = await this.agentConnection.updateHeartbeat("resume");
					if (!heartbeat) {
						this.showStatus("No active heartbeat");
						return;
					}
					this.patchConnectionState({ heartbeat });
					await this.refreshHeartbeatCatalog();
					this.showStatus(`Heartbeat resumed\nNext run: ${heartbeat.nextRunAt ?? "-"}`);
					return;
				}
				case "clear": {
					const heartbeat = await this.agentConnection.updateHeartbeat("clear");
					if (!heartbeat) {
						this.showStatus("No active heartbeat");
						return;
					}
					this.patchConnectionState({ heartbeat: null });
					await this.refreshHeartbeatCatalog();
					this.showStatus("Heartbeat cleared");
					return;
				}
			}
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async showHeartbeatManager(): Promise<void> {
		if (this.heartbeatManagerHandle) {
			this.heartbeatManagerHandle.focus();
			return;
		}
		try {
			await this.refreshHeartbeatCatalog();
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		const manager = new HeartbeatManagerComponent({
			getHeartbeats: () => this.getScopedHeartbeats(),
			getRows: () => this.ui.terminal.rows,
			onAction: (heartbeat, action) => this.manageHeartbeat(heartbeat, action),
			onClose: () => this.closeHeartbeatManager(),
			requestRender: () => this.ui.requestRender(),
		});
		this.heartbeatManager = manager;
		this.heartbeatManagerHandle = this.showFullPaneOverlay(manager, {
			fullWidth: true,
			suspendFullscreenMouse: true,
		});
		this.scheduleHeartbeatManagerRefresh();
	}

	private closeHeartbeatManager(): void {
		this.clearHeartbeatManagerRefreshTimer();
		this.heartbeatManagerHandle?.hide();
		this.heartbeatManagerHandle = undefined;
		this.heartbeatManager = undefined;
		this.ui.requestRender();
	}

	private scheduleHeartbeatManagerRefresh(): void {
		if (!this.heartbeatManager) {
			this.clearHeartbeatManagerRefreshTimer();
			return;
		}
		const nextRunAt = this.getScopedHeartbeats()
			.filter((heartbeat) => heartbeat.job.status === "active" && heartbeat.job.nextRunAt)
			.map((heartbeat) => Date.parse(heartbeat.job.nextRunAt!))
			.filter(Number.isFinite)
			.sort((left, right) => left - right)[0];
		if (nextRunAt === undefined) {
			this.clearHeartbeatManagerRefreshTimer();
			return;
		}
		const untilNextRun = nextRunAt - Date.now();
		const delay = untilNextRun > 0 ? Math.min(60_000, untilNextRun + 250) : 5_000;
		const refreshAt = Date.now() + delay;
		// Subagent snapshots re-derive this schedule constantly; keep an earlier
		// pending refresh instead of re-arming, or an overdue heartbeat's 5s
		// fallback would be postponed for as long as children stay busy.
		if (
			this.heartbeatManagerRefreshTimer &&
			this.heartbeatManagerRefreshAt !== undefined &&
			this.heartbeatManagerRefreshAt <= refreshAt
		) {
			return;
		}
		this.clearHeartbeatManagerRefreshTimer();
		this.heartbeatManagerRefreshAt = refreshAt;
		this.heartbeatManagerRefreshTimer = setTimeout(() => {
			this.heartbeatManagerRefreshTimer = undefined;
			this.heartbeatManagerRefreshAt = undefined;
			if (!this.heartbeatManager) {
				return;
			}
			void this.refreshHeartbeatCatalog().catch(() => this.scheduleHeartbeatManagerRefresh());
		}, delay);
		this.heartbeatManagerRefreshTimer.unref?.();
	}

	private clearHeartbeatManagerRefreshTimer(): void {
		if (this.heartbeatManagerRefreshTimer) {
			clearTimeout(this.heartbeatManagerRefreshTimer);
			this.heartbeatManagerRefreshTimer = undefined;
		}
		this.heartbeatManagerRefreshAt = undefined;
	}

	private async manageHeartbeat(
		heartbeat: AgentConnectionHeartbeat,
		action: AgentHeartbeatManagementAction,
	): Promise<void> {
		const updated = await this.agentConnection.manageHeartbeat(
			heartbeat.job.activeSessionId,
			heartbeat.job.id,
			action,
		);
		if (updated.source === "heartbeat" && updated.activeSessionId === this.connectionState?.activeSessionId) {
			this.patchConnectionState({ heartbeat: action === "stop" ? null : updated });
		}
		const remaining = this.heartbeatCatalog.filter((entry) => entry.job.id !== updated.id);
		this.applyHeartbeatCatalog(
			updated.status === "active" || updated.status === "paused"
				? [...remaining, { ...heartbeat, job: updated }]
				: remaining,
		);
		void this.refreshHeartbeatCatalog().catch(() => undefined);
	}

	private showHeartbeat(job: AgentCronJob | undefined): void {
		if (!job) {
			this.showStatus("No active heartbeat");
			return;
		}
		const next = job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : "-";
		const last = job.lastRunAt ? new Date(job.lastRunAt).toLocaleString() : "-";
		const lines = [
			theme.bold("Heartbeat"),
			"",
			`${theme.fg("dim", "Status:")} ${job.status}`,
			`${theme.fg("dim", "Every:")} ${job.schedule.expression}`,
			`${theme.fg("dim", "Delivery:")} ${job.deliveryMode ?? DEFAULT_HEARTBEAT_DELIVERY_MODE}`,
			`${theme.fg("dim", "Instruction:")} ${job.prompt}`,
			`${theme.fg("dim", "Next:")} ${next}`,
			`${theme.fg("dim", "Last:")} ${last}`,
			`${theme.fg("dim", "Runs:")} ${job.runCount}`,
		];
		if (job.lastError) {
			lines.push(`${theme.fg("dim", "Error:")} ${job.lastError}`);
		}
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(lines.join("\n"), 1, 0));
		this.ui.requestRender();
	}

	private handleChangelogCommand(): void {
		const changelogPath = getChangelogPath();
		const allEntries = parseChangelog(changelogPath);

		const changelogMarkdown =
			allEntries.length > 0
				? allEntries
						.reverse()
						.map((e) => e.content)
						.join("\n\n")
				: "No changelog entries found.";

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new DynamicBorder());
		this.chatContainer.addChild(new Text(theme.bold(theme.fg("accent", "What's New")), 1, 0));
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Markdown(changelogMarkdown, 1, 1, this.getMarkdownThemeWithSettings()));
		this.chatContainer.addChild(new DynamicBorder());
		this.ui.requestRender();
	}

	private capitalizeKey(key: string): string {
		return key
			.split("/")
			.map((k) =>
				k
					.split("+")
					.map((part) => (part === "esc" ? part : part.charAt(0).toUpperCase() + part.slice(1)))
					.join("+"),
			)
			.join("/");
	}

	private getAppKeyDisplay(action: AppKeybinding): string {
		return this.capitalizeKey(keyText(action));
	}

	private getEditorKeyDisplay(action: Keybinding): string {
		return this.capitalizeKey(keyText(action));
	}

	private getShortcutGuide(): string {
		const tab = this.getEditorKeyDisplay("tui.input.tab");
		const newLine = this.getEditorKeyDisplay("tui.input.newLine");
		const clearInput = this.getAppKeyDisplay("app.input.clear");
		const shortcutsKey = this.getAppKeyDisplay("app.shortcuts");
		const selectModel = this.getAppKeyDisplay("app.model.select") || "/model";
		const expandTools = this.getAppKeyDisplay("app.tools.expand");
		const expandMessages = this.getAppKeyDisplay("app.messages.expand");
		const expandEdits = this.getAppKeyDisplay("app.edits.expand");
		const toggleThinking = this.getAppKeyDisplay("app.thinking.toggle");
		const expandTurns = this.getAppKeyDisplay("app.turns.expand");
		const externalEditor = this.getAppKeyDisplay("app.editor.external");
		const promptStash = this.getAppKeyDisplay("app.prompt.stash");
		const pasteImage = this.getAppKeyDisplay("app.clipboard.pasteImage");

		return `
**Prompt**
\`!\` shell mode · \`/\` commands · \`@\` file paths
\`${tab}\` complete paths · \`${newLine}\` new line
\`${clearInput}\` interrupt · press twice to rewind or clear the prompt

**Controls**
\`${selectModel}\` select model · \`/effort\` set reasoning · \`${expandTools}\` tool output
\`${expandMessages}\` agent messages · \`${expandEdits}\` edit diffs · \`${toggleThinking}\` thinking blocks
\`${expandTurns}\` folded turns · \`${promptStash}\` stash prompt · \`${externalEditor}\` edit in \`$EDITOR\`
\`${pasteImage}\` paste image

**Help**
${shortcutsKey ? `\`${shortcutsKey}\` quick shortcuts · ` : ""}\`/hotkeys\` full reference
`;
	}

	private getHotkeysGuide(): string {
		const cursorUp = this.getEditorKeyDisplay("tui.editor.cursorUp");
		const cursorDown = this.getEditorKeyDisplay("tui.editor.cursorDown");
		const cursorLeft = this.getEditorKeyDisplay("tui.editor.cursorLeft");
		const cursorRight = this.getEditorKeyDisplay("tui.editor.cursorRight");
		const cursorWordLeft = this.getEditorKeyDisplay("tui.editor.cursorWordLeft");
		const cursorWordRight = this.getEditorKeyDisplay("tui.editor.cursorWordRight");
		const cursorLineStart = this.getEditorKeyDisplay("tui.editor.cursorLineStart");
		const cursorLineEnd = this.getEditorKeyDisplay("tui.editor.cursorLineEnd");
		const jumpForward = this.getEditorKeyDisplay("tui.editor.jumpForward");
		const jumpBackward = this.getEditorKeyDisplay("tui.editor.jumpBackward");
		const pageUp = this.getEditorKeyDisplay("tui.editor.pageUp");
		const pageDown = this.getEditorKeyDisplay("tui.editor.pageDown");
		const submit = this.getEditorKeyDisplay("tui.input.submit");
		const newLine = this.getEditorKeyDisplay("tui.input.newLine");
		const deleteWordBackward = this.getEditorKeyDisplay("tui.editor.deleteWordBackward");
		const deleteWordForward = this.getEditorKeyDisplay("tui.editor.deleteWordForward");
		const deleteToLineStart = this.getEditorKeyDisplay("tui.editor.deleteToLineStart");
		const deleteToLineEnd = this.getEditorKeyDisplay("tui.editor.deleteToLineEnd");
		const yank = this.getEditorKeyDisplay("tui.editor.yank");
		const yankPop = this.getEditorKeyDisplay("tui.editor.yankPop");
		const undo = this.getEditorKeyDisplay("tui.editor.undo");
		const tab = this.getEditorKeyDisplay("tui.input.tab");
		const clear = this.getAppKeyDisplay("app.clear");
		const clearInput = this.getAppKeyDisplay("app.input.clear");
		const interrupt = this.getAppKeyDisplay("app.interrupt");
		const shortcutsKey = this.getAppKeyDisplay("app.shortcuts");
		const exit = this.getAppKeyDisplay("app.exit");
		const selectModel = this.getAppKeyDisplay("app.model.select") || "/model";
		const expandTools = this.getAppKeyDisplay("app.tools.expand");
		const expandMessages = this.getAppKeyDisplay("app.messages.expand");
		const expandEdits = this.getAppKeyDisplay("app.edits.expand");
		const toggleThinking = this.getAppKeyDisplay("app.thinking.toggle");
		const focusSubagents = this.getAppKeyDisplay("app.subagents.focus");
		const manageHeartbeats = this.getAppKeyDisplay("app.heartbeats.open") || "/heartbeats";
		const externalEditor = this.getAppKeyDisplay("app.editor.external");
		const promptStash = this.getAppKeyDisplay("app.prompt.stash");
		const followUp = this.getAppKeyDisplay("app.message.followUp");
		const browseQueue = this.getAppKeyDisplay("app.message.navigateOlder");
		const reorderQueue = `${this.getAppKeyDisplay("app.message.moveEarlier")} / ${this.getAppKeyDisplay("app.message.moveLater")}`;
		const pasteImage = this.getAppKeyDisplay("app.clipboard.pasteImage");
		const viewportPageUp = this.getEditorKeyDisplay("tui.viewport.pageUp");
		const viewportPageDown = this.getEditorKeyDisplay("tui.viewport.pageDown");
		const viewportTop = this.getEditorKeyDisplay("tui.viewport.top");
		const viewportFollow = this.getEditorKeyDisplay("tui.viewport.follow");

		let hotkeys = `
**Navigation**
| Key | Action |
|-----|--------|
| \`${cursorUp}\` / \`${cursorDown}\` / \`${cursorLeft}\` / \`${cursorRight}\` | Move cursor / browse history (Up when empty) |
| \`${cursorWordLeft}\` / \`${cursorWordRight}\` | Move by word |
| \`${cursorLineStart}\` | Start of line |
| \`${cursorLineEnd}\` | End of line |
| \`${jumpForward}\` | Jump forward to character |
| \`${jumpBackward}\` | Jump backward to character |
| \`${pageUp}\` / \`${pageDown}\` | Scroll by page |

**Editing**
| Key | Action |
|-----|--------|
| \`${submit}\` | Send message |
| \`${newLine}\` | New line${process.platform === "win32" ? " (Ctrl+Enter on Windows Terminal)" : ""} |
| \`${deleteWordBackward}\` | Delete word backwards |
| \`${deleteWordForward}\` | Delete word forwards |
| \`${deleteToLineStart}\` | Delete to start of line |
| \`${deleteToLineEnd}\` | Delete to end of line |
| \`${yank}\` | Paste the most-recently-deleted text |
| \`${yankPop}\` | Cycle through the deleted text after pasting |
| \`${undo}\` | Undo |

**Other**
| Key | Action |
|-----|--------|
| \`${tab}\` | Path completion / accept autocomplete |
| \`${clearInput}\` | Clear input / cancel autocomplete |
| \`${clear}\` | Interrupt current operation (first) / exit (second) |
${interrupt ? `| \`${interrupt}\` | Interrupt current operation |\n` : ""}${shortcutsKey ? `| \`${shortcutsKey}\` | Show quick shortcuts |\n` : ""}| \`${exit}\` | Exit (when editor is empty) |
| \`${selectModel}\` | Open model selector |
| \`${expandTools}\` | Toggle tool output expansion |
| \`${expandMessages}\` | Toggle agent message expansion |
| \`${expandEdits}\` | Toggle edit diff expansion |
| \`${toggleThinking}\` | Toggle thinking block visibility |
| \`${focusSubagents}\` | Focus the subagent summary / open the scoped agents view |
| \`${manageHeartbeats}\` | Manage heartbeats |
| \`${externalEditor}\` | Edit message in external editor |
| \`${promptStash}\` | Stash or restore draft prompt |
| \`${followUp}\` | Queue follow-up message |
| \`${browseQueue}\` | Browse and edit queued messages |
| \`${reorderQueue}\` | Reorder the selected queued message |
| \`${pasteImage}\` | Paste image from clipboard |
| \`/\` | Slash commands |

**Fullscreen mode (\`/fullscreen\`)**
| Key | Action |
|-----|--------|
| \`${viewportPageUp}\` / \`${viewportPageDown}\` | Scroll transcript by page |
| \`${viewportTop}\` | Scroll to top |
| \`${viewportFollow}\` | Scroll to bottom and follow output |
| mouse wheel | Scroll transcript |
| mouse drag | Select and copy text |
| mouse click on link | Open link in browser |
`;

		const shortcuts = this.bindLocalSessionExtensions
			? this.getLocalSessionHost().getExtensionRunner().getShortcuts(this.keybindings.getEffectiveConfig())
			: undefined;
		if (shortcuts && shortcuts.size > 0) {
			hotkeys += `
**Extensions**
| Key | Action |
|-----|--------|
`;
			for (const [key, shortcut] of shortcuts) {
				const description = shortcut.description ?? shortcut.extensionPath;
				hotkeys += `| \`${formatKeyText(key)}\` | ${description} |\n`;
			}
		}

		return hotkeys;
	}

	private showShortcutGuide(): void {
		const hotkeys = this.getShortcutGuide();

		this.shortcutGuideContainer.clear();
		this.shortcutGuideContainer.addChild(new Spacer(1));
		this.shortcutGuideContainer.addChild(new Markdown(hotkeys.trim(), 1, 1, this.getMarkdownThemeWithSettings()));
		this.ui.requestRender();
	}

	/** D-96: `/me`, the same words as `relay me`, in the chat. */
	private async handleMeCommand(args: string): Promise<void> {
		const lines: string[] = [];
		try {
			await runMeCommand(args.split(/\s+/u).filter(Boolean), {
				cwd: this.getCurrentCwd(),
				command: "/me",
				print: (line) => lines.push(line),
			});
		} catch (error) {
			this.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		const [title, ...rest] = lines;
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(`${theme.bold(title ?? "")}\n${rest.join("\n")}`, 1, 0));
		this.ui.requestRender();
	}

	/** V1: a task verb in the chat. It prints what `relay <verb>` prints; /watch shows what is there and does not follow. */
	// ── The command set (decision 20, 1 Nov 2026): /login, /logout, /model, /resume, /status, /doctor ─────────────────

	/** Where each sign-in stands: the Relay account, claude, codex and the chat's AI. Never throws. */
	private async readSignIns(): Promise<SignIns> {
		const account = loadRelayAccount();
		const linked = isRelayAccountLinked();
		const ports = this.firstRunAgentsPorts();
		const [claude, codex] = await Promise.all(
			AGENT_NAMES.map(async (name): Promise<SignInState | undefined> => {
				const status = await ports.detect(name).catch(() => undefined);
				if (!status) return undefined;
				const detail = status.notAccount ? "API key" : status.plan;
				return {
					signedIn: status.signedIn,
					...(status.installed ? {} : { missing: true }),
					...(status.updateRequired ? { updateCommand: status.updateCommand ?? `${name} update` } : {}),
					...(detail ? { detail } : {}),
				};
			}),
		);
		const model = this.getCurrentModel();
		return {
			relay: { signedIn: linked, ...(linked && account?.githubLogin ? { detail: `@${account.githubLogin}` } : {}) },
			...(claude ? { claude } : {}),
			...(codex ? { codex } : {}),
			...(model ? { chat: `${model.id} · ${model.provider}` } : {}),
		};
	}

	/** Shows a picker of rows and resolves the id of the one picked, or undefined on Esc. */
	private async pickRow<T extends string>(
		title: string,
		rows: ReadonlyArray<{ id: T; line: string }>,
	): Promise<T | undefined> {
		const chosen = await this.showExtensionSelector(
			title,
			rows.map((row) => row.line),
		);
		return rows.find((row) => row.line === chosen)?.id;
	}

	/** /login: everything Relay signs in to, in one list; Enter signs in or connects that one. */
	private async handleLoginCommand(target?: LoginTarget): Promise<void> {
		let pick = target;
		if (!pick) {
			const signIns = await this.readSignIns();
			pick = await this.pickRow(
				"Log in\nYour Relay account, the agents tasks run on, and the chat's AI. Enter signs in or connects.",
				loginRows(signIns),
			);
			if (!pick) return;
		}
		if (pick === "relay") {
			await this.showRelaySignIn();
			// A message saved for the sign-in goes out now that the machine is signed in (D-71).
			this.spendGate?.resumeIfSignedIn();
			return;
		}
		if (pick === "api") {
			await this.showConfigurationMenu("providers");
			return;
		}
		await this.connectAgent(pick);
	}

	/** Installs an agent CLI (after asking) and runs its own login on this terminal, then says where it stands. */
	private async connectAgent(name: AgentName): Promise<void> {
		const ports = this.firstRunAgentsPorts();
		let status = await ports.detect(name).catch(() => undefined);
		if (!status?.installed && ports.npmFound && !(await ports.npmFound().catch(() => true))) {
			// Relay's native build needs no Node.js: with no npm here, installing is not attempted.
			this.showWarning(`${needsNodeMessage(name)}.`);
			return;
		}
		if (!status?.installed) {
			const install = await this.showExtensionConfirm(
				`Install ${name}?`,
				`Relay runs npm i -g ${AGENT_PACKAGES[name]}, then ${name}'s own login in this terminal.`,
			);
			if (!install) {
				this.showStatus(`${name} was not installed. /login connects it any time.`);
				return;
			}
			this.showStatus(`Installing ${name}…`);
			const installed = await ports.install(name);
			if (!installed.ok) {
				this.showError(
					npmNotFound(installed.tail)
						? `${needsNodeMessage(name)}.`
						: `${name} could not be installed: npm failed. Run npm i -g ${AGENT_PACKAGES[name]} in a shell to see why, then /login again.`,
				);
				return;
			}
		}
		if (status?.updateRequired) {
			// Too old to run: a sign-in would fail the same way, so the one fix is said instead.
			this.showWarning(status.updateRequired);
			return;
		}
		try {
			await ports.login(name);
		} catch (error) {
			this.showError(`${name}'s login did not start: ${error instanceof Error ? error.message : String(error)}.`);
			return;
		}
		status = await ports.detect(name).catch(() => undefined);
		if (status?.signedIn) {
			this.showStatus(
				`✓ ${name} connected${status.plan ? ` · your ${status.plan} plan` : ""}. Tasks can use it from now on.`,
			);
		} else {
			this.showWarning(
				`${name} is still not signed in. Run /login again, or ${name === "claude" ? "claude auth login" : "codex login"} in a shell.`,
			);
		}
	}

	/** /logout: what is signed in, in one list; Enter signs that one out. */
	private async handleLogoutCommand(): Promise<void> {
		const signIns = await this.readSignIns();
		const pick: LogoutTarget | undefined = await this.pickRow(
			"Log out\nPick what to sign out of. Nothing else changes.",
			logoutRows(signIns),
		);
		if (!pick) return;
		if (pick === "relay") {
			await this.handleAccountCommand("/account logout", "logout");
			return;
		}
		if (pick === "api") {
			await this.showLogoutSelector();
			return;
		}
		const binary = findOnPath(pick);
		if (!binary) {
			this.showError(
				`${pick} is not on your PATH here, so Relay cannot run its logout. Run it where ${pick} is installed.`,
			);
			return;
		}
		const code = await this.runWithTerminalHandedOver(
			() =>
				new Promise<number | null>((resolveRun) => {
					const child = spawn(binary, pick === "claude" ? ["auth", "logout"] : ["logout"], { stdio: "inherit" });
					child.on("error", () => resolveRun(null));
					child.on("close", (exit) => resolveRun(exit));
				}),
		);
		if (code === 0) this.showStatus(`${pick} is signed out. Tasks stop using it; /login connects it again.`);
		else
			this.showError(
				`${pick}'s logout ended with ${code === null ? "an error" : `exit ${code}`}. Run it in a shell to see why.`,
			);
	}

	/**
	 * /model with a place: "" (the picker), "chat", "claude" or "codex". True when it handled the command; false lets the
	 * older verbs (thinking, priority, shortlist) and a bare model search for the chat run as before.
	 */
	private async handleModelPlaceCommand(word: string, rest: string | undefined): Promise<boolean> {
		if (word === "" && rest === undefined) {
			const signIns = await this.readSignIns();
			const models = this.settingsManager.getAgentModels();
			const pick: ModelTarget | undefined = await this.pickRow(
				"Model\nThe chat's model and the model each agent runs tasks on, with the plan each pays with.",
				modelRows({
					...(signIns.chat ? { chat: signIns.chat } : {}),
					...(this.getCurrentModel() ? { effort: this.effortRowFact() } : {}),
					agents: {
						claude: {
							...(models.claude ? { model: models.claude } : {}),
							...(signIns.claude ? { state: signIns.claude } : {}),
						},
						codex: {
							...(models.codex ? { model: models.codex } : {}),
							...(signIns.codex ? { state: signIns.codex } : {}),
						},
					},
				}),
			);
			if (!pick) return true;
			if (pick === "chat") this.showModelSelector();
			else if (pick === "effort") this.handleEffortCommand("");
			else await this.pickAgentModel(pick);
			return true;
		}
		if (word === "chat") {
			await this.handleModelCommand(rest || undefined);
			return true;
		}
		if (word !== "claude" && word !== "codex") return false;
		if (!rest) {
			await this.pickAgentModel(word);
			return true;
		}
		const model = matchAgentModel(word, rest);
		if (!model) {
			this.showError(`${rest} is not a model ${word} offers here. /model ${word} lists them.`);
			return true;
		}
		this.saveAgentModel(word, model);
		return true;
	}

	/** Lists an agent's models and saves the one picked. */
	private async pickAgentModel(name: AgentName): Promise<void> {
		const current = this.settingsManager.getAgentModels()[name] ?? "default";
		const choices = agentModelChoices(name);
		const pick = await this.pickRow(
			`${name}'s model\nThe model ${name} runs tasks on, from the next task, in every repo on this machine. Now: ${current}.`,
			choices.map((choice) => ({
				id: choice.value,
				line: `${choice.value === current ? "● " : "  "}${choice.label.padEnd(26)}${choice.description ?? ""}`,
			})),
		);
		if (pick) this.saveAgentModel(name, pick);
	}

	private saveAgentModel(name: AgentName, model: string): void {
		this.settingsManager.setAgentModel(name, model === "default" ? undefined : model);
		this.showStatus(
			model === "default"
				? `${name} runs on its own model setting from the next task.`
				: `${name} runs on ${model} from the next task.`,
		);
	}

	/** This repository's past chats, read once a minute at most, for /resume's completion. */
	private pastChats: { at: number; chats: PastChat[]; reading?: Promise<void> } = { at: 0, chats: [] };

	private pastChatsForCompletion(): PastChat[] {
		if (Date.now() - this.pastChats.at > 60_000 && !this.pastChats.reading) {
			this.pastChats.reading = this.readPastChats()
				.then((chats) => {
					this.pastChats = { at: Date.now(), chats };
				})
				.catch(() => {
					this.pastChats = { at: Date.now(), chats: this.pastChats.chats };
				});
		}
		return this.pastChats.chats;
	}

	private async readPastChats(): Promise<PastChat[]> {
		return listPastChats(this.getCurrentCwd(), this.connectionState?.sessionDir);
	}

	/** /resume: this repository's past chats, newest first, with when and the first line; Enter continues one. */
	private async showResumePicker(): Promise<void> {
		let chats: PastChat[];
		try {
			chats = await this.readPastChats();
		} catch (error) {
			this.showError(
				`Relay could not read this repo's past chats: ${error instanceof Error ? error.message : String(error)}.`,
			);
			return;
		}
		this.pastChats = { at: Date.now(), chats };
		const rows = resumeRows(chats, Date.now(), this.connectionState?.sessionFile);
		if (rows.length === 0) {
			this.showWarning("No past chats on this machine yet. Every chat you have is kept, and /resume lists it here.");
			return;
		}
		const here = chats.filter((chat) => !chat.elsewhere && chat.messageCount > 0).length;
		const pick = await this.pickRow(
			`Resume a chat\n${rows.length} past chat${rows.length === 1 ? "" : "s"}, newest first${here > 0 && here < rows.length ? ", this folder's first" : ""}. A chat from another folder works in that folder.`,
			rows,
		);
		if (pick) await this.handleResumeSession(pick);
	}

	/** /status's second half: the background service and the sign-ins, one line each. */
	private async printMachineStatus(): Promise<void> {
		const [signIns, service] = await Promise.all([
			this.readSignIns(),
			(async () => {
				const { discoverOwnDaemons } = await import("../../cli/daemon-ps.js");
				const own = (await discoverOwnDaemons()).find((daemon) => daemon.isDefault);
				return own && own.status === "current"
					? {
							running: true,
							detail: [own.pid ? `pid ${own.pid}` : "", own.version ?? ""].filter(Boolean).join(" · "),
						}
					: { running: false };
			})().catch(() => ({ running: false })),
		]);
		const lines = machineLines({
			service: { ...service, chatAttached: this.options.daemonSocketPath !== undefined },
			signIns,
		});
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(
			new Text([theme.bold(lines[0]!), ...lines.slice(1).map((line) => theme.fg("text", line))].join("\n"), 1, 0),
		);
		this.ui.requestRender();
	}

	/**
	 * /doctor and /doctor --fix: `relay doctor`'s own report (`runDoctorCommand`, the reliability lane's checks), run in
	 * this process and printed in the chat line by line. Removing a second copy of Relay is asked here, in the chat.
	 */
	private async handleDoctorCommand(args = ""): Promise<void> {
		const words = splitSlashArgs(args);
		const fix = words.includes("--fix") || words.includes("fix");
		const verbose = words.includes("--verbose");
		this.showStatus(fix ? "Checking Relay's setup and fixing what it safely can…" : "Checking Relay's setup…");
		const lines: string[] = [];
		try {
			const { runDoctorCommand, defaultDoctorDeps, chatDoctorLine } = await import("../../cli/doctor-command.js");
			await runDoctorCommand(
				{
					fix,
					all: false,
					json: false,
					verbose,
					confirm: (question) => this.showExtensionConfirm("Relay doctor", question),
				},
				defaultDoctorDeps(),
				// In the chat the fix is a command here: "/doctor --fix", not the shell's "relay doctor --fix".
				(line) => lines.push(chatDoctorLine(line)),
			);
		} catch (error) {
			this.showError(plainFailure(`Relay's checks did not finish (${APP_NAME} doctor in a shell runs them)`, error));
			return;
		}
		const report = lines.join("\n").replace(/\s+$/u, "");
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(report || theme.fg("dim", "Relay's checks found nothing to say."), 1, 0));
		this.ui.requestRender();
	}

	private async handleTaskVerbCommand(verb: TaskVerb, args: string): Promise<boolean> {
		const lines: string[] = [];
		let code: number;
		try {
			code = await runTaskVerb(
				verb,
				splitSlashArgs(args),
				queueTaskPorts(this.getCurrentCwd(), {
					chat: true,
					print: (line) => lines.push(line),
					width: this.ui.terminal.columns,
					// A retry in the chat starts the queue's run, attached here, as the task card's Y does.
					startRun: async () => {
						const { queueStartPorts } = await import("./components/task-card-ports.js");
						return queueStartPorts(this.getCurrentCwd()).run();
					},
				}),
			);
		} catch (error) {
			// Decision 21: one sentence with the command; a raw error goes to the client log.
			this.showError(plainFailure(`/${verb} failed`, error));
			return false;
		}
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Text(lines.join("\n"), 1, 0));
		this.ui.requestRender();
		return code === 0;
	}

	/** D-96: learns what a message says about the person, and says so in one dim line. Never in the way. */
	private noteClientWords(text: string): void {
		if (!clientModelEnabled() || text.trimStart().startsWith("/")) return;
		try {
			const learned = learnFromChat(text, {
				agentDir: getAgentDir(),
				cwd: this.getCurrentCwd(),
				...(this.connectionState?.sessionId ? { sessionId: this.connectionState.sessionId } : {}),
			});
			const line = chatLearnedLine(learned);
			if (!line) return;
			this.chatContainer.addChild(new Text(theme.fg("dim", line), 1, 0));
			this.ui.requestRender();
		} catch {
			// What Relay knows about the person is never worth a failed message.
		}
	}

	private handleHotkeysCommand(): void {
		const hotkeys = this.getHotkeysGuide();

		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(new Markdown(hotkeys.trim(), 1, 1, this.getMarkdownThemeWithSettings()));
		this.ui.requestRender();
	}

	/**
	 * What every command does.
	 *
	 * The default answer is a page, not the manual: the surfaced commands under
	 * three headings, then the names that are off the front page, then one line
	 * that says the older names still run. "/help all" is the manual: every
	 * command with its description, and every older name with what it runs
	 * today. A short list only works if the long one is written down somewhere,
	 * and this is where: moving a command off the front page and out of every
	 * list at once is how a product loses a command without anyone deciding to
	 * remove it.
	 */
	private handleHelpCommand(all = false): void {
		const help = getSlashCommandHelp();
		const panel = new MenuPanel({ title: "Commands" });
		const list = new MenuList({ compact: true });
		const addLabel = (label: string): void => {
			if (list.children.length > 0) list.addChild(new Spacer(1));
			list.addChild(new TruncatedText(theme.fg("dim", label)));
		};
		// Decision 20: the command set in its groups, each with what it takes and the shell command that does the same.
		const usage = (row: { name: string; args?: string }) => `/${row.name}${row.args ? ` ${row.args}` : ""}`;
		// Capped, so the one long usage (/model's) does not push every description right; it takes two spaces instead.
		// Under 110 columns the shell forms go and the names close up, so every description fits (80×24 included).
		const columns = this.ui?.terminal?.columns ?? 140;
		const wide = columns >= 110;
		const nameColumn = Math.min(
			wide ? 26 : 20,
			Math.max(...SLASH_COMMAND_SURFACE.map((row) => usage(row).length)) + 3,
		);
		const descColumn = Math.max(...SLASH_COMMAND_SURFACE.map((row) => row.description.length)) + 3;
		for (const group of SLASH_COMMAND_GROUPS) {
			addLabel(group.label);
			for (const row of group.commands) {
				list.addChild(
					new MenuRow({
						primary:
							(usage(row).length + 2 > nameColumn ? `${usage(row)}  ` : usage(row).padEnd(nameColumn)) +
							theme.fg("muted", wide && row.shell ? row.description.padEnd(descColumn) : row.description) +
							(wide && row.shell ? theme.fg("dim", row.shell) : ""),
						selected: false,
					}),
				);
			}
		}
		if (all) {
			const width =
				Math.max(...help.more.map((row) => row.name.length + 1), ...help.olderNames.map((o) => o.name.length + 1)) +
				4;
			addLabel("more · each still runs when typed");
			for (const row of help.more) {
				list.addChild(
					new MenuRow({
						primary: `/${row.name}`.padEnd(width) + theme.fg("muted", row.description),
						selected: false,
					}),
				);
			}
			addLabel("older names");
			for (const older of help.olderNames) {
				list.addChild(
					new MenuRow({
						primary: `/${older.name}`.padEnd(width) + theme.fg("muted", `runs /${older.runs}`),
						selected: false,
					}),
				);
			}
		} else {
			list.addChild(new Spacer(1));
			// Wrapped, never cut: at 120 columns the cut fell on "relay help lists…" (acceptance run, 1 Nov 2026).
			list.addChild(
				new Text(
					theme.fg(
						"dim",
						`Type / for this list. Other commands and older names still run when typed: /help all lists them. ${APP_NAME} help lists the shell's.`,
					),
					0,
					0,
				),
			);
		}
		panel.addChild(list);
		this.chatContainer.addChild(new Spacer(1));
		this.chatContainer.addChild(panel);
		this.ui.requestRender();
	}

	private clearShortcutGuide(): void {
		if (this.shortcutGuideContainer.children.length === 0) {
			return;
		}
		this.shortcutGuideContainer.clear();
		this.ui.requestRender();
	}

	private async handleClearCommand(options: { name?: string; prompt?: string } = {}): Promise<void> {
		this.stopWorkingLoader();
		const retainedImages = options.prompt ? this.getPromptStashImages(options.prompt) : [];
		const restorePrompt = () => {
			if (!options.prompt) return;
			for (const [id, image] of retainedImages) this.pastedImages.set(id, image);
			this.editor.setText(options.prompt);
		};
		let created = false;
		try {
			const result = await this.agentConnection.newSession();
			if (result.cancelled) {
				restorePrompt();
				return;
			}
			created = true;
			await this.renderCurrentSessionState();
			for (const [id, image] of retainedImages) this.pastedImages.set(id, image);
			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(new Text(`${theme.fg("muted", "● New session started")}`, 1, 1));
			this.ui.requestRender();
			const images = options.prompt ? this.collectImagesFor(options.prompt) : undefined;
			if (options.name) await this.agentConnection.setSessionName(options.name);
			if (options.prompt) {
				this.editor.addToHistory?.(options.prompt);
				await this.agentConnection.prompt(options.prompt, { images });
			}
		} catch (error: unknown) {
			if (!created) {
				await this.handleFatalRuntimeError("Failed to create session", error);
				return;
			}
			restorePrompt();
			this.showError(error instanceof Error ? error.message : String(error));
		}
	}

	private async handleDebugCommand(): Promise<void> {
		const width = this.ui.terminal.columns;
		const height = this.ui.terminal.rows;
		const allLines = this.ui.render(width);
		try {
			const messages = await this.agentConnection.getMessages();
			const debugLogPath = getDebugLogPath();
			const debugData = [
				`Debug output at ${new Date().toISOString()}`,
				`Terminal: ${width}x${height}`,
				`Total lines: ${allLines.length}`,
				"",
				"=== All rendered lines with visible widths ===",
				...allLines.map((line, idx) => {
					const vw = visibleWidth(line);
					const escaped = JSON.stringify(line);
					return `[${idx}] (w=${vw}) ${escaped}`;
				}),
				"",
				"=== Agent messages (JSONL) ===",
				...messages.map((msg) => JSON.stringify(msg)),
				"",
			].join("\n");

			fs.mkdirSync(path.dirname(debugLogPath), { recursive: true });
			fs.writeFileSync(debugLogPath, debugData);

			this.chatContainer.addChild(new Spacer(1));
			this.chatContainer.addChild(
				new Text(`${theme.fg("muted", "● Debug log written")}\n${theme.fg("muted", debugLogPath)}`, 1, 1),
			);
			this.ui.requestRender();
		} catch (error: unknown) {
			this.showError(`Failed to write debug log: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	stop(options: { preserveAltScreen?: boolean } = {}): void {
		this.restoreStderr?.();
		this.restoreStderr = undefined;
		disposeNotifyHub();
		this.connectionNotices?.close();
		this.connectionNotices = undefined;
		this.savePromptDraftNow();
		this.unregisterSignalHandlers();
		this.clearCtrlCExitHint({ render: false });
		this.clearEscapeRepeat();
		if (this.settingsManager.getShowTerminalProgress()) {
			this.ui.terminal.setProgress(false);
		}
		this.stopWorkingLoader();
		this.discardRefineLoader();
		this.endFeatureHintRun();
		this.stopWorkingPulse();
		this.chatScreen?.stop();
		this.stopGoalTrayTimer();
		if (this.withdrawnTimer) {
			clearInterval(this.withdrawnTimer);
			this.withdrawnTimer = undefined;
		}
		this.stopPlanUsage();
		this.stopChatSurface();
		this.closeHeartbeatManager();
		this.clearExtensionTerminalInputListeners();
		this.footer.dispose();
		this.footerDataProvider.dispose();
		if (this.unsubscribe) {
			this.unsubscribe();
		}
		this.unsubscribeModelCatalog?.();
		this.unsubscribeModelCatalog = undefined;
		void this.rosterBar?.dispose();
		this.rosterBar = undefined;
		if (this.isInitialized) {
			this.ui.stop({
				preserveAltScreen: options.preserveAltScreen,
				flushFullscreen: options.preserveAltScreen ? false : undefined,
			});
			this.isInitialized = false;
		}
	}
}

function tildePath(path: string): string {
	const home = os.homedir();
	return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
