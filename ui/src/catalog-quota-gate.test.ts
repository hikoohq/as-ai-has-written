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

  it("refreshes quota on first load, explicit manual refresh, and dirty invalidation while skipping ordinary/post-send callbacks (T3-2)", async () => {
    const gate = createCatalogQuotaGate();
    const rpcLog: string[] = [];
    let visible = true;
    let failAccountsOnce = false;

    const refreshQuotaState = async () => {
      if (!visible) {
        gate.markDirty();
        return;
      }
      rpcLog.push("quota.list", "quota.list:gateway", "usage.quotaAccounts");
      const [q, gw, a] = await Promise.allSettled([
        Promise.resolve("ok"),
        Promise.resolve("ok"),
        failAccountsOnce ? Promise.reject(new Error("transient")) : Promise.resolve("ok"),
      ]);
      failAccountsOnce = false;
      if (!visible) {
        gate.markDirty();
        return;
      }
      if (q.status === "fulfilled" && gw.status === "fulfilled" && a.status === "fulfilled") {
        gate.onQuotaRefreshDispatched();
      } else {
        gate.markDirty();
      }
    };
    const refreshCatalog = async (opts: { includeQuota?: boolean } = {}) => {
      rpcLog.push("groups.list");
      if (gate.shouldRefreshQuota(opts.includeQuota)) {
        if (visible) {
          await refreshQuotaState();
        } else {
          gate.markDirty();
        }
      }
    };
    const refreshCatalogVoid = (opts?: { includeQuota?: boolean }) =>
      refreshCatalog({ includeQuota: Boolean(opts?.includeQuota) });

    const onOpenDataChanged = async (kind?: string) => {
      if (isQuotaRelevantOpenDataKind(kind)) gate.markDirty();
      if (visible) await refreshCatalog();
    };
    const onHarnessAccountsChanged = async () => {
      if (!visible) {
        gate.markDirty();
        return;
      }
      await refreshQuotaState();
    };
    const setVisible = async (next: boolean) => {
      const wasHidden = !visible;
      visible = next;
      if (next && wasHidden) await refreshCatalog();
    };

    // 1. Initial load refreshes catalog + quota once (including persisted gateway balances for CA-06).
    await refreshCatalog();
    assert.deepEqual(rpcLog, ["groups.list", "quota.list", "quota.list:gateway", "usage.quotaAccounts"]);
    rpcLog.length = 0;

    // 2. Ordinary secretary/relay send callback (refreshCatalogVoid()) & non-quota opendata ONLY call groups.list (0 quota RPCs).
    await refreshCatalogVoid();
    await refreshCatalogVoid();
    await onOpenDataChanged("workspace");
    await onOpenDataChanged("skill");
    assert.deepEqual(rpcLog, ["groups.list", "groups.list", "groups.list", "groups.list"]);
    rpcLog.length = 0;

    // 3. Explicit manual refresh button (includeQuota: true) refreshes catalog + all three quota RPCs.
    await refreshCatalogVoid({ includeQuota: true });
    assert.deepEqual(rpcLog, ["groups.list", "quota.list", "quota.list:gateway", "usage.quotaAccounts"]);
    rpcLog.length = 0;

    // 4. T3-3: Failed quota RPC keeps gate dirty so next refresh retries instead of locking stale cache.
    failAccountsOnce = true;
    await onHarnessAccountsChanged();
    assert.deepEqual(rpcLog, ["quota.list", "quota.list:gateway", "usage.quotaAccounts"]);
    rpcLog.length = 0;
    assert.equal(gate.shouldRefreshQuota(false), true);
    await refreshCatalog();
    assert.deepEqual(rpcLog, ["groups.list", "quota.list", "quota.list:gateway", "usage.quotaAccounts"]);
    rpcLog.length = 0;

    // 5. T3-3: Hidden mid-flight catalog completion fires 0 quota RPCs and preserves dirty for next visible entry.
    gate.markDirty();
    visible = false;
    await refreshCatalog();
    assert.deepEqual(rpcLog, ["groups.list"]);
    rpcLog.length = 0;
    assert.equal(gate.shouldRefreshQuota(false), true);

    await setVisible(true);
    assert.deepEqual(rpcLog, ["groups.list", "quota.list", "quota.list:gateway", "usage.quotaAccounts"]);
    rpcLog.length = 0;

    // 6. Returning visible with no quota invalidation fires 0 quota RPCs.
    await setVisible(false);
    await setVisible(true);
    assert.deepEqual(rpcLog, ["groups.list"]);
  });

  it("wires App.tsx and explicit manual refresh buttons cleanly without forcing quota on ordinary callbacks (T3-2/T3-3/CA-06)", () => {
    const appSrc = readFileSync(join(UI_SRC_DIR, "App.tsx"), "utf8");
    assert.ok(appSrc.includes("const quotaGateRef = useRef(createCatalogQuotaGate());"));
    assert.ok(appSrc.includes("if (quotaGateRef.current.shouldRefreshQuota(includeQuota))"));
    assert.ok(appSrc.includes("if (viewVisibleRef.current) {\n                refreshQuotaState();\n              } else {\n                quotaGateRef.current.markDirty();\n              }"));
    assert.ok(appSrc.includes("const next = await refreshCatalog({ includeQuota: Boolean(options?.includeQuota) });"));
    assert.ok(appSrc.includes("Promise.allSettled(["));
    assert.ok(appSrc.includes('bridge.invoke<QuotaListResult>("quota.list", { scope: "gateway" })'));
    assert.ok(
      appSrc.includes('quotaRes.status === "fulfilled" &&') &&
        appSrc.includes('gatewayQuotaRes.status === "fulfilled" &&') &&
        appSrc.includes('accountsRes.status === "fulfilled"'),
    );
    assert.ok(appSrc.includes("quotaGateRef.current.onQuotaRefreshDispatched();"));

    const groupsPageSrc = readFileSync(join(UI_SRC_DIR, "GroupsConfigPage.tsx"), "utf8");
    const secViewSrc = readFileSync(join(UI_SRC_DIR, "SecretaryView.tsx"), "utf8");
    const relayViewSrc = readFileSync(join(UI_SRC_DIR, "RelayWorkspaceView.tsx"), "utf8");
    const wsDataSrc = readFileSync(join(UI_SRC_DIR, "useWorkspaceData.ts"), "utf8");
    assert.ok(groupsPageSrc.includes("onRefreshCatalog({ includeQuota: true })"));
    assert.ok(secViewSrc.includes("onRefreshList({ includeQuota: true })"));
    assert.ok(relayViewSrc.includes("onRefreshCatalog({ includeQuota: true })"));
    assert.ok(wsDataSrc.includes("onRefreshCatalog({ includeQuota: true })"));
  });
});
