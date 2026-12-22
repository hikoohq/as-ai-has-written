import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  createCatalogQuotaGate,
  isQuotaRelevantOpenDataKind,
} from "./catalog-quota-gate.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_SRC_DIR = existsSync(join(HERE, "App.tsx"))
  ? HERE
  : resolve(HERE, "../../../ui/src");

describe("P6a: catalog refresh quota decoupling and visibility-gated invalidation", () => {
  it("classifies opendata.changed kinds for quota invalidation accurately", () => {
    assert.equal(isQuotaRelevantOpenDataKind(undefined), true);
    assert.equal(isQuotaRelevantOpenDataKind(""), true);
    assert.equal(isQuotaRelevantOpenDataKind("identity"), true);
    assert.equal(isQuotaRelevantOpenDataKind("harness"), true);
    assert.equal(isQuotaRelevantOpenDataKind("gateway"), true);

    for (const nonQuotaKind of ["workspace", "skill", "mcp", "combination", "user-tags"]) {
      assert.equal(isQuotaRelevantOpenDataKind(nonQuotaKind), false, nonQuotaKind);
    }
  });

  it("refreshes quota on first load, manual refresh, and dirty invalidation while skipping ordinary catalog refreshes", () => {
    const gate = createCatalogQuotaGate();
    const rpcLog: string[] = [];
    let visible = true;

    const refreshQuotaState = () => {
      gate.onQuotaRefreshDispatched();
      rpcLog.push("quota.list", "usage.quotaAccounts");
    };
    const refreshCatalog = (opts: { includeQuota?: boolean } = {}) => {
      rpcLog.push("groups.list");
      if (gate.shouldRefreshQuota(opts.includeQuota)) {
        refreshQuotaState();
      }
    };
    const onOpenDataChanged = (kind?: string) => {
      if (isQuotaRelevantOpenDataKind(kind)) gate.markDirty();
      if (visible) refreshCatalog();
    };
    const onHarnessAccountsChanged = () => {
      if (!visible) {
        gate.markDirty();
        return;
      }
      refreshQuotaState();
    };
    const setVisible = (next: boolean) => {
      const wasHidden = !visible;
      visible = next;
      if (next && wasHidden) refreshCatalog();
    };

    // 1. Initial load refreshes catalog + quota once.
    refreshCatalog();
    assert.deepEqual(rpcLog, ["groups.list", "quota.list", "usage.quotaAccounts"]);
    rpcLog.length = 0;

    // 2. Ordinary hikoo.as-ai-has-written.changed / non-quota opendata refreshes ONLY call groups.list (0 quota RPCs).
    refreshCatalog();
    onOpenDataChanged("workspace");
    onOpenDataChanged("skill");
    assert.deepEqual(rpcLog, ["groups.list", "groups.list", "groups.list"]);
    rpcLog.length = 0;

    // 3. Explicit manual catalog refresh (includeQuota: true) triggers quota refresh.
    refreshCatalog({ includeQuota: true });
    assert.deepEqual(rpcLog, ["groups.list", "quota.list", "usage.quotaAccounts"]);
    rpcLog.length = 0;

    // 4. Visible HARNESS_ACCOUNTS_CHANGED refreshes quota directly.
    onHarnessAccountsChanged();
    assert.deepEqual(rpcLog, ["quota.list", "usage.quotaAccounts"]);
    rpcLog.length = 0;

    // 5. Hidden state: multiple account / identity / harness / reconnect invalidations fire 0 RPCs while hidden,
    //    then coalesce into exactly 1 quota refresh on returning visible.
    setVisible(false);
    onHarnessAccountsChanged();
    onOpenDataChanged("identity");
    onOpenDataChanged("gateway");
    assert.deepEqual(rpcLog, []);

    setVisible(true);
    assert.deepEqual(rpcLog, ["groups.list", "quota.list", "usage.quotaAccounts"]);
    rpcLog.length = 0;

    // 6. Returning visible with no quota invalidation fires 0 quota RPCs.
    setVisible(false);
    setVisible(true);
    assert.deepEqual(rpcLog, ["groups.list"]);
  });

  it("wires App.tsx catalog refresh, manual refresh, opendata, reconnect, and accounts events through quotaGateRef", () => {
    const appSrc = readFileSync(join(UI_SRC_DIR, "App.tsx"), "utf8");
    assert.ok(appSrc.includes("const quotaGateRef = useRef(createCatalogQuotaGate());"));
    assert.ok(appSrc.includes("if (quotaGateRef.current.shouldRefreshQuota(includeQuota))"));
    assert.ok(appSrc.includes("const next = await refreshCatalog({ includeQuota: true });"));
    assert.ok(appSrc.includes("const quotaAffected = isQuotaRelevantOpenDataKind(payload?.kind);"));
    assert.ok(appSrc.includes("if (quotaAffected) quotaGateRef.current.markDirty();"));
    assert.ok(appSrc.includes("void refreshCatalog({ includeQuota: true });"));
    const accountsIdx = appSrc.indexOf("useUiEvent(HARNESS_ACCOUNTS_CHANGED_EVENT");
    assert.ok(accountsIdx >= 0);
    const accountsSlice = appSrc.slice(accountsIdx, accountsIdx + 260);
    assert.ok(accountsSlice.includes("if (!viewVisibleRef.current)"));
    assert.ok(accountsSlice.includes("quotaGateRef.current.markDirty()"));
    assert.ok(accountsSlice.includes("refreshQuotaState()"));
  });
});
