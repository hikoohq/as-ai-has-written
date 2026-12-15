import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { failedPrecondition, invalidArgument, notFound } from '@hikoo-core/ai-law-contracts';
import { isPathWithin, readJsonFile, writeJsonAtomic } from '@hikoo-core/ai-tide-core';
import { workspacePaths, type Document, type Group } from '@hikoo-core/ai-scroll-spec';
import { isDocName } from './primitives.js';
import { id, text } from './store.js';

export { isDocName };

const READ_LIMIT = 2 * 1024 * 1024;
const WRITE_LIMIT = 512 * 1024;
const NUMBERED_NAME = /^(\d{3,})(re)?-(.+)\.md$/u;
const label = (seq: number) => String(seq).padStart(3, '0');
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

export interface DocSummary {
  name: string;
  path: string;
  seq: number | null;
  seqLabel: string | null;
  isReply: boolean;
  from?: string;
  to?: string[];
  title: string;
  size: number;
  mtime: string;
}

export interface DocThreadGroup {
  seq: number;
  seqLabel: string;
  main: DocSummary[];
  replies: DocSummary[];
}

function docName(input: unknown) {
  const name = text(input, 'name').replace(/^docs\//, '');
  if (!isDocName(name)) throw invalidArgument('Expected a single Markdown file in docs/.');
  return name;
}

function positiveSeq(value: string | undefined) {
  const seq = Number(value);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
}

async function resolveDocsDir(root: string, create: boolean): Promise<string | null> {
  const realRoot = await realpath(root).catch(() => {
    throw failedPrecondition('Workspace directory is unavailable.');
  });
  const docsPath = workspacePaths(root).docs;
  let info = await lstat(docsPath).catch(error => {
    if (code(error) === 'ENOENT') return null;
    throw error;
  });
  if (!info) {
    if (!create) return null;
    await mkdir(docsPath, { recursive: true });
    info = await lstat(docsPath);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw failedPrecondition('Expected a real directory inside the workspace.');
  }
  const realDocs = await realpath(docsPath);
  if (!isPathWithin(realRoot, realDocs)) {
    throw failedPrecondition('Expected a real directory inside the workspace.');
  }
  return realDocs;
}

const knownMembers = (group: Group) =>
  ['user', 'all', ...group.members.map(member => member.id)].sort((a, b) => b.length - a.length);

function describe(known: string[], name: string, stat: { size: number; mtime: Date }): DocSummary {
  const match = NUMBERED_NAME.exec(name);
  const seq = positiveSeq(match?.[1]);
  const summary: DocSummary = {
    name, path: 'docs/' + name, seq, seqLabel: seq === null ? null : match![1],
    isReply: seq !== null && match?.[2] === 're', title: name, size: stat.size, mtime: stat.mtime.toISOString(),
  };
  if (!match || seq === null) {
    summary.title = name.slice(0, -3);
    return summary;
  }
  const from = known.find(memberId => match[3].startsWith(memberId + '-')) ?? /^([a-z0-9]+)-/u.exec(match[3])?.[1];
  if (!from) return summary;
  let rest = match[3].slice(from.length + 1);
  const to: string[] = [];
  while (rest) {
    const recipient = known.find(memberId => rest.startsWith(memberId + '+') || rest.startsWith(memberId + '-'))
      ?? /^([a-z0-9]+)[+-]/u.exec(rest)?.[1];
    if (!recipient) break;
    to.push(recipient);
    const delimiter = rest[recipient.length];
    rest = rest.slice(recipient.length + 1);
    if (delimiter === '-') {
      if (rest) return { ...summary, from, to, title: rest };
      break;
    }
  }
  return summary;
}

export async function listDocs(root: string, group: Group) {
  const docsDir = await resolveDocsDir(root, false);
  if (!docsDir) return { docsDir: 'docs', groups: [], ungrouped: [] };
  const groups = new Map<number, DocThreadGroup>();
  const ungrouped: DocSummary[] = [];
  const known = knownMembers(group);
  const entries = (await readdir(docsDir, { withFileTypes: true })).filter(entry => entry.isFile() && isDocName(entry.name));
  const stats = await Promise.all(entries.map(({ name }) =>
    lstat(join(docsDir, name)).catch(error => {
      if (code(error) !== 'ENOENT') throw error;
    }),
  ));
  for (const [index, { name }] of entries.entries()) {
    const stat = stats[index];
    if (!stat?.isFile()) continue;
    const doc = describe(known, name, stat);
    if (doc.seq === null) {
      ungrouped.push(doc);
      continue;
    }
    const thread = groups.get(doc.seq) ?? { seq: doc.seq, seqLabel: label(doc.seq), main: [], replies: [] };
    (doc.isReply ? thread.replies : thread.main).push(doc);
    groups.set(doc.seq, thread);
  }
  const byName = (a: DocSummary, b: DocSummary) => a.name.localeCompare(b.name);
  for (const thread of groups.values()) {
    thread.main.sort(byName);
    thread.replies.sort((a, b) => a.mtime.localeCompare(b.mtime) || byName(a, b));
  }
  return { docsDir: 'docs', groups: [...groups.values()].sort((a, b) => b.seq - a.seq), ungrouped: ungrouped.sort(byName) };
}

export async function readDoc(root: string, group: Group, input: unknown) {
  const name = docName(input);
  const docsDir = await resolveDocsDir(root, false);
  if (!docsDir) throw notFound('Document not found.');
  const filePath = join(docsDir, name);
  const stat = await lstat(filePath).catch(error => {
    if (code(error) === 'ENOENT') throw notFound('Document not found.');
    throw error;
  });
  if (!stat.isFile()) throw failedPrecondition('Expected a regular Markdown file.');
  if (stat.size > READ_LIMIT) throw failedPrecondition('Document exceeds 2 MiB.');
  const buf = await readFile(filePath);
  if (buf.byteLength > READ_LIMIT) throw failedPrecondition('Document exceeds 2 MiB.');
  return { doc: describe(knownMembers(group), name, stat), content: buf.toString('utf8') };
}

function recipients(group: Group, input: unknown) {
  if (input === undefined) return group.leadMemberId;
  const to = [...new Set((Array.isArray(input) ? input : [input]).map(id))];
  if (!to.length || to.some(recipient => recipient !== 'user' && recipient !== 'all' && !group.members.some(member => member.id === recipient))) {
    throw invalidArgument('Document recipients must be group members, user, or all.');
  }
  return to.join('+');
}

function titlePart(value: unknown) {
  const title = text(value, 'title').trim()
    .replace(/[<>:"/\\|?*\p{Cc}\s]+|\.{2,}/gu, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  const part = Array.from(title).slice(0, 60).join('').replace(/[-.]+$/u, '');
  if (!part) throw invalidArgument('title must contain a usable filename character.');
  return part;
}

function replySeq(value: unknown, names: string[]) {
  const input = typeof value === 'number' ? String(value) : text(value, 'replyTo');
  if (/^\d+$/.test(input)) {
    const seq = positiveSeq(input);
    if (seq === null || !names.some(name => {
      const match = NUMBERED_NAME.exec(name);
      return match && !match[2] && positiveSeq(match[1]) === seq;
    })) throw notFound('The original document number was not found.');
    return seq;
  }
  const target = docName(input);
  const seq = positiveSeq(NUMBERED_NAME.exec(target)?.[1]);
  if (seq === null || !names.includes(target) || !names.some(name => {
    const match = NUMBERED_NAME.exec(name);
    return match && !match[2] && positiveSeq(match[1]) === seq;
  })) throw notFound('The original document number was not found.');
  return seq;
}

async function publishExclusive(docsDir: string, name: string, content: string): Promise<boolean> {
  try {
    await writeFile(join(docsDir, name), content, { flag: 'wx', mode: 0o644 });
    return true;
  } catch (error) {
    if (code(error) === 'EEXIST') return false;
    throw error;
  }
}

export async function writeDoc(root: string, group: Group, author: string, input: Document) {
  const title = titlePart(input.title), to = recipients(group, input.to), content = text(input.content, 'content');
  if (Buffer.byteLength(content) > WRITE_LIMIT) throw invalidArgument('Document content exceeds 512 KiB.');
  const docsDir = (await resolveDocsDir(root, true))!;
  const names = await readdir(docsDir);
  const namePart = `${author}-${to}-${title}`;

  if (input.replyTo !== undefined) {
    const seq = replySeq(input.replyTo, names), seqLabel = label(seq);
    const base = `${seqLabel}re-${namePart}`;
    for (let suffix = 1; ; suffix++) {
      const name = base + (suffix === 1 ? '' : '-' + suffix) + '.md';
      if (await publishExclusive(docsDir, name, content)) {
        return { name, path: 'docs/' + name, seq, seqLabel, isReply: true };
      }
    }
  }

  const seqFile = join(workspacePaths(root).hikoo, 'doc-seq.json');
  const saved = await readJsonFile<{ lastSeq?: number }>(seqFile, {});
  let max = typeof saved.lastSeq === 'number' && Number.isSafeInteger(saved.lastSeq) && saved.lastSeq > 0 ? saved.lastSeq : 0;
  for (const name of names) max = Math.max(max, positiveSeq(NUMBERED_NAME.exec(name)?.[1]) ?? 0);
  for (let seq = max + 1; Number.isSafeInteger(seq); seq++) {
    const seqLabel = label(seq);
    const name = `${seqLabel}-${namePart}.md`;
    if (await publishExclusive(docsDir, name, content)) {
      await writeJsonAtomic(seqFile, { lastSeq: seq });
      return { name, path: 'docs/' + name, seq, seqLabel, isReply: false };
    }
  }
  throw failedPrecondition('Document number range exhausted.');
}
