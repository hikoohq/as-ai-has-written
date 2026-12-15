import { useCallback, useId, useState } from "react";
import {
  Button,
  Field,
  LightDialog,
  Notice,
  formatVortexError,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  isHistorianFeatureEnabled,
  type HistorianFeatureMode,
} from "@hikoo-core/ai-law-contracts";
import { t } from "./i18n.js";
import type {
  GroupHistorianGetResponse,
  HistorianRunStart,
  MainSectionNavPayload,
} from "./types.js";

interface HistorianPromptRequest {
  workspaceId: string;
  groupName: string;
  reason: "paused" | "completed";
  config: GroupHistorianGetResponse;
}

export async function fetchHistorianClosePromptConfig(
  bridge: { invoke<T = unknown>(method: string, params?: unknown): Promise<T> } | null,
  workspaceId: string,
  historianMode?: HistorianFeatureMode,
): Promise<GroupHistorianGetResponse | null> {
  if (!isHistorianFeatureEnabled(historianMode) || !bridge) return null;
  try {
    const cfg = await bridge.invoke<GroupHistorianGetResponse>("groups.historian.get", { workspaceId });
    return cfg?.enabled && cfg?.promptOnClose ? cfg : null;
  } catch {
    // Ignore silently when historian is not available.
    return null;
  }
}

export function useHistorianClosePrompt(
  onStatus: (text: string, error?: boolean) => void,
  onNavigateSection?: (payload: MainSectionNavPayload) => void,
  historianMode?: HistorianFeatureMode,
) {
  const historianEnabled = isHistorianFeatureEnabled(historianMode);
  const bridge = useUiBridge();
  const toast = usePaperToast();
  useUiLocale();
  const noteId = useId();
  const [request, setRequest] = useState<HistorianPromptRequest | null>(null);
  const [note, setNote] = useState("");
  const [running, setRunning] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const navigateHistorian = useCallback(
    (payload: MainSectionNavPayload) => {
      if (onNavigateSection) {
        onNavigateSection(payload);
        return;
      }
      if (!bridge) return;
      void bridge.invoke("shell.navigate", { ...payload }).catch(() => undefined);
    },
    [bridge, onNavigateSection],
  );

  const maybePromptHistorian = useCallback(
    async (workspaceId: string, groupName: string, reason: "paused" | "completed") => {
      const cfg = await fetchHistorianClosePromptConfig(bridge, workspaceId, historianMode);
      if (cfg) {
        setNote("");
        setErrorText(null);
        setRequest({ workspaceId, groupName, reason, config: cfg });
      }
    },
    [bridge, historianMode],
  );

  const hasEffectiveIdentity = Boolean(
    request &&
      (request.config.effectiveConfig.identityId || request.config.effectiveConfig.harnessId) &&
      !request.config.missingIdentity,
  );
  const missingIdentity = Boolean(request && !hasEffectiveIdentity);

  const handleConfirm = useCallback(async () => {
    if (!bridge || !request || running || missingIdentity) return;
    setRunning(true);
    setErrorText(null);
    try {
      const started = await bridge.invoke<HistorianRunStart>("groups.historian.run", {
        workspaceId: request.workspaceId,
        reason: request.reason,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      const msg = t(
        "written.historian.promptQueued",
        "已为「{name}」入队忆庭归档任务，可在「知识库 → 提炼任务」审阅草稿。",
        { name: request.groupName },
      );
      onStatus(msg);
      toast.push({
        tone: "ok",
        title: t("written.historian.queuedJobToast", "已加入忆庭提炼队列"),
        text: request.groupName,
        sound: "stamp",
        durationMs: 5200,
        action: {
          label: t("written.historian.viewJob", "查看提炼任务 →"),
          onClick: () =>
            navigateHistorian({
              pageId: "written-historian",
              section: "historian",
              tab: "jobs",
              itemId: started.jobId,
            }),
        },
      });
      setRequest(null);
    } catch (err) {
      const msg = formatVortexError(err);
      setErrorText(msg);
      onStatus(msg, true);
    } finally {
      setRunning(false);
    }
  }, [bridge, navigateHistorian, note, onStatus, request, running, toast]);

  const policySummary = request
    ? `${
        request.config.mode === "override"
          ? t("written.historian.promptPolicyOverride", "生效策略：工作区覆写")
          : t("written.historian.promptPolicyGlobal", "生效策略：全局默认")
      }${request.config.identityName ? `（${request.config.identityName}）` : ""}`
    : "";

  const dialog = (
    <LightDialog
      open={Boolean(request)}
      size="md"
      busy={running}
      onClose={() => {
        if (!running) setRequest(null);
      }}
      title={t("written.historian.promptTitle", "触发忆庭归档提炼？")}
      eyebrow={t("written.historian.promptEyebrow", "轻量触发 · 后台生成草稿供审阅")}
    >
      {request && (
        <div className="written-historian-prompt-body">
          <p className="spc-card-sub">
            {request.reason === "completed"
              ? t("written.historian.promptCompleted", "项目组「{name}」已标记为已完成。", { name: request.groupName })
              : t("written.historian.promptPaused", "项目组「{name}」已切换为已暂停。", { name: request.groupName })}
          </p>

          <div className="written-historian-prompt-policy">
            <span>{policySummary}</span>
            <Button
              size="small"
              variant="quiet"
              onClick={() => {
                const wsId = request.workspaceId;
                setRequest(null);
                navigateHistorian({
                  pageId: "written-historian",
                  section: "historian",
                  tab: "config",
                  workspaceId: wsId,
                });
              }}
            >
              {t("written.historian.promptAdjust", "调整忆庭策略 →")}
            </Button>
          </div>

          {missingIdentity && (
            <div className="written-historian-missing-banner" role="status">
              <span className="written-historian-missing-banner-text">
                {t("written.historian.promptMissingId", "当前生效策略尚未绑定忆庭身份，请先前往「忆庭配置」选择身份后再发起归档。")}
              </span>
              <Button
                size="small"
                variant="primary"
                onClick={() => {
                  const wsId = request.workspaceId;
                  setRequest(null);
                  navigateHistorian({
                    pageId: "written-historian",
                    section: "historian",
                    tab: "config",
                    workspaceId: wsId,
                  });
                }}
              >
                {t("written.historian.goConfigIdentity", "去忆庭配置选择身份 →")}
              </Button>
            </div>
          )}

          {errorText && <Notice tone="error" text={errorText} />}

          <Field label={t("written.historian.promptNote", "归档重点补充（可选）")} htmlFor={noteId}>
            <textarea
              id={noteId}
              className="sp-textarea"
              rows={3}
              maxLength={400}
              value={note}
              placeholder={t("written.historian.promptNotePh", "例如：重点记录本次排障结论与后续注意事项")}
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>

          <div className="written-historian-prompt-actions">
            <Button size="small" variant="quiet" disabled={running} onClick={() => setRequest(null)}>
              {t("written.historian.promptSkip", "暂不归档")}
            </Button>
            <Button
              size="small"
              variant="primary"
              busy={running}
              disabled={missingIdentity}
              onClick={() => void handleConfirm()}
            >
              {t("written.historian.promptConfirm", "立即入队提炼")}
            </Button>
          </div>
        </div>
      )}
    </LightDialog>
  );

  return { maybePromptHistorian, historianDialog: historianEnabled ? dialog : null };
}
