import { LightDialog } from "@hikoo-core/ai-weaver-ui/react";
import { GroupEditorForm, type GroupUpdateResult } from "./GroupEditorForm.js";
import type { GroupOrgChartUpdateInput } from "./OrgChartEditorSection.js";
import type { PortableGroupSeed } from "./GroupSourceBar.js";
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
  return (
    <LightDialog
      open={open}
      size="md"
      onClose={onClose}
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
          onCancel={onClose}
          onRefreshCatalog={onRefreshCatalog}
          onSubmitCreate={onSubmitCreate}
          onSubmitUpdate={onSubmitUpdate}
          onStatus={onStatus}
        />
      </div>
    </LightDialog>
  );
}
