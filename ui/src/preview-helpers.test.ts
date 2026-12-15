import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  buildScopedPreviewId,
  extractRecentLocalhostUrls,
  matchWorkspaceDocName,
  normalizePreviewUrl,
  parseLineRangeHash,
} from "./preview-helpers.js";

test("extractRecentLocalhostUrls preserves CJK path/query/hash and strips adjacent prose", () => {
  const events = [
    {
      type: "message",
      seq: 1,
      text: "请看 http://localhost:5173/?q=文档#review 和 http://localhost:5173/文档/index.html。",
    },
    {
      type: "message",
      seq: 2,
      text: "预览[::1]:3000/review看看，再打开localhost:3000?view=compact和localhost:3000#review",
    },
    {
      type: "message",
      seq: 3,
      text: "忽略 file:///etc/passwd foo.localhost:3000 user@localhost:3000 mylocalhost:3000 javascript:alert(1)",
    },
    {
      type: "message",
      seq: 4,
      text: "中文后缀剥离：http://localhost:5173/文档.html看看 与 http://localhost:5173/?q=文档#review2看看",
    },
  ];

  const links = extractRecentLocalhostUrls(events, 20);
  const urls = links.map((l) => l.url);

  const qLink = links.find((l) => l.seq === 1 && l.url.includes("?q="));
  if (!qLink) assert.fail("explicit scheme CJK query+hash URL should be extracted");
  const parsedQ = new URL(qLink.url);
  assert.equal(parsedQ.searchParams.get("q"), "文档");
  assert.equal(parsedQ.hash, "#review");
  assert.equal(qLink.label, "localhost:5173?q=文档#review");

  const docLink = links.find((l) => l.seq === 1 && l.url.includes("/index.html"));
  if (!docLink) assert.fail("explicit scheme CJK path URL should be extracted");
  assert.equal(decodeURIComponent(new URL(docLink.url).pathname), "/文档/index.html");
  assert.equal(docLink.label, "localhost:5173/文档/index.html");

  assert.ok(urls.includes("http://[::1]:3000/review"));
  assert.ok(urls.includes("http://localhost:3000/?view=compact"));
  assert.ok(urls.includes("http://localhost:3000/#review"));
  assert.ok(urls.includes("http://localhost:5173/%E6%96%87%E6%A1%A3.html"));
  assert.ok(urls.includes("http://localhost:5173/?q=%E6%96%87%E6%A1%A3#review2"));

  assert.ok(
    !urls.some(
      (u) =>
        u.includes("file:") ||
        u.includes("foo.localhost") ||
        u.includes("user@") ||
        u.includes("mylocalhost") ||
        u.includes("javascript:"),
    ),
  );
  assert.ok(!urls.some((u) => decodeURIComponent(u).includes("看看")));
  assert.equal(links.filter((l) => l.seq === 3).length, 0);
});

test("normalizePreviewUrl handles bare loopback hosts and rejects disallowed schemes or credentials", () => {
  assert.deepEqual(normalizePreviewUrl("[::1]:3000/review"), { ok: true, url: "http://[::1]:3000/review" });
  assert.deepEqual(normalizePreviewUrl("localhost:5173/?q=文档#review"), {
    ok: true,
    url: "http://localhost:5173/?q=%E6%96%87%E6%A1%A3#review",
  });
  assert.deepEqual(normalizePreviewUrl("0.0.0.0:8080/文档/index.html"), {
    ok: true,
    url: "http://127.0.0.1:8080/%E6%96%87%E6%A1%A3/index.html",
  });
  assert.deepEqual(normalizePreviewUrl("file:///etc/passwd"), { ok: false, reason: "unsupported_scheme" });
  assert.deepEqual(normalizePreviewUrl("http://user:pass@localhost:3000"), { ok: false, reason: "credentials" });
});

test("buildScopedPreviewId stays within Hikoo 64-char ID format deterministically", () => {
  const hikooRe = /^[a-z0-9][a-z0-9-]{0,63}$/;
  assert.equal(buildScopedPreviewId("sec", "default"), "sec-default");
  assert.equal(buildScopedPreviewId("relay", "Thread_01"), "relay-thread-01");
  assert.equal(buildScopedPreviewId("sec", "---"), "sec-view");
  const longA = buildScopedPreviewId("relay", `${"a".repeat(60)}-one`);
  const longB = buildScopedPreviewId("relay", `${"a".repeat(60)}-two`);
  assert.match(longA, hikooRe);
  assert.match(longB, hikooRe);
  assert.notEqual(longA, longB);
  assert.equal(longA, buildScopedPreviewId("relay", `${"a".repeat(60)}-one`));
});

test("matchWorkspaceDocName matches single-level docs/*.md and rejects traversal or non-md", () => {
  assert.equal(matchWorkspaceDocName("/ws/proj/docs/001-plan.md", "/ws/proj/"), "001-plan.md");
  assert.equal(matchWorkspaceDocName("c:/Users/a/proj/docs/note.md", "C:\\Users\\a\\proj"), "note.md");
  assert.equal(matchWorkspaceDocName("c:/Users/a/proj/docs/note.MD", "C:\\Users\\a\\proj"), null);
  assert.equal(matchWorkspaceDocName("/ws/proj/docs/sub/001.md", "/ws/proj"), null);
  assert.equal(matchWorkspaceDocName("/ws/proj/docs/shot.png", "/ws/proj"), null);
  assert.equal(matchWorkspaceDocName("/ws/proj/docs/../001.md", "/ws/proj"), null);
  assert.equal(matchWorkspaceDocName("/other/docs/001.md", "/ws/proj"), null);
});

test("parseLineRangeHash parses valid line anchors and ignores invalid or non-line hashes", () => {
  assert.deepEqual(parseLineRangeHash("#L10-L20"), { start: 10, end: 20 });
  assert.deepEqual(parseLineRangeHash("#l4"), { start: 4, end: 4 });
  assert.deepEqual(parseLineRangeHash("#L5-9"), { start: 5, end: 9 });
  assert.equal(parseLineRangeHash("#L20-L10"), null);
  assert.equal(parseLineRangeHash("#L0"), null);
  assert.equal(parseLineRangeHash("#section-1"), null);
});
