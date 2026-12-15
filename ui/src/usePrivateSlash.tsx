import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type RefObject } from "react";
import type { HarnessNativeCommand } from "@hikoo-core/ai-law-contracts";
import { Button, ConfirmDialog, formatVortexError, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import {
  classifyNativeCommand,
  parsePrivateSlashCommand,
  type PrivateCommandAction,
  type PrivateCommandMode,
  type PrivateCommandScope,
  type PrivateNativeCommandsSnapshot,
} from "../../src/native-command-policy.js";
import { t } from "./i18n.js";
import type { SlashMenuItem, SlashMenuSection } from "./SlashCommandMenu.js";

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

const NATIVE_HINT_DEFAULTS: Record<string, string> = {
  compact: "压缩当前会话上下文",
  compress: "压缩当前会话上下文",
  summarize: "总结当前会话上下文",
  summary: "总结当前会话上下文",
  cost: "查看当前会话消耗",
  context: "查看当前上下文占用",
  usage: "查看当前配额与用量",
  diff: "查看当前工作区变更",
  btw: "不打断主线附带提问",
  review: "对当前变更进行代码审查",
  plan: "进入方案规划模式",
  init: "初始化项目上下文指引",
  yolo: "切换自动放行权限模式",
  afk: "切换无人值守执行模式",
  "add-dir": "附加额外可读目录",
  undo: "撤销最近一次变更",
  revert: "回滚指定变更",
};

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

function localizeAlternative(alternative: string): string {
  const key = ALTERNATIVE_I18N_KEYS[alternative];
  return key ? t(key, alternative) : alternative;
}

function parseCommandAction(raw: unknown): PrivateCommandAction | undefined {
  return raw === "handoff" || raw === "tui" || raw === "stop" || raw === "config" ? raw : undefined;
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

function readErrorDetails(err: unknown): Record<string, unknown> | undefined {
  if (!err || typeof err !== "object") return undefined;
  const details = (err as { details?: unknown }).details;
  return details && typeof details === "object" ? (details as Record<string, unknown>) : undefined;
}

function readErrorCode(err: unknown): string | undefined {
  const code = readErrorDetails(err)?.code;
  return typeof code === "string" ? code : undefined;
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
  if (!draft.startsWith("/") || /[\s\r\n]/.test(draft)) return [];
  const prefix = draft.toLowerCase();

  const hikooItems: SlashMenuItem[] = [];
  if (scope === "secretary") {
    hikooItems.push({
      name: "/status",
      usage: t("written.slash.statusUsage", "/status [项目或任务关键词]"),
      description: t("written.slash.statusDesc", "本地速览所管项目组进展（不发消息）"),
      insert: "/status ",
      tier: "hikoo",
    });
  }
  hikooItems.push({
    name: "/handoff",
    usage: t("written.slash.handoffUsage", "/handoff [交接焦点]"),
    description: t("written.slash.handoffDesc", "总结当前上下文并无损换代开启新会话（全引擎通用）"),
    insert: "/handoff ",
    tier: "hikoo",
  });

  const matchedHikoo = hikooItems.filter((item) => item.name.startsWith(prefix));
  const sections: SlashMenuSection[] = [];
  if (matchedHikoo.length > 0) {
    sections.push({
      id: "hikoo",
      title: t("written.slash.secHikoo", "Hikoo 指令"),
      items: matchedHikoo,
    });
  }

  if (snapshot) {
    const staticNames = new Set(snapshot.staticCommands.map((c) => c.name.toLowerCase()));
    const merged = new Map<string, { cmd: (typeof snapshot.staticCommands)[number]; fromDynamicOnly: boolean }>();
    for (const cmd of snapshot.staticCommands) {
      merged.set(cmd.name.toLowerCase(), { cmd, fromDynamicOnly: false });
    }
    for (const cmd of snapshot.dynamicCommands) {
      const lower = cmd.name.toLowerCase();
      merged.set(lower, { cmd, fromDynamicOnly: !staticNames.has(lower) });
    }

    const nativeItems: SlashMenuItem[] = [];
    for (const [lower, { cmd, fromDynamicOnly }] of merged) {
      const token = `/${lower}`;
      if (!token.startsWith(prefix)) continue;
      const policy = classifyNativeCommand(lower, scope, snapshot);
      if (policy.kind !== "allowed" && policy.kind !== "confirm") continue;
      const cached = Boolean(snapshot.dynamicCached && fromDynamicOnly);
      const badges: string[] = [];
      if (policy.kind === "confirm") badges.push(t("written.slash.badgeConfirm", "需确认"));
      if (cached) badges.push(t("written.slash.badgeCached", "启动会话后生效"));
      const fallbackHint = NATIVE_HINT_DEFAULTS[lower];
      nativeItems.push({
        name: `/${cmd.name}`,
        usage: cmd.argHint ? `/${cmd.name} ${cmd.argHint}` : `/${cmd.name}`,
        description: cmd.description?.trim() || (fallbackHint ? t(`written.slash.hint.${lower}`, fallbackHint) : ""),
        insert: cmd.argHint ? `/${cmd.name} ` : `/${cmd.name}`,
        tier: policy.kind,
        cached,
        ...(badges.length > 0 ? { badge: badges.join(" · ") } : {}),
      });
    }

    if (nativeItems.length > 0) {
      const engineLabel = snapshot.displayName?.trim() || snapshot.targetId?.trim();
      sections.push({
        id: "native",
        title: engineLabel
          ? t("written.slash.secNative", "当前引擎原生能力 · {engine}", { engine: engineLabel })
          : t("written.slash.secNativePlain", "当前引擎原生能力"),
        items: nativeItems,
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
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [alert, setAlert] = useState<PrivateSlashAlert | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PrivateSlashConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [desktopBusy, setDesktopBusy] = useState(false);

  useEffect(() => {
    setDismissed(false);
    setActiveIndex(0);
    setAlert(null);
    setPendingConfirm(null);
  }, [scopeKey]);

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
    setAlert(null);
  }, []);

  const applyMenuItem = useCallback(
    (item: SlashMenuItem) => {
      insertText(item.insert);
      setDismissed(true);
      setAlert(null);
    },
    [insertText],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent): boolean => {
      if (flatItems.length === 0) return false;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((i) => (i + 1) % flatItems.length);
        return true;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((i) => (i - 1 + flatItems.length) % flatItems.length);
        return true;
      }
      if (((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const picked = flatItems[safeIndex];
        if (picked) applyMenuItem(picked);
        return true;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissed(true);
        return true;
      }
      return false;
    },
    [flatItems, safeIndex, applyMenuItem],
  );

  const runCommandWithFallback = useCallback(
    async (rawText: string, mode?: PrivateCommandMode) => {
      const parsed = parsePrivateSlashCommand(rawText);
      try {
        await onExecuteCommand(rawText, mode);
        setAlert(null);
      } catch (err) {
        const details = readErrorDetails(err);
        const code = typeof details?.code === "string" ? details.code : undefined;
        if (code === "COMMAND_CONFIRM_REQUIRED" && parsed) {
          setPendingConfirm({ command: `/${parsed.name}`, rawText });
          return;
        }
        if (code === "COMMAND_DESKTOP_ONLY" && parsed) {
          setAlert({ kind: "desktop-only", command: `/${parsed.name}`, suggestHandoff: parsed.name === "compact" });
          return;
        }
        if (code === "COMMAND_UNKNOWN" && parsed) {
          setAlert({ kind: "unknown", command: `/${parsed.name}`, rawText });
          return;
        }
        if (code === "COMMAND_BLOCKED" && parsed) {
          const policy = classifyNativeCommand(parsed.name, scope, snapshot);
          const alternative = policy.kind === "blocked" ? policy.alternative : "对应 Hikoo 控制面板";
          const action = parseCommandAction(details?.action) ?? (policy.kind === "blocked" ? policy.action : undefined);
          setAlert({ kind: "blocked", command: `/${parsed.name}`, alternative, action });
          return;
        }
        const msg = formatVortexError(err);
        setAlert({ kind: "guard", text: msg });
        onStatus?.(msg, true);
      }
    },
    [onExecuteCommand, onStatus, scope, snapshot],
  );

  const interceptSubmit = useCallback(async (): Promise<boolean> => {
    const parsed = parsePrivateSlashCommand(draft);
    if (!parsed) return false;
    setDismissed(true);

    const policy = classifyNativeCommand(parsed.name, scope, snapshot);
    if (policy.kind === "local" && policy.command === "status") {
      setAlert(null);
      onExecuteLocalStatus?.(parsed.args ?? "");
      return true;
    }
    if (policy.kind === "blocked") {
      setAlert({
        kind: "blocked",
        command: `/${parsed.name}`,
        alternative: policy.alternative,
        action: policy.action,
      });
      return true;
    }
    if (policy.kind === "desktop-only") {
      setAlert({ kind: "desktop-only", command: `/${parsed.name}`, suggestHandoff: parsed.name === "compact" });
      return true;
    }
    if (policy.kind === "unknown" && snapshot) {
      setAlert({ kind: "unknown", command: `/${parsed.name}`, rawText: draft });
      return true;
    }

    if (busy) {
      setAlert({
        kind: "guard",
        text: t("written.slash.guardBusy", "当前会话正在执行或接管中，请等待空闲后再运行斜杠命令。"),
      });
      return true;
    }
    if (hasQuotesOrAttachments) {
      setAlert({
        kind: "guard",
        text: t("written.slash.guardAttachments", "执行斜杠命令时不能同时附带图片或引用，请先清空附件或引用后再试。"),
      });
      return true;
    }

    if (policy.kind === "confirm") {
      setAlert(null);
      setPendingConfirm({
        command: `/${parsed.name}`,
        description: policy.command.description,
        rawText: draft,
      });
      return true;
    }

    await runCommandWithFallback(draft);
    return true;
  }, [
    busy,
    draft,
    hasQuotesOrAttachments,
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

  const sendUnknownAsPlain = useCallback(async () => {
    if (!alert || alert.kind !== "unknown") return;
    const rawText = alert.rawText;
    setAlert(null);
    await runCommandWithFallback(rawText, "text");
  }, [alert, runCommandWithFallback]);

  const triggerOpenDesktop = useCallback(async () => {
    if (!onOpenDesktop || desktopBusy) return;
    setDesktopBusy(true);
    try {
      await onOpenDesktop();
      setAlert(null);
    } catch (err) {
      onStatus?.(formatVortexError(err), true);
    } finally {
      setDesktopBusy(false);
    }
  }, [desktopBusy, onOpenDesktop, onStatus]);

  const switchToHandoff = useCallback(() => {
    setAlert(null);
    insertText("/handoff ");
  }, [insertText]);

  const canActOnAction = useCallback(
    (action?: PrivateCommandAction): boolean => {
      if (!action) return false;
      if (action === "handoff") return true;
      return Boolean(alternativeActions?.[action]);
    },
    [alternativeActions],
  );

  const triggerAction = useCallback(
    (action?: PrivateCommandAction) => {
      setAlert(null);
      if (!action) return;
      if (action === "handoff") {
        insertText("/handoff ");
        return;
      }
      alternativeActions?.[action]?.();
    },
    [alternativeActions, insertText],
  );

  return {
    sections,
    hasMenu: flatItems.length > 0,
    activeIndex: safeIndex,
    setActiveIndex,
    isSlashDraft,
    alert,
    clearAlert: () => setAlert(null),
    pendingConfirm,
    confirmBusy,
    desktopBusy,
    canOpenDesktop: Boolean(snapshot?.openDesktop && onOpenDesktop),
    canActOnAction,
    notifyDraftChanged,
    applyMenuItem,
    handleKeyDown,
    interceptSubmit,
    confirmPending,
    cancelPending: () => setPendingConfirm(null),
    sendUnknownAsPlain,
    triggerOpenDesktop,
    switchToHandoff,
    triggerAction,
  };
}

export type PrivateSlashController = ReturnType<typeof usePrivateSlash>;

export function PrivateSlashFeedback({ controller }: { controller: PrivateSlashController }) {
  useUiLocale();
  const { alert, pendingConfirm } = controller;
  const localizedAlt = alert?.kind === "blocked" ? localizeAlternative(alert.alternative) : "";

  return (
    <>
      {alert && (
        <div
          className={`written-slash-error${alert.kind === "desktop-only" || alert.kind === "unknown" ? " is-info" : ""}`}
          role="alert"
        >
          <span className="sp-selectable">
            {alert.kind === "blocked" && (
              <>
                {t("written.slash.blockedPrefix", "命令 ")}
                <code>{alert.command}</code>
                {t("written.slash.blockedSuffix", " 涉及会话或环境控制，为避免破坏 Hikoo 托管状态已拦截；请改用 Hikoo 的「{alternative}」。", {
                  alternative: localizedAlt,
                })}
              </>
            )}
            {alert.kind === "desktop-only" && (
              <>
                <code>{alert.command}</code>
                {t("written.slash.desktopOnlySuffix", " 属于 Antigravity 原生窗口独占命令，无法从私聊透传执行。")}
                {alert.suggestHandoff
                  ? t("written.slash.desktopOnlyHandoffHint", " 如需整理压缩上下文，可改用全引擎通用的 /handoff。")
                  : ""}
              </>
            )}
            {alert.kind === "unknown" && (
              <>
                {t("written.slash.unknownPrefix", "当前引擎未声明斜杠命令 ")}
                <code>{alert.command}</code>
                {t("written.slash.unknownSuffix", "（可能是未识别指令或以 / 开头的普通话术）。")}
              </>
            )}
            {alert.kind === "guard" && alert.text}
          </span>
          <div className="written-slash-alert-actions">
            {alert.kind === "blocked" && controller.canActOnAction(alert.action) && (
              <Button size="small" variant="primary" onClick={() => controller.triggerAction(alert.action)}>
                {alert.action === "handoff"
                  ? t("written.slash.useHandoff", "改用 /handoff 换代")
                  : t("written.slash.openAlternative", "前往{alternative}", { alternative: localizedAlt })}
              </Button>
            )}
            {alert.kind === "desktop-only" && controller.canOpenDesktop && (
              <Button
                size="small"
                variant="primary"
                busy={controller.desktopBusy}
                onClick={() => void controller.triggerOpenDesktop()}
              >
                {t("written.slash.openAntigravity", "在 Antigravity 原生窗口打开")}
              </Button>
            )}
            {alert.kind === "desktop-only" && alert.suggestHandoff && (
              <Button size="small" variant="quiet" onClick={controller.switchToHandoff}>
                {t("written.slash.useHandoff", "改用 /handoff 换代")}
              </Button>
            )}
            {alert.kind === "unknown" && (
              <Button size="small" variant="primary" onClick={() => void controller.sendUnknownAsPlain()}>
                {t("written.slash.sendAsPlain", "仍作为普通消息发送")}
              </Button>
            )}
            <Button size="small" variant="quiet" onClick={controller.clearAlert}>
              {t("written.slash.dismiss", "知道了")}
            </Button>
          </div>
        </div>
      )}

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
    </>
  );
}
