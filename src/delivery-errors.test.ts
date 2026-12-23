import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { timeoutError, unavailable } from '@hikoo-core/ai-law-contracts';
import { deliveryIssue, deliveryUnverifiedMessage, safeFailureReason } from './delivery-errors.js';

test('T-164-1 engine timeouts preserve delivery certainty', () => {
  for (const error of [
    timeoutError('Initialization timed out', { code: 'ACP_INITIALIZE_TIMEOUT' }),
    timeoutError('Session open timed out', { code: 'ACP_SESSION_OPEN_TIMEOUT' }),
    unavailable('Deadline exceeded', { code: 'DEADLINE_EXCEEDED' }),
  ]) {
    const unverified = deliveryIssue(error, true);
    assert.equal(unverified.outcome, 'unverified');
    assert.equal(unverified.reason, deliveryUnverifiedMessage);
    const reason = 'AI 引擎启动或响应超时，请稍后重试';
    assert.equal(safeFailureReason(error), reason);
    const unsent = deliveryIssue(error, false);
    assert.equal(unsent.outcome, 'not-sent');
    assert.equal(unsent.reason, reason);
  }
});

test('delivery keeps the path from a denied workspace write', () => {
  const path = join(tmpdir(), 'workspace fixture', 'draft.txt');
  for (const error of [
    Object.assign(new Error('operation not permitted'), { code: 'EPERM', syscall: 'write', path }),
    { details: { sysCode: 'EPERM', syscall: 'mkdir', path } },
    { details: { code: 'SANDBOX_WRITE_DENIED', path: 'draft.txt' } },
  ]) {
    const deniedPath = 'path' in error ? error.path : error.details.path;
    assert.deepEqual(deliveryIssue(error, true).details, { code: 'SANDBOX_WRITE_DENIED', path: deniedPath });
  }
  for (const [code, syscall] of [['EPERM', undefined], ['EPERM', 'open'], ['EPERM', 'read'], ['EACCES', 'write']]) {
    const issue = deliveryIssue({ code, syscall, path }, true);
    assert.equal(issue.details, undefined);
    assert.equal(issue.reason, '权限不足，请检查目录权限');
  }
  assert.equal(deliveryIssue(new Error(`EPERM: operation not permitted, mkdir '${path}'`), true).details, undefined);
});
