import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useUiBridge } from "@hikoo-core/ai-weaver-ui/react";
import type { DocReadResponse, DocsListResponse } from "./types.js";

export interface UseWorkspaceDocsOptions {
  /** When true (e.g. Docs tab is active), fetch immediately without stagger delay. */
  immediate?: boolean;
  /** When `immediate` is false, wait until `ready` (chat loaded) before starting the stagger timer. */
  ready?: boolean;
  /** Stagger delay in milliseconds after `ready` (default 120ms); cancelled immediately on workspace switch. */
  delayMs?: number;
}

export function useWorkspaceDocs(
  workspaceId: string,
  docsSignal: number,
  options?: UseWorkspaceDocsOptions,
) {
  const immediate = options?.immediate ?? true;
  const ready = options?.ready ?? true;
  const delayMs = options?.delayMs ?? 120;
  const bridge = useUiBridge();
  const [docsList, setDocsList] = useState<DocsListResponse | null>(null);
  const [docsError, setDocsError] = useState<unknown>(null);
  const [readingName, setReadingName] = useState<string | null>(null);
  const [readingDoc, setReadingDoc] = useState<DocReadResponse | null>(null);
  const [readingLoading, setReadingLoading] = useState(false);
  const [readingError, setReadingError] = useState<unknown>(null);

  const wsSeqRef = useRef(0);
  const loadedWorkspaceRef = useRef<string | null>(null);
  const lastDocsSignal = useRef(docsSignal);
  const docReadSeqRef = useRef(0);
  const readingNameRef = useRef<string | null>(null);
  readingNameRef.current = readingName;

  const knownDocNamesRef = useRef<{ key: string; set: Set<string> }>({ key: "", set: new Set() });
  const knownDocNames = useMemo(() => {
    const names = new Set<string>();
    for (const thread of docsList?.groups ?? []) {
      for (const doc of thread.main) names.add(doc.name);
      for (const doc of thread.replies) names.add(doc.name);
    }
    for (const doc of docsList?.ungrouped ?? []) names.add(doc.name);
    const key = [...names].sort().join("\0");
    if (key === knownDocNamesRef.current.key) return knownDocNamesRef.current.set;
    knownDocNamesRef.current = { key, set: names };
    return names;
  }, [docsList]);

  const loadDocs = useCallback(async () => {
    if (!bridge) return;
    const seq = wsSeqRef.current;
    loadedWorkspaceRef.current = workspaceId;
    try {
      const data = await bridge.invoke<DocsListResponse>("docs.list", { workspaceId });
      if (seq !== wsSeqRef.current) return;
      setDocsList(data);
      setDocsError(null);
    } catch (err) {
      if (seq !== wsSeqRef.current) return;
      if (loadedWorkspaceRef.current === workspaceId) loadedWorkspaceRef.current = null;
      setDocsError(err);
    }
  }, [bridge, workspaceId]);

  const readDoc = useCallback(
    (docName: string) => {
      if (!bridge) return;
      setReadingName(docName);
      setReadingLoading(true);
      setReadingError(null);
      const readSeq = ++docReadSeqRef.current;
      void bridge
        .invoke<DocReadResponse>("docs.read", { workspaceId, name: docName })
        .then((res) => {
          if (readSeq !== docReadSeqRef.current) return;
          setReadingDoc(res);
          setReadingError(null);
        })
        .catch((err) => {
          if (readSeq !== docReadSeqRef.current) return;
          setReadingDoc(null);
          setReadingError(err);
        })
        .finally(() => {
          if (readSeq === docReadSeqRef.current) setReadingLoading(false);
        });
    },
    [bridge, workspaceId],
  );

  const closeReader = useCallback(() => {
    docReadSeqRef.current++;
    setReadingName(null);
    setReadingDoc(null);
    setReadingError(null);
    setReadingLoading(false);
  }, []);

  useEffect(() => {
    wsSeqRef.current++;
    docReadSeqRef.current++;
    loadedWorkspaceRef.current = null;
    setDocsList(null);
    setDocsError(null);
    setReadingName(null);
    setReadingDoc(null);
    setReadingError(null);
    setReadingLoading(false);
    return () => {
      wsSeqRef.current++;
    };
  }, [workspaceId]);

  useEffect(() => {
    if (!bridge || !workspaceId) return;
    if (loadedWorkspaceRef.current === workspaceId) return;
    if (immediate) {
      void loadDocs();
      return;
    }
    if (!ready) return;
    const seq = wsSeqRef.current;
    const timer = window.setTimeout(() => {
      if (seq === wsSeqRef.current && loadedWorkspaceRef.current !== workspaceId) {
        void loadDocs();
      }
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [bridge, workspaceId, immediate, ready, delayMs, loadDocs]);

  useEffect(() => {
    if (lastDocsSignal.current === docsSignal) return;
    lastDocsSignal.current = docsSignal;
    void loadDocs();
    if (readingNameRef.current) readDoc(readingNameRef.current);
  }, [docsSignal, loadDocs, readDoc]);

  return {
    knownDocNames,
    docsList,
    docsError,
    readingName,
    readingDoc,
    readingLoading,
    readingError,
    loadDocs,
    readDoc,
    closeReader,
  };
}
