export const QUOTA_OPENDATA_KINDS = new Set(["identity", "harness", "gateway"]);

export function isQuotaRelevantOpenDataKind(kind?: string): boolean {
  return !kind || QUOTA_OPENDATA_KINDS.has(kind);
}

export interface CatalogQuotaGate {
  markDirty(): void;
  shouldRefreshQuota(includeQuota?: boolean): boolean;
  onQuotaRefreshDispatched(): void;
}

export function createCatalogQuotaGate(): CatalogQuotaGate {
  let loaded = false;
  let dirty = false;
  return {
    markDirty() {
      dirty = true;
    },
    shouldRefreshQuota(includeQuota = false) {
      return !loaded || includeQuota || dirty;
    },
    onQuotaRefreshDispatched() {
      loaded = true;
      dirty = false;
    },
  };
}
