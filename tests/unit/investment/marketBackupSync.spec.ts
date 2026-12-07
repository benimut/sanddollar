/**
 * @file marketBackupSync.spec.ts
 * @description Cloudflare D1 市場行情最小化比對與依持倉標的過濾之增量同步行為驗證測試
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  InvestmentDatabase,
  addInvestmentAccount,
  addInvestmentEvent,
  clearAllInvestmentData,
  getAllFxSnapshots,
  getAllPriceSnapshots,
  getAllTrackedAssetsCache,
  getMarketSyncMetadata,
  upsertPriceSnapshot,
} from '@/db/investmentDb';
import { checkAndSyncMarketBackup } from '@/investment/utils/marketApi';
import { createD1MarketStore } from '../../../worker/market/d1Store';
import { handleMarketRequest } from '../../../worker/market/handlers';
import { createMockD1Database } from './helpers/mockCloudflare';

function createJsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

describe('Cloudflare D1 行情最小化比對與局部備份同步', () => {
  let testDb: InvestmentDatabase;
  let dbSeq = 0;

  beforeEach(async () => {
    dbSeq += 1;
    testDb = new InvestmentDatabase(`TestMarketBackupDB_${dbSeq}_${Date.now()}`);
    await clearAllInvestmentData(testDb);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await testDb.delete();
  });

  it('Worker GET /api/market/sync-status 應正確回傳 D1 最新 updated_at 與精準筆數', async () => {
    const mockD1 = createMockD1Database();
    try {
      const store = createD1MarketStore(mockD1);
      await mockD1
        .prepare(
          `INSERT INTO market_tracked_assets (
            symbol, asset_name, asset_type, currency, provider_hint, last_source,
            is_pinned, is_active, evicted_by_lru, created_at, last_accessed_at, updated_at
          ) VALUES (?, ?, ?, ?, 'auto', 'TWSE', 1, 1, 0, ?, ?, ?)`,
        )
        .bind('0050', '元大台灣50', 'tw_etf', 'TWD', '2026-11-10T07:00:00.000Z', '2026-11-10T07:00:00.000Z', '2026-11-10T07:00:00.000Z')
        .run();
      await mockD1
        .prepare(
          `INSERT INTO market_tracked_assets (
            symbol, asset_name, asset_type, currency, provider_hint, last_source,
            is_pinned, is_active, evicted_by_lru, created_at, last_accessed_at, updated_at
          ) VALUES (?, ?, ?, ?, 'auto', 'TWSE', 1, 1, 0, ?, ?, ?)`,
        )
        .bind('2330', '台積電', 'tw_stock', 'TWD', '2026-11-10T06:50:00.000Z', '2026-11-10T06:50:00.000Z', '2026-11-10T06:50:00.000Z')
        .run();
      await store.upsertDailyPrices([
        {
          symbol: '0050',
          price_date: '2026-11-09',
          close_price: 196,
          currency: 'TWD',
          source: 'TWSE',
          updated_at: '2026-11-09T07:05:00.000Z',
        },
        {
          symbol: '0050',
          price_date: '2026-11-10',
          close_price: 198,
          currency: 'TWD',
          source: 'TWSE',
          updated_at: '2026-11-10T07:05:00.000Z',
        },
        {
          symbol: '2330',
          price_date: '2026-11-10',
          close_price: 980,
          currency: 'TWD',
          source: 'TWSE',
          updated_at: '2026-11-10T07:01:00.000Z',
        },
      ]);
      await store.upsertDailyFx([
        {
          base_currency: 'USD',
          quote_currency: 'TWD',
          rate_date: '2026-11-10',
          rate: 32.5,
          source: 'ExchangeRate-API',
          updated_at: '2026-11-10T07:06:00.000Z',
        },
      ]);

      const res = await handleMarketRequest(
        new Request('https://example.com/api/market/sync-status', { method: 'GET' }),
        { MARKET_DB: mockD1 },
        new URL('https://example.com/api/market/sync-status'),
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({
        trackedUpdatedAt: '2026-11-10T07:00:00.000Z',
        pricesUpdatedAt: '2026-11-10T07:05:00.000Z',
        fxUpdatedAt: '2026-11-10T07:06:00.000Z',
        trackedCount: 2,
        pricesCount: 3,
        fxCount: 1,
      });
    } finally {
      mockD1.close();
    }
  });

  it('Worker GET /api/market/backup 應支援 skip 旗標、since 增量過濾、symbols/currencies 局部過濾與 latestOnly=1', async () => {
    const mockD1 = createMockD1Database();
    try {
      const store = createD1MarketStore(mockD1);
      await store.registerOrTouchTrackedAssets(
        [
          { symbol: '0050', assetType: 'tw_etf', currency: 'TWD' },
          { symbol: '2330', assetType: 'tw_stock', currency: 'TWD' },
        ],
        '2026-11-10T07:00:00.000Z',
      );
      await store.upsertDailyPrices([
        {
          symbol: '0050',
          price_date: '2026-11-10',
          close_price: 198,
          currency: 'TWD',
          source: 'TWSE',
          updated_at: '2026-11-10T07:05:00.000Z',
        },
        {
          symbol: '0050',
          price_date: '2026-11-11',
          close_price: 200,
          currency: 'TWD',
          source: 'TWSE',
          updated_at: '2026-11-11T07:05:00.000Z',
        },
        {
          symbol: '2330',
          price_date: '2026-11-11',
          close_price: 990,
          currency: 'TWD',
          source: 'TWSE',
          updated_at: '2026-11-11T07:05:00.000Z',
        },
      ]);
      await store.upsertDailyFx([
        {
          base_currency: 'USD',
          quote_currency: 'TWD',
          rate_date: '2026-11-10',
          rate: 32.5,
          source: 'EXR',
          updated_at: '2026-11-10T07:06:00.000Z',
        },
        {
          base_currency: 'JPY',
          quote_currency: 'TWD',
          rate_date: '2026-11-10',
          rate: 0.21,
          source: 'EXR',
          updated_at: '2026-11-10T07:06:00.000Z',
        },
      ]);

      // 1. skipTracked=1 + skipFx=1 + sincePrices + symbols=0050：僅回傳 0050 增量價格
      const incUrl =
        'https://example.com/api/market/backup?skipTracked=1&skipFx=1&sincePrices=2026-11-10T07:05:00.000Z&symbols=0050';
      const incRes = await handleMarketRequest(
        new Request(incUrl, { method: 'GET' }),
        { MARKET_DB: mockD1 },
        new URL(incUrl),
      );
      expect(incRes.status).toBe(200);
      const incBody = (await incRes.json()) as {
        trackedAssets: unknown[];
        prices: Array<{ symbol: string; date: string; price: number }>;
        fx: unknown[];
      };
      expect(incBody.trackedAssets).toEqual([]);
      expect(incBody.fx).toEqual([]);
      expect(incBody.prices).toHaveLength(1);
      expect(incBody.prices[0]).toMatchObject({ symbol: '0050', date: '2026-11-11', price: 200 });

      // 2. latestOnly=1 + currencies=USD：每檔只取最新 1 筆且只回傳 USD 匯率
      const latestUrl = 'https://example.com/api/market/backup?latestOnly=1&currencies=USD';
      const latestRes = await handleMarketRequest(
        new Request(latestUrl, { method: 'GET' }),
        { MARKET_DB: mockD1 },
        new URL(latestUrl),
      );
      expect(latestRes.status).toBe(200);
      const latestBody = (await latestRes.json()) as {
        prices: Array<{ symbol: string; date: string }>;
        fx: Array<{ baseCurrency: string }>;
      };
      expect(latestBody.prices).toHaveLength(2);
      expect(latestBody.prices.find((p) => p.symbol === '0050')?.date).toBe('2026-11-11');
      expect(latestBody.fx).toHaveLength(1);
      expect(latestBody.fx[0].baseCurrency).toBe('USD');
    } finally {
      mockD1.close();
    }
  });

  it('空帳本首次 checkAndSyncMarketBackup 應帶 latestOnly=1；二次比對一致時絕不重複呼叫 backup', async () => {
    // 預植一筆手動改價紀錄，驗證完整同步時保留使用者手動價格
    await upsertPriceSnapshot(
      {
        symbol: '0050',
        date: '2026-11-01',
        price: 177,
        currency: 'TWD',
        source: '手動輸入',
        updatedAt: 999,
      },
      testDb,
    );

    const backupUrls: string[] = [];
    let statusCalls = 0;
    const remoteStatus = {
      trackedUpdatedAt: '2026-11-10T07:00:00Z',
      pricesUpdatedAt: '2026-11-10T07:05:00Z',
      fxUpdatedAt: '2026-11-10T07:06:00Z',
      trackedCount: 1,
      pricesCount: 1,
      fxCount: 1,
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/market/sync-status')) {
        statusCalls += 1;
        return createJsonResponse(remoteStatus);
      }
      if (url.includes('/api/market/backup')) {
        backupUrls.push(url);
        return createJsonResponse({
          trackedAssets: [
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
          ],
          prices: [
            {
              symbol: '0050',
              date: '2026-11-10',
              price: 198,
              currency: 'TWD',
              source: 'TWSE',
              updatedAt: '2026-11-10T07:05:00Z',
            },
          ],
          fx: [
            {
              baseCurrency: 'USD',
              quoteCurrency: 'TWD',
              date: '2026-11-10',
              rate: 32.5,
              source: 'FX',
              updatedAt: '2026-11-10T07:06:00Z',
            },
          ],
          status: remoteStatus,
        });
      }
      return createJsonResponse({}, 404);
    };

    const first = await checkAndSyncMarketBackup({ dbInstance: testDb, fetcher: mockFetch });
    expect(first.ok).toBe(true);
    expect(first.mode).toBe('full');
    expect(statusCalls).toBe(1);
    expect(backupUrls).toHaveLength(1);
    expect(backupUrls[0]).toContain('latestOnly=1');

    const cachedTracked = await getAllTrackedAssetsCache(testDb);
    const cachedPrices = await getAllPriceSnapshots(testDb);
    const cachedFx = await getAllFxSnapshots(testDb);
    expect(cachedTracked).toHaveLength(1);
    expect(cachedPrices).toHaveLength(2);
    expect(cachedFx).toHaveLength(1);

    // 二次同步且標的未新增：僅呼叫 sync-status
    const second = await checkAndSyncMarketBackup({ dbInstance: testDb, fetcher: mockFetch });
    expect(second.ok).toBe(true);
    expect(second.mode).toBe('up_to_date');
    expect(statusCalls).toBe(2);
    expect(backupUrls).toHaveLength(1);
  });

  it('有本機持倉標的時應帶 symbols 與 currencies 局部同步；新增交易標的後即使遠端時間戳未變也會自動補同步', async () => {
    const accId = await addInvestmentAccount(
      {
        name: '局部同步測試帳戶',
        initialCapitalTwd: 500000,
        initialCapitalDate: '2026-01-01',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      testDb,
    );
    await addInvestmentEvent(
      {
        accountId: accId,
        date: '2026-11-01',
        type: 'buy',
        currency: 'USD',
        symbol: 'VOO',
        assetName: 'Vanguard S&P 500 ETF',
        assetType: 'us_etf',
        quantity: 2,
        unitPrice: 500,
        fee: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      testDb,
    );

    const backupUrls: string[] = [];
    const fixedStatus = {
      trackedUpdatedAt: '2026-11-10T07:00:00Z',
      pricesUpdatedAt: '2026-11-10T07:05:00Z',
      fxUpdatedAt: '2026-11-10T07:06:00Z',
      trackedCount: 51,
      pricesCount: 200,
      fxCount: 10,
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/market/sync-status')) {
        return createJsonResponse(fixedStatus);
      }
      if (url.includes('/api/market/backup')) {
        backupUrls.push(url);
        return createJsonResponse({
          trackedAssets: [],
          prices: [],
          fx: [],
          status: fixedStatus,
        });
      }
      return createJsonResponse({}, 404);
    };

    const first = await checkAndSyncMarketBackup({ dbInstance: testDb, fetcher: mockFetch });
    expect(first.mode).toBe('full');
    expect(backupUrls[0]).toContain('symbols=VOO');
    expect(backupUrls[0]).toContain('currencies=USD');
    expect(backupUrls[0]).not.toContain('latestOnly=1');

    // 新增第二檔標的 2330，遠端時間戳維持不變：應以 incremental 模式補齊該組標的完整價格（不帶 skipPrices / sincePrices）
    await addInvestmentEvent(
      {
        accountId: accId,
        date: '2026-11-05',
        type: 'buy',
        currency: 'TWD',
        symbol: '2330',
        assetName: '台積電',
        assetType: 'tw_stock',
        quantity: 10,
        unitPrice: 980,
        fee: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      testDb,
    );

    const second = await checkAndSyncMarketBackup({ dbInstance: testDb, fetcher: mockFetch });
    expect(second.ok).toBe(true);
    expect(second.mode).toBe('incremental');
    expect(backupUrls).toHaveLength(2);
    expect(backupUrls[1]).toContain('symbols=2330%2CVOO');
    expect(backupUrls[1]).not.toContain('skipPrices=1');
    expect(backupUrls[1]).not.toContain('sincePrices=');
    const meta = await getMarketSyncMetadata(testDb);
    expect(meta?.syncedSymbolsKey).toContain('2330');
    expect(meta?.syncedSymbolsKey).toContain('VOO');
  });

  it('遠端價格有新增時應僅以 sincePrices 增量同步並跳過未變動表', async () => {
    const requestedBackupUrls: string[] = [];
    const initialStatus = {
      trackedUpdatedAt: '2026-11-10T07:00:00Z',
      pricesUpdatedAt: '2026-11-10T07:05:00Z',
      fxUpdatedAt: '2026-11-10T07:06:00Z',
      trackedCount: 1,
      pricesCount: 1,
      fxCount: 1,
    };
    const updatedStatus = {
      ...initialStatus,
      pricesUpdatedAt: '2026-11-11T07:05:00Z',
      pricesCount: 2,
    };
    let useUpdated = false;

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/market/sync-status')) {
        return createJsonResponse(useUpdated ? updatedStatus : initialStatus);
      }
      if (url.includes('/api/market/backup')) {
        requestedBackupUrls.push(url);
        return createJsonResponse({
          trackedAssets: useUpdated
            ? []
            : [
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
              ],
          prices: useUpdated
            ? [
                {
                  symbol: '0050',
                  date: '2026-11-11',
                  price: 201,
                  currency: 'TWD',
                  source: 'TWSE',
                  updatedAt: '2026-11-11T07:05:00Z',
                },
              ]
            : [
                {
                  symbol: '0050',
                  date: '2026-11-10',
                  price: 198,
                  currency: 'TWD',
                  source: 'TWSE',
                  updatedAt: '2026-11-10T07:05:00Z',
                },
              ],
          fx: useUpdated
            ? []
            : [
                {
                  baseCurrency: 'USD',
                  quoteCurrency: 'TWD',
                  date: '2026-11-10',
                  rate: 32.5,
                  source: 'FX',
                  updatedAt: '2026-11-10T07:06:00Z',
                },
              ],
          status: useUpdated ? updatedStatus : initialStatus,
        });
      }
      return createJsonResponse({}, 404);
    };

    await checkAndSyncMarketBackup({ dbInstance: testDb, fetcher: mockFetch });
    useUpdated = true;

    const incRes = await checkAndSyncMarketBackup({ dbInstance: testDb, fetcher: mockFetch });
    expect(incRes.ok).toBe(true);
    expect(incRes.mode).toBe('incremental');
    expect(requestedBackupUrls[1]).toContain('skipTracked=1');
    expect(requestedBackupUrls[1]).toContain('skipFx=1');
    expect(requestedBackupUrls[1]).toContain('sincePrices=2026-11-10T07%3A05%3A00Z');

    const prices = await getAllPriceSnapshots(testDb);
    expect(prices).toHaveLength(2);
    const meta = await getMarketSyncMetadata(testDb);
    expect(meta?.pricesCount).toBe(2);
  });
});
