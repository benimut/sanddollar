/**
 * @file worker/market/kvDirectory.ts
 * @description Cloudflare KV 公開標的「代號-名稱對照表」快取與自動累積管理模組。
 *
 * 設計目標：
 * 1. 將公開代號-名稱對照表儲存於 Cloudflare KV 單一鍵值 `symbol_directory:v1`，極小化 KV 讀取與寫入次數。
 * 2. 內容整合：
 *    - 台股全市場掛牌對照表（TWSE + TPEx，由每日台股排程自動刷新）
 *    - 常見美股與美股 ETF 內建種子清單
 *    - 使用者查詢新美股或基金後由後端自動解析寫回的公開名稱
 * 3. 若 KV 尚未初始化，首次讀取時即時由上游抓台股清單併入種子並回寫 KV（無 KV 綁定環境安全降級）。
 */

import { isValidMarketSymbol } from './d1Store';
import {
  fetchTwSymbolDirectory,
  type MarketAssetType,
  type TwMarketExchange,
  type TwSymbolDirectoryEntry,
} from './providers';

/** 與 Cloudflare Workers KVNamespace 相容之最小結構介面 */
export interface KVNamespaceLike {
  get(key: string, type?: 'text' | 'json'): Promise<unknown>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

/** 公開代號-名稱對照表單一條目 */
export interface SymbolDirectoryEntry {
  symbol: string;
  name: string;
  assetType: MarketAssetType;
  market?: TwMarketExchange;
}

/** 儲存於 KV 之整體對照表 JSON 結構 */
export interface KvSymbolDirectoryPayload {
  updatedAt: string;
  items: SymbolDirectoryEntry[];
  /** 當日非必要合併寫入計數所屬之 UTC 日期（YYYY-MM-DD） */
  dailyMergeDate?: string;
  /** 當日非必要合併寫入累積次數 */
  dailyMergeWrites?: number;
}

/** KV 儲存鍵名 */
export const SYMBOL_DIRECTORY_KV_KEY = 'symbol_directory:v1';

/** KV 每日非必要合併寫入預設軟上限（對齊 Cloudflare KV 免費額度每日 UTC 00:00 重置） */
export const DEFAULT_DAILY_KV_MERGE_WRITE_LIMIT = 200;

/** UTC 日期格式（YYYY-MM-DD）檢核正規表示式 */
const UTC_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/** 單筆公開名稱最大字元長度 */
const MAX_SYMBOL_NAME_LENGTH = 80;

/** 常見美股與美股 ETF 內建種子對照表 */
export const DEFAULT_US_SYMBOL_SEEDS: readonly SymbolDirectoryEntry[] = [
  { symbol: 'AAPL', name: 'Apple Inc.', assetType: 'us_stock' },
  { symbol: 'MSFT', name: 'Microsoft Corporation', assetType: 'us_stock' },
  { symbol: 'NVDA', name: 'NVIDIA Corporation', assetType: 'us_stock' },
  { symbol: 'GOOGL', name: 'Alphabet Inc. (Class A)', assetType: 'us_stock' },
  { symbol: 'GOOG', name: 'Alphabet Inc. (Class C)', assetType: 'us_stock' },
  { symbol: 'AMZN', name: 'Amazon.com, Inc.', assetType: 'us_stock' },
  { symbol: 'META', name: 'Meta Platforms, Inc.', assetType: 'us_stock' },
  { symbol: 'TSLA', name: 'Tesla, Inc.', assetType: 'us_stock' },
  { symbol: 'AVGO', name: 'Broadcom Inc.', assetType: 'us_stock' },
  { symbol: 'TSM', name: 'TSMC ADR (台積電 ADR)', assetType: 'us_stock' },
  { symbol: 'BRK.B', name: 'Berkshire Hathaway Inc.', assetType: 'us_stock' },
  { symbol: 'JPM', name: 'JPMorgan Chase & Co.', assetType: 'us_stock' },
  { symbol: 'LLY', name: 'Eli Lilly and Company', assetType: 'us_stock' },
  { symbol: 'UNH', name: 'UnitedHealth Group Incorporated', assetType: 'us_stock' },
  { symbol: 'V', name: 'Visa Inc.', assetType: 'us_stock' },
  { symbol: 'MA', name: 'Mastercard Incorporated', assetType: 'us_stock' },
  { symbol: 'COST', name: 'Costco Wholesale Corporation', assetType: 'us_stock' },
  { symbol: 'NFLX', name: 'Netflix, Inc.', assetType: 'us_stock' },
  { symbol: 'AMD', name: 'Advanced Micro Devices, Inc.', assetType: 'us_stock' },
  { symbol: 'INTC', name: 'Intel Corporation', assetType: 'us_stock' },
  { symbol: 'QCOM', name: 'QUALCOMM Incorporated', assetType: 'us_stock' },
  { symbol: 'MU', name: 'Micron Technology, Inc.', assetType: 'us_stock' },
  { symbol: 'ORCL', name: 'Oracle Corporation', assetType: 'us_stock' },
  { symbol: 'CRM', name: 'Salesforce, Inc.', assetType: 'us_stock' },
  { symbol: 'PLTR', name: 'Palantir Technologies Inc.', assetType: 'us_stock' },
  { symbol: 'VOO', name: 'Vanguard S&P 500 ETF', assetType: 'us_etf' },
  { symbol: 'VTI', name: 'Vanguard Total Stock Market ETF', assetType: 'us_etf' },
  { symbol: 'VT', name: 'Vanguard Total World Stock ETF', assetType: 'us_etf' },
  { symbol: 'QQQ', name: 'Invesco QQQ Trust', assetType: 'us_etf' },
  { symbol: 'QQQM', name: 'Invesco NASDAQ 100 ETF', assetType: 'us_etf' },
  { symbol: 'SPY', name: 'SPDR S&P 500 ETF Trust', assetType: 'us_etf' },
  { symbol: 'IVV', name: 'iShares Core S&P 500 ETF', assetType: 'us_etf' },
  { symbol: 'SCHD', name: 'Schwab U.S. Dividend Equity ETF', assetType: 'us_etf' },
  { symbol: 'VGT', name: 'Vanguard Information Technology ETF', assetType: 'us_etf' },
  { symbol: 'SMH', name: 'VanEck Semiconductor ETF', assetType: 'us_etf' },
  { symbol: 'SOXX', name: 'iShares Semiconductor ETF', assetType: 'us_etf' },
  { symbol: 'BND', name: 'Vanguard Total Bond Market ETF', assetType: 'us_etf' },
  { symbol: 'BNDW', name: 'Vanguard Total World Bond ETF', assetType: 'us_etf' },
  { symbol: 'TLT', name: 'iShares 20+ Year Treasury Bond ETF', assetType: 'us_etf' },
  { symbol: 'SGOV', name: 'iShares 0-3 Month Treasury Bond ETF', assetType: 'us_etf' },
  { symbol: 'VWRA', name: 'Vanguard FTSE All-World UCITS ETF', assetType: 'us_etf' },
  { symbol: 'TWII', name: '台灣加權指數', assetType: 'index' },
  { symbol: 'DJI', name: '道瓊工業指數', assetType: 'index' },
  { symbol: 'GSPC', name: 'S&P 500 指數', assetType: 'index' },
  { symbol: 'IXIC', name: '那斯達克綜合指數', assetType: 'index' },
  { symbol: 'SOX', name: '費城半導體指數', assetType: 'index' },
  { symbol: 'N225', name: '日經 225 指數', assetType: 'index' },
  { symbol: 'KS11', name: '韓國 KOSPI 指數', assetType: 'index' },
];

/**
 * 驗證並清洗單筆對照表項目。
 */
function sanitizeDirectoryEntry(raw: unknown): SymbolDirectoryEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const symbol = typeof obj.symbol === 'string' ? obj.symbol.trim() : '';
  const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, MAX_SYMBOL_NAME_LENGTH) : '';
  const assetType = typeof obj.assetType === 'string' ? obj.assetType.trim() : '';
  if (!symbol || !name || !isValidMarketSymbol(symbol)) return null;
  if (
    assetType !== 'tw_stock' &&
    assetType !== 'tw_etf' &&
    assetType !== 'us_stock' &&
    assetType !== 'us_etf' &&
    assetType !== 'fund' &&
    assetType !== 'index'
  ) {
    return null;
  }

  const market =
    obj.market === 'TWSE' || obj.market === 'TPEx' ? obj.market : undefined;

  return {
    symbol,
    name,
    assetType,
    ...(market ? { market } : {}),
  };
}

/**
 * 從 KV 讀取原始對照表酬載（JSON 解析失敗時安全回傳 null）。
 */
async function readRawDirectoryFromKv(
  kv?: KVNamespaceLike
): Promise<KvSymbolDirectoryPayload | null> {
  if (!kv) return null;
  try {
    const raw = await kv.get(SYMBOL_DIRECTORY_KV_KEY, 'json');
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as {
      updatedAt?: unknown;
      items?: unknown;
      dailyMergeDate?: unknown;
      dailyMergeWrites?: unknown;
    };
    if (!Array.isArray(obj.items)) return null;
    const items: SymbolDirectoryEntry[] = [];
    for (const entry of obj.items) {
      const cleaned = sanitizeDirectoryEntry(entry);
      if (cleaned) items.push(cleaned);
    }
    if (items.length === 0) return null;

    const dailyMergeDate =
      typeof obj.dailyMergeDate === 'string' && UTC_DATE_REGEX.test(obj.dailyMergeDate)
        ? obj.dailyMergeDate
        : undefined;
    const dailyMergeWrites =
      typeof obj.dailyMergeWrites === 'number' &&
      Number.isSafeInteger(obj.dailyMergeWrites) &&
      obj.dailyMergeWrites >= 0
        ? obj.dailyMergeWrites
        : undefined;

    return {
      updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
      items,
      ...(dailyMergeDate !== undefined ? { dailyMergeDate } : {}),
      ...(dailyMergeWrites !== undefined ? { dailyMergeWrites } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 解析有效的每日 KV 合併寫入軟上限（僅接受正整數，缺省或非法時退回預設值 200）。
 */
function resolveDailyKvMergeWriteLimit(rawLimit?: number): number {
  if (typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit) && rawLimit > 0) {
    return rawLimit;
  }
  return DEFAULT_DAILY_KV_MERGE_WRITE_LIMIT;
}

/**
 * 若既有 KV 酬載之合併寫入計數屬於同一個 UTC 日期，回傳需保留之計數欄位，避免排程刷新將其歸零。
 */
function pickPreservedDailyMergeQuota(
  existingKv: KvSymbolDirectoryPayload | null,
  nowIso: string
): Pick<KvSymbolDirectoryPayload, 'dailyMergeDate' | 'dailyMergeWrites'> {
  const today = nowIso.slice(0, 10);
  if (
    existingKv?.dailyMergeDate === today &&
    existingKv.dailyMergeWrites !== undefined &&
    Number.isSafeInteger(existingKv.dailyMergeWrites) &&
    existingKv.dailyMergeWrites >= 0
  ) {
    return {
      dailyMergeDate: existingKv.dailyMergeDate,
      dailyMergeWrites: existingKv.dailyMergeWrites,
    };
  }
  return {};
}

/**
 * 合併多組對照表清單（保留順序並以後者覆寫前者相同大寫代碼的條目）。
 */
function mergeDirectoryEntries(
  baseEntries: readonly SymbolDirectoryEntry[],
  overrideEntries: readonly SymbolDirectoryEntry[]
): SymbolDirectoryEntry[] {
  const map = new Map<string, SymbolDirectoryEntry>();
  for (const item of baseEntries) {
    map.set(item.symbol.toUpperCase(), item);
  }
  for (const item of overrideEntries) {
    map.set(item.symbol.toUpperCase(), item);
  }
  return Array.from(map.values());
}

/**
 * 讀取公開「代號-名稱對照表」（優先命中 Cloudflare KV，未命中時冷啟動建立）。
 */
export async function getSymbolDirectoryFromKv(
  kv?: KVNamespaceLike,
  options?: { fetcher?: typeof fetch; forceRefresh?: boolean }
): Promise<{
  items: SymbolDirectoryEntry[];
  updatedAt: string;
  errors: string[];
  fromKv: boolean;
}> {
  if (!options?.forceRefresh) {
    const cached = await readRawDirectoryFromKv(kv);
    if (cached) {
      const merged = mergeDirectoryEntries(DEFAULT_US_SYMBOL_SEEDS, cached.items);
      return {
        items: merged,
        updatedAt: cached.updatedAt,
        errors: [],
        fromKv: true,
      };
    }
  }

  // KV 尚未初始化或強制更新：即時抓取台股清單並結合既有 KV 非台股項目與美股種子
  const existingKv = await readRawDirectoryFromKv(kv);
  const existingNonTw = (existingKv?.items ?? []).filter(
    (it) => it.assetType !== 'tw_stock' && it.assetType !== 'tw_etf'
  );

  const twRes = await fetchTwSymbolDirectory({ fetcher: options?.fetcher });
  const nowIso = new Date().toISOString();

  const twEntries: SymbolDirectoryEntry[] = twRes.items.map((it) => ({
    symbol: it.symbol,
    name: it.name,
    assetType: it.assetType,
    market: it.market,
  }));

  const merged = mergeDirectoryEntries(
    [...DEFAULT_US_SYMBOL_SEEDS, ...existingNonTw],
    twEntries
  );

  const bothMarketsSucceeded =
    twRes.sources.includes('TWSE') &&
    twRes.sources.includes('TPEx') &&
    twRes.errors.length === 0;

  if (kv && twEntries.length > 0 && bothMarketsSucceeded) {
    try {
      const payload: KvSymbolDirectoryPayload = {
        updatedAt: nowIso,
        items: merged,
        ...pickPreservedDailyMergeQuota(existingKv, nowIso),
      };
      await kv.put(SYMBOL_DIRECTORY_KV_KEY, JSON.stringify(payload));
    } catch {
      // KV 寫入失敗不阻斷 API 回應
    }
  }

  return {
    items: merged,
    updatedAt: nowIso,
    errors: twRes.errors,
    fromKv: false,
  };
}

/**
 * 由每日台股 Cron 呼叫：更新 KV 內的台股（TWSE + TPEx）對照表，同時完整保留已累積之美股／基金名稱。
 */
export async function refreshTwSymbolsInKv(
  kv: KVNamespaceLike | undefined,
  twItems: readonly TwSymbolDirectoryEntry[],
  nowIso = new Date().toISOString()
): Promise<boolean> {
  if (!kv || twItems.length === 0) return false;

  try {
    const existingKv = await readRawDirectoryFromKv(kv);
    const existingNonTw = (existingKv?.items ?? []).filter(
      (it) => it.assetType !== 'tw_stock' && it.assetType !== 'tw_etf'
    );

    const twEntries: SymbolDirectoryEntry[] = twItems.map((it) => ({
      symbol: it.symbol,
      name: it.name,
      assetType: it.assetType,
      market: it.market,
    }));

    const merged = mergeDirectoryEntries(
      [...DEFAULT_US_SYMBOL_SEEDS, ...existingNonTw],
      twEntries
    );

    const payload: KvSymbolDirectoryPayload = {
      updatedAt: nowIso,
      items: merged,
      ...pickPreservedDailyMergeQuota(existingKv, nowIso),
    };
    await kv.put(SYMBOL_DIRECTORY_KV_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

/**
 * 將報價流程新取得的公開標的名稱（如美股／ETF／基金）累積寫入 KV；
 * 僅在確實有新增或補齊名稱且未達當日（UTC）寫入軟上限時才執行 `kv.put`，節省 KV 每日寫入額度。
 */
export async function mergeDiscoveredSymbolsIntoKv(
  kv: KVNamespaceLike | undefined,
  discovered: ReadonlyArray<{
    symbol: string;
    name: string;
    assetType: MarketAssetType;
    market?: TwMarketExchange;
  }>,
  nowIso = new Date().toISOString(),
  options?: { dailyWriteLimit?: number }
): Promise<boolean> {
  if (!kv || discovered.length === 0) return false;

  const validDiscovered: SymbolDirectoryEntry[] = [];
  for (const item of discovered) {
    const cleaned = sanitizeDirectoryEntry(item);
    if (cleaned) validDiscovered.push(cleaned);
  }
  if (validDiscovered.length === 0) return false;

  try {
    const existingKv = await readRawDirectoryFromKv(kv);
    const today = nowIso.slice(0, 10);
    const limit = resolveDailyKvMergeWriteLimit(options?.dailyWriteLimit);
    const sameDay = existingKv?.dailyMergeDate === today;
    const currentWrites =
      sameDay && existingKv?.dailyMergeWrites !== undefined ? existingKv.dailyMergeWrites : 0;

    if (sameDay && currentWrites >= limit) {
      return false;
    }

    const baseItems = existingKv?.items ?? [...DEFAULT_US_SYMBOL_SEEDS];
    const existingMap = new Map<string, SymbolDirectoryEntry>(
      baseItems.map((it) => [it.symbol.toUpperCase(), it])
    );

    let hasChange = false;
    for (const entry of validDiscovered) {
      const key = entry.symbol.toUpperCase();
      const prev = existingMap.get(key);
      if (!prev || (!prev.name && entry.name)) {
        existingMap.set(key, entry);
        hasChange = true;
      }
    }

    if (!hasChange) {
      return false;
    }

    const payload: KvSymbolDirectoryPayload = {
      updatedAt: nowIso,
      items: Array.from(existingMap.values()),
      dailyMergeDate: today,
      dailyMergeWrites: sameDay ? currentWrites + 1 : 1,
    };
    await kv.put(SYMBOL_DIRECTORY_KV_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}
