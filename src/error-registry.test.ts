import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { detailErrorRef, fromJsonRpcError, notFound, toJsonRpcError } from '@hikoo-core/ai-law-contracts';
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
  const code = 'TOOL_NOT_FOUND';
  const entry = PLUGIN_ERROR_REGISTRY.find(item => item.code === code);
  assert.ok(entry);
  const wire = toJsonRpcError(notFound('Tool not found.', { code }));
  assert.equal(typeof wire.data === 'object' && wire.data.ref, entry.ref);
  assert.equal(detailErrorRef(fromJsonRpcError(wire)), entry.ref);
});
