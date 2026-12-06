/**
 * @file useInvestmentPreferences.ts
 * @description Sand Dollar 投資模組使用者顯示偏好設定 Composable
 *
 * 管理投資模組之損益漲跌配色（預設 green_up 綠漲紅賠，可切換 red_up 紅漲綠跌），
 * 並持久化保存於 localStorage（鍵名：sanddollar_inv_pnl_scheme）。
 */

import { ref, type Ref } from 'vue';
import type { PnlColorScheme } from '@/investment/utils/pnlStyle';

/** 損益漲跌配色偏好之 localStorage 儲存鍵名 */
export const INVESTMENT_PNL_SCHEME_STORAGE_KEY = 'sanddollar_inv_pnl_scheme';

/** Prefer 追蹤標的（複選）之 localStorage 儲存鍵名 */
export const INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY = 'sanddollar_inv_preferred_symbols';

/** 預設損益漲跌配色 */
const DEFAULT_PNL_SCHEME: PnlColorScheme = 'green_up';

/** 跨元件共享之響應式配色狀態 */
const sharedPnlScheme = ref<PnlColorScheme>(DEFAULT_PNL_SCHEME);

/** 跨元件共享之響應式 Prefer 追蹤標的清單（複選） */
const sharedPreferredSymbols = ref<string[]>([]);

/**
 * 安全讀取 localStorage 中的損益配色設定，無效或不存在時回退至預設值
 */
function readSchemeFromStorage(): PnlColorScheme {
  if (typeof window === 'undefined' || !window.localStorage) {
    return DEFAULT_PNL_SCHEME;
  }
  try {
    const raw = window.localStorage.getItem(INVESTMENT_PNL_SCHEME_STORAGE_KEY);
    if (raw === 'green_up' || raw === 'red_up') {
      return raw;
    }
    return DEFAULT_PNL_SCHEME;
  } catch {
    return DEFAULT_PNL_SCHEME;
  }
}

/**
 * 安全寫入損益配色設定至 localStorage
 */
function writeSchemeToStorage(scheme: PnlColorScheme): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(INVESTMENT_PNL_SCHEME_STORAGE_KEY, scheme);
  } catch {
    // 隱私瀏覽或受限環境下安全忽略寫入錯誤
  }
}

/**
 * 正規化追蹤標的代碼清單（去重、修剪空白並過濾空字串）
 */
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

/**
 * 安全讀取 localStorage 中的 Prefer 追蹤標的清單
 */
function readPreferredSymbolsFromStorage(): string[] {
  if (typeof window === 'undefined' || !window.localStorage) {
    return [];
  }
  try {
    const raw = window.localStorage.getItem(INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY);
    if (!raw) return [];
    return normalizeSymbolList(JSON.parse(raw));
  } catch {
    return [];
  }
}

/**
 * 安全寫入 Prefer 追蹤標的清單至 localStorage
 */
function writePreferredSymbolsToStorage(symbols: string[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(
      INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY,
      JSON.stringify(symbols),
    );
  } catch {
    // 隱私瀏覽或受限環境下安全忽略寫入錯誤
  }
}

/**
 * 投資模組偏好設定 Composable 回傳介面
 */
export interface UseInvestmentPreferencesReturn {
  /** 目前啟用之損益漲跌配色（響應式） */
  pnlScheme: Ref<PnlColorScheme>;
  /** 設定指定損益配色並持久化寫入 localStorage */
  setPnlScheme: (scheme: PnlColorScheme) => void;
  /** 在 green_up（綠賺紅賠）與 red_up（紅漲綠跌）之間切換並持久化 */
  togglePnlScheme: () => void;
  /** 目前使用者設定的 Prefer 追蹤標的代碼清單（複選，響應式） */
  preferredSymbols: Ref<string[]>;
  /** 直接設定 Prefer 追蹤標的清單並持久化 */
  setPreferredSymbols: (symbols: string[]) => void;
  /** 切換指定標的之 Prefer 選取狀態並持久化 */
  togglePreferredSymbol: (symbol: string) => void;
  /** 判斷指定標的是否為 Prefer 追蹤標的 */
  isPreferredSymbol: (symbol: string) => boolean;
}

/**
 * 取得投資模組顯示偏好設定（損益漲跌配色與 Prefer 追蹤標的）
 *
 * 每次呼叫時會同步從 localStorage 讀取最新有效設定，
 * 確保跨元件與測試環境下狀態一致。
 *
 * @returns 響應式偏好狀態與操作方法
 */
export function useInvestmentPreferences(): UseInvestmentPreferencesReturn {
  sharedPnlScheme.value = readSchemeFromStorage();
  sharedPreferredSymbols.value = readPreferredSymbolsFromStorage();

  /**
   * 設定損益漲跌配色並儲存至 localStorage
   */
  function setPnlScheme(scheme: PnlColorScheme): void {
    const validScheme: PnlColorScheme = scheme === 'red_up' ? 'red_up' : 'green_up';
    sharedPnlScheme.value = validScheme;
    writeSchemeToStorage(validScheme);
  }

  /**
   * 切換損益漲跌配色（green_up ↔ red_up）
   */
  function togglePnlScheme(): void {
    const nextScheme: PnlColorScheme = sharedPnlScheme.value === 'green_up' ? 'red_up' : 'green_up';
    setPnlScheme(nextScheme);
  }

  /**
   * 設定 Prefer 追蹤標的清單並儲存至 localStorage
   */
  function setPreferredSymbols(symbols: string[]): void {
    const normalized = normalizeSymbolList(symbols);
    sharedPreferredSymbols.value = normalized;
    writePreferredSymbolsToStorage(normalized);
  }

  /**
   * 切換單一標的之 Prefer 選取狀態（支援複選）
   */
  function togglePreferredSymbol(symbol: string): void {
    const cleaned = typeof symbol === 'string' ? symbol.trim() : '';
    if (!cleaned) return;
    if (sharedPreferredSymbols.value.includes(cleaned)) {
      setPreferredSymbols(sharedPreferredSymbols.value.filter((s) => s !== cleaned));
    } else {
      setPreferredSymbols([...sharedPreferredSymbols.value, cleaned]);
    }
  }

  /**
   * 判斷指定標的是否已標記為 Prefer
   */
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
