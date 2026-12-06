/**
 * @file marketBackupSync.spec.ts
 * @description Supabase 行情最小化比對與完整備份同步行為驗證測試（涵蓋 Worker API 與前端 IndexedDB 同步）
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  InvestmentDatabase,
  clearAllInvestmentData,
  getAllFxSnapshots,
  getAllPriceSnapshots,
  getAllTrackedAssetsCache,
  getMarketSyncMetadata,
  upsertPriceSnapshot,
} from '@/db/investmentDb';
import { checkAndSyncMarketBackup } from '@/investment/utils/marketApi';
import { handleMarketRequest } from '../../../worker/market/handlers';

function createJsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

describe('Supabase 行情最小化比對與完整備份同步', () => {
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

  it('Worker GET /api/market/sync-status 應僅查詢全域最新 updated_at 與精準筆數', async () => {
    const requestedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      expect(init?.headers).toHaveProperty('Prefer', 'count=exact');

      if (url.includes('/rest/v1/market_tracked_assets')) {
        return createJsonResponse([{ updated_at: '2026-11-10T07:00:00Z' }], 200, {
          'content-range': '0-0/3',
        });
      }
      if (url.includes('/rest/v1/market_daily_prices')) {
        return createJsonResponse([{ updated_at: '2026-11-10T07:05:00Z' }], 200, {
          'content-range': '0-0/120',
        });
      }
      if (url.includes('/rest/v1/market_daily_fx')) {
        return createJsonResponse([{ updated_at: '2026-11-10T07:06:00Z' }], 200, {
          'content-range': '0-0/30',
        });
      }
      return createJsonResponse([], 404);
    };

    const res = await handleMarketRequest(
      new Request('https://example.com/api/market/sync-status', { method: 'GET' }),
      {
        SUPABASE_URL: 'https://demo.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_key',
      },
      new URL('https://example.com/api/market/sync-status'),
      { fetcher: mockFetch },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      trackedUpdatedAt: '2026-11-10T07:00:00Z',
      pricesUpdatedAt: '2026-11-10T07:05:00Z',
      fxUpdatedAt: '2026-11-10T07:06:00Z',
      trackedCount: 3,
      pricesCount: 120,
      fxCount: 30,
    });
    expect(requestedUrls.every((u) => u.includes('select=updated_at') && u.includes('limit=1'))).toBe(
      true,
    );
  });

  it('Worker GET /api/market/backup 應支援 skip 旗標與 since 增量過濾', async () => {
    const requestedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);

      if (url.includes('/rest/v1/market_daily_prices')) {
        if (url.includes('select=updated_at')) {
          return createJsonResponse([{ updated_at: '2026-11-11T07:05:00Z' }], 200, {
            'content-range': '0-0/2',
          });
        }
        return createJsonResponse([
          {
            symbol: '0050',
            price_date: '2026-11-11',
            close_price: 200,
            currency: 'TWD',
            source: 'TWSE',
            updated_at: '2026-11-11T07:05:00Z',
          },
        ]);
      }

      return createJsonResponse([], 200, { 'content-range': '*/0' });
    };

    const reqUrl =
      'https://example.com/api/market/backup?skipTracked=1&skipFx=1&sincePrices=2026-11-10T07:05:00Z';
    const res = await handleMarketRequest(
      new Request(reqUrl, { method: 'GET' }),
      {
        SUPABASE_URL: 'https://demo.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_key',
      },
      new URL(reqUrl),
      { fetcher: mockFetch },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.prices).toHaveLength(1);
    expect(body.prices[0].price).toBe(200);
    expect(
      requestedUrls.some(
        (u) => u.includes('market_daily_prices') && u.includes('updated_at=gt.2026-11-10T07%3A05%3A00Z'),
      ),
    ).toBe(true);
  });

  it('checkAndSyncMarketBackup 首次應完整備份，二次比對一致時絕不呼叫 /api/market/backup', async () => {
    // 先植入一筆本機手動改價紀錄，驗證完整備份時不會被清除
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

    let backupCalls = 0;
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
        backupCalls += 1;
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

    // 第一次：本地無備份，應執行 full 同步
    const first = await checkAndSyncMarketBackup({ dbInstance: testDb, fetcher: mockFetch });
    expect(first.ok).toBe(true);
    expect(first.mode).toBe('full');
    expect(statusCalls).toBe(1);
    expect(backupCalls).toBe(1);

    const cachedTracked = await getAllTrackedAssetsCache(testDb);
    const cachedPrices = await getAllPriceSnapshots(testDb);
    const cachedFx = await getAllFxSnapshots(testDb);
    expect(cachedTracked).toHaveLength(1);
    expect(cachedPrices).toHaveLength(2); // 1 筆遠端 + 1 筆保留之手動輸入
    expect(cachedFx).toHaveLength(1);

    // 第二次：遠端與本地完全一致，只打 sync-status，絕不打 backup
    const second = await checkAndSyncMarketBackup({ dbInstance: testDb, fetcher: mockFetch });
    expect(second.ok).toBe(true);
    expect(second.mode).toBe('up_to_date');
    expect(statusCalls).toBe(2);
    expect(backupCalls).toBe(1);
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
          trackedAssets: useUpdated ? [] : [{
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
          }],
          prices: useUpdated
            ? [{ symbol: '0050', date: '2026-11-11', price: 201, currency: 'TWD', source: 'TWSE', updatedAt: '2026-11-11T07:05:00Z' }]
            : [{ symbol: '0050', date: '2026-11-10', price: 198, currency: 'TWD', source: 'TWSE', updatedAt: '2026-11-10T07:05:00Z' }],
          fx: useUpdated
            ? []
            : [{ baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-11-10', rate: 32.5, source: 'FX', updatedAt: '2026-11-10T07:06:00Z' }],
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
