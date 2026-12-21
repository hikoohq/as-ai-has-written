import { formatVortexError, type VortexErrorOverrides } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { ChannelAccountItem, ChannelConfigField } from "./types.js";
import { WRITTEN_ERROR_OVERRIDES } from "./written-errors.js";

export function isLarkChannelPlugin(pluginId: string): boolean {
  return pluginId === "hikoo.channel-lark" || pluginId.includes("lark");
}

export function resolveChannelFieldPlaceholder(
  pluginId: string,
  field: Pick<ChannelConfigField, "key" | "placeholder">,
): string | undefined {
  if (field.placeholder?.trim()) return field.placeholder;
  if (isLarkChannelPlugin(pluginId) && field.key === "customBaseUrl") {
    return "https://open.feishu.cn";
  }
  return undefined;
}

export function resolveChannelTestSendDisabledReason(
  account: Pick<ChannelAccountItem, "enabled" | "fields">,
): string | null {
  if (!account.enabled) {
    return t("written.channels.testSendDisabledOff", "请先启用当前账号并保存后再测发。");
  }
  for (const field of account.fields) {
    if (field.kind === "secret") {
      if (field.required && !field.configured) {
        return t("written.channels.testSendMissingCreds", "请先配置并保存必填凭据后再测发。");
      }
      continue;
    }
    if (!field.readOnly && field.required && field.kind !== "boolean") {
      if (String(field.value ?? "").trim() === "") {
        return t("written.channels.testSendMissingCreds", "请先配置并保存必填凭据后再测发。");
      }
    }
  }
  return null;
}

export function resolveChannelErrorFieldLabel(path: string): string | undefined {
  const normalized = path.trim();
  if (!normalized) return undefined;
  const tail = normalized.includes(".") ? normalized.slice(normalized.lastIndexOf(".") + 1) : normalized;
  switch (tail) {
    case "customBaseUrl":
    case "apiBaseUrl":
      return t("written.channels.fieldLabel.customBaseUrl", "自定义接口地址");
    case "appId":
      return "App ID";
    case "appSecret":
      return "App Secret";
    case "senderId":
    case "openId":
      return t("written.channels.fieldLabel.senderId", "发件人 ID");
    case "privateChatId":
      return t("written.channels.fieldLabel.privateChatId", "私聊会话 ID");
    case "externalChatId":
      return t("written.channels.fieldLabel.externalChatId", "外部会话 ID");
    case "label":
      return t("written.channels.fieldLabel.label", "备注名");
    case "domain":
      return t("written.channels.fieldLabel.domain", "服务域名");
    case "secretaryId":
      return t("written.channels.fieldLabel.secretary", "归属秘书");
    default:
      return undefined;
  }
}

export const CHANNEL_ERROR_OVERRIDES: VortexErrorOverrides = {
  ...WRITTEN_ERROR_OVERRIDES,
  LARK_ACCOUNT_DISABLED: () => t("written.channels.err.larkDisabled", "当前账号未启用，请先启用并保存后再测发。"),
  LARK_CREDENTIALS_MISSING: () => t("written.channels.err.larkCredsMissing", "当前账号缺少必填凭据，请先配置并保存后再测发。"),
};

export function formatChannelError(err: unknown): string {
  return formatVortexError(err, CHANNEL_ERROR_OVERRIDES, {
    fieldLabels: resolveChannelErrorFieldLabel,
  });
}
