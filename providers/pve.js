// @ts-check
/*
 * providers/pve.js — REAL options data from the PVE.trade v1 API (https://api.pve.trade/api/v1).
 *
 * This is the CORRECT PVE API (Bearer pve_live_… keys), not the legacy /api/agent prediction-market
 * endpoints. It supplies genuine option chains + Greeks + IV + OI, dealer GEX (net/flip/walls),
 * IV rank, and classified unusual/golden sweeps — so no external vendor (Polygon) is required.
 *
 * Same OptionsDataProvider shape as providers/options.js: getChain / getUnderlying (+ getGex,
 * getIvRank used by the server to enrich the signal). Key stays server-side. Nothing is fabricated:
 * a field the API returns as null → null; a field absent → availability flag false.
 *
 * NOTE: the docs enumerate the `trade` object precisely; `chain_contract` uses the same snake_case
 * conventions (strike, right, expiry, bid, ask, open_interest, volume, implied_volatility,
 * delta/gamma/theta/vega). Mapping below is defensive and accepts common variants; verify field
 * names against one live `/options/{ticker}/contracts` response and adjust if a key differs.
 */

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const n = (x) => (isNum(x) ? x : (typeof x === 'string' && x.trim() !== '' && Number.isFinite(+x) ? +x : null));

// ---------- pure normalizers ----------
/** PVE GET /options/{ticker}/contracts → normalized chain (contracts + availability). */
export function normalizePveChain(ticker, json, underlying = null) {
  const rows = (json && json.data) || [];
  const meta = (json && json.meta) || {};
  const contracts = rows.map((c) => {
    const bid = n(c.bid), ask = n(c.ask);
    return {
      type: (c.right || c.type || '').toLowerCase(), strike: n(c.strike), expiration: c.expiry || c.expiration || null,
      volume: n(c.volume), openInterest: n(c.open_interest), iv: n(c.implied_volatility),
      delta: n(c.delta), gamma: n(c.gamma), theta: n(c.theta), vega: n(c.vega),
      bid, ask, mid: n(c.mid) != null ? n(c.mid) : (isNum(bid) && isNum(ask) ? (bid + ask) / 2 : null),
      last: n(c.last) != null ? n(c.last) : n(c.last_price),
    };
  });
  const spot = underlying && isNum(underlying.price) ? underlying.price : (n(meta.spot) != null ? n(meta.spot) : n(meta.underlying_price));
  const any = (f) => contracts.some(f);
  const fieldsAvailable = {
    chain: contracts.length > 0,
    greeks: any((c) => isNum(c.gamma)),
    iv: any((c) => isNum(c.iv)),
    oi: any((c) => isNum(c.openInterest)),
    quotes: any((c) => isNum(c.bid) && isNum(c.ask)),
    trades: any((c) => isNum(c.last)),
    underlying: isNum(spot),
    sweeps: false, // set true when flow is merged in
  };
  return {
    ticker: ticker.toUpperCase(), asOf: new Date().toISOString(),
    underlying: underlying || { price: spot, volume: null, available: isNum(spot) },
    contracts, fieldsAvailable, flow: { available: false, largeTrades: [] },
    availableExpirations: meta.available_expirations || null,
  };
}

/** PVE GET /flow/unusual → { available, largeTrades:[{side,premium,golden,type,direction}] } (REAL sweeps). */
export function normalizePveFlow(json) {
  const rows = (json && json.data) || [];
  const largeTrades = rows.map((t) => ({ side: (t.right || '').toLowerCase(), premium: n(t.premium), golden: !!t.is_golden_sweep, type: t.trade_type || null, direction: t.direction || null }))
    .filter((t) => isNum(t.premium));
  return { available: largeTrades.length > 0, largeTrades };
}

/** PVE GET /gex/{ticker} → dealer gamma summary (REAL). */
export function normalizePveGex(json) {
  const d = (json && json.data) || {};
  return { available: isNum(n(d.net_gex)) || isNum(n(d.gamma_flip)), net_gex: n(d.net_gex), call_gex: n(d.call_gex), put_gex: n(d.put_gex), net_dex: n(d.net_dex), gamma_flip: n(d.gamma_flip), call_wall: n(d.call_wall), put_wall: n(d.put_wall) };
}

/** PVE GET /volatility/{ticker}/iv-rank → IV rank/percentile (REAL). */
export function normalizePveIvRank(json) {
  const d = (json && json.data) || {};
  return { available: isNum(n(d.iv_rank)), iv_rank: n(d.iv_rank), iv_percentile: n(d.iv_percentile), current_iv: n(d.current_iv), observations: n(d.observations) };
}

/** PVE GET /stock/{ticker}/profile (or /ohlc) → underlying price/volume. */
export function normalizePveUnderlying(json) {
  const d = (json && json.data) || {};
  const price = n(d.price) != null ? n(d.price) : (n(d.current_price) != null ? n(d.current_price) : n(d.last));
  return { price, volume: n(d.volume), prevClose: n(d.prev_close), available: isNum(price) };
}

// ---------- provider ----------
export class PveOptionsProvider {
  constructor({ apiKey, baseUrl = 'https://api.pve.trade/api/v1' } = {}) { this.name = 'pve'; this.apiKey = apiKey; this.baseUrl = baseUrl.replace(/\/$/, ''); }
  async _get(pathq) {
    const url = `${this.baseUrl}${pathq}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json' } });
    if (!res.ok) { let msg = `PVE HTTP ${res.status}`; try { const b = await res.json(); if (b && b.error) msg = `${b.error.code}: ${b.error.message}`; } catch {} const e = new Error(msg); e.status = res.status; throw e; }
    return res.json();
  }
  async getUnderlying(ticker) {
    try { const j = await this._get(`/stock/${encodeURIComponent(ticker.toUpperCase())}/profile`); return { available: true, underlying: normalizePveUnderlying(j) }; }
    catch (e) { return { available: false, error: e.message }; }
  }
  async getChain(ticker, { expiry, right } = {}) {
    const t = ticker.toUpperCase();
    let q = `/options/${encodeURIComponent(t)}/contracts`; const qs = [];
    if (expiry) qs.push(`expiry=${encodeURIComponent(expiry)}`); if (right) qs.push(`right=${encodeURIComponent(right)}`);
    if (qs.length) q += '?' + qs.join('&');
    const json = await this._get(q);
    const u = await this.getUnderlying(t).catch(() => null);
    const chain = normalizePveChain(t, json, u && u.available ? u.underlying : null);
    try { const f = await this._get(`/flow/unusual?ticker=${encodeURIComponent(t)}&limit=100`); const flow = normalizePveFlow(f); chain.flow = flow; chain.fieldsAvailable.sweeps = flow.available; } catch { /* flow optional */ }
    return { available: true, chain };
  }
  async getGex(ticker) { try { return normalizePveGex(await this._get(`/gex/${encodeURIComponent(ticker.toUpperCase())}`)); } catch (e) { return { available: false, error: e.message }; } }
  async getIvRank(ticker) { try { return normalizePveIvRank(await this._get(`/volatility/${encodeURIComponent(ticker.toUpperCase())}/iv-rank`)); } catch (e) { return { available: false, error: e.message }; } }
  async getNetPremium(ticker) {
    try { const j = await this._get(`/stock/${encodeURIComponent(ticker.toUpperCase())}/net-premium?days=1`); const m = (j && j.meta) || {};
      return { available: isNum(n(m.total_net_premium)), total_net_premium: n(m.total_net_premium), total_bullish_premium: n(m.total_bullish_premium), total_bearish_premium: n(m.total_bearish_premium), total_trades: n(m.total_trades) };
    } catch (e) { return { available: false, error: e.message }; }
  }
}
