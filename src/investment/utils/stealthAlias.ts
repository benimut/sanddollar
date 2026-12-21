const ALIAS_PREFIXES = [
  'Core',
  'Edge',
  'Auth',
  'Cache',
  'Sync',
  'Queue',
  'Index',
  'Proxy',
  'Mesh',
  'Batch',
  'Store',
  'Event',
  'Trace',
  'Metric',
  'Worker',
  'Router',
  'Schema',
  'Codec',
  'Relay',
  'Vault',
] as const;

const ALIAS_SUFFIXES = [
  'Gateway',
  'Service',
  'Engine',
  'Adapter',
  'Pipeline',
  'Handler',
  'Resolver',
  'Registry',
  'Monitor',
  'Scheduler',
  'Connector',
  'Collector',
  'Dispatch',
  'Runtime',
] as const;

export interface TrackedMarketIndexSeed {
  symbol: string;
  name: string;
  currency: string;
}

export const DEFAULT_TRACKED_MARKET_INDICES: readonly TrackedMarketIndexSeed[] = [
  { symbol: 'TWII', name: '台灣加權指數', currency: 'TWD' },
  { symbol: 'DJI', name: '道瓊工業指數', currency: 'USD' },
  { symbol: 'GSPC', name: 'S&P 500 指數', currency: 'USD' },
  { symbol: 'IXIC', name: '那斯達克綜合指數', currency: 'USD' },
  { symbol: 'SOX', name: '費城半導體指數', currency: 'USD' },
  { symbol: 'N225', name: '日經 225 指數', currency: 'JPY' },
  { symbol: 'KS11', name: '韓國 KOSPI 指數', currency: 'KRW' },
];

export const MAX_SYMBOL_ALIAS_LENGTH = 40;

export function normalizeAliasSymbolKey(symbol: string): string {
  return typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
}

export function sanitizeSymbolAlias(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, MAX_SYMBOL_ALIAS_LENGTH);
}

export function sanitizeSymbolAliasMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = normalizeAliasSymbolKey(k);
    const alias = sanitizeSymbolAlias(v);
    if (key && alias) {
      result[key] = alias;
    }
  }
  return result;
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function generateDefaultStealthAlias(symbol: string): string {
  const key = normalizeAliasSymbolKey(symbol);
  if (!key) return 'Node-Default-01';

  const h1 = fnv1a32(key);
  const h2 = fnv1a32(`${key}::docs`);
  const prefix = ALIAS_PREFIXES[h1 % ALIAS_PREFIXES.length];
  const suffix = ALIAS_SUFFIXES[h2 % ALIAS_SUFFIXES.length];
  const num = String((((h1 ^ h2) >>> 0) % 89) + 10);
  return `${prefix}-${suffix}-${num}`;
}

export function resolveUniqueStealthAliasMap(
  symbols: readonly string[],
  customAliases: Readonly<Record<string, string>>,
): Map<string, string> {
  const resolved = new Map<string, string>();
  const usedLower = new Set<string>();

  for (const rawSym of symbols) {
    const key = normalizeAliasSymbolKey(rawSym);
    if (!key || resolved.has(key)) continue;

    const custom = sanitizeSymbolAlias(customAliases[key]);
    const base = custom || generateDefaultStealthAlias(key);
    let candidate = base;
    let seq = 2;
    while (usedLower.has(candidate.toLowerCase())) {
      candidate = `${base}-${seq}`;
      seq += 1;
    }
    usedLower.add(candidate.toLowerCase());
    resolved.set(key, candidate);
  }

  return resolved;
}
