import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { deliveryIssue } from './delivery-errors.js';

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
