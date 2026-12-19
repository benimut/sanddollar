
import { ref, type Ref } from 'vue';
import type { PnlColorScheme } from '@/investment/utils/pnlStyle';

export const INVESTMENT_PNL_SCHEME_STORAGE_KEY = 'sanddollar_inv_pnl_scheme';

export const INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY = 'sanddollar_inv_preferred_symbols';

const DEFAULT_PNL_SCHEME: PnlColorScheme = 'green_up';

const sharedPnlScheme = ref<PnlColorScheme>(DEFAULT_PNL_SCHEME);

const sharedPreferredSymbols = ref<string[]>([]);

import { readLocalStorage, writeLocalStorage } from '@/storage/browserStorage';

/**
 * 安全讀取 localStorage 中的損益配色設定，無效或不存在時回退至預設值
 */
function readSchemeFromStorage(): PnlColorScheme {
  const raw = readLocalStorage(INVESTMENT_PNL_SCHEME_STORAGE_KEY);
  if (raw === 'green_up' || raw === 'red_up') {
    return raw;
  }
  return DEFAULT_PNL_SCHEME;
}

function writeSchemeToStorage(scheme: PnlColorScheme): void {
  writeLocalStorage(INVESTMENT_PNL_SCHEME_STORAGE_KEY, scheme);
}

function normalizeSymbolList(rawList: unknown): string[] {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return result;
}

function readPreferredSymbolsFromStorage(): string[] {
  try {
    const raw = readLocalStorage(INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY);
    if (!raw) return [];
    return normalizeSymbolList(JSON.parse(raw));
  } catch {
    return [];
  }
}

function writePreferredSymbolsToStorage(symbols: string[]): void {
  writeLocalStorage(INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY, JSON.stringify(symbols));
}

export interface UseInvestmentPreferencesReturn {
  pnlScheme: Ref<PnlColorScheme>;
  setPnlScheme: (scheme: PnlColorScheme) => void;
  togglePnlScheme: () => void;
  preferredSymbols: Ref<string[]>;
  setPreferredSymbols: (symbols: string[]) => void;
  togglePreferredSymbol: (symbol: string) => void;
  isPreferredSymbol: (symbol: string) => boolean;
}

export function useInvestmentPreferences(): UseInvestmentPreferencesReturn {
  sharedPnlScheme.value = readSchemeFromStorage();
  sharedPreferredSymbols.value = readPreferredSymbolsFromStorage();

  function setPnlScheme(scheme: PnlColorScheme): void {
    const validScheme: PnlColorScheme = scheme === 'red_up' ? 'red_up' : 'green_up';
    sharedPnlScheme.value = validScheme;
    writeSchemeToStorage(validScheme);
  }

  function togglePnlScheme(): void {
    const nextScheme: PnlColorScheme = sharedPnlScheme.value === 'green_up' ? 'red_up' : 'green_up';
    setPnlScheme(nextScheme);
  }

  function setPreferredSymbols(symbols: string[]): void {
    const normalized = normalizeSymbolList(symbols);
    sharedPreferredSymbols.value = normalized;
    writePreferredSymbolsToStorage(normalized);
  }

  function togglePreferredSymbol(symbol: string): void {
    const cleaned = typeof symbol === 'string' ? symbol.trim() : '';
    if (!cleaned) return;
    if (sharedPreferredSymbols.value.includes(cleaned)) {
      setPreferredSymbols(sharedPreferredSymbols.value.filter((s) => s !== cleaned));
    } else {
      setPreferredSymbols([...sharedPreferredSymbols.value, cleaned]);
    }
  }

  function isPreferredSymbol(symbol: string): boolean {
    const cleaned = typeof symbol === 'string' ? symbol.trim() : '';
    return cleaned ? sharedPreferredSymbols.value.includes(cleaned) : false;
  }

  return {
    pnlScheme: sharedPnlScheme,
    setPnlScheme,
    togglePnlScheme,
    preferredSymbols: sharedPreferredSymbols,
    setPreferredSymbols,
    togglePreferredSymbol,
    isPreferredSymbol,
  };
}
