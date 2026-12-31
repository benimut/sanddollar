
import type { InvestmentAssetType } from '@/types/investment';

export type PnlColorScheme = 'green_up' | 'red_up';

const DISPLAY_ZERO_EPSILON = 1e-9;

const ZERO_DECIMAL_CURRENCIES = new Set(['TWD', 'JPY', 'KRW']);

const CURRENCY_PREFIX_MAP: Record<string, string> = {
  TWD: 'NT$',
  USD: 'US$',
  JPY: 'JP¥',
  EUR: '€',
  HKD: 'HK$',
  CNY: 'CN¥',
  GBP: '£',
};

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

export function getPnlTextClass(value: number, scheme: PnlColorScheme = 'green_up'): string {
  const dir = resolvePnlDirection(value, scheme);
  if (dir === 'positive') return 'text-emerald-600';
  if (dir === 'negative') return 'text-rose-600';
  return 'text-sand-muted';
}

export function getPnlBadgeClass(value: number, scheme: PnlColorScheme = 'green_up'): string {
  const dir = resolvePnlDirection(value, scheme);
  if (dir === 'positive') return 'bg-emerald-50 text-emerald-700 border border-emerald-200';
  if (dir === 'negative') return 'bg-rose-50 text-rose-700 border border-rose-200';
  return 'bg-sand-soft text-sand-muted border border-sand-border';
}

function getCurrencyPrefix(currency: string): string {
  const normalized = (currency || 'TWD').toUpperCase();
  return CURRENCY_PREFIX_MAP[normalized] ?? normalized;
}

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
