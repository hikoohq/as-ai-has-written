import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { buildTopMentionBadges } from "./chat-mentions.js";
import { t } from "./i18n.js";
import { SECRETARY_ACTION_TITLES_EN, secretaryActionTitle } from "./secretary-action-titles.js";
import {
  pickFallbackSecretaryId,
  reconcileChatSecretarySelection,
  reconcileSecretaryPageSelection,
  resolveRemovedSecretaryIds,
} from "./secretary-convergence.js";
import { resolveSecretaryDispatchOnly } from "./SecretaryApprovalModeField.js";
import { useSecretaryDetailLoader } from "./SecretaryDetailEditor.js";
import { createChatRefreshRunner } from "./chat-refresh.js";
import { shouldRefreshSecretaryForQuotaEvent } from "./secretary-refresh.js";
import {
  applyAllowNonLeadSecretaryContact,
  groupAllowsNonLeadSecretaryContact,
  resolveSecretaryPermissions,
  type SecretaryApprovalMode,
  type SecretaryPermissions,
  type SecretaryStateResponse,
} from "./types.js";
import { isSecretaryNotFoundError } from "./written-errors.js";

const REQUIRED_NEW_AND_FIXED_ACTIONS = [
  "secretary.list",
  "secretary.get",
  "secretary.nativeSessions.list",
  "secretary.chat.list",
  "secretary.setUserTags",
  "secretary.dispatch",
  "secretary.create",
  "secretary.configure",
  "secretary.setChief",
  "secretary.delete",
  "secretary.start",
  "secretary.stop",
  "secretary.interrupt",
  "secretary.session.reset",
  "secretary.session.rotate",
  "secretary.session.attach",
  "secretary.session.detach",
  "secretary.fallback.apply",
  "secretary.fallback.restore",
  "listPrefs.setMany",
  "listPrefs.archiveCompleted",
  "workspaces.quickCreate",
  "workspaces.setArchived",
  "groups.setLifecycle",
  "groups.boundaryApprovals.list",
  "groups.boundaryApprovals.decide",
  "members.stopAll",
  "members.fallback.apply",
  "members.fallback.restore",
  "members.quota.refresh",
  "members.context",
  "chat.list",
  "docs.list",
  "docs.read",
  "idle.dismiss",
  "templates.setUserTags",
  "relay.updatePolicy",
] as const;

describe("secretary governance UI titles & bilingual i18n (AC-1.5)", () => {
  it("U1: exposes readable English and Chinese titles for all newly added chief governance actions", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("en");
      for (const action of REQUIRED_NEW_AND_FIXED_ACTIONS) {
        const title = SECRETARY_ACTION_TITLES_EN[action];
        assert.equal(typeof title, "string", `Missing English title for ${action}`);
        assert.ok(title.trim().length > 0 && title !== action, `Invalid English title for ${action}`);
        assert.equal(secretaryActionTitle(action, "中文兜底"), title);
      }
      assert.equal(SECRETARY_ACTION_TITLES_EN["relay.updatePolicy"], "Update Relay Thread Settings");
      assert.equal(SECRETARY_ACTION_TITLES_EN["secretary.dispatch"], "Dispatch Task to Secretary");
      assert.equal(SECRETARY_ACTION_TITLES_EN["secretary.chat.list"], "Read Secretary Chat Progress");
      assert.equal(SECRETARY_ACTION_TITLES_EN["groups.boundaryApprovals.list"], "List Boundary Access Requests");
      assert.equal(SECRETARY_ACTION_TITLES_EN["groups.boundaryApprovals.decide"], "Approve or Reject Boundary Access Request");
      assert.equal(SECRETARY_ACTION_TITLES_EN["feedback.submit"], "Submit Product Feedback / Issue");
      assert.equal(secretaryActionTitle("feedback.submit", "提交产品反馈 / Issue"), "Submit Product Feedback / Issue");
      assert.equal(SECRETARY_ACTION_TITLES_EN["shell.openExternal"], "Open Webpage in Default Browser");
      assert.equal(secretaryActionTitle("shell.openExternal", "在默认浏览器打开网页"), "Open Webpage in Default Browser");
      assert.equal("relay.subagent.transcript" in SECRETARY_ACTION_TITLES_EN, false);
      assert.equal("relay.subagent.stop" in SECRETARY_ACTION_TITLES_EN, false);
      assert.equal("relay.subagent.cleanupWorktree" in SECRETARY_ACTION_TITLES_EN, false);
      i18n.set("zh-CN");
      assert.equal(secretaryActionTitle("feedback.submit", "提交产品反馈 / Issue"), "提交产品反馈 / Issue");
      assert.equal(secretaryActionTitle("shell.openExternal", "在默认浏览器打开网页"), "在默认浏览器打开网页");
      assert.equal(secretaryActionTitle("secretary.delete", "删除秘书"), "删除秘书");
      assert.equal(secretaryActionTitle("secretary.configure", "修改秘书配置"), "修改秘书配置");
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("U3: differentiates chief governance and scoped secretary lock copy in both zh-CN and en", () => {
    const keys = [
      "written.sec.perms.chiefNote",
      "written.sec.perms.lockNote",
      "written.sec.perms.confirmAllText",
      "written.sec.chief.confirmText",
      "written.sec.chief.confirmTextNoPrev",
      "written.sec.chief.scopedNote",
      "written.sec.domain.selfAndPreferences.title",
      "written.sec.domain.selfAndPreferences.sub",
      "written.sec.domain.selfAndPreferences.tip",
      "written.sec.domain.selfAndPreferences.scopedTip",
      "written.sec.approval.selfDeletedDone",
      "written.sec.approvalMode.auto-all.hint",
      "written.sec.approvalMode.auto-all.chiefHint",
      "written.sec.approvalMode.warnText",
      "written.sec.approvalMode.chiefWarnText",
      "written.sec.approvalMode.confirmText",
      "written.sec.approvalMode.chiefConfirmText",
      "written.sec.createGuideChief",
    ] as const;
    const prevLocale = i18n.get();
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        for (const key of keys) {
          const rendered = t(key, "__MISSING__", { name: "Aster", prev: "Beryl" });
          assert.notEqual(rendered, "__MISSING__", `Missing ${locale} entry for ${key}`);
          assert.ok(rendered.trim().length > 0, `Empty ${locale} entry for ${key}`);
          assert.ok(!rendered.includes("{name}") && !rendered.includes("{prev}"), `Unresolved placeholder in ${locale} ${key}`);
        }
        assert.notEqual(
          t("written.sec.perms.chiefNote", ""),
          t("written.sec.perms.lockNote", ""),
        );
        assert.notEqual(
          t("written.sec.approvalMode.chiefWarnText", ""),
          t("written.sec.approvalMode.warnText", ""),
        );
        assert.equal(t("written.sec.approvalMode.auto-all.hint", "").includes("Vault 密文"), false);
        const browserTipPattern = locale === "zh-CN" ? /默认浏览器.*打开网页/ : /default browser/i;
        assert.match(t("written.sec.domain.selfAndPreferences.tip", ""), browserTipPattern);
        assert.match(t("written.sec.domain.selfAndPreferences.scopedTip", ""), browserTipPattern);
        // N02: auto-all copy explicitly discloses the mandatory manual approval exception for billing-sensitive gateway writes.
        const autoAllKeys = [
          "written.sec.perms.confirmAllText",
          "written.sec.approvalMode.auto-all.hint",
          "written.sec.approvalMode.auto-all.chiefHint",
          "written.sec.approval.hintAutoAllQueue",
        ] as const;
        for (const k of autoAllKeys) {
          const text = t(k, "__MISSING__");
          assert.notEqual(text, "__MISSING__", `Missing ${locale} entry for ${k}`);
          assert.match(
            text,
            locale === "zh-CN" ? /涉钱网关.*人工审批|涉钱网关.*手动确认/ : /billing-sensitive gateway.*(?:manual approval|confirmation)/i,
            `${locale} ${k} must disclose billing-sensitive gateway manual approval exception`,
          );
        }
      }
    } finally {
      i18n.set(prevLocale);
    }
  });
  it("U4: resolves secretary dispatchOnly with default true and provides bilingual zh-CN and en copy", () => {
    assert.equal(resolveSecretaryDispatchOnly(null), true);
    assert.equal(resolveSecretaryDispatchOnly(undefined), true);
    assert.equal(resolveSecretaryDispatchOnly({}), true);
    assert.equal(resolveSecretaryDispatchOnly({ dispatchOnly: undefined }), true);
    assert.equal(resolveSecretaryDispatchOnly({ dispatchOnly: true }), true);
    assert.equal(resolveSecretaryDispatchOnly({ dispatchOnly: false }), false);

    const prevLocale = i18n.get();
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        const title = t("written.sec.dispatchOnly.title", "__MISSING__");
        const sub = t("written.sec.dispatchOnly.sub", "__MISSING__");
        const subEdit = t("written.sec.dispatchOnly.subEdit", "__MISSING__");
        assert.notEqual(title, "__MISSING__", `Missing ${locale} title`);
        assert.notEqual(sub, "__MISSING__", `Missing ${locale} sub`);
        assert.notEqual(subEdit, "__MISSING__", `Missing ${locale} subEdit`);
        assert.ok(title.trim().length > 0 && sub.trim().length > 0 && subEdit.trim().length > 0);
        assert.notEqual(subEdit, sub, `Edit copy in ${locale} should include session rebuild hint`);
        assert.equal(sub.includes("默认开启"), false);
        assert.equal(subEdit.includes("默认开启"), false);
      }
    } finally {
      i18n.set(prevLocale);
    }
  });
});

describe("secretary deletion convergence & error detection (AC-1.5)", () => {
  it("U2: detects structured and nested SECRETARY_NOT_FOUND errors accurately", () => {
    assert.equal(isSecretaryNotFoundError({ code: "NOT_FOUND", details: { code: "SECRETARY_NOT_FOUND" } }), true);
    assert.equal(isSecretaryNotFoundError({ code: "SECRETARY_NOT_FOUND" }), true);
    assert.equal(isSecretaryNotFoundError({ cause: { details: { code: "SECRETARY_NOT_FOUND" } } }), true);
    assert.equal(isSecretaryNotFoundError({ code: "NOT_FOUND", details: { code: "MEMBER_NOT_FOUND" } }), false);
    assert.equal(isSecretaryNotFoundError(new Error("network failed")), false);
    assert.equal(isSecretaryNotFoundError(null), false);
  });

  it("U2: converges selection to new chief on handoff-delete and to fallback/empty state when last secretary is removed", () => {
    const remaining = [
      { id: "sec-c", isChief: false },
      { id: "sec-b", isChief: true },
    ];
    // Secretary page keeps existing selection, or prefers the new chief when deleted.
    assert.equal(reconcileSecretaryPageSelection("sec-c", remaining), "sec-c");
    assert.equal(reconcileSecretaryPageSelection("sec-deleted", remaining), "sec-b");
    assert.equal(reconcileSecretaryPageSelection("sec-deleted", []), null);

    // Chat workbench prefers active new chief, falls back to other active secretary, then general fallback / null.
    assert.equal(
      reconcileChatSecretarySelection("__secretary__:sec-deleted", remaining, new Set(), () => "ws-1"),
      "__secretary__:sec-b",
    );
    assert.equal(
      reconcileChatSecretarySelection("__secretary__:sec-deleted", remaining, new Set(["secretary:sec-b"]), () => "ws-1"),
      "__secretary__:sec-c",
    );
    assert.equal(
      reconcileChatSecretarySelection("__secretary__:sec-deleted", [], new Set(), () => "ws-1"),
      "ws-1",
    );
    assert.equal(
      reconcileChatSecretarySelection("__secretary__:sec-deleted", [], new Set(), () => null),
      null,
    );

    assert.equal(pickFallbackSecretaryId(remaining, new Set(["secretary:sec-b"])), "sec-c");
    assert.equal(pickFallbackSecretaryId([], new Set()), null);
    assert.deepEqual(resolveRemovedSecretaryIds(["sec-a", "sec-b"], [{ id: "sec-b" }]), ["sec-a"]);
    assert.deepEqual(resolveRemovedSecretaryIds(["sec-solo"], []), ["sec-solo"]);
  });
});

describe("group non-lead secretary contact switch & CC pill formatting (1B-U1)", () => {
  it("1B-U1: defaults allowNonLeadSecretaryContact to false and persists only true values cleanly", () => {
    assert.equal(groupAllowsNonLeadSecretaryContact(null), false);
    assert.equal(groupAllowsNonLeadSecretaryContact(undefined), false);
    assert.equal(groupAllowsNonLeadSecretaryContact({}), false);
    assert.equal(groupAllowsNonLeadSecretaryContact({ allowNonLeadSecretaryContact: false }), false);
    assert.equal(groupAllowsNonLeadSecretaryContact({ allowNonLeadSecretaryContact: true }), true);

    const base: { name: string; allowNonLeadSecretaryContact?: boolean } = { name: "Alpha" };
    const enabledPayload = applyAllowNonLeadSecretaryContact(base, true);
    assert.equal(enabledPayload.allowNonLeadSecretaryContact, true);
    assert.equal(Object.hasOwn(base, "allowNonLeadSecretaryContact"), false);

    const disabledPayload = applyAllowNonLeadSecretaryContact(enabledPayload, false);
    assert.equal(Object.hasOwn(disabledPayload, "allowNonLeadSecretaryContact"), false);
    assert.equal(disabledPayload.allowNonLeadSecretaryContact, undefined);
  });

  it("1B-U1: formats member cc and xSecretaryCc labels with friendly secretary names and fallback", () => {
    const memberNames = new Map([
      ["lead", "组长"],
      ["dev1", "后端小龙"],
    ]);
    const secretaryNames = new Map([
      ["default", "秘书猫猫"],
      ["deputy", "副秘小鲸"],
    ]);

    const combined = buildTopMentionBadges({
      isSystem: false,
      hasParts: false,
      mentions: ["dev1", "dev1", "unknown-id"],
      secretaryMentions: ["default", "default", "ghost-sec"],
      memberNames,
      secretaryNames,
      secretaryFallback: "秘书",
    });
    assert.deepEqual(
      combined.map((item) => [item.kind, item.label, item.title]),
      [
        ["member", "后端小龙", "@dev1"],
        ["member", "unknown-id", "@unknown-id"],
        ["secretary", "秘书猫猫", "@秘书猫猫 (@secretary:default)"],
        ["secretary", "秘书", "@秘书 (@secretary:ghost-sec)"],
      ],
    );

    const secretaryOnly = buildTopMentionBadges({
      isSystem: false,
      hasParts: false,
      secretaryMentions: ["deputy"],
      memberNames,
      secretaryNames,
      secretaryFallback: "Secretary",
    });
    assert.deepEqual(
      secretaryOnly.map((item) => [item.kind, item.label]),
      [["secretary", "副秘小鲸"]],
    );

    assert.equal(
      buildTopMentionBadges({
        isSystem: false,
        hasParts: false,
        memberNames,
        secretaryNames,
        secretaryFallback: "秘书",
      }).length,
      0,
    );
  });

  it("1B-U1: provides complete bilingual zh-CN and en copy for the toggle and CC pill", () => {
    const prevLocale = i18n.get();
    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        const title = t("written.groups.allowNonLeadSecretaryContact.title", "__MISSING__");
        const sub = t("written.groups.allowNonLeadSecretaryContact.sub", "__MISSING__");
        const ccLabel = t("written.chat.ccLabel", "__MISSING__", { targets: "Aster" });
        assert.notEqual(title, "__MISSING__");
        assert.notEqual(sub, "__MISSING__");
        assert.notEqual(ccLabel, "__MISSING__");
        assert.ok(title.trim().length > 0 && sub.trim().length > 0);
        assert.ok(ccLabel.includes("Aster") && !ccLabel.includes("{targets}"));
      }
    } finally {
      i18n.set(prevLocale);
    }
  });
});

function createMinimalReactContainer() {
  class StubIFrame {}
  const makeNode = (tag: string) => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    style: {},
    childNodes: [] as unknown[],
    appendChild(c: unknown) { this.childNodes.push(c); return c; },
    removeChild(c: unknown) { return c; },
    insertBefore(c: unknown) { this.childNodes.push(c); return c; },
    addEventListener() {},
    removeEventListener() {},
    ownerDocument: null as unknown,
  });
  const doc = {
    nodeType: 9,
    activeElement: null,
    defaultView: { HTMLIFrameElement: StubIFrame },
    addEventListener() {},
    removeEventListener() {},
    createElement: makeNode,
    createTextNode: (v: string) => ({ nodeType: 3, nodeValue: v }),
    createComment: (v: string) => ({ nodeType: 8, nodeValue: v }),
  };
  const container = makeNode("div");
  container.ownerDocument = doc;
  return { doc, container, StubIFrame };
}

describe("secretary detail editor draft stability on parent re-render (M1)", () => {
  it("M1: preserves edited name, permissions, approvalMode, SOUL and active subTab when parent re-renders with inline onDeleted", async () => {
    const prevGlobals = {
      act: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
      doc: (globalThis as Record<string, unknown>).document,
      win: (globalThis as Record<string, unknown>).window,
      iframe: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    };
    const { doc, container, StubIFrame } = createMinimalReactContainer();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as Record<string, unknown>).document = doc;
    (globalThis as Record<string, unknown>).window = globalThis;
    (globalThis as Record<string, unknown>).HTMLIFrameElement = StubIFrame;

    const states: Record<string, SecretaryStateResponse> = {
      "sec-1": {
        config: {
          id: "sec-1",
          name: "首位秘书长",
          bio: "",
          enabled: true,
          approvalMode: "manual",
          permissions: {
            selfAndPreferences: true,
            groupOperations: true,
            knowledgeAndArchive: true,
            workspaceAndRepos: false,
            aiInfraAndTooling: false,
            channelsAndPlugins: false,
          },
        } as SecretaryStateResponse["config"],
        soul: "初始人格",
        memory: "",
      } as SecretaryStateResponse,
      "sec-2": {
        config: {
          id: "sec-2",
          name: "普通秘书",
          bio: "次级",
          enabled: false,
          approvalMode: "auto-routine",
        } as SecretaryStateResponse["config"],
        soul: "次级人格",
        memory: "",
      } as SecretaryStateResponse,
    };

    const fetchedIds: string[] = [];
    let failNotFound = false;
    const bridge = {
      invoke: async <T,>(_method: string, args?: Record<string, unknown>): Promise<T> => {
        const id = String(args?.secretaryId ?? "");
        fetchedIds.push(id);
        if (failNotFound) throw { code: "NOT_FOUND", details: { code: "SECRETARY_NOT_FOUND" } };
        return states[id] as T;
      },
    };

    type HarnessApi = {
      setName: (v: string) => void;
      setApprovalMode: (v: SecretaryApprovalMode) => void;
      toggleWorkspacePerm: () => void;
      setSubTab: (v: "basic" | "persona") => void;
      setSoul: (v: string) => void;
      switchSecretary: (id: string) => void;
      triggerRefresh: () => void;
      snapshot: () => {
        name: string;
        approvalMode: SecretaryApprovalMode;
        workspaceAndRepos: boolean;
        soul: string;
        subTab: "basic" | "persona";
        canSave: boolean;
        parentDirty: boolean;
        parentRenders: number;
      };
    };

    let api!: HarnessApi;
    const deletedEvents: string[] = [];

    function EditorChild({
      secretaryId,
      refreshSignal,
      onDirtyChange,
      onDeleted,
      parentDirty,
      parentRenders,
      onSwitch,
      onRefresh,
    }: {
      secretaryId: string;
      refreshSignal: number;
      onDirtyChange: (dirty: boolean) => void;
      onDeleted: (id: string) => void;
      parentDirty: boolean;
      parentRenders: number;
      onSwitch: (id: string) => void;
      onRefresh: () => void;
    }) {
      const [server, setServer] = useState<SecretaryStateResponse | null>(null);
      const [subTab, setSubTab] = useState<"basic" | "persona">("basic");
      const [name, setName] = useState("");
      const [approvalMode, setApprovalMode] = useState<SecretaryApprovalMode>("manual");
      const [permissions, setPermissions] = useState<SecretaryPermissions>(() => resolveSecretaryPermissions(null));
      const [soul, setSoul] = useState("");
      const hydratedIdRef = useRef<string | null>(null);
      const nameDirtyRef = useRef(false);
      const permsDirtyRef = useRef(false);
      const soulDirtyRef = useRef(false);

      useSecretaryDetailLoader({
        bridge,
        secretaryId,
        refreshSignal,
        onHydrateReset: () => {
          hydratedIdRef.current = null;
          setSubTab("basic");
        },
        onLoaded: (next, opts) => {
          setServer(next);
          const same = hydratedIdRef.current === secretaryId;
          if (opts.hydrate || !same) {
            hydratedIdRef.current = secretaryId;
            setName(next.config.name ?? "");
            setApprovalMode(next.config.approvalMode ?? "manual");
            setPermissions(resolveSecretaryPermissions(next.config));
            setSoul(next.soul ?? "");
          } else {
            if (!nameDirtyRef.current) setName(next.config.name ?? "");
            if (!permsDirtyRef.current) {
              setApprovalMode(next.config.approvalMode ?? "manual");
              setPermissions(resolveSecretaryPermissions(next.config));
            }
            if (!soulDirtyRef.current) setSoul(next.soul ?? "");
          }
        },
        onDeleted,
      });

      const isHydrated = Boolean(server && hydratedIdRef.current === secretaryId);
      const nameDirty = isHydrated && name !== (server?.config.name ?? "");
      const permsDirty =
        isHydrated &&
        (approvalMode !== (server?.config.approvalMode ?? "manual") ||
          permissions.workspaceAndRepos !== resolveSecretaryPermissions(server?.config).workspaceAndRepos);
      const soulDirty = isHydrated && soul !== (server?.soul ?? "");
      nameDirtyRef.current = nameDirty;
      permsDirtyRef.current = permsDirty;
      soulDirtyRef.current = soulDirty;
      const dirty = nameDirty || permsDirty || soulDirty;

      useEffect(() => {
        onDirtyChange(dirty);
      }, [dirty, onDirtyChange]);

      api = {
        setName,
        setApprovalMode,
        toggleWorkspacePerm: () => setPermissions((p) => ({ ...p, workspaceAndRepos: !p.workspaceAndRepos })),
        setSubTab,
        setSoul,
        switchSecretary: onSwitch,
        triggerRefresh: onRefresh,
        snapshot: () => ({
          name,
          approvalMode,
          workspaceAndRepos: permissions.workspaceAndRepos,
          soul,
          subTab,
          canSave: dirty,
          parentDirty,
          parentRenders,
        }),
      };
      return null;
    }

    function ParentHost() {
      const [secretaryId, setSecretaryId] = useState("sec-1");
      // Opening the editor after earlier background updates must still hydrate once.
      const [refreshSignal, setRefreshSignal] = useState(3);
      const [editorDirty, setEditorDirty] = useState(false);
      const rendersRef = useRef(0);
      rendersRef.current += 1;
      return React.createElement(EditorChild, {
        secretaryId,
        refreshSignal,
        parentDirty: editorDirty,
        parentRenders: rendersRef.current,
        onDirtyChange: setEditorDirty,
        // Intentionally inline to verify M1 stays immune even if a caller passes a fresh closure on every render.
        onDeleted: (deletedId: string) => {
          deletedEvents.push(`${deletedId}@r${rendersRef.current}`);
        },
        onSwitch: setSecretaryId,
        onRefresh: () => setRefreshSignal((n) => n + 1),
      });
    }

    const root = createRoot(container as unknown as Element);
    try {
      await React.act(async () => {
        root.render(React.createElement(ParentHost));
      });
      assert.deepEqual(fetchedIds, ["sec-1"]);
      assert.equal(api.snapshot().name, "首位秘书长");
      assert.equal(api.snapshot().canSave, false);

      // Edit fields + switch tab; triggers parent setEditorDirty(true) re-render with a fresh inline onDeleted.
      await React.act(async () => {
        api.setName("修改后秘书长");
        api.setApprovalMode("auto-routine");
        api.toggleWorkspacePerm();
        api.setSubTab("persona");
        api.setSoul("修改后的人格设定");
      });

      const afterEdit = api.snapshot();
      assert.equal(afterEdit.parentDirty, true);
      assert.ok(afterEdit.parentRenders >= 2, "Parent must re-render when editor turns dirty");
      assert.deepEqual(fetchedIds, ["sec-1"], "Parent re-render must NOT re-trigger hydrate secretary.get");
      assert.equal(afterEdit.name, "修改后秘书长");
      assert.equal(afterEdit.approvalMode, "auto-routine");
      assert.equal(afterEdit.workspaceAndRepos, true);
      assert.equal(afterEdit.subTab, "persona");
      assert.equal(afterEdit.soul, "修改后的人格设定");
      assert.equal(afterEdit.canSave, true);

      // Switching secretaryId MUST trigger fresh hydrate and reset subTab to basic.
      await React.act(async () => {
        api.switchSecretary("sec-2");
      });
      assert.deepEqual(fetchedIds, ["sec-1", "sec-2"]);
      assert.equal(api.snapshot().name, "普通秘书");
      assert.equal(api.snapshot().subTab, "basic");
      assert.equal(api.snapshot().canSave, false);

      // Refresh returning SECRETARY_NOT_FOUND invokes the latest inline onDeleted closure once.
      failNotFound = true;
      await React.act(async () => {
        api.triggerRefresh();
      });
      assert.equal(deletedEvents.length, 1);
      assert.ok(deletedEvents[0].startsWith("sec-2@r"));
    } finally {
      await React.act(async () => {
        root.unmount();
      });
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevGlobals.act;
      (globalThis as Record<string, unknown>).document = prevGlobals.doc;
      (globalThis as Record<string, unknown>).window = prevGlobals.win;
      (globalThis as Record<string, unknown>).HTMLIFrameElement = prevGlobals.iframe;
    }
  });
});

describe("secretary view quota filtering and single-flight refresh (P0-3b)", () => {
  it("filters quota.changed by secretary scope, bucket, fallback scopes, and loaded secretary guard", () => {
    const identities = [
      { id: "identity:primary-ag", ref: { identity: "primary-ag" }, name: "AG", harnessId: "antigravity", issues: [] },
      { id: "identity:backup-gw", ref: { identity: "backup-gw" }, name: "GW", gateway: "gw-backup", issues: [] },
      { id: "identity:origin-acc", ref: { identity: "origin-acc" }, name: "ACC", accountId: "acc-origin", issues: [] },
    ];
    const state: Pick<SecretaryStateResponse, "config" | "quota" | "quotaScope"> = {
      config: {
        id: "sec-1",
        enabled: true,
        identity: "primary-ag",
        fallbackOrigin: { identity: "origin-acc" },
        fallbackIdentities: ["backup-gw"],
      },
      quotaScope: { scope: "harness", id: "antigravity", bucket: "gemini" },
    };

    // Unscoped/global events always refresh; scoped events respect the loaded-secretary guard (including A->B switch).
    assert.equal(shouldRefreshSecretaryForQuotaEvent({ full: true }, null, null, "sec-1", identities), true);
    assert.equal(shouldRefreshSecretaryForQuotaEvent({ identityChanged: true }, null, null, "sec-1", identities), true);
    assert.equal(shouldRefreshSecretaryForQuotaEvent({ cleared: true }, null, null, "sec-1", identities), true);
    assert.equal(
      shouldRefreshSecretaryForQuotaEvent({ scope: "harness", scopeId: "antigravity", bucket: "gemini" }, null, null, "sec-1", identities),
      false,
    );
    assert.equal(
      shouldRefreshSecretaryForQuotaEvent({ scope: "harness", scopeId: "antigravity", bucket: "gemini" }, state, "sec-1", "sec-2", identities),
      false,
    );

    // Current scope + bucket match vs mismatch; fallbackOrigin & fallbackIdentities match; unrelated scope ignored.
    assert.equal(
      shouldRefreshSecretaryForQuotaEvent({ scope: "harness", scopeId: "antigravity", bucket: "gemini" }, state, "sec-1", "sec-1", identities),
      true,
    );
    assert.equal(
      shouldRefreshSecretaryForQuotaEvent({ scope: "harness", scopeId: "antigravity" }, state, "sec-1", "sec-1", identities),
      true,
    );
    assert.equal(
      shouldRefreshSecretaryForQuotaEvent({ scope: "harness", scopeId: "antigravity", bucket: "claude" }, state, "sec-1", "sec-1", identities),
      false,
    );
    assert.equal(
      shouldRefreshSecretaryForQuotaEvent({ scope: "account", scopeId: "acc-origin" }, state, "sec-1", "sec-1", identities),
      true,
    );
    assert.equal(
      shouldRefreshSecretaryForQuotaEvent({ scope: "gateway", scopeId: "gw-backup" }, state, "sec-1", "sec-1", identities),
      true,
    );
    assert.equal(
      shouldRefreshSecretaryForQuotaEvent({ scope: "gateway", scopeId: "gw-unrelated" }, state, "sec-1", "sec-1", identities),
      false,
    );
  });

  it("coalesces concurrent refreshes per secretary into one trailing rerun and unblocks secretary switches", async () => {
    const runner = createChatRefreshRunner();
    const starts: Array<{ id: string; silent: boolean }> = [];
    const gates: Array<() => void> = [];
    const startTask = (id: string) => (opts: { silent: boolean }) =>
      new Promise<void>((resolve) => {
        starts.push({ id, silent: opts.silent });
        gates.push(resolve);
      });

    // 4 concurrent calls on sec-1 -> 1 active + 1 trailing with merged silent=false.
    const p1 = runner.run("sec-1", { silent: true }, startTask("sec-1"));
    const p2 = runner.run("sec-1", { silent: true }, startTask("sec-1"));
    const p3 = runner.run("sec-1", { silent: false }, startTask("sec-1"));
    const p4 = runner.run("sec-1", { silent: true }, startTask("sec-1"));
    assert.deepEqual(starts, [{ id: "sec-1", silent: true }]);

    gates.shift()!();
    await p1;
    assert.deepEqual(starts, [
      { id: "sec-1", silent: true },
      { id: "sec-1", silent: false },
    ]);

    // Switching to sec-2 immediately runs sec-2 without waiting for sec-1's trailing pass.
    const pSec2 = runner.run("sec-2", { silent: false }, startTask("sec-2"));
    assert.deepEqual(starts, [
      { id: "sec-1", silent: true },
      { id: "sec-1", silent: false },
      { id: "sec-2", silent: false },
    ]);

    gates.shift()!();
    gates.shift()!();
    await Promise.all([p2, p3, p4, pSec2]);
  });

  it("coalesces concurrent non-hydrate useSecretaryDetailLoader refreshes into single-flight + at most 1 trailing call", async () => {
    const prevGlobals = {
      act: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
      doc: (globalThis as Record<string, unknown>).document,
      win: (globalThis as Record<string, unknown>).window,
      iframe: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    };
    const { doc, container, StubIFrame } = createMinimalReactContainer();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as Record<string, unknown>).document = doc;
    (globalThis as Record<string, unknown>).window = globalThis;
    (globalThis as Record<string, unknown>).HTMLIFrameElement = StubIFrame;

    const resolvers: Array<(next: SecretaryStateResponse) => void> = [];
    const loadedNames: string[] = [];
    const bridge = {
      invoke: async <T = unknown,>(method: string) => {
        assert.equal(method, "secretary.get");
        return new Promise<T>((resolve) => {
          resolvers.push((next) => resolve(next as T));
        });
      },
    };
    const makeResp = (name: string): SecretaryStateResponse => ({
      config: { id: "sec-1", name, enabled: true, identity: "id-1" } as SecretaryStateResponse["config"],
      session: { state: "idle", sessionId: "s1", warnings: [], busy: false, capabilities: { interrupt: false } },
      chat: [],
      hasMore: false,
      oldestSeq: null,
      approvals: [],
      pendingApprovals: 0,
      managedGroupIds: [],
      soul: "",
      memory: "",
    });

    let loadDetailApi: ((opts?: { hydrate?: boolean }) => Promise<void>) | null = null;
    function Harness() {
      const { loadDetail } = useSecretaryDetailLoader({
        bridge,
        secretaryId: "sec-1",
        refreshSignal: 0,
        onHydrateReset: () => {},
        onLoaded: (next) => {
          loadedNames.push(next.config.name ?? "");
        },
        onDeleted: () => {},
      });
      loadDetailApi = loadDetail;
      return null;
    }

    const root = createRoot(container as unknown as Element);
    try {
      await React.act(async () => {
        root.render(React.createElement(Harness));
      });
      // Initial hydrate starts 1 in-flight request.
      assert.equal(resolvers.length, 1);

      // 3 concurrent non-hydrate calls while in-flight must NOT fire additional concurrent RPCs.
      await React.act(async () => {
        void loadDetailApi!();
        void loadDetailApi!();
        void loadDetailApi!();
      });
      assert.equal(resolvers.length, 1);

      // Settling the initial request triggers exactly 1 trailing refresh.
      await React.act(async () => {
        resolvers.shift()!(makeResp("v1"));
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.equal(resolvers.length, 1);
      assert.deepEqual(loadedNames, ["v1"]);

      // Settling the trailing refresh completes with zero extra follow-up RPCs.
      await React.act(async () => {
        resolvers.shift()!(makeResp("v2"));
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.equal(resolvers.length, 0);
      assert.deepEqual(loadedNames, ["v1", "v2"]);
    } finally {
      await React.act(async () => {
        root.unmount();
      });
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevGlobals.act;
      (globalThis as Record<string, unknown>).document = prevGlobals.doc;
      (globalThis as Record<string, unknown>).window = prevGlobals.win;
      (globalThis as Record<string, unknown>).HTMLIFrameElement = prevGlobals.iframe;
    }
  });

  it("invalidates stale pre-save secretary.get reads so late responses cannot revert committed edits even if trailing read fails", async () => {
    const prevGlobals = {
      act: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
      doc: (globalThis as Record<string, unknown>).document,
      win: (globalThis as Record<string, unknown>).window,
      iframe: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    };
    const { doc, container, StubIFrame } = createMinimalReactContainer();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as Record<string, unknown>).document = doc;
    (globalThis as Record<string, unknown>).window = globalThis;
    (globalThis as Record<string, unknown>).HTMLIFrameElement = StubIFrame;

    const pending: Array<{ resolve: (v: SecretaryStateResponse) => void; reject: (e: Error) => void }> = [];
    const loadedNames: string[] = [];
    const bridge = {
      invoke: async <T = unknown>() =>
        new Promise<T>((resolve, reject) => {
          pending.push({ resolve: (v) => resolve(v as T), reject });
        }),
    };
    const makeResp = (name: string): SecretaryStateResponse => ({
      config: { id: "sec-1", name, enabled: true, identity: "id-1" } as SecretaryStateResponse["config"],
      session: { state: "idle", sessionId: "s1", warnings: [], busy: false, capabilities: { interrupt: false } },
      chat: [],
      hasMore: false,
      oldestSeq: null,
      approvals: [],
      pendingApprovals: 0,
      managedGroupIds: [],
      soul: "",
      memory: "",
    });

    let api!: { loadDetail: () => Promise<void>; invalidateReads: () => void };
    function Harness() {
      const loader = useSecretaryDetailLoader({
        bridge,
        secretaryId: "sec-1",
        refreshSignal: 0,
        onHydrateReset: () => {},
        onLoaded: (next) => { loadedNames.push(next.config.name ?? ""); },
        onDeleted: () => {},
      });
      api = { loadDetail: () => loader.loadDetail(), invalidateReads: loader.invalidateReads };
      return null;
    }

    const root = createRoot(container as unknown as Element);
    try {
      await React.act(async () => { root.render(React.createElement(Harness)); });
      assert.equal(pending.length, 1); // Read A started before save

      // Post-save secretaryChanged queues while Read A is still in-flight, then save commits B & invalidates Read A.
      await React.act(async () => {
        void api.loadDetail();
        api.invalidateReads();
      });
      // Invalidation immediately launches a fresh post-save Read B instead of staying blocked on stale Read A.
      assert.equal(pending.length, 2);

      // Late pre-save Read A arrives -> must be ignored completely!
      await React.act(async () => {
        pending[0]!.resolve(makeResp("stale-A"));
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.deepEqual(loadedNames, []);

      // Post-save trailing Read B fails -> committed state is still untouched (never reverted to stale-A).
      await React.act(async () => {
        pending[1]!.reject(new Error("transient read failure"));
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.deepEqual(loadedNames, []);
    } finally {
      await React.act(async () => { root.unmount(); });
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevGlobals.act;
      (globalThis as Record<string, unknown>).document = prevGlobals.doc;
      (globalThis as Record<string, unknown>).window = prevGlobals.win;
      (globalThis as Record<string, unknown>).HTMLIFrameElement = prevGlobals.iframe;
    }
  });
});
