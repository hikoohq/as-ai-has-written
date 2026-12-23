import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { reuseUnchanged, reuseUnchangedCatalog, sameExceptHandlers } from "./reuse-unchanged.js";
import type { CatalogResponse } from "./types.js";

const copy = <T,>(value: T): T => structuredClone(value);

describe("reuseUnchanged", () => {
  const rows = [
    { id: "a", text: "1", tags: ["x"] },
    { id: "b", text: "2", tags: [] as string[] },
    { id: "c", text: "3", tags: ["y"] },
  ];

  it("returns the previous array when a re-read brings the same content", () => {
    assert.equal(reuseUnchanged(rows, copy(rows), (r) => r.id), rows);
  });

  it("replaces only the changed row and keeps the others by reference", () => {
    const next = copy(rows);
    next[1].text = "changed";
    const merged = reuseUnchanged(rows, next, (r) => r.id);
    assert.notEqual(merged, rows);
    assert.equal(merged[0], rows[0]);
    assert.deepEqual(merged[1], { id: "b", text: "changed", tags: [] });
    assert.equal(merged[2], rows[2]);
  });

  it("follows additions, removals and a new order", () => {
    const next = copy([rows[2], rows[0], { id: "d", text: "4", tags: [] }]);
    const merged = reuseUnchanged(rows, next, (r) => r.id);
    assert.deepEqual(merged.map((r) => r.id), ["c", "a", "d"]);
    assert.equal(merged[0], rows[2]);
    assert.equal(merged[1], rows[0]);
    assert.equal(reuseUnchanged(rows, copy(rows.slice(0, 2)), (r) => r.id).length, 2);
  });
});

describe("reuseUnchangedCatalog", () => {
  const catalog = {
    groups: [{ workspaceId: "ws1", name: "一" }, { workspaceId: "ws2", name: "二" }],
    workspaces: [{ id: "ws1" }],
    identities: [{ ref: { identity: "i1" }, name: "工程师" }],
    issues: [],
    secretaries: [{ id: "s1", metrics: { contextUsed: 1 } }, { id: "s2" }],
    relayThreads: [{ workspaceId: "ws1", id: "t1", title: "接力" }],
    cliGroups: [],
    listPrefs: { pinned: ["ws1"] },
  } as unknown as CatalogResponse;

  it("returns the shown catalog itself when nothing changed", () => {
    assert.equal(reuseUnchangedCatalog(catalog, copy(catalog)), catalog);
  });

  it("keeps every part that did not change", () => {
    const next = copy(catalog);
    next.secretaries![0].metrics = { contextUsed: 2 } as never;
    const merged = reuseUnchangedCatalog(catalog, next);
    assert.notEqual(merged, catalog);
    assert.equal(merged.groups, catalog.groups);
    assert.equal(merged.identities, catalog.identities);
    assert.equal(merged.relayThreads, catalog.relayThreads);
    assert.equal(merged.listPrefs, catalog.listPrefs);
    assert.equal(merged.secretaries![1], catalog.secretaries![1]);
    assert.deepEqual(merged.secretaries![0], next.secretaries![0]);
  });

  it("drops a part the new catalog no longer has", () => {
    const next = copy(catalog);
    delete next.listPrefs;
    const merged = reuseUnchangedCatalog(catalog, next);
    assert.notEqual(merged, catalog);
    assert.equal(merged.listPrefs, undefined);
  });
});

describe("sameExceptHandlers", () => {
  it("ignores new closures but notices every visible difference", () => {
    const entry = (summary: string, count = 1) => ({
      summary,
      menu: [{ id: "pin", onSelect: () => summary }],
      progress: { done: count },
      onSelect: () => count,
    });
    assert.equal(sameExceptHandlers(entry("a"), entry("a")), true);
    assert.equal(sameExceptHandlers(entry("a"), entry("b")), false);
    assert.equal(sameExceptHandlers(entry("a", 1), entry("a", 2)), false);
    assert.equal(sameExceptHandlers({ onToggle: () => 1 }, { onToggle: undefined }), false);
    assert.equal(sameExceptHandlers({ a: 1 }, { a: 1, b: undefined }), false);
    assert.equal(sameExceptHandlers([1, 2], [1, 2, 3]), false);
  });
});
