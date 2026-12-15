import { formatFileSize, type SecretaryMediaAttachment, type SecretaryMessage } from "./types.js";

const MIME_BADGE_MAP: Readonly<Record<string, string>> = {
  "image/jpeg": "JPG",
  "image/png": "PNG",
  "image/webp": "WEBP",
  "image/gif": "GIF",
  "image/svg+xml": "SVG",
  "image/heic": "HEIC",
  "image/bmp": "BMP",
  "audio/mpeg": "MP3",
  "audio/ogg": "OGG",
  "audio/wav": "WAV",
  "audio/x-wav": "WAV",
  "audio/mp4": "M4A",
  "audio/x-m4a": "M4A",
  "audio/aac": "AAC",
  "audio/flac": "FLAC",
  "audio/amr": "AMR",
  "audio/silk": "SILK",
  "audio/opus": "OPUS",
  "application/pdf": "PDF",
  "application/zip": "ZIP",
  "application/json": "JSON",
  "text/plain": "TXT",
  "text/markdown": "MD",
  "text/csv": "CSV",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "DOCX",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "XLSX",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "PPTX",
};

const FALLBACK_LABELS: Readonly<Record<SecretaryMediaAttachment["kind"], string>> = {
  audio: "语音消息",
  image: "图片附件",
  file: "文件附件",
};

const TRANSCRIPT_CLAMP_CHARS = 180;
const TRANSCRIPT_CLAMP_LINES = 3;

export function hasVisibleAttachments(
  msg: Pick<SecretaryMessage, "attachments" | "mediaAttachments">,
): boolean {
  return Boolean(msg.attachments?.length || msg.mediaAttachments?.length);
}

export function formatMediaDuration(seconds?: number): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const secStr = String(secs).padStart(2, "0");
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${secStr}`;
  return `${minutes}:${secStr}`;
}

export function formatMediaFormatBadge(
  item: Pick<SecretaryMediaAttachment, "kind" | "filename" | "mimeType">,
): string | null {
  const filename = item.filename?.trim();
  if (filename) {
    const dot = filename.lastIndexOf(".");
    if (dot > 0 && dot < filename.length - 1) {
      const ext = filename.slice(dot + 1).trim();
      if (/^[a-zA-Z0-9]{1,8}$/.test(ext)) return ext.toUpperCase();
    }
  }
  const normalizedMime = item.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const mapped = MIME_BADGE_MAP[normalizedMime];
  if (mapped) return mapped;
  const slash = normalizedMime.indexOf("/");
  if (slash > 0 && slash < normalizedMime.length - 1) {
    const subtype = normalizedMime.slice(slash + 1).replace(/^x-/, "");
    if (subtype !== "octet-stream" && /^[a-z0-9]{1,8}$/.test(subtype)) {
      return subtype.toUpperCase();
    }
  }
  return item.kind === "audio" ? "AUDIO" : item.kind === "image" ? "IMAGE" : null;
}

export function formatMediaFilename(
  item: Pick<SecretaryMediaAttachment, "kind" | "filename">,
  maxChars = 44,
): { full: string; display: string } {
  const raw = item.filename?.trim();
  const full = raw || FALLBACK_LABELS[item.kind];
  const chars = Array.from(full);
  if (chars.length <= maxChars || maxChars < 12) return { full, display: full };

  const dotIndex = full.lastIndexOf(".");
  if (dotIndex > 0 && dotIndex < full.length - 1) {
    const ext = full.slice(dotIndex);
    const extChars = Array.from(ext);
    if (extChars.length <= 10 && extChars.length + 8 < maxChars) {
      const stemChars = Array.from(full.slice(0, dotIndex));
      const budget = maxChars - extChars.length - 1;
      const tailLen = Math.min(8, Math.max(4, Math.floor(budget * 0.35)));
      const headLen = Math.max(4, budget - tailLen);
      return {
        full,
        display: `${stemChars.slice(0, headLen).join("")}…${stemChars.slice(-tailLen).join("")}${ext}`,
      };
    }
  }

  const tailLen = Math.max(4, Math.floor((maxChars - 1) * 0.35));
  const headLen = Math.max(4, maxChars - 1 - tailLen);
  return {
    full,
    display: `${chars.slice(0, headLen).join("")}…${chars.slice(-tailLen).join("")}`,
  };
}

export interface FormattedMediaMeta {
  badge: string | null;
  details: string[];
}

export function formatMediaMeta(item: SecretaryMediaAttachment): FormattedMediaMeta {
  const badge = formatMediaFormatBadge(item);
  const details: string[] = [];
  if (
    item.kind === "image" &&
    typeof item.width === "number" &&
    typeof item.height === "number" &&
    Number.isInteger(item.width) &&
    Number.isInteger(item.height) &&
    item.width > 0 &&
    item.height > 0
  ) {
    details.push(`${item.width}×${item.height}`);
  }
  if (item.kind === "audio") {
    const duration = formatMediaDuration(item.durationSec);
    if (duration) details.push(duration);
  }
  if (typeof item.bytes === "number" && Number.isFinite(item.bytes) && item.bytes > 0) {
    details.push(formatFileSize(item.bytes));
  }
  return { badge, details };
}

export function isTranscriptLong(transcript?: string): boolean {
  const trimmed = transcript?.trim();
  if (!trimmed) return false;
  if (Array.from(trimmed).length > TRANSCRIPT_CLAMP_CHARS) return true;
  return trimmed.split(/\r?\n/).length > TRANSCRIPT_CLAMP_LINES;
}

const HASH_ATTACHMENT_NAME_RE = /^[0-9a-f]{24}\.[a-z0-9]{1,10}$/i;

export function resolveLocalFileDisplayName(physicalName: string, label?: string): string {
  const cleanLabel = label?.trim();
  if (cleanLabel && HASH_ATTACHMENT_NAME_RE.test(physicalName.trim())) {
    return cleanLabel;
  }
  return physicalName;
}
