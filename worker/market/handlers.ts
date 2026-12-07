/**
 * @file worker/market/handlers.ts
 * @description Cloudflare Worker 投資市場行情 API 路由處理與 Cron 排程同步模組（Cloudflare D1 + KV）。
 *
 * 提供端點：
 * - GET /api/market/symbols：自 Cloudflare KV 讀取完整公開代號-名稱對照表（台股全市場 + 美股/基金）
 * - GET /api/market/tw-symbols：向下相容之台股名稱對照表查詢（優先 Edge Cache / KV，免 D1）
 * - GET /api/market/intraday：開盤按需當日 1D 分時波動與即時漲跌幅（Edge Cache 60 秒快取，0 D1/KV 寫入）
 * - POST /api/market/splits：免 D1 之去識別化歷史股票分割查詢
 * - POST /api/market/quotes：自動登記／觸碰持倉（LRU 500 淘汰，0050 pinned 豁免）並以 Cache-Aside 回傳最新報價
 * - POST /api/market/history：查詢指定標的與幣別區間之每日歷史行情與匯率（並刷新 LRU 最近存取時間）
 * - GET /api/market/tracked / PATCH /api/market/tracked/:symbol / POST (405)：公開追蹤清單管理
 * - GET /api/market/sync-status / GET /api/market/backup：輕量比對與依持倉標的過濾之增量同步端點
 */

import {
  createD1MarketStore,
  D1MarketStoreError,
  DEFAULT_BACKFILL_MAX_ATTEMPTS,
  DEFAULT_LRU_MAX_ACTIVE,
  isValidMarketSymbol,
  type D1DatabaseLike,
  type MarketDailyFxRow,
  type MarketDailyPriceRow,
  type MarketTrackedAssetRow,
} from './d1Store';
import {
  fetch0050ConstituentsFromPublicSource,
} from './constituents0050';
import {
  getSymbolDirectoryFromKv,
  mergeDiscoveredSymbolsIntoKv,
  refreshTwSymbolsInKv,
  type KVNamespaceLike,
} from './kvDirectory';
import {
  fetchFxRate,
  fetchHistoricalDailyFx,
  fetchHistoricalDailyPrices,
  fetchIntradayPrices,
  fetchMarketQuote,
  fetchMarketSplits,
  fetchTwMarketBatchQuotes,
  fetchTwSymbolDirectory,
  getTaipeiToday,
  inferTwAssetType,
  type IntradayInterval,
  type MarketAssetType,
  type MarketQuoteResult,
  type ProviderHint,
  type SplitLookupAssetInput,
  type TwMarketBatchQuotesResult,
  type TwMarketExchange,
} from './providers';

/** Market API 與 Cron 所需的 Worker 環境變數介面 */
export interface MarketEnv {
  MARKET_DB?: D1DatabaseLike;
  MARKET_KV?: KVNamespaceLike;
}

/** 供單元測試注入 Mock fetch、時間與 Edge Cache 的依賴選項 */
export interface MarketHandlerDeps {
  fetcher?: typeof fetch;
  today?: string;
  nowIso?: string;
  edgeCache?: Cache;
  forceSync0050?: boolean;
}

/** 允許的資產類型集合 */
const VALID_ASSET_TYPES = new Set<MarketAssetType>([
  'tw_stock',
  'tw_etf',
  'us_stock',
  'us_etf',
  'fund',
]);

/** PATCH /api/market/tracked/:symbol 僅允許的 providerHint 值 */
const ALLOWED_PATCH_PROVIDER_HINTS = new Set(['auto', 'manual_only']);

/** 前端傳入 /api/market/quotes 之單一持倉輸入 */
interface QuoteAssetInput {
  symbol: string;
  assetName: string;
  assetType: MarketAssetType;
  currency: string;
}

/** 對齊前端之追蹤清單項目（camelCase） */
export interface TrackedAssetDto {
  symbol: string;
  assetName: string;
  assetType: string;
  currency: string;
  providerHint: string;
  lastSource: string;
  isPinned: boolean;
  isActive: boolean;
  createdAt: string;
  lastAccessedAt: string;
  backfillStatus: 'pending' | 'done' | 'failed';
  backfillAttempts: number;
  historyBackfilledFrom: string | null;
  lastFetchedDate: string | null;
  lastError: string | null;
  updatedAt: string;
}

/** Market API JSON 請求本文體積上限（32 KB） */
const MAX_MARKET_JSON_BYTES = 32 * 1024;

/** 單次查詢／寫入市場標的數量上限（50 檔） */
const MAX_QUOTE_ASSETS = 50;

/** 單次查詢外幣幣別數量上限（15 種） */
const MAX_QUOTE_CURRENCIES = 15;

/** 資產名稱最大寫入長度 */
const MAX_ASSET_NAME_LENGTH = 80;

/** Cron 排程單檔降級查詢次數上限（保護 Worker 子請求配額） */
const MAX_CRON_SINGLE_FALLBACKS = 10;

/** 美股／基金單次 Cron 最多查詢檔數（嚴格低於免費版 50 子請求上限） */
const MAX_CRON_US_FUND_QUOTES = 35;

/** 每日 FIFO 歷史回補排程單次最多處理標的數 */
const MAX_CRON_BACKFILL_BATCH = 5;

/** 歷史回補起始日期（2020 年起） */
const BACKFILL_START_DATE = '2020-01-01';

/** 台股名稱對照表 Edge Cache 固定去識別化鍵值 */
const TW_SYMBOLS_CACHE_KEY = 'https://market-cache.internal/api/market/tw-symbols/v1';

/** 嚴格的三碼大寫 ISO 幣別代碼正規表示式 */
const STRICT_CURRENCY_CODE_REGEX = /^[A-Z]{3}$/;

/** 嚴格的增量備份 ISO 8601 日期／時間戳記正規表示式 */
const STRICT_SINCE_ISO_REGEX =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2}))?$/;

/**
 * 建構標準 JSON 回應並附上基礎安全與快取控制標頭。
 */
function jsonResponse(payload: unknown, status = 200, cacheControl = 'no-store'): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * 將資料庫追蹤列轉換為前端所需的 camelCase DTO。
 */
function toTrackedAssetDto(row: MarketTrackedAssetRow): TrackedAssetDto {
  return {
    symbol: row.symbol,
    assetName: row.asset_name,
    assetType: row.asset_type,
    currency: row.currency,
    providerHint: row.provider_hint,
    lastSource: row.last_source,
    isPinned: row.is_pinned,
    isActive: row.is_active,
    createdAt: row.created_at,
    lastAccessedAt: row.last_accessed_at,
    backfillStatus: row.backfill_status,
    backfillAttempts: row.backfill_attempts,
    historyBackfilledFrom: row.history_backfilled_from,
    lastFetchedDate: row.last_fetched_date,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

/**
 * 將資料庫每日收盤價列轉換為統一 API 輸出格式。
 */
function toPriceDto(row: MarketDailyPriceRow) {
  return {
    symbol: row.symbol,
    date: row.price_date,
    price: Number(row.close_price),
    currency: row.currency,
    source: row.source,
  };
}

/**
 * 將資料庫每日匯率列轉換為統一 API 輸出格式。
 */
function toFxDto(row: MarketDailyFxRow) {
  return {
    baseCurrency: row.base_currency,
    quoteCurrency: row.quote_currency,
    date: row.rate_date,
    rate: Number(row.rate),
    source: row.source,
  };
}

/**
 * 將例外物件安全轉換為 HTTP 錯誤回應（5xx 對外收斂為通用安全訊息）。
 */
function buildSafeErrorResponse(err: unknown): Response {
  const rawMessage = err instanceof Error ? err.message : String(err || '市場行情服務異常');
  const safeMessage = rawMessage.slice(0, 240) || '市場行情服務異常';
  const status =
    err instanceof D1MarketStoreError && err.status && err.status >= 400 ? err.status : 502;

  if (status >= 500) {
    console.error('[market-api] 伺服器內部錯誤:', safeMessage);
    return jsonResponse({ error: '市場行情服務暫時異常，請稍後再試。' }, status);
  }

  return jsonResponse({ error: safeMessage }, status);
}

/**
 * 安全解析 JSON 請求本文；檢查 32 KB 體積上限，超限回傳 413、無效時回傳 400 Response。
 */
async function parseJsonObjectBody(
  request: Request
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > MAX_MARKET_JSON_BYTES) {
      return { ok: false, response: jsonResponse({ error: '請求內容超過大小上限' }, 413) };
    }
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return { ok: false, response: jsonResponse({ error: '無法讀取請求內容' }, 400) };
  }

  const byteLength = new TextEncoder().encode(rawText).byteLength;
  if (byteLength > MAX_MARKET_JSON_BYTES) {
    return { ok: false, response: jsonResponse({ error: '請求內容超過大小上限' }, 413) };
  }

  if (!rawText.trim()) {
    return { ok: true, body: {} };
  }

  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, response: jsonResponse({ error: '請求格式必須為 JSON 物件' }, 400) };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, response: jsonResponse({ error: '無效的 JSON 請求格式' }, 400) };
  }
}

/**
 * 驗證幣別代碼是否符合嚴格 3 碼大寫英文字母格式
 */
function isValidCurrencyCode(code: string): boolean {
  return STRICT_CURRENCY_CODE_REGEX.test(code);
}

/**
 * 統一檢核單次查詢之標的與外幣數量上限，超限時回傳 HTTP 400 JSON 回應
 */
function validateQueryBatchLimits(assetCount: number, currencyCount: number): Response | null {
  if (assetCount > MAX_QUOTE_ASSETS) {
    return jsonResponse({ error: `單次查詢標的數量不可超過 ${MAX_QUOTE_ASSETS} 檔` }, 400);
  }
  if (currencyCount > MAX_QUOTE_CURRENCIES) {
    return jsonResponse({ error: `單次查詢外幣數量不可超過 ${MAX_QUOTE_CURRENCIES} 種` }, 400);
  }
  return null;
}

/**
 * 清洗 /api/market/quotes 傳入的持倉標的清單，依 symbol 去重並強制驗證代碼與幣別白名單。
 */
function sanitizeQuoteAssets(raw: unknown): QuoteAssetInput[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: QuoteAssetInput[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const symbol = typeof obj.symbol === 'string' ? obj.symbol.trim() : '';
    const assetTypeRaw = typeof obj.assetType === 'string' ? obj.assetType.trim() : '';
    if (!symbol || !isValidMarketSymbol(symbol)) continue;
    if (!VALID_ASSET_TYPES.has(assetTypeRaw as MarketAssetType)) continue;
    if (seen.has(symbol)) continue;

    const assetType = assetTypeRaw as MarketAssetType;
    const defaultCurrency = assetType.startsWith('us_') ? 'USD' : 'TWD';
    let currency = defaultCurrency;
    if (typeof obj.currency === 'string' && obj.currency.trim()) {
      const normalizedCurrency = obj.currency.trim().toUpperCase();
      if (!isValidCurrencyCode(normalizedCurrency)) {
        continue;
      }
      currency = normalizedCurrency;
    }

    seen.add(symbol);
    const assetName =
      typeof obj.assetName === 'string' ? obj.assetName.trim().slice(0, MAX_ASSET_NAME_LENGTH) : '';

    result.push({ symbol, assetName, assetType, currency });
  }

  return result;
}

/**
 * 清洗並去重外幣幣別代碼清單（僅允許 3 碼大寫英文字母並排除 TWD）。
 */
function sanitizeCurrencyList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const code = entry.trim().toUpperCase();
    if (!code || code === 'TWD' || !isValidCurrencyCode(code) || seen.has(code)) {
      continue;
    }
    seen.add(code);
    result.push(code);
  }

  return result;
}

/**
 * 處理 POST /api/market/quotes：
 * 1. 自動登記／觸碰追蹤標的（刷新 last_accessed_at 並套用 LRU 500 軟淘汰，0050 固定不淘汰）
 * 2. 以極簡查詢比對今日快取，命中直接回傳
 * 3. 未命中且允許自動更新時抓取外部公開報價／匯率並寫回 D1（不寫入個人自訂名稱）
 * 4. 取得新公開名稱時同步累積寫入 Cloudflare KV 對照表
 * 5. manual_only 或 is_active=false 時絕不呼叫外部 API，僅回傳現有最新快取
 */
async function handleMarketQuotes(
  request: Request,
  env: MarketEnv,
  store: ReturnType<typeof createD1MarketStore>,
  deps?: MarketHandlerDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: '僅支援 POST 請求' }, 405);
  }

  const parsed = await parseJsonObjectBody(request);
  if (!parsed.ok) return parsed.response;

  const assets = sanitizeQuoteAssets(parsed.body.assets);
  const currencies = sanitizeCurrencyList(parsed.body.currencies);
  const limitError = validateQueryBatchLimits(assets.length, currencies.length);
  if (limitError) return limitError;

  const today = deps?.today || getTaipeiToday();
  const nowIso = deps?.nowIso || new Date().toISOString();
  const fetcher = deps?.fetcher;

  const pricesOut: Array<ReturnType<typeof toPriceDto>> = [];
  const fxOut: Array<ReturnType<typeof toFxDto>> = [];
  const errorsOut: Array<{ symbol?: string; baseCurrency?: string; error: string }> = [];

  // 1. 處理資產報價
  if (assets.length > 0) {
    const trackedRows = await store.registerOrTouchTrackedAssets(
      assets.map((a) => ({
        symbol: a.symbol,
        assetType: a.assetType,
        currency: a.currency,
      })),
      nowIso,
      DEFAULT_LRU_MAX_ACTIVE
    );
    const trackedMap = new Map<string, MarketTrackedAssetRow>(
      trackedRows.map((row) => [row.symbol, row])
    );

    const symbols = assets.map((a) => a.symbol);
    const { todayMap: todayPriceMap, latestMap: latestPriceMap } =
      await store.getLatestPricesBySymbols(symbols, today);

    const pricesToUpsert: Array<Omit<MarketDailyPriceRow, 'updated_at'> & { updated_at?: string }> = [];
    const statusUpdates: Array<{
      symbol: string;
      lastSource?: string;
      lastFetchedDate?: string | null;
      lastError?: string | null;
      assetName?: string;
      updatedAt?: string;
    }> = [];
    const discoveredForKv: Array<{
      symbol: string;
      name: string;
      assetType: MarketAssetType;
    }> = [];

    for (const asset of assets) {
      const tracked = trackedMap.get(asset.symbol);
      const isActive = tracked ? tracked.is_active : true;
      const providerHint = (tracked?.provider_hint || 'auto') as ProviderHint;

      // 情況 A：今日快取命中 → 直接回傳，不呼叫外部報價源
      const todayCached = todayPriceMap.get(asset.symbol);
      if (todayCached) {
        pricesOut.push(toPriceDto(todayCached));
        continue;
      }

      // 情況 B：手動模式或已停用 → 絕不呼叫外部報價源，僅回傳現有最新快取
      if (!isActive || providerHint === 'manual_only') {
        const latestCached = latestPriceMap.get(asset.symbol);
        if (latestCached) {
          pricesOut.push(toPriceDto(latestCached));
        }
        continue;
      }

      // 情況 C：快取未命中且允許自動抓取 → 呼叫外部公開來源並寫回 D1 與 KV（不帶入自訂名稱）
      const quoteRes = await fetchMarketQuote(
        {
          symbol: asset.symbol,
          assetType: asset.assetType,
          currency: asset.currency,
          providerHint,
        },
        { fetcher, today }
      );

      if (quoteRes.ok) {
        const priceDate = quoteRes.date || today;
        pricesToUpsert.push({
          symbol: asset.symbol,
          price_date: priceDate,
          close_price: quoteRes.price,
          currency: quoteRes.currency,
          source: quoteRes.source,
          updated_at: nowIso,
        });
        pricesOut.push({
          symbol: asset.symbol,
          date: priceDate,
          price: quoteRes.price,
          currency: quoteRes.currency,
          source: quoteRes.source,
        });

        const publicName = quoteRes.assetName?.trim().slice(0, MAX_ASSET_NAME_LENGTH) || '';
        statusUpdates.push({
          symbol: asset.symbol,
          lastSource: quoteRes.source,
          lastFetchedDate: priceDate,
          lastError: null,
          ...(publicName && (!tracked || !tracked.asset_name) ? { assetName: publicName } : {}),
          updatedAt: nowIso,
        });

        if (publicName) {
          discoveredForKv.push({
            symbol: asset.symbol,
            name: publicName,
            assetType: asset.assetType,
          });
        }
      } else {
        statusUpdates.push({
          symbol: asset.symbol,
          lastError: quoteRes.error,
          updatedAt: nowIso,
        });
        errorsOut.push({ symbol: asset.symbol, error: quoteRes.error });

        const latestCached = latestPriceMap.get(asset.symbol);
        if (latestCached) {
          pricesOut.push(toPriceDto(latestCached));
        }
      }
    }

    if (pricesToUpsert.length > 0) {
      await store.upsertDailyPrices(pricesToUpsert, 'upsert');
    }
    if (statusUpdates.length > 0) {
      await store.batchUpdateTrackedStatuses(statusUpdates);
    }
    if (discoveredForKv.length > 0 && env.MARKET_KV) {
      await mergeDiscoveredSymbolsIntoKv(env.MARKET_KV, discoveredForKv, nowIso);
    }
  }

  // 2. 處理外幣匯率（對 TWD）
  if (currencies.length > 0) {
    const cachedFxRows = await store.getDailyFx({
      baseCurrencies: currencies,
      quoteCurrency: 'TWD',
      order: 'rate_date.desc',
    });

    const todayFxMap = new Map<string, MarketDailyFxRow>();
    const latestFxMap = new Map<string, MarketDailyFxRow>();
    for (const row of cachedFxRows) {
      if (!latestFxMap.has(row.base_currency)) {
        latestFxMap.set(row.base_currency, row);
      }
      if (row.rate_date === today && !todayFxMap.has(row.base_currency)) {
        todayFxMap.set(row.base_currency, row);
      }
    }

    const fxToUpsert: Array<Omit<MarketDailyFxRow, 'updated_at'> & { updated_at?: string }> = [];

    for (const baseCurrency of currencies) {
      const todayFx = todayFxMap.get(baseCurrency);
      if (todayFx) {
        fxOut.push(toFxDto(todayFx));
        continue;
      }

      const fxRes = await fetchFxRate(baseCurrency, 'TWD', { fetcher, today });
      if (fxRes.ok) {
        const rateDate = fxRes.date || today;
        fxToUpsert.push({
          base_currency: baseCurrency,
          quote_currency: 'TWD',
          rate_date: rateDate,
          rate: fxRes.rate,
          source: fxRes.source,
          updated_at: nowIso,
        });
        fxOut.push({
          baseCurrency,
          quoteCurrency: 'TWD',
          date: rateDate,
          rate: fxRes.rate,
          source: fxRes.source,
        });
      } else {
        errorsOut.push({ baseCurrency, error: fxRes.error });
        const latestFx = latestFxMap.get(baseCurrency);
        if (latestFx) {
          fxOut.push(toFxDto(latestFx));
        }
      }
    }

    if (fxToUpsert.length > 0) {
      await store.upsertDailyFx(fxToUpsert, 'upsert');
    }
  }

  return jsonResponse({ prices: pricesOut, fx: fxOut, errors: errorsOut }, 200);
}

/**
 * 驗證是否為嚴格的 YYYY-MM-DD 真實曆法日期
 */
function isValidIsoCalendarDate(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  return (
    utcDate.getUTCFullYear() === year &&
    utcDate.getUTCMonth() === month - 1 &&
    utcDate.getUTCDate() === day
  );
}

/**
 * 嚴格解析並驗證 /api/market/history 的標的代碼陣列
 */
function parseStrictHistorySymbols(
  raw: unknown
): { ok: true; symbols: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, symbols: [] };
  if (!Array.isArray(raw)) return { ok: false, error: 'symbols 必須為字串陣列' };

  const seen = new Set<string>();
  const symbols: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      return { ok: false, error: '包含無效的標的代碼格式' };
    }
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (!isValidMarketSymbol(trimmed)) {
      return { ok: false, error: '包含無效的標的代碼格式' };
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      symbols.push(trimmed);
    }
  }
  return { ok: true, symbols };
}

/**
 * 嚴格解析並驗證 /api/market/history 的外幣代碼陣列（僅接受 3 碼大寫英文字母，並排除 TWD）
 */
function parseStrictHistoryCurrencies(
  raw: unknown
): { ok: true; currencies: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, currencies: [] };
  if (!Array.isArray(raw)) return { ok: false, error: 'currencies 必須為字串陣列' };

  const seen = new Set<string>();
  const currencies: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      return { ok: false, error: '包含無效的幣別代碼格式' };
    }
    const code = entry.trim().toUpperCase();
    if (!code) continue;
    if (!isValidCurrencyCode(code)) {
      return { ok: false, error: '包含無效的幣別代碼格式' };
    }
    if (code !== 'TWD' && !seen.has(code)) {
      seen.add(code);
      currencies.push(code);
    }
  }
  return { ok: true, currencies };
}

/**
 * 處理 POST /api/market/history：查詢指定代碼、幣別與起訖日期之每日歷史行情與匯率，並更新 LRU 最近查詢時間。
 */
async function handleMarketHistory(
  request: Request,
  store: ReturnType<typeof createD1MarketStore>,
  deps?: MarketHandlerDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: '僅支援 POST 請求' }, 405);
  }

  const parsed = await parseJsonObjectBody(request);
  if (!parsed.ok) return parsed.response;

  const symbolsResult = parseStrictHistorySymbols(parsed.body.symbols);
  if (!symbolsResult.ok) {
    return jsonResponse({ error: symbolsResult.error }, 400);
  }

  const currenciesResult = parseStrictHistoryCurrencies(parsed.body.currencies);
  if (!currenciesResult.ok) {
    return jsonResponse({ error: currenciesResult.error }, 400);
  }

  if (
    parsed.body.startDate !== undefined &&
    parsed.body.startDate !== null &&
    typeof parsed.body.startDate !== 'string'
  ) {
    return jsonResponse({ error: '無效的起始日期格式（需為 YYYY-MM-DD）' }, 400);
  }
  if (
    parsed.body.endDate !== undefined &&
    parsed.body.endDate !== null &&
    typeof parsed.body.endDate !== 'string'
  ) {
    return jsonResponse({ error: '無效的結束日期格式（需為 YYYY-MM-DD）' }, 400);
  }

  const rawStartDate =
    typeof parsed.body.startDate === 'string' ? parsed.body.startDate.trim() : '';
  const rawEndDate = typeof parsed.body.endDate === 'string' ? parsed.body.endDate.trim() : '';

  if (rawStartDate && !isValidIsoCalendarDate(rawStartDate)) {
    return jsonResponse({ error: '無效的起始日期格式（需為 YYYY-MM-DD）' }, 400);
  }
  if (rawEndDate && !isValidIsoCalendarDate(rawEndDate)) {
    return jsonResponse({ error: '無效的結束日期格式（需為 YYYY-MM-DD）' }, 400);
  }

  const symbols = symbolsResult.symbols;
  const currencies = currenciesResult.currencies;
  const limitError = validateQueryBatchLimits(symbols.length, currencies.length);
  if (limitError) return limitError;
  const startDate = rawStartDate || undefined;
  const endDate = rawEndDate || undefined;

  if (symbols.length > 0) {
    const nowIso = deps?.nowIso || new Date().toISOString();
    await store.touchTrackedAssets(symbols, nowIso, DEFAULT_LRU_MAX_ACTIVE);
  }

  const priceRows =
    symbols.length > 0
      ? await store.getDailyPrices({
          symbols,
          startDate,
          endDate,
          order: 'price_date.asc',
        })
      : [];

  const fxRows =
    currencies.length > 0
      ? await store.getDailyFx({
          baseCurrencies: currencies,
          quoteCurrency: 'TWD',
          startDate,
          endDate,
          order: 'rate_date.asc',
        })
      : [];

  return jsonResponse(
    {
      prices: priceRows.map(toPriceDto),
      fx: fxRows.map(toFxDto),
    },
    200
  );
}

/**
 * 處理 /api/market/tracked 與 /api/market/tracked/:symbol。
 */
async function handleMarketTracked(
  request: Request,
  url: URL,
  store: ReturnType<typeof createD1MarketStore>
): Promise<Response> {
  const pathname = url.pathname.replace(/\/+$/, '');

  // 路徑 1：/api/market/tracked（僅支援 GET，嚴禁 POST 手動新增觀察代碼）
  if (pathname === '/api/market/tracked') {
    if (request.method === 'GET') {
      const rows = await store.getTrackedAssets();
      return jsonResponse({ items: rows.map(toTrackedAssetDto) }, 200);
    }
    return jsonResponse(
      { error: '不允許手動新增追蹤標的，追蹤清單由 0050 成分股與持倉自動登記。' },
      405
    );
  }

  // 路徑 2：/api/market/tracked/:symbol（僅支援 PATCH）
  const prefix = '/api/market/tracked/';
  if (pathname.startsWith(prefix)) {
    if (request.method !== 'PATCH') {
      return jsonResponse({ error: '僅支援 PATCH 更新追蹤設定' }, 405);
    }

    const rawSymbol = pathname.slice(prefix.length);
    let symbol = '';
    try {
      symbol = decodeURIComponent(rawSymbol).trim();
    } catch {
      return jsonResponse({ error: '無效的標的代碼格式' }, 400);
    }
    if (!symbol || symbol.includes('/') || !isValidMarketSymbol(symbol)) {
      return jsonResponse({ error: '無效的標的代碼格式' }, 400);
    }

    const parsed = await parseJsonObjectBody(request);
    if (!parsed.ok) return parsed.response;

    const patchPayload: Partial<Pick<MarketTrackedAssetRow, 'is_active' | 'provider_hint'>> = {};

    if ('isActive' in parsed.body) {
      if (typeof parsed.body.isActive !== 'boolean') {
        return jsonResponse({ error: 'isActive 必須為布林值' }, 400);
      }
      patchPayload.is_active = parsed.body.isActive;
    }

    if ('providerHint' in parsed.body) {
      const hint =
        typeof parsed.body.providerHint === 'string' ? parsed.body.providerHint.trim() : '';
      if (!ALLOWED_PATCH_PROVIDER_HINTS.has(hint)) {
        return jsonResponse(
          { error: 'providerHint 僅允許設定為 "auto" 或 "manual_only"' },
          400
        );
      }
      patchPayload.provider_hint = hint;
    }

    if (Object.keys(patchPayload).length === 0) {
      return jsonResponse(
        { error: '請提供至少一個合法更新欄位（isActive 或 providerHint）' },
        400
      );
    }

    const updated = await store.patchTrackedAsset(symbol, patchPayload);
    if (!updated) {
      return jsonResponse({ error: `找不到追蹤標的：${symbol}` }, 404);
    }

    return jsonResponse({ item: toTrackedAssetDto(updated) }, 200);
  }

  return jsonResponse({ error: '找不到對應的追蹤清單 API 路徑' }, 404);
}

/**
 * 處理 GET /api/market/sync-status：最小化查詢三張表之全域最新 updated_at 與總筆數。
 */
async function handleMarketSyncStatus(
  request: Request,
  store: ReturnType<typeof createD1MarketStore>
): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse({ error: '僅支援 GET 請求' }, 405);
  }

  const [trackedMeta, pricesMeta, fxMeta] = await Promise.all([
    store.getTableSyncMeta('market_tracked_assets'),
    store.getTableSyncMeta('market_daily_prices'),
    store.getTableSyncMeta('market_daily_fx'),
  ]);

  return jsonResponse(
    {
      trackedUpdatedAt: trackedMeta.updatedAt,
      pricesUpdatedAt: pricesMeta.updatedAt,
      fxUpdatedAt: fxMeta.updatedAt,
      trackedCount: trackedMeta.count,
      pricesCount: pricesMeta.count,
      fxCount: fxMeta.count,
    },
    200
  );
}

/**
 * 嚴格驗證並正規化選填的 ISO 8601 時間戳記查詢參數
 */
function parseStrictSinceParam(
  raw: string | null
): { ok: true; value: string | undefined } | { ok: false } {
  if (!raw) return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };

  if (!STRICT_SINCE_ISO_REGEX.test(trimmed)) {
    return { ok: false };
  }
  if (!isValidIsoCalendarDate(trimmed.slice(0, 10))) {
    return { ok: false };
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    return { ok: false };
  }
  const normalizedValue = trimmed.endsWith('Z') ? trimmed : new Date(trimmed).toISOString();
  return { ok: true, value: normalizedValue };
}

/**
 * 解析逗號分隔的查詢標的參數並執行白名單與筆數上限驗證。
 */
function parseCommaSymbolsParam(
  raw: string | null
): { ok: true; symbols: string[] | undefined } | { ok: false; error: string } {
  if (raw === null) return { ok: true, symbols: undefined };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, symbols: [] };

  const parts = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
  const seen = new Set<string>();
  const symbols: string[] = [];
  for (const sym of parts) {
    if (!isValidMarketSymbol(sym)) {
      return { ok: false, error: '包含無效的標的代碼格式' };
    }
    if (!seen.has(sym)) {
      seen.add(sym);
      symbols.push(sym);
    }
  }
  if (symbols.length > MAX_QUOTE_ASSETS) {
    return { ok: false, error: `單次查詢標的數量不可超過 ${MAX_QUOTE_ASSETS} 檔` };
  }
  return { ok: true, symbols };
}

/**
 * 解析逗號分隔的查詢外幣參數並執行白名單與筆數上限驗證。
 */
function parseCommaCurrenciesParam(
  raw: string | null
): { ok: true; currencies: string[] | undefined } | { ok: false; error: string } {
  if (raw === null) return { ok: true, currencies: undefined };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, currencies: [] };

  const parts = trimmed.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  const seen = new Set<string>();
  const currencies: string[] = [];
  for (const code of parts) {
    if (!isValidCurrencyCode(code)) {
      return { ok: false, error: '包含無效的幣別代碼格式' };
    }
    if (code !== 'TWD' && !seen.has(code)) {
      seen.add(code);
      currencies.push(code);
    }
  }
  if (currencies.length > MAX_QUOTE_CURRENCIES) {
    return { ok: false, error: `單次查詢外幣數量不可超過 ${MAX_QUOTE_CURRENCIES} 種` };
  }
  return { ok: true, currencies };
}

/**
 * 處理 GET /api/market/backup：支援增量比對、指定持倉標的過濾（symbols/currencies）與 latestOnly=1 最小化同步。
 */
async function handleMarketBackup(
  request: Request,
  url: URL,
  store: ReturnType<typeof createD1MarketStore>
): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse({ error: '僅支援 GET 請求' }, 405);
  }

  const sinceTrackedRes = parseStrictSinceParam(url.searchParams.get('sinceTracked'));
  const sincePricesRes = parseStrictSinceParam(url.searchParams.get('sincePrices'));
  const sinceFxRes = parseStrictSinceParam(url.searchParams.get('sinceFx'));
  if (!sinceTrackedRes.ok || !sincePricesRes.ok || !sinceFxRes.ok) {
    return jsonResponse({ error: '無效的增量備份時間戳記參數格式' }, 400);
  }

  const symbolsParamRes = parseCommaSymbolsParam(url.searchParams.get('symbols'));
  if (!symbolsParamRes.ok) {
    return jsonResponse({ error: symbolsParamRes.error }, 400);
  }

  const currenciesParamRes = parseCommaCurrenciesParam(url.searchParams.get('currencies'));
  if (!currenciesParamRes.ok) {
    return jsonResponse({ error: currenciesParamRes.error }, 400);
  }

  const sinceTracked = sinceTrackedRes.value;
  const sincePrices = sincePricesRes.value;
  const sinceFx = sinceFxRes.value;
  const latestOnly = url.searchParams.get('latestOnly') === '1';

  const skipTracked = url.searchParams.get('skipTracked') === '1';
  const skipPrices = url.searchParams.get('skipPrices') === '1';
  const skipFx = url.searchParams.get('skipFx') === '1';

  const [trackedRows, priceRows, fxRows, trackedMeta, pricesMeta, fxMeta] = await Promise.all([
    skipTracked ? Promise.resolve([]) : store.getAllTrackedAssetsSince(sinceTracked),
    skipPrices
      ? Promise.resolve([])
      : store.getDailyPricesForBackup({
          symbols: symbolsParamRes.symbols,
          sinceUpdatedAt: sincePrices,
          latestOnly,
        }),
    skipFx
      ? Promise.resolve([])
      : store.getDailyFxForBackup({
          baseCurrencies: currenciesParamRes.currencies,
          sinceUpdatedAt: sinceFx,
        }),
    store.getTableSyncMeta('market_tracked_assets'),
    store.getTableSyncMeta('market_daily_prices'),
    store.getTableSyncMeta('market_daily_fx'),
  ]);

  return jsonResponse(
    {
      trackedAssets: trackedRows.map(toTrackedAssetDto),
      prices: priceRows.map((row) => ({
        ...toPriceDto(row),
        updatedAt: row.updated_at,
      })),
      fx: fxRows.map((row) => ({
        ...toFxDto(row),
        updatedAt: row.updated_at,
      })),
      status: {
        trackedUpdatedAt: trackedMeta.updatedAt,
        pricesUpdatedAt: pricesMeta.updatedAt,
        fxUpdatedAt: fxMeta.updatedAt,
        trackedCount: trackedMeta.count,
        pricesCount: pricesMeta.count,
        fxCount: fxMeta.count,
      },
    },
    200
  );
}

/** /api/market/splits 請求本文位元組大小上限（16 KB） */
const MAX_SPLITS_BODY_BYTES = 16 * 1024;

/** /api/market/splits 單次去重後查詢標的上限（20 檔） */
const MAX_SPLITS_SYMBOLS = 20;

/**
 * 安全取得 Cloudflare Workers `caches.default` 實例（測試環境支援 deps.edgeCache 注入）。
 */
function getEdgeCache(deps?: MarketHandlerDeps): Cache | undefined {
  if (deps?.edgeCache) return deps.edgeCache;
  if (typeof caches === 'undefined') return undefined;
  const cacheStorage = caches as unknown as { default?: Cache };
  return cacheStorage?.default;
}

/**
 * 處理 GET /api/market/symbols（使用 Cloudflare KV，免 D1）：
 * 讀取或冷啟動組建公開「代號-名稱對照表」（涵蓋台股全市場 + 常見與累積美股/基金）。
 */
async function handleMarketSymbols(
  request: Request,
  env: MarketEnv,
  deps?: MarketHandlerDeps
): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse({ error: '僅支援 GET 請求' }, 405);
  }

  const directory = await getSymbolDirectoryFromKv(env.MARKET_KV, {
    fetcher: deps?.fetcher,
  });

  if (directory.items.length === 0) {
    return jsonResponse(
      {
        error: '無法取得公開標的代號名稱對照表',
        errors: directory.errors,
      },
      502
    );
  }

  const cacheControl =
    directory.errors.length === 0 ? 'private, max-age=3600' : 'no-store';

  return jsonResponse(
    {
      items: directory.items,
      updatedAt: directory.updatedAt,
      errors: directory.errors,
    },
    200,
    cacheControl
  );
}

/**
 * 處理 GET /api/market/tw-symbols（向下相容端點，免 D1）：
 * 並行向 TWSE 與 TPEx 取得台股名稱對照表並合併去重，保留 Edge Cache 3600 秒快取契約。
 */
async function handleMarketTwSymbols(
  request: Request,
  deps?: MarketHandlerDeps
): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse({ error: '僅支援 GET 請求' }, 405);
  }

  const edgeCache = getEdgeCache(deps);
  const cacheKeyRequest = new Request(TW_SYMBOLS_CACHE_KEY, { method: 'GET' });
  if (edgeCache) {
    try {
      const cachedRes = await edgeCache.match(cacheKeyRequest);
      if (cachedRes && cachedRes.ok) {
        const cachedPayload = (await cachedRes.json()) as unknown;
        return jsonResponse(cachedPayload, 200, 'private, max-age=3600');
      }
    } catch {
      // Cache API 異常時安全略過
    }
  }

  const result = await fetchTwSymbolDirectory({ fetcher: deps?.fetcher });
  if (!result.ok || result.items.length === 0) {
    return jsonResponse(
      {
        error: '無法取得台股名稱對照表',
        errors: result.errors,
      },
      502
    );
  }

  const responsePayload = {
    items: result.items,
    errors: result.errors,
  };

  const bothMarketsSucceeded =
    result.sources.includes('TWSE') &&
    result.sources.includes('TPEx') &&
    result.errors.length === 0;
  const cacheControl = bothMarketsSucceeded ? 'private, max-age=3600' : 'no-store';

  if (bothMarketsSucceeded && edgeCache) {
    try {
      await edgeCache.put(
        cacheKeyRequest,
        jsonResponse(responsePayload, 200, 'public, max-age=3600')
      );
    } catch {
      // Cache API 寫入異常時安全略過
    }
  }

  return jsonResponse(responsePayload, 200, cacheControl);
}

/**
 * 處理 GET /api/market/intraday（免 D1、免 KV）：
 * 盤中按需查詢單一標的當日分時走勢與即時漲跌幅，並以 Edge Cache 快取 60 秒（零資料庫寫入成本）。
 */
async function handleMarketIntraday(
  request: Request,
  url: URL,
  deps?: MarketHandlerDeps
): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse({ error: '僅支援 GET 請求' }, 405);
  }

  const rawSymbol = url.searchParams.get('symbol')?.trim() ?? '';
  if (!rawSymbol || !isValidMarketSymbol(rawSymbol)) {
    return jsonResponse({ error: '請提供有效的標的代碼' }, 400);
  }

  const rawAssetType = url.searchParams.get('assetType')?.trim() ?? '';
  let assetType: MarketAssetType | undefined;
  if (rawAssetType) {
    if (!VALID_ASSET_TYPES.has(rawAssetType as MarketAssetType)) {
      return jsonResponse({ error: '不支援的資產類型' }, 400);
    }
    assetType = rawAssetType as MarketAssetType;
  }

  const rawInterval = url.searchParams.get('interval')?.trim() ?? '1m';
  if (rawInterval !== '1m' && rawInterval !== '5m') {
    return jsonResponse({ error: '分時週期僅支援 1m 或 5m' }, 400);
  }
  const interval: IntradayInterval = rawInterval;

  const inferredType =
    assetType ??
    (/^\d{4,6}[A-Z]?$/i.test(rawSymbol) ? inferTwAssetType(rawSymbol) : 'us_stock');

  const edgeCache = getEdgeCache(deps);
  const cacheKeyUrl = `https://market-cache.internal/api/market/intraday/v1?symbol=${encodeURIComponent(
    rawSymbol.toUpperCase()
  )}&assetType=${encodeURIComponent(inferredType)}&interval=${interval}`;
  const cacheKeyRequest = new Request(cacheKeyUrl, { method: 'GET' });

  if (edgeCache) {
    try {
      const cachedRes = await edgeCache.match(cacheKeyRequest);
      if (cachedRes && cachedRes.ok) {
        const cachedPayload = (await cachedRes.json()) as unknown;
        return jsonResponse(cachedPayload, 200, 'private, max-age=60');
      }
    } catch {
      // Cache API 異常時安全略過
    }
  }

  const intradayRes = await fetchIntradayPrices(
    { symbol: rawSymbol, assetType: inferredType, interval },
    { fetcher: deps?.fetcher, today: deps?.today }
  );

  if (!intradayRes.ok) {
    return jsonResponse({ error: intradayRes.error }, 502);
  }

  const responsePayload = {
    symbol: intradayRes.symbol,
    assetName: intradayRes.assetName,
    currency: intradayRes.currency,
    interval: intradayRes.interval,
    timezone: intradayRes.timezone,
    asOfDate: intradayRes.asOfDate,
    latestPrice: intradayRes.latestPrice,
    previousClose: intradayRes.previousClose,
    changeAmount: intradayRes.changeAmount,
    changePercent: intradayRes.changePercent,
    marketState: intradayRes.marketState,
    source: intradayRes.source,
    points: intradayRes.points,
    cachedAt: deps?.nowIso || new Date().toISOString(),
  };

  if (edgeCache) {
    try {
      await edgeCache.put(
        cacheKeyRequest,
        jsonResponse(responsePayload, 200, 'public, max-age=60')
      );
    } catch {
      // Cache API 寫入異常時安全略過
    }
  }

  return jsonResponse(responsePayload, 200, 'private, max-age=60');
}

/**
 * 處理 POST /api/market/splits（免 D1）：
 * 嚴格驗證位元組上限（<= 16 KB）、標的數量上限（<= 20 檔）與代碼白名單，執行去識別化歷史分割查詢。
 */
async function handleMarketSplits(
  request: Request,
  deps?: MarketHandlerDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: '僅支援 POST 請求' }, 405);
  }

  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > MAX_SPLITS_BODY_BYTES) {
      return jsonResponse({ error: '請求內容超過大小上限' }, 413);
    }
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return jsonResponse({ error: '無法讀取請求內容' }, 400);
  }

  const byteLength = new TextEncoder().encode(rawText).byteLength;
  if (byteLength > MAX_SPLITS_BODY_BYTES) {
    return jsonResponse({ error: '請求內容超過大小上限' }, 413);
  }

  if (!rawText.trim()) {
    return jsonResponse({ error: '請求格式必須為 JSON 物件' }, 400);
  }

  let parsedBody: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse({ error: '請求格式必須為 JSON 物件' }, 400);
    }
    parsedBody = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: '無效的 JSON 請求格式' }, 400);
  }

  const rawList = Array.isArray(parsedBody.assets)
    ? parsedBody.assets
    : Array.isArray(parsedBody.symbols)
      ? parsedBody.symbols
      : null;

  if (!rawList) {
    return jsonResponse({ error: '請提供有效的查詢標的陣列' }, 400);
  }

  const seen = new Set<string>();
  const assets: SplitLookupAssetInput[] = [];

  for (const entry of rawList) {
    let rawSymbol = '';
    let rawMarket: unknown;
    let rawAssetType: unknown;

    if (typeof entry === 'string') {
      rawSymbol = entry.trim();
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>;
      if (typeof obj.symbol !== 'string') {
        return jsonResponse({ error: '標的代碼格式不合法' }, 400);
      }
      rawSymbol = obj.symbol.trim();
      rawMarket = obj.market;
      rawAssetType = obj.assetType;
    } else {
      return jsonResponse({ error: '查詢標的項目格式不合法' }, 400);
    }

    if (!isValidMarketSymbol(rawSymbol)) {
      return jsonResponse({ error: '包含無效的標的代碼格式' }, 400);
    }

    let market: TwMarketExchange | undefined;
    if (typeof rawMarket === 'string') {
      const marketUpper = rawMarket.trim().toUpperCase();
      if (marketUpper === 'TWSE') {
        market = 'TWSE';
      } else if (marketUpper === 'TPEX') {
        market = 'TPEx';
      }
    }

    const assetTypeStr = typeof rawAssetType === 'string' ? rawAssetType.trim() : '';
    const assetType = VALID_ASSET_TYPES.has(assetTypeStr as MarketAssetType)
      ? (assetTypeStr as MarketAssetType)
      : undefined;

    const dedupeKey = rawSymbol.toUpperCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    assets.push({
      symbol: rawSymbol,
      ...(market ? { market } : {}),
      ...(assetType ? { assetType } : {}),
    });

    if (assets.length > MAX_SPLITS_SYMBOLS) {
      return jsonResponse({ error: '單次查詢標的數量不可超過 20 檔' }, 400);
    }
  }

  if (assets.length === 0) {
    return jsonResponse({ splits: [], errors: [] }, 200);
  }

  const edgeCache = getEdgeCache(deps);
  const normalizedCacheKey = [...assets]
    .sort((a, b) => a.symbol.localeCompare(b.symbol))
    .map((item) => `${item.symbol.toUpperCase()}:${item.market ?? ''}:${item.assetType ?? ''}`)
    .join(',');
  const cacheKeyRequest = new Request(
    `https://market-cache.internal/api/market/splits/v1?q=${encodeURIComponent(normalizedCacheKey)}`,
    { method: 'GET' }
  );

  if (edgeCache) {
    try {
      const cachedRes = await edgeCache.match(cacheKeyRequest);
      if (cachedRes) {
        const cachedPayload = (await cachedRes.json()) as unknown;
        return jsonResponse(cachedPayload, 200);
      }
    } catch {
      // Cache API 異常時安全略過
    }
  }

  const result = await fetchMarketSplits(assets, { fetcher: deps?.fetcher });
  const responsePayload = {
    splits: result.splits,
    errors: result.errors,
  };

  if (edgeCache && result.errors.length === 0) {
    try {
      await edgeCache.put(
        cacheKeyRequest,
        jsonResponse(responsePayload, 200, 'public, max-age=86400')
      );
    } catch {
      // Cache API 寫入異常時安全略過
    }
  }

  return jsonResponse(responsePayload, 200);
}

/**
 * /api/market/* 路由總進入點。
 */
export async function handleMarketRequest(
  request: Request,
  env: MarketEnv,
  url: URL,
  deps?: MarketHandlerDeps
): Promise<Response> {
  const pathname = url.pathname.replace(/\/+$/, '');

  // 免依賴 D1 之公開市場資料端點，於驗證 D1 綁定前優先處理
  if (pathname === '/api/market/symbols') {
    try {
      return await handleMarketSymbols(request, env, deps);
    } catch (err: unknown) {
      return buildSafeErrorResponse(err);
    }
  }

  if (pathname === '/api/market/tw-symbols') {
    try {
      return await handleMarketTwSymbols(request, deps);
    } catch (err: unknown) {
      return buildSafeErrorResponse(err);
    }
  }

  if (pathname === '/api/market/intraday') {
    try {
      return await handleMarketIntraday(request, url, deps);
    } catch (err: unknown) {
      return buildSafeErrorResponse(err);
    }
  }

  if (pathname === '/api/market/splits') {
    try {
      return await handleMarketSplits(request, deps);
    } catch (err: unknown) {
      return buildSafeErrorResponse(err);
    }
  }

  if (!env.MARKET_DB) {
    return jsonResponse(
      {
        error:
          '伺服器尚未綁定 Cloudflare D1 市場行情資料庫（MARKET_DB），請先於 wrangler.jsonc 完成設定。',
      },
      503
    );
  }

  const store = createD1MarketStore(env.MARKET_DB);

  try {
    if (pathname === '/api/market/quotes') {
      return await handleMarketQuotes(request, env, store, deps);
    }

    if (pathname === '/api/market/history') {
      return await handleMarketHistory(request, store, deps);
    }

    if (pathname === '/api/market/sync-status') {
      return await handleMarketSyncStatus(request, store);
    }

    if (pathname === '/api/market/backup') {
      return await handleMarketBackup(request, url, store);
    }

    if (pathname === '/api/market/tracked' || pathname.startsWith('/api/market/tracked/')) {
      return await handleMarketTracked(request, url, store);
    }

    return jsonResponse({ error: '找不到對應的市場行情 API 路徑' }, 404);
  } catch (err: unknown) {
    return buildSafeErrorResponse(err);
  }
}

/**
 * 判斷指定日期（YYYY-MM-DD）是否為星期一（用以每週嘗試刷新 0050 成分股清單）。
 */
function isMondayDate(dateStr: string): boolean {
  const parsed = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return false;
  return new Date(parsed).getUTCDay() === 1;
}

/**
 * 執行每日 FIFO 歷史價格回補排程（`0 18 * * *`，每天台北 02:00）：
 * 1. 先檢查追蹤清單出現過的外幣與 USD 是否已補齊 2020-01-01 至今歷史匯率（單次最多補 1 種外幣）。
 * 2. 依 FIFO 順序取出前 5 檔待回補標的，逐檔隔離抓取 2020-01-01 至今原始收盤價並以 `INSERT OR IGNORE` 寫入 D1。
 * 3. 單檔失敗不影響其餘標的，失敗次數加 1 並自動退排至未失敗標的之後；連續失敗 3 次則標為 `failed`。
 */
async function runDailyFifoBackfillCron(
  store: ReturnType<typeof createD1MarketStore>,
  today: string,
  nowIso: string,
  fetcher?: typeof fetch
): Promise<void> {
  // 1. 外幣歷史匯率補齊（確保 USD 及活躍持倉外幣具備 2020 年起歷史匯率）
  const allTracked = await store.getTrackedAssets({ isActive: true });
  const foreignCurrencies = Array.from(
    new Set([
      'USD',
      ...allTracked
        .map((r) => r.currency.trim().toUpperCase())
        .filter((c) => Boolean(c) && c !== 'TWD' && isValidCurrencyCode(c)),
    ])
  );

  for (const baseCurrency of foreignCurrencies) {
    const earliestFx = await store.getEarliestFxDate(baseCurrency, 'TWD');
    if (!earliestFx || earliestFx > '2020-01-15') {
      const fxHistoryRes = await fetchHistoricalDailyFx(
        {
          baseCurrency,
          quoteCurrency: 'TWD',
          startDate: BACKFILL_START_DATE,
          endDate: today,
        },
        { fetcher, today }
      );
      if (fxHistoryRes.ok && fxHistoryRes.points.length > 0) {
        await store.upsertDailyFx(
          fxHistoryRes.points.map((pt) => ({
            base_currency: baseCurrency,
            quote_currency: 'TWD',
            rate_date: pt.date,
            rate: pt.rate,
            source: fxHistoryRes.source,
            updated_at: nowIso,
          })),
          'insert_ignore'
        );
      }
      // 每次 Cron 最多補齊 1 種外幣，避免耗盡子請求與 D1 每日寫入額度
      break;
    }
  }

  // 2. FIFO 取前 5 檔標的進行 2020-01-01 至今原始收盤價回補
  const batch = await store.getNextBackfillBatch(MAX_CRON_BACKFILL_BATCH);
  for (const asset of batch) {
    if (!VALID_ASSET_TYPES.has(asset.asset_type as MarketAssetType)) {
      await store.markBackfillFailure(
        asset.symbol,
        `不支援的資產類型：${asset.asset_type}`,
        nowIso,
        DEFAULT_BACKFILL_MAX_ATTEMPTS
      );
      continue;
    }

    try {
      const histRes = await fetchHistoricalDailyPrices(
        {
          symbol: asset.symbol,
          assetType: asset.asset_type as MarketAssetType,
          startDate: BACKFILL_START_DATE,
          endDate: today,
          currency: asset.currency,
        },
        { fetcher, today }
      );

      if (histRes.ok && histRes.points.length > 0) {
        await store.upsertDailyPrices(
          histRes.points.map((pt) => ({
            symbol: asset.symbol,
            price_date: pt.date,
            close_price: pt.price,
            currency: histRes.currency,
            source: histRes.source,
            updated_at: nowIso,
          })),
          'insert_ignore'
        );
        await store.markBackfillSuccess(asset.symbol, BACKFILL_START_DATE, nowIso);
      } else {
        const errMsg = histRes.ok ? '查無歷史收盤價資料' : histRes.error;
        await store.markBackfillFailure(
          asset.symbol,
          errMsg,
          nowIso,
          DEFAULT_BACKFILL_MAX_ATTEMPTS
        );
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err || '歷史回補發生異常');
      await store.markBackfillFailure(asset.symbol, msg, nowIso, DEFAULT_BACKFILL_MAX_ATTEMPTS);
    }
  }
}

/**
 * 執行 Cloudflare Worker Cron 每日行情排程同步：
 * - `0 7 * * 1-5`（台北 15:00）：抓取台股全市場批次收盤價、刷新 KV 台股對照表、同步外幣匯率、每週一嘗試同步 0050 成分股
 * - `30 22 * * 1-5`（台北 06:30）：抓取美股／美股 ETF／台灣基金淨值（單次最多 35 檔保護子請求上限）
 * - `0 18 * * *`（台北 02:00）：每日 FIFO 取前 5 檔補齊 2020-01-01 至今歷史收盤價與匯率
 */
export async function runMarketCronSync(
  cron: string,
  env: MarketEnv,
  deps?: MarketHandlerDeps
): Promise<void> {
  if (!env.MARKET_DB) {
    console.warn('[market-cron] 略過排程同步：尚未綁定 MARKET_DB');
    return;
  }

  const store = createD1MarketStore(env.MARKET_DB);
  const today = deps?.today || getTaipeiToday();
  const nowIso = deps?.nowIso || new Date().toISOString();
  const fetcher = deps?.fetcher;

  try {
    // 排程 3：每日 FIFO 前 5 檔 2020 歷史價格回補
    if (cron === '0 18 * * *') {
      await runDailyFifoBackfillCron(store, today, nowIso, fetcher);
      return;
    }

    const isTwCron = cron === '0 7 * * 1-5';
    const isUsFundCron = cron === '30 22 * * 1-5';

    // 排程 1 週一順帶嘗試從公開來源同步最新 0050 成分股清單（失敗安全略過不覆寫）
    if (isTwCron && (deps?.forceSync0050 || isMondayDate(today))) {
      const c0050 = await fetch0050ConstituentsFromPublicSource({ fetcher });
      if (c0050.ok) {
        await store.syncPinned0050Constituents(c0050.items, nowIso, DEFAULT_LRU_MAX_ACTIVE);
      } else {
        console.warn('[market-cron] 0050 成分股清單同步未更新:', c0050.error);
      }
    }

    const allTracked = await store.getTrackedAssets();
    const activeAutoAssets = allTracked.filter(
      (row) => row.is_active && row.provider_hint !== 'manual_only'
    );

    let targetAssets = activeAutoAssets.filter((row) => {
      if (isTwCron) {
        return row.asset_type === 'tw_stock' || row.asset_type === 'tw_etf';
      }
      if (isUsFundCron) {
        return (
          row.asset_type === 'us_stock' ||
          row.asset_type === 'us_etf' ||
          row.asset_type === 'fund'
        );
      }
      return true;
    });

    // 美股／基金場無批次 API，依 last_fetched_date 最舊優先排序並截斷為 35 檔以保護 Worker 50 子請求上限
    if (isUsFundCron) {
      targetAssets = [...targetAssets]
        .sort((a, b) => {
          const da = a.last_fetched_date ?? '';
          const db = b.last_fetched_date ?? '';
          if (da !== db) return da.localeCompare(db);
          return a.symbol.localeCompare(b.symbol);
        })
        .slice(0, MAX_CRON_US_FUND_QUOTES);
    }

    const pricesToUpsert: Array<Omit<MarketDailyPriceRow, 'updated_at'> & { updated_at?: string }> = [];
    const statusUpdates: Array<{
      symbol: string;
      lastSource?: string;
      lastFetchedDate?: string | null;
      lastError?: string | null;
      assetName?: string;
      updatedAt?: string;
    }> = [];
    const discoveredForKv: Array<{
      symbol: string;
      name: string;
      assetType: MarketAssetType;
    }> = [];

    // 若目標包含可使用批次清單之台股／台股 ETF，迴圈前僅以 2 次請求抓一次 TWSE + TPEx 全市場清單
    const hasBatchEligibleTwAssets = targetAssets.some(
      (row) =>
        (row.asset_type === 'tw_stock' || row.asset_type === 'tw_etf') &&
        (row.provider_hint === 'auto' ||
          row.provider_hint === 'twse' ||
          row.provider_hint === 'tpex')
    );
    const twBatch: TwMarketBatchQuotesResult | null = hasBatchEligibleTwAssets
      ? await fetchTwMarketBatchQuotes({ fetcher, today })
      : null;

    // 台股場若雙市場皆成功取得目錄，順便刷新 Cloudflare KV 中的台股對照表
    if (
      isTwCron &&
      twBatch &&
      env.MARKET_KV &&
      twBatch.directorySources.includes('TWSE') &&
      twBatch.directorySources.includes('TPEx') &&
      twBatch.directoryErrors.length === 0 &&
      twBatch.directoryItems.length > 0
    ) {
      await refreshTwSymbolsInKv(env.MARKET_KV, twBatch.directoryItems, nowIso);
    }

    let fallbackCount = 0;

    for (const asset of targetAssets) {
      if (!VALID_ASSET_TYPES.has(asset.asset_type as MarketAssetType)) continue;

      const providerHint = asset.provider_hint as ProviderHint;
      let quoteRes: MarketQuoteResult | undefined;

      if (
        twBatch &&
        (asset.asset_type === 'tw_stock' || asset.asset_type === 'tw_etf') &&
        (providerHint === 'auto' || providerHint === 'twse' || providerHint === 'tpex')
      ) {
        const symbolKey = asset.symbol.trim().toUpperCase();
        if (providerHint === 'twse') {
          quoteRes = twBatch.twseMap.get(symbolKey);
        } else if (providerHint === 'tpex') {
          quoteRes = twBatch.tpexMap.get(symbolKey);
        } else {
          quoteRes = twBatch.twseMap.get(symbolKey) ?? twBatch.tpexMap.get(symbolKey);
        }
      }

      if (!quoteRes) {
        if (fallbackCount >= MAX_CRON_SINGLE_FALLBACKS && !isUsFundCron) {
          continue;
        }
        fallbackCount += 1;
        quoteRes = await fetchMarketQuote(
          {
            symbol: asset.symbol,
            assetType: asset.asset_type as MarketAssetType,
            currency: asset.currency,
            providerHint,
          },
          { fetcher, today }
        );
      }

      if (quoteRes.ok) {
        const priceDate = quoteRes.date || today;
        pricesToUpsert.push({
          symbol: asset.symbol,
          price_date: priceDate,
          close_price: quoteRes.price,
          currency: quoteRes.currency,
          source: quoteRes.source,
          updated_at: nowIso,
        });

        const publicName = quoteRes.assetName?.trim().slice(0, MAX_ASSET_NAME_LENGTH) || '';
        const isStatusUnchanged =
          asset.last_source === quoteRes.source &&
          asset.last_fetched_date === priceDate &&
          asset.last_error === null &&
          Boolean(asset.asset_name);

        if (!isStatusUnchanged) {
          statusUpdates.push({
            symbol: asset.symbol,
            lastSource: quoteRes.source,
            lastFetchedDate: priceDate,
            lastError: null,
            ...(!asset.asset_name && publicName ? { assetName: publicName } : {}),
            updatedAt: nowIso,
          });
        }

        if (publicName && !asset.asset_name) {
          discoveredForKv.push({
            symbol: asset.symbol,
            name: publicName,
            assetType: asset.asset_type as MarketAssetType,
          });
        }
      } else if (asset.last_error !== quoteRes.error) {
        statusUpdates.push({
          symbol: asset.symbol,
          lastError: quoteRes.error,
          updatedAt: nowIso,
        });
      }
    }

    if (pricesToUpsert.length > 0) {
      await store.upsertDailyPrices(pricesToUpsert, 'upsert');
    }
    if (statusUpdates.length > 0) {
      await store.batchUpdateTrackedStatuses(statusUpdates);
    }
    if (discoveredForKv.length > 0 && env.MARKET_KV) {
      await mergeDiscoveredSymbolsIntoKv(env.MARKET_KV, discoveredForKv, nowIso);
    }

    // 僅台灣下午場（0 7 * * 1-5）或通用排程同步啟用外幣匯率（至少保底包含 USD）
    if (isTwCron || !isUsFundCron) {
      const activeForeignCurrencies = Array.from(
        new Set([
          'USD',
          ...allTracked
            .filter((row) => row.is_active)
            .map((row) => row.currency.trim().toUpperCase())
            .filter((c) => Boolean(c) && c !== 'TWD' && isValidCurrencyCode(c)),
        ])
      );

      const fxToUpsert: Array<Omit<MarketDailyFxRow, 'updated_at'> & { updated_at?: string }> = [];
      for (const baseCurrency of activeForeignCurrencies) {
        const fxRes = await fetchFxRate(baseCurrency, 'TWD', { fetcher, today });
        if (fxRes.ok) {
          fxToUpsert.push({
            base_currency: baseCurrency,
            quote_currency: 'TWD',
            rate_date: fxRes.date || today,
            rate: fxRes.rate,
            source: fxRes.source,
            updated_at: nowIso,
          });
        }
      }

      if (fxToUpsert.length > 0) {
        await store.upsertDailyFx(fxToUpsert, 'upsert');
      }
    }
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err || '未知錯誤');
    console.error('[market-cron] 排程執行異常:', rawMsg.slice(0, 240));
  }
}
