import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useUiBridge, formatVortexError } from "@hikoo-core/ai-weaver-ui/react";
import type { DocReadResponse, DocsListResponse } from "./types.js";

export function useWorkspaceDocs(workspaceId: string, docsSignal: number) {
  const bridge = useUiBridge();
  const [docsList, setDocsList] = useState<DocsListResponse | null>(null);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [readingName, setReadingName] = useState<string | null>(null);
  const [readingDoc, setReadingDoc] = useState<DocReadResponse | null>(null);
  const [readingLoading, setReadingLoading] = useState(false);
  const [readingError, setReadingError] = useState<string | null>(null);

  const wsSeqRef = useRef(0);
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
    try {
      const data = await bridge.invoke<DocsListResponse>("docs.list", { workspaceId });
      if (seq !== wsSeqRef.current) return;
      setDocsList(data);
      setDocsError(null);
    } catch (err) {
      if (seq !== wsSeqRef.current) return;
      setDocsError(formatVortexError(err));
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
          setReadingError(formatVortexError(err));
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
    setDocsList(null);
    setDocsError(null);
    setReadingName(null);
    setReadingDoc(null);
    setReadingError(null);
    setReadingLoading(false);
    void loadDocs();
  }, [workspaceId, loadDocs]);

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
