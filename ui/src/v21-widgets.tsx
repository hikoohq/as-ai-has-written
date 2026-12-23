import { createContext, useContext, useMemo } from "react";
import type { GatewayQuotaSnapshot, UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";
import { t } from "./i18n.js";
import type { AdapterCapabilitiesMap, CatalogResponse, IdentityOption, WorkspaceItem } from "./types.js";
import {
  AvatarBadge,
  IdentitySelect,
  QuickDeriveIdentityDialog,
  WorkspaceSelect,
  readRecentWorkspaceIds,
  recordRecentWorkspace,
  resolveAvatarSrc,
  useUiLocale,
  type AvatarBadgeProps,
  type DerivedIdentityResult,
  type IdentityOption as RichIdentityOption,
  type IdentitySelectProps,
  type WorkspaceOption,
  type WorkspaceQuickCreateInput,
  type WorkspaceQuickCreateResult,
  type WorkspaceSelectHandle,
  type WorkspaceSelectProps,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  filterInteractiveIdentities,
  hasMemberQuotaScope,
  isDispatchOnlyIdentity,
  mergeQuotaSnapshot,
  mergeQuotaSnapshots,
  pickPreferredInteractiveIdentity,
  reconcileUntouchedInteractiveIdentity,
  resolveIdentityQuotaScope,
  resolveQuickDeriveInteractiveKey,
  toIdentityOption,
  toIdentityOptions,
  toInteractiveIdentityOptions,
  type IdentityOptionSource,
  type QuotaPoolAccountSummary,
  type QuotaSnapshotMap,
} from "./identity-options.js";

export function toWorkspaceSelectOption(ws: WorkspaceItem): WorkspaceOption {
  return {
    id: ws.id,
    name: ws.name,
    rootPath: ws.rootPath,
    description: ws.description,
    userTags: ws.userTags,
    archived: ws.archived,
    hasGroup: ws.hasGroup,
    groupName: ws.groupName,
    groupLifecycle: ws.groupLifecycle,
    repoCount: ws.repoCount,
    rootMissing: ws.rootMissing,
  };
}

export {
  AvatarBadge,
  IdentitySelect,
  QuickDeriveIdentityDialog,
  WorkspaceSelect,
  readRecentWorkspaceIds,
  recordRecentWorkspace,
  resolveAvatarSrc,
  filterInteractiveIdentities,
  hasMemberQuotaScope,
  isDispatchOnlyIdentity,
  mergeQuotaSnapshot,
  mergeQuotaSnapshots,
  pickPreferredInteractiveIdentity,
  reconcileUntouchedInteractiveIdentity,
  resolveIdentityQuotaScope,
  resolveQuickDeriveInteractiveKey,
  toIdentityOption,
  toIdentityOptions,
  toInteractiveIdentityOptions,
};
export type {
  AvatarBadgeProps,
  DerivedIdentityResult,
  RichIdentityOption,
  IdentitySelectProps,
  IdentityOptionSource,
  QuotaPoolAccountSummary,
  QuotaSnapshotMap,
  WorkspaceOption,
  WorkspaceQuickCreateInput,
  WorkspaceQuickCreateResult,
  WorkspaceSelectHandle,
  WorkspaceSelectProps,
};

export type ScanHarnessTrustedHandler = (
  harnessId: string,
  latestCatalog: CatalogResponse | null,
) => boolean | void;

export interface WrittenIdentityContextValue {
  quotaMap: QuotaSnapshotMap;
  quotaAccounts?: readonly QuotaPoolAccountSummary[];
  adapterCapabilities?: AdapterCapabilitiesMap;
  identities?: readonly IdentityOption[];
  identityDetailsLoading?: boolean;
  identityDetailsError?: boolean;
  ensureIdentityDetails?: (opts?: { force?: boolean }) => Promise<void>;
  openQuickDerive: (onPicked: (created: DerivedIdentityResult) => void) => void;
  openScanHarness: (onTrusted: ScanHarnessTrustedHandler) => void;
  mergeQuotaSnapshots?: (snapshots: readonly (UnifiedQuotaSnapshot | GatewayQuotaSnapshot)[]) => void;
}
export const WrittenIdentityContext = createContext<WrittenIdentityContextValue>({
  quotaMap: new Map(),
  quotaAccounts: [],
  identities: [],
  openQuickDerive: () => {},
  openScanHarness: () => {},
});
export function useWrittenIdentityContext(): WrittenIdentityContextValue {
  const ctx = useContext(WrittenIdentityContext);
  const locale = useUiLocale();
  const localizedQuotaMap = useMemo(() => {
    void locale;
    return new Map(ctx.quotaMap);
  }, [ctx.quotaMap, locale]);
  return useMemo(() => ({ ...ctx, quotaMap: localizedQuotaMap }), [ctx, localizedQuotaMap]);
}

export function makeEmptyScanAction(onScan: () => void): NonNullable<IdentitySelectProps["emptyAction"]> {
  return {
    label: tr("shared.identity.emptyScanBtn", "尚未登记本机 AI 工具 · 一键扫描登记"),
    hint: tr(
      "shared.identity.emptyScanHint",
      "扫描本机已装 AI 工具，完成信任签认后自动返回当前草稿并选中。",
    ),
    onClick: onScan,
  };
}

export function resolveScannedInteractiveKey(
  harnessId: string,
  latestCatalog: CatalogResponse | null,
): { key: string | null; missing?: boolean; dispatchOnlyName?: string } {
  if (!latestCatalog) return { key: null, missing: true };
  const matched = latestCatalog.identities.find(
    (item) => item.ref.harness === harnessId && !item.ref.identity,
  );
  if (!matched) return { key: null, missing: true };
  if (isDispatchOnlyIdentity(matched, latestCatalog.adapterCapabilities)) {
    return { key: null, dispatchOnlyName: matched.name || harnessId };
  }
  return { key: `harness:${harnessId}` };
}

export function makeInteractiveScanHandler(
  openScanHarness: WrittenIdentityContextValue["openScanHarness"],
  onResolved: (key: string) => void,
  onRejected: (message: string) => void,
): () => void {
  return () =>
    openScanHarness((harnessId, latestCatalog) => {
      const resolved = resolveScannedInteractiveKey(harnessId, latestCatalog);
      if (!resolved.key) {
        onRejected(
          resolved.missing
            ? t(
                "written.scan.refreshFailed",
                "未能刷新最新引擎目录，你的草稿已保留，请稍后刷新重试或手动选择该引擎。",
              )
            : t(
                "written.scan.dispatchOnlyNotice",
                "已登记并信任「{name}」，但该桌面工具仅支持项目组/CLI，不可用于秘书或接力；草稿已保留，请改选支持对话的引擎。",
                { name: resolved.dispatchOnlyName ?? harnessId },
              ),
        );
        return false;
      }
      onResolved(resolved.key);
      return true;
    });
}

export function EmptyEngineScanBar({
  visible,
  onScan,
}: {
  visible: boolean;
  onScan: () => void;
}) {
  useUiLocale();
  if (!visible) return null;
  const { label, hint } = makeEmptyScanAction(onScan);
  return (
    <div className="sp-empty-scan-bar" role="status">
      <span className="sp-empty-scan-bar-text" title={hint}>
        {label}
      </span>
      <button type="button" className="sp-empty-scan-bar-btn" title={hint} onClick={onScan}>
        {tr("shared.identity.scanNow", "扫描本机引擎")}
      </button>
    </div>
  );
}
