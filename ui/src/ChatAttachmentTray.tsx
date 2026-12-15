import { useEffect, useRef, useState, type RefObject } from "react";
import { DEFAULT_CHAT_IMAGE_LIMIT } from "@hikoo-core/ai-law-contracts";
import {
  Button,
  ChatAttachmentGallery,
  ChatImageLightbox,
  useUiLocale,
  type ChatAttachmentItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  attachmentScopeKey,
  useAttachmentSourceResolver,
  type AttachmentScope,
} from "./attachment-cache.js";
import { t } from "./i18n.js";
import {
  CHAT_IMAGE_ACCEPT,
  type DraftChatAttachment,
} from "./useChatAttachments.js";

export interface ChatAttachmentTrayProps {
  items: readonly DraftChatAttachment[];
  maxCount?: number;
  disabled?: boolean;
  isDragging?: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onFileInputChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
  onRetry: (localId: string) => void;
  onRemove: (localId: string) => void;
}

export function ChatAttachmentTray({
  items,
  maxCount = DEFAULT_CHAT_IMAGE_LIMIT,
  disabled = false,
  isDragging = false,
  fileInputRef,
  onFileInputChange,
  onRetry,
  onRemove,
}: ChatAttachmentTrayProps) {
  useUiLocale();

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept={CHAT_IMAGE_ACCEPT}
        multiple
        hidden
        disabled={disabled}
        onChange={onFileInputChange}
      />

      {isDragging && !disabled && (
        <div className="written-attach-dropzone" aria-hidden="true">
          <span>
            {t("written.attach.dropHint", "松开鼠标添加图片（最多 {max} 张）", {
              max: maxCount,
            })}
          </span>
        </div>
      )}

      {items.length > 0 && (
        <div className="written-attach-tray-shell">
          <div
            className="written-attach-tray"
            role="list"
            aria-label={t("written.attach.trayAria", "待发送图片")}
          >
            {items.map((item) => {
              const busy = item.status === "preparing" || item.status === "uploading";
              const isError = item.status === "error";
              return (
                <div
                  key={item.localId}
                  role="listitem"
                  className={`written-attach-item${busy ? " is-busy" : ""}${isError ? " is-error" : ""}`}
                  title={item.error || item.name}
                >
                  {item.previewUrl ? (
                    <img className="written-attach-thumb" src={item.previewUrl} alt={item.name} />
                  ) : (
                    <div className="written-attach-thumb is-placeholder" />
                  )}

                  {item.mimeType === "image/gif" && item.status === "ready" && (
                    <span className="written-attach-gif" aria-hidden="true">GIF</span>
                  )}

                  {busy && (
                    <span className="written-attach-overlay">
                      {item.status === "preparing"
                        ? t("written.attach.preparing", "处理中")
                        : t("written.attach.uploading", "上传中")}
                    </span>
                  )}

                  {isError && (
                    <button
                      type="button"
                      className="written-attach-retry-btn"
                      disabled={disabled}
                      aria-label={t("written.attach.retryAria", "重试上传 {name}", { name: item.name })}
                      onClick={() => onRetry(item.localId)}
                    >
                      {t("written.attach.retry", "重试")}
                    </button>
                  )}

                  <button
                    type="button"
                    className="written-attach-remove"
                    disabled={disabled}
                    aria-label={t("written.attach.removeAria", "移除图片 {name}", { name: item.name })}
                    onClick={() => onRemove(item.localId)}
                  >
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                      <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
                    </svg>
                  </button>
                </div>
              );
            })}
          </div>
          <span className="written-attach-counter">
            {items.length} / {maxCount}
          </span>
        </div>
      )}
    </>
  );
}

export interface AttachImageButtonProps {
  count: number;
  maxCount?: number;
  disabled?: boolean;
  onClick: () => void;
}

export function AttachImageButton({
  count,
  maxCount = DEFAULT_CHAT_IMAGE_LIMIT,
  disabled = false,
  onClick,
}: AttachImageButtonProps) {
  useUiLocale();
  return (
    <Button
      size="small"
      variant="quiet"
      className="written-attach-btn"
      disabled={disabled}
      title={t("written.attach.buttonTitle", "添加图片（支持 ⌘V 粘贴或拖拽，最多 {max} 张）", {
        max: maxCount,
      })}
      aria-label={t("written.attach.buttonAria", "添加图片")}
      onClick={onClick}
    >
      <svg className="written-attach-btn-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
        <circle cx="7.2" cy="8" r="1.3" />
        <path d="m17.5 13.2-4-4-6.5 6.3" />
      </svg>
      <span>{t("written.attach.buttonLabel", "图片")}</span>
      {count > 0 && <span className="written-attach-btn-count">{count}</span>}
    </Button>
  );
}

export interface ScopedAttachmentGalleryProps {
  scope: AttachmentScope;
  attachments?: readonly ChatAttachmentItem[];
  onOpenLightbox: (images: readonly ChatAttachmentItem[], index: number) => void;
  className?: string;
}

/** Subscribes to the LRU ObjectURL cache only for messages that actually contain image attachments. */
export function ScopedAttachmentGallery({
  scope,
  attachments,
  onOpenLightbox,
  className,
}: ScopedAttachmentGalleryProps) {
  const { resolveSrc, ensureLoaded, pinAttachment, retry } = useAttachmentSourceResolver(scope);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const scopeKey = attachmentScopeKey(scope);
  const hasAttachments = Boolean(attachments && attachments.length > 0);
  const idsKey = attachments?.map((att) => att.id).join("\0") ?? "";
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;

  useEffect(() => {
    if (!hasAttachments) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const el = hostRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (entry) setVisible(entry.isIntersecting);
      },
      { rootMargin: "320px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasAttachments, scopeKey]);

  useEffect(() => {
    if (!visible || !attachmentsRef.current?.length) return;
    const unpins = attachmentsRef.current.map((att) => {
      const release = pinAttachment(att);
      ensureLoaded(att);
      return release;
    });
    return () => {
      for (const release of unpins) release();
    };
  }, [scopeKey, visible, idsKey, ensureLoaded, pinAttachment]);

  if (!hasAttachments || !attachments) return null;
  return (
    <div ref={hostRef} className="written-attach-gallery-host">
      <ChatAttachmentGallery
        attachments={attachments}
        resolveSrc={resolveSrc}
        onRetry={retry}
        onOpenLightbox={(idx) => onOpenLightbox(attachments, idx)}
        className={className}
      />
    </div>
  );
}

export interface ScopedImageLightboxProps {
  scope: AttachmentScope;
  state: { readonly images: readonly ChatAttachmentItem[]; readonly index: number } | null;
  onIndexChange: (nextIndex: number) => void;
  onClose: () => void;
}

export function ScopedImageLightbox({
  scope,
  state,
  onIndexChange,
  onClose,
}: ScopedImageLightboxProps) {
  const { resolveSrc, ensureLoaded, pinAttachment, retry } = useAttachmentSourceResolver(scope);
  const scopeKey = attachmentScopeKey(scope);
  const open = Boolean(state && state.images.length > 0);
  const safeIndex = state && state.images.length > 0
    ? Math.max(0, Math.min(state.index, state.images.length - 1))
    : 0;
  const current = open ? state?.images[safeIndex] : undefined;
  const currentRef = useRef(current);
  currentRef.current = current;
  const currentId = current?.id ?? "";

  useEffect(() => {
    if (!open || !currentRef.current) return;
    const release = pinAttachment(currentRef.current);
    ensureLoaded(currentRef.current);
    return release;
  }, [scopeKey, open, currentId, ensureLoaded, pinAttachment]);

  return (
    <ChatImageLightbox
      open={open}
      images={state?.images ?? []}
      index={state?.index ?? 0}
      resolveSrc={resolveSrc}
      onRetry={retry}
      onIndexChange={onIndexChange}
      onClose={onClose}
    />
  );
}
