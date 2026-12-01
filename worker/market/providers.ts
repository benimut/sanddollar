/**
 * @file worker/market/providers.ts
 * @description 外部公開市場報價與匯率資料來源整合模組（支援自動降級與無例外安全回傳）。
 *
 * 資料來源與降級策略：
 * - 台股／台股 ETF（tw_stock / tw_etf）：TWSE → TPEx → Yahoo Finance（依 providerHint 調整）
 * - 美股／美股 ETF（us_stock / us_etf）：Yahoo Finance Chart API
 * - 台灣基金（fund）：公開基金淨值來源（'台灣基金淨值'），異常安全回傳 { ok: false, symbol, error }
 * - 外幣匯率（對 TWD）：Yahoo Finance（{BASE}TWD=X）→ ExchangeRate-API（open.er-api.com）
 */

/** 支援之投資資產類型 */
export type MarketAssetType = 'tw_stock' | 'tw_etf' | 'us_stock' | 'us_etf' | 'fund';

/** 報價來源偏好提示 */
export type ProviderHint = 'auto' | 'twse' | 'tpex' | 'yahoo' | 'tw_fund' | 'manual_only';

/** 實際報價來源名稱 */
export type QuoteSource = 'TWSE' | 'TPEx' | 'Yahoo Finance' | '台灣基金淨值';

/** 報價查詢輸入參數 */
export interface QuoteRequest {
  symbol: string;
  assetType: MarketAssetType;
  currency?: string;
  providerHint?: ProviderHint;
  assetName?: string;
}

/** 外部抓取執行選項 */
export interface ProviderOptions {
  /** 可選自訂 fetch 函式（供單元測試注入 Mock） */
  fetcher?: typeof fetch;
  /** 指定今日日期（YYYY-MM-DD），預設取台北時區今日 */
  today?: string;
}

/** 單一標的報價查詢結果 */
export type MarketQuoteResult =
  | {
      ok: true;
      symbol: string;
      price: number;
      date: string;
      currency: string;
      source: QuoteSource;
      assetName?: string;
    }
  | {
      ok: false;
      symbol: string;
      error: string;
    };

/** 匯率查詢結果 */
export type FxRateResult =
  | {
      ok: true;
      baseCurrency: string;
      quoteCurrency: string;
      rate: number;
      date: string;
      source: 'Yahoo Finance' | 'ExchangeRate-API';
    }
  | {
      ok: false;
      baseCurrency: string;
      quoteCurrency: string;
      error: string;
    };

/** 共用外部請求標頭 */
const DEFAULT_EXTERNAL_HEADERS: Record<string, string> = {
  Accept: 'application/json, text/plain, */*',
  'User-Agent': 'Mozilla/5.0 (compatible; SandDollarMarketWorker/1.0)',
};

/**
 * 取得台北時區（Asia/Taipei）的今日西元日期 YYYY-MM-DD。
 */
export function getTaipeiToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
}

/**
 * 安全解析正數金額／價格（移除千分位逗號並排除 NaN、0 與負數）。
 */
function parsePositiveNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/,/g, '').trim();
  if (!cleaned || cleaned === '-' || cleaned === '--') return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * 將各類日期字串（YYYY-MM-DD、YYYYMMDD、民國 115/12/01、民國 1151201）正規化為 YYYY-MM-DD。
 */
function normalizeExternalDate(raw: unknown, fallbackDate: string): string {
  if (typeof raw !== 'string') return fallbackDate;
  const trimmed = raw.trim();
  if (!trimmed) return fallbackDate;

  // 1. 西元 YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  // 2. 西元 YYYYMMDD（如 MIS TWSE 的 '20261201'）
  const compactIso = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
  if (compactIso) {
    return `${compactIso[1]}-${compactIso[2]}-${compactIso[3]}`;
  }

  // 3. 民國帶斜線 YYY/MM/DD（如 '115/12/01'）
  const rocSlash = /^(\d{2,3})\/(\d{2})\/(\d{2})$/.exec(trimmed);
  if (rocSlash) {
    const year = Number(rocSlash[1]) + 1911;
    return `${year}-${rocSlash[2]}-${rocSlash[3]}`;
  }

  // 4. 民國緊湊格式 YYYMMDD（如 OpenAPI 的 '1151201'）
  const rocCompact = /^(\d{3})(\d{2})(\d{2})$/.exec(trimmed);
  if (rocCompact) {
    const year = Number(rocCompact[1]) + 1911;
    return `${year}-${rocCompact[2]}-${rocCompact[3]}`;
  }

  return fallbackDate;
}

/**
 * 將 Unix 秒數時間戳轉換為台北時區 YYYY-MM-DD 日期。
 */
function unixSecondsToTaipeiDate(raw: unknown, fallbackDate: string): string {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num) || num <= 0) return fallbackDate;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(
    new Date(num * 1000)
  );
}

/**
 * 安全執行外部 JSON 請求，任何網路例外、非 2xx 狀態碼或無效 JSON 皆回傳 null 而不拋出例外。
 */
async function safeFetchJson<T>(
  fetcher: typeof fetch,
  url: string
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    const response = await fetcher(url, {
      method: 'GET',
      headers: DEFAULT_EXTERNAL_HEADERS,
    });
    if (!response.ok) {
      return { ok: false, error: `上游回應 HTTP ${response.status}` };
    }
    const data = (await response.json()) as T;
    return { ok: true, data };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err || '連線失敗');
    return { ok: false, error: msg.slice(0, 160) };
  }
}

/**
 * 解析 MIS TWSE/TPEx 即時報價 API 回應。
 */
async function fetchMisTwseQuote(
  fetcher: typeof fetch,
  exchangePrefix: 'tse' | 'otc',
  symbol: string,
  source: 'TWSE' | 'TPEx',
  today: string
): Promise<MarketQuoteResult> {
  const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${exchangePrefix}_${encodeURIComponent(
    symbol
  )}.tw&json=1&delay=0`;
  const res = await safeFetchJson<{
    rtcode?: string;
    msgArray?: Array<{ c?: string; n?: string; z?: string; y?: string; d?: string }>;
  }>(fetcher, url);

  if (!res.ok) {
    return { ok: false, symbol, error: `${source} 連線失敗：${res.error}` };
  }

  const rows = Array.isArray(res.data?.msgArray) ? res.data.msgArray : [];
  const matched =
    rows.find((item) => String(item.c ?? '').toUpperCase() === symbol.toUpperCase()) ?? rows[0];
  if (!matched) {
    return { ok: false, symbol, error: `${source} 查無即時報價` };
  }

  // 盤中優先取成交價 z，盤後或尚未撮合時降級取昨收參考價 y
  const price = parsePositiveNumber(matched.z) ?? parsePositiveNumber(matched.y);
  if (price === null) {
    return { ok: false, symbol, error: `${source} 回傳價格無效` };
  }

  return {
    ok: true,
    symbol,
    price,
    date: normalizeExternalDate(matched.d, today),
    currency: 'TWD',
    source,
    assetName: typeof matched.n === 'string' && matched.n.trim() ? matched.n.trim() : undefined,
  };
}

/**
 * 查詢 TWSE 上市（MIS 即時 → OpenAPI 盤後全市場日收盤價）。
 */
async function fetchTwseQuote(
  fetcher: typeof fetch,
  symbol: string,
  today: string
): Promise<MarketQuoteResult> {
  const misResult = await fetchMisTwseQuote(fetcher, 'tse', symbol, 'TWSE', today);
  if (misResult.ok) return misResult;

  const openApiUrl = 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL';
  const openRes = await safeFetchJson<
    Array<{ Code?: string; Name?: string; ClosingPrice?: string; Date?: string }>
  >(fetcher, openApiUrl);

  if (openRes.ok && Array.isArray(openRes.data)) {
    const matched = openRes.data.find(
      (row) => String(row.Code ?? '').trim().toUpperCase() === symbol.toUpperCase()
    );
    const price = matched ? parsePositiveNumber(matched.ClosingPrice) : null;
    if (matched && price !== null) {
      return {
        ok: true,
        symbol,
        price,
        date: normalizeExternalDate(matched.Date, today),
        currency: 'TWD',
        source: 'TWSE',
        assetName:
          typeof matched.Name === 'string' && matched.Name.trim() ? matched.Name.trim() : undefined,
      };
    }
  }

  return { ok: false, symbol, error: 'TWSE 查無有效收盤或即時報價' };
}

/**
 * 查詢 TPEx 上櫃（MIS 上櫃即時 → TPEx OpenAPI 盤後收盤價）。
 */
async function fetchTpexQuote(
  fetcher: typeof fetch,
  symbol: string,
  today: string
): Promise<MarketQuoteResult> {
  const misResult = await fetchMisTwseQuote(fetcher, 'otc', symbol, 'TPEx', today);
  if (misResult.ok) return misResult;

  const openApiUrl = 'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes';
  const openRes = await safeFetchJson<
    Array<{
      SecuritiesCompanyCode?: string;
      CompanyName?: string;
      Close?: string;
      Date?: string;
    }>
  >(fetcher, openApiUrl);

  if (openRes.ok && Array.isArray(openRes.data)) {
    const matched = openRes.data.find(
      (row) => String(row.SecuritiesCompanyCode ?? '').trim().toUpperCase() === symbol.toUpperCase()
    );
    const price = matched ? parsePositiveNumber(matched.Close) : null;
    if (matched && price !== null) {
      return {
        ok: true,
        symbol,
        price,
        date: normalizeExternalDate(matched.Date, today),
        currency: 'TWD',
        source: 'TPEx',
        assetName:
          typeof matched.CompanyName === 'string' && matched.CompanyName.trim()
            ? matched.CompanyName.trim()
            : undefined,
      };
    }
  }

  return { ok: false, symbol, error: 'TPEx 查無有效收盤或即時報價' };
}

/** Yahoo Finance Chart API 回應結構 */
interface YahooChartResponse {
  chart?: {
    result?: Array<{
      meta?: {
        symbol?: string;
        currency?: string;
        regularMarketPrice?: number;
        chartPreviousClose?: number;
        regularMarketTime?: number;
      };
      timestamp?: number[];
      indicators?: {
        quote?: Array<{ close?: Array<number | null> }>;
      };
    }> | null;
    error?: { description?: string } | null;
  };
}

/**
 * 查詢 Yahoo Finance Chart API（共用美股、台股降級與匯率）。
 */
async function fetchYahooChartRaw(
  fetcher: typeof fetch,
  yahooSymbol: string,
  today: string
): Promise<
  | { ok: true; price: number; currency: string; date: string }
  | { ok: false; error: string }
> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    yahooSymbol
  )}?interval=1d&range=5d`;
  const res = await safeFetchJson<YahooChartResponse>(fetcher, url);
  if (!res.ok) {
    return { ok: false, error: `Yahoo Finance 連線失敗：${res.error}` };
  }

  const firstResult = res.data?.chart?.result?.[0];
  if (!firstResult) {
    const desc = res.data?.chart?.error?.description;
    return { ok: false, error: desc ? `Yahoo Finance 查無標的：${desc}` : 'Yahoo Finance 查無報價資料' };
  }

  const meta = firstResult.meta ?? {};
  let price = parsePositiveNumber(meta.regularMarketPrice);

  // 若 regularMarketPrice 缺漏，從最新有效日線收盤價補齊
  if (price === null) {
    const closes = firstResult.indicators?.quote?.[0]?.close ?? [];
    for (let i = closes.length - 1; i >= 0; i--) {
      const candidate = parsePositiveNumber(closes[i]);
      if (candidate !== null) {
        price = candidate;
        break;
      }
    }
  }

  if (price === null) {
    return { ok: false, error: 'Yahoo Finance 回傳價格無效' };
  }

  const timestamps = firstResult.timestamp ?? [];
  const rawTime = meta.regularMarketTime ?? timestamps[timestamps.length - 1];
  const date = unixSecondsToTaipeiDate(rawTime, today);
  const currency = typeof meta.currency === 'string' && meta.currency.trim() ? meta.currency.trim().toUpperCase() : 'USD';

  return { ok: true, price, currency, date };
}

/**
 * 透過 Yahoo Finance 查詢台股（依序嘗試 .TW 上市與 .TWO 上櫃後綴）。
 */
async function fetchTwYahooFallback(
  fetcher: typeof fetch,
  symbol: string,
  today: string
): Promise<MarketQuoteResult> {
  const candidates = symbol.includes('.') ? [symbol] : [`${symbol}.TW`, `${symbol}.TWO`];
  let lastError = 'Yahoo Finance 查無台股報價';

  for (const candidate of candidates) {
    const res = await fetchYahooChartRaw(fetcher, candidate, today);
    if (res.ok) {
      return {
        ok: true,
        symbol,
        price: res.price,
        date: res.date,
        currency: 'TWD',
        source: 'Yahoo Finance',
      };
    }
    lastError = res.error;
  }

  return { ok: false, symbol, error: lastError };
}

/**
 * 查詢台灣基金公開淨值（涵蓋鉅亨網等常見公開來源結構，查無或異常安全回傳錯誤而不拋例外）。
 */
async function fetchTaiwanFundNav(
  fetcher: typeof fetch,
  symbol: string,
  defaultCurrency: string,
  today: string
): Promise<MarketQuoteResult> {
  const url = `https://fund.api.cnyes.com/fund/api/v1/funds/search?q=${encodeURIComponent(symbol)}`;
  const res = await safeFetchJson<{
    statusCode?: number;
    data?: {
      items?: Array<{
        fundId?: string;
        cnyesId?: string;
        isin?: string;
        fundName?: string;
        nav?: number | string;
        navDate?: number | string;
        currency?: string;
      }>;
    };
    symbol?: string;
    nav?: number | string;
    price?: number | string;
    date?: string;
    currency?: string;
  }>(fetcher, url);

  if (!res.ok) {
    return { ok: false, symbol, error: `基金淨值查詢失敗：${res.error}` };
  }

  const items = res.data?.data?.items;
  if (Array.isArray(items) && items.length > 0) {
    const targetUpper = symbol.trim().toUpperCase();
    const matched =
      items.find(
        (it) =>
          String(it.fundId ?? '').trim().toUpperCase() === targetUpper ||
          String(it.cnyesId ?? '').trim().toUpperCase() === targetUpper ||
          String(it.isin ?? '').trim().toUpperCase() === targetUpper
      ) ?? items[0];

    const nav = parsePositiveNumber(matched?.nav);
    if (matched && nav !== null) {
      const date =
        typeof matched.navDate === 'number'
          ? unixSecondsToTaipeiDate(matched.navDate, today)
          : normalizeExternalDate(matched.navDate, today);
      const currency =
        typeof matched.currency === 'string' && matched.currency.trim()
          ? matched.currency.trim().toUpperCase()
          : defaultCurrency;
      return {
        ok: true,
        symbol,
        price: nav,
        date,
        currency,
        source: '台灣基金淨值',
        assetName:
          typeof matched.fundName === 'string' && matched.fundName.trim()
            ? matched.fundName.trim()
            : undefined,
      };
    }
  }

  // 相容簡易 JSON 淨值回應格式
  const directNav = parsePositiveNumber(res.data?.nav ?? res.data?.price);
  if (directNav !== null) {
    return {
      ok: true,
      symbol,
      price: directNav,
      date: normalizeExternalDate(res.data?.date, today),
      currency:
        typeof res.data?.currency === 'string' && res.data.currency.trim()
          ? res.data.currency.trim().toUpperCase()
          : defaultCurrency,
      source: '台灣基金淨值',
    };
  }

  return { ok: false, symbol, error: '查無此基金之公開淨值資料' };
}

/**
 * 依據資產類型與來源提示查詢最新公開市場報價，具備自動降級偵測且絕不拋出未捕捉例外。
 */
export async function fetchMarketQuote(
  input: QuoteRequest,
  options?: ProviderOptions
): Promise<MarketQuoteResult> {
  const symbol = input.symbol.trim();
  const fetcher = options?.fetcher ?? fetch;
  const today = options?.today ?? getTaipeiToday();
  const defaultCurrency = input.currency?.trim().toUpperCase() || (input.assetType.startsWith('us_') ? 'USD' : 'TWD');

  if (!symbol) {
    return { ok: false, symbol: '', error: '標的代碼不可為空' };
  }

  if (input.providerHint === 'manual_only') {
    return { ok: false, symbol, error: '此標的已設為手動更新模式' };
  }

  try {
    // 1. 台股與台股 ETF：TWSE → TPEx → Yahoo Finance 自動降級
    if (input.assetType === 'tw_stock' || input.assetType === 'tw_etf') {
      const hint = input.providerHint ?? 'auto';

      if (hint === 'twse') {
        return await fetchTwseQuote(fetcher, symbol, today);
      }
      if (hint === 'tpex') {
        return await fetchTpexQuote(fetcher, symbol, today);
      }
      if (hint === 'yahoo') {
        return await fetchTwYahooFallback(fetcher, symbol, today);
      }

      const twseRes = await fetchTwseQuote(fetcher, symbol, today);
      if (twseRes.ok) return twseRes;

      const tpexRes = await fetchTpexQuote(fetcher, symbol, today);
      if (tpexRes.ok) return tpexRes;

      const yahooRes = await fetchTwYahooFallback(fetcher, symbol, today);
      if (yahooRes.ok) return yahooRes;

      return {
        ok: false,
        symbol,
        error: `無法取得台股報價（TWSE / TPEx / Yahoo 皆查無資料）`,
      };
    }

    // 2. 美股與美股 ETF：Yahoo Finance Chart API
    if (input.assetType === 'us_stock' || input.assetType === 'us_etf') {
      const yahooRes = await fetchYahooChartRaw(fetcher, symbol, today);
      if (yahooRes.ok) {
        return {
          ok: true,
          symbol,
          price: yahooRes.price,
          date: yahooRes.date,
          currency: yahooRes.currency || defaultCurrency,
          source: 'Yahoo Finance',
        };
      }
      return { ok: false, symbol, error: yahooRes.error };
    }

    // 3. 台灣基金：公開基金淨值來源
    if (input.assetType === 'fund') {
      return await fetchTaiwanFundNav(fetcher, symbol, defaultCurrency, today);
    }

    return { ok: false, symbol, error: `不支援的資產類型：${String(input.assetType)}` };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err || '未知錯誤');
    return { ok: false, symbol, error: `查詢公開報價異常：${msg.slice(0, 160)}` };
  }
}

/**
 * 查詢外幣對指定計價幣別（預設 TWD）匯率：優先 Yahoo Finance，失敗自動降級 ExchangeRate-API。
 */
export async function fetchFxRate(
  baseCurrency: string,
  quoteCurrency = 'TWD',
  options?: ProviderOptions
): Promise<FxRateResult> {
  const base = baseCurrency.trim().toUpperCase();
  const quote = quoteCurrency.trim().toUpperCase() || 'TWD';
  const fetcher = options?.fetcher ?? fetch;
  const today = options?.today ?? getTaipeiToday();

  if (!base) {
    return { ok: false, baseCurrency: '', quoteCurrency: quote, error: '基礎幣別不可為空' };
  }

  if (base === quote) {
    return {
      ok: true,
      baseCurrency: base,
      quoteCurrency: quote,
      rate: 1,
      date: today,
      source: 'Yahoo Finance',
    };
  }

  try {
    // 1. 主要來源：Yahoo Finance ({BASE}{QUOTE}=X)
    const yahooPair = `${base}${quote}=X`;
    const yahooRes = await fetchYahooChartRaw(fetcher, yahooPair, today);
    if (yahooRes.ok) {
      return {
        ok: true,
        baseCurrency: base,
        quoteCurrency: quote,
        rate: yahooRes.price,
        date: yahooRes.date,
        source: 'Yahoo Finance',
      };
    }

    // 2. 備援來源：ExchangeRate-API (open.er-api.com)
    const erUrl = `https://open.er-api.com/v6/latest/${encodeURIComponent(base)}`;
    const erRes = await safeFetchJson<{
      result?: string;
      time_last_update_unix?: number;
      rates?: Record<string, number>;
    }>(fetcher, erUrl);

    if (erRes.ok && erRes.data?.result === 'success') {
      const rate = parsePositiveNumber(erRes.data.rates?.[quote]);
      if (rate !== null) {
        return {
          ok: true,
          baseCurrency: base,
          quoteCurrency: quote,
          rate,
          date: unixSecondsToTaipeiDate(erRes.data.time_last_update_unix, today),
          source: 'ExchangeRate-API',
        };
      }
    }

    return {
      ok: false,
      baseCurrency: base,
      quoteCurrency: quote,
      error: `無法取得 ${base}/${quote} 匯率（Yahoo Finance 與 ExchangeRate-API 皆失敗）`,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err || '未知錯誤');
    return {
      ok: false,
      baseCurrency: base,
      quoteCurrency: quote,
      error: `查詢匯率異常：${msg.slice(0, 160)}`,
    };
  }
}
