import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import {
  Button,
  EmptyState,
  dialogStack,
  useUiLocale,
  useViewportTier,
  type FileLinkTarget,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { LocalFileReader } from "./LocalFileReader.js";
import { PreviewPanel, type PreviewNavigationRequest } from "./PreviewPanel.js";
import { WorkspaceFilesPanel } from "./WorkspaceFilesPanel.js";
import { Icon, type WorkspaceFilesSignal } from "./types.js";

const RIGHT_PREVIEW_WIDTH_KEY = "written.right-preview.width";
const RIGHT_PREVIEW_MIN_W = 320;
const CHAT_MAIN_MIN_W = 320;
const RESIZE_KEY_STEP = 24;

export type RightPreviewTarget =
  | { readonly kind: "files"; readonly seq: number }
  | { readonly kind: "preview"; readonly seq: number }
  | { readonly kind: "file"; readonly file: FileLinkTarget; readonly seq: number }
  | { readonly kind: "web"; readonly url: string; readonly seq: number };

type ConcretePreviewTarget = Extract<RightPreviewTarget, { readonly kind: "file" | "web" }>;

export interface RightPreviewPaneProps {
  target: RightPreviewTarget | null;
  previewWorkspaceId: string;
  /** Optional real workspace ID; when provided (e.g. RelayWorkspaceView), enables the unified Files | Preview drawer tabs. */
  filesWorkspaceId?: string;
  filesSignal?: WorkspaceFilesSignal;
  active: boolean;
  containerRef?: RefObject<HTMLDivElement | null>;
  drawerGuardRef?: MutableRefObject<((proceed: () => void) => void) | null>;
  onOpenFile: (file: FileLinkTarget) => void;
  onOpenWeb: (url: string) => void;
  onOpenFiles?: () => void;
  onOpenPreview?: () => void;
  onOpenCleanup?: () => void;
  onClose: () => void;
  onStatus: (text: string, error?: boolean) => void;
}

function readStoredWidth(): number | null {
  try {
    const raw = window.localStorage.getItem(RIGHT_PREVIEW_WIDTH_KEY);
    if (!raw) return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= RIGHT_PREVIEW_MIN_W && parsed <= 2400
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function writeStoredWidth(value: number | null): void {
  try {
    if (value === null) window.localStorage.removeItem(RIGHT_PREVIEW_WIDTH_KEY);
    else window.localStorage.setItem(RIGHT_PREVIEW_WIDTH_KEY, String(Math.round(value)));
  } catch {
    // Ignore storage quota errors
  }
}

export function RightPreviewPane({
  target,
  previewWorkspaceId,
  filesWorkspaceId,
  filesSignal,
  active,
  containerRef,
  drawerGuardRef,
  onOpenFile,
  onOpenWeb,
  onOpenFiles,
  onOpenPreview,
  onOpenCleanup,
  onClose,
  onStatus,
}: RightPreviewPaneProps) {
  useUiLocale();
  const tier = useViewportTier();
  const isCompact = tier !== "desktop";
  const paneRef = useRef<HTMLElement | null>(null);
  const filesDirtyGuardRef = useRef<((proceed: () => void) => void) | null>(null);
  const [storedWidth, setStoredWidth] = useState<number | null>(readStoredWidth);
  const [resizing, setResizing] = useState(false);
  const [lastPreview, setLastPreview] = useState<ConcretePreviewTarget | null>(null);

  useEffect(() => {
    setLastPreview(null);
  }, [previewWorkspaceId, filesWorkspaceId]);

  useEffect(() => {
    if (target && (target.kind === "file" || target.kind === "web")) {
      setLastPreview(target);
    }
  }, [target]);

  const hasFilesTab = Boolean(filesWorkspaceId);

  const guardFilesThen = useCallback(
    (proceed: () => void) => {
      if (hasFilesTab && filesDirtyGuardRef.current) {
        filesDirtyGuardRef.current(proceed);
        return;
      }
      proceed();
    },
    [hasFilesTab],
  );

  useEffect(() => {
    if (!drawerGuardRef) return;
    drawerGuardRef.current = guardFilesThen;
    return () => {
      if (drawerGuardRef.current === guardFilesThen) drawerGuardRef.current = null;
    };
  }, [drawerGuardRef, guardFilesThen]);

  const requestClose = useCallback(() => {
    guardFilesThen(onClose);
  }, [guardFilesThen, onClose]);

  const widthBounds = useCallback(() => {
    const hostW =
      containerRef?.current?.clientWidth ??
      paneRef.current?.parentElement?.clientWidth ??
      0;
    const min = RIGHT_PREVIEW_MIN_W;
    const max =
      hostW > 0
        ? Math.max(min, Math.min(Math.floor(hostW * 0.72), hostW - CHAT_MAIN_MIN_W))
        : 720;
    return { min, max };
  }, [containerRef]);

  const commitWidth = useCallback((next: number | null) => {
    setStoredWidth(next);
    writeStoredWidth(next);
  }, []);

  const handleResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const pane = paneRef.current;
      const host = containerRef?.current ?? pane?.parentElement;
      if (isCompact || !pane || !host || event.button !== 0) return;
      event.preventDefault();
      const handle = event.currentTarget;
      handle.setPointerCapture(event.pointerId);
      const rect = host.getBoundingClientRect();
      const { min, max } = widthBounds();
      let latest = Math.round(pane.getBoundingClientRect().width || 440);
      const apply = (clientX: number) => {
        latest = Math.min(max, Math.max(min, Math.round(rect.right - clientX)));
        pane.style.width = `${latest}px`;
        pane.style.flexBasis = `${latest}px`;
      };
      const onMove = (e: globalThis.PointerEvent) => apply(e.clientX);
      const onUp = (e: globalThis.PointerEvent) => {
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onUp);
        handle.removeEventListener("pointercancel", onUp);
        if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
        pane.style.removeProperty("width");
        pane.style.removeProperty("flex-basis");
        setResizing(false);
        commitWidth(latest);
      };
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onUp);
      setResizing(true);
      apply(event.clientX);
    },
    [containerRef, isCompact, widthBounds, commitWidth],
  );

  const handleResizeReset = useCallback(() => {
    if (isCompact) return;
    const pane = paneRef.current;
    if (pane) {
      pane.style.removeProperty("width");
      pane.style.removeProperty("flex-basis");
    }
    commitWidth(null);
  }, [isCompact, commitWidth]);

  const handleResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (isCompact) return;
      const { min, max } = widthBounds();
      const current = Math.round(
        paneRef.current?.getBoundingClientRect().width ?? (storedWidth ?? 440),
      );
      let next: number | null | undefined;
      if (event.key === "ArrowLeft") next = Math.min(max, Math.max(min, current + RESIZE_KEY_STEP));
      else if (event.key === "ArrowRight") next = Math.min(max, Math.max(min, current - RESIZE_KEY_STEP));
      else if (event.key === "Home") next = min;
      else if (event.key === "End") next = max;
      else if (event.key === "Enter") next = null;
      if (next === undefined) return;
      event.preventDefault();
      if (next === null) {
        handleResizeReset();
        return;
      }
      commitWidth(next);
    },
    [isCompact, widthBounds, storedWidth, commitWidth, handleResizeReset],
  );

  useEffect(() => {
    if (!target || !active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (dialogStack.size() > 0 || dialogStack.overlayCount() > 0) return;
      const el = event.target as HTMLElement | null;
      if (
        el &&
        (el.tagName === "INPUT" ||
          (el.tagName === "TEXTAREA" && !el.classList.contains("written-files-editor")) ||
          el.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      requestClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [target, active, requestClose]);

  const activeTab: "files" | "preview" =
    hasFilesTab && target?.kind === "files" ? "files" : "preview";
  const effectivePreview: ConcretePreviewTarget | null =
    target && (target.kind === "file" || target.kind === "web") ? target : lastPreview;

  const webNavigationRequest = useMemo<PreviewNavigationRequest | null>(
    () => (effectivePreview?.kind === "web" ? { url: effectivePreview.url, seq: effectivePreview.seq } : null),
    [effectivePreview],
  );

  if (!target) return null;

  const bounds = widthBounds();
  const clampedWidth = Math.min(bounds.max, Math.max(bounds.min, storedWidth ?? 440));
  const desktopPaneStyle: CSSProperties | undefined =
    !isCompact && storedWidth !== null
      ? ({ "--written-right-preview-w": `${storedWidth}px` } as CSSProperties)
      : undefined;

  const previewKindAttr = activeTab === "files" ? "files" : (effectivePreview?.kind ?? "file");

  return (
    <>
      {!isCompact && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整右侧预览栏宽度"
          aria-valuemin={bounds.min}
          aria-valuemax={bounds.max}
          aria-valuenow={clampedWidth}
          tabIndex={0}
          className={`written-sidebar-resizer written-right-preview-resizer${resizing ? " is-resizing" : ""}`}
          title="拖动调整预览栏宽度，双击恢复默认"
          onPointerDown={handleResizeStart}
          onDoubleClick={handleResizeReset}
          onKeyDown={handleResizeKeyDown}
        />
      )}

      {isCompact && (
        <div
          className="written-right-preview-backdrop"
          aria-hidden="true"
          onClick={requestClose}
        />
      )}

      <aside
        ref={paneRef}
        className={`written-right-preview-pane${isCompact ? " is-compact" : ""}${resizing ? " is-resizing" : ""}`}
        data-right-preview-pane=""
        data-preview-kind={previewKindAttr}
        style={desktopPaneStyle}
        aria-label={
          activeTab === "files"
            ? t("written.drawer.tabFiles", "工作区文件")
            : effectivePreview?.kind === "web"
              ? "网页预览"
              : "本地文件预览"
        }
      >
        {hasFilesTab && (
          <div className="written-right-drawer-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "files"}
              className={`written-right-drawer-tab${activeTab === "files" ? " is-active" : ""}`}
              onClick={() => {
                if (activeTab === "files") return;
                onOpenFiles?.();
              }}
            >
              <Icon name="folder" />
              <span>{t("written.drawer.tabFiles", "工作区文件")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "preview"}
              className={`written-right-drawer-tab${activeTab === "preview" ? " is-active" : ""}`}
              onClick={() => {
                if (activeTab === "preview") return;
                guardFilesThen(() => onOpenPreview?.());
              }}
            >
              <Icon name="globe" />
              <span>{t("written.drawer.tabPreview", "预览")}</span>
            </button>
            <Button
              size="small"
              variant="quiet"
              className="written-right-drawer-close"
              data-right-preview-close=""
              title={t("written.drawer.close", "关闭抽屉")}
              aria-label={t("written.drawer.close", "关闭抽屉")}
              onClick={requestClose}
            >
              <Icon name="close" />
            </Button>
          </div>
        )}

        {hasFilesTab && filesWorkspaceId && (
          <div className="written-right-drawer-pane" hidden={activeTab !== "files"}>
            <WorkspaceFilesPanel
              workspaceId={filesWorkspaceId}
              active={active && activeTab === "files"}
              filesSignal={filesSignal}
              dirtyGuardRef={filesDirtyGuardRef}
              onOpenCleanup={onOpenCleanup}
              onStatus={onStatus}
            />
          </div>
        )}

        <div className="written-right-drawer-pane" hidden={activeTab !== "preview"}>
          {effectivePreview?.kind === "file" ? (
            <LocalFileReader
              file={effectivePreview.file}
              openSeq={effectivePreview.seq}
              onClose={onClose}
              onFileLink={onOpenFile}
              onExternalLink={onOpenWeb}
              onStatus={onStatus}
            />
          ) : effectivePreview?.kind === "web" ? (
            <div className="written-right-preview-web">
              {!hasFilesTab && (
                <div className="written-right-preview-web-head">
                  <span className="written-local-kind">
                    <Icon name="globe" />
                    <span>网页预览</span>
                  </span>
                  <Button
                    size="small"
                    variant="quiet"
                    data-right-preview-close=""
                    title="关闭网页预览"
                    aria-label="关闭网页预览"
                    onClick={onClose}
                  >
                    <Icon name="close" />
                  </Button>
                </div>
              )}
              <PreviewPanel
                workspaceId={previewWorkspaceId}
                active={active && activeTab === "preview" && effectivePreview.kind === "web"}
                navigationRequest={webNavigationRequest}
                onStatus={onStatus}
              />
            </div>
          ) : (
            <div className="written-right-drawer-empty">
              <EmptyState
                center
                title={t("written.drawer.previewEmptyTitle", "暂无打开的预览")}
                text={t(
                  "written.drawer.previewEmptyText",
                  "点击对话中的本地文件或网页链接即可在此预览。",
                )}
              />
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
