import { useEffect, useMemo, useRef, useState } from "react";
import { Button, dialogStack } from "@hikoo-core/ai-weaver-ui/react";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import { memberDisplayName, type GroupMember, type GroupSummary, type ProgressStep } from "./types.js";

const STEP_STATUS_SHORT: Record<ProgressStep["status"], string> = {
  done: "已完成",
  in_progress: "进行中",
  queued: "排队中",
  blocked: "阻塞",
};

export interface MentionPickerActions {
  move: (delta: number) => void;
  selectActive: () => boolean;
}

export interface MentionPickerProps {
  open: boolean;
  commandMode: boolean;
  inlineMode?: boolean;
  inlineQuery?: string;
  showMembers: boolean;
  mentions: string[];
  enabledMembers: GroupMember[];
  memberMap: ReadonlyMap<string, GroupMember>;
  leadMemberId: string;
  tasks: readonly ProgressStep[];
  projects: readonly GroupSummary[];
  placeholder: string;
  actionsRef?: { current: MentionPickerActions | null };
  onToggleOpen: (next: boolean) => void;
  onToggleMention: (memberId: string) => void;
  onPickInlineMember?: (memberId: string) => void;
  onUpdateMentions: (next: string[]) => void;
  onInsertReference: (text: string) => void;
}

export function MentionPicker({
  open,
  commandMode,
  inlineMode = false,
  inlineQuery,
  showMembers,
  mentions,
  enabledMembers,
  memberMap,
  leadMemberId,
  tasks,
  projects,
  placeholder,
  actionsRef,
  onToggleOpen,
  onToggleMention,
  onPickInlineMember,
  onUpdateMentions,
  onInsertReference,
}: MentionPickerProps) {
  const { identities } = useWrittenIdentityContext();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
      return;
    }
    const unregOverlay = dialogStack.registerOverlay();
    const onPointer = (event: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) onToggleOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onToggleOpen(false);
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      unregOverlay();
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onToggleOpen]);

  const effectiveQuery = inlineMode && inlineQuery !== undefined ? inlineQuery : query;
  const q = effectiveQuery.trim().toLowerCase();

  useEffect(() => {
    setActiveIndex(0);
  }, [q, inlineMode]);

  const filteredMembers = useMemo(() => {
    if (!showMembers) return [];
    if (!q) return enabledMembers;
    return enabledMembers.filter(
      (m) =>
        memberDisplayName(m, identities).toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        m.role.toLowerCase().includes(q),
    );
  }, [showMembers, enabledMembers, identities, q]);

  const filteredTasks = useMemo(() => {
    if (!q) return tasks;
    return tasks.filter(
      (s) =>
        s.id.toLowerCase().includes(q)
        || s.title.toLowerCase().includes(q)
        || (s.owner && s.owner.toLowerCase().includes(q)),
    );
  }, [tasks, q]);

  const filteredProjects = useMemo(() => {
    if (!q) return projects;
    return projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.workspaceId.toLowerCase().includes(q),
    );
  }, [projects, q]);

  const hasAnyResult = filteredMembers.length > 0 || filteredTasks.length > 0 || filteredProjects.length > 0;
  const flatOptions = useMemo<Array<() => void>>(() => [
    ...filteredMembers.map((m) => () => {
      if (commandMode) { onInsertReference("@" + m.id); onToggleOpen(false); }
      else if (inlineMode && onPickInlineMember) onPickInlineMember(m.id);
      else onToggleMention(m.id);
    }),
    ...filteredTasks.map((s) => () => { onInsertReference(commandMode ? "#" + s.id : `#${s.id}（${s.title}）`); onToggleOpen(false); }),
    ...filteredProjects.map((p) => () => { onInsertReference(`「${p.name}」`); onToggleOpen(false); }),
  ], [filteredMembers, filteredTasks, filteredProjects, commandMode, inlineMode, onInsertReference, onPickInlineMember, onToggleMention, onToggleOpen]);
  const safeActiveIndex = flatOptions.length > 0 ? Math.min(activeIndex, flatOptions.length - 1) : 0;
  if (actionsRef) {
    actionsRef.current = {
      move: (d) => { if (flatOptions.length > 0) setActiveIndex((i) => (i + d + flatOptions.length) % flatOptions.length); },
      selectActive: () => { const pick = flatOptions[safeActiveIndex]; if (!pick) return false; pick(); return true; },
    };
  }
  const optionProps = (flatIdx: number, selected = false) => ({
    type: "button" as const,
    className: `written-mention-option${selected ? " is-selected" : ""}${inlineMode && flatIdx === safeActiveIndex ? " is-active" : ""}`,
    onMouseDown: inlineMode ? (e: React.MouseEvent) => e.preventDefault() : undefined,
    onMouseEnter: inlineMode ? () => setActiveIndex(flatIdx) : undefined,
    onClick: () => flatOptions[flatIdx]?.(),
  });
  const taskOffset = filteredMembers.length;
  const projectOffset = taskOffset + filteredTasks.length;

  return (
    <div className="written-composer-top">
      <span className="written-composer-at" aria-hidden="true">@</span>
      <div className="written-mention-host written-mention-picker" ref={pickerRef}>
        <button
          type="button"
          className="written-mention-trigger"
          aria-expanded={open}
          aria-label={showMembers ? "选择成员、任务或项目" : "引用任务或项目"}
          onClick={() => {
            const opening = !open;
            onToggleOpen(opening);
            if (opening) requestAnimationFrame(() => searchInputRef.current?.focus());
          }}
        >
          {!showMembers || mentions.length === 0 ? (
            <span className="written-mention-placeholder">{placeholder}</span>
          ) : (
            <span className="written-mention-pills">
              {mentions.map((id) => {
                const member = memberMap.get(id);
                const isDisabled = member?.disabled === true;
                return (
                  <span
                    key={id}
                    className={`sp-tag${isDisabled ? " written-mention-disabled-pill" : ""}`}
                    title={isDisabled ? "该成员已停用，点击可移除" : undefined}
                    onClick={
                      isDisabled
                        ? (ev) => {
                            ev.stopPropagation();
                            onUpdateMentions(mentions.filter((m) => m !== id));
                          }
                        : undefined
                    }
                  >
                    @{member ? memberDisplayName(member, identities) : id}
                    {isDisabled ? "（已停用 ×）" : ""}
                  </span>
                );
              })}
            </span>
          )}
        </button>
        {open && (
          <div className="written-mention-popover" role="dialog" aria-label={showMembers ? "选择成员、任务或项目" : "引用任务或项目"}>
            <div style={{ display: "flex", gap: "6px" }}>
              <input
                ref={searchInputRef}
                className="sp-input"
                value={effectiveQuery}
                placeholder={showMembers ? "筛选成员、任务或项目…" : "筛选任务或项目…"}
                onChange={(e) => setQuery(e.target.value)}
              />
              {!commandMode && showMembers && mentions.length > 0 && (
                <Button size="small" variant="quiet" onClick={() => onUpdateMentions([])}>清空</Button>
              )}
            </div>
            <div className="written-mention-list">
              {showMembers && filteredMembers.length > 0 && (
                <>
                  <div className="written-mention-section">成员</div>
                  {filteredMembers.map((member, idx) => {
                    const picked = !commandMode && mentions.includes(member.id);
                    return (
                      <button key={member.id} {...optionProps(idx, picked)}>
                        {!commandMode && !inlineMode && <input type="checkbox" readOnly checked={picked} tabIndex={-1} />}
                        <span>{memberDisplayName(member, identities)}</span>
                        <span className="written-mention-option-meta">
                          {member.id === leadMemberId ? "负责人" : member.id}
                        </span>
                      </button>
                    );
                  })}
                </>
              )}

              {filteredTasks.length > 0 && (
                <>
                  <div className="written-mention-section">任务（插入引用）</div>
                  {filteredTasks.map((step, idx) => (
                    <button key={`task:${step.id}`} {...optionProps(taskOffset + idx)}>
                      <span className="written-mention-ref-badge">#{step.id}</span>
                      <span className="written-mention-ref-title">{step.title}</span>
                      <span className="written-mention-option-meta">
                        {STEP_STATUS_SHORT[step.status]}
                        {step.owner ? ` · ${memberMap.get(step.owner) ? memberDisplayName(memberMap.get(step.owner)!, identities) : step.owner}` : ""}
                      </span>
                    </button>
                  ))}
                </>
              )}

              {filteredProjects.length > 0 && (
                <>
                  <div className="written-mention-section">项目（插入引用）</div>
                  {filteredProjects.map((project, idx) => (
                    <button key={`proj:${project.workspaceId}`} {...optionProps(projectOffset + idx)}>
                      <span className="written-mention-ref-title">{project.name}</span>
                      <span className="written-mention-option-meta">{project.workspaceId}</span>
                    </button>
                  ))}
                </>
              )}

              {!hasAnyResult && (
                <div className="written-mention-empty">无匹配项</div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
