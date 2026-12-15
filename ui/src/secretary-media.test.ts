import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  formatMediaDuration,
  formatMediaFilename,
  formatMediaFormatBadge,
  formatMediaMeta,
  hasVisibleAttachments,
  isTranscriptLong,
  resolveLocalFileDisplayName,
} from "./secretary-media.js";

test("formatMediaDuration formats seconds cleanly and ignores invalid numbers", () => {
  assert.equal(formatMediaDuration(0), "0:00");
  assert.equal(formatMediaDuration(14.6), "0:15");
  assert.equal(formatMediaDuration(75), "1:15");
  assert.equal(formatMediaDuration(3661), "1:01:01");
  assert.equal(formatMediaDuration(-1), null);
  assert.equal(formatMediaDuration(Number.NaN), null);
  assert.equal(formatMediaDuration(undefined), null);
});

test("formatMediaFilename preserves extension with middle truncation and handles missing names", () => {
  assert.deepEqual(formatMediaFilename({ kind: "audio" }), { full: "语音消息", display: "语音消息" });
  assert.deepEqual(formatMediaFilename({ kind: "file", filename: "  " }), { full: "文件附件", display: "文件附件" });
  const longName = "quarterly-financial-audit-report-2026-northwind-holdings-v12-final.pdf";
  const formatted = formatMediaFilename({ kind: "file", filename: longName }, 36);
  assert.equal(formatted.full, longName);
  assert.ok(formatted.display.endsWith(".pdf"));
  assert.ok(formatted.display.includes("…"));
  assert.ok(Array.from(formatted.display).length <= 36);
});

test("formatMediaFormatBadge and formatMediaMeta omit missing/zero fields and separate badge from details", () => {
  assert.equal(formatMediaFormatBadge({ kind: "file", filename: "report.pdf", mimeType: "application/octet-stream" }), "PDF");
  assert.equal(formatMediaFormatBadge({ kind: "audio", mimeType: "audio/silk; charset=binary" }), "SILK");
  assert.equal(formatMediaFormatBadge({ kind: "file", mimeType: "application/octet-stream" }), null);

  assert.deepEqual(
    formatMediaMeta({
      id: "a1b2c3d4e5f60718293a4b5c.ogg",
      kind: "audio",
      mimeType: "audio/ogg",
      bytes: 0,
      durationSec: 12,
      transcript: "你好",
    }),
    { badge: "OGG", details: ["0:12"] },
  );

  assert.deepEqual(
    formatMediaMeta({
      id: "a1b2c3d4e5f60718293a4b5c.bin",
      kind: "file",
      filename: "README",
      mimeType: "application/octet-stream",
      bytes: 2048,
    }),
    { badge: null, details: ["2.0 KB"] },
  );

  assert.deepEqual(
    formatMediaMeta({
      id: "a1b2c3d4e5f60718293a4b5c.png",
      kind: "image",
      filename: "hero.png",
      mimeType: "image/png",
      bytes: 3 * 1024 * 1024,
      width: 4032,
      height: 3024,
    }),
    { badge: "PNG", details: ["4032×3024", "3.0 MB"] },
  );
});

test("hasVisibleAttachments and isTranscriptLong handle both gallery and mediaAttachments", () => {
  assert.equal(hasVisibleAttachments({}), false);
  assert.equal(hasVisibleAttachments({ attachments: [{ id: "a.png", mimeType: "image/png", bytes: 100 }] }), true);
  assert.equal(
    hasVisibleAttachments({
      mediaAttachments: [{ id: "b.pdf", kind: "file", mimeType: "application/pdf", bytes: 100 }],
    }),
    true,
  );
  assert.equal(isTranscriptLong("简短语音"), false);
  assert.equal(isTranscriptLong("1\n2\n3\n4"), true);
  assert.equal(isTranscriptLong("字".repeat(181)), true);
});

test("resolveLocalFileDisplayName prefers original label for 24-hex stored attachments only", () => {
  assert.equal(
    resolveLocalFileDisplayName("4f9b2c8e1a3d5f7b9e0c1a2d.pdf", "signed-contract-2026.pdf"),
    "signed-contract-2026.pdf",
  );
  assert.equal(
    resolveLocalFileDisplayName("4f9b2c8e1a3d5f7b9e0c1a2d.pdf", "   "),
    "4f9b2c8e1a3d5f7b9e0c1a2d.pdf",
  );
  assert.equal(
    resolveLocalFileDisplayName("report.md", "查看报告"),
    "report.md",
  );
});
