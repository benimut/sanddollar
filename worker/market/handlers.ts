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
  getTaipeiToday,
  type MarketAssetType,
  type ProviderHint,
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

/**
 * 建構標準 JSON 回應並附上基礎安全與禁快取標頭。
 */
function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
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
 * 將例外物件安全轉換為 HTTP 錯誤回應（全面遮罩任何 Supabase Secret / JWT）。
 */
function buildSafeErrorResponse(err: unknown, rawSecret: string): Response {
  const rawMessage = err instanceof Error ? err.message : String(err || '市場行情服務異常');
  const safeMessage = maskSensitiveKey(rawMessage, rawSecret).slice(0, 240) || '市場行情服務異常';
  const status =
    err instanceof SupabaseClientError && err.status && err.status >= 400 ? err.status : 502;
  return jsonResponse({ error: safeMessage }, status);
}

/**
 * 安全解析 JSON 請求本文；無效時回傳 400 Response。
 */
async function parseJsonObjectBody(
  request: Request
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return { ok: false, response: jsonResponse({ error: '無法讀取請求內容' }, 400) };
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
 * 清洗 /api/market/quotes 傳入的持倉標的清單，依 symbol 去重。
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
    if (!symbol || !VALID_ASSET_TYPES.has(assetTypeRaw as MarketAssetType)) continue;
    if (seen.has(symbol)) continue;
    seen.add(symbol);

    const assetType = assetTypeRaw as MarketAssetType;
    const assetName = typeof obj.assetName === 'string' ? obj.assetName.trim() : '';
    const defaultCurrency = assetType.startsWith('us_') ? 'USD' : 'TWD';
    const currency =
      typeof obj.currency === 'string' && obj.currency.trim()
        ? obj.currency.trim().toUpperCase()
        : defaultCurrency;

    result.push({ symbol, assetName, assetType, currency });
  }

  return result;
}

/**
 * 清洗並去重外幣幣別代碼清單（自動排除 TWD）。
 */
function sanitizeCurrencyList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const code = entry.trim().toUpperCase();
    if (!code || code === 'TWD' || seen.has(code)) continue;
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

    // 僅新增尚未存在於 market_tracked_assets 的標的，保留既有 is_active 與 provider_hint
    const newTrackedPayloads = assets
      .filter((a) => !trackedMap.has(a.symbol))
      .map((a) => ({
        symbol: a.symbol,
        asset_name: a.assetName,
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

      // 情況 C：快取未命中且允許自動抓取 → 呼叫外部公開來源並寫回快取與追蹤狀態
      const quoteRes = await fetchMarketQuote(
        {
          symbol: asset.symbol,
          assetType: asset.assetType,
          currency: asset.currency,
          providerHint,
          assetName: asset.assetName,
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
          ...(tracked && !tracked.asset_name && quoteRes.assetName
            ? { asset_name: quoteRes.assetName }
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

  const symbols = Array.isArray(parsed.body.symbols)
    ? Array.from(
        new Set(
          parsed.body.symbols
            .filter((s): s is string => typeof s === 'string')
            .map((s) => s.trim())
            .filter(Boolean)
        )
      )
    : [];
  const currencies = sanitizeCurrencyList(parsed.body.currencies);
  const startDate =
    typeof parsed.body.startDate === 'string' ? parsed.body.startDate.trim() : undefined;
  const endDate = typeof parsed.body.endDate === 'string' ? parsed.body.endDate.trim() : undefined;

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
    if (!symbol || symbol.includes('/')) {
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
 * 驗證並正規化選填的 ISO 8601 時間戳記查詢參數
 */
function sanitizeSinceParam(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return trimmed;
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

  const sinceTracked = sanitizeSinceParam(url.searchParams.get('sinceTracked'));
  const sincePrices = sanitizeSinceParam(url.searchParams.get('sincePrices'));
  const sinceFx = sanitizeSinceParam(url.searchParams.get('sinceFx'));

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

/**
 * /api/market/* 路由總進入點。
 */
export async function handleMarketRequest(
  request: Request,
  env: MarketEnv,
  url: URL,
  deps?: MarketHandlerDeps
): Promise<Response> {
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

  const pathname = url.pathname.replace(/\/+$/, '');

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
    return buildSafeErrorResponse(err, config.serviceRoleKey);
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

    for (const asset of targetAssets) {
      if (!VALID_ASSET_TYPES.has(asset.asset_type as MarketAssetType)) continue;

      const quoteRes = await fetchMarketQuote(
        {
          symbol: asset.symbol,
          assetType: asset.asset_type as MarketAssetType,
          currency: asset.currency,
          providerHint: asset.provider_hint as ProviderHint,
          assetName: asset.asset_name,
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
        });
        await client.patchTrackedAsset(asset.symbol, {
          last_source: quoteRes.source,
          last_fetched_date: priceDate,
          last_error: null,
        });
      } else {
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
    const safeMsg = maskSensitiveKey(rawMsg, config.serviceRoleKey).slice(0, 240);
    console.error('[market-cron] 排程執行異常:', safeMsg);
  }
}
