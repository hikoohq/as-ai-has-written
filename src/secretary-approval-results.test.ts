import { strict as assert } from 'node:assert';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { Document } from '@hikoo-core/ai-scroll-spec';
import { asAiHasWrittenPlugin } from './plugin.js';
import type { SecretaryApproval } from './secretary-store.js';
import { fixtureHost, groupCaller, secretaryFixture, until } from '../testing/groups.js';

type ApprovalFixture = Awaited<ReturnType<typeof secretaryFixture>>;

async function followUp(f: ApprovalFixture, secretaryId: string, approval: SecretaryApproval) {
  const sends = () => f.called('harness.send').filter(({ text }) => typeof text === 'string' &&
    text.startsWith('【Hikoo 用户审批回执】\n') && text.includes(`"approvalId":"${approval.id}"`));
  await until(() => sends().length > 0);
  const [send] = sends();
  assert.equal(sends().length, 1);
  const state = await f.state(secretaryId);
  const receipt = state.chat.find(row => row.id === send.messageId);
  assert.equal(receipt?.kind, 'action-result');
  assert.equal(receipt.actionResult?.status, approval.status);
  const stored = state.recentApprovals.find(row => row.id === approval.id);
  assert.equal(stored?.status, approval.status);
  const prompt = JSON.parse(String(send.text).split('\n')[1]);
  assert.deepEqual([prompt.approvalId, prompt.kind, prompt.status], [approval.id, approval.kind, approval.status]);
  assert.equal(state.approvals.some(row => row.id === approval.id), false);
  return { receipt, stored, prompt };
}

test('feedback approval receipts survive a cold wake and report success, rejection and failure', async t => {
  const issueUrl = 'https://github.com/hikoohq/hikoo/issues/42';
  let response: Document = { ok: true, id: 'feedback-42', publicIssueNumber: 42, publicIssueUrl: issueUrl };
  const submit = t.mock.fn(() => response), feedback = fixtureHost(submit);
  const f = await secretaryFixture(t, { writer: {} }, undefined, {
    ...asAiHasWrittenPlugin,
    activate(context) {
      const { host } = context;
      return asAiHasWrittenPlugin.activate({ ...context, host: {
        ...host,
        callCapability: (capability, ...args) =>
          (capability === 'hikoo.core' && args[0] === 'secretary.delegate' && args[1]?.method === 'feedback.submit' ? feedback : host)
            .callCapability(capability, ...args),
      } });
    },
  });
  const { session: { recordId } } = await f.start('writer');
  const propose = (description: string) => f.tool<{ approval: SecretaryApproval }>(recordId!, 'invoke_hikoo_action', {
    action: 'feedback.submit', params: { category: 'bug', description, publishPublicIssue: true },
  });
  const [{ approval: accepted }, { approval: declined }, { approval: unavailable }] = await Promise.all([
    propose('成功示例'), propose('拒绝示例'), propose('执行失败示例'),
  ]);
  await f.secretary('writer', 'session.stop');
  assert.equal(f.live.size, 0);

  const decide = (id: string, approve: boolean) => f.secretary<{ approval: SecretaryApproval }>(
    'writer', approve ? 'approvals.approve' : 'approvals.reject', { id });
  const { approval: approved } = await decide(accepted.id, true);
  const success = await followUp(f, 'writer', approved);
  assert.equal(approved.status, 'approved');
  assert.equal(success.stored?.result?.summary, `Issue #42 ${issueUrl}`);
  assert.ok(success.receipt.text.includes(issueUrl));
  assert.ok(success.prompt.result.includes(issueUrl));
  assert.equal(f.live.size, 1);
  await assert.rejects(decide(accepted.id, true), { code: 'FAILED_PRECONDITION' });

  const { approval: rejected } = await decide(declined.id, false);
  const rejection = await followUp(f, 'writer', rejected);
  assert.equal(rejected.status, 'rejected');
  assert.match(rejection.receipt.text, /已拒绝/);
  assert.equal(submit.mock.callCount(), 1);

  response = { ok: false, code: 'NETWORK_ERROR', message: '反馈服务暂时不可用。' };
  const { approval: failed } = await decide(unavailable.id, true);
  const failure = await followUp(f, 'writer', failed);
  assert.equal(failed.status, 'failed');
  assert.equal(failure.stored?.result?.error, 'NETWORK_ERROR：反馈服务暂时不可用。');
  assert.match(failure.prompt.result, /反馈服务暂时不可用/);
  assert.equal(submit.mock.callCount(), 2);
});

test('user decisions wake the proposing secretary for every project approval kind', async t => {
  const secretaryId = 'planner', workspaceId = 'main';
  const f = await secretaryFixture(t, { [secretaryId]: { approvalMode: 'manual', permissions: { workspaceAndRepos: true } } });
  await f.bind(secretaryId, workspaceId);
  await f.workspace('setup', { grouped: false });
  const { session: { recordId } } = await f.start(secretaryId);
  const propose = (tool: string, params: Document, caller = recordId!) => f.tool<{ approval: SecretaryApproval }>(
    caller, tool, params, tool === 'propose_team_plan' ? groupCaller(workspaceId) : undefined);
  const member = { id: 'helper', name: 'Helper', identity: 'worker', role: '' };
  const proposals = [
    ['group-message', () => propose('propose_group_message', { workspaceId, text: 'Review is complete' })],
    ['progress-update', () => propose('propose_progress_update', { workspaceId, clear: true })],
    ['create-group', () => propose('propose_create_group', { workspaceId: 'setup', startMode: 'none', group: {
      name: 'New team', leadMemberId: member.id, members: [member],
    } })],
    ['team-plan', () => propose('propose_team_plan', { members: [{ ...member, start: false }] }, 'lead')],
  ] as const;

  for (const [kind, draft] of proposals) {
    for (const decision of ['reject', 'approve'] as const) {
      const { approval: pending } = await draft();
      assert.equal(pending.kind, kind);
      const { approval } = await f.secretary<{ approval: SecretaryApproval }>(secretaryId, `approvals.${decision}`, { id: pending.id });
      assert.equal(approval.status, decision === 'approve' ? 'approved' : 'rejected');
      const { stored, prompt } = await followUp(f, secretaryId, approval);
      assert.ok(stored?.result?.summary);
      assert.ok(prompt.result);
    }
  }
});

test('disabled and unconfigured secretaries keep approval receipts without a follow-up turn', async t => {
  const f = await secretaryFixture(t, { writer: {} });
  await f.bind('writer', 'main');
  const { session: { recordId } } = await f.start('writer');
  const [{ approval: disabled }, { approval: unconfigured }] = await Promise.all(['Disabled', 'Unconfigured'].map(text => f.tool<{ approval: SecretaryApproval }>(
    recordId!, 'propose_group_message', { workspaceId: 'main', text })));
  await f.secretary('writer', 'configure', { enabled: false });
  await f.secretary('writer', 'approvals.reject', { id: disabled.id });
  await f.secretary('writer', 'configure', { enabled: true });
  await rm(join(dirname(f.dir), 'identities', 'worker.json'));
  await f.secretary('writer', 'approvals.reject', { id: unconfigured.id });
  assert.equal((await f.state('writer')).chat.filter(row => row.actionResult?.status === 'rejected').length, 2);
  await assert.rejects(readFile(join(f.dir, 'items', 'writer', 'pending-turns.json')), { code: 'ENOENT' });
  assert.equal(f.called('harness.send').length, 0);
});

test('app restart approval records a receipt without starting an approval follow-up', async t => {
  const f = await secretaryFixture(t, { writer: { approvalMode: 'manual' } });
  const { session: { recordId } } = await f.start('writer');
  const { approval } = await f.tool<{ approval: SecretaryApproval }>(recordId!, 'invoke_hikoo_action', { action: 'app.restart' });
  await f.secretary('writer', 'approvals.approve', { id: approval.id });
  assert.equal(f.called('app.restart').length, 1);
  assert.ok((await f.state('writer')).chat.some(row => row.actionResult?.status === 'approved' && row.text.includes('重启 Hikoo')));
  await assert.rejects(readFile(join(f.dir, 'items', 'writer', 'pending-turns.json')), { code: 'ENOENT' });
  assert.equal(f.called('harness.send').length, 0);
});
