/**
 * @file marketApi.ts
 * @description Sand Dollar 公開市場行情與匯率 API 用戶端服務
 *
 * 核心職責：
 * 1. syncHeldMarketQuotes：自本機投資帳務提取目前持有標的與外幣，呼叫 POST /api/market/quotes 同步最新報價與匯率並寫入本機快照。
 * 2. fetchMarketHistory：呼叫 POST /api/market/history 補抓區間歷史收盤價與匯率並寫入本機快照。
 * 3. fetchTrackedAssets / updateTrackedAsset：查詢與調整 Cloudflare + Supabase 自動排程追蹤清單設定（僅支援 isActive 與 providerHint 切換）。
 * 4. 複用 cloudflareApi.ts 分級錯誤分類，於離線、未登入、HTTP 429 免費額度上限或伺服器異常時優雅降級，絕不拋出未捕捉例外阻斷主流程。
 */

import {
  classifyCloudflareJsonResponse,
  CLOUDFLARE_NETWORK_ERROR_MESSAGE,
  isBrowserOffline,
} from '@/utils/cloudflareApi';
import {
  applyMarketFullBackup,
  applyMarketIncrementalBackup,
  getInvestmentAccounts,
  getInvestmentEvents,
  getMarketSyncMetadata,
  investmentDb,
  saveMarketSyncMetadata,
  upsertFxSnapshot,
  upsertPriceSnapshot,
  type InvestmentDatabase,
} from '@/db/investmentDb';
import { LEDGER_EPSILON, replayLedger } from '@/investment/engine/ledgerEngine';
import type {
  InvestmentAssetType,
  MarketBackupResponseDto,
  MarketSyncMetadata,
  MarketSyncStatusDto,
} from '@/types/investment';

/** 行情 API 執行狀態分類 */
export type MarketApiStatusKind =
  | 'ok'
  | 'offline'
  | 'auth_required'
  | 'rate_limited'
  | 'server_error'
  | 'client_error'
  | 'network_error';

/** 傳送至 /api/market/quotes 之單一標的資訊 */
export interface MarketQuoteAssetInput {
  symbol: string;
  assetName: string;
  assetType: InvestmentAssetType;
  currency: string;
}

/** 後端回傳之單筆股價／淨值報價 */
export interface MarketQuotePriceItem {
  symbol: string;
  date: string;
  price: number;
  currency: string;
  source: string;
}

/** 後端回傳之單筆外幣對台幣匯率 */
export interface MarketQuoteFxItem {
  baseCurrency: string;
  quoteCurrency: string;
  date: string;
  rate: number;
  source: string;
}

/** 單一標的或幣別於行情抓取時產生的非阻斷錯誤 */
export interface MarketQuoteErrorItem {
  symbol?: string;
  baseCurrency?: string;
  error: string;
}

/** 公開行情追蹤清單項目（camelCase，對應後端 TrackedAssetDto） */
export interface TrackedAssetItem {
  symbol: string;
  assetName: string;
  assetType: string;
  currency: string;
  providerHint: 'auto' | 'manual_only' | string;
  lastSource: string;
  isActive: boolean;
  lastFetchedDate: string | null;
  lastError: string | null;
  updatedAt: string;
}

/** syncHeldMarketQuotes 呼叫選項 */
export interface SyncHeldMarketQuotesOptions {
  /** 指定欲同步之持倉標的（未傳入時自動從本機持倉重放提取） */
  assets?: MarketQuoteAssetInput[];
  /** 指定欲同步之外幣幣別（未傳入時自動從本機外幣池與外幣持倉提取） */
  currencies?: string[];
  /** 選填資料庫實例，預設使用 investmentDb */
  dbInstance?: InvestmentDatabase;
  /** 選填 fetch 實作（供測試注入） */
  fetcher?: typeof fetch;
}

/** syncHeldMarketQuotes 回傳結果 */
export interface SyncHeldMarketQuotesResult {
  ok: boolean;
  statusKind: MarketApiStatusKind;
  message: string;
  prices: MarketQuotePriceItem[];
  fx: MarketQuoteFxItem[];
  errors: MarketQuoteErrorItem[];
}

/** fetchMarketHistory 呼叫選項 */
export interface FetchMarketHistoryOptions {
  symbols?: string[];
  currencies?: string[];
  startDate?: string;
  endDate?: string;
  dbInstance?: InvestmentDatabase;
  fetcher?: typeof fetch;
}

/** fetchMarketHistory 回傳結果 */
export interface FetchMarketHistoryResult {
  ok: boolean;
  statusKind: MarketApiStatusKind;
  message: string;
  prices: MarketQuotePriceItem[];
  fx: MarketQuoteFxItem[];
}

/** fetchTrackedAssets 回傳結果 */
export interface FetchTrackedAssetsResult {
  ok: boolean;
  statusKind: MarketApiStatusKind;
  message: string;
  items: TrackedAssetItem[];
}

/** updateTrackedAsset 更新欄位 */
export interface UpdateTrackedAssetPatch {
  isActive?: boolean;
  providerHint?: 'auto' | 'manual_only';
}

/** updateTrackedAsset 回傳結果 */
export interface UpdateTrackedAssetResult {
  ok: boolean;
  statusKind: MarketApiStatusKind;
  message: string;
  item: TrackedAssetItem | null;
}

/** 離線狀態統一友善提示 */
const MARKET_OFFLINE_MESSAGE =
  '目前處於離線狀態，無法連線至公開行情服務，將持續顯示本機快取資料。';

/** 未認證／授權過期統一友善提示 */
const MARKET_AUTH_REQUIRED_MESSAGE =
  '尚未通過 Cloudflare Access 登入或授權已過期，請重新登入後再同步最新公開行情。';

/**
 * 內部共用 HTTP JSON 請求包裝函式，統一處理離線檢查、Cloudflare 回應分級與例外捕捉
 */
async function requestMarketJson<T>(
  url: string,
  options: {
    method: 'GET' | 'POST' | 'PATCH';
    body?: unknown;
    fetcher?: typeof fetch;
  },
): Promise<
  | { ok: true; statusKind: 'ok'; data: T }
  | { ok: false; statusKind: Exclude<MarketApiStatusKind, 'ok'>; message: string }
> {
  if (isBrowserOffline()) {
    return {
      ok: false,
      statusKind: 'offline',
      message: MARKET_OFFLINE_MESSAGE,
    };
  }

  const activeFetch = options.fetcher ?? globalThis.fetch;
  if (typeof activeFetch !== 'function') {
    return {
      ok: false,
      statusKind: 'network_error',
      message: CLOUDFLARE_NETWORK_ERROR_MESSAGE,
    };
  }

  try {
    const init: RequestInit = {
      method: options.method,
    };
    if (options.body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(options.body);
    }

    const response = await activeFetch(url, init);
    const classified = await classifyCloudflareJsonResponse<T>(response);

    if (classified.kind === 'ok') {
      return {
        ok: true,
        statusKind: 'ok',
        data: classified.data,
      };
    }

    if (classified.kind === 'auth_required') {
      return {
        ok: false,
        statusKind: 'auth_required',
        message: MARKET_AUTH_REQUIRED_MESSAGE,
      };
    }

    return {
      ok: false,
      statusKind: classified.kind,
      message: classified.message,
    };
  } catch {
    return {
      ok: false,
      statusKind: 'network_error',
      message: CLOUDFLARE_NETWORK_ERROR_MESSAGE,
    };
  }
}

/**
 * 將後端回傳之股價與匯率陣列寫入本機 IndexedDB 快照表
 */
async function persistMarketSnapshots(
  prices: MarketQuotePriceItem[],
  fx: MarketQuoteFxItem[],
  dbInstance: InvestmentDatabase,
): Promise<void> {
  const now = Date.now();

  for (const p of prices) {
    if (!p.symbol || !p.date || !Number.isFinite(p.price) || p.price <= 0) continue;
    await upsertPriceSnapshot(
      {
        symbol: p.symbol,
        date: p.date,
        price: p.price,
        currency: p.currency || 'TWD',
        source: p.source || '公開行情',
        updatedAt: now,
      },
      dbInstance,
    );
  }

  for (const f of fx) {
    if (
      !f.baseCurrency ||
      !f.quoteCurrency ||
      !f.date ||
      !Number.isFinite(f.rate) ||
      f.rate <= 0
    ) {
      continue;
    }
    await upsertFxSnapshot(
      {
        baseCurrency: f.baseCurrency,
        quoteCurrency: f.quoteCurrency,
        date: f.date,
        rate: f.rate,
        source: f.source || '公開匯率',
        updatedAt: now,
      },
      dbInstance,
    );
  }
}

/**
 * 正規化幣別代碼清單：大寫、去重並自動排除基礎幣別 TWD
 */
function normalizeForeignCurrencies(raw: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const item of raw) {
    const code = item.trim().toUpperCase();
    if (!code || code === 'TWD' || seen.has(code)) continue;
    seen.add(code);
    result.push(code);
  }

  return result;
}

/**
 * 自本機帳務重放自動提取目前仍持有之標的清單（排除已清倉標的）與非 TWD 外幣清單
 */
export async function extractHeldAssetsAndCurrencies(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<{
  assets: MarketQuoteAssetInput[];
  currencies: string[];
}> {
  const [accounts, events] = await Promise.all([
    getInvestmentAccounts(dbInstance),
    getInvestmentEvents(dbInstance),
  ]);

  const replay = replayLedger(accounts, events);
  const assetMap = new Map<string, MarketQuoteAssetInput>();
  const currencySet = new Set<string>();

  for (const holding of replay.holdings) {
    if (holding.totalQuantity <= LEDGER_EPSILON) continue;
    const symbol = holding.symbol.trim();
    if (!symbol) continue;

    if (!assetMap.has(symbol)) {
      const currency = (holding.currency || 'TWD').trim().toUpperCase();
      const fallbackType: InvestmentAssetType =
        currency === 'USD' ? 'us_stock' : 'tw_stock';
      assetMap.set(symbol, {
        symbol,
        assetName: holding.assetName?.trim() || symbol,
        assetType: holding.assetType || fallbackType,
        currency,
      });
    }

    if (holding.currency && holding.currency.trim().toUpperCase() !== 'TWD') {
      currencySet.add(holding.currency.trim().toUpperCase());
    }
  }

  for (const accState of Object.values(replay.accountStates)) {
    for (const pool of Object.values(accState.cashPools)) {
      const code = pool.currency.trim().toUpperCase();
      // 外幣池即使為負餘額仍須同步最新匯率，以便正確折算負現金約當台幣價值
      if (code && code !== 'TWD' && Math.abs(pool.balance) > LEDGER_EPSILON) {
        currencySet.add(code);
      }
    }
  }

  return {
    assets: Array.from(assetMap.values()),
    currencies: Array.from(currencySet),
  };
}

/**
 * 同步目前持有標的與外幣之最新公開報價與匯率至本機快照
 *
 * - 未傳入 assets 或 currencies 時，自動從本機帳務重放提取目前未清倉持倉與非 TWD 外幣。
 * - 若無任何持有標的且無外幣需求，安全回傳空成功結果且不發送網路請求。
 */
export async function syncHeldMarketQuotes(
  options: SyncHeldMarketQuotesOptions = {},
): Promise<SyncHeldMarketQuotesResult> {
  const dbInstance = options.dbInstance ?? investmentDb;

  let assets = options.assets;
  let currencies = options.currencies;

  if (assets === undefined || currencies === undefined) {
    const extracted = await extractHeldAssetsAndCurrencies(dbInstance);
    if (assets === undefined) assets = extracted.assets;
    if (currencies === undefined) currencies = extracted.currencies;
  }

  const normalizedCurrencies = normalizeForeignCurrencies(currencies);
  const sanitizedAssets = assets.filter((a) => Boolean(a.symbol?.trim()));

  if (sanitizedAssets.length === 0 && normalizedCurrencies.length === 0) {
    return {
      ok: true,
      statusKind: 'ok',
      message: '',
      prices: [],
      fx: [],
      errors: [],
    };
  }

  const res = await requestMarketJson<{
    prices?: MarketQuotePriceItem[];
    fx?: MarketQuoteFxItem[];
    errors?: MarketQuoteErrorItem[];
  }>('/api/market/quotes', {
    method: 'POST',
    body: {
      assets: sanitizedAssets,
      currencies: normalizedCurrencies,
    },
    fetcher: options.fetcher,
  });

  if (!res.ok) {
    return {
      ok: false,
      statusKind: res.statusKind,
      message: res.message,
      prices: [],
      fx: [],
      errors: [],
    };
  }

  const prices = Array.isArray(res.data?.prices) ? res.data.prices : [];
  const fx = Array.isArray(res.data?.fx) ? res.data.fx : [];
  const errors = Array.isArray(res.data?.errors) ? res.data.errors : [];

  await persistMarketSnapshots(prices, fx, dbInstance);

  return {
    ok: true,
    statusKind: 'ok',
    message: '',
    prices,
    fx,
    errors,
  };
}

/**
 * 查詢指定標的與幣別區間之每日歷史行情與匯率並寫入本機快照
 */
export async function fetchMarketHistory(
  options: FetchMarketHistoryOptions,
): Promise<FetchMarketHistoryResult> {
  const dbInstance = options.dbInstance ?? investmentDb;
  const symbols = Array.from(
    new Set((options.symbols ?? []).map((s) => s.trim()).filter(Boolean)),
  );
  const currencies = normalizeForeignCurrencies(options.currencies ?? []);

  if (symbols.length === 0 && currencies.length === 0) {
    return {
      ok: true,
      statusKind: 'ok',
      message: '',
      prices: [],
      fx: [],
    };
  }

  const res = await requestMarketJson<{
    prices?: MarketQuotePriceItem[];
    fx?: MarketQuoteFxItem[];
  }>('/api/market/history', {
    method: 'POST',
    body: {
      symbols,
      currencies,
      ...(options.startDate ? { startDate: options.startDate } : {}),
      ...(options.endDate ? { endDate: options.endDate } : {}),
    },
    fetcher: options.fetcher,
  });

  if (!res.ok) {
    return {
      ok: false,
      statusKind: res.statusKind,
      message: res.message,
      prices: [],
      fx: [],
    };
  }

  const prices = Array.isArray(res.data?.prices) ? res.data.prices : [];
  const fx = Array.isArray(res.data?.fx) ? res.data.fx : [];

  await persistMarketSnapshots(prices, fx, dbInstance);

  return {
    ok: true,
    statusKind: 'ok',
    message: '',
    prices,
    fx,
  };
}

/**
 * 查詢已由持倉自動登記的公開行情追蹤清單（GET /api/market/tracked）
 */
export async function fetchTrackedAssets(
  options: { fetcher?: typeof fetch } = {},
): Promise<FetchTrackedAssetsResult> {
  const res = await requestMarketJson<{ items?: TrackedAssetItem[] }>('/api/market/tracked', {
    method: 'GET',
    fetcher: options.fetcher,
  });

  if (!res.ok) {
    return {
      ok: false,
      statusKind: res.statusKind,
      message: res.message,
      items: [],
    };
  }

  return {
    ok: true,
    statusKind: 'ok',
    message: '',
    items: Array.isArray(res.data?.items) ? res.data.items : [],
  };
}

/**
 * 更新單一追蹤標的設定（僅支援 isActive 與 providerHint 切換）
 */
export async function updateTrackedAsset(
  symbol: string,
  patch: UpdateTrackedAssetPatch,
  options: { fetcher?: typeof fetch } = {},
): Promise<UpdateTrackedAssetResult> {
  const trimmedSymbol = symbol.trim();
  if (!trimmedSymbol) {
    return {
      ok: false,
      statusKind: 'client_error',
      message: '標的代碼不可為空',
      item: null,
    };
  }

  const encodedSymbol = encodeURIComponent(trimmedSymbol);
  const res = await requestMarketJson<{ item?: TrackedAssetItem }>(
    `/api/market/tracked/${encodedSymbol}`,
    {
      method: 'PATCH',
      body: patch,
      fetcher: options.fetcher,
    },
  );

  if (!res.ok) {
    return {
      ok: false,
      statusKind: res.statusKind,
      message: res.message,
      item: null,
    };
  }

  return {
    ok: true,
    statusKind: 'ok',
    message: '',
    item: res.data?.item ?? null,
  };
}

/** 備份同步結果模式 */
export type MarketBackupSyncMode = 'up_to_date' | 'incremental' | 'full' | 'skipped';

/** 備份同步檢查回傳結果 */
export interface MarketBackupSyncResult {
  ok: boolean;
  statusKind: MarketApiStatusKind;
  mode: MarketBackupSyncMode;
  message: string;
  syncedPricesCount: number;
  syncedFxCount: number;
  syncedTrackedCount: number;
}

/**
 * 將後端備份 DTO 轉換為本機 IndexedDB 格式並執行完整或增量寫入
 */
async function persistMarketBackupPayload(
  backup: MarketBackupResponseDto,
  mode: 'full' | 'incremental',
  dbInstance: InvestmentDatabase,
  checkedAt: number,
): Promise<void> {
  const now = Date.now();
  const prices = (Array.isArray(backup.prices) ? backup.prices : []).map((p) => ({
    symbol: p.symbol,
    date: p.date,
    price: p.price,
    currency: p.currency,
    source: p.source,
    updatedAt: p.updatedAt ? Date.parse(p.updatedAt) || now : now,
  }));
  const fx = (Array.isArray(backup.fx) ? backup.fx : []).map((f) => ({
    baseCurrency: f.baseCurrency,
    quoteCurrency: f.quoteCurrency,
    date: f.date,
    rate: f.rate,
    source: f.source,
    updatedAt: f.updatedAt ? Date.parse(f.updatedAt) || now : now,
  }));
  const trackedAssets = Array.isArray(backup.trackedAssets) ? backup.trackedAssets : [];

  const metadata: MarketSyncMetadata = {
    key: 'market_backup',
    trackedUpdatedAt: backup.status?.trackedUpdatedAt ?? null,
    pricesUpdatedAt: backup.status?.pricesUpdatedAt ?? null,
    fxUpdatedAt: backup.status?.fxUpdatedAt ?? null,
    trackedCount: backup.status?.trackedCount ?? trackedAssets.length,
    pricesCount: backup.status?.pricesCount ?? prices.length,
    fxCount: backup.status?.fxCount ?? fx.length,
    lastCheckedAt: checkedAt,
    lastSyncedAt: now,
  };

  if (mode === 'full') {
    await applyMarketFullBackup({ trackedAssets, prices, fx, metadata }, dbInstance);
  } else {
    await applyMarketIncrementalBackup({ trackedAssets, prices, fx, metadata }, dbInstance);
  }
}

/**
 * 開 App 輕量檢查與最小化備份同步：
 * 1. 先呼叫極小化的 GET /api/market/sync-status 比對全域最新 updated_at 與筆數（間接維持 Supabase 7 天活躍）。
 * 2. 若本機與遠端完全一致，則不呼叫 /api/market/backup，零價格資料傳輸。
 * 3. 若本機尚未備份或遠端筆數減少，則執行全量同步；若遠端有新增／更新，則以 since 執行增量同步。
 */
export async function checkAndSyncMarketBackup(
  options: { dbInstance?: InvestmentDatabase; fetcher?: typeof fetch } = {},
): Promise<MarketBackupSyncResult> {
  const dbInstance = options.dbInstance ?? investmentDb;
  const checkedAt = Date.now();

  const statusRes = await requestMarketJson<MarketSyncStatusDto>('/api/market/sync-status', {
    method: 'GET',
    fetcher: options.fetcher,
  });

  if (!statusRes.ok) {
    return {
      ok: false,
      statusKind: statusRes.statusKind,
      mode: 'skipped',
      message: statusRes.message,
      syncedPricesCount: 0,
      syncedFxCount: 0,
      syncedTrackedCount: 0,
    };
  }
  if (!statusRes.data) {
    return {
      ok: false,
      statusKind: 'server_error',
      mode: 'skipped',
      message: '伺服器未回傳有效同步狀態',
      syncedPricesCount: 0,
      syncedFxCount: 0,
      syncedTrackedCount: 0,
    };
  }

  const remote = statusRes.data;
  const localMeta = await getMarketSyncMetadata(dbInstance);

  const isUpToDate =
    localMeta !== null &&
    localMeta.trackedUpdatedAt === remote.trackedUpdatedAt &&
    localMeta.trackedCount === remote.trackedCount &&
    localMeta.pricesUpdatedAt === remote.pricesUpdatedAt &&
    localMeta.pricesCount === remote.pricesCount &&
    localMeta.fxUpdatedAt === remote.fxUpdatedAt &&
    localMeta.fxCount === remote.fxCount;

  if (isUpToDate && localMeta) {
    await saveMarketSyncMetadata({ ...localMeta, lastCheckedAt: checkedAt }, dbInstance);
    return {
      ok: true,
      statusKind: 'ok',
      mode: 'up_to_date',
      message: '本機行情備份已是最新狀態',
      syncedPricesCount: 0,
      syncedFxCount: 0,
      syncedTrackedCount: 0,
    };
  }

  const needFullSync =
    !localMeta ||
    remote.trackedCount < localMeta.trackedCount ||
    remote.pricesCount < localMeta.pricesCount ||
    remote.fxCount < localMeta.fxCount;

  const queryParams = new URLSearchParams();
  if (!needFullSync && localMeta) {
    if (
      localMeta.trackedUpdatedAt === remote.trackedUpdatedAt &&
      localMeta.trackedCount === remote.trackedCount
    ) {
      queryParams.set('skipTracked', '1');
    } else if (localMeta.trackedUpdatedAt) {
      queryParams.set('sinceTracked', localMeta.trackedUpdatedAt);
    }

    if (
      localMeta.pricesUpdatedAt === remote.pricesUpdatedAt &&
      localMeta.pricesCount === remote.pricesCount
    ) {
      queryParams.set('skipPrices', '1');
    } else if (localMeta.pricesUpdatedAt) {
      queryParams.set('sincePrices', localMeta.pricesUpdatedAt);
    }

    if (
      localMeta.fxUpdatedAt === remote.fxUpdatedAt &&
      localMeta.fxCount === remote.fxCount
    ) {
      queryParams.set('skipFx', '1');
    } else if (localMeta.fxUpdatedAt) {
      queryParams.set('sinceFx', localMeta.fxUpdatedAt);
    }
  }

  const queryStr = queryParams.toString();
  const backupUrl = queryStr ? `/api/market/backup?${queryStr}` : '/api/market/backup';
  const backupRes = await requestMarketJson<MarketBackupResponseDto>(backupUrl, {
    method: 'GET',
    fetcher: options.fetcher,
  });

  if (!backupRes.ok) {
    return {
      ok: false,
      statusKind: backupRes.statusKind,
      mode: 'skipped',
      message: backupRes.message,
      syncedPricesCount: 0,
      syncedFxCount: 0,
      syncedTrackedCount: 0,
    };
  }
  if (!backupRes.data) {
    return {
      ok: false,
      statusKind: 'server_error',
      mode: 'skipped',
      message: '伺服器未回傳有效備份資料',
      syncedPricesCount: 0,
      syncedFxCount: 0,
      syncedTrackedCount: 0,
    };
  }

  const syncMode: 'full' | 'incremental' = needFullSync ? 'full' : 'incremental';
  await persistMarketBackupPayload(backupRes.data, syncMode, dbInstance, checkedAt);

  return {
    ok: true,
    statusKind: 'ok',
    mode: syncMode,
    message: syncMode === 'full' ? '已完成 Supabase 完整行情備份' : '已增量同步最新 Supabase 行情',
    syncedPricesCount: backupRes.data.prices?.length ?? 0,
    syncedFxCount: backupRes.data.fx?.length ?? 0,
    syncedTrackedCount: backupRes.data.trackedAssets?.length ?? 0,
  };
}

/**
 * 強制拉取 Supabase 完整行情備份並覆寫本機遠端快取（保留本機手動改價紀錄）
 */
export async function forceFullMarketBackup(
  options: { dbInstance?: InvestmentDatabase; fetcher?: typeof fetch } = {},
): Promise<MarketBackupSyncResult> {
  const dbInstance = options.dbInstance ?? investmentDb;
  const checkedAt = Date.now();

  const backupRes = await requestMarketJson<MarketBackupResponseDto>('/api/market/backup', {
    method: 'GET',
    fetcher: options.fetcher,
  });

  if (!backupRes.ok) {
    return {
      ok: false,
      statusKind: backupRes.statusKind,
      mode: 'skipped',
      message: backupRes.message,
      syncedPricesCount: 0,
      syncedFxCount: 0,
      syncedTrackedCount: 0,
    };
  }
  if (!backupRes.data) {
    return {
      ok: false,
      statusKind: 'server_error',
      mode: 'skipped',
      message: '伺服器未回傳有效備份資料',
      syncedPricesCount: 0,
      syncedFxCount: 0,
      syncedTrackedCount: 0,
    };
  }

  await persistMarketBackupPayload(backupRes.data, 'full', dbInstance, checkedAt);

  return {
    ok: true,
    statusKind: 'ok',
    mode: 'full',
    message: '已完成 Supabase 完整行情備份',
    syncedPricesCount: backupRes.data.prices?.length ?? 0,
    syncedFxCount: backupRes.data.fx?.length ?? 0,
    syncedTrackedCount: backupRes.data.trackedAssets?.length ?? 0,
  };
}

