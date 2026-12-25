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
  const now = Date.now();
  const snap: UnifiedQuotaSnapshot = {
    scope: "harness",
    scopeId: "codex-cli",
    state: "ok",
    source: "adapter-query",
    checkedAt: new Date(now).toISOString(),
    windows: [
      {
        key: "5h",
        label: "5h",
        usedPercent: 18,
        resetsAt: new Date(now + 5 * 3600_000).toISOString(),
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

  it("renders unified single-indicator sidebar badges with zero .wsl-unread-dot, top-right dual-avatar anchor, and neutral interrupted rows (v0.1.8 Tasks 1/2/4/5)", async () => {
    const ui = await loadUi();
    const { GroupBoundaryBanner } = await import("./GroupBoundaryBanner.js");
    const { SecretaryChatList } = await import("./SecretaryChatList.js");
    const sidebarCss = await readFile(join(uiSrcDir, "styles", "sidebar-list.css"), "utf8");
    const pendingCss = await readFile(join(uiSrcDir, "styles", "pending-queue.css"), "utf8");

    // Task 4 + B-1 + UX-01/02/03/04 CSS gates: zero .wsl-unread-dot, zero #hex, zero transition:all,
    // all --sp-radius-pill with 999px fallback, unread dot with official --sp-gold fallback,
    // Day pending pill uses high-contrast --sp-tone-waiting-ink & Night uses --sp-tone-waiting,
    // and boundary banner .sp-status wraps cleanly on 390px screens.
    assert.doesNotMatch(sidebarCss, /\.wsl-unread-dot\b/, "sidebar-list.css must remove .wsl-unread-dot");
    assert.doesNotMatch(sidebarCss, /#[0-9a-fA-F]{3,8}\b/, "sidebar-list.css must not hardcode hex colors");
    assert.doesNotMatch(sidebarCss, /transition\s*:\s*all\b/i, "sidebar-list.css must not use transition: all");
    assert.doesNotMatch(sidebarCss, /var\(--sp-radius-pill\)/, "sidebar-list.css must provide 999px fallback for --sp-radius-pill");
    assert.match(sidebarCss, /\.wsl-dot\[data-indicator="pending"\][\s\S]*border-radius:\s*var\(--sp-radius-pill,\s*999px\)/);
    assert.match(sidebarCss, /\.wsl-dot\[data-indicator="pending"\][\s\S]*background:\s*var\(--sp-tone-waiting-ink\)/);
    assert.match(sidebarCss, /:root\[data-sp-theme="night"\][\s\S]*\.wsl-dot\[data-indicator="pending"\][\s\S]*background:\s*var\(--sp-tone-waiting\)/);
    assert.match(sidebarCss, /\.wsl-dot\[data-indicator="unread"\] \.wsl-dot-core[\s\S]*background:\s*var\(--sp-accent,\s*var\(--sp-gold\)\)/);
    assert.match(sidebarCss, /\.wsl-avatar-wrap\.has-fallback-origin \.wsl-dot\.wsl-dot--corner[\s\S]*top:\s*-4px/);
    assert.doesNotMatch(sidebarCss, /\.wsl-dot\[data-state=/, "SessionRow .wsl-dot must not retain conflicting generic [data-state] cascade rules");
    assert.match(pendingCss, /\.written-boundary-head \.sp-status[\s\S]*white-space:\s*normal/);

    const noop = () => undefined;
    const prev = ui.i18n.get();
    try {
      ui.i18n.set("zh-CN");
      const baseSec = {
        isChief: false,
        enabled: true,
        configured: true,
        pendingSetup: false,
        userTags: [],
        hasSoul: false,
        hasMemory: false,
        approvalMode: "manual" as const,
        autonomousGroupControl: false,
        channelBindings: 0,
        channelCount: 0,
        autoStart: false,
        permissions: {
          selfAndPreferences: true,
          groupOperations: true,
          knowledgeAndArchive: true,
          workspaceAndRepos: false,
          aiInfraAndTooling: false,
          channelsAndPlugins: false,
        },
        patrolEnabled: false,
        patrolIntervalMinutes: 30,
        busy: false,
        groupCount: 0,
      };
      const html = renderSidebar(
        ui,
        makePaneProps({
          groups: [
            {
              workspaceId: "ws-pending",
              name: "权限审批组",
              rootPath: "/tmp/ws-pending",
              members: 2,
              lifecycle: "active",
              runningCount: 1,
              pendingBoundaryApprovals: 2,
              lastCompletedSeq: 5,
            },
            {
              workspaceId: "ws-mixed-pending",
              name: "混合待处理组",
              rootPath: "/tmp/ws-mixed",
              members: 2,
              lifecycle: "active",
              runningCount: 0,
              pendingBoundaryApprovals: 2,
              lastCompletedSeq: 4,
            },
            {
              workspaceId: "ws-unread-working",
              name: "未读工作中组",
              rootPath: "/tmp/ws-unread",
              members: 2,
              lifecycle: "active",
              runningCount: 1,
              pendingBoundaryApprovals: 0,
              lastCompletedSeq: 8,
            },
          ],
          idleAlerts: [
            {
              workspaceId: "ws-mixed-pending",
              groupName: "混合待处理组",
              escalatedId: "idle-mixed",
              escalateMinutes: 15,
              escalatedAt: Date.now(),
              summary: "等待处理",
            },
          ],
          secretaries: [
            {
              ...baseSec,
              id: "sec-err-and-pending",
              name: "异常且待审批秘书",
              state: "error",
              pendingApprovals: 2,
              pendingQuestions: 1,
              groupCount: 1,
            },
            {
              ...baseSec,
              id: "sec-pending-fallback",
              name: "双头像待处理秘书",
              state: "idle",
              pendingApprovals: 1,
              pendingQuestions: 2,
              fallbackOrigin: { identity: "orig" },
            },
          ],
          relayThreads: [
            makeRelayThread({
              id: "rel-ask",
              workspaceId: "ws-pending",
              workspaceName: "权限审批组",
              title: "提问中接力",
              status: "active",
              waitingApproval: true,
              pendingQuestions: 2,
            }),
          ],
          identities: [],
          unreadKeys: new Set(["secretary:sec-err-and-pending", "group:ws-pending", "group:ws-unread-working"]),
        }),
        new Map(),
      );

      // Zero legacy .wsl-unread-dot anywhere in rendered sidebar.
      assert.equal((html.match(/wsl-unread-dot/g) ?? []).length, 0, "rendered sidebar must contain zero .wsl-unread-dot");
      // Strictly 1 .wsl-dot per session row (6 rows rendered), and NO .wsl-dot carries conflicting data-state/data-alert-kind (B-1 + B-7).
      assert.equal((html.match(/class="wsl-row(?:"|\s)/g) ?? []).length, 6);
      const rowDots = html.match(/<span class="wsl-dot(?:\s+wsl-dot--corner)?"[^>]*>/g) ?? [];
      assert.equal(rowDots.length, 6);
      for (const dotTag of rowDots) {
        assert.match(dotTag, /data-indicator="/);
        assert.doesNotMatch(dotTag, /data-state=|data-alert-kind=/, `SessionRow .wsl-dot must not carry conflicting state attrs: ${dotTag}`);
      }

      // Error beats pending + unread on sec-err-and-pending, AND summary shows 会话异常 (never 待审批/待处理).
      const errSecMatch = /data-sec-id="sec-err-and-pending"[\s\S]*?<\/button>/.exec(html);
      assert.ok(errSecMatch);
      assert.match(errSecMatch[0], /data-indicator="error"/);
      assert.doesNotMatch(errSecMatch[0], /wsl-dot-count/);
      assert.match(errSecMatch[0], /会话异常/);
      assert.doesNotMatch(errSecMatch[0], /项待审批|项待处理/);

      // Pending pill (1 + 2 = 3) + dual-avatar has-fallback-origin class on sec-pending-fallback.
      const penSecMatch = /data-sec-id="sec-pending-fallback"[\s\S]*?<\/button>/.exec(html);
      assert.ok(penSecMatch);
      assert.match(penSecMatch[0], /has-fallback-origin/);
      assert.match(penSecMatch[0], /data-indicator="pending"/);
      assert.match(penSecMatch[0], /<span class="wsl-dot-count"[^>]*>3<\/span>/);
      assert.match(penSecMatch[0], /3 项待处理/);

      // Project group pendingBoundaryApprovals=2 beats unread + working -> pending pill "2".
      const penGrpMatch = /data-ws-id="ws-pending"[^>]*data-kind="group"[\s\S]*?<button[^>]*class="wsl-row-main"[\s\S]*?<\/button>|data-kind="group"[^>]*data-ws-id="ws-pending"[\s\S]*?<button[^>]*class="wsl-row-main"[\s\S]*?<\/button>/.exec(html);
      assert.ok(penGrpMatch);
      assert.match(penGrpMatch[0], /data-indicator="pending"/);
      assert.match(penGrpMatch[0], /<span class="wsl-dot-count"[^>]*>2<\/span>/);
      assert.match(penGrpMatch[0], /2 项权限申请待审批/);

      // B-3: Project group with pendingBoundaryApprovals=2 + idleAlert=1 -> badge "3" matches summary "3 项待处理".
      const mixedGrpMatch = /data-ws-id="ws-mixed-pending"[\s\S]*?<button[^>]*class="wsl-row-main"[\s\S]*?<\/button>/.exec(html);
      assert.ok(mixedGrpMatch);
      assert.match(mixedGrpMatch[0], /data-indicator="pending"/);
      assert.match(mixedGrpMatch[0], /<span class="wsl-dot-count"[^>]*>3<\/span>/);
      assert.match(mixedGrpMatch[0], /3 项待处理/);
      assert.doesNotMatch(mixedGrpMatch[0], /2 项权限申请待审批/);

      // Project group unread + working -> unread beats working (single dot).
      const unreadGrpMatch = /data-ws-id="ws-unread-working"[\s\S]*?<button[^>]*class="wsl-row-main"[\s\S]*?<\/button>/.exec(html);
      assert.ok(unreadGrpMatch);
      assert.match(unreadGrpMatch[0], /data-indicator="unread"/);
      assert.doesNotMatch(unreadGrpMatch[0], /wsl-dot-count/);

      // Relay pendingQuestions=2 -> pending pill "2".
      const relMatch = /data-relay-id="ws-pending:rel-ask"[\s\S]*?<\/button>/.exec(html);
      assert.ok(relMatch);
      assert.match(relMatch[0], /data-indicator="pending"/);
      assert.match(relMatch[0], /<span class="wsl-dot-count"[^>]*>2<\/span>/);

      // Task 1: GroupBoundaryBanner renders both secretary-reviewing badge and awaiting-user badge with buttons intact.
      const bannerHtml = renderToStaticMarkup(
        createElement(GroupBoundaryBanner, {
          items: [
            {
              id: "b-sec",
              workspaceId: "ws-1",
              requestedBy: { memberId: "backend", memberName: "后端" },
              reason: "需要读取相邻仓库",
              grants: { extraWritePaths: ["/repo/b"] },
              status: "pending",
              createdAt: "2026-12-25T10:00:00.000Z",
              assignedSecretary: { secretaryId: "neko", secretaryName: "秘书猫猫" },
            },
            {
              id: "b-sec-blank",
              workspaceId: "ws-1",
              requestedBy: { memberId: "backend", memberName: "后端" },
              reason: "无名秘书兜底",
              grants: { seatPermission: { memberId: "qa", permissionMode: "edits" } },
              status: "pending",
              createdAt: "2026-12-25T10:00:30.000Z",
              assignedSecretary: { secretaryId: "raw-secret-sec-id", secretaryName: "  " },
            },
            {
              id: "b-user",
              workspaceId: "ws-1",
              requestedBy: { memberId: "qa", memberName: "测试" },
              reason: "需要本机端口",
              grants: { allowedLocalPorts: [3000] },
              status: "pending",
              createdAt: "2026-12-25T10:01:00.000Z",
            },
          ],
          memberNames: new Map([["backend", "后端大龙女"]]),
          onDecide: noop,
        }),
      );
      assert.match(bannerHtml, /data-boundary-assignee="secretary"/);
      assert.match(bannerHtml, /秘书「秘书猫猫」审核中 · 可随时接管/);
      assert.match(bannerHtml, /秘书「秘书」审核中 · 可随时接管/);
      assert.equal(bannerHtml.includes("raw-secret-sec-id"), false, "UX-06: must never leak raw secretaryId in banner");
      assert.match(bannerHtml, /data-boundary-assignee="user"/);
      assert.match(bannerHtml, /待您审批/);
      assert.equal((bannerHtml.match(/data-action="boundary-approve"/g) ?? []).length, 3);
      assert.equal((bannerHtml.match(/data-action="boundary-reject"/g) ?? []).length, 3);

      // Task 2 + Task 5: SecretaryChatList renders dispatchSource badge, boundary-approval Tier 2,
      // turn-interrupted & legacy interrupted turn-failed as Tier 4, and real turn-failed as Tier 3 error.
      const secChatHtml = renderToStaticMarkup(
        createElement(
          ui.WrittenIdentityContext.Provider,
          {
            value: {
              quotaMap: new Map(),
              quotaAccounts: [],
              openQuickDerive: noop,
              openScanHarness: noop,
            },
          },
          createElement(SecretaryChatList, {
            scrollRef: { current: null },
            secretaryId: "spec-1",
            secretaryName: "专项秘书",
            messages: [
              {
                id: "m-dispatch",
                seq: 1,
                ts: "2026-12-25T10:00:00.000Z",
                role: "user",
                kind: "chat",
                text: "请核对今日发布清单",
                dispatchSource: { secretaryId: "chief", secretaryName: "秘书长猫猫" },
              },
              {
                id: "m-boundary",
                seq: 2,
                ts: "2026-12-25T10:01:00.000Z",
                role: "system",
                kind: "boundary-approval",
                boundaryApproval: { workspaceId: "ws-alpha", approvalId: "apr-1" },
                text: "项目组「星河组」的「后端」申请调整访问范围。",
              },
              {
                id: "m-int-new",
                seq: 3,
                ts: "2026-12-25T10:02:00.000Z",
                role: "system",
                kind: "turn-interrupted",
                text: "已中断本轮回复",
              },
              {
                id: "m-int-legacy",
                seq: 4,
                ts: "2026-12-25T10:03:00.000Z",
                role: "system",
                kind: "turn-failed",
                text: "已中断本轮回复",
              },
              {
                id: "m-real-fail",
                seq: 5,
                ts: "2026-12-25T10:04:00.000Z",
                role: "system",
                kind: "turn-failed",
                text: "上游服务连接超时",
              },
            ],
            hasMore: false,
            loadingMore: false,
            activeBusy: false,
            liveTurn: null,
            canSend: true,
            sending: false,
            draft: "",
            managedOverview: [],
            onRefreshOverview: noop,
            onScroll: noop,
            onLoadOlder: noop,
            onOpenWorkspace: noop,
            onDraftChange: noop,
            onSend: noop,
            onStatus: noop,
          }),
        ),
      );
      assert.match(secChatHtml, /秘书长猫猫/);
      assert.match(secChatHtml, /来自秘书长交办/);
      assert.match(secChatHtml, /title="来自秘书长交办 · 秘书长猫猫"/);
      assert.equal(secChatHtml.includes("（chief）"), false, "B-6/UX-06: tooltip must not leak raw secretaryId");
      assert.match(secChatHtml, /data-msg-id="m-boundary"[^>]*data-tier="2"[^>]*data-notice-subtype="boundary-approval"/);
      assert.match(secChatHtml, /边界权限申请 · 星河组/);
      assert.match(secChatHtml, /data-msg-id="m-int-new"[^>]*data-tier="4"[^>]*data-notice-subtype="turn-interrupted"/);
      assert.match(secChatHtml, /data-msg-id="m-int-legacy"[^>]*data-tier="4"[^>]*data-notice-subtype="turn-interrupted"/);
      assert.match(secChatHtml, /data-msg-id="m-real-fail"[^>]*data-tier="3"[^>]*data-notice-subtype="turn-failed"/);

      // Task 5: RelayTimeline renders TURN_INTERRUPTED as Tier-4 neutral quiet strip while real errors stay tone="error".
      const relayEvents: RelayEvent[] = [
        { type: "error", seq: 1, ts: "2026-12-25T10:01:00.000Z", code: "TURN_INTERRUPTED", message: "已中断本轮回复" },
        { type: "error", seq: 2, ts: "2026-12-25T10:02:00.000Z", code: "ENGINE_CRASH", message: "进程异常退出" },
      ];
      const relayDetail: RelayThreadDetailResponse = {
        meta: {
          specVersion: "1",
          id: "t-int",
          workspaceId: "ws-1",
          title: "中断测试",
          createdAt: "2026-12-25T10:00:00.000Z",
          updatedAt: "2026-12-25T10:02:00.000Z",
          status: "idle",
          lastSeq: 2,
          participantSessions: {},
        },
        workspaceName: "Sandbox",
        workspaceRootPath: "/tmp/sandbox",
        events: relayEvents,
        subagents: [],
      };
      const ctx: RelayRowContext = {
        threadTitle: "中断测试",
        canReply: true,
        attachmentScope: { scope: "relay", workspaceId: "ws-1", threadId: "t-int" },
        onAddQuote: noop,
        onJumpToQuote: noop,
        onForwardOpenChange: noop,
        onForwarded: noop,
        onFileLink: noop,
        onExternalLink: noop,
        onOpenLightbox: noop,
        onStatus: noop,
      };
      const relayHtml = renderToStaticMarkup(
        createElement(ui.RelayTimeline, {
          detail: relayDetail,
          visibleEvents: relayEvents,
          renderedEvents: relayEvents,
          identities: [makeIdentity()],
          liveTurn: null,
          liveName: "Dragon",
          isRunning: false,
          sending: false,
          quoteFlashedId: null,
          openActionsMsgId: null,
          ctx,
          onOpenWorkspaceBranches: noop,
          onStop: async () => {},
        }),
      );
      const errRows = relayHtml.split('class="relay-error-row"').slice(1);
      assert.equal(errRows.length, 2);
      assert.match(errRows[0]!, /data-tier="4"/);
      assert.match(errRows[0]!, /data-notice-subtype="turn-interrupted"/);
      assert.match(errRows[0]!, /已中断/);
      assert.doesNotMatch(errRows[0]!, /sp-notice--error/);
      assert.match(errRows[1]!, /进程异常退出/);
      assert.doesNotMatch(errRows[1]!, /data-tier="4"/);
    } finally {
      ui.i18n.set(prev);
    }
  });
});
