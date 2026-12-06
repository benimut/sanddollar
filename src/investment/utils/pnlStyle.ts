/**
 * @file pnlStyle.ts
 * @description Sand Dollar 投資模組損益色彩樣式與數值格式化工具
 *
 * 提供：
 * 1. 依漲跌配色偏好（預設 green_up 綠漲紅賠，可切換 red_up 紅漲綠跌）產生對應 Tailwind 文字與徽章類別。
 * 2. 帶正負號與幣別前綴之貨幣格式化（支援 TWD、USD、JPY 等多幣別，安全排除 NaN 與 -0）。
 * 3. 小數報酬率轉換為帶正負號百分比字串。
 * 4. 股數與台股張數（1 張 = 1,000 股）換算顯示格式化。
 */

import type { InvestmentAssetType } from '@/types/investment';

/**
 * 損益漲跌配色偏好類型
 * - `green_up`: 綠漲紅賠（預設，國際市場慣例）
 * - `red_up`: 紅漲綠跌（台股市場慣例）
 */
export type PnlColorScheme = 'green_up' | 'red_up';

/** 無效或零值之浮點容差 */
const DISPLAY_ZERO_EPSILON = 1e-9;

/** 不顯示小數位的整數幣別集合 */
const ZERO_DECIMAL_CURRENCIES = new Set(['TWD', 'JPY', 'KRW']);

/** 常用幣別顯示前綴對照表 */
const CURRENCY_PREFIX_MAP: Record<string, string> = {
  TWD: 'NT$',
  USD: 'US$',
  JPY: 'JP¥',
  EUR: '€',
  HKD: 'HK$',
  CNY: 'CN¥',
  GBP: '£',
};

/**
 * 依損益方向取得對應配色之漲跌語意（positive / negative / neutral）
 */
function resolvePnlDirection(
  value: number,
  scheme: PnlColorScheme,
): 'positive' | 'negative' | 'neutral' {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) <= DISPLAY_ZERO_EPSILON) {
    return 'neutral';
  }
  const isGain = value > 0;
  if (scheme === 'red_up') {
    return isGain ? 'negative' : 'positive';
  }
  return isGain ? 'positive' : 'negative';
}

/**
 * 依據損益數值與配色偏好回傳文字顏色 Tailwind CSS 類別
 *
 * @param value - 損益金額或報酬率數值
 * @param scheme - 漲跌配色偏好，預設為 `'green_up'`
 * @returns Tailwind 文字顏色類別（`text-emerald-600`、`text-rose-600` 或 `text-slate-500`）
 */
export function getPnlTextClass(value: number, scheme: PnlColorScheme = 'green_up'): string {
  const dir = resolvePnlDirection(value, scheme);
  if (dir === 'positive') return 'text-emerald-600';
  if (dir === 'negative') return 'text-rose-600';
  return 'text-slate-500';
}

/**
 * 依據損益數值與配色偏好回傳徽章背景與文字 Tailwind CSS 類別
 *
 * @param value - 損益金額或報酬率數值
 * @param scheme - 漲跌配色偏好，預設為 `'green_up'`
 * @returns Tailwind 徽章樣式類別
 */
export function getPnlBadgeClass(value: number, scheme: PnlColorScheme = 'green_up'): string {
  const dir = resolvePnlDirection(value, scheme);
  if (dir === 'positive') return 'bg-emerald-50 text-emerald-700 border border-emerald-200';
  if (dir === 'negative') return 'bg-rose-50 text-rose-700 border border-rose-200';
  return 'bg-slate-100 text-slate-600 border border-slate-200';
}

/**
 * 取得幣別對應的顯示前綴文字
 */
function getCurrencyPrefix(currency: string): string {
  const normalized = (currency || 'TWD').toUpperCase();
  return CURRENCY_PREFIX_MAP[normalized] ?? normalized;
}

/**
 * 格式化無正負號之金額（供總資產、成本與現金餘額等中性欄位顯示）
 *
 * @param amount - 金額數值
 * @param currency - 幣別代碼，預設 `'TWD'`
 * @returns 格式化後的金額字串（無效數值安全回傳 `'—'`）
 */
export function formatCurrencyAmount(amount: number | null | undefined, currency = 'TWD'): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    return '—';
  }
  const normalizedCurrency = (currency || 'TWD').toUpperCase();
  const isZeroDecimal = ZERO_DECIMAL_CURRENCIES.has(normalizedCurrency);
  const safeVal = Math.abs(amount) <= DISPLAY_ZERO_EPSILON ? 0 : amount;
  const formatted = safeVal.toLocaleString('zh-TW', {
    minimumFractionDigits: 0,
    maximumFractionDigits: isZeroDecimal ? 0 : 2,
  });
  return `${getCurrencyPrefix(normalizedCurrency)} ${formatted}`;
}

/**
 * 格式化帶正負號的損益貨幣金額（正數加 `+`、負數加 `-`、零值不加符號）
 *
 * @param amount - 損益金額數值
 * @param currency - 幣別代碼，預設 `'TWD'`
 * @param useCurrencyCode - 是否強制使用 ISO 幣別代碼（如 `TWD`、`USD`）作為前綴，預設 `false`
 * @returns 帶符號與幣別之格式化字串（無效數值安全回傳 `'—'`）
 */
export function formatSignedCurrency(
  amount: number,
  currency = 'TWD',
  useCurrencyCode = false,
): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    return '—';
  }

  const normalizedCurrency = (currency || 'TWD').toUpperCase();
  const isZeroDecimal = ZERO_DECIMAL_CURRENCIES.has(normalizedCurrency);
  const prefix = useCurrencyCode ? normalizedCurrency : getCurrencyPrefix(normalizedCurrency);
  const roundFactor = isZeroDecimal ? 1 : 100;
  const rounded = Math.round(amount * roundFactor) / roundFactor;

  if (Math.abs(rounded) <= DISPLAY_ZERO_EPSILON || rounded === 0) {
    return `${prefix} 0`;
  }

  const sign = rounded > 0 ? '+' : '-';
  const formattedAbs = Math.abs(rounded).toLocaleString('zh-TW', {
    minimumFractionDigits: 0,
    maximumFractionDigits: isZeroDecimal ? 0 : 2,
  });

  return `${sign}${prefix} ${formattedAbs}`;
}

/**
 * 將小數報酬率轉換為帶符號之百分比字串（例如 `0.1234` → `'+12.34%'`）
 *
 * @param rate - 報酬率小數（例如 `0.2` 代表 20%）
 * @param digits - 小數保留位數，預設 `2`
 * @returns 百分比字串；若輸入為 `null`、`undefined` 或非有限數值則回傳 `'—'`
 */
export function formatPercent(rate: number | null | undefined, digits = 2): string {
  if (rate === null || rate === undefined || typeof rate !== 'number' || !Number.isFinite(rate)) {
    return '—';
  }

  const pct = rate * 100;
  const factor = Math.pow(10, digits);
  const roundedPct = Math.round(pct * factor) / factor;

  if (Object.is(roundedPct, -0) || roundedPct === 0) {
    return `${(0).toFixed(digits)}%`;
  }

  const sign = roundedPct > 0 ? '+' : '-';
  return `${sign}${Math.abs(roundedPct).toFixed(digits)}%`;
}

/**
 * 格式化持有數量；對台股（`tw_stock` / `tw_etf`）同步標示股數與張數換算
 *
 * @param quantity - 持有股數或單位數
 * @param assetType - 資產分類類型
 * @returns 數量顯示字串（其他資產類別保留小數且不含「張」）
 */
export function formatQuantityWithLots(quantity: number, assetType?: InvestmentAssetType): string {
  if (typeof quantity !== 'number' || !Number.isFinite(quantity)) {
    return '—';
  }

  const isTwMarket = assetType === 'tw_stock' || assetType === 'tw_etf';
  if (isTwMarket) {
    const qtyText = quantity.toLocaleString('zh-TW', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 4,
    });
    if (quantity >= 1000) {
      const lots = quantity / 1000;
      const lotText = lots.toLocaleString('zh-TW', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 3,
      });
      return `${qtyText} 股（${lotText} 張）`;
    }
    return `${qtyText} 股（零股）`;
  }

  const formatted = quantity.toLocaleString('zh-TW', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 6,
  });

  if (assetType === 'fund') {
    return `${formatted} 單位`;
  }
  if (assetType === 'us_stock' || assetType === 'us_etf') {
    return `${formatted} 股`;
  }
  return formatted;
}
