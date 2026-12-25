import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { failedPrecondition } from '@hikoo-core/ai-law-contracts';

const blockSize = 64 * 1024;
const tokens = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}\[\],:]|[^\s"{}\[\],:]+/g;

export async function withJsonlFile<T>(path: string, read: (file: FileHandle, info: Stats) => Promise<T>): Promise<T | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  if (!file) return;
  try {
    const info = await file.stat();
    if (!info.isFile()) throw failedPrecondition('Expected a regular workspace file');
    return await read(file, info);
  } finally { await file.close(); }
}

export interface JsonlRange { offset: number; length: number }

export async function readJsonlRange(file: FileHandle, { offset, length }: JsonlRange) {
  const buffer = Buffer.allocUnsafe(length);
  for (let read = 0; read < length;) {
    const { bytesRead } = await file.read(buffer, read, length - read, offset + read);
    if (!bytesRead) throw failedPrecondition('JSONL file changed during read');
    read += bytesRead;
  }
  return buffer;
}

// Delimit rows in bytes so UTF-8 characters and long rows can cross block boundaries.
export async function* jsonlRows(file: FileHandle, size: number, start = 0) {
  let lineEnd = size;
  const fragments: Buffer[] = [];
  const row = (offset: number) => {
    const text = (fragments.length === 1 ? fragments[0] : Buffer.concat(fragments.reverse())).toString('utf8');
    fragments.length = 0;
    return { offset, length: lineEnd - offset, text, terminated: lineEnd < size };
  };
  for (let end = size; end > start;) {
    const offset = Math.max(start, end - blockSize);
    const block = await readJsonlRange(file, { offset, length: end - offset });
    let right = block.length;
    while (right > 0) {
      const newline = block.lastIndexOf(10, right - 1);
      fragments.push(block.subarray(newline + 1, right));
      if (newline < 0) break;
      const line = row(offset + newline + 1);
      if (line.length || line.terminated) yield line;
      lineEnd = offset + newline;
      right = newline;
    }
    end = offset;
  }
  if (size > start) yield row(start);
}

function unquote(token: string): string {
  return token.includes('\\') ? JSON.parse(token) as string : token.slice(1, -1);
}

// Project top-level scalars and array presence without decoding the rest of the row.
export function jsonlFields(text: string, keys: ReadonlySet<string>, arrays?: ReadonlySet<string>) {
  const result: Record<string, string | number | true | undefined> = Object.create(null);
  let depth = 0, key: string | undefined, arrayKey: string | undefined;
  for (const [token] of text.matchAll(tokens)) {
    if (arrayKey !== undefined) {
      if (token !== ']') result[arrayKey] = true;
      arrayKey = undefined;
    }
    if (token === '{' || token === '[') {
      if (depth === 1 && token === '[' && key !== undefined && arrays?.has(key)) arrayKey = key;
      depth++;
    }
    else if (token === '}' || token === ']') depth--;
    else if (depth === 1) {
      if (token === ',') key = undefined;
      else if (key === undefined && token.startsWith('"')) key = unquote(token);
      else if (key !== undefined && token !== ':' && keys.has(key)) {
        result[key] = token.startsWith('"') ? unquote(token) : Number(token);
      }
    }
  }
  return result;
}
