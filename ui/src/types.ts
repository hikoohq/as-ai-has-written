import {
  isMacShortcutPlatform,
  matchWorkbenchQuickSwitchDigit,
  stripHarnessDisplaySuffix,
} from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import { formatQuotaUnitValue } from "./quota-alert-model.js";
import type { ChatAttachmentItem } from "@hikoo-core/ai-weaver-ui/react";
import type { MarketIdentityHint } from "./market-identity-replace.js";
import {
  PROXY_NODE_DIRECT,
  PROXY_NODE_SYSTEM,
  hasIdentityNamePlaceholder,
  isExecutionPermissionMode,
  isValidHikooId,
  resolveIdentityNameTemplate,
  type BuiltinMcpListResult,
  type BuiltinMcpServerInfo,
  type BuiltinMcpToolInfo,
  type ChannelAuthActionInput,
  type ChannelAuthFlow,
  type ChannelBinding,
  type ChannelConfigField,
  type ChannelConfigGetResponse,
  type ChannelConnectionState,
  type ChannelPairingState,
  type ChannelSecretRevealResponse,
  type CoreIdentityItem,
  type CoreIdentityRef,
  type CoreIdentityResolvedTool,
  type EffectiveHistorianConfig,
  type ExecutionPermissionMode,
  type GatewayQuotaSnapshot,
  type GlobalHistorianConfig,
  type HarnessCapabilities,
  type HarnessMessage,
  type HarnessNativeCommand,
  type HarnessRecoverResult,
  type HarnessRecoveryAction,
  type HarnessSessionMetrics,
  type HistorianConfigMode,
  type HistorianJobSnapshot,
  type HistorianJobStarted,
  type HistorianJobState,
  type HistorianJobSummary,
  type HistorianSourceKind,
  type KnowledgeEntryDetail,
  type KnowledgeEntrySummary,
  type KnowledgeTier,
  type KnowledgeWriteMode,
  type MarketProvenance,
  type NetworkRoutingConfig,
  type ProxyNode,
  type QrMatrixData,
  type QuotaConsumptionAttributionMode,
  type QuotaScopeRef,
  type RowQuotaConsumptionSummary,
  type SendShortcut,
  type ShellBookmarkPageId,
  type UnifiedQuotaConsumptionSummary,
  type UnifiedQuotaSnapshot,
  type VendorRouteRule,
  type WorkspaceHistorianConfig,
  type WorkspaceOwnership,
} from "@hikoo-core/ai-law-contracts";
import type { GroupEvent as ScrollGroupEvent, Selection as ToolSelection } from "@hikoo-core/ai-scroll-spec";
import type { SessionLiveTurn, StatusTone } from "@hikoo-core/ai-weaver-ui/react";
import type {
  AskUserAnswerEntry,
  AskUserPendingItem,
  AskUserQuestion,
  AskUserScope,
  BoundaryApprovalAssignee,
  BoundaryApprovalDecider,
  BoundaryApprovalGrants,
  BoundaryApprovalRecord,
  ChannelAccountItem,
  ChannelListing as ChannelPluginGroup,
  CliGroup,
  CliGroupLayoutNode,
  CliGroupPane,
  CliGroupPaneKind,
  CreateGroupDraft as CreateGroupApprovalPlan,
  Delivery as RawDeliveryEvent,
  DocSummary as DocItem,
  DocThreadGroup as DocThread,
  GovernedActionDraft,
  GroupActiveMemberState,
  GroupActiveMemberSummary,
  GroupHistorianGetResponse,
  GroupIdleWatchConfig,
  GroupMemberIdentityUsage,
  GroupMemberUsage,
  GroupPatrolConfig,
  GroupSessionRotationConfig,
  GroupUsageCoverageNote,
  GroupUsageMetrics,
  GroupUsageRange,
  GroupUsageResponse,
  HistorianConfigStateResponse,
  HistorianIdentityChoice,
  HistorianWorkspaceConfigItem,
  IdleAlert,
  IdleWatchLane,
  IdleWatchMode,
  ListedTemplate,
  ListPrefs as RawListPrefs,
  LocalFileReadResult,
  Message,
  MessagePart,
  MessageQuote,
  ProgressDocument as ProgressRecord,
  ProgressReadResult as ProgressGetResponse,
  ProgressStatus,
  ProgressStep,
  ProgressStepStatus,
  ProjectGroup as RawProjectGroup,
  ProjectGroupMember as RawProjectGroupMember,
  RelayCheckpoint,
  RelayCheckpointSource,
  RelayCommandReceipt,
  RelayEvent as RawRelayEvent,
  RelayEventTool,
  RelayExternalSource,
  RelayIdentityOverride,
  RelayParticipantSession,
  RelaySubagentRun,
  RelaySubagentStatus,
  RelaySyncMode,
  RelayThreadDetailResponse,
  RelayThreadMeta,
  RelayThreadSummary as RawRelayThreadSummary,
  SecretaryApproval,
  SecretaryApprovalMode,
  SecretaryAuthor,
  SidebarSortableSectionId,
  SecretaryChannelSource,
  SecretaryConfig as RawSecretaryConfig,
  SecretaryDispatchSource,
  SecretaryMediaAttachment,
  SecretaryMessage as RawSecretaryMessage,
  SecretaryPermissionDomain,
  SecretaryPermissions,
  SecretarySessionInfo as RawSecretarySessionInfo,
  SecretarySummary as RawSecretarySummary,
  SecretaryUsageIdentityRow,
  SecretaryUsageRange,
  SecretaryUsageResponse,
  SecretaryUsageSection,
  TeamPlanMemberSpec,
  TemplateIssue,
  TuiHistorySupplement,
  TuiTakeoverStatus,
} from "../../src/contract.js";
import type { PrivateNativeCommandsSnapshot } from "../../src/native-command-policy.js";
export {
  type PrivateCommandAction,
  type PrivateCommandMode,
  type PrivateCommandResult,
  type PrivateCommandScope,
  type PrivateNativeCommandPolicy,
  type PrivateNativeCommandsSnapshot,
} from "../../src/native-command-policy.js";
import { formatFriendlyDeliveryReason, HIDDEN_DELIVERY_REASONS } from "./system-notice-pref.js";
export { Icon } from "./Icon.js";

export const SECRETARY_PERMISSION_DOMAINS: readonly SecretaryPermissionDomain[] = [
  "selfAndPreferences",
  "groupOperations",
  "knowledgeAndArchive",
  "workspaceAndRepos",
  "aiInfraAndTooling",
  "channelsAndPlugins",
];

export const SCOPED_SECRETARY_DOMAINS: readonly SecretaryPermissionDomain[] = [
  "selfAndPreferences",
  "groupOperations",
  "knowledgeAndArchive",
  "workspaceAndRepos",
  "aiInfraAndTooling",
];

export const CHIEF_ONLY_SECRETARY_DOMAINS: readonly SecretaryPermissionDomain[] = [
  "channelsAndPlugins",
];

export function isChiefOnlySecretaryDomain(domain: SecretaryPermissionDomain): boolean {
  return CHIEF_ONLY_SECRETARY_DOMAINS.includes(domain);
}

export const DEFAULT_SECRETARY_PERMISSIONS: Readonly<SecretaryPermissions> = {
  selfAndPreferences: true,
  groupOperations: true,
  knowledgeAndArchive: true,
  workspaceAndRepos: false,
  aiInfraAndTooling: false,
  channelsAndPlugins: false,
};

export function resolveSecretaryPermissions(
  source?: Pick<SecretaryConfig, "permissions"> | null,
): SecretaryPermissions {
  return {
    selfAndPreferences: source?.permissions?.selfAndPreferences ?? DEFAULT_SECRETARY_PERMISSIONS.selfAndPreferences,
    groupOperations: source?.permissions?.groupOperations ?? DEFAULT_SECRETARY_PERMISSIONS.groupOperations,
    knowledgeAndArchive: source?.permissions?.knowledgeAndArchive ?? DEFAULT_SECRETARY_PERMISSIONS.knowledgeAndArchive,
    workspaceAndRepos: source?.permissions?.workspaceAndRepos ?? DEFAULT_SECRETARY_PERMISSIONS.workspaceAndRepos,
    aiInfraAndTooling: source?.permissions?.aiInfraAndTooling ?? DEFAULT_SECRETARY_PERMISSIONS.aiInfraAndTooling,
    channelsAndPlugins: source?.permissions?.channelsAndPlugins ?? DEFAULT_SECRETARY_PERMISSIONS.channelsAndPlugins,
  };
}

export {
  PROXY_NODE_DIRECT,
  PROXY_NODE_SYSTEM,
  hasIdentityNamePlaceholder,
  type AskUserAnswerEntry,
  type AskUserPendingItem,
  type AskUserQuestion,
  type AskUserScope,
  type BoundaryApprovalAssignee,
  type BoundaryApprovalDecider,
  type BoundaryApprovalGrants,
  type BoundaryApprovalRecord,
  type BuiltinMcpListResult,
  type BuiltinMcpServerInfo,
  type BuiltinMcpToolInfo,
  type ChannelAccountItem,
  type ChannelAuthActionInput,
  type ChannelAuthFlow,
  type ChannelBinding,
  type ChannelConfigField,
  type ChannelConfigGetResponse,
  type ChannelConnectionState,
  type ChannelPairingState,
  type ChannelPluginGroup,
  type ChannelSecretRevealResponse,
  type CreateGroupApprovalPlan,
  type DocItem,
  type DocThread,
  type GatewayQuotaSnapshot,
  type GroupActiveMemberState,
  type GroupActiveMemberSummary,
  type GroupHistorianGetResponse,
  type GroupIdleWatchConfig,
  type GroupMemberIdentityUsage,
  type GroupMemberUsage,
  type GroupPatrolConfig,
  type GroupSessionRotationConfig,
  type GroupUsageCoverageNote,
  type GroupUsageMetrics,
  type GroupUsageRange,
  type GroupUsageResponse,
  type HistorianConfigStateResponse,
  type HistorianIdentityChoice,
  type HistorianWorkspaceConfigItem,
  type HarnessMessage,
  type HarnessNativeCommand,
  type HarnessRecoverResult,
  type HarnessRecoveryAction,
  type HarnessSessionMetrics,
  type IdleWatchLane,
  type IdleWatchMode,
  type LocalFileReadResult,
  type MarketProvenance,
  type MessagePart,
  type MessageQuote,
  type NetworkRoutingConfig,
  type ProgressGetResponse,
  type ProgressRecord,
  type ProgressStatus,
  type ProgressStep,
  type ProgressStepStatus,
  type ProxyNode,
  type QrMatrixData,
  type RelayCheckpoint,
  type RelayCheckpointSource,
  type RelayCommandReceipt,
  type RelayEventTool,
  type RelayExternalSource,
  type RelayIdentityOverride,
  type RelayParticipantSession,
  type RelaySubagentRun,
  type RelaySubagentStatus,
  type RelaySyncMode,
  type RelayThreadDetailResponse,
  type RelayThreadMeta,
  type GovernedActionDraft,
  type SecretaryApproval,
  type SecretaryApprovalMode,
  type SecretaryChannelSource,
  type SecretaryDispatchSource,
  type SecretaryMediaAttachment,
  type SecretaryPermissionDomain,
  type SecretaryPermissions,
  type SecretaryUsageIdentityRow,
  type SecretaryUsageRange,
  type SecretaryUsageResponse,
  type SecretaryUsageSection,
  type QuotaConsumptionAttributionMode,
  type RowQuotaConsumptionSummary,
  type UnifiedQuotaConsumptionSummary,
  type TuiHistorySupplement,
  type TuiTakeoverStatus,
  type CoreIdentityRef,
  type EffectiveHistorianConfig,
  type ExecutionPermissionMode,
  type GlobalHistorianConfig,
  type HistorianConfigMode,
  type HistorianJobSnapshot,
  type HistorianJobStarted,
  type HistorianJobState,
  type HistorianJobSummary,
  type HistorianSourceKind,
  type KnowledgeEntryDetail,
  type KnowledgeEntrySummary,
  type KnowledgeTier,
  type KnowledgeWriteMode,
  type WorkspaceHistorianConfig,
  type SendShortcut,
  type TeamPlanMemberSpec,
  type ToolSelection,
  type VendorRouteRule,
  type CliGroup,
  type CliGroupLayoutNode,
  type CliGroupPane,
  type CliGroupPaneKind,
  type SidebarSortableSectionId,
};

export type ListPrefs = Omit<RawListPrefs, "sectionOrder"> & {
  sectionOrder?: SidebarSortableSectionId[];
};

export interface CliGroupSaveOptions {
  requireExisting?: boolean;
}

export interface CliGroupSaveResult {
  group: CliGroup | null;
  cliGroups?: CliGroup[];
  skippedDeleted?: boolean;
}

export interface CliGroupGitInspectResult {
  isGitRepo: boolean;
  gitRoot?: string;
  currentBranch?: string;
  workspaceId?: string;
  repoId?: string;
  repoName?: string;
}

export interface CliGroupCreateWorktreeResult {
  path: string;
  branch: string;
  gitRoot: string;
  workspaceId?: string;
  repoId?: string;
}

export interface CliGroupsNavRequest {
  seq: number;
  terminalId?: string;
  cwd?: string;
  selectedHarnessId?: string;
  action?: string;
}

export interface SecretaryRotateResponse {
  config: SecretaryConfig;
  session: SecretarySessionInfo;
  recordId: string;
  previousRecordId: string;
  summary: string;
  nativeArchived?: boolean;
}

export interface ListPrefsBatchItem {
  key: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface ArchivedCompletedEntry {
  key: string;
  wasPinned: boolean;
}

export interface ArchiveCompletedResponse {
  prefs: ListPrefs;
  archived: ArchivedCompletedEntry[];
}

export type GroupFallbackMode = "prompt" | "auto";

export interface CreateGroupResponse {
  workspaceId: string;
  createdGroup?: boolean;
  initialTaskId?: string;
  initialTaskError?: string;
  startedMembers?: string[];
  failedStarts?: { memberId: string; error: string }[];
  startDeferred?: boolean;
}

export interface GroupFallbackConfig {
  maxWaitHours?: number;
  mode?: GroupFallbackMode;
}

export type MemberFallbackOrigin = CoreIdentityRef;

export type MemberFallbackDecisionKind = "wait" | "fallback" | "none_available";

export type MemberFallbackReason =
  | "within_threshold"
  | "threshold_exceeded"
  | "primary_unavailable"
  | "no_candidates_configured"
  | "all_candidates_unavailable";

export interface MemberFallbackDecision {
  decision: MemberFallbackDecisionKind;
  reason: MemberFallbackReason;
  mode: GroupFallbackMode;
  maxWaitHours: number;
  waitHours: number | null;
  resetsAt: string | null;
  recommendedFallback?: string;
  primaryUnavailable?: true;
}

export interface MemberFallbackStatus {
  active: boolean;
  origin?: MemberFallbackOrigin;
  originLabel?: string;
  originRecovered?: boolean;
  originAutoRestoreReady?: boolean;
  decision?: MemberFallbackDecision;
  recommendedLabel?: string;
}

export type ExplicitPermissionMode = Exclude<ExecutionPermissionMode, "inherit">;

export function isExplicitPermissionMode(value: unknown): value is ExplicitPermissionMode {
  return isExecutionPermissionMode(value) && value !== "inherit";
}

export function resolveEffectivePermissionMode(
  target: {
    permissionMode?: ExecutionPermissionMode;
    legacyPermissionMode?: ExplicitPermissionMode;
    identityRef?: string;
    identity?: string | null;
    harness?: string | null;
    fallbackOrigin?: MemberFallbackOrigin;
  },
  identities?: readonly (IdentityOption | StandardIdentityItem)[],
): ExplicitPermissionMode | undefined {
  if (isExplicitPermissionMode(target.permissionMode)) return target.permissionMode;
  if (target.permissionMode === "inherit") return undefined;
  if (isExplicitPermissionMode(target.legacyPermissionMode)) return target.legacyPermissionMode;
  if (!identities?.length) return undefined;
  const fromRef = (ref: { identity?: string | null; harness?: string | null }) => {
    const id = ref.identity?.trim();
    const h = ref.harness?.trim();
    const found = id
      ? identities.find((i) => i.ref?.identity === id || ("id" in i && i.id === `identity:${id}`))
      : h
        ? identities.find((i) => (!i.ref?.identity && i.ref?.harness === h) || ("id" in i && i.id === `harness:${h}`))
        : undefined;
    return isExplicitPermissionMode(found?.legacyPermissionMode) ? found.legacyPermissionMode : undefined;
  };
  const primary = target.identityRef?.startsWith("identity:")
    ? { identity: target.identityRef.slice(9) }
    : target.identityRef?.startsWith("harness:")
      ? { harness: target.identityRef.slice(8) }
      : { identity: target.identity, harness: target.harness };
  return fromRef(primary) ?? (target.fallbackOrigin ? fromRef(target.fallbackOrigin) : undefined);
}

export type MemberMemoryMode = "continuous" | "stateless";
export type { BusySendMode } from "@hikoo-core/ai-law-contracts";

export type SecretarySessionInfo = Omit<RawSecretarySessionInfo, "capabilities" | "running"> & {
  running?: boolean;
  capabilities: Omit<RawSecretarySessionInfo["capabilities"], "steer"> & {
    steer?: boolean;
  };
};

export interface GroupMember extends RawProjectGroupMember {
  permissionMode?: ExecutionPermissionMode;
  memoryMode?: MemberMemoryMode;
  fallbackIdentities?: string[];
  fallbackIdentityHints?: Record<string, MarketIdentityHint>;
  fallbackOrigin?: MemberFallbackOrigin;
}

export interface Group extends RawProjectGroup {
  avatar?: string;
  members: GroupMember[];
  fallback?: GroupFallbackConfig;
  allowNonLeadSecretaryContact?: boolean;
}

export type RelayIdentityRef = CoreIdentityRef;
export type ChannelListItem = ChannelAccountItem;
export type GroupTemplateItem = Omit<ListedTemplate, "members" | "userTags"> & {
  avatar?: string;
  members: GroupMember[];
  fallback?: GroupFallbackConfig;
  idleWatch?: Group["idleWatch"];
  userTags?: string[];
};
export type IdleAlertItem = Omit<IdleAlert, "idleSinceMs"> & { idleSinceMs?: number };
export type TeamPlanApprovalData = NonNullable<SecretaryApproval["teamPlan"]>;
export type ChatMessage = Message & {
  xSecretary?: Partial<SecretaryAuthor>;
  xSecretaryCc?: string[];
  attachments?: ChatAttachmentItem[];
  xAttachmentOnly?: boolean;
};
export type SecretaryConfig = RawSecretaryConfig & {
  permissionMode?: ExecutionPermissionMode;
  fallback?: GroupFallbackConfig;
  fallbackIdentities?: string[];
  fallbackIdentityHints?: Record<string, MarketIdentityHint>;
  fallbackOrigin?: MemberFallbackOrigin;
};
export type SecretarySummary = RawSecretarySummary & {
  permissionMode?: ExecutionPermissionMode;
  legacyPermissionMode?: ExplicitPermissionMode;
  lastCompletedSeq?: number;
  lastCompletedAt?: string;
  fallbackOrigin?: MemberFallbackOrigin;
  fallbackIdentities?: string[];
  fallbackStatus?: MemberFallbackStatus;
};
export type RelayThreadSummary = RawRelayThreadSummary & {
  lastCompletedSeq?: number;
  lastCompletedAt?: string;
};
export interface SecretaryChannelDeliveryNotice {
  code?: string;
  channelName?: string;
  accountLabel?: string;
  reason?: string;
  muted?: boolean;
}

export type SecretaryMessage = Omit<RawSecretaryMessage, "kind"> & {
  kind?: RawSecretaryMessage["kind"] | "channel-delivery-warning";
  channelDelivery?: SecretaryChannelDeliveryNotice;
  anchorSeq?: number;
  attachments?: ChatAttachmentItem[];
  mediaAttachments?: SecretaryMediaAttachment[];
  xAttachmentOnly?: boolean;
};

export type WorkspaceFileGitStatus = "M" | "A" | "D" | "R" | "U" | "dirty";
export type WorkspaceFileReadonlyReason = "HIKOO_INTERNAL" | "GIT_INTERNAL" | "TOO_LARGE" | "SYMLINK" | "BINARY";

export interface WorkspaceFileEntry {
  name: string;
  relativePath: string;
  kind: "file" | "dir" | "symlink";
  /** Missing until the contents of a folder have been measured. */
  size?: number;
  sizePartial?: boolean;
  mtime: string;
  hidden?: boolean;
  protected?: boolean;
  isCloned?: boolean;
  isGitRepo?: boolean;
  gitStatus?: WorkspaceFileGitStatus;
  dirtyCount?: number;
  changeReason?: "git" | "recent";
}

export interface WorkspaceRepoGitSummary {
  relativePath: string;
  repoId?: string;
  branch?: string;
  dirtyCount: number;
  unpushedCount: number;
  hasUpstream: boolean;
  gitStatusUnknown?: boolean;
  isCloned: boolean;
  clonedFrom?: string;
  clonedAt?: string;
}

export interface WorkspaceFilesListResponse {
  workspaceId: string;
  rootPath: string;
  relativePath: string;
  hasDocsDir: boolean;
  hiddenCount: number;
  totalBytes?: number;
  totalBytesPartial?: boolean;
  entries: WorkspaceFileEntry[];
  repos: WorkspaceRepoGitSummary[];
  truncated?: boolean;
}

export interface WorkspaceFileReadResponse {
  relativePath: string;
  name: string;
  kind: "text" | "image" | "binary";
  size: number;
  mtime: string;
  editable: boolean;
  readonlyReason?: WorkspaceFileReadonlyReason;
  content?: string;
  isMarkdown?: boolean;
  tooLarge?: boolean;
  truncated?: boolean;
  etag?: string;
  imageDataUrl?: string;
  imageTooLarge?: boolean;
}

export interface WorkspaceFileWriteResponse {
  relativePath: string;
  size: number;
  mtime: string;
  etag: string;
}

export interface WorkspaceDirtyRepoDetail {
  relativePath: string;
  name: string;
  branch?: string;
  dirtyCount: number;
  unpushedCount: number;
  hasUpstream: boolean;
  sampleFiles?: string[];
}

export interface WorkspaceDirtyGitConfirmation {
  code: "GIT_DIRTY_CONFIRM_REQUIRED";
  dirtyRepos: WorkspaceDirtyRepoDetail[];
  confirmToken: string;
}

export interface WorkspaceFilesTrashResponse {
  trashed: string[];
  skipped: Array<{
    path: string;
    reason: string;
    reasonCode?: string;
    code: "PROTECTED" | "IN_USE" | "NOT_FOUND" | "TRASH_UNAVAILABLE" | "FAILED";
    kind: "protected" | "in_use" | "failed";
  }>;
  freedBytes: number;
  prunedRepoIds: string[];
}

export interface WorkspaceFilesSignal {
  seq: number;
  workspaceId?: string;
}

export interface WorkspaceCleanupSummary {
  workspaceId: string;
  totalBytes: number;
  totalBytesPartial?: boolean;
  recommendedReclaimBytes: number;
  ownership?: WorkspaceOwnership | "unknown";
  hikooManagedReclaimBytes?: number;
  groupCompleted: boolean;
  archived: boolean;
}
export type RelayEvent = RawRelayEvent extends infer E
  ? E extends { type: "user" }
    ? E & { attachments?: ChatAttachmentItem[]; xAttachmentOnly?: boolean }
    : E
  : never;
export type { ChatAttachmentItem };
export type DeliveryEvent = RawDeliveryEvent & {
  xTurnId?: string;
  xDeliveryError?: { code?: string; path?: string };
};
export type AckEvent = Extract<ScrollGroupEvent, { type: "ack" }>;
export type GroupEvent = ChatMessage | DeliveryEvent | AckEvent;

const CHANNEL_EGRESS_STATIC_HOSTS: Record<string, string> = {
  "hikoo.channel-telegram": "api.telegram.org",
  "hikoo.channel-whatsapp": "web.whatsapp.com",
  "hikoo.channel-line": "api.line.me",
};

function fieldStringValue(fields: readonly ChannelConfigField[] | undefined, key: string): string | undefined {
  const field = fields?.find((item) => item.key === key);
  if (!field || field.kind === "secret") return undefined;
  return typeof field.value === "string" && field.value.trim() ? field.value.trim() : undefined;
}

function extractUrlHost(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw).hostname || undefined;
  } catch {
    return undefined;
  }
}

function resolveChannelProbeHost(
  pluginId: string,
  fields?: readonly ChannelConfigField[],
): string | undefined {
  if (pluginId === "hikoo.channel-lark") {
    const domain = fieldStringValue(fields, "domain");
    if (domain === "feishu") return "open.feishu.cn";
    if (domain === "lark") return "open.larksuite.com";
    if (domain === "custom") return extractUrlHost(fieldStringValue(fields, "customBaseUrl"));
    return undefined;
  }
  if (pluginId === "hikoo.channel-wechat") {
    const custom = fieldStringValue(fields, "apiBaseUrl");
    return custom ? extractUrlHost(custom) : "ilinkai.weixin.qq.com";
  }
  return CHANNEL_EGRESS_STATIC_HOSTS[pluginId];
}

function isLoopbackHost(host: string): boolean {
  return (
    host === "localhost" ||
    host === "::1" ||
    host === "::ffff:127.0.0.1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

function formatEgressNodeLabel(nodeId: string, nodes: readonly ProxyNode[]): string {
  if (nodeId === PROXY_NODE_DIRECT) return t("written.channels.field.egressDirect", "直连（DIRECT）");
  if (nodeId === PROXY_NODE_SYSTEM) return t("written.channels.field.egressSystem", "跟随系统代理（SYSTEM）");
  const found = nodes.find((n) => n.id === nodeId);
  if (!found) return t("written.channels.nodeMissing", "{id}（节点不存在）", { id: nodeId });
  const base = `${found.name} (${found.protocol.toUpperCase()} ${found.host}:${found.port})`;
  return found.enabled === false ? t("written.channels.nodeDisabled", "{base} · 已停用", { base }) : base;
}

function hostMatchesDomainPattern(host: string, pattern: string): boolean {
  const h = host.toLowerCase();
  const p = pattern.trim().toLowerCase();
  if (!p) return false;
  if (p.startsWith("*.")) return h.endsWith(p.slice(1));
  return h === p;
}

export function describeChannelMatchedEgress(
  pluginId: string,
  routing?: NetworkRoutingConfig,
  fields?: readonly ChannelConfigField[],
): string {
  if (!routing) return t("written.channels.egressAutoRule", "按「网关 → 网络代理」出口路由规则自动匹配。");
  const probeHost = resolveChannelProbeHost(pluginId, fields);
  if (!probeHost) return t("written.channels.egressAutoDomain", "按「网关 → 网络代理」出口路由规则按实际请求域匹配。");
  const name = probeHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (isLoopbackHost(name)) {
    return t("written.channels.egressHitLoopback", "当前按规则命中（{host}）：本机回环 → {node}", {
      host: name,
      node: formatEgressNodeLabel(PROXY_NODE_DIRECT, routing.nodes),
    });
  }
  for (const rule of routing.rules) {
    if (rule.enabled === false) continue;
    if (rule.domains.some((d) => hostMatchesDomainPattern(name, d))) {
      return t("written.channels.egressHitRule", "当前按规则命中（{host}）：{rule} → {node}", {
        host: name,
        rule: rule.label,
        node: formatEgressNodeLabel(rule.nodeId, routing.nodes),
      });
    }
  }
  const fallbackId = routing.defaultNodeId || PROXY_NODE_SYSTEM;
  return t("written.channels.egressHitDefault", "当前按规则命中（{host}）：默认兜底 → {node}", {
    host: name,
    node: formatEgressNodeLabel(fallbackId, routing.nodes),
  });
}

export type MainAppSection = "chat" | "secretary" | "groups" | "templates" | "historian" | "usage";

export interface MainSectionNavPayload {
  pageId?: string;
  section?: MainAppSection;
  workspaceId?: string;
  secretaryId?: string;
  tab?: string;
  itemId?: string;
  memberId?: string;
  intentId?: string;
  action?: string;
  returnPageId?: ShellBookmarkPageId;
  selectedHarnessId?: string;
  cwd?: string;
  firstTask?: string;
  quickSwitchIndex?: number;
}

export interface QuickSwitchRequest {
  index: number;
  seq: number;
}

export interface PendingQuickSwitchFocus {
  selectionId: string;
  kind: "group" | "secretary" | "relay" | "cli";
  seq: number;
}

export const QUICK_SWITCH_HINT_DELAY_MS = 150;
export { isMacShortcutPlatform };

export function matchQuickSwitchDigitEvent(
  event: Pick<
    KeyboardEvent,
    "type" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "code" | "repeat" | "defaultPrevented"
  > & { isComposing?: boolean; keyCode?: number },
  platform?: string,
): number | null {
  if (event.defaultPrevented || event.repeat) return null;
  return matchWorkbenchQuickSwitchDigit(event, platform);
}

export function isQuickSwitchModifierKey(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> & { isComposing?: boolean },
  platform?: string,
): boolean {
  if (event.isComposing || event.altKey || event.shiftKey) return false;
  const isMac = isMacShortcutPlatform(platform);
  return isMac
    ? event.key === "Meta" && !event.ctrlKey
    : event.key === "Control" && !event.metaKey;
}

export function shouldConsumePendingQuickSwitchFocus(params: {
  pending: PendingQuickSwitchFocus | null;
  selectedId: string | null;
  visible: boolean;
  modalOpen: boolean;
  ready: boolean;
}): boolean {
  const { pending, selectedId, visible, modalOpen, ready } = params;
  return Boolean(pending && visible && !modalOpen && ready && selectedId === pending.selectionId);
}

/**
 * B07: Focuses only the active CLI pane's xterm textarea (or scrolls a non-terminal active pane).
 * Never falls back to an arbitrary first `.xterm-helper-textarea` across sibling panes.
 */
export function focusActiveCliPaneElement(
  root: Pick<ParentNode, "querySelectorAll"> | null | undefined,
  activePaneId: string,
): "focused-terminal" | "scrolled-pane" | "none" {
  if (!root || !activePaneId) return "none";
  const panes = root.querySelectorAll<HTMLElement>("[data-pane-id]");
  for (const el of Array.from(panes)) {
    if (el.dataset.paneId !== activePaneId) continue;
    const ta = el.querySelector<HTMLElement>(".xterm-helper-textarea");
    if (ta) {
      ta.focus({ preventScroll: true });
      return "focused-terminal";
    }
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
      return "scrolled-pane";
    }
    return "none";
  }
  return "none";
}

export interface VisibleQuickSwitchBuckets<T> {
  pinned: readonly T[];
  secretary: readonly T[];
  group: readonly T[];
  relayWorkspaceGroups: readonly { expanded: boolean; entries: readonly T[] }[];
  cli: readonly T[];
  external: readonly T[];
  archived: readonly T[];
  sortableOrder: readonly SidebarSortableSectionId[];
  sectionOpen: Readonly<Record<"pinned" | SidebarSortableSectionId | "archived", boolean>>;
  limit?: number;
}

/**
 * Collects up to `limit` (default 9) top-level visible sidebar sessions in exact rendered order:
 * expanded pinned -> expanded user-ordered sections (with expanded relay workspace groups) -> expanded archived.
 */
export function collectVisibleQuickSwitchEntries<T>(buckets: VisibleQuickSwitchBuckets<T>): T[] {
  const max = buckets.limit ?? 9;
  const out: T[] = [];
  const push = (list: readonly T[]) => {
    for (const item of list) {
      if (out.length >= max) return;
      out.push(item);
    }
  };
  if (buckets.pinned.length > 0 && buckets.sectionOpen.pinned) {
    push(buckets.pinned);
  }
  for (const section of buckets.sortableOrder) {
    if (out.length >= max) break;
    if (!buckets.sectionOpen[section]) continue;
    if (section === "secretary") push(buckets.secretary);
    else if (section === "group") push(buckets.group);
    else if (section === "relay") {
      for (const group of buckets.relayWorkspaceGroups) {
        if (out.length >= max) break;
        if (group.expanded) push(group.entries);
      }
    } else if (section === "cli") push(buckets.cli);
    else if (section === "external") push(buckets.external);
  }
  if (out.length < max && buckets.archived.length > 0 && buckets.sectionOpen.archived) {
    push(buckets.archived);
  }
  return out;
}

export type OnboardingCreateSecretaryRequest = {
  seq: number;
  selectedHarnessId?: string;
};

export type OnboardingBrowseTemplatesRequest = {
  seq: number;
  tab?: "market" | "cloudstone";
  selectedHarnessId?: string;
};

export interface SecretaryHandoffRequest {
  secretaryId: string;
  autoEnable: boolean;
  firstTask?: string;
  seq: number;
}

export interface TemplateHandoffRequest {
  templateId: string;
  instantiate: boolean;
  firstTask?: string;
  seq: number;
}

export interface GroupCreatePrefillRequest {
  seq: number;
  firstTask?: string;
  rootPath?: string;
}

export interface SeatResumeRequest {
  workspaceId: string;
  memberId: string;
  recordId?: string;
  seq: number;
}

export interface ChannelListResponse {
  channels: ChannelPluginGroup[];
  networkRouting?: NetworkRoutingConfig;
}

export const SECRETARY_PREFIX = "__secretary__:";
export const secretarySelection = (id: string) => `${SECRETARY_PREFIX}${id}`;
export const selectedSecretaryId = (selection: string | null): string | null =>
  selection?.startsWith(SECRETARY_PREFIX) ? selection.slice(SECRETARY_PREFIX.length) : null;

export const RELAY_PREFIX = "__relay__:";
export const relaySelection = (workspaceId: string, threadId: string) =>
  `${RELAY_PREFIX}${workspaceId}:${threadId}`;
export function parseRelaySelection(
  selection: string | null,
): { workspaceId: string; threadId: string } | null {
  if (!selection?.startsWith(RELAY_PREFIX)) return null;
  const rest = selection.slice(RELAY_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  return { workspaceId: rest.slice(0, sep), threadId: rest.slice(sep + 1) };
}

export const CLI_GROUP_PREFIX = "__cli__:";
export const cliGroupSelection = (groupId: string) => `${CLI_GROUP_PREFIX}${groupId}`;
export const selectedCliGroupId = (selection: string | null): string | null =>
  selection?.startsWith(CLI_GROUP_PREFIX) ? selection.slice(CLI_GROUP_PREFIX.length) : null;

export const INTERNAL_DELIVERY_REASONS = new Set([
  "SENDING",
  "STEER_SENDING",
  "STEER_INJECTED",
  "STEER_QUEUED",
  "STEER_FALLBACK_QUEUED",
  "USER_QUEUED",
  "USER_INTERRUPT_QUEUED",
  "READ_ACKNOWLEDGED",
  "USER_REQUESTED_RESEND",
  "IDLE_WATCH_LEAD",
  "MEMBER_CONFIRMED",
  ...HIDDEN_DELIVERY_REASONS,
]);

export type ResolvedIdentityTool = CoreIdentityResolvedTool;

export interface ToolCatalog {
  skills: { id: string; name: string; targetId: string; digest?: string }[];
  mcps: { id: string; name: string; targetId: string; digest?: string }[];
  combinations: { id: string; name: string; items: { kind: "skill" | "mcp"; id: string }[] }[];
}

export type AdapterCapabilitiesEntry = Pick<
  HarnessCapabilities,
  | "mcp"
  | "skills"
  | "dispatchOnly"
  | "openTui"
  | "tuiResume"
  | "openDesktop"
  | "openDesktopDirectory"
  | "modelOverride"
  | "reasoningEfforts"
  | "permissionModes"
  | "contextWindowOverride"
  | "supportedModelProtocols"
  | "nativeCommands"
  | "quotaMode"
> & {
  displayName?: string;
  supportsOfflineQuota?: boolean;
};

export type AdapterCapabilitiesMap = Record<string, AdapterCapabilitiesEntry>;
export { resolveTuiCapabilities } from "./tui-capabilities.js";

export function resolveMemberIdentity<T extends IdentityOption | StandardIdentityItem>(
  member: Partial<Pick<GroupMember, "identity" | "harness">> | null | undefined,
  identities?: readonly T[] | null,
): T | undefined {
  if (!member || !identities?.length) return undefined;
  if (member.identity) {
    return (
      identities.find((item) => !item.default && item.ref?.identity === member.identity) ??
      identities.find((item) => item.ref?.identity === member.identity)
    );
  }
  if (member.harness) {
    return (
      identities.find((item) => item.default && item.ref?.harness === member.harness) ??
      identities.find((item) => !item.ref?.identity && item.ref?.harness === member.harness)
    );
  }
  return undefined;
}

export function resolveMemberIdentityName(
  member: Partial<Pick<GroupMember, "identity" | "harness">>,
  identities?: readonly (IdentityOption | StandardIdentityItem)[] | null,
): string {
  const matched = resolveMemberIdentity(member, identities);
  return matched ? stripHarnessDisplaySuffix(matched.name).trim() : "";
}

export function memberDisplayName(
  member: Pick<GroupMember, "name" | "overrideName"> &
    Partial<Pick<GroupMember, "id" | "identity" | "harness">>,
  identityOrList?: string | readonly (IdentityOption | StandardIdentityItem)[] | null,
): string {
  const raw = member.overrideName?.trim() || stripHarnessDisplaySuffix(member.name);
  if (!hasIdentityNamePlaceholder(raw)) return raw;
  const resolved =
    typeof identityOrList === "string"
      ? stripHarnessDisplaySuffix(identityOrList)
      : Array.isArray(identityOrList)
        ? resolveMemberIdentityName(member, identityOrList)
        : "";
  return resolveIdentityNameTemplate(raw, resolved, [member.identity, member.harness, member.id]);
}

const MEMBER_TONES = ["gold", "ink", "seal"] as const;
export function memberAvatarTone(memberId: string, isLead = false): "seal" | "gold" | "ink" {
  if (isLead) return "seal";
  let hash = 0;
  for (let i = 0; i < memberId.length; i += 1) hash = (hash * 31 + memberId.charCodeAt(i)) | 0;
  return MEMBER_TONES[Math.abs(hash) % MEMBER_TONES.length];
}

export function resolveMemberAvatar(
  member: Pick<GroupMember, "overrideAvatar" | "identity" | "harness" | "fallbackOrigin"> | null | undefined,
  identities?: readonly IdentityOption[],
): string | undefined {
  if (!member) return undefined;
  const matched = identities?.length
    ? identities.find(
        (item) =>
          (member.identity && item.ref.identity === member.identity) ||
          (!member.identity && member.harness && item.ref.harness === member.harness),
      )
    : undefined;
  const identityAvatar = matched?.avatar?.trim() || undefined;
  if (member.fallbackOrigin) return identityAvatar;
  const override = member.overrideAvatar?.trim();
  if (override) return override;
  return identityAvatar;
}

export function encodeSecretaryIdentityKey(ref: { identity?: string | null; harness?: string | null } | null | undefined): string {
  if (!ref) return "";
  if (ref.identity?.trim()) return `identity:${ref.identity.trim()}`;
  if (ref.harness?.trim()) return `harness:${ref.harness.trim()}`;
  return "";
}

export function decodeSecretaryIdentityKey(key: string): { identity: string | null; harness: string | null } {
  const trimmed = key.trim();
  if (trimmed.startsWith("harness:") && trimmed.length > 8) {
    return { identity: null, harness: trimmed.slice(8) };
  }
  if (trimmed.startsWith("identity:") && trimmed.length > 9) {
    return { identity: trimmed.slice(9), harness: null };
  }
  if (trimmed) return { identity: trimmed, harness: null };
  return { identity: null, harness: null };
}

export function formatQuotaBrief(quota?: UnifiedQuotaSnapshot | GatewayQuotaSnapshot): string | null {
  if (!quota || (quota.state !== "exhausted" && quota.state !== "low")) return null;
  if (quota.state === "exhausted") return t("written.quota.exhausted", "已耗尽");
  if (typeof quota.remaining === "number" && Number.isFinite(quota.remaining)) {
    const val = formatQuotaUnitValue(quota.remaining, quota.unit);
    return quota.unit === "percent"
      ? t("written.quota.lowValue", "额度偏低 {value}", { value: val })
      : t("written.quota.lowBalanceValue", "余额偏低 {value}", { value: val });
  }
  return t("written.quota.low", "额度偏低");
}

export function resolveSecretaryIdentity(
  secretary: { identity?: string; harness?: string } | null | undefined,
  identities?: readonly StandardIdentityItem[],
): StandardIdentityItem | undefined {
  if (!secretary || (!secretary.identity && !secretary.harness) || !identities?.length) return undefined;
  const key = encodeSecretaryIdentityKey(secretary);
  return identities.find(
    (item) =>
      item.id === key ||
      (secretary.identity && item.ref?.identity === secretary.identity) ||
      (!secretary.identity && secretary.harness && item.ref?.harness === secretary.harness),
  );
}

export function secretaryDisplayName(
  secretary: { id?: string; name?: string; identity?: string; harness?: string } | null | undefined,
  identityOrList?: string | readonly StandardIdentityItem[] | null,
  fallback = "秘书",
): string {
  const raw = secretary?.name?.trim() || fallback;
  if (!hasIdentityNamePlaceholder(raw)) return raw;
  const resolved =
    typeof identityOrList === "string"
      ? stripHarnessDisplaySuffix(identityOrList)
      : Array.isArray(identityOrList)
        ? stripHarnessDisplaySuffix(resolveSecretaryIdentity(secretary, identityOrList)?.name ?? "")
        : "";
  return resolveIdentityNameTemplate(raw, resolved, [secretary?.identity, secretary?.harness, secretary?.id, fallback]);
}

export function resolveSecretaryAvatar(
  secretary: { avatar?: string; identity?: string; harness?: string; fallbackOrigin?: MemberFallbackOrigin } | null | undefined,
  identities?: readonly StandardIdentityItem[],
): string | undefined {
  if (!secretary) return undefined;
  const identityAvatar = resolveSecretaryIdentity(secretary, identities)?.avatar?.trim() || undefined;
  if (secretary.fallbackOrigin) return identityAvatar;
  const own = secretary.avatar?.trim();
  if (own) return own;
  return identityAvatar;
}

export interface TemplateListResponse {
  templates: GroupTemplateItem[];
  issues: TemplateIssue[];
}

export interface GroupProgressSummary {
  status: ProgressStatus;
  done: number;
  total: number;
  blockedCount: number;
  activeStepTitle?: string;
  blockedTitle?: string;
  updatedAt: string;
}

export interface GroupSummary {
  workspaceId: string;
  name: string;
  avatar?: string;
  rootPath: string;
  members: number;
  disabledMembers?: number;
  lifecycle?: "active" | "paused" | "completed";
  workspaceArchived?: boolean;
  secretaryId?: string;
  coSecretaryIds?: string[];
  runningCount?: number;
  onlineCount?: number;
  errorCount?: number;
  pendingBoundaryApprovals?: number;
  lastCompletedSeq?: number;
  activeMembers?: GroupActiveMemberSummary[];
  activeSince?: string;
  lastActivityAt?: string;
  progress?: GroupProgressSummary;
}

/**
 * Unified group archive check across sidebar listPrefs, explicit workspace.archived,
 * and legacy completed groups (so archiving/restoring in Workspaces reflects immediately).
 */
export function isGroupArchived(
  group: Pick<GroupSummary, "workspaceId" | "lifecycle" | "workspaceArchived">,
  listPrefs?: Pick<ListPrefs, "pinned" | "archived"> | null,
): boolean {
  const key = groupListKey(group.workspaceId);
  if (listPrefs?.pinned?.includes(key)) return false;
  if (typeof group.workspaceArchived === "boolean") return group.workspaceArchived;
  if (listPrefs?.archived?.includes(key)) return true;
  return group.lifecycle === "completed";
}

export function groupCoSecretaryIds(
  source?: { secretaryId?: string; coSecretaryIds?: readonly string[] } | null,
): string[] {
  if (!source) return [];
  const raw = source.coSecretaryIds;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const primary = source.secretaryId?.trim() ?? "";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const id = typeof item === "string" ? item.trim() : "";
    if (!id || id === primary || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function groupHasSecretary(
  source: { secretaryId?: string; coSecretaryIds?: readonly string[] } | null | undefined,
  secretaryId: string,
): boolean {
  if (!source || !secretaryId) return false;
  return source.secretaryId === secretaryId || groupCoSecretaryIds(source).includes(secretaryId);
}

export function groupAllowsNonLeadSecretaryContact(
  source?: { allowNonLeadSecretaryContact?: boolean } | null,
): boolean {
  return source?.allowNonLeadSecretaryContact === true;
}

export function applyAllowNonLeadSecretaryContact<T extends { allowNonLeadSecretaryContact?: boolean }>(
  group: T,
  enabled: boolean,
): T {
  const next = { ...group };
  if (enabled) next.allowNonLeadSecretaryContact = true;
  else delete next.allowNonLeadSecretaryContact;
  return next;
}

export interface WorkspaceItem {
  id: string;
  name: string;
  rootPath: string;
  description?: string;
  userTags?: string[];
  archived?: boolean;
  workspaceArchived?: boolean;
  hasGroup?: boolean;
  hasRelay?: boolean;
  groupName?: string;
  groupLifecycle?: "active" | "paused" | "completed";
  repoCount?: number;
  rootMissing?: boolean;
}

export type IdentityOption = Omit<CoreIdentityItem, "id" | "default" | "userTags" | "fromMarket" | "marketCategories" | "tools" | "issues"> & {
  ref: { identity?: string; harness?: string };
  default?: boolean;
  userTags?: string[];
  fromMarket?: boolean;
  marketCategories?: string[];
  tools?: ToolSelection[];
  legacyPermissionMode?: ExplicitPermissionMode;
  issues: unknown[];
};

export type StandardIdentityItem = Omit<IdentityOption, "ref"> & {
  id: string;
  ref?: { identity?: string; harness?: string };
};

export interface CatalogResponse {
  groups: GroupSummary[];
  workspaces: WorkspaceItem[];
  identities: IdentityOption[];
  tools?: ToolCatalog;
  adapterCapabilities?: AdapterCapabilitiesMap;
  defaultRules?: string;
  issues: { kind?: string; workspaceId?: string; file?: string; message?: string }[];
  idleAlerts?: IdleAlertItem[];
  secretaries?: SecretarySummary[];
  chiefSecretaryId?: string;
  relayThreads?: RelayThreadSummary[];
  cliGroups?: CliGroup[];
  listPrefs?: ListPrefs;
}

export interface GroupDetailResponse {
  group: Group;
  workspaceId: string;
  rootPath: string;
  worktreesByMember: Record<string, MemberWorktree[]> | null;
}

export interface ReplyPreview {
  id: string;
  seq: number;
  from: string;
  text: string;
  xSecretary?: Partial<SecretaryAuthor>;
  xAuthorSnapshot?: ChatMessage["xAuthorSnapshot"];
}

export interface UnreportedTurnNotice {
  id: string;
  afterSeq: number;
  ts: string;
  memberId: string;
  memberName?: string;
  preview: string;
  text: string;
}

export interface ActiveDeliveryItem {
  messageId: string;
  seq: number;
  to: string;
}

export interface QueuedDeliveryItem {
  messageId: string;
  seq: number;
  to: string;
  position: number;
  text: string;
  canInterrupt: boolean;
}

export interface CliGroupCleanupWorktreeResult {
  cleaned: boolean;
  dirty: boolean;
}
export interface ChatListResponse {
  group: Group;
  events: GroupEvent[];
  cursors: Record<string, number>;
  sending: string[];
  steering: string[];
  activeDeliveries?: ActiveDeliveryItem[];
  queuedDeliveries?: QueuedDeliveryItem[];
  boundaryApprovals?: BoundaryApprovalRecord[];
  hasMore?: boolean;
  oldestSeq?: number;
  totalMessages?: number;
  replyPreviews?: Record<string, ReplyPreview>;
  unreportedTurns?: UnreportedTurnNotice[];
}

export interface MemberWorktree {
  repoId: string;
  branch: string;
  path: string;
  relativePath: string;
}

export interface MemberStatusItem {
  memberId: string;
  sessionId?: string;
  recordId?: string;
  memoryMode?: MemberMemoryMode;
  status: { state: string; reason?: string };
  warnings?: { code: string; name?: string }[];
  capabilities?: {
    steer?: boolean;
    interrupt?: boolean;
    openTui?: boolean;
    tuiResume?: boolean;
    openDesktop?: boolean;
    recoveryActions?: readonly HarnessRecoveryAction[];
  };
  gatewayId?: string;
  quotaScope?: QuotaScopeRef;
  quota?: UnifiedQuotaSnapshot;
  fallback?: MemberFallbackStatus;
  tui?: TuiTakeoverStatus;
  metrics?: HarnessSessionMetrics;
}

export interface MemberContextRecordItem {
  id: string;
  createdAt: string;
  isCurrent: boolean;
}

export interface DocsListResponse {
  docsDir: string;
  groups: DocThread[];
  ungrouped: DocItem[];
}

export interface DocReadResponse {
  doc: DocItem;
  content: string;
}

export interface TaskOverviewStep {
  id: string;
  title: string;
  status: ProgressStepStatus;
  owner?: string;
}

export interface TaskOverviewGroup {
  workspaceId: string;
  groupName: string;
  status: ProgressStatus | null;
  steps: TaskOverviewStep[];
  members?: { id: string; name: string; identity?: string; harness?: string }[];
}

export interface TaskOverviewResponse {
  groups: TaskOverviewGroup[];
}

export interface TaskAssignResult {
  progress: ProgressRecord;
  step: ProgressStep;
  message?: { id: string; seq: number };
  targetState: string;
  needsStart: boolean;
}

export interface TaskReassignResult extends TaskAssignResult {
  previousOwner?: string;
}

export interface TaskSetStatusResult {
  progress: ProgressRecord;
  step: ProgressStep;
  started?: boolean;
}

export interface StartConfirmRequest {
  memberId: string;
  memberName: string;
  identityLabel: string;
  stepId?: string;
  taskTitle?: string;
  quotaExhausted?: boolean;
}

export interface SecretaryActiveTurn {
  messageId: string;
  seq?: number;
}

export interface SecretaryQueuedTurn {
  messageId: string;
  seq: number;
  position: number;
  text: string;
  canInterrupt: boolean;
}

export interface SecretaryStateResponse {
  config: SecretaryConfig;
  legacyPermissionMode?: ExplicitPermissionMode;
  isChief?: boolean;
  permissions?: SecretaryPermissions;
  pendingSetup?: boolean;
  session: SecretarySessionInfo;
  activeTurn?: SecretaryActiveTurn;
  queuedTurns?: SecretaryQueuedTurn[];
  quotaScope?: QuotaScopeRef;
  quota?: UnifiedQuotaSnapshot;
  fallbackStatus?: MemberFallbackStatus;
  userTags?: string[];
  fromMarket?: boolean;
  market?: MarketProvenance;
  marketCategories?: string[];
  chat: SecretaryMessage[];
  hasMore: boolean;
  oldestSeq: number | null;
  approvals: SecretaryApproval[];
  recentApprovals?: SecretaryApproval[];
  pendingApprovals: number;
  managedGroupIds: string[];
  coManagedGroupIds?: string[];
  soul?: string;
  memory?: string;
  liveTurn?: SessionLiveTurn;
  nodeId?: string;
  tuiHistory?: TuiHistorySupplement;
  nativeCommands?: PrivateNativeCommandsSnapshot;
}

export type SecretaryChatPageResponse = Pick<SecretaryStateResponse, "chat" | "hasMore" | "oldestSeq">;

export interface WrittenChangedPayload {
  workspaceId?: string;
  chatChanged?: boolean;
  eventType?: "message" | "delivery" | "ack";
  lastActivityAt?: string;
  docsChanged?: boolean;
  filesChanged?: boolean;
  progressChanged?: boolean;
  idleAlert?: boolean;
  secretaryChanged?: boolean;
  secretaryId?: string;
  groupChanged?: boolean;
  relayChanged?: boolean;
  threadId?: string;
  listPrefsChanged?: boolean;
  cliGroupsChanged?: boolean;
  orgChartChanged?: boolean;
  historianChanged?: boolean;
  knowledgeChanged?: boolean;
  distillJob?: Omit<HistorianJobSnapshot, "draft">;
}

export interface HistorianKnowledgeListResponse {
  entries: KnowledgeEntrySummary[];
  workspaceNames: Record<string, string>;
}

export interface HistorianJobsListResponse {
  jobs: HistorianJobSummary[];
  workspaceNames: Record<string, string>;
}

export interface HistorianRunStart {
  started: true;
  jobId: string;
  workspaceId: string;
}

export function groupLifecycle(group?: { lifecycle?: string } | null): "active" | "paused" | "completed" {
  return group?.lifecycle === "paused" || group?.lifecycle === "completed" ? group.lifecycle : "active";
}

export function shortNativeId(value: string): string {
  const clean = value.trim();
  return clean.length > 14 ? `${clean.slice(0, 8)}…${clean.slice(-4)}` : clean;
}

/** Human-readable repository label: explicit name → directory segment of path → fallback label. */
export function repoDisplayName(
  repo: { id: string; name?: string; path?: string },
  fallback = "未知仓库",
): string {
  const named = repo.name?.trim();
  if (named) return named;
  const segment = repo.path?.replace(/[\\/]+$/, "").split(/[\\/]/).pop()?.trim();
  return segment || fallback;
}

export function isErrorSessionState(state: string | undefined): boolean {
  return state === "error" || state === "exited" || state === "unknown";
}

export function statusTone(state: string): StatusTone {
  if (state === "running" || state === "starting") return "working";
  if (state === "idle") return "ok";
  if (isErrorSessionState(state)) return "error";
  return "idle";
}

export function statusLabel(state: string): string {
  const map: Record<string, string> = {
    stopped: t("written.status.stopped", "待命"),
    starting: t("written.status.working", "工作中"),
    idle: t("written.status.idle", "空闲"),
    running: t("written.status.working", "工作中"),
    unknown: t("written.status.error", "异常"),
    exited: t("written.status.error", "异常"),
    error: t("written.status.error", "异常"),
  };
  return map[state] ?? state;
}

export function toneForSecretaryState(state: string, busy = false): StatusTone {
  if (busy || state === "running" || state === "starting") return "working";
  if (state === "idle") return "ok";
  if (isErrorSessionState(state)) return "error";
  return "idle";
}

export function labelForSecretaryState(state: string, busy = false): string {
  if (busy) return t("written.sec.state.working", "工作中");
  const map: Record<string, string> = {
    disabled: t("written.sec.state.disabled", "已停用"),
    stopped: t("written.sec.state.stopped", "待命"),
    starting: t("written.sec.state.working", "工作中"),
    idle: t("written.sec.state.idle", "空闲"),
    running: t("written.sec.state.working", "工作中"),
    unknown: t("written.sec.state.error", "异常"),
    exited: t("written.sec.state.error", "异常"),
    error: t("written.sec.state.error", "异常"),
  };
  return map[state] ?? state;
}

export function friendlyDeliveryReason(reason: string, uncertain = false): string {
  const trimmed = reason.trim();
  if (trimmed === "SCHEDULED_TASK") {
    return t("written.delivery.reasonScheduledTask", "定时任务投递失败");
  }
  if (trimmed === "MEMBER_DISABLED") {
    return t("written.delivery.reasonMemberDisabled", "该成员已停用，未执行投递");
  }
  return formatFriendlyDeliveryReason(reason, uncertain);
}

export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function formatDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return t("written.time.today", "今天");
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return t("written.time.yesterday", "昨天");
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function formatDocTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0"), mm = String(d.getMinutes()).padStart(2, "0");
  return sameDay ? `${hh}:${mm}` : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

export function formatByteSize(bytes?: number, partial?: boolean): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  const prefix = partial ? "≥ " : "";
  if (bytes < 1024) return `${prefix}${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${prefix}${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${prefix}${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${prefix}${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatRelativeTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return t("written.time.justNow", "刚刚");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("written.time.minAgo", "{n} 分钟前", { n: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return t("written.time.hourAgo", "{n} 小时前", { n: diffHour });
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function messageAuthorLabel(
  msg: Pick<ChatMessage, "from" | "xSecretary" | "xAuthorSnapshot">,
  memberNames: ReadonlyMap<string, string>,
): string {
  if (msg.from === "user") return "我";
  if (msg.from === "system") return "系统";
  if (msg.from === "secretary" && msg.xSecretary?.name) return `${msg.xSecretary.name}（秘书）`;
  const snap = msg.xAuthorSnapshot?.name?.trim();
  return snap || memberNames.get(msg.from) || msg.from;
}

export function messagePreview(text: string, maxLen = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen)}…` : flat;
}

export function isSendShortcutTriggered(
  event: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean },
  shortcut: SendShortcut | undefined,
): boolean {
  if (event.key !== "Enter") return false;
  if ((shortcut ?? "enter") === "mod-enter") {
    return event.ctrlKey || event.metaKey;
  }
  return !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
}

export function sendShortcutLabel(shortcut: SendShortcut | undefined): string {
  return (shortcut ?? "enter") === "mod-enter" ? "⌘ / Ctrl + Enter" : "Enter";
}

export function sendShortcutHintPair(shortcut: SendShortcut | undefined): string {
  return (shortcut ?? "enter") === "mod-enter"
    ? t("written.shortcut.modEnterPair", "⌘ / Ctrl + Enter 发送 · Enter 换行")
    : t("written.shortcut.enterPair", "Enter 发送 · Shift + Enter 换行");
}

export function channelStateMeta(
  state: ChannelConnectionState,
  authFlow?: { mode?: string; status?: string } | null,
): { label: string; tone: StatusTone } {
  if (state === "connecting" && authFlow?.mode === "webhook") {
    return {
      label: authFlow.status?.trim() || t("written.channelState.waitingWebhook", "等待 Webhook"),
      tone: "waiting",
    };
  }
  const map: Record<ChannelConnectionState, { label: string; tone: StatusTone }> = {
    connected: { label: t("written.channelState.connected", "已连接"), tone: "ok" },
    connecting: { label: t("written.channelState.connecting", "连接中"), tone: "working" },
    reconnecting: { label: t("written.channelState.reconnecting", "重连中"), tone: "waiting" },
    error: { label: t("written.channelState.error", "异常"), tone: "error" },
    stopped: { label: t("written.channelState.stopped", "已停止"), tone: "idle" },
  };
  return map[state] ?? { label: state, tone: "idle" };
}

export function channelLabelOf(ch: Pick<ChannelConfigGetResponse, "pluginId" | "displayName">): string {
  return ch.displayName?.trim() || ch.pluginId.replace(/^hikoo\.channel-/, "");
}

export function channelAccountKey(pluginId: string, accountId: string): string {
  return `${pluginId}:${accountId}`;
}

export function channelAccountTitle(
  acc: Pick<ChannelAccountItem, "pluginId" | "displayName" | "accountId" | "label">,
): string {
  const platform = channelLabelOf(acc);
  const rawLabel = acc.label?.trim();
  const isUuidLike = /^account-[0-9a-f-]{12,}$/i.test(acc.accountId);
  const name =
    rawLabel ||
    (acc.accountId === "default"
      ? t("written.channels.defaultAccount", "默认账号")
      : isUuidLike
        ? t("written.channels.unnamedAccount", "未命名账号")
        : acc.accountId);
  return `${platform} · ${name}`;
}

export function flattenChannelAccounts(groups: readonly ChannelPluginGroup[]): ChannelAccountItem[] {
  return groups.flatMap((g) => g.accounts);
}

function hashQueryString(hash: string): string {
  const qIdx = hash.indexOf("?");
  if (qIdx >= 0) return hash.slice(qIdx + 1);
  const bare = hash.replace(/^#/, "");
  return bare.includes("=") ? bare : "";
}

export function parseSectionFromHash(hash: string): MainAppSection {
  const query = hashQueryString(hash);
  if (!query) return "chat";
  const section = new URLSearchParams(query).get("section");
  if (
    section === "chat" ||
    section === "secretary" ||
    section === "groups" ||
    section === "templates" ||
    section === "historian" ||
    section === "usage"
  ) {
    return section;
  }
  return "chat";
}

const STALE_SECTION_HASH_PARAMS = [
  "workspaceId",
  "secretaryId",
  "tab",
  "itemId",
  "memberId",
  "intentId",
  "action",
  "selectedHarnessId",
  "cwd",
] as const;

/** Synchronize `section` into the URL hash while preserving `#embedded` and avoiding stale cross-section params. */
export function buildSectionHash(
  rawHash: string,
  section: MainAppSection,
  opts?: { clearSubViewParams?: boolean },
): string {
  const qIdx = rawHash.indexOf("?");
  const hasPrefix = qIdx >= 0 || (rawHash.startsWith("#") && rawHash.length > 1 && !rawHash.slice(1).includes("="));
  const prefix = qIdx >= 0 ? rawHash.slice(0, qIdx) : hasPrefix ? rawHash : "";
  const query = qIdx >= 0 ? rawHash.slice(qIdx + 1) : !hasPrefix ? rawHash.replace(/^#/, "") : "";
  const params = new URLSearchParams(query);
  const current = params.get("section");
  if (current === section && !opts?.clearSubViewParams) return rawHash;
  if (current !== null || opts?.clearSubViewParams) {
    for (const key of STALE_SECTION_HASH_PARAMS) params.delete(key);
  }
  params.set("section", section);
  const nextQuery = params.toString();
  return prefix ? `${prefix}?${nextQuery}` : `#${nextQuery}`;
}

/** Clear stale deep-link sub-view params (`tab`, `workspaceId`, etc.) after an explicit in-section switch. */
export function clearStaleSubViewHash(section: MainAppSection): void {
  if (typeof window === "undefined") return;
  const raw = window.location.hash;
  if (!raw) return;
  const nextHash = buildSectionHash(raw, section, { clearSubViewParams: true });
  if (nextHash !== raw) {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${nextHash}`);
  }
}

export function parseNavFromHash(hash: string): MainSectionNavPayload {
  const query = hashQueryString(hash);
  if (!query) return {};
  const params = new URLSearchParams(query);
  const sectionRaw = params.get("section");
  const section: MainAppSection | undefined =
    sectionRaw === "chat" ||
    sectionRaw === "secretary" ||
    sectionRaw === "groups" ||
    sectionRaw === "templates" ||
    sectionRaw === "historian" ||
    sectionRaw === "usage"
      ? sectionRaw
      : undefined;
  const workspaceId = params.get("workspaceId") || undefined;
  const secretaryId = params.get("secretaryId") || undefined;
  const tab = params.get("tab") || undefined;
  const itemId = params.get("itemId") || undefined;
  const memberId = params.get("memberId") || undefined;
  const intentId = params.get("intentId") || undefined;
  const action = params.get("action") || undefined;
  const selectedHarnessId = params.get("selectedHarnessId");
  const cwd = params.get("cwd") || undefined;
  return {
    ...(section ? { section } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(secretaryId ? { secretaryId } : {}),
    ...(tab ? { tab } : {}),
    ...(itemId ? { itemId } : {}),
    ...(memberId ? { memberId } : {}),
    ...(intentId ? { intentId } : {}),
    ...(action ? { action } : {}),
    ...(isValidHikooId(selectedHarnessId) ? { selectedHarnessId } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

export const groupListKey = (workspaceId: string) => `group:${workspaceId}`;
export const secretaryListKey = (secretaryId: string) => `secretary:${secretaryId}`;
export const relayListKey = (workspaceId: string, threadId: string) => `relay:${workspaceId}:${threadId}`;
export const cliGroupListKey = (groupId: string) => `cli:${groupId}`;

export function formatRunDuration(sinceIso?: string, nowMs = Date.now()): string {
  if (!sinceIso) return "";
  const ms = Date.parse(sinceIso);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return t("written.time.workLessMin", "工作 <1m");
  const totalMin = Math.floor(diffSec / 60);
  if (totalMin < 60) return t("written.time.workMin", "工作 {m}m", { m: totalMin });
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    return remMin > 0
      ? t("written.time.workHourMin", "工作 {h}h {m}m", { h: totalHours, m: remMin })
      : t("written.time.workHour", "工作 {h}h", { h: totalHours });
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0
    ? t("written.time.workDayHour", "工作 {d}d {h}h", { d: days, h: remHours })
    : t("written.time.workDay", "工作 {d}d", { d: days });
}

export function formatCompactRelativeTime(iso?: string, nowMs = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms <= 86_400_000) return "";
  const diffSec = Math.floor((nowMs - ms) / 1000);
  if (diffSec < 60) return t("written.time.justNow", "刚刚");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("written.time.compactMinAgo", "{n}分钟前", { n: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return t("written.time.compactHourAgo", "{n}小时前", { n: diffHour });
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return t("written.time.compactDayAgo", "{n}天前", { n: diffDay });
  const d = new Date(ms);
  const nowDate = new Date(nowMs);
  return d.getFullYear() === nowDate.getFullYear()
    ? `${d.getMonth() + 1}/${d.getDate()}`
    : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export interface HistorianEchoSessionItem {
  echoKey: string;
  sourceKind: "workspace" | "relay" | "standalone" | "native";
  targetId: string;
  nativeSessionId: string;
  recordId?: string;
  workspaceId?: string;
  workspaceName?: string;
  memberId?: string;
  harnessId?: string;
  title?: string;
  note?: string;
  snippet?: string;
  cwd?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface HistorianEchoesListResponse {
  items: HistorianEchoSessionItem[];
  tags?: string[];
  warnings?: Array<{ code?: string; message: string }>;
}
