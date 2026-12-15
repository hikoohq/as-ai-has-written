import { useEffect, useRef, useState } from "react";
import {
  Button,
  Field,
  formatVortexError,
  prepareAvatarUpload,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { AvatarBadge } from "./v21-widgets.js";

export interface AvatarPickerFieldProps {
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

export function AvatarPickerField({
  label,
  hint,
  value,
  inheritedSrc,
  inheritedLabel = "沿用身份头像",
  overriddenLabel = "已本席位覆写",
  resetLabel = "恢复默认",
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
  const inheritsIdentity = inheritedSrc !== undefined;
  const previewSrc = hasOwn ? value.trim() : (inheritedSrc?.trim() || undefined);
  const resolvedHint =
    hint ??
    t(
      "written.avatar.defaultHint",
      "支持本地选图（PNG/JPEG/WebP，超 512KB 自动压缩，上限 20MB，写入 ~/.hikoo/avatars/）或填写 https:// 网络头像地址。",
    );
  const resolvedPlaceholder =
    placeholder ??
    (inheritsIdentity
      ? t("written.avatar.placeholderInherit", "留空沿用所选身份头像，或输入 https:// / 点本地选图覆写")
      : t("written.avatar.placeholderOwn", "https://... 或点击右侧上传本地图片"));

  return (
    <Field label={label} hint={localError || resolvedHint}>
      <div className="written-avatar-picker">
        <AvatarBadge src={previewSrc} name={fallbackName} size="l" tone={tone} />
        <div className="written-avatar-picker-controls">
          <input
            className="sp-input sp-input--mono"
            value={value}
            disabled={uploading}
            placeholder={resolvedPlaceholder}
            onChange={(e) => {
              setLocalError("");
              onChange(e.target.value);
            }}
          />
          <div className="written-inline-actions">
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              hidden
              onChange={(e) => void handleFileChange(e)}
            />
            <Button
              size="small"
              variant="quiet"
              busy={uploading}
              onClick={() => fileRef.current?.click()}
            >
              {t("written.avatar.pickLocal", "本地选图")}
            </Button>
            {hasOwn ? (
              <>
                {inheritsIdentity && (
                  <span className="written-inherit-pill is-overridden">{overriddenLabel}</span>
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
                  {inheritsIdentity ? resetLabel : t("written.action.clear", "清除")}
                </Button>
              </>
            ) : inheritsIdentity ? (
              <span className="written-inherit-pill">{inheritedLabel}</span>
            ) : null}
          </div>
        </div>
      </div>
    </Field>
  );
}
