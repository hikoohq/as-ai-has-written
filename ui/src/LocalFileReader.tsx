import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionableErrorNotice,
  Button,
  EmptyState,
  MarkdownContent,
  Notice,
  useUiBridge,
  type FileLinkTarget,
} from "@hikoo-core/ai-weaver-ui/react";
import { parseLineRangeHash } from "./preview-helpers.js";
import { copyPlainText } from "./quote-helpers.js";
import { resolveLocalFileDisplayName } from "./secretary-media.js";
import { formatFileSize, Icon, type LocalFileReadResult } from "./types.js";
import { WRITTEN_ERROR_OVERRIDES } from "./written-errors.js";

export interface LocalFileReaderProps {
  file: FileLinkTarget;
  /** Monotonic open-intent counter so re-clicking the same link re-scrolls without re-reading disk. */
  openSeq?: number;
  /** Optional back button label (e.g. GroupWorkspaceView docs tab). */
  backLabel?: string;
  onBack?: () => void;
  onClose: () => void;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
  onStatus: (text: string, error?: boolean) => void;
}

function fallbackFilename(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? rawPath;
}

/** Lines per block; the browser skips layout of blocks that are off screen. */
const LINES_PER_BLOCK = 200;

interface PlainTextLinesProps {
  content: string;
  lineRange: { start: number; end: number } | null;
  openSeq: number;
}

const PlainTextLines = memo(function PlainTextLines({ content, lineRange, openSeq }: PlainTextLinesProps) {
  const codeRef = useRef<HTMLDivElement | null>(null);
  const lines = useMemo(() => content.split(/\r?\n/), [content]);
  const outOfRange = Boolean(lineRange && lineRange.start > lines.length);

  useEffect(() => {
    if (!lineRange || outOfRange || !codeRef.current) return;
    const row = codeRef.current.querySelector<HTMLElement>(`[data-line="${lineRange.start}"]`);
    row?.scrollIntoView({ block: "center" });
  }, [content, lineRange, outOfRange, openSeq]);

  return (
    <div className="written-local-code-wrap">
      {outOfRange && lineRange && (
        <Notice
          tone="info"
          text={`目标第 ${lineRange.start} 行超出已预览范围（共 ${lines.length} 行）。`}
        />
      )}
      <div
        ref={codeRef}
        className="written-local-code sp-selectable"
        role="region"
        aria-label="只读文本内容"
      >
        {Array.from({ length: Math.ceil(lines.length / LINES_PER_BLOCK) }, (_, block) => {
          const start = block * LINES_PER_BLOCK;
          const blockLines = lines.slice(start, start + LINES_PER_BLOCK);
          return (
            <div
              key={block}
              className="written-local-code-block"
              style={{ containIntrinsicBlockSize: `calc(1lh * ${blockLines.length})` }}
            >
              {blockLines.map((line, index) => {
                const lineNo = start + index + 1;
                const highlighted = Boolean(
                  lineRange && lineNo >= lineRange.start && lineNo <= lineRange.end,
                );
                return (
                  <div
                    key={lineNo}
                    data-line={lineNo}
                    className={`written-local-code-line${highlighted ? " is-highlighted" : ""}`}
                  >
                    {line || " "}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
});

export function LocalFileReader({
  file,
  openSeq = 0,
  backLabel = "返回目录",
  onBack,
  onClose,
  onFileLink,
  onExternalLink,
  onStatus,
}: LocalFileReaderProps) {
  const bridge = useUiBridge();
  const [loaded, setLoaded] = useState<{ requestPath: string; data: LocalFileReadResult } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [copied, setCopied] = useState(false);
  const [imageActualSize, setImageActualSize] = useState(false);
  const [imageDecodeError, setImageDecodeError] = useState(false);
  const [imageDimensions, setImageDimensions] = useState<{ width: number; height: number } | null>(null);

  const readSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      readSeqRef.current += 1;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    setImageActualSize(false);
    setImageDecodeError(false);
    setImageDimensions(null);
  }, [file.path]);

  useEffect(() => {
    if (!bridge) {
      setLoading(false);
      setLoaded(null);
      setError("当前环境未连接到本地文件服务。");
      return;
    }
    const seq = ++readSeqRef.current;
    const requestPath = file.path;
    setLoading(true);
    setError(null);
    setImageDecodeError(false);
    setImageDimensions(null);
    void bridge
      .invoke<LocalFileReadResult>("localFile.read", { path: requestPath })
      .then((res) => {
        if (seq !== readSeqRef.current) return;
        setLoaded({ requestPath, data: res });
        setError(null);
      })
      .catch((err) => {
        if (seq !== readSeqRef.current) return;
        setLoaded(null);
        setError(err);
      })
      .finally(() => {
        if (seq === readSeqRef.current) setLoading(false);
      });
  }, [bridge, file.path, refreshTick]);

  const result = loaded?.requestPath === file.path ? loaded.data : null;

  const lineRange = useMemo(() => parseLineRangeHash(file.hash), [file.hash]);
  const resolvedPath = result?.path ?? file.path;
  const displayName = resolveLocalFileDisplayName(
    result?.name || fallbackFilename(file.path),
    file.label,
  );
  const isImage = Boolean(result?.imageDataUrl);
  const kindLabel = isImage
    ? "本地图片"
    : result?.isMarkdown
      ? "本地文档"
      : "本地文件";

  const handleCopyPath = useCallback(() => {
    void copyPlainText(resolvedPath).then((ok) => {
      if (!ok) {
        onStatus("复制路径失败，请手动复制。", true);
        return;
      }
      setCopied(true);
      onStatus("已复制文件路径。");
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1400);
    });
  }, [resolvedPath, onStatus]);

  const handleRefresh = useCallback(() => {
    setRefreshTick((n) => n + 1);
  }, []);

  const anchorLabel = lineRange
    ? lineRange.start === lineRange.end
      ? `定位第 ${lineRange.start} 行`
      : `定位第 ${lineRange.start}–${lineRange.end} 行`
    : file.hash || null;

  return (
    <div className="written-local-reader" data-local-file-reader="">
      <div className="written-doc-reader-head">
        <div className="written-doc-reader-bar">
          {onBack ? (
            <Button size="small" variant="quiet" onClick={onBack}>
              <Icon name="chevron-left" />
              <span>{backLabel}</span>
            </Button>
          ) : (
            <span className="written-local-kind">
              <Icon name="doc" />
              <span>{kindLabel}</span>
            </span>
          )}
          <div className="written-doc-reader-actions">
            {isImage && !imageDecodeError && (
              <Button
                size="small"
                variant="quiet"
                className={imageActualSize ? "written-local-mode-btn is-active" : "written-local-mode-btn"}
                data-local-file-control="image-mode"
                aria-pressed={imageActualSize}
                title={imageActualSize ? "切换为适配窗口" : "切换为原始尺寸"}
                onClick={() => setImageActualSize((v) => !v)}
              >
                <Icon name={imageActualSize ? "minimize" : "maximize"} />
                <span>{imageActualSize ? "适配" : "原寸"}</span>
              </Button>
            )}
            <Button
              size="small"
              variant="quiet"
              data-local-file-control="copy-path"
              title={copied ? "已复制路径" : "复制完整路径"}
              aria-label={copied ? "已复制路径" : "复制完整路径"}
              onClick={handleCopyPath}
            >
              <Icon name={copied ? "check" : "copy"} />
            </Button>
            <Button
              size="small"
              variant="quiet"
              data-local-file-control="refresh"
              busy={loading}
              title="重新读取当前文件"
              aria-label="重新读取当前文件"
              onClick={handleRefresh}
            >
              <Icon name="refresh" />
            </Button>
            <Button
              size="small"
              variant="quiet"
              data-local-file-control="close"
              title="关闭预览"
              aria-label="关闭预览"
              onClick={onClose}
            >
              <Icon name="close" />
            </Button>
          </div>
        </div>

        <div className="written-doc-reader-info">
          <h4 className="written-doc-reader-title">{displayName}</h4>
          <div className="written-doc-reader-file" title={resolvedPath}>
            {resolvedPath}
          </div>
          {(result || anchorLabel) && (
            <div className="written-doc-reader-meta written-local-meta">
              {result && <span className="written-local-size">{formatFileSize(result.size)}</span>}
              {imageDimensions && (
                <span className="written-local-size">
                  {imageDimensions.width}×{imageDimensions.height}
                </span>
              )}
              {isImage && !imageDecodeError && (
                <span className="written-local-badge">{imageActualSize ? "原寸" : "适配"}</span>
              )}
              {result?.truncated && <span className="written-local-badge">已截断（512 KiB）</span>}
              {anchorLabel && <span className="written-local-anchor-pill">{anchorLabel}</span>}
            </div>
          )}
        </div>
      </div>

      {isImage && error == null && !imageDecodeError ? (
        <div
          className={`written-local-image-stage${imageActualSize ? " paper-scroll-body is-actual" : ""}`}
          data-image-mode={imageActualSize ? "actual" : "fit"}
        >
          <img
            src={result!.imageDataUrl}
            alt={displayName}
            className={`written-local-image${imageActualSize ? " is-actual" : ""}`}
            title={imageActualSize ? "点击切回适配窗口" : "点击查看原始尺寸"}
            onClick={() => setImageActualSize((v) => !v)}
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setImageDimensions({ width: img.naturalWidth, height: img.naturalHeight });
              }
            }}
            onError={() => setImageDecodeError(true)}
          />
        </div>
      ) : (
        <div
          key={`${file.path}\0${file.hash ?? ""}\0${openSeq}`}
          className="written-doc-reader-body paper-scroll-body"
        >
          {loading && !result ? (
            <EmptyState inline loading loadingText={`正在读取本地文件… ${file.path}`} />
          ) : error != null ? (
            <ActionableErrorNotice
              error={error}
              title="无法读取本地文件"
              overrides={WRITTEN_ERROR_OVERRIDES}
              onRetry={handleRefresh}
            />
          ) : imageDecodeError ? (
            <Notice
              tone="error"
              title="图片无法渲染"
              text="该图片可能已损坏，请复制路径后使用本机应用打开。"
            />
          ) : result?.imageTooLarge ? (
            <EmptyState
              inline
              title="图片超过 10 MiB 预览上限"
              text={`该图片大小为 ${formatFileSize(result.size)}，超出内置预览上限。请复制路径后使用本机应用打开。`}
            />
          ) : result?.binary ? (
            <EmptyState
              inline
              title="暂不支持预览二进制文件"
              text={`该文件大小为 ${formatFileSize(result.size)}，无法按文本渲染。请复制路径后使用本机应用打开。`}
            />
          ) : result ? (
            <div className="written-local-text-stack">
              {result.truncated && (
                <Notice
                  tone="info"
                  text={`文件较大（${formatFileSize(result.size)}），当前仅只读预览前 512 KiB 内容。`}
                />
              )}
              {result.content.length === 0 ? (
                <EmptyState inline title="文件为空" text="该文件当前没有文本内容。" />
              ) : result.isMarkdown ? (
                <MarkdownContent
                  variant="doc"
                  className="written-md"
                  text={result.content}
                  onFileLink={onFileLink}
                  onExternalLink={onExternalLink}
                />
              ) : (
                <PlainTextLines content={result.content} lineRange={lineRange} openSeq={openSeq} />
              )}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
