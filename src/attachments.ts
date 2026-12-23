import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHANNEL_ATTACHMENT_KINDS, CHAT_IMAGE_MIME_TYPES, DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES, MAX_CHANNEL_ATTACHMENTS_PER_MESSAGE,
  MAX_CHANNEL_MESSAGE_MEDIA_BYTES, clampChatImageLimit, MAX_CHAT_IMAGE_LIMIT, failedPrecondition, forbidden, invalidArgument, isVortexError, notFound,
  type ChannelAttachment, type ChannelAttachmentKind, type ChatImageAttachment, type ChatImageMimeType, type HarnessImageAttachment, type PluginHostBridge, type UiPreferences } from '@hikoo-core/ai-law-contracts';
import { workspacePaths } from '@hikoo-core/ai-scroll-spec';
import { isPathWithin, hikooEnv, z } from '@hikoo-core/ai-tide-core';
import type { SecretaryMediaAttachment } from './secretary-store.js';

const maxBytes = 2 * 1024 * 1024;
const mimeSchema = z.enum(CHAT_IMAGE_MIME_TYPES);
const idPattern = /^[a-f0-9]{16,32}\.(?:png|jpg|webp|gif)$/;
const idSchema = z.string().regex(idPattern);
const dimensions = z.number().int().positive().optional();
const name = z.string().transform(value => Array.from(value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').trim()).slice(0, 120).join('') || undefined).optional();
const displayFields = { width: dimensions, height: dimensions, name };
const extensions = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' } as const;
export const imageUploadInput = z.object({ mimeType: mimeSchema, dataBase64: z.string().min(1).max(4 * Math.ceil(maxBytes / 3)), ...displayFields });
export const imageReadInput = z.object({ id: idSchema });
export const chatImagesSchema = z.array(z.strictObject({ id: idSchema, mimeType: mimeSchema,
  bytes: z.number().int().min(1).max(maxBytes), ...displayFields })).max(MAX_CHAT_IMAGE_LIMIT).optional();

export type AttachmentScope = { root: string; parent: string };
export const groupImageScope = (root: string): AttachmentScope => ({ root, parent: workspacePaths(root).hikoo });

function imageSignature(data: Buffer, mimeType: ChatImageMimeType) {
  switch (mimeType) {
    case 'image/png': return data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    case 'image/jpeg': return data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
    case 'image/webp': return data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP';
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6));
  }
}

const absent = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; };
const exists = (error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; };
const missingImage = () => notFound('图片文件已不存在。');
const outsideScope = () => forbidden('图片不在当前会话的附件目录内。');
function scopeFileError(error: NodeJS.ErrnoException): never {
  if (error.code === 'ENOENT') throw missingImage();
  if (error.code === 'ELOOP' || error.code === 'ENOTDIR') throw outsideScope();
  throw error;
}
function attachmentIoError(error: unknown, uploading: boolean): never {
  const sysCode = (error as NodeJS.ErrnoException | null | undefined)?.code;
  if (sysCode === 'EACCES' || sysCode === 'EPERM') {
    throw forbidden(uploading
      ? '图片上传失败，Hikoo 没有权限读写当前工作区的附件目录。请检查该文件夹的访问权限，恢复后点图片上的「重试」。'
      : 'Hikoo 没有权限读取当前工作区的附件目录。请检查该文件夹的访问权限。',
    { code: 'ATTACHMENT_PERMISSION_DENIED' });
  }
  if (uploading && sysCode === 'ENOSPC') {
    throw failedPrecondition('图片上传失败，当前磁盘空间不足。清理出一些空间后，再点图片上的「重试」。',
      { code: 'ATTACHMENT_DISK_FULL' });
  }
  throw error;
}

async function directory(scope: AttachmentScope, create = false, media = false) {
  const root = await realpath(scope.root).catch(scopeFileError);
  const parts = relative(scope.root, join(scope.parent, 'attachments', ...(media ? ['media'] : [])));
  if (!isPathWithin(root, join(root, parts))) throw outsideScope();
  let dir = root;
  for (const part of parts.split(sep)) {
    dir = join(dir, part);
    let info = await lstat(dir).catch(absent);
    if (!info && create) {
      await mkdir(dir, { mode: 0o700 }).catch(exists);
      info = await lstat(dir).catch(absent);
    }
    if (!info) throw missingImage();
    if (!info.isDirectory()) throw outsideScope();
  }
  if (await realpath(dir).catch(scopeFileError) !== dir) throw outsideScope();
  return dir;
}

async function storedImage(dir: string, id: string, includeData = false, limit = maxBytes) {
  const mimeType = idPattern.test(id) && CHAT_IMAGE_MIME_TYPES.find(type => extensions[type] === extname(id));
  if (!mimeType) throw invalidArgument('无效的图片附件 ID。');
  const path = join(dir, id), resolved = await realpath(path).catch(scopeFileError);
  if (resolved !== path || !isPathWithin(dir, resolved)) throw outsideScope();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(scopeFileError);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw outsideScope();
    if (info.size < 1 || info.size > limit) throw invalidArgument('图片不能超过 ' + limit / 1024 ** 2 + ' MB，请压缩后再发。');
    const data = Buffer.allocUnsafe(includeData ? info.size : Math.min(12, info.size));
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw missingImage();
      offset += bytesRead;
    }
    if (!imageSignature(data, mimeType)) throw invalidArgument('这张图片格式异常或已损坏，请换一张图片重试。');
    return { path, mimeType, bytes: info.size, data };
  } finally { await file.close(); }
}

export async function uploadImage(scope: AttachmentScope, { dataBase64, mimeType, ...display }: z.infer<typeof imageUploadInput>): Promise<ChatImageAttachment> {
  const data = Buffer.from(dataBase64, 'base64');
  if (data.length > maxBytes) throw invalidArgument('图片不能超过 2 MB，请压缩后再发。');
  if (data.length < 1 || data.toString('base64') !== dataBase64)
    throw invalidArgument('这张图片格式异常或已损坏，请换一张图片重试。');
  if (!imageSignature(data, mimeType)) throw invalidArgument('这张图片格式异常或已损坏，请换一张图片重试。');
  const id = createHash('sha256').update(data).digest('hex').slice(0, 24) + extensions[mimeType];
  const attachment = { id, mimeType, bytes: data.length, ...display };
  try {
    const dir = await directory(scope, true);
    const existing = await storedImage(dir, id, true).catch(error => {
      if (!isVortexError(error) || error.code !== 'NOT_FOUND') throw error;
    });
    if (existing) {
      if (!existing.data.equals(data)) throw outsideScope();
      return attachment;
    }
    const temp = join(dir, `.${randomUUID()}.tmp`);
    const file = await open(temp, 'wx', 0o600);
    try {
      try { await file.writeFile(data); } finally { await file.close(); }
      await rename(temp, join(dir, id));
    } finally { await unlink(temp).catch(absent); }
    return attachment;
  } catch (error) {
    return attachmentIoError(error, true);
  }
}

export async function readImage(scope: AttachmentScope, id: string) {
  try {
    const { mimeType, bytes, data } = await storedImage(await directory(scope), id, true);
    return { id, mimeType, bytes, dataBase64: data.toString('base64') };
  } catch (error) {
    return attachmentIoError(error, false);
  }
}

export async function bindChatImages(host: PluginHostBridge, scope: AttachmentScope, images?: readonly ChatImageAttachment[]) {
  if (!images?.length) return;
  const preferences = await host.callCapability<UiPreferences>('hikoo.core', 'secretary.delegate',
    { target: 'host', method: 'preferences.get' }, { pluginId: 'vortex.core' });
  const limit = clampChatImageLimit(preferences?.chatImageLimit);
  if (images.length > limit) throw invalidArgument(`每条消息最多附加 ${limit} 张图片。`, { chatImageLimit: limit });
  try {
    const dir = await directory(scope);
    return await Promise.all(images.map(async ({ id, name, width, height }) => {
      const { mimeType, bytes } = await storedImage(dir, id);
      return { id, mimeType, bytes, name, width, height };
    }));
  } catch (error) {
    if (isVortexError(error) && error.code === 'NOT_FOUND') throw outsideScope();
    return attachmentIoError(error, false);
  }
}

export async function resolveHarnessImages(scope: AttachmentScope, images?: readonly ChatImageAttachment[]): Promise<HarnessImageAttachment[]> {
  if (!images?.length) return [];
  const dir = await directory(scope).catch(() => undefined);
  if (!dir) return [];
  const resolved = await Promise.all(images.map(async ({ id, name }) => {
    const image = await storedImage(dir, id).catch(() => undefined);
    if (image) return { path: image.path, mimeType: image.mimeType, bytes: image.bytes, name };
  }));
  return resolved.filter(image => image !== undefined);
}

export function formatAttachmentPromptBlock(images: readonly HarnessImageAttachment[]) {
  if (!images.length) return '';
  return [`\n\n[随附本地图片（共 ${images.length} 张，位于受控附件目录，可直接读取查看）]`,
    ...images.map((image, i) => `${i + 1}. ${JSON.stringify(image.path)} (${image.mimeType}, ${Math.ceil((image.bytes ?? 0) / 1024)} KB)`)].join('\n');
}

const maxMediaBytes = DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES;
const maxMediaBase64 = 4 * Math.ceil(maxMediaBytes / 3);
const mediaIdPattern = /^[a-f0-9]{24}\.[a-z0-9]{1,10}$/;
const mediaFilename = (raw?: string) => {
  const clean = raw?.replace(/[\p{Cc}\p{Cf}\u2028\u2029\\/"']/gu, '_').trim();
  if (!clean || /^\.+$/.test(clean)) return undefined;
  const chars = Array.from(clean);
  const ext = extname(clean);
  return chars.length <= 120 ? clean : chars.slice(0, 120 - Math.min(ext.length, 16)).join('') + ext.slice(0, 16);
};
const mimePattern = /^[a-z\d!#$&^_.+-]+\/[a-z\d!#$&^_.+-]+$/i;
const mediaInput = z.object({
  kind: z.enum(CHANNEL_ATTACHMENT_KINDS), filename: z.string().optional(),
  mimeType: z.string().max(120).regex(mimePattern), bytes: z.number().int().nonnegative().optional(),
  dataBase64: z.string().optional(), transcript: z.string().trim().max(16_000).optional(),
  durationSec: z.number().nonnegative().optional(), width: dimensions, height: dimensions,
});
const imageMime = (data: Buffer) => CHAT_IMAGE_MIME_TYPES.find(type => imageSignature(data, type));

type MediaEntry = { attachments?: ChatImageAttachment[]; mediaAttachments?: SecretaryMediaAttachment[] };
type BinaryMedia = Omit<ChannelAttachment, 'dataBase64' | 'localPath' | 'url' | 'bytes'>;

async function storeSecretaryMedia(scope: AttachmentScope, { kind, mimeType, filename, ...details }: BinaryMedia, data?: Buffer) {
  const raster = data && kind === 'image' ? imageMime(data) : undefined;
  if (raster && data && data.length <= maxBytes) {
    return { image: await uploadImage(scope, {
      mimeType: raster, dataBase64: data.toString('base64'), name: filename, width: details.width, height: details.height,
    }) };
  }

  const extension = raster ? extensions[raster] : extname(filename ?? '').toLowerCase();
  const suffix = data ? (/^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '.bin') : '.txt';
  const id = createHash('sha256').update(data ?? details.transcript ?? '').digest('hex').slice(0, 24) + suffix;
  if (data) {
    const dir = await directory(scope, true, true);
    const target = join(dir, id);
    const existing = await lstat(target).catch(absent);
    if (existing) {
      if (!existing.isFile() || existing.size !== data.length || await realpath(target) !== target) throw outsideScope();
    } else {
      const temp = join(dir, `.${randomUUID()}.tmp`);
      const file = await open(temp, 'wx', 0o600);
      try {
        try { await file.writeFile(data); } finally { await file.close(); }
        if (await realpath(dir) !== dir) throw outsideScope();
        await rename(temp, target);
      } finally { await unlink(temp).catch(absent); }
    }
  }
  const media: SecretaryMediaAttachment = { ...details, id, kind: kind === 'image' && !raster ? 'file' : kind,
    mimeType: raster ?? mimeType, filename, bytes: data?.length ?? 0 };
  return { media };
}

export async function resolveMediaAttachmentPath(scope: AttachmentScope, id: string): Promise<string | undefined> {
  if (!mediaIdPattern.test(id)) return;
  try {
    const dir = await directory(scope, false, true);
    const path = join(dir, id);
    const stat = await lstat(path);
    if (stat.isFile() && stat.size > 0 && stat.size <= maxMediaBytes && isPathWithin(dir, path) && await realpath(path) === path) return path;
  } catch { /* Missing or out-of-scope attachments have no readable path. */ }
}

export async function storeSecretaryInboundMedia(scope: AttachmentScope, items: readonly unknown[]) {
  const attachments: ChatImageAttachment[] = [], mediaAttachments: SecretaryMediaAttachment[] = [], notices: string[] = [];
  let total = 0;
  for (const raw of items.slice(0, MAX_CHANNEL_ATTACHMENTS_PER_MESSAGE)) {
    const parsed = mediaInput.safeParse(raw);
    if (!parsed.success) {
      notices.push('[附件格式无效，未接收]');
      continue;
    }
    const { dataBase64, bytes, ...info } = parsed.data;
    const filename = mediaFilename(info.filename);
    const mimeType = info.mimeType.toLowerCase();
    const meta = { ...info, filename, mimeType };
    try {
      if (dataBase64 !== undefined) {
        if (dataBase64.length > maxMediaBase64 || (bytes ?? 0) > maxMediaBytes) throw invalidArgument('超过 10 MiB 上限');
        const data = Buffer.from(dataBase64, 'base64');
        if (data.length > maxMediaBytes) throw invalidArgument('超过 10 MiB 上限');
        if (!data.length || data.toString('base64') !== dataBase64 || (bytes !== undefined && bytes !== data.length))
          throw invalidArgument('载荷不完整或已损坏');
        if (info.kind === 'image' && CHAT_IMAGE_MIME_TYPES.some(type => type === mimeType) && !imageMime(data))
          throw invalidArgument('图片格式异常或已损坏');
        if (total + data.length > MAX_CHANNEL_MESSAGE_MEDIA_BYTES) throw invalidArgument('超出每条消息的 25 MiB 限额');
        const stored = await storeSecretaryMedia(scope, meta, data);
        if (stored.image) attachments.push(stored.image);
        if (stored.media) mediaAttachments.push(stored.media);
        total += data.length;
      } else if (info.kind === 'audio' && info.transcript) {
        const { media } = await storeSecretaryMedia(scope, meta);
        if (media) mediaAttachments.push(media);
      } else {
        throw invalidArgument('缺少文件内容');
      }
    } catch (error) {
      const reason = isVortexError(error) && error.code === 'INVALID_ARGUMENT' ? error.message : '无法保存';
      notices.push(`[附件 ${filename ?? info.kind} ${reason}，未接收]`);
      if (info.kind === 'audio' && info.transcript) {
        const { media } = await storeSecretaryMedia(scope, meta);
        if (media) mediaAttachments.push(media);
      }
    }
  }
  if (items.length > MAX_CHANNEL_ATTACHMENTS_PER_MESSAGE) notices.push('[每条消息最多接收 10 个附件，其余附件未接收]');
  return { ...(attachments.length && { attachments }), ...(mediaAttachments.length && { mediaAttachments }), notices };
}

export async function resolveSecretaryMediaForPrompt(scope: AttachmentScope, media?: readonly SecretaryMediaAttachment[]) {
  const images: HarnessImageAttachment[] = [], notes: string[] = [];
  for (const item of media ?? []) {
    const path = item.bytes > 0 ? await resolveMediaAttachmentPath(scope, item.id) : undefined;
    const mimeType = CHAT_IMAGE_MIME_TYPES.find(type => type === item.mimeType);
    if (item.kind === 'image' && mimeType && path) {
      const image = await storedImage(dirname(path), item.id, false, maxMediaBytes).catch(() => undefined);
      if (image?.mimeType === mimeType) {
        images.push({ path, mimeType, bytes: image.bytes, name: item.filename });
        continue;
      }
    }
    const label = item.filename ?? (item.kind === 'audio' ? '语音' : '文件');
    notes.push(`- ${label} (${item.mimeType}${item.durationSec === undefined ? '' : `, ${item.durationSec} 秒`}${item.bytes ? `, ${Math.ceil(item.bytes / 1024)} KB` : ''}): ${path ? JSON.stringify(path) : '文件内容不可用'}`);
    if (item.kind === 'audio' && item.transcript) notes.push(`[语音转文字] ${item.transcript}`);
  }
  return { images, prompt: notes.length ? '\n\n[随附本地媒体]\n' + notes.join('\n') : '' };
}

type OutboundScope = AttachmentScope & {
  cwd?: string;
  projects: readonly string[];
  excludedProjects?: readonly string[];
  tempDirs?: readonly string[];
};
type OutboundOptions = { kind?: ChannelAttachmentKind; filename?: string };
const unsafePath = /[\p{Cc}\u2028\u2029]/u;
const forbiddenPath = () => forbidden('文件不在可发送的工作区内，或属于敏感路径。');
const blockedHome = ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.config/gcloud', '.npmrc', '.netrc', '.git-credentials', 'Library/Keychains'];
const blockedHikoo = ['vault', 'secrets', 'channels', 'gateways', 'identities', 'runtime', 'secretary/secretaries.json'];
const sensitiveOutboundNames = new Set([
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'id_ecdsa_sk', 'id_ed25519_sk',
  '.npmrc', '.pypirc', '.netrc', '.git-credentials',
]);

function isSensitiveOutboundFilename(name: string) {
  const lower = name.trim().toLowerCase();
  if (/^\.env(?:\..+)?$/.test(lower)) return !/^\.env\.(?:example|sample|template|defaults|dist)$/.test(lower);
  return sensitiveOutboundNames.has(lower) || /\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore)$/.test(lower);
}

function platformPrivateRoot(home: string) {
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'Hikoo', 'private');
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || home, 'Hikoo', 'private');
  return join(process.env.XDG_STATE_HOME || join(home, '.local', 'state'), 'hikoo', 'private');
}
const blockedSystem = ['/etc', '/private/etc', '/var/db', '/System', '/Library/Keychains'];
const mediaMimeByExtension: Record<string, string> = {
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.zip': 'application/zip', '.txt': 'text/plain',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac',
  '.amr': 'audio/amr', '.silk': 'audio/silk', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
};

export async function validateOutboundLocalFile(scope: OutboundScope, input: string, options: OutboundOptions = {}) {
  if (!isAbsolute(input) || unsafePath.test(input)) throw invalidArgument('仅支持有效的本机绝对文件路径。');
  if (isSensitiveOutboundFilename(basename(input)) ||
      (options.filename !== undefined && isSensitiveOutboundFilename(options.filename))) throw forbiddenPath();
  const path = await realpath(input).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw notFound('文件不存在或已被移动。');
    throw error;
  });
  // Project bindings take precedence over the working directory of an attached session.
  if (isSensitiveOutboundFilename(basename(path)) || scope.excludedProjects?.some(root => isPathWithin(root, path)))
    throw forbiddenPath();
  const home = homedir();
  const privateHome = hikooEnv.privateHome;
  const blocked = [...blockedHome.map(root => join(home, root)), ...blockedHikoo.map(root => join(scope.root, root)),
    ...blockedSystem, platformPrivateRoot(home), ...(privateHome ? [privateHome] : [])];
  for (const root of blocked) {
    if (isPathWithin(root, input) || isPathWithin(root, path) || isPathWithin(await realpath(root).catch(() => root), path)) throw forbiddenPath();
  }
  const root = await realpath(scope.root), parent = resolve(root, relative(scope.root, scope.parent));
  const defaultRoots = isPathWithin(root, parent) && await realpath(scope.parent).catch(() => undefined) === parent
    ? ['workspace', 'attachments', 'tmp'].map(dir => join(parent, dir)) : [];
  const [publicTmp, cwd, ...allowed] = await Promise.all([tmpdir(), scope.cwd, ...scope.projects]
    .map(dir => dir === undefined ? undefined : realpath(dir).catch(() => undefined)));
  if (cwd && !(publicTmp && isPathWithin(cwd, publicTmp) && isPathWithin(publicTmp, path))) allowed.push(cwd);
  for (const dir of defaultRoots) {
    if (await realpath(dir).catch(() => undefined) === dir) allowed.push(dir);
  }
  for (const dir of scope.tempDirs ?? []) {
    const candidate = resolve(dir);
    const entry = await lstat(candidate).catch(() => undefined);
    if (!entry?.isDirectory()) continue;
    const actual = await realpath(candidate).catch(() => undefined);
    if (actual && publicTmp && !isPathWithin(actual, publicTmp)) allowed.push(actual);
  }
  if (!allowed.some(dir => dir && isPathWithin(dir, path))) throw forbiddenPath();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw invalidArgument('仅支持发送常规文件。');
    if (!info.size || info.size > maxMediaBytes) throw invalidArgument('文件大小须在 1 字节至 10 MiB 之间。');
    if (await realpath(path) !== path) throw forbiddenPath();
    const data = Buffer.allocUnsafe(info.size + 1);
    let length = 0;
    while (length < data.length) {
      const { bytesRead } = await file.read(data, length, data.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== info.size) throw invalidArgument('读取时文件发生变化，请重试。');
    const content = data.subarray(0, length);
    const raster = imageMime(content);
    if (options.kind === 'image' && !raster) throw invalidArgument('仅支持有效的 PNG、JPEG、WebP 或 GIF 图片。');
    const filename = mediaFilename(options.filename) ?? mediaFilename(basename(path));
    const type = raster ?? mediaMimeByExtension[extname(path).toLowerCase()] ?? 'application/octet-stream';
    const kind = options.kind ?? (raster ? 'image' : type.startsWith('audio/') ? 'audio' : 'file');
    const mimeType = kind === 'audio' && !type.startsWith('audio/') ? 'application/octet-stream' : type;
    return { path, content, kind, mimeType, filename };
  } finally { await file.close(); }
}

export async function storeSecretaryOutboundMedia(scope: AttachmentScope, { content, kind, mimeType, filename }: Awaited<ReturnType<typeof validateOutboundLocalFile>>) {
  const { image, media } = await storeSecretaryMedia(scope, { kind, mimeType, filename }, content);
  const channelAttachment: ChannelAttachment = { kind, mimeType, filename, bytes: content.length, dataBase64: content.toString('base64') };
  const entry: MediaEntry = { ...(image && { attachments: [image] }), ...(media && { mediaAttachments: [media] }) };
  return { entry, channelAttachment, attachment: image ?? media! };
}

export function extractMarkdownLocalImages(text: string): string[] {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*([`]{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
    } else if (marker) fence = marker;
    else lines.push(line);
  }
  // Replace code with whitespace so the surrounding text cannot become an image token.
  const body = lines.join('\n').replace(/([`]+)(?![`])[\s\S]*?(?<![`])\1(?![`])/g, ' ');
  const images: string[] = [];
  for (const match of body.matchAll(/(?<![\\])!\[(?:\\.|[^\]\\\n])*\]\(\s*(?:<([^>\n]+)>|((?:\\[ ()]|[^ \t\r\n()\\]|\([^()\r\n]*\))+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/g)) {
    const raw = (match[1] ?? match[2]!).replace(/\\([ ()])/g, '$1');
    try {
      const path = raw.startsWith('file:///') ? fileURLToPath(raw) : raw;
      if (isAbsolute(path) && !unsafePath.test(path)) images.push(path);
    } catch { /* Invalid file URL. */ }
  }
  return images;
}
