import { i18n } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import {
  channelAccountKey,
  channelAccountTitle,
  type ChannelPluginGroup,
  type SecretarySummary,
} from "./types.js";

export const DEFAULT_DELETE_MAX_LISTED_ACCOUNTS = 5;

export interface UnboundChannelAccountReceipt {
  pluginId: string;
  accountId: string;
  label?: string;
  reassignedToSecretaryId?: string | null;
}

export interface SecretaryDeleteResponse {
  deleted: true;
  selfDeleted?: true;
  chiefSecretaryId?: string | null;
  unboundChannels?: UnboundChannelAccountReceipt[];
}

export interface AffectedChannelAccount {
  key: string;
  pluginId: string;
  accountId: string;
  title: string;
  accountBound: boolean;
  chatBindingCount: number;
}

export type DeleteTakeoverCandidate = Pick<SecretarySummary, "id" | "name" | "isChief" | "enabled" | "configured"> &
  Partial<Pick<SecretarySummary, "identity" | "harness">>;

export interface BuildSecretaryDeleteDialogCopyInput {
  secretaryName: string;
  affectedAccounts: readonly Pick<AffectedChannelAccount, "title">[];
  /** Count fallback from SecretarySummary.channelCount when channels.list has not loaded or is incomplete. */
  fallbackChannelCount?: number;
  /** Resolved takeover secretary among remaining secretaries; null when deleting the last secretary. */
  takeoverSecretary?: { id?: string; name?: string; isChief?: boolean } | null;
  /** Optional explicit flag when remaining secretaries exist without a concrete takeover object. */
  hasRemainingSecretaries?: boolean;
  /** Max account titles listed inline before truncating (default 5). */
  maxListedAccounts?: number;
}

export interface SecretaryDeleteDialogCopy {
  title: string;
  text: string;
  confirmLabel: string;
  cancelLabel: string;
}

export interface FormatSecretaryDeletedStatusOptions {
  action?: "delete" | "uninstall";
  refreshFailed?: boolean;
  secretaryNames?: ReadonlyMap<string, string>;
}

function isReadySecretary(sec: DeleteTakeoverCandidate): boolean {
  return Boolean(sec.enabled && (sec.configured || sec.identity || sec.harness));
}

function normalizeCount(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

/**
 * Matches backend resolveTakeoverSecretaryId semantics:
 * prefer an enabled & configured remaining Chief Secretary (or explicit nextChiefId),
 * then defaultSecretary (sole ready secretary or ready "default"),
 * then any enabled & configured remaining secretary,
 * then remaining Chief / first remaining secretary, or null when deleting the last secretary.
 */
export function resolveDeleteTakeoverSecretary<T extends DeleteTakeoverCandidate>(
  secretaries: readonly T[],
  deletingSecretaryId: string,
  nextChiefId?: string,
): T | null {
  const remaining = secretaries.filter((sec) => sec.id !== deletingSecretaryId);
  if (remaining.length === 0) return null;
  const chief = nextChiefId
    ? remaining.find((sec) => sec.id === nextChiefId)
    : remaining.find((sec) => sec.isChief);
  if (chief && isReadySecretary(chief)) return chief;
  const ready = remaining.filter(isReadySecretary);
  const fallback = ready.length === 1 ? ready[0] : ready.find((sec) => sec.id === "default");
  return fallback ?? ready[0] ?? chief ?? remaining[0] ?? null;
}

/**
 * Collects external channel accounts affected by deleting `secretaryId`,
 * matching both account-level ownership (`acc.secretaryId === id`)
 * and explicit chat-level bindings (`acc.bindings[].target.secretaryId === id`),
 * deduplicated by `pluginId:accountId`.
 */
export function affectedChannelAccountsForSecretary(
  channelGroups: readonly ChannelPluginGroup[],
  secretaryId: string,
): AffectedChannelAccount[] {
  const targetId = secretaryId.trim();
  if (!targetId) return [];
  const byKey = new Map<string, AffectedChannelAccount>();
  for (const group of channelGroups) {
    for (const acc of group.accounts ?? []) {
      const accountBound = acc.secretaryId === targetId;
      const chatBindingCount = Array.isArray(acc.bindings)
        ? acc.bindings.filter((binding) => binding?.target?.secretaryId === targetId).length
        : 0;
      if (!accountBound && chatBindingCount === 0) continue;
      const pluginId = acc.pluginId || group.pluginId;
      const key = channelAccountKey(pluginId, acc.accountId);
      const existing = byKey.get(key);
      if (existing) {
        existing.accountBound = existing.accountBound || accountBound;
        existing.chatBindingCount = Math.max(existing.chatBindingCount, chatBindingCount);
        continue;
      }
      byKey.set(key, {
        key,
        pluginId,
        accountId: acc.accountId,
        title: channelAccountTitle({
          pluginId,
          displayName: acc.displayName || group.displayName,
          accountId: acc.accountId,
          label: acc.label,
        }),
        accountBound,
        chatBindingCount,
      });
    }
  }
  return [...byKey.values()];
}

function formatListedAccounts(titles: readonly string[], totalCount: number, maxListed: number): string {
  const isEn = i18n.get() === "en";
  const limit = Math.max(1, Math.floor(maxListed));
  const visible = titles.slice(0, limit);
  const list = visible.map((title) => (isEn ? `"${title}"` : `「${title}」`)).join(isEn ? ", " : "、");
  const extra = totalCount - visible.length;
  if (extra <= 0) return list;
  return t("written.sec.delete.accountsMore", "{list}等共 {count} 个账号", {
    list,
    extra,
    count: totalCount,
  });
}

function formatTakeoverTargetLabel(
  takeoverSecretary?: { id?: string; name?: string; isChief?: boolean } | null,
): string {
  const name = takeoverSecretary?.name?.trim() || takeoverSecretary?.id?.trim() || "";
  if (!name) {
    return t("written.sec.delete.targetDefaultGeneric", "默认秘书长");
  }
  if (takeoverSecretary?.isChief === false) {
    return t("written.sec.delete.targetDefaultNamed", "默认秘书「{name}」", { name });
  }
  return t("written.sec.delete.targetChiefNamed", "默认秘书长「{name}」", { name });
}

export function buildSecretaryDeleteDialogCopy(
  input: BuildSecretaryDeleteDialogCopyInput,
): SecretaryDeleteDialogCopy {
  const name = input.secretaryName.trim() || "secretary";
  const namedTitles = input.affectedAccounts.map((acc) => acc.title.trim()).filter(Boolean);
  const fallbackCount = normalizeCount(input.fallbackChannelCount);
  const totalCount = Math.max(namedTitles.length, fallbackCount);
  const title = t("written.sec.delete.title", "确认删除秘书「{name}」？", { name });
  const cancelLabel = t("written.action.cancel", "取消");

  if (totalCount === 0) {
    return {
      title,
      text: t(
        "written.sec.delete.textNoChannels",
        "删除后将永久移除该秘书配置、记忆与对话记录，并解除其名下项目组绑定（不影响项目组与工作区文件）。此操作不可撤销。",
      ),
      confirmLabel: t("written.sec.delete.confirm", "确认永久删除"),
      cancelLabel,
    };
  }

  const hasRemaining = Boolean(input.takeoverSecretary) || input.hasRemainingSecretaries === true;
  const confirmLabel = t("written.sec.delete.confirmWithChannels", "解绑并永久删除");
  const hasNames = namedTitles.length > 0;
  const accounts = hasNames
    ? formatListedAccounts(namedTitles, totalCount, input.maxListedAccounts ?? DEFAULT_DELETE_MAX_LISTED_ACCOUNTS)
    : "";
  const baseNote = t(
    "written.sec.delete.baseDestructiveNote",
    "删除后将永久移除该秘书的配置、记忆与对话记录，不影响工作区文件；",
  );
  const prependBaseNote = (body: string) => (i18n.get() === "en" ? `${baseNote} ${body}` : `${baseNote}${body}`);

  if (hasRemaining) {
    const target = formatTakeoverTargetLabel(input.takeoverSecretary);
    const text = hasNames
      ? totalCount === 1
        ? t(
            "written.sec.delete.textTakeoverOne",
            "该秘书当前关联 1 个外部渠道账号：{accounts}。删除后将自动解除绑定并交由{target}接管，渠道账号本身与凭据配置均会保留；名下项目组也将自动解绑。此操作不可撤销。",
            { accounts, target },
          )
        : t(
            "written.sec.delete.textTakeoverMany",
            "该秘书当前关联 {count} 个外部渠道账号：{accounts}。删除后将自动解除绑定并交由{target}接管，渠道账号本身与凭据配置均会保留；名下项目组也将自动解绑。此操作不可撤销。",
            { count: totalCount, accounts, target },
          )
      : totalCount === 1
        ? t(
            "written.sec.delete.textTakeoverCountOne",
            "该秘书当前关联 1 个外部渠道账号。删除后将自动解除绑定并交由{target}接管，渠道账号本身与凭据配置均会保留；名下项目组也将自动解绑。此操作不可撤销。",
            { target },
          )
        : t(
            "written.sec.delete.textTakeoverCountMany",
            "该秘书当前关联 {count} 个外部渠道账号。删除后将自动解除绑定并交由{target}接管，渠道账号本身与凭据配置均会保留；名下项目组也将自动解绑。此操作不可撤销。",
            { count: totalCount, target },
          );
    return { title, text: prependBaseNote(text), confirmLabel, cancelLabel };
  }

  const text = hasNames
    ? totalCount === 1
      ? t(
          "written.sec.delete.textUnboundOne",
          "该秘书当前关联 1 个外部渠道账号：{accounts}。由于删除后已无剩余秘书，该渠道账号将自动解除绑定并转为未绑定状态，渠道账号本身与凭据配置均会保留；名下项目组也将自动解绑。此操作不可撤销。",
          { accounts },
        )
      : t(
          "written.sec.delete.textUnboundMany",
          "该秘书当前关联 {count} 个外部渠道账号：{accounts}。由于删除后已无剩余秘书，这些渠道账号将自动解除绑定并转为未绑定状态，渠道账号本身与凭据配置均会保留；名下项目组也将自动解绑。此操作不可撤销。",
          { count: totalCount, accounts },
        )
    : totalCount === 1
      ? t(
          "written.sec.delete.textUnboundCountOne",
          "该秘书当前关联 1 个外部渠道账号。由于删除后已无剩余秘书，该渠道账号将自动解除绑定并转为未绑定状态，渠道账号本身与凭据配置均会保留；名下项目组也将自动解绑。此操作不可撤销。",
        )
      : t(
          "written.sec.delete.textUnboundCountMany",
          "该秘书当前关联 {count} 个外部渠道账号。由于删除后已无剩余秘书，这些渠道账号将自动解除绑定并转为未绑定状态，渠道账号本身与凭据配置均会保留；名下项目组也将自动解绑。此操作不可撤销。",
          { count: totalCount },
        );
  return { title, text: prependBaseNote(text), confirmLabel, cancelLabel };
}

export function formatSecretaryDeletedStatus(
  secretaryName: string,
  unboundChannelsOrCount?: number | readonly UnboundChannelAccountReceipt[],
  takeoverName?: string | null,
  options?: FormatSecretaryDeletedStatusOptions,
): string {
  const name = secretaryName.trim() || "secretary";
  const base =
    options?.action === "uninstall"
      ? t("written.sec.delete.statusUninstalled", "已卸载秘书「{name}」。", { name })
      : t("written.sec.delete.statusDeleted", "已删除秘书「{name}」。", { name });

  let count = 0;
  let resolvedTakeover: string | null = null;
  let chatOnlyClear = false;

  if (typeof unboundChannelsOrCount === "number" || unboundChannelsOrCount === undefined) {
    count = normalizeCount(unboundChannelsOrCount);
    resolvedTakeover = takeoverName?.trim() || null;
  } else {
    count = unboundChannelsOrCount.length;
    if (count > 0) {
      const reassignedId = unboundChannelsOrCount
        .find((item) => typeof item.reassignedToSecretaryId === "string" && item.reassignedToSecretaryId.trim())
        ?.reassignedToSecretaryId?.trim();
      const allExplicitNull = unboundChannelsOrCount.every((item) => item.reassignedToSecretaryId === null);
      if (reassignedId) {
        resolvedTakeover =
          options?.secretaryNames?.get(reassignedId)?.trim() ||
          takeoverName?.trim() ||
          reassignedId;
      } else if (allExplicitNull) {
        if (takeoverName?.trim()) {
          // Remaining secretaries exist, so null means only chat-level bindings on other-owned accounts were cleared.
          chatOnlyClear = true;
        } else {
          resolvedTakeover = null;
        }
      } else {
        resolvedTakeover = takeoverName?.trim() || null;
      }
    }
  }

  let status = base;
  if (count > 0) {
    if (resolvedTakeover) {
      status =
        count === 1
          ? t(
              "written.sec.delete.statusTakeoverOne",
              "{base}已自动解除 1 个外部渠道账号绑定并交由「{takeover}」接管（渠道账号配置已保留）。",
              { base, takeover: resolvedTakeover },
            )
          : t(
              "written.sec.delete.statusTakeoverMany",
              "{base}已自动解除 {count} 个外部渠道账号绑定并交由「{takeover}」接管（渠道账号配置已保留）。",
              { base, count, takeover: resolvedTakeover },
            );
    } else if (chatOnlyClear) {
      status =
        count === 1
          ? t(
              "written.sec.delete.statusClearedOne",
              "{base}已自动解除 1 个外部渠道账号的关联绑定（渠道账号配置已保留）。",
              { base },
            )
          : t(
              "written.sec.delete.statusClearedMany",
              "{base}已自动解除 {count} 个外部渠道账号的关联绑定（渠道账号配置已保留）。",
              { base, count },
            );
    } else {
      status =
        count === 1
          ? t(
              "written.sec.delete.statusUnboundOne",
              "{base}已自动解除 1 个外部渠道账号绑定并转为未绑定状态（渠道账号配置已保留）。",
              { base },
            )
          : t(
              "written.sec.delete.statusUnboundMany",
              "{base}已自动解除 {count} 个外部渠道账号绑定并转为未绑定状态（渠道账号配置已保留）。",
              { base, count },
            );
    }
  }

  if (options?.refreshFailed) {
    return t("written.sec.delete.statusRefreshFailed", "{status}列表刷新失败，请手动刷新。", { status });
  }
  return status;
}
