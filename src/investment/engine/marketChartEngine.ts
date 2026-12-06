/**
 * @file marketChartEngine.ts
 * @description Supabase 本地備份市場行情之圖表與表格純函式運算引擎
 *
 * 核心職責：
 * 1. 整合本地備份之追蹤清單、股價快照與匯率快照，產生可選標的清單並將 Prefer 標的置頂。
 * 2. 計算單一標的區間價格時間序列、較前日漲跌與統計摘要（最新價、最高、最低、區間漲跌幅）。
 * 3. 從本地投資事件萃取買入／賣出時間點與實際交易金額，供單一標的走勢圖疊加標記。
 * 4. 計算多標的基準日正規化漲跌幅（%）比較序列與統計對比表。
 */

import type {
  InvestmentEvent,
  MarketFxSnapshot,
  MarketPriceSnapshot,
  TrackedAssetCacheRecord,
} from '@/types/investment';
import { naturalCompare } from '@/utils/sort';

/** 可選市場標的類型 */
export type MarketTargetKind = 'asset' | 'fx';

/** 可選市場標的摘要項目 */
export interface SelectableMarketTarget {
  /** 唯一識別鍵（一般標的為 symbol，匯率為 FX:BASE/QUOTE） */
  key: string;
  /** 類型：asset 或 fx */
  kind: MarketTargetKind;
  /** 標的代號或基礎幣別 */
  symbol: string;
  /** 顯示名稱 */
  name: string;
  /** 計價幣別 */
  currency: string;
  /** 是否為使用者 Prefer 標記 */
  isPreferred: boolean;
  /** 最新一筆收盤價／匯率 */
  latestPrice: number | null;
  /** 最新日期（YYYY-MM-DD） */
  latestDate: string | null;
  /** 本地備份總筆數 */
  pointCount: number;
}

/** 單一標的價格歷史資料點（依日期升冪） */
export interface MarketPricePoint {
  date: string;
  price: number;
  currency: string;
  source: string;
  diffFromPrevious: number | null;
  diffPercentFromPrevious: number | null;
}

/** 單一標的區間統計摘要 */
export interface SingleTargetSummary {
  pointCount: number;
  latestPrice: number | null;
  latestDate: string | null;
  firstPrice: number | null;
  minPrice: number | null;
  minDate: string | null;
  maxPrice: number | null;
  maxDate: string | null;
  changeAmount: number | null;
  changePercent: number | null;
}

/** 單一標的走勢結果 */
export interface SingleTargetSeriesResult {
  targetKey: string;
  points: MarketPricePoint[];
  summary: SingleTargetSummary;
}

/** 單筆買賣交易標記明細 */
export interface TradeMarkerDetail {
  eventId?: number;
  side: 'buy' | 'sell';
  date: string;
  quantity: number;
  unitPrice: number;
  fee: number;
  tax: number;
  /** 實際交易金額（買入＝成交價金＋手續費；賣出＝成交價金－手續費－稅費） */
  actualAmount: number;
  currency: string;
}

/** 圖表單日彙整交易標記點 */
export interface ChartTradeMarkerPoint {
  date: string;
  side: 'buy' | 'sell';
  /** 圖表 Y 軸落點（優先對齊當日收盤價，若當日無快照則取交易平均單價） */
  yValue: number;
  totalActualAmount: number;
  totalQuantity: number;
  trades: TradeMarkerDetail[];
}

/** 多標的比較單一線段資料 */
export interface MultiTargetSeriesItem {
  targetKey: string;
  basePrice: number | null;
  /** 與聯集日期陣列一一對應的基準日漲跌幅（%），無資料為 null */
  percentValues: Array<number | null>;
}

/** 多標的比較表格列 */
export interface MultiTargetComparisonRow {
  targetKey: string;
  latestPrice: number | null;
  latestDate: string | null;
  basePrice: number | null;
  changePercent: number | null;
  minPrice: number | null;
  maxPrice: number | null;
  pointCount: number;
}

/** 多標的比較運算結果 */
export interface MultiTargetComparisonResult {
  dates: string[];
  series: MultiTargetSeriesItem[];
  rows: MultiTargetComparisonRow[];
}

/**
 * 判斷目標鍵是否為匯率格式（FX:USD/TWD）
 */
export function parseFxTargetKey(
  targetKey: string,
): { baseCurrency: string; quoteCurrency: string } | null {
  if (!targetKey.startsWith('FX:')) return null;
  const pair = targetKey.slice(3);
  const slashIdx = pair.indexOf('/');
  if (slashIdx <= 0) return null;
  const baseCurrency = pair.slice(0, slashIdx).trim().toUpperCase();
  const quoteCurrency = pair.slice(slashIdx + 1).trim().toUpperCase();
  if (!baseCurrency || !quoteCurrency) return null;
  return { baseCurrency, quoteCurrency };
}

/**
 * 整合同步追蹤清單、股價快照與匯率快照，產生可選標的清單並將 Prefer 標的置頂
 */
export function buildSelectableMarketTargets(
  trackedAssets: readonly TrackedAssetCacheRecord[],
  priceSnapshots: readonly MarketPriceSnapshot[],
  fxSnapshots: readonly MarketFxSnapshot[],
  preferredSymbols: readonly string[],
): SelectableMarketTarget[] {
  const preferredSet = new Set(preferredSymbols.map((s) => s.trim()).filter(Boolean));
  const trackedMap = new Map<string, TrackedAssetCacheRecord>();
  for (const asset of trackedAssets) {
    if (asset.symbol?.trim()) {
      trackedMap.set(asset.symbol.trim(), asset);
    }
  }

  // 依 symbol 彙整價格快照統計
  const priceStatsMap = new Map<
    string,
    { count: number; latestPrice: number; latestDate: string; currency: string }
  >();
  for (const snap of priceSnapshots) {
    const sym = snap.symbol?.trim();
    if (!sym || !Number.isFinite(snap.price)) continue;
    const prev = priceStatsMap.get(sym);
    if (!prev) {
      priceStatsMap.set(sym, {
        count: 1,
        latestPrice: snap.price,
        latestDate: snap.date,
        currency: snap.currency || 'TWD',
      });
    } else {
      prev.count += 1;
      if (snap.date >= prev.latestDate) {
        prev.latestDate = snap.date;
        prev.latestPrice = snap.price;
        prev.currency = snap.currency || prev.currency;
      }
    }
  }

  const allAssetSymbols = new Set<string>([
    ...trackedMap.keys(),
    ...priceStatsMap.keys(),
  ]);

  const targets: SelectableMarketTarget[] = [];

  for (const sym of allAssetSymbols) {
    const tracked = trackedMap.get(sym);
    const stats = priceStatsMap.get(sym);
    targets.push({
      key: sym,
      kind: 'asset',
      symbol: sym,
      name: tracked?.assetName?.trim() || '',
      currency: tracked?.currency || stats?.currency || 'TWD',
      isPreferred: preferredSet.has(sym),
      latestPrice: stats ? stats.latestPrice : null,
      latestDate: stats ? stats.latestDate : null,
      pointCount: stats ? stats.count : 0,
    });
  }

  // 彙整匯率快照
  const fxStatsMap = new Map<
    string,
    { baseCurrency: string; quoteCurrency: string; count: number; latestRate: number; latestDate: string }
  >();
  for (const fx of fxSnapshots) {
    const base = fx.baseCurrency?.trim().toUpperCase();
    const quote = (fx.quoteCurrency || 'TWD').trim().toUpperCase();
    if (!base || !Number.isFinite(fx.rate)) continue;
    const key = `FX:${base}/${quote}`;
    const prev = fxStatsMap.get(key);
    if (!prev) {
      fxStatsMap.set(key, {
        baseCurrency: base,
        quoteCurrency: quote,
        count: 1,
        latestRate: fx.rate,
        latestDate: fx.date,
      });
    } else {
      prev.count += 1;
      if (fx.date >= prev.latestDate) {
        prev.latestDate = fx.date;
        prev.latestRate = fx.rate;
      }
    }
  }

  for (const [key, stats] of fxStatsMap.entries()) {
    targets.push({
      key,
      kind: 'fx',
      symbol: `${stats.baseCurrency}/${stats.quoteCurrency}`,
      name: '匯率',
      currency: stats.quoteCurrency,
      isPreferred: preferredSet.has(key),
      latestPrice: stats.latestRate,
      latestDate: stats.latestDate,
      pointCount: stats.count,
    });
  }

  return targets.sort((a, b) => {
    if (a.isPreferred !== b.isPreferred) {
      return a.isPreferred ? -1 : 1;
    }
    if (a.kind !== b.kind) {
      return a.kind === 'asset' ? -1 : 1;
    }
    return naturalCompare(a.key, b.key);
  });
}

/**
 * 依目標鍵萃取原始價格資料點並依日期升冪排序（內部共用）
 */
function extractRawPointsForTarget(
  priceSnapshots: readonly MarketPriceSnapshot[],
  fxSnapshots: readonly MarketFxSnapshot[],
  targetKey: string,
  startDate?: string,
  endDate?: string,
): Array<{ date: string; price: number; currency: string; source: string; updatedAt: number }> {
  const fxPair = parseFxTargetKey(targetKey);
  const byDate = new Map<
    string,
    { date: string; price: number; currency: string; source: string; updatedAt: number }
  >();

  if (fxPair) {
    for (const fx of fxSnapshots) {
      if (
        fx.baseCurrency?.trim().toUpperCase() !== fxPair.baseCurrency ||
        (fx.quoteCurrency || 'TWD').trim().toUpperCase() !== fxPair.quoteCurrency
      ) {
        continue;
      }
      if (startDate && fx.date < startDate) continue;
      if (endDate && fx.date > endDate) continue;
      if (!Number.isFinite(fx.rate)) continue;

      const prev = byDate.get(fx.date);
      if (!prev || fx.updatedAt >= prev.updatedAt) {
        byDate.set(fx.date, {
          date: fx.date,
          price: fx.rate,
          currency: fxPair.quoteCurrency,
          source: fx.source || '',
          updatedAt: fx.updatedAt ?? 0,
        });
      }
    }
  } else {
    const targetSymbol = targetKey.trim();
    for (const snap of priceSnapshots) {
      if (snap.symbol?.trim() !== targetSymbol) continue;
      if (startDate && snap.date < startDate) continue;
      if (endDate && snap.date > endDate) continue;
      if (!Number.isFinite(snap.price)) continue;

      const prev = byDate.get(snap.date);
      if (!prev || snap.updatedAt >= prev.updatedAt) {
        byDate.set(snap.date, {
          date: snap.date,
          price: snap.price,
          currency: snap.currency || 'TWD',
          source: snap.source || '',
          updatedAt: snap.updatedAt ?? 0,
        });
      }
    }
  }

  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * 計算單一標的於指定區間之價格走勢與統計摘要
 */
export function buildSingleTargetPriceSeries(
  priceSnapshots: readonly MarketPriceSnapshot[],
  fxSnapshots: readonly MarketFxSnapshot[],
  targetKey: string,
  startDate?: string,
  endDate?: string,
): SingleTargetSeriesResult {
  const emptySummary: SingleTargetSummary = {
    pointCount: 0,
    latestPrice: null,
    latestDate: null,
    firstPrice: null,
    minPrice: null,
    minDate: null,
    maxPrice: null,
    maxDate: null,
    changeAmount: null,
    changePercent: null,
  };

  if (!targetKey.trim()) {
    return { targetKey: '', points: [], summary: emptySummary };
  }

  const rawPoints = extractRawPointsForTarget(
    priceSnapshots,
    fxSnapshots,
    targetKey,
    startDate,
    endDate,
  );

  if (rawPoints.length === 0) {
    return { targetKey, points: [], summary: emptySummary };
  }

  const points: MarketPricePoint[] = rawPoints.map((pt, idx) => {
    const prev = idx > 0 ? rawPoints[idx - 1] : null;
    const diffFromPrevious =
      prev !== null ? Math.round((pt.price - prev.price) * 10000) / 10000 : null;
    const diffPercentFromPrevious =
      prev !== null && prev.price > 0
        ? Math.round(((pt.price - prev.price) / prev.price) * 10000) / 100
        : null;

    return {
      date: pt.date,
      price: pt.price,
      currency: pt.currency,
      source: pt.source,
      diffFromPrevious,
      diffPercentFromPrevious,
    };
  });

  const first = points[0];
  const latest = points[points.length - 1];
  let minPt = points[0];
  let maxPt = points[0];

  for (const pt of points) {
    if (pt.price <= minPt.price) minPt = pt;
    if (pt.price >= maxPt.price) maxPt = pt;
  }

  const changeAmount =
    points.length >= 2 ? Math.round((latest.price - first.price) * 10000) / 10000 : null;
  const changePercent =
    points.length >= 2 && first.price > 0
      ? Math.round(((latest.price - first.price) / first.price) * 10000) / 100
      : null;

  return {
    targetKey,
    points,
    summary: {
      pointCount: points.length,
      latestPrice: latest.price,
      latestDate: latest.date,
      firstPrice: first.price,
      minPrice: minPt.price,
      minDate: minPt.date,
      maxPrice: maxPt.price,
      maxDate: maxPt.date,
      changeAmount,
      changePercent,
    },
  };
}

/**
 * 從本地投資事件萃取指定標的於區間內的買入／賣出標記點與實際交易金額
 */
export function extractTradeMarkersForSymbol(
  events: readonly InvestmentEvent[],
  targetKey: string,
  pricePoints: readonly MarketPricePoint[],
  startDate?: string,
  endDate?: string,
): { buyMarkers: ChartTradeMarkerPoint[]; sellMarkers: ChartTradeMarkerPoint[] } {
  if (!targetKey.trim() || parseFxTargetKey(targetKey)) {
    return { buyMarkers: [], sellMarkers: [] };
  }

  const symbol = targetKey.trim();
  const priceByDate = new Map<string, number>();
  for (const pt of pricePoints) {
    priceByDate.set(pt.date, pt.price);
  }

  const buyByDate = new Map<string, TradeMarkerDetail[]>();
  const sellByDate = new Map<string, TradeMarkerDetail[]>();

  for (const ev of events) {
    if (ev.type !== 'buy' && ev.type !== 'sell') continue;
    if (ev.symbol?.trim() !== symbol) continue;
    if (startDate && ev.date < startDate) continue;
    if (endDate && ev.date > endDate) continue;

    const quantity = Number(ev.quantity ?? 0);
    const unitPrice = Number(ev.unitPrice ?? 0);
    const fee = Number(ev.fee ?? 0);
    const tax = Number(ev.tax ?? 0);
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(unitPrice)) continue;

    const gross = quantity * unitPrice;
    const actualAmount =
      ev.type === 'buy'
        ? Math.round((gross + fee) * 100) / 100
        : Math.round((gross - fee - tax) * 100) / 100;

    const detail: TradeMarkerDetail = {
      eventId: ev.id,
      side: ev.type,
      date: ev.date,
      quantity,
      unitPrice,
      fee,
      tax,
      actualAmount,
      currency: ev.currency || 'TWD',
    };

    const targetMap = ev.type === 'buy' ? buyByDate : sellByDate;
    const list = targetMap.get(ev.date) ?? [];
    list.push(detail);
    targetMap.set(ev.date, list);
  }

  const toMarkerPoints = (
    grouped: Map<string, TradeMarkerDetail[]>,
    side: 'buy' | 'sell',
  ): ChartTradeMarkerPoint[] => {
    return Array.from(grouped.entries())
      .sort(([dateA], [dateB]) => dateA.localeCompare(dateB))
      .map(([date, trades]) => {
        const totalActualAmount =
          Math.round(trades.reduce((sum, t) => sum + t.actualAmount, 0) * 100) / 100;
        const totalQuantity = trades.reduce((sum, t) => sum + t.quantity, 0);
        const weightedAvgUnitPrice =
          totalQuantity > 0
            ? trades.reduce((sum, t) => sum + t.quantity * t.unitPrice, 0) / totalQuantity
            : trades[0].unitPrice;
        const yValue = priceByDate.get(date) ?? Math.round(weightedAvgUnitPrice * 10000) / 10000;

        return {
          date,
          side,
          yValue,
          totalActualAmount,
          totalQuantity,
          trades,
        };
      });
  };

  return {
    buyMarkers: toMarkerPoints(buyByDate, 'buy'),
    sellMarkers: toMarkerPoints(sellByDate, 'sell'),
  };
}

/**
 * 計算多標的於指定區間之基準日漲跌幅（%）比較序列與統計比較表
 */
export function buildMultiTargetComparisonSeries(
  priceSnapshots: readonly MarketPriceSnapshot[],
  fxSnapshots: readonly MarketFxSnapshot[],
  targetKeys: readonly string[],
  startDate?: string,
  endDate?: string,
): MultiTargetComparisonResult {
  const uniqueKeys = Array.from(new Set(targetKeys.map((k) => k.trim()).filter(Boolean)));
  if (uniqueKeys.length === 0) {
    return { dates: [], series: [], rows: [] };
  }

  const rawMap = new Map<string, Array<{ date: string; price: number }>>();
  const dateSet = new Set<string>();

  for (const key of uniqueKeys) {
    const rawPts = extractRawPointsForTarget(
      priceSnapshots,
      fxSnapshots,
      key,
      startDate,
      endDate,
    ).map((pt) => ({ date: pt.date, price: pt.price }));

    rawMap.set(key, rawPts);
    for (const pt of rawPts) {
      dateSet.add(pt.date);
    }
  }

  const dates = Array.from(dateSet).sort((a, b) => a.localeCompare(b));
  const series: MultiTargetSeriesItem[] = [];
  const rows: MultiTargetComparisonRow[] = [];

  for (const key of uniqueKeys) {
    const pts = rawMap.get(key) ?? [];
    if (pts.length === 0) {
      series.push({
        targetKey: key,
        basePrice: null,
        percentValues: dates.map(() => null),
      });
      rows.push({
        targetKey: key,
        latestPrice: null,
        latestDate: null,
        basePrice: null,
        changePercent: null,
        minPrice: null,
        maxPrice: null,
        pointCount: 0,
      });
      continue;
    }

    const basePrice = pts[0].price;
    const latest = pts[pts.length - 1];
    let minPrice = pts[0].price;
    let maxPrice = pts[0].price;
    const priceByDate = new Map<string, number>();

    for (const pt of pts) {
      priceByDate.set(pt.date, pt.price);
      if (pt.price < minPrice) minPrice = pt.price;
      if (pt.price > maxPrice) maxPrice = pt.price;
    }

    const percentValues = dates.map((d) => {
      const price = priceByDate.get(d);
      if (price === undefined || basePrice <= 0) return null;
      return Math.round(((price - basePrice) / basePrice) * 10000) / 100;
    });

    const changePercent =
      pts.length >= 2 && basePrice > 0
        ? Math.round(((latest.price - basePrice) / basePrice) * 10000) / 100
        : null;

    series.push({
      targetKey: key,
      basePrice,
      percentValues,
    });

    rows.push({
      targetKey: key,
      latestPrice: latest.price,
      latestDate: latest.date,
      basePrice,
      changePercent,
      minPrice,
      maxPrice,
      pointCount: pts.length,
    });
  }

  return { dates, series, rows };
}
