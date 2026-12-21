import { useEffect, useState } from "react";
import { CollapsibleDocBlock, useUiBridge, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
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
  const [server, setServer] = useState<BuiltinMcpServerInfo | null>(null);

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
  const summaryTitle =
    scope === "member"
      ? t("written.builtinMcp.member.inlineShort", "内置 · 自动挂载")
      : copy.title;

  return (
    <CollapsibleDocBlock
      summary={
        <span className="written-builtin-mcp-summary">
          <code className="written-builtin-mcp-name">{server.name}</code>
          <span className="written-builtin-mcp-title">{summaryTitle}</span>
        </span>
      }
      badge={t("written.builtinMcp.toolCount", "{count} 个工具", { count: server.tools.length })}
      maxHeight={360}
    >
      <div className="written-builtin-mcp-content">
        <div className="written-builtin-mcp-meta">
          <span className="written-builtin-mcp-badge">
            {t("written.builtinMcp.badge", "系统内置 MCP · 自动注入 · 只读")}
          </span>
          <span className="written-builtin-mcp-source">
            {t("written.builtinMcp.source", "来源：{plugin} v{version}", {
              plugin: server.providerPluginId,
              version: server.providerVersion,
            })}
          </span>
        </div>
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
    </CollapsibleDocBlock>
  );
}
