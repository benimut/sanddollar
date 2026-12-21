
export type MarketAssetType = 'tw_stock' | 'tw_etf' | 'us_stock' | 'us_etf' | 'fund' | 'index';

/** 固定大盤指數設定（省略 ^，查詢 Yahoo Finance 時自動補回） */
export interface MarketIndexConfig {
  symbol: string;
  yahooSymbol: string;
  misExCh?: string;
  name: string;
  currency: string;
  timezone: string;
  region: 'asia' | 'us';
}

export const PINNED_MARKET_INDEX_CONFIGS: readonly MarketIndexConfig[] = [
  {
    symbol: 'TWII',
    yahooSymbol: '^TWII',
    misExCh: 'tse_t00.tw',
    name: '台灣加權指數',
    currency: 'TWD',
    timezone: 'Asia/Taipei',
    region: 'asia',
  },
  {
    symbol: 'DJI',
    yahooSymbol: '^DJI',
    name: '道瓊工業指數',
    currency: 'USD',
    timezone: 'America/New_York',
    region: 'us',
  },
  {
    symbol: 'GSPC',
    yahooSymbol: '^GSPC',
    name: 'S&P 500 指數',
    currency: 'USD',
    timezone: 'America/New_York',
    region: 'us',
  },
  {
    symbol: 'IXIC',
    yahooSymbol: '^IXIC',
    name: '那斯達克綜合指數',
    currency: 'USD',
    timezone: 'America/New_York',
    region: 'us',
  },
  {
    symbol: 'SOX',
    yahooSymbol: '^SOX',
    name: '費城半導體指數',
    currency: 'USD',
    timezone: 'America/New_York',
    region: 'us',
  },
  {
    symbol: 'N225',
    yahooSymbol: '^N225',
    name: '日經 225 指數',
    currency: 'JPY',
    timezone: 'Asia/Tokyo',
    region: 'asia',
  },
  {
    symbol: 'KS11',
    yahooSymbol: '^KS11',
    name: '韓國 KOSPI 指數',
    currency: 'KRW',
    timezone: 'Asia/Seoul',
    region: 'asia',
  },
];

const MARKET_INDEX_BY_SYMBOL = new Map<string, MarketIndexConfig>(
  PINNED_MARKET_INDEX_CONFIGS.map((cfg) => [cfg.symbol.toUpperCase(), cfg])
);

export function isKnownMarketIndexSymbol(symbol: string): boolean {
  return MARKET_INDEX_BY_SYMBOL.has(symbol.trim().toUpperCase());
}

export function getMarketIndexConfig(symbol: string): MarketIndexConfig | null {
  return MARKET_INDEX_BY_SYMBOL.get(symbol.trim().toUpperCase()) ?? null;
}

export type TwMarketExchange = 'TWSE' | 'TPEx';

export interface TwSymbolDirectoryEntry {
  symbol: string;
  name: string;
  assetType: 'tw_stock' | 'tw_etf';
  market: TwMarketExchange;
}

export interface TwSymbolDirectoryResult {
  ok: boolean;
  items: TwSymbolDirectoryEntry[];
  sources: TwMarketExchange[];
  errors: string[];
}

export interface SplitLookupAssetInput {
  symbol: string;
  market?: TwMarketExchange;
  assetType?: MarketAssetType;
}

export interface MarketSplitEventDto {
  symbol: string;
  date: string;
  actionKind: 'split' | 'reverse_split';
  ratioNumerator: number;
  ratioDenominator: number;
}

export interface MarketSplitsResult {
  ok: boolean;
  splits: MarketSplitEventDto[];
  errors: Array<{ symbol: string; error: string }>;
}

export type ProviderHint = 'auto' | 'twse' | 'tpex' | 'yahoo' | 'tw_fund' | 'manual_only';

export type QuoteSource = 'TWSE' | 'TPEx' | 'Yahoo Finance' | '台灣基金淨值';

export interface QuoteRequest {
  symbol: string;
  assetType: MarketAssetType;
  currency?: string;
  providerHint?: ProviderHint;
  assetName?: string;
}

export interface ProviderOptions {
  fetcher?: typeof fetch;
  /** 指定今日日期（YYYY-MM-DD），預設取台北時區今日 */
  today?: string;
}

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

export interface HistoricalPricePoint {
  date: string;
  price: number;
}

export type HistoricalPricesResult =
  | {
      ok: true;
      symbol: string;
      currency: string;
      source: 'Yahoo Finance';
      points: HistoricalPricePoint[];
    }
  | {
      ok: false;
      symbol: string;
      error: string;
    };

export interface HistoricalFxPoint {
  date: string;
  rate: number;
}

export type HistoricalFxResult =
  | {
      ok: true;
      baseCurrency: string;
      quoteCurrency: string;
      source: 'Yahoo Finance';
      points: HistoricalFxPoint[];
    }
  | {
      ok: false;
      baseCurrency: string;
      quoteCurrency: string;
      error: string;
    };

export type IntradayInterval = '1m' | '5m';

export interface IntradayPoint {
  timestamp: number;
  timeLabel: string;
  price: number;
}

export type IntradayPricesResult =
  | {
      ok: true;
      symbol: string;
      assetName?: string;
      currency: string;
      interval: IntradayInterval;
      timezone: string;
      asOfDate: string;
      asOfTime: string;
      latestPrice: number;
      previousClose: number | null;
      changeAmount: number | null;
      changePercent: number | null;
      marketState: string;
      source: string;
      points: IntradayPoint[];
    }
  | {
      ok: false;
      symbol: string;
      error: string;
    };

export interface RealtimeQuoteAssetInput {
  symbol: string;
  assetType?: MarketAssetType;
}

export interface RealtimeQuoteItem {
  symbol: string;
  assetName?: string;
  currency: string;
  asOfDate: string;
  asOfTime: string;
  openPrice: number | null;
  previousClose: number | null;
  highPrice: number | null;
  lowPrice: number | null;
  latestPrice: number;
  amplitudePercent: number | null;
  changeAmount: number | null;
  changePercent: number | null;
  marketState: string;
  source: string;
}

export interface RealtimeQuotesBatchResult {
  quotes: RealtimeQuoteItem[];
  errors: Array<{ symbol: string; error: string }>;
}

export interface TwMarketBatchQuotesResult {
  twseMap: Map<string, MarketQuoteResult & { ok: true }>;
  tpexMap: Map<string, MarketQuoteResult & { ok: true }>;
  directoryItems: TwSymbolDirectoryEntry[];
  directorySources: TwMarketExchange[];
  directoryErrors: string[];
}

/** 共用外部請求標頭（使用標準瀏覽器 User-Agent 避免暴露專案指紋） */
const DEFAULT_EXTERNAL_HEADERS: Record<string, string> = {
  Accept: 'application/json, text/plain, */*',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

/**
 * 取得台北時區（Asia/Taipei）的今日西元日期 YYYY-MM-DD。
 */
export function getTaipeiToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
}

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

function normalizeExternalDate(raw: unknown, fallbackDate: string): string {
  if (typeof raw !== 'string') return fallbackDate;
  const trimmed = raw.trim();
  if (!trimmed) return fallbackDate;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  // 2. 西元 YYYYMMDD（如 MIS TWSE 的 '20261201'）
  const compactIso = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
  if (compactIso) {
    return `${compactIso[1]}-${compactIso[2]}-${compactIso[3]}`;
  }

  const rocSlash = /^(\d{2,3})\/(\d{2})\/(\d{2})$/.exec(trimmed);
  if (rocSlash) {
    const year = Number(rocSlash[1]) + 1911;
    return `${year}-${rocSlash[2]}-${rocSlash[3]}`;
  }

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

interface MisTwseRawRow {
  c?: string;
  n?: string;
  z?: string;
  y?: string;
  o?: string;
  h?: string;
  l?: string;
  a?: string;
  b?: string;
  d?: string;
  t?: string;
}

interface MisTwseRealtimeDetail {
  ok: true;
  symbol: string;
  price: number;
  openPrice: number | null;
  highPrice: number | null;
  lowPrice: number | null;
  previousClose: number | null;
  date: string;
  time: string;
  source: 'TWSE' | 'TPEx';
  assetName?: string;
}

function normalizeMisTime(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const m = /^(\d{1,2}):(\d{2})/.exec(raw.trim());
  if (!m) return '';
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

function parseMisFirstBookPrice(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  for (const part of raw.split('_')) {
    const parsed = parsePositiveNumber(part);
    if (parsed !== null) return parsed;
  }
  return null;
}

function parseMisRealtimeRow(
  matched: MisTwseRawRow,
  symbol: string,
  source: 'TWSE' | 'TPEx',
  today: string
): MisTwseRealtimeDetail | null {
  const price =
    parsePositiveNumber(matched.z) ??
    parseMisFirstBookPrice(matched.b) ??
    parseMisFirstBookPrice(matched.a) ??
    parsePositiveNumber(matched.o) ??
    parsePositiveNumber(matched.y);
  if (price === null) {
    return null;
  }

  return {
    ok: true,
    symbol,
    price,
    openPrice: parsePositiveNumber(matched.o),
    highPrice: parsePositiveNumber(matched.h),
    lowPrice: parsePositiveNumber(matched.l),
    previousClose: parsePositiveNumber(matched.y),
    date: normalizeExternalDate(matched.d, today),
    time: normalizeMisTime(matched.t),
    source,
    assetName: typeof matched.n === 'string' && matched.n.trim() ? matched.n.trim() : undefined,
  };
}

async function fetchMisTwseRealtimeDetail(
  fetcher: typeof fetch,
  exCh: string,
  symbol: string,
  source: 'TWSE' | 'TPEx',
  today: string
): Promise<MisTwseRealtimeDetail | { ok: false; symbol: string; error: string }> {
  const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(
    exCh
  )}&json=1&delay=0`;
  const res = await safeFetchJson<{
    rtcode?: string;
    msgArray?: MisTwseRawRow[];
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

  const parsed = parseMisRealtimeRow(matched, symbol, source, today);
  if (!parsed) {
    return { ok: false, symbol, error: `${source} 回傳價格無效` };
  }

  return parsed;
}

async function fetchMisTwseBatchRealtimeDetails(
  fetcher: typeof fetch,
  items: Array<{ symbol: string; exCh: string; matchCode: string }>,
  source: 'TWSE' | 'TPEx',
  today: string
): Promise<Map<string, MisTwseRealtimeDetail>> {
  const resultMap = new Map<string, MisTwseRealtimeDetail>();
  if (items.length === 0) return resultMap;

  const exChJoined = items.map((it) => it.exCh).join('|');
  const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(
    exChJoined
  )}&json=1&delay=0`;
  const res = await safeFetchJson<{
    rtcode?: string;
    msgArray?: MisTwseRawRow[];
  }>(fetcher, url);

  if (!res.ok) return resultMap;
  const rows = Array.isArray(res.data?.msgArray) ? res.data.msgArray : [];
  if (rows.length === 0) return resultMap;

  const byMatchCode = new Map<string, { symbol: string; exCh: string; matchCode: string }>();
  for (const it of items) {
    byMatchCode.set(it.matchCode.toUpperCase(), it);
  }

  for (const row of rows) {
    const code = String(row.c ?? '').trim().toUpperCase();
    if (!code) continue;
    const target = byMatchCode.get(code);
    if (!target) continue;
    const parsed = parseMisRealtimeRow(row, target.symbol, source, today);
    if (parsed) {
      resultMap.set(target.symbol.toUpperCase(), parsed);
    }
  }

  return resultMap;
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
  const detail = await fetchMisTwseRealtimeDetail(
    fetcher,
    `${exchangePrefix}_${symbol}.tw`,
    symbol,
    source,
    today
  );
  if (!detail.ok) return detail;
  return {
    ok: true,
    symbol: detail.symbol,
    price: detail.price,
    date: detail.date,
    currency: 'TWD',
    source: detail.source,
    ...(detail.assetName ? { assetName: detail.assetName } : {}),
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

/** Yahoo Finance 單筆股票分割事件原始結構 */
interface YahooChartSplitEventRaw {
  date?: number;
  numerator?: number;
  denominator?: number;
  splitRatio?: string;
}

/** Yahoo Finance Chart API 回應結構 */
interface YahooChartResponse {
  chart?: {
    result?: Array<{
      meta?: {
        symbol?: string;
        currency?: string;
        shortName?: string;
        longName?: string;
        exchangeTimezoneName?: string;
        marketState?: string;
        regularMarketPrice?: number;
        regularMarketOpen?: number;
        regularMarketDayHigh?: number;
        regularMarketDayLow?: number;
        chartPreviousClose?: number;
        previousClose?: number;
        regularMarketTime?: number;
      };
      timestamp?: number[];
      indicators?: {
        quote?: Array<{
          open?: Array<number | null>;
          high?: Array<number | null>;
          low?: Array<number | null>;
          close?: Array<number | null>;
        }>;
      };
      events?: {
        splits?: Record<string, YahooChartSplitEventRaw>;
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
  | { ok: true; price: number; currency: string; date: string; assetName?: string }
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
  const rawName =
    (typeof meta.shortName === 'string' && meta.shortName.trim()) ||
    (typeof meta.longName === 'string' && meta.longName.trim()) ||
    '';

  return {
    ok: true,
    price,
    currency,
    date,
    ...(rawName ? { assetName: rawName } : {}),
  };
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
        ...(res.assetName ? { assetName: res.assetName } : {}),
      };
    }
    lastError = res.error;
  }

  return { ok: false, symbol, error: lastError };
}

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
          ...(yahooRes.assetName ? { assetName: yahooRes.assetName } : {}),
        };
      }
      return { ok: false, symbol, error: yahooRes.error };
    }

    if (input.assetType === 'fund') {
      return await fetchTaiwanFundNav(fetcher, symbol, defaultCurrency, today);
    }

    // 4. 全球主要大盤指數：台灣加權指數優先試 TWSE MIS (tse_t00.tw)，其餘走 Yahoo Finance (^...)
    if (input.assetType === 'index') {
      const idxCfg = getMarketIndexConfig(symbol);
      if (idxCfg?.misExCh) {
        const misDetail = await fetchMisTwseRealtimeDetail(
          fetcher,
          idxCfg.misExCh,
          symbol,
          'TWSE',
          today
        );
        if (misDetail.ok) {
          return {
            ok: true,
            symbol,
            price: misDetail.price,
            date: misDetail.date,
            currency: idxCfg.currency,
            source: 'TWSE',
            assetName: idxCfg.name,
          };
        }
      }

      const yahooSym = idxCfg?.yahooSymbol || (symbol.startsWith('^') ? symbol : `^${symbol}`);
      const yahooRes = await fetchYahooChartRaw(fetcher, yahooSym, today);
      if (yahooRes.ok) {
        return {
          ok: true,
          symbol,
          price: yahooRes.price,
          date: yahooRes.date,
          currency: idxCfg?.currency || yahooRes.currency || defaultCurrency,
          source: 'Yahoo Finance',
          assetName: idxCfg?.name || yahooRes.assetName,
        };
      }
      return { ok: false, symbol, error: yahooRes.error };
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

/** 台股名稱對照表 TWSE OpenAPI 端點 */
const TWSE_SYMBOL_DIRECTORY_URL = 'https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL';

/** 台股名稱對照表 TPEx OpenAPI 端點 */
const TPEX_SYMBOL_DIRECTORY_URL = 'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes';

/** Yahoo Finance 歷史分割查詢併發上限 */
const SPLITS_FETCH_CONCURRENCY = 4;

export function inferTwAssetType(symbol: string): 'tw_stock' | 'tw_etf' {
  const cleaned = symbol.trim();
  return /^00\d{2,}[A-Z]?$/i.test(cleaned) ? 'tw_etf' : 'tw_stock';
}

export { isValidMarketSymbol } from './d1Store';

/** TWSE 每日全市場收盤行情 OpenAPI 原始資料列結構 */
interface TwseRawDailyRow {
  Code?: unknown;
  Name?: unknown;
  ClosingPrice?: unknown;
  Date?: unknown;
}

/** TPEx 上櫃每日全市場收盤行情 OpenAPI 原始資料列結構 */
interface TpexRawDailyRow {
  SecuritiesCompanyCode?: unknown;
  CompanyName?: unknown;
  Close?: unknown;
  Date?: unknown;
}

/**
 * 並行抓取 TWSE（STOCK_DAY_ALL）與 TPEx（tpex_mainboard_quotes）全市場原始每日收盤清單
 */
async function fetchTwExchangeRawSnapshots(fetcher: typeof fetch) {
  const [twseRes, tpexRes] = await Promise.all([
    safeFetchJson<TwseRawDailyRow[]>(fetcher, TWSE_SYMBOL_DIRECTORY_URL),
    safeFetchJson<TpexRawDailyRow[]>(fetcher, TPEX_SYMBOL_DIRECTORY_URL),
  ]);
  return { twseRes, tpexRes };
}

/**
 * 從 TWSE 與 TPEx 原始快照建構去重後之台股代號-名稱對照表。
 */
function parseTwDirectoryFromSnapshots(
  twseRes: { ok: true; data: TwseRawDailyRow[] } | { ok: false; error: string },
  tpexRes: { ok: true; data: TpexRawDailyRow[] } | { ok: false; error: string }
): TwSymbolDirectoryResult {
  const entryMap = new Map<string, TwSymbolDirectoryEntry>();
  const sources: TwMarketExchange[] = [];
  const errors: string[] = [];

  // 1. 先寫入 TWSE 資料（去重優先權高於 TPEx）
  if (!twseRes.ok) {
    errors.push(`TWSE 無法取得資料：${twseRes.error}`);
  } else if (!Array.isArray(twseRes.data)) {
    errors.push('TWSE 回傳格式異常');
  } else {
    let twseCount = 0;
    for (const row of twseRes.data) {
      if (!row || typeof row !== 'object') continue;
      const symbol = typeof row.Code === 'string' ? row.Code.trim() : '';
      const name = typeof row.Name === 'string' ? row.Name.trim() : '';
      if (!symbol || !name) continue;
      const key = symbol.toUpperCase();
      if (!entryMap.has(key)) {
        entryMap.set(key, {
          symbol,
          name,
          assetType: inferTwAssetType(symbol),
          market: 'TWSE',
        });
      }
      twseCount += 1;
    }
    if (twseCount > 0) {
      sources.push('TWSE');
    } else {
      errors.push('TWSE 未回傳任何掛牌資料');
    }
  }

  // 2. 再補充 TPEx 資料（若與 TWSE 代碼重複則略過）
  if (!tpexRes.ok) {
    errors.push(`TPEx 無法取得資料：${tpexRes.error}`);
  } else if (!Array.isArray(tpexRes.data)) {
    errors.push('TPEx 回傳格式異常');
  } else {
    let tpexCount = 0;
    for (const row of tpexRes.data) {
      if (!row || typeof row !== 'object') continue;
      const symbol =
        typeof row.SecuritiesCompanyCode === 'string' ? row.SecuritiesCompanyCode.trim() : '';
      const name = typeof row.CompanyName === 'string' ? row.CompanyName.trim() : '';
      if (!symbol || !name) continue;
      const key = symbol.toUpperCase();
      if (!entryMap.has(key)) {
        entryMap.set(key, {
          symbol,
          name,
          assetType: inferTwAssetType(symbol),
          market: 'TPEx',
        });
      }
      tpexCount += 1;
    }
    if (tpexCount > 0) {
      sources.push('TPEx');
    } else {
      errors.push('TPEx 未回傳任何掛牌資料');
    }
  }

  const items = Array.from(entryMap.values());
  if (items.length === 0) {
    return {
      ok: false,
      items: [],
      sources,
      errors: errors.length > 0 ? errors : ['無法取得台股名稱對照表'],
    };
  }

  return {
    ok: true,
    items,
    sources,
    errors,
  };
}

/**
 * 並行抓取 TWSE 與 TPEx 全市場公開掛牌名稱對照表，合併去重（TWSE 優先）並僅保留白名單欄位。
 * 單邊失敗時優雅降級回傳成功市場資料；雙邊皆失敗或結果皆為空時回傳 `ok: false, items: []`。
 */
export async function fetchTwSymbolDirectory(
  options?: ProviderOptions
): Promise<TwSymbolDirectoryResult> {
  const fetcher = options?.fetcher ?? fetch;
  const { twseRes, tpexRes } = await fetchTwExchangeRawSnapshots(fetcher);
  return parseTwDirectoryFromSnapshots(twseRes, tpexRes);
}

/**
 * 並行抓取 TWSE（STOCK_DAY_ALL）與 TPEx（tpex_mainboard_quotes）全市場每日收盤清單，
 * 建構以大寫代碼為鍵的 `twseMap` 與 `tpexMap`，並同時產生去重後之台股對照表供 Cron 刷新 KV。
 * 單邊失敗或格式異常時安全回傳空 Map，絕不拋出例外。
 */
export async function fetchTwMarketBatchQuotes(
  options?: ProviderOptions
): Promise<TwMarketBatchQuotesResult> {
  const fetcher = options?.fetcher ?? fetch;
  const today = options?.today || getTaipeiToday();

  const twseMap = new Map<string, MarketQuoteResult & { ok: true }>();
  const tpexMap = new Map<string, MarketQuoteResult & { ok: true }>();

  const { twseRes, tpexRes } = await fetchTwExchangeRawSnapshots(fetcher);
  const directory = parseTwDirectoryFromSnapshots(twseRes, tpexRes);

  if (twseRes.ok && Array.isArray(twseRes.data)) {
    for (const row of twseRes.data) {
      if (!row || typeof row !== 'object') continue;
      const symbol = typeof row.Code === 'string' ? row.Code.trim() : '';
      const price = parsePositiveNumber(row.ClosingPrice);
      if (!symbol || price === null) continue;
      const key = symbol.toUpperCase();
      if (!twseMap.has(key)) {
        twseMap.set(key, {
          ok: true,
          symbol,
          price,
          date: normalizeExternalDate(row.Date, today),
          currency: 'TWD',
          source: 'TWSE',
          assetName: typeof row.Name === 'string' && row.Name.trim() ? row.Name.trim() : undefined,
        });
      }
    }
  }

  if (tpexRes.ok && Array.isArray(tpexRes.data)) {
    for (const row of tpexRes.data) {
      if (!row || typeof row !== 'object') continue;
      const symbol =
        typeof row.SecuritiesCompanyCode === 'string' ? row.SecuritiesCompanyCode.trim() : '';
      const price = parsePositiveNumber(row.Close);
      if (!symbol || price === null) continue;
      const key = symbol.toUpperCase();
      if (!tpexMap.has(key)) {
        tpexMap.set(key, {
          ok: true,
          symbol,
          price,
          date: normalizeExternalDate(row.Date, today),
          currency: 'TWD',
          source: 'TPEx',
          assetName:
            typeof row.CompanyName === 'string' && row.CompanyName.trim()
              ? row.CompanyName.trim()
              : undefined,
        });
      }
    }
  }

  return {
    twseMap,
    tpexMap,
    directoryItems: directory.items,
    directorySources: directory.sources,
    directoryErrors: directory.errors,
  };
}

/**
 * 依據市場別、資產類型或代碼格式解析 Yahoo Finance 分割查詢候選代碼清單。
 */
function resolveSplitCandidateSymbols(asset: SplitLookupAssetInput): string[] {
  const symbol = asset.symbol.trim();
  if (asset.market === 'TWSE') {
    return [symbol.toUpperCase().endsWith('.TW') ? symbol : `${symbol}.TW`];
  }
  if (asset.market === 'TPEx') {
    return [symbol.toUpperCase().endsWith('.TWO') ? symbol : `${symbol}.TWO`];
  }

  if (symbol.includes('.')) {
    return [symbol];
  }

  const isTwAsset =
    asset.assetType === 'tw_stock' ||
    asset.assetType === 'tw_etf' ||
    /^\d{4,6}[A-Z]?$/i.test(symbol);
  if (isTwAsset) {
    return [`${symbol}.TW`, `${symbol}.TWO`];
  }

  return [symbol];
}

/**
 * 解析 Yahoo Finance Chart API 回傳的 `events.splits` 物件，過濾無效比例並轉為台北時區事件清單。
 */
function parseYahooSplitEvents(
  symbol: string,
  splitsRecord: Record<string, YahooChartSplitEventRaw> | undefined
): MarketSplitEventDto[] {
  if (!splitsRecord || typeof splitsRecord !== 'object') return [];

  const parsedWithTs: Array<{ ts: number; event: MarketSplitEventDto }> = [];
  for (const [tsKey, rawItem] of Object.entries(splitsRecord)) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const numerator = Number(rawItem.numerator);
    const denominator = Number(rawItem.denominator);

    if (
      !Number.isFinite(numerator) ||
      !Number.isFinite(denominator) ||
      numerator <= 0 ||
      denominator <= 0 ||
      numerator === denominator
    ) {
      continue;
    }

    const rawTs = rawItem.date ?? Number(tsKey);
    const tsNum = typeof rawTs === 'number' ? rawTs : Number(rawTs);
    const date = unixSecondsToTaipeiDate(tsNum, '');
    if (!date) continue;

    parsedWithTs.push({
      ts: tsNum,
      event: {
        symbol,
        date,
        actionKind: numerator > denominator ? 'split' : 'reverse_split',
        ratioNumerator: numerator,
        ratioDenominator: denominator,
      },
    });
  }

  parsedWithTs.sort((a, b) => a.ts - b.ts);
  return parsedWithTs.map((entry) => entry.event);
}

/**
 * 查詢單一標的的去識別化歷史股票分割事件（依序嘗試候選 Yahoo 代碼）。
 */
async function fetchSingleAssetSplits(
  fetcher: typeof fetch,
  asset: SplitLookupAssetInput
): Promise<
  | { ok: true; splits: MarketSplitEventDto[] }
  | { ok: false; symbol: string; error: string }
> {
  const candidates = resolveSplitCandidateSymbols(asset);
  let lastError = 'Yahoo Finance 查無分割資料';

  for (const yahooSymbol of candidates) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      yahooSymbol
    )}?range=max&interval=1mo&events=split`;
    const res = await safeFetchJson<YahooChartResponse>(fetcher, url);

    if (!res.ok) {
      lastError = res.error;
      continue;
    }

    const firstResult = res.data?.chart?.result?.[0];
    if (!firstResult) {
      lastError = res.data?.chart?.error?.description || 'Yahoo Finance 查無標的資料';
      continue;
    }

    const splits = parseYahooSplitEvents(asset.symbol, firstResult.events?.splits);
    return { ok: true, splits };
  }

  return { ok: false, symbol: asset.symbol, error: lastError };
}

export async function fetchMarketSplits(
  assets: SplitLookupAssetInput[],
  options?: ProviderOptions
): Promise<MarketSplitsResult> {
  if (!Array.isArray(assets) || assets.length === 0) {
    return { ok: true, splits: [], errors: [] };
  }

  const fetcher = options?.fetcher ?? fetch;
  const results = new Array<
    { ok: true; splits: MarketSplitEventDto[] } | { ok: false; symbol: string; error: string }
  >(assets.length);

  let nextIndex = 0;
  const workerCount = Math.min(SPLITS_FETCH_CONCURRENCY, assets.length);

  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (currentIndex >= assets.length) break;

      const asset = assets[currentIndex];
      try {
        results[currentIndex] = await fetchSingleAssetSplits(fetcher, asset);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err || '查詢分割事件失敗');
        results[currentIndex] = {
          ok: false,
          symbol: asset.symbol,
          error: msg.slice(0, 160),
        };
      }
    }
  });

  await Promise.all(workers);

  const splits: MarketSplitEventDto[] = [];
  const errors: Array<{ symbol: string; error: string }> = [];
  let anySuccess = false;

  for (const res of results) {
    if (!res) continue;
    if (res.ok) {
      anySuccess = true;
      splits.push(...res.splits);
    } else {
      errors.push({ symbol: res.symbol, error: res.error });
    }
  }

  return {
    ok: errors.length === 0 || anySuccess,
    splits,
    errors,
  };
}

/**
 * 依據資產類型解析 Yahoo Finance 查詢候選代碼清單。
 */
function resolveYahooCandidateSymbols(symbol: string, assetType: MarketAssetType): string[] {
  const cleaned = symbol.trim();
  const indexCfg = getMarketIndexConfig(cleaned);
  if (assetType === 'index' || indexCfg) {
    if (indexCfg) return [indexCfg.yahooSymbol];
    return [cleaned.startsWith('^') ? cleaned : `^${cleaned}`];
  }

  if (assetType === 'tw_stock' || assetType === 'tw_etf') {
    if (cleaned.includes('.')) return [cleaned];
    return [`${cleaned}.TW`, `${cleaned}.TWO`];
  }

  if ((assetType === 'us_stock' || assetType === 'us_etf') && cleaned.includes('.')) {
    return [cleaned, cleaned.replace(/\./g, '-')];
  }

  return [cleaned];
}

/**
 * 將 YYYY-MM-DD 起訖區間轉換為涵蓋台北時區整日邊界的 Yahoo Finance period1/period2 Unix 秒數。
 */
function buildYahooPeriodBounds(startDate: string, endDate: string): { period1: number; period2: number } {
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T23:59:59Z`);
  const fallbackEnd = Math.floor(Date.now() / 1000);
  const period1 = Number.isFinite(startMs) ? Math.floor(startMs / 1000) - 86400 : 1577750400;
  const period2 = Number.isFinite(endMs) ? Math.floor(endMs / 1000) + 86400 : fallbackEnd + 86400;
  return { period1: Math.max(0, period1), period2: Math.max(period1 + 86400, period2) };
}

/**
 * 將 Unix 秒數時間戳安全格式化為指定時區之 HH:mm 時間標籤。
 */
function formatUnixTimeLabel(tsSeconds: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(tsSeconds * 1000));
  } catch {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Taipei',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(tsSeconds * 1000));
  }
}

/**
 * 查詢單一標的之歷史每日未還原原始收盤價（預設 2020-01-01 至今），供 FIFO 歷史回補排程使用。
 * - 台灣基金（fund）不支援 Yahoo 歷史線，安全回傳失敗讓排程跳過不卡列。
 */
export async function fetchHistoricalDailyPrices(
  input: {
    symbol: string;
    assetType: MarketAssetType;
    startDate?: string;
    endDate?: string;
    currency?: string;
  },
  options?: ProviderOptions
): Promise<HistoricalPricesResult> {
  const symbol = input.symbol.trim();
  const fetcher = options?.fetcher ?? fetch;
  const today = options?.today || getTaipeiToday();
  const startDate = input.startDate || '2020-01-01';
  const endDate = input.endDate || today;
  const idxCfg = getMarketIndexConfig(symbol);
  const defaultCurrency =
    input.currency?.trim().toUpperCase() ||
    idxCfg?.currency ||
    (input.assetType.startsWith('us_') ? 'USD' : 'TWD');

  if (!symbol) {
    return { ok: false, symbol: '', error: '標的代碼不可為空' };
  }

  if (input.assetType === 'fund') {
    return {
      ok: false,
      symbol,
      error: '台灣基金不支援透過 Yahoo Finance 補齊 2020 歷史淨值',
    };
  }

  const { period1, period2 } = buildYahooPeriodBounds(startDate, endDate);
  const candidates = resolveYahooCandidateSymbols(symbol, input.assetType);
  let lastError = 'Yahoo Finance 查無歷史收盤價';

  for (const yahooSymbol of candidates) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      yahooSymbol
    )}?period1=${period1}&period2=${period2}&interval=1d`;
    const res = await safeFetchJson<YahooChartResponse>(fetcher, url);
    if (!res.ok) {
      lastError = `Yahoo Finance 連線失敗：${res.error}`;
      continue;
    }

    const firstResult = res.data?.chart?.result?.[0];
    if (!firstResult) {
      const desc = res.data?.chart?.error?.description;
      lastError = desc ? `Yahoo Finance 查無標的：${desc}` : 'Yahoo Finance 查無歷史資料';
      continue;
    }

    const timestamps = Array.isArray(firstResult.timestamp) ? firstResult.timestamp : [];
    const closes = firstResult.indicators?.quote?.[0]?.close ?? [];
    const byDate = new Map<string, number>();

    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      const price = parsePositiveNumber(closes[i]);
      if (price === null || !Number.isFinite(ts) || ts <= 0) continue;
      const dateStr = unixSecondsToTaipeiDate(ts, '');
      if (!dateStr || dateStr < startDate || dateStr > endDate) continue;
      byDate.set(dateStr, price);
    }

    if (byDate.size === 0) {
      lastError = 'Yahoo Finance 歷史區間內無有效收盤價';
      continue;
    }

    const points: HistoricalPricePoint[] = Array.from(byDate.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, price]) => ({ date, price }));

    const metaCurrency =
      typeof firstResult.meta?.currency === 'string' && firstResult.meta.currency.trim()
        ? firstResult.meta.currency.trim().toUpperCase()
        : defaultCurrency;

    return {
      ok: true,
      symbol,
      currency:
        input.assetType === 'tw_stock' || input.assetType === 'tw_etf' ? 'TWD' : metaCurrency,
      source: 'Yahoo Finance',
      points,
    };
  }

  return { ok: false, symbol, error: lastError };
}

export async function fetchHistoricalDailyFx(
  input: {
    baseCurrency: string;
    quoteCurrency?: string;
    startDate?: string;
    endDate?: string;
  },
  options?: ProviderOptions
): Promise<HistoricalFxResult> {
  const base = input.baseCurrency.trim().toUpperCase();
  const quote = (input.quoteCurrency ?? 'TWD').trim().toUpperCase() || 'TWD';
  const fetcher = options?.fetcher ?? fetch;
  const today = options?.today || getTaipeiToday();
  const startDate = input.startDate || '2020-01-01';
  const endDate = input.endDate || today;

  if (!base) {
    return { ok: false, baseCurrency: '', quoteCurrency: quote, error: '基礎幣別不可為空' };
  }

  const { period1, period2 } = buildYahooPeriodBounds(startDate, endDate);
  const yahooPair = `${base}${quote}=X`;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    yahooPair
  )}?period1=${period1}&period2=${period2}&interval=1d`;

  const res = await safeFetchJson<YahooChartResponse>(fetcher, url);
  if (!res.ok) {
    return {
      ok: false,
      baseCurrency: base,
      quoteCurrency: quote,
      error: `Yahoo Finance 匯率連線失敗：${res.error}`,
    };
  }

  const firstResult = res.data?.chart?.result?.[0];
  if (!firstResult) {
    const desc = res.data?.chart?.error?.description;
    return {
      ok: false,
      baseCurrency: base,
      quoteCurrency: quote,
      error: desc ? `Yahoo Finance 查無匯率：${desc}` : 'Yahoo Finance 查無歷史匯率資料',
    };
  }

  const timestamps = Array.isArray(firstResult.timestamp) ? firstResult.timestamp : [];
  const closes = firstResult.indicators?.quote?.[0]?.close ?? [];
  const byDate = new Map<string, number>();

  for (let i = 0; i < timestamps.length; i++) {
    const ts = timestamps[i];
    const rate = parsePositiveNumber(closes[i]);
    if (rate === null || !Number.isFinite(ts) || ts <= 0) continue;
    const dateStr = unixSecondsToTaipeiDate(ts, '');
    if (!dateStr || dateStr < startDate || dateStr > endDate) continue;
    byDate.set(dateStr, rate);
  }

  if (byDate.size === 0) {
    return {
      ok: false,
      baseCurrency: base,
      quoteCurrency: quote,
      error: 'Yahoo Finance 歷史區間內無有效匯率資料',
    };
  }

  const points: HistoricalFxPoint[] = Array.from(byDate.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, rate]) => ({ date, rate }));

  return {
    ok: true,
    baseCurrency: base,
    quoteCurrency: quote,
    source: 'Yahoo Finance',
    points,
  };
}

export async function fetchIntradayPrices(
  input: {
    symbol: string;
    assetType?: MarketAssetType;
    interval?: IntradayInterval;
  },
  options?: ProviderOptions
): Promise<IntradayPricesResult> {
  const symbol = input.symbol.trim();
  const fetcher = options?.fetcher ?? fetch;
  const today = options?.today || getTaipeiToday();
  const interval: IntradayInterval = input.interval === '5m' ? '5m' : '1m';

  if (!symbol) {
    return { ok: false, symbol: '', error: '標的代碼不可為空' };
  }

  const idxCfg = getMarketIndexConfig(symbol);
  const inferredType: MarketAssetType =
    input.assetType ??
    (idxCfg ? 'index' : /^\d{4,6}[A-Z]?$/i.test(symbol) ? inferTwAssetType(symbol) : 'us_stock');

  if (inferredType === 'fund') {
    return {
      ok: false,
      symbol,
      error: '基金僅提供每日淨值，不適用盤中分時走勢',
    };
  }

  const isTwAsset = inferredType === 'tw_stock' || inferredType === 'tw_etf';
  const candidates = resolveYahooCandidateSymbols(symbol, inferredType);

  // 台股個股/ETF 與台灣加權指數（TWII）並行查詢 TWSE MIS 即時報價（延遲僅約 5 秒）
  const misPromise: Promise<MisTwseRealtimeDetail | { ok: false; symbol: string; error: string } | null> =
    idxCfg?.misExCh
      ? fetchMisTwseRealtimeDetail(fetcher, idxCfg.misExCh, symbol, 'TWSE', today)
      : isTwAsset
        ? fetchMisTwseRealtimeDetail(fetcher, `tse_${symbol}.tw`, symbol, 'TWSE', today)
        : Promise.resolve(null);

  let yahooParsed: {
    yahooSymbol: string;
    assetName?: string;
    currency: string;
    timezone: string;
    asOfDate: string;
    asOfTime: string;
    latestPrice: number;
    previousClose: number | null;
    marketState: string;
    points: IntradayPoint[];
  } | null = null;
  let lastError = 'Yahoo Finance 查無當日盤中分時資料';

  for (const yahooSymbol of candidates) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      yahooSymbol
    )}?range=1d&interval=${interval}`;
    const res = await safeFetchJson<YahooChartResponse>(fetcher, url);
    if (!res.ok) {
      lastError = `Yahoo Finance 連線失敗：${res.error}`;
      continue;
    }

    const firstResult = res.data?.chart?.result?.[0];
    if (!firstResult) {
      const desc = res.data?.chart?.error?.description;
      lastError = desc ? `Yahoo Finance 查無標的：${desc}` : 'Yahoo Finance 查無當日分時資料';
      continue;
    }

    const meta = firstResult.meta ?? {};
    const timezone =
      idxCfg?.timezone ||
      (isTwAsset
        ? 'Asia/Taipei'
        : typeof meta.exchangeTimezoneName === 'string' && meta.exchangeTimezoneName.trim()
          ? meta.exchangeTimezoneName.trim()
          : 'America/New_York');

    const timestamps = Array.isArray(firstResult.timestamp) ? firstResult.timestamp : [];
    const closes = firstResult.indicators?.quote?.[0]?.close ?? [];
    const points: IntradayPoint[] = [];

    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      const price = parsePositiveNumber(closes[i]);
      if (price === null || !Number.isFinite(ts) || ts <= 0) continue;
      points.push({
        timestamp: ts,
        timeLabel: formatUnixTimeLabel(ts, timezone),
        price,
      });
    }

    const latestPrice =
      parsePositiveNumber(meta.regularMarketPrice) ??
      (points.length > 0 ? points[points.length - 1].price : null);

    if (latestPrice === null) {
      lastError = 'Yahoo Finance 回傳當日即時價格無效';
      continue;
    }

    const previousClose =
      parsePositiveNumber(meta.chartPreviousClose) ?? parsePositiveNumber(meta.previousClose);

    const lastTs =
      meta.regularMarketTime ?? (points.length > 0 ? points[points.length - 1].timestamp : undefined);
    const asOfDate = unixSecondsToTaipeiDate(lastTs, today);
    const asOfTime =
      typeof lastTs === 'number' && Number.isFinite(lastTs) && lastTs > 0
        ? formatUnixTimeLabel(lastTs, timezone)
        : points.length > 0
          ? points[points.length - 1].timeLabel
          : '';
    const currency =
      idxCfg?.currency ||
      (isTwAsset
        ? 'TWD'
        : typeof meta.currency === 'string' && meta.currency.trim()
          ? meta.currency.trim().toUpperCase()
          : 'USD');
    const rawName =
      idxCfg?.name ||
      (typeof meta.shortName === 'string' && meta.shortName.trim()) ||
      (typeof meta.longName === 'string' && meta.longName.trim()) ||
      '';

    yahooParsed = {
      yahooSymbol,
      ...(rawName ? { assetName: rawName } : {}),
      currency,
      timezone,
      asOfDate,
      asOfTime,
      latestPrice,
      previousClose,
      marketState: typeof meta.marketState === 'string' ? meta.marketState : 'REGULAR',
      points,
    };
    break;
  }

  let misDetail = await misPromise;
  if (
    isTwAsset &&
    (!misDetail || !misDetail.ok) &&
    yahooParsed?.yahooSymbol.toUpperCase().endsWith('.TWO')
  ) {
    misDetail = await fetchMisTwseRealtimeDetail(fetcher, `otc_${symbol}.tw`, symbol, 'TPEx', today);
  }

  // 優先使用 TWSE/TPEx MIS 即時報價覆蓋最新價與揭示時間，並保留 Yahoo 分時折線
  if (misDetail && misDetail.ok) {
    const misValidForToday = !yahooParsed || misDetail.date >= yahooParsed.asOfDate;
    if (misValidForToday) {
      const points = yahooParsed ? [...yahooParsed.points] : [];
      if (misDetail.time) {
        const lastPt = points[points.length - 1];
        if (lastPt && lastPt.timeLabel === misDetail.time) {
          points[points.length - 1] = { ...lastPt, price: misDetail.price };
        } else if (!lastPt || misDetail.time > lastPt.timeLabel) {
          points.push({
            timestamp: Math.floor(Date.now() / 1000),
            timeLabel: misDetail.time,
            price: misDetail.price,
          });
        }
      }

      const previousClose = misDetail.previousClose ?? yahooParsed?.previousClose ?? null;
      const changeAmount =
        previousClose !== null ? Number((misDetail.price - previousClose).toFixed(6)) : null;
      const changePercent =
        previousClose !== null && previousClose > 0
          ? Number((((misDetail.price - previousClose) / previousClose) * 100).toFixed(4))
          : null;

      return {
        ok: true,
        symbol,
        ...(misDetail.assetName || yahooParsed?.assetName
          ? { assetName: idxCfg?.name || misDetail.assetName || yahooParsed?.assetName }
          : {}),
        currency: idxCfg?.currency || yahooParsed?.currency || 'TWD',
        interval,
        timezone: idxCfg?.timezone || yahooParsed?.timezone || 'Asia/Taipei',
        asOfDate: misDetail.date,
        asOfTime: misDetail.time || yahooParsed?.asOfTime || '',
        latestPrice: misDetail.price,
        previousClose,
        changeAmount,
        changePercent,
        marketState: yahooParsed?.marketState || 'REGULAR',
        source: yahooParsed ? `${misDetail.source} + Yahoo Finance` : misDetail.source,
        points,
      };
    }
  }

  if (!yahooParsed) {
    return { ok: false, symbol, error: lastError };
  }

  const changeAmount =
    yahooParsed.previousClose !== null
      ? Number((yahooParsed.latestPrice - yahooParsed.previousClose).toFixed(6))
      : null;
  const changePercent =
    yahooParsed.previousClose !== null && yahooParsed.previousClose > 0
      ? Number(
          (
            ((yahooParsed.latestPrice - yahooParsed.previousClose) / yahooParsed.previousClose) *
            100
          ).toFixed(4)
        )
      : null;

  return {
    ok: true,
    symbol,
    ...(yahooParsed.assetName ? { assetName: yahooParsed.assetName } : {}),
    currency: yahooParsed.currency,
    interval,
    timezone: yahooParsed.timezone,
    asOfDate: yahooParsed.asOfDate,
    asOfTime: yahooParsed.asOfTime,
    latestPrice: yahooParsed.latestPrice,
    previousClose: yahooParsed.previousClose,
    changeAmount,
    changePercent,
    marketState: yahooParsed.marketState,
    source: 'Yahoo Finance',
    points: yahooParsed.points,
  };
}

const REALTIME_YAHOO_CONCURRENCY = 6;

export function computeRealtimeMetrics(input: {
  latestPrice: number;
  previousClose: number | null;
  highPrice: number | null;
  lowPrice: number | null;
}): {
  amplitudePercent: number | null;
  changeAmount: number | null;
  changePercent: number | null;
} {
  const { latestPrice, previousClose, highPrice, lowPrice } = input;
  const changeAmount =
    previousClose !== null ? Number((latestPrice - previousClose).toFixed(6)) : null;
  const changePercent =
    previousClose !== null && previousClose > 0
      ? Number((((latestPrice - previousClose) / previousClose) * 100).toFixed(2))
      : null;
  const amplitudePercent =
    highPrice !== null && lowPrice !== null && previousClose !== null && previousClose > 0
      ? Number(((Math.max(0, highPrice - lowPrice) / previousClose) * 100).toFixed(2))
      : null;

  return { amplitudePercent, changeAmount, changePercent };
}

async function fetchYahooRealtimeSnapshot(
  fetcher: typeof fetch,
  symbol: string,
  assetType: MarketAssetType,
  today: string
): Promise<{ ok: true; item: RealtimeQuoteItem } | { ok: false; symbol: string; error: string }> {
  const idxCfg = getMarketIndexConfig(symbol);
  const isTwAsset = assetType === 'tw_stock' || assetType === 'tw_etf';
  const candidates = resolveYahooCandidateSymbols(symbol, assetType);
  let lastError = 'Yahoo Finance 查無即時報價資料';

  for (const yahooSymbol of candidates) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      yahooSymbol
    )}?range=1d&interval=5m`;
    const res = await safeFetchJson<YahooChartResponse>(fetcher, url);
    if (!res.ok) {
      lastError = `Yahoo Finance 連線失敗：${res.error}`;
      continue;
    }

    const firstResult = res.data?.chart?.result?.[0];
    if (!firstResult) {
      const desc = res.data?.chart?.error?.description;
      lastError = desc ? `Yahoo Finance 查無標的：${desc}` : 'Yahoo Finance 查無即時報價資料';
      continue;
    }

    const meta = firstResult.meta ?? {};
    const quoteSeries = firstResult.indicators?.quote?.[0];
    const opens = quoteSeries?.open ?? [];
    const highs = quoteSeries?.high ?? [];
    const lows = quoteSeries?.low ?? [];
    const closes = quoteSeries?.close ?? [];
    const timestamps = Array.isArray(firstResult.timestamp) ? firstResult.timestamp : [];

    let latestFromSeries: number | null = null;
    for (let i = closes.length - 1; i >= 0; i--) {
      const candidate = parsePositiveNumber(closes[i]);
      if (candidate !== null) {
        latestFromSeries = candidate;
        break;
      }
    }

    const latestPrice = parsePositiveNumber(meta.regularMarketPrice) ?? latestFromSeries;
    if (latestPrice === null) {
      lastError = 'Yahoo Finance 回傳即時價格無效';
      continue;
    }

    let openPrice = parsePositiveNumber(meta.regularMarketOpen);
    if (openPrice === null) {
      for (const raw of opens) {
        const parsed = parsePositiveNumber(raw);
        if (parsed !== null) {
          openPrice = parsed;
          break;
        }
      }
    }
    if (openPrice === null) {
      for (const raw of closes) {
        const parsed = parsePositiveNumber(raw);
        if (parsed !== null) {
          openPrice = parsed;
          break;
        }
      }
    }

    let highPrice = parsePositiveNumber(meta.regularMarketDayHigh);
    if (highPrice === null) {
      for (const raw of highs) {
        const parsed = parsePositiveNumber(raw);
        if (parsed !== null && (highPrice === null || parsed > highPrice)) {
          highPrice = parsed;
        }
      }
    }

    let lowPrice = parsePositiveNumber(meta.regularMarketDayLow);
    if (lowPrice === null) {
      for (const raw of lows) {
        const parsed = parsePositiveNumber(raw);
        if (parsed !== null && (lowPrice === null || parsed < lowPrice)) {
          lowPrice = parsed;
        }
      }
    }

    const previousClose =
      parsePositiveNumber(meta.chartPreviousClose) ?? parsePositiveNumber(meta.previousClose);

    const timezone =
      idxCfg?.timezone ||
      (isTwAsset
        ? 'Asia/Taipei'
        : typeof meta.exchangeTimezoneName === 'string' && meta.exchangeTimezoneName.trim()
          ? meta.exchangeTimezoneName.trim()
          : 'America/New_York');
    const lastTs =
      meta.regularMarketTime ?? (timestamps.length > 0 ? timestamps[timestamps.length - 1] : undefined);
    const asOfDate = unixSecondsToTaipeiDate(lastTs, today);
    const asOfTime =
      typeof lastTs === 'number' && Number.isFinite(lastTs) && lastTs > 0
        ? formatUnixTimeLabel(lastTs, timezone)
        : '';
    const currency =
      idxCfg?.currency ||
      (isTwAsset
        ? 'TWD'
        : typeof meta.currency === 'string' && meta.currency.trim()
          ? meta.currency.trim().toUpperCase()
          : 'USD');
    const rawName =
      idxCfg?.name ||
      (typeof meta.shortName === 'string' && meta.shortName.trim()) ||
      (typeof meta.longName === 'string' && meta.longName.trim()) ||
      '';

    const metrics = computeRealtimeMetrics({
      latestPrice,
      previousClose,
      highPrice,
      lowPrice,
    });

    return {
      ok: true,
      item: {
        symbol,
        ...(rawName ? { assetName: rawName } : {}),
        currency,
        asOfDate,
        asOfTime,
        openPrice,
        previousClose,
        highPrice,
        lowPrice,
        latestPrice,
        ...metrics,
        marketState: typeof meta.marketState === 'string' ? meta.marketState : 'REGULAR',
        source: 'Yahoo Finance',
      },
    };
  }

  return { ok: false, symbol, error: lastError };
}

export async function fetchRealtimeQuotesBatch(
  assets: RealtimeQuoteAssetInput[],
  options?: ProviderOptions
): Promise<RealtimeQuotesBatchResult> {
  if (!Array.isArray(assets) || assets.length === 0) {
    return { quotes: [], errors: [] };
  }

  const fetcher = options?.fetcher ?? fetch;
  const today = options?.today || getTaipeiToday();

  const normalizedAssets = assets.map((entry) => {
    const symbol = entry.symbol.trim();
    const idxCfg = getMarketIndexConfig(symbol);
    const assetType: MarketAssetType =
      entry.assetType ??
      (idxCfg ? 'index' : /^\d{4,6}[A-Z]?$/i.test(symbol) ? inferTwAssetType(symbol) : 'us_stock');
    return { symbol, assetType, idxCfg };
  });

  const resolvedMap = new Map<string, RealtimeQuoteItem>();
  const errorMap = new Map<string, string>();

  const twTargets = normalizedAssets.filter(
    (a) => a.idxCfg?.misExCh || a.assetType === 'tw_stock' || a.assetType === 'tw_etf'
  );
  const fundTargets = normalizedAssets.filter((a) => a.assetType === 'fund');
  const yahooTargets: Array<{ symbol: string; assetType: MarketAssetType }> = normalizedAssets
    .filter(
      (a) =>
        !a.idxCfg?.misExCh &&
        a.assetType !== 'tw_stock' &&
        a.assetType !== 'tw_etf' &&
        a.assetType !== 'fund'
    )
    .map((a) => ({ symbol: a.symbol, assetType: a.assetType }));

  if (twTargets.length > 0) {
    const tseItems = twTargets.map((t) => {
      if (t.idxCfg?.misExCh) {
        const matchCode = t.idxCfg.misExCh.replace(/^(tse|otc)_|\.tw$/gi, '').toUpperCase();
        return { symbol: t.symbol, exCh: t.idxCfg.misExCh, matchCode };
      }
      return { symbol: t.symbol, exCh: `tse_${t.symbol}.tw`, matchCode: t.symbol.toUpperCase() };
    });

    const tseMap = await fetchMisTwseBatchRealtimeDetails(fetcher, tseItems, 'TWSE', today);
    const missingForOtc = twTargets.filter(
      (t) => !t.idxCfg?.misExCh && !tseMap.has(t.symbol.toUpperCase())
    );

    const otcMap =
      missingForOtc.length > 0
        ? await fetchMisTwseBatchRealtimeDetails(
            fetcher,
            missingForOtc.map((t) => ({
              symbol: t.symbol,
              exCh: `otc_${t.symbol}.tw`,
              matchCode: t.symbol.toUpperCase(),
            })),
            'TPEx',
            today
          )
        : new Map<string, MisTwseRealtimeDetail>();

    for (const target of twTargets) {
      const key = target.symbol.toUpperCase();
      const misDetail = tseMap.get(key) ?? otcMap.get(key);
      if (misDetail) {
        const metrics = computeRealtimeMetrics({
          latestPrice: misDetail.price,
          previousClose: misDetail.previousClose,
          highPrice: misDetail.highPrice,
          lowPrice: misDetail.lowPrice,
        });
        const assetName = target.idxCfg?.name || misDetail.assetName;
        resolvedMap.set(key, {
          symbol: target.symbol,
          ...(assetName ? { assetName } : {}),
          currency: target.idxCfg?.currency || 'TWD',
          asOfDate: misDetail.date,
          asOfTime: misDetail.time,
          openPrice: misDetail.openPrice,
          previousClose: misDetail.previousClose,
          highPrice: misDetail.highPrice,
          lowPrice: misDetail.lowPrice,
          latestPrice: misDetail.price,
          ...metrics,
          marketState: 'REGULAR',
          source: misDetail.source,
        });
      } else {
        yahooTargets.push({ symbol: target.symbol, assetType: target.assetType });
      }
    }
  }

  if (yahooTargets.length > 0) {
    let nextIndex = 0;
    const workerCount = Math.min(REALTIME_YAHOO_CONCURRENCY, yahooTargets.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const current = nextIndex;
        nextIndex += 1;
        if (current >= yahooTargets.length) break;

        const target = yahooTargets[current];
        const key = target.symbol.toUpperCase();
        try {
          const res = await fetchYahooRealtimeSnapshot(fetcher, target.symbol, target.assetType, today);
          if (res.ok) {
            resolvedMap.set(key, res.item);
          } else {
            errorMap.set(key, res.error);
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err || '查詢即時報價失敗');
          errorMap.set(key, msg.slice(0, 160));
        }
      }
    });
    await Promise.all(workers);
  }

  for (const target of fundTargets) {
    const key = target.symbol.toUpperCase();
    const res = await fetchTaiwanFundNav(fetcher, target.symbol, 'TWD', today);
    if (res.ok) {
      resolvedMap.set(key, {
        symbol: target.symbol,
        ...(res.assetName ? { assetName: res.assetName } : {}),
        currency: res.currency,
        asOfDate: res.date,
        asOfTime: '',
        openPrice: null,
        previousClose: null,
        highPrice: null,
        lowPrice: null,
        latestPrice: res.price,
        amplitudePercent: null,
        changeAmount: null,
        changePercent: null,
        marketState: 'CLOSED',
        source: res.source,
      });
    } else {
      errorMap.set(key, res.error);
    }
  }

  const quotes: RealtimeQuoteItem[] = [];
  const errors: Array<{ symbol: string; error: string }> = [];

  for (const asset of normalizedAssets) {
    const key = asset.symbol.toUpperCase();
    const quote = resolvedMap.get(key);
    if (quote) {
      quotes.push(quote);
    } else {
      errors.push({
        symbol: asset.symbol,
        error: errorMap.get(key) || '查無即時報價資料',
      });
    }
  }

  return { quotes, errors };
}
