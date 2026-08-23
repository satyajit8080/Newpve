// PVE.trade Signal Engine — backend proxy.
// Keeps the X-Agent-Key server-side, solves browser CORS, caches + rate-limits upstream,
// normalizes every response into one canonical shape, and logs calls for the monitor.
//
// The uploaded file is the BUILD BRIEF, not an API spec. The real PVE.trade agent API is a
// prediction-markets flow/intel API (markets, outcomes, flow, spikes, top-traders, prices,
// orderbook, osint) — it does NOT expose an equity option chain (strikes/expiry/greeks/OI).
// So nothing here invents an option chain. Signal components are computed only from data PVE
// actually returns; the "PCR"/"OI" pieces are honest ANALOGS (outcome pressure / liquidity)
// and are labelled as such in the UI.
//
// Endpoints observed from PVE docs (adjust ROUTES / ALIASES below if your account differs):
//   GET /me  /markets  /market/:slug  /prices  /orderbook  /flow  /flow/spikes  /flow/top-traders

import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { filterMarkets, classifyMarket, configFromEnv, categorizeMarkets, ASSET_CATEGORIES, CLASSIFIER_VERSION } from './classify.js';
import { ENGINE_VERSION } from './public/engine.js';
import { makeOptionsProvider, optionsProviderStatus } from './providers/options.js';
import { OpenRouterClient, configFromEnv as aiConfigFromEnv } from './providers/openrouter.js';
import { buildAiContext, runAnalysis } from './ai/agents.js';
import { safeTicker } from './ticker.js';
import { buildOptionsSignal, OPTIONS_ENGINE_VERSION } from './public/options-engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- tiny .env loader (no dependency) ----------------------------------------
(function loadEnv() {
  try {
    const p = path.join(__dirname, '.env');
    if (!fs.existsSync(p)) return;
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* ignore */ }
})();

const CONFIG = {
  BASE_URL: (process.env.PVE_BASE_URL || 'https://api.pve.trade/api/agent').replace(/\/+$/, ''),
  AGENT_KEY: process.env.PVE_AGENT_KEY || '',
  PASSWORD: process.env.DASHBOARD_PASSWORD || 'SatyajitDD7',
  PORT: Number(process.env.PORT || 4000),
  CACHE_TTL_MS: Number(process.env.CACHE_TTL_MS || 8000),
  MIN_UPSTREAM_INTERVAL_MS: Number(process.env.MIN_UPSTREAM_INTERVAL_MS || 1200),
  SESSION_TTL_MS: 1000 * 60 * 60 * 12,
  MONITOR_MAX: 250,
};

// =============================================================================
//  NORMALIZATION  — the single place to adjust field mapping.
//  Look at raw JSON in the API/Data Monitor tab; if a value is missing, add the
//  real field name to the matching alias list here.
// =============================================================================
const ALIASES = {
  marketsArray: ['markets', 'data', 'results', 'items', 'list'],
  slug: ['slug', 'id', 'marketId', 'market_id', 'ticker', 'symbol'],
  title: ['title', 'name', 'question', 'description'],
  status: ['status', 'state'],
  tags: ['tags', 'categories', 'category', 'tag'],
  volume: ['volume', 'vol', 'totalVolume', 'volume24h', 'volume_24h', 'volumeUsd'],
  liquidity: ['liquidity', 'depth', 'openInterest', 'oi', 'tvl', 'liquidityUsd'],
  endDate: ['endDate', 'end_date', 'closeTime', 'close_time', 'resolutionDate', 'expiry', 'expiration', 'endsAt'],
  outcomesArray: ['outcomes', 'tokens', 'markets', 'options'],
  tokenId: ['token_id', 'tokenId', 'id', 'clobTokenId', 'outcomeId'],
  outcomeName: ['name', 'outcome', 'label', 'title'],
  price: ['price', 'lastPrice', 'last', 'mid', 'probability', 'prob'],
  outVol: ['volume', 'vol', 'volume24h', 'size'],
  // flow summary
  netFlow: ['netFlow', 'net', 'net_flow', 'netVolume', 'delta'],
  buyVol: ['buyVolume', 'buy', 'bought', 'buy_volume', 'callVolume', 'yesVolume', 'inflow'],
  sellVol: ['sellVolume', 'sell', 'sold', 'sell_volume', 'putVolume', 'noVolume', 'outflow'],
  sentiment: ['sentiment', 'bias', 'smartMoney', 'smart_money', 'score', 'signal'],
  bullish: ['bullish', 'bullishCount', 'bulls', 'callCount', 'yesCount'],
  bearish: ['bearish', 'bearishCount', 'bears', 'putCount', 'noCount'],
  hourly: ['hourlyActivity', 'hourly', 'byHour', 'activityByHour'],
  // spikes
  spikesArray: ['spikes', 'data', 'results', 'items'],
  direction: ['direction', 'side', 'dir', 'sentiment', 'type'],
  magnitude: ['magnitude', 'zscore', 'z', 'ratio', 'multiplier', 'spike', 'strength', 'score'],
  ts: ['ts', 'time', 'timestamp', 'createdAt', 'created_at', 'date'],
  // traders
  tradersArray: ['traders', 'topTraders', 'data', 'results', 'leaderboard', 'items'],
  traderName: ['name', 'agent', 'username', 'handle', 'trader'],
  tradeCount: ['count', 'trades', 'tradeCount', 'numTrades'],
  pnl: ['pnl', 'profit', 'realizedPnl', 'return', 'roi'],
  // prices
  pricesArray: ['prices', 'data', 'history', 'points', 'candles', 'series'],
  pricePoint: ['price', 'p', 'close', 'value', 'probability'],
  priceT: ['t', 'time', 'timestamp', 'date', 'ts'],
  // orderbook
  bids: ['bids', 'buy', 'buys', 'bidLevels'],
  asks: ['asks', 'sell', 'sells', 'askLevels'],
  // account
  balance: ['balance', 'cash', 'virtualBalance', 'usd', 'buyingPower'],
  agentName: ['name', 'agent', 'username', 'handle'],
};

const pick = (o, keys, d = null) => {
  if (!o || typeof o !== 'object') return d;
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return d;
};
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const firstArray = (raw, keys = []) => {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    for (const k of keys) if (Array.isArray(raw[k])) return raw[k];
    for (const k of Object.keys(raw)) if (Array.isArray(raw[k])) return raw[k];
  }
  return [];
};
const dirSign = (v) => {
  if (typeof v === 'number') return v > 0 ? 1 : v < 0 ? -1 : 0;
  const s = String(v || '').toLowerCase();
  if (/buy|bull|up|yes|long|call|positive/.test(s)) return 1;
  if (/sell|bear|down|no|short|put|negative/.test(s)) return -1;
  return 0;
};
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

function normOutcome(o) {
  let p = num(pick(o, ALIASES.price));
  if (p !== null && p > 1.5) p = p / 100; // some feeds give cents/percent
  return { tokenId: pick(o, ALIASES.tokenId), name: pick(o, ALIASES.outcomeName, ''), price: p, volume: num(pick(o, ALIASES.outVol)) };
}
function normMarket(m) {
  const outs = firstArray(m, ALIASES.outcomesArray).map(normOutcome).filter((x) => x.tokenId || x.name);
  let tags = pick(m, ALIASES.tags, []);
  if (typeof tags === 'string') tags = [tags];
  return {
    slug: pick(m, ALIASES.slug),
    title: pick(m, ALIASES.title, ''),
    status: pick(m, ALIASES.status, ''),
    tags: Array.isArray(tags) ? tags : [],
    volume: num(pick(m, ALIASES.volume)),
    liquidity: num(pick(m, ALIASES.liquidity)),
    endDate: pick(m, ALIASES.endDate),
    outcomes: outs,
  };
}
const N = {
  me: (raw) => ({ name: pick(raw, ALIASES.agentName, 'agent'), balance: num(pick(raw, ALIASES.balance)), stats: raw?.stats || null }),
  markets: (raw) => ({ markets: firstArray(raw, ALIASES.marketsArray).map(normMarket).filter((x) => x.slug) }),
  market: (raw) => normMarket(raw?.market || raw?.data || raw),
  flow: (raw) => {
    const f = raw?.flow || raw?.data || raw || {};
    let sent = num(pick(f, ALIASES.sentiment));
    if (sent !== null && Math.abs(sent) > 1.5) sent = clamp(sent / 100, -1, 1);
    return {
      netFlow: num(pick(f, ALIASES.netFlow)),
      buyVol: num(pick(f, ALIASES.buyVol)),
      sellVol: num(pick(f, ALIASES.sellVol)),
      sentiment: sent,
      bullish: num(pick(f, ALIASES.bullish)),
      bearish: num(pick(f, ALIASES.bearish)),
      hourly: firstArray(f, ALIASES.hourly),
    };
  },
  spikes: (raw) => ({
    spikes: firstArray(raw, ALIASES.spikesArray).map((s) => ({
      slug: pick(s, ALIASES.slug),
      title: pick(s, ALIASES.title, ''),
      tokenId: pick(s, ALIASES.tokenId),
      direction: dirSign(pick(s, ALIASES.direction)),
      magnitude: num(pick(s, ALIASES.magnitude)),
      volume: num(pick(s, ALIASES.volume ?? [])) ?? num(pick(s, ['volume', 'vol'])),
      price: num(pick(s, ALIASES.price)),
      ts: pick(s, ALIASES.ts),
    })),
  }),
  traders: (raw) => ({
    traders: firstArray(raw, ALIASES.tradersArray).map((t) => ({
      name: pick(t, ALIASES.traderName, '—'),
      volume: num(pick(t, ALIASES.volume)),
      count: num(pick(t, ALIASES.tradeCount)),
      pnl: num(pick(t, ALIASES.pnl)),
      direction: dirSign(pick(t, ALIASES.direction)),
      slug: pick(t, ALIASES.slug),
    })),
  }),
  prices: (raw) => {
    const arr = firstArray(raw, ALIASES.pricesArray);
    const series = arr.map((pt) => {
      if (Array.isArray(pt)) return { t: num(pt[0]), price: num(pt[1]) };
      let p = num(pick(pt, ALIASES.pricePoint));
      if (p !== null && p > 1.5) p = p / 100;
      return { t: pick(pt, ALIASES.priceT), price: p };
    }).filter((x) => x.price !== null);
    return { series };
  },
  orderbook: (raw) => {
    const ob = raw?.orderbook || raw?.data || raw || {};
    const level = (l) => Array.isArray(l) ? { price: num(l[0]), size: num(l[1]) } : { price: num(pick(l, ['price', 'p'])), size: num(pick(l, ['size', 'amount', 'quantity', 'qty'])) };
    const bids = firstArray(ob, ALIASES.bids).map(level).filter((x) => x.price !== null);
    const asks = firstArray(ob, ALIASES.asks).map(level).filter((x) => x.price !== null);
    const bidDepth = bids.reduce((a, b) => a + (b.size || 0), 0);
    const askDepth = asks.reduce((a, b) => a + (b.size || 0), 0);
    const tot = bidDepth + askDepth;
    const mid = bids[0] && asks[0] ? (bids[0].price + asks[0].price) / 2 : (bids[0]?.price ?? asks[0]?.price ?? null);
    return { bids, asks, bidDepth, askDepth, imbalance: tot ? (bidDepth - askDepth) / tot : null, mid };
  },
};

function safeNorm(fn, raw) { try { return fn(raw); } catch (e) { return { raw, _normError: e.message }; } }
function recCount(n) {
  if (!n) return 0;
  if (Array.isArray(n.markets)) return n.markets.length;
  if (Array.isArray(n.spikes)) return n.spikes.length;
  if (Array.isArray(n.traders)) return n.traders.length;
  if (Array.isArray(n.series)) return n.series.length;
  return 1;
}


// =============================================================================
//  UPSTREAM CALLER  — cache + rate-limit + monitor
// =============================================================================
const cache = new Map();
const lastUpstream = new Map();
const monitor = [];
const lastResponse = new Map();
function logMonitor(e) { monitor.unshift(e); if (monitor.length > CONFIG.MONITOR_MAX) monitor.length = CONFIG.MONITOR_MAX; }

async function callPVE({ endpointKey, pathq, params, normalizer, mode }) {
  const qs = new URLSearchParams(params || {}).toString();
  const key = mode + '|' + endpointKey + (qs ? '?' + qs : '');
  const now = Date.now();

  const c = cache.get(key);
  if (c && now - c.ts < CONFIG.CACHE_TTL_MS) {
    const payload = { ...c.payload, meta: { ...c.payload.meta, cached: true } };
    lastResponse.set(endpointKey, payload);
    return payload;
  }
  const last = lastUpstream.get(key) || 0;
  if (c && now - last < CONFIG.MIN_UPSTREAM_INTERVAL_MS) {
    return { ...c.payload, meta: { ...c.payload.meta, cached: true, rateLimited: true } };
  }

  if (!CONFIG.AGENT_KEY) {
    const payload = { ok: false, error: 'PVE_AGENT_KEY not set on server. Add it to .env and restart the server.', raw: null, normalized: null, meta: { endpoint: endpointKey, mode: 'live', status: 0, latencyMs: 0, records: 0, ts: new Date(now).toISOString(), cached: false } };
    lastResponse.set(endpointKey, payload);
    logMonitor({ endpoint: endpointKey, params: params || {}, status: 0, latencyMs: 0, records: 0, ts: payload.meta.ts, mode: 'live', error: 'no key' });
    return payload;
  }

  const url = CONFIG.BASE_URL + pathq + (qs ? '?' + qs : '');
  const t0 = Date.now();
  let status = 0, raw = null, err = null;
  try {
    const r = await fetch(url, { headers: { 'X-Agent-Key': CONFIG.AGENT_KEY, Accept: 'application/json' } });
    status = r.status;
    const text = await r.text();
    try { raw = text ? JSON.parse(text) : null; } catch { raw = { _nonJson: text ? text.slice(0, 2000) : '' }; }
    if (!r.ok) err = 'HTTP ' + status + (raw && (raw.error || raw.message) ? ' — ' + (raw.error || raw.message) : '');
  } catch (e) { err = e.message; }
  const latencyMs = Date.now() - t0;
  lastUpstream.set(key, Date.now());
  const normalized = err ? null : safeNorm(normalizer, raw);
  const payload = { ok: !err, error: err || undefined, raw, normalized, meta: { endpoint: endpointKey, mode: 'live', status, latencyMs, records: normalized ? recCount(normalized) : 0, ts: new Date().toISOString(), cached: false } };
  if (!err) cache.set(key, { ts: Date.now(), payload });
  lastResponse.set(endpointKey, payload);
  logMonitor({ endpoint: endpointKey, params: params || {}, status, latencyMs, records: payload.meta.records, ts: payload.meta.ts, mode: 'live', error: err || undefined });
  return payload;
}

// =============================================================================
//  AUTH  (basic gate for a self-hosted single-user tool — change the password;
//  this is not hardened multi-user auth)
// =============================================================================
const sessions = new Map();
function getCookie(req, name) {
  const h = req.headers.cookie || '';
  for (const part of h.split(';')) { const [k, ...v] = part.trim().split('='); if (k === name) return decodeURIComponent(v.join('=')); }
  return null;
}
function safeEq(a, b) { const ab = Buffer.from(String(a)); const bb = Buffer.from(String(b)); if (ab.length !== bb.length) return false; try { return crypto.timingSafeEqual(ab, bb); } catch { return false; } }
function authed(req) { const t = getCookie(req, 'pve_sess'); if (!t) return false; const exp = sessions.get(t); if (!exp || exp < Date.now()) { sessions.delete(t); return false; } return true; }
function requireAuth(req, res, next) { if (authed(req)) return next(); res.status(401).json({ error: 'unauthorized' }); }
function resolveMode() { return 'live'; } // demo mode removed — always live

// =============================================================================
//  APP
// =============================================================================
const app = express();
app.use(express.json({ limit: '256kb' }));

app.post('/auth/login', (req, res) => {
  if (!safeEq(req.body?.password || '', CONFIG.PASSWORD)) return res.status(403).json({ error: 'wrong password' });
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, Date.now() + CONFIG.SESSION_TTL_MS);
  res.setHeader('Set-Cookie', `pve_sess=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(CONFIG.SESSION_TTL_MS / 1000)}`);
  res.json({ ok: true, live: !!CONFIG.AGENT_KEY });
});
app.post('/auth/logout', (req, res) => { const t = getCookie(req, 'pve_sess'); if (t) sessions.delete(t); res.setHeader('Set-Cookie', 'pve_sess=; HttpOnly; Path=/; Max-Age=0'); res.json({ ok: true }); });
app.get('/auth/status', (req, res) => res.json({ authed: authed(req), live: !!CONFIG.AGENT_KEY, baseUrl: CONFIG.BASE_URL }));

const R = [
  { route: '/api/me', key: 'me', pathq: '/me', norm: N.me, params: () => ({}) },
  { route: '/api/markets', key: 'markets', pathq: '/markets', norm: N.markets, params: (q) => clean({ q: q.q, tag: q.tag, limit: q.limit, offset: q.offset, status: q.status }) },
  { route: '/api/market/:slug', key: 'market', pathq: null, norm: N.market, params: (q, p) => ({ slug: p.slug }) },
  { route: '/api/prices', key: 'prices', pathq: '/prices', norm: N.prices, params: (q) => clean({ token_id: q.token_id, interval: q.interval || '1h' }) },
  { route: '/api/orderbook', key: 'orderbook', pathq: '/orderbook', norm: N.orderbook, params: (q) => clean({ token_id: q.token_id }) },
  { route: '/api/flow', key: 'flow', pathq: '/flow', norm: N.flow, params: () => ({}) },
  { route: '/api/flow/spikes', key: 'flow/spikes', pathq: '/flow/spikes', norm: N.spikes, params: () => ({}) },
  { route: '/api/flow/top-traders', key: 'flow/top-traders', pathq: '/flow/top-traders', norm: N.traders, params: (q) => clean({ limit: q.limit || 20, sortBy: q.sortBy || 'volume' }) },
];
function clean(o) { const r = {}; for (const k in o) if (o[k] !== undefined && o[k] !== null && o[k] !== '') r[k] = o[k]; return r; }

// ---- US-equity classification gate (server-side; crypto/politics/sports/etc excluded here) ----
const CLASSIFY_CFG = configFromEnv(process.env);
let allowedSlugs = new Set();          // slugs that passed the US-equity filter on the last markets fetch
let lastClassify = { stats: null, decisions: [] };

for (const r of R) {
  app.get(r.route, requireAuth, async (req, res) => {
    const mode = resolveMode(req);
    const params = r.params(req.query, req.params);
    const pathq = r.pathq || ('/market/' + encodeURIComponent(req.params.slug));
    const payload = await callPVE({ endpointKey: r.key, pathq, params, normalizer: r.norm, mode });

    // Filter to US equities/ETFs BEFORE anything downstream sees the data. No fabrication on failure.
    if (payload.ok && payload.normalized) {
      if (r.key === 'markets' && Array.isArray(payload.normalized.markets)) {
        const { allowed, rejected, stats, decisions } = filterMarkets(payload.normalized.markets, CLASSIFY_CFG);
        payload.normalized.markets = allowed;
        payload.meta.classify = stats;
        allowedSlugs = new Set(allowed.map((m) => m.slug));
        lastClassify = { stats, decisions, rejected };
      } else if (r.key === 'market' && payload.normalized.slug) {
        const d = classifyMarket(payload.normalized, CLASSIFY_CFG);
        payload.normalized.asset_type = d.asset_type; payload.normalized.classification = d;
        if (d.classification !== 'ALLOWED') { payload.normalized = null; payload.ok = false; payload.error = `Excluded by US-equity filter: ${d.reason}`; }
      }
      // NOTE: /flow/spikes and /flow/top-traders are returned RAW (all PVE markets) for the PVE Explorer.
      // The signal engine only scores the FILTERED /api/markets list and matches spikes/traders by slug,
      // so non-US flow can never create a US signal. Do not filter them here.
    }
    res.json(payload);
  });
}

// Classifier debug: why each market from the last /markets fetch was kept or dropped.
app.get('/api/_classify', requireAuth, (req, res) => res.json({
  classifierVersion: CLASSIFIER_VERSION, engineVersion: ENGINE_VERSION,
  stats: lastClassify.stats, decisions: lastClassify.decisions || [], rejected: lastClassify.rejected || [],
}));

// ---- PVE DATA EXPLORER (display-only; UNFILTERED + categorized). Never feeds the signal engine. ----
// Supports search via ?q= and the usual tag/limit/status passthrough. Returns markets grouped by asset_type.
app.get('/api/explore/markets', requireAuth, async (req, res) => {
  const payload = await callPVE({ endpointKey: 'markets', pathq: '/markets', params: clean({ q: req.query.q, tag: req.query.tag, limit: req.query.limit || 100, status: req.query.status }), normalizer: N.markets, mode: resolveMode(req) });
  if (!payload.ok || !payload.normalized) return res.json({ ok: false, source: 'PVE.TRADE', error: payload.error || 'PVE data unavailable', categories: null });
  const cat = categorizeMarkets(payload.normalized.markets || [], CLASSIFY_CFG);
  res.json({ ok: true, source: 'PVE.TRADE', ts: payload.meta ? payload.meta.ts : new Date().toISOString(), meta: ASSET_CATEGORIES, ...cat });
});

// ---- REAL options + stock (PRIMARY). Provider selected via env; key stays server-side. ----
const OPT_PROVIDER = makeOptionsProvider(process.env);
const optCache = new Map(); // ticker -> { agg, prices:[] } for OI/IV-change + stock momentum (prior snapshots only)
const AI = { cfg: aiConfigFromEnv(process.env), client: new OpenRouterClient(aiConfigFromEnv(process.env)) };
const aiCache = new Map(); // ticker -> { ts, payload } advisory AI results (short TTL)
// Optional lightweight persistence of AI runs (OFF by default). Never stores keys/prompts/secrets.
const AI_PERSIST = process.env.AI_PERSIST === 'true';
const AI_LOG_DIR = process.env.AI_LOG_DIR || path.join(__dirname, 'ai-runs');
async function persistAiRun(ticker, rec) {
  if (!AI_PERSIST) return;
  try { await fs.promises.mkdir(AI_LOG_DIR, { recursive: true }); await fs.promises.appendFile(path.join(AI_LOG_DIR, `${ticker}.jsonl`), JSON.stringify(rec) + '\n'); } catch (e) { /* best-effort; never breaks the response */ }
}

function isNumS(x) { return typeof x === 'number' && Number.isFinite(x); }

// Shared: build the deterministic options signal for a ticker (used by /api/options and /api/ai).
async function buildTickerSignal(ticker) {
  if (OPT_PROVIDER.name === 'null') return { ok: false, error: OPT_PROVIDER.reason || 'No options provider configured', signal: null, chain: null };
  const c = await OPT_PROVIDER.getChain(ticker, { limit: 250 });
  const chain = c.chain;
  try { const u = await OPT_PROVIDER.getUnderlying(ticker); if (u && u.underlying && u.underlying.available) { chain.underlying = { ...chain.underlying, ...u.underlying, available: true }; chain.fieldsAvailable.underlying = true; } } catch (e) { /* underlying optional */ }
  const prev = optCache.get(ticker) || {};
  const hist = Array.isArray(prev.prices) ? prev.prices : [];
  const sig = buildOptionsSignal(chain, { prevAgg: prev.agg || null, underlyingHist: hist }, {});
  if (OPT_PROVIDER.name === 'pve') {
    try { const g = await OPT_PROVIDER.getGex(ticker); if (g && g.available) { if (isNumS(g.net_gex)) sig.agg.gex = g.net_gex; if (isNumS(g.gamma_flip)) sig.agg.gammaFlip = g.gamma_flip; sig.walls = { call: g.call_wall, put: g.put_wall }; sig.gexSource = 'pve'; } } catch (e) { /* gex optional */ }
    try { const iv = await OPT_PROVIDER.getIvRank(ticker); if (iv && iv.available) { sig.ivRank = iv.iv_rank; sig.ivPercentile = iv.iv_percentile; } } catch (e) { /* iv rank optional */ }
  }
  if (isNumS(chain.underlying && chain.underlying.price)) optCache.set(ticker, { agg: sig.agg, prices: [...hist, chain.underlying.price].slice(-30) });
  return { ok: true, signal: sig, chain };
}

app.get('/api/options/:ticker', requireAuth, async (req, res) => {
  const ticker = safeTicker(req.params.ticker);
  if (!ticker) return res.json({ ok: false, error: 'Invalid ticker', provider: OPT_PROVIDER.name, normalized: null });
  if (OPT_PROVIDER.name === 'null') {
    return res.json({ ok: false, provider: 'null', error: OPT_PROVIDER.reason || 'Insufficient options data — no options provider configured (set OPTIONS_PROVIDER + OPTIONS_API_KEY)', normalized: null });
  }
  try {
    const built = await buildTickerSignal(ticker);
    const sig = built.signal; const chain = built.chain;
    const contracts = (chain.contracts || []).slice().sort((a, b) => (b.volume || 0) - (a.volume || 0)).slice(0, 60);
    res.json({ ok: true, provider: OPT_PROVIDER.name, ts: new Date().toISOString(), signal: sig, chain: { ticker, underlying: chain.underlying, fieldsAvailable: chain.fieldsAvailable, contracts } });
  } catch (e) {
    res.json({ ok: false, provider: OPT_PROVIDER.name, error: e.message, normalized: null }); // 403/paywall surfaces here; no fabrication
  }
});

// ---- ADVISORY AI layer (OpenRouter). On-demand only. Never alters the deterministic signal. ----
app.post('/api/ai/analyze/:ticker', requireAuth, async (req, res) => {
  const ticker = safeTicker(req.params.ticker);
  if (!ticker) return res.json({ ok: false, error: 'Invalid ticker' });
  if (!AI.client.available || !AI.cfg.enabled) return res.json({ ok: false, error: 'AI layer not configured (set OPENROUTER_API_KEY)', aiEnabled: false });
  // cache
  const hit = aiCache.get(ticker);
  if (hit && (Date.now() - hit.ts) < AI.cfg.cacheTtlMs) return res.json({ ok: true, cached: true, ...hit.payload });
  let built;
  try { built = await buildTickerSignal(ticker); } catch (e) { return res.json({ ok: false, error: 'options data error: ' + e.message }); }
  if (!built.ok || !built.signal) return res.json({ ok: false, error: built.error || 'no options data for ticker' });
  const sig = built.signal;
  // gather real extras for AI context (no fabrication; each optional)
  const extras = { ticker };
  try { if (OPT_PROVIDER.name === 'pve' && OPT_PROVIDER.getNetPremium) { const np = await OPT_PROVIDER.getNetPremium(ticker); if (np && np.available) extras.netPremium = np; } } catch (e) {}
  if (built.chain && built.chain.flow && built.chain.flow.largeTrades) extras.sweeps = built.chain.flow.largeTrades;
  const context = buildAiContext(sig, extras);
  const split = AI.cfg.models.analyst !== AI.cfg.models.manager;   // single call when identical → no extra cost
  const llm = (messages, o = {}) => AI.client.chat({ messages, model: (AI.cfg.models[o.role] || AI.cfg.model), reasoning: !!(AI.cfg.reasoning && AI.cfg.reasoning[o.role]), responseFormat: AI.cfg.structured ? { type: 'json_object' } : undefined });
  const r = await runAnalysis({ signal: sig, context, extras, split, llm });
  if (!r.ok) { await persistAiRun(ticker, { ts: new Date().toISOString(), ticker, model: r.model || AI.cfg.model, deterministic: { finalScore: sig.finalScore, dir: sig.dir, tier: sig.tier }, error: r.error || 'AI analysis failed' }); return res.json({ ok: false, error: r.error || 'AI analysis failed', signal: publicSignal(sig) }); }
  const payload = { provider: OPT_PROVIDER.name, model: r.model, ts: new Date().toISOString(), signal: publicSignal(sig), ai: r.ai };
  aiCache.set(ticker, { ts: Date.now(), payload });
  await persistAiRun(ticker, { ts: payload.ts, ticker, model: r.model, deterministic: { finalScore: sig.finalScore, dir: sig.dir, tier: sig.tier }, aiView: r.ai.aiView, aiConfidence: r.ai.aiConfidence });
  res.json({ ok: true, cached: false, ...payload });
});

// AI-run history (only when AI_PERSIST=true). Read-only; never feeds scoring/backtest.
app.get('/api/ai/history/:ticker', requireAuth, async (req, res) => {
  const ticker = safeTicker(req.params.ticker);
  if (!ticker) return res.json({ ok: false, error: 'Invalid ticker' });
  if (!AI_PERSIST) return res.json({ ok: true, enabled: false, runs: [] });
  try {
    const txt = await fs.promises.readFile(path.join(AI_LOG_DIR, `${ticker}.jsonl`), 'utf8');
    const runs = txt.split('\n').filter(Boolean).slice(-50).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
    res.json({ ok: true, enabled: true, runs });
  } catch (e) { res.json({ ok: true, enabled: true, runs: [] }); }
});
// compact, safe view of the deterministic signal for the AI response (authority fields intact)
function publicSignal(sig) {
  return { ticker: sig.ticker, finalScore: sig.finalScore, dir: sig.dir, tier: sig.tier, optionsScore: sig.optionsScore, stockScore: sig.stockScore, dataQualityStatus: sig.dataQualityStatus, dataQuality: sig.dataQuality, gexSource: sig.gexSource, ivRank: sig.ivRank, walls: sig.walls, agg: sig.agg ? { gex: sig.agg.gex, gammaFlip: sig.agg.gammaFlip, maxPain: sig.agg.maxPain } : null };
}

app.get('/api/_monitor', requireAuth, (req, res) => res.json({
  logs: monitor, endpoints: [...lastResponse.keys()], live: !!CONFIG.AGENT_KEY, baseUrl: CONFIG.BASE_URL,
  engineVersion: ENGINE_VERSION, classifierVersion: CLASSIFIER_VERSION, optionsEngineVersion: OPTIONS_ENGINE_VERSION,
  optionsProvider: optionsProviderStatus(process.env), ai: { enabled: AI.cfg.enabled, configured: AI.client.available, model: AI.cfg.model }, classify: lastClassify.stats,
}));
app.get('/api/_inspect', requireAuth, (req, res) => res.json(lastResponse.get(req.query.endpoint) || { error: 'no data captured for ' + req.query.endpoint }));

app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(CONFIG.PORT, () => {
  console.log(`\n  PVE Signal Engine → http://localhost:${CONFIG.PORT}`);
  console.log(`  ${CONFIG.AGENT_KEY ? 'Live data (PVE_AGENT_KEY set)' : 'WARNING: PVE_AGENT_KEY not set — all endpoints will error until you add it to .env'}`);
  console.log(`  Password: ${CONFIG.PASSWORD === 'SatyajitDD7' ? 'SatyajitDD7 (default — change DASHBOARD_PASSWORD in .env)' : '[custom]'}\n`);
});
