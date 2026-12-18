import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import {
  buildNavigateToLocalIdentityPayload,
  formatIdentityDisplayName,
  resolveLocalIdentityTarget,
} from "./identity-jump.js";

describe("identity-jump", () => {
  const catalog = [
    { ref: { identity: "neko" }, name: "猫猫", default: false },
    { ref: { identity: "saintess" }, name: "大圣女", default: false },
    { ref: { harness: "codex" }, name: "Codex CLI", default: true },
  ];

  it("resolves existing local derived identities and base harnesses, and returns null when unbound or missing", () => {
    assert.deepEqual(resolveLocalIdentityTarget("identity:neko", catalog), {
      itemId: "neko",
      name: "猫猫",
      kind: "identity",
    });
    assert.deepEqual(resolveLocalIdentityTarget("saintess", catalog), {
      itemId: "saintess",
      name: "大圣女",
      kind: "identity",
    });
    assert.deepEqual(resolveLocalIdentityTarget("harness:codex", catalog), {
      itemId: "codex",
      name: "Codex CLI",
      kind: "harness",
    });
    assert.deepEqual(resolveLocalIdentityTarget({ identity: "neko" }, catalog), {
      itemId: "neko",
      name: "猫猫",
      kind: "identity",
    });
    assert.equal(resolveLocalIdentityTarget("identity:missing-id", catalog), null);
    assert.equal(resolveLocalIdentityTarget("harness:missing-engine", catalog), null);
    assert.equal(resolveLocalIdentityTarget("", catalog), null);
    assert.equal(resolveLocalIdentityTarget(null, catalog), null);
  });

  it("builds shell.navigate payloads with tab=identities and returnPageId", () => {
    assert.deepEqual(buildNavigateToLocalIdentityPayload("neko", "written-templates"), {
      pageId: "plugin-hikoo-path-of-ai",
      tab: "identities",
      itemId: "neko",
      returnPageId: "written-templates",
    });
    assert.deepEqual(buildNavigateToLocalIdentityPayload("saintess", "written-secretary"), {
      pageId: "plugin-hikoo-path-of-ai",
      tab: "identities",
      itemId: "saintess",
      returnPageId: "written-secretary",
    });
  });

  it("localizes trailing native default suffix cleanly in English and Chinese", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(formatIdentityDisplayName("Codex CLI · 本机原生"), "Codex CLI · 本机原生");
      assert.equal(formatIdentityDisplayName("Codex (Desktop / CLI) · 本机原生"), "Codex · 本机原生");
      i18n.set("en");
      assert.equal(formatIdentityDisplayName("Codex CLI · 本机原生"), "Codex CLI · Local native");
      assert.equal(formatIdentityDisplayName("Claude (Desktop / CLI) · 本机原生（默认）"), "Claude · Local native");
      assert.equal(formatIdentityDisplayName("前端精修猫猫"), "前端精修猫猫");
    } finally {
      i18n.set(prev);
    }
  });
});
