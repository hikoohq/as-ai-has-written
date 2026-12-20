import { useCallback } from "react";
import {
  Button,
  LightDialog,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { Icon, type Group } from "./types.js";
import { t } from "./i18n.js";
import { orgSourceLabel, type LiveMemberStatus, type OrgChartDocument } from "./org-chart-types.js";
import { OrgChartCanvas } from "./OrgChartCanvas.js";

export interface OrgChartModalProps {
  open: boolean;
  workspaceId: string;
  group: Group;
  chart: OrgChartDocument;
  stale?: boolean;
  warning?: string;
  statuses: ReadonlyMap<string, LiveMemberStatus>;
  memberAvatars?: ReadonlyMap<string, string>;
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
  onStartMember?: (memberId: string) => Promise<void>;
  onStopMember?: (memberId: string) => Promise<void>;
  onOpenMemberContext?: (memberId: string) => void;
  onOpenGroupConfig?: (workspaceId: string) => void;
}

export function OrgChartModal(props: OrgChartModalProps) {
  useUiLocale();
  const {
    open, workspaceId, group, chart, stale = false, warning, statuses, memberAvatars,
    onClose, onStartMember, onStopMember, onOpenMemberContext, onOpenGroupConfig,
  } = props;

  const handleOpenContext = useCallback((id: string) => {
    if (!onOpenMemberContext) return;
    onClose();
    onOpenMemberContext(id);
  }, [onClose, onOpenMemberContext]);

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      size="lg"
      closeOnBackdrop
      title={group.name}
      eyebrow={orgSourceLabel(chart.source)}
      className="woc-modal-dialog"
    >
      <div className="woc-modal" data-org-chart-modal="">
        {(chart.summary || stale || onOpenGroupConfig) && (
          <div className="woc-modal-head">
            <div className="woc-modal-title-group">
              {chart.summary && (
                <span className="woc-modal-summary" title={chart.summary}>{chart.summary}</span>
              )}
              {stale && <span className="woc-stale-pill">{t("written.org.stale", "成员已变动")}</span>}
            </div>
            {onOpenGroupConfig && (
              <div className="woc-modal-controls">
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => { onClose(); onOpenGroupConfig(workspaceId); }}
                >
                  <Icon name="settings" /><span>{t("written.org.editChart", "编辑架构")}</span>
                </Button>
              </div>
            )}
          </div>
        )}

        <OrgChartCanvas
          mode="modal"
          group={group}
          chart={chart}
          statuses={statuses}
          memberAvatars={memberAvatars}
          warning={warning}
          onStartMember={onStartMember}
          onStopMember={onStopMember}
          onOpenMemberContext={onOpenMemberContext ? handleOpenContext : undefined}
        />
      </div>
    </LightDialog>
  );
}
