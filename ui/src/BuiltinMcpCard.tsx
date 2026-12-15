import { useEffect, useId, useState } from "react";
import { useUiBridge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import type { BuiltinMcpListResult, BuiltinMcpServerInfo } from "./types.js";

export interface BuiltinMcpCardProps {
  scope: "member" | "secretary";
}

function localizedCopy(scope: "member" | "secretary"): { title: string; desc: string } {
  if (scope === "secretary") {
    return {
      title: t("written.builtinMcp.secretary.title", "秘书调度内置 MCP"),
      desc: t(
        "written.builtinMcp.secretary.desc",
        "由 Hikoo 在启动秘书会话时自动注入，按上方授权权限域开放记忆、项目组只读巡检、提案审批与前代历史回查，不可删改。",
      ),
    };
  }
  return {
    title: t("written.builtinMcp.member.title", "项目组群聊内置 MCP"),
    desc: t(
      "written.builtinMcp.member.desc",
      "由 Hikoo 在启动成员会话时自动按席位注入，提供群聊协作、文档、实时进展与负责人管理能力，不可删改。",
    ),
  };
}

export function BuiltinMcpCard({ scope }: BuiltinMcpCardProps) {
  const bridge = useUiBridge();
  useUiLocale();
  const panelId = useId();
  const [server, setServer] = useState<BuiltinMcpServerInfo | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<BuiltinMcpListResult>("hostMcp.builtin.list", {})
      .then((res) => {
        if (!alive) return;
        const matched = Array.isArray(res?.items)
          ? (res.items.find((item) => item.scope === scope) ?? null)
          : null;
        setServer(matched);
      })
      .catch(() => {
        if (alive) setServer(null);
      });
    return () => {
      alive = false;
    };
  }, [bridge, scope]);

  if (!server) return null;

  const copy = localizedCopy(scope);

  return (
    <div className="written-builtin-mcp" data-open={open ? "true" : "false"}>
      <button
        type="button"
        className="written-builtin-mcp-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={
          open
            ? t("written.builtinMcp.collapseLabel", "收起 {name} 工具清单", { name: server.name })
            : t("written.builtinMcp.expandLabel", "展开查看 {name} 工具清单", { name: server.name })
        }
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="written-builtin-mcp-main">
          <span className="written-builtin-mcp-top">
            <code className="written-builtin-mcp-name">{server.name}</code>
            <span className="written-builtin-mcp-badge">
              {t("written.builtinMcp.badge", "系统内置 MCP · 自动注入 · 只读")}
            </span>
          </span>
          <span className="written-builtin-mcp-sub">
            <span>{copy.title}</span>
            <span className="written-builtin-mcp-source">
              {t("written.builtinMcp.source", "来源：{plugin} v{version}", {
                plugin: server.providerPluginId,
                version: server.providerVersion,
              })}
            </span>
          </span>
        </span>
        <span className="written-builtin-mcp-end">
          <span className="written-builtin-mcp-count">
            {t("written.builtinMcp.toolCount", "{count} 个工具", { count: server.tools.length })}
          </span>
          <span className="written-builtin-mcp-chev" aria-hidden="true">
            <svg viewBox="0 0 16 16">
              <path d="M4 6L8 10L12 6" vectorEffect="non-scaling-stroke" />
            </svg>
          </span>
        </span>
      </button>

      <div
        id={panelId}
        className="written-builtin-mcp-panel"
        data-open={open ? "true" : "false"}
        inert={!open}
      >
        <div className="written-builtin-mcp-inner">
          <div className="written-builtin-mcp-content">
            <p className="written-builtin-mcp-desc">{copy.desc}</p>
            {server.tools.length === 0 ? (
              <p className="written-builtin-mcp-empty">
                {t("written.builtinMcp.emptyTools", "当前未声明工具。")}
              </p>
            ) : (
              <ul className="written-builtin-mcp-tools">
                {server.tools.map((tool) => (
                  <li key={tool.name} className="written-builtin-mcp-tool">
                    <div className="written-builtin-mcp-tool-head">
                      <code className="written-builtin-mcp-tool-name">{tool.name}</code>
                      {tool.readOnly && (
                        <span className="written-builtin-mcp-ro">
                          {t("written.builtinMcp.toolReadOnly", "只读")}
                        </span>
                      )}
                    </div>
                    {tool.description && (
                      <p className="written-builtin-mcp-tool-desc">{tool.description}</p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
