import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  buildHistorianEnqueueEchoesPayload,
  resolveSharedEchoWorkspace,
  type HistorianEchoLocatorInput,
} from "./historian-echoes-submit.js";

const WORKSPACES = [
  { workspaceId: "ws-alpha", name: "Alpha" },
  { workspaceId: "ws-beta", name: "Beta" },
];

const echoAlpha1: HistorianEchoLocatorInput = {
  echoKey: "rec:a1",
  workspaceId: "ws-alpha",
  memberId: "lead",
  recordId: "a1",
  targetId: "claude-code-cli",
  nativeSessionId: "nat-a1",
  title: "Alpha Session 1",
};

const echoAlpha2: HistorianEchoLocatorInput = {
  echoKey: "rec:a2",
  workspaceId: "ws-alpha",
  memberId: "dev",
  recordId: "a2",
  targetId: "codex-cli",
  nativeSessionId: "nat-a2",
  title: "Alpha Session 2",
};

const echoBeta1: HistorianEchoLocatorInput = {
  echoKey: "rec:b1",
  workspaceId: "ws-beta",
  memberId: "lead",
  recordId: "b1",
  targetId: "claude-code-cli",
  nativeSessionId: "nat-b1",
  title: "Beta Session 1",
};

const echoStandalone: HistorianEchoLocatorInput = {
  echoKey: "rec:solo",
  recordId: "solo",
  targetId: "claude-code-cli",
  nativeSessionId: "nat-solo",
  title: "Standalone Session",
};

test("same-workspace echoes + global tier keeps top-level workspaceId so backend uses workspace historian identity", () => {
  const shared = resolveSharedEchoWorkspace([echoAlpha1, echoAlpha2], WORKSPACES);
  assert.equal(shared?.workspaceId, "ws-alpha");

  const payload = buildHistorianEnqueueEchoesPayload({
    selectedItems: [echoAlpha1, echoAlpha2],
    sharedWorkspaceId: shared?.workspaceId ?? null,
    targetTier: "global",
    topic: "  架构总结  ",
  });
  assert.equal(payload.targetTier, "global");
  assert.equal(payload.workspaceId, "ws-alpha");
  assert.equal(payload.repoId, undefined);
  assert.equal(payload.topic, "架构总结");
  assert.equal(payload.sessionLocators.length, 2);
});

test("same-workspace echoes + workspace/repo tier carries workspaceId and optional repoId", () => {
  const shared = resolveSharedEchoWorkspace([echoAlpha1], WORKSPACES);
  assert.equal(shared?.workspaceId, "ws-alpha");

  const wsPayload = buildHistorianEnqueueEchoesPayload({
    selectedItems: [echoAlpha1],
    sharedWorkspaceId: shared?.workspaceId ?? null,
    targetTier: "workspace",
  });
  assert.equal(wsPayload.targetTier, "workspace");
  assert.equal(wsPayload.workspaceId, "ws-alpha");
  assert.equal(wsPayload.repoId, undefined);

  const repoPayload = buildHistorianEnqueueEchoesPayload({
    selectedItems: [echoAlpha1],
    sharedWorkspaceId: shared?.workspaceId ?? null,
    targetTier: "repo",
    repoId: "vortex",
  });
  assert.equal(repoPayload.targetTier, "repo");
  assert.equal(repoPayload.workspaceId, "ws-alpha");
  assert.equal(repoPayload.repoId, "vortex");
});

test("cross-workspace or mixed standalone echoes omit workspaceId and force global tier", () => {
  const cross = resolveSharedEchoWorkspace([echoAlpha1, echoBeta1], WORKSPACES);
  assert.equal(cross, null);
  const crossPayload = buildHistorianEnqueueEchoesPayload({
    selectedItems: [echoAlpha1, echoBeta1],
    sharedWorkspaceId: null,
    targetTier: "workspace",
    repoId: "vortex",
  });
  assert.equal(crossPayload.workspaceId, undefined);
  assert.equal(crossPayload.repoId, undefined);
  assert.equal(crossPayload.targetTier, "global");

  const mixed = resolveSharedEchoWorkspace([echoAlpha1, echoStandalone], WORKSPACES);
  assert.equal(mixed, null);
  const mixedPayload = buildHistorianEnqueueEchoesPayload({
    selectedItems: [echoAlpha1, echoStandalone],
    sharedWorkspaceId: null,
    targetTier: "global",
  });
  assert.equal(mixedPayload.workspaceId, undefined);
  assert.equal(mixedPayload.targetTier, "global");
});
