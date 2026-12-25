import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire, register } from "node:module";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import type { SessionListPaneProps } from "./GroupListPane.js";
import type { RelayRowContext } from "./RelayTimeline.js";
import type { QuotaSnapshotMap } from "./v21-widgets.js";
import type {
  RelayEvent,
  RelayThreadDetailResponse,
  RelayThreadSummary,
  StandardIdentityItem,
} from "./types.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = here.includes(".test-dist") ? resolve(here, "..", "..", "..") : resolve(here, "..", "..");
const uiSrcDir = join(repoRoot, "ui", "src");

let hooksRegistered = false;
function ensureUnifiedReact(): void {
  if (hooksRegistered) return;
  hooksRegistered = true;
  const req = createRequire(import.meta.url);
  const resolvedMap: Record<string, string> = {
    react: pathToFileURL(req.resolve("react")).href,
    "react/jsx-runtime": pathToFileURL(req.resolve("react/jsx-runtime")).href,
    "react/jsx-dev-runtime": pathToFileURL(req.resolve("react/jsx-dev-runtime")).href,
    "react-dom": pathToFileURL(req.resolve("react-dom")).href,
    "react-dom/server": pathToFileURL(req.resolve("react-dom/server")).href,
  };
  const loaderSource = `
    const resolvedMap = ${JSON.stringify(resolvedMap)};
    export async function resolve(specifier, context, nextResolve) {
      if (Object.prototype.hasOwnProperty.call(resolvedMap, specifier)) {
        return { url: resolvedMap[specifier], shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  `;
  register(`data:text/javascript;base64,${Buffer.from(loaderSource).toString("base64")}`);
}

interface LoadedExternalUi {
  i18n: typeof import("@hikoo-core/ai-weaver-ui").i18n;
  SessionListPane: typeof import("./GroupListPane.js").SessionListPane;
  RelayTimeline: typeof import("./RelayTimeline.js").RelayTimeline;
  WrittenIdentityContext: typeof import("./v21-widgets.js").WrittenIdentityContext;
  relayListKey: typeof import("./types.js").relayListKey;
  relaySelection: typeof import("./types.js").relaySelection;
}

let loadedPromise: Promise<LoadedExternalUi> | undefined;

function loadUi(): Promise<LoadedExternalUi> {
  if (loadedPromise) return loadedPromise;
  loadedPromise = (async () => {
    ensureUnifiedReact();
    const [{ i18n }, { SessionListPane }, { RelayTimeline }, { WrittenIdentityContext }, { relayListKey, relaySelection }] = await Promise.all([
      import("@hikoo-core/ai-weaver-ui"),
      import("./GroupListPane.js"),
      import("./RelayTimeline.js"),
      import("./v21-widgets.js"),
      import("./types.js"),
      import("./i18n.js"),
    ]);
    return { i18n, SessionListPane, RelayTimeline, WrittenIdentityContext, relayListKey, relaySelection };
  })();
  return loadedPromise;
}

function makeIdentity(): StandardIdentityItem {
  return {
    id: "identity:dragon-sol",
    name: "大龙女",
    ref: { identity: "dragon-sol" },
    harnessId: "codex-cli",
    targetId: "codex",
    model: "gpt-5.4",
    issues: [],
  };
}

function makeQuotaMap(): QuotaSnapshotMap {
  const snap: UnifiedQuotaSnapshot = {
    scope: "harness",
    scopeId: "codex-cli",
    state: "ok",
    source: "adapter-query",
    checkedAt: new Date(Date.now() - 60_000).toISOString(),
    windows: [
      {
        key: "5h",
        label: "5h",
        usedPercent: 18,
        resetsAt: new Date(Date.now() + 5 * 3600_000).toISOString(),
      },
    ],
  };
  return new Map([["harness:codex-cli", snap]]);
}

function makeRelayThread(overrides: Partial<RelayThreadSummary> = {}): RelayThreadSummary {
  return {
    id: "t-1",
    workspaceId: "ws-indep",
    workspaceName: "独立沙箱",
    title: "手动接力任务",
    status: "idle",
    lastSeq: 2,
    currentIdentityRef: { identity: "dragon-sol" },
    createdAt: "2026-12-24T10:00:00.000Z",
    updatedAt: "2026-12-24T12:00:00.000Z",
    participantKeys: ["identity:dragon-sol"],
    ...overrides,
  };
}

function makePaneProps(overrides: Partial<SessionListPaneProps> = {}): SessionListPaneProps {
  return {
    groups: [],
    secretaries: [],
    relayThreads: [],
    cliGroups: [],
    cliSessions: [],
    identities: [makeIdentity()],
    idleAlerts: [],
    listPrefs: {
      pinned: [],
      archived: [],
      sectionOrder: ["secretary", "group", "relay", "cli", "external"],
    },
    selectedId: null,
    search: "",
    visible: true,
    busyKeys: new Set(),
    onSelectGroup: () => {},
    onSelectSecretary: () => {},
    onSelectRelay: () => {},
    onManageSecretaries: () => {},
    onCreateSecretary: () => {},
    onCreateGroup: () => {},
    onOpenSecretaryConfig: () => {},
    onOpenGroupConfig: () => {},
    onCreateRelay: () => {},
    onTogglePin: () => {},
    onToggleArchive: () => {},
    onReorderSections: () => {},
    onGroupLifecycle: () => {},
    onGroupAssignTask: () => {},
    onSecretaryQuickAction: () => {},
    onRelayStop: () => {},
    onRelayRename: () => {},
    onRelayDelete: () => {},
    ...overrides,
  };
}

function renderSidebar(
  ui: LoadedExternalUi,
  props: SessionListPaneProps,
  quotaMap: QuotaSnapshotMap = makeQuotaMap(),
): string {
  return renderToStaticMarkup(
    createElement(
      ui.WrittenIdentityContext.Provider,
      {
        value: {
          quotaMap,
          quotaAccounts: [],
          openQuickDerive: () => {},
          openScanHarness: () => {},
        },
      },
      createElement(ui.SessionListPane, props),
    ),
  );
}

function extractSectionHtml(html: string, sectionId: string): string {
  const marker = `data-section="${sectionId}"`;
  const start = html.indexOf(marker);
  assert.ok(start >= 0, `expected section ${sectionId} in rendered HTML`);
  const nextSection = html.indexOf("<section ", start + marker.length);
  return nextSection >= 0 ? html.slice(start, nextSection) : html.slice(start);
}

function extractCssBlocksBySelector(css: string, selectors: readonly string[]): string {
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < css.length) {
    const open = css.indexOf("{", cursor);
    if (open < 0) break;
    const prelude = css.slice(cursor, open).trim();
    let depth = 1;
    let i = open + 1;
    while (i < css.length && depth > 0) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") depth -= 1;
      i += 1;
    }
    const block = css.slice(cursor, i);
    if (selectors.some((sel) => prelude.includes(sel) || block.includes(sel))) {
      blocks.push(block);
    }
    cursor = i;
  }
  return blocks.join("\n");
}

describe("Wave 1 External Dispatch 5th section, source badges & 3-tier sidebar hierarchy", () => {
  it("keeps empty External Dispatch collapsed by default without a create button and splits external vs manual threads mutually exclusively", async () => {
    const ui = await loadUi();
    const prev = ui.i18n.get();
    try {
      ui.i18n.set("zh-CN");
      const manualThread = makeRelayThread({ id: "t-manual", title: "手动研究" });
      const emptyHtml = renderSidebar(ui, makePaneProps({ relayThreads: [manualThread] }));
      const emptyExtSection = extractSectionHtml(emptyHtml, "external");
      assert.match(emptyExtSection, /data-open="false"/, "empty external section must default collapsed");
      assert.match(emptyExtSection, /data-empty="true"/, "empty external section must carry data-empty");
      assert.doesNotMatch(emptyExtSection, /wsl-section-add-btn/, "external section must not render a create button");
      assert.match(emptyExtSection, /暂无外部客户端派发任务/);

      const extRunning = makeRelayThread({
        id: "t-ext-run",
        title: "外部代码审查",
        status: "active",
        activeTurnId: "turn-1",
        externalSource: { kind: "external-mcp", clientName: "Claude Desktop" },
      });
      const extApproval = makeRelayThread({
        id: "t-ext-wait",
        title: "外部待审批任务",
        status: "active",
        waitingApproval: true,
        externalSource: { kind: "external-mcp" },
      });

      const activeHtml = renderSidebar(
        ui,
        makePaneProps({
          relayThreads: [manualThread, extRunning, extApproval],
          selectedId: ui.relaySelection("ws-indep", "t-ext-run"),
        }),
      );
      const relaySection = extractSectionHtml(activeHtml, "relay");
      const extSection = extractSectionHtml(activeHtml, "external");

      // Mutual exclusivity: external threads never duplicate in relay section, manual thread never enters external section.
      assert.match(relaySection, /手动研究/);
      assert.doesNotMatch(relaySection, /外部代码审查/);
      assert.doesNotMatch(relaySection, /外部待审批任务/);

      assert.match(extSection, /data-open="true"/, "non-empty external section expands");
      assert.match(extSection, /外部代码审查/);
      assert.match(extSection, /外部待审批任务/);
      assert.doesNotMatch(extSection, /手动研究/);

      // External row shows client source, identity name, plain remaining quota text, and waiting approval alert badge.
      assert.match(extSection, /Claude Desktop · 大龙女 · 剩 82%/);
      assert.match(extSection, /待审批/);
      assert.match(extSection, /1 待审批/);
      assert.match(extSection, /data-selected="true"/);

      // Pinned and archived external threads route into pinned / archived using standard relay:<ws>:<tid> keys.
      const pinnedKey = ui.relayListKey("ws-indep", "t-ext-run");
      const archivedKey = ui.relayListKey("ws-indep", "t-ext-wait");
      const movedHtml = renderSidebar(
        ui,
        makePaneProps({
          relayThreads: [extRunning, extApproval],
          listPrefs: {
            pinned: [pinnedKey],
            archived: [archivedKey],
            sectionOrder: ["cli", "relay", "secretary", "group"] as unknown as SessionListPaneProps["listPrefs"] extends infer P
              ? P extends { sectionOrder?: infer O }
                ? O
                : never
              : never,
          },
        }),
      );
      const pinnedSection = extractSectionHtml(movedHtml, "pinned");
      const archivedSection = extractSectionHtml(movedHtml, "archived");
      const movedExtSection = extractSectionHtml(movedHtml, "external");
      assert.match(pinnedSection, /外部代码审查/);
      assert.match(archivedSection, /外部待审批任务/);
      assert.match(movedExtSection, /全部外部派发任务已在置顶或已归档中/);
      // Legacy 4-section custom order preserved with external appended last.
      assert.ok(movedHtml.indexOf('data-section="cli"') < movedHtml.indexOf('data-section="relay"'));
      assert.ok(movedHtml.indexOf('data-section="group"') < movedHtml.indexOf('data-section="external"'));
    } finally {
      ui.i18n.set(prev);
    }
  });

  it("renders English locale cleanly (including accessible action titles/aria-labels) and distinguishes external vs human bubbles without duplicate badges", async () => {
    const ui = await loadUi();
    const prev = ui.i18n.get();
    try {
      ui.i18n.set("en");
      const extThread = makeRelayThread({
        id: "t-en",
        workspaceName: "Sandbox",
        title: "Audit API Contract",
        status: "active",
        activeTurnId: "turn-en",
        currentIdentityRef: undefined,
        externalSource: { kind: "external-mcp", clientName: "Claude Code" },
      });
      const untitledArchived = makeRelayThread({
        id: "t-en-arch",
        workspaceName: "Sandbox",
        title: "",
        status: "idle",
        currentIdentityRef: undefined,
        externalSource: { kind: "external-mcp", clientName: "Claude Desktop" },
      });
      const pinnedKey = ui.relayListKey("ws-indep", "t-en");
      const archivedKey = ui.relayListKey("ws-indep", "t-en-arch");

      // M09: check active external row stop action, pinned badge, untitled fallback, and unarchive action in English.
      const enActiveSidebar = renderSidebar(ui, makePaneProps({ relayThreads: [extThread] }), new Map());
      const enExtSection = extractSectionHtml(enActiveSidebar, "external");
      assert.match(enExtSection, /External Dispatch/);
      assert.match(enExtSection, /Claude Code/);
      assert.match(enExtSection, /title="Stop current turn"/);
      assert.match(enExtSection, /aria-label="Stop current turn"/);
      assert.doesNotMatch(enExtSection, /[\u4e00-\u9fff]/, "English external section must not leak Chinese text or aria labels");

      const enPinnedArchivedSidebar = renderSidebar(
        ui,
        makePaneProps({
          relayThreads: [extThread, untitledArchived],
          listPrefs: {
            pinned: [pinnedKey],
            archived: [archivedKey],
            sectionOrder: ["secretary", "group", "relay", "cli", "external"],
          },
        }),
        new Map(),
      );
      const enPinned = extractSectionHtml(enPinnedArchivedSidebar, "pinned");
      const enArchived = extractSectionHtml(enPinnedArchivedSidebar, "archived");
      assert.match(enPinned, /title="Pinned"/);
      assert.match(enPinned, /aria-label="Pinned"/);
      assert.match(enArchived, /Untitled Relay/);
      assert.match(enArchived, /title="Unarchive"/);
      assert.match(enArchived, /aria-label="Unarchive"/);
      assert.doesNotMatch(enPinned, /[\u4e00-\u9fff]/);
      assert.doesNotMatch(enArchived, /[\u4e00-\u9fff]/);

      // UX-01 + B6: external bubbles have distinct class/styling; omitted clientName does not repeat "External" badge.
      const events: RelayEvent[] = [
        {
          seq: 1,
          ts: "2026-12-24T12:00:00.000Z",
          type: "user",
          text: "Please review the schema.",
          externalSource: { kind: "external-mcp", clientName: "Claude Desktop" },
        },
        {
          seq: 2,
          ts: "2026-12-24T12:01:00.000Z",
          type: "user",
          text: "Follow up from unnamed client.",
          externalSource: { kind: "external-mcp" },
        },
        {
          seq: 3,
          ts: "2026-12-24T12:02:00.000Z",
          type: "user",
          text: "Human follow-up inside Hikoo.",
        },
      ];
      const detail: RelayThreadDetailResponse = {
        meta: {
          specVersion: "1",
          id: "t-en",
          workspaceId: "ws-indep",
          title: "Audit API Contract",
          status: "idle",
          lastSeq: 3,
          participantSessions: {},
          externalSource: { kind: "external-mcp", clientName: "Claude Desktop" },
          createdAt: "2026-12-24T12:00:00.000Z",
          updatedAt: "2026-12-24T12:02:00.000Z",
        },
        workspaceName: "Sandbox",
        workspaceRootPath: "/tmp/sandbox",
        events,
        subagents: [],
      };
      const ctx: RelayRowContext = {
        threadTitle: "Audit API Contract",
        canReply: true,
        attachmentScope: { scope: "relay", workspaceId: "ws-indep", threadId: "t-en" },
        onAddQuote: () => {},
        onJumpToQuote: () => {},
        onForwardOpenChange: () => {},
        onForwarded: () => {},
        onFileLink: () => {},
        onExternalLink: () => {},
        onOpenLightbox: () => {},
        onStatus: () => {},
      };

      const timelineHtml = renderToStaticMarkup(
        createElement(ui.RelayTimeline, {
          detail,
          visibleEvents: events,
          renderedEvents: events,
          identities: [makeIdentity()],
          liveTurn: null,
          liveName: "Dragon",
          isRunning: false,
          sending: false,
          quoteFlashedId: null,
          openActionsMsgId: null,
          ctx,
          onOpenWorkspaceBranches: () => {},
          onStop: async () => {},
        }),
      );
      const articles = timelineHtml.match(/<article\b[\s\S]*?<\/article>/g) ?? [];
      assert.equal(articles.length, 3, "expected 3 rendered user messages");
      // Event 1: named external client -> distinct external class + Claude Desktop + External badge.
      assert.match(articles[0]!, /relay-msg-external-user/);
      assert.match(articles[0]!, /relay-external-user-bubble/);
      assert.match(articles[0]!, /relay-ext-author/);
      assert.match(articles[0]!, /Claude Desktop/);
      assert.match(articles[0]!, />External</);
      // Event 2: unnamed external client -> distinct external class + External Client, NO duplicate External badge.
      assert.match(articles[1]!, /relay-msg-external-user/);
      assert.match(articles[1]!, /External Client/);
      assert.doesNotMatch(articles[1]!, />External</, "omitted clientName must not repeat External badge");
      // Event 3: human follow-up -> standard user bubble, NOT external-styled.
      assert.doesNotMatch(articles[2]!, /relay-msg-external-user/);
      assert.doesNotMatch(articles[2]!, /relay-external-user-bubble/);
      assert.match(articles[2]!, />Me</);
      assert.doesNotMatch(timelineHtml, /外部客户端|外部派发/);
    } finally {
      ui.i18n.set(prev);
    }
  });

  it("enforces 3-tier sidebar visual rules, UX-03/04/05 invariants, and CSS selector-block discipline", async () => {
    const { createCompletionUnreadTracker } = await import("./completion-unread.js");
    const sidebarCss = await readFile(join(uiSrcDir, "styles", "sidebar-list.css"), "utf8");
    const mainCss = await readFile(join(uiSrcDir, "styles.css"), "utf8");
    const appSrc = await readFile(join(uiSrcDir, "App.tsx"), "utf8");

    assert.doesNotMatch(sidebarCss, /#[0-9a-fA-F]{3,8}\b/, "sidebar-list.css must not hardcode hex colors");
    assert.doesNotMatch(sidebarCss, /transition\s*:\s*all\b/i, "sidebar-list.css must not use transition: all");
    assert.match(sidebarCss, /\.wsl-section-head:hover \.wsl-section-reorder/, "sort controls must reveal on header hover");
    assert.match(sidebarCss, /\.wsl-section-head:focus-within \.wsl-section-reorder/, "sort controls must reveal on keyboard focus-within");
    assert.match(sidebarCss, /\.wsl-ws-children::before/, "workspace tree guide line must exist");
    assert.match(sidebarCss, /\.wsl-sublist::before/, "expandable sub-item tree guide line must exist");
    assert.match(sidebarCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.wsl-section-reorder/);
    assert.match(sidebarCss, /:root\[data-sp-reduced-motion="true"\][\s\S]*\.wsl-section-reorder/);

    // UX-04: .wsl-section-reorder uses right-edge overlay inside .wsl-section-main without max-width clipping.
    const reorderCss = extractCssBlocksBySelector(sidebarCss, [".wsl-section-main", ".wsl-section-reorder"]);
    assert.ok(reorderCss.length > 0);
    assert.doesNotMatch(reorderCss, /max-width:\s*0\b/, "reorder controls must not animate max-width:0 and shift titles");
    assert.doesNotMatch(reorderCss, /overflow:\s*hidden\b/, "reorder controls must not clip arrows via overflow:hidden");

    // B6 + UX-01 + UX-05: selector-block extraction (no magic byte slices) verifies external & narrow-header CSS.
    const extAndHeaderCss = extractCssBlocksBySelector(mainCss, [
      ".relay-external-chip",
      ".relay-msg-external-user",
      ".relay-external-user-bubble",
      ".relay-ext-author",
      ".relay-identity-status-group",
      ".relay-narrow-policy-chip",
    ]);
    assert.ok(extAndHeaderCss.includes(".relay-external-chip"));
    assert.ok(extAndHeaderCss.includes(".relay-external-user-bubble"));
    assert.ok(extAndHeaderCss.includes(".relay-identity-status-group"));
    assert.ok(extAndHeaderCss.includes(".relay-narrow-policy-chip"));
    assert.doesNotMatch(extAndHeaderCss, /#[0-9a-fA-F]{3,8}\b/, "new relay CSS must not hardcode hex colors");
    assert.doesNotMatch(extAndHeaderCss, /transition\s*:\s*all\b/i, "new relay CSS must not use transition: all");

    // UX-03: occluded window (documentHidden: true) -> live external thread arrives unread -> explicit user selection
    // clears documentHidden & read cursor immediately, and subsequent follow-up replies stay read.
    const tracker = createCompletionUnreadTracker({
      storage: null,
      initialContext: { viewVisible: true, activeSection: "chat", selectedId: null, documentHidden: true, detailVisible: true },
    });
    tracker.syncCatalog({ relayThreads: [{ workspaceId: "ws-1", id: "old", lastCompletedSeq: 2 }] }, { loaded: true });
    let snap = tracker.syncCatalog(
      {
        relayThreads: [
          { workspaceId: "ws-1", id: "old", lastCompletedSeq: 2 },
          { workspaceId: "ws-1", id: "live-ext", lastCompletedSeq: 2 },
        ],
      },
      { loaded: true },
    );
    assert.equal(snap.unreadKeys.has("relay:ws-1:live-ext"), true);
    snap = tracker.selectSession("__relay__:ws-1:live-ext", {
      viewVisible: true,
      activeSection: "chat",
      detailVisible: true,
      documentHidden: false,
    });
    assert.equal(snap.unreadKeys.has("relay:ws-1:live-ext"), false);
    snap = tracker.syncCatalog(
      {
        relayThreads: [
          { workspaceId: "ws-1", id: "old", lastCompletedSeq: 2 },
          { workspaceId: "ws-1", id: "live-ext", lastCompletedSeq: 4 },
        ],
      },
      { loaded: true },
    );
    assert.equal(snap.unreadKeys.has("relay:ws-1:live-ext"), false, "follow-up reply in opened external thread must stay read");
    assert.match(appSrc, /const effectiveHidden = viewVisibleRef\.current \? false : Boolean\(documentHiddenRef\.current\)/);
  });
});
