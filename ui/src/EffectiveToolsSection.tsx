import { useMemo, useState } from "react";
import { Button, Field, HelpTip, Notice, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { unsupportedAdapterToolWarning } from "./ToolSelectionField.js";
import type {
  AdapterCapabilitiesMap,
  ResolvedIdentityTool,
  ToolCatalog,
  ToolSelection,
} from "./types.js";

type ToolLayer = "identity" | "shared" | "member";

const KIND_LABELS: Record<ToolSelection["kind"], string> = {
  combination: "组合",
  skill: "Skill",
  mcp: "MCP",
};

const LAYER_LABELS: Record<ToolLayer, string> = {
  identity: "身份自带",
  shared: "全组共享",
  member: "岗位追加",
};

const selectionKey = (sel: Pick<ToolSelection, "kind" | "id">) => `${sel.kind}:${sel.id}`;

interface ConcreteToolRef {
  kind: "skill" | "mcp";
  id: string;
  name: string;
  targetId: string;
  digest: string;
  layer: ToolLayer;
  selectionKey: string;
}

interface ConflictSummary {
  targetKey: string;
  name: string;
  layers: ToolLayer[];
}

function expandSelectionsToConcrete(
  selections: readonly ToolSelection[],
  layer: ToolLayer,
  toolsCatalog: ToolCatalog | undefined,
): ConcreteToolRef[] {
  if (!selections.length) return [];
  const skillMap = new Map((toolsCatalog?.skills ?? []).map((s) => [s.id, s]));
  const mcpMap = new Map((toolsCatalog?.mcps ?? []).map((m) => [m.id, m]));
  const comboMap = new Map((toolsCatalog?.combinations ?? []).map((c) => [c.id, c]));
  const out: ConcreteToolRef[] = [];

  const pushConcrete = (kind: "skill" | "mcp", id: string, selKey: string) => {
    const item = kind === "skill" ? skillMap.get(id) : mcpMap.get(id);
    out.push({
      kind,
      id,
      name: item?.name ?? id,
      targetId: item?.targetId ?? id,
      digest: item?.digest ?? "",
      layer,
      selectionKey: selKey,
    });
  };

  for (const sel of selections) {
    const selKey = selectionKey(sel);
    if (sel.kind === "combination") {
      const combo = comboMap.get(sel.id);
      for (const child of combo?.items ?? []) {
        pushConcrete(child.kind, child.id, selKey);
      }
    } else {
      pushConcrete(sel.kind, sel.id, selKey);
    }
  }
  return out;
}

export interface EffectiveToolsSectionProps {
  identityTools?: readonly ResolvedIdentityTool[];
  identityRawTools?: readonly ToolSelection[];
  sharedTools: readonly ToolSelection[];
  memberTools: ToolSelection[];
  toolsCatalog?: ToolCatalog;
  /** True while the tool catalog is still loading; suppresses the empty-catalog hint. */
  loading?: boolean;
  targetId?: string;
  adapterCapabilities?: AdapterCapabilitiesMap;
  onChangeMemberTools: (next: ToolSelection[]) => void;
}

export function EffectiveToolsSection({
  identityTools,
  identityRawTools,
  sharedTools,
  memberTools,
  toolsCatalog,
  loading = false,
  targetId,
  adapterCapabilities,
  onChangeMemberTools,
}: EffectiveToolsSectionProps) {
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

  const memberSelectedKeys = useMemo(() => new Set(memberTools.map(selectionKey)), [memberTools]);

  const { identityChips, sharedChips, conflictKeys, conflictNotices, allAdapterSelections } = useMemo(() => {
    const idConcrete: ConcreteToolRef[] =
      identityTools !== undefined
        ? identityTools.map((t) => ({
            kind: t.kind,
            id: t.id,
            name: t.name,
            targetId: t.targetId,
            digest: t.digest,
            layer: "identity" as const,
            selectionKey: `${t.kind}:${t.id}`,
          }))
        : expandSelectionsToConcrete(identityRawTools ?? [], "identity", toolsCatalog);

    const sharedConcrete = expandSelectionsToConcrete(sharedTools, "shared", toolsCatalog);
    const memberConcrete = expandSelectionsToConcrete(memberTools, "member", toolsCatalog);

    const byTarget = new Map<string, ConcreteToolRef[]>();
    for (const item of [...idConcrete, ...sharedConcrete, ...memberConcrete]) {
      const tKey = `${item.kind}:${item.targetId}`;
      const list = byTarget.get(tKey);
      if (list) list.push(item);
      else byTarget.set(tKey, [item]);
    }

    const conflicts: ConflictSummary[] = [];
    const conflictSelKeys = new Set<string>();
    for (const [targetKey, items] of byTarget) {
      const digests = new Set(items.map((item) => item.digest).filter(Boolean));
      const ids = new Set(items.map((item) => item.id));
      const hasConflict = digests.size > 1 || (digests.size === 0 && ids.size > 1);
      if (!hasConflict) continue;
      const layers = [...new Set(items.map((item) => item.layer))];
      conflicts.push({ targetKey, name: items[0]?.name ?? targetKey, layers });
      for (const item of items) {
        conflictSelKeys.add(`${item.layer}:${item.selectionKey}`);
      }
    }

    const idChipList = idConcrete.map((t) => ({
      key: `identity:${t.kind}:${t.id}`,
      text: `${t.kind === "mcp" ? "MCP" : "Skill"} · ${t.name}`,
      title: t.name,
      conflict: conflictSelKeys.has(`identity:${t.selectionKey}`),
    }));

    const sharedChipList = sharedTools.map((sel) => {
      const sKey = selectionKey(sel);
      const found = entryMap.get(sKey);
      return {
        key: `shared:${sKey}`,
        text: found
          ? `${KIND_LABELS[sel.kind]} · ${found.name}`
          : `${KIND_LABELS[sel.kind]} · ${t("written.tools.unknownTool", "未知工具（原 ID：{id}）", { id: sel.id })}`,
        title: found ? found.name : sel.id,
        missing: Boolean(toolsCatalog && !found),
        conflict: conflictSelKeys.has(`shared:${sKey}`),
      };
    });

    const mergedSelections: ToolSelection[] = [
      ...(identityRawTools ??
        (identityTools ?? []).map((t) => ({ kind: t.kind, id: t.id }))),
      ...sharedTools,
      ...memberTools,
    ];

    return {
      identityChips: idChipList,
      sharedChips: sharedChipList,
      conflictKeys: conflictSelKeys,
      conflictNotices: conflicts,
      allAdapterSelections: mergedSelections,
    };
  }, [identityTools, identityRawTools, sharedTools, memberTools, toolsCatalog, entryMap]);

  const adapterWarning = useMemo(
    () => unsupportedAdapterToolWarning(targetId, adapterCapabilities, allAdapterSelections, toolsCatalog),
    [targetId, adapterCapabilities, allAdapterSelections, toolsCatalog],
  );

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

  const toggleMemberTool = (kind: ToolSelection["kind"], id: string) => {
    const key = `${kind}:${id}`;
    if (memberSelectedKeys.has(key)) {
      onChangeMemberTools(memberTools.filter((item) => selectionKey(item) !== key));
    } else {
      onChangeMemberTools([...memberTools, { kind, id }]);
    }
  };

  useUiLocale();
  const totalCount = identityChips.length + sharedChips.length + memberTools.length;

  return (
    <Field
      label={t("written.effTools.label", "本席位生效工具（共 {n} 项）", { n: totalCount })}
      helpTip={
        <HelpTip
          fieldLabel={t("written.effTools.label", "本席位生效工具（共 {n} 项）", { n: totalCount })}
          content={t(
            "written.tip.member.effectiveTools",
            "展示身份自带、全组共享（只读继承）与岗位追加的全部生效工具，仅岗位追加项可增删。",
          )}
        />
      }
    >
      <div className="written-tool-picker">
        <div className="written-tool-bar">
          <div className="written-tool-chips">
            {totalCount === 0 ? (
              <span className="written-tool-empty">
                {t("written.effTools.empty", "当前无生效工具（可点右侧追加岗位工具）")}
              </span>
            ) : (
              <>
                {identityChips.map((chip) => (
                  <span
                    key={chip.key}
                    className={`written-eff-tool-chip is-identity${chip.conflict ? " is-conflict" : ""}`}
                    title={chip.title}
                  >
                    <span className="written-eff-tool-src">{t("written.effTools.srcIdentity", "身份自带")}</span>
                    <span className="written-tool-chip-text">{chip.text}</span>
                    {chip.conflict && <span className="written-eff-tool-clash">{t("written.effTools.clash", "冲突")}</span>}
                  </span>
                ))}

                {sharedChips.map((chip) => (
                  <span
                    key={chip.key}
                    className={`written-eff-tool-chip is-shared${chip.missing ? " is-missing" : ""}${chip.conflict ? " is-conflict" : ""}`}
                    title={chip.title}
                  >
                    <span className="written-eff-tool-src">{t("written.effTools.srcShared", "全组共享")}</span>
                    <span className="written-tool-chip-text">{chip.text}</span>
                    {chip.conflict && <span className="written-eff-tool-clash">{t("written.effTools.clash", "冲突")}</span>}
                  </span>
                ))}

                {memberTools.map((sel) => {
                  const sKey = selectionKey(sel);
                  const found = entryMap.get(sKey);
                  const missing = Boolean(toolsCatalog && !found);
                  const conflict = conflictKeys.has(`member:${sKey}`);
                  const text = found
                    ? `${KIND_LABELS[sel.kind]} · ${found.name}`
                    : `${KIND_LABELS[sel.kind]} · ${t("written.tools.unknownTool", "未知工具（原 ID：{id}）", { id: sel.id })}`;
                  return (
                    <span
                      key={`member:${sKey}`}
                      className={`written-eff-tool-chip is-member${missing ? " is-missing" : ""}${conflict ? " is-conflict" : ""}`}
                      title={found ? found.name : (sel.version ? `${sel.id} @ ${sel.version}` : sel.id)}
                    >
                      <span className="written-eff-tool-src">{t("written.effTools.srcMember", "岗位追加")}</span>
                      <span className="written-tool-chip-text">{text}</span>
                      {conflict && <span className="written-eff-tool-clash">{t("written.effTools.clash", "冲突")}</span>}
                      <button
                        type="button"
                        className="written-tool-chip-remove"
                        aria-label={`${t("written.action.remove", "移除")} ${sel.id}`}
                        onClick={() => onChangeMemberTools(memberTools.filter((item) => selectionKey(item) !== sKey))}
                      >
                        ×
                      </button>
                    </span>
                  );
                })}
              </>
            )}
          </div>

          <div className="written-tool-actions">
            {memberTools.length > 0 && (
              <Button size="small" variant="quiet" onClick={() => onChangeMemberTools([])}>
                {t("written.effTools.clearAdd", "清空追加")}
              </Button>
            )}
            <Button size="small" variant="quiet" onClick={() => setOpen((v) => !v)}>
              {open ? t("written.tools.collapse", "收起") : t("written.effTools.addBtn", "追加工具")}
            </Button>
          </div>
        </div>

        {open && (
          <div className="written-tool-panel">
            <input
              className="sp-input"
              value={query}
              placeholder={t("written.effTools.searchPh", "搜索并勾选要为本岗位追加的 Skill、MCP 或组合…")}
              onChange={(e) => setQuery(e.target.value)}
            />
            {loading && catalogEntries.length === 0 ? (
              <p className="written-tool-panel-empty" role="status" aria-busy="true">
                {t("written.tools.catalogLoading", "正在读取工具库…")}
              </p>
            ) : filtered.length === 0 ? (
              <p className="written-tool-panel-empty">
                {catalogEntries.length === 0 ? "工具库暂无可用 Skill / MCP / 组合。" : "未找到匹配工具。"}
              </p>
            ) : (
              <div className="written-tool-list">
                {filtered.map((entry) => {
                  const key = selectionKey(entry);
                  const checked = memberSelectedKeys.has(key);
                  return (
                    <button
                      key={key}
                      type="button"
                      className={`written-mention-option${checked ? " is-selected" : ""}`}
                      onClick={() => toggleMemberTool(entry.kind, entry.id)}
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

      {conflictNotices.length > 0 && (
        <Notice
          tone="error"
          text={conflictNotices
            .map((c) => {
              const layerText = c.layers.map((l) => `「${LAYER_LABELS[l]}」`).join("与");
              return `工具「${c.name}」在${layerText}中存在不同版本，保存或启动时将被拦截，请移除或统一其中一项。`;
            })
            .join(" ")}
        />
      )}
      {adapterWarning && <Notice tone="warn" text={adapterWarning} />}
    </Field>
  );
}
