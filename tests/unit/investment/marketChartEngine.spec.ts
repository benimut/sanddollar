/**
 * @file marketChartEngine.spec.ts
 * @description 市場行情圖表與表格純函式引擎 (marketChartEngine) 行為驗證測試
 */

import { describe, it, expect } from 'vitest';
import {
  buildMultiTargetComparisonSeries,
  buildSelectableMarketTargets,
  buildSingleTargetPriceSeries,
  extractTradeMarkersForSymbol,
} from '@/investment/engine/marketChartEngine';
import type {
  InvestmentEvent,
  MarketFxSnapshot,
  MarketPriceSnapshot,
  TrackedAssetCacheRecord,
} from '@/types/investment';

describe('市場行情圖表運算引擎 (marketChartEngine)', () => {
  const sampleTracked: TrackedAssetCacheRecord[] = [
    {
      symbol: '2330',
      assetName: '台積電',
      assetType: 'tw_stock',
      currency: 'TWD',
      providerHint: 'auto',
      lastSource: 'TWSE',
      isActive: true,
      lastFetchedDate: '2026-11-10',
      lastError: null,
      updatedAt: '2026-11-10T07:00:00Z',
    },
    {
      symbol: '0050',
      assetName: '元大台灣50',
      assetType: 'tw_etf',
      currency: 'TWD',
      providerHint: 'auto',
      lastSource: 'TWSE',
      isActive: true,
      lastFetchedDate: '2026-11-10',
      lastError: null,
      updatedAt: '2026-11-10T07:00:00Z',
    },
    {
      symbol: 'VOO',
      assetName: 'Vanguard S&P 500',
      assetType: 'us_etf',
      currency: 'USD',
      providerHint: 'auto',
      lastSource: 'Yahoo Finance',
      isActive: true,
      lastFetchedDate: '2026-11-10',
      lastError: null,
      updatedAt: '2026-11-10T22:30:00Z',
    },
  ];

  const samplePrices: MarketPriceSnapshot[] = [
    { symbol: '0050', date: '2026-11-01', price: 180, currency: 'TWD', source: 'TWSE', updatedAt: 100 },
    { symbol: '0050', date: '2026-11-05', price: 189, currency: 'TWD', source: 'TWSE', updatedAt: 200 },
    { symbol: '0050', date: '2026-11-10', price: 198, currency: 'TWD', source: 'TWSE', updatedAt: 300 },
    { symbol: '2330', date: '2026-11-01', price: 1000, currency: 'TWD', source: 'TWSE', updatedAt: 100 },
    { symbol: '2330', date: '2026-11-10', price: 1050, currency: 'TWD', source: 'TWSE', updatedAt: 300 },
  ];

  const sampleFx: MarketFxSnapshot[] = [
    { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-11-01', rate: 32.0, source: 'FX', updatedAt: 100 },
    { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-11-10', rate: 32.5, source: 'FX', updatedAt: 300 },
  ];

  it('buildSelectableMarketTargets 應將 Prefer 追蹤標的置頂排序，並納入匯率選項', () => {
    const targets = buildSelectableMarketTargets(
      sampleTracked,
      samplePrices,
      sampleFx,
      ['VOO', '2330'],
    );

    expect(targets.map((t) => t.key)).toEqual(['2330', 'VOO', '0050', 'FX:USD/TWD']);
    expect(targets[0].isPreferred).toBe(true);
    expect(targets[1].isPreferred).toBe(true);
    expect(targets[2].isPreferred).toBe(false);
    expect(targets[3].kind).toBe('fx');
    expect(targets[3].latestPrice).toBe(32.5);
  });

  it('buildSingleTargetPriceSeries 應依日期升冪排序並正確計算日漲跌與區間統計', () => {
    const res = buildSingleTargetPriceSeries(samplePrices, sampleFx, '0050');

    expect(res.points).toHaveLength(3);
    expect(res.points[0].diffFromPrevious).toBeNull();
    expect(res.points[1].diffFromPrevious).toBe(9);
    expect(res.points[1].diffPercentFromPrevious).toBe(5);
    expect(res.points[2].diffFromPrevious).toBe(9);

    expect(res.summary.latestPrice).toBe(198);
    expect(res.summary.latestDate).toBe('2026-11-10');
    expect(res.summary.minPrice).toBe(180);
    expect(res.summary.maxPrice).toBe(198);
    expect(res.summary.changeAmount).toBe(18);
    expect(res.summary.changePercent).toBe(10);
  });

  it('buildSingleTargetPriceSeries 應支援 FX:USD/TWD 匯率查詢', () => {
    const res = buildSingleTargetPriceSeries(samplePrices, sampleFx, 'FX:USD/TWD');
    expect(res.points).toHaveLength(2);
    expect(res.summary.latestPrice).toBe(32.5);
    expect(res.summary.changeAmount).toBe(0.5);
  });

  it('extractTradeMarkersForSymbol 應正確萃取買入／賣出標記並計算實際交易金額（含手續費與稅費）', () => {
    const events: InvestmentEvent[] = [
      {
        id: 1,
        accountId: 1,
        date: '2026-11-01',
        type: 'buy',
        currency: 'TWD',
        symbol: '0050',
        quantity: 1000,
        unitPrice: 179,
        fee: 255,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 2,
        accountId: 1,
        date: '2026-11-08',
        type: 'sell',
        currency: 'TWD',
        symbol: '0050',
        quantity: 500,
        unitPrice: 195,
        fee: 138,
        tax: 97,
        createdAt: 2,
        updatedAt: 2,
      },
      {
        id: 3,
        accountId: 1,
        date: '2026-11-05',
        type: 'buy',
        currency: 'TWD',
        symbol: '2330',
        quantity: 100,
        unitPrice: 1000,
        fee: 142,
        createdAt: 3,
        updatedAt: 3,
      },
    ];

    const series = buildSingleTargetPriceSeries(samplePrices, sampleFx, '0050');
    const markers = extractTradeMarkersForSymbol(events, '0050', series.points);

    expect(markers.buyMarkers).toHaveLength(1);
    expect(markers.buyMarkers[0].date).toBe('2026-11-01');
    // 有對齊收盤價 180
    expect(markers.buyMarkers[0].yValue).toBe(180);
    // 實際買入金額 = 1000 * 179 + 255 = 179255
    expect(markers.buyMarkers[0].totalActualAmount).toBe(179255);

    expect(markers.sellMarkers).toHaveLength(1);
    expect(markers.sellMarkers[0].date).toBe('2026-11-08');
    // 該日無收盤價快照，回退至成交單價 195
    expect(markers.sellMarkers[0].yValue).toBe(195);
    // 實際賣出淨額 = 500 * 195 - 138 - 97 = 97265
    expect(markers.sellMarkers[0].totalActualAmount).toBe(97265);
  });

  it('buildMultiTargetComparisonSeries 應以區間首日為基準計算各標的漲跌幅百分比', () => {
    const res = buildMultiTargetComparisonSeries(samplePrices, sampleFx, ['0050', '2330']);

    expect(res.dates).toEqual(['2026-11-01', '2026-11-05', '2026-11-10']);
    expect(res.series).toHaveLength(2);
    // 0050: 180 -> 189 (+5%) -> 198 (+10%)
    expect(res.series[0].percentValues).toEqual([0, 5, 10]);
    // 2330: 1000 -> null -> 1050 (+5%)
    expect(res.series[1].percentValues).toEqual([0, null, 5]);

    expect(res.rows[0].changePercent).toBe(10);
    expect(res.rows[1].changePercent).toBe(5);
  });
});
