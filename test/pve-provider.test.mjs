// Run: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePveChain, normalizePveFlow, normalizePveGex, normalizePveIvRank, normalizePveUnderlying } from '../providers/pve.js';

test('normalizePveChain maps chain_contract fields + availability', () => {
  const json = { data: [
    { right: 'call', strike: 100, expiry: '2026-09-18', volume: 3000, open_interest: 2000, implied_volatility: 0.45, delta: 0.55, gamma: 0.05, theta: -0.01, vega: 0.1, bid: 2.0, ask: 2.1 },
    { right: 'put', strike: 100, expiry: '2026-09-18', volume: 800, open_interest: 1200, implied_volatility: 0.48, delta: -0.45, gamma: 0.05, theta: -0.01, vega: 0.1, bid: 1.8, ask: 1.9 },
  ], meta: { spot: 100.2, available_expirations: ['2026-09-18', '2026-10-16'] } };
  const c = normalizePveChain('AAPL', json);
  assert.equal(c.ticker, 'AAPL'); assert.equal(c.contracts.length, 2);
  assert.equal(c.contracts[0].type, 'call'); assert.equal(c.contracts[0].openInterest, 2000); assert.equal(c.contracts[0].iv, 0.45); assert.equal(c.contracts[0].gamma, 0.05);
  assert.equal(c.contracts[0].mid, 2.05);
  assert.equal(c.underlying.price, 100.2); assert.equal(c.underlying.available, true);
  assert.deepEqual(c.fieldsAvailable, { chain: true, greeks: true, iv: true, oi: true, quotes: true, trades: false, underlying: true, sweeps: false });
  assert.deepEqual(c.availableExpirations, ['2026-09-18', '2026-10-16']);
});

test('normalizePveChain: missing greeks/iv → availability false, values null (no fabrication)', () => {
  const c = normalizePveChain('X', { data: [{ right: 'call', strike: 50, expiry: '2026-09-18', volume: 10, open_interest: 5 }] });
  assert.equal(c.fieldsAvailable.greeks, false); assert.equal(c.fieldsAvailable.iv, false);
  assert.equal(c.contracts[0].gamma, null); assert.equal(c.contracts[0].iv, null);
});

test('normalizePveFlow maps real sweeps (side/premium/golden)', () => {
  const f = normalizePveFlow({ data: [
    { right: 'call', premium: 2_100_000, is_golden_sweep: true, trade_type: 'Sweep', direction: 'buy' },
    { right: 'put', premium: 500_000, is_golden_sweep: false, trade_type: 'Block', direction: 'sell' },
  ] });
  assert.equal(f.available, true); assert.equal(f.largeTrades.length, 2);
  assert.equal(f.largeTrades[0].side, 'call'); assert.equal(f.largeTrades[0].golden, true); assert.equal(f.largeTrades[0].premium, 2_100_000);
});

test('normalizePveGex maps net_gex/flip/walls', () => {
  const g = normalizePveGex({ data: { net_gex: 1.2e9, call_gex: 2e9, put_gex: -8e8, gamma_flip: 448, call_wall: 460, put_wall: 440, net_dex: 5e7 } });
  assert.equal(g.available, true); assert.equal(g.gamma_flip, 448); assert.equal(g.call_wall, 460); assert.equal(g.put_wall, 440);
});

test('normalizePveIvRank maps rank/percentile + honors nulls', () => {
  const iv = normalizePveIvRank({ data: { iv_rank: 62.5, iv_percentile: 71, current_iv: 0.44, observations: 240 } });
  assert.equal(iv.available, true); assert.equal(iv.iv_rank, 62.5); assert.equal(iv.observations, 240);
  const none = normalizePveIvRank({ data: { iv_rank: null } });
  assert.equal(none.available, false);
});

test('normalizePveUnderlying maps price/volume', () => {
  const u = normalizePveUnderlying({ data: { price: 250.5, volume: 5_000_000, prev_close: 245 } });
  assert.equal(u.price, 250.5); assert.equal(u.available, true);
});
