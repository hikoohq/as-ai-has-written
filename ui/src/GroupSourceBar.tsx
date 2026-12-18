import { useCallback, useEffect, useState } from "react";
import {
  Button,
  ConfirmDialog,
  Field,
  Notice,
  Select,
  formatVortexError,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  isExplicitPermissionMode,
  type Group,
  type GroupDetailResponse,
  type GroupSummary,
  type GroupTemplateItem,
  type TemplateListResponse,
} from "./types.js";

export type PortableGroupSeed = Pick<
  Group,
  | "name"
  | "avatar"
  | "leadMemberId"
  | "leadDispatchOnly"
  | "allowNonLeadSecretaryContact"
  | "rules"
  | "sharedTools"
  | "idleWatch"
  | "patrol"
  | "fallback"
  | "members"
>;

export function clonePortableIdleWatch(
  idleWatch: Group["idleWatch"] | undefined,
  enabledMemberIds?: ReadonlySet<string>,
): Group["idleWatch"] | undefined {
  if (!idleWatch) return undefined;
  return {
    ...idleWatch,
    ...(idleWatch.lanes
      ? {
          lanes: idleWatch.lanes.map((lane) => ({
            ...lane,
            memberIds: enabledMemberIds
              ? lane.memberIds.filter((id) => enabledMemberIds.has(id))
              : [...lane.memberIds],
          })),
        }
      : {}),
  };
}

export function extractPortableSeed(group: PortableGroupSeed, appendCopySuffix = false): PortableGroupSeed {
  const activeMembers = group.members.filter((m) => m.disabled !== true);
  const enabledMemberIds = new Set(activeMembers.map((m) => m.id));
  const idleWatch = clonePortableIdleWatch(group.idleWatch, enabledMemberIds);
  return {
    name: appendCopySuffix ? `${group.name}（副本）` : group.name,
    ...(group.avatar?.trim() ? { avatar: group.avatar.trim() } : {}),
    leadMemberId: group.leadMemberId,
    ...(group.leadDispatchOnly === true ? { leadDispatchOnly: true } : {}),
    ...(group.allowNonLeadSecretaryContact === true ? { allowNonLeadSecretaryContact: true } : {}),
    rules: group.rules ?? "",
    ...(group.sharedTools?.length ? { sharedTools: group.sharedTools.map((t) => ({ ...t })) } : {}),
    ...(idleWatch ? { idleWatch } : {}),
    ...(group.patrol ? { patrol: { ...group.patrol } } : {}),
    ...(group.fallback ? { fallback: { ...group.fallback } } : {}),
    members: activeMembers.map((m) => {
      const baseBinding = m.fallbackOrigin
        ? m.fallbackOrigin.identity
          ? { identity: m.fallbackOrigin.identity }
          : { harness: m.fallbackOrigin.harness }
        : m.identity
          ? { identity: m.identity }
          : m.harness
            ? { harness: m.harness }
            : {};
      const keptHints =
        m.fallbackIdentityHints && m.fallbackIdentities?.length
          ? Object.fromEntries(
              Object.entries(m.fallbackIdentityHints).filter(([k]) => m.fallbackIdentities!.includes(k)),
            )
          : undefined;
      return {
        id: m.id,
        name: m.name,
        role: m.role,
        ...baseBinding,
        ...(m.identityHint ? { identityHint: { ...m.identityHint } } : {}),
        ...(m.recommendedHarness ? { recommendedHarness: m.recommendedHarness } : {}),
        ...(m.fallbackIdentities?.length ? { fallbackIdentities: [...m.fallbackIdentities] } : {}),
        ...(keptHints && Object.keys(keptHints).length > 0 ? { fallbackIdentityHints: keptHints } : {}),
        ...(m.overrideName === undefined ? {} : { overrideName: m.overrideName }),
        ...(m.overrideAvatar === undefined ? {} : { overrideAvatar: m.overrideAvatar }),
        ...(isExplicitPermissionMode(m.permissionMode) ? { permissionMode: m.permissionMode } : {}),
        ...(m.instructions?.trim() ? { instructions: m.instructions } : {}),
        ...(m.tools?.length ? { tools: m.tools.map((t) => ({ ...t })) } : {}),
      };
    }),
  };
}

export interface GroupSourceBarProps {
  open: boolean;
  groups: GroupSummary[];
  onResetBlank: () => void;
  onApplySeed: (seed: PortableGroupSeed) => void;
  onStatus?: (text: string, error?: boolean) => void;
}

export function GroupSourceBar({
  open,
  groups,
  onResetBlank,
  onApplySeed,
  onStatus,
}: GroupSourceBarProps) {
  const bridge = useUiBridge();
  useUiLocale();
  const [sourceMode, setSourceMode] = useState<"blank" | "template" | "copy">("blank");
  const [templates, setTemplates] = useState<GroupTemplateItem[]>([]);
  const [templateIssues, setTemplateIssues] = useState<{ id?: string; file: string; message: string }[]>([]);
  const [loadingTemplates, setLoadingTemplates] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const [selectedCopyWs, setSelectedCopyWs] = useState("");
  const [loadingCopy, setLoadingCopy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<GroupTemplateItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const toast = usePaperToast();

  const loadTemplates = useCallback(async () => {
    if (!bridge) return;
    setLoadingTemplates(true);
    try {
      const res = await bridge.invoke<TemplateListResponse>("templates.list", {});
      setTemplates(res.templates ?? []);
      setTemplateIssues(res.issues ?? []);
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setLoadingTemplates(false);
    }
  }, [bridge, toast]);

  useEffect(() => {
    if (!open) {
      setSourceMode("blank");
      setSelectedTemplateId("");
      setSelectedCopyWs("");
      setDeleteTarget(null);
      return;
    }
    void loadTemplates();
  }, [open, loadTemplates]);

  const handleSelectMode = (next: "blank" | "template" | "copy") => {
    setSourceMode(next);
    setSelectedTemplateId("");
    setSelectedCopyWs("");
    if (next === "blank") {
      onResetBlank();
    }
  };

  const handleApplyTemplate = (id: string) => {
    setSelectedTemplateId(id);
    const tpl = templates.find((t) => t.id === id);
    if (!tpl) return;
    onApplySeed(extractPortableSeed(tpl, false));
  };

  const handleCopyGroup = async (workspaceId: string) => {
    setSelectedCopyWs(workspaceId);
    if (!workspaceId || !bridge) return;
    setLoadingCopy(true);
    try {
      const detail = await bridge.invoke<GroupDetailResponse>("groups.get", { workspaceId });
      onApplySeed(extractPortableSeed(detail.group, true));
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setLoadingCopy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || !bridge) return;
    setDeleting(true);
    try {
      await bridge.invoke("templates.delete", { id: deleteTarget.id });
      const deletedId = deleteTarget.id;
      setTemplates((prev) => prev.filter((t) => t.id !== deletedId));
      if (selectedTemplateId === deletedId) setSelectedTemplateId("");
      const msg = t("written.groups.source.templateDeleted", "已删除模板「{name}」。", { name: deleteTarget.name });
      toast.push({ tone: "ok", text: msg, sound: "thud" });
      onStatus?.(msg);
      setDeleteTarget(null);
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
      setDeleteTarget(null);
    } finally {
      setDeleting(false);
    }
  };

  const selectedTemplate = templates.find((t) => t.id === selectedTemplateId) ?? null;

  return (
    <div className="written-source-bar">
      <div className="written-source-tabs" role="tablist" aria-label={t("written.groups.source.aria", "项目组创建来源")}>
        <Button
          size="small"
          variant={sourceMode === "blank" ? "primary" : "quiet"}
          onClick={() => handleSelectMode("blank")}
        >
          {t("written.groups.source.blank", "空白新建")}
        </Button>
        <Button
          size="small"
          variant={sourceMode === "template" ? "primary" : "quiet"}
          onClick={() => handleSelectMode("template")}
        >
          {t("written.groups.source.template", "选用模板")}
          {templates.length > 0 ? ` (${templates.length})` : ""}
        </Button>
        <Button
          size="small"
          variant={sourceMode === "copy" ? "primary" : "quiet"}
          disabled={groups.length === 0}
          onClick={() => handleSelectMode("copy")}
        >
          {t("written.groups.source.copy", "从已有组复制")}
        </Button>
      </div>

      {sourceMode === "template" && (
        <div className="written-source-body">
          <div className="written-source-row">
            <Field label={t("written.groups.source.pickTemplateLabel", "选择项目组模板")}>
              <Select
                options={[
                  {
                    value: "",
                    label: loadingTemplates
                      ? t("written.groups.source.loadingTemplates", "正在读取模板…")
                      : templates.length
                        ? t("written.groups.source.pickTemplatePh", "请选择一个模板…")
                        : t("written.groups.source.noTemplates", "暂无已保存模板"),
                  },
                  ...templates.map((tpl) => ({
                    value: tpl.id,
                    label: `${t("written.groups.source.templateMembers", "{name}（{count} 人）", { name: tpl.name, count: tpl.members.length })}${tpl.description ? ` · ${tpl.description}` : ""}`,
                  })),
                ]}
                value={selectedTemplateId}
                onChange={handleApplyTemplate}
              />
            </Field>
            {selectedTemplate && (
              <Button size="small" variant="danger" onClick={() => setDeleteTarget(selectedTemplate)}>
                {t("written.groups.source.deleteTemplateBtn", "删除模板")}
              </Button>
            )}
          </div>
          {templateIssues.length > 0 && (
            <Notice
              tone="warn"
              text={t(
                "written.groups.source.templateIssues",
                "发现 {count} 个损坏或格式异常的模板文件（{files}），已自动跳过，不影响正常建组。",
                { count: templateIssues.length, files: templateIssues.map((i) => i.file).join("、") },
              )}
            />
          )}
        </div>
      )}

      {sourceMode === "copy" && (
        <div className="written-source-body">
          <Field
            label={t("written.groups.source.copyLabel", "复制自已有项目组")}
            hint={t("written.groups.source.copyHint", "复制成员岗位、工具、规矩和巡检设置。新建后独立运行。")}
          >
            <Select
              options={[
                {
                  value: "",
                  label: loadingCopy
                    ? t("written.groups.source.loadingCopy", "正在读取项目组…")
                    : t("written.groups.source.copyPh", "请选择已有项目组…"),
                },
                ...groups.map((g) => ({
                  value: g.workspaceId,
                  label: `${g.name} (${g.workspaceId})`,
                })),
              ]}
              value={selectedCopyWs}
              onChange={(val) => void handleCopyGroup(val)}
            />
          </Field>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget ? t("written.groups.source.deleteTitle", "删除模板「{name}」", { name: deleteTarget.name }) : ""}
        text={t(
          "written.groups.source.deleteText",
          "将删除 ~/.hikoo/templates/groups/ 下的该模板文件，不影响已创建的任何项目组。",
        )}
        confirmLabel={t("written.groups.source.deleteConfirm", "确认删除")}
        danger
        busy={deleting}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
