/**
 * @file worker/market/handlers.ts
 * @description Cloudflare Worker 投資市場行情 API 路由處理與 Cron 排程同步模組。
 *
 * 提供端點：
 * - POST /api/market/quotes：自動登記持倉至追蹤清單並以 Cache-Aside 模式回傳最新行情與匯率
 * - POST /api/market/history：查詢指定標的與幣別區間之每日歷史行情與匯率
 * - GET /api/market/tracked：查詢已自動登記之公開行情追蹤清單（camelCase）
 * - PATCH /api/market/tracked/:symbol：僅允許切換 isActive 與 providerHint ('auto' | 'manual_only')
 * - POST /api/market/tracked：固定回傳 405（嚴禁手動新增非持倉代碼）
 * - GET /api/market/tw-symbols：免 Supabase 查詢 TWSE / TPEx 台股名稱對照表
 * - POST /api/market/splits：免 Supabase 之去識別化歷史股票分割查詢
 */

import {
  createSupabaseClient,
  maskSensitiveKey,
  SupabaseClientError,
  type MarketDailyFxRow,
  type MarketDailyPriceRow,
  type MarketTrackedAssetRow,
} from './supabaseClient';
import {
  fetchFxRate,
  fetchMarketQuote,
  fetchMarketSplits,
  fetchTwMarketBatchQuotes,
  fetchTwSymbolDirectory,
  getTaipeiToday,
  isValidMarketSymbol,
  type MarketAssetType,
  type MarketQuoteResult,
  type ProviderHint,
  type SplitLookupAssetInput,
  type TwMarketBatchQuotesResult,
  type TwMarketExchange,
} from './providers';

/** Market API 與 Cron 所需的 Worker 環境變數介面 */
export interface MarketEnv {
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
}

/** 供單元測試注入 Mock fetch 與固定日期的依賴選項 */
export interface MarketHandlerDeps {
  fetcher?: typeof fetch;
  today?: string;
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
  isActive: boolean;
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

/** Cron 排程單次最多執行追蹤狀態 PATCH 更新筆數上限（保護 Worker 子請求預算） */
const MAX_CRON_PATCH_UPDATES = 25;

/** 台股名稱對照表 Edge Cache 固定去識別化鍵值 */
const TW_SYMBOLS_CACHE_KEY = 'https://market-cache.internal/api/market/tw-symbols/v1';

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
 * 驗證並取得 Supabase 連線設定，若任一 Secret 缺漏則回傳 null。
 */
function resolveSupabaseConfig(env: MarketEnv): { url: string; serviceRoleKey: string } | null {
  const url = typeof env.SUPABASE_URL === 'string' ? env.SUPABASE_URL.trim() : '';
  const serviceRoleKey =
    typeof env.SUPABASE_SERVICE_ROLE_KEY === 'string'
      ? env.SUPABASE_SERVICE_ROLE_KEY.trim()
      : '';
  if (!url || !serviceRoleKey) {
    return null;
  }
  return { url, serviceRoleKey };
}

/**
 * 將資料庫 snake_case 追蹤列轉換為前端所需的 camelCase DTO。
 */
function toTrackedAssetDto(row: MarketTrackedAssetRow): TrackedAssetDto {
  return {
    symbol: row.symbol,
    assetName: row.asset_name,
    assetType: row.asset_type,
    currency: row.currency,
    providerHint: row.provider_hint,
    lastSource: row.last_source,
    isActive: row.is_active,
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
 * 將例外物件安全轉換為 HTTP 錯誤回應（全面遮罩任何 Supabase Secret / JWT / 專案網址；5xx 對外收斂為通用安全訊息）。
 */
function buildSafeErrorResponse(err: unknown, rawSecret: string, rawUrl?: string): Response {
  const rawMessage = err instanceof Error ? err.message : String(err || '市場行情服務異常');
  const safeMessage =
    maskSensitiveKey(rawMessage, rawSecret, rawUrl).slice(0, 240) || '市場行情服務異常';
  const status =
    err instanceof SupabaseClientError && err.status && err.status >= 400 ? err.status : 502;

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
 * 1. 自動補登未追蹤標的（保留既有 is_active 與 provider_hint 不被覆寫）
 * 2. Cache-Aside 查詢今日快取，命中直接回傳
 * 3. 未命中且允許自動更新時抓取外部公開報價／匯率並寫回 Supabase
 * 4. manual_only 或 is_active=false 時絕不呼叫外部 API，僅回傳現有最新快取
 */
async function handleMarketQuotes(
  request: Request,
  client: ReturnType<typeof createSupabaseClient>,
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
  const fetcher = deps?.fetcher;

  const pricesOut: Array<ReturnType<typeof toPriceDto>> = [];
  const fxOut: Array<ReturnType<typeof toFxDto>> = [];
  const errorsOut: Array<{ symbol?: string; baseCurrency?: string; error: string }> = [];

  // 1. 處理資產報價
  if (assets.length > 0) {
    const symbols = assets.map((a) => a.symbol);
    const existingTracked = await client.getTrackedAssets({ symbols });
    const trackedMap = new Map<string, MarketTrackedAssetRow>(
      existingTracked.map((row) => [row.symbol, row])
    );

    // 僅新增尚未存在於 market_tracked_assets 的標的，保留既有 is_active 與 provider_hint；絕不將使用者自訂名稱寫入共享資料庫
    const newTrackedPayloads = assets
      .filter((a) => !trackedMap.has(a.symbol))
      .map((a) => ({
        symbol: a.symbol,
        asset_name: '',
        asset_type: a.assetType,
        currency: a.currency,
        provider_hint: 'auto',
        last_source: '',
        is_active: true,
        last_fetched_date: null,
        last_error: null,
      }));

    if (newTrackedPayloads.length > 0) {
      const inserted = await client.insertTrackedAssetsIgnoreDuplicates(newTrackedPayloads);
      for (const row of inserted) {
        trackedMap.set(row.symbol, row);
      }
    }

    // 一次查詢所有請求標的之歷史快取（依日期降冪），在記憶體內拆出今日快取與最新保底快取
    const cachedPriceRows = await client.getDailyPrices({
      symbols,
      order: 'price_date.desc',
    });

    const todayPriceMap = new Map<string, MarketDailyPriceRow>();
    const latestPriceMap = new Map<string, MarketDailyPriceRow>();
    for (const row of cachedPriceRows) {
      if (!latestPriceMap.has(row.symbol)) {
        latestPriceMap.set(row.symbol, row);
      }
      if (row.price_date === today && !todayPriceMap.has(row.symbol)) {
        todayPriceMap.set(row.symbol, row);
      }
    }

    const pricesToUpsert: Array<Omit<MarketDailyPriceRow, 'updated_at'>> = [];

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

      // 情況 C：快取未命中且允許自動抓取 → 呼叫外部公開來源並寫回快取與追蹤狀態（不帶入自訂名稱）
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
        const priceRow: Omit<MarketDailyPriceRow, 'updated_at'> = {
          symbol: asset.symbol,
          price_date: priceDate,
          close_price: quoteRes.price,
          currency: quoteRes.currency,
          source: quoteRes.source,
        };
        pricesToUpsert.push(priceRow);
        pricesOut.push({
          symbol: asset.symbol,
          date: priceDate,
          price: quoteRes.price,
          currency: quoteRes.currency,
          source: quoteRes.source,
        });

        await client.patchTrackedAsset(asset.symbol, {
          last_source: quoteRes.source,
          last_fetched_date: priceDate,
          last_error: null,
          ...((!tracked || !tracked.asset_name) && quoteRes.assetName
            ? { asset_name: quoteRes.assetName.slice(0, MAX_ASSET_NAME_LENGTH) }
            : {}),
        });
      } else {
        await client.patchTrackedAsset(asset.symbol, {
          last_error: quoteRes.error,
        });
        errorsOut.push({ symbol: asset.symbol, error: quoteRes.error });

        const latestCached = latestPriceMap.get(asset.symbol);
        if (latestCached) {
          pricesOut.push(toPriceDto(latestCached));
        }
      }
    }

    if (pricesToUpsert.length > 0) {
      await client.upsertDailyPrices(pricesToUpsert);
    }
  }

  // 2. 處理外幣匯率（對 TWD）
  if (currencies.length > 0) {
    const cachedFxRows = await client.getDailyFx({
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

    const fxToUpsert: Array<Omit<MarketDailyFxRow, 'updated_at'>> = [];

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
      await client.upsertDailyFx(fxToUpsert);
    }
  }

  return jsonResponse({ prices: pricesOut, fx: fxOut, errors: errorsOut }, 200);
}

/** 嚴格的三碼大寫 ISO 幣別代碼正規表示式 */
const STRICT_CURRENCY_CODE_REGEX = /^[A-Z]{3}$/;

/** 嚴格的增量備份 ISO 8601 日期／時間戳記正規表示式 */
const STRICT_SINCE_ISO_REGEX =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2}))?$/;

/**
 * 驗證是否為嚴格的 YYYY-MM-DD 真實曆法日期（排除如 2026-02-30 或夾帶 PostgREST 運算子之字串）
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
 * 處理 POST /api/market/history：查詢指定代碼、幣別與起訖日期之每日歷史行情與匯率。
 */
async function handleMarketHistory(
  request: Request,
  client: ReturnType<typeof createSupabaseClient>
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

  const priceRows =
    symbols.length > 0
      ? await client.getDailyPrices({
          symbols,
          startDate,
          endDate,
          order: 'price_date.asc',
        })
      : [];

  const fxRows =
    currencies.length > 0
      ? await client.getDailyFx({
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
  client: ReturnType<typeof createSupabaseClient>
): Promise<Response> {
  const pathname = url.pathname.replace(/\/+$/, '');

  // 路徑 1：/api/market/tracked（僅支援 GET，嚴禁 POST 手動新增觀察代碼）
  if (pathname === '/api/market/tracked') {
    if (request.method === 'GET') {
      const rows = await client.getTrackedAssets();
      return jsonResponse({ items: rows.map(toTrackedAssetDto) }, 200);
    }
    return jsonResponse(
      { error: '不允許手動新增追蹤標的，追蹤清單由持倉自動登記。' },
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

    const patchPayload: Partial<Omit<MarketTrackedAssetRow, 'symbol'>> = {};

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

    const updated = await client.patchTrackedAsset(symbol, patchPayload);
    if (!updated) {
      return jsonResponse({ error: `找不到追蹤標的：${symbol}` }, 404);
    }

    return jsonResponse({ item: toTrackedAssetDto(updated) }, 200);
  }

  return jsonResponse({ error: '找不到對應的追蹤清單 API 路徑' }, 404);
}

/**
 * 處理 GET /api/market/sync-status：最小化查詢三張表之全域最新 updated_at 與總筆數，
 * 供前端開 App 時比對是否需要增量／全量同步，同時維持 Supabase 免費版 7 天活躍條件。
 */
async function handleMarketSyncStatus(
  request: Request,
  client: ReturnType<typeof createSupabaseClient>
): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse({ error: '僅支援 GET 請求' }, 405);
  }

  const [trackedMeta, pricesMeta, fxMeta] = await Promise.all([
    client.getTableSyncMeta('market_tracked_assets'),
    client.getTableSyncMeta('market_daily_prices'),
    client.getTableSyncMeta('market_daily_fx'),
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
 * 嚴格驗證並正規化選填的 ISO 8601 時間戳記查詢參數；格式或曆法日期不合法時回傳失敗結果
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
 * 處理 GET /api/market/backup：支援全量備份與依 sinceTracked / sincePrices / sinceFx 增量拉取。
 */
async function handleMarketBackup(
  request: Request,
  url: URL,
  client: ReturnType<typeof createSupabaseClient>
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

  const sinceTracked = sinceTrackedRes.value;
  const sincePrices = sincePricesRes.value;
  const sinceFx = sinceFxRes.value;

  // 若帶入 skipTracked=1 / skipPrices=1 / skipFx=1（表無變動），可完全跳過該表查詢
  const skipTracked = url.searchParams.get('skipTracked') === '1';
  const skipPrices = url.searchParams.get('skipPrices') === '1';
  const skipFx = url.searchParams.get('skipFx') === '1';

  const [trackedRows, priceRows, fxRows, trackedMeta, pricesMeta, fxMeta] = await Promise.all([
    skipTracked ? Promise.resolve([]) : client.getAllTrackedAssetsSince(sinceTracked),
    skipPrices ? Promise.resolve([]) : client.getAllDailyPricesPaged(sincePrices),
    skipFx ? Promise.resolve([]) : client.getAllDailyFxPaged(sinceFx),
    client.getTableSyncMeta('market_tracked_assets'),
    client.getTableSyncMeta('market_daily_prices'),
    client.getTableSyncMeta('market_daily_fx'),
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
 * 安全取得 Cloudflare Workers `caches.default` 實例（測試或非 Workers 環境安全回傳 undefined）。
 */
function getCloudflareDefaultCache(): Cache | undefined {
  if (typeof caches === 'undefined') return undefined;
  const cacheStorage = caches as unknown as { default?: Cache };
  return cacheStorage?.default;
}

/**
 * 處理 GET /api/market/tw-symbols（免 Supabase）：
 * 並行向 TWSE 與 TPEx 取得台股名稱對照表並合併去重；僅於雙市場皆成功且無誤時寫入去識別化 Edge Cache，
 * 並以 `Cache-Control: private, max-age=3600` 回應客戶端。
 */
async function handleMarketTwSymbols(
  request: Request,
  deps?: MarketHandlerDeps
): Promise<Response> {
  if (request.method !== 'GET') {
    return jsonResponse({ error: '僅支援 GET 請求' }, 405);
  }

  const edgeCache = getCloudflareDefaultCache();
  const cacheKeyRequest = new Request(TW_SYMBOLS_CACHE_KEY, { method: 'GET' });
  if (edgeCache) {
    try {
      const cachedRes = await edgeCache.match(cacheKeyRequest);
      if (cachedRes && cachedRes.ok) {
        const cachedPayload = (await cachedRes.json()) as unknown;
        return jsonResponse(cachedPayload, 200, 'private, max-age=3600');
      }
    } catch {
      // Cache API 異常時安全略過，直接降級查詢上游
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

  // 僅當 TWSE 與 TPEx 雙市場皆成功且無任何錯誤時，寫入邊緣快取並回傳 private 快取 3600 秒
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
 * 處理 POST /api/market/splits（免 Supabase）：
 * 嚴格驗證位元組上限（≤ 16 KB）、標的數量上限（≤ 20 檔）與代碼白名單，執行去識別化歷史分割查詢。
 * 嚴禁於任何 console 或錯誤回應中洩漏請求標的清單或請求本文。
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

  // 構造完全去識別化的 Cloudflare Cache Key（僅含排序後的標的與市場提示，不含任何個人欄位）
  const edgeCache = getCloudflareDefaultCache();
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
      // Cache API 異常時安全略過，直接降級查詢上游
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

  // 免依賴 Supabase Secrets 之公開市場資料端點，於驗證 Supabase 設定前優先攔截處理
  if (pathname === '/api/market/tw-symbols') {
    try {
      return await handleMarketTwSymbols(request, deps);
    } catch (err: unknown) {
      return buildSafeErrorResponse(err, '');
    }
  }

  if (pathname === '/api/market/splits') {
    try {
      return await handleMarketSplits(request, deps);
    } catch (err: unknown) {
      return buildSafeErrorResponse(err, '');
    }
  }

  const config = resolveSupabaseConfig(env);
  if (!config) {
    return jsonResponse(
      {
        error:
          '伺服器尚未設定 Supabase 行情快取連線資訊（SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY），請先於 Cloudflare Worker Secrets 完成設定。',
      },
      503
    );
  }

  const client = createSupabaseClient({
    url: config.url,
    serviceRoleKey: config.serviceRoleKey,
    fetcher: deps?.fetcher,
  });

  try {
    if (pathname === '/api/market/quotes') {
      return await handleMarketQuotes(request, client, deps);
    }

    if (pathname === '/api/market/history') {
      return await handleMarketHistory(request, client);
    }

    if (pathname === '/api/market/sync-status') {
      return await handleMarketSyncStatus(request, client);
    }

    if (pathname === '/api/market/backup') {
      return await handleMarketBackup(request, url, client);
    }

    if (pathname === '/api/market/tracked' || pathname.startsWith('/api/market/tracked/')) {
      return await handleMarketTracked(request, url, client);
    }

    return jsonResponse({ error: '找不到對應的市場行情 API 路徑' }, 404);
  } catch (err: unknown) {
    return buildSafeErrorResponse(err, config.serviceRoleKey, config.url);
  }
}

/**
 * 執行 Cloudflare Worker Cron 每日行情排程同步：
 * - `0 7 * * 1-5`（台灣 15:00）：抓取啟用自動更新之台股／台股 ETF 與啟用之外幣匯率
 * - `30 22 * * 1-5`（台灣 06:30）：抓取啟用自動更新之美股／美股 ETF 與台灣基金淨值
 */
export async function runMarketCronSync(
  cron: string,
  env: MarketEnv,
  deps?: MarketHandlerDeps
): Promise<void> {
  const config = resolveSupabaseConfig(env);
  if (!config) {
    console.warn('[market-cron] 略過排程同步：尚未設定 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY');
    return;
  }

  const client = createSupabaseClient({
    url: config.url,
    serviceRoleKey: config.serviceRoleKey,
    fetcher: deps?.fetcher,
  });

  const today = deps?.today || getTaipeiToday();
  const fetcher = deps?.fetcher;

  try {
    const allTracked = await client.getTrackedAssets();
    const activeAutoAssets = allTracked.filter(
      (row) => row.is_active && row.provider_hint !== 'manual_only'
    );

    const isTwCron = cron === '0 7 * * 1-5';
    const isUsFundCron = cron === '30 22 * * 1-5';

    const targetAssets = activeAutoAssets.filter((row) => {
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

    const pricesToUpsert: Array<Omit<MarketDailyPriceRow, 'updated_at'>> = [];

    // 若目標包含可使用批次清單之台股／台股 ETF，迴圈前先抓一次 TWSE + TPEx 全市場收盤清單降載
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

    let fallbackCount = 0;
    let patchCount = 0;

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
        if (fallbackCount >= MAX_CRON_SINGLE_FALLBACKS) {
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
        });

        const isStatusUnchanged =
          asset.last_source === quoteRes.source &&
          asset.last_fetched_date === priceDate &&
          asset.last_error === null &&
          Boolean(asset.asset_name);

        if (!isStatusUnchanged && patchCount < MAX_CRON_PATCH_UPDATES) {
          patchCount += 1;
          await client.patchTrackedAsset(asset.symbol, {
            last_source: quoteRes.source,
            last_fetched_date: priceDate,
            last_error: null,
            ...(!asset.asset_name && quoteRes.assetName
              ? { asset_name: quoteRes.assetName.slice(0, MAX_ASSET_NAME_LENGTH) }
              : {}),
          });
        }
      } else if (asset.last_error !== quoteRes.error && patchCount < MAX_CRON_PATCH_UPDATES) {
        patchCount += 1;
        await client.patchTrackedAsset(asset.symbol, {
          last_error: quoteRes.error,
        });
      }
    }

    if (pricesToUpsert.length > 0) {
      await client.upsertDailyPrices(pricesToUpsert);
    }

    // 僅台灣下午場（0 7 * * 1-5）或通用排程同步啟用外幣匯率
    if (isTwCron || !isUsFundCron) {
      const activeForeignCurrencies = Array.from(
        new Set(
          allTracked
            .filter((row) => row.is_active)
            .map((row) => row.currency.trim().toUpperCase())
            .filter((c) => Boolean(c) && c !== 'TWD')
        )
      );

      const fxToUpsert: Array<Omit<MarketDailyFxRow, 'updated_at'>> = [];
      for (const baseCurrency of activeForeignCurrencies) {
        const fxRes = await fetchFxRate(baseCurrency, 'TWD', { fetcher, today });
        if (fxRes.ok) {
          fxToUpsert.push({
            base_currency: baseCurrency,
            quote_currency: 'TWD',
            rate_date: fxRes.date || today,
            rate: fxRes.rate,
            source: fxRes.source,
          });
        }
      }

      if (fxToUpsert.length > 0) {
        await client.upsertDailyFx(fxToUpsert);
      }
    }
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err || '未知錯誤');
    const safeMsg = maskSensitiveKey(rawMsg, config.serviceRoleKey, config.url).slice(0, 240);
    console.error('[market-cron] 排程執行異常:', safeMsg);
  }
}
