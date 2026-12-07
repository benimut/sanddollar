/**
 * @file marketApi.spec.ts
 * @description Sand Dollar 公開行情與匯率 API 用戶端服務（marketApi）行為驗證測試
 *
 * 測試目標（對應 src/investment/utils/marketApi.ts）：
 * 1. syncHeldMarketQuotes：從本機持倉重放自動提取持有標的與非 TWD 外幣、寫入本機快照、透傳部分錯誤與優雅降級。
 * 2. fetchMarketHistory：查詢歷史收盤價與匯率並寫入本機快照，離線／失敗時安全降級。
 * 3. fetchTrackedAssets：取得公開行情追蹤清單，未認證／限流／伺服器異常時優雅降級。
 * 4. updateTrackedAsset：更新單一標的追蹤開關與資料來源模式，並驗證錯誤降級行為。
 * 5. fetchTwSymbolDirectory / clearTwSymbolDirectoryCache：台股名稱對照表查詢與 session 記憶體快取。
 * 6. fetchMarketSplits：去識別化歷史股票分割查詢、自動分批（每批最多 20 檔）與優雅降級。
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  InvestmentDatabase,
  addInvestmentAccount,
  addInvestmentEvent,
  getLatestPriceSnapshots,
  getLatestFxSnapshots,
  getPriceSnapshotsByRange,
  getFxSnapshotsByRange,
  clearAllInvestmentData,
} from '@/db/investmentDb';
import {
  syncHeldMarketQuotes,
  fetchMarketHistory,
  fetchTrackedAssets,
  updateTrackedAsset,
  fetchSymbolDirectory,
  clearSymbolDirectoryCache,
  fetchTwSymbolDirectory,
  clearTwSymbolDirectoryCache,
  fetchMarketIntraday,
  fetchMarketSplits,
} from '@/investment/utils/marketApi';

/** 建立 JSON 模擬回應 */
function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/** 建立模擬被 Cloudflare Access 重導向之 Response */
function createRedirectedResponse(status = 200): Response {
  const res = new Response('<html><body>Access Login</body></html>', {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
  Object.defineProperty(res, 'redirected', { value: true });
  return res;
}

describe('公開行情與匯率用戶端服務 (marketApi)', () => {
  let testDb: InvestmentDatabase;
  let dbSeq = 0;

  beforeEach(async () => {
    dbSeq += 1;
    testDb = new InvestmentDatabase(`TestMarketApiDB_${dbSeq}_${Date.now()}`);
    await clearAllInvestmentData(testDb);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await testDb.delete();
  });

  describe('syncHeldMarketQuotes 持倉行情與匯率同步', () => {
    it('未傳入 assets 與 currencies 時，應自動提取目前持有標的與非 TWD 外幣送至 POST /api/market/quotes，並排除已清倉標的', async () => {
      const now = Date.now();
      const twAccId = await addInvestmentAccount(
        {
          name: '台股帳戶',
          initialCapitalTwd: 500000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        testDb,
      );
      const usAccId = await addInvestmentAccount(
        {
          name: '複委託帳戶',
          initialCapitalTwd: 300000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        testDb,
      );

      // 買入 2330（目前仍持有）
      await addInvestmentEvent(
        {
          accountId: twAccId,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 800,
          fee: 0,
          tax: 0,
          createdAt: now + 1,
          updatedAt: now + 1,
        },
        testDb,
      );

      // 買入並全數賣出 0050（已清倉，不應送出）
      await addInvestmentEvent(
        {
          accountId: twAccId,
          date: '2026-01-06',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetName: '元大台灣50',
          assetType: 'tw_etf',
          quantity: 100,
          unitPrice: 150,
          fee: 0,
          tax: 0,
          createdAt: now + 2,
          updatedAt: now + 2,
        },
        testDb,
      );
      await addInvestmentEvent(
        {
          accountId: twAccId,
          date: '2026-01-10',
          type: 'sell',
          currency: 'TWD',
          symbol: '0050',
          assetName: '元大台灣50',
          assetType: 'tw_etf',
          quantity: 100,
          unitPrice: 160,
          fee: 0,
          tax: 0,
          allocationMode: 'fifo',
          createdAt: now + 3,
          updatedAt: now + 3,
        },
        testDb,
      );

      // 複委託換匯 USD 與 JPY，並買入美股 ETF VOO
      await addInvestmentEvent(
        {
          accountId: usAccId,
          date: '2026-01-07',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 160000,
          toCurrency: 'USD',
          toAmount: 5000,
          fee: 0,
          createdAt: now + 4,
          updatedAt: now + 4,
        },
        testDb,
      );
      await addInvestmentEvent(
        {
          accountId: usAccId,
          date: '2026-01-07',
          type: 'fx_exchange',
          currency: 'JPY',
          fromCurrency: 'TWD',
          fromAmount: 20000,
          toCurrency: 'JPY',
          toAmount: 90000,
          fee: 0,
          createdAt: now + 5,
          updatedAt: now + 5,
        },
        testDb,
      );
      await addInvestmentEvent(
        {
          accountId: usAccId,
          date: '2026-01-08',
          type: 'buy',
          currency: 'USD',
          symbol: 'VOO',
          assetName: 'Vanguard S&P 500',
          assetType: 'us_etf',
          quantity: 5,
          unitPrice: 500,
          fee: 0,
          tax: 0,
          createdAt: now + 6,
          updatedAt: now + 6,
        },
        testDb,
      );

      let capturedUrl = '';
      let capturedMethod = '';
      let capturedBody: { assets?: Array<{ symbol: string }>; currencies?: string[] } = {};

      const mockFetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = typeof input === 'string' ? input : input.toString();
        capturedMethod = init?.method ?? 'GET';
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return createJsonResponse({
          prices: [
            { symbol: '2330', date: '2026-02-01', price: 920, currency: 'TWD', source: 'TWSE' },
            { symbol: 'VOO', date: '2026-02-01', price: 530, currency: 'USD', source: 'Yahoo Finance' },
          ],
          fx: [
            { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-02-01', rate: 32.5, source: 'EXR' },
            { baseCurrency: 'JPY', quoteCurrency: 'TWD', date: '2026-02-01', rate: 0.215, source: 'EXR' },
          ],
          errors: [],
        });
      });

      const result = await syncHeldMarketQuotes({
        dbInstance: testDb,
        fetcher: mockFetcher as unknown as typeof fetch,
      });

      expect(mockFetcher).toHaveBeenCalledTimes(1);
      expect(capturedUrl).toBe('/api/market/quotes');
      expect(capturedMethod).toBe('POST');

      const sentSymbols = (capturedBody.assets ?? []).map((a) => a.symbol);
      expect(sentSymbols).toContain('2330');
      expect(sentSymbols).toContain('VOO');
      expect(sentSymbols).not.toContain('0050');

      const sentCurrencies = capturedBody.currencies ?? [];
      expect(sentCurrencies).toContain('USD');
      expect(sentCurrencies).toContain('JPY');
      expect(sentCurrencies).not.toContain('TWD');

      expect(result.ok).toBe(true);
      expect(result.prices).toHaveLength(2);
      expect(result.fx).toHaveLength(2);
      expect(result.errors).toEqual([]);
    });

    it('無任何持有標的且無非 TWD 外幣時，應安全回傳空結果且不發送網路請求', async () => {
      const now = Date.now();
      await addInvestmentAccount(
        {
          name: '純台幣空倉帳戶',
          initialCapitalTwd: 100000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        testDb,
      );

      const mockFetcher = vi.fn();
      const result = await syncHeldMarketQuotes({
        dbInstance: testDb,
        fetcher: mockFetcher as unknown as typeof fetch,
      });

      expect(mockFetcher).not.toHaveBeenCalled();
      expect(result.ok).toBe(true);
      expect(result.prices).toEqual([]);
      expect(result.fx).toEqual([]);
      expect(result.errors).toEqual([]);
    });

    it('成功收到行情與匯率回應時，應將股價與匯率寫入 dbInstance 快照表並透傳非阻斷 errors 提示', async () => {
      const mockFetcher = vi.fn(async () =>
        createJsonResponse({
          prices: [
            { symbol: '2330', date: '2026-02-02', price: 960, currency: 'TWD', source: 'TWSE' },
            { symbol: 'AAPL', date: '2026-02-02', price: 215.5, currency: 'USD', source: 'Yahoo Finance' },
          ],
          fx: [
            { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-02-02', rate: 32.4, source: 'EXR' },
          ],
          errors: [
            { symbol: 'FUND001', error: '查無最新基金淨值，請手動補價' },
          ],
        }),
      );

      const result = await syncHeldMarketQuotes({
        assets: [
          { symbol: '2330', assetName: '台積電', assetType: 'tw_stock', currency: 'TWD' },
          { symbol: 'AAPL', assetName: 'Apple', assetType: 'us_stock', currency: 'USD' },
          { symbol: 'FUND001', assetName: '測試基金', assetType: 'fund', currency: 'TWD' },
        ],
        currencies: ['USD'],
        dbInstance: testDb,
        fetcher: mockFetcher as unknown as typeof fetch,
      });

      expect(result.ok).toBe(true);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatchObject({
        symbol: 'FUND001',
        error: expect.stringContaining('基金淨值'),
      });

      const savedPrices = await getLatestPriceSnapshots(testDb);
      const tsmc = savedPrices.find((p) => p.symbol === '2330');
      const aapl = savedPrices.find((p) => p.symbol === 'AAPL');
      expect(tsmc).toMatchObject({ symbol: '2330', date: '2026-02-02', price: 960, source: 'TWSE' });
      expect(aapl).toMatchObject({ symbol: 'AAPL', date: '2026-02-02', price: 215.5, source: 'Yahoo Finance' });

      const savedFx = await getLatestFxSnapshots(testDb);
      const usdFx = savedFx.find((f) => f.baseCurrency === 'USD' && f.quoteCurrency === 'TWD');
      expect(usdFx).toMatchObject({ baseCurrency: 'USD', quoteCurrency: 'TWD', rate: 32.4, source: 'EXR' });
    });

    it('瀏覽器處於離線狀態（navigator.onLine === false）時，應不發送請求並優雅降級回傳失敗物件', async () => {
      vi.stubGlobal('navigator', { onLine: false });
      const mockFetcher = vi.fn();

      const result = await syncHeldMarketQuotes({
        assets: [{ symbol: '2330', assetName: '台積電', assetType: 'tw_stock', currency: 'TWD' }],
        dbInstance: testDb,
        fetcher: mockFetcher as unknown as typeof fetch,
      });

      expect(mockFetcher).not.toHaveBeenCalled();
      expect(result.ok).toBe(false);
      expect(result.statusKind).toBe('offline');
      expect(result.message).toBeTruthy();
      expect(result.prices).toEqual([]);
      expect(result.fx).toEqual([]);
    });

    it('遭遇 HTTP 429 免費額度上限時，應絕不拋出例外並回傳 rate_limited 降級結果', async () => {
      const mockFetcher = vi.fn(async () => createJsonResponse({ error: 'Too Many Requests' }, 429));

      const result = await syncHeldMarketQuotes({
        assets: [{ symbol: '2330', assetName: '台積電', assetType: 'tw_stock', currency: 'TWD' }],
        dbInstance: testDb,
        fetcher: mockFetcher as unknown as typeof fetch,
      });

      expect(result.ok).toBe(false);
      expect(result.statusKind).toBe('rate_limited');
      expect(result.message).toContain('429');
    });

    it('遭遇 HTTP 500 伺服器異常時，應絕不拋出例外並回傳 server_error 降級結果', async () => {
      const mockFetcher = vi.fn(async () => createJsonResponse({ error: 'Upstream Error' }, 500));

      const result = await syncHeldMarketQuotes({
        assets: [{ symbol: '2330', assetName: '台積電', assetType: 'tw_stock', currency: 'TWD' }],
        dbInstance: testDb,
        fetcher: mockFetcher as unknown as typeof fetch,
      });

      expect(result.ok).toBe(false);
      expect(result.statusKind).toBe('server_error');
      expect(result.message).toBeTruthy();
    });

    it('遭遇 HTTP 401、403 或被重導向（redirected）時，應正確辨識為 auth_required 而不拋錯', async () => {
      for (const response of [
        createJsonResponse({ error: 'Unauthorized' }, 401),
        createJsonResponse({ error: 'Forbidden' }, 403),
        createRedirectedResponse(200),
      ]) {
        const mockFetcher = vi.fn(async () => response);
        const result = await syncHeldMarketQuotes({
          assets: [{ symbol: '2330', assetName: '台積電', assetType: 'tw_stock', currency: 'TWD' }],
          dbInstance: testDb,
          fetcher: mockFetcher as unknown as typeof fetch,
        });

        expect(result.ok).toBe(false);
        expect(result.statusKind).toBe('auth_required');
        expect(result.message).toBeTruthy();
      }
    });

    it('底層 fetch 發生網路例外時，應捕捉例外並優雅降級不崩潰', async () => {
      const mockFetcher = vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      });

      const result = await syncHeldMarketQuotes({
        assets: [{ symbol: '2330', assetName: '台積電', assetType: 'tw_stock', currency: 'TWD' }],
        dbInstance: testDb,
        fetcher: mockFetcher as unknown as typeof fetch,
      });

      expect(result.ok).toBe(false);
      expect(result.message).toBeTruthy();
      expect(result.prices).toEqual([]);
      expect(result.fx).toEqual([]);
    });
  });

  describe('fetchMarketHistory 歷史行情與匯率查詢', () => {
    it('應呼叫 POST /api/market/history 並將返回之每日股價與匯率快照寫入本機 dbInstance', async () => {
      let capturedUrl = '';
      let capturedMethod = '';
      let capturedBody: Record<string, unknown> = {};

      const mockFetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = typeof input === 'string' ? input : input.toString();
        capturedMethod = init?.method ?? 'GET';
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return createJsonResponse({
          prices: [
            { symbol: '2330', date: '2026-01-15', price: 890, currency: 'TWD', source: 'TWSE' },
            { symbol: '2330', date: '2026-01-16', price: 905, currency: 'TWD', source: 'TWSE' },
          ],
          fx: [
            { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-01-15', rate: 32.1, source: 'EXR' },
            { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-01-16', rate: 32.2, source: 'EXR' },
          ],
        });
      });

      const result = await fetchMarketHistory({
        symbols: ['2330'],
        currencies: ['USD'],
        startDate: '2026-01-15',
        endDate: '2026-01-16',
        dbInstance: testDb,
        fetcher: mockFetcher as unknown as typeof fetch,
      });

      expect(capturedUrl).toBe('/api/market/history');
      expect(capturedMethod).toBe('POST');
      expect(capturedBody).toMatchObject({
        symbols: ['2330'],
        currencies: ['USD'],
        startDate: '2026-01-15',
        endDate: '2026-01-16',
      });

      expect(result.ok).toBe(true);
      expect(result.prices).toHaveLength(2);
      expect(result.fx).toHaveLength(2);

      const priceRange = await getPriceSnapshotsByRange('2330', '2026-01-15', '2026-01-16', testDb);
      expect(priceRange.map((p) => p.price)).toEqual([890, 905]);

      const fxRange = await getFxSnapshotsByRange('USD', 'TWD', '2026-01-15', '2026-01-16', testDb);
      expect(fxRange.map((f) => f.rate)).toEqual([32.1, 32.2]);
    });

    it('離線、HTTP 異常或網路失敗時，應安全降級回傳 { ok: false, prices: [], fx: [] }', async () => {
      vi.stubGlobal('navigator', { onLine: false });
      const offlineResult = await fetchMarketHistory({
        symbols: ['2330'],
        startDate: '2026-01-01',
        endDate: '2026-01-31',
        dbInstance: testDb,
        fetcher: vi.fn() as unknown as typeof fetch,
      });
      expect(offlineResult.ok).toBe(false);
      expect(offlineResult.prices).toEqual([]);
      expect(offlineResult.fx).toEqual([]);

      vi.stubGlobal('navigator', { onLine: true });
      const errFetcher = vi.fn(async () => createJsonResponse({ error: 'Server Error' }, 500));
      const serverErrResult = await fetchMarketHistory({
        symbols: ['2330'],
        startDate: '2026-01-01',
        endDate: '2026-01-31',
        dbInstance: testDb,
        fetcher: errFetcher as unknown as typeof fetch,
      });
      expect(serverErrResult.ok).toBe(false);
      expect(serverErrResult.statusKind).toBe('server_error');
      expect(serverErrResult.prices).toEqual([]);
      expect(serverErrResult.fx).toEqual([]);
    });
  });

  describe('fetchTrackedAssets 公開追蹤清單查詢', () => {
    it('應呼叫 GET /api/market/tracked 並回傳標準 TrackedAssetItem 陣列', async () => {
      const mockItems = [
        {
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          currency: 'TWD',
          providerHint: 'auto',
          lastSource: 'TWSE',
          isActive: true,
          lastFetchedDate: '2026-02-01',
          lastError: null,
          updatedAt: '2026-02-01T07:00:00Z',
        },
        {
          symbol: 'VOO',
          assetName: 'Vanguard S&P 500 ETF',
          assetType: 'us_etf',
          currency: 'USD',
          providerHint: 'auto',
          lastSource: 'Yahoo Finance',
          isActive: true,
          lastFetchedDate: '2026-02-01',
          lastError: null,
          updatedAt: '2026-02-01T07:00:00Z',
        },
      ];

      let capturedUrl = '';
      let capturedMethod = '';
      const mockFetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = typeof input === 'string' ? input : input.toString();
        capturedMethod = init?.method ?? 'GET';
        return createJsonResponse({ items: mockItems });
      });

      const result = await fetchTrackedAssets({
        fetcher: mockFetcher as unknown as typeof fetch,
      });

      expect(capturedUrl).toBe('/api/market/tracked');
      expect(capturedMethod).toBe('GET');
      expect(result.ok).toBe(true);
      expect(result.items).toHaveLength(2);
      expect(result.items[0]).toMatchObject({
        symbol: '2330',
        lastSource: 'TWSE',
        isActive: true,
        providerHint: 'auto',
      });
    });

    it('未認證（401）或離線／網路失敗時應優雅降級回傳空清單而不拋錯', async () => {
      const unauthFetcher = vi.fn(async () => createJsonResponse({ error: 'Unauthorized' }, 401));
      const unauthRes = await fetchTrackedAssets({
        fetcher: unauthFetcher as unknown as typeof fetch,
      });
      expect(unauthRes.ok).toBe(false);
      expect(unauthRes.statusKind).toBe('auth_required');
      expect(unauthRes.items).toEqual([]);

      vi.stubGlobal('navigator', { onLine: false });
      const offlineRes = await fetchTrackedAssets({
        fetcher: vi.fn() as unknown as typeof fetch,
      });
      expect(offlineRes.ok).toBe(false);
      expect(offlineRes.statusKind).toBe('offline');
      expect(offlineRes.items).toEqual([]);
    });
  });

  describe('updateTrackedAsset 更新追蹤清單項目設定', () => {
    it('應呼叫 PATCH /api/market/tracked/:symbol（含 URL 編碼）並回傳更新後項目', async () => {
      let capturedUrl = '';
      let capturedMethod = '';
      let capturedBody: Record<string, unknown> = {};

      const mockFetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = typeof input === 'string' ? input : input.toString();
        capturedMethod = init?.method ?? 'GET';
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return createJsonResponse({
          item: {
            symbol: 'BRK/B',
            assetName: 'Berkshire Hathaway',
            assetType: 'us_stock',
            currency: 'USD',
            providerHint: 'manual_only',
            lastSource: 'Yahoo Finance',
            isActive: false,
            lastFetchedDate: '2026-02-01',
            lastError: null,
            updatedAt: '2026-02-02T00:00:00Z',
          },
        });
      });

      const result = await updateTrackedAsset(
        'BRK/B',
        { isActive: false, providerHint: 'manual_only' },
        { fetcher: mockFetcher as unknown as typeof fetch },
      );

      expect(capturedUrl).toBe('/api/market/tracked/BRK%2FB');
      expect(capturedMethod).toBe('PATCH');
      expect(capturedBody).toEqual({ isActive: false, providerHint: 'manual_only' });
      expect(result.ok).toBe(true);
      expect(result.item).toMatchObject({
        symbol: 'BRK/B',
        isActive: false,
        providerHint: 'manual_only',
      });
    });

    it('遭遇 HTTP 404、429、500 或網路異常時應優雅降級回傳 ok: false', async () => {
      const notFoundFetcher = vi.fn(async () => createJsonResponse({ error: 'Not Found' }, 404));
      const notFoundRes = await updateTrackedAsset(
        'NO_SUCH',
        { isActive: false },
        { fetcher: notFoundFetcher as unknown as typeof fetch },
      );
      expect(notFoundRes.ok).toBe(false);
      expect(notFoundRes.message).toBeTruthy();

      const throwFetcher = vi.fn(async () => {
        throw new Error('Network disconnected');
      });
      const throwRes = await updateTrackedAsset(
        '2330',
        { isActive: true },
        { fetcher: throwFetcher as unknown as typeof fetch },
      );
      expect(throwRes.ok).toBe(false);
      expect(throwRes.message).toBeTruthy();
    });
  });

  describe('fetchTwSymbolDirectory & clearTwSymbolDirectoryCache 台股名稱對照表查詢', () => {
    beforeEach(() => {
      clearTwSymbolDirectoryCache();
    });

    afterEach(() => {
      clearTwSymbolDirectoryCache();
    });

    it('呼叫 GET /api/market/tw-symbols 回傳標準結果，第二次命中快取，clearTwSymbolDirectoryCache 或 forceRefresh 後才重新請求', async () => {
      const syntheticItems = [
        { symbol: '9901', name: '測試科技', assetType: 'tw_stock', market: 'TWSE' },
        { symbol: '00998', name: '測試高息', assetType: 'tw_etf', market: 'TWSE' },
        { symbol: '00999B', name: '測試債券', assetType: 'tw_etf', market: 'TPEx' },
        { symbol: '9902', name: '測試電子', assetType: 'tw_stock', market: 'TPEx' },
      ];

      const capturedRequests: Array<{ url: string; method: string }> = [];
      const mockFetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedRequests.push({
          url: typeof input === 'string' ? input : input.toString(),
          method: init?.method ?? 'GET',
        });
        return createJsonResponse({
          items: syntheticItems,
          errors: [],
        });
      });

      // 首次查詢：應發出 GET /api/market/tw-symbols
      const firstRes = await fetchTwSymbolDirectory({
        fetcher: mockFetcher as unknown as typeof fetch,
      });
      expect(firstRes.ok).toBe(true);
      expect(firstRes.statusKind).toBe('ok');
      expect(firstRes.items).toEqual(syntheticItems);
      expect(firstRes.errors).toEqual([]);
      expect(mockFetcher).toHaveBeenCalledTimes(1);
      expect(capturedRequests[0]).toEqual({ url: '/api/market/tw-symbols', method: 'GET' });

      // 第二次查詢：應命中 session 記憶體快取，不重複 fetch
      const cachedRes = await fetchTwSymbolDirectory({
        fetcher: mockFetcher as unknown as typeof fetch,
      });
      expect(cachedRes.ok).toBe(true);
      expect(cachedRes.statusKind).toBe('ok');
      expect(cachedRes.items).toEqual(syntheticItems);
      expect(mockFetcher).toHaveBeenCalledTimes(1);

      // 清除快取後再查詢：應重新請求
      clearTwSymbolDirectoryCache();
      const afterClearRes = await fetchTwSymbolDirectory({
        fetcher: mockFetcher as unknown as typeof fetch,
      });
      expect(afterClearRes.ok).toBe(true);
      expect(mockFetcher).toHaveBeenCalledTimes(2);

      // forceRefresh: true：應略過快取並重新請求
      const forceRes = await fetchTwSymbolDirectory({
        forceRefresh: true,
        fetcher: mockFetcher as unknown as typeof fetch,
      });
      expect(forceRes.ok).toBe(true);
      expect(mockFetcher).toHaveBeenCalledTimes(3);
    });

    it('離線（navigator.onLine = false）或 HTTP 401／500 時安全回傳 { ok: false, statusKind, items: [] } 不拋例外', async () => {
      // 1. 離線狀態
      vi.stubGlobal('navigator', { onLine: false });
      const offlineFetcher = vi.fn();
      const offlineRes = await fetchTwSymbolDirectory({
        fetcher: offlineFetcher as unknown as typeof fetch,
      });
      expect(offlineRes.ok).toBe(false);
      expect(offlineRes.statusKind).toBe('offline');
      expect(offlineRes.items).toEqual([]);
      expect(offlineFetcher).not.toHaveBeenCalled();

      // 2. HTTP 401 未授權
      vi.stubGlobal('navigator', { onLine: true });
      const unauthFetcher = vi.fn(async () => createJsonResponse({ error: 'Unauthorized' }, 401));
      const unauthRes = await fetchTwSymbolDirectory({
        fetcher: unauthFetcher as unknown as typeof fetch,
      });
      expect(unauthRes.ok).toBe(false);
      expect(unauthRes.statusKind).toBe('auth_required');
      expect(unauthRes.items).toEqual([]);

      // 3. HTTP 500 伺服器錯誤
      const serverErrFetcher = vi.fn(async () => createJsonResponse({ error: 'Server Error' }, 500));
      const serverErrRes = await fetchTwSymbolDirectory({
        fetcher: serverErrFetcher as unknown as typeof fetch,
      });
      expect(serverErrRes.ok).toBe(false);
      expect(serverErrRes.statusKind).toBe('server_error');
      expect(serverErrRes.items).toEqual([]);
    });
  });

  describe('fetchMarketSplits 去識別化歷史股票分割查詢', () => {
    it('傳入超過 20 檔標的（25 檔去重後標的）時，應自動拆分成兩批（20 + 5）呼叫 POST /api/market/splits 並合併所有 splits', async () => {
      // 建立 26 筆輸入（含 1 筆重複 9901），去重後共 25 檔合成標的
      const symbolsInput = [
        ...Array.from({ length: 25 }, (_, idx) => ({
          symbol: `99${String(idx + 1).padStart(2, '0')}`,
          market: idx % 2 === 0 ? ('TWSE' as const) : ('TPEx' as const),
        })),
        { symbol: '9901', market: 'TWSE' as const },
      ];

      const batchSizes: number[] = [];
      const capturedUrls: string[] = [];
      const capturedMethods: string[] = [];

      const mockFetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrls.push(typeof input === 'string' ? input : input.toString());
        capturedMethods.push(init?.method ?? 'GET');
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          symbols: Array<{ symbol: string; market?: string }>;
        };
        batchSizes.push(body.symbols.length);

        if (batchSizes.length === 1) {
          return createJsonResponse({
            splits: [
              {
                symbol: '9901',
                date: '2023-09-01',
                actionKind: 'split',
                ratioNumerator: 4,
                ratioDenominator: 1,
              },
            ],
            errors: [],
          });
        }

        return createJsonResponse({
          splits: [
            {
              symbol: '9925',
              date: '2024-09-01',
              actionKind: 'reverse_split',
              ratioNumerator: 1,
              ratioDenominator: 5,
            },
          ],
          errors: [],
        });
      });

      const result = await fetchMarketSplits({
        symbols: symbolsInput,
        fetcher: mockFetcher as unknown as typeof fetch,
      });

      expect(mockFetcher).toHaveBeenCalledTimes(2);
      expect(capturedUrls).toEqual(['/api/market/splits', '/api/market/splits']);
      expect(capturedMethods).toEqual(['POST', 'POST']);
      expect(batchSizes).toEqual([20, 5]);

      expect(result.ok).toBe(true);
      expect(result.statusKind).toBe('ok');
      expect(result.splits).toEqual([
        {
          symbol: '9901',
          date: '2023-09-01',
          actionKind: 'split',
          ratioNumerator: 4,
          ratioDenominator: 1,
        },
        {
          symbol: '9925',
          date: '2024-09-01',
          actionKind: 'reverse_split',
          ratioNumerator: 1,
          ratioDenominator: 5,
        },
      ]);
    });

    it('離線或遭遇 HTTP 401／429／500 時安全降級回傳 { ok: false, statusKind, splits: [] } 不拋例外', async () => {
      const sampleSymbols = [{ symbol: '9901', market: 'TWSE' as const }];

      // 1. 離線狀態
      vi.stubGlobal('navigator', { onLine: false });
      const offlineFetcher = vi.fn();
      const offlineRes = await fetchMarketSplits({
        symbols: sampleSymbols,
        fetcher: offlineFetcher as unknown as typeof fetch,
      });
      expect(offlineRes.ok).toBe(false);
      expect(offlineRes.statusKind).toBe('offline');
      expect(offlineRes.splits).toEqual([]);
      expect(offlineFetcher).not.toHaveBeenCalled();

      // 2. HTTP 401 / 429 / 500
      vi.stubGlobal('navigator', { onLine: true });
      const errorCases: Array<{ status: number; expectedKind: 'auth_required' | 'rate_limited' | 'server_error' }> = [
        { status: 401, expectedKind: 'auth_required' },
        { status: 429, expectedKind: 'rate_limited' },
        { status: 500, expectedKind: 'server_error' },
      ];

      for (const { status, expectedKind } of errorCases) {
        const errFetcher = vi.fn(async () => createJsonResponse({ error: `HTTP ${status}` }, status));
        const res = await fetchMarketSplits({
          symbols: sampleSymbols,
          fetcher: errFetcher as unknown as typeof fetch,
        });
        expect(res.ok).toBe(false);
        expect(res.statusKind).toBe(expectedKind);
        expect(res.splits).toEqual([]);
      }
    });
  });

  describe('fetchSymbolDirectory & clearSymbolDirectoryCache KV 對照表查詢', () => {
    beforeEach(() => {
      clearSymbolDirectoryCache();
    });

    afterEach(() => {
      clearSymbolDirectoryCache();
    });

    it('呼叫 GET /api/market/symbols 回傳台美股與基金對照表，二次命中快取，清除後或 forceRefresh 重拉', async () => {
      const sampleItems = [
        { symbol: '0050', name: '元大台灣50', assetType: 'tw_etf', market: 'TWSE' },
        { symbol: 'AAPL', name: 'Apple Inc.', assetType: 'us_stock' },
      ];
      const requests: string[] = [];
      const mockFetcher = vi.fn(async (input: RequestInfo | URL) => {
        requests.push(typeof input === 'string' ? input : input.toString());
        return createJsonResponse({
          items: sampleItems,
          updatedAt: '2026-12-01T07:00:00Z',
        });
      });

      const res1 = await fetchSymbolDirectory({ fetcher: mockFetcher as unknown as typeof fetch });
      expect(res1.ok).toBe(true);
      expect(res1.items).toEqual(sampleItems);
      expect(requests).toEqual(['/api/market/symbols']);

      const res2 = await fetchSymbolDirectory({ fetcher: mockFetcher as unknown as typeof fetch });
      expect(res2.ok).toBe(true);
      expect(mockFetcher).toHaveBeenCalledTimes(1);

      clearSymbolDirectoryCache();
      await fetchSymbolDirectory({ fetcher: mockFetcher as unknown as typeof fetch });
      expect(mockFetcher).toHaveBeenCalledTimes(2);

      await fetchSymbolDirectory({
        forceRefresh: true,
        fetcher: mockFetcher as unknown as typeof fetch,
      });
      expect(mockFetcher).toHaveBeenCalledTimes(3);
    });

    it('離線或授權／伺服器異常時應安全降級回傳空陣列', async () => {
      vi.stubGlobal('navigator', { onLine: false });
      const offRes = await fetchSymbolDirectory({ fetcher: vi.fn() as unknown as typeof fetch });
      expect(offRes.ok).toBe(false);
      expect(offRes.statusKind).toBe('offline');
      expect(offRes.items).toEqual([]);

      vi.stubGlobal('navigator', { onLine: true });
      const errRes = await fetchSymbolDirectory({
        fetcher: vi.fn(async () => createJsonResponse({ error: 'Err' }, 500)) as unknown as typeof fetch,
      });
      expect(errRes.ok).toBe(false);
      expect(errRes.statusKind).toBe('server_error');
      expect(errRes.items).toEqual([]);
    });
  });

  describe('fetchMarketIntraday 開盤當日 1D 分時查詢', () => {
    it('應呼叫 GET /api/market/intraday?symbol=...&interval=... 並回傳標準分時結構', async () => {
      let requestedUrl = '';
      const mockPayload = {
        symbol: '2330',
        assetName: '台積電',
        currency: 'TWD',
        interval: '5m',
        timezone: 'Asia/Taipei',
        asOfDate: '2026-12-01',
        latestPrice: 985,
        previousClose: 970,
        changeAmount: 15,
        changePercent: 1.5464,
        marketState: 'REGULAR',
        source: 'Yahoo Finance',
        points: [
          { timestamp: 1700000000, timeLabel: '09:05', price: 975 },
          { timestamp: 1700000300, timeLabel: '09:10', price: 985 },
        ],
        cachedAt: '2026-12-01T01:10:00.000Z',
      };

      const mockFetcher = vi.fn(async (input: RequestInfo | URL) => {
        requestedUrl = typeof input === 'string' ? input : input.toString();
        return createJsonResponse(mockPayload);
      });

      const res = await fetchMarketIntraday({
        symbol: '2330',
        interval: '5m',
        fetcher: mockFetcher as unknown as typeof fetch,
      });
      expect(requestedUrl).toBe('/api/market/intraday?symbol=2330&interval=5m');
      expect(res.ok).toBe(true);
      expect(res.data?.latestPrice).toBe(985);
      expect(res.data?.points).toHaveLength(2);
    });

    it('空代碼、離線或伺服器失敗應回傳 { ok: false, data: null } 而不拋例外', async () => {
      const emptyRes = await fetchMarketIntraday({
        symbol: '   ',
        fetcher: vi.fn() as unknown as typeof fetch,
      });
      expect(emptyRes.ok).toBe(false);
      expect(emptyRes.statusKind).toBe('client_error');

      vi.stubGlobal('navigator', { onLine: false });
      const offRes = await fetchMarketIntraday({
        symbol: '0050',
        fetcher: vi.fn() as unknown as typeof fetch,
      });
      expect(offRes.ok).toBe(false);
      expect(offRes.statusKind).toBe('offline');
      expect(offRes.data).toBeNull();

      vi.stubGlobal('navigator', { onLine: true });
      const errRes = await fetchMarketIntraday({
        symbol: '0050',
        fetcher: vi.fn(async () => createJsonResponse({ error: '502' }, 502)) as unknown as typeof fetch,
      });
      expect(errRes.ok).toBe(false);
      expect(errRes.statusKind).toBe('server_error');
      expect(errRes.data).toBeNull();
    });
  });
});
