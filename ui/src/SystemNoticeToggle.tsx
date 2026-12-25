import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PopoverPortal,
  useAnchoredPopover,
  useUiLocale,
  type ActionMenuItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { Icon } from "./Icon.js";
import {
  SYSTEM_NOTICE_HIDE_CATEGORIES,
  hideSystemNoticeCategory,
  readHideSystemNotices,
  readHiddenSystemNoticeCategories,
  setHideSystemNotices,
  setHiddenSystemNoticeCategories,
  subscribeHideSystemNotices,
  subscribeHiddenSystemNoticeCategories,
  toggleHiddenSystemNoticeCategory,
  type SystemNoticeHideCategory,
} from "./system-notice-pref.js";

export function useHideSystemNotices(): [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const [hidden, setHidden] = useState<boolean>(() => readHideSystemNotices());
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;

  useEffect(() => {
    const current = readHideSystemNotices();
    hiddenRef.current = current;
    setHidden(current);
    return subscribeHideSystemNotices((next) => {
      hiddenRef.current = next;
      setHidden(next);
    });
  }, []);

  const update = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(hiddenRef.current) : next;
    hiddenRef.current = resolved;
    setHideSystemNotices(resolved);
  }, []);

  return [hidden, update];
}

export function useHiddenSystemNoticeCategories() {
  const [hiddenCategories, setState] = useState<SystemNoticeHideCategory[]>(() => readHiddenSystemNoticeCategories());

  useEffect(() => {
    setState(readHiddenSystemNoticeCategories());
    return subscribeHiddenSystemNoticeCategories((next) => setState(next));
  }, []);

  const hiddenSet = useMemo(() => new Set<SystemNoticeHideCategory>(hiddenCategories), [hiddenCategories]);
  const toggleCategory = useCallback((category: SystemNoticeHideCategory) => {
    toggleHiddenSystemNoticeCategory(category);
  }, []);
  const hideCategory = useCallback((category: SystemNoticeHideCategory) => {
    hideSystemNoticeCategory(category);
  }, []);
  const showAll = useCallback(() => {
    setHiddenSystemNoticeCategories([]);
  }, []);
  const setCategories = useCallback((next: readonly SystemNoticeHideCategory[]) => {
    setHiddenSystemNoticeCategories(next);
  }, []);

  return {
    hiddenCategories,
    hiddenSet,
    hasHiddenCategories: hiddenCategories.length > 0,
    toggleCategory,
    hideCategory,
    showAll,
    setCategories,
  };
}

export function getSystemNoticeHideCategoryMeta(category: SystemNoticeHideCategory): {
  label: string;
  description: string;
} {
  switch (category) {
    case "routine":
      return {
        label: t("written.sn.filter.cat.routine.label", "巡检与定时提醒"),
        description: t("written.sn.filter.cat.routine.desc", "定时巡检、定时任务唤醒与常规空闲提醒"),
      };
    case "channel-delivery":
      return {
        label: t("written.sn.filter.cat.channelDelivery.label", "外部渠道回推告警"),
        description: t("written.sn.filter.cat.channelDelivery.desc", "微信等外部渠道回推失败或回复窗口失效提示"),
      };
    case "handoff":
      return {
        label: t("written.sn.filter.cat.handoff.label", "身份切换与会话接力"),
        description: t("written.sn.filter.cat.handoff.desc", "备选身份顶班、原身份恢复与会话换代交接"),
      };
    case "collab":
      return {
        label: t("written.sn.filter.cat.collab.label", "自动操作与协作动态"),
        description: t("written.sn.filter.cat.collab.desc", "自动执行回执与项目组生命周期状态更新"),
      };
  }
}

export function formatHiddenSystemNoticesSummary(count: number): string {
  return count === 1
    ? t("written.chat.onlySystemHiddenOne", "当前已隐藏 1 条系统提示")
    : t("written.chat.onlySystemHidden", "当前已隐藏 {count} 条系统提示", { count });
}

export function buildSystemNoticeHideAction(
  category: SystemNoticeHideCategory | null | undefined,
  onHideCategory?: (category: SystemNoticeHideCategory) => void,
): { label: string; title: string; onHide: () => void } | undefined {
  if (!category || !onHideCategory) return undefined;
  const meta = getSystemNoticeHideCategoryMeta(category);
  return {
    label: t("written.sn.filter.hideThisType", "隐藏此类提示"),
    title: t("written.sn.filter.hideThisTypeTitle", "隐藏「{category}」类系统提示，可随时在顶栏恢复显示", {
      category: meta.label,
    }),
    onHide: () => onHideCategory(category),
  };
}

export function buildHideSystemNoticesMenuItem(
  hidden: boolean,
  hiddenCount: number,
  onToggle: () => void,
  options?: { separatorBefore?: boolean },
): ActionMenuItem {
  return {
    id: "toggle-sys",
    label: t("written.sec.more.hideSys", "隐藏系统提示"),
    description: hidden && hiddenCount > 0 ? formatHiddenSystemNoticesSummary(hiddenCount) : undefined,
    checked: hidden,
    separatorBefore: options?.separatorBefore,
    onSelect: onToggle,
  };
}

export interface SystemNoticeToggleProps {
  hiddenCategories?: readonly SystemNoticeHideCategory[];
  hiddenCount?: number;
  categoryCounts?: Readonly<Partial<Record<SystemNoticeHideCategory, number>>>;
  onToggleCategory?: (category: SystemNoticeHideCategory) => void;
  onShowAll?: () => void;
  /** Legacy boolean props kept optional for compatibility. */
  hidden?: boolean;
  onToggle?: () => void;
}

export function SystemNoticeToggle({
  hiddenCategories,
  hiddenCount = 0,
  categoryCounts,
  onToggleCategory,
  onShowAll,
  hidden,
  onToggle,
}: SystemNoticeToggleProps) {
  useUiLocale();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const { anchorRef, popoverRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(open, close, {
    align: "end",
    offset: 6,
    matchWidth: false,
  });

  const interactiveCategories = Boolean(hiddenCategories && onToggleCategory);
  const activeHidden = interactiveCategories ? hiddenCategories!.length > 0 : Boolean(hidden);
  const hiddenSet = useMemo(
    () => new Set<SystemNoticeHideCategory>(hiddenCategories ?? []),
    [hiddenCategories],
  );

  const label = activeHidden
    ? hiddenCount > 0
      ? t("written.chat.systemNoticesHiddenShortCount", "提示已藏 ({count})", { count: hiddenCount })
      : t("written.chat.systemNoticesHiddenShort", "提示已藏")
    : t("written.chat.systemNoticesShort", "系统提示");
  const title = interactiveCategories
    ? activeHidden && hiddenCount > 0
      ? t("written.sn.filter.triggerTitleHidden", "按类型隐藏系统提示（本会话已隐藏 {count} 条）", { count: hiddenCount })
      : t("written.sn.filter.triggerTitle", "按类型筛选或隐藏系统提示")
    : activeHidden
      ? t("written.chat.showSystemNoticesTitle", "点击恢复显示系统提示")
      : t("written.chat.hideSystemNoticesTitle", "隐藏系统提示、巡检与空闲提醒（待审批卡片、用户与 AI 真实回复始终保留）");

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={`sp-button sp-button--small sp-button--quiet written-sys-notice-toggle${activeHidden ? " is-active" : ""}`}
        aria-pressed={!interactiveCategories ? activeHidden : undefined}
        aria-expanded={interactiveCategories ? open : undefined}
        aria-haspopup={interactiveCategories ? "dialog" : undefined}
        title={title}
        data-hide-system-notices={activeHidden ? "true" : "false"}
        data-action="system-notice-filter"
        onClick={() => {
          if (interactiveCategories) {
            setOpen((prev) => !prev);
          } else {
            onToggle?.();
          }
        }}
      >
        <Icon name={activeHidden ? "eye-off" : "eye"} />
        <span className="written-sys-notice-toggle-label">{label}</span>
      </button>

      {interactiveCategories && open && (
        <PopoverPortal>
          <div
            ref={popoverRef}
            className="written-sn-filter-popover"
            role="dialog"
            aria-label={t("written.sn.filter.popoverAria", "按类型隐藏系统提示")}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="written-sn-filter-head">
              <div className="written-sn-filter-title-wrap">
                <strong className="written-sn-filter-title">
                  {t("written.sn.filter.popoverTitle", "隐藏以下系统提示")}
                </strong>
                {hiddenCount > 0 && (
                  <span className="written-sn-filter-hidden-pill">
                    {t("written.sn.filter.hiddenNow", "已藏 {count}", { count: hiddenCount })}
                  </span>
                )}
              </div>
              {activeHidden && onShowAll && (
                <button
                  type="button"
                  className="written-sn-filter-show-all"
                  data-action="show-all-system-notices"
                  onClick={() => {
                    onShowAll();
                  }}
                >
                  {t("written.sn.filter.showAll", "全部显示")}
                </button>
              )}
            </div>

            <div className="written-sn-filter-list">
              {SYSTEM_NOTICE_HIDE_CATEGORIES.map((category) => {
                const meta = getSystemNoticeHideCategoryMeta(category);
                const checked = hiddenSet.has(category);
                const count = categoryCounts?.[category] ?? 0;
                return (
                  <label
                    key={category}
                    className={`written-sn-filter-row${checked ? " is-checked" : ""}`}
                    data-notice-category={category}
                  >
                    <input
                      type="checkbox"
                      className="written-sn-filter-check"
                      checked={checked}
                      onChange={() => onToggleCategory!(category)}
                    />
                    <span className="written-sn-filter-copy">
                      <span className="written-sn-filter-name-row">
                        <span className="written-sn-filter-name">{meta.label}</span>
                        {count > 0 && (
                          <span className="written-sn-filter-count" aria-hidden="true">
                            {count}
                          </span>
                        )}
                      </span>
                      <span className="written-sn-filter-desc">{meta.description}</span>
                    </span>
                  </label>
                );
              })}
            </div>

            <p className="written-sn-filter-foot">
              {t("written.sn.filter.keepCriticalHint", "审批卡片、阻断报错与真实对话始终保留。")}
            </p>
          </div>
        </PopoverPortal>
      )}
    </>
  );
}
