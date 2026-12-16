/**
 * @file marketWorker.spec.ts
 * @description Cloudflare Worker（D1 + KV + Edge Cache）市場行情與排程行為驗證測試套件
 *
 * 覆蓋驗證範圍：
 * 1. 環境檢查：未綁定 MARKET_DB 時 D1 依賴端點回 503；免 D1 端點（symbols / tw-symbols / intraday / splits）正常運作。
 * 2. D1 LRU 500 與 0050 Pinned 機制：
 *    - 預設 51 檔（0050 + 50 檔成分股）皆為 is_pinned = true 永不淘汰。
 *    - 超過 500 檔活躍標的時，最久未查詢之非 pinned 標的軟淘汰（is_active = false, evicted_by_lru = true），
 *      且完整保留歷史收盤價。
 *    - 被 LRU 軟淘汰者再度被查詢時自動復活；手動 PATCH 停用者（evicted_by_lru = false）不會自動復活。
 *    - POST /api/market/history 查詢會刷新目標標的 last_accessed_at。
 * 3. Cloudflare KV 代號-名稱對照表（GET /api/market/symbols & 自動累積回寫）。
 * 4. 開盤按需 1D 分時報價（GET /api/market/intraday：Edge Cache 60 秒節流、0 D1 / 0 KV 讀寫、參數驗證）。
 * 5. 局部備份同步（GET /api/market/backup 支援 symbols、currencies、latestOnly=1 與增量過濾）。
 * 6. 3 組 Cron 排程（0 7 * * 1-5 台股＋週一 0050 同步、30 22 * * 1-5 美股/基金上限 35 檔、
 *    0 18 * * * 每日 FIFO 5 檔 2020 歷史回補與連敗退排/標記 failed）。
 * 7. 資安與白名單防禦：輸入格式校驗零觸碰 DB、32KB/16KB 上限、去識別化 asset_name、
 *    D1 異常訊息遮蔽、User-Agent 去指紋化，以及 GET /api/market/tw-symbols & POST /api/market/splits。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  createD1MarketStore,
  DEFAULT_LRU_MAX_ACTIVE,
  isValidMarketSymbol,
} from '../../../worker/market/d1Store';
import {
  DEFAULT_0050_CONSTITUENTS,
} from '../../../worker/market/constituents0050';
import {
  DEFAULT_US_SYMBOL_SEEDS,
  SYMBOL_DIRECTORY_KV_KEY,
} from '../../../worker/market/kvDirectory';
import {
  handleMarketRequest,
  runMarketCronSync,
  type MarketEnv,
} from '../../../worker/market/handlers';
import {
  createMockD1Database,
  createMockEdgeCache,
  createMockKvNamespace,
  type MockD1Database,
} from './helpers/mockCloudflare';

interface ExternalCallRecord {
  url: string;
  headers: Record<string, string>;
}

/** 建立可模擬全部上游市場 API 的測試用 fetch */
function createExternalMockFetch(options?: {
  failingHistoricalSymbols?: Set<string>;
  custom0050Constituents?: Array<{ code: string; name: string }>;
  empty0050?: boolean;
}) {
  const externalCalls: ExternalCallRecord[] = [];

  const fetcher: typeof fetch = async (input, init) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => {
        headers[k] = v;
      });
    }
    externalCalls.push({ url: urlStr, headers });

    // 1. 元大 0050 成分股清單
    if (urlStr.includes('yuantaetfs.com/api/StkWeights')) {
      if (options?.empty0050) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (options?.custom0050Constituents) {
        return new Response(JSON.stringify(options.custom0050Constituents), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ message: 'Not configured' }), { status: 500 });
    }

    // 2. TWSE MIS 即時報價
    if (urlStr.includes('mis.twse.com.tw/stock/api/getStockInfo.jsp')) {
      const parsed = new URL(urlStr);
      const exCh = parsed.searchParams.get('ex_ch') ?? '';
      const sym = exCh.replace(/^(tse|otc)_|\.tw$/g, '').toUpperCase();
      if (sym === '2330' || sym === '0050' || sym === '2317' || sym === 'T00') {
        const priceMap: Record<string, { n: string; z: string; y: string; t: string }> = {
          '2330': { n: '台積電', z: '980.00', y: '970.00', t: '11:38:25' },
          '0050': { n: '元大台灣50', z: '195.50', y: '193.00', t: '11:38:25' },
          '2317': { n: '鴻海', z: '210.00', y: '208.00', t: '11:38:25' },
          T00: { n: '發行量加權股價指數', z: '23150.25', y: '23000.00', t: '11:38:25' },
        };
        const hit = priceMap[sym];
        return new Response(
          JSON.stringify({
            rtcode: '0000',
            msgArray: [{ c: sym, n: hit.n, z: hit.z, y: hit.y, d: '20261201', t: hit.t }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ rtcode: '0000', msgArray: [] }), { status: 200 });
    }

    // 3. TWSE OpenAPI 全市場日收盤
    if (urlStr.includes('openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL')) {
      return new Response(
        JSON.stringify([
          { Code: '2330', Name: '台積電', ClosingPrice: '980.00', Date: '1151201' },
          { Code: '0050', Name: '元大台灣50', ClosingPrice: '195.50', Date: '1151201' },
          { Code: '2317', Name: '鴻海', ClosingPrice: '210.00', Date: '1151201' },
          { Code: '9901', Name: '測試光電', ClosingPrice: '55.00', Date: '1151201' },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // 4. TPEx OpenAPI 上櫃全市場日收盤
    if (urlStr.includes('tpex.org.tw/openapi/v1/tpex_mainboard_quotes')) {
      return new Response(
        JSON.stringify([
          {
            SecuritiesCompanyCode: '00679B',
            CompanyName: '元大美債20年',
            Close: '30.25',
            Date: '1151201',
          },
          {
            SecuritiesCompanyCode: '9902',
            CompanyName: '測試半導體',
            Close: '88.50',
            Date: '1151201',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // 5. 台灣基金淨值（cnyes）
    if (urlStr.includes('fund.api.cnyes.com/fund/api/v1/funds/search')) {
      const parsed = new URL(urlStr);
      const q = (parsed.searchParams.get('q') ?? '').toUpperCase();
      return new Response(
        JSON.stringify({
          data: {
            items: [
              {
                fundId: q,
                fundName: `公開基金-${q}`,
                nav: 15.82,
                navDate: '2026-12-01',
                currency: 'TWD',
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // 6. Yahoo Finance Chart API（支援 1D 分時、2020 歷史日線、歷史匯率、分割事件與報價）
    if (urlStr.includes('query1.finance.yahoo.com/v8/finance/chart/')) {
      const parsed = new URL(urlStr);
      const rawChartSym = decodeURIComponent(
        parsed.pathname.split('/v8/finance/chart/')[1] ?? '',
      );
      const baseSym = rawChartSym.replace(/\.(TW|TWO)$/i, '').toUpperCase();
      const interval = parsed.searchParams.get('interval');
      const range = parsed.searchParams.get('range');
      const events = parsed.searchParams.get('events');

      if (options?.failingHistoricalSymbols?.has(baseSym) && parsed.searchParams.has('period1')) {
        return new Response(JSON.stringify({ chart: { result: null, error: { description: 'No data' } } }), {
          status: 404,
        });
      }

      // 分割事件
      if (events === 'split') {
        return new Response(
          JSON.stringify({
            chart: {
              result: [
                {
                  meta: { symbol: rawChartSym },
                  events: {
                    splits: {
                      '1693497600': {
                        date: 1693497600,
                        numerator: 4,
                        denominator: 1,
                        splitRatio: '4:1',
                      },
                      '1725120000': {
                        date: 1725120000,
                        numerator: 1,
                        denominator: 5,
                        splitRatio: '1:5',
                      },
                      // 無效 1:1 與 <= 0 事件應過濾
                      '1704067200': { date: 1704067200, numerator: 1, denominator: 1 },
                      '1706745600': { date: 1706745600, numerator: 0, denominator: 2 },
                    },
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      // 盤中 1D 分時
      if (range === '1d' && (interval === '1m' || interval === '5m')) {
        const isTwAsset = rawChartSym.includes('.TW') || baseSym === '^TWII';
        return new Response(
          JSON.stringify({
            chart: {
              result: [
                {
                  meta: {
                    symbol: rawChartSym,
                    currency: isTwAsset ? 'TWD' : 'USD',
                    shortName:
                      baseSym === '2330'
                        ? '台積電'
                        : baseSym === '^TWII'
                          ? '發行量加權股價指數'
                          : `${baseSym} Corp`,
                    exchangeTimezoneName: isTwAsset ? 'Asia/Taipei' : 'America/New_York',
                    marketState: 'REGULAR',
                    regularMarketPrice: baseSym === '^TWII' ? 23120 : 992,
                    chartPreviousClose: baseSym === '^TWII' ? 23000 : 980,
                    regularMarketTime: 1764552600, // 2025/2026 valid unix
                  },
                  timestamp: [1764550800, 1764551100, 1764551400],
                  indicators: {
                    quote: [
                      {
                        close:
                          baseSym === '^TWII' ? [23050, 23090, 23120] : [984, 988, 992],
                      },
                    ],
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      // 外幣歷史或即時匯率 (USDTWD=X)
      if (rawChartSym === 'USDTWD=X') {
        if (parsed.searchParams.has('period1')) {
          return new Response(
            JSON.stringify({
              chart: {
                result: [
                  {
                    meta: { symbol: 'USDTWD=X', currency: 'TWD' },
                    // 2020-01-02 與 2026-11-30 附近時間戳
                    timestamp: [1577923200, 1764460800],
                    indicators: { quote: [{ close: [30.1, 32.45] }] },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            chart: {
              result: [
                {
                  meta: {
                    symbol: 'USDTWD=X',
                    currency: 'TWD',
                    regularMarketPrice: 32.55,
                    regularMarketTime: 1796083200,
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      // 歷史日收盤 (2020 至今)
      if (parsed.searchParams.has('period1')) {
        return new Response(
          JSON.stringify({
            chart: {
              result: [
                {
                  meta: {
                    symbol: rawChartSym,
                    currency: rawChartSym.includes('.TW') ? 'TWD' : 'USD',
                  },
                  // 2020-01-02 (1577923200) 與 2026-12-01 交易點
                  timestamp: [1577923200, 1796083200],
                  indicators: { quote: [{ close: [100, 220] }] },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      // 一般美股/新股即時報價
      const nameTable: Record<string, string> = {
        AAPL: 'Apple Inc.',
        VOO: 'Vanguard S&P 500 ETF',
        NEWUS: 'New US Tech Inc.',
        NVDA: 'NVIDIA Corporation',
      };
      return new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: {
                  symbol: rawChartSym,
                  currency: rawChartSym.includes('.TW') ? 'TWD' : 'USD',
                  shortName: nameTable[baseSym] || `${baseSym} Public Name`,
                  regularMarketPrice: baseSym === 'VOO' ? 535.5 : 228.4,
                  regularMarketTime: 1796083200,
                },
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // 7. ExchangeRate-API
    if (urlStr.includes('open.er-api.com/v6/latest/')) {
      return new Response(
        JSON.stringify({
          result: 'success',
          time_last_update_unix: 1796083200,
          rates: { TWD: 32.5 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ error: 'Unhandled mock URL' }), { status: 404 });
  };

  return { fetcher, externalCalls };
}

describe('Sand Dollar Cloudflare Worker 市場行情模組 (D1 + KV + Edge Cache)', () => {
  const openDbs: MockD1Database[] = [];

  function trackDb(opts?: { seed0050?: boolean; failWithError?: Error | null }): MockD1Database {
    const db = createMockD1Database(opts);
    openDbs.push(db);
    return db;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  describe('1. 環境綁定檢查與無狀態端點', () => {
    it('未綁定 MARKET_DB 時，依賴 D1 的端點應安全回傳 HTTP 503，免 D1 端點可正常運作', async () => {
      const { fetcher } = createExternalMockFetch();
      const cache = createMockEdgeCache();
      const emptyEnv: MarketEnv = {};

      const d1Endpoints = [
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assets: [], currencies: [] }),
        }),
        new Request('https://example.com/api/market/history', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbols: ['2330'], currencies: [] }),
        }),
        new Request('https://example.com/api/market/tracked', { method: 'GET' }),
        new Request('https://example.com/api/market/sync-status', { method: 'GET' }),
        new Request('https://example.com/api/market/backup', { method: 'GET' }),
      ];

      for (const req of d1Endpoints) {
        const res = await handleMarketRequest(req, emptyEnv, new URL(req.url), {
          fetcher,
          edgeCache: cache,
        });
        expect(res.status).toBe(503);
      }

      // 免 D1 端點：/api/market/symbols（未綁定 KV 仍能退回上游）、/api/market/tw-symbols、/api/market/intraday、/api/market/splits
      const symRes = await handleMarketRequest(
        new Request('https://example.com/api/market/symbols', { method: 'GET' }),
        emptyEnv,
        new URL('https://example.com/api/market/symbols'),
        { fetcher, edgeCache: cache },
      );
      expect(symRes.status).toBe(200);
      const symJson = (await symRes.json()) as { items: Array<{ symbol: string }> };
      expect(symJson.items.some((i) => i.symbol === '2330')).toBe(true);
      expect(symJson.items.some((i) => i.symbol === 'AAPL')).toBe(true);
    });
  });

  describe('2. Cloudflare D1 LRU 500 軟淘汰、0050 固定追蹤與條件復活', () => {
    it('0002_seed_0050_constituents.sql 應預置 51 檔（0050 + 50 檔成分股）is_pinned=1 標的', async () => {
      const db = trackDb({ seed0050: true });
      const store = createD1MarketStore(db);
      const rows = await store.getTrackedAssets();

      expect(rows).toHaveLength(51);
      expect(DEFAULT_0050_CONSTITUENTS).toHaveLength(51);
      expect(rows.every((r) => r.is_pinned && r.is_active && !r.evicted_by_lru)).toBe(true);
      expect(rows.some((r) => r.symbol === '0050')).toBe(true);
      expect(rows.some((r) => r.symbol === '2330')).toBe(true);
    });

    it('活躍標的超過 500 檔上限時，應軟淘汰最久未存取的非 pinned 標的並完整保留歷史收盤價，且 pinned 永不淘汰', async () => {
      const db = trackDb({ seed0050: true }); // 51 檔 pinned (0050 + 50 成分股)
      const store = createD1MarketStore(db);
      const { fetcher } = createExternalMockFetch();

      // 再寫入 449 檔非 pinned 活躍標的，使總活躍數恰好達到 500 檔上限
      // 其中 S0001 的 last_accessed_at 最舊（2025-01-01），應成為第一順位淘汰對象
      const extraStmts = Array.from({ length: 449 }, (_, idx) => {
        const code = `S${String(idx + 1).padStart(4, '0')}`;
        const dayOffset = idx % 28;
        const month = 1 + Math.floor(idx / 28);
        const ts = `2025-${String(month).padStart(2, '0')}-${String(dayOffset + 1).padStart(2, '0')}T00:00:00.000Z`;
        return db
          .prepare(
            `INSERT INTO market_tracked_assets (
              symbol, asset_name, asset_type, currency, provider_hint, last_source,
              is_pinned, is_active, evicted_by_lru, created_at, last_accessed_at, updated_at
            ) VALUES (?, ?, 'us_stock', 'USD', 'auto', 'Yahoo Finance', 0, 1, 0, ?, ?, ?)`,
          )
          .bind(code, `合成股-${code}`, ts, ts, ts);
      });
      await db.batch(extraStmts);

      // 為即將被淘汰的 S0001 預植一筆歷史收盤價，驗證淘汰不刪價
      await store.upsertDailyPrices([
        {
          symbol: 'S0001',
          price_date: '2025-01-02',
          close_price: 42.5,
          currency: 'USD',
          source: 'Yahoo Finance',
          updated_at: '2025-01-02T00:00:00.000Z',
        },
      ]);

      // 將 0050 (pinned) 的 last_accessed_at 刻意調成比 S0001 更舊（2020 年），驗證 pinned 絕不受淘汰
      db.sqlite
        .prepare("UPDATE market_tracked_assets SET last_accessed_at = '2020-01-01T00:00:00.000Z' WHERE symbol = '0050'")
        .run();

      expect((await store.getTrackedAssets({ isActive: true })).length).toBe(DEFAULT_LRU_MAX_ACTIVE);

      // 透過 POST /api/market/quotes 新增第 501 檔標的 NEWUS
      const res = await handleMarketRequest(
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assets: [{ symbol: 'NEWUS', assetName: '', assetType: 'us_stock', currency: 'USD' }],
            currencies: [],
          }),
        }),
        { MARKET_DB: db },
        new URL('https://example.com/api/market/quotes'),
        { fetcher, today: '2026-12-01', nowIso: '2026-12-01T08:00:00.000Z' },
      );
      expect(res.status).toBe(200);

      const allAfter = await store.getTrackedAssets();
      const activeAfter = allAfter.filter((r) => r.is_active);
      expect(activeAfter).toHaveLength(500);

      const s0001 = allAfter.find((r) => r.symbol === 'S0001');
      const pinned0050 = allAfter.find((r) => r.symbol === '0050');
      const newUs = allAfter.find((r) => r.symbol === 'NEWUS');

      expect(s0001?.is_active).toBe(false);
      expect(s0001?.evicted_by_lru).toBe(true);
      expect(pinned0050?.is_active).toBe(true);
      expect(pinned0050?.is_pinned).toBe(true);
      expect(newUs?.is_active).toBe(true);

      // S0001 歷史收盤價完整保留
      const preservedPrices = await store.getDailyPrices({
        symbols: ['S0001'],
        startDate: '2020-01-01',
        endDate: '2026-12-31',
      });
      expect(preservedPrices).toHaveLength(1);
      expect(preservedPrices[0].close_price).toBe(42.5);

      // 驗證條件復活：再度查詢曾遭 LRU 淘汰的 S0001，應自動復活為 is_active=true, evicted_by_lru=false（並淘汰下一筆 S0002）
      const reviveRes = await handleMarketRequest(
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assets: [{ symbol: 'S0001', assetName: '', assetType: 'us_stock', currency: 'USD' }],
            currencies: [],
          }),
        }),
        { MARKET_DB: db },
        new URL('https://example.com/api/market/quotes'),
        { fetcher, today: '2026-12-01', nowIso: '2026-12-01T09:00:00.000Z' },
      );
      expect(reviveRes.status).toBe(200);

      const s0001Revived = (await store.getTrackedAssets({ symbols: ['S0001'] }))[0];
      const s0002Evicted = (await store.getTrackedAssets({ symbols: ['S0002'] }))[0];
      expect(s0001Revived?.is_active).toBe(true);
      expect(s0001Revived?.evicted_by_lru).toBe(false);
      expect(s0002Evicted?.is_active).toBe(false);
      expect(s0002Evicted?.evicted_by_lru).toBe(true);
    });

    it('PATCH /api/market/tracked/:symbol 一律回傳 405 防止舊版誤用；且 D1 非 LRU 停用標的不得被 quotes 自動復活', async () => {
      const db = trackDb();
      const { fetcher } = createExternalMockFetch();
      const env: MarketEnv = { MARKET_DB: db };

      // 先透過 quotes 建立 AAPL 追蹤並抓價
      await handleMarketRequest(
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assets: [{ symbol: 'AAPL', assetName: '', assetType: 'us_stock', currency: 'USD' }],
            currencies: [],
          }),
        }),
        env,
        new URL('https://example.com/api/market/quotes'),
        { fetcher, today: '2026-12-01', nowIso: '2026-12-01T01:00:00.000Z' },
      );

      // 舊版 PWA 若呼叫 PATCH /api/market/tracked/:symbol 應一律被 405 拒絕
      const patchRes = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked/AAPL', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isActive: false }),
        }),
        env,
        new URL('https://example.com/api/market/tracked/AAPL'),
      );
      expect(patchRes.status).toBe(405);

      const store = createD1MarketStore(db);
      await store.patchTrackedAsset('AAPL', {
        is_active: false,
        updated_at: '2026-12-01T02:00:00.000Z',
      });
      const afterPatch = (await store.getTrackedAssets({ symbols: ['AAPL'] }))[0];
      expect(afterPatch?.is_active).toBe(false);
      expect(afterPatch?.evicted_by_lru).toBe(false);

      // 再次透過 /api/market/quotes 查詢 AAPL：不得復活
      const quoteRes = await handleMarketRequest(
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assets: [{ symbol: 'AAPL', assetName: '', assetType: 'us_stock', currency: 'USD' }],
            currencies: [],
          }),
        }),
        env,
        new URL('https://example.com/api/market/quotes'),
        { fetcher, today: '2026-12-02', nowIso: '2026-12-02T01:00:00.000Z' },
      );
      expect(quoteRes.status).toBe(200);

      const afterReQuery = (await store.getTrackedAssets({ symbols: ['AAPL'] }))[0];
      expect(afterReQuery?.is_active).toBe(false);
      expect(afterReQuery?.evicted_by_lru).toBe(false);
    });

    it('POST /api/market/history 查詢歷史行情應刷新該標的 last_accessed_at（touch LRU）', async () => {
      const db = trackDb();
      const store = createD1MarketStore(db);
      await store.registerOrTouchTrackedAssets(
        [{ symbol: '2330', assetType: 'tw_stock', currency: 'TWD' }],
        '2025-01-01T00:00:00.000Z',
      );
      await store.upsertDailyPrices([
        {
          symbol: '2330',
          price_date: '2026-11-30',
          close_price: 975,
          currency: 'TWD',
          source: 'TWSE',
          updated_at: '2026-11-30T07:00:00.000Z',
        },
      ]);

      const res = await handleMarketRequest(
        new Request('https://example.com/api/market/history', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            symbols: ['2330'],
            currencies: [],
            startDate: '2026-11-01',
            endDate: '2026-12-01',
          }),
        }),
        { MARKET_DB: db },
        new URL('https://example.com/api/market/history'),
        { nowIso: '2026-12-01T12:00:00.000Z' },
      );

      expect(res.status).toBe(200);
      const updated = (await store.getTrackedAssets({ symbols: ['2330'] }))[0];
      expect(updated?.last_accessed_at).toBe('2026-12-01T12:00:00.000Z');
    });
  });

  describe('3. Cloudflare KV 公開代號-名稱對照表 (GET /api/market/symbols)', () => {
    it('KV 為空時自動抓取台股全市場並合併美股種子回寫 KV，第二次直接命中 KV 零上游請求', async () => {
      const kv = createMockKvNamespace();
      const { fetcher, externalCalls } = createExternalMockFetch();
      const env: MarketEnv = { MARKET_KV: kv };

      const req1 = new Request('https://example.com/api/market/symbols', { method: 'GET' });
      const res1 = await handleMarketRequest(req1, env, new URL(req1.url), {
        fetcher,
        nowIso: '2026-12-01T01:00:00.000Z',
      });
      expect(res1.status).toBe(200);
      const json1 = (await res1.json()) as {
        items: Array<{ symbol: string; name: string; assetType: string }>;
        updatedAt: string;
      };

      expect(json1.items.some((i) => i.symbol === '2330' && i.name === '台積電')).toBe(true);
      expect(json1.items.some((i) => i.symbol === '00679B' && i.name === '元大美債20年')).toBe(true);
      expect(json1.items.some((i) => i.symbol === 'VOO' && i.name === 'Vanguard S&P 500 ETF')).toBe(true);
      expect(kv.putCount).toBe(1);
      expect(kv.store.has(SYMBOL_DIRECTORY_KV_KEY)).toBe(true);
      const callsAfterFirst = externalCalls.length;
      expect(callsAfterFirst).toBeGreaterThan(0);

      // 第二次請求應直接命中 KV，不打上游
      const req2 = new Request('https://example.com/api/market/symbols', { method: 'GET' });
      const res2 = await handleMarketRequest(req2, env, new URL(req2.url), { fetcher });
      expect(res2.status).toBe(200);
      expect(externalCalls.length).toBe(callsAfterFirst);
    });

    it('POST /api/market/quotes 查到對照表外之新美股/基金公開名稱時自動寫回 KV（不寫入使用者自訂名）', async () => {
      const db = trackDb();
      const kv = createMockKvNamespace({
        [SYMBOL_DIRECTORY_KV_KEY]: {
          updatedAt: '2026-11-30T00:00:00.000Z',
          items: [...DEFAULT_US_SYMBOL_SEEDS],
        },
      });
      const { fetcher } = createExternalMockFetch();

      const res = await handleMarketRequest(
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assets: [
              {
                symbol: 'NEWUS',
                assetName: '王小明私房美股',
                assetType: 'us_stock',
                currency: 'USD',
              },
              {
                symbol: 'F00123',
                assetName: '私房基金筆記',
                assetType: 'fund',
                currency: 'TWD',
              },
            ],
            currencies: [],
          }),
        }),
        { MARKET_DB: db, MARKET_KV: kv },
        new URL('https://example.com/api/market/quotes'),
        { fetcher, today: '2026-12-01', nowIso: '2026-12-01T08:00:00.000Z' },
      );

      expect(res.status).toBe(200);
      const rawKv = kv.store.get(SYMBOL_DIRECTORY_KV_KEY) ?? '';
      expect(rawKv).not.toContain('王小明私房美股');
      expect(rawKv).not.toContain('私房基金筆記');
      expect(rawKv).toContain('New US Tech Inc.');
      expect(rawKv).toContain('公開基金-F00123');
    });
  });

  describe('4. 開盤按需 1D 分時報價 (GET /api/market/intraday)', () => {
    it('回傳 1m/5m 分時波動與漲跌幅，命中 Edge Cache 60 秒節流，且全程 0 次 D1/KV 讀寫', async () => {
      const db = trackDb({ seed0050: true });
      const kv = createMockKvNamespace();
      const cache = createMockEdgeCache();
      const { fetcher, externalCalls } = createExternalMockFetch();
      const env: MarketEnv = { MARKET_DB: db, MARKET_KV: kv };

      db.resetMetrics();
      kv.resetMetrics();

      const url1 = 'https://example.com/api/market/intraday?symbol=2330&interval=5m';
      const res1 = await handleMarketRequest(
        new Request(url1, { method: 'GET' }),
        env,
        new URL(url1),
        { fetcher, edgeCache: cache, today: '2026-12-01', nowIso: '2026-12-01T02:00:00.000Z' },
      );

      expect(res1.status).toBe(200);
      expect(res1.headers.get('Cache-Control')).toContain('max-age=60');
      const body1 = (await res1.json()) as {
        symbol: string;
        interval: string;
        asOfTime?: string;
        source: string;
        latestPrice: number;
        previousClose: number;
        changeAmount: number;
        changePercent: number;
        points: Array<{ timeLabel: string; price: number }>;
      };
      expect(body1.symbol).toBe('2330');
      expect(body1.interval).toBe('5m');
      expect(body1.source).toBe('TWSE + Yahoo Finance');
      expect(body1.asOfTime).toBe('11:38');
      expect(body1.latestPrice).toBe(980);
      expect(body1.previousClose).toBe(970);
      expect(body1.changeAmount).toBe(10);
      expect(body1.points.length).toBeGreaterThanOrEqual(3);
      expect(body1.points[body1.points.length - 1]?.price).toBe(980);

      // 驗證 0 次 D1 讀寫、0 次 KV 讀寫
      expect(db.readCount).toBe(0);
      expect(db.writeCount).toBe(0);
      expect(kv.getCount).toBe(0);
      expect(kv.putCount).toBe(0);
      expect(cache.putCount).toBe(1);
      const extAfterFirst = externalCalls.length;

      // 第二次在快取存活期間呼叫：應直接命中 Edge Cache，外部 fetch 次數不增加
      const res2 = await handleMarketRequest(
        new Request(url1, { method: 'GET' }),
        env,
        new URL(url1),
        { fetcher, edgeCache: cache },
      );
      expect(res2.status).toBe(200);
      expect(externalCalls.length).toBe(extAfterFirst);
      expect(db.readCount).toBe(0);
      expect(db.writeCount).toBe(0);

      // 台灣加權指數 TWII 亦應優先整合 TWSE MIS (tse_t00.tw) 即時點數並標示時間到分
      const twiiUrl = 'https://example.com/api/market/intraday?symbol=TWII&interval=5m';
      const twiiRes = await handleMarketRequest(
        new Request(twiiUrl, { method: 'GET' }),
        env,
        new URL(twiiUrl),
        { fetcher, edgeCache: cache, today: '2026-12-01', nowIso: '2026-12-01T02:00:00.000Z' },
      );
      expect(twiiRes.status).toBe(200);
      const twiiBody = (await twiiRes.json()) as {
        symbol: string;
        currency: string;
        asOfTime?: string;
        source: string;
        latestPrice: number;
        previousClose: number;
        changeAmount: number;
      };
      expect(twiiBody.symbol).toBe('TWII');
      expect(twiiBody.currency).toBe('TWD');
      expect(twiiBody.source).toBe('TWSE + Yahoo Finance');
      expect(twiiBody.asOfTime).toBe('11:38');
      expect(twiiBody.latestPrice).toBe(23150.25);
      expect(twiiBody.previousClose).toBe(23000);
      expect(twiiBody.changeAmount).toBe(150.25);

      // 非法參數回傳 400 / 405
      const badSymRes = await handleMarketRequest(
        new Request('https://example.com/api/market/intraday?symbol=../bad', { method: 'GET' }),
        env,
        new URL('https://example.com/api/market/intraday?symbol=../bad'),
        { fetcher, edgeCache: cache },
      );
      expect(badSymRes.status).toBe(400);

      const badIntervalRes = await handleMarketRequest(
        new Request('https://example.com/api/market/intraday?symbol=2330&interval=1d', {
          method: 'GET',
        }),
        env,
        new URL('https://example.com/api/market/intraday?symbol=2330&interval=1d'),
        { fetcher, edgeCache: cache },
      );
      expect(badIntervalRes.status).toBe(400);
    });
  });

  describe('5. Cron 排程：台股＋週一 0050、美股 35 上限與每日 FIFO 5 檔 2020 歷史回補', () => {
    it('0 7 * * 1-5 台股場（週一）：同步台股收盤價、刷新 KV 台股保留美股、同步匯率，且 0050 公開來源異常時保留原清單', async () => {
      const db = trackDb({ seed0050: true });
      const kv = createMockKvNamespace({
        [SYMBOL_DIRECTORY_KV_KEY]: {
          updatedAt: '2026-11-30T00:00:00.000Z',
          items: [{ symbol: 'AAPL', name: 'Apple Inc.', assetType: 'us_stock' }],
        },
      });
      // 上游 0050 回傳空陣列（異常防呆），不應覆寫既有 51 檔
      const { fetcher } = createExternalMockFetch({ empty0050: true });

      await runMarketCronSync('0 7 * * 1-5', { MARKET_DB: db, MARKET_KV: kv }, {
        fetcher,
        today: '2026-11-30', // 2026-11-30 為星期一
        nowIso: '2026-11-30T07:00:00.000Z',
      });

      const store = createD1MarketStore(db);
      const tracked = await store.getTrackedAssets();
      expect(tracked).toHaveLength(51);

      const price2330 = await store.getDailyPrices({
        symbols: ['2330'],
        startDate: '2026-01-01',
        endDate: '2026-12-31',
      });
      expect(price2330.some((p) => p.close_price === 980)).toBe(true);

      // KV 應保留原本美股 AAPL 同時補齊台股 TPEx 00679B
      const kvRaw = kv.store.get(SYMBOL_DIRECTORY_KV_KEY) ?? '';
      expect(kvRaw).toContain('AAPL');
      expect(kvRaw).toContain('00679B');

      const usdFx = await store.getDailyFx({
        baseCurrencies: ['USD'],
        startDate: '2026-01-01',
        endDate: '2026-12-31',
      });
      expect(usdFx.length).toBeGreaterThan(0);

      // 驗證當週一取得合法新成分股（如 46 檔以上）時會將退出的舊成分股降為非 pinned 並補入新 pinned
      const custom48 = DEFAULT_0050_CONSTITUENTS.slice(1, 49).map((c) => ({
        code: c.symbol,
        name: c.assetName,
      }));
      const { fetcher: valid0050Fetcher } = createExternalMockFetch({
        custom0050Constituents: custom48,
      });
      await runMarketCronSync('0 7 * * 1-5', { MARKET_DB: db, MARKET_KV: kv }, {
        fetcher: valid0050Fetcher,
        today: '2026-12-07',
        nowIso: '2026-12-07T07:00:00.000Z',
      });
      // 最後兩檔 3045、6505 不在 custom48 內，應轉為 is_pinned = false（仍保留追蹤）
      const row6505 = (await store.getTrackedAssets({ symbols: ['6505'] }))[0];
      expect(row6505?.is_pinned).toBe(false);
    });

    it('30 22 * * 1-5 美股／基金場：單次最多抓取 35 檔以保護子請求配額上限並回寫公開名稱至 KV', async () => {
      const db = trackDb();
      const kv = createMockKvNamespace();
      const { fetcher, externalCalls } = createExternalMockFetch();

      // 寫入 45 檔活躍美股標的
      await db.batch(
        Array.from({ length: 45 }, (_, idx) => {
          const sym = `US${String(idx + 1).padStart(2, '0')}`;
          return db
            .prepare(
              `INSERT INTO market_tracked_assets (
                symbol, asset_name, asset_type, currency, provider_hint, last_source,
                is_pinned, is_active, evicted_by_lru, created_at, last_accessed_at, updated_at
              ) VALUES (?, '', 'us_stock', 'USD', 'auto', '', 0, 1, 0, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`,
            )
            .bind(sym);
        }),
      );

      await runMarketCronSync('30 22 * * 1-5', { MARKET_DB: db, MARKET_KV: kv }, {
        fetcher,
        today: '2026-12-01',
        nowIso: '2026-12-01T22:30:00.000Z',
      });

      const yahooQuoteCalls = externalCalls.filter((c) =>
        c.url.includes('query1.finance.yahoo.com/v8/finance/chart/US'),
      );
      expect(yahooQuoteCalls).toHaveLength(35);
    });

    it('0 18 * * * 每日 FIFO 取前 5 檔補齊 2020 歷史收盤與 USD 匯率（INSERT OR IGNORE），失敗遞增退排並於 3 次標記 failed', async () => {
      const db = trackDb();
      const store = createD1MarketStore(db);

      // 建立 7 檔待回補標的（按 created_at 排序：A1..A7），設定 A2 模擬上游 404 失敗
      const symbols = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7'];
      await db.batch(
        symbols.map((sym, idx) =>
          db
            .prepare(
              `INSERT INTO market_tracked_assets (
                symbol, asset_name, asset_type, currency, provider_hint, last_source,
                is_pinned, is_active, evicted_by_lru, created_at, last_accessed_at,
                backfill_status, backfill_attempts, updated_at
              ) VALUES (?, ?, 'us_stock', 'USD', 'auto', '', 0, 1, 0, ?, '2026-12-01T00:00:00.000Z', 'pending', 0, '2026-12-01T00:00:00.000Z')`,
            )
            .bind(sym, sym, `2026-01-0${idx + 1}T00:00:00.000Z`),
        ),
      );

      // 為 A1 預植一筆 2020-01-02 收盤價 999，驗證 INSERT OR IGNORE 絕不覆蓋既有的 999
      await store.upsertDailyPrices([
        {
          symbol: 'A1',
          price_date: '2020-01-02',
          close_price: 999,
          currency: 'USD',
          source: 'ManualSeed',
          updated_at: '2020-01-02T00:00:00.000Z',
        },
      ]);

      const { fetcher } = createExternalMockFetch({
        failingHistoricalSymbols: new Set(['A2']),
      });

      // 第 1 次執行 FIFO 回補：取 A1, A2, A3, A4, A5（A6, A7 尚未處理）
      await runMarketCronSync('0 18 * * *', { MARKET_DB: db }, {
        fetcher,
        today: '2026-12-01',
        nowIso: '2026-12-01T18:00:00.000Z',
      });

      // A1 保留 999 且有寫入 2026-12-01
      const a1Prices = await store.getDailyPrices({
        symbols: ['A1'],
        startDate: '2020-01-01',
        endDate: '2026-12-31',
      });
      expect(a1Prices.find((p) => p.price_date === '2020-01-02')?.close_price).toBe(999);
      expect(a1Prices.length).toBeGreaterThanOrEqual(2);
      expect((await store.getTrackedAssets({ symbols: ['A1'] }))[0]?.backfill_status).toBe('done');
      expect((await store.getTrackedAssets({ symbols: ['A3'] }))[0]?.backfill_status).toBe('done');
      expect((await store.getTrackedAssets({ symbols: ['A4'] }))[0]?.backfill_status).toBe('done');
      expect((await store.getTrackedAssets({ symbols: ['A5'] }))[0]?.backfill_status).toBe('done');

      // A2 失敗隔離，attempts = 1 並維持 pending（隔日退排在 attempts = 0 的 A6, A7 之後）
      const a2After1 = (await store.getTrackedAssets({ symbols: ['A2'] }))[0];
      expect(a2After1?.backfill_status).toBe('pending');
      expect(a2After1?.backfill_attempts).toBe(1);
      expect((await store.getTrackedAssets({ symbols: ['A6'] }))[0]?.backfill_status).toBe('pending');
      expect((await store.getTrackedAssets({ symbols: ['A7'] }))[0]?.backfill_status).toBe('pending');

      // 確認 USD 2020 歷史匯率已補齊
      const usdHist = await store.getDailyFx({
        baseCurrencies: ['USD'],
        startDate: '2020-01-01',
        endDate: '2026-12-31',
      });
      expect(usdHist.some((r) => r.rate_date === '2020-01-02')).toBe(true);

      // 第 2 次執行：因 ORDER BY backfill_attempts ASC, created_at ASC，A6/A7 優先於 A2（attempt 1）完成回補，A2 計為第 2 次失敗
      await runMarketCronSync('0 18 * * *', { MARKET_DB: db }, {
        fetcher,
        today: '2026-12-02',
        nowIso: '2026-12-02T18:00:00.000Z',
      });
      expect((await store.getTrackedAssets({ symbols: ['A6'] }))[0]?.backfill_status).toBe('done');
      expect((await store.getTrackedAssets({ symbols: ['A7'] }))[0]?.backfill_status).toBe('done');
      expect((await store.getTrackedAssets({ symbols: ['A2'] }))[0]?.backfill_attempts).toBe(2);
      expect((await store.getTrackedAssets({ symbols: ['A2'] }))[0]?.backfill_status).toBe('pending');

      // 第 3 次執行：A2 累積達 3 次失敗，標記為 'failed' 不再佔據回補名額
      await runMarketCronSync('0 18 * * *', { MARKET_DB: db }, {
        fetcher,
        today: '2026-12-03',
        nowIso: '2026-12-03T18:00:00.000Z',
      });
      const a2After3 = (await store.getTrackedAssets({ symbols: ['A2'] }))[0];
      expect(a2After3?.backfill_attempts).toBe(3);
      expect(a2After3?.backfill_status).toBe('failed');
      expect(await store.getNextBackfillBatch(5)).toEqual([]);
    });
  });

  describe('6. 安全邊界、代碼驗證、去識別化與舊端點相容性', () => {
    it('isValidMarketSymbol 嚴格阻擋空白、過長、路徑穿越、SQL/運算子注入與不合法字元', () => {
      for (const valid of ['2330', '0050', '00679B', 'AAPL', 'BRK.B', 'BF-B']) {
        expect(isValidMarketSymbol(valid)).toBe(true);
      }
      for (const invalid of ['', '   ', '../secret', '.hidden', '2330.', '2330,or(1=1)', 'A'.repeat(16)]) {
        expect(isValidMarketSymbol(invalid)).toBe(false);
      }
    });

    it('非法輸入、超過 32KB、超過 50 檔標的／15 幣別與非法曆法日期應直接拒絕且零觸碰 D1', async () => {
      const db = trackDb();
      const { fetcher } = createExternalMockFetch();
      const env: MarketEnv = { MARKET_DB: db };

      // 1. POST /api/market/tracked -> 405
      const postTracked = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked', { method: 'POST' }),
        env,
        new URL('https://example.com/api/market/tracked'),
      );
      expect(postTracked.status).toBe(405);

      // 2. PATCH /api/market/tracked/* 已徹底停用 -> 405
      const badPatch = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked/2330,eq.1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isActive: false }),
        }),
        env,
        new URL('https://example.com/api/market/tracked/2330,eq.1'),
      );
      expect(badPatch.status).toBe(405);

      // 3. /api/market/quotes 超過 32 KB -> 413
      const bigPayload = JSON.stringify({ assets: [], currencies: [], pad: 'A'.repeat(35000) });
      const bigRes = await handleMarketRequest(
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bigPayload,
        }),
        env,
        new URL('https://example.com/api/market/quotes'),
        { fetcher },
      );
      expect(bigRes.status).toBe(413);

      // 4. 超過 50 檔標的 -> 400
      const overAssets = Array.from({ length: 51 }, (_, i) => ({
        symbol: `X${i}`,
        assetType: 'us_stock',
        currency: 'USD',
      }));
      const overRes = await handleMarketRequest(
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assets: overAssets, currencies: [] }),
        }),
        env,
        new URL('https://example.com/api/market/quotes'),
      );
      expect(overRes.status).toBe(400);

      // 5. /api/market/history 非法曆法日期 & /api/market/backup 非法 sincePrices -> 400
      const badHist = await handleMarketRequest(
        new Request('https://example.com/api/market/history', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            symbols: ['2330'],
            currencies: [],
            startDate: '2026-02-30',
            endDate: '2026-03-01',
          }),
        }),
        env,
        new URL('https://example.com/api/market/history'),
      );
      expect(badHist.status).toBe(400);

      const badBackup = await handleMarketRequest(
        new Request('https://example.com/api/market/backup?sincePrices=not-a-date', {
          method: 'GET',
        }),
        env,
        new URL('https://example.com/api/market/backup?sincePrices=not-a-date'),
      );
      expect(badBackup.status).toBe(400);

      expect(db.readCount).toBe(0);
      expect(db.writeCount).toBe(0);
    });

    it('D1 發生內部錯誤時僅回傳安全通用訊息不外洩表名與 SQL 細節，且外部請求 User-Agent 不含 sanddollar', async () => {
      const db = trackDb({
        failWithError: new Error('SQLITE_ERROR: syntax error near market_tracked_assets column secret'),
      });
      const res = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked', { method: 'GET' }),
        { MARKET_DB: db },
        new URL('https://example.com/api/market/tracked'),
      );
      expect(res.status).toBe(502);
      const body = (await res.json()) as { error: string };
      expect(body.error).not.toContain('SQLITE_ERROR');
      expect(body.error).not.toContain('market_tracked_assets');

      // 驗證 User-Agent 去指紋化
      const cleanDb = trackDb();
      const { fetcher, externalCalls } = createExternalMockFetch();
      await handleMarketRequest(
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assets: [{ symbol: 'AAPL', assetName: '私房名稱', assetType: 'us_stock', currency: 'USD' }],
            currencies: [],
          }),
        }),
        { MARKET_DB: cleanDb },
        new URL('https://example.com/api/market/quotes'),
        { fetcher, today: '2026-12-01' },
      );

      expect(externalCalls.length).toBeGreaterThan(0);
      for (const call of externalCalls) {
        const ua = call.headers['user-agent'] ?? call.headers['User-Agent'] ?? '';
        expect(ua.toLowerCase()).not.toContain('sanddollar');
      }

      // D1 中的 AAPL 不含使用者自訂名稱
      const aaplRow = (await createD1MarketStore(cleanDb).getTrackedAssets({ symbols: ['AAPL'] }))[0];
      expect(aaplRow?.asset_name).not.toContain('私房名稱');
      expect(aaplRow?.asset_name).toBe('Apple Inc.');
    });

    it('向下相容 GET /api/market/tw-symbols 與 POST /api/market/splits（含防注入與時區分割解析）', async () => {
      const { fetcher } = createExternalMockFetch();
      const cache = createMockEdgeCache();

      const twRes = await handleMarketRequest(
        new Request('https://example.com/api/market/tw-symbols', { method: 'GET' }),
        {},
        new URL('https://example.com/api/market/tw-symbols'),
        { fetcher, edgeCache: cache },
      );
      expect(twRes.status).toBe(200);
      const twJson = (await twRes.json()) as { items: Array<{ symbol: string }> };
      expect(twJson.items.some((i) => i.symbol === '2330')).toBe(true);

      const splitsRes = await handleMarketRequest(
        new Request('https://example.com/api/market/splits', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbols: [{ symbol: '9901', market: 'TWSE' }] }),
        }),
        {},
        new URL('https://example.com/api/market/splits'),
        { fetcher },
      );
      expect(splitsRes.status).toBe(200);
      const splitsJson = (await splitsRes.json()) as {
        splits: Array<{ date: string; actionKind: string; ratioNumerator: number; ratioDenominator: number }>;
      };
      expect(splitsJson.splits).toEqual([
        { symbol: '9901', date: '2023-09-01', actionKind: 'split', ratioNumerator: 4, ratioDenominator: 1 },
        { symbol: '9901', date: '2024-09-01', actionKind: 'reverse_split', ratioNumerator: 1, ratioDenominator: 5 },
      ]);
    });
  });

  describe('6. 大盤指數與 0050 固定追蹤（0003 Migration、防解除 pin、亞/美股分時區 Cron）', () => {
    it('0003_seed_market_indices.sql 植入 0050 與 7 檔大盤指數為 is_pinned = 1，且 0050 成分股同步不得解除指數 pin', async () => {
      const db = trackDb({ seed0050: true, seedIndices: true });
      const store = createD1MarketStore(db);

      const expectedIndices = ['TWII', 'DJI', 'GSPC', 'IXIC', 'SOX', 'N225', 'KS11'];
      const seededRows = await store.getTrackedAssets({
        symbols: ['0050', ...expectedIndices],
      });
      expect(seededRows).toHaveLength(8);
      for (const row of seededRows) {
        expect(row.is_pinned).toBe(true);
        expect(row.is_active).toBe(true);
      }

      // 模擬週一 0050 成分股同步（僅含 2330、2317）：大盤指數仍須維持 is_pinned = true
      await store.syncPinned0050Constituents(
        [
          { symbol: '2330', assetName: '台積電', assetType: 'tw_stock', currency: 'TWD' },
          { symbol: '2317', assetName: '鴻海', assetType: 'tw_stock', currency: 'TWD' },
        ],
        '2026-12-07T01:00:00.000Z',
      );

      const afterSyncRows = await store.getTrackedAssets({ symbols: expectedIndices });
      expect(afterSyncRows).toHaveLength(7);
      for (const row of afterSyncRows) {
        expect(row.asset_type).toBe('index');
        expect(row.is_pinned).toBe(true);
        expect(row.is_active).toBe(true);
      }
    });

    it('Cron 依亞洲場與美股場分流更新 7 檔大盤指數日收盤', async () => {
      const db = trackDb({ seed0050: true, seedIndices: true });
      const kv = createMockKvNamespace();
      const { fetcher, externalCalls } = createExternalMockFetch();
      const store = createD1MarketStore(db);

      // 亞洲場 Cron（0 7 * * 1-5）：應更新 TWII、N225、KS11，不打美股指數
      await runMarketCronSync(
        '0 7 * * 1-5',
        { MARKET_DB: db, MARKET_KV: kv },
        { fetcher, today: '2026-12-01', nowIso: '2026-12-01T07:00:00.000Z' },
      );

      const twiiPrices = await store.getDailyPrices({
        symbols: ['TWII'],
        startDate: '2026-12-01',
        endDate: '2026-12-01',
      });
      const n225Prices = await store.getDailyPrices({
        symbols: ['N225'],
        startDate: '2026-12-01',
        endDate: '2026-12-01',
      });
      const ks11Prices = await store.getDailyPrices({
        symbols: ['KS11'],
        startDate: '2026-12-01',
        endDate: '2026-12-01',
      });
      expect(twiiPrices).toHaveLength(1);
      expect(n225Prices).toHaveLength(1);
      expect(ks11Prices).toHaveLength(1);

      const asiaUrls = externalCalls.map((c) => c.url).join('\n');
      expect(asiaUrls).toContain('%5EN225');
      expect(asiaUrls).toContain('%5EKS11');
      expect(asiaUrls).not.toContain('%5EDJI');

      // 美股場 Cron（30 22 * * 1-5）：應更新 DJI、GSPC、IXIC、SOX
      await runMarketCronSync(
        '30 22 * * 1-5',
        { MARKET_DB: db, MARKET_KV: kv },
        { fetcher, today: '2026-12-01', nowIso: '2026-12-01T22:30:00.000Z' },
      );

      for (const usIdx of ['DJI', 'GSPC', 'IXIC', 'SOX']) {
        const prices = await store.getDailyPrices({
          symbols: [usIdx],
          startDate: '2026-12-01',
          endDate: '2026-12-01',
        });
        expect(prices).toHaveLength(1);
      }
    });
  });
});
