/* PVE Signal Engine — client (thin shell).
   All scoring/labels/research math now lives in engine.js (the single source of truth, also
   covered by `node --test`). This file only does I/O, state, polling and rendering. */

import {
  DEFAULT_CONFIG, COMPONENTS, FEATURE_DEFS, buildSignal, emitDecision, evaluateOutcome, updateExcursion,
  bucketPerformance, featurePerformance, combinationPerformance, groupPerformance, splitByTime, walkForward,
  captureSnapshot, replaySignal, scoreTier, median, ENGINE_VERSION,
} from './engine.js';
import { combineScores as optCombine, scoreTier as optTier } from './options-engine.js';

const HORIZONS = [5, 15, 30, 60];
const APP_DEFAULTS = { minScore: 70, pollSec: 20, topK: 8, staleMin: 3 };

// ---------- config (engine defaults + app loop settings) ----------
const cfg = loadCfg();
function loadCfg() {
  let s = {}; try { s = JSON.parse(localStorage.getItem('pve_cfg') || '{}'); } catch {}
  return { ...DEFAULT_CONFIG, ...APP_DEFAULTS, ...s, weights: { ...DEFAULT_CONFIG.weights, ...(s.weights || {}) } };
}
function saveCfg() { localStorage.setItem('pve_cfg', JSON.stringify(cfg)); }

// ---------- state ----------
const state = {
  mode: 'live', liveAvailable: false, baseUrl: '',
  signals: new Map(), history: loadHistory(), lastPrice: {}, hist: {}, classify: null, snapshots: loadSnaps(),
  ctx: { flow: null, spikes: [], traders: [], markets: [], volMed: 1, liqMed: 1, snapshotTs: 0, marketHist: {} },
  ui: { tab: 'dashboard', thr: 0, sides: new Set(), filter: '', minVol: 0, monView: 'raw', monEndpoint: '', btSplit: 'all' },
  scanning: false, lastScan: 0, connErr: '', suppressed: 0, lowQ: 0,
};
function loadHistory() { try { return JSON.parse(localStorage.getItem('pve_history') || '[]'); } catch { return []; } }
function saveHistory() { try { localStorage.setItem('pve_history', JSON.stringify(state.history.slice(-800))); } catch {} }
function loadSnaps() { try { return JSON.parse(localStorage.getItem('pve_snaps') || '[]'); } catch { return []; } }
function saveSnaps() { try { localStorage.setItem('pve_snaps', JSON.stringify(state.snapshots.slice(-60))); } catch {} }

// ---------- dom + fmt helpers ----------
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
function fmt(n) { if (!isNum(n)) return '—'; const a = Math.abs(n); if (a >= 1e9) return (n / 1e9).toFixed(2) + 'B'; if (a >= 1e6) return (n / 1e6).toFixed(2) + 'M'; if (a >= 1e3) return (n / 1e3).toFixed(1) + 'k'; if (a < 1 && a > 0) return n.toFixed(3); return String(Math.round(n)); }
function pct(n, d = 0) { return isNum(n) ? (n * 100).toFixed(d) + '%' : '—'; }
function hhmmss(ts) { return new Date(ts).toTimeString().slice(0, 8); }
function ago(ts) { const s = Math.round((Date.now() - ts) / 1000); if (s < 60) return s + 's'; if (s < 3600) return Math.round(s / 60) + 'm'; return Math.round(s / 3600) + 'h'; }
const num = (s) => `<span class="num">${s}</span>`;
function tableHTML(cols, rows, empty) {
  if (!rows || !rows.length) return `<div class="empty">${empty || 'No data.'}</div>`;
  return `<table><thead><tr>${cols.map((c, i) => `<th${i ? ' style="text-align:right"' : ''}>${c}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td${i ? ' style="text-align:right"' : ''}>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

// ---------- api / auth ----------
async function api(path, params) {
  const q = params ? '?' + new URLSearchParams(params).toString() : '';
  const r = await fetch('/api' + path + q, { credentials: 'include' });
  if (r.status === 401) { showLogin(); throw new Error('unauthorized'); }
  return r.json();
}
async function checkStatus() { const s = await (await fetch('/auth/status', { credentials: 'include' })).json(); state.liveAvailable = s.live; state.baseUrl = s.baseUrl || ''; return s; }
function showLogin() { $('#login').style.display = 'flex'; $('#app').style.display = 'none'; }
async function doLogin() {
  $('#lerr').textContent = '';
  const r = await fetch('/auth/login', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('#pw').value }) });
  if (!r.ok) { $('#lerr').textContent = r.status === 403 ? 'Wrong password.' : 'Login failed.'; return; }
  const j = await r.json(); state.liveAvailable = j.live; start();
}
async function doLogout() { await fetch('/auth/logout', { method: 'POST', credentials: 'include' }); location.reload(); }

// =====================================================================
//  SCAN LOOP  (I/O + orchestration only; math is in engine.js)
// =====================================================================
let scanTimer = null;
async function scan() {
  if (state.scanning) return; state.scanning = true; renderPills();
  try {
    const [flow, spikes, traders, markets] = await Promise.all([
      api('/flow'), api('/flow/spikes'), api('/flow/top-traders', { limit: 20, sortBy: 'volume' }), api('/markets', { limit: 50, status: 'open' }),
    ]);
    state.connErr = (markets && markets.ok === false && markets.error) ? markets.error : '';
    state.ctx.flow = flow.normalized || null;
    state.ctx.spikes = (spikes.normalized && spikes.normalized.spikes) || [];
    state.ctx.traders = (traders.normalized && traders.normalized.traders) || [];
    const mk = (markets.normalized && markets.normalized.markets) || [];
    state.ctx.markets = mk;
    state.ctx.volMed = median(mk.map((x) => x.volume)) || 1;
    state.ctx.liqMed = median(mk.map((x) => x.liquidity)) || 1;
    state.ctx.snapshotTs = markets.meta ? new Date(markets.meta.ts).getTime() : Date.now();
    state.classify = markets.meta ? markets.meta.classify : state.classify;
    // roll per-market history (contract volume + spike magnitude) for flow-anomaly / acceleration
    for (const m of mk) {
      const p = (m.outcomes || [])[0]?.price; if (isNum(p)) state.lastPrice[m.slug] = p;
      const h = state.hist[m.slug] || (state.hist[m.slug] = { vols: [], spikeMags: [] });
      if (isNum(m.volume)) h.vols.push(m.volume);
      const sp = state.ctx.spikes.filter((s) => s.slug === m.slug);
      h.spikeMags.push(sp.length ? Math.max(...sp.map((s) => s.magnitude || 0)) : 0);
      if (h.vols.length > 24) h.vols.shift(); if (h.spikeMags.length > 24) h.spikeMags.shift();
    }
    state.ctx.marketHist = state.hist;

    // preliminary interest → deep-fetch only the top-K (respect rate limits)
    const interest = mk.map((m) => {
      const sp = state.ctx.spikes.find((s) => s.slug === m.slug);
      return { m, w: (sp ? (sp.magnitude || 2) : 0) * 2 + (m.volume || 0) / (state.ctx.volMed || 1) };
    }).sort((a, b) => b.w - a.w).slice(0, cfg.topK);
    const deepMap = {};
    await Promise.all(interest.map(async ({ m }) => {
      const tk = (m.outcomes || [])[0]?.tokenId; if (!tk) return;
      const [pr, ob] = await Promise.all([api('/prices', { token_id: tk, interval: '1h' }), api('/orderbook', { token_id: tk })]);
      deepMap[m.slug] = { series: pr.normalized && pr.normalized.series, ob: ob.normalized || null };
      const last = deepMap[m.slug].series && deepMap[m.slug].series.at(-1)?.price;
      if (isNum(last)) state.lastPrice[m.slug] = last;
    }));

    reconcile(mk, deepMap);
    updateEvals();
    renderAll();
  } catch (e) { if (String(e.message) !== 'unauthorized') { state.connErr = e.message; } }
  finally { state.scanning = false; state.lastScan = Date.now(); renderPills(); }
}

function reconcile(markets, deepMap) {
  const now = Date.now(); const seen = new Set(); let suppressed = 0, lowQ = 0;
  for (const m of markets) {
    if (!m.slug) continue;
    const { signal, quality } = buildSignal(m, deepMap[m.slug], state.ctx, now, cfg);
    if (quality.level === 'reject' || !signal) continue;
    if (quality.level === 'low') lowQ++;
    if (signal.dir === 'neutral') continue;
    const existing = [...state.signals.values()].find((s) => s.slug === m.slug);
    const dec = emitDecision(existing, signal, cfg, now);
    if (dec.action === 'suppress') { if (existing) seen.add(existing.id); suppressed++; continue; }
    if (dec.action === 'update' && existing) {
      Object.assign(existing, { score: signal.score, tier: signal.tier, net: signal.net, coverage: signal.coverage, confidence: signal.confidence, comps: signal.comps, proxies: signal.proxies, diagnostics: signal.diagnostics, assetType: signal.assetType, ticker: signal.ticker, market: signal.market, quality: signal.quality, qualityScore: signal.qualityScore, qualityReasons: signal.qualityReasons, tags: signal.tags, title: signal.title, ts_updated: now });
      seen.add(existing.id);
    } else {
      if (dec.action === 'flip' && existing) state.signals.delete(existing.id);
      signal.ts_created = now; signal.ts_updated = now;
      const snap = captureSnapshot(m, deepMap[m.slug], state.ctx, now, cfg, signal.classification);
      state.snapshots.push({ hid: signal.slug + ':' + signal.dir + ':' + now, ts: now, slug: signal.slug, ticker: signal.ticker, dir: signal.dir, score: signal.score, tier: signal.tier, snapshot: snap });
      if (state.snapshots.length > 60) state.snapshots.shift();
      saveSnaps();
      state.signals.set(signal.id, signal); addHistory(signal); seen.add(signal.id);
    }
  }
  state.suppressed = suppressed; state.lowQ = lowQ;
  const staleMs = cfg.staleMin * 60000;
  for (const [id, s] of state.signals) if (!seen.has(id) && now - s.ts_updated > staleMs) state.signals.delete(id);
}

// ---------- history + forward-outcome evaluation (labels via engine) ----------
function addHistory(sig) {
  state.history.push({
    hid: sig.slug + ':' + sig.dir + ':' + sig.ts_created, ts: sig.ts_created, slug: sig.slug, title: sig.title,
    ticker: sig.ticker || null, assetType: sig.assetType || null, tier: sig.tier,
    dir: sig.dir, score: sig.score, coverage: sig.coverage, confidence: sig.confidence, quality: sig.quality, mode: 'live',
    regime: sig.diagnostics ? sig.diagnostics.regime : null, diagnostics: sig.diagnostics || null,
    comps: sig.comps.map((c) => ({ key: c.key, avail: c.avail, dir: c.dir, strength: c.strength, note: c.note })),
    leadTokenId: sig.leadTokenId, entryPrice: sig.entryPrice, mfe: 0, mae: 0,
    evals: Object.fromEntries(HORIZONS.map((h) => [h, { done: false }])),
  });
  saveHistory();
}
function updateEvals() {
  const now = Date.now(); let changed = false;
  for (const row of state.history) {
    const cur = state.lastPrice[row.slug];
    if (!isNum(cur) || !isNum(row.entryPrice)) continue;
    if (now - row.ts < 65 * 60000) { const e = updateExcursion(row.mfe, row.mae, row.entryPrice, cur, row.dir); if (e.mfe !== row.mfe || e.mae !== row.mae) { row.mfe = e.mfe; row.mae = e.mae; changed = true; } }
    for (const h of HORIZONS) if (!row.evals[h].done && now >= row.ts + h * 60000) { row.evals[h] = evaluateOutcome(row.entryPrice, cur, row.dir); changed = true; }
  }
  if (changed) saveHistory();
}

// =====================================================================
//  RENDER
// =====================================================================
function renderAll() { renderPills(); renderDashboard(); renderMarkets(); renderFlow(); renderScanner(); renderHistory(); renderBacktest(); if ($('#stkTable')) renderStocks(); if ($('#rpTable')) renderReplay(); if (state.ui.tab === 'research') renderResearch(); if (state.ui.tab === 'health') renderHealth(); }
const dirClass = (d) => d === 'bull' ? 'b' : d === 'bear' ? 's' : 'n';
const dirWord = (d) => d === 'bull' ? 'BULLISH · CALL' : d === 'bear' ? 'BEARISH · PUT' : 'NEUTRAL';

function renderPills() {
  const conn = $('#pillConn'), s = $('#connTxt');
  if (state.connErr) { conn.className = 'pill bad'; s.textContent = state.connErr.slice(0, 40); }
  else if (state.scanning) { conn.className = 'pill warnp'; s.textContent = 'scanning…'; }
  else { conn.className = 'pill ok'; s.textContent = 'connected'; }
  $('#srcTxt').textContent = state.liveAvailable ? 'LIVE' : 'NO KEY';
  $('#pillData').className = 'pill ' + (state.liveAvailable ? 'ok' : 'warnp');
  $('#scanTxt').textContent = state.lastScan ? hhmmss(state.lastScan) : '—';
}

function convBar(net) { const w = clamp(Math.abs(net) * 50, 0, 50); return `<div class="conv"><div class="mid"></div><div class="fill ${net >= 0 ? 'b' : 's'}" style="width:${w}%"></div></div>`; }
function compChips(comps, dir) {
  const sgn = dir === 'bull' ? 1 : dir === 'bear' ? -1 : 0;
  return comps.map((c) => {
    if (!c.avail) return `<span class="comp na">${c.label} ·</span>`;
    const cls = c.dir === 0 ? '' : Math.sign(c.dir) === sgn ? 'up' : 'dn';
    return `<span class="comp ok ${cls}"><span class="m"></span>${c.label}</span>`;
  }).join('');
}
function qBadge(q) { const c = q === 'ok' ? 'bull' : q === 'low' ? 'warn' : 'bear'; return `<span class="${c}" title="data quality">${q === 'ok' ? '● data ok' : q === 'low' ? '◐ data low' : '○ data'}</span>`; }
const tickerOf = (sig) => sig.ticker || (sig.tags || [])[0] || sig.slug;
function pmMetrics(sig) {
  const d = sig.diagnostics || {}; const price = (sig.comps || []).find((c) => c.key === 'price'); const ob = (sig.comps || []).find((c) => c.key === 'liquidity');
  const pm = price && price.avail && isNum(price.value) ? (price.value >= 0 ? '+' : '') + (price.value * 100).toFixed(1) : '—';
  const obv = ob && ob.avail && isNum(ob.value) ? (ob.value * 100).toFixed(0) + '%' : '—';
  return { pm, flowA: isNum(d.flowAnomaly) ? (d.flowAnomaly * 100).toFixed(0) + '%' : '—', volA: isNum(d.volAnomaly) ? (d.volAnomaly * 100).toFixed(0) + '%' : '—', obv, accel: isNum(d.flowAccel) ? (d.flowAccel >= 0 ? '+' : '') + (d.flowAccel * 100).toFixed(0) + '%' : '—', regime: d.regime || '—' };
}
function sigRow(sig, rank) {
  const dc = dirClass(sig.dir); const m = pmMetrics(sig);
  const proxy = (sig.proxies && sig.proxies.length) ? `<span class="dim" title="proxy metrics (not real options data)">proxy: ${sig.proxies.join(', ')}</span>` : '';
  return `<div class="sig ${dc}" data-id="${esc(sig.id)}">
    <div class="rank">${rank || ''}</div>
    <div>
      <div class="tkr">${esc(tickerOf(sig).toUpperCase())} <span class="dirbadge ${dc}">${dirWord(sig.dir)}</span> <span class="dim">${esc(sig.tier || '')}</span></div>
      <div class="ttl">${esc(sig.title)}</div>
      <div class="comps">${compChips(sig.comps, sig.dir)}</div>
      <div class="cov" style="margin-top:4px"><span class="dim">prob-mom ${m.pm} · flowΔ ${m.flowA} · volΔ ${m.volA} · book ${m.obv} · accel ${m.accel} · ${m.regime}</span> ${proxy}</div>
    </div>
    <div>
      ${convBar(sig.net)}
      <div class="cov"><span>conf ${sig.confidence}% · ${qBadge(sig.quality)}</span><span>upd ${ago(sig.ts_updated)}</span></div>
    </div>
    <div class="score"><div class="n ${dc === 'b' ? 'bull' : dc === 's' ? 'bear' : ''}">${sig.score}</div><div class="l">${esc(sig.tier || 'Signal')}</div></div>
  </div>`;
}
const sortedSignals = () => [...state.signals.values()].sort((a, b) => b.score - a.score);
function filteredSignals() {
  let list = sortedSignals();
  if (state.ui.thr) list = list.filter((s) => s.score >= state.ui.thr);
  if (state.ui.sides.size) list = list.filter((s) => state.ui.sides.has(s.dir));
  if (state.ui.filter) { const f = state.ui.filter.toLowerCase(); list = list.filter((s) => (s.slug + ' ' + s.title + ' ' + (s.tags || []).join(' ')).toLowerCase().includes(f)); }
  if (state.ui.minVol) list = list.filter((s) => (s.market.volume || 0) >= state.ui.minVol);
  return list;
}
function renderScanner() {
  const all = filteredSignals(); const hi = all.filter((s) => s.score >= cfg.minScore);
  $('#scanCount').textContent = `${state.signals.size} live · ${hi.length} ≥${cfg.minScore}% · ${state.suppressed} suppressed · ${state.lowQ} low-quality`;
  $('#scanHi').innerHTML = hi.length
    ? `<div class="sectlabel" style="color:var(--bull)">▲ ${cfg.minScore}%+ signals (${hi.length})</div><div class="siglist">${hi.map((s, i) => sigRow(s, i + 1)).join('')}</div>`
    : `<div class="empty">No signals ≥ ${cfg.minScore}% right now. Waiting for aligned, high-coverage confirmations.</div>`;
  $('#scanAllLabel').textContent = `All ranked signals (${all.length})`;
  $('#scanAll').innerHTML = all.map((s, i) => sigRow(s, i + 1)).join('') || `<div class="empty">No non-neutral signals yet.</div>`;
  bindSigClicks();
}
function bindSigClicks() { $$('.sig').forEach((e) => e.onclick = () => openDetail(e.dataset.id)); }

function kpi(lab, val, sub) { return `<div class="card kpi"><div class="lab">${lab}</div><div class="val">${val}</div><div class="sub">${sub || ''}</div></div>`; }
function renderDashboard() {
  const sigs = sortedSignals(); const bulls = sigs.filter((s) => s.dir === 'bull').length; const bears = sigs.filter((s) => s.dir === 'bear').length;
  const hi = sigs.filter((s) => s.score >= cfg.minScore).length; const f = state.ctx.flow || {};
  $('#dashKpis').innerHTML = [
    kpi('Live signals', sigs.length, `${bulls} bull · ${bears} bear`),
    kpi(`≥ ${cfg.minScore}% signals`, hi, hi ? 'aligned setups' : 'none aligned'),
    kpi('Net flow', isNum(f.netFlow) ? fmt(f.netFlow) : '—', isNum(f.sentiment) ? `sentiment ${(f.sentiment * 100).toFixed(0)}%` : ''),
    kpi('Data quality', `${state.ctx.markets.length - state.lowQ}/${state.ctx.markets.length}`, `${state.lowQ} low · ${state.suppressed} deduped`),
  ].join('');
  const top = sigs.slice(0, 6);
  $('#dashSigs').innerHTML = top.length ? `<div class="siglist">${top.map((s, i) => sigRow(s, i + 1)).join('')}</div>` : `<div class="empty">Scanning…</div>`;
  $('#dashSigMeta').textContent = state.lastScan ? 'updated ' + ago(state.lastScan) + ' ago' : '';
  $('#dashTraders').innerHTML = tableHTML(['Trader', 'Volume', 'Trades', 'PnL', 'Bias'],
    state.ctx.traders.slice(0, 8).map((t) => [esc(t.name), num(fmt(t.volume)), num(fmt(t.count)), num((t.pnl >= 0 ? '+' : '') + fmt(t.pnl)), t.direction > 0 ? '<span class="bull">bull</span>' : t.direction < 0 ? '<span class="bear">bear</span>' : '—']), 'No trader data.');
  bindSigClicks();
}
function renderMarkets() {
  let mk = state.ctx.markets.slice();
  const q = ($('#mktSearch').value || '').toLowerCase(); const st = $('#mktStatus').value;
  if (q) mk = mk.filter((m) => (m.slug + ' ' + m.title + ' ' + (m.tags || []).join(' ')).toLowerCase().includes(q));
  if (st) mk = mk.filter((m) => (m.status || '').toLowerCase() === st);
  $('#mktMeta').textContent = `${mk.length} markets`;
  $('#mktTable').innerHTML = tableHTML(['Market', 'YES', 'NO', 'Volume', 'Liquidity', 'Ends'], mk.map((m) => {
    const b = (m.outcomes || [])[0] || {}; const n = (m.outcomes || [])[1] || {};
    return [`<b>${esc((m.tags || [])[0] ? (m.tags[0].toUpperCase() + ' · ') : '')}</b>${esc(m.title || m.slug)}`, num(pct(b.price, 0)), num(pct(isNum(n.price) ? n.price : (isNum(b.price) ? 1 - b.price : null), 0)), num(fmt(m.volume)), num(fmt(m.liquidity)), num(m.endDate ? new Date(m.endDate).toISOString().slice(0, 10) : '—')];
  }), 'No markets.');
}
function renderFlow() {
  const f = state.ctx.flow || {};
  $('#flowKpis').innerHTML = [
    kpi('Buy volume', fmt(f.buyVol), ''), kpi('Sell volume', fmt(f.sellVol), ''),
    kpi('Net flow', isNum(f.netFlow) ? fmt(f.netFlow) : '—', isNum(f.sentiment) ? `sentiment ${(f.sentiment * 100).toFixed(0)}%` : ''),
    kpi('Bull / Bear', `${f.bullish ?? '—'} / ${f.bearish ?? '—'}`, 'markets'),
  ].join('');
  const sp = state.ctx.spikes.slice().sort((a, b) => (b.magnitude || 0) - (a.magnitude || 0));
  $('#flowSpikes').innerHTML = tableHTML(['Market', 'Dir', 'Magnitude', 'Volume', 'When'],
    sp.map((s) => [esc(s.title || s.slug), s.direction > 0 ? '<span class="bull">buy</span>' : s.direction < 0 ? '<span class="bear">sell</span>' : '—', num('×' + (s.magnitude ?? '—')), num(fmt(s.volume)), num(s.ts ? ago(new Date(s.ts).getTime()) : '—')]), 'No spikes.');
  const hrs = (f.hourly || []).map((h) => (typeof h === 'object' ? (h.volume ?? h.value ?? 0) : h)); const mx = Math.max(1, ...hrs);
  $('#flowHourly').innerHTML = hrs.length ? `<div style="display:flex;align-items:flex-end;gap:3px;height:120px">${hrs.map((v, i) => `<div title="${i}:00 · ${fmt(v)}" style="flex:1;background:linear-gradient(180deg,var(--accent),#3a3a7a);height:${clamp(v / mx * 100, 3, 100)}%;border-radius:2px"></div>`).join('')}</div>` : `<div class="empty">No hourly data.</div>`;
}
function renderHistory() {
  const h = state.history.slice().reverse();
  $('#histMeta').textContent = `${state.history.length} recorded · ${state.history.filter((r) => r.evals[60] && r.evals[60].done).length} fully evaluated`;
  $('#histTable').innerHTML = tableHTML(['Time', 'Market', 'Dir', 'Score', 'Conf', 'Entry', '5m', '15m', '30m', '1h', 'Src'],
    h.slice(0, 200).map((r) => {
      const ev = (k) => { const e = r.evals[k]; return e && e.done ? `<span class="${e.win ? 'bull' : 'bear'}">${e.favPts >= 0 ? '+' : ''}${(e.favPts * 100).toFixed(1)}</span>` : (Date.now() >= r.ts + k * 60000 ? '<span class="dim">·</span>' : '<span class="dim">…</span>'); };
      return [num(hhmmss(r.ts)), esc(r.title || r.slug), `<span class="${dirClass(r.dir) === 'b' ? 'bull' : 'bear'}">${r.dir}</span>`, num(r.score), num((r.confidence ?? '—') + '%'), num(pct(r.entryPrice, 0)), num(ev(5)), num(ev(15)), num(ev(30)), num(ev(60)), `<span class="dim">${r.mode}</span>`];
    }), 'No signals recorded yet. They log automatically as the scanner fires.');
}

function selectedHistory() {
  const rows = state.history.filter((r) => isNum(r.entryPrice));
  if (state.ui.btSplit === 'all') return rows;
  const { train, test } = splitByTime(rows, 0.7);
  return state.ui.btSplit === 'train' ? train : test;
}
function renderBacktest() {
  const rows = selectedHistory();
  $('#btSplitMeta').textContent = `${rows.length} signals in view (of ${state.history.length} total)`;
  const buckets = bucketPerformance(rows, { horizons: HORIZONS });
  $('#btBuckets').innerHTML = tableHTML(['Score bucket', 'N', '5m win', '15m win', '30m win', '1h win', 'avg MFE', 'avg MAE'],
    buckets.map((b) => {
      const cell = (h) => { const s = b.byHorizon[h]; return num(s.n ? `<span class="${s.winRate >= 0.5 ? 'bull' : 'bear'}">${(s.winRate * 100).toFixed(0)}%</span> <span class="dim">${s.n}·${s.avgFav >= 0 ? '+' : ''}${(s.avgFav * 100).toFixed(1)}</span>` : '<span class="dim">—</span>'); };
      return [b.bucket + '%', num(b.n), cell(5), cell(15), cell(30), cell(60), num(`<span class="bull">+${(b.avgMfe * 100).toFixed(1)}</span>`), num(`<span class="bear">${(b.avgMae * 100).toFixed(1)}</span>`)];
    }), 'No data in this split.') + `<div class="dim" style="padding:8px 12px;font-size:11px">win% · sample size · avg favorable pts. Score is a ranking, not a probability — these buckets are the only evidence of what a score has meant historically.</div>`;
  const wf = walkForward(state.history.filter((r) => isNum(r.entryPrice)), 4, 60);
  $('#btWalk').innerHTML = tableHTML(['Fold', 'Train N', 'Test N', '1h win', '1h avg'],
    wf.map((w) => [num('#' + w.fold), num(w.trainN), num(w.test.n), num(w.test.n ? (w.test.winRate * 100).toFixed(0) + '%' : '—'), num(w.test.n ? (w.test.avgFav >= 0 ? '+' : '') + (w.test.avgFav * 100).toFixed(1) : '—')]),
    'Not enough evaluated history for walk-forward folds yet.');
  const ev = state.history.filter((r) => HORIZONS.some((k) => r.evals[k] && r.evals[k].done)).slice().reverse().slice(0, 120);
  $('#btTable').innerHTML = tableHTML(['Time', 'Market', 'Dir', 'Score', 'MFE', 'MAE', '30m', '1h'],
    ev.map((r) => [num(hhmmss(r.ts)), esc(r.title || r.slug), `<span class="${dirClass(r.dir) === 'b' ? 'bull' : 'bear'}">${r.dir}</span>`, num(r.score), num(`<span class="bull">+${((r.mfe || 0) * 100).toFixed(1)}</span>`), num(`<span class="bear">${((r.mae || 0) * 100).toFixed(1)}</span>`),
      num(r.evals[30] && r.evals[30].done ? `${r.evals[30].favPts >= 0 ? '+' : ''}${(r.evals[30].favPts * 100).toFixed(1)}` : '…'), num(r.evals[60] && r.evals[60].done ? `${r.evals[60].favPts >= 0 ? '+' : ''}${(r.evals[60].favPts * 100).toFixed(1)}` : '…')]),
    'No evaluated signals yet.');
}

function renderResearch() {
  const rows = state.history.filter((r) => isNum(r.entryPrice));
  const fp = featurePerformance(rows, { horizons: HORIZONS });
  const cell = (s) => num(s.n ? `<span class="${s.winRate >= 0.5 ? 'bull' : 'bear'}">${(s.winRate * 100).toFixed(0)}%</span> <span class="dim">${s.n}</span>` : '<span class="dim">—</span>');
  $('#fpMeta').textContent = `${rows.length} signals · baseline 1h ${fp.baseline[60].n ? (fp.baseline[60].winRate * 100).toFixed(0) + '% (' + fp.baseline[60].n + ')' : 'n/a'}`;
  const baseRow = ['<b>baseline (all)</b>', num('—'), cell(fp.baseline[5]), cell(fp.baseline[15]), cell(fp.baseline[30]), cell(fp.baseline[60])];
  $('#fpTable').innerHTML = tableHTML(['Feature', 'Fired', '5m', '15m', '30m', '1h'],
    [baseRow, ...fp.perFeature.map((f) => [esc(f.label), num(f.fired), cell(f.byHorizon[5]), cell(f.byHorizon[15]), cell(f.byHorizon[30]), cell(f.byHorizon[60])])], 'No history yet.');
  const combos = [['flow'], ['flow', 'outcome'], ['flow', 'outcome', 'liquidity'], ['flow', 'outcome', 'liquidity', 'volume'], ['flow', 'outcome', 'liquidity', 'volume', 'price']];
  const cp = combinationPerformance(rows, combos, { horizons: HORIZONS });
  $('#fpCombos').innerHTML = tableHTML(['Combination', 'N', '30m win', '1h win', '1h avg'],
    cp.map((c) => { const a = c.byHorizon[30], b = c.byHorizon[60]; return [esc(c.label), num(c.n), cell(a), cell(b), num(b.n ? (b.avgFav >= 0 ? '+' : '') + (b.avgFav * 100).toFixed(1) : '—')]; }), 'No history yet.') +
    `<div class="dim" style="padding:8px 12px;font-size:11px">If stacking features doesn't lift win% above the single-feature and baseline rows, the extra confirmations aren't adding predictive value on your data.</div>`;
}

// ---- US Stock Signals / Options / Replay / Health ----
function connMsg(empty) {
  if (state.connErr) return `Insufficient live PVE data — ${state.connErr}`;
  if (!state.liveAvailable) return 'No PVE_AGENT_KEY set on server — LIVE only, no demo data. Add the key to .env.';
  return empty;
}
const stockList = () => [...state.signals.values()].filter((s) => s.assetType === 'US_EQUITY' || s.assetType === 'US_ETF' || !s.assetType);
function stockRank(a, b) {
  return (b.score - a.score) || (b.coverage - a.coverage)
    || ((b.diagnostics ? b.diagnostics.flowAnomaly || 0 : 0) - (a.diagnostics ? a.diagnostics.flowAnomaly || 0 : 0))
    || ((b.market.liquidity || 0) - (a.market.liquidity || 0))
    || ((b.diagnostics ? b.diagnostics.persistence || 0 : 0) - (a.diagnostics ? a.diagnostics.persistence || 0 : 0));
}
function renderStocks() {
  const min = state.ui.stockMin ?? cfg.minScore;
  const list = stockList().sort(stockRank);
  const shown = list.filter((s) => s.score >= min);
  $('#stkMeta').textContent = `${list.length} US-equity/ETF signals · ${shown.length} ≥ ${min}`;
  const rows = (shown.length ? shown : list).map((s) => {
    const m = pmMetrics(s); const dcl = dirClass(s.dir) === 'b' ? 'bull' : 'bear';
    const proxy = (s.proxies && s.proxies.length) ? s.proxies.join(',') : '—';
    return [`<b>${esc(tickerOf(s).toUpperCase())}</b>`, esc(s.title), `<span class="${dcl}">${s.dir}</span>`, num(s.score), num(s.tier || ''), num(m.pm), num(m.flowA), num(m.volA), num(m.obv), num(m.accel), num(pct(s.coverage, 0)), `<span class="dim mono">prediction-market</span>`, `<span class="dim">${esc(proxy)}</span>`, num(hhmmss(s.ts_updated))];
  });
  $('#stkTable').innerHTML = tableHTML(['Ticker', 'Market', 'Dir', 'Score', 'Tier', 'Prob-mom', 'FlowΔ', 'VolΔ', 'Book', 'Accel', 'Cov', 'Source', 'Proxy', 'Time'], rows, connMsg('No US-equity signals at/above the threshold yet.'));
}
async function renderOptions() {
  const ticker = (($('#optTicker') && $('#optTicker').value) || 'AAPL').toUpperCase().trim();
  $('#optMeta').textContent = ticker;
  $('#optStatus').textContent = 'loading ' + ticker + '…';
  let r; try { r = await api('/options/' + encodeURIComponent(ticker)); } catch (e) { r = { ok: false, error: e.message }; }
  if (!r || !r.ok) {
    $('#optStatus').innerHTML = `<span class="bear">${esc((r && r.provider) || 'no provider')}</span>`;
    $('#optSummary').innerHTML = `<div class="card"><div class="bd" style="padding:16px"><b class="bear">Insufficient options data.</b> <span class="dim">${esc((r && r.error) || 'unavailable')}</span><div class="dim" style="margin-top:8px;font-size:12px">Set <span class="mono">OPTIONS_PROVIDER=pve</span> and <span class="mono">OPTIONS_API_KEY=</span>your <span class="mono">pve_live_…</span> key in <span class="mono">.env</span> on the server, then reload.</div></div></div>`;
    $('#optFeatures').innerHTML = ''; $('#optChain').innerHTML = '';
    return;
  }
  const sig = r.signal; const ch = r.chain; const fa = (ch && ch.fieldsAvailable) || {};
  $('#optStatus').innerHTML = `source <span class="mono">${esc(r.provider)}</span> · ${esc(r.ts ? hhmmss(new Date(r.ts).getTime()) : '')}`;

  // SECONDARY: PVE confirmation from the client's prediction-market signals (matched by ticker)
  const pve = [...state.signals.values()].find((s) => (s.ticker || '').toUpperCase() === ticker);
  let finalScore = sig.finalScore, tier = sig.tier, pveState = 'unavailable', pveScore = null;
  if (pve) {
    pveScore = pve.score;
    const c = optCombine({ optionsScore: sig.optionsScore, optionsDir: sig.dir, stockScore: sig.stockScore, stockDir: (sig.stock && sig.stock.dir) || 'neutral', predictionMarketScore: pve.score, predictionMarketDir: pve.dir, dataQuality: sig.dataQuality });
    finalScore = c.finalScore; tier = c.tier; pveState = c.pveState;
  }
  const availPill = (k, label) => `<span class="dim" title="${label}">${label}: <b class="${fa[k] ? 'bull' : 'bear'}">${fa[k] ? 'AVAILABLE' : 'UNAVAILABLE'}</b></span>`;
  const dcl = sig.dir === 'bull' ? 'bull' : sig.dir === 'bear' ? 'bear' : '';
  const a = sig.agg || {};
  const kv = (k, v) => `<div class="f"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  const gexTxt = isNum(a.gex) ? `<span class="${a.gex >= 0 ? 'bull' : 'bear'}">${a.gex >= 0 ? '+' : ''}${(a.gex / 1e6).toFixed(1)}M</span>` : '<span class="dim">unavailable (needs greeks+OI)</span>';
  $('#optSummary').innerHTML = `<div class="card"><div class="body" style="padding:16px">
    <div class="top" style="display:flex;align-items:center;gap:12px">
      <div><div class="tkr" style="font-size:20px">${esc(ticker)} <span class="dirbadge ${dcl === 'bull' ? 'b' : dcl === 'bear' ? 's' : 'n'}">${esc((sig.dir || 'neutral').toUpperCase())}</span></div>
      <div class="muted" style="font-size:12px">underlying ${isNum(ch.underlying && ch.underlying.price) ? '$' + ch.underlying.price.toFixed(2) : '—'} · data ${esc(sig.dataQualityStatus)} (${sig.dataQuality}%)</div></div>
      <div class="score" style="margin-left:auto;text-align:right"><div class="n ${dcl}" style="font-size:30px">${finalScore}</div><div class="l">${esc(tier)} · FINAL</div></div>
    </div>
    <div class="dl" style="margin-top:14px">
      ${kv('Options score', `<b>${sig.optionsScore}</b>`)} ${kv('Stock score', `<b>${sig.stockScore}</b>`)}
      ${kv('PVE confirmation', pveScore === null ? '<span class="dim">none</span>' : `${pveScore} <span class="dim">(${esc(pveState)})</span>`)} ${kv('Data quality', pct(sig.dataQuality / 100, 0))}
      ${kv('Call/Put vol', isNum(a.cpVolRatio) ? a.cpVolRatio.toFixed(2) : (a.cpVolRatio === Infinity ? '∞' : '—'))} ${kv('Vol/OI', isNum(a.volOIRatio) ? a.volOIRatio.toFixed(2) : '—')}
      ${kv('ATM IV', isNum(a.atmIV) ? (a.atmIV * 100).toFixed(0) + '%' : '—')} ${kv('GEX', gexTxt)}
      ${kv('Gamma flip', isNum(a.gammaFlip) ? '$' + a.gammaFlip : '—')} ${kv('Max pain', isNum(a.maxPain) ? '$' + a.maxPain : '—')}
      ${(sig.walls && (isNum(sig.walls.call) || isNum(sig.walls.put))) ? kv('Call/Put wall', `${isNum(sig.walls.call) ? '$' + sig.walls.call : '—'} / ${isNum(sig.walls.put) ? '$' + sig.walls.put : '—'}`) : ''}
      ${isNum(sig.ivRank) ? kv('IV rank', sig.ivRank.toFixed(0) + (isNum(sig.ivPercentile) ? ` <span class="dim">(pctl ${sig.ivPercentile.toFixed(0)})</span>` : '')) : ''}
    </div>
    <div class="cov" style="margin-top:12px;flex-wrap:wrap;gap:10px">${availPill('greeks', 'Greeks')} ${availPill('iv', 'IV')} ${availPill('oi', 'OI')} ${availPill('quotes', 'Quotes')} ${availPill('underlying', 'Underlying')} ${availPill('sweeps', 'Sweeps')}</div>
    <div class="disc" style="margin-top:12px">FINAL = options-weighted primary × data-quality × PVE-confirmation factor. Options/stock dominate; PVE only adjusts confidence and never reverses direction. Not a probability of profit. Not financial advice.</div>
  </div></div>`;

  // features table
  $('#optFeatures').innerHTML = tableHTML(['Feature', 'Avail', 'Dir', 'Strength', 'Weight', 'Value', 'Note'],
    (sig.features || []).map((f) => [esc(f.label), f.avail ? '<span class="bull">✓</span>' : '<span class="dim">—</span>', f.dir > 0 ? '<span class="bull">bull</span>' : f.dir < 0 ? '<span class="bear">bear</span>' : '<span class="dim">·</span>', num((f.strength * 100).toFixed(0) + '%'), num((f.weight * 100).toFixed(0) + '%'), num(isNum(f.value) ? (+f.value).toFixed(3) : '—'), `<span class="dim">${esc(f.note || '')}</span>`]),
    'No option features.');

  // chain table (top by volume)
  $('#optChain').innerHTML = tableHTML(['Type', 'Strike', 'Exp', 'Vol', 'OI', 'IV', 'Δ', 'Γ', 'Bid', 'Ask'],
    (ch.contracts || []).map((c) => [`<span class="${c.type === 'call' ? 'bull' : 'bear'}">${esc(c.type)}</span>`, num(c.strike), `<span class="dim">${esc(c.expiration || '')}</span>`, num(c.volume ?? '—'), num(c.openInterest ?? '—'), num(isNum(c.iv) ? (c.iv * 100).toFixed(0) + '%' : '—'), num(isNum(c.delta) ? c.delta.toFixed(2) : '—'), num(isNum(c.gamma) ? c.gamma.toFixed(3) : '—'), num(isNum(c.bid) ? c.bid.toFixed(2) : '—'), num(isNum(c.ask) ? c.ask.toFixed(2) : '—')]),
    'No contracts returned.');
}
function renderReplay() {
  const snaps = state.snapshots.slice().reverse();
  $('#rpMeta').textContent = `${snaps.length} captured snapshots · deterministic replay (no PVE call)`;
  const rows = snaps.map((s) => {
    let r = null; try { r = replaySignal(s.snapshot); } catch (e) { r = null; }
    const rep = r ? `${r.dir} · ${r.score} · ${r.tier}` : 'error';
    const match = r ? ((r.score === s.score && r.dir === s.dir) ? '<span class="bull">✓ identical</span>' : '<span class="bear">✗ differs</span>') : '<span class="bear">error</span>';
    return [num(hhmmss(s.ts)), `<b>${esc((s.ticker || s.slug || '').toUpperCase())}</b>`, `<span class="${s.dir === 'bull' ? 'bull' : 'bear'}">${s.dir}</span>`, num(s.score + ' · ' + (s.tier || '')), num(rep), match, `<span class="dim mono">${esc((s.snapshot && s.snapshot.engineVersion) || '')}</span>`];
  });
  $('#rpTable').innerHTML = tableHTML(['Time', 'Ticker', 'Dir', 'Stored', 'Replayed', 'Match', 'Engine'], rows, 'No snapshots captured yet — they record automatically as signals fire.');
}
async function renderHealth() {
  let mon = {}; try { mon = await api('/_monitor'); } catch (e) {}
  const c = state.classify || (mon && mon.classify) || {};
  const lastOk = (mon.logs || []).find((l) => !l.error && l.status === 200);
  const rows = [
    ['PVE connection', state.connErr ? `<span class="bear">${esc(state.connErr)}</span>` : (state.liveAvailable ? '<span class="bull">reachable</span>' : '<span class="warn">no key</span>')],
    ['Live key configured', state.liveAvailable ? '<span class="bull">yes</span>' : '<span class="bear">no — LIVE only, no demo</span>'],
    ['Engine version', `<span class="mono">${esc((mon && mon.engineVersion) || ENGINE_VERSION)}</span>`],
    ['Classifier version', `<span class="mono">${esc((mon && mon.classifierVersion) || '')}</span>`],
    ['Markets received', c && isNum(c.received) ? num(c.received) : '—'],
    ['US-equity accepted', c && isNum(c.accepted) ? `<span class="bull">${c.accepted}</span>` : '—'],
    ['Rejected (non-equity)', c && isNum(c.rejected) ? num(c.rejected) : '—'],
    ['Last successful request', lastOk ? `${hhmmss(new Date(lastOk.ts).getTime())} <span class="dim">(${esc(lastOk.endpoint)}, ${lastOk.latencyMs}ms)</span>` : '—'],
    ['Last scan', state.lastScan ? hhmmss(state.lastScan) : '—'],
    ['Live signals', num(state.signals.size)],
  ];
  $('#healthTable').innerHTML = tableHTML(['Metric', 'Value'], rows, 'No data.');
  const br = (c && c.byReason) ? Object.entries(c.byReason) : [];
  $('#healthReasons').innerHTML = tableHTML(['Rejection reason', 'Count'], br.map(([k, v]) => [esc(k), num(v)]), 'No rejections recorded (or no markets received yet).');
}

// ---- PVE Smart Data (Explorer) — display-only; never feeds the signal engine ----
async function renderExplorer() {
  const q = (($('#exSearch') && $('#exSearch').value) || '').trim();
  $('#exStatus').textContent = 'loading…';
  let r; try { r = await api('/explore/markets' + (q ? ('?q=' + encodeURIComponent(q)) : '')); } catch (e) { r = { ok: false, error: e.message }; }
  if (!r || !r.ok) {
    $('#exStatus').innerHTML = `<span class="bear">${esc((r && r.error) || 'unavailable')}</span>`;
    $('#exChips').innerHTML = ''; $('#exTable').innerHTML = `<div class="empty">${esc(connMsg('No PVE data available.'))}</div>`;
    return;
  }
  const meta = r.meta || {}; const counts = r.counts || {}; const byCat = r.byCategory || {};
  $('#exStatus').innerHTML = `source <span class="mono">PVE.TRADE</span> · ${r.ts ? hhmmss(new Date(r.ts).getTime()) : ''} · ${r.total} markets${q ? ` · "${esc(q)}"` : ''}`;
  const order = ['US_EQUITY', 'US_ETF', 'POLITICS', 'CRYPTO', 'SPORTS', 'WEATHER', 'OTHER', 'UNKNOWN'];
  const nonEmpty = order.filter((k) => counts[k] > 0);
  if (!state.ui.exCat || counts[state.ui.exCat] === undefined || (counts[state.ui.exCat] === 0 && nonEmpty.length)) state.ui.exCat = nonEmpty[0] || 'US_EQUITY';
  $('#exChips').innerHTML = order.map((k) => {
    const m = meta[k] || { label: k, emoji: '' }; const n = counts[k] || 0; const on = k === state.ui.exCat ? 'on' : '';
    return `<span class="chip ${on}" data-excat="${k}" ${n ? '' : 'style="opacity:.4"'}>${m.emoji || ''} ${esc(m.label || k)} <span class="dim">${n}</span></span>`;
  }).join('');
  $$('[data-excat]').forEach((c) => c.onclick = () => { state.ui.exCat = c.dataset.excat; renderExplorer(); });
  const cat = state.ui.exCat; const list = byCat[cat] || []; const m = meta[cat] || {};
  const badge = m.engine ? '<span class="bull">engine-eligible</span>' : '<span class="dim">explore only — excluded from signals</span>';
  $('#exCatTitle').innerHTML = `${m.emoji || ''} ${esc(m.label || cat)} · ${list.length} · ${badge}`;
  $('#exTable').innerHTML = tableHTML(['Ticker', 'Market', 'Implied prob', 'Contract vol', 'Liquidity', 'Ends', 'Source'],
    list.slice(0, 200).map((x) => [
      x.ticker ? `<b>${esc(x.ticker)}</b>` : '<span class="dim">—</span>',
      esc(x.title || x.slug),
      num(isNum(x.price) ? (x.price * 100).toFixed(1) + '%' : '—'),
      num(isNum(x.volume) ? fmt(x.volume) : '—'),
      num(isNum(x.liquidity) ? fmt(x.liquidity) : '—'),
      x.endDate ? `<span class="dim">${new Date(x.endDate).toISOString().slice(0, 10)}</span>` : '—',
      '<span class="dim mono">PVE.TRADE</span>',
    ]),
    `No ${esc(m.label || cat)} markets in this response.`);
}

async function renderMonitor() {
  const m = await api('/_monitor');
  const c = m.classify || {};
  const mm = $('#monMeta');
  if (mm) mm.innerHTML = `<span class="mono">engine ${esc(m.engineVersion || '')}</span> · <span class="mono">classifier ${esc(m.classifierVersion || '')}</span> · markets received ${isNum(c.received) ? c.received : '—'} · <span class="bull">accepted ${isNum(c.accepted) ? c.accepted : '—'}</span> · rejected ${isNum(c.rejected) ? c.rejected : '—'} · source ${m.live ? '<span class="bull">LIVE</span>' : '<span class="warn">NO KEY</span>'} ${state.connErr ? '· <span class="bear">' + esc(state.connErr) + '</span>' : ''}`;
  $('#monTable').innerHTML = tableHTML(['Endpoint', 'Status', 'Latency', 'Recs', 'Mode', 'Time'],
    (m.logs || []).map((l) => [`<span class="mono">${esc(l.endpoint)}</span>`, `<span class="st ${l.error ? 'err' : l.status === 200 ? 'ok' : 'warn'}">${l.error ? 'ERR' : l.status}</span>`, num(l.latencyMs + 'ms'), num(l.records), `<span class="dim">${l.mode}</span>`, num(hhmmss(new Date(l.ts).getTime()))]), 'No calls yet.');
  const sel = $('#monEndpoint'); const prev = sel.value;
  sel.innerHTML = (m.endpoints || []).map((e) => `<option>${esc(e)}</option>`).join('');
  if (prev && m.endpoints.includes(prev)) sel.value = prev; else if (m.endpoints[0]) state.ui.monEndpoint = m.endpoints[0];
  await renderInspect();
}
async function renderInspect() {
  const ep = $('#monEndpoint').value || state.ui.monEndpoint; if (!ep) { $('#monJson').textContent = 'no endpoint'; return; }
  const d = await api('/_inspect', { endpoint: ep });
  $('#monJson').textContent = JSON.stringify(state.ui.monView === 'normalized' ? (d.normalized ?? d) : (d.raw ?? d), null, 2);
}

// ---- API Configuration panel (status only — never displays/accepts secret values) ----
async function renderApiConfig() {
  let mon = {}, auth = {};
  try { mon = await api('/_monitor'); } catch (e) {}
  try { auth = await (await fetch('/auth/status')).json(); } catch (e) {}
  const op = mon.optionsProvider || {};
  const yn = (b) => b ? '<span class="bull">yes</span>' : '<span class="bear">no</span>';
  if ($('#apiMeta')) $('#apiMeta').textContent = `engine ${mon.engineVersion || ''} · classifier ${mon.classifierVersion || ''} · options ${mon.optionsEngineVersion || ''}`;
  $('#apiStatus').innerHTML = tableHTML(['Setting', 'Value'], [
    ['PVE base URL', `<span class="mono">${esc(mon.baseUrl || auth.baseUrl || '—')}</span>`],
    ['PVE_AGENT_KEY', mon.live ? '<span class="bull">SET (live)</span>' : '<span class="bear">NOT SET</span>'],
    ['PVE authenticated (this session)', yn(!!auth.authed)],
    ['Options provider', `<span class="mono">${esc(op.provider || 'null')}</span>`],
    ['OPTIONS_API_KEY', op.configured ? '<span class="bull">SET</span>' : '<span class="bear">NOT SET</span>'],
    ['Options base URL', `<span class="mono">${esc(op.baseUrl || '—')}</span>`],
    ['AI layer (OpenRouter)', (mon.ai && mon.ai.configured) ? `<span class="bull">configured</span> · <span class="mono">${esc(mon.ai.model || '')}</span>` : '<span class="bear">not configured</span>'],
  ], '—');
  const envRow = (k, desc, set) => [`<span class="mono">${k}</span>`, esc(desc), set === null ? '<span class="dim">—</span>' : (set ? '<span class="bull">set</span>' : '<span class="bear">not set</span>')];
  $('#apiEnv').innerHTML = tableHTML(['Variable', 'Purpose', 'Status'], [
    envRow('PVE_AGENT_KEY', 'PVE agent API key — prediction-market data & confirmation', !!mon.live),
    envRow('DASHBOARD_PASSWORD', 'Login password for this dashboard', null),
    envRow('OPTIONS_PROVIDER', 'Real options vendor: pve | null', !!(op.provider && op.provider !== 'null')),
    envRow('OPTIONS_API_KEY', 'Real options + stock data key — your pve_live_… key (server-side)', !!op.configured),
    envRow('OPENROUTER_API_KEY', 'Advisory AI layer (OpenRouter) — optional, server-side', !!(mon.ai && mon.ai.configured)),
    envRow('OPENROUTER_MODEL', 'AI model slug (e.g. openai/gpt-4o-mini)', !!(mon.ai && mon.ai.model)),
    envRow('OPTIONS_BASE_URL', 'Override vendor base URL (optional)', null),
    envRow('US_EQUITY_TICKERS', 'Extend allowed tickers (optional, comma-separated)', null),
  ], '—') + '<div class="dim" style="padding:8px 12px;font-size:11px">Add / remove on the server: <span class="mono">nano /opt/pve-signal-engine/.env</span> then <span class="mono">sudo systemctl restart pve</span>. Secret values are never shown here or sent to the browser.</div>';
  const eps = [
    ['GET', '/api/_monitor', null], ['GET', '/api/_classify', null], ['GET', '/auth/status', null],
    ['GET', '/api/me', null], ['GET', '/api/markets?limit=5', null], ['GET', '/api/flow', null],
    ['GET', '/api/flow/spikes', null], ['GET', '/api/flow/top-traders', null],
    ['GET', '/api/explore/markets?limit=5', null], ['GET', '/api/options/AAPL', null],
    ['GET', '/api/market/:slug', 'needs slug'], ['GET', '/api/prices?token_id=…', 'needs token_id'], ['GET', '/api/orderbook?token_id=…', 'needs token_id'],
  ];
  $('#apiEndpoints').innerHTML = tableHTML(['Method', 'Endpoint', 'Test', 'Result'],
    eps.map(([m, p, note], i) => [
      `<span class="mono">${m}</span>`, `<span class="mono">${esc(p)}</span>`,
      note ? `<span class="dim">${esc(note)}</span>` : `<button class="btn ghost" data-ep="${esc(p)}" data-i="${i}" style="padding:2px 8px">Test</button>`,
      `<span class="dim" id="epr_${i}">—</span>`,
    ]), '—');
  $$('[data-ep]').forEach((b) => b.onclick = async () => {
    const p = b.dataset.ep, i = b.dataset.i; const cell = $('#epr_' + i); cell.textContent = '…';
    const t = performance.now();
    try {
      const r = await fetch(p); const ms = Math.round(performance.now() - t);
      let ok; try { const j = await r.clone().json(); ok = (j.ok !== false); } catch { ok = r.ok; }
      cell.innerHTML = `<span class="${r.ok ? (ok ? 'bull' : 'warn') : 'bear'}">${r.status}</span> <span class="dim">${ms}ms</span>`;
    } catch (e) { cell.innerHTML = `<span class="bear">ERR</span> <span class="dim">${esc(e.message)}</span>`; }
  });
}

// ---- AI Analysis (advisory) — clearly separated from the deterministic Signal Score ----
async function runAiAnalysis() {
  const ticker = (($('#optTicker') && $('#optTicker').value) || '').trim().toUpperCase();
  if (!ticker) { $('#aiStatus').innerHTML = '<span class="warn">Enter a ticker in the box above first.</span>'; return; }
  $('#aiStatus').textContent = 'running multi-agent analysis…'; $('#aiOut').innerHTML = '';
  let r; try { r = await (await fetch('/api/ai/analyze/' + encodeURIComponent(ticker), { method: 'POST' })).json(); } catch (e) { r = { ok: false, error: e.message }; }
  if (!r || !r.ok) { $('#aiStatus').innerHTML = `<span class="bear">${esc((r && r.error) || 'AI unavailable')}</span>`; return; }
  const ai = r.ai || {}; const det = { score: ai.deterministicScore, dir: ai.deterministicDirection, tier: ai.deterministicTier };
  $('#aiStatus').innerHTML = `model <span class="mono">${esc(r.model || '—')}</span>${r.cached ? ' · cached' : ''}`;
  const chip = (v) => `<span class="${v === 'bullish' ? 'bull' : v === 'bearish' ? 'bear' : 'dim'}">${esc(v)}</span>`;
  const analyst = (name, a) => `<div class="card" style="margin:0"><div class="hd" style="padding:8px 12px"><h3 style="font-size:12px">${esc(name)}</h3><span style="margin-left:auto">${chip(a.view)} <span class="dim">${a.confidence != null ? a.confidence : '—'}</span></span></div><div class="bd" style="padding:8px 12px;font-size:12px">${(a.points || []).map((p) => '• ' + esc(p)).join('<br>') || '<span class="dim">—</span>'}</div></div>`;
  $('#aiOut').innerHTML = `
    <div class="card" style="margin:0 0 10px;border-color:#2a3550"><div class="bd" style="display:flex;gap:20px;flex-wrap:wrap;font-size:12.5px;padding:10px 14px">
      <div><div class="dim" style="font-size:10px;text-transform:uppercase">Deterministic signal (authority)</div><b>${det.score != null ? det.score : '—'}</b> · ${chip(det.dir === 'bull' ? 'bullish' : det.dir === 'bear' ? 'bearish' : 'neutral')} · ${esc(det.tier || '—')}</div>
      <div style="border-left:1px solid #2a3550;padding-left:20px"><div class="dim" style="font-size:10px;text-transform:uppercase">AI view (advisory)</div>${chip(ai.aiView)} · conf <b>${ai.aiConfidence != null ? ai.aiConfidence : '—'}</b></div>
    </div></div>
    <div class="row" style="gap:10px">${analyst('Flow', ai.analysts.flow)}${analyst('Positioning / GEX', ai.analysts.positioning)}${analyst('Technical', ai.analysts.technical)}${analyst('News', ai.analysts.news)}</div>
    <div class="row" style="gap:10px;margin-top:10px">
      <div class="card" style="flex:1;margin:0;border-color:#1f4a2f"><div class="hd" style="padding:8px 12px"><h3 style="font-size:12px;color:#3fb950">Bull case</h3></div><div class="bd" style="padding:8px 12px;font-size:12px">${esc(ai.bullCase.thesis)}<br>${(ai.bullCase.points || []).map((p) => '• ' + esc(p)).join('<br>')}</div></div>
      <div class="card" style="flex:1;margin:0;border-color:#5a1f1f"><div class="hd" style="padding:8px 12px"><h3 style="font-size:12px;color:#f85149">Bear case</h3></div><div class="bd" style="padding:8px 12px;font-size:12px">${esc(ai.bearCase.thesis)}<br>${(ai.bearCase.points || []).map((p) => '• ' + esc(p)).join('<br>')}</div></div>
    </div>
    <div class="card" style="margin-top:10px"><div class="hd" style="padding:8px 12px"><h3 style="font-size:12px">Risk review · <span class="${ai.riskReview.level === 'high' ? 'bear' : ai.riskReview.level === 'low' ? 'bull' : 'warn'}">${esc(ai.riskReview.level)}</span></h3></div><div class="bd" style="padding:8px 12px;font-size:12px">${(ai.riskReview.risks || []).map((p) => '• ' + esc(p)).join('<br>') || '<span class="dim">—</span>'}</div></div>
    <div class="card" style="margin-top:10px;border-color:#3a3a5a"><div class="hd" style="padding:8px 12px"><h3 style="font-size:12px">AI summary</h3></div><div class="bd" style="padding:8px 12px;font-size:12.5px">${esc(ai.summary.text)}</div></div>
    <div class="dim" style="font-size:11px;margin-top:8px">${esc(ai.disclaimer || 'AI analysis is advisory and does not affect the Signal Score.')}</div>`;
}

function renderSettings() {
  const w = cfg.weights;
  $('#weights').innerHTML = COMPONENTS.map((c) => `<div class="setrow"><div><label>${c.label}</label><div class="hint">${c.note}</div></div><input type="range" min="0" max="0.5" step="0.01" data-w="${c.key}" value="${w[c.key]}"><div class="num mono" id="wv_${c.key}">${(w[c.key] ?? 0).toFixed(2)}</div></div>`).join('');
  const eng = [
    ['minScore', 'Minimum Signal Score', 0, 100, 1, '%'],
    ['pollSec', 'Scan interval', 5, 120, 1, 's'],
    ['topK', 'Deep-scan top-K markets', 1, 20, 1, ''],
    ['epsilon', 'Neutral band (net tilt)', 0, 0.3, 0.01, ''],
    ['staleMin', 'Signal stale timeout', 1, 30, 1, 'min'],
    ['priceWindow', 'Price window (points)', 2, 24, 1, ''],
    ['cooldownMs', 'Flip cooldown', 0, 300000, 5000, 'ms'],
    ['flipMargin', 'Flip score margin', 0, 30, 1, ''],
    ['staleSnapshotMs', 'Stale-snapshot cutoff', 10000, 300000, 5000, 'ms'],
    ['featureStrengthThreshold', 'Research fire threshold', 0, 1, 0.01, ''],
  ];
  $('#engineSettings').innerHTML = eng.map(([k, lab, mn, mx, st, u]) => `<div class="setrow"><div><label>${lab}</label></div><input type="range" min="${mn}" max="${mx}" step="${st}" data-e="${k}" value="${cfg[k]}"><div class="num mono" id="ev_${k}">${cfg[k]}${u}</div></div>`).join('');
  updateWsum();
  $$('#weights input').forEach((i) => i.oninput = () => { cfg.weights[i.dataset.w] = Number(i.value); $('#wv_' + i.dataset.w).textContent = Number(i.value).toFixed(2); updateWsum(); });
  $$('#engineSettings input').forEach((i) => i.oninput = () => { const u = eng.find((e) => e[0] === i.dataset.e)[5]; cfg[i.dataset.e] = Number(i.value); $('#ev_' + i.dataset.e).textContent = i.value + u; });
}
function updateWsum() { const s = Object.values(cfg.weights).reduce((a, b) => a + b, 0); $('#wsum').textContent = `Σ ${s.toFixed(2)} → normalized to 1.00`; }

// ---------- detail modal ----------
function openDetail(id) {
  const sig = state.signals.get(id); if (!sig) return;
  const dc = dirClass(sig.dir); const sgn = sig.dir === 'bull' ? 1 : -1;
  const expl = sig.comps.map((c) => {
    if (!c.avail) return `<div style="color:var(--dim);margin:3px 0">‹no data› ${c.label}</div>`;
    if (c.dir === 0) return `<div class="muted" style="margin:3px 0">• ${c.label}: ${esc(c.note)} <span class="dim">(confirmation, no direction)</span></div>`;
    const agree = Math.sign(c.dir) === sgn;
    return `<div style="margin:3px 0;color:${agree ? 'var(--bull)' : 'var(--bear)'}">${agree ? '✓' : '✗'} ${c.label}: ${esc(c.note)}</div>`;
  }).join('');
  const bars = sig.comps.map((c) => {
    const val = c.avail ? c.dir * c.strength : 0; const w = clamp(Math.abs(val) * 50, 0, 50); const side = val >= 0 ? 'b' : 's';
    const col = side === 'b' ? 'linear-gradient(90deg,#1c8f78,var(--bull))' : 'linear-gradient(270deg,#a83b3b,var(--bear))';
    return `<div class="compbar"><div class="muted" style="font-size:12px">${c.label} <span class="dim">${(c.weight * 100).toFixed(0)}%${isNum(c.value) ? ' · v=' + (+c.value).toFixed(2) : ''}</span></div>
      <div class="track"><div class="mid"></div><div class="f" style="${side === 'b' ? 'left:50%' : 'right:50%'};width:${c.avail ? w : 0}%;background:${col}"></div></div>
      <div class="num mono">${c.avail ? (c.contribution >= 0 ? '+' : '') + (c.contribution * 100).toFixed(0) : '—'}</div></div>`;
  }).join('');
  const m = sig.market; const field = (k, v) => `<div class="f"><div class="k">${k}</div><div class="v">${v}</div></div>`;
  $('#sheet').innerHTML = `
    <div class="top">
      <div><div class="tkr" style="font-size:18px">${esc(tickerOf(sig).toUpperCase())} <span class="dirbadge ${dc}">${dirWord(sig.dir)}</span> <span class="dim">${esc(sig.assetType || '')}</span></div>
      <div class="muted" style="font-size:12px">${esc(sig.title)}</div></div>
      <div class="score" style="margin-left:auto;text-align:right"><div class="n ${dc === 'b' ? 'bull' : 'bear'}" style="font-size:30px">${sig.score}</div><div class="l">${esc(sig.tier || 'Signal')} · conf ${sig.confidence}%</div></div>
      <button class="x" id="closeModal">×</button>
    </div>
    <div class="body">
      <div class="dl" style="margin-bottom:16px">
        ${field('YES implied prob', pct(m.bullPrice, 1))} ${field('NO implied prob', pct(m.bearPrice, 1))}
        ${field('Net tilt', (sig.net * 100).toFixed(0) + '%')} ${field('Coverage', pct(sig.coverage, 0))}
        ${field('Data quality', esc(sig.quality) + (sig.qualityReasons && sig.qualityReasons.length ? ` <span class="dim">(${esc(sig.qualityReasons.join(', '))})</span>` : ''))}
        ${field('Contract volume', fmt(m.volume))} ${field('Token liquidity', fmt(m.liquidity))}
        ${field('Ends', m.endDate ? new Date(m.endDate).toISOString().slice(0, 10) : '—')}
        ${field('Generated', hhmmss(sig.ts_created))} ${field('Snapshot age', sig.asOf ? ago(sig.asOf) : '—')}
      </div>
      ${sig.diagnostics ? `<div class="eyebrow" style="margin-bottom:8px">Prediction-market flow anomaly</div>
      <div class="dl" style="margin-bottom:16px">
        ${field('Flow anomaly', pct(sig.diagnostics.flowAnomaly, 0))} ${field('Volume anomaly', pct(sig.diagnostics.volAnomaly, 0))}
        ${field('Flow acceleration', isNum(sig.diagnostics.flowAccel) ? (sig.diagnostics.flowAccel >= 0 ? '+' : '') + (sig.diagnostics.flowAccel * 100).toFixed(0) + '%' : '—')} ${field('Persistence', pct(sig.diagnostics.persistence, 0))}
        ${field('Regime', esc(sig.diagnostics.regime || '—'))} ${field('History samples', num(sig.diagnostics.samples || 0))}
      </div>` : ''}
      <div class="eyebrow" style="margin-bottom:8px">Component contributions ${(sig.proxies && sig.proxies.length) ? `<span class="dim" style="font-weight:400">· proxy metrics: ${esc(sig.proxies.join(', '))} (not real options data)</span>` : ''}</div>${bars}
      <div class="eyebrow" style="margin:16px 0 8px">Why this score</div>${expl}
      <div class="disc" style="margin-top:16px">Signal Score = |net tilt| × coverage, mapped to tier (${esc(sig.tier || '')}). It is a ranking/confidence score from combined <b>prediction-market</b> PVE.trade signals — <b>not</b> a probability of profit, and <b>not</b> real options-chain data (no strikes, Greeks, IV, OI, GEX). Not financial advice.</div>
    </div>`;
  $('#modal').classList.add('show');
  $('#closeModal').onclick = () => $('#modal').classList.remove('show');
}

// =====================================================================
//  WIRING
// =====================================================================
function setTab(t) {
  state.ui.tab = t;
  $$('.navbtn').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  $$('.page').forEach((p) => p.classList.toggle('active', p.dataset.page === t));
  if (t === 'monitor') renderMonitor();
  if (t === 'settings') { renderSettings(); renderApiConfig(); }
  if (t === 'markets') renderMarkets();
  if (t === 'research') renderResearch();
  if (t === 'backtest') renderBacktest();
  if (t === 'stocks') renderStocks();
  if (t === 'options') renderOptions();
  if (t === 'replay') renderReplay();
  if (t === 'health') renderHealth();
  if (t === 'explore') renderExplorer();
}
function wire() {
  $('#loginBtn').onclick = doLogin;
  $('#pw').onkeydown = (e) => { if (e.key === 'Enter') doLogin(); };
  $('#logoutBtn').onclick = doLogout;
  $('#maphX').onclick = () => { $('#maph').classList.remove('show'); localStorage.setItem('pve_maph', '1'); };
  if (!localStorage.getItem('pve_maph')) $('#maph').classList.add('show');
  $$('.navbtn').forEach((b) => b.onclick = () => setTab(b.dataset.tab));
  $$('[data-thr]').forEach((c) => c.onclick = () => { $$('[data-thr]').forEach((x) => x.classList.remove('on')); c.classList.add('on'); state.ui.thr = Number(c.dataset.thr); renderScanner(); });
  $$('[data-side]').forEach((c) => c.onclick = () => { const s = c.dataset.side; state.ui.sides.has(s) ? (state.ui.sides.delete(s), c.classList.remove('on')) : (state.ui.sides.add(s), c.classList.add('on')); renderScanner(); });
  $('#scanFilter').oninput = (e) => { state.ui.filter = e.target.value; renderScanner(); };
  $('#scanMinVol').oninput = (e) => { state.ui.minVol = Number(e.target.value) || 0; renderScanner(); };
  $('#mktSearch').oninput = renderMarkets; $('#mktStatus').onchange = renderMarkets;
  $$('[data-bt]').forEach((c) => c.onclick = () => { $$('[data-bt]').forEach((x) => x.classList.remove('on')); c.classList.add('on'); state.ui.btSplit = c.dataset.bt; renderBacktest(); });
  $$('[data-stk]').forEach((c) => c.onclick = () => { $$('[data-stk]').forEach((x) => x.classList.remove('on')); c.classList.add('on'); state.ui.stockMin = Number(c.dataset.stk); renderStocks(); });
  if ($('#optGo')) $('#optGo').onclick = () => renderOptions();
  if ($('#optTicker')) $('#optTicker').onkeydown = (e) => { if (e.key === 'Enter') renderOptions(); };
  if ($('#exGo')) $('#exGo').onclick = () => renderExplorer();
  if ($('#exSearch')) $('#exSearch').onkeydown = (e) => { if (e.key === 'Enter') renderExplorer(); };
  if ($('#aiRun')) $('#aiRun').onclick = () => runAiAnalysis();
  $('#histClear').onclick = () => { if (confirm('Clear all recorded signal history?')) { state.history = []; saveHistory(); renderHistory(); renderBacktest(); renderResearch(); } };
  $('#histExport').onclick = exportCsv;
  $('#monRefresh').onclick = renderMonitor;
  $('#monEndpoint').onchange = () => { state.ui.monEndpoint = $('#monEndpoint').value; renderInspect(); };
  $$('[data-view]').forEach((c) => c.onclick = () => { $$('[data-view]').forEach((x) => x.classList.remove('on')); c.classList.add('on'); state.ui.monView = c.dataset.view; renderInspect(); });
  $('#setSave').onclick = () => { saveCfg(); $('#setMsg').textContent = 'saved ✓'; setTimeout(() => $('#setMsg').textContent = '', 1500); restartLoop(); renderAll(); };
  if ($('#apiRefresh')) $('#apiRefresh').onclick = () => renderApiConfig();
  $('#setReset').onclick = () => { for (const k of Object.keys(cfg)) delete cfg[k]; Object.assign(cfg, { ...DEFAULT_CONFIG, ...APP_DEFAULTS, weights: { ...DEFAULT_CONFIG.weights } }); saveCfg(); renderSettings(); restartLoop(); renderAll(); };
  $('#modal').onclick = (e) => { if (e.target.id === 'modal') $('#modal').classList.remove('show'); };
  document.onkeydown = (e) => { if (e.key === 'Escape') $('#modal').classList.remove('show'); };
}
function exportCsv() {
  const cols = ['time', 'slug', 'title', 'dir', 'score', 'confidence', 'coverage', 'quality', 'entryPrice', 'mfe', 'mae', ...HORIZONS.map((h) => h + 'm_favPts'), ...HORIZONS.map((h) => h + 'm_win')];
  const lines = [cols.join(',')];
  for (const r of state.history) lines.push([new Date(r.ts).toISOString(), r.slug, '"' + String(r.title || '').replace(/"/g, '""') + '"', r.dir, r.score, r.confidence ?? '', (r.coverage || 0).toFixed(3), r.quality ?? '', r.entryPrice ?? '', (r.mfe || 0).toFixed(4), (r.mae || 0).toFixed(4), ...HORIZONS.map((h) => r.evals[h] && r.evals[h].done ? r.evals[h].favPts.toFixed(4) : ''), ...HORIZONS.map((h) => r.evals[h] && r.evals[h].done ? (r.evals[h].win ? 1 : 0) : '')].join(','));
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' })); a.download = 'pve_signal_history.csv'; a.click();
}
function restartLoop() { if (scanTimer) clearInterval(scanTimer); scanTimer = setInterval(scan, cfg.pollSec * 1000); }
let tick = null;
function start() {
  $('#login').style.display = 'none'; $('#app').style.display = 'grid';
  renderPills(); renderSettings(); scan(); restartLoop();
  if (tick) clearInterval(tick); tick = setInterval(() => { $('#scanTxt').textContent = state.lastScan ? hhmmss(state.lastScan) : '—'; }, 1000);
}
async function boot() { wire(); const s = await checkStatus(); if (s.authed) start(); else showLogin(); }
boot();
