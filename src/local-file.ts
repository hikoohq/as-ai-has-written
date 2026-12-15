import { constants } from 'node:fs';
import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';
import { failedPrecondition, forbidden, internalError, invalidArgument, isVortexError, notFound, type ChatImageMimeType } from '@hikoo-core/ai-law-contracts';
import { z } from '@hikoo-core/ai-tide-core';

export const LOCAL_FILE_READ_LIMIT = 512 * 1024;
export const LOCAL_FILE_BINARY_SAMPLE_BYTES = 8 * 1024;
export const LOCAL_FILE_IMAGE_LIMIT = 10 * 1024 * 1024;
const NON_REGULAR_FILE = '仅支持预览常规文本文件，不支持目录或特殊文件。';
const IMAGE_HEADER_BYTES = 12;
const IMAGE_MIMES = new Map<string, ChatImageMimeType>([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'],
]);

export const localFileReadInput = z.strictObject({ path: z.string().min(1).max(4096) });
export type LocalFileReadInput = z.output<typeof localFileReadInput>;

export interface LocalFileReadResult {
  path: string;
  name: string;
  content: string;
  isMarkdown: boolean;
  size: number;
  truncated: boolean;
  binary: boolean;
  imageDataUrl?: string;
  imageTooLarge?: boolean;
}

async function readPrefix(handle: FileHandle, maxBytes: number, header?: Buffer): Promise<Buffer> {
  const buffer = Buffer.alloc(maxBytes);
  let length = header?.copy(buffer) ?? 0;
  while (length < maxBytes) {
    const { bytesRead } = await handle.read(buffer, length, maxBytes - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

function matchesImageSignature(header: Buffer, mime: ChatImageMimeType): boolean {
  switch (mime) {
    case 'image/png': return header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    case 'image/jpeg': return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
    case 'image/webp': return header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'WEBP';
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(header.toString('latin1', 0, 6));
  }
}

export async function readLocalFile(inputPath: string): Promise<LocalFileReadResult> {
  if (!isAbsolute(inputPath) || /[\u0000-\u001f\u007f]/u.test(inputPath)) {
    throw invalidArgument('仅支持有效的本机绝对文件路径。');
  }

  try {
    const path = await realpath(inputPath);
    const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw failedPrecondition(NON_REGULAR_FILE);

      const file = { path, name: basename(path), size: info.size };
      const extension = extname(file.name).toLowerCase();
      const mime = IMAGE_MIMES.get(extension);
      const header = mime ? await readPrefix(handle, IMAGE_HEADER_BYTES) : undefined;
      if (mime && header && matchesImageSignature(header, mime)) {
        const image = { ...file, content: '', isMarkdown: false, truncated: false, binary: false };
        if (info.size > LOCAL_FILE_IMAGE_LIMIT) return { ...image, imageTooLarge: true };

        const bytes = await readPrefix(handle, LOCAL_FILE_IMAGE_LIMIT + 1, header);
        if (bytes.length > LOCAL_FILE_IMAGE_LIMIT) return { ...image, imageTooLarge: true };
        return { ...image, size: bytes.length, imageDataUrl: `data:${mime};base64,${bytes.toString('base64')}` };
      }

      const bytes = await readPrefix(handle, LOCAL_FILE_READ_LIMIT + 1, header);
      if (bytes.subarray(0, LOCAL_FILE_BINARY_SAMPLE_BYTES).includes(0)) {
        return { ...file, content: '', isMarkdown: false, truncated: false, binary: true };
      }

      const truncated = bytes.length > LOCAL_FILE_READ_LIMIT || info.size > LOCAL_FILE_READ_LIMIT;
      // Streaming decode leaves an incomplete trailing UTF-8 character unflushed.
      const content = new TextDecoder('utf-8', { ignoreBOM: true })
        .decode(bytes.subarray(0, LOCAL_FILE_READ_LIMIT), { stream: truncated });
      const isMarkdown = /^\.(md|markdown|mdx)$/.test(extension);
      return { ...file, content, isMarkdown, truncated, binary: false };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isVortexError(error)) throw error;
    switch ((error as NodeJS.ErrnoException | null)?.code) {
      case 'ENOENT':
      case 'ENOTDIR': throw notFound('文件不存在或已被移动。');
      case 'EACCES':
      case 'EPERM': throw forbidden('没有权限读取该文件。');
      case 'EISDIR':
      case 'ELOOP': throw failedPrecondition(NON_REGULAR_FILE);
    }
    // Some special files fail at open before the descriptor can be checked.
    if ((await stat(inputPath).catch(() => undefined))?.isFile() === false) {
      throw failedPrecondition(NON_REGULAR_FILE);
    }
    throw internalError('暂时无法读取该文件。');
  }
}
