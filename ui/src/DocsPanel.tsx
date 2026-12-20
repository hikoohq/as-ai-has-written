import { useCallback, useEffect, useMemo, useState } from "react";
import { ActionableErrorNotice, Button, EmptyState, MarkdownContent, PaperSelect, type FileLinkTarget } from "@hikoo-core/ai-weaver-ui/react";
import { normalizeDocName } from "./doc-refs.js";
import { WRITTEN_ERROR_OVERRIDES } from "./written-errors.js";
import {
  formatDocTime,
  formatFileSize,
  Icon,
  type DocItem,
  type DocReadResponse,
  type DocsListResponse,
} from "./types.js";

const DOCS_PAGE_SIZE = 50;

function actorLabel(id: string, memberNames: ReadonlyMap<string, string>): string {
  if (id === "user") return "用户";
  if (id === "all") return "全员";
  return memberNames.get(id) ?? id;
}

function docMetaLine(doc: DocItem, memberNames: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  if (doc.from) {
    const fromLabel = actorLabel(doc.from, memberNames);
    const toLabel = doc.to?.length ? doc.to.map((id) => actorLabel(id, memberNames)).join("、") : "";
    parts.push(toLabel ? `${fromLabel} → ${toLabel}` : fromLabel);
  }
  const time = formatDocTime(doc.mtime);
  if (time) parts.push(time);
  parts.push(formatFileSize(doc.size));
  return parts.join(" · ");
}

function docMatchesFilters(
  doc: DocItem,
  query: string,
  fromFilter: string,
  toFilter: string,
  memberNames: ReadonlyMap<string, string>,
): boolean {
  if (fromFilter && doc.from !== fromFilter) return false;
  if (toFilter && !(doc.to ?? []).includes(toFilter)) return false;
  if (!query) return true;
  const hay = [
    doc.name,
    doc.title,
    doc.seqLabel ?? "",
    doc.from ?? "",
    doc.from ? actorLabel(doc.from, memberNames) : "",
    ...(doc.to ?? []),
    ...(doc.to ?? []).map((id) => actorLabel(id, memberNames)),
  ]
    .join(" ")
    .toLowerCase();
  return hay.includes(query);
}

export interface DocsPanelProps {
  docsList: DocsListResponse | null;
  listError: unknown;
  readingDoc: DocReadResponse | null;
  readingName: string | null;
  readingLoading: boolean;
  readingError: unknown;
  memberNames: ReadonlyMap<string, string>;
  onRefreshList: () => Promise<void>;
  onOpenDoc: (docName: string) => void;
  onFileLink?: (file: FileLinkTarget) => void;
  onExternalLink?: (url: string) => void;
  onCloseReader: () => void;
}

export function DocsPanel({
  docsList,
  listError,
  readingDoc,
  readingName,
  readingLoading,
  readingError,
  memberNames,
  onRefreshList,
  onOpenDoc,
  onFileLink,
  onExternalLink,
  onCloseReader,
}: DocsPanelProps) {
  const [search, setSearch] = useState("");
  const [sortOrder, setSortOrder] = useState<"desc" | "asc">("desc");
  const [fromFilter, setFromFilter] = useState("");
  const [toFilter, setToFilter] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(DOCS_PAGE_SIZE);
  const [refreshing, setRefreshing] = useState(false);

  const query = search.trim().toLowerCase();
  const hasFilters = Boolean(query || fromFilter || toFilter);

  const { fromOptions, toOptions, totalCatalogDocs } = useMemo(() => {
    const fromSet = new Set<string>();
    const toSet = new Set<string>();
    let count = 0;
    const collect = (doc: DocItem) => {
      count++;
      if (doc.from) fromSet.add(doc.from);
      for (const t of doc.to ?? []) toSet.add(t);
    };
    for (const thread of docsList?.groups ?? []) {
      for (const doc of thread.main) collect(doc);
      for (const doc of thread.replies) collect(doc);
    }
    for (const doc of docsList?.ungrouped ?? []) collect(doc);

    const toOpts = (set: Set<string>) =>
      [...set]
        .map((id) => ({ id, label: actorLabel(id, memberNames) }))
        .sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));

    return {
      fromOptions: toOpts(fromSet),
      toOptions: toOpts(toSet),
      totalCatalogDocs: count,
    };
  }, [docsList, memberNames]);

  useEffect(() => {
    setVisibleLimit(DOCS_PAGE_SIZE);
  }, [query, fromFilter, toFilter, sortOrder, docsList]);

  const filteredThreads = useMemo(() => {
    if (!docsList) return [];
    const base = !hasFilters
      ? docsList.groups
      : docsList.groups
          .map((thread) => {
            const matchingMain = thread.main.filter((d) =>
              docMatchesFilters(d, query, fromFilter, toFilter, memberNames),
            );
            const matchingReplies = thread.replies.filter((r) =>
              docMatchesFilters(r, query, fromFilter, toFilter, memberNames),
            );
            if (matchingMain.length === 0 && matchingReplies.length === 0) return null;
            if (!fromFilter && !toFilter && matchingMain.length > 0) return thread;
            return { ...thread, main: matchingMain, replies: matchingReplies };
          })
          .filter((t): t is NonNullable<typeof t> => Boolean(t));

    return sortOrder === "asc"
      ? [...base].sort((a, b) => a.seq - b.seq)
      : [...base].sort((a, b) => b.seq - a.seq);
  }, [docsList, hasFilters, query, fromFilter, toFilter, memberNames, sortOrder]);

  const filteredUnnumbered = useMemo(() => {
    if (!docsList) return [];
    const list = !hasFilters
      ? docsList.ungrouped
      : docsList.ungrouped.filter((d) => docMatchesFilters(d, query, fromFilter, toFilter, memberNames));
    return sortOrder === "asc" ? [...list].reverse() : list;
  }, [docsList, hasFilters, query, fromFilter, toFilter, memberNames, sortOrder]);

  const activeThreadDocs = useMemo(() => {
    if (!readingDoc || !docsList || readingDoc.doc.seq === null) return [];
    const thread = docsList.groups.find((t) => t.seq === readingDoc.doc.seq);
    if (!thread) return [];
    return [...thread.main, ...thread.replies];
  }, [readingDoc, docsList]);

  const handleDocLink = useCallback(
    (raw: string) => {
      const safe = normalizeDocName(raw);
      if (safe) onOpenDoc(safe);
    },
    [onOpenDoc],
  );

  if (readingName) {
    const doc = readingDoc?.doc;
    return (
      <>
        <div className="written-doc-reader-head">
          <div className="written-doc-reader-bar">
            <Button size="small" variant="quiet" onClick={onCloseReader}>
              <Icon name="chevron-left" />
              <span>返回目录</span>
            </Button>
            <div className="written-doc-reader-actions">
              <Button
                size="small"
                variant="quiet"
                busy={readingLoading}
                title="重新读取当前文档"
                onClick={() => onOpenDoc(readingName)}
              >
                <Icon name="refresh" />
              </Button>
              <Button size="small" variant="quiet" title="关闭阅读器" onClick={onCloseReader}>
                <Icon name="close" />
              </Button>
            </div>
          </div>
          <div className="written-doc-reader-info">
            <h4 className="written-doc-reader-title">{doc?.title || readingName}</h4>
            <div className="written-doc-reader-file" title={doc?.path ?? `docs/${readingName}`}>
              {doc?.path ?? `docs/${readingName}`}
            </div>
            {doc && <div className="written-doc-reader-meta">{docMetaLine(doc, memberNames)}</div>}
          </div>
          {activeThreadDocs.length > 1 && (
            <div className="written-doc-switcher">
              {activeThreadDocs.map((item) => (
                <button
                  key={item.name}
                  type="button"
                  className={`written-doc-switch-pill${item.name === readingName ? " is-active" : ""}`}
                  onClick={() => onOpenDoc(item.name)}
                >
                  {item.isReply ? `${item.seqLabel ?? ""}re` : (item.seqLabel ?? "主稿")} ·{" "}
                  {item.from ? actorLabel(item.from, memberNames) : item.title}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="written-doc-reader-body paper-scroll-body">
          {readingLoading && !readingDoc ? (
            <EmptyState inline loading loadingText={`正在读取文档… docs/${readingName}`} />
          ) : readingError != null ? (
            <ActionableErrorNotice
              error={readingError}
              title="无法读取文档"
              overrides={WRITTEN_ERROR_OVERRIDES}
              onRetry={() => onOpenDoc(readingName)}
            />
          ) : readingDoc ? (
            <MarkdownContent
              variant="doc"
              className="written-md"
              text={readingDoc.content}
              onDocLink={handleDocLink}
              onFileLink={onFileLink}
              onExternalLink={onExternalLink}
            />
          ) : null}
        </div>
      </>
    );
  }

  const visibleThreads = filteredThreads.slice(0, visibleLimit);
  const remainingThreads = Math.max(0, filteredThreads.length - visibleThreads.length);
  const totalShown = filteredThreads.length + filteredUnnumbered.length;

  return (
    <>
      <div className="written-docs-toolbar">
        <label className="written-docs-search-wrap">
          <Icon name="search" />
          <input
            type="search"
            className="written-docs-search"
            value={search}
            placeholder="搜索标题、编号或人名…"
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <Button
          size="small"
          variant="quiet"
          title={sortOrder === "desc" ? "当前倒序（最新在前），点击切正序" : "当前正序（最早在前），点击切倒序"}
          onClick={() => setSortOrder((o) => (o === "desc" ? "asc" : "desc"))}
        >
          <span>{sortOrder === "desc" ? "倒序 ↓" : "正序 ↑"}</span>
        </Button>
        <Button
          size="small"
          variant="quiet"
          busy={refreshing}
          title="刷新文档目录"
          onClick={() => {
            setRefreshing(true);
            void onRefreshList().finally(() => setRefreshing(false));
          }}
        >
          <Icon name="refresh" />
        </Button>
      </div>

      {(fromOptions.length > 0 || toOptions.length > 0) && (
        <div className="written-docs-filters">
          <PaperSelect
            label="发"
            size="small"
            className="written-docs-filter-select"
            options={fromOptions.map((opt) => ({ value: opt.id, label: opt.label }))}
            values={fromFilter ? [fromFilter] : []}
            onChange={(vals) => setFromFilter(vals[0] ?? "")}
          />
          <PaperSelect
            label="收"
            size="small"
            className="written-docs-filter-select"
            options={toOptions.map((opt) => ({ value: opt.id, label: opt.label }))}
            values={toFilter ? [toFilter] : []}
            onChange={(vals) => setToFilter(vals[0] ?? "")}
          />
          {(fromFilter || toFilter) && (
            <Button
              size="small"
              variant="quiet"
              className="written-docs-filter-clear"
              onClick={() => {
                setFromFilter("");
                setToFilter("");
              }}
            >
              重置
            </Button>
          )}
        </div>
      )}

      <div
        className="written-docs-list paper-scroll-body"
        onScroll={(e) => {
          const el = e.currentTarget;
          if (remainingThreads > 0 && el.scrollHeight - el.scrollTop - el.clientHeight < 160) {
            setVisibleLimit((n) => n + DOCS_PAGE_SIZE);
          }
        }}
      >
        {listError != null ? (
          <div className="written-doc-pad">
            <ActionableErrorNotice
              error={listError}
              overrides={WRITTEN_ERROR_OVERRIDES}
              onRetry={() => void onRefreshList()}
            />
          </div>
        ) : !docsList ? (
          <div className="written-doc-pad">
            <EmptyState inline loading loadingText="正在加载文档目录…" />
          </div>
        ) : totalShown === 0 ? (
          <div className="written-doc-pad">
            <EmptyState
              inline
              title={totalCatalogDocs ? "没有匹配的文档" : "docs/ 暂无交流文档"}
              text={totalCatalogDocs ? "调整发件人、收件人或关键词试试。" : "成员使用 write_doc 发布编号文档后会出现在这里。"}
            />
          </div>
        ) : (
          <>
            {visibleThreads.map((thread) => (
              <div key={thread.seq} className="written-doc-thread">
                {thread.main.map((doc) => (
                  <button
                    key={doc.name}
                    type="button"
                    className="written-doc-row"
                    onClick={() => onOpenDoc(doc.name)}
                  >
                    <span className="written-doc-row-top">
                      <span className="written-doc-badge">{thread.seqLabel}</span>
                      <span className="written-doc-row-title">{doc.title}</span>
                    </span>
                    <span className="written-doc-row-meta">{docMetaLine(doc, memberNames)}</span>
                  </button>
                ))}
                {thread.replies.length > 0 && (
                  <div className="written-doc-replies">
                    {thread.replies.map((reply) => (
                      <button
                        key={reply.name}
                        type="button"
                        className="written-doc-row is-reply"
                        onClick={() => onOpenDoc(reply.name)}
                      >
                        <span className="written-doc-row-top">
                          <span className="written-doc-badge is-reply">{thread.seqLabel}re</span>
                          <span className="written-doc-row-title">{reply.title}</span>
                        </span>
                        <span className="written-doc-row-meta">{docMetaLine(reply, memberNames)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}

            {remainingThreads > 0 && (
              <div className="written-docs-more">
                <Button size="small" variant="quiet" onClick={() => setVisibleLimit((n) => n + DOCS_PAGE_SIZE)}>
                  展开更多主题（剩余 {remainingThreads} 组）
                </Button>
              </div>
            )}

            {remainingThreads === 0 && filteredUnnumbered.length > 0 && (
              <>
                <div className="written-doc-section-label">其他文档</div>
                {filteredUnnumbered.map((doc) => (
                  <button
                    key={doc.name}
                    type="button"
                    className="written-doc-row"
                    onClick={() => onOpenDoc(doc.name)}
                  >
                    <span className="written-doc-row-top">
                      <span className="written-doc-badge is-muted">MD</span>
                      <span className="written-doc-row-title">{doc.title}</span>
                    </span>
                    <span className="written-doc-row-meta">{docMetaLine(doc, memberNames)}</span>
                  </button>
                ))}
              </>
            )}
          </>
        )}
      </div>
    </>
  );
}
