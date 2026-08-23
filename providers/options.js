// @ts-check
/*
 * providers/options.js — options/stock provider selection.
 * PVE.trade v1 (providers/pve.js) is the real data source. Polygon was removed: PVE v1 already
 * provides the chain+Greeks+IV+OI (and additionally real GEX, sweeps, IV-rank) that Polygon supplied.
 * NullOptionsProvider is the honest fallback when no provider/key is configured.
 */
import { PveOptionsProvider } from './pve.js';

export class NullOptionsProvider {
  constructor(reason = 'No options provider configured (set OPTIONS_PROVIDER=pve + OPTIONS_API_KEY)') { this.name = 'null'; this.reason = reason; }
  async getChain(ticker) { return { available: false, error: this.reason, chain: { ticker, asOf: new Date().toISOString(), underlying: { available: false }, contracts: [], fieldsAvailable: { chain: false }, flow: { available: false, largeTrades: [] } } }; }
  async getUnderlying() { return { available: false, error: this.reason }; }
}

/** Build the options provider from env. Supported: pve | null. */
export function makeOptionsProvider(env = {}) {
  const name = (env.OPTIONS_PROVIDER || 'null').toLowerCase();
  const apiKey = env.OPTIONS_API_KEY;
  const baseUrl = env.OPTIONS_BASE_URL;
  if (name === 'pve' && apiKey) return new PveOptionsProvider({ apiKey, baseUrl });
  if (name !== 'null' && !apiKey) return new NullOptionsProvider(`OPTIONS_PROVIDER=${name} set but OPTIONS_API_KEY missing`);
  if (name !== 'null' && name !== 'pve') return new NullOptionsProvider(`Unknown OPTIONS_PROVIDER='${name}' (supported: pve). Set OPTIONS_PROVIDER=null to disable.`);
  return new NullOptionsProvider();
}

export function optionsProviderStatus(env = {}) {
  const name = (env.OPTIONS_PROVIDER || 'null').toLowerCase();
  const base = name === 'pve' ? 'https://api.pve.trade/api/v1' : null;
  return { provider: name, configured: name !== 'null' && !!env.OPTIONS_API_KEY, baseUrl: env.OPTIONS_BASE_URL || base };
}
