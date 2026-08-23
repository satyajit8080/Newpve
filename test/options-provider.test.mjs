// Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NullOptionsProvider, makeOptionsProvider, optionsProviderStatus } from '../providers/options.js';

test('NullOptionsProvider returns unavailable chain (never fabricates)', async () => {
  const r = await new NullOptionsProvider().getChain('AAPL');
  assert.equal(r.available, false); assert.ok(r.error);
  assert.equal(r.chain.fieldsAvailable.chain, false);
});

test('makeOptionsProvider: env-driven selection (pve | null)', () => {
  assert.equal(makeOptionsProvider({}).name, 'null');
  assert.equal(makeOptionsProvider({ OPTIONS_PROVIDER: 'pve' }).name, 'null');            // key missing → null
  assert.equal(makeOptionsProvider({ OPTIONS_PROVIDER: 'pve', OPTIONS_API_KEY: 'pve_live_x' }).name, 'pve');
  assert.equal(makeOptionsProvider({ OPTIONS_PROVIDER: 'polygon', OPTIONS_API_KEY: 'k' }).name, 'null'); // removed → null
});

test('optionsProviderStatus reflects config', () => {
  assert.deepEqual(optionsProviderStatus({}), { provider: 'null', configured: false, baseUrl: null });
  assert.deepEqual(optionsProviderStatus({ OPTIONS_PROVIDER: 'pve', OPTIONS_API_KEY: 'k' }), { provider: 'pve', configured: true, baseUrl: 'https://api.pve.trade/api/v1' });
});
