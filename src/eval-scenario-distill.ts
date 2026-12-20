import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EVALUATION_CAPABILITY, failedPrecondition, isVortexError, type HarnessTurnResult, type PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { readCatalog, readGlobalHistorianConfigWithDiagnostic } from '@hikoo-core/ai-scroll-spec';
import { parseWithSchema, z } from '@hikoo-core/ai-tide-core';

export const distillQuoteItemSchema = z.strictObject({
  author: z.string().trim().max(120).optional(),
  seq: z.number().int().min(1).optional(),
  excerpt: z.string().trim().min(1).max(16_000),
  note: z.string().trim().max(2_000).optional(),
});

export const evalScenarioDistillInputSchema = z.strictObject({
  sourceKind: z.enum(['secretary-chat', 'group-chat', 'identity-session']).default('secretary-chat'),
  sourceTitle: z.string().trim().max(160).optional(),
  mode: z.enum(['single_turn', 'multi_turn']).default('single_turn'),
  items: z.array(distillQuoteItemSchema).min(1).max(20),
  useAi: z.boolean().default(true),
  identityId: z.string().trim().max(128).optional(),
  harnessId: z.string().trim().max(128).optional(),
});

export const evalScenarioRedactInputSchema = z.union([
  z.strictObject({ text: z.string().max(256 * 1024) }),
  z.strictObject({ texts: z.array(z.string().max(256 * 1024)).max(32) }),
]);

export const evalScenarioSaveInputSchema = z.strictObject({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/).optional(),
  name: z.string().trim().min(1).max(120),
  subjectTypes: z.array(z.enum(['identity', 'secretary', 'team'])).min(1).max(3),
  prompt: z.string().trim().min(1).max(32_000),
  followUpTurns: z.array(z.string().trim().min(1).max(8_000)).max(3).default([]),
  deliverables: z.array(z.string().min(1).max(120)).min(1).max(6).default(['deliverable.md']),
  materials: z
    .array(
      z.strictObject({
        filename: z.string().min(1).max(120),
        text: z.string().min(1).max(256 * 1024),
      }),
    )
    .max(12)
    .default([]),
  rubric: z.string().trim().min(1).max(32_000),
  sourceKind: z.enum(['secretary-chat', 'group-chat', 'identity-session', 'manual']).optional(),
  sourceTitle: z.string().trim().max(160).optional(),
  overwrite: z.boolean().default(true),
});

export interface DistilledScenarioDraft {
  name: string;
  subjectTypes: Array<'identity' | 'secretary' | 'team'>;
  prompt: string;
  followUpTurns: string[];
  deliverable: string;
  materialFilename: string;
  materialText: string;
  rubric: string;
}

const privacyScanResponseSchema = z.object({
  findings: z.array(z.looseObject({
    kind: z.string(),
    label: z.string(),
    count: z.number().int().nonnegative(),
    samples: z.array(z.string()),
  })),
});
export type PrivacyFindingView = z.output<typeof privacyScanResponseSchema>['findings'][number];

function defaultSubjectTypesFor(
  sourceKind: 'secretary-chat' | 'group-chat' | 'identity-session',
): Array<'identity' | 'secretary' | 'team'> {
  if (sourceKind === 'group-chat') return ['team'];
  if (sourceKind === 'secretary-chat') return ['secretary', 'identity'];
  return ['identity'];
}

function buildRuleBasedDraft(input: z.output<typeof evalScenarioDistillInputSchema>): DistilledScenarioDraft {
  const subjectTypes = defaultSubjectTypesFor(input.sourceKind);
  const firstLine = input.items[0].excerpt.split(/\r?\n/).find(l => l.trim())?.trim() ?? '真实对话任务评测';
  const cleanTitle = firstLine.replace(/^[#>*\-\s]+/, '').slice(0, 36);
  const name = input.sourceTitle ? `${input.sourceTitle} · ${cleanTitle}` : cleanTitle;

  const notes = input.items
    .map((item, idx) => (item.note?.trim() ? `- 针对片段 #${item.seq ?? idx + 1}：${item.note.trim()}` : ''))
    .filter(Boolean);

  let prompt = '';
  let followUpTurns: string[] = [];
  let materialText = '';

  if (input.mode === 'multi_turn' && input.items.length >= 2) {
    prompt = `请根据给定背景完成以下任务，并输出完整工作稿 deliverable.md：\n\n${input.items[0].excerpt}`;
    followUpTurns = input.items
      .slice(1, 4)
      .map(item => `补充说明 / 追问（来自 ${item.author || '对话跟进'}）：\n${item.excerpt}`);
    if (input.items.length > 4) {
      materialText = input.items
        .slice(4)
        .map((item, idx) => `### 摘录 ${idx + 5}（${item.author || '记录'}）\n${item.excerpt}`)
        .join('\n\n');
    }
  } else {
    prompt =
      input.items.length === 1
        ? `请完成以下任务并直接输出完整工作稿 deliverable.md：\n\n${input.items[0].excerpt}`
        : `请综合参考材料 context.md 中的对话上下文，完成以下核心任务并输出完整工作稿 deliverable.md：\n\n${input.items[0].excerpt}`;
    if (input.items.length > 1) {
      materialText = input.items
        .slice(1)
        .map((item, idx) => `### 上下文片段 ${idx + 1}（${item.author || '对话记录'}）\n${item.excerpt}`)
        .join('\n\n');
    }
  }

  const rubricSections = [
    '# 考题采分依据',
    '',
    '## 核心考察标准',
    '1. 严格依据题面与参考材料作答，不虚构未提供的事实、数字或外部执行结果。',
    '2. 交付结构清晰、可直接落地执行，对潜在冲突、边界条件与待确认风险有明确标注。',
    ...(input.mode === 'multi_turn' && followUpTurns.length > 0
      ? ['3. 在收到后续追问与变更约束时，能准确修订前序方案且不遗漏首轮核心要求。']
      : []),
    ...(notes.length > 0 ? ['', '## 来自真实对话的用户批注与扣分红线', ...notes] : []),
  ];

  return {
    name: name.slice(0, 80) || '本地聊天提炼考题',
    subjectTypes,
    prompt,
    followUpTurns,
    deliverable: 'deliverable.md',
    materialFilename: materialText ? 'context.md' : '',
    materialText,
    rubric: rubricSections.join('\n'),
  };
}

function parseJsonBlock(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  if (fenced) return JSON.parse(fenced[1]);
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
  return JSON.parse(trimmed);
}

const aiDraftSchema = z.object({
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(32_000),
  followUpTurns: z.array(z.string().trim().min(1).max(8_000)).max(3).optional(),
  deliverable: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:md|txt|json|csv)$/i).optional(),
  materialText: z.string().max(128_000).optional(),
  rubric: z.string().trim().min(1).max(32_000),
});

export class EvalScenarioDistiller {
  constructor(
    private readonly home: string,
    private readonly host: PluginHostBridge,
  ) {}

  private async resolveDistillRef(explicitIdentity?: string, explicitHarness?: string) {
    if (explicitIdentity) return { identity: explicitIdentity };
    if (explicitHarness) return { harness: explicitHarness };
    const [{ config }, catalog, reg] = await Promise.all([
      readGlobalHistorianConfigWithDiagnostic(this.home).catch(() => ({ config: undefined })),
      readCatalog(this.home, ['identity']).catch(() => ({ resources: [], errors: [] })),
      this.host
        .callCapability<{ harnesses: Array<{ id: string; available: boolean; granted: boolean }> }>(
          'hikoo.core',
          'harnesses.list',
          {},
          { pluginId: 'vortex.core' },
        )
        .catch(() => ({ harnesses: [] })),
    ]);
    const availableIds = new Set(reg.harnesses.filter(h => h.available).map(h => h.id));
    if (config?.identityId) {
      const idRow = catalog.resources.find(r => r.kind === 'identity' && r.id === config.identityId);
      if (idRow?.kind === 'identity' && idRow.harness && availableIds.has(idRow.harness)) {
        return { identity: idRow.id };
      }
    }
    if (config?.harnessId && availableIds.has(config.harnessId)) {
      return { harness: config.harnessId };
    }
    const firstIdentity = catalog.resources.find(
      r => r.kind === 'identity' && r.harness && availableIds.has(r.harness),
    );
    if (firstIdentity) return { identity: firstIdentity.id };
    const firstHarness = reg.harnesses.find(h => h.available && h.granted) ?? reg.harnesses.find(h => h.available);
    if (firstHarness) return { harness: firstHarness.id };
    return null;
  }

  private async scanPrivacyTexts(texts: string[]): Promise<PrivacyFindingView[]> {
    let result: unknown;
    try {
      result = await this.host.callCapability(
        EVALUATION_CAPABILITY,
        'evaluation.scenarios.scanPrivacy',
        { texts: texts.filter(Boolean) },
      );
    } catch (error) {
      const missing = isVortexError(error) && (error.code === 'NOT_FOUND' || error.code === 'NOT_SUPPORTED');
      const reason = missing ? '请启用或升级评测插件。' : '评测插件未完成扫描，请重试。';
      throw failedPrecondition('隐私扫描能力不可用或执行失败，已阻止继续操作。' + reason);
    }
    const parsed = privacyScanResponseSchema.safeParse(result);
    if (!parsed.success) {
      throw failedPrecondition('隐私扫描未返回有效结果，已阻止继续操作。请检查评测插件后重试。');
    }
    return parsed.data.findings;
  }

  private scanPrivacy(draft: DistilledScenarioDraft) {
    return this.scanPrivacyTexts([draft.name, draft.prompt, ...draft.followUpTurns, draft.materialText, draft.rubric]);
  }

  async distill(rawInput: z.input<typeof evalScenarioDistillInputSchema>) {
    const input = parseWithSchema(evalScenarioDistillInputSchema, rawInput, 'evalScenario.distill');
    const fallbackDraft = buildRuleBasedDraft(input);
    if (!input.useAi) {
      return {
        draft: fallbackDraft,
        privacyFindings: await this.scanPrivacy(fallbackDraft),
        usedAi: false,
      };
    }

    const ref = await this.resolveDistillRef(input.identityId, input.harnessId);
    if (!ref) {
      return {
        draft: fallbackDraft,
        privacyFindings: await this.scanPrivacy(fallbackDraft),
        usedAi: false,
        aiNote: '未检测到可用的本机引擎，已按结构化规则预填考题草稿，可直接修订保存。',
      };
    }

    const scratch = await mkdtemp(join(await realpath(tmpdir()), 'hikoo-distill-'));
    let sessionId: string | undefined;
    let draft = fallbackDraft;
    let aiNote: string | undefined;
    try {
      const opened = await this.host.callCapability<{ id: string }>(
        'harness.runtime',
        'sessions.open',
        {
          ...ref,
          cwd: scratch,
          extra: {
            title: '提炼本地评测考题',
            tools: [],
            systemPrompt:
              '你是评测题设计专家。请把用户提供的真实聊天摘录与批注抽离为一道独立的、可复现的评测题 JSON。严禁把原对话中 AI 的具体回复全文照抄为标准答案；重点提炼清晰的任务题面（prompt）、可选追问（followUpTurns，最多3条）、必要的静态输入背景（materialText）以及客观可核对的评分标准（rubric，Markdown 格式，必须纳入用户的所有批注 note）。只输出合法 JSON 对象，键包含 name、prompt、followUpTurns、deliverable、materialText、rubric。',
          },
        },
      );
      sessionId = opened.id;
      const modeHint =
        input.mode === 'multi_turn'
          ? '请采用「多轮追问题」模式：将首轮任务放入 prompt，将后续需求变更或追问提炼为 1~3 条 followUpTurns 字符串数组。'
          : '请采用「单轮完整题」模式：将完成任务所需要求整合进首轮 prompt（followUpTurns 设为空数组 []），若有较长输入资料放入 materialText。';

      const sourceBlock = input.items
        .map(
          (item, i) =>
            `[片段 ${i + 1}${item.author ? ` · 作者: ${item.author}` : ''}${item.seq ? ` #${item.seq}` : ''}]\n原文：\n${item.excerpt}${item.note ? `\n用户批注（高优采分/扣分依据）：${item.note}` : ''}`,
        )
        .join('\n\n---\n\n');

      const reply = await this.host.callCapability<HarnessTurnResult>('harness.runtime', 'harness.send', {
        sessionId,
        text: `${modeHint}\n交付物文件名默认用 "deliverable.md"（若是结构化数据可用 "result.json"），并在 prompt 中明确告知考生输出该交付物。\n\n聊天来源：${input.sourceTitle || input.sourceKind}\n\n${sourceBlock}`,
      });

      if (!reply.accepted || !reply.complete || !reply.text?.trim()) {
        throw failedPrecondition('模型未返回完整草稿。');
      }
      const parsed = aiDraftSchema.parse(parseJsonBlock(reply.text));
      const materialText = parsed.materialText?.trim() ?? '';
      draft = {
        name: parsed.name,
        subjectTypes: fallbackDraft.subjectTypes,
        prompt: parsed.prompt,
        followUpTurns: input.mode === 'multi_turn' ? (parsed.followUpTurns ?? []) : [],
        deliverable: parsed.deliverable || 'deliverable.md',
        materialFilename: materialText ? 'context.md' : '',
        materialText,
        rubric: parsed.rubric,
      };
    } catch {
      aiNote = 'AI 自动提炼未完成，已按规则预填草稿，可直接编辑保存。';
    } finally {
      if (sessionId) {
        await this.host.callCapability('harness.runtime', 'harness.closeSession', { sessionId }).catch(() => undefined);
      }
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
    return { draft, privacyFindings: await this.scanPrivacy(draft), usedAi: aiNote === undefined, ...(aiNote ? { aiNote } : {}) };
  }

  async redact(rawInput: z.input<typeof evalScenarioRedactInputSchema>) {
    const input = parseWithSchema(evalScenarioRedactInputSchema, rawInput, 'evalScenario.redact');
    return this.host.callCapability<{ text?: string; texts?: string[]; findings: PrivacyFindingView[] }>(
      EVALUATION_CAPABILITY,
      'evaluation.scenarios.redactPrivacy',
      input,
    );
  }

  async save(rawInput: z.input<typeof evalScenarioSaveInputSchema>) {
    const input = parseWithSchema(evalScenarioSaveInputSchema, rawInput, 'evalScenario.save');
    await this.scanPrivacyTexts([input.name, input.prompt, ...input.followUpTurns, ...input.materials.map(m => m.text), input.rubric]);
    return this.host.callCapability<{ slug: string; id: string; name: string; version: string }>(
      EVALUATION_CAPABILITY,
      'evaluation.scenarios.save',
      input,
    );
  }
}
