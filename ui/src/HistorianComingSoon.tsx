import { useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";

function HistorianScrollEmblem() {
  return (
    <span className="written-historian-cs-emblem" aria-hidden="true">
      <svg viewBox="0 0 64 64" fill="none">
        <rect
          x="13"
          y="10"
          width="38"
          height="44"
          rx="5"
          fill="var(--sp-paper-sunken)"
          stroke="var(--sp-ink)"
          strokeWidth="1.5"
        />
        <path d="M10 17h44M10 47h44" stroke="var(--sp-gold)" strokeWidth="1.4" strokeLinecap="round" />
        <path
          d="M21 25h22M21 31.5h17M21 38h12"
          stroke="var(--sp-ink-2)"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <rect
          x="36"
          y="33"
          width="10"
          height="10"
          rx="2"
          fill="var(--sp-seal-soft)"
          stroke="var(--sp-seal)"
          strokeWidth="1.35"
        />
        <path d="M39 38h4M41 36v4" stroke="var(--sp-seal)" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
    </span>
  );
}

function PillarIcon({ kind }: { kind: "tiers" | "distill" | "preserved" }) {
  if (kind === "tiers") {
    return (
      <svg className="written-historian-cs-pillar-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <path d="M10 3.2 16.8 6.8 10 10.4 3.2 6.8 10 3.2Z" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" />
        <path d="M3.6 10.4 10 13.8l6.4-3.4M3.6 13.8 10 17.2l6.4-3.4" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (kind === "distill") {
    return (
      <svg className="written-historian-cs-pillar-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <path d="M4.2 4.5h11.6L11.6 10v4.8l-3.2 1.6V10L4.2 4.5Z" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <svg className="written-historian-cs-pillar-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M5.5 3.5h6.5l3.5 3.5v9.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-12a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" />
      <path d="M12 3.5V7h3.5M7.5 11.2l1.8 1.8 3.4-3.6" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function getHistorianComingSoonContent() {
  return {
    title: t("written.historian.cs.title", "知识库"),
    badge: t("written.historian.cs.badge", "即将上线 · Coming Soon"),
    subtitle: t(
      "written.historian.cs.subtitle",
      "知识沉淀与自动归档体验正在精心打磨，即将随后续版本正式开放。",
    ),
    pillarsAria: t("written.historian.cs.pillarsAria", "即将开放的能力"),
    pillars: [
      {
        id: "tiers" as const,
        title: t("written.historian.cs.pillar1Title", "三层开放知识库"),
        desc: t(
          "written.historian.cs.pillar1Desc",
          "全局、仓库与工作区三层有序沉淀，纯本地 Markdown 文件，零平台锁定。",
        ),
      },
      {
        id: "distill" as const,
        title: t("written.historian.cs.pillar2Title", "群聊与会话提炼"),
        desc: t(
          "written.historian.cs.pillar2Desc",
          "从项目组协作与历史会话提炼可复用结论，生成草稿审阅后再落盘。",
        ),
      },
      {
        id: "preserved" as const,
        title: t("written.historian.cs.pillar3Title", "既有笔记完好保留"),
        desc: t(
          "written.historian.cs.pillar3Desc",
          "本地已有的知识文档与工作区笔记保持原样，待功能开放后无缝衔接。",
        ),
      },
    ],
    footNote: t(
      "written.historian.cs.footNote",
      "当前阶段已静默暂停全部后台定时归档与模型调用，零额外额度消耗。",
    ),
  };
}

/**
 * Restrained Paper & Ink Coming Soon view shown on the primary `written-historian`
 * bookmark when `HISTORIAN_FEATURE_MODE` is `"coming-soon"`. Performs zero RPCs
 * and zero model invocations.
 */
export function HistorianComingSoon() {
  useUiLocale();
  const copy = getHistorianComingSoonContent();

  return (
    <div
      className="written-historian-page written-historian-cs-stage"
      data-section="historian"
      data-historian-mode="coming-soon"
    >
      <section className="written-historian-cs-sheet" aria-labelledby="written-historian-cs-title">
        <header className="written-historian-cs-hero">
          <HistorianScrollEmblem />
          <div className="written-historian-cs-copy">
            <div className="written-historian-cs-title-row">
              <h1 id="written-historian-cs-title" className="written-historian-cs-title">
                {copy.title}
              </h1>
              <span className="written-historian-cs-badge">{copy.badge}</span>
            </div>
            <p className="written-historian-cs-subtitle">{copy.subtitle}</p>
          </div>
        </header>

        <div className="written-historian-cs-pillars" role="list" aria-label={copy.pillarsAria}>
          {copy.pillars.map((pillar) => (
            <article key={pillar.id} className="written-historian-cs-pillar" role="listitem">
              <div className="written-historian-cs-pillar-head">
                <PillarIcon kind={pillar.id} />
                <h2 className="written-historian-cs-pillar-title">{pillar.title}</h2>
              </div>
              <p className="written-historian-cs-pillar-desc">{pillar.desc}</p>
            </article>
          ))}
        </div>

        <footer className="written-historian-cs-foot" role="note">
          <span className="written-historian-cs-foot-dot" aria-hidden="true" />
          <span className="written-historian-cs-foot-text">{copy.footNote}</span>
        </footer>
      </section>
    </div>
  );
}
