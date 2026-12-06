/**
 * @file worker/market/supabaseClient.ts
 * @description 零 SDK 原生 fetch() 封裝 Supabase PostgREST API，專供 Cloudflare Worker 使用。
 *
 * 關鍵規範：
 * 1. 相容新版 Secret 金鑰（`sb_secret_...`）：僅傳送 `apikey` 標頭，絕不可附加 `Authorization` 標頭。
 * 2. 相容舊版 Service Role JWT（`eyJ...`）：同時傳送 `apikey` 與 `Authorization: Bearer <key>`。
 * 3. 所有錯誤與例外訊息皆強制遮罩任何 `sb_secret_...`、JWT 字串、原始金鑰與 Supabase 專案網址，防止敏感資訊外洩。
 */

/** 追蹤清單資料表列（對應 public.market_tracked_assets） */
export interface MarketTrackedAssetRow {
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

/** 每日收盤價／淨值資料表列（對應 public.market_daily_prices） */
export interface MarketDailyPriceRow {
  symbol: string;
  price_date: string;
  close_price: number;
  currency: string;
  source: string;
  updated_at: string;
}

/** 每日匯率資料表列（對應 public.market_daily_fx） */
export interface MarketDailyFxRow {
  base_currency: string;
  quote_currency: string;
  rate_date: string;
  rate: number;
  source: string;
  updated_at: string;
}

/** 建立 Supabase 客戶端設定選項 */
export interface CreateSupabaseClientOptions {
  /** Supabase 專案根網址（例如 https://xxx.supabase.co） */
  url: string;
  /** Supabase Service Role 或 Secret 金鑰 */
  serviceRoleKey: string;
  /** 可選自訂 fetch 函式（供單元測試注入 Mock） */
  fetcher?: typeof fetch;
}

/** Supabase PostgREST 操作錯誤（已遮罩任何敏感金鑰） */
export class SupabaseClientError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'SupabaseClientError';
    this.status = status;
  }
}

/** Supabase 專案公開網域網址正規表示式（用於遮罩未傳入 extraUrl 之錯誤訊息） */
const SUPABASE_URL_REGEX = /https?:\/\/[a-z0-9-]+\.supabase\.co(?:\/[^\s"'`)\]}]*)?/gi;

/**
 * 嚴格驗證市場標的代碼白名單（防禦 SSRF、路徑穿越與 PostgREST 運算子注入攻擊）：
 * 僅允許英數字、`.` 與 `-`，長度介於 1～15 字元，且拒絕 `..`、首尾點號與任何 URL 控制字元。
 */
export function isValidMarketSymbol(symbol: string): boolean {
  if (typeof symbol !== 'string') return false;
  if (symbol.length < 1 || symbol.length > 15) return false;
  if (symbol.includes('..')) return false;
  if (symbol.startsWith('.') || symbol.endsWith('.')) return false;
  return /^[A-Za-z0-9][A-Za-z0-9.-]{0,14}$/.test(symbol);
}

/**
 * 遮罩字串中的 Supabase Secret 金鑰、JWT Token、指定原始金鑰與 Supabase 專案網址，避免於錯誤日誌或 HTTP 回應中洩漏。
 */
export function maskSensitiveKey(rawText: string, extraSecret?: string, extraUrl?: string): string {
  let sanitized = rawText || '';

  if (extraSecret) {
    const trimmed = extraSecret.trim();
    if (trimmed) {
      sanitized = sanitized.split(trimmed).join('[REDACTED]');
    }
  }

  sanitized = sanitized
    .replace(/sb_secret_[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED]');

  if (extraUrl) {
    const trimmedUrl = extraUrl.trim().replace(/\/+$/, '');
    if (trimmedUrl) {
      const urlCandidates = new Set<string>([trimmedUrl]);
      try {
        const parsed = new URL(trimmedUrl);
        if (parsed.origin) urlCandidates.add(parsed.origin);
        if (parsed.hostname) urlCandidates.add(parsed.hostname);
      } catch {
        // 非完整 URL 時仍保留修剪後之原始字串進行遮罩
      }

      // 由長到短替換，避免先遮罩較短子字串後殘留未遮罩主機名稱或路徑
      const sortedCandidates = Array.from(urlCandidates).sort((a, b) => b.length - a.length);
      for (const candidate of sortedCandidates) {
        if (candidate) {
          sanitized = sanitized.split(candidate).join('[REDACTED_SUPABASE_URL]');
        }
      }
    }
  }

  sanitized = sanitized.replace(SUPABASE_URL_REGEX, '[REDACTED_SUPABASE_URL]');

  return sanitized;
}

/**
 * 依據 Supabase 金鑰格式建構 PostgREST 驗證標頭。
 * - `sb_secret_...`：僅傳送 `apikey`，絕不可附加 `Authorization` 標頭。
 * - 舊版 JWT：同時傳送 `apikey` 與 `Authorization: Bearer <key>`。
 */
export function buildSupabaseAuthHeaders(serviceRoleKey: string): Record<string, string> {
  const key = serviceRoleKey.trim();
  if (key.startsWith('sb_secret_')) {
    return {
      apikey: key,
    };
  }

  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
  };
}

/**
 * 從 Supabase 錯誤回應本文萃取精簡摘要並進行敏感金鑰遮罩。
 */
function extractSafeSupabaseErrorMessage(
  rawBody: string,
  status: number,
  extraSecret: string,
  extraUrl?: string
): string {
  let detail = '';
  const trimmed = rawBody.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as { message?: unknown; error?: unknown; hint?: unknown };
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        detail = parsed.message.trim();
      } else if (typeof parsed.error === 'string' && parsed.error.trim()) {
        detail = parsed.error.trim();
      } else {
        detail = trimmed;
      }
    } catch {
      detail = trimmed;
    }
  }

  const masked = maskSensitiveKey(detail, extraSecret, extraUrl).slice(0, 240);
  return masked ? `Supabase API 錯誤（HTTP ${status}）：${masked}` : `Supabase API 錯誤（HTTP ${status}）`;
}

/**
 * 正規化 Supabase 專案根網址，確保後續組裝 `/rest/v1/{table}` 端點時不會重複出現路徑段。
 * - 修剪前後空白並移除尾端所有 `/`
 * - 反覆移除尾端 `/rest/v1`（不分大小寫）及其後殘留的 `/`，提供多次重複保護
 */
export function normalizeSupabaseBaseUrl(rawUrl: string): string {
  let normalized = rawUrl.trim().replace(/\/+$/, '');
  while (/\/rest\/v1$/i.test(normalized)) {
    normalized = normalized.replace(/\/rest\/v1$/i, '').replace(/\/+$/, '');
  }
  return normalized;
}

/**
 * 建立以原生 fetch() 實作的輕量級 Supabase PostgREST 客戶端。
 */
export function createSupabaseClient(options: CreateSupabaseClientOptions) {
  const baseUrl = normalizeSupabaseBaseUrl(options.url);
  const serviceRoleKey = options.serviceRoleKey.trim();
  const fetcher = options.fetcher ?? fetch;
  const authHeaders = buildSupabaseAuthHeaders(serviceRoleKey);

  /**
   * 執行 PostgREST HTTP 請求並同時回傳 JSON 與回應標頭（供 count=exact 解析總筆數）。
   */
  async function requestPostgrestWithMeta<T>(
    table: string,
    init: {
      method: 'GET' | 'POST' | 'PATCH';
      query?: Array<[string, string]>;
      body?: unknown;
      prefer?: string;
    }
  ): Promise<{ data: T; contentRange: string | null }> {
    const endpoint = new URL(`${baseUrl}/rest/v1/${table}`);
    if (init.query) {
      for (const [k, v] of init.query) {
        endpoint.searchParams.append(k, v);
      }
    }

    const headers: Record<string, string> = {
      ...authHeaders,
      Accept: 'application/json',
    };
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
    }
    if (init.prefer) {
      headers['Prefer'] = init.prefer;
    }

    let response: Response;
    try {
      response = await fetcher(endpoint.toString(), {
        method: init.method,
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err || '連線失敗');
      const safeMsg = maskSensitiveKey(rawMsg, serviceRoleKey, baseUrl).slice(0, 240);
      throw new SupabaseClientError(`Supabase 連線異常：${safeMsg || '未知錯誤'}`, 502);
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      const safeMsg = extractSafeSupabaseErrorMessage(
        errText,
        response.status,
        serviceRoleKey,
        baseUrl
      );
      throw new SupabaseClientError(safeMsg, response.status);
    }

    const contentRange = response.headers.get('content-range');
    const text = await response.text();
    if (!text.trim()) {
      return { data: [] as unknown as T, contentRange };
    }

    try {
      return { data: JSON.parse(text) as T, contentRange };
    } catch {
      throw new SupabaseClientError('Supabase 回傳非合法 JSON 格式', 502);
    }
  }

  /**
   * 執行 PostgREST HTTP 請求並統一處理錯誤遮罩與 JSON 解析。
   */
  async function requestPostgrest<T>(
    table: string,
    init: {
      method: 'GET' | 'POST' | 'PATCH';
      query?: Array<[string, string]>;
      body?: unknown;
      prefer?: string;
    }
  ): Promise<T> {
    const res = await requestPostgrestWithMeta<T>(table, init);
    return res.data;
  }

  /**
   * 從 PostgREST Content-Range 標頭（如 "0-0/1450" 或 "*\/0"）解析精準總筆數。
   */
  function parseTotalCountFromContentRange(contentRange: string | null, fallbackCount: number): number {
    if (!contentRange) return fallbackCount;
    const slashIdx = contentRange.lastIndexOf('/');
    if (slashIdx === -1) return fallbackCount;
    const rawTotal = contentRange.slice(slashIdx + 1).trim();
    if (!rawTotal || rawTotal === '*') return fallbackCount;
    const parsed = Number(rawTotal);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackCount;
  }

  /**
   * 將字串陣列格式化為 PostgREST `in.(...)` 篩選表達式。
   */
  function formatInFilter(values: string[]): string {
    // 必須先跳脫反斜線再跳脫雙引號，避免結尾反斜線破壞引號邊界
    const escaped = values.map((v) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
    return `in.(${escaped.join(',')})`;
  }

  return {
    /**
     * 查詢追蹤清單（可選指定代碼清單與啟用狀態）。
     */
    async getTrackedAssets(params?: {
      symbols?: string[];
      isActive?: boolean;
    }): Promise<MarketTrackedAssetRow[]> {
      const query: Array<[string, string]> = [['select', '*'], ['order', 'symbol.asc']];
      if (params?.symbols && params.symbols.length > 0) {
        query.push(['symbol', formatInFilter(params.symbols)]);
      }
      if (params?.isActive !== undefined) {
        query.push(['is_active', `is.${params.isActive ? 'true' : 'false'}`]);
      }
      return requestPostgrest<MarketTrackedAssetRow[]>('market_tracked_assets', {
        method: 'GET',
        query,
      });
    },

    /**
     * 僅寫入尚未存在的追蹤標的（使用 ignore-duplicates 保留既有 is_active 與 provider_hint）。
     */
    async insertTrackedAssetsIgnoreDuplicates(
      rows: Array<Partial<MarketTrackedAssetRow> & { symbol: string }>
    ): Promise<MarketTrackedAssetRow[]> {
      if (rows.length === 0) return [];
      return requestPostgrest<MarketTrackedAssetRow[]>('market_tracked_assets', {
        method: 'POST',
        query: [['on_conflict', 'symbol']],
        body: rows,
        prefer: 'resolution=ignore-duplicates,return=representation',
      });
    },

    /**
     * 更新指定追蹤標的欄位，若標的不存在則回傳 null。
     */
    async patchTrackedAsset(
      symbol: string,
      patch: Partial<Omit<MarketTrackedAssetRow, 'symbol'>>
    ): Promise<MarketTrackedAssetRow | null> {
      if (!isValidMarketSymbol(symbol)) {
        throw new SupabaseClientError('無效的追蹤標的代碼格式', 400);
      }

      const rows = await requestPostgrest<MarketTrackedAssetRow[]>('market_tracked_assets', {
        method: 'PATCH',
        query: [['symbol', `eq.${symbol}`]],
        body: patch,
        prefer: 'return=representation',
      });
      return rows[0] ?? null;
    },

    /**
     * 查詢每日收盤價／淨值快取（支援代碼清單、起訖日期、排序與筆數限制）。
     */
    async getDailyPrices(params: {
      symbols?: string[];
      startDate?: string;
      endDate?: string;
      exactDate?: string;
      order?: 'price_date.asc' | 'price_date.desc';
      limit?: number;
    }): Promise<MarketDailyPriceRow[]> {
      const query: Array<[string, string]> = [['select', '*']];
      if (params.symbols && params.symbols.length > 0) {
        query.push(['symbol', formatInFilter(params.symbols)]);
      }
      if (params.exactDate) {
        query.push(['price_date', `eq.${params.exactDate}`]);
      }
      if (params.startDate) {
        query.push(['price_date', `gte.${params.startDate}`]);
      }
      if (params.endDate) {
        query.push(['price_date', `lte.${params.endDate}`]);
      }
      query.push(['order', params.order ?? 'price_date.asc']);
      if (params.limit !== undefined) {
        query.push(['limit', String(params.limit)]);
      }
      return requestPostgrest<MarketDailyPriceRow[]>('market_daily_prices', {
        method: 'GET',
        query,
      });
    },

    /**
     * 寫入或覆寫每日收盤價／淨值快取。
     */
    async upsertDailyPrices(
      rows: Array<Omit<MarketDailyPriceRow, 'updated_at'> & { updated_at?: string }>
    ): Promise<MarketDailyPriceRow[]> {
      if (rows.length === 0) return [];
      return requestPostgrest<MarketDailyPriceRow[]>('market_daily_prices', {
        method: 'POST',
        query: [['on_conflict', 'symbol,price_date']],
        body: rows,
        prefer: 'resolution=merge-duplicates,return=representation',
      });
    },

    /**
     * 查詢每日匯率快取（對 TWD）。
     */
    async getDailyFx(params: {
      baseCurrencies?: string[];
      quoteCurrency?: string;
      startDate?: string;
      endDate?: string;
      exactDate?: string;
      order?: 'rate_date.asc' | 'rate_date.desc';
      limit?: number;
    }): Promise<MarketDailyFxRow[]> {
      const query: Array<[string, string]> = [
        ['select', '*'],
        ['quote_currency', `eq.${params.quoteCurrency ?? 'TWD'}`],
      ];
      if (params.baseCurrencies && params.baseCurrencies.length > 0) {
        query.push(['base_currency', formatInFilter(params.baseCurrencies)]);
      }
      if (params.exactDate) {
        query.push(['rate_date', `eq.${params.exactDate}`]);
      }
      if (params.startDate) {
        query.push(['rate_date', `gte.${params.startDate}`]);
      }
      if (params.endDate) {
        query.push(['rate_date', `lte.${params.endDate}`]);
      }
      query.push(['order', params.order ?? 'rate_date.asc']);
      if (params.limit !== undefined) {
        query.push(['limit', String(params.limit)]);
      }
      return requestPostgrest<MarketDailyFxRow[]>('market_daily_fx', {
        method: 'GET',
        query,
      });
    },

    /**
     * 寫入或覆寫每日匯率快取。
     */
    async upsertDailyFx(
      rows: Array<Omit<MarketDailyFxRow, 'updated_at'> & { updated_at?: string }>
    ): Promise<MarketDailyFxRow[]> {
      if (rows.length === 0) return [];
      return requestPostgrest<MarketDailyFxRow[]>('market_daily_fx', {
        method: 'POST',
        query: [['on_conflict', 'base_currency,quote_currency,rate_date']],
        body: rows,
        prefer: 'resolution=merge-duplicates,return=representation',
      });
    },

    /**
     * 查詢指定資料表之全域最新 updated_at 與總筆數（極小化傳輸，僅取 1 筆時間戳記）。
     */
    async getTableSyncMeta(
      table: 'market_tracked_assets' | 'market_daily_prices' | 'market_daily_fx'
    ): Promise<{ updatedAt: string | null; count: number }> {
      const { data, contentRange } = await requestPostgrestWithMeta<Array<{ updated_at?: string }>>(
        table,
        {
          method: 'GET',
          query: [
            ['select', 'updated_at'],
            ['order', 'updated_at.desc'],
            ['limit', '1'],
          ],
          prefer: 'count=exact',
        }
      );

      const updatedAt =
        Array.isArray(data) && data.length > 0 && typeof data[0]?.updated_at === 'string'
          ? data[0].updated_at
          : null;
      const count = parseTotalCountFromContentRange(
        contentRange,
        Array.isArray(data) ? data.length : 0
      );

      return { updatedAt, count };
    },

    /**
     * 依 optional sinceUpdatedAt（ISO 8601）撈取追蹤清單（含分頁保護）。
     */
    async getAllTrackedAssetsSince(sinceUpdatedAt?: string): Promise<MarketTrackedAssetRow[]> {
      const pageSize = 1000;
      const all: MarketTrackedAssetRow[] = [];
      let offset = 0;

      while (true) {
        const query: Array<[string, string]> = [
          ['select', '*'],
          ['order', 'updated_at.asc,symbol.asc'],
          ['limit', String(pageSize)],
          ['offset', String(offset)],
        ];
        if (sinceUpdatedAt) {
          query.push(['updated_at', `gt.${sinceUpdatedAt}`]);
        }

        const batch = await requestPostgrest<MarketTrackedAssetRow[]>('market_tracked_assets', {
          method: 'GET',
          query,
        });
        all.push(...batch);
        if (batch.length < pageSize) break;
        offset += pageSize;
      }

      return all;
    },

    /**
     * 分頁撈取全部或指定時間後更新的每日收盤價／淨值（避免 1000 筆上限截斷）。
     */
    async getAllDailyPricesPaged(sinceUpdatedAt?: string): Promise<MarketDailyPriceRow[]> {
      const pageSize = 1000;
      const all: MarketDailyPriceRow[] = [];
      let offset = 0;

      while (true) {
        const query: Array<[string, string]> = [
          ['select', '*'],
          ['order', 'price_date.asc,symbol.asc'],
          ['limit', String(pageSize)],
          ['offset', String(offset)],
        ];
        if (sinceUpdatedAt) {
          query.push(['updated_at', `gt.${sinceUpdatedAt}`]);
        }

        const batch = await requestPostgrest<MarketDailyPriceRow[]>('market_daily_prices', {
          method: 'GET',
          query,
        });
        all.push(...batch);
        if (batch.length < pageSize) break;
        offset += pageSize;
      }

      return all;
    },

    /**
     * 分頁撈取全部或指定時間後更新的每日匯率（避免 1000 筆上限截斷）。
     */
    async getAllDailyFxPaged(sinceUpdatedAt?: string): Promise<MarketDailyFxRow[]> {
      const pageSize = 1000;
      const all: MarketDailyFxRow[] = [];
      let offset = 0;

      while (true) {
        const query: Array<[string, string]> = [
          ['select', '*'],
          ['quote_currency', 'eq.TWD'],
          ['order', 'rate_date.asc,base_currency.asc'],
          ['limit', String(pageSize)],
          ['offset', String(offset)],
        ];
        if (sinceUpdatedAt) {
          query.push(['updated_at', `gt.${sinceUpdatedAt}`]);
        }

        const batch = await requestPostgrest<MarketDailyFxRow[]>('market_daily_fx', {
          method: 'GET',
          query,
        });
        all.push(...batch);
        if (batch.length < pageSize) break;
        offset += pageSize;
      }

      return all;
    },
  };
}

/** Supabase 客戶端實例型別 */
export type MarketSupabaseClient = ReturnType<typeof createSupabaseClient>;
