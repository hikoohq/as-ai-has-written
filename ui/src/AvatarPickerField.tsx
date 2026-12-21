import { useEffect, useRef, useState } from "react";
import {
  Button,
  Field,
  formatVortexError,
  isInvalidAvatarUri,
  prepareAvatarUpload,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { AvatarBadge } from "./v21-widgets.js";

export interface AvatarPickerFieldProps {
  inputId?: string;
  label: string;
  hint?: string;
  value: string;
  inheritedSrc?: string;
  inheritedLabel?: string;
  overriddenLabel?: string;
  resetLabel?: string;
  fallbackName: string;
  tone?: "seal" | "gold" | "ink";
  placeholder?: string;
  onChange: (next: string) => void;
  onError?: (message: string) => void;
  onBusyChange?: (busy: boolean) => void;
}

export function getAvatarUriValidationError(value: string): string | undefined {
  if (!isInvalidAvatarUri(value)) return undefined;
  return t(
    "written.avatar.invalidUri",
    "头像地址须为 https:// 网络图片链接或通过本地选图导入的内置头像。",
  );
}

export function AvatarPickerField({
  inputId,
  label,
  hint,
  value,
  inheritedSrc,
  inheritedLabel,
  overriddenLabel,
  resetLabel,
  fallbackName,
  tone = "ink",
  placeholder,
  onChange,
  onError,
  onBusyChange,
}: AvatarPickerFieldProps) {
  const bridge = useUiBridge();
  useUiLocale();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const [uploading, setUploading] = useState(false);
  const [localError, setLocalError] = useState("");
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  useEffect(() => {
    onBusyChangeRef.current?.(uploading);
  }, [uploading]);

  useEffect(() => () => {
    mountedRef.current = false;
    onBusyChangeRef.current?.(false);
  }, []);

  const reportError = (msg: string) => {
    setLocalError(msg);
    onError?.(msg);
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setLocalError("");
    if (!bridge) {
      reportError(t("written.avatar.noHost", "未连接到宿主，暂时无法上传头像。"));
      return;
    }

    setUploading(true);
    try {
      const prepared = await prepareAvatarUpload(file);
      const res = await bridge.invoke<{ uri: string }>("avatars.import", {
        dataBase64: prepared.dataBase64,
        mimeType: prepared.mimeType,
      });
      if (!res?.uri) throw new Error(t("written.avatar.noUri", "宿主未返回头像地址。"));
      if (mountedRef.current) onChange(res.uri);
    } catch (err) {
      if (mountedRef.current) reportError(formatVortexError(err));
    } finally {
      if (mountedRef.current) setUploading(false);
    }
  };

  const hasOwn = Boolean(value.trim());
  const uriError = getAvatarUriValidationError(value);
  const uriInvalid = Boolean(uriError);
  const effectiveError = localError || uriError || undefined;
  const inheritsIdentity = inheritedSrc !== undefined;
  const previewSrc = hasOwn && !uriInvalid ? value.trim() : (inheritedSrc?.trim() || undefined);
  const resolvedHint =
    hint ??
    t(
      "written.avatar.defaultHint",
      "支持本地选图（PNG/JPEG/WebP，超 512KB 自动压缩，上限 20MB，写入 ~/.hikoo/avatars/）或填写 https:// 网络头像地址。",
    );
  const resolvedPlaceholder =
    placeholder ??
    (inheritsIdentity
      ? t("written.avatar.placeholderInherit", "留空沿用所选身份头像，或输入 https:// / 点右侧本地选图")
      : t("written.avatar.placeholderOwn", "https://... 或点击右侧上传本地图片"));
  const resolvedInheritedLabel = inheritedLabel ?? t("written.avatar.inheritedLabel", "沿用身份头像");
  const resolvedOverriddenLabel = overriddenLabel ?? t("written.avatar.overriddenLabel", "已本席位覆写");
  const resolvedResetLabel = resetLabel ?? t("written.avatar.resetLabel", "恢复默认");

  return (
    <Field label={label} htmlFor={inputId} hint={resolvedHint} error={effectiveError} reserveMessageSlot={Boolean(effectiveError)}>
      <div className="written-avatar-picker">
        <AvatarBadge src={previewSrc} name={fallbackName} size="l" tone={tone} />
        <div className="written-avatar-picker-controls">
          <div className="written-avatar-picker-row">
            <input
              id={inputId}
              className="sp-input sp-input--mono"
              value={value}
              disabled={uploading}
              aria-invalid={effectiveError ? "true" : undefined}
              placeholder={resolvedPlaceholder}
              onChange={(e) => {
                setLocalError("");
                onChange(e.target.value);
              }}
            />
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              hidden
              onChange={(e) => void handleFileChange(e)}
            />
            <Button
              size="small"
              variant="default"
              className="written-avatar-picker-upload-btn"
              busy={uploading}
              onClick={() => fileRef.current?.click()}
            >
              {t("written.avatar.pickLocal", "本地选图")}
            </Button>
          </div>
          {(hasOwn || inheritsIdentity) && (
            <div className="written-inline-actions written-avatar-picker-meta">
              {hasOwn ? (
                <>
                  {inheritsIdentity && !uriInvalid && (
                    <span className="written-inherit-pill is-overridden">{resolvedOverriddenLabel}</span>
                  )}
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={uploading}
                    onClick={() => {
                      setLocalError("");
                      onChange("");
                    }}
                  >
                    {inheritsIdentity ? resolvedResetLabel : t("written.action.clear", "清除")}
                  </Button>
                </>
              ) : inheritsIdentity ? (
                <span className="written-inherit-pill">{resolvedInheritedLabel}</span>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </Field>
  );
}
