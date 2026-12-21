import { useState } from "react";
import {
  Button,
  ConfigSectionCard,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  formatChannelError,
  isLarkChannelPlugin,
  resolveChannelTestSendDisabledReason,
} from "./channel-field-validation.js";
import { t } from "./i18n.js";
import {
  Icon,
  type ChannelAccountItem,
  type ChannelBinding,
} from "./types.js";

export interface ChannelAccessSectionsProps {
  account: ChannelAccountItem;
  secretaryName?: string;
  onRefresh: () => Promise<void>;
  onNotice: (notice: { tone: "info" | "ok" | "warn" | "error"; text: string } | null) => void;
  onStatus: (text: string, error?: boolean) => void;
  onCopy: (value: string, label: string) => Promise<void>;
}

export function ChannelAccessSections({
  account,
  secretaryName,
  onRefresh,
  onNotice,
  onStatus,
  onCopy,
}: ChannelAccessSectionsProps) {
  const bridge = useUiBridge();
  useUiLocale();
  const { pluginId, accountId } = account;
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [newSenderId, setNewSenderId] = useState("");
  const [newSenderLabel, setNewSenderLabel] = useState("");
  const [newSenderPrivateChat, setNewSenderPrivateChat] = useState("");
  const [senderValidationError, setSenderValidationError] = useState<string | null>(null);
  const [newChatId, setNewChatId] = useState("");
  const [newChatLabel, setNewChatLabel] = useState("");
  const [chatValidationError, setChatValidationError] = useState<string | null>(null);

  const isLark = isLarkChannelPlugin(pluginId);
  const showPrivateChatInput =
    isLark || Boolean(account.pairing?.allowlist.some((item) => item.privateChatId));
  const testSendDisabledReason = resolveChannelTestSendDisabledReason(account);

  const runPairing = async (payload: {
    action: "start" | "addSender" | "revoke";
    senderId?: string;
    label?: string;
    privateChatId?: string;
  }) => {
    if (!bridge || busyAction) return;
    if (payload.action === "addSender") {
      if (!(payload.senderId ?? "").trim()) {
        setSenderValidationError(t("written.channels.err.senderIdRequired", "请填写发件人 ID。"));
        return;
      }
      setSenderValidationError(null);
    }
    setBusyAction(`pair:${payload.action}`);
    onNotice(null);
    try {
      await bridge.invoke("channels.pairing.manage", { pluginId, accountId, ...payload });
      if (payload.action === "addSender") {
        setNewSenderId("");
        setNewSenderLabel("");
        setNewSenderPrivateChat("");
        setSenderValidationError(null);
      }
      await onRefresh();
      onStatus(
        payload.action === "start"
          ? "已生成新的私聊配对码。"
          : payload.action === "addSender"
            ? "已添加到白名单。"
            : "已撤销该发件人授权。",
      );
    } catch (err) {
      const msg = formatChannelError(err);
      onNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpsertBinding = async (binding: ChannelBinding) => {
    if (!bridge || busyAction) return;
    if (!binding.externalChatId.trim()) {
      setChatValidationError(t("written.channels.err.chatIdRequired", "请填写外部会话 ID。"));
      return;
    }
    setChatValidationError(null);
    setBusyAction(`bind:${binding.externalChatId}`);
    onNotice(null);
    try {
      await bridge.invoke("channels.bindings.upsert", {
        pluginId,
        accountId,
        binding,
      });
      setNewChatId("");
      setNewChatLabel("");
      setChatValidationError(null);
      await onRefresh();
      onStatus("外部会话已添加到当前账号。");
    } catch (err) {
      const msg = formatChannelError(err);
      onNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemoveBinding = async (externalChatId: string) => {
    if (!bridge || busyAction) return;
    setBusyAction(`unbind:${externalChatId}`);
    try {
      await bridge.invoke("channels.bindings.remove", { pluginId, accountId, externalChatId });
      await onRefresh();
      onStatus("已移除该外部会话记录。");
    } catch (err) {
      onStatus(formatChannelError(err), true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendTest = async (externalChatId: string) => {
    if (!bridge || busyAction || testSendDisabledReason) return;
    setBusyAction(`send:${externalChatId}`);
    onNotice(null);
    try {
      await bridge.invoke("channels.sendTest", { pluginId, accountId, externalChatId });
      onNotice({ tone: "ok", text: `已通过账号「${account.label || accountId}」向 ${externalChatId} 发送测试消息。` });
      onStatus(`已向 ${externalChatId} 发送测试消息。`);
    } catch (err) {
      const msg = formatChannelError(err);
      onNotice({ tone: "error", text: msg });
      onStatus(msg, true);
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <>
      {account.pairing && (
        <ConfigSectionCard
          title={t("written.channels.secPairing.title", "私聊配对与白名单")}
          count={account.pairing.allowlist.length}
          subtitle={t("written.channels.secPairing.sub", "生成配对码或增删白名单发件人立即生效，无需额外保存。")}
        >
          <div className="written-inline-actions">
            <Button size="small" busy={busyAction === "pair:start"} onClick={() => void runPairing({ action: "start" })}>
              {t("written.channels.pairing.genCode", "生成 6 位配对码")}
            </Button>
            {account.pairing.code && (
              <div className="written-code-callout">
                <span className="written-code-label">{t("written.channels.pairing.currentCode", "当前配对码")}</span>
                <code className="written-code-value">{account.pairing.code}</code>
                <Button size="small" variant="quiet" onClick={() => void onCopy(account.pairing!.code!, t("written.channels.pairing.codeLabel", "配对码"))}>
                  <Icon name="copy" /><span>{t("written.action.copy", "复制")}</span>
                </Button>
              </div>
            )}
          </div>

          {account.pairing.allowlist.length > 0 && (
            <div className="written-simple-list">
              {account.pairing.allowlist.map((sender) => (
                <div key={sender.senderId} className="written-simple-item">
                  <div className="written-simple-item-main">
                    <span className="written-simple-item-title">{sender.label || sender.senderId}</span>
                    <span className="written-simple-item-sub">
                      {sender.senderId}
                      {sender.privateChatId
                        ? ` · ${t("written.channels.pairing.privateChat", "私聊 {id}", { id: sender.privateChatId })}`
                        : ""}
                    </span>
                  </div>
                  <Button
                    size="small"
                    variant="quiet"
                    busy={busyAction === "pair:revoke"}
                    onClick={() => void runPairing({ action: "revoke", senderId: sender.senderId })}
                  >
                    {t("written.action.remove", "移除")}
                  </Button>
                </div>
              ))}
            </div>
          )}

          <div className="written-inline-form">
            <input
              className="sp-input sp-input--mono"
              value={newSenderId}
              aria-invalid={senderValidationError ? "true" : undefined}
              placeholder={isLark ? "ou_xxx" : t("written.channels.pairing.senderIdPh", "手动添加发件人 ID")}
              onChange={(e) => {
                setNewSenderId(e.target.value);
                if (senderValidationError) setSenderValidationError(null);
              }}
            />
            <input
              className="sp-input"
              value={newSenderLabel}
              placeholder={t("written.channels.pairing.senderLabelPh", "备注名（选填）")}
              onChange={(e) => setNewSenderLabel(e.target.value)}
            />
            {showPrivateChatInput && (
              <input
                className="sp-input sp-input--mono"
                value={newSenderPrivateChat}
                placeholder={isLark ? "oc_xxx" : t("written.channels.pairing.privateChatPh", "私聊 chat_id（选填）")}
                onChange={(e) => {
                  setNewSenderPrivateChat(e.target.value);
                  if (senderValidationError) setSenderValidationError(null);
                }}
              />
            )}
            <Button
              size="small"
              busy={busyAction === "pair:addSender"}
              disabled={!newSenderId.trim()}
              onClick={() =>
                void runPairing({
                  action: "addSender",
                  senderId: newSenderId.trim(),
                  ...(newSenderLabel.trim() ? { label: newSenderLabel.trim() } : {}),
                  ...(newSenderPrivateChat.trim() ? { privateChatId: newSenderPrivateChat.trim() } : {}),
                })
              }
            >
              {t("written.channels.pairing.addBtn", "添加白名单")}
            </Button>
          </div>
          {senderValidationError && (
            <p className="sp-field-error" role="alert">
              {senderValidationError}
            </p>
          )}
        </ConfigSectionCard>
      )}

      <ConfigSectionCard
        title={t("written.channels.secBindings.title", "本账号关联会话")}
        count={account.bindings.length}
        subtitle={t("written.channels.secBindings.sub", "增删外部会话路由与测试发送均即时生效。")}
      >
        <p className="written-field-hint">
          {secretaryName
            ? `本账号全部入站/出站会话统一路由至专属秘书「${secretaryName}」，与桌面端私聊共享连续上下文。`
            : "请先在上方为本账号指定归属秘书，随后此处的外部会话会自动同步至该秘书。"}
        </p>
        {account.bindings.length > 0 && (
          <div className="written-simple-list">
            {account.bindings.map((binding) => (
              <div key={binding.externalChatId} className="written-simple-item">
                <div className="written-simple-item-main">
                  <span className="written-simple-item-title">{binding.label || binding.externalChatId}</span>
                  <span className="written-simple-item-sub">{binding.externalChatId}</span>
                </div>
                <div className="written-simple-item-controls">
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={Boolean(testSendDisabledReason)}
                    title={testSendDisabledReason ?? undefined}
                    busy={busyAction === `send:${binding.externalChatId}`}
                    onClick={() => void handleSendTest(binding.externalChatId)}
                  >
                    测发
                  </Button>
                  <Button
                    size="small"
                    variant="quiet"
                    busy={busyAction === `unbind:${binding.externalChatId}`}
                    onClick={() => void handleRemoveBinding(binding.externalChatId)}
                  >
                    移除
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="written-inline-form">
          <input
            className="sp-input sp-input--mono"
            value={newChatId}
            aria-invalid={chatValidationError ? "true" : undefined}
            placeholder={isLark ? "oc_xxx" : "外部聊天 ID（配对后通常自动登记）"}
            onChange={(e) => {
              setNewChatId(e.target.value);
              if (chatValidationError) setChatValidationError(null);
            }}
          />
          <input
            className="sp-input"
            value={newChatLabel}
            placeholder="备注（选填）"
            onChange={(e) => setNewChatLabel(e.target.value)}
          />
          <Button
            size="small"
            variant="primary"
            disabled={!newChatId.trim()}
            busy={busyAction === `bind:${newChatId.trim()}`}
            onClick={() =>
              void handleUpsertBinding({
                externalChatId: newChatId.trim(),
                ...(newChatLabel.trim() ? { label: newChatLabel.trim() } : {}),
                target: account.secretaryId
                  ? { kind: "secretary", secretaryId: account.secretaryId }
                  : { kind: "secretary" },
              })
            }
          >
            添加会话
          </Button>
        </div>
        {chatValidationError && (
          <p className="sp-field-error" role="alert">
            {chatValidationError}
          </p>
        )}
      </ConfigSectionCard>
    </>
  );
}
