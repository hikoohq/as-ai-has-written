import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  buildInlineMentionTargets,
  buildTopMentionBadges,
  findInlineMentionMatches,
  stripLeadingMentionPrefix,
} from "./chat-mentions.js";

const MEMBERS = new Map<string, string>([
  ["whale-lead", "项目组负责中肥鱼"],
  ["arch", "架构猫猫"],
  ["t1", "方向一"],
  ["t1-lead", "方向一负责猫猫"],
  ["t1-lead-2", "方向一备选"],
  ["deputy", "副手成员"],
  ["blank-name", "   "],
]);

const SECRETARIES = new Map<string, string>([
  ["primary", "主秘书小樱"],
  ["deputy", "副秘书小枫"],
]);

describe("buildTopMentionBadges", () => {
  it("merges member and secretary mentions with namespace-separated dedupe and raw ID titles", () => {
    const badges = buildTopMentionBadges({
      isSystem: false,
      hasParts: false,
      mentions: ["whale-lead", "deputy", "whale-lead", "blank-name", "removed-id"],
      secretaryMentions: ["primary", "deputy", "primary", "unnamed-sec"],
      memberNames: MEMBERS,
      secretaryNames: SECRETARIES,
      secretaryFallback: "秘书",
    });

    assert.deepEqual(badges, [
      { kind: "member", key: "m:whale-lead", id: "whale-lead", label: "项目组负责中肥鱼", title: "@whale-lead" },
      { kind: "member", key: "m:deputy", id: "deputy", label: "副手成员", title: "@deputy" },
      { kind: "member", key: "m:blank-name", id: "blank-name", label: "blank-name", title: "@blank-name" },
      { kind: "member", key: "m:removed-id", id: "removed-id", label: "removed-id", title: "@removed-id" },
      { kind: "secretary", key: "s:primary", id: "primary", label: "主秘书小樱", title: "@主秘书小樱 (@secretary:primary)" },
      { kind: "secretary", key: "s:deputy", id: "deputy", label: "副秘书小枫", title: "@副秘书小枫 (@secretary:deputy)" },
      { kind: "secretary", key: "s:unnamed-sec", id: "unnamed-sec", label: "秘书", title: "@秘书 (@secretary:unnamed-sec)" },
    ]);
  });

  it("excludes all top pills for system messages and omits member pills for parted messages", () => {
    const systemBadges = buildTopMentionBadges({
      isSystem: true,
      hasParts: false,
      mentions: ["whale-lead"],
      secretaryMentions: ["primary"],
      memberNames: MEMBERS,
      secretaryNames: SECRETARIES,
      secretaryFallback: "秘书",
    });
    assert.deepEqual(systemBadges, []);

    const partedBadges = buildTopMentionBadges({
      isSystem: false,
      hasParts: true,
      mentions: ["whale-lead", "arch"],
      secretaryMentions: ["primary"],
      memberNames: MEMBERS,
      secretaryNames: SECRETARIES,
      secretaryFallback: "秘书",
    });
    assert.deepEqual(partedBadges, [
      { kind: "secretary", key: "s:primary", id: "primary", label: "主秘书小樱", title: "@主秘书小樱 (@secretary:primary)" },
    ]);
  });
});

describe("stripLeadingMentionPrefix", () => {
  it("strips covered bracketed and bare mention prefixes while preserving Markdown", () => {
    assert.equal(
      stripLeadingMentionPrefix("[@t1-lead] 新增量开工，请落地。", ["t1-lead"]),
      "新增量开工，请落地。",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@whale-lead @arch] **Gate 4 PASS**", ["whale-lead", "arch"]),
      "**Gate 4 PASS**",
    );
    assert.equal(
      stripLeadingMentionPrefix("【@whale-lead、@arch】：\n## 标题\n- 项 1", ["whale-lead", "arch"]),
      "## 标题\n- 项 1",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@whale-lead][@arch] 联调通过", ["whale-lead", "arch"]),
      "联调通过",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@whale-lead] [Gate 4] 通过", ["whale-lead"]),
      "[Gate 4] 通过",
    );
    assert.equal(
      stripLeadingMentionPrefix("@whale-lead, @arch：请复核", ["whale-lead", "arch"]),
      "请复核",
    );
    assert.equal(
      stripLeadingMentionPrefix("@whale-lead   \n    indented code()", ["whale-lead"]),
      "    indented code()",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@whale-lead]\n\n## 标题", ["whale-lead"]),
      "\n## 标题",
    );
    assert.equal(
      stripLeadingMentionPrefix("@whale-lead @hikoo-core/ai-weaver-ui 需要构建", ["whale-lead"]),
      "@hikoo-core/ai-weaver-ui 需要构建",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@whale-lead] [@arch](https://example.com) 说明", ["whale-lead"]),
      "[@arch](https://example.com) 说明",
    );
  });

  it("validates secretary tokens against xSecretaryMentions without namespace confusion", () => {
    assert.equal(
      stripLeadingMentionPrefix("[@secretary] **交付完成**", [], ["primary"]),
      "**交付完成**",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@secretary:primary] 汇报进度", [], ["primary"]),
      "汇报进度",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@whale-lead @secretary] 同步完成", ["whale-lead"], ["primary"]),
      "同步完成",
    );
    // Uncovered secretary tokens must NOT be stripped
    assert.equal(
      stripLeadingMentionPrefix("[@secretary] 汇报进度", ["whale-lead"], []),
      "[@secretary] 汇报进度",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@secretary:deputy] 汇报进度", [], ["primary"]),
      "[@secretary:deputy] 汇报进度",
    );
    // Same-name member vs secretary namespace isolation
    assert.equal(
      stripLeadingMentionPrefix("[@secretary:deputy] 汇报", ["deputy"], []),
      "[@secretary:deputy] 汇报",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@deputy] 汇报", [], ["deputy"]),
      "[@deputy] 汇报",
    );
  });

  it("refuses to strip partial coverage, empty remainders, Markdown links, or non-mention paths", () => {
    assert.equal(
      stripLeadingMentionPrefix("[@whale-lead @arch] 请看", ["whale-lead"]),
      "[@whale-lead @arch] 请看",
    );
    assert.equal(
      stripLeadingMentionPrefix("@whale-lead @arch 请看", ["whale-lead"]),
      "@whale-lead @arch 请看",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@whale-lead]   \n  ", ["whale-lead"]),
      "[@whale-lead]   \n  ",
    );
    assert.equal(
      stripLeadingMentionPrefix("@whale-lead", ["whale-lead"]),
      "@whale-lead",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@whale-lead](https://example.com) 说明", ["whale-lead"]),
      "[@whale-lead](https://example.com) 说明",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@whale-lead][ref] 说明", ["whale-lead"]),
      "[@whale-lead][ref] 说明",
    );
    assert.equal(
      stripLeadingMentionPrefix("[@whale-lead 负责总控] 说明", ["whale-lead"]),
      "[@whale-lead 负责总控] 说明",
    );
    assert.equal(
      stripLeadingMentionPrefix("@whale-lead/repo 说明", ["whale-lead"]),
      "@whale-lead/repo 说明",
    );
    assert.equal(
      stripLeadingMentionPrefix("@whale-lead.com 说明", ["whale-lead"]),
      "@whale-lead.com 说明",
    );
    assert.equal(
      stripLeadingMentionPrefix("@@whale-lead 说明", ["whale-lead"]),
      "@@whale-lead 说明",
    );
  });
});

describe("buildInlineMentionTargets & findInlineMentionMatches", () => {
  const targets = buildInlineMentionTargets({
    memberNames: MEMBERS,
    secretaryNames: SECRETARIES,
    primarySecretaryId: "primary",
    coSecretaryIds: ["deputy"],
    secretaryFallback: "秘书",
  });

  it("matches longest IDs first and separates member/secretary namespaces cleanly", () => {
    const text = "请@t1-lead和 @t1-lead-2、@t1、@deputy、@secretary:deputy 以及 @secretary 复核";
    const spans = findInlineMentionMatches(text, targets);
    assert.deepEqual(
      spans.map((s) => ({ raw: text.slice(s.start, s.end), label: s.label, title: s.title, isSecretary: s.isSecretary })),
      [
        { raw: "@t1-lead", label: "方向一负责猫猫", title: "@t1-lead", isSecretary: false },
        { raw: "@t1-lead-2", label: "方向一备选", title: "@t1-lead-2", isSecretary: false },
        { raw: "@t1", label: "方向一", title: "@t1", isSecretary: false },
        { raw: "@deputy", label: "副手成员", title: "@deputy", isSecretary: false },
        { raw: "@secretary:deputy", label: "副秘书小枫", title: "@secretary:deputy", isSecretary: true },
        { raw: "@secretary", label: "主秘书小樱", title: "@secretary", isSecretary: true },
      ],
    );
  });

  it("enforces strict left and right boundaries against emails, URLs, scoped packages, and double-at", () => {
    const text =
      "邮箱 user@arch.com a+b@arch 链接 https://x.com/@arch 路径 a\\@arch 双符 @@arch " +
      "包名 @arch/pkg @arch\\win 域名 @arch.com 扩展 @arch.0 后缀 @arch-2 @arch_2 @arch2 " +
      "未绑定 @secretary:ghost 合法句末 @arch. 合法冒号 @secretary: ok 合法中文请@arch查看";
    const spans = findInlineMentionMatches(text, targets);
    assert.deepEqual(
      spans.map((s) => ({ raw: text.slice(s.start, s.end), label: s.label, title: s.title })),
      [
        { raw: "@arch", label: "架构猫猫", title: "@arch" },
        { raw: "@secretary", label: "主秘书小樱", title: "@secretary" },
        { raw: "@arch", label: "架构猫猫", title: "@arch" },
      ],
    );
  });

  it("respects outer slice boundaries and leaves unbound secretary tokens untouched", () => {
    const text = "docs/spec.md@arch 和 @arch";
    const spansAfterDoc = findInlineMentionMatches(text, targets, "docs/spec.md".length, text.length);
    assert.deepEqual(
      spansAfterDoc.map((s) => ({ start: s.start, raw: text.slice(s.start, s.end) })),
      [{ start: text.lastIndexOf("@arch"), raw: "@arch" }],
    );

    const unboundTargets = buildInlineMentionTargets({
      memberNames: new Map([["arch", "架构猫猫"]]),
      secretaryNames: SECRETARIES,
      secretaryFallback: "秘书",
    });
    const unboundSpans = findInlineMentionMatches("通知 @secretary 和 @secretary:primary 及 @arch", unboundTargets);
    assert.deepEqual(
      unboundSpans.map((s) => s.title),
      ["@arch"],
    );
  });
});
