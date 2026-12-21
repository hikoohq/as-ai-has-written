import { useMemo, useState, type ReactNode } from "react";
import { Button, Field, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { AdapterCapabilitiesMap, ToolCatalog, ToolSelection } from "./types.js";

const KIND_LABELS: Record<ToolSelection["kind"], string> = {
  combination: "组合",
  skill: "Skill",
  mcp: "MCP",
};

const selectionKey = (sel: Pick<ToolSelection, "kind" | "id">) => `${sel.kind}:${sel.id}`;

export function unsupportedAdapterToolWarning(
  targetId: string | undefined,
  adapterCapabilities: AdapterCapabilitiesMap | undefined,
  selections: readonly ToolSelection[],
  toolsCatalog: ToolCatalog | undefined,
): string | null {
  if (!targetId || !adapterCapabilities || selections.length === 0) return null;
  const caps = adapterCapabilities[targetId];
  if (!caps || (caps.mcp && caps.skills)) return null;

  const comboMap = new Map((toolsCatalog?.combinations ?? []).map((c) => [c.id, c]));
  const mcpNames = new Set<string>();
  const skillNames = new Set<string>();

  for (const sel of selections) {
    if (sel.kind === "mcp") {
      mcpNames.add(sel.id);
    } else if (sel.kind === "skill") {
      skillNames.add(sel.id);
    } else if (sel.kind === "combination") {
      const combo = comboMap.get(sel.id);
      for (const item of combo?.items ?? []) {
        if (item.kind === "mcp") mcpNames.add(item.id);
        else if (item.kind === "skill") skillNames.add(item.id);
      }
    }
  }

  const parts: string[] = [];
  if (!caps.mcp && mcpNames.size > 0) parts.push(`普通 MCP（${[...mcpNames].join("、")}）`);
  if (!caps.skills && skillNames.size > 0) parts.push(`Skill（${[...skillNames].join("、")}）`);
  if (!parts.length) return null;
  return `当前 AI 引擎「${targetId}」不支持${parts.join("与")}，启动该成员时将被拦截；建议改为仅配置在支持该能力的成员岗位层。`;
}

export interface ToolSelectionFieldProps {
  label: ReactNode;
  helpTip?: ReactNode;
  hint?: string;
  toolsCatalog?: ToolCatalog;
  /** True while the tool catalog is still loading; suppresses the empty-catalog hint. */
  loading?: boolean;
  value: ToolSelection[];
  onChange: (next: ToolSelection[]) => void;
}

export function ToolSelectionField({
  label,
  helpTip,
  hint,
  toolsCatalog,
  loading = false,
  value,
  onChange,
}: ToolSelectionFieldProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const catalogEntries = useMemo(() => {
    const entries: { kind: ToolSelection["kind"]; id: string; name: string; detail: string }[] = [];
    for (const c of toolsCatalog?.combinations ?? []) {
      entries.push({ kind: "combination", id: c.id, name: c.name, detail: `${c.items.length} 项` });
    }
    for (const s of toolsCatalog?.skills ?? []) {
      entries.push({ kind: "skill", id: s.id, name: s.name, detail: s.targetId });
    }
    for (const m of toolsCatalog?.mcps ?? []) {
      entries.push({ kind: "mcp", id: m.id, name: m.name, detail: m.targetId });
    }
    return entries;
  }, [toolsCatalog]);

  const entryMap = useMemo(
    () => new Map(catalogEntries.map((entry) => [selectionKey(entry), entry])),
    [catalogEntries],
  );

  const selectedKeys = useMemo(() => new Set(value.map(selectionKey)), [value]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return catalogEntries;
    return catalogEntries.filter(
      (entry) =>
        entry.name.toLowerCase().includes(q) ||
        entry.id.toLowerCase().includes(q) ||
        entry.detail.toLowerCase().includes(q) ||
        KIND_LABELS[entry.kind].toLowerCase().includes(q),
    );
  }, [catalogEntries, query]);

  const toggle = (kind: ToolSelection["kind"], id: string) => {
    const key = `${kind}:${id}`;
    if (selectedKeys.has(key)) {
      onChange(value.filter((item) => selectionKey(item) !== key));
    } else {
      onChange([...value, { kind, id }]);
    }
  };

  useUiLocale();
  const remove = (key: string) => {
    onChange(value.filter((item) => selectionKey(item) !== key));
  };

  return (
    <Field label={label} helpTip={helpTip} hint={hint}>
      <div className="written-tool-picker">
        <div className="written-tool-bar">
          <div className="written-tool-chips">
            {value.length === 0 ? (
              <span className="written-tool-empty">{t("written.tools.empty", "未选择工具")}</span>
            ) : (
              value.map((sel) => {
                const key = selectionKey(sel);
                const found = entryMap.get(key);
                const missing = Boolean(toolsCatalog && !found);
                const text = found ? `${KIND_LABELS[sel.kind]} · ${found.name}` : `${KIND_LABELS[sel.kind]} · ${sel.id}`;
                return (
                  <span
                    key={key}
                    className={`written-tool-chip${missing ? " is-missing" : ""}`}
                    title={sel.version ? `${sel.id} @ ${sel.version}` : sel.id}
                  >
                    <span className="written-tool-chip-text">{text}</span>
                    <button
                      type="button"
                      className="written-tool-chip-remove"
                      aria-label={`${t("written.action.remove", "移除")} ${sel.id}`}
                      onClick={() => remove(key)}
                    >
                      ×
                    </button>
                  </span>
                );
              })
            )}
          </div>
          <div className="written-tool-actions">
            {value.length > 0 && (
              <Button size="small" variant="quiet" onClick={() => onChange([])}>
                {t("written.action.clear", "清空")}
              </Button>
            )}
            <Button size="small" variant="quiet" onClick={() => setOpen((v) => !v)}>
              {open ? t("written.tools.collapse", "收起") : t("written.tools.pick", "选择工具")}
            </Button>
          </div>
        </div>

        {open && (
          <div className="written-tool-panel">
            <input
              className="sp-input"
              value={query}
              placeholder={t("written.tools.searchPh", "搜索 Skill、MCP 或工具组合…")}
              onChange={(e) => setQuery(e.target.value)}
            />
            {loading && catalogEntries.length === 0 ? (
              <p className="written-tool-panel-empty" role="status" aria-busy="true">
                {t("written.tools.catalogLoading", "正在读取工具库…")}
              </p>
            ) : filtered.length === 0 ? (
              <p className="written-tool-panel-empty">
                {catalogEntries.length === 0
                  ? t("written.tools.catalogEmpty", "工具库暂无可用 Skill / MCP / 组合。")
                  : t("written.tools.noMatch", "未找到匹配工具。")}
              </p>
            ) : (
              <div className="written-tool-list">
                {filtered.map((entry) => {
                  const key = selectionKey(entry);
                  const checked = selectedKeys.has(key);
                  return (
                    <button
                      key={key}
                      type="button"
                      className={`written-mention-option${checked ? " is-selected" : ""}`}
                      onClick={() => toggle(entry.kind, entry.id)}
                    >
                      <input type="checkbox" readOnly checked={checked} tabIndex={-1} />
                      <span className="written-tool-kind">{KIND_LABELS[entry.kind]}</span>
                      <span className="written-tool-name">{entry.name}</span>
                      <span className="written-mention-option-meta">{entry.detail}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </Field>
  );
}
