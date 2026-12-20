import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { HarnessNativeCommand } from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  ConfirmDialog,
  formatVortexError,
  handleCommandMenuKeyDown,
  usePaperToast,
  useUiLocale,
  useUiPreferences,
  type CommandMenuItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  classifyNativeCommand,
  mergeSnapshotCommands,
  parsePrivateSlashCommand,
  type PrivateCommandAction,
  type PrivateCommandMode,
  type PrivateCommandScope,
  type PrivateNativeCommandsSnapshot,
} from "../../src/native-command-policy.js";
import { t } from "./i18n.js";
import type { SlashMenuBadge, SlashMenuItem, SlashMenuSection } from "./SlashCommandMenu.js";
import type { AdapterCapabilitiesMap } from "./types.js";

export type PrivateSlashAlternativeHandlers = Partial<Record<Exclude<PrivateCommandAction, "handoff">, () => void>>;

export type PrivateSlashAlert =
  | { kind: "blocked"; command: string; alternative: string; action?: PrivateCommandAction }
  | { kind: "desktop-only"; command: string; suggestHandoff: boolean }
  | { kind: "unknown"; command: string; rawText: string }
  | { kind: "guard"; text: string };

export interface PrivateSlashConfirm {
  command: string;
  description?: string;
  rawText: string;
}

export interface UsePrivateSlashOptions {
  scope: PrivateCommandScope;
  scopeKey: string;
  draft: string;
  snapshot?: PrivateNativeCommandsSnapshot;
  busy: boolean;
  hasQuotesOrAttachments: boolean;
  onDraftChange: (text: string) => void;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  onExecuteLocalStatus?: (query: string) => void;
  onExecuteCommand: (text: string, mode?: PrivateCommandMode) => Promise<void>;
  onOpenDesktop?: () => Promise<void>;
  alternativeActions?: PrivateSlashAlternativeHandlers;
  onStatus?: (text: string, error?: boolean) => void;
}

const CJK_RE = /[\u4e00-\u9fff]/;

const ALTERNATIVE_I18N_KEYS: Record<string, string> = {
  新建或换代会话: "written.slash.alt.handoff",
  会话历史或绑定: "written.slash.alt.history",
  关闭当前对话会话: "written.slash.alt.stop",
  账号管理: "written.slash.alt.accounts",
  身份配置: "written.slash.alt.identity",
  身份工具配置: "written.slash.alt.tools",
  身份权限配置: "written.slash.alt.permissions",
  "原生 TUI": "written.slash.alt.tui",
  会话历史: "written.slash.alt.sessionHistory",
  "对应 Hikoo 控制面板": "written.slash.alt.controlPanel",
};

function isChineseLocale(): boolean {
  return i18n.get().toLowerCase().startsWith("zh");
}

function isProjectOrSkillCommand(cmd: Pick<HarnessNativeCommand, "name" | "source">): boolean {
  const lower = cmd.name.toLowerCase();
  return cmd.source === "project" || cmd.source === "skill" || lower.startsWith("skill:") || lower.startsWith("prompts:");
}

function localizeAlternative(alternative: string): string {
  const key = ALTERNATIVE_I18N_KEYS[alternative];
  return key ? t(key, alternative) : alternative;
}

export function describeNativeCommand(name: string, explicit?: string, isBuiltin = true): string | undefined {
  const trimmed = explicit?.trim() || "";
  if (!isBuiltin) return trimmed || undefined;
  const lower = name.toLowerCase();
  const localized = t(`written.slash.hint.${lower}`, "");
  if (!isChineseLocale()) {
    if (localized) return localized;
    if (trimmed && !CJK_RE.test(trimmed)) return trimmed;
    return undefined;
  }
  if (trimmed && CJK_RE.test(trimmed)) return trimmed;
  return localized || trimmed || undefined;
}

export function localizeNativeArgHint(name: string, explicit?: string, isBuiltin = true): string | undefined {
  const trimmed = explicit?.trim() || "";
  if (!trimmed || !isBuiltin) return trimmed || undefined;
  if (isChineseLocale() || !CJK_RE.test(trimmed)) return trimmed;
  return t(`written.slash.argHint.${name.toLowerCase()}`, "") || undefined;
}

function parseCommandAction(raw: unknown): PrivateCommandAction | undefined {
  return raw === "handoff" || raw === "tui" || raw === "stop" || raw === "config" ? raw : undefined;
}

export function resolveEffectiveNativeCommands(
  snapshot: PrivateNativeCommandsSnapshot | undefined,
  targetId: string | undefined,
  adapterCapabilities?: AdapterCapabilitiesMap,
): PrivateNativeCommandsSnapshot | undefined {
  const normalizedTarget = targetId?.trim() || undefined;
  const resolvedTarget = normalizedTarget ?? snapshot?.targetId?.trim() ?? undefined;
  const cap = resolvedTarget ? adapterCapabilities?.[resolvedTarget] : undefined;
  const fallbackDisplayName = cap?.displayName?.trim() || undefined;

  if (snapshot && (!normalizedTarget || snapshot.targetId === normalizedTarget)) {
    if (!snapshot.displayName && fallbackDisplayName) {
      return { ...snapshot, displayName: fallbackDisplayName };
    }
    return snapshot;
  }

  if (!normalizedTarget) return undefined;

  return {
    targetId: normalizedTarget,
    ...(fallbackDisplayName ? { displayName: fallbackDisplayName } : {}),
    sessionActive: false,
    ...(cap?.openDesktop !== undefined ? { openDesktop: cap.openDesktop === true } : {}),
    ...(cap?.openTui !== undefined ? { openTui: cap.openTui } : {}),
    ...(cap?.tuiResume !== undefined ? { tuiResume: cap.tuiResume } : {}),
    staticCommands: cap?.nativeCommands ?? [],
    dynamicCommands: [],
    dynamicCached: false,
  };
}

export function patchDynamicCommands(
  snapshot: PrivateNativeCommandsSnapshot | undefined,
  commands: readonly HarnessNativeCommand[],
): PrivateNativeCommandsSnapshot | undefined {
  if (!snapshot) return snapshot;
  return {
    ...snapshot,
    sessionActive: true,
    dynamicCommands: commands,
    dynamicCached: false,
  };
}

export function matchSlashQuery(name: string, query: string): 0 | 1 | 2 | 3 {
  const cleanQuery = query.trim().toLowerCase();
  if (!cleanQuery) return 3;
  const cleanName = name.startsWith("/") ? name.slice(1).toLowerCase() : name.toLowerCase();
  if (cleanName.startsWith(cleanQuery)) return 3;
  const segments = cleanName.split(/[:._/-]+/);
  if (segments.some((seg) => seg.length > 0 && seg.startsWith(cleanQuery))) return 2;
  if (cleanName.includes(cleanQuery)) return 1;
  return 0;
}

export function shouldSubmitExactSlashOnEnter(
  draft: string,
  scope: PrivateCommandScope,
  snapshot: PrivateNativeCommandsSnapshot | undefined,
  navigated: boolean,
  sendShortcut: "enter" | "mod-enter" = "enter",
): boolean {
  if (navigated || sendShortcut !== "enter") return false;
  const parsed = parsePrivateSlashCommand(draft);
  if (!parsed || parsed.args) return false;
  return classifyNativeCommand(parsed.name, scope, snapshot).kind !== "unknown";
}

export type SlashMenuKeyAction =
  | { kind: "none" }
  | { kind: "move"; nextIndex: number }
  | { kind: "apply"; item: SlashMenuItem }
  | { kind: "dismiss" };

export function resolveSlashMenuKeyAction(input: {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  flatItems: readonly SlashMenuItem[];
  activeIndex: number;
  draft: string;
  scope: PrivateCommandScope;
  snapshot: PrivateNativeCommandsSnapshot | undefined;
  navigated: boolean;
  sendShortcut?: "enter" | "mod-enter";
}): SlashMenuKeyAction {
  const { key, shiftKey, ctrlKey, metaKey, altKey, flatItems, activeIndex, draft, scope, snapshot, navigated, sendShortcut = "enter" } = input;
  if (flatItems.length === 0) return { kind: "none" };
  if (key === "ArrowDown") return { kind: "move", nextIndex: (activeIndex + 1) % flatItems.length };
  if (key === "ArrowUp") return { kind: "move", nextIndex: (activeIndex - 1 + flatItems.length) % flatItems.length };
  if (((key === "Enter" && !shiftKey) || key === "Tab") && !ctrlKey && !metaKey && !altKey) {
    if (key === "Enter" && shouldSubmitExactSlashOnEnter(draft, scope, snapshot, navigated, sendShortcut)) {
      return { kind: "none" };
    }
    const safeIndex = Math.min(activeIndex, flatItems.length - 1);
    const picked = flatItems[safeIndex];
    return picked ? { kind: "apply", item: picked } : { kind: "none" };
  }
  if (key === "Escape") return { kind: "dismiss" };
  return { kind: "none" };
}

function rankAndSort<T>(entries: ReadonlyArray<{ item: T; rank: 1 | 2 | 3 }>, hasQuery: boolean): T[] {
  if (!hasQuery) return entries.map((entry) => entry.item);
  return [...entries].sort((a, b) => b.rank - a.rank).map((entry) => entry.item);
}

function readErrorDetails(err: unknown): Record<string, unknown> | undefined {
  if (!err || typeof err !== "object") return undefined;
  const details = (err as { details?: unknown }).details;
  return details && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
}

function readErrorCode(err: unknown): string | undefined {
  const code = readErrorDetails(err)?.code;
  return typeof code === "string" ? code : undefined;
}

const NATIVE_NOTICE_I18N_KEYS: Readonly<Record<string, string>> = {
  "原生命令已完成。": "written.slash.noticeCompleted",
  "原生命令未完成。": "written.slash.noticeIncomplete",
  "接力命令未完成。": "written.slash.noticeIncomplete",
  "请先让当前执笔身份续接并完成一个正常回合。": "written.slash.errRelayReuseRequired",
  "当前原生会话与接力记录不一致。": "written.slash.errRelaySessionMismatch",
};

export function localizePrivateCommandNotice(notice?: string): string | undefined {
  const trimmed = notice?.trim();
  if (!trimmed) return undefined;
  const key = NATIVE_NOTICE_I18N_KEYS[trimmed];
  return key ? t(key, trimmed) : trimmed;
}

export function formatPrivateCommandError(err: unknown): string {
  const code = readErrorCode(err);
  const rawMsg =
    err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string"
      ? (err as { message: string }).message
      : "";
  if (code === "COMMAND_RELAY_REUSE_REQUIRED") {
    if (rawMsg.includes("不一致")) {
      return t(
        "written.slash.errRelaySessionMismatch",
        "当前原生会话与接力记录不一致，请刷新或先发送一条普通消息重新同步后再执行原生命令。",
      );
    }
    return t(
      "written.slash.errRelayReuseRequired",
      "请先让当前执笔身份续接并完成一个正常回合，再执行原生命令。",
    );
  }
  if (code === "COMMAND_HAS_ATTACHMENTS") {
    return t(
      "written.slash.guardAttachments",
      "执行斜杠命令时不能同时附带图片或引用，请先清空附件或引用后再试。",
    );
  }
  return formatVortexError(err);
}

export function isPrivateCommandError(err: unknown): boolean {
  const code = readErrorCode(err);
  return Boolean(code && code.startsWith("COMMAND_"));
}

export function buildPrivateSlashSections(
  draft: string,
  scope: PrivateCommandScope,
  snapshot?: PrivateNativeCommandsSnapshot,
): SlashMenuSection[] {
  if (!draft.startsWith("/") || /[\s\r\n]/.test(draft) || draft.includes("/", 1)) return [];
  const query = draft.slice(1).toLowerCase();
  const hasQuery = query.length > 0;

  const hikooCandidates: SlashMenuItem[] = [];
  if (scope === "secretary") {
    hikooCandidates.push({
      name: "/status",
      usage: t("written.slash.statusUsage", "/status [项目或任务关键词]"),
      description: t("written.slash.statusDesc", "本地速览所管项目组进展（不发消息）"),
      insert: "/status ",
      tier: "hikoo",
    });
  }
  hikooCandidates.push({
    name: "/handoff",
    usage: t("written.slash.handoffUsage", "/handoff [交接焦点]"),
    description: t("written.slash.handoffDesc", "总结当前上下文并无损换代开启新会话（全引擎通用）"),
    insert: "/handoff ",
    tier: "hikoo",
  });

  const hikooMatches: Array<{ item: SlashMenuItem; rank: 1 | 2 | 3 }> = [];
  for (const item of hikooCandidates) {
    const rank = matchSlashQuery(item.name, query);
    if (rank !== 0) hikooMatches.push({ item, rank });
  }

  const sections: SlashMenuSection[] = [];
  if (hikooMatches.length > 0) {
    sections.push({
      id: "hikoo",
      title: t("written.slash.secHikoo", "Hikoo 指令"),
      items: rankAndSort(hikooMatches, hasQuery),
    });
  }

  if (snapshot) {
    const nativeMatches: Array<{ item: SlashMenuItem; rank: 1 | 2 | 3 }> = [];
    const projectMatches: Array<{ item: SlashMenuItem; rank: 1 | 2 | 3 }> = [];

    for (const { command: cmd, fromDynamicOnly } of mergeSnapshotCommands(snapshot)) {
      const lower = cmd.name.toLowerCase();
      const rank = matchSlashQuery(lower, query);
      if (rank === 0) continue;
      const policy = classifyNativeCommand(lower, scope, snapshot, cmd);
      if (policy.kind !== "allowed" && policy.kind !== "confirm") continue;
      const resolvedCmd = policy.command;
      const isSkill = resolvedCmd.source === "skill" || lower.startsWith("skill:");
      const isProject = !isSkill && (resolvedCmd.source === "project" || lower.startsWith("prompts:"));
      const isBuiltin = !isSkill && !isProject;
      const isColdRpcProject = !snapshot.sessionActive && (isSkill || isProject) && resolvedCmd.dispatch === "rpc";
      const cached = Boolean((snapshot.dynamicCached && fromDynamicOnly) || isColdRpcProject);
      const badges: SlashMenuBadge[] = [];
      if (isSkill) badges.push({ label: t("written.slash.badgeSkill", "技能"), tone: "skill" });
      else if (isProject) badges.push({ label: t("written.slash.badgeProject", "项目"), tone: "project" });
      if (policy.kind === "confirm") badges.push({ label: t("written.slash.badgeConfirm", "需确认"), tone: "confirm" });
      if (cached) badges.push({ label: t("written.slash.badgeCached", "启动会话后生效"), tone: "cached" });
      const argHint = localizeNativeArgHint(lower, resolvedCmd.argHint, isBuiltin);
      const description = describeNativeCommand(lower, resolvedCmd.description, isBuiltin) ?? "";
      const item: SlashMenuItem = {
        name: `/${resolvedCmd.name}`,
        usage: argHint ? `/${resolvedCmd.name} ${argHint}` : `/${resolvedCmd.name}`,
        description,
        insert: resolvedCmd.argHint ? `/${resolvedCmd.name} ` : `/${resolvedCmd.name}`,
        tier: policy.kind,
        cached,
        ...(badges.length > 0 ? { badges } : {}),
      };
      if (isSkill || isProject) {
        projectMatches.push({ item, rank });
      } else {
        nativeMatches.push({ item, rank });
      }
    }

    if (nativeMatches.length > 0) {
      const engineLabel = snapshot.displayName?.trim() || snapshot.targetId?.trim();
      sections.push({
        id: "native",
        title: engineLabel
          ? t("written.slash.secNative", "当前引擎原生指令 · {engine}", { engine: engineLabel })
          : t("written.slash.secNativePlain", "当前引擎原生指令"),
        items: rankAndSort(nativeMatches, hasQuery),
      });
    }

    if (projectMatches.length > 0) {
      sections.push({
        id: "project",
        title: t("written.slash.secProject", "项目与技能指令"),
        items: rankAndSort(projectMatches, hasQuery),
      });
    }
  }

  return sections;
}

export function usePrivateSlash({
  scope,
  scopeKey,
  draft,
  snapshot,
  busy,
  hasQuotesOrAttachments,
  onDraftChange,
  textareaRef,
  onExecuteLocalStatus,
  onExecuteCommand,
  onOpenDesktop,
  alternativeActions,
  onStatus,
}: UsePrivateSlashOptions) {
  useUiLocale();
  const { preferences } = useUiPreferences();
  const sendShortcut = preferences.sendShortcut ?? "enter";
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [navigated, setNavigated] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PrivateSlashConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const desktopBusyRef = useRef(false);
  const toast = usePaperToast();
  const activeToastIdsRef = useRef<Set<string>>(new Set());
  const genRef = useRef(0);
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const onOpenDesktopRef = useRef(onOpenDesktop);
  onOpenDesktopRef.current = onOpenDesktop;
  const alternativeActionsRef = useRef(alternativeActions);
  alternativeActionsRef.current = alternativeActions;
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  const dismissSlashToasts = useCallback(() => {
    genRef.current += 1;
    if (activeToastIdsRef.current.size > 0) {
      for (const id of activeToastIdsRef.current) toast.dismiss(id);
      activeToastIdsRef.current.clear();
    }
  }, [toast]);

  useEffect(() => {
    setDismissed(false);
    setActiveIndex(0);
    setNavigated(false);
    setPendingConfirm(null);
    dismissSlashToasts();
    return () => {
      dismissSlashToasts();
    };
  }, [scopeKey, dismissSlashToasts]);

  useEffect(() => {
    dismissSlashToasts();
  }, [snapshot, dismissSlashToasts]);

  const insertText = useCallback(
    (nextText: string) => {
      onDraftChange(nextText);
      requestAnimationFrame(() => {
        const el = textareaRef?.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextText.length, nextText.length);
        }
      });
    },
    [onDraftChange, textareaRef],
  );

  const sections = useMemo(
    () => (!dismissed ? buildPrivateSlashSections(draft, scope, snapshot) : []),
    [dismissed, draft, scope, snapshot],
  );
  const flatItems = useMemo(() => sections.flatMap((sec) => sec.items), [sections]);
  const safeIndex = flatItems.length > 0 ? Math.min(activeIndex, flatItems.length - 1) : 0;

  const isSlashDraft = useMemo(() => Boolean(parsePrivateSlashCommand(draft)), [draft]);

  const notifyDraftChanged = useCallback(() => {
    setDismissed(false);
    setActiveIndex(0);
    setNavigated(false);
    dismissSlashToasts();
  }, [dismissSlashToasts]);

  const selectMenuIndex = useCallback((index: number) => {
    setNavigated(true);
    setActiveIndex(index);
  }, []);

  const applyMenuItem = useCallback(
    (item: SlashMenuItem) => {
      insertText(item.insert);
      setDismissed(true);
      setNavigated(false);
      dismissSlashToasts();
    },
    [insertText, dismissSlashToasts],
  );

  const dismissMenu = useCallback(() => {
    setDismissed(true);
    setNavigated(false);
  }, []);

  const flatCommandItems = useMemo<CommandMenuItem[]>(
    () => flatItems.map((item, idx) => ({ id: `${idx}:${item.name}`, label: item.usage })),
    [flatItems],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent): boolean => {
      if (flatItems.length === 0) return false;
      if (
        (e.key === "Enter" || e.key === "Tab") &&
        (e.ctrlKey || e.metaKey || e.altKey || (e.key === "Enter" && e.shiftKey))
      ) {
        return false;
      }
      if (
        e.key === "Enter" &&
        shouldSubmitExactSlashOnEnter(draft, scope, snapshot, navigated, sendShortcut)
      ) {
        return false;
      }
      return handleCommandMenuKeyDown(e, {
        open: true,
        items: flatCommandItems,
        activeIndex: safeIndex,
        onActiveIndexChange: selectMenuIndex,
        onSelect: (picked) => {
          const idx = flatCommandItems.indexOf(picked);
          const item = idx >= 0 ? flatItems[idx] : undefined;
          if (item) applyMenuItem(item);
        },
        onClose: dismissMenu,
      });
    },
    [flatItems, flatCommandItems, safeIndex, selectMenuIndex, applyMenuItem, dismissMenu, draft, scope, snapshot, navigated, sendShortcut],
  );

  const canActOnAction = useCallback(
    (action?: PrivateCommandAction): boolean => {
      if (!action) return false;
      if (action === "handoff") return true;
      return Boolean(alternativeActionsRef.current?.[action]);
    },
    [],
  );

  const runCommandRef = useRef<(rawText: string, mode?: PrivateCommandMode) => Promise<void>>(async () => {});

  const notifyAlert = useCallback(
    (nextAlert: PrivateSlashAlert) => {
      dismissSlashToasts();
      const capturedGen = genRef.current;
      const capturedScopeKey = scopeKeyRef.current;
      const isFresh = () => genRef.current === capturedGen && scopeKeyRef.current === capturedScopeKey;
      const trackToast = (id: string) => {
        if (id) activeToastIdsRef.current.add(id);
      };

      if (nextAlert.kind === "guard") {
        trackToast(toast.push({ tone: "error", text: nextAlert.text }));
        return;
      }

      if (nextAlert.kind === "blocked") {
        const localizedAlt = localizeAlternative(nextAlert.alternative);
        const text = `${t("written.slash.blockedPrefix", "命令 ")}${nextAlert.command}${t(
          "written.slash.blockedSuffix",
          " 涉及会话或环境控制，为避免破坏 Hikoo 托管状态已拦截；请改用 Hikoo 的「{alternative}」。",
          { alternative: localizedAlt },
        )}`;
        const action = canActOnAction(nextAlert.action)
          ? {
              label:
                nextAlert.action === "handoff"
                  ? t("written.slash.useHandoff", "改用 /handoff 换代")
                  : t("written.slash.openAlternative", "前往{alternative}", { alternative: localizedAlt }),
              onClick: () => {
                if (!isFresh()) return;
                dismissSlashToasts();
                if (nextAlert.action === "handoff") {
                  insertText("/handoff ");
                } else if (nextAlert.action) {
                  alternativeActionsRef.current?.[nextAlert.action]?.();
                }
              },
            }
          : undefined;
        trackToast(toast.push({ tone: "warn", text, durationMs: 6500, action }));
        return;
      }

      if (nextAlert.kind === "desktop-only") {
        const text = `${nextAlert.command}${t(
          "written.slash.desktopOnlySuffix",
          " 属于 Antigravity 原生窗口独占命令，无法从私聊透传执行。",
        )}${
          nextAlert.suggestHandoff
            ? t("written.slash.desktopOnlyHandoffHint", " 如需整理压缩上下文，可改用全引擎通用的 /handoff。")
            : ""
        }`;
        const canOpenDesktop = Boolean(snapshot?.openDesktop && onOpenDesktopRef.current);
        const action = canOpenDesktop
          ? {
              label: t("written.slash.openAntigravity", "在 Antigravity 原生窗口打开"),
              onClick: () => {
                if (!isFresh() || desktopBusyRef.current || !onOpenDesktopRef.current) return;
                desktopBusyRef.current = true;
                dismissSlashToasts();
                void onOpenDesktopRef.current()
                  .catch((err) => {
                    onStatusRef.current?.(formatVortexError(err), true);
                  })
                  .finally(() => {
                    desktopBusyRef.current = false;
                  });
              },
            }
          : nextAlert.suggestHandoff
            ? {
                label: t("written.slash.useHandoff", "改用 /handoff 换代"),
                onClick: () => {
                  if (!isFresh()) return;
                  dismissSlashToasts();
                  insertText("/handoff ");
                },
              }
            : undefined;
        trackToast(toast.push({ tone: "info", text, durationMs: 6500, action }));
        return;
      }

      if (nextAlert.kind === "unknown") {
        const text = `${t("written.slash.unknownPrefix", "当前引擎未声明斜杠命令 ")}${nextAlert.command}${t(
          "written.slash.unknownSuffix",
          "（可能是未识别指令或以 / 开头的普通话术）。",
        )}`;
        const capturedRawText = nextAlert.rawText;
        trackToast(
          toast.push({
            tone: "info",
            text,
            durationMs: 6500,
            action: {
              label: t("written.slash.sendAsPlain", "仍作为普通消息发送"),
              onClick: () => {
                if (!isFresh() || busyRef.current || draftRef.current !== capturedRawText) return;
                dismissSlashToasts();
                void runCommandRef.current(capturedRawText, "text");
              },
            },
          }),
        );
      }
    },
    [canActOnAction, dismissSlashToasts, insertText, snapshot?.openDesktop, toast],
  );

  const runCommandWithFallback = useCallback(
    async (rawText: string, mode?: PrivateCommandMode) => {
      const parsed = parsePrivateSlashCommand(rawText);
      try {
        await onExecuteCommand(rawText, mode);
        dismissSlashToasts();
      } catch (err) {
        const details = readErrorDetails(err);
        const code = typeof details?.code === "string" ? details.code : undefined;
        if (code === "COMMAND_CONFIRM_REQUIRED" && parsed) {
          const policy = classifyNativeCommand(parsed.name, scope, snapshot);
          const cmd = policy.kind === "confirm" || policy.kind === "allowed" ? policy.command : undefined;
          const isBuiltin = cmd ? !isProjectOrSkillCommand(cmd) : true;
          setPendingConfirm({
            command: `/${parsed.name}`,
            description: describeNativeCommand(parsed.name, cmd?.description, isBuiltin),
            rawText,
          });
          return;
        }
        if (code === "COMMAND_DESKTOP_ONLY" && parsed) {
          notifyAlert({ kind: "desktop-only", command: `/${parsed.name}`, suggestHandoff: parsed.name === "compact" });
          return;
        }
        if (code === "COMMAND_UNKNOWN" && parsed) {
          notifyAlert({ kind: "unknown", command: `/${parsed.name}`, rawText });
          return;
        }
        if (code === "COMMAND_BLOCKED" && parsed) {
          const policy = classifyNativeCommand(parsed.name, scope, snapshot);
          const alternative = policy.kind === "blocked" ? policy.alternative : "对应 Hikoo 控制面板";
          const action = parseCommandAction(details?.action) ?? (policy.kind === "blocked" ? policy.action : undefined);
          notifyAlert({ kind: "blocked", command: `/${parsed.name}`, alternative, action });
          return;
        }
        const msg = formatPrivateCommandError(err);
        notifyAlert({ kind: "guard", text: msg });
        onStatus?.(msg, true);
      }
    },
    [dismissSlashToasts, notifyAlert, onExecuteCommand, onStatus, scope, snapshot],
  );
  runCommandRef.current = runCommandWithFallback;

  const interceptSubmit = useCallback(async (): Promise<boolean> => {
    const parsed = parsePrivateSlashCommand(draft);
    if (!parsed) return false;
    setDismissed(true);
    setNavigated(false);

    const policy = classifyNativeCommand(parsed.name, scope, snapshot);
    if (policy.kind === "local" && policy.command === "status") {
      dismissSlashToasts();
      onExecuteLocalStatus?.(parsed.args ?? "");
      return true;
    }
    if (policy.kind === "blocked") {
      notifyAlert({
        kind: "blocked",
        command: `/${parsed.name}`,
        alternative: policy.alternative,
        action: policy.action,
      });
      return true;
    }
    if (policy.kind === "desktop-only") {
      notifyAlert({ kind: "desktop-only", command: `/${parsed.name}`, suggestHandoff: parsed.name === "compact" });
      return true;
    }
    if (policy.kind === "unknown" && snapshot) {
      notifyAlert({ kind: "unknown", command: `/${parsed.name}`, rawText: draft });
      return true;
    }

    if (busy) {
      notifyAlert({
        kind: "guard",
        text: t("written.slash.guardBusy", "当前会话正在执行或接管中，请等待空闲后再运行斜杠命令。"),
      });
      return true;
    }
    if (hasQuotesOrAttachments) {
      notifyAlert({
        kind: "guard",
        text: t("written.slash.guardAttachments", "执行斜杠命令时不能同时附带图片或引用，请先清空附件或引用后再试。"),
      });
      return true;
    }

    if (policy.kind === "confirm") {
      dismissSlashToasts();
      const isBuiltin = !isProjectOrSkillCommand(policy.command);
      setPendingConfirm({
        command: `/${parsed.name}`,
        description: describeNativeCommand(parsed.name, policy.command.description, isBuiltin),
        rawText: draft,
      });
      return true;
    }

    await runCommandWithFallback(draft);
    return true;
  }, [
    busy,
    dismissSlashToasts,
    draft,
    hasQuotesOrAttachments,
    notifyAlert,
    onExecuteLocalStatus,
    runCommandWithFallback,
    scope,
    snapshot,
  ]);

  const confirmPending = useCallback(async () => {
    if (!pendingConfirm || confirmBusy) return;
    setConfirmBusy(true);
    try {
      const target = pendingConfirm;
      setPendingConfirm(null);
      await runCommandWithFallback(target.rawText, "confirm");
    } finally {
      setConfirmBusy(false);
    }
  }, [confirmBusy, pendingConfirm, runCommandWithFallback]);

  return {
    sections,
    hasMenu: flatItems.length > 0,
    activeIndex: safeIndex,
    setActiveIndex: selectMenuIndex,
    isSlashDraft,
    pendingConfirm,
    confirmBusy,
    notifyDraftChanged,
    dismissMenu,
    applyMenuItem,
    handleKeyDown,
    interceptSubmit,
    confirmPending,
    cancelPending: () => setPendingConfirm(null),
  };
}

export type PrivateSlashController = ReturnType<typeof usePrivateSlash>;

export function PrivateSlashFeedback({ controller }: { controller: PrivateSlashController }) {
  useUiLocale();
  const { pendingConfirm } = controller;

  return (
    <ConfirmDialog
      open={Boolean(pendingConfirm)}
      title={t("written.slash.confirmTitle", "确认执行原生命令 {command}？", {
        command: pendingConfirm?.command ?? "",
      })}
      text={
        pendingConfirm?.description
          ? t(
              "written.slash.confirmTextWithDesc",
              "{description}。该命令会调整当前会话状态或工作区上下文，请确认继续。",
              { description: pendingConfirm.description },
            )
          : t(
              "written.slash.confirmTextDefault",
              "该原生命令会调整当前会话状态或工作区上下文，请确认是否继续执行。",
            )
      }
      confirmLabel={t("written.slash.confirmAction", "确认执行")}
      cancelLabel={t("written.slash.cancelAction", "取消")}
      busy={controller.confirmBusy}
      onCancel={() => {
        if (!controller.confirmBusy) controller.cancelPending();
      }}
      onConfirm={() => void controller.confirmPending()}
    />
  );
}
