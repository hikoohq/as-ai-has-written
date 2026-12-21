import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { deliveryIssue } from './delivery-errors.js';

test('delivery keeps the path from a denied workspace write', () => {
  const path = join(tmpdir(), 'workspace fixture', 'draft.txt');
  for (const error of [
    Object.assign(new Error('operation not permitted'), { code: 'EPERM', syscall: 'open', path }),
    new Error(`EPERM: operation not permitted, mkdir '${path}'`),
  ]) {
    assert.deepEqual(deliveryIssue(error, true).details, { code: 'SANDBOX_WRITE_DENIED', path });
  }
  assert.equal(deliveryIssue({ code: 'EPERM', syscall: 'read', path }, true).details, undefined);
  assert.equal(deliveryIssue({ code: 'EPERM', syscall: 'open', path: 'relative' }, true).details, undefined);
});
