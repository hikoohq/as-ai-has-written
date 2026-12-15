import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { PreviewChangedEvent, PreviewState } from "@hikoo-core/ai-law-contracts";
import {
  Button,
  EmptyState,
  Notice,
  dialogStack,
  formatVortexError,
  useUiBridge,
  useUiEvent,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import {
  buildPreviewCaptureFilename,
  dataUrlToPngFile,
  normalizePreviewUrl,
  readStoredPreviewUrl,
  readStoredPreviewViewport,
  writeStoredPreviewUrl,
  writeStoredPreviewViewport,
  type DetectedPreviewLink,
  type PreviewViewportMode,
} from "./preview-helpers.js";
import { Icon } from "./types.js";

export interface PreviewNavigationRequest {
  readonly url: string;
  readonly seq: number;
}

export interface PreviewPanelProps {
  workspaceId: string;
  active: boolean;
  detectedLinks?: readonly DetectedPreviewLink[];
  onCaptureToChat?: (file: File) => number;
  onStatus: (text: string, error?: boolean) => void;
  /** Controlled navigation trigger; incrementing `seq` reloads even when URL is unchanged. */
  navigationRequest?: PreviewNavigationRequest | null;
}

const EMPTY_DETECTED_LINKS: readonly DetectedPreviewLink[] = [];

interface PreviewMountResponse {
  previewId: string;
  state: PreviewState;
}

interface PreviewCaptureResponse {
  dataUrl: string;
  width: number;
  height: number;
}

function readOverlayObscured(): boolean {
  return dialogStack.size() > 0 || dialogStack.overlayCount() > 0;
}

export function PreviewPanel({
  workspaceId,
  active,
  detectedLinks = EMPTY_DETECTED_LINKS,
  onCaptureToChat,
  onStatus,
  navigationRequest = null,
}: PreviewPanelProps) {
  useUiLocale();
  const bridge = useUiBridge();

  const [addressInput, setAddressInput] = useState(() => readStoredPreviewUrl(workspaceId));
  const [viewport, setViewport] = useState<PreviewViewportMode>(() => readStoredPreviewViewport(workspaceId));
  const [previewState, setPreviewState] = useState<PreviewState | null>(null);
  const [mountedPreviewId, setMountedPreviewId] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [overlayObscured, setOverlayObscured] = useState<boolean>(readOverlayObscured);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;

  const previewIdRef = useRef<string | null>(null);
  const mountedWorkspaceRef = useRef<string | null>(null);
  const mountEpochRef = useRef(0);
  const lastBoundsKeyRef = useRef("");
  const lastNavSeqRef = useRef(0);

  const syncBounds = useCallback((force = false) => {
    const activeBridge = bridgeRef.current;
    const previewId = previewIdRef.current;
    const slot = slotRef.current;
    if (!activeBridge || !previewId || !slot || !activeRef.current) return;
    const rect = slot.getBoundingClientRect();
    // Pass CSS px directly; ai-sky-shell multiplies by renderer zoomFactor and adds parent origin.
    const bounds = {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.max(0, Math.round(rect.width)),
      height: Math.max(0, Math.round(rect.height)),
    };
    const key = `${previewId}:${bounds.x}:${bounds.y}:${bounds.width}:${bounds.height}`;
    if (!force && key === lastBoundsKeyRef.current) return;
    lastBoundsKeyRef.current = key;
    void activeBridge.invoke("preview.setBounds", { previewId, bounds }).catch(() => undefined);
  }, []);

  const hideCurrent = useCallback(() => {
    const activeBridge = bridgeRef.current;
    const previewId = previewIdRef.current;
    if (!activeBridge || !previewId) return;
    void activeBridge.invoke("preview.hide", { previewId }).catch(() => undefined);
  }, []);

  const mountOrNavigate = useCallback(
    async (rawUrl: string) => {
      const activeBridge = bridgeRef.current;
      if (!activeBridge) return;
      const parsed = normalizePreviewUrl(rawUrl);
      if (!parsed.ok) {
        const message =
          parsed.reason === "unsupported_scheme"
            ? t("written.preview.errScheme", "预览仅支持 http:// 或 https:// 协议链接。")
            : parsed.reason === "credentials"
              ? t("written.preview.errCreds", "预览链接不支持携带用户名或密码。")
              : t("written.preview.errUrl", "请输入有效的 http(s):// 网址（如 http://localhost:3000）。");
        setValidationError(message);
        onStatus(message, true);
        return;
      }

      setValidationError(null);
      const targetUrl = parsed.url;
      const targetWorkspace = workspaceIdRef.current;
      setAddressInput(targetUrl);
      writeStoredPreviewUrl(targetWorkspace, targetUrl);

      const epoch = ++mountEpochRef.current;
      const existingId = previewIdRef.current;
      const sameWorkspace = Boolean(existingId && mountedWorkspaceRef.current === targetWorkspace);

      try {
        if (sameWorkspace && existingId) {
          setPreviewState((prev) =>
            prev
              ? { ...prev, url: targetUrl, loading: true, error: undefined }
              : { url: targetUrl, loading: true, canGoBack: false, canGoForward: false },
          );
          const nextState = await activeBridge.invoke<PreviewState>("preview.navigate", {
            previewId: existingId,
            url: targetUrl,
          });
          if (epoch !== mountEpochRef.current) return;
          setPreviewState(nextState);
          if (nextState.url) setAddressInput(nextState.url);
          if (activeRef.current && !nextState.error) {
            lastBoundsKeyRef.current = "";
            syncBounds(true);
            await activeBridge.invoke("preview.show", { previewId: existingId });
          } else {
            await activeBridge.invoke("preview.hide", { previewId: existingId });
          }
          return;
        }

        setPreviewState({ url: targetUrl, loading: true, canGoBack: false, canGoForward: false });
        const mounted = await activeBridge.invoke<PreviewMountResponse>("preview.mount", {
          workspaceId: targetWorkspace,
          url: targetUrl,
        });
        if (epoch !== mountEpochRef.current) {
          if (mounted?.previewId && previewIdRef.current !== mounted.previewId) {
            void activeBridge.invoke("preview.dispose", { previewId: mounted.previewId }).catch(() => undefined);
          }
          return;
        }
        previewIdRef.current = mounted.previewId;
        mountedWorkspaceRef.current = targetWorkspace;
        setMountedPreviewId(mounted.previewId);
        setPreviewState(mounted.state);
        if (mounted.state.url) setAddressInput(mounted.state.url);
        if (activeRef.current && !mounted.state.error) {
          lastBoundsKeyRef.current = "";
          syncBounds(true);
          await activeBridge.invoke("preview.show", { previewId: mounted.previewId });
        } else {
          await activeBridge.invoke("preview.hide", { previewId: mounted.previewId });
        }
      } catch (err) {
        if (epoch !== mountEpochRef.current) return;
        const msg = formatVortexError(err);
        setValidationError(msg);
        setPreviewState((prev) => (prev ? { ...prev, loading: false, error: msg } : null));
        onStatus(msg, true);
      }
    },
    [onStatus, syncBounds],
  );

  // Subscribe to overlay / modal stack so we can mirror obscured UI state and re-sync bounds after close.
  useEffect(() => {
    let prevObscured = readOverlayObscured();
    setOverlayObscured(prevObscured);
    return dialogStack.subscribe(() => {
      const next = readOverlayObscured();
      setOverlayObscured(next);
      if (prevObscured && !next && activeRef.current && previewIdRef.current) {
        window.requestAnimationFrame(() => syncBounds(true));
      }
      prevObscured = next;
    });
  }, [syncBounds]);

  // Listen to native WebContentsView navigation & loading state updates.
  useUiEvent<PreviewChangedEvent>("preview.changed", (event) => {
    if (!event || event.previewId !== previewIdRef.current) return;
    setPreviewState(event.state);
    if (event.state.url) {
      setAddressInput(event.state.url);
      writeStoredPreviewUrl(workspaceIdRef.current, event.state.url);
    }
  });

  // Reset per-workspace state only when switching project groups.
  useEffect(() => {
    const storedUrl = readStoredPreviewUrl(workspaceId);
    const storedViewport = readStoredPreviewViewport(workspaceId);
    setAddressInput(storedUrl);
    setViewport(storedViewport);
    setValidationError(null);
    lastBoundsKeyRef.current = "";

    if (mountedWorkspaceRef.current && mountedWorkspaceRef.current !== workspaceId) {
      mountEpochRef.current += 1;
      hideCurrent();
      previewIdRef.current = null;
      mountedWorkspaceRef.current = null;
      setMountedPreviewId(null);
      setPreviewState(null);
    }
  }, [workspaceId, hideCurrent]);

  const hasLoadError = Boolean(previewState?.error);

  // Show/hide & controlled navigation synchronized with visibility, error state & workspaceId.
  useEffect(() => {
    if (!navigationRequest) {
      lastNavSeqRef.current = 0;
    }
    const activeBridge = bridgeRef.current;
    const previewId = previewIdRef.current;
    if (!active) {
      hideCurrent();
      return;
    }
    if (navigationRequest && navigationRequest.seq !== lastNavSeqRef.current) {
      lastNavSeqRef.current = navigationRequest.seq;
      void mountOrNavigate(navigationRequest.url);
      return;
    }
    if (hasLoadError) {
      hideCurrent();
      return;
    }
    if (activeBridge && previewId && mountedWorkspaceRef.current === workspaceId) {
      const raf = window.requestAnimationFrame(() => {
        if (!activeRef.current || previewIdRef.current !== previewId) return;
        syncBounds(true);
        void activeBridge.invoke("preview.show", { previewId }).catch(() => undefined);
      });
      return () => window.cancelAnimationFrame(raf);
    }
    const storedUrl = readStoredPreviewUrl(workspaceId);
    if (storedUrl && !previewId) {
      void mountOrNavigate(storedUrl);
    }
    return undefined;
  }, [active, hasLoadError, workspaceId, navigationRequest, hideCurrent, mountOrNavigate, syncBounds]);

  // Dispose preview WebContentsView cleanly on unmount.
  useEffect(
    () => () => {
      mountEpochRef.current += 1;
      const activeBridge = bridgeRef.current;
      const previewId = previewIdRef.current;
      previewIdRef.current = null;
      mountedWorkspaceRef.current = null;
      if (activeBridge && previewId) {
        void activeBridge.invoke("preview.dispose", { previewId }).catch(() => undefined);
      }
    },
    [],
  );

  // Track geometry changes (sidebar drag, viewport switch, window resize, banner height shifts).
  useLayoutEffect(() => {
    if (!active || !mountedPreviewId) return;
    let raf = 0;
    const schedule = (force = false) => {
      if (raf) window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        syncBounds(force);
      });
    };
    schedule(true);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => schedule(false));
      if (slotRef.current) ro.observe(slotRef.current);
      if (panelRef.current) ro.observe(panelRef.current);
      if (document.body) ro.observe(document.body);
    }
    const onWindowResize = () => schedule(false);
    window.addEventListener("resize", onWindowResize);
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", onWindowResize);
    };
  }, [active, mountedPreviewId, viewport, detectedLinks.length, validationError, syncBounds]);

  const handleSubmitUrl = (event: FormEvent) => {
    event.preventDefault();
    void mountOrNavigate(addressInput);
  };

  const handleBack = () => {
    if (!bridge || !previewIdRef.current) return;
    void bridge.invoke<PreviewState>("preview.back", { previewId: previewIdRef.current }).then(setPreviewState).catch((err) => {
      onStatus(formatVortexError(err), true);
    });
  };

  const handleForward = () => {
    if (!bridge || !previewIdRef.current) return;
    void bridge.invoke<PreviewState>("preview.forward", { previewId: previewIdRef.current }).then(setPreviewState).catch((err) => {
      onStatus(formatVortexError(err), true);
    });
  };

  const handleReload = () => {
    if (!bridge) return;
    if (!previewIdRef.current || previewState?.error) {
      const target = addressInput.trim() || previewState?.url || "";
      if (target) void mountOrNavigate(target);
      return;
    }
    void bridge.invoke<PreviewState>("preview.reload", { previewId: previewIdRef.current }).then(setPreviewState).catch((err) => {
      onStatus(formatVortexError(err), true);
    });
  };

  const handleToggleViewport = () => {
    const next: PreviewViewportMode = viewport === "desktop" ? "mobile" : "desktop";
    setViewport(next);
    writeStoredPreviewViewport(workspaceId, next);
  };

  const handleOpenExternal = () => {
    if (!bridge || !previewIdRef.current) return;
    void bridge.invoke("preview.openExternal", { previewId: previewIdRef.current }).catch((err) => {
      onStatus(formatVortexError(err), true);
    });
  };

  const handleCapture = async () => {
    if (!onCaptureToChat || !bridge || !previewIdRef.current || capturing) return;
    setCapturing(true);
    try {
      const captured = await bridge.invoke<PreviewCaptureResponse>("preview.capture", {
        previewId: previewIdRef.current,
      });
      const file = dataUrlToPngFile(captured.dataUrl, buildPreviewCaptureFilename(previewState?.url));
      const accepted = onCaptureToChat(file);
      if (accepted > 0) {
        onStatus(
          t("written.preview.captured", "已将预览截图（{width}×{height}）放入左侧群聊输入框。", {
            width: captured.width,
            height: captured.height,
          }),
        );
      }
    } catch (err) {
      onStatus(formatVortexError(err), true);
    } finally {
      setCapturing(false);
    }
  };

  const isMounted = Boolean(mountedPreviewId);
  const showSubbar = detectedLinks.length > 0 || Boolean(onCaptureToChat);
  const canCapture = isMounted && !previewState?.loading && !previewState?.error && !overlayObscured && !capturing;

  return (
    <div ref={panelRef} className="written-preview-panel" data-preview-workspace={workspaceId}>
      <div className="written-preview-toolbar" role="toolbar" aria-label={t("written.preview.toolbarAria", "内置预览控件")}>
        <button
          type="button"
          className="written-preview-icon-btn"
          data-preview-control="back"
          title={t("written.preview.back", "后退")}
          aria-label={t("written.preview.back", "后退")}
          disabled={!isMounted || !previewState?.canGoBack}
          onClick={handleBack}
        >
          <Icon name="chevron-left" />
        </button>
        <button
          type="button"
          className="written-preview-icon-btn"
          data-preview-control="forward"
          title={t("written.preview.forward", "前进")}
          aria-label={t("written.preview.forward", "前进")}
          disabled={!isMounted || !previewState?.canGoForward}
          onClick={handleForward}
        >
          <Icon name="chevron-right" />
        </button>
        <button
          type="button"
          className={`written-preview-icon-btn${previewState?.loading ? " is-loading" : ""}`}
          data-preview-control="reload"
          title={t("written.preview.reload", "刷新")}
          aria-label={t("written.preview.reload", "刷新")}
          disabled={!isMounted && !addressInput.trim()}
          onClick={handleReload}
        >
          <Icon name="refresh" />
        </button>

        <form className="written-preview-address-form" onSubmit={handleSubmitUrl}>
          <input
            type="text"
            className="sp-input sp-input--mono written-preview-address"
            data-preview-control="address"
            value={addressInput}
            placeholder={t("written.preview.addressPh", "输入 http://localhost:3000 或网页链接…")}
            aria-label={t("written.preview.addressAria", "预览网址")}
            onChange={(e) => {
              setAddressInput(e.target.value);
              if (validationError) setValidationError(null);
            }}
          />
        </form>

        <button
          type="button"
          className={`written-preview-icon-btn${viewport === "mobile" ? " is-active" : ""}`}
          data-preview-control="viewport"
          data-viewport={viewport}
          title={
            viewport === "mobile"
              ? t("written.preview.toDesktop", "切换为桌面全宽视口")
              : t("written.preview.toMobile", "切换为手机宽度视口")
          }
          aria-label={
            viewport === "mobile"
              ? t("written.preview.toDesktop", "切换为桌面全宽视口")
              : t("written.preview.toMobile", "切换为手机宽度视口")
          }
          aria-pressed={viewport === "mobile"}
          onClick={handleToggleViewport}
        >
          <Icon name={viewport === "mobile" ? "mobile" : "desktop"} />
        </button>

        <button
          type="button"
          className="written-preview-icon-btn"
          data-preview-control="external"
          title={t("written.preview.openExternal", "在外部浏览器打开")}
          aria-label={t("written.preview.openExternal", "在外部浏览器打开")}
          disabled={!isMounted}
          onClick={handleOpenExternal}
        >
          <Icon name="external" />
        </button>
      </div>

      {showSubbar && (
        <div className="written-preview-subbar">
          <div className="written-preview-links" aria-label={t("written.preview.detectedAria", "群聊中检测到的本地链接")}>
            {detectedLinks.length > 0 ? (
              detectedLinks.map((link) => {
                const current = previewState?.url === link.url;
                return (
                  <button
                    key={link.url}
                    type="button"
                    className={`written-preview-link-chip${current ? " is-active" : ""}`}
                    data-detected-url={link.url}
                    title={`${link.url} (#${link.seq})`}
                    onClick={() => void mountOrNavigate(link.url)}
                  >
                    <Icon name="link" />
                    <span className="written-preview-link-label">{link.label}</span>
                  </button>
                );
              })
            ) : (
              <span className="written-preview-subbar-hint">
                {viewport === "mobile"
                  ? t("written.preview.viewportMobileLabel", "手机视口 · 390px")
                  : t("written.preview.viewportDesktopLabel", "桌面全宽视口")}
              </span>
            )}
          </div>

          {onCaptureToChat && (
            <Button
              size="small"
              variant="primary"
              className="written-preview-capture-btn"
              data-preview-control="capture"
              busy={capturing}
              disabled={!canCapture}
              onClick={() => void handleCapture()}
            >
              <Icon name="camera" />
              <span>{t("written.preview.captureToChat", "截图发到群里")}</span>
            </Button>
          )}
        </div>
      )}

      {validationError && (
        <div className="written-preview-notice">
          <Notice tone="error" text={validationError} />
        </div>
      )}

      <div className={`written-preview-stage${viewport === "mobile" ? " is-mobile" : ""}`}>
        <div
          ref={slotRef}
          className="written-preview-slot"
          data-preview-slot=""
          data-viewport={viewport}
          data-mounted={isMounted ? "true" : "false"}
          data-obscured={overlayObscured ? "true" : "false"}
        >
          {!isMounted ? (
            <div className="written-preview-empty">
              <EmptyState
                center
                title={
                  onCaptureToChat
                    ? t("written.preview.emptyTitle", "项目组内置预览")
                    : t("written.preview.emptyWebTitle", "内置网页预览")
                }
                text={
                  onCaptureToChat
                    ? t(
                        "written.preview.emptyText",
                        "在上方输入本地开发服务或 http(s) 网址，或点击群聊提取的 localhost 链接；未访问时零内存占用。",
                      )
                    : t(
                        "written.preview.emptyWebText",
                        "在上方输入 http(s):// 网址，或点击聊天中的链接在右侧直开预览。",
                      )
                }
              />
            </div>
          ) : previewState?.error ? (
            <div className="written-preview-empty">
              <EmptyState
                center
                title={t("written.preview.loadFailedTitle", "页面加载失败")}
                text={previewState.error}
                actions={
                  <Button size="small" variant="primary" onClick={handleReload}>
                    {t("written.preview.retry", "重新加载")}
                  </Button>
                }
              />
            </div>
          ) : overlayObscured ? (
            <div className="written-preview-paused">
              <span>{t("written.preview.obscuredHint", "浮层打开中，原生预览已自动避让")}</span>
            </div>
          ) : previewState?.loading ? (
            <div className="written-preview-paused">
              <span>{t("written.preview.loadingHint", "正在加载预览页面…")}</span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
