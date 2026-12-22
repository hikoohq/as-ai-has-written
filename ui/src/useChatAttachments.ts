import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clampChatImageLimit, DEFAULT_CHAT_IMAGE_LIMIT } from "@hikoo-core/ai-law-contracts";
import {
  formatVortexError,
  prepareChatImageUpload,
  useUiBridge,
  useUiPreferences,
  type ChatAttachmentItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  attachmentScopeKey,
  primeAttachmentBlob,
  type AttachmentScope,
} from "./attachment-cache.js";
import { t } from "./i18n.js";

export const CHAT_IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
const KNOWN_CHAT_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface DraftChatAttachment {
  readonly localId: string;
  readonly previewUrl: string;
  readonly name: string;
  readonly mimeType: string;
  readonly status: "preparing" | "uploading" | "ready" | "error";
  readonly error?: string;
  readonly attachment?: ChatAttachmentItem;
  readonly file?: File;
}

export interface UseChatAttachmentsOptions {
  scope: AttachmentScope;
  disabled?: boolean;
  onStatus: (text: string, error?: boolean) => void;
}

export interface DetachedAttachmentSnapshot {
  readonly scopeKey: string;
  readonly items: readonly DraftChatAttachment[];
}

const draftAttachmentsByScope = new Map<string, DraftChatAttachment[]>();
const removedIdsByScope = new Map<string, Set<string>>();
const listenersByScope = new Map<string, Set<() => void>>();
let globalAttachmentSeq = 1;

function getRemovedSet(scopeKey: string): Set<string> {
  let set = removedIdsByScope.get(scopeKey);
  if (!set) {
    set = new Set<string>();
    removedIdsByScope.set(scopeKey, set);
  }
  return set;
}

function subscribeScopeAttachments(scopeKey: string, listener: () => void): () => void {
  let set = listenersByScope.get(scopeKey);
  if (!set) {
    set = new Set<() => void>();
    listenersByScope.set(scopeKey, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listenersByScope.delete(scopeKey);
  };
}

function revokeUrlSafe(url: string): void {
  if (!url) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke errors.
  }
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

function buildRpcScope(scope: AttachmentScope): Record<string, string> {
  if (scope.scope === "group") return { scope: "group", workspaceId: scope.workspaceId };
  if (scope.scope === "secretary") return { scope: "secretary", secretaryId: scope.secretaryId };
  return { scope: "relay", workspaceId: scope.workspaceId, threadId: scope.threadId };
}

function updateDraftScopeItems(
  targetScopeKey: string,
  updater: (prev: DraftChatAttachment[]) => DraftChatAttachment[],
): DraftChatAttachment[] {
  const prev = draftAttachmentsByScope.get(targetScopeKey) ?? [];
  const next = updater(prev);
  if (next.length > 0) draftAttachmentsByScope.set(targetScopeKey, next);
  else draftAttachmentsByScope.delete(targetScopeKey);
  const listeners = listenersByScope.get(targetScopeKey);
  if (listeners) {
    for (const listener of listeners) listener();
  }
  return next;
}

export interface RestoreUploadedAttachmentsOptions {
  maxCount?: number;
  bridge?: { invoke: <T>(method: string, params: Record<string, unknown>) => Promise<T> } | null;
}

/**
 * Restores already-uploaded `ChatAttachmentItem` entries (e.g. returned from `cancelQueued`)
 * back into the composer's draft attachment store for the given scope, preserving any
 * in-progress draft images, deduplicating by attachment ID, and hydrating thumbnails asynchronously.
 */
export function restoreUploadedDraftAttachments(
  scope: AttachmentScope,
  incoming: readonly ChatAttachmentItem[] | undefined,
  options?: RestoreUploadedAttachmentsOptions,
): number {
  if (!incoming || incoming.length === 0) return 0;
  const targetScopeKey = attachmentScopeKey(scope);
  const limit = clampChatImageLimit(options?.maxCount ?? DEFAULT_CHAT_IMAGE_LIMIT);
  const current = draftAttachmentsByScope.get(targetScopeKey) ?? [];
  const existingIds = new Set(
    current.map((item) => item.attachment?.id).filter((id): id is string => Boolean(id)),
  );
  const uniqueIncoming: ChatAttachmentItem[] = [];
  for (const att of incoming) {
    if (!att?.id || existingIds.has(att.id)) continue;
    existingIds.add(att.id);
    uniqueIncoming.push(att);
  }
  const remaining = Math.max(0, limit - current.length);
  if (remaining <= 0 || uniqueIncoming.length === 0) return 0;
  const accepted = uniqueIncoming.slice(0, remaining);
  const restored: DraftChatAttachment[] = accepted.map((att) => ({
    localId: `att-${globalAttachmentSeq++}`,
    previewUrl: "",
    name: att.name?.trim() || att.id,
    mimeType: att.mimeType,
    status: "ready",
    attachment: att,
  }));

  updateDraftScopeItems(targetScopeKey, (prev) => [...prev, ...restored]);

  const bridge = options?.bridge;
  if (bridge && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    const rpcScope = buildRpcScope(scope);
    for (const entry of restored) {
      const attId = entry.attachment!.id;
      void bridge
        .invoke<{ dataBase64?: string; mimeType?: string }>("attachments.read", {
          ...rpcScope,
          id: attId,
        })
        .then((res) => {
          if (!res?.dataBase64) return;
          if (getRemovedSet(targetScopeKey).has(entry.localId)) return;
          const liveItems = draftAttachmentsByScope.get(targetScopeKey) ?? [];
          if (!liveItems.some((item) => item.localId === entry.localId)) return;
          const blob = base64ToBlob(res.dataBase64, res.mimeType || entry.mimeType);
          const url = URL.createObjectURL(blob);
          let attached = false;
          updateDraftScopeItems(targetScopeKey, (prev) =>
            prev.map((item) => {
              if (item.localId !== entry.localId) return item;
              attached = true;
              if (item.previewUrl) revokeUrlSafe(item.previewUrl);
              return { ...item, previewUrl: url };
            }),
          );
          if (!attached) revokeUrlSafe(url);
        })
        .catch(() => {
          // Keep the ready attachment item intact even if thumbnail hydration fails.
        });
    }
  }
  return restored.length;
}

/** Read-only snapshot helper for unit tests. */
export function readDraftAttachmentsForScope(scope: AttachmentScope): readonly DraftChatAttachment[] {
  return draftAttachmentsByScope.get(attachmentScopeKey(scope)) ?? [];
}

/** Clears draft attachment state for a scope (useful for tests). */
export function clearDraftAttachmentsForScope(scope: AttachmentScope): void {
  const targetScopeKey = attachmentScopeKey(scope);
  const existing = draftAttachmentsByScope.get(targetScopeKey) ?? [];
  for (const item of existing) revokeUrlSafe(item.previewUrl);
  removedIdsByScope.delete(targetScopeKey);
  updateDraftScopeItems(targetScopeKey, () => []);
}

function extractImageFiles(list: FileList | readonly File[] | null | undefined): File[] {
  if (!list) return [];
  const out: File[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const file = list[i];
    if (file) out.push(file);
  }
  return out;
}

export function useChatAttachments({ scope, disabled = false, onStatus }: UseChatAttachmentsOptions) {
  const bridge = useUiBridge();
  const { preferences } = useUiPreferences();
  const maxCount = clampChatImageLimit(preferences.chatImageLimit);
  const scopeKey = attachmentScopeKey(scope);
  const [items, setItems] = useState<DraftChatAttachment[]>(() => draftAttachmentsByScope.get(scopeKey) ?? []);
  const [isDragging, setIsDragging] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const maxCountRef = useRef(maxCount);
  maxCountRef.current = maxCount;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const mountedRef = useRef(true);
  const dragDepthRef = useRef(0);

  const updateScopeItems = useCallback(
    (targetScopeKey: string, updater: (prev: DraftChatAttachment[]) => DraftChatAttachment[]) =>
      updateDraftScopeItems(targetScopeKey, updater),
    [],
  );

  // Restore cached draft attachments for the newly selected conversation scope and subscribe to async updates.
  useEffect(() => {
    dragDepthRef.current = 0;
    setIsDragging(false);
    const sync = () => {
      const cached = draftAttachmentsByScope.get(scopeKey) ?? [];
      itemsRef.current = cached;
      setItems(cached);
    };
    sync();
    return subscribeScopeAttachments(scopeKey, sync);
  }, [scopeKey]);

  // Preserve cached draft attachments & preview URLs across unmounts (switching chat pages).
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset drag state cleanly when disabled toggles on (e.g. entering steer mode).
  useEffect(() => {
    if (disabled) {
      dragDepthRef.current = 0;
      setIsDragging(false);
    }
  }, [disabled]);

  const processUpload = useCallback(
    async (localId: string, file: File, targetScope: AttachmentScope, targetScopeKey: string) => {
      const activeBridge = bridgeRef.current;
      const isRemoved = () => getRemovedSet(targetScopeKey).has(localId);
      const notifyIfActive = (msg: string) => {
        if (mountedRef.current && scopeKeyRef.current === targetScopeKey) {
          onStatusRef.current(msg, true);
        }
      };

      if (!activeBridge) {
        if (isRemoved()) return;
        const errMsg = t("written.attach.noHost", "未连接到宿主，暂时无法上传图片。");
        updateScopeItems(targetScopeKey, (prev) =>
          prev.map((item) => (item.localId === localId ? { ...item, status: "error", error: errMsg } : item)),
        );
        notifyIfActive(errMsg);
        return;
      }

      let prepared: Awaited<ReturnType<typeof prepareChatImageUpload>>;
      try {
        prepared = await prepareChatImageUpload(file);
      } catch (err) {
        if (isRemoved()) return;
        const errMsg = formatVortexError(err);
        // Drop invalid / unsupported files immediately while preserving valid ones.
        updateScopeItems(targetScopeKey, (prev) => {
          const target = prev.find((item) => item.localId === localId);
          if (target) revokeUrlSafe(target.previewUrl);
          return prev.filter((item) => item.localId !== localId);
        });
        notifyIfActive(errMsg);
        return;
      }

      if (isRemoved()) return;
      updateScopeItems(targetScopeKey, (prev) =>
        prev.map((item) =>
          item.localId === localId ? { ...item, status: "uploading", mimeType: prepared.mimeType, error: undefined } : item,
        ),
      );

      try {
        const uploaded = await activeBridge.invoke<ChatAttachmentItem>("attachments.upload", {
          ...buildRpcScope(targetScope),
          mimeType: prepared.mimeType,
          dataBase64: prepared.dataBase64,
          ...(prepared.name ? { name: prepared.name } : {}),
          ...(prepared.width ? { width: prepared.width } : {}),
          ...(prepared.height ? { height: prepared.height } : {}),
        });
        if (isRemoved()) return;
        if (!uploaded?.id) {
          throw new Error(t("written.attach.invalidUpload", "宿主未返回有效的图片附件信息。"));
        }
        // Prime the read cache so the sent bubble paints immediately with zero flash.
        primeAttachmentBlob(targetScope, uploaded.id, base64ToBlob(prepared.dataBase64, prepared.mimeType));
        updateScopeItems(targetScopeKey, (prev) => {
          // Guard against user deleting the tile while upload was in flight.
          if (!prev.some((item) => item.localId === localId)) return prev;
          return prev.map((item) =>
            item.localId === localId
              ? { ...item, status: "ready", mimeType: uploaded.mimeType, attachment: uploaded, error: undefined }
              : item,
          );
        });
      } catch (err) {
        if (isRemoved()) return;
        const errMsg = formatVortexError(err);
        updateScopeItems(targetScopeKey, (prev) =>
          prev.map((item) => (item.localId === localId ? { ...item, status: "error", error: errMsg } : item)),
        );
        notifyIfActive(errMsg);
      }
    },
    [updateScopeItems],
  );

  const addFiles = useCallback(
    (incomingFiles: readonly File[]): number => {
      if (disabledRef.current || incomingFiles.length === 0) return 0;
      const candidates: File[] = [];
      let unsupportedCount = 0;
      for (const file of incomingFiles) {
        const declared = file.type.trim().toLowerCase();
        if (declared && !KNOWN_CHAT_IMAGE_MIMES.has(declared)) {
          unsupportedCount += 1;
        } else {
          candidates.push(file);
        }
      }
      if (unsupportedCount > 0) {
        onStatusRef.current(
          t("written.attach.unsupportedFormat", "仅支持 PNG、JPEG、WebP 或 GIF 图片。"),
          true,
        );
      }
      if (candidates.length === 0) return 0;

      const limit = maxCountRef.current;
      const targetScope = scopeRef.current;
      const targetScopeKey = scopeKeyRef.current;
      const currentItems = draftAttachmentsByScope.get(targetScopeKey) ?? [];
      const remaining = limit - currentItems.length;
      if (remaining <= 0) {
        onStatusRef.current(
          t("written.attach.limitReached", "单条消息最多附带 {max} 张图片。", { max: limit }),
          true,
        );
        return 0;
      }
      const accepted = candidates.slice(0, remaining);
      if (candidates.length > remaining) {
        onStatusRef.current(
          t("written.attach.limitTrimmed", "单条消息最多附带 {max} 张图片，已保留前 {count} 张。", {
            max: limit,
            count: remaining,
          }),
          true,
        );
      }

      const created: DraftChatAttachment[] = accepted.map((file) => {
        const localId = `att-${globalAttachmentSeq++}`;
        const previewUrl =
          typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(file)
            : "";
        return {
          localId,
          previewUrl,
          name: file.name || t("written.attach.pastedImage", "粘贴的图片"),
          mimeType: file.type || "image/png",
          status: "preparing",
          file,
        };
      });

      updateScopeItems(targetScopeKey, (prev) => [...prev, ...created]);
      for (const entry of created) {
        if (entry.file) void processUpload(entry.localId, entry.file, targetScope, targetScopeKey);
      }
      return accepted.length;
    },
    [processUpload, updateScopeItems],
  );

  const restoreAttachments = useCallback(
    (incoming: readonly ChatAttachmentItem[] | undefined): number =>
      restoreUploadedDraftAttachments(scopeRef.current, incoming, {
        bridge: bridgeRef.current,
        maxCount: maxCountRef.current,
      }),
    [],
  );

  const retryItem = useCallback(
    (localId: string) => {
      if (disabledRef.current) return;
      const targetScope = scopeRef.current;
      const targetScopeKey = scopeKeyRef.current;
      const target = (draftAttachmentsByScope.get(targetScopeKey) ?? []).find((item) => item.localId === localId);
      if (!target || target.status !== "error" || !target.file) return;
      getRemovedSet(targetScopeKey).delete(localId);
      updateScopeItems(targetScopeKey, (prev) =>
        prev.map((item) => (item.localId === localId ? { ...item, status: "preparing", error: undefined } : item)),
      );
      void processUpload(localId, target.file, targetScope, targetScopeKey);
    },
    [processUpload, updateScopeItems],
  );

  const removeItem = useCallback(
    (localId: string) => {
      const targetScopeKey = scopeKeyRef.current;
      getRemovedSet(targetScopeKey).add(localId);
      updateScopeItems(targetScopeKey, (prev) => {
        const target = prev.find((item) => item.localId === localId);
        if (target) revokeUrlSafe(target.previewUrl);
        return prev.filter((item) => item.localId !== localId);
      });
    },
    [updateScopeItems],
  );

  const detachForSubmit = useCallback((): DetachedAttachmentSnapshot => {
    const targetScopeKey = scopeKeyRef.current;
    const removed = getRemovedSet(targetScopeKey);
    const snapshot = [...(draftAttachmentsByScope.get(targetScopeKey) ?? [])];
    for (const item of snapshot) removed.add(item.localId);
    updateScopeItems(targetScopeKey, (prev) => (prev.length === 0 ? prev : []));
    return { scopeKey: targetScopeKey, items: snapshot };
  }, [updateScopeItems]);

  const commitSubmit = useCallback((snapshot: DetachedAttachmentSnapshot) => {
    for (const item of snapshot.items) revokeUrlSafe(item.previewUrl);
  }, []);

  const restoreSubmitIfEmpty = useCallback(
    (snapshot: DetachedAttachmentSnapshot) => {
      if (snapshot.items.length === 0) return;
      const current = draftAttachmentsByScope.get(snapshot.scopeKey) ?? [];
      if (current.length > 0) {
        for (const item of snapshot.items) revokeUrlSafe(item.previewUrl);
        return;
      }
      const removed = getRemovedSet(snapshot.scopeKey);
      for (const item of snapshot.items) removed.delete(item.localId);
      updateScopeItems(snapshot.scopeKey, () => [...snapshot.items]);
    },
    [updateScopeItems],
  );

  const openPicker = useCallback(() => {
    if (disabledRef.current) return;
    const limit = maxCountRef.current;
    if (itemsRef.current.length >= limit) {
      onStatusRef.current(
        t("written.attach.limitReached", "单条消息最多附带 {max} 张图片。", { max: limit }),
        true,
      );
      return;
    }
    fileInputRef.current?.click();
  }, []);

  const handleFileInputChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const files = extractImageFiles(event.target.files);
      event.target.value = "";
      if (files.length > 0) addFiles(files);
    },
    [addFiles],
  );

  const handlePaste = useCallback(
    (event: React.ClipboardEvent) => {
      if (disabledRef.current) return;
      const dt = event.clipboardData;
      if (!dt) return;
      const pasted: File[] = [];
      if (dt.items && dt.items.length > 0) {
        for (let i = 0; i < dt.items.length; i += 1) {
          const item = dt.items[i];
          if (item && item.kind === "file" && (!item.type || item.type.startsWith("image/"))) {
            const file = item.getAsFile();
            if (file) pasted.push(file);
          }
        }
      } else if (dt.files && dt.files.length > 0) {
        for (let i = 0; i < dt.files.length; i += 1) {
          const file = dt.files[i];
          if (file && (!file.type || file.type.startsWith("image/"))) pasted.push(file);
        }
      }
      if (pasted.length === 0) return;
      event.preventDefault();
      addFiles(pasted);
    },
    [addFiles],
  );

  const dragProps = useMemo(
    () => ({
      onDragEnter: (event: React.DragEvent) => {
        if (disabledRef.current) return;
        if (!event.dataTransfer?.types?.includes("Files")) return;
        event.preventDefault();
        dragDepthRef.current += 1;
        setIsDragging(true);
      },
      onDragOver: (event: React.DragEvent) => {
        if (disabledRef.current) return;
        if (!event.dataTransfer?.types?.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      },
      onDragLeave: (event: React.DragEvent) => {
        if (disabledRef.current) return;
        if (!event.dataTransfer?.types?.includes("Files")) return;
        event.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setIsDragging(false);
      },
      onDrop: (event: React.DragEvent) => {
        if (disabledRef.current) return;
        if (!event.dataTransfer?.types?.includes("Files")) return;
        event.preventDefault();
        dragDepthRef.current = 0;
        setIsDragging(false);
        const dropped = extractImageFiles(event.dataTransfer.files);
        if (dropped.length > 0) addFiles(dropped);
      },
    }),
    [addFiles],
  );

  const readyAttachments = useMemo(
    () =>
      items
        .filter((item): item is DraftChatAttachment & { attachment: ChatAttachmentItem } =>
          item.status === "ready" && Boolean(item.attachment),
        )
        .map((item) => item.attachment),
    [items],
  );
  const hasPending = items.some((item) => item.status === "preparing" || item.status === "uploading");
  const hasErrors = items.some((item) => item.status === "error");

  return {
    items,
    maxCount,
    readyAttachments,
    hasPending,
    hasErrors,
    isDragging,
    canAddMore: !disabled && items.length < maxCount,
    fileInputRef,
    handleFileInputChange,
    handlePaste,
    dragProps,
    addFiles,
    restoreAttachments,
    openPicker,
    retryItem,
    removeItem,
    detachForSubmit,
    commitSubmit,
    restoreSubmitIfEmpty,
  };
}
