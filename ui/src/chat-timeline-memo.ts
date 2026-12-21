import type {
  ChatMessage,
  DeliveryEvent,
  MemberStatusItem,
  MessageQuote,
  ReplyPreview,
} from "./types.js";

export interface ChatRowMemoItem {
  msg: ChatMessage;
  day: string;
  showDay: boolean;
  continued: boolean;
  replyTarget?: ReplyPreview;
  replyInWindow: boolean;
  deliveries: DeliveryEvent[];
  acks: string[];
}

export interface ChatRowMemoPropsLike {
  item: ChatRowMemoItem;
  groupName: string;
  groupActive: boolean;
  leadMemberId: string;
  memberNames: ReadonlyMap<string, string>;
  activeMemberIds: ReadonlySet<string>;
  statuses?: ReadonlyMap<string, MemberStatusItem>;
  busyDeliveryKeys: ReadonlySet<string>;
  secretaryNames?: ReadonlyMap<string, string>;
  primarySecretaryId?: string;
  coSecretaryIds?: readonly string[];
  secretaryRoleLabel?: string;
  avatarSrc?: string;
  knownDocNames: ReadonlySet<string>;
  forwardTargets?: unknown;
  sendingSet: ReadonlySet<string>;
  steeringSet: ReadonlySet<string>;
  highlighted: boolean;
  quoteFlashed: boolean;
  actionsOpen: boolean;
  onOpenDoc: unknown;
  onFileLink?: unknown;
  onExternalLink?: unknown;
  onQuote: unknown;
  onReplyMessage?: unknown;
  onJumpToMessage: unknown;
  onJumpToQuote: unknown;
  onForwardOpenChange: unknown;
  onForwarded?: unknown;
  onStatus: unknown;
  onRequestResend: unknown;
  onRetryDelivery?: unknown;
  onStartMember?: unknown;
  onApplyFallback?: unknown;
  onEditMemberIdentity?: unknown;
  onOpenWorkspaceSettings?: unknown;
}

export interface StableMapCache {
  sig: string;
  map: Map<string, string>;
}

export interface StableValueCache<T> {
  sig: string;
  value: T;
}

export function buildStringEntriesSignature(entries: readonly (readonly [string, string])[]): string {
  return entries.map(([id, name]) => `${id}\0${name}`).join("\u0001");
}

/**
 * Reuses the previous `Map` instance whenever ID→name pairs have the same content signature,
 * preventing background catalog refreshes from breaking `ChatMessageRow` memoization (U-6).
 */
export function reconcileMemberNamesMap(
  prev: StableMapCache,
  entries: readonly (readonly [string, string])[],
): StableMapCache {
  const sig = buildStringEntriesSignature(entries);
  if (prev.sig === sig) return prev;
  return { sig, map: new Map(entries) };
}

export interface ForwardTargetsSignatureInput {
  groups: readonly { workspaceId: string; name: string; lifecycle?: string; members: number }[];
  secretaries: readonly { id: string; name: string; enabled: boolean; configured: boolean }[];
  relayThreads: readonly {
    workspaceId: string;
    id: string;
    title: string;
    status?: string;
    workspaceName?: string;
    currentIdentityRef?: { identity?: string; harness?: string };
  }[];
  loading?: boolean;
}

/**
 * Computes a deterministic signature for all fields consumed by `ForwardPopover` so background
 * catalog refreshes with unchanged destinations preserve `forwardTargets` reference identity (U-6).
 */
export function buildForwardTargetsSignature(targets: ForwardTargetsSignatureInput): string {
  const groupsSig = targets.groups
    .map((g) => `${g.workspaceId}\0${g.name}\0${g.lifecycle ?? ""}\0${g.members}`)
    .join("\u0001");
  const secsSig = targets.secretaries
    .map((s) => `${s.id}\0${s.name}\0${s.enabled ? 1 : 0}\0${s.configured ? 1 : 0}`)
    .join("\u0001");
  const relaysSig = targets.relayThreads
    .map(
      (r) =>
        `${r.workspaceId}\0${r.id}\0${r.title}\0${r.status ?? ""}\0${r.workspaceName ?? ""}\0${r.currentIdentityRef?.identity ?? ""}\0${r.currentIdentityRef?.harness ?? ""}`,
    )
    .join("\u0001");
  return `${targets.loading ? 1 : 0}\u0002${groupsSig}\u0002${secsSig}\u0002${relaysSig}`;
}

export function reconcileStableValue<T>(
  prev: StableValueCache<T> | null,
  sig: string,
  build: () => T,
): StableValueCache<T> {
  if (prev && prev.sig === sig) return prev;
  return { sig, value: build() };
}

function sameQuotes(a: readonly MessageQuote[] | undefined, b: readonly MessageQuote[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].messageId !== b[i].messageId ||
      a[i].excerpt !== b[i].excerpt ||
      a[i].note !== b[i].note ||
      a[i].whole !== b[i].whole
    ) {
      return false;
    }
  }
  return true;
}

function sameDeliveries(a: readonly DeliveryEvent[], b: readonly DeliveryEvent[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].to !== b[i].to ||
      a[i].status !== b[i].status ||
      a[i].reason !== b[i].reason ||
      a[i].xTurnId !== b[i].xTurnId ||
      a[i].xTargetSnapshot?.name !== b[i].xTargetSnapshot?.name ||
      a[i].xTargetSnapshot?.targetId !== b[i].xTargetSnapshot?.targetId ||
      a[i].xDeliveryError?.code !== b[i].xDeliveryError?.code ||
      a[i].xDeliveryError?.path !== b[i].xDeliveryError?.path
    ) {
      return false;
    }
  }
  return true;
}

function sameStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function areChatRowPropsEqual(prev: ChatRowMemoPropsLike, next: ChatRowMemoPropsLike): boolean {
  if (
    prev.highlighted !== next.highlighted ||
    prev.quoteFlashed !== next.quoteFlashed ||
    prev.actionsOpen !== next.actionsOpen ||
    prev.groupName !== next.groupName ||
    prev.groupActive !== next.groupActive ||
    prev.leadMemberId !== next.leadMemberId ||
    prev.secretaryRoleLabel !== next.secretaryRoleLabel ||
    prev.avatarSrc !== next.avatarSrc ||
    prev.memberNames !== next.memberNames ||
    prev.activeMemberIds !== next.activeMemberIds ||
    prev.secretaryNames !== next.secretaryNames ||
    prev.primarySecretaryId !== next.primarySecretaryId ||
    !sameStrings(prev.coSecretaryIds, next.coSecretaryIds) ||
    prev.knownDocNames !== next.knownDocNames ||
    prev.forwardTargets !== next.forwardTargets ||
    prev.onOpenDoc !== next.onOpenDoc ||
    prev.onFileLink !== next.onFileLink ||
    prev.onExternalLink !== next.onExternalLink ||
    prev.onQuote !== next.onQuote ||
    prev.onReplyMessage !== next.onReplyMessage ||
    prev.onJumpToMessage !== next.onJumpToMessage ||
    prev.onJumpToQuote !== next.onJumpToQuote ||
    prev.onForwardOpenChange !== next.onForwardOpenChange ||
    prev.onForwarded !== next.onForwarded ||
    prev.onStatus !== next.onStatus ||
    prev.onRequestResend !== next.onRequestResend ||
    prev.onRetryDelivery !== next.onRetryDelivery ||
    prev.onStartMember !== next.onStartMember ||
    prev.onApplyFallback !== next.onApplyFallback ||
    prev.onEditMemberIdentity !== next.onEditMemberIdentity ||
    prev.onOpenWorkspaceSettings !== next.onOpenWorkspaceSettings
  ) {
    return false;
  }
  const a = prev.item;
  const b = next.item;
  if (a !== b) {
    if (
      a.msg !== b.msg &&
      (a.msg.id !== b.msg.id ||
        a.msg.seq !== b.msg.seq ||
        a.msg.ts !== b.msg.ts ||
        a.msg.text !== b.msg.text ||
        a.msg.preamble !== b.msg.preamble ||
        a.msg.xQuoteOnly !== b.msg.xQuoteOnly ||
        a.msg.xAttachmentOnly !== b.msg.xAttachmentOnly ||
        a.msg.xAuthorSnapshot?.name !== b.msg.xAuthorSnapshot?.name ||
        a.msg.xAuthorSnapshot?.targetId !== b.msg.xAuthorSnapshot?.targetId ||
        a.msg.xSecretary?.name !== b.msg.xSecretary?.name ||
        !sameQuotes(a.msg.quotes, b.msg.quotes) ||
        !sameStrings(a.msg.mentions, b.msg.mentions) ||
        !sameStrings(a.msg.xSecretaryMentions, b.msg.xSecretaryMentions) ||
        !sameStrings(a.msg.cc, b.msg.cc) ||
        !sameStrings(a.msg.xSecretaryCc, b.msg.xSecretaryCc) ||
        (a.msg.attachments?.length ?? 0) !== (b.msg.attachments?.length ?? 0) ||
        (a.msg.parts?.length ?? 0) !== (b.msg.parts?.length ?? 0))
    ) {
      return false;
    }
    if (
      a.day !== b.day ||
      a.showDay !== b.showDay ||
      a.continued !== b.continued ||
      a.replyInWindow !== b.replyInWindow ||
      a.replyTarget?.id !== b.replyTarget?.id ||
      a.replyTarget?.from !== b.replyTarget?.from ||
      a.replyTarget?.text !== b.replyTarget?.text ||
      a.replyTarget?.xAuthorSnapshot?.name !== b.replyTarget?.xAuthorSnapshot?.name ||
      a.replyTarget?.xSecretary?.name !== b.replyTarget?.xSecretary?.name ||
      !sameDeliveries(a.deliveries, b.deliveries) ||
      !sameStrings(a.acks, b.acks)
    ) {
      return false;
    }
  }
  for (const d of b.deliveries) {
    if (d.status === "unverified" && (prev.sendingSet !== next.sendingSet || prev.steeringSet !== next.steeringSet)) {
      return false;
    }
    if (d.status === "queued") {
      if (
        prev.statuses?.get(d.to)?.status.state !== next.statuses?.get(d.to)?.status.state ||
        prev.busyDeliveryKeys.has(`start:${d.to}`) !== next.busyDeliveryKeys.has(`start:${d.to}`)
      ) {
        return false;
      }
    }
    if (d.status === "failed" || d.status === "unverified") {
      const k = `retry:${d.messageId}:${d.to}`;
      const fk = `fallback:${d.to}`;
      const prevSt = prev.statuses?.get(d.to);
      const nextSt = next.statuses?.get(d.to);
      if (
        (prevSt?.quota?.state === "exhausted") !== (nextSt?.quota?.state === "exhausted") ||
        (prevSt?.status.state === "running" || prevSt?.status.state === "starting") !==
          (nextSt?.status.state === "running" || nextSt?.status.state === "starting") ||
        prevSt?.fallback?.decision?.decision !== nextSt?.fallback?.decision?.decision ||
        prevSt?.fallback?.decision?.recommendedFallback !== nextSt?.fallback?.decision?.recommendedFallback ||
        prevSt?.fallback?.recommendedLabel !== nextSt?.fallback?.recommendedLabel ||
        prev.busyDeliveryKeys.has(k) !== next.busyDeliveryKeys.has(k) ||
        prev.busyDeliveryKeys.has(fk) !== next.busyDeliveryKeys.has(fk)
      ) {
        return false;
      }
    }
  }
  return true;
}
