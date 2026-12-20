import type { GroupMember, ProgressStep, ProgressStepStatus } from "./types.js";

export interface SlashCommandSpec {
  name: string;
  usage: string;
  description: string;
  insert: string;
}

export const GROUP_SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  { name: "/task", usage: "/task <标题> [@成员] [说明]", description: "交办新任务到进展栏并定向通知", insert: "/task " },
  { name: "/reassign", usage: "/reassign <#任务> @新成员 [说明]", description: "改派任务负责人并通知成员", insert: "/reassign #" },
  { name: "/status", usage: "/status [@任务 | @成员]", description: "本地展开进展栏并高亮状态", insert: "/status " },
  { name: "/start", usage: "/start [@成员 | #任务]", description: "弹出确认启动成员会话", insert: "/start @" },
  { name: "/done", usage: "/done <#任务> [备注]", description: "将任务标为已完成", insert: "/done #" },
  { name: "/block", usage: "/block <#任务> [原因]", description: "将任务标为阻塞", insert: "/block #" },
];

export type ParsedSlashCommand =
  | { kind: "assign"; title: string; owner: string; note?: string }
  | { kind: "reassign"; stepId: string; owner: string; note?: string }
  | { kind: "status"; query: string }
  | { kind: "start"; memberId: string; stepId?: string; taskTitle?: string }
  | { kind: "set-status"; stepId: string; status: ProgressStepStatus; note?: string };

export type SlashParseResult =
  | { ok: true; command: ParsedSlashCommand }
  | { ok: false; error: string };

export function matchSlashMenu(text: string, commands: readonly SlashCommandSpec[]): SlashCommandSpec[] {
  if (!text.startsWith("/") || /[\s\r\n]/.test(text)) return [];
  const prefix = text.toLowerCase();
  return commands.filter((cmd) => cmd.name.startsWith(prefix));
}

/** True when Enter/Tab carries a modifier (Ctrl/Meta/Alt or Shift+Enter) that must pass through to the host textarea. */
export function isModifiedCommandKey(event: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): boolean {
  return (
    (event.key === "Enter" || event.key === "Tab") &&
    (event.ctrlKey || event.metaKey || event.altKey || (event.key === "Enter" && event.shiftKey))
  );
}

function normalizeNote(raw: string): string | undefined {
  const flat = raw.replace(/\r?\n+/g, "；").trim();
  return flat || undefined;
}

function stripPickerSuffix(token: string): string {
  return token.replace(/^[#@]+/, "").replace(/[（(][^）)]*[）)]$/, "").trim();
}

function resolveMember(
  token: string,
  members: readonly GroupMember[],
): { ok: true; member: GroupMember } | { ok: false; error: string } {
  const key = token.replace(/^@+/, "").trim().toLowerCase();
  if (!key) return { ok: false, error: "请指定有效的成员（@成员ID 或 @姓名）。" };
  const byId = members.find((m) => m.id.toLowerCase() === key);
  const byName = byId ? [] : members.filter((m) => m.name.trim().toLowerCase() === key);
  if (byName.length > 1) return { ok: false, error: "存在同名成员，请使用 @成员ID 指定。" };
  const exact = byId ?? byName[0];
  if (!exact) return { ok: false, error: `找不到成员「${token.replace(/^@+/, "")}」，请检查成员 ID 或名称。` };
  if (exact.disabled === true) return { ok: false, error: `成员「${exact.name}」已停用，请先启用或改选其他成员。` };
  return { ok: true, member: exact };
}

function resolveStep(
  token: string,
  steps: readonly ProgressStep[],
): { ok: true; step: ProgressStep } | { ok: false; error: string } {
  const key = stripPickerSuffix(token).toLowerCase();
  if (!key) return { ok: false, error: "请指定任务编号（如 #step-1）。" };
  const exact = steps.find((s) => s.id.toLowerCase() === key)
    ?? steps.find((s) => s.title.trim().toLowerCase() === key);
  if (!exact) return { ok: false, error: `当前进展栏中找不到任务「${stripPickerSuffix(token)}」。` };
  return { ok: true, step: exact };
}

function takeFirstToken(input: string): [string, string] {
  const trimmed = input.trim();
  if (!trimmed) return ["", ""];
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  return match ? [match[1], (match[2] ?? "").trim()] : [trimmed, ""];
}

const isSlashCommandToken = (token: string) => token.startsWith("/") && !token.includes("/", 1);
export const isSlashCommandDraft = (text: string) => isSlashCommandToken(takeFirstToken(text)[0]);

function startTask(step: ProgressStep, members: readonly GroupMember[]): SlashParseResult {
  if (!step.owner) return { ok: false, error: `任务「${step.title}」尚未指定负责人，请先改派。` };
  if (!members.some((m) => m.id === step.owner && m.disabled !== true)) {
    return { ok: false, error: `任务「${step.title}」负责人不是本组已启用成员，请先改派。` };
  }
  return { ok: true, command: { kind: "start", memberId: step.owner, stepId: step.id, taskTitle: step.title } };
}

export function parseGroupSlashCommand(
  rawText: string,
  members: readonly GroupMember[],
  leadMemberId: string,
  steps: readonly ProgressStep[],
): SlashParseResult | null {
  const [rawCmd, rest] = takeFirstToken(rawText);
  if (!isSlashCommandToken(rawCmd)) return null;
  const cmd = rawCmd.toLowerCase();

  if (cmd === "/task") {
    if (!rest) return { ok: false, error: "用法：/task <标题> [@成员] [说明]" };
    const nl = rest.indexOf("\n");
    const firstLine = (nl >= 0 ? rest.slice(0, nl) : rest).trim();
    const tailLines = nl >= 0 ? rest.slice(nl + 1).trim() : "";
    if (/(?:^|\s)@(?=\s|$)/.test(firstLine)) return { ok: false, error: "请在 @ 后指定有效成员（@成员ID 或 @姓名）。" };
    const mentionMatch = /(?:^|\s)@(\S+)/.exec(firstLine);
    let ownerId = leadMemberId;
    let title = firstLine;
    let inlineNote = "";
    if (mentionMatch) {
      const resolved = resolveMember(mentionMatch[1], members);
      if (!resolved.ok) return resolved;
      ownerId = resolved.member.id;
      const before = firstLine.slice(0, mentionMatch.index).trim();
      const after = firstLine.slice(mentionMatch.index + mentionMatch[0].length).trim();
      if (before) {
        title = before;
        inlineNote = after;
      } else {
        title = after;
      }
    } else {
      const fallback = members.find((m) => m.id === leadMemberId && m.disabled !== true)
        ?? members.find((m) => m.disabled !== true);
      if (!fallback) return { ok: false, error: "当前没有已启用成员可承接任务。" };
      ownerId = fallback.id;
    }
    title = title.trim();
    if (!title) return { ok: false, error: "请填写任务标题，例如：/task 联调登录接口 @成员" };
    if (Array.from(title).length > 160) return { ok: false, error: "任务标题不能超过 160 字。" };
    const note = normalizeNote([inlineNote, tailLines].filter(Boolean).join("\n"));
    if (note && Array.from(note).length > 240) return { ok: false, error: "任务说明不能超过 240 字。" };
    return { ok: true, command: { kind: "assign", title, owner: ownerId, ...(note ? { note } : {}) } };
  }

  if (cmd === "/reassign") {
    const [stepToken, afterStep] = takeFirstToken(rest);
    const [ownerToken, rawNote] = takeFirstToken(afterStep);
    if (!stepToken || !ownerToken) return { ok: false, error: "用法：/reassign <#任务> @新成员 [说明]" };
    const stepRes = resolveStep(stepToken, steps);
    if (!stepRes.ok) return stepRes;
    const memberRes = resolveMember(ownerToken, members);
    if (!memberRes.ok) return memberRes;
    const note = normalizeNote(rawNote);
    if (note && Array.from(note).length > 240) return { ok: false, error: "改派说明不能超过 240 字。" };
    return { ok: true, command: { kind: "reassign", stepId: stepRes.step.id, owner: memberRes.member.id, ...(note ? { note } : {}) } };
  }

  if (cmd === "/status") {
    return { ok: true, command: { kind: "status", query: stripPickerSuffix(rest) } };
  }

  if (cmd === "/start") {
    if (!rest) {
      const lead = members.find((m) => m.id === leadMemberId && m.disabled !== true)
        ?? members.find((m) => m.disabled !== true);
      if (!lead) return { ok: false, error: "当前没有可启动的已启用成员。" };
      return { ok: true, command: { kind: "start", memberId: lead.id } };
    }
    const [targetToken] = takeFirstToken(rest);
    if (targetToken.startsWith("#")) {
      const stepRes = resolveStep(targetToken, steps);
      return stepRes.ok ? startTask(stepRes.step, members) : stepRes;
    }
    const memberRes = resolveMember(targetToken, members);
    if (memberRes.ok) return { ok: true, command: { kind: "start", memberId: memberRes.member.id } };
    if (targetToken.startsWith("@")) return memberRes;
    const stepFallback = resolveStep(targetToken, steps);
    return stepFallback.ok ? startTask(stepFallback.step, members) : memberRes;
  }

  if (cmd === "/done" || cmd === "/block") {
    const [stepToken, rawNote] = takeFirstToken(rest);
    if (!stepToken) return { ok: false, error: cmd === "/done" ? "用法：/done <#任务> [备注]" : "用法：/block <#任务> [原因]" };
    const stepRes = resolveStep(stepToken, steps);
    if (!stepRes.ok) return stepRes;
    const note = normalizeNote(rawNote);
    if (note && Array.from(note).length > 240) return { ok: false, error: "备注不能超过 240 字。" };
    return {
      ok: true,
      command: { kind: "set-status", stepId: stepRes.step.id, status: cmd === "/done" ? "done" : "blocked", ...(note ? { note } : {}) },
    };
  }

  return { ok: false, error: `未知斜杠命令「${rawCmd}」，支持：/task、/reassign、/status、/start、/done、/block。` };
}
