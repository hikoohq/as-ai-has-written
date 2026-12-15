import { strict as assert } from 'node:assert';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { EVALUATION_CAPABILITY, EVALUATION_COMING_SOON_CODE, notFound, unavailable, type RpcCallContext } from '@hikoo-core/ai-law-contracts';
import type { Document } from '@hikoo-core/ai-scroll-spec';
import { fixtureHost, secretaryFixture } from '../testing/groups.js';
import { EvalScenarioDistiller } from './eval-scenario-distill.js';
import { createAsAiHasWrittenPlugin } from './plugin.js';

test('evaluation.groups.inspect and evaluation.localSubjects.list expose portable blueprint only to Path of AI', async t => {
  const f = await secretaryFixture(t, {
    'local-sec': { name: '本地助理', enabled: false, soul: '严谨核对', memory: '记住周报截止时间' },
    'dyn-sec': { name: '秘书{identity}', enabled: false, soul: '严谨核对' },
  }, undefined, createAsAiHasWrittenPlugin({ evaluationMode: 'enabled' }));
  const pathCaller: RpcCallContext = { callerKind: 'plugin', callerId: 'hikoo.market', callerPrivileges: ['market', 'evaluation'] };
  const otherCaller: RpcCallContext = { callerKind: 'plugin', callerId: 'hikoo.other' };

  await assert.rejects(f.rpc('evaluation.groups.inspect', { workspaceId: 'main' }, otherCaller), { code: 'FORBIDDEN' });
  await assert.rejects(f.rpc('evaluation.localSubjects.list', {}, otherCaller), { code: 'FORBIDDEN' });
  await assert.rejects(f.rpc('evaluation.groups.inspect', {}, pathCaller), { code: 'INVALID_ARGUMENT' });

  const listed = await f.rpc<{
    secretaries: Array<{ id: string; name: string }>;
    groups: Array<{ id: string; name: string; memberCount: number }>;
  }>('evaluation.localSubjects.list', {}, pathCaller);

  assert.ok(listed.secretaries.some(s => s.id === 'local-sec' && s.name === '本地助理'));
  assert.ok(listed.secretaries.some(s => s.id === 'dyn-sec' && s.name === '秘书Worker'));
  assert.ok(listed.groups.some(g => g.id === 'main' && g.memberCount >= 1));

  const blueprint = await f.rpc<{
    workspaceId: string;
    revision: string;
    document: Document;
  } | null>('evaluation.groups.inspect', { workspaceId: 'main' }, pathCaller);

  assert.ok(blueprint);
  assert.equal(blueprint.workspaceId, 'main');
  assert.match(blueprint.revision, /^[a-f0-9]{64}$/);
  assert.ok(Array.isArray(blueprint.document.members));
  assert.equal(await f.rpc('evaluation.groups.inspect', { workspaceId: 'nonexistent-ws' }, pathCaller), null);
});

test('disabled evaluation checks access before blocking RPCs without model or scenario calls', async t => {
  const f = await secretaryFixture(t);
  const evaluationCaller: RpcCallContext = { callerKind: 'plugin', callerId: 'hikoo.evaluation', callerPrivileges: ['evaluation'] };
  const otherCaller: RpcCallContext = { callerKind: 'plugin', callerId: 'hikoo.other' };
  const requests: Array<[method: string, input: Document, caller?: RpcCallContext]> = [
    ['evaluation.groups.inspect', { workspaceId: 'main' }, evaluationCaller],
    ['evaluation.localSubjects.list', {}, evaluationCaller],
    ['evalScenario.distill', { items: [{ excerpt: 'Draft a release summary' }], harnessId: 'test-cli', useAi: true }],
    ['evalScenario.redact', { text: 'Draft' }],
    ['evalScenario.save', { name: 'Draft', subjectTypes: ['team'], prompt: 'Write a release summary', rubric: 'Include risks' }],
  ];
  const blocked = { code: 'FAILED_PRECONDITION', details: { code: EVALUATION_COMING_SOON_CODE } };
  const malformed = { unexpected: true };
  for (const [method, input, caller] of requests) {
    await assert.rejects(f.rpc(method, malformed, otherCaller), { code: 'FORBIDDEN' }, method);
    for (const params of [input, malformed]) {
      await assert.rejects(f.rpc(method, params, caller), blocked, method);
    }
  }
  assert.deepEqual(f.calls.filter(({ method }) =>
    method === 'sessions.open' || method === 'harness.send' || method.startsWith('evaluation.scenarios.')), []);
});

const finding = { kind: 'local_path', label: '本机用户绝对路径', count: 1, samples: ['/Users/alice'], source: 'fixture' };

test('EvalScenarioDistiller scans drafts and edited save payloads through evaluation', async () => {
  let savedPayload: unknown = null;
  const scanInputs: string[][] = [];
  const distiller = new EvalScenarioDistiller(tmpdir(), fixtureHost((method, params, capability) => {
    assert.equal(capability, EVALUATION_CAPABILITY);
    if (method === 'evaluation.scenarios.scanPrivacy') {
      const texts = params.texts as string[];
      scanInputs.push(texts);
      return {
        findings: texts.join('\n').includes('/Users/alice') ? [finding] : [],
      };
    }
    if (method === 'evaluation.scenarios.redactPrivacy') {
      return { texts: (params.texts as string[]).map(text => text.replace('/Users/alice', '/workspace/project')), findings: [] };
    }
    if (method === 'evaluation.scenarios.save') {
      assert.ok(scanInputs.at(-1)?.includes('用户保存前补充的材料'));
      savedPayload = params;
      return { slug: 'weekly-audit-abc123', id: 'scenarios/weekly-audit-abc123', name: '周报复盘', version: '1.0.0' };
    }
    assert.fail(`Unexpected method ${method}`);
  }));

  const multi = await distiller.distill({
    sourceKind: 'group-chat',
    sourceTitle: '研发组',
    mode: 'multi_turn',
    useAi: false,
    items: [
      {
        author: '负责人',
        seq: 12,
        excerpt: '请检查 /Users/alice/app 发布清单并给出上线方案。',
        note: '必须包含数据库索引回滚步骤',
      },
      {
        author: '产品经理',
        seq: 15,
        excerpt: '灰度比例从 50% 下调到 10%，请同步更新方案。',
      },
    ],
  });

  assert.equal(multi.usedAi, false);
  assert.deepEqual(multi.draft.subjectTypes, ['team']);
  assert.equal(multi.draft.followUpTurns.length, 1);
  assert.ok(multi.draft.rubric.includes('必须包含数据库索引回滚步骤'));
  assert.deepEqual(multi.privacyFindings, [finding]);
  const redacted = await distiller.redact({ texts: [multi.draft.name, multi.draft.prompt] });
  const [editedName, editedPrompt] = redacted.texts ?? [];
  assert.ok(editedName);
  assert.ok(editedPrompt?.includes('/workspace/project'));

  const input = {
    name: multi.draft.name,
    subjectTypes: multi.draft.subjectTypes,
    prompt: multi.draft.prompt,
    followUpTurns: multi.draft.followUpTurns,
    deliverables: [multi.draft.deliverable],
    materials: [{ filename: 'note.md', text: '用户保存前补充的材料' }],
    rubric: multi.draft.rubric,
    sourceKind: 'group-chat' as const,
  };
  for (const scenario of [input, { ...input, name: editedName, prompt: editedPrompt }]) {
    assert.equal((await distiller.save(scenario)).slug, 'weekly-audit-abc123');
  }
  assert.ok(savedPayload);
});

test('privacy scan failure blocks scenario save and stays outside the AI fallback', async () => {
  const calls: string[] = [];
  let scanFailure: Error | undefined;
  let scanResponse: unknown;
  const distiller = new EvalScenarioDistiller(tmpdir(), fixtureHost(method => {
    calls.push(method);
    if (method === 'evaluation.scenarios.scanPrivacy') {
      if (scanFailure) throw scanFailure;
      return scanResponse;
    }
    if (method === 'sessions.open') return { id: 'fixture' };
    if (method === 'harness.send') return { accepted: true, complete: true, text: JSON.stringify({ name: 'Draft', prompt: 'Task', rubric: 'Rubric' }) };
    if (method === 'harness.closeSession') return {};
    assert.fail(`Unexpected method ${method}`);
  }));
  const blocked = { code: 'FAILED_PRECONDITION', message: /隐私扫描.*已阻止/u };
  const save = () => distiller.save({ name: 'Draft', subjectTypes: ['team'], prompt: 'Task', rubric: 'Rubric' });
  const items = [{ excerpt: 'Task' }];
  for (const failure of [notFound('Scanner not registered'), unavailable('Scanner down')]) {
    scanFailure = failure;
    await assert.rejects(save(), blocked);
  }
  scanFailure = undefined;
  for (const response of [
    undefined, {}, { findings: 'x' }, { findings: [null] }, { findings: [{ error: 'failed' }] },
    ...[{ kind: null }, { label: 1 }, { count: -1 }, { count: 0.5 }, { samples: [1] }]
      .map(fields => ({ findings: [finding, { ...finding, ...fields }] })),
  ]) {
    scanResponse = response;
    await assert.rejects(save(), blocked);
    await assert.rejects(distiller.distill({ items, useAi: false }), blocked);
  }
  assert.equal(calls.filter(method => method === 'evaluation.scenarios.save').length, 0);
  calls.length = 0;
  scanResponse = { findings: [null] };
  await assert.rejects(distiller.distill({ items, harnessId: 'fixture' }), blocked);
  assert.deepEqual(calls, ['sessions.open', 'harness.send', 'harness.closeSession', 'evaluation.scenarios.scanPrivacy']);
});
