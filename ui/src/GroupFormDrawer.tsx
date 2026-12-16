import { useCallback, useEffect, useRef, useState } from "react";
import { ConfirmDialog, LightDialog } from "@hikoo-core/ai-weaver-ui/react";
import { GroupEditorForm, type GroupUpdateResult } from "./GroupEditorForm.js";
import type { GroupOrgChartUpdateInput } from "./OrgChartEditorSection.js";
import type { PortableGroupSeed } from "./GroupSourceBar.js";
import { t } from "./i18n.js";
import type {
  AdapterCapabilitiesMap,
  Group,
  GroupSummary,
  IdentityOption,
  MemberStatusItem,
  SecretarySummary,
  ToolCatalog,
  WorkspaceItem,
} from "./types.js";

export interface GroupFormDrawerProps {
  open: boolean;
  mode: "create" | "edit";
  editing: GroupSummary | null;
  editingGroup: Group | null;
  initialSeed?: PortableGroupSeed | null;
  initialSeedLabel?: string;
  statuses?: ReadonlyMap<string, MemberStatusItem>;
  groups: GroupSummary[];
  workspaces: WorkspaceItem[];
  identities: IdentityOption[];
  toolsCatalog?: ToolCatalog;
  adapterCapabilities?: AdapterCapabilitiesMap;
  defaultRules?: string;
  secretaries?: SecretarySummary[];
  onClose: () => void;
  onRefreshCatalog?: () => Promise<void> | void;
  onSubmitCreate: (payload: Record<string, unknown>) => Promise<string>;
  onSubmitUpdate: (
    workspaceId: string,
    group: Group,
    orgChart?: GroupOrgChartUpdateInput,
  ) => Promise<GroupUpdateResult | void>;
  onStatus?: (text: string, error?: boolean) => void;
}

export function GroupFormDrawer({
  open,
  mode,
  editing,
  editingGroup,
  initialSeed,
  initialSeedLabel,
  statuses,
  groups,
  workspaces,
  identities,
  toolsCatalog,
  adapterCapabilities,
  defaultRules,
  secretaries,
  onClose,
  onRefreshCatalog,
  onSubmitCreate,
  onSubmitUpdate,
  onStatus,
}: GroupFormDrawerProps) {
  const dirtyRef = useRef(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  useEffect(() => {
    if (!open) {
      dirtyRef.current = false;
      setConfirmDiscardOpen(false);
    }
  }, [open]);

  const handleDirtyChange = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);

  const requestClose = useCallback(() => {
    if (dirtyRef.current) {
      setConfirmDiscardOpen(true);
      return;
    }
    onClose();
  }, [onClose]);

  const handleSubmitCreate = useCallback(
    async (payload: Record<string, unknown>) => {
      const wsId = await onSubmitCreate(payload);
      dirtyRef.current = false;
      setConfirmDiscardOpen(false);
      return wsId;
    },
    [onSubmitCreate],
  );

  return (
    <>
      <LightDialog
        open={open}
        size="md"
        onClose={requestClose}
        eyebrow={
          mode === "edit" && editing
            ? `工作区 ${editing.workspaceId} · .hikoo/group.json`
            : initialSeedLabel
              ? `由模板「${initialSeedLabel}」新建 · .hikoo/group.json`
              : "新建项目组 · .hikoo/group.json"
        }
        title={mode === "edit" ? "项目组设置" : "新建项目组"}
      >
        <div className="written-drawer-form">
          <GroupEditorForm
            active={open}
            mode={mode}
            editing={editing}
            editingGroup={editingGroup}
            initialSeed={initialSeed}
            initialSeedLabel={initialSeedLabel}
            statuses={statuses}
            groups={groups}
            workspaces={workspaces}
            identities={identities}
            toolsCatalog={toolsCatalog}
            adapterCapabilities={adapterCapabilities}
            defaultRules={defaultRules}
            secretaries={secretaries}
            onDirtyChange={handleDirtyChange}
            onCancel={requestClose}
            onRefreshCatalog={onRefreshCatalog}
            onSubmitCreate={handleSubmitCreate}
            onSubmitUpdate={onSubmitUpdate}
            onStatus={onStatus}
          />
        </div>
      </LightDialog>

      <ConfirmDialog
        open={confirmDiscardOpen}
        title={t("written.groups.drawerDiscardTitle", "放弃未保存的新建内容？")}
        text={t(
          "written.groups.drawerDiscardText",
          "当前项目组表单存在未保存改动，关闭将放弃已填写的内容，确定离开吗？",
        )}
        confirmLabel={t("written.groups.drawerDiscardConfirm", "放弃并关闭")}
        cancelLabel={t("written.groups.drawerDiscardCancel", "继续编辑")}
        danger
        onConfirm={() => {
          dirtyRef.current = false;
          setConfirmDiscardOpen(false);
          onClose();
        }}
        onCancel={() => setConfirmDiscardOpen(false)}
      />
    </>
  );
}
