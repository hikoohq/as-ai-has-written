import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Field, HelpTip, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { Icon, type IdleWatchLane, type IdleWatchMode } from "./types.js";

export interface IdleWatchLaneDraft {
  key: string;
  id: string;
  name: string;
  memberIds: string[];
}

export interface IdleWatchMemberItem {
  id: string;
  label: string;
  role?: string;
  disabled?: boolean;
  isLead?: boolean;
}

export interface IdleWatchSectionProps {
  enabled: boolean;
  mode: IdleWatchMode;
  leadMinutes: string;
  escalateMinutes: string;
  laneRepeatMinutes: string;
  lanes: IdleWatchLaneDraft[];
  members: IdleWatchMemberItem[];
  leadMinutesError?: string;
  escalateMinutesError?: string;
  laneRepeatError?: string;
  laneNameErrors?: ReadonlyMap<string, string>;
  onEnabledChange: (enabled: boolean) => void;
  onModeChange: (mode: IdleWatchMode) => void;
  onLeadMinutesChange: (val: string) => void;
  onEscalateMinutesChange: (val: string) => void;
  onLaneRepeatMinutesChange: (val: string) => void;
  onLanesChange: (lanes: IdleWatchLaneDraft[]) => void;
}

let nextLaneKey = 1;

export function makeLaneDraft(seed?: Partial<IdleWatchLane>, existingIds?: ReadonlySet<string>): IdleWatchLaneDraft {
  let id = seed?.id?.trim() || "";
  if (!id) {
    let n = 1;
    while (existingIds?.has(`lane-${n}`)) n++;
    id = `lane-${n}`;
  }
  return {
    key: `iw-lane-${nextLaneKey++}`,
    id,
    name: seed?.name ?? "",
    memberIds: seed?.memberIds ? [...new Set(seed.memberIds)] : [],
  };
}

export function IdleWatchSection({
  enabled,
  mode,
  leadMinutes,
  escalateMinutes,
  laneRepeatMinutes,
  lanes,
  members,
  leadMinutesError,
  escalateMinutesError,
  laneRepeatError,
  laneNameErrors,
  onEnabledChange,
  onModeChange,
  onLeadMinutesChange,
  onEscalateMinutesChange,
  onLaneRepeatMinutesChange,
  onLanesChange,
}: IdleWatchSectionProps) {
  useUiLocale();
  const [pickerLaneKey, setPickerLaneKey] = useState<string | null>(null);
  const [memberQuery, setMemberQuery] = useState("");
  const focusKeyRef = useRef<string | null>(null);
  const nameInputsRef = useRef<Map<string, HTMLInputElement>>(new Map());
  const teamRadioRef = useRef<HTMLButtonElement | null>(null);
  const lanesRadioRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!enabled || mode !== "lanes") {
      setPickerLaneKey(null);
      setMemberQuery("");
    }
  }, [enabled, mode]);

  useEffect(() => {
    const targetKey = focusKeyRef.current;
    if (!targetKey) return;
    const input = nameInputsRef.current.get(targetKey);
    if (input) {
      focusKeyRef.current = null;
      input.focus();
    }
  }, [lanes]);

  const memberById = useMemo(
    () => new Map(members.map((m) => [m.id, m])),
    [members],
  );

  const filteredMembers = useMemo(() => {
    const q = memberQuery.trim().toLowerCase();
    if (!q) return members;
    return members.filter(
      (m) =>
        m.label.toLowerCase().includes(q) ||
        (m.role ?? "").toLowerCase().includes(q),
    );
  }, [members, memberQuery]);

  const unassignedEnabled = useMemo(() => {
    if (lanes.length === 0) return [];
    const covered = new Set(lanes.flatMap((l) => l.memberIds));
    return members.filter((m) => !m.disabled && !m.isLead && !covered.has(m.id));
  }, [lanes, members]);

  const handleAddLane = () => {
    const usedIds = new Set(lanes.map((l) => l.id));
    const draft = makeLaneDraft({ name: `角色组 ${lanes.length + 1}` }, usedIds);
    focusKeyRef.current = draft.key;
    onLanesChange([...lanes, draft]);
    setPickerLaneKey(draft.key);
    setMemberQuery("");
  };

  const handleRemoveLane = (key: string) => {
    if (pickerLaneKey === key) setPickerLaneKey(null);
    onLanesChange(lanes.filter((l) => l.key !== key));
  };

  const handleRenameLane = (key: string, name: string) => {
    onLanesChange(lanes.map((l) => (l.key === key ? { ...l, name } : l)));
  };

  const handleToggleMember = (laneKey: string, memberId: string) => {
    onLanesChange(
      lanes.map((l) => {
        if (l.key !== laneKey) return l;
        const exists = l.memberIds.includes(memberId);
        return {
          ...l,
          memberIds: exists
            ? l.memberIds.filter((id) => id !== memberId)
            : [...l.memberIds, memberId],
        };
      }),
    );
  };

  const handleModeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      onModeChange("team");
      teamRadioRef.current?.focus();
    } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      onModeChange("lanes");
      lanesRadioRef.current?.focus();
    }
  };

  const lanesOpen = enabled && mode === "lanes";
  const rawLaneRepeat = laneRepeatMinutes.trim();
  const parsedLaneRepeat = Number.parseInt(rawLaneRepeat, 10);
  const laneRepeatInvalid =
    rawLaneRepeat !== "" &&
    (!/^\d+$/.test(rawLaneRepeat) || !Number.isSafeInteger(parsedLaneRepeat) || parsedLaneRepeat < 0 || parsedLaneRepeat > 1440);
  const showLaneRepeatRecovery = !lanesOpen && (laneRepeatInvalid || Boolean(laneRepeatError));
  const showSearch = members.length > 8;

  return (
    <div className="iw-root">
      <div className="written-toggle-row">
        <label className="iw-toggle">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => onEnabledChange(e.target.checked)}
          />
          <span>{t("written.groups.field.idleToggleShort", "空闲超时自动提醒")}</span>
        </label>
        <HelpTip
          fieldLabel={t("written.groups.field.idleToggleShort", "空闲超时自动提醒")}
          content={t(
            "written.tip.group.idleWatch",
            "全队模式待全员无进展触发；角色组模式按线独立计时，超时先提醒负责人再转交秘书或您。",
          )}
        />
      </div>

      {showLaneRepeatRecovery && (
        <Field
          label={t("written.groups.field.laneRepeatRecovery", "已保留的复提醒 (分)")}
          helpTip={
            <HelpTip
              fieldLabel={t("written.groups.field.laneRepeatRecovery", "已保留的复提醒 (分)")}
              content={t(
                "written.tip.group.laneRepeat",
                "角色组首报后仍无进展时的复提醒间隔；留空复用首报间隔，填 0 关闭。",
              )}
            />
          }
          htmlFor="grp-lane-repeat-min"
          reserveMessageSlot
          error={laneRepeatError}
        >
          <input
            id="grp-lane-repeat-min"
            type="number"
            min={0}
            max={1440}
            aria-invalid={laneRepeatError ? "true" : undefined}
            className="sp-input iw-num-input"
            placeholder={t("written.groups.field.laneRepeatPh", "留空默认同首报（{min}），0 关闭", {
              min: leadMinutes.trim() || "2",
            })}
            value={laneRepeatMinutes}
            onChange={(e) => onLaneRepeatMinutesChange(e.target.value)}
          />
        </Field>
      )}

      <div className="iw-reveal" data-open={enabled ? "true" : "false"} aria-hidden={!enabled}>
        <div className="iw-reveal-inner">
          <div className="iw-panel">
            <div className="iw-mode-row">
              <span className="iw-mode-label" id="iw-mode-label">{t("written.idleWatch.modeLabel", "监控模式")}</span>
              <div
                className="iw-seg"
                role="radiogroup"
                aria-labelledby="iw-mode-label"
                onKeyDown={handleModeKeyDown}
              >
                <button
                  ref={teamRadioRef}
                  type="button"
                  role="radio"
                  aria-checked={mode === "team"}
                  tabIndex={enabled ? (mode === "team" ? 0 : -1) : -1}
                  className="iw-seg-btn"
                  onClick={() => onModeChange("team")}
                >
                  {t("written.idleWatch.modeTeam", "全队共同空闲")}
                </button>
                <button
                  ref={lanesRadioRef}
                  type="button"
                  role="radio"
                  aria-checked={mode === "lanes"}
                  tabIndex={enabled ? (mode === "lanes" ? 0 : -1) : -1}
                  className="iw-seg-btn"
                  onClick={() => onModeChange("lanes")}
                >
                  {t("written.idleWatch.modeLanes", "按角色组分别监控")}
                </button>
              </div>
            </div>

            <div className="iw-thresholds">
              <Field
                label={t("written.idleWatch.leadMinLabel", "提醒负责人（分钟）")}
                htmlFor="grp-idle-min"
                reserveMessageSlot
                error={leadMinutesError}
              >
                <input
                  id="grp-idle-min"
                  type="number"
                  min={1}
                  max={1440}
                  disabled={!enabled}
                  tabIndex={enabled ? 0 : -1}
                  aria-invalid={leadMinutesError ? "true" : undefined}
                  className="sp-input iw-num-input"
                  value={leadMinutes}
                  onChange={(e) => onLeadMinutesChange(e.target.value)}
                />
              </Field>
              <Field
                label={t("written.idleWatch.escMinLabel", "全队超时转交秘书/您（分钟）")}
                htmlFor="grp-esc-min"
                reserveMessageSlot
                error={escalateMinutesError}
              >
                <input
                  id="grp-esc-min"
                  type="number"
                  min={1}
                  max={1440}
                  disabled={!enabled}
                  tabIndex={enabled ? 0 : -1}
                  aria-invalid={escalateMinutesError ? "true" : undefined}
                  className="sp-input iw-num-input"
                  value={escalateMinutes}
                  onChange={(e) => onEscalateMinutesChange(e.target.value)}
                />
              </Field>
            </div>

            <div className="iw-reveal" data-open={lanesOpen ? "true" : "false"} aria-hidden={!lanesOpen}>
              <div className="iw-reveal-inner">
                <div className="iw-lanes-block">
                  {!showLaneRepeatRecovery && (
                    <Field
                      label={t("written.groups.field.laneRepeatShort", "复提醒间隔 (分)")}
                      helpTip={
                        <HelpTip
                          fieldLabel={t("written.groups.field.laneRepeatShort", "复提醒间隔 (分)")}
                          content={t(
                            "written.tip.group.laneRepeat",
                            "角色组首报后仍无进展时的复提醒间隔；留空复用首报间隔，填 0 关闭。",
                          )}
                        />
                      }
                      htmlFor="grp-lane-repeat-min"
                      reserveMessageSlot
                      error={laneRepeatError}
                    >
                      <input
                        id="grp-lane-repeat-min"
                        type="number"
                        min={0}
                        max={1440}
                        disabled={!lanesOpen}
                        tabIndex={lanesOpen ? 0 : -1}
                        aria-invalid={laneRepeatError ? "true" : undefined}
                        className="sp-input iw-num-input"
                        placeholder={t("written.groups.field.laneRepeatPh", "留空默认同首报（{min}），0 关闭", {
                          min: leadMinutes.trim() || "2",
                        })}
                        value={laneRepeatMinutes}
                        onChange={(e) => onLaneRepeatMinutesChange(e.target.value)}
                      />
                    </Field>
                  )}
                  <div className="iw-lanes-head">
                    <div className="iw-lanes-title-wrap">
                      <span className="iw-lanes-title">{t("written.idleWatch.lanesTitle", "角色组清单")}</span>
                      <span className="iw-count-badge">{t("written.idleWatch.lanesCount", "{count} 组", { count: lanes.length })}</span>
                    </div>
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={!lanesOpen || lanes.length >= 32}
                      onClick={handleAddLane}
                    >
                      <Icon name="plus" />
                      <span>{t("written.idleWatch.addLane", "新增角色组")}</span>
                    </Button>
                  </div>

                  {lanes.length === 0 ? (
                    <div className="iw-empty">
                      {t("written.idleWatch.lanesEmpty", "暂无角色组，当前回退全队监控；可点右上角新增。")}
                    </div>
                  ) : (
                    <div className="iw-lane-list">
                      {lanes.map((lane) => {
                        const pickerOpen = pickerLaneKey === lane.key;
                        const laneErr = laneNameErrors?.get(lane.key);
                        const activeCount = lane.memberIds.filter((mid) => {
                          const item = memberById.get(mid);
                          return Boolean(item && !item.disabled);
                        }).length;

                        return (
                          <div key={lane.key} className="iw-lane-card">
                            <div className="iw-lane-top">
                              <input
                                id={`grp-idle-lane-${lane.key}`}
                                ref={(el) => {
                                  if (el) nameInputsRef.current.set(lane.key, el);
                                  else nameInputsRef.current.delete(lane.key);
                                }}
                                className="iw-lane-name"
                                maxLength={60}
                                tabIndex={lanesOpen ? 0 : -1}
                                aria-invalid={laneErr ? "true" : undefined}
                                value={lane.name}
                                placeholder={t("written.idleWatch.laneNamePh", "例如：线 1 · 主应用研发")}
                                aria-label={t("written.idleWatch.laneNameAria", "角色组名称")}
                                title={lane.name || t("written.idleWatch.laneNameAria", "角色组名称")}
                                onChange={(e) => handleRenameLane(lane.key, e.target.value)}
                              />
                              <span
                                className="iw-lane-count"
                                title={t("written.idleWatch.laneCountTitle", "共选 {total} 人，其中已启用 {active} 人", {
                                  total: lane.memberIds.length,
                                  active: activeCount,
                                })}
                              >
                                {t("written.idleWatch.laneCountShort", "{active}/{total} 人", {
                                  active: activeCount,
                                  total: lane.memberIds.length,
                                })}
                              </span>
                              <button
                                type="button"
                                className="iw-icon-btn is-danger"
                                tabIndex={lanesOpen ? 0 : -1}
                                aria-label={t("written.idleWatch.removeLaneAria", "删除角色组 {name}", {
                                  name: lane.name.trim() || t("written.idleWatch.unnamedLane", "未命名"),
                                })}
                                title={t("written.idleWatch.removeLaneTitle", "删除该角色组")}
                                onClick={() => handleRemoveLane(lane.key)}
                              >
                                <Icon name="trash" />
                              </button>
                            </div>
                            <div className="sp-field-slot" role={laneErr ? "alert" : undefined} aria-live="polite">
                              {laneErr ? <span className="sp-field-error">{laneErr}</span> : null}
                            </div>

                            <div className="iw-chip-row">
                              {lane.memberIds.map((mid) => {
                                const info = memberById.get(mid);
                                const label = info?.label ?? t("written.idleWatch.removedMember", "已移除成员");
                                const muted = !info || info.disabled === true;
                                const tip = info
                                  ? `${info.label}${info.role ? ` · ${info.role}` : ""}${info.disabled ? ` (${t("written.groups.coSec.disabled", "已停用")})` : ""}`
                                  : t("written.idleWatch.removedMemberTip", "该成员已不在当前成员清单中，保存后将自动清理");
                                return (
                                  <span
                                    key={mid}
                                    className={`iw-member-chip${muted ? " is-muted" : ""}`}
                                    title={tip}
                                  >
                                    <span className="iw-member-chip-name">{label}</span>
                                    {info?.disabled && <span className="iw-member-chip-tag">{t("written.groups.coSec.disabled", "已停用")}</span>}
                                    {!info && <span className="iw-member-chip-tag">{t("written.idleWatch.removedTag", "已移除")}</span>}
                                    <button
                                      type="button"
                                      className="iw-chip-remove"
                                      tabIndex={lanesOpen ? 0 : -1}
                                      aria-label={t("written.idleWatch.removeMemberAria", "从角色组移除 {name}", { name: label })}
                                      onClick={() => handleToggleMember(lane.key, mid)}
                                    >
                                      ×
                                    </button>
                                  </span>
                                );
                              })}

                              <button
                                type="button"
                                className="iw-add-member-btn"
                                tabIndex={lanesOpen ? 0 : -1}
                                aria-expanded={pickerOpen}
                                onClick={() => {
                                  setPickerLaneKey(pickerOpen ? null : lane.key);
                                  setMemberQuery("");
                                }}
                              >
                                <Icon name={pickerOpen ? "chevron-down" : "plus"} />
                                <span>{pickerOpen ? t("written.idleWatch.collapseMembers", "收起成员") : t("written.idleWatch.pickMembers", "成员")}</span>
                              </button>
                            </div>

                            {pickerOpen && (
                              <div className="iw-picker">
                                {showSearch && (
                                  <input
                                    className="iw-picker-search"
                                    value={memberQuery}
                                    placeholder={t("written.idleWatch.searchPh", "搜索成员名称或职责…")}
                                    aria-label={t("written.idleWatch.searchAria", "搜索成员")}
                                    onChange={(e) => setMemberQuery(e.target.value)}
                                  />
                                )}
                                {filteredMembers.length === 0 ? (
                                  <div className="iw-picker-empty">{t("written.idleWatch.searchEmpty", "未找到匹配成员")}</div>
                                ) : (
                                  <div className="iw-picker-list">
                                    {filteredMembers.map((m) => {
                                      const selected = lane.memberIds.includes(m.id);
                                      return (
                                        <button
                                          key={m.id}
                                          type="button"
                                          className={`iw-pick-opt${selected ? " is-selected" : ""}`}
                                          aria-pressed={selected}
                                          title={`${m.label}${m.role ? ` · ${m.role}` : ""}`}
                                          onClick={() => handleToggleMember(lane.key, m.id)}
                                        >
                                          <span className="iw-pick-check" aria-hidden="true">
                                            {selected && <Icon name="check" />}
                                          </span>
                                          <span className="iw-pick-name">{m.label}</span>
                                          {m.role && <span className="iw-pick-role">{m.role}</span>}
                                          {m.isLead && <span className="iw-pick-badge">{t("written.role.lead", "负责人")}</span>}
                                          {m.disabled && <span className="iw-pick-badge">{t("written.groups.coSec.disabled", "已停用")}</span>}
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {unassignedEnabled.length > 0 && (
                    <div
                      className="iw-unassigned"
                      title={unassignedEnabled.map((m) => m.label).join(", ")}
                    >
                      <span className="iw-unassigned-label">
                        {t("written.idleWatch.unassignedLabel", "未分组已启用（{count}）：", {
                          count: unassignedEnabled.length,
                        })}
                      </span>
                      <span>
                        {unassignedEnabled.length > 6
                          ? t("written.idleWatch.unassignedMore", "{names} 等 {count} 人", {
                              names: unassignedEnabled.slice(0, 6).map((m) => m.label).join(", "),
                              count: unassignedEnabled.length,
                            })
                          : unassignedEnabled.map((m) => m.label).join(", ")}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
