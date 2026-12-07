// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildSupabaseAuthHeaders,
  createSupabaseClient,
  maskSensitiveKey,
  SupabaseClientError,
} from '../../../worker/market/supabaseClient';
import {
  fetchMarketQuote,
  fetchFxRate,
} from '../../../worker/market/providers';
import {
  handleMarketRequest,
  runMarketCronSync,
} from '../../../worker/market/handlers';
import worker from '../../../worker/index';

/** 測試用新版 Supabase Secret 金鑰範例 */
const SAMPLE_SECRET_KEY = 'sb_secret_test_key_9988776655';

/** 測試用舊版 Supabase Service Role JWT 金鑰範例 */
const SAMPLE_JWT_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.testSignatureValue123';

/** 測試用 Supabase 專案網址 */
const TEST_SUPABASE_URL = 'https://mock-project.supabase.co';

/** 記憶體內模擬之 market_tracked_assets 資料列 */
interface MockTrackedAssetRow {
  symbol: string;
  asset_name: string;
  asset_type: string;
  currency: string;
  provider_hint: string;
  last_source: string;
  is_active: boolean;
  last_fetched_date: string | null;
  last_error: string | null;
  updated_at: string;
}

/** 記憶體內模擬之 market_daily_prices 資料列 */
interface MockDailyPriceRow {
  symbol: string;
  price_date: string;
  close_price: number;
  currency: string;
  source: string;
  updated_at: string;
}

/** 記憶體內模擬之 market_daily_fx 資料列 */
interface MockDailyFxRow {
  base_currency: string;
  quote_currency: string;
  rate_date: string;
  rate: number;
  source: string;
  updated_at: string;
}

/** 記錄發送至各端點的請求資訊 */
interface RecordedFetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText: string;
}

/**
 * 將 Request / RequestInit 的 headers 轉為一般物件以便檢查鍵名大小寫與值
 */
function normalizeHeadersToRecord(
  inputHeaders?: HeadersInit,
  request?: Request
): Record<string, string> {
  const result: Record<string, string> = {};
  const source = inputHeaders ? new Headers(inputHeaders) : request?.headers;
  if (!source) return result;
  source.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

/**
 * 依據 PostgREST 查詢參數過濾、排序與限制資料列
 */
function applyPostgrestQuery<T extends Record<string, unknown>>(
  rows: T[],
  searchParams: URLSearchParams
): T[] {
  let result = rows.map((row) => ({ ...row }));

  for (const [key, rawExpr] of searchParams.entries()) {
    if (key === 'select' || key === 'order' || key === 'limit' || key === 'on_conflict') {
      continue;
    }

    if (rawExpr.startsWith('eq.')) {
      const target = rawExpr.slice(3);
      result = result.filter((row) => String(row[key]) === target);
    } else if (rawExpr.startsWith('neq.')) {
      const target = rawExpr.slice(4);
      result = result.filter((row) => String(row[key]) !== target);
    } else if (rawExpr.startsWith('gte.')) {
      const target = rawExpr.slice(4);
      result = result.filter((row) => String(row[key] ?? '') >= target);
    } else if (rawExpr.startsWith('lte.')) {
      const target = rawExpr.slice(4);
      result = result.filter((row) => String(row[key] ?? '') <= target);
    } else if (rawExpr.startsWith('gt.')) {
      const target = rawExpr.slice(3);
      result = result.filter((row) => String(row[key] ?? '') > target);
    } else if (rawExpr.startsWith('lt.')) {
      const target = rawExpr.slice(3);
      result = result.filter((row) => String(row[key] ?? '') < target);
    } else if (rawExpr.startsWith('is.')) {
      const target = rawExpr.slice(3);
      if (target === 'true') {
        result = result.filter((row) => row[key] === true);
      } else if (target === 'false') {
        result = result.filter((row) => row[key] === false);
      } else if (target === 'null') {
        result = result.filter((row) => row[key] === null || row[key] === undefined);
      }
    } else if (rawExpr.startsWith('in.(') && rawExpr.endsWith(')')) {
      const listRaw = rawExpr.slice(4, -1);
      const allowed = new Set(
        listRaw
          .split(',')
          .map((s) => s.trim().replace(/^"|"$/g, ''))
          .filter(Boolean)
      );
      result = result.filter((row) => allowed.has(String(row[key])));
    }
  }

  const orderParam = searchParams.get('order');
  if (orderParam) {
    const [orderCol, orderDir] = orderParam.split('.');
    const desc = orderDir === 'desc';
    result.sort((a, b) => {
      const va = String(a[orderCol] ?? '');
      const vb = String(b[orderCol] ?? '');
      if (va === vb) return 0;
      return desc ? (vb > va ? 1 : -1) : va > vb ? 1 : -1;
    });
  }

  const limitParam = searchParams.get('limit');
  if (limitParam) {
    const limit = Number(limitParam);
    if (Number.isFinite(limit) && limit >= 0) {
      result = result.slice(0, limit);
    }
  }

  return result;
}

/**
 * 建立記憶體內 Mock 環境（模擬 Supabase PostgREST 與外部報價／匯率 API）
 */
function createMockFetchHarness(options?: {
  trackedAssets?: MockTrackedAssetRow[];
  dailyPrices?: MockDailyPriceRow[];
  dailyFx?: MockDailyFxRow[];
  supabaseError?: { status: number; bodyText: string } | Error;
  externalHandler?: (url: string, init?: RequestInit) => Promise<Response> | Response;
}) {
  const trackedAssets: MockTrackedAssetRow[] = (options?.trackedAssets ?? []).map((r) => ({ ...r }));
  const dailyPrices: MockDailyPriceRow[] = (options?.dailyPrices ?? []).map((r) => ({ ...r }));
  const dailyFx: MockDailyFxRow[] = (options?.dailyFx ?? []).map((r) => ({ ...r }));

  const supabaseCalls: RecordedFetchCall[] = [];
  const externalCalls: RecordedFetchCall[] = [];

  const fetcher: typeof fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestObj = input instanceof Request ? input : undefined;
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? requestObj?.method ?? 'GET').toUpperCase();
    const headers = normalizeHeadersToRecord(init?.headers, requestObj);
    const bodyText =
      typeof init?.body === 'string'
        ? init.body
        : requestObj
          ? await requestObj.clone().text().catch(() => '')
          : '';

    // 攔截發往 Supabase PostgREST 的請求
    if (urlStr.startsWith(TEST_SUPABASE_URL)) {
      supabaseCalls.push({ url: urlStr, method, headers, bodyText });

      if (options?.supabaseError instanceof Error) {
        throw options.supabaseError;
      }
      if (options?.supabaseError) {
        return new Response(options.supabaseError.bodyText, {
          status: options.supabaseError.status,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const parsedUrl = new URL(urlStr);
      const table = parsedUrl.pathname.replace(/^\/rest\/v1\//, '');
      const prefer = headers['Prefer'] ?? headers['prefer'] ?? '';
      const isSingleObject =
        (headers['Accept'] ?? headers['accept'] ?? '').includes('application/vnd.pgrst.object+json');

      const handleTableGet = <T extends Record<string, unknown>>(tableRows: T[]) => {
        const filtered = applyPostgrestQuery(tableRows, parsedUrl.searchParams);
        if (isSingleObject) {
          if (filtered.length === 0) {
            return new Response(JSON.stringify({ message: 'No rows found' }), { status: 406 });
          }
          return new Response(JSON.stringify(filtered[0]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(filtered), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      if (table === 'market_tracked_assets') {
        if (method === 'GET') {
          return handleTableGet(trackedAssets as unknown as Record<string, unknown>[]);
        }
        if (method === 'POST') {
          const payloadRaw = bodyText ? JSON.parse(bodyText) : [];
          const items = (Array.isArray(payloadRaw) ? payloadRaw : [payloadRaw]) as Partial<MockTrackedAssetRow>[];
          const mergeDuplicates = prefer.includes('merge-duplicates');
          const ignoreDuplicates = prefer.includes('ignore-duplicates');
          const nowIso = new Date().toISOString();
          const affected: MockTrackedAssetRow[] = [];

          for (const item of items) {
            const symbol = String(item.symbol ?? '');
            const existingIndex = trackedAssets.findIndex((r) => r.symbol === symbol);
            if (existingIndex >= 0) {
              if (ignoreDuplicates) {
                affected.push(trackedAssets[existingIndex]);
                continue;
              }
              if (mergeDuplicates || parsedUrl.searchParams.get('on_conflict') === 'symbol') {
                const updated: MockTrackedAssetRow = {
                  ...trackedAssets[existingIndex],
                  ...item,
                  updated_at: item.updated_at ?? nowIso,
                };
                trackedAssets[existingIndex] = updated;
                affected.push(updated);
              } else {
                return new Response(JSON.stringify({ message: 'duplicate key value' }), { status: 409 });
              }
            } else {
              const created: MockTrackedAssetRow = {
                symbol,
                asset_name: item.asset_name ?? '',
                asset_type: item.asset_type ?? 'tw_stock',
                currency: item.currency ?? 'TWD',
                provider_hint: item.provider_hint ?? 'auto',
                last_source: item.last_source ?? '',
                is_active: item.is_active ?? true,
                last_fetched_date: item.last_fetched_date ?? null,
                last_error: item.last_error ?? null,
                updated_at: item.updated_at ?? nowIso,
              };
              trackedAssets.push(created);
              affected.push(created);
            }
          }
          return new Response(JSON.stringify(affected), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'PATCH') {
          const patchBody = (bodyText ? JSON.parse(bodyText) : {}) as Partial<MockTrackedAssetRow>;
          const matched = applyPostgrestQuery(
            trackedAssets as unknown as Record<string, unknown>[],
            parsedUrl.searchParams
          );
          const matchedSymbols = new Set(matched.map((m) => String(m.symbol)));
          const updatedRows: MockTrackedAssetRow[] = [];
          for (let i = 0; i < trackedAssets.length; i++) {
            if (matchedSymbols.has(trackedAssets[i].symbol)) {
              trackedAssets[i] = {
                ...trackedAssets[i],
                ...patchBody,
                updated_at: patchBody.updated_at ?? new Date().toISOString(),
              };
              updatedRows.push(trackedAssets[i]);
            }
          }
          return new Response(JSON.stringify(updatedRows), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }

      if (table === 'market_daily_prices') {
        if (method === 'GET') {
          return handleTableGet(dailyPrices as unknown as Record<string, unknown>[]);
        }
        if (method === 'POST') {
          const payloadRaw = bodyText ? JSON.parse(bodyText) : [];
          const items = (Array.isArray(payloadRaw) ? payloadRaw : [payloadRaw]) as Partial<MockDailyPriceRow>[];
          const nowIso = new Date().toISOString();
          const affected: MockDailyPriceRow[] = [];
          for (const item of items) {
            const symbol = String(item.symbol ?? '');
            const priceDate = String(item.price_date ?? '');
            const idx = dailyPrices.findIndex((r) => r.symbol === symbol && r.price_date === priceDate);
            const row: MockDailyPriceRow = {
              symbol,
              price_date: priceDate,
              close_price: Number(item.close_price ?? 0),
              currency: String(item.currency ?? 'TWD'),
              source: String(item.source ?? ''),
              updated_at: item.updated_at ?? nowIso,
            };
            if (idx >= 0) {
              dailyPrices[idx] = row;
            } else {
              dailyPrices.push(row);
            }
            affected.push(row);
          }
          return new Response(JSON.stringify(affected), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }

      if (table === 'market_daily_fx') {
        if (method === 'GET') {
          return handleTableGet(dailyFx as unknown as Record<string, unknown>[]);
        }
        if (method === 'POST') {
          const payloadRaw = bodyText ? JSON.parse(bodyText) : [];
          const items = (Array.isArray(payloadRaw) ? payloadRaw : [payloadRaw]) as Partial<MockDailyFxRow>[];
          const nowIso = new Date().toISOString();
          const affected: MockDailyFxRow[] = [];
          for (const item of items) {
            const base = String(item.base_currency ?? '');
            const quote = String(item.quote_currency ?? 'TWD');
            const rateDate = String(item.rate_date ?? '');
            const idx = dailyFx.findIndex(
              (r) => r.base_currency === base && r.quote_currency === quote && r.rate_date === rateDate
            );
            const row: MockDailyFxRow = {
              base_currency: base,
              quote_currency: quote,
              rate_date: rateDate,
              rate: Number(item.rate ?? 0),
              source: String(item.source ?? ''),
              updated_at: item.updated_at ?? nowIso,
            };
            if (idx >= 0) {
              dailyFx[idx] = row;
            } else {
              dailyFx.push(row);
            }
            affected.push(row);
          }
          return new Response(JSON.stringify(affected), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }

      return new Response(JSON.stringify({ message: `Unknown table: ${table}` }), { status: 404 });
    }

    // 外部公開報價與匯率請求
    externalCalls.push({ url: urlStr, method, headers, bodyText });
    if (options?.externalHandler) {
      return options.externalHandler(urlStr, init);
    }

    return new Response(JSON.stringify({ error: '未設定外部模擬回應' }), { status: 500 });
  };

  return {
    fetcher,
    trackedAssets,
    dailyPrices,
    dailyFx,
    supabaseCalls,
    externalCalls,
  };
}

/**
 * 建構相容於常見 TWSE / TPEx / Yahoo Finance / 台灣基金 / ExchangeRate-API 的標準外部回應
 */
function buildStandardExternalHandler(config?: {
  twseFail?: boolean;
  tpexFail?: boolean;
  yahooFail?: boolean;
  fundFail?: boolean;
  erApiFail?: boolean;
}) {
  return async (urlStr: string): Promise<Response> => {
    const lower = urlStr.toLowerCase();

    // 1. ExchangeRate-API (open.er-api.com)
    if (lower.includes('open.er-api.com')) {
      if (config?.erApiFail) {
        return new Response('Upstream error', { status: 502 });
      }
      return new Response(
        JSON.stringify({
          result: 'success',
          base_code: 'USD',
          time_last_update_unix: 1796083200,
          rates: { TWD: 32.45, JPY: 152.1 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 2. Yahoo Finance Chart API
    if (lower.includes('finance.yahoo.com')) {
      if (config?.yahooFail) {
        return new Response(JSON.stringify({ chart: { result: null, error: { description: 'Not found' } } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const isFx = lower.includes('=x');
      const isTw = lower.includes('.tw');
      const symbolMatch = /\/chart\/([^?]+)/i.exec(urlStr);
      const rawSymbol = symbolMatch ? decodeURIComponent(symbolMatch[1]) : 'AAPL';
      const price = isFx ? 32.38 : isTw ? 985.0 : 235.5;
      const currency = isFx || isTw ? 'TWD' : 'USD';

      return new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: {
                  symbol: rawSymbol,
                  currency,
                  regularMarketPrice: price,
                  chartPreviousClose: price - 1,
                  regularMarketTime: 1796083200,
                },
                timestamp: [1796083200],
                indicators: {
                  quote: [{ close: [price] }],
                },
              },
            ],
            error: null,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 3. MIS TWSE 即時 API（區分 tse_ 上市與 otc_ 上櫃）
    if (lower.includes('mis.twse.com.tw')) {
      const isOtc = lower.includes('otc_');
      if (isOtc) {
        if (config?.tpexFail) {
          return new Response(JSON.stringify({ rtcode: '0000', msgArray: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const match = /otc_([A-Za-z0-9]+)/i.exec(urlStr);
        const sym = match ? match[1] : '00679B';
        return new Response(
          JSON.stringify({
            rtcode: '0000',
            msgArray: [{ c: sym, n: '元大美債20年', z: '30.55', y: '30.40', d: '20261201' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (config?.twseFail) {
        return new Response(JSON.stringify({ rtcode: '0000', msgArray: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const match = /tse_([A-Za-z0-9]+)/i.exec(urlStr);
      const sym = match ? match[1] : '2330';
      return new Response(
        JSON.stringify({
          rtcode: '0000',
          msgArray: [{ c: sym, n: '台積電', z: '980.00', y: '975.00', d: '20261201' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 4. TWSE 盤後 / OpenAPI
    if (lower.includes('twse.com.tw')) {
      if (config?.twseFail) {
        return new Response(JSON.stringify({ stat: '很抱歉，沒有符合條件的資料!' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (lower.includes('openapi')) {
        return new Response(
          JSON.stringify([
            { Code: '2330', Name: '台積電', ClosingPrice: '980.00', Date: '1151201' },
            { Code: '0050', Name: '元大台灣50', ClosingPrice: '195.20', Date: '1151201' },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          stat: 'OK',
          fields: ['日期', '成交股數', '成交金額', '開盤價', '最高價', '最低價', '收盤價', '漲跌價差', '成交筆數'],
          data: [['115/12/01', '20,000,000', '19,600,000,000', '975.00', '982.00', '974.00', '980.00', '+5.00', '35,000']],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 5. TPEx 櫃買中心
    if (lower.includes('tpex.org.tw')) {
      if (config?.tpexFail) {
        return new Response(JSON.stringify({ aaData: [], tables: [{ data: [] }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (lower.includes('openapi')) {
        return new Response(
          JSON.stringify([
            { SecuritiesCompanyCode: '00679B', CompanyName: '元大美債20年', Close: '30.55', Date: '1151201' },
            { SecuritiesCompanyCode: '8069', CompanyName: '元太', Close: '285.00', Date: '1151201' },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          aaData: [['00679B', '元大美債20年', '30.55'], ['8069', '元太', '285.00']],
          tables: [{ data: [['115/12/01', '10,000', '305,500', '30.40', '30.60', '30.35', '30.55', '+0.15', '1200']] }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 6. 台灣基金淨值公開來源（涵蓋常見公開基金資訊來源格式）
    if (
      lower.includes('cnyes') ||
      lower.includes('sitca') ||
      lower.includes('moneydj') ||
      lower.includes('fundclear') ||
      lower.includes('fundrich') ||
      lower.includes('tw_fund')
    ) {
      if (config?.fundFail) {
        return new Response('Fund not found', { status: 404 });
      }
      if (lower.includes('cnyes')) {
        return new Response(
          JSON.stringify({
            statusCode: 200,
            data: {
              items: [
                {
                  fundId: 'A0001',
                  cnyesId: 'A0001',
                  fundName: '安聯台灣科技基金',
                  nav: 185.42,
                  navDate: 1796083200,
                  currency: 'TWD',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          symbol: 'FUND01',
          nav: 45.67,
          price: 45.67,
          date: '2026-12-01',
          currency: 'TWD',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response('Not mocked', { status: 404 });
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('投資市場資料 Worker 後端模組 (PR 5a 行為驗證)', () => {
  describe('1. Supabase Client 驗證與金鑰遮罩 (supabaseClient.ts)', () => {
    it('新版 sb_secret_... 金鑰：buildSupabaseAuthHeaders 與 PostgREST 請求皆包含 apikey 且完全不含 Authorization 標頭', async () => {
      const headers = buildSupabaseAuthHeaders(SAMPLE_SECRET_KEY);
      expect(headers['apikey']).toBe(SAMPLE_SECRET_KEY);
      expect('Authorization' in headers).toBe(false);
      expect('authorization' in headers).toBe(false);

      const harness = createMockFetchHarness({
        trackedAssets: [
          {
            symbol: '2330',
            asset_name: '台積電',
            asset_type: 'tw_stock',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: 'TWSE',
            is_active: true,
            last_fetched_date: '2026-12-01',
            last_error: null,
            updated_at: '2026-12-01T07:00:00Z',
          },
        ],
      });

      const client = createSupabaseClient({
        url: TEST_SUPABASE_URL,
        serviceRoleKey: SAMPLE_SECRET_KEY,
        fetcher: harness.fetcher,
      });
      expect(client).toBeDefined();

      // 透過 handleMarketRequest 驗證實際發往 Supabase PostgREST 的所有請求標頭
      const req = new Request('https://example.com/api/market/tracked', { method: 'GET' });
      const res = await handleMarketRequest(
        req,
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY },
        new URL(req.url),
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      expect(res.status).toBe(200);
      expect(harness.supabaseCalls.length).toBeGreaterThan(0);
      for (const call of harness.supabaseCalls) {
        expect(call.headers['apikey']).toBe(SAMPLE_SECRET_KEY);
        expect('Authorization' in call.headers).toBe(false);
        expect('authorization' in call.headers).toBe(false);
      }
    });

    it('舊版 JWT（eyJ...）金鑰：buildSupabaseAuthHeaders 與 PostgREST 請求皆同時包含 apikey 與 Authorization: Bearer', async () => {
      const headers = buildSupabaseAuthHeaders(SAMPLE_JWT_KEY);
      expect(headers['apikey']).toBe(SAMPLE_JWT_KEY);
      expect(headers['Authorization']).toBe(`Bearer ${SAMPLE_JWT_KEY}`);

      const harness = createMockFetchHarness({ trackedAssets: [] });
      const req = new Request('https://example.com/api/market/tracked', { method: 'GET' });
      const res = await handleMarketRequest(
        req,
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_JWT_KEY },
        new URL(req.url),
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      expect(res.status).toBe(200);
      expect(harness.supabaseCalls.length).toBeGreaterThan(0);
      for (const call of harness.supabaseCalls) {
        expect(call.headers['apikey']).toBe(SAMPLE_JWT_KEY);
        expect(call.headers['Authorization'] ?? call.headers['authorization']).toBe(
          `Bearer ${SAMPLE_JWT_KEY}`
        );
      }
    });

    it('錯誤金鑰遮罩：Supabase 回傳錯誤訊息夾帶 sb_secret_... 或 JWT 字串時，回應錯誤絕不包含原始金鑰', async () => {
      // 情境 A：Supabase 回應本文夾帶 sb_secret_...
      const secretErrHarness = createMockFetchHarness({
        supabaseError: {
          status: 401,
          bodyText: JSON.stringify({
            message: `Invalid API key: ${SAMPLE_SECRET_KEY}`,
          }),
        },
      });
      const resA = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked', { method: 'GET' }),
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY },
        new URL('https://example.com/api/market/tracked'),
        { fetcher: secretErrHarness.fetcher, today: '2026-12-01' }
      );
      expect(resA.status).toBeGreaterThanOrEqual(400);
      const bodyA = await resA.text();
      expect(bodyA).not.toContain(SAMPLE_SECRET_KEY);

      // 情境 B：網路例外訊息夾帶 JWT 字串
      const jwtNetworkHarness = createMockFetchHarness({
        supabaseError: new Error(`Fetch failed with header Bearer ${SAMPLE_JWT_KEY}`),
      });
      const resB = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked', { method: 'GET' }),
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_JWT_KEY },
        new URL('https://example.com/api/market/tracked'),
        { fetcher: jwtNetworkHarness.fetcher, today: '2026-12-01' }
      );
      expect(resB.status).toBeGreaterThanOrEqual(400);
      const bodyB = await resB.text();
      expect(bodyB).not.toContain(SAMPLE_JWT_KEY);
    });

    it('網址正規化：傳入含 /rest/v1 或 /rest/v1/ 的專案網址時，getTrackedAssets() 發出單一 /rest/v1/market_tracked_assets 請求', async () => {
      const candidateUrls = [
        'https://demo.supabase.co/rest/v1',
        'https://demo.supabase.co/rest/v1/',
      ];

      for (const rawUrl of candidateUrls) {
        const recordedUrls: string[] = [];
        const mockFetcher: typeof fetch = vi.fn(async (input) => {
          const reqUrl =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          recordedUrls.push(reqUrl);
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        });

        const client = createSupabaseClient({
          url: rawUrl,
          serviceRoleKey: SAMPLE_SECRET_KEY,
          fetcher: mockFetcher,
        });

        await client.getTrackedAssets();

        expect(recordedUrls).toHaveLength(1);
        expect(recordedUrls[0].startsWith('https://demo.supabase.co/rest/v1/market_tracked_assets')).toBe(
          true
        );
        expect(recordedUrls[0]).not.toContain('/rest/v1/rest/v1/');
      }
    });

    it('網址正規化：傳入大寫路徑變體 /REST/V1/ 時，getTrackedAssets() 仍應正規化為單一小寫 /rest/v1/market_tracked_assets', async () => {
      const recordedUrls: string[] = [];
      const mockFetcher: typeof fetch = vi.fn(async (input) => {
        const reqUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        recordedUrls.push(reqUrl);
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const client = createSupabaseClient({
        url: 'https://demo.supabase.co/REST/V1/',
        serviceRoleKey: SAMPLE_SECRET_KEY,
        fetcher: mockFetcher,
      });

      await client.getTrackedAssets();

      expect(recordedUrls).toHaveLength(1);
      expect(recordedUrls[0].startsWith('https://demo.supabase.co/rest/v1/market_tracked_assets')).toBe(
        true
      );
      expect(recordedUrls[0]).not.toContain('/rest/v1/rest/v1/');
      expect(recordedUrls[0].toLowerCase()).not.toContain('/rest/v1/rest/v1/');
    });

    it('PostgREST in.(...) 過濾器應先跳脫反斜線再跳脫雙引號，避免結尾反斜線破壞引號邊界', async () => {
      const recordedUrls: string[] = [];
      const mockFetcher: typeof fetch = vi.fn(async (input) => {
        const reqUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        recordedUrls.push(reqUrl);
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });

      const client = createSupabaseClient({
        url: TEST_SUPABASE_URL,
        serviceRoleKey: SAMPLE_SECRET_KEY,
        fetcher: mockFetcher,
      });

      await client.getTrackedAssets({ symbols: ['FOO\\', 'BAR"BAZ'] });

      expect(recordedUrls).toHaveLength(1);
      const parsed = new URL(recordedUrls[0]);
      expect(parsed.searchParams.get('symbol')).toBe('in.("FOO\\\\","BAR\\"BAZ")');
    });

    it('maskSensitiveKey 應同時遮罩 SUPABASE_URL 與 Secret 金鑰', () => {
      const syntheticSupabaseUrl = 'https://xyzprojectref.supabase.co';
      const syntheticSecret = 'sb_secret_abc';
      const rawMessage = `Error at ${syntheticSupabaseUrl}/rest/v1/market_tracked_assets key=${syntheticSecret}`;

      const masked = maskSensitiveKey(rawMessage, syntheticSecret, syntheticSupabaseUrl);

      expect(masked).not.toContain('xyzprojectref');
      expect(masked).not.toContain('supabase.co');
      expect(masked).not.toContain(syntheticSecret);
      expect(masked).toBe(
        'Error at [REDACTED_SUPABASE_URL]/rest/v1/market_tracked_assets key=[REDACTED]'
      );
    });

    it('patchTrackedAsset 資料層代碼驗證：傳入含逗號或運算子的非法 symbol 應於 fetch 前拋出 400 SupabaseClientError', async () => {
      const mockFetcher = vi.fn(async () => new Response('Should not fetch', { status: 200 }));
      const client = createSupabaseClient({
        url: TEST_SUPABASE_URL,
        serviceRoleKey: SAMPLE_SECRET_KEY,
        fetcher: mockFetcher,
      });

      let caughtError: unknown;
      try {
        await client.patchTrackedAsset('2330,is_active.eq.true', { is_active: false });
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeInstanceOf(SupabaseClientError);
      expect((caughtError as SupabaseClientError).status).toBe(400);
      expect(mockFetcher).not.toHaveBeenCalled();
    });
  });

  describe('2. 外部報價與匯率 Providers 降級機制 (providers.ts)', () => {
    it('台股（tw_stock）：TWSE 成功時回傳 { ok: true, source: "TWSE", ... }', async () => {
      const fetcher = vi.fn(buildStandardExternalHandler());
      const result = await fetchMarketQuote(
        { symbol: '2330', assetType: 'tw_stock', currency: 'TWD' },
        { fetcher }
      );

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.source).toBe('TWSE');
        expect(result.symbol).toBe('2330');
        expect(result.price).toBeGreaterThan(0);
      }
    });

    it('台股（tw_etf）：TWSE 無資料或失敗時自動降級 TPEx 並回傳 { ok: true, source: "TPEx", ... }', async () => {
      const fetcher = vi.fn(buildStandardExternalHandler({ twseFail: true }));
      const result = await fetchMarketQuote(
        { symbol: '00679B', assetType: 'tw_etf', currency: 'TWD' },
        { fetcher }
      );

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.source).toBe('TPEx');
        expect(result.symbol).toBe('00679B');
        expect(result.price).toBeGreaterThan(0);
      }
    });

    it('台股：TWSE 與 TPEx 皆失敗時自動降級 Yahoo Finance 並回傳 { ok: true, source: "Yahoo Finance", ... }', async () => {
      const fetcher = vi.fn(buildStandardExternalHandler({ twseFail: true, tpexFail: true }));
      const result = await fetchMarketQuote(
        { symbol: '2330', assetType: 'tw_stock', currency: 'TWD' },
        { fetcher }
      );

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.source).toBe('Yahoo Finance');
        expect(result.symbol).toBe('2330');
        expect(result.price).toBeGreaterThan(0);
      }
    });

    it('美股（us_stock / us_etf）：呼叫 Yahoo Finance Chart API 並回傳 { ok: true, source: "Yahoo Finance", currency: "USD", ... }', async () => {
      const fetcher = vi.fn(buildStandardExternalHandler());

      const stockRes = await fetchMarketQuote(
        { symbol: 'AAPL', assetType: 'us_stock', currency: 'USD' },
        { fetcher }
      );
      expect(stockRes.ok).toBe(true);
      if (stockRes.ok) {
        expect(stockRes.source).toBe('Yahoo Finance');
        expect(stockRes.currency).toBe('USD');
        expect(stockRes.price).toBeGreaterThan(0);
      }

      const etfRes = await fetchMarketQuote(
        { symbol: 'VOO', assetType: 'us_etf', currency: 'USD' },
        { fetcher }
      );
      expect(etfRes.ok).toBe(true);
      if (etfRes.ok) {
        expect(etfRes.source).toBe('Yahoo Finance');
        expect(etfRes.currency).toBe('USD');
      }

      const calledYahooChart = fetcher.mock.calls.some(([url]) =>
        String(url).includes('/v8/finance/chart/')
      );
      expect(calledYahooChart).toBe(true);
    });

    it('台灣基金（fund）：成功解析淨值回傳 { ok: true, source: "台灣基金淨值", ... }；查無或失敗時安全回傳 { ok: false, symbol, error } 不拋例外', async () => {
      const okFetcher = vi.fn(buildStandardExternalHandler());
      const okRes = await fetchMarketQuote(
        { symbol: 'A0001', assetType: 'fund', currency: 'TWD' },
        { fetcher: okFetcher }
      );

      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.source).toBe('台灣基金淨值');
        expect(okRes.price).toBeGreaterThan(0);
      }

      const failFetcher = vi.fn(async () => {
        throw new Error('上游基金網站連線逾時');
      });
      const failRes = await fetchMarketQuote(
        { symbol: 'UNKNOWN_FUND', assetType: 'fund', currency: 'TWD' },
        { fetcher: failFetcher }
      );

      expect(failRes.ok).toBe(false);
      if (!failRes.ok) {
        expect(failRes.symbol).toBe('UNKNOWN_FUND');
        expect(typeof failRes.error).toBe('string');
        expect(failRes.error.length).toBeGreaterThan(0);
      }
    });

    it('匯率查詢（fetchFxRate）：Yahoo Finance 成功回傳 Yahoo Finance；失敗時自動降級 open.er-api.com 回傳 ExchangeRate-API', async () => {
      const okFetcher = vi.fn(buildStandardExternalHandler());
      const fxYahoo = await fetchFxRate('USD', 'TWD', { fetcher: okFetcher });
      expect(fxYahoo.ok).toBe(true);
      if (fxYahoo.ok) {
        expect(fxYahoo.source).toBe('Yahoo Finance');
        expect(fxYahoo.rate).toBeGreaterThan(30);
      }

      const fallbackFetcher = vi.fn(buildStandardExternalHandler({ yahooFail: true }));
      const fxFallback = await fetchFxRate('USD', 'TWD', { fetcher: fallbackFetcher });
      expect(fxFallback.ok).toBe(true);
      if (fxFallback.ok) {
        expect(fxFallback.source).toBe('ExchangeRate-API');
        expect(fxFallback.rate).toBeCloseTo(32.45, 2);
      }

      const calledErApi = fallbackFetcher.mock.calls.some(([url]) =>
        String(url).includes('open.er-api.com')
      );
      expect(calledErApi).toBe(true);
    });
  });

  describe('3. Market API Handlers 與 Cron 排程 (handlers.ts)', () => {
    it('缺少 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY 時應回傳 HTTP 503 與友善繁體中文 error JSON', async () => {
      const req = new Request('https://example.com/api/market/tracked', { method: 'GET' });

      const resBothMissing = await handleMarketRequest(req, {}, new URL(req.url));
      expect(resBothMissing.status).toBe(503);
      const jsonBoth = (await resBothMissing.json()) as { error?: string };
      expect(typeof jsonBoth.error).toBe('string');
      expect(jsonBoth.error!.length).toBeGreaterThan(0);

      const resOnlyUrl = await handleMarketRequest(
        req,
        { SUPABASE_URL: TEST_SUPABASE_URL },
        new URL(req.url)
      );
      expect(resOnlyUrl.status).toBe(503);
    });

    it('POST /api/market/quotes：自動 upsert 持倉至 market_tracked_assets 且保留既有 is_active 與 provider_hint', async () => {
      const harness = createMockFetchHarness({
        trackedAssets: [
          {
            symbol: '2330',
            asset_name: '台積電',
            asset_type: 'tw_stock',
            currency: 'TWD',
            provider_hint: 'manual_only',
            last_source: '手動輸入',
            is_active: false,
            last_fetched_date: '2026-11-30',
            last_error: null,
            updated_at: '2026-11-30T07:00:00Z',
          },
        ],
        dailyPrices: [
          {
            symbol: '2330',
            price_date: '2026-11-30',
            close_price: 970,
            currency: 'TWD',
            source: 'TWSE',
            updated_at: '2026-11-30T07:00:00Z',
          },
        ],
        externalHandler: buildStandardExternalHandler(),
      });

      const req = new Request('https://example.com/api/market/quotes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assets: [
            { symbol: '2330', assetName: '台積電', assetType: 'tw_stock', currency: 'TWD' },
            { symbol: 'AAPL', assetName: 'Apple', assetType: 'us_stock', currency: 'USD' },
          ],
          currencies: [],
        }),
      });

      const res = await handleMarketRequest(
        req,
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY },
        new URL(req.url),
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      expect(res.status).toBe(200);
      // 驗證既有 2330 的 is_active=false 與 provider_hint='manual_only' 未被覆寫
      const tracked2330 = harness.trackedAssets.find((r) => r.symbol === '2330');
      expect(tracked2330?.is_active).toBe(false);
      expect(tracked2330?.provider_hint).toBe('manual_only');

      // 驗證新標的 AAPL 已自動登記
      const trackedAapl = harness.trackedAssets.find((r) => r.symbol === 'AAPL');
      expect(trackedAapl).toBeDefined();
      expect(trackedAapl?.is_active).toBe(true);
    });

    it('POST /api/market/quotes：Cache-Aside 今日快取命中時直接回傳，不呼叫外部報價源', async () => {
      const harness = createMockFetchHarness({
        trackedAssets: [
          {
            symbol: '2330',
            asset_name: '台積電',
            asset_type: 'tw_stock',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: 'TWSE',
            is_active: true,
            last_fetched_date: '2026-12-01',
            last_error: null,
            updated_at: '2026-12-01T07:00:00Z',
          },
        ],
        dailyPrices: [
          {
            symbol: '2330',
            price_date: '2026-12-01',
            close_price: 988,
            currency: 'TWD',
            source: 'TWSE',
            updated_at: '2026-12-01T07:00:00Z',
          },
        ],
        dailyFx: [
          {
            base_currency: 'USD',
            quote_currency: 'TWD',
            rate_date: '2026-12-01',
            rate: 32.5,
            source: 'Yahoo Finance',
            updated_at: '2026-12-01T07:00:00Z',
          },
        ],
        externalHandler: buildStandardExternalHandler(),
      });

      const req = new Request('https://example.com/api/market/quotes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assets: [{ symbol: '2330', assetName: '台積電', assetType: 'tw_stock', currency: 'TWD' }],
          currencies: ['USD'],
        }),
      });

      const res = await handleMarketRequest(
        req,
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY },
        new URL(req.url),
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      expect(res.status).toBe(200);
      expect(harness.externalCalls.length).toBe(0);

      const json = (await res.json()) as {
        prices?: Array<{ symbol: string; price?: number; closePrice?: number; source: string }>;
        quotes?: Array<{ symbol: string; price?: number; closePrice?: number; source: string }>;
        fx?: Array<{ baseCurrency: string; rate: number; source: string }>;
      };
      const priceList = json.prices ?? json.quotes ?? [];
      expect(priceList.length).toBe(1);
      expect(priceList[0].symbol).toBe('2330');
      expect(priceList[0].price ?? priceList[0].closePrice).toBe(988);
      expect(json.fx?.length).toBe(1);
      expect(json.fx?.[0].rate).toBe(32.5);
    });

    it('POST /api/market/quotes：快取未命中且啟用自動抓取時寫回 market_daily_prices、market_daily_fx 並更新追蹤狀態', async () => {
      const harness = createMockFetchHarness({
        externalHandler: buildStandardExternalHandler(),
      });

      const req = new Request('https://example.com/api/market/quotes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assets: [{ symbol: '2330', assetName: '台積電', assetType: 'tw_stock', currency: 'TWD' }],
          currencies: ['USD'],
        }),
      });

      const res = await handleMarketRequest(
        req,
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY },
        new URL(req.url),
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      expect(res.status).toBe(200);
      expect(harness.externalCalls.length).toBeGreaterThan(0);

      // 驗證已寫回 market_daily_prices
      const savedPrice = harness.dailyPrices.find(
        (p) => p.symbol === '2330' && p.price_date === '2026-12-01'
      );
      expect(savedPrice).toBeDefined();
      expect(savedPrice?.close_price).toBeGreaterThan(0);
      expect(savedPrice?.source).toBe('TWSE');

      // 驗證已寫回 market_daily_fx
      const savedFx = harness.dailyFx.find(
        (f) => f.base_currency === 'USD' && f.quote_currency === 'TWD' && f.rate_date === '2026-12-01'
      );
      expect(savedFx).toBeDefined();
      expect(savedFx?.rate).toBeGreaterThan(30);

      // 驗證已更新 market_tracked_assets 的 last_source / last_fetched_date / last_error
      const tracked = harness.trackedAssets.find((t) => t.symbol === '2330');
      expect(tracked?.last_source).toBe('TWSE');
      expect(tracked?.last_fetched_date).toBe('2026-12-01');
      expect(tracked?.last_error).toBeNull();
    });

    it('POST /api/market/quotes：provider_hint === "manual_only" 或 is_active === false 時不呼叫外部源，僅回傳現有最新快取', async () => {
      const harness = createMockFetchHarness({
        trackedAssets: [
          {
            symbol: '00878',
            asset_name: '國泰永續高股息',
            asset_type: 'tw_etf',
            currency: 'TWD',
            provider_hint: 'manual_only',
            last_source: 'TWSE',
            is_active: true,
            last_fetched_date: '2026-11-28',
            last_error: null,
            updated_at: '2026-11-28T07:00:00Z',
          },
          {
            symbol: '2317',
            asset_name: '鴻海',
            asset_type: 'tw_stock',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: 'TWSE',
            is_active: false,
            last_fetched_date: '2026-11-25',
            last_error: null,
            updated_at: '2026-11-25T07:00:00Z',
          },
        ],
        dailyPrices: [
          {
            symbol: '00878',
            price_date: '2026-11-28',
            close_price: 22.8,
            currency: 'TWD',
            source: 'TWSE',
            updated_at: '2026-11-28T07:00:00Z',
          },
          {
            symbol: '2317',
            price_date: '2026-11-25',
            close_price: 205,
            currency: 'TWD',
            source: 'TWSE',
            updated_at: '2026-11-25T07:00:00Z',
          },
        ],
        externalHandler: buildStandardExternalHandler(),
      });

      const req = new Request('https://example.com/api/market/quotes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assets: [
            { symbol: '00878', assetName: '國泰永續高股息', assetType: 'tw_etf', currency: 'TWD' },
            { symbol: '2317', assetName: '鴻海', assetType: 'tw_stock', currency: 'TWD' },
          ],
          currencies: [],
        }),
      });

      const res = await handleMarketRequest(
        req,
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY },
        new URL(req.url),
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      expect(res.status).toBe(200);
      expect(harness.externalCalls.length).toBe(0);

      const json = (await res.json()) as {
        prices?: Array<{ symbol: string; price?: number; closePrice?: number; date?: string }>;
        quotes?: Array<{ symbol: string; price?: number; closePrice?: number; date?: string }>;
      };
      const items = json.prices ?? json.quotes ?? [];
      expect(items.find((i) => i.symbol === '00878')?.price ?? items.find((i) => i.symbol === '00878')?.closePrice).toBe(22.8);
      expect(items.find((i) => i.symbol === '2317')?.price ?? items.find((i) => i.symbol === '2317')?.closePrice).toBe(205);
    });

    it('POST /api/market/history：依 symbols、currencies、startDate、endDate 回傳 { prices, fx }', async () => {
      const harness = createMockFetchHarness({
        dailyPrices: [
          {
            symbol: '2330',
            price_date: '2026-11-15',
            close_price: 960,
            currency: 'TWD',
            source: 'TWSE',
            updated_at: '2026-11-15T07:00:00Z',
          },
          {
            symbol: '2330',
            price_date: '2026-10-01',
            close_price: 900,
            currency: 'TWD',
            source: 'TWSE',
            updated_at: '2026-10-01T07:00:00Z',
          },
        ],
        dailyFx: [
          {
            base_currency: 'USD',
            quote_currency: 'TWD',
            rate_date: '2026-11-15',
            rate: 32.1,
            source: 'Yahoo Finance',
            updated_at: '2026-11-15T07:00:00Z',
          },
        ],
      });

      const req = new Request('https://example.com/api/market/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbols: ['2330'],
          currencies: ['USD'],
          startDate: '2026-11-01',
          endDate: '2026-12-01',
        }),
      });

      const res = await handleMarketRequest(
        req,
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY },
        new URL(req.url),
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        prices: Array<{ symbol: string; date: string; price: number }>;
        fx: Array<{ baseCurrency: string; date: string; rate: number }>;
      };

      expect(Array.isArray(json.prices)).toBe(true);
      expect(Array.isArray(json.fx)).toBe(true);
      expect(json.prices.length).toBe(1);
      expect(json.prices[0].symbol).toBe('2330');
      expect(json.prices[0].date).toBe('2026-11-15');
      expect(json.prices[0].price).toBe(960);
      expect(json.fx.length).toBe(1);
      expect(json.fx[0].baseCurrency).toBe('USD');
      expect(json.fx[0].rate).toBe(32.1);
    });

    it('GET /api/market/tracked：回傳完整 camelCase { items } 欄位結構', async () => {
      const harness = createMockFetchHarness({
        trackedAssets: [
          {
            symbol: '2330',
            asset_name: '台積電',
            asset_type: 'tw_stock',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: 'TWSE',
            is_active: true,
            last_fetched_date: '2026-12-01',
            last_error: null,
            updated_at: '2026-12-01T07:00:00Z',
          },
        ],
      });

      const req = new Request('https://example.com/api/market/tracked', { method: 'GET' });
      const res = await handleMarketRequest(
        req,
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY },
        new URL(req.url),
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      expect(res.status).toBe(200);
      const json = (await res.json()) as { items: Array<Record<string, unknown>> };
      expect(Array.isArray(json.items)).toBe(true);
      expect(json.items).toHaveLength(1);
      expect(json.items[0]).toEqual({
        symbol: '2330',
        assetName: '台積電',
        assetType: 'tw_stock',
        currency: 'TWD',
        providerHint: 'auto',
        lastSource: 'TWSE',
        isActive: true,
        lastFetchedDate: '2026-12-01',
        lastError: null,
        updatedAt: '2026-12-01T07:00:00Z',
      });
    });

    it('PATCH /api/market/tracked/:symbol：僅允許更新 isActive 與 providerHint (auto | manual_only)，不存在回 404，POST 回 405', async () => {
      const harness = createMockFetchHarness({
        trackedAssets: [
          {
            symbol: '2330',
            asset_name: '台積電',
            asset_type: 'tw_stock',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: 'TWSE',
            is_active: true,
            last_fetched_date: '2026-12-01',
            last_error: null,
            updated_at: '2026-12-01T07:00:00Z',
          },
        ],
      });

      const env = {
        SUPABASE_URL: TEST_SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY,
      };

      // POST /api/market/tracked 應回 405
      const postRes = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: '9999' }),
        }),
        env,
        new URL('https://example.com/api/market/tracked'),
        { fetcher: harness.fetcher }
      );
      expect(postRes.status).toBe(405);

      // PATCH 不存在的標的應回 404
      const notFoundRes = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked/NONEXIST99', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isActive: false }),
        }),
        env,
        new URL('https://example.com/api/market/tracked/NONEXIST99'),
        { fetcher: harness.fetcher }
      );
      expect(notFoundRes.status).toBe(404);

      // PATCH 非法 providerHint 應回 400
      const invalidHintRes = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked/2330', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerHint: 'yahoo' }),
        }),
        env,
        new URL('https://example.com/api/market/tracked/2330'),
        { fetcher: harness.fetcher }
      );
      expect(invalidHintRes.status).toBe(400);

      // PATCH 合法更新 isActive 與 providerHint
      const okPatchRes = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked/2330', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isActive: false, providerHint: 'manual_only' }),
        }),
        env,
        new URL('https://example.com/api/market/tracked/2330'),
        { fetcher: harness.fetcher }
      );
      expect(okPatchRes.status).toBe(200);
      expect(harness.trackedAssets[0].is_active).toBe(false);
      expect(harness.trackedAssets[0].provider_hint).toBe('manual_only');
    });

    it('runMarketCronSync：排程 "0 7 * * 1-5" 僅抓取啟用自動之台股／台股 ETF 與啟用外幣匯率，忽略美股、基金、停用與手動標的', async () => {
      const harness = createMockFetchHarness({
        trackedAssets: [
          {
            symbol: '2330',
            asset_name: '台積電',
            asset_type: 'tw_stock',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: '',
            is_active: true,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
          {
            symbol: '0050',
            asset_name: '元大台灣50',
            asset_type: 'tw_etf',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: '',
            is_active: true,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
          {
            symbol: '2317',
            asset_name: '鴻海',
            asset_type: 'tw_stock',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: '',
            is_active: false,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
          {
            symbol: '00878',
            asset_name: '國泰永續高股息',
            asset_type: 'tw_etf',
            currency: 'TWD',
            provider_hint: 'manual_only',
            last_source: '',
            is_active: true,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
          {
            symbol: 'AAPL',
            asset_name: 'Apple',
            asset_type: 'us_stock',
            currency: 'USD',
            provider_hint: 'auto',
            last_source: '',
            is_active: true,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
          {
            symbol: 'A0001',
            asset_name: '安聯台灣科技',
            asset_type: 'fund',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: '',
            is_active: true,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
        ],
        externalHandler: buildStandardExternalHandler(),
      });

      await runMarketCronSync(
        '0 7 * * 1-5',
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY },
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      const savedSymbols = new Set(harness.dailyPrices.map((p) => p.symbol));
      expect(savedSymbols.has('2330')).toBe(true);
      expect(savedSymbols.has('0050')).toBe(true);
      expect(savedSymbols.has('2317')).toBe(false);
      expect(savedSymbols.has('00878')).toBe(false);
      expect(savedSymbols.has('AAPL')).toBe(false);
      expect(savedSymbols.has('A0001')).toBe(false);

      // 應抓取啟用外幣（USD）匯率
      const savedUsdFx = harness.dailyFx.find(
        (f) => f.base_currency === 'USD' && f.rate_date === '2026-12-01'
      );
      expect(savedUsdFx).toBeDefined();
    });

    it('runMarketCronSync：排程 "30 22 * * 1-5" 僅抓取啟用自動之美股、美股 ETF 與基金，忽略台股、停用與手動標的', async () => {
      const harness = createMockFetchHarness({
        trackedAssets: [
          {
            symbol: '2330',
            asset_name: '台積電',
            asset_type: 'tw_stock',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: '',
            is_active: true,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
          {
            symbol: 'AAPL',
            asset_name: 'Apple',
            asset_type: 'us_stock',
            currency: 'USD',
            provider_hint: 'auto',
            last_source: '',
            is_active: true,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
          {
            symbol: 'VOO',
            asset_name: 'Vanguard S&P 500',
            asset_type: 'us_etf',
            currency: 'USD',
            provider_hint: 'auto',
            last_source: '',
            is_active: true,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
          {
            symbol: 'A0001',
            asset_name: '安聯台灣科技',
            asset_type: 'fund',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: '',
            is_active: true,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
          {
            symbol: 'TSLA',
            asset_name: 'Tesla',
            asset_type: 'us_stock',
            currency: 'USD',
            provider_hint: 'manual_only',
            last_source: '',
            is_active: true,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
          {
            symbol: 'MSFT',
            asset_name: 'Microsoft',
            asset_type: 'us_stock',
            currency: 'USD',
            provider_hint: 'auto',
            last_source: '',
            is_active: false,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
        ],
        externalHandler: buildStandardExternalHandler(),
      });

      await runMarketCronSync(
        '30 22 * * 1-5',
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY },
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      const savedSymbols = new Set(harness.dailyPrices.map((p) => p.symbol));
      expect(savedSymbols.has('AAPL')).toBe(true);
      expect(savedSymbols.has('VOO')).toBe(true);
      expect(savedSymbols.has('A0001')).toBe(true);
      expect(savedSymbols.has('2330')).toBe(false);
      expect(savedSymbols.has('TSLA')).toBe(false);
      expect(savedSymbols.has('MSFT')).toBe(false);
    });

    it('查詢與路徑參數白名單驗證：不合法代碼、曆法日期或時間參數應直接回傳 400 且零 Supabase 請求', async () => {
      const harness = createMockFetchHarness({
        trackedAssets: [],
        dailyPrices: [],
        dailyFx: [],
      });
      const env = {
        SUPABASE_URL: TEST_SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY,
      };

      // 1. PATCH /api/market/tracked/:symbol 含逗號與 PostgREST 運算子注入
      const badPatchUrl = 'https://example.com/api/market/tracked/2330,is_active.eq.true';
      const badPatchRes = await handleMarketRequest(
        new Request(badPatchUrl, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isActive: false }),
        }),
        env,
        new URL(badPatchUrl),
        { fetcher: harness.fetcher }
      );
      expect(badPatchRes.status).toBe(400);
      expect(harness.supabaseCalls).toHaveLength(0);

      // 2. POST /api/market/history 非合法曆法日期、注入字串、不合法 symbol 或 currency
      const invalidHistoryPayloads = [
        { symbols: ['2330'], currencies: ['USD'], startDate: '2026-02-30', endDate: '2026-03-01' },
        {
          symbols: ['2330'],
          currencies: ['USD'],
          startDate: '2026-01-01,or(...)',
          endDate: '2026-03-01',
        },
        {
          symbols: ['2330,or(...)'],
          currencies: ['USD'],
          startDate: '2026-01-01',
          endDate: '2026-03-01',
        },
        { symbols: ['2330'], currencies: ['US1'], startDate: '2026-01-01', endDate: '2026-03-01' },
      ];

      for (const payload of invalidHistoryPayloads) {
        const res = await handleMarketRequest(
          new Request('https://example.com/api/market/history', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          }),
          env,
          new URL('https://example.com/api/market/history'),
          { fetcher: harness.fetcher }
        );
        expect(res.status).toBe(400);
      }
      expect(harness.supabaseCalls).toHaveLength(0);

      // 3. GET /api/market/backup 非嚴格 ISO 8601 或夾帶尾隨字元
      for (const badBackupQuery of [
        '?sincePrices=2026-01-01%20foo,bar',
        '?sinceTracked=not-a-date',
      ]) {
        const urlStr = `https://example.com/api/market/backup${badBackupQuery}`;
        const res = await handleMarketRequest(
          new Request(urlStr, { method: 'GET' }),
          env,
          new URL(urlStr),
          { fetcher: harness.fetcher }
        );
        expect(res.status).toBe(400);
      }
      expect(harness.supabaseCalls).toHaveLength(0);

      // 4. GET /api/market/backup 合法含時區偏移之 ISO 8601 應正規化為標準 .toISOString() 後再送入 gt.
      const validBackupUrl = `https://example.com/api/market/backup?sincePrices=${encodeURIComponent(
        '2026-12-01T07:00:00+08:00'
      )}`;
      const okBackupRes = await handleMarketRequest(
        new Request(validBackupUrl, { method: 'GET' }),
        env,
        new URL(validBackupUrl),
        { fetcher: harness.fetcher }
      );
      expect(okBackupRes.status).toBe(200);

      const priceQueryCall = harness.supabaseCalls.find((call) =>
        call.url.includes('/rest/v1/market_daily_prices')
      );
      expect(priceQueryCall).toBeDefined();
      const priceQueryParams = new URL(priceQueryCall!.url).searchParams;
      expect(priceQueryParams.get('updated_at')).toBe('gt.2026-11-30T23:00:00.000Z');
    });

    it('5xx 錯誤收斂：Supabase 錯誤回應或網路例外夾帶專案網址、資料表細節與 Secret 時僅回傳通用安全錯誤摘要', async () => {
      const syntheticSupabaseUrl = 'https://xyzprojectref.supabase.co';
      const syntheticEnv = {
        SUPABASE_URL: syntheticSupabaseUrl,
        SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY,
      };

      // 情境 A：Supabase 回傳 HTTP 500 夾帶內部 URL、資料表／欄位細節與 Secret
      const http500Fetcher: typeof fetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            message: `Error at ${syntheticSupabaseUrl}/rest/v1/market_tracked_assets column "provider_hint" of relation "market_tracked_assets" failed with key=${SAMPLE_SECRET_KEY}`,
          }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const resA = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked', { method: 'GET' }),
        syntheticEnv,
        new URL('https://example.com/api/market/tracked'),
        { fetcher: http500Fetcher, today: '2026-12-01' }
      );
      expect([500, 502]).toContain(resA.status);
      const jsonA = (await resA.json()) as { error?: string };
      expect(typeof jsonA.error).toBe('string');
      expect(jsonA.error!.length).toBeGreaterThan(0);
      expect(jsonA.error).not.toContain('xyzprojectref');
      expect(jsonA.error).not.toContain('supabase.co');
      expect(jsonA.error).not.toContain('sb_secret');
      expect(jsonA.error).not.toContain('market_tracked_assets');
      expect(jsonA.error).not.toContain('provider_hint');

      // 情境 B：fetch 拋出含 SUPABASE_URL 與 Secret 的網路例外
      const networkErrorFetcher: typeof fetch = vi.fn(async () => {
        throw new Error(
          `Network connect failed to ${syntheticSupabaseUrl}/rest/v1/market_tracked_assets using ${SAMPLE_SECRET_KEY}`
        );
      });

      const resB = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked', { method: 'GET' }),
        syntheticEnv,
        new URL('https://example.com/api/market/tracked'),
        { fetcher: networkErrorFetcher, today: '2026-12-01' }
      );
      expect([500, 502]).toContain(resB.status);
      const jsonB = (await resB.json()) as { error?: string };
      expect(typeof jsonB.error).toBe('string');
      expect(jsonB.error!.length).toBeGreaterThan(0);
      expect(jsonB.error).not.toContain('xyzprojectref');
      expect(jsonB.error).not.toContain('supabase.co');
      expect(jsonB.error).not.toContain('sb_secret');
      expect(jsonB.error).not.toContain('market_tracked_assets');
    });

    it('請求本文體積上限 32 KB：Content-Length 或實際 UTF-8 位元組超過 32768 時應回傳 413 且零 Supabase 請求', async () => {
      const harness = createMockFetchHarness({
        trackedAssets: [
          {
            symbol: '2330',
            asset_name: '台積電',
            asset_type: 'tw_stock',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: 'TWSE',
            is_active: true,
            last_fetched_date: '2026-12-01',
            last_error: null,
            updated_at: '2026-12-01T07:00:00Z',
          },
        ],
      });
      const env = {
        SUPABASE_URL: TEST_SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY,
      };

      const endpoints: Array<{ url: string; method: 'POST' | 'PATCH' }> = [
        { url: 'https://example.com/api/market/quotes', method: 'POST' },
        { url: 'https://example.com/api/market/history', method: 'POST' },
        { url: 'https://example.com/api/market/tracked/2330', method: 'PATCH' },
      ];

      // (a) 攜帶超過 32 * 1024 之 Content-Length 標頭
      for (const endpoint of endpoints) {
        const res = await handleMarketRequest(
          new Request(endpoint.url, {
            method: endpoint.method,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': String(32 * 1024 + 1),
            },
            body: JSON.stringify({}),
          }),
          env,
          new URL(endpoint.url),
          { fetcher: harness.fetcher }
        );
        expect(res.status).toBe(413);
      }
      expect(harness.supabaseCalls).toHaveLength(0);

      // (b) 不帶 Content-Length，但含多位元組中文字之實際本文超過 32 * 1024 bytes（12000 字 * 3 bytes > 32768）
      const oversizedMultibyteBody = JSON.stringify({ padding: '測'.repeat(12000) });
      expect(new TextEncoder().encode(oversizedMultibyteBody).byteLength).toBeGreaterThan(32 * 1024);

      for (const endpoint of endpoints) {
        const res = await handleMarketRequest(
          new Request(endpoint.url, {
            method: endpoint.method,
            headers: { 'Content-Type': 'application/json' },
            body: oversizedMultibyteBody,
          }),
          env,
          new URL(endpoint.url),
          { fetcher: harness.fetcher }
        );
        expect(res.status).toBe(413);
      }
      expect(harness.supabaseCalls).toHaveLength(0);
    });

    it('標的／幣別白名單與單次數量上限：拒絕非法 symbol／currency 寫入與外呼，超過 50 檔或 15 幣別回傳 400', async () => {
      const env = {
        SUPABASE_URL: TEST_SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY,
      };

      // 1. POST /api/market/quotes 傳入不合法 symbol 與 currency 時，不寫入 market_tracked_assets 亦不發起外部請求
      const invalidHarness = createMockFetchHarness({
        externalHandler: buildStandardExternalHandler(),
      });
      const invalidRes = await handleMarketRequest(
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assets: [
              { symbol: '../etc', assetType: 'us_stock', currency: 'USD' },
              { symbol: 'INVALID SYMBOL!', assetType: 'us_stock', currency: 'USD' },
              { symbol: 'AAPL', assetType: 'us_stock', currency: 'US1' },
              { symbol: 'MSFT', assetType: 'us_stock', currency: 'USD;drop' },
            ],
            currencies: ['US1', 'USD;drop'],
          }),
        }),
        env,
        new URL('https://example.com/api/market/quotes'),
        { fetcher: invalidHarness.fetcher, today: '2026-12-01' }
      );
      expect([200, 400]).toContain(invalidRes.status);
      expect(invalidHarness.trackedAssets).toHaveLength(0);
      expect(invalidHarness.externalCalls).toHaveLength(0);

      // 2. POST /api/market/quotes 去重後超過 50 檔（51 檔）或超過 15 種外幣（16 種）回傳 400 且零請求
      const fiftyOneAssets = Array.from({ length: 51 }, (_, i) => ({
        symbol: `SYM${String(i + 1).padStart(2, '0')}`,
        assetType: 'us_stock',
        currency: 'USD',
      }));
      const sixteenCurrencies = [
        'USD',
        'EUR',
        'JPY',
        'GBP',
        'AUD',
        'CAD',
        'CHF',
        'CNY',
        'HKD',
        'SGD',
        'KRW',
        'NZD',
        'SEK',
        'NOK',
        'MXN',
        'ZAR',
      ];

      for (const body of [
        { assets: fiftyOneAssets, currencies: ['USD'] },
        { assets: [{ symbol: 'AAPL', assetType: 'us_stock', currency: 'USD' }], currencies: sixteenCurrencies },
      ]) {
        const limitHarness = createMockFetchHarness({
          externalHandler: buildStandardExternalHandler(),
        });
        const res = await handleMarketRequest(
          new Request('https://example.com/api/market/quotes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
          env,
          new URL('https://example.com/api/market/quotes'),
          { fetcher: limitHarness.fetcher, today: '2026-12-01' }
        );
        expect(res.status).toBe(400);
        expect(limitHarness.supabaseCalls).toHaveLength(0);
        expect(limitHarness.externalCalls).toHaveLength(0);
      }

      // 3. POST /api/market/history 去重後 symbols > 50 或 currencies > 15 回傳 400 且零 Supabase 請求
      const fiftyOneSymbols = fiftyOneAssets.map((a) => a.symbol);
      for (const body of [
        { symbols: fiftyOneSymbols, currencies: ['USD'], startDate: '2026-11-01', endDate: '2026-12-01' },
        { symbols: ['2330'], currencies: sixteenCurrencies, startDate: '2026-11-01', endDate: '2026-12-01' },
      ]) {
        const historyLimitHarness = createMockFetchHarness();
        const res = await handleMarketRequest(
          new Request('https://example.com/api/market/history', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
          env,
          new URL('https://example.com/api/market/history'),
          { fetcher: historyLimitHarness.fetcher, today: '2026-12-01' }
        );
        expect(res.status).toBe(400);
        expect(historyLimitHarness.supabaseCalls).toHaveLength(0);
      }
    });

    it('去識別化 asset_name：POST /api/market/quotes 不得將使用者自訂名稱寫入 Supabase，僅可回填上游公開名稱', async () => {
      const harness = createMockFetchHarness({
        externalHandler: buildStandardExternalHandler(),
      });
      const env = {
        SUPABASE_URL: TEST_SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY,
      };

      const res = await handleMarketRequest(
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assets: [
              {
                symbol: '2330',
                assetName: '王小明私房股-台積',
                assetType: 'tw_stock',
                currency: 'TWD',
              },
              {
                symbol: 'AAPL',
                assetName: '私房蘋果備註',
                assetType: 'us_stock',
                currency: 'USD',
              },
            ],
            currencies: [],
          }),
        }),
        env,
        new URL('https://example.com/api/market/quotes'),
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      expect(res.status).toBe(200);

      // 檢查所有寫入 market_tracked_assets 的 POST/PATCH 請求皆不含自訂名稱
      const trackedWriteCalls = harness.supabaseCalls.filter(
        (call) =>
          call.url.includes('/rest/v1/market_tracked_assets') &&
          (call.method === 'POST' || call.method === 'PATCH')
      );
      expect(trackedWriteCalls.length).toBeGreaterThan(0);
      for (const call of trackedWriteCalls) {
        expect(call.bodyText).not.toContain('王小明私房股');
        expect(call.bodyText).not.toContain('私房蘋果');
      }

      // 首次寫入（POST upsert）時，asset_name 必須為空字串 ''
      const initialUpsertCall = trackedWriteCalls.find((call) => call.method === 'POST');
      expect(initialUpsertCall).toBeDefined();
      const initialRows = JSON.parse(initialUpsertCall!.bodyText) as Array<{
        symbol: string;
        asset_name: string;
      }>;
      for (const row of initialRows) {
        expect(row.asset_name).toBe('');
      }

      // 檢查最終持久化狀態：2330 僅回填公開名稱「台積電」（或空字串），AAPL 無公開名稱維持 ''
      const twRow = harness.trackedAssets.find((r) => r.symbol === '2330');
      const usRow = harness.trackedAssets.find((r) => r.symbol === 'AAPL');
      expect(twRow).toBeDefined();
      expect(twRow!.asset_name).not.toContain('王小明私房股');
      expect(['', '台積電']).toContain(twRow!.asset_name);
      expect(usRow).toBeDefined();
      expect(usRow!.asset_name).toBe('');
    });

    it('User-Agent 去指紋化：所有外部報價請求之 User-Agent 標頭不得包含 sanddollar 字樣', async () => {
      const harness = createMockFetchHarness({
        externalHandler: buildStandardExternalHandler(),
      });
      const env = {
        SUPABASE_URL: TEST_SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY,
      };

      const res = await handleMarketRequest(
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assets: [
              { symbol: '2330', assetType: 'tw_stock', currency: 'TWD' },
              { symbol: 'AAPL', assetType: 'us_stock', currency: 'USD' },
            ],
            currencies: ['USD'],
          }),
        }),
        env,
        new URL('https://example.com/api/market/quotes'),
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );
      expect(res.status).toBe(200);
      expect(harness.externalCalls.length).toBeGreaterThan(0);

      for (const call of harness.externalCalls) {
        const ua = Object.entries(call.headers).find(
          ([k]) => k.toLowerCase() === 'user-agent'
        )?.[1];
        if (ua !== undefined) {
          expect(ua.toLowerCase()).not.toContain('sanddollar');
        }
      }
    });

    it('Market API JSON 回應（quotes / tracked）應包含 X-Content-Type-Options: nosniff', async () => {
      const harness = createMockFetchHarness({
        trackedAssets: [],
        externalHandler: buildStandardExternalHandler(),
      });
      const env = {
        SUPABASE_URL: TEST_SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY,
      };

      const trackedRes = await handleMarketRequest(
        new Request('https://example.com/api/market/tracked', { method: 'GET' }),
        env,
        new URL('https://example.com/api/market/tracked'),
        { fetcher: harness.fetcher }
      );
      expect(trackedRes.status).toBe(200);
      expect(trackedRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

      const quotesRes = await handleMarketRequest(
        new Request('https://example.com/api/market/quotes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assets: [{ symbol: '2330', assetType: 'tw_stock', currency: 'TWD' }],
            currencies: [],
          }),
        }),
        env,
        new URL('https://example.com/api/market/quotes'),
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );
      expect(quotesRes.status).toBe(200);
      expect(quotesRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    });

    it('Cron 台股全市場批次查詢：15 檔上市／上櫃台股應透過 TWSE／TPEx 批次清單完成同步且外部請求 <= 4 次', async () => {
      const twseSymbols = ['9101', '9102', '9103', '9104', '9105', '9106', '9107', '9108'];
      const tpexSymbols = ['9201', '9202', '9203', '9204', '9205', '9206', '00951B'];
      const allSymbols = [...twseSymbols, ...tpexSymbols];

      const trackedAssets: MockTrackedAssetRow[] = allSymbols.map((symbol, idx) => ({
        symbol,
        asset_name: '',
        asset_type: symbol.startsWith('00') ? 'tw_etf' : 'tw_stock',
        currency: 'TWD',
        provider_hint: 'auto',
        last_source: '',
        is_active: true,
        last_fetched_date: null,
        last_error: null,
        updated_at: `2026-11-30T0${idx % 9}:00:00Z`,
      }));

      const harness = createMockFetchHarness({
        trackedAssets,
        externalHandler: (urlStr) => {
          if (urlStr === 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL') {
            return new Response(
              JSON.stringify(
                twseSymbols.map((code, i) => ({
                  Code: code,
                  Name: `測試上市${i + 1}`,
                  ClosingPrice: String(100 + i),
                  Date: '1151201',
                }))
              ),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (urlStr === 'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes') {
            return new Response(
              JSON.stringify(
                tpexSymbols.map((code, i) => ({
                  SecuritiesCompanyCode: code,
                  CompanyName: `測試上櫃${i + 1}`,
                  Close: String(50 + i),
                  Date: '1151201',
                }))
              ),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response('Not found', { status: 404 });
        },
      });

      await runMarketCronSync(
        '0 7 * * 1-5',
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY },
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      expect(harness.dailyPrices).toHaveLength(15);
      for (const sym of allSymbols) {
        expect(harness.dailyPrices.some((p) => p.symbol === sym)).toBe(true);
      }
      expect(harness.externalCalls.length).toBeLessThanOrEqual(4);
    });

    it('runMarketCronSync 子請求預算控制：35 檔台股全部寫入 dailyPrices，PATCH 追蹤狀態 <= 25 次且總 fetch <= 40 次', async () => {
      const twseSymbols = Array.from({ length: 35 }, (_, idx) => `93${String(idx + 1).padStart(2, '0')}`);
      const trackedAssets: MockTrackedAssetRow[] = twseSymbols.map((symbol, idx) => ({
        symbol,
        asset_name: '',
        asset_type: 'tw_stock',
        currency: 'TWD',
        provider_hint: 'auto',
        last_source: '',
        is_active: true,
        last_fetched_date: null,
        last_error: null,
        updated_at: `2026-11-30T00:${String(idx).padStart(2, '0')}:00Z`,
      }));

      const harness = createMockFetchHarness({
        trackedAssets,
        externalHandler: (urlStr) => {
          if (urlStr === 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL') {
            return new Response(
              JSON.stringify(
                twseSymbols.map((code, i) => ({
                  Code: code,
                  Name: `測試上市${i + 1}`,
                  ClosingPrice: String(100 + i),
                  Date: '1151201',
                }))
              ),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (urlStr === 'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes') {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response('Not found', { status: 404 });
        },
      });

      await runMarketCronSync(
        '0 7 * * 1-5',
        { SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY },
        { fetcher: harness.fetcher, today: '2026-12-01' }
      );

      expect(harness.dailyPrices).toHaveLength(35);
      for (const sym of twseSymbols) {
        expect(harness.dailyPrices.some((p) => p.symbol === sym)).toBe(true);
      }

      const patchTrackedCalls = harness.supabaseCalls.filter(
        (call) =>
          call.method === 'PATCH' && call.url.includes('/rest/v1/market_tracked_assets')
      );
      expect(patchTrackedCalls.length).toBeLessThanOrEqual(25);

      const totalFetchCalls = harness.supabaseCalls.length + harness.externalCalls.length;
      expect(totalFetchCalls).toBeLessThanOrEqual(40);
    });
  });

  describe('4. Worker 主入口整合路由與排程 (worker/index.ts)', () => {
    it('worker.fetch 對 /api/market/tracked（缺少 Secrets 時）應路由至 market handler 並回傳 503', async () => {
      const req = new Request('http://localhost/api/market/tracked', { method: 'GET' });
      const res = await worker.fetch(req, {
        ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) } as unknown as Fetcher,
        BUG_REPORT_IMAGES: {
          put: async () => null,
          delete: async () => {},
        } as unknown as Parameters<typeof worker.fetch>[1]['BUG_REPORT_IMAGES'],
        R2_PUBLIC_BASE_URL: 'https://pub-test.r2.dev',
      });

      expect(res.status).toBe(503);
      const json = (await res.json()) as { error?: string };
      expect(typeof json.error).toBe('string');
      expect(json.error!.length).toBeGreaterThan(0);
    });

    it('worker.scheduled 應可正常觸發並執行 runMarketCronSync', async () => {
      const harness = createMockFetchHarness({
        trackedAssets: [
          {
            symbol: '2330',
            asset_name: '台積電',
            asset_type: 'tw_stock',
            currency: 'TWD',
            provider_hint: 'auto',
            last_source: '',
            is_active: true,
            last_fetched_date: null,
            last_error: null,
            updated_at: '2026-11-30T00:00:00Z',
          },
        ],
        externalHandler: buildStandardExternalHandler(),
      });
      vi.stubGlobal('fetch', harness.fetcher);

      const waitUntilPromises: Promise<unknown>[] = [];
      const ctx = {
        waitUntil(promise: Promise<unknown>) {
          waitUntilPromises.push(promise);
        },
        passThroughOnException() {
          // 測試 stub
        },
      } as unknown as ExecutionContext;

      const controller = {
        cron: '0 7 * * 1-5',
        scheduledTime: Date.parse('2026-12-01T07:00:00Z'),
        noRetry() {
          // 測試 stub
        },
      } as unknown as ScheduledController;

      expect(typeof worker.scheduled).toBe('function');
      await worker.scheduled(
        controller,
        {
          ASSETS: { fetch: async () => new Response('ok') } as unknown as Fetcher,
          SUPABASE_URL: TEST_SUPABASE_URL,
          SUPABASE_SERVICE_ROLE_KEY: SAMPLE_SECRET_KEY,
        },
        ctx
      );
      await Promise.all(waitUntilPromises);

      expect(harness.supabaseCalls.length).toBeGreaterThan(0);
      expect(harness.dailyPrices.some((p) => p.symbol === '2330')).toBe(true);
    });
  });

  describe('5. GET /api/market/tw-symbols（免 Supabase 之台股名稱對照表）', () => {
    const TWSE_OPENAPI_URL = 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL';
    const TPEX_OPENAPI_URL = 'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes';

    it('不依賴 Supabase Secrets（空 env），且非 GET 請求（如 POST）回傳 HTTP 405', async () => {
      const fetcher = vi.fn(async () => new Response('Should not fetch', { status: 500 }));
      const req = new Request('https://example.com/api/market/tw-symbols', { method: 'POST' });

      const res = await handleMarketRequest(req, {}, new URL(req.url), { fetcher });

      expect(res.status).toBe(405);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(fetcher).not.toHaveBeenCalled();
    });

    it('並行抓取 TWSE 與 TPEx 並去重（TWSE 優先）、推斷 tw_etf／tw_stock、剝離多餘欄位且標頭含 Cache-Control: private, max-age=3600', async () => {
      const requestedUrls: string[] = [];
      const fetcher = vi.fn(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(urlStr);

        if (urlStr === TWSE_OPENAPI_URL) {
          return new Response(
            JSON.stringify([
              {
                Code: '9901',
                Name: '測試科技',
                ClosingPrice: '520.00',
                TradeVolume: '123456',
                Date: '1151201',
                ExtraUpstreamCol: 'twse-should-strip',
              },
              {
                Code: '00998',
                Name: '測試高息',
                ClosingPrice: '25.50',
                Date: '1151201',
                ExtraField: 'keep-twse-priority',
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (urlStr === TPEX_OPENAPI_URL) {
          return new Response(
            JSON.stringify([
              {
                SecuritiesCompanyCode: '00998',
                CompanyName: '測試高息（重複上櫃版）',
                Close: '25.40',
                TradingShares: '8888',
              },
              {
                SecuritiesCompanyCode: '00999B',
                CompanyName: '測試債券',
                Close: '31.20',
                Date: '1151201',
                ExtraTpexField: 'tpex-should-strip',
              },
              {
                SecuritiesCompanyCode: '9902',
                CompanyName: '測試電子',
                Close: '188.00',
                Date: '1151201',
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response('Not found', { status: 404 });
      });

      const req = new Request('https://example.com/api/market/tw-symbols', { method: 'GET' });
      const res = await handleMarketRequest(req, {}, new URL(req.url), { fetcher });

      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('private, max-age=3600');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(requestedUrls).toContain(TWSE_OPENAPI_URL);
      expect(requestedUrls).toContain(TPEX_OPENAPI_URL);

      const json = (await res.json()) as {
        items: Array<Record<string, unknown>>;
        errors?: unknown[];
      };
      expect(Array.isArray(json.items)).toBe(true);
      expect(json.items).toHaveLength(4);
      expect(json.errors ?? []).toEqual([]);

      const bySymbol = new Map(json.items.map((item) => [String(item.symbol), item]));
      expect(bySymbol.get('9901')).toEqual({
        symbol: '9901',
        name: '測試科技',
        assetType: 'tw_stock',
        market: 'TWSE',
      });
      // 重複代碼 00998 應優先保留 TWSE 資料
      expect(bySymbol.get('00998')).toEqual({
        symbol: '00998',
        name: '測試高息',
        assetType: 'tw_etf',
        market: 'TWSE',
      });
      expect(bySymbol.get('00999B')).toEqual({
        symbol: '00999B',
        name: '測試債券',
        assetType: 'tw_etf',
        market: 'TPEx',
      });
      expect(bySymbol.get('9902')).toEqual({
        symbol: '9902',
        name: '測試電子',
        assetType: 'tw_stock',
        market: 'TPEx',
      });

      // 驗證已完全剝離多餘上游欄位，只保留 { symbol, name, assetType, market }
      for (const item of json.items) {
        expect(Object.keys(item).sort()).toEqual(['assetType', 'market', 'name', 'symbol']);
      }
    });

    it('單邊失敗（TPEx 500、TWSE 成功）時優雅降級回傳 200 與成功市場資料及 errors，且 Cache-Control 必須為 no-store', async () => {
      const fetcher = vi.fn(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr === TWSE_OPENAPI_URL) {
          return new Response(
            JSON.stringify([
              { Code: '9901', Name: '測試科技', ClosingPrice: '520.00' },
              { Code: '00998', Name: '測試高息', ClosingPrice: '25.50' },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('TPEx Upstream Error', { status: 500 });
      });

      const req = new Request('https://example.com/api/market/tw-symbols', { method: 'GET' });
      const res = await handleMarketRequest(req, {}, new URL(req.url), { fetcher });

      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');

      const json = (await res.json()) as {
        items: Array<{ symbol: string; market: string }>;
        errors: unknown[];
      };
      expect(json.items).toHaveLength(2);
      expect(json.items.map((i) => i.symbol)).toEqual(['9901', '00998']);
      expect(Array.isArray(json.errors)).toBe(true);
      expect(json.errors.length).toBeGreaterThanOrEqual(1);
    });

    it('雙邊皆失敗或結果為空時回傳 502 與 Cache-Control: no-store（絕不快取空資料）', async () => {
      // 情境 A：雙邊皆回傳 HTTP 500
      const failFetcher = vi.fn(async () => new Response('Upstream Error', { status: 500 }));
      const failReq = new Request('https://example.com/api/market/tw-symbols', { method: 'GET' });
      const failRes = await handleMarketRequest(failReq, {}, new URL(failReq.url), {
        fetcher: failFetcher,
      });

      expect(failRes.status).toBe(502);
      expect(failRes.headers.get('Cache-Control')).toBe('no-store');
      expect(failRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

      // 情境 B：雙邊皆回傳空陣列 []
      const emptyFetcher = vi.fn(
        async () => new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
      );
      const emptyReq = new Request('https://example.com/api/market/tw-symbols', { method: 'GET' });
      const emptyRes = await handleMarketRequest(emptyReq, {}, new URL(emptyReq.url), {
        fetcher: emptyFetcher,
      });

      expect(emptyRes.status).toBe(502);
      expect(emptyRes.headers.get('Cache-Control')).toBe('no-store');
      expect(emptyRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    });
  });

  describe('6. POST /api/market/splits（免 Supabase 之去識別化歷史股票分割查詢）', () => {
    it('不依賴 Supabase Secrets（空 env），且非 POST 請求（如 GET）回傳 HTTP 405', async () => {
      const fetcher = vi.fn();
      const req = new Request('https://example.com/api/market/splits', { method: 'GET' });

      const res = await handleMarketRequest(req, {}, new URL(req.url), { fetcher });

      expect(res.status).toBe(405);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(fetcher).not.toHaveBeenCalled();
    });

    it('輸入驗證與 SSRF 防護：超過 20 檔回傳 400、超過 16KB 回傳 413/400、非法 symbol 回傳 400 不發 fetch、且不印出請求 symbols 至 console', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const fetcher = vi.fn();

      // 1. 超過 20 檔不重複標的（21 檔合成標的）
      const tooManySymbols = Array.from({ length: 21 }, (_, idx) => ({
        symbol: `99${String(idx + 1).padStart(2, '0')}`,
        market: 'TWSE',
      }));
      const tooManyRes = await handleMarketRequest(
        new Request('https://example.com/api/market/splits', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbols: tooManySymbols }),
        }),
        {},
        new URL('https://example.com/api/market/splits'),
        { fetcher }
      );
      expect(tooManyRes.status).toBe(400);
      expect(fetcher).not.toHaveBeenCalled();

      // 2. 請求體超過 16 KB（> 16384 bytes）
      const oversizedPadding = 'X'.repeat(17000);
      const oversizedRes = await handleMarketRequest(
        new Request('https://example.com/api/market/splits', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            symbols: [{ symbol: '9901', market: 'TWSE' }],
            extraPadding: oversizedPadding,
          }),
        }),
        {},
        new URL('https://example.com/api/market/splits'),
        { fetcher }
      );
      expect([400, 413]).toContain(oversizedRes.status);
      expect(fetcher).not.toHaveBeenCalled();

      // 3. 非法 symbol 字元（SSRF / Path Traversal / Query / Hash 注入）
      const invalidSymbols = ['../secret', '9901?foo=1', '9901#hash', 'bad/path'];
      for (const badSymbol of invalidSymbols) {
        const badRes = await handleMarketRequest(
          new Request('https://example.com/api/market/splits', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ symbols: [{ symbol: badSymbol }] }),
          }),
          {},
          new URL('https://example.com/api/market/splits'),
          { fetcher }
        );
        expect(badRes.status).toBe(400);
        expect(fetcher).not.toHaveBeenCalled();
      }

      // 4. 上游失敗時亦不可將請求 symbols 或請求本文印至 console
      const failingFetcher = vi.fn(async () => {
        throw new Error('Yahoo Finance upstream failure');
      });
      await handleMarketRequest(
        new Request('https://example.com/api/market/splits', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            symbols: [{ symbol: '9901', market: 'TWSE' }],
            privateMarker: 'PRIVATE_REQ_BODY_9901',
          }),
        }),
        {},
        new URL('https://example.com/api/market/splits'),
        { fetcher: failingFetcher }
      );

      const allConsoleOutput = [
        ...errSpy.mock.calls.flat(),
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
      ]
        .map((v) => String(v))
        .join('\n');

      expect(allConsoleOutput).not.toContain('9901');
      expect(allConsoleOutput).not.toContain('9921');
      expect(allConsoleOutput).not.toContain('../secret');
      expect(allConsoleOutput).not.toContain('9901?foo=1');
      expect(allConsoleOutput).not.toContain('PRIVATE_REQ_BODY_9901');
    });

    it('隱私去識別化：無論請求是否附帶多餘欄位，Yahoo Finance Chart API URL 固定為 range=max&interval=1mo&events=split 且不含 period1/period2', async () => {
      const calledUrls: string[] = [];
      const fetcher = vi.fn(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        calledUrls.push(urlStr);
        return new Response(
          JSON.stringify({
            chart: {
              result: [{ meta: { symbol: '9901.TW' }, events: { splits: {} } }],
              error: null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const req = new Request('https://example.com/api/market/splits', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbols: [{ symbol: '9901', market: 'TWSE', buyDate: '2021-03-15', shares: 300 }],
          startDate: '2021-03-15',
          endDate: '2026-12-01',
          period1: 1615766400,
          period2: 1796083200,
        }),
      });

      const res = await handleMarketRequest(req, {}, new URL(req.url), { fetcher });
      expect(res.status).toBe(200);
      expect(calledUrls).toEqual([
        'https://query1.finance.yahoo.com/v8/finance/chart/9901.TW?range=max&interval=1mo&events=split',
      ]);
      for (const u of calledUrls) {
        expect(u).not.toContain('period1');
        expect(u).not.toContain('period2');
        expect(u).toContain('interval=1mo');
      }
    });

    it('market 提示優化與退回機制：TWSE 僅查 .TW、TPEx 僅查 .TWO、無 market 台股先 .TW 查無退回 .TWO、美股不加 .TW', async () => {
      const calledUrls: string[] = [];
      const fetcher = vi.fn(async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        calledUrls.push(urlStr);

        // 9903.TW 模擬查無資料，觸發退回 9903.TWO
        if (urlStr.includes('/9903.TW?')) {
          return new Response(
            JSON.stringify({ chart: { result: null, error: { description: 'Not found' } } }),
            { status: 404, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response(
          JSON.stringify({
            chart: {
              result: [{ meta: { symbol: 'MOCK' }, events: { splits: {} } }],
              error: null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const req = new Request('https://example.com/api/market/splits', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbols: [
            { symbol: '9901', market: 'TWSE' },
            { symbol: '9902', market: 'TPEx' },
            { symbol: '9903' },
            { symbol: 'TESTUS' },
          ],
        }),
      });

      const res = await handleMarketRequest(req, {}, new URL(req.url), { fetcher });
      expect(res.status).toBe(200);

      // 9901 指定 TWSE -> 僅查 9901.TW
      expect(calledUrls).toContain(
        'https://query1.finance.yahoo.com/v8/finance/chart/9901.TW?range=max&interval=1mo&events=split'
      );
      expect(calledUrls.some((u) => u.includes('/9901.TWO?'))).toBe(false);

      // 9902 指定 TPEx -> 僅查 9902.TWO
      expect(calledUrls).toContain(
        'https://query1.finance.yahoo.com/v8/finance/chart/9902.TWO?range=max&interval=1mo&events=split'
      );
      expect(calledUrls.some((u) => u.includes('/9902.TW?'))).toBe(false);

      // 9903 無 market -> 先試 9903.TW 再退回 9903.TWO
      const idx9903Tw = calledUrls.indexOf(
        'https://query1.finance.yahoo.com/v8/finance/chart/9903.TW?range=max&interval=1mo&events=split'
      );
      const idx9903Two = calledUrls.indexOf(
        'https://query1.finance.yahoo.com/v8/finance/chart/9903.TWO?range=max&interval=1mo&events=split'
      );
      expect(idx9903Tw).toBeGreaterThanOrEqual(0);
      expect(idx9903Two).toBeGreaterThan(idx9903Tw);

      // TESTUS 美股 -> 直接查 TESTUS，不加 .TW / .TWO
      expect(calledUrls).toContain(
        'https://query1.finance.yahoo.com/v8/finance/chart/TESTUS?range=max&interval=1mo&events=split'
      );
      expect(calledUrls.some((u) => u.includes('TESTUS.TW'))).toBe(false);
    });

    it('正確解析 events.splits（split／reverse_split、台北時區 YYYY-MM-DD 與過濾 1:1 或 <= 0 無效事件）', async () => {
      const fetcher = vi.fn(async () =>
        new Response(
          JSON.stringify({
            chart: {
              result: [
                {
                  meta: { symbol: '9901.TW' },
                  events: {
                    splits: {
                      // 1693497600 = 2023-08-31T16:00:00Z = 2023-09-01 00:00:00 (Asia/Taipei)
                      '1693497600': {
                        date: 1693497600,
                        numerator: 4,
                        denominator: 1,
                        splitRatio: '4:1',
                      },
                      // 1725120000 = 2024-08-31T16:00:00Z = 2024-09-01 00:00:00 (Asia/Taipei)
                      '1725120000': {
                        date: 1725120000,
                        numerator: 1,
                        denominator: 5,
                        splitRatio: '1:5',
                      },
                      // 無效事件：1:1 (numerator === denominator)
                      '1704067200': {
                        date: 1704067200,
                        numerator: 1,
                        denominator: 1,
                        splitRatio: '1:1',
                      },
                      // 無效事件：numerator <= 0
                      '1706745600': {
                        date: 1706745600,
                        numerator: 0,
                        denominator: 2,
                      },
                      // 無效事件：denominator <= 0
                      '1709251200': {
                        date: 1709251200,
                        numerator: 2,
                        denominator: -1,
                      },
                    },
                  },
                },
              ],
              error: null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const req = new Request('https://example.com/api/market/splits', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbols: [{ symbol: '9901', market: 'TWSE' }],
        }),
      });

      const res = await handleMarketRequest(req, {}, new URL(req.url), { fetcher });
      expect(res.status).toBe(200);

      const json = (await res.json()) as {
        splits: Array<{
          symbol: string;
          date: string;
          actionKind: string;
          ratioNumerator: number;
          ratioDenominator: number;
        }>;
      };

      expect(Array.isArray(json.splits)).toBe(true);
      expect(json.splits).toHaveLength(2);
      expect(json.splits).toEqual([
        {
          symbol: '9901',
          date: '2023-09-01',
          actionKind: 'split',
          ratioNumerator: 4,
          ratioDenominator: 1,
        },
        {
          symbol: '9901',
          date: '2024-09-01',
          actionKind: 'reverse_split',
          ratioNumerator: 1,
          ratioDenominator: 5,
        },
      ]);
    });
  });
});
