import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  Button,
  CommandMenuPopover,
  handleCommandMenuKeyDown,
  type CommandMenuItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { useWrittenIdentityContext } from "./v21-widgets.js";
import { memberDisplayName, type GroupMember, type GroupSummary, type ProgressStep } from "./types.js";

const STEP_STATUS_SHORT: Record<ProgressStep["status"], string> = {
  done: "已完成",
  in_progress: "进行中",
  queued: "排队中",
  blocked: "阻塞",
};

export interface MentionPickerActions {
  handleKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => boolean;
}

export interface MentionPickerProps {
  open: boolean;
  anchorEl?: HTMLElement | null;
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
  anchorEl = null,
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
  const [pickerEl, setPickerEl] = useState<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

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
        s.id.toLowerCase().includes(q) ||
        s.title.toLowerCase().includes(q) ||
        (s.owner && s.owner.toLowerCase().includes(q)),
    );
  }, [tasks, q]);

  const filteredProjects = useMemo(() => {
    if (!q) return projects;
    return projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.workspaceId.toLowerCase().includes(q),
    );
  }, [projects, q]);

  const { commandItems, actionById } = useMemo(() => {
    const items: CommandMenuItem[] = [];
    const actions = new Map<string, () => void>();

    for (const member of filteredMembers) {
      const id = `member:${member.id}`;
      const picked = !commandMode && mentions.includes(member.id);
      items.push({
        id,
        group: "成员",
        icon: !commandMode && !inlineMode ? (
          <input type="checkbox" readOnly checked={picked} tabIndex={-1} aria-hidden="true" />
        ) : undefined,
        label: memberDisplayName(member, identities),
        badge: (
          <span className="written-mention-option-meta">
            {member.id === leadMemberId ? "负责人" : member.id}
          </span>
        ),
      });
      actions.set(id, () => {
        if (commandMode) {
          onInsertReference("@" + member.id);
          onToggleOpen(false);
        } else if (inlineMode && onPickInlineMember) {
          onPickInlineMember(member.id);
        } else {
          onToggleMention(member.id);
        }
      });
    }

    for (const step of filteredTasks) {
      const id = `task:${step.id}`;
      const ownerLabel = step.owner
        ? memberMap.get(step.owner)
          ? memberDisplayName(memberMap.get(step.owner)!, identities)
          : step.owner
        : "";
      items.push({
        id,
        group: "任务（插入引用）",
        icon: <span className="written-mention-ref-badge">#{step.id}</span>,
        label: step.title,
        subtitle: `${STEP_STATUS_SHORT[step.status]}${ownerLabel ? ` · ${ownerLabel}` : ""}`,
      });
      actions.set(id, () => {
        onInsertReference(commandMode ? "#" + step.id : `#${step.id}（${step.title}）`);
        onToggleOpen(false);
      });
    }

    for (const project of filteredProjects) {
      const id = `proj:${project.workspaceId}`;
      items.push({
        id,
        group: "项目（插入引用）",
        label: project.name,
        badge: <span className="written-mention-option-meta">{project.workspaceId}</span>,
      });
      actions.set(id, () => {
        onInsertReference(`「${project.name}」`);
        onToggleOpen(false);
      });
    }

    return { commandItems: items, actionById: actions };
  }, [
    filteredMembers,
    filteredTasks,
    filteredProjects,
    commandMode,
    inlineMode,
    mentions,
    identities,
    leadMemberId,
    memberMap,
    onInsertReference,
    onPickInlineMember,
    onToggleMention,
    onToggleOpen,
  ]);

  const safeActiveIndex = commandItems.length > 0 ? Math.min(activeIndex, commandItems.length - 1) : 0;

  const handleSelectItem = useCallback(
    (item: CommandMenuItem) => {
      actionById.get(item.id)?.();
    },
    [actionById],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>): boolean => {
      if (!open) return false;
      if (
        (event.key === "Enter" || event.key === "Tab") &&
        (event.ctrlKey || event.metaKey || event.altKey || (event.key === "Enter" && event.shiftKey))
      ) {
        return false;
      }
      return handleCommandMenuKeyDown(event, {
        open,
        items: commandItems,
        activeIndex: safeActiveIndex,
        onActiveIndexChange: setActiveIndex,
        onSelect: handleSelectItem,
        onClose: () => onToggleOpen(false),
      });
    },
    [open, commandItems, safeActiveIndex, handleSelectItem, onToggleOpen],
  );

  if (actionsRef) {
    actionsRef.current = { handleKeyDown };
  }

  const resolvedAnchor = anchorEl ?? pickerEl;

  return (
    <div className="written-composer-top">
      <span className="written-composer-at" aria-hidden="true">@</span>
      <div className="written-mention-host written-mention-picker" ref={setPickerEl}>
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

        <CommandMenuPopover
          open={open && Boolean(resolvedAnchor)}
          anchorEl={resolvedAnchor}
          items={commandItems}
          activeIndex={safeActiveIndex}
          onActiveIndexChange={setActiveIndex}
          onSelect={handleSelectItem}
          onClose={() => onToggleOpen(false)}
          ariaLabel={showMembers ? "选择成员、任务或项目" : "引用任务或项目"}
          emptyText="无匹配项"
          maxWidth={560}
          header={
            inlineMode ? undefined : (
              <div
                style={{ display: "flex", gap: "6px" }}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <input
                  ref={searchInputRef}
                  className="sp-input"
                  value={effectiveQuery}
                  placeholder={showMembers ? "筛选成员、任务或项目…" : "筛选任务或项目…"}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    handleKeyDown(e);
                  }}
                />
                {!commandMode && showMembers && mentions.length > 0 && (
                  <Button size="small" variant="quiet" onClick={() => onUpdateMentions([])}>清空</Button>
                )}
              </div>
            )
          }
        />
      </div>
    </div>
  );
}
