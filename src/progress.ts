import { lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { failedPrecondition, invalidArgument, isVortexError } from '@hikoo-core/ai-law-contracts';
import { isPathWithin, parseWithSchema, writeJsonAtomic, z } from '@hikoo-core/ai-tide-core';
import { workspacePaths, type Document } from '@hikoo-core/ai-scroll-spec';
import { isDocName } from './primitives.js';

export const PROGRESS_STATUSES = ['in_progress', 'waiting', 'blocked', 'paused', 'completed'] as const;
export type ProgressStatus = (typeof PROGRESS_STATUSES)[number];

export const STEP_STATUSES = ['done', 'in_progress', 'queued', 'blocked'] as const;
export type ProgressStepStatus = (typeof STEP_STATUSES)[number];

export interface ProgressStep {
  id: string;
  title: string;
  status: ProgressStepStatus;
  owner?: string;
  doc?: string;
  note?: string;
}

export interface ProgressDocument {
  specVersion: string;
  title: string;
  status: ProgressStatus;
  summary?: string;
  steps: ProgressStep[];
  updatedAt: string;
  updatedBy: string;
}

export interface ProgressReadResult {
  progress: ProgressDocument | null;
  error?: string;
}

const READ_LIMIT = 256 * 1024;
export const MAX_STEPS = 30;
const SPEC_VERSION_RE = /^1(?:\.\d+){0,2}$/;
const PROGRESS_READ_FAILED = '无法读取工作区进展文件，请检查目录与文件权限。';
const PROGRESS_PATH_MESSAGES = {
  workspaceUnavailable: '工作区目录不可用，请检查目录是否仍可访问。',
  invalidDirectory: '进展目录必须是工作区内的实际文件夹。',
  invalidFile: '进展文件必须是工作区内的普通文件。',
  outsideWorkspace: '进展文件必须位于工作区内，请检查文件位置。',
} as const;
type ProgressPathReason = keyof typeof PROGRESS_PATH_MESSAGES;

function progressPathError(reason: ProgressPathReason) {
  return failedPrecondition(PROGRESS_PATH_MESSAGES[reason], { reason });
}

const errCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const charCount = (value: string) => Array.from(value).length;

export const singleLine = (field: string, maxLen: number) =>
  z.string().transform(v => v.trim()).superRefine((v, ctx) => {
    if (!v) ctx.addIssue({ code: 'custom', message: `${field} must be a non-empty string.` });
    else if (/[\x00\r\n]/.test(v)) ctx.addIssue({ code: 'custom', message: `${field} must be a single line.` });
    else if (charCount(v) > maxLen) ctx.addIssue({ code: 'custom', message: `${field} must be at most ${maxLen} characters.` });
  });

export const optionalSingleLine = (field: string, maxLen: number) =>
  z.string().transform(v => v.trim() || undefined).superRefine((v, ctx) => {
    if (v === undefined) return;
    if (/[\x00\r\n]/.test(v)) ctx.addIssue({ code: 'custom', message: `${field} must be a single line.` });
    else if (charCount(v) > maxLen) ctx.addIssue({ code: 'custom', message: `${field} must be at most ${maxLen} characters.` });
  }).optional();

const optionalSummary = z.string().superRefine((v, ctx) => {
  if (v.includes('\0')) ctx.addIssue({ code: 'custom', message: 'summary must not contain NUL bytes.' });
}).transform(v => v.replace(/\r\n?/g, '\n').trim()).superRefine((v, ctx) => {
  if (charCount(v) > 400) {
    ctx.addIssue({ code: 'custom', message: 'summary must be at most 400 characters.' });
  }
}).optional();

export const optionalDocName = z.string().transform(v => {
  const trimmed = v.trim();
  return trimmed ? trimmed.replace(/^docs\//, '') : undefined;
}).superRefine((v, ctx) => {
  if (v !== undefined && !isDocName(v)) {
    ctx.addIssue({ code: 'custom', message: 'step.doc must be a single Markdown filename under docs/.' });
  }
}).optional();

const stepFields = {
  id: optionalSingleLine('step.id', 64),
  title: singleLine('step.title', 160),
  status: z.enum(STEP_STATUSES),
  owner: optionalSingleLine('step.owner', 64),
  doc: optionalDocName,
  note: optionalSingleLine('step.note', 240),
};

// Tier 1 (Read): strip unknown 1.x extension fields silently without failing.
const storedStepSchema = z.object(stepFields);
const storedProgressSchema = z.object({
  specVersion: z.string().regex(SPEC_VERSION_RE, 'Unsupported specVersion.'),
  title: singleLine('title', 160),
  status: z.enum(PROGRESS_STATUSES),
  summary: optionalSummary,
  steps: z.array(storedStepSchema).max(MAX_STEPS).default([]),
  updatedAt: singleLine('updatedAt', 64),
  updatedBy: singleLine('updatedBy', 64),
});

// Tier 3 (RPC/MCP Patch): strictObject catches misspelled field names immediately.
export const progressStepPatchSchema = z.strictObject(stepFields);
const progressFields = z.strictObject({
  title: singleLine('title', 160).optional(),
  status: z.enum(PROGRESS_STATUSES).optional(),
  summary: optionalSummary,
  steps: z.array(progressStepPatchSchema).max(MAX_STEPS).optional(),
});
type ProgressPatch = z.output<typeof progressFields>;
const hasProgressPatch = ({ title, status, summary, steps }: ProgressPatch) =>
  title !== undefined || status !== undefined || summary !== undefined || steps !== undefined;
const missingProgressPatch = 'At least one progress field (title, status, summary, or steps) is required.';
export const progressPatchSchema = progressFields.refine(hasProgressPatch, missingProgressPatch);
export const progressToolSchema = progressFields.extend({ clear: z.boolean().optional() })
  .refine(p => p.clear !== true || Object.keys(p).length === 1, 'clear: true cannot be combined with other fields.')
  .refine(p => p.clear === true || hasProgressPatch(p), missingProgressPatch);

type ParsedStepInput = z.infer<typeof storedStepSchema>;

function assignStepIds(rows: readonly ParsedStepInput[], existingSteps?: readonly ProgressStep[]): ProgressStep[] {
  const usedIds = new Set<string>();
  for (const row of rows) {
    if (row.id) {
      if (usedIds.has(row.id)) throw invalidArgument(`Duplicate step id: ${row.id}.`);
      usedIds.add(row.id);
    }
  }
  const takenIds = new Set<string>([...usedIds, ...(existingSteps ?? []).map(s => s.id)]);
  return rows.map((row, index) => {
    let stepId = row.id;
    if (!stepId) {
      let seq = index + 1;
      while (takenIds.has(`step-${seq}`)) seq++;
      stepId = `step-${seq}`;
      takenIds.add(stepId);
    }
    return {
      id: stepId,
      title: row.title,
      status: row.status,
      ...(row.owner !== undefined ? { owner: row.owner } : {}),
      ...(row.doc !== undefined ? { doc: row.doc } : {}),
      ...(row.note !== undefined ? { note: row.note } : {}),
    };
  });
}

function validateStoredDocument(raw: unknown): ProgressDocument {
  const parsed = parseWithSchema(storedProgressSchema, raw, 'progress.json');
  return {
    specVersion: parsed.specVersion,
    title: parsed.title,
    status: parsed.status,
    ...(parsed.summary ? { summary: parsed.summary } : {}),
    steps: assignStepIds(parsed.steps),
    updatedAt: parsed.updatedAt,
    updatedBy: parsed.updatedBy,
  };
}

async function resolveProgressFile(root: string, createDir: boolean): Promise<{ realRoot: string; dir: string; file: string; exists: boolean; size: number } | null> {
  const realRoot = await realpath(root).catch(() => {
    throw progressPathError('workspaceUnavailable');
  });
  const dir = workspacePaths(root).hikoo;
  let dirInfo = await lstat(dir).catch(error => {
    if (errCode(error) === 'ENOENT') return null;
    throw error;
  });
  if (!dirInfo) {
    if (!createDir) return null;
    await mkdir(dir, { recursive: true });
    dirInfo = await lstat(dir);
  }
  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
    throw progressPathError('invalidDirectory');
  }
  const realDir = await realpath(dir);
  if (!isPathWithin(realRoot, realDir)) {
    throw progressPathError('outsideWorkspace');
  }
  const file = join(realDir, 'progress.json');
  const fileInfo = await lstat(file).catch(error => {
    if (errCode(error) === 'ENOENT') return null;
    throw error;
  });
  if (!fileInfo) return { realRoot, dir: realDir, file, exists: false, size: 0 };
  if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) {
    throw progressPathError('invalidFile');
  }
  const realFile = await realpath(file);
  if (!isPathWithin(realRoot, realFile)) {
    throw progressPathError('outsideWorkspace');
  }
  return { realRoot, dir: realDir, file: realFile, exists: true, size: fileInfo.size };
}

interface InternalReadResult extends ProgressReadResult {
  errorKind?: 'io' | 'format';
}

async function readProgressInternal(root: string): Promise<InternalReadResult> {
  let text: string;
  try {
    const target = await resolveProgressFile(root, false);
    if (!target?.exists) return { progress: null };
    if (target.size > READ_LIMIT) {
      return { progress: null, error: '进展文件超过 256 KiB 上限，请缩减文件内容。', errorKind: 'io' };
    }
    text = await readFile(target.file, 'utf8');
  } catch (error) {
    const reason = isVortexError(error) ? error.details?.reason : undefined;
    const message = typeof reason === 'string' && Object.hasOwn(PROGRESS_PATH_MESSAGES, reason)
      ? PROGRESS_PATH_MESSAGES[reason as ProgressPathReason] : PROGRESS_READ_FAILED;
    return { progress: null, error: message, errorKind: 'io' };
  }
  try {
    return { progress: validateStoredDocument(JSON.parse(text)) };
  } catch {
    return { progress: null, error: '工作区进展文件格式有误，请修正或清除后重试。', errorKind: 'format' };
  }
}

export async function readProgress(root: string): Promise<ProgressReadResult> {
  const { progress, error } = await readProgressInternal(root);
  return error !== undefined ? { progress, error } : { progress };
}

async function prepareUpdate(root: string, patch: ProgressPatch, updatedBy: string, current?: ProgressDocument | null) {
  const existing: InternalReadResult = current === undefined ? await readProgressInternal(root) : { progress: current };
  if (existing.errorKind === 'io') {
    throw failedPrecondition(existing.error ?? PROGRESS_READ_FAILED);
  }
  if (existing.errorKind === 'format' && (patch.title === undefined || patch.status === undefined)) {
    throw invalidArgument('Existing progress.json is invalid; provide both title and status to overwrite it, or clear it first.');
  }
  if (!existing.progress && (patch.title === undefined || patch.status === undefined)) {
    throw invalidArgument('Both title and status are required when creating progress.');
  }

  const title = patch.title !== undefined ? patch.title : existing.progress!.title;
  const status = patch.status !== undefined ? patch.status : existing.progress!.status;
  const summary = patch.summary !== undefined ? (patch.summary || undefined) : existing.progress?.summary;
  const steps = patch.steps !== undefined
    ? assignStepIds(patch.steps, existing.progress?.steps)
    : (existing.progress?.steps ?? []);

  // Tier 2 (Write): always normalize specVersion to "1" without preserving unknown extension fields.
  const next: ProgressDocument = {
    specVersion: '1',
    title,
    status,
    ...(summary !== undefined ? { summary } : {}),
    steps,
    updatedAt: new Date().toISOString(),
    updatedBy: parseWithSchema(singleLine('updatedBy', 64), updatedBy, 'updatedBy'),
  };
  return { patch, next };
}

const STEP_STATUS_LABELS: Record<ProgressStep['status'], string> = {
  done: '已完成',
  in_progress: '进行中',
  queued: '排队中',
  blocked: '阻塞',
};

export async function previewProgressUpdate(root: string, input: Document): Promise<string> {
  const { patch, next } = await prepareUpdate(root, parseWithSchema(progressPatchSchema, input, 'progress'), 'secretary');
  return [
    patch.title !== undefined && `标题：${next.title}`,
    patch.status !== undefined && `状态：${next.status}`,
    patch.summary !== undefined && (next.summary ? `摘要：${next.summary}` : '清空摘要'),
    patch.steps !== undefined && (next.steps.length === 0
      ? '清空步骤列表'
      : `替换步骤（${next.steps.length} 项）：${next.steps.map(step => `${step.title}[${STEP_STATUS_LABELS[step.status]}]`).join('、')}`),
  ].filter(Boolean).join(' · ');
}

export async function updateProgress(root: string, patchInput: unknown, updatedBy: string): Promise<ProgressDocument> {
  return writeProgressPatch(root, parseWithSchema(progressPatchSchema, patchInput, 'progress'), updatedBy);
}

export async function writeProgressPatch(root: string, patch: ProgressPatch, updatedBy: string, current?: ProgressDocument | null): Promise<ProgressDocument> {
  const { next } = await prepareUpdate(root, patch, updatedBy, current);
  const target = (await resolveProgressFile(root, true))!;
  await writeJsonAtomic(target.file, next, { mode: 0o600 });
  return next;
}

export async function clearProgress(root: string): Promise<{ cleared: boolean }> {
  const target = await resolveProgressFile(root, false);
  if (!target || !target.exists) return { cleared: false };
  await rm(target.file, { force: true });
  return { cleared: true };
}
