import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button, dialogStack, formatVortexError, handleCommandMenuKeyDown, usePaperToast, useUiLocale, useUiPreferences } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  getSendingVersion,
  isDraftSending,
  readChatDraft,
  readSteerDraft,
  saveChatDraft,
  saveSteerDraft,
  setDraftSending,
  subscribeDraftPrefill,
  subscribeSending,
} from "./composer-drafts.js";
import { parseComposerParts } from "./composer-parts.js";
import {
  findActiveMentionTrigger,
  replaceMentionTrigger,
  stripMentionTrigger,
  type MentionTriggerMatch,
} from "./mention-trigger.js";
import { MentionPicker, type MentionPickerActions } from "./MentionPicker.js";
import {
  hasAnyQuoteNote,
  toPayloadQuotes,
  type DraftQuoteItem,
} from "./quote-helpers.js";
import { QuoteQueueTray } from "./QuoteQueueTray.js";
import {
  PendingQueueTray,
  mergeRestoredDraftText,
  type PendingQueueItem,
} from "./PendingQueueTray.js";
import { ComposerExpandButton } from "./ComposerExpandButton.js";
import { AttachImageButton, ChatAttachmentTray } from "./ChatAttachmentTray.js";
import { useChatAttachments } from "./useChatAttachments.js";
import {
  GROUP_SLASH_COMMANDS,
  isModifiedCommandKey,
  isSlashCommandDraft,
  matchSlashMenu,
  parseGroupSlashCommand,
  type ParsedSlashCommand,
  type SlashCommandSpec,
} from "./slash-commands.js";
import { buildSlashCommandMenuItems, SlashCommandMenu } from "./SlashCommandMenu.js";
import {
  buildInlineMentionTargets,
  formatMentionsToDisplayNames,
} from "./chat-mentions.js";
import {
  readBusySendMode,
  resolveBusySendControls,
  type BusySendMode,
} from "./busy-send-mode.js";
import { canDirectSteerGroupTarget } from "./chat-ux-helpers.js";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import {
  Icon,
  isSendShortcutTriggered,
  memberDisplayName,
  messageAuthorLabel,
  messagePreview,
  sendShortcutLabel,
  type ChatAttachmentItem,
  type ChatMessage,
  type GroupMember,
  type GroupSummary,
  type MemberStatusItem,
  type MessagePart,
  type MessageQuote,
  type ProgressStep,
} from "./types.js";

export interface ComposerRestorePayload {
  text: string;
  mentions?: string[];
  sendAsWhole?: boolean;
}

export interface ComposerDraftSnapshot {
  text: string;
  mentions: string[];
  sendAsWhole: boolean;
}

export interface ComposerProps {
  workspaceId: string;
  members: GroupMember[];
  statuses?: ReadonlyMap<string, MemberStatusItem>;
  leadMemberId: string;
  lifecycle?: "active" | "paused" | "completed";
  steps: readonly ProgressStep[];
  otherProjects: readonly GroupSummary[];
  steerTarget: GroupMember | null;
  replyTarget: ChatMessage | null;
  quotes?: readonly DraftQuoteItem[];
  focusQuoteId?: string | null;
  pendingQueue?: readonly PendingQueueItem[];
  queueBusyKey?: string | null;
  onUpdateQuoteNote?: (localId: string, note: string) => void;
  onRemoveQuote?: (localId: string) => void;
  onClearQuotes?: () => void;
  onQuoteFocusHandled?: () => void;
  onPromoteQueued?: (item: PendingQueueItem) => void;
  onCancelEditQueued?: (item: PendingQueueItem) => void;
  onExitSteer: () => void;
  onCancelReply: () => void;
  onCheckSteerAlive: (memberId: string) => Promise<boolean>;
  onSend: (
    text: string,
    mentions: string[],
    replyTo?: string,
    parts?: MessagePart[],
    quotes?: MessageQuote[],
    attachments?: ChatAttachmentItem[],
    options?: { busyMode?: BusySendMode; interruptMemberId?: string },
  ) => Promise<void>;
  onSteer: (memberId: string, text: string) => Promise<void>;
  onSlashCommand: (command: ParsedSlashCommand) => Promise<void>;
  onStatus: (text: string, error?: boolean) => void;
  attachFilesRef?: { current: ((files: readonly File[]) => number) | null };
  restoreDraftRef?: { current: ((payload: ComposerRestorePayload) => void) | null };
  inspectDraftRef?: { current: (() => ComposerDraftSnapshot) | null };
  focusComposerSignal?: number;
}

export function Composer({
  workspaceId,
  members,
  statuses,
  leadMemberId,
  lifecycle = "active",
  steps,
  otherProjects,
  steerTarget,
  replyTarget,
  quotes = [],
  focusQuoteId = null,
  pendingQueue = [],
  queueBusyKey = null,
  onUpdateQuoteNote,
  onRemoveQuote,
  onClearQuotes,
  onQuoteFocusHandled,
  onPromoteQueued,
  onCancelEditQueued,
  onExitSteer,
  onCancelReply,
  onCheckSteerAlive,
  onSend,
  onSteer,
  onSlashCommand,
  onStatus,
  attachFilesRef,
  restoreDraftRef,
  inspectDraftRef,
  focusComposerSignal = 0,
}: ComposerProps) {
  useUiLocale();
  const { preferences } = useUiPreferences();
  const sendShortcut = preferences.sendShortcut ?? "enter";
  const preferredBusyMode = readBusySendMode(preferences);
  const sendKeyLabel = sendShortcutLabel(sendShortcut);
  const sendHintPair =
    sendShortcut === "mod-enter"
      ? t("written.composer.shortcutModEnter", "⌘ / Ctrl + Enter 发送 · Enter 换行")
      : t("written.composer.shortcutEnter", "Enter 发送 · Shift + Enter 换行");
  const draftKey = steerTarget ? `steer:${workspaceId}:${steerTarget.id}` : `chat:${workspaceId}`;
  const validIds = useMemo(() => new Set(members.map((m) => m.id)), [members]);
  const validIdsRef = useRef(validIds);
  validIdsRef.current = validIds;

  const [text, setText] = useState(() =>
    steerTarget ? readSteerDraft(workspaceId, steerTarget.id) : readChatDraft(workspaceId).text,
  );
  const [mentions, setMentions] = useState<string[]>(() =>
    steerTarget ? [] : readChatDraft(workspaceId).mentions.filter((id) => validIds.has(id)),
  );
  const [mentionOpen, setMentionOpen] = useState(false);
  const [inlineTrigger, setInlineTrigger] = useState<MentionTriggerMatch | null>(null);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const toast = usePaperToast();
  const [composerExpanded, setComposerExpanded] = useState(false);
  const [sendAsWhole, setSendAsWhole] = useState(() =>
    steerTarget ? false : Boolean(readChatDraft(workspaceId).sendAsWhole),
  );
  useSyncExternalStore(subscribeSending, getSendingVersion);
  const sending = isDraftSending(draftKey);
  const attachScope = useMemo(() => ({ scope: "group" as const, workspaceId }), [workspaceId]);
  const attachments = useChatAttachments({
    scope: attachScope,
    disabled: Boolean(steerTarget) || sending,
    onStatus,
  });

  useEffect(() => {
    if (!attachFilesRef) return;
    attachFilesRef.current = attachments.addFiles;
    return () => {
      if (attachFilesRef.current === attachments.addFiles) {
        attachFilesRef.current = null;
      }
    };
  }, [attachFilesRef, attachments.addFiles]);

  useEffect(() => {
    if (!inspectDraftRef) return;
    inspectDraftRef.current = () => ({
      text: latestTextRef.current,
      mentions: latestMentionsRef.current,
      sendAsWhole: latestSendAsWholeRef.current,
    });
    return () => {
      if (inspectDraftRef.current) inspectDraftRef.current = null;
    };
  }, [inspectDraftRef]);

  useEffect(() => {
    if (!restoreDraftRef) return;
    restoreDraftRef.current = (payload) => {
      if (steerTarget) return;
      const mergedText = mergeRestoredDraftText(latestTextRef.current, payload.text);
      const validMentions = (payload.mentions ?? []).filter((id) => validIdsRef.current.has(id));
      const nextMentions = validMentions.length > 0
        ? [...new Set([...latestMentionsRef.current, ...validMentions])]
        : latestMentionsRef.current;
      const nextSendAsWhole = payload.sendAsWhole === true ? true : latestSendAsWholeRef.current;
      latestTextRef.current = mergedText;
      latestMentionsRef.current = nextMentions;
      latestSendAsWholeRef.current = nextSendAsWhole;
      setText(mergedText);
      setMentions(nextMentions);
      if (nextSendAsWhole !== sendAsWhole) setSendAsWhole(nextSendAsWhole);
      saveChatDraft(workspaceId, mergedText, nextMentions, nextSendAsWhole);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        const end = el.value.length;
        el.setSelectionRange(end, end);
      });
    };
    return () => {
      if (restoreDraftRef.current) restoreDraftRef.current = null;
    };
  }, [restoreDraftRef, sendAsWhole, steerTarget, workspaceId]);

  const mountedRef = useRef(true);
  const mentionOpenedByKeyRef = useRef(false);
  const mentionActionsRef = useRef<MentionPickerActions | null>(null);
  const [composerBoxEl, setComposerBoxEl] = useState<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastAppliedFocusSignalRef = useRef(0);
  useEffect(() => {
    if (focusComposerSignal > 0 && focusComposerSignal !== lastAppliedFocusSignalRef.current) {
      lastAppliedFocusSignalRef.current = focusComposerSignal;
      window.requestAnimationFrame(() => {
        if (dialogStack.size() > 0) return;
        const el = textareaRef.current;
        if (!el || el.disabled) return;
        el.focus();
        const end = el.value.length;
        el.setSelectionRange(end, end);
      });
    }
  }, [focusComposerSignal]);
  const latestTextRef = useRef(text);
  latestTextRef.current = text;
  const latestMentionsRef = useRef(mentions);
  latestMentionsRef.current = mentions;
  const latestSendAsWholeRef = useRef(sendAsWhole);
  latestSendAsWholeRef.current = sendAsWhole;
  const latestKeyRef = useRef(draftKey);
  latestKeyRef.current = draftKey;

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribePrefill = subscribeDraftPrefill((notice) => {
      if (notice.key !== latestKeyRef.current) return;
      latestTextRef.current = notice.text;
      setText(notice.text);
      if (notice.clearMentions) {
        latestMentionsRef.current = [];
        latestSendAsWholeRef.current = false;
        setMentions([]);
        setSendAsWhole(false);
      }
    });
    return () => {
      mountedRef.current = false;
      unsubscribePrefill();
    };
  }, []);

  useEffect(() => {
    if (steerTarget) {
      const savedSteer = readSteerDraft(workspaceId, steerTarget.id);
      latestTextRef.current = savedSteer;
      setText(savedSteer);
      setSendAsWhole(false);
    } else {
      const saved = readChatDraft(workspaceId);
      const nextMentions = validIdsRef.current.size > 0
        ? saved.mentions.filter((id) => validIdsRef.current.has(id))
        : saved.mentions;
      latestTextRef.current = saved.text;
      latestMentionsRef.current = nextMentions;
      latestSendAsWholeRef.current = Boolean(saved.sendAsWhole);
      setText(saved.text);
      setMentions(nextMentions);
      setSendAsWhole(Boolean(saved.sendAsWhole));
    }
    setMentionOpen(false);
    setInlineTrigger(null);
    setSlashDismissed(false);
    setComposerExpanded(false);
    mentionOpenedByKeyRef.current = false;
    if (steerTarget) requestAnimationFrame(() => textareaRef.current?.focus());
  }, [workspaceId, steerTarget?.id]);

  // Prune removed members from mentions only after member list has loaded.
  useEffect(() => {
    if (members.length === 0) return;
    setMentions((prev) => {
      const filtered = prev.filter((id) => validIds.has(id));
      if (filtered.length === prev.length) return prev;
      latestMentionsRef.current = filtered;
      if (!steerTarget) saveChatDraft(workspaceId, latestTextRef.current, filtered, latestSendAsWholeRef.current);
      return filtered;
    });
  }, [members.length, validIds, workspaceId, steerTarget]);

  // Poll member running state every 2s while steering
  useEffect(() => {
    if (!steerTarget) return;
    let active = true;
    const timer = window.setInterval(() => {
      void onCheckSteerAlive(steerTarget.id).then((alive) => {
        if (!active || alive) return;
        onStatus(`「${memberDisplayName(steerTarget, identities)}」当前回合已结束，已退出实时引导模式。`);
        onExitSteer();
      });
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [steerTarget, onCheckSteerAlive, onExitSteer, onStatus]);

  useEffect(() => {
    if (replyTarget && !steerTarget) requestAnimationFrame(() => textareaRef.current?.focus());
  }, [replyTarget?.id, steerTarget]);

  const prevQuoteCountRef = useRef(quotes.length);
  useEffect(() => {
    if (quotes.length > prevQuoteCountRef.current && !focusQuoteId && !steerTarget) {
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    }
    prevQuoteCountRef.current = quotes.length;
  }, [quotes.length, focusQuoteId, steerTarget]);

  const { identities } = useWrittenIdentityContext();
  const enabledMembers = useMemo(() => members.filter((m) => m.disabled !== true), [members]);
  const isSingleMember = enabledMembers.length === 1;
  const singleMember = isSingleMember ? enabledMembers[0] : null;
  const showMentionBar = !steerTarget && (!isSingleMember || steps.length > 0 || otherProjects.length > 0);
  const memberMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const memberNames = useMemo(() => new Map(members.map((m) => [m.id, memberDisplayName(m, identities)])), [members, identities]);
  const disabledMentionIds = useMemo(
    () => (isSingleMember ? [] : mentions.filter((id) => memberMap.get(id)?.disabled === true)),
    [isSingleMember, mentions, memberMap],
  );

  // Close mention popover automatically if no @ items exist
  useEffect(() => {
    if (!showMentionBar) {
      setMentionOpen(false);
      setInlineTrigger(null);
      mentionOpenedByKeyRef.current = false;
    }
  }, [showMentionBar]);

  const slashMenuItems = useMemo(
    () => (!steerTarget && !slashDismissed ? matchSlashMenu(text, GROUP_SLASH_COMMANDS) : []),
    [steerTarget, slashDismissed, text],
  );
  const { commandItems: slashCommandItems, itemById: slashItemById } = useMemo(
    () => buildSlashCommandMenuItems(slashMenuItems),
    [slashMenuItems],
  );
  const safeSlashIndex = slashMenuItems.length > 0 ? Math.min(slashIndex, slashMenuItems.length - 1) : 0;

  const isSlashDraft = !steerTarget && isSlashCommandDraft(text);
  const leadMember = memberMap.get(leadMemberId);
  const leadName = leadMember ? memberDisplayName(leadMember, identities) : leadMemberId;
  const parsedParts = useMemo(
    () => (steerTarget || isSingleMember || isSlashDraft ? null : parseComposerParts(text, enabledMembers, identities)),
    [steerTarget, isSingleMember, isSlashDraft, text, enabledMembers, identities],
  );
  const activeParts = parsedParts && !sendAsWhole ? parsedParts : null;
  const partRecipientNames = parsedParts
    ? parsedParts.recipientIds.map((id) => memberNames.get(id) ?? id).join("、")
    : "";
  const quoteAutoRecipientNames = useMemo(() => {
    if (steerTarget || quotes.length === 0) return "";
    const names: string[] = [];
    const seen = new Set<string>();
    for (const q of quotes) {
      const from = q.sourceFrom;
      if (!from || from === "user" || from === "system" || from === "secretary" || seen.has(from)) continue;
      const member = memberMap.get(from);
      if (!member || member.disabled === true) continue;
      seen.add(from);
      names.push(memberNames.get(from) ?? from);
    }
    return names.join("、");
  }, [steerTarget, quotes, memberMap, memberNames]);

  const replyAuthor = replyTarget ? messageAuthorLabel(replyTarget, memberNames) : "";
  const replyIsSecretary = Boolean(replyTarget && replyTarget.from === "secretary" && replyTarget.xSecretary?.name?.trim());
  const replyWillNotify = Boolean(
    replyTarget
    && !replyIsSecretary
    && memberMap.get(replyTarget.from)
    && memberMap.get(replyTarget.from)?.disabled !== true,
  );
  const extraFullTextNames = useMemo(() => {
    if (!parsedParts || parsedParts.preamble) return "";
    const covered = new Set(parsedParts.recipientIds);
    const extras: string[] = [];
    for (const id of mentions) {
      if (!covered.has(id) && !extras.includes(id)) extras.push(id);
    }
    if (replyWillNotify && replyTarget && !covered.has(replyTarget.from) && !extras.includes(replyTarget.from)) {
      extras.push(replyTarget.from);
    }
    return extras.map((id) => memberNames.get(id) ?? id).join("、");
  }, [parsedParts, mentions, replyWillNotify, replyTarget, memberNames]);

  const updateText = useCallback(
    (value: string) => {
      latestTextRef.current = value;
      setText(value);
      setSlashDismissed(false);
      setSlashIndex(0);
      if (!steerTarget && matchSlashMenu(value, GROUP_SLASH_COMMANDS).length > 0) {
        mentionOpenedByKeyRef.current = false;
        setInlineTrigger(null);
        setMentionOpen(false);
      }
      if (steerTarget) {
        saveSteerDraft(workspaceId, steerTarget.id, value);
      } else {
        const nextWhole = value || latestMentionsRef.current.length > 0 ? latestSendAsWholeRef.current : false;
        if (nextWhole !== latestSendAsWholeRef.current) setSendAsWhole(nextWhole);
        saveChatDraft(workspaceId, value, latestMentionsRef.current, nextWhole);
      }
    },
    [workspaceId, steerTarget],
  );

  const updateMentions = (next: string[]) => {
    latestMentionsRef.current = next;
    setMentions(next);
    if (!steerTarget) {
      const nextWhole = latestTextRef.current || next.length > 0 ? latestSendAsWholeRef.current : false;
      if (nextWhole !== latestSendAsWholeRef.current) setSendAsWhole(nextWhole);
      saveChatDraft(workspaceId, latestTextRef.current, next, nextWhole);
    }
  };

  const updateSendAsWhole = (next: boolean) => {
    setSendAsWhole(next);
    if (!steerTarget) saveChatDraft(workspaceId, latestTextRef.current, latestMentionsRef.current, next);
  };

  const toggleMention = (memberId: string) => {
    updateMentions(mentions.includes(memberId) ? mentions.filter((id) => id !== memberId) : [...mentions, memberId]);
  };

  const handleToggleMentionOpen = useCallback((next: boolean) => {
    mentionOpenedByKeyRef.current = false;
    if (next) setSlashDismissed(true);
    else setInlineTrigger(null);
    setMentionOpen(next);
  }, []);

  const syncInlineTrigger = useCallback((value: string, caret: number, allowOpen: boolean) => {
    if (!showMentionBar) { setInlineTrigger(null); return; }
    const match = findActiveMentionTrigger(value, caret, !steerTarget && isSlashCommandDraft(value));
    setInlineTrigger(match);
    if (match && allowOpen) {
      setSlashDismissed(true);
      mentionOpenedByKeyRef.current = true;
      setMentionOpen(true);
    }
    else if (!match && mentionOpenedByKeyRef.current) { mentionOpenedByKeyRef.current = false; setMentionOpen(false); }
  }, [showMentionBar, steerTarget]);

  const focusTextareaAt = (caret: number) =>
    requestAnimationFrame(() => { textareaRef.current?.focus(); textareaRef.current?.setSelectionRange(caret, caret); });

  const handlePickInlineMember = useCallback((memberId: string) => {
    if (!latestMentionsRef.current.includes(memberId)) updateMentions([...latestMentionsRef.current, memberId]);
    const current = latestTextRef.current;
    const range = inlineTrigger ?? findActiveMentionTrigger(current, textareaRef.current?.selectionStart ?? current.length, false);
    mentionOpenedByKeyRef.current = false;
    setInlineTrigger(null);
    setMentionOpen(false);
    if (range) { const res = stripMentionTrigger(current, range); updateText(res.text); focusTextareaAt(res.caret); }
  }, [inlineTrigger, updateText]);

  const handleInsertReference = useCallback((refText: string) => {
    const el = textareaRef.current;
    const current = latestTextRef.current;
    const start = el?.selectionStart ?? current.length;
    const end = el?.selectionEnd ?? current.length;
    const range = inlineTrigger ?? findActiveMentionTrigger(current, start, isSlashDraft) ?? { start, end };
    const res = replaceMentionTrigger(current, range, refText);
    mentionOpenedByKeyRef.current = false;
    setInlineTrigger(null);
    setMentionOpen(false);
    updateText(res.text);
    focusTextareaAt(res.caret);
  }, [inlineTrigger, isSlashDraft, updateText]);

  const applySlashCommand = (spec: SlashCommandSpec) => {
    updateText(spec.insert);
    setSlashDismissed(true);
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(spec.insert.length, spec.insert.length);
      }
    });
  };

  const effectiveTargetIds = useMemo(() => {
    if (steerTarget || isSlashDraft) return [] as string[];
    const targets = new Set<string>();
    if (isSingleMember && singleMember) {
      targets.add(singleMember.id);
    } else {
      for (const id of mentions) targets.add(id);
      if (activeParts) {
        for (const id of activeParts.recipientIds) targets.add(id);
      }
      if (targets.size === 0 && quotes.length > 0) {
        for (const q of quotes) {
          const from = q.sourceFrom;
          if (!from || from === "user" || from === "system" || from === "secretary") continue;
          const m = memberMap.get(from);
          if (m && m.disabled !== true) targets.add(m.id);
        }
      }
      if (quotes.length === 0 && replyWillNotify && replyTarget) {
        targets.add(replyTarget.from);
      }
      if (targets.size === 0 && !replyIsSecretary && leadMemberId) {
        targets.add(leadMemberId);
      }
    }
    return [...targets];
  }, [steerTarget, isSlashDraft, isSingleMember, singleMember, mentions, activeParts, quotes, memberMap, replyWillNotify, replyTarget, replyIsSecretary, leadMemberId]);

  const busyTargets = useMemo(() => {
    if (!statuses || effectiveTargetIds.length === 0) return [] as GroupMember[];
    const list: GroupMember[] = [];
    for (const id of effectiveTargetIds) {
      const m = memberMap.get(id);
      if (!m || m.disabled === true) continue;
      const st = statuses.get(id);
      if (st?.status.state === "running" && !st.tui) list.push(m);
    }
    return list;
  }, [statuses, effectiveTargetIds, memberMap]);

  const singleBusyTarget = busyTargets.length === 1 ? busyTargets[0] : null;
  const canSteerBusyTarget = canDirectSteerGroupTarget({
    effectiveTargetIds,
    busyTargetIds: busyTargets.map((m) => m.id),
    hasReplyTarget: Boolean(replyTarget),
    hasParts: Boolean(activeParts),
    hasQuotes: quotes.length > 0,
    hasAttachments: attachments.items.length > 0,
    targetSupportsSteer: Boolean(
      singleBusyTarget && statuses?.get(singleBusyTarget.id)?.capabilities?.steer === true,
    ),
  });
  const canInterruptBusyTarget = busyTargets.some(
    (m) => statuses?.get(m.id)?.capabilities?.interrupt === true,
  );
  const busyPlan = useMemo(
    () =>
      resolveBusySendControls({
        busy: !steerTarget && !isSlashDraft && lifecycle === "active" && busyTargets.length > 0,
        preferredMode: preferredBusyMode,
        canSteer: canSteerBusyTarget,
        canInterrupt: canInterruptBusyTarget,
      }),
    [steerTarget, isSlashDraft, lifecycle, busyTargets.length, preferredBusyMode, canSteerBusyTarget, canInterruptBusyTarget],
  );
  const busyTargetLabel =
    busyTargets.length === 1
      ? memberDisplayName(busyTargets[0], identities)
      : busyTargets.length > 1
        ? t("written.composer.busyMulti", "{n} 位成员", { n: busyTargets.length })
        : "";
  const busyActionLabel = (mode: BusySendMode): string => {
    if (mode === "steer") return t("written.composer.btnSteerNow", "中途插话");
    if (mode === "interrupt") return t("written.composer.btnInterruptSend", "打断并立即发送");
    return t("written.composer.btnQueueSend", "排队发送");
  };

  const handleSubmit = async (explicitBusyMode?: BusySendMode) => {
    if (isDraftSending(draftKey)) return;
    const content = text;
    const activeQuotes = !steerTarget && quotes.length > 0 ? toPayloadQuotes(quotes) : undefined;
    const canSendQuoteOnly = Boolean(activeQuotes && hasAnyQuoteNote(activeQuotes));
    const activeAttachments = !steerTarget && attachments.readyAttachments.length > 0 ? attachments.readyAttachments : undefined;
    if (!steerTarget && attachments.hasPending) {
      onStatus(t("written.attach.waitUpload", "图片正在处理或上传，请稍候再发送。"));
      return;
    }
    if (!steerTarget && attachments.hasErrors) {
      onStatus(t("written.attach.fixFailed", "存在上传失败的图片，请先重试或移除后再发送。"), true);
      return;
    }
    if (!content.trim() && !canSendQuoteOnly && !activeAttachments) {
      onStatus(
        steerTarget
          ? "请先输入实时引导内容。"
          : activeQuotes
            ? "请填写批注或输入补充回复内容。"
            : "请先输入要发送的消息。",
      );
      return;
    }

    if (!steerTarget && content.trim()) {
      const slash = parseGroupSlashCommand(content, members, leadMemberId, steps);
      if (slash) {
        if (!slash.ok) {
          toast.push({ tone: "error", text: slash.error });
          onStatus(slash.error, true);
          return;
        }
        const key = draftKey;
        const sentWsId = workspaceId;
        const keptMentions = [...latestMentionsRef.current];
        const keptSendAsWhole = latestSendAsWholeRef.current;
        latestTextRef.current = "";
        setText("");
        saveChatDraft(sentWsId, "", keptMentions, keptSendAsWhole);
        setDraftSending(key, true);
        try {
          await onSlashCommand(slash.command);
        } catch (err) {
          const persisted = readChatDraft(sentWsId);
          if (!persisted.text) {
            saveChatDraft(sentWsId, content, persisted.mentions, persisted.sendAsWhole);
            if (mountedRef.current && latestKeyRef.current === key && !latestTextRef.current) {
              latestTextRef.current = content;
              setText(content);
            }
          }
          const msg = formatVortexError(err);
          toast.push({ tone: "error", text: msg });
          onStatus(msg, true);
        } finally {
          setDraftSending(key, false);
        }
        return;
      }
    }

    if (!steerTarget && disabledMentionIds.length > 0) {
      const names = disabledMentionIds.map((id) => memberNames.get(id) ?? id).join("、");
      onStatus(`收件人「${names}」已停用，请先改选或移除该收件人后再发送。`, true);
      return;
    }
    const key = draftKey;
    const sentWsId = workspaceId;
    const targetId = steerTarget?.id;
    const prevMentions = [...mentions];
    const prevSendAsWhole = sendAsWhole;
    const sentMentions = targetId || isSingleMember ? [] : prevMentions;
    const sentReplyTo = targetId || activeQuotes ? undefined : replyTarget?.id;
    const sentParts = targetId || isSingleMember ? undefined : activeParts?.parts;
    const sentText = targetId ? content : activeParts ? (activeParts.preamble ?? "") : content;
    const detachedAttachments = !targetId && activeAttachments ? attachments.detachForSubmit() : null;

    // Synchronously clear input & persisted draft at submit time so follow-up typing starts the next draft cleanly.
    latestTextRef.current = "";
    setText("");
    if (targetId) {
      saveSteerDraft(sentWsId, targetId, "");
    } else {
      if (!isSingleMember) {
        latestMentionsRef.current = [];
        setMentions([]);
      }
      latestSendAsWholeRef.current = false;
      setSendAsWhole(false);
      saveChatDraft(sentWsId, "", [], false);
    }

    const effectiveBusyMode: BusySendMode | undefined =
      !targetId && busyPlan.busy ? (explicitBusyMode ?? busyPlan.primaryMode) : !targetId ? "queue" : undefined;
    const shouldDirectSteer =
      !targetId &&
      effectiveBusyMode === "steer" &&
      Boolean(singleBusyTarget && canSteerBusyTarget && content.trim());

    setDraftSending(key, true);
    try {
      if (targetId) {
        await onSteer(targetId, content);
      } else if (shouldDirectSteer && singleBusyTarget) {
        await onSteer(singleBusyTarget.id, content);
      } else {
        await onSend(
          sentText,
          sentMentions,
          sentReplyTo,
          sentParts,
          activeQuotes,
          activeAttachments,
          effectiveBusyMode
            ? {
                busyMode: effectiveBusyMode,
                ...(effectiveBusyMode === "interrupt" &&
                effectiveTargetIds.length === 1 &&
                singleBusyTarget
                  ? { interruptMemberId: singleBusyTarget.id }
                  : {}),
              }
            : undefined,
        );
        if (detachedAttachments) attachments.commitSubmit(detachedAttachments);
      }
    } catch {
      if (targetId) {
        if (!readSteerDraft(sentWsId, targetId)) {
          saveSteerDraft(sentWsId, targetId, content);
          if (mountedRef.current && latestKeyRef.current === key && !latestTextRef.current) {
            latestTextRef.current = content;
            setText(content);
          }
        }
      } else {
        const persisted = readChatDraft(sentWsId);
        if (!persisted.text && persisted.mentions.length === 0) {
          saveChatDraft(sentWsId, content, prevMentions, prevSendAsWhole);
          if (mountedRef.current && latestKeyRef.current === key && !latestTextRef.current && latestMentionsRef.current.length === 0) {
            latestTextRef.current = content;
            latestMentionsRef.current = prevMentions;
            latestSendAsWholeRef.current = prevSendAsWhole;
            setText(content);
            setMentions(prevMentions);
            setSendAsWhole(prevSendAsWhole);
          }
        }
        if (detachedAttachments) attachments.restoreSubmitIfEmpty(detachedAttachments);
      }
    } finally {
      setDraftSending(key, false);
    }
  };

  const replyMentionTargets = useMemo(
    () =>
      buildInlineMentionTargets({
        memberNames,
        secretaryFallback: t("written.chat.secretaryFallback", "秘书"),
      }),
    [memberNames],
  );
  const replyPreviewText = useMemo(
    () =>
      replyTarget
        ? messagePreview(formatMentionsToDisplayNames(replyTarget.text, replyMentionTargets), 80)
        : "",
    [replyTarget, replyMentionTargets],
  );

  const mentionPlaceholder = isSingleMember
    ? t("written.composer.mentionSingle", "输入 @ 或点此引用任务 / 项目")
    : activeParts
      ? t("written.composer.mentionParts", "将按下方分段定向投递给 {names}（可输入 @ 或点此追加）", {
          names: partRecipientNames,
        })
      : quotes.length > 0 && mentions.length === 0 && quoteAutoRecipientNames
        ? t("written.composer.mentionQuotes", "将送达引用作者：{names}（或手动 @ 指定）", {
            names: quoteAutoRecipientNames,
          })
        : replyWillNotify
          ? t("written.composer.mentionReply", "将自动通知「{author}」（输入 @ 选成员、任务或项目）", {
              author: replyAuthor,
            })
          : t("written.composer.mentionLead", "默认发给负责人「{lead}」（输入 @ 选成员/任务/项目；/ 使用命令）", {
              lead: leadName,
            });

  return (
    <div className="written-composer-wrap">
      {!steerTarget && pendingQueue.length > 0 && onPromoteQueued && onCancelEditQueued && (
        <PendingQueueTray
          items={pendingQueue}
          busyKey={queueBusyKey}
          disabled={sending}
          onPromote={onPromoteQueued}
          onCancelEdit={onCancelEditQueued}
        />
      )}
      <div
        ref={setComposerBoxEl}
        className={`written-composer-box${!steerTarget && attachments.isDragging ? " is-dragging" : ""}`}
        {...(!steerTarget ? attachments.dragProps : {})}
      >
        {steerTarget ? (
          <div className="written-steer-banner">
            <div className="written-steer-banner-text">
              <span className="written-steer-banner-title">正在实时引导「{memberDisplayName(steerTarget, identities)}」</span>
              <span className="written-steer-banner-note">将直接注入当前运行中的回合，不会等待本轮结束。</span>
            </div>
            <Button size="small" variant="quiet" onClick={onExitSteer}>退出</Button>
          </div>
        ) : showMentionBar ? (
          <MentionPicker
            open={mentionOpen}
            anchorEl={composerBoxEl}
            commandMode={isSlashDraft}
            inlineMode={Boolean(mentionOpen && inlineTrigger)}
            inlineQuery={mentionOpen && inlineTrigger ? inlineTrigger.query : undefined}
            showMembers={!isSingleMember}
            mentions={mentions}
            enabledMembers={enabledMembers}
            memberMap={memberMap}
            leadMemberId={leadMemberId}
            tasks={steps}
            projects={otherProjects}
            placeholder={mentionPlaceholder}
            actionsRef={mentionActionsRef}
            onToggleOpen={handleToggleMentionOpen}
            onToggleMention={toggleMention}
            onPickInlineMember={handlePickInlineMember}
            onUpdateMentions={updateMentions}
            onInsertReference={handleInsertReference}
          />
        ) : null}

        {!steerTarget && quotes.length > 0 && onUpdateQuoteNote && onRemoveQuote && onClearQuotes && (
          <QuoteQueueTray
            items={quotes}
            focusQuoteId={focusQuoteId}
            disabled={sending}
            distillContext={{
              sourceKind: "group-chat",
              sourceTitle: `项目组 ${workspaceId}`,
              subjectType: "group",
              subjectId: workspaceId,
            }}
            onUpdateNote={onUpdateQuoteNote}
            onRemove={onRemoveQuote}
            onClearAll={onClearQuotes}
            onSubmitShortcut={() => void handleSubmit()}
            onFocusHandled={onQuoteFocusHandled}
          />
        )}

        {!steerTarget && quotes.length === 0 && replyTarget && (
          <div className="written-reply-preview">
            <div className="written-reply-preview-main">
              <span className="written-reply-preview-head">回复 {replyAuthor} #{replyTarget.seq}</span>
              {replyWillNotify && <span className="written-reply-notify-tag">将自动通知</span>}
              {replyIsSecretary && (
                <span className="written-reply-notify-tag">
                  {t("written.composer.replyRouteSecretary", "将回推该发信秘书")}
                </span>
              )}
              <span className="written-reply-preview-text">：{replyPreviewText}</span>
            </div>
            <Button size="small" variant="quiet" onClick={onCancelReply} aria-label="取消回复">取消</Button>
          </div>
        )}

        {slashMenuItems.length > 0 && (
          <SlashCommandMenu
            anchorEl={composerBoxEl}
            items={slashMenuItems}
            activeIndex={safeSlashIndex}
            onHover={setSlashIndex}
            onSelect={applySlashCommand}
            onClose={() => setSlashDismissed(true)}
          />
        )}

        {!steerTarget && (
          <ChatAttachmentTray
            items={attachments.items}
            maxCount={attachments.maxCount}
            disabled={sending}
            isDragging={attachments.isDragging}
            fileInputRef={attachments.fileInputRef}
            onFileInputChange={attachments.handleFileInputChange}
            onRetry={attachments.retryItem}
            onRemove={attachments.removeItem}
          />
        )}

        <textarea
          ref={textareaRef}
          className={`written-composer-input${composerExpanded ? " is-expanded" : ""}`}
          id="chat-composer"
          rows={4}
          value={text}
          placeholder={
            steerTarget
              ? t("written.composer.placeholderSteer", "输入要实时引导「{name}」的补充指示…", {
                  name: memberDisplayName(steerTarget, identities),
                })
              : quotes.length > 0
                ? hasAnyQuoteNote(quotes)
                  ? t(
                      "written.composer.placeholderQuoteNotes",
                      "整体补充说明（选填，不填将直接发出以上批注；{key} 发送）",
                      { key: sendKeyLabel },
                    )
                  : t(
                      "written.composer.placeholderQuoteReply",
                      "输入回复内容或上方填单条批注…（{key} 发送）",
                      { key: sendKeyLabel },
                    )
                : singleMember
                  ? t(
                      "written.composer.placeholderSingle",
                      "向「{name}」发消息，或输入 / 使用任务命令…（{key} 发送）",
                      { name: memberDisplayName(singleMember, identities), key: sendKeyLabel },
                    )
                  : t(
                      "written.composer.placeholderGroup",
                      "输入群消息内容，输入 / 使用任务命令…（{key} 发送）",
                      { key: sendKeyLabel },
                    )
          }
          onChange={(e) => {
            updateText(e.target.value);
            if (!(e.nativeEvent as InputEvent).isComposing) syncInlineTrigger(e.target.value, e.target.selectionStart ?? e.target.value.length, true);
          }}
          onCompositionEnd={(e) => syncInlineTrigger(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length, true)}
          onSelect={(e) => { if (mentionOpenedByKeyRef.current) syncInlineTrigger(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length, false); }}
          onPaste={!steerTarget ? attachments.handlePaste : undefined}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (mentionOpen && inlineTrigger && mentionActionsRef.current?.handleKeyDown(e)) {
              return;
            }
            if (
              slashMenuItems.length > 0 &&
              !isModifiedCommandKey(e) &&
              handleCommandMenuKeyDown(e, {
                open: true,
                items: slashCommandItems,
                activeIndex: safeSlashIndex,
                onActiveIndexChange: setSlashIndex,
                onSelect: (picked) => {
                  const spec = slashItemById.get(picked.id);
                  if (spec) applySlashCommand(spec);
                },
                onClose: () => setSlashDismissed(true),
              })
            ) {
              return;
            }
            if (isSendShortcutTriggered(e, sendShortcut)) {
              e.preventDefault();
              void handleSubmit();
            }
          }}
        />

        {!steerTarget && !isSingleMember && parsedParts && (
          <div className={`written-parts-preview${sendAsWhole ? " is-whole" : ""}`}>
            <span className="written-parts-preview-text">
              {sendAsWhole
                ? t(
                    "written.composer.partsAsWhole",
                    "已改为整条发送（不拆段，原 {count} 段合并为普通消息）",
                    { count: parsedParts.parts.length },
                  )
                : extraFullTextNames
                  ? t(
                      "written.composer.partsRoutedExtra",
                      "将分段定向投递给 {names}（共 {count} 段，各收对应内容）；无前言，{extras} 将收到全文",
                      {
                        names: partRecipientNames,
                        count: parsedParts.parts.length,
                        extras: extraFullTextNames,
                      },
                    )
                  : t(
                      "written.composer.partsRouted",
                      "将分段定向投递给 {names}（共 {count} 段，各收对应内容）",
                      {
                        names: partRecipientNames,
                        count: parsedParts.parts.length,
                      },
                    )}
            </span>
            <Button size="small" variant="quiet" onClick={() => updateSendAsWhole(!sendAsWhole)}>
              {sendAsWhole
                ? t("written.composer.partsRestoreBtn", "恢复分段投递")
                : t("written.composer.partsAsWholeBtn", "改为整条发送")}
            </Button>
          </div>
        )}

        <div className="written-composer-foot">
          <div className="written-composer-foot-start">
            {!steerTarget && (
              <AttachImageButton
                count={attachments.items.length}
                maxCount={attachments.maxCount}
                disabled={!attachments.canAddMore}
                onClick={attachments.openPicker}
              />
            )}
            <span className="written-composer-hint">
              {steerTarget
                ? t("written.composer.hintSteer", "{key} 立即实时引导", { key: sendKeyLabel })
                : isSlashDraft
                  ? t(
                      "written.composer.hintSlash",
                      "{key} 执行命令 · 支持 /task /reassign /status /start /done /block",
                      { key: sendKeyLabel },
                    )
                  : lifecycle === "paused"
                    ? t("written.composer.hintPaused", "{shortcut} · 当前项目组已暂停，消息仅留存不自动唤醒成员", { shortcut: sendHintPair })
                    : lifecycle === "completed"
                      ? t("written.composer.hintArchived", "{shortcut} · 当前项目组已归档，恢复后才可唤醒成员", { shortcut: sendHintPair })
                      : busyPlan.busy
                        ? busyPlan.primaryMode === "steer"
                          ? t("written.composer.groupBusyHintSteer", "「{name}」忙碌中 · {key} 默认中途插话", {
                              name: busyTargetLabel,
                              key: sendKeyLabel,
                            })
                          : busyPlan.primaryMode === "interrupt"
                            ? t("written.composer.groupBusyHintInterrupt", "「{name}」忙碌中 · {key} 默认打断并立即发送", {
                                name: busyTargetLabel,
                                key: sendKeyLabel,
                              })
                            : t("written.composer.groupBusyHintQueue", "「{name}」忙碌中 · {key} 默认排队等本轮结束", {
                                name: busyTargetLabel,
                                key: sendKeyLabel,
                              })
                      : isSingleMember
                        ? t("written.composer.hintSingle", "{shortcut} · 待命时发消息自动唤醒 · 输入 / 可用任务命令", { shortcut: sendHintPair })
                        : t("written.composer.hintGroup", "{shortcut} · 待命成员被 @ 时自动唤醒", { shortcut: sendHintPair })}
            </span>
          </div>
          <div className="written-composer-foot-end">
            <ComposerExpandButton
              expanded={composerExpanded}
              controlsId="chat-composer"
              onToggle={() => setComposerExpanded((prev) => !prev)}
            />
            {(() => {
              const hasSendableContent = Boolean(
                text.trim() ||
                  (!steerTarget && hasAnyQuoteNote(quotes)) ||
                  (!steerTarget && attachments.readyAttachments.length > 0),
              );
              const sendDisabled =
                sending ||
                !hasSendableContent ||
                (!steerTarget && (attachments.hasPending || attachments.hasErrors));
              return (
                <>
                  {busyPlan.busy &&
                    busyPlan.secondaryModes.map((mode) => (
                      <Button
                        key={mode}
                        size="small"
                        variant="quiet"
                        className="written-busy-alt-btn"
                        data-busy-send-action={mode}
                        disabled={sendDisabled}
                        onClick={() => void handleSubmit(mode)}
                      >
                        <span>{busyActionLabel(mode)}</span>
                      </Button>
                    ))}
                  <Button
                    size="small"
                    variant="primary"
                    id="btn-send-chat"
                    data-busy-send-primary={busyPlan.busy ? busyPlan.primaryMode : steerTarget ? "steer" : "send"}
                    disabled={sendDisabled}
                    busy={sending}
                    onClick={() => void handleSubmit()}
                  >
                    <Icon name="send" />
                    <span>
                      {steerTarget
                        ? t("written.composer.btnSteer", "实时引导")
                        : isSlashDraft
                          ? t("written.composer.btnExec", "执行")
                          : busyPlan.busy
                            ? busyActionLabel(busyPlan.primaryMode)
                            : t("written.composer.btnSend", "发送")}
                    </span>
                  </Button>
                </>
              );
            })()}
          </div>
        </div>
      </div>
    </div>
  );
}
