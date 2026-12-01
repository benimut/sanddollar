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

/** 預設損益漲跌配色 */
const DEFAULT_PNL_SCHEME: PnlColorScheme = 'green_up';

/** 跨元件共享之響應式配色狀態 */
const sharedPnlScheme = ref<PnlColorScheme>(DEFAULT_PNL_SCHEME);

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
 * 投資模組偏好設定 Composable 回傳介面
 */
export interface UseInvestmentPreferencesReturn {
  /** 目前啟用之損益漲跌配色（響應式） */
  pnlScheme: Ref<PnlColorScheme>;
  /** 設定指定損益配色並持久化寫入 localStorage */
  setPnlScheme: (scheme: PnlColorScheme) => void;
  /** 在 green_up（綠漲紅賠）與 red_up（紅漲綠跌）之間切換並持久化 */
  togglePnlScheme: () => void;
}

/**
 * 取得投資模組顯示偏好設定（損益漲跌配色）
 *
 * 每次呼叫時會同步從 localStorage 讀取最新有效設定，
 * 確保跨元件與測試環境下狀態一致且無效值能安全回退至 `'green_up'`。
 *
 * @returns 響應式配色狀態與操作方法
 */
export function useInvestmentPreferences(): UseInvestmentPreferencesReturn {
  sharedPnlScheme.value = readSchemeFromStorage();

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

  return {
    pnlScheme: sharedPnlScheme,
    setPnlScheme,
    togglePnlScheme,
  };
}
