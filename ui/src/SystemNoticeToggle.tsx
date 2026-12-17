import { useCallback, useEffect, useRef, useState } from "react";
import { Button, useUiLocale, type ActionMenuItem } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { Icon } from "./Icon.js";
import {
  readHideSystemNotices,
  setHideSystemNotices,
  subscribeHideSystemNotices,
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

export function formatHiddenSystemNoticesSummary(count: number): string {
  return count === 1
    ? t("written.chat.onlySystemHiddenOne", "当前已隐藏 1 条系统提示")
    : t("written.chat.onlySystemHidden", "当前已隐藏 {count} 条系统提示", { count });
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
  hidden: boolean;
  hiddenCount?: number;
  onToggle: () => void;
}

export function SystemNoticeToggle({ hidden, hiddenCount = 0, onToggle }: SystemNoticeToggleProps) {
  useUiLocale();
  const label = hidden
    ? hiddenCount > 0
      ? t("written.chat.systemNoticesHiddenCount", "系统提示已藏 ({count})", { count: hiddenCount })
      : t("written.chat.systemNoticesHidden", "系统提示已藏")
    : t("written.chat.hideSystemNotices", "隐藏系统提示");
  const title = hidden
    ? t("written.chat.showSystemNoticesTitle", "点击恢复显示系统提示")
    : t("written.chat.hideSystemNoticesTitle", "隐藏系统提示、巡检与空闲提醒（待审批卡片、用户与 AI 真实回复始终保留）");

  return (
    <Button
      size="small"
      variant="quiet"
      className={`written-sys-notice-toggle${hidden ? " is-active" : ""}`}
      aria-pressed={hidden}
      title={title}
      data-hide-system-notices={hidden ? "true" : "false"}
      onClick={onToggle}
    >
      <Icon name={hidden ? "eye-off" : "eye"} />
      <span className="written-sys-notice-toggle-label">{label}</span>
    </Button>
  );
}
