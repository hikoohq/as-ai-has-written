import { useCallback, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  Button,
  DialogNestingContext,
  useDialogStackEntry,
  useSurfaceScopeActive,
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
  const scopeActive = useSurfaceScopeActive();
  const layerRef = useRef<HTMLDivElement | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const pickInitialFocus = useCallback(() => closeBtnRef.current ?? modalRef.current, []);
  const stack = useDialogStackEntry({
    open,
    mounted: open,
    active: scopeActive,
    layerRef,
    dialogRef: modalRef,
    onRequestClose: onClose,
    focusTarget: pickInitialFocus,
  });

  useEffect(() => {
    const el = layerRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el && "inert" in el) {
      el.inert = !scopeActive || !stack.isTop;
    }
  }, [open, scopeActive, stack.isTop]);

  const handleOpenContext = useCallback((id: string) => {
    if (!onOpenMemberContext) return;
    onClose();
    onOpenMemberContext(id);
  }, [onClose, onOpenMemberContext]);

  if (!open) return null;

  return createPortal(
    <DialogNestingContext.Provider value={stack.token}>
      <div
        ref={layerRef}
        className="woc-modal-backdrop"
        data-org-chart-modal=""
        data-dialog-stack-layer="true"
        data-scope-active={scopeActive ? "true" : "false"}
        data-stack-depth={stack.depth}
        data-stack-top={scopeActive && stack.isTop ? "true" : "false"}
        hidden={!scopeActive || undefined}
        aria-hidden={!scopeActive || !stack.isTop || undefined}
        style={{ zIndex: stack.zIndex }}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget && scopeActive && stack.isTop) onClose();
        }}
      >
        <div
          ref={modalRef}
          tabIndex={-1}
          className="woc-modal"
          role="dialog"
          aria-modal={scopeActive && stack.isTop ? "true" : undefined}
          aria-label={t("written.org.modalAria", "{name} 组织架构图", { name: group.name })}
        >
          <header className="woc-modal-head">
            <div className="woc-modal-title-group">
              <h2 className="woc-modal-title" title={group.name}>{group.name}</h2>
              <span className="woc-source-pill">{orgSourceLabel(chart.source)}</span>
              {chart.summary && (
                <span className="woc-modal-summary" title={chart.summary}>{chart.summary}</span>
              )}
              {stale && <span className="woc-stale-pill">{t("written.org.stale", "成员已变动")}</span>}
            </div>
            <div className="woc-modal-controls">
              {onOpenGroupConfig && (
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => { onClose(); onOpenGroupConfig(workspaceId); }}
                >
                  <Icon name="settings" /><span>{t("written.org.editChart", "编辑架构")}</span>
                </Button>
              )}
              <button
                ref={closeBtnRef}
                type="button"
                className="woc-icon-btn woc-modal-close"
                aria-label={t("written.org.closeModal", "关闭组织架构图")}
                onClick={onClose}
              >
                <Icon name="close" />
              </button>
            </div>
          </header>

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
      </div>
    </DialogNestingContext.Provider>,
    document.body,
  );
}
