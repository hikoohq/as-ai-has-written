import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { detailErrorRef, failedPrecondition, fromJsonRpcError, notFound, toJsonRpcError } from '@hikoo-core/ai-law-contracts';
import { PLUGIN_ERROR_REGISTRY } from './error-registry.js';
import './plugin.js';

test('the project plugin registers its public references for RPC errors', () => {
  const serials = new Set<string>();
  for (const { ref } of PLUGIN_ERROR_REGISTRY) {
    assert.match(ref, /^AW-\d{4}$/);
    const serial = ref.slice(0, -1);
    assert.ok(!serials.has(serial), ref);
    serials.add(serial);
  }
  for (const error of [
    notFound('Tool not found.', { code: 'TOOL_NOT_FOUND' }),
    failedPrecondition('原生命令未完成。', { code: 'COMMAND_EXECUTION_FAILED' }),
  ]) {
    const entry = PLUGIN_ERROR_REGISTRY.find(item => item.code === error.details?.code);
    assert.ok(entry);
    assert.ok(entry.categories.includes(error.code));
    const wire = toJsonRpcError(error);
    assert.equal(typeof wire.data === 'object' && wire.data.ref, entry.ref);
    assert.equal(detailErrorRef(fromJsonRpcError(wire)), entry.ref);
  }
});
