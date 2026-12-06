/**
 * @file investmentDb.ts
 * @description Sanddollar 獨立投資模組 IndexedDB 資料庫服務
 * 基於 Dexie.js 建立獨立之 SandDollarInvestmentDB，與日常收支資料庫 MobileExpenseTrackerDB 完全隔離。
 * 提供投資帳戶、投資事件、市場收盤價快照與匯率快照之 CRUD、Upsert 與區間查詢。
 */

import Dexie, { type Table } from 'dexie';
import { naturalCompare } from '@/utils/sort';
import type {
  InvestmentAccount,
  InvestmentEvent,
  InvestmentSymbolRecord,
  MarketPriceSnapshot,
  MarketFxSnapshot,
  TrackedAssetCacheRecord,
  MarketSyncMetadata,
} from '@/types/investment';

/**
 * 投資模組獨立本機 IndexedDB 資料庫類別
 * 繼承自 Dexie，管理 accounts、events、priceSnapshots、fxSnapshots、trackedAssets、syncMetadata 與 symbols 七張資料表
 */
export class InvestmentDatabase extends Dexie {
  /** 投資帳戶資料表 */
  accounts!: Table<InvestmentAccount, number>;
  /** 投資事件資料表 */
  events!: Table<InvestmentEvent, number>;
  /** 市場股價／淨值快照資料表 */
  priceSnapshots!: Table<MarketPriceSnapshot, number>;
  /** 市場匯率快照資料表 */
  fxSnapshots!: Table<MarketFxSnapshot, number>;
  /** 本機備份之公開行情追蹤標的資料表 */
  trackedAssets!: Table<TrackedAssetCacheRecord, string>;
  /** 遠端行情同步中繼資料表 */
  syncMetadata!: Table<MarketSyncMetadata, string>;
  /** 投資標的代號與名稱字典資料表 */
  symbols!: Table<InvestmentSymbolRecord, number>;

  /**
   * 初始化 InvestmentDatabase 資料庫結構與版本索引
   *
   * @param dbName - 資料庫名稱，預設為 'SandDollarInvestmentDB'
   */
  constructor(dbName = 'SandDollarInvestmentDB') {
    super(dbName);

    this.version(1).stores({
      accounts: '++id, name, initialCapitalDate',
      events: '++id, accountId, date, type, symbol, currency, targetAccountId, [accountId+date]',
      priceSnapshots: '++id, symbol, date, [symbol+date]',
      fxSnapshots: '++id, baseCurrency, quoteCurrency, date, [baseCurrency+quoteCurrency+date]',
    });

    // 版本 2：新增公開行情追蹤清單備份表 (trackedAssets) 與同步狀態表 (syncMetadata)
    this.version(2).stores({
      accounts: '++id, name, initialCapitalDate',
      events: '++id, accountId, date, type, symbol, currency, targetAccountId, [accountId+date]',
      priceSnapshots: '++id, symbol, date, [symbol+date]',
      fxSnapshots: '++id, baseCurrency, quoteCurrency, date, [baseCurrency+quoteCurrency+date]',
      trackedAssets: 'symbol, assetType, isActive, updatedAt',
      syncMetadata: 'key',
    });

    // 版本 3：新增投資標的代號與名稱字典資料表 (symbols)
    this.version(3).stores({
      accounts: '++id, name, initialCapitalDate',
      events: '++id, accountId, date, type, symbol, currency, targetAccountId, [accountId+date]',
      priceSnapshots: '++id, symbol, date, [symbol+date]',
      fxSnapshots: '++id, baseCurrency, quoteCurrency, date, [baseCurrency+quoteCurrency+date]',
      trackedAssets: 'symbol, assetType, isActive, updatedAt',
      syncMetadata: 'key',
      symbols: '++id, &symbol, updatedAt',
    });

    this.setupAutoIncrementReset(this.accounts);
    this.setupAutoIncrementReset(this.events);
    this.setupAutoIncrementReset(this.priceSnapshots);
    this.setupAutoIncrementReset(this.fxSnapshots);
    this.setupAutoIncrementReset(this.symbols);
  }

  /**
   * 封裝 table.clear 方法，在清空資料時重設假資料庫之 autoIncrement 計數器，確保測試隔離性
   *
   * @param table - 目標 Dexie 資料表實例
   */
  private setupAutoIncrementReset(table: Table): void {
    if (!table) return;
    const origClear = table.clear.bind(table);
    (table as unknown as { clear: () => Promise<void> }).clear = async () => {
      const res = await origClear();
      try {
        const backend = (
          this as unknown as {
            backendDB?: () => {
              _rawDatabase?: {
                rawObjectStores?: Map<string, { keyGenerator?: { num: number } }>;
              };
            };
          }
        ).backendDB?.();
        const rawStore = backend?._rawDatabase?.rawObjectStores?.get(table.name);
        if (rawStore?.keyGenerator) {
          rawStore.keyGenerator.num = 0;
        }
      } catch {
        // 在正式瀏覽器環境或不支援底層存取時安全忽略
      }
      return res;
    };
  }
}

/**
 * 全域預設投資資料庫單例（名稱固定為 SandDollarInvestmentDB）
 */
export const investmentDb = new InvestmentDatabase('SandDollarInvestmentDB');

/**
 * 將事件中的巢狀陣列正規化為純物件，避免 Vue Reactive Proxy 寫入 IndexedDB 時發生序列化錯誤
 *
 * @param event - 部分或完整投資事件物件
 * @returns 已去除響應式代理的純物件副本
 */
function sanitizeEventPayload<T extends Partial<InvestmentEvent>>(event: T): T {
  const cloned: T = { ...event };
  if (Array.isArray(event.lotAllocations)) {
    cloned.lotAllocations = event.lotAllocations.map((alloc) => ({
      buyEventId: Number(alloc.buyEventId),
      quantity: Number(alloc.quantity),
    }));
  }
  return cloned;
}

// ============================================================================
// 投資帳戶 CRUD
// ============================================================================

/**
 * 新增一筆投資帳戶記錄
 *
 * @param account - 投資帳戶資料（不含 id）
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 新增記錄之自動遞增 ID
 */
export async function addInvestmentAccount(
  account: Omit<InvestmentAccount, 'id'>,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number> {
  const id = await dbInstance.accounts.add({ ...account });
  return id as number;
}

/**
 * 取得所有投資帳戶清單（依建立順序與 ID 升冪排列）
 *
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 投資帳戶陣列
 */
export async function getInvestmentAccounts(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<InvestmentAccount[]> {
  return await dbInstance.accounts.orderBy('id').toArray();
}

/**
 * 更新指定 ID 之投資帳戶資料
 *
 * @param id - 帳戶 ID
 * @param changes - 欲更新之部分欄位
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 受影響之筆數（1 表示成功，0 表示查無記錄）
 */
export async function updateInvestmentAccount(
  id: number,
  changes: Partial<Omit<InvestmentAccount, 'id'>>,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number> {
  return await dbInstance.accounts.update(id, { ...changes });
}

/**
 * 刪除指定 ID 之投資帳戶資料
 *
 * @param id - 帳戶 ID
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 */
export async function deleteInvestmentAccount(
  id: number,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<void> {
  await dbInstance.accounts.delete(id);
}

// ============================================================================
// 投資事件 CRUD
// ============================================================================

/**
 * 新增一筆投資事件記錄
 *
 * @param event - 投資事件資料（不含 id）
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 新增記錄之自動遞增 ID
 */
export async function addInvestmentEvent(
  event: Omit<InvestmentEvent, 'id'>,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number> {
  const payload = sanitizeEventPayload(event);
  const id = await dbInstance.events.add(payload);
  return id as number;
}

/**
 * 取得所有投資事件清單（依日期升冪、建立順序排列）
 *
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 投資事件陣列
 */
export async function getInvestmentEvents(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<InvestmentEvent[]> {
  const rows = await dbInstance.events.toArray();
  return rows.sort((a, b) => {
    const dateCmp = a.date.localeCompare(b.date);
    if (dateCmp !== 0) return dateCmp;
    return (a.id ?? 0) - (b.id ?? 0);
  });
}

/**
 * 更新指定 ID 之投資事件資料
 *
 * @param id - 事件 ID
 * @param changes - 欲更新之部分欄位
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 受影響之筆數（1 表示成功，0 表示查無記錄）
 */
export async function updateInvestmentEvent(
  id: number,
  changes: Partial<Omit<InvestmentEvent, 'id'>>,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number> {
  const payload = sanitizeEventPayload(changes);
  return await dbInstance.events.update(id, payload);
}

/**
 * 刪除指定 ID 之投資事件資料
 *
 * @param id - 事件 ID
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 */
export async function deleteInvestmentEvent(
  id: number,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<void> {
  await dbInstance.events.delete(id);
}

// ============================================================================
// 市場價格與匯率快照 Upsert 與查詢
// ============================================================================

/**
 * 新增或覆寫單筆標的收盤價快照（依 [symbol+date] 去重覆寫）
 *
 * @param snapshot - 股價快照資料（不含 id）
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 該筆記錄的 ID
 */
export async function upsertPriceSnapshot(
  snapshot: Omit<MarketPriceSnapshot, 'id'>,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number> {
  return await dbInstance.transaction('rw', dbInstance.priceSnapshots, async () => {
    const existing = await dbInstance.priceSnapshots
      .where('[symbol+date]')
      .equals([snapshot.symbol, snapshot.date])
      .first();

    if (existing?.id !== undefined) {
      await dbInstance.priceSnapshots.update(existing.id, { ...snapshot });
      return existing.id;
    }

    const id = await dbInstance.priceSnapshots.add({ ...snapshot });
    return id as number;
  });
}

/**
 * 取得每個標的最新日期之市場價格快照清單
 *
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 各標的最新一筆股價快照陣列
 */
export async function getLatestPriceSnapshots(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<MarketPriceSnapshot[]> {
  const all = await dbInstance.priceSnapshots.toArray();
  const latestMap = new Map<string, MarketPriceSnapshot>();

  for (const row of all) {
    const current = latestMap.get(row.symbol);
    if (
      !current ||
      row.date > current.date ||
      (row.date === current.date && row.updatedAt >= current.updatedAt)
    ) {
      latestMap.set(row.symbol, row);
    }
  }

  return Array.from(latestMap.values());
}

/**
 * 查詢指定標的於特定日期區間（含起迄日）內之歷史價格快照
 *
 * @param symbol - 標的代號
 * @param startDate - 起始日期（YYYY-MM-DD）
 * @param endDate - 結束日期（YYYY-MM-DD）
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 符合條件並依日期升冪排序之價格快照陣列
 */
export async function getPriceSnapshotsByRange(
  symbol: string,
  startDate: string,
  endDate: string,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<MarketPriceSnapshot[]> {
  const rows = await dbInstance.priceSnapshots
    .where('[symbol+date]')
    .between([symbol, startDate], [symbol, endDate], true, true)
    .toArray();

  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * 新增或覆寫單筆匯率快照（依 [baseCurrency+quoteCurrency+date] 去重覆寫）
 *
 * @param snapshot - 匯率快照資料（不含 id）
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 該筆記錄的 ID
 */
export async function upsertFxSnapshot(
  snapshot: Omit<MarketFxSnapshot, 'id'>,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number> {
  return await dbInstance.transaction('rw', dbInstance.fxSnapshots, async () => {
    const existing = await dbInstance.fxSnapshots
      .where('[baseCurrency+quoteCurrency+date]')
      .equals([snapshot.baseCurrency, snapshot.quoteCurrency, snapshot.date])
      .first();

    if (existing?.id !== undefined) {
      await dbInstance.fxSnapshots.update(existing.id, { ...snapshot });
      return existing.id;
    }

    const id = await dbInstance.fxSnapshots.add({ ...snapshot });
    return id as number;
  });
}

/**
 * 取得每個幣別對最新日期之匯率快照清單
 *
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 各幣別對最新一筆匯率快照陣列
 */
export async function getLatestFxSnapshots(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<MarketFxSnapshot[]> {
  const all = await dbInstance.fxSnapshots.toArray();
  const latestMap = new Map<string, MarketFxSnapshot>();

  for (const row of all) {
    const pairKey = `${row.baseCurrency}__${row.quoteCurrency}`;
    const current = latestMap.get(pairKey);
    if (
      !current ||
      row.date > current.date ||
      (row.date === current.date && row.updatedAt >= current.updatedAt)
    ) {
      latestMap.set(pairKey, row);
    }
  }

  return Array.from(latestMap.values());
}

/**
 * 查詢指定幣別對於特定日期區間（含起迄日）內之歷史匯率快照
 *
 * @param baseCurrency - 基礎幣別（例如：USD）
 * @param quoteCurrency - 報價幣別（例如：TWD）
 * @param startDate - 起始日期（YYYY-MM-DD）
 * @param endDate - 結束日期（YYYY-MM-DD）
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 符合條件並依日期升冪排序之匯率快照陣列
 */
export async function getFxSnapshotsByRange(
  baseCurrency: string,
  quoteCurrency: string,
  startDate: string,
  endDate: string,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<MarketFxSnapshot[]> {
  const rows = await dbInstance.fxSnapshots
    .where('[baseCurrency+quoteCurrency+date]')
    .between(
      [baseCurrency, quoteCurrency, startDate],
      [baseCurrency, quoteCurrency, endDate],
      true,
      true,
    )
    .toArray();

  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

// ============================================================================
// Supabase 公開行情完整備份與同步狀態維護
// ============================================================================

/**
 * 取得本機市場行情同步中繼資料
 *
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 同步狀態紀錄或 null
 */
export async function getMarketSyncMetadata(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<MarketSyncMetadata | null> {
  if (!dbInstance.syncMetadata) return null;
  return (await dbInstance.syncMetadata.get('market_backup')) ?? null;
}

/**
 * 儲存或更新本機市場行情同步中繼資料
 *
 * @param meta - 同步狀態紀錄
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 */
export async function saveMarketSyncMetadata(
  meta: MarketSyncMetadata,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<void> {
  if (!dbInstance.syncMetadata) return;
  await dbInstance.syncMetadata.put({ ...meta, key: 'market_backup' });
}

/**
 * 取得本機備份之所有公開行情追蹤標的清單
 *
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 追蹤標的陣列
 */
export async function getAllTrackedAssetsCache(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<TrackedAssetCacheRecord[]> {
  if (!dbInstance.trackedAssets) return [];
  return await dbInstance.trackedAssets.toArray();
}

/**
 * 取得本機所有市場股價／淨值快照（100% 離線讀取）
 *
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 所有價格快照陣列
 */
export async function getAllPriceSnapshots(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<MarketPriceSnapshot[]> {
  return await dbInstance.priceSnapshots.toArray();
}

/**
 * 取得本機所有市場匯率快照（100% 離線讀取）
 *
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 所有匯率快照陣列
 */
export async function getAllFxSnapshots(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<MarketFxSnapshot[]> {
  return await dbInstance.fxSnapshots.toArray();
}

/**
 * 批量 upsert 股價／淨值與匯率快照（共用內部交易邏輯）
 */
async function batchUpsertSnapshotsInTx(
  dbInstance: InvestmentDatabase,
  prices: Array<Omit<MarketPriceSnapshot, 'id'>>,
  fx: Array<Omit<MarketFxSnapshot, 'id'>>,
): Promise<void> {
  if (prices.length > 0) {
    const existingPrices = await dbInstance.priceSnapshots.toArray();
    const priceIdMap = new Map<string, number>();
    for (const row of existingPrices) {
      if (row.id !== undefined) {
        priceIdMap.set(`${row.symbol}__${row.date}`, row.id);
      }
    }

    const toAdd: Array<Omit<MarketPriceSnapshot, 'id'>> = [];
    const toPut: MarketPriceSnapshot[] = [];
    for (const p of prices) {
      const existingId = priceIdMap.get(`${p.symbol}__${p.date}`);
      if (existingId !== undefined) {
        toPut.push({ ...p, id: existingId });
      } else {
        toAdd.push({ ...p });
      }
    }
    if (toPut.length > 0) await dbInstance.priceSnapshots.bulkPut(toPut);
    if (toAdd.length > 0) await dbInstance.priceSnapshots.bulkAdd(toAdd);
  }

  if (fx.length > 0) {
    const existingFx = await dbInstance.fxSnapshots.toArray();
    const fxIdMap = new Map<string, number>();
    for (const row of existingFx) {
      if (row.id !== undefined) {
        fxIdMap.set(`${row.baseCurrency}__${row.quoteCurrency}__${row.date}`, row.id);
      }
    }

    const toAdd: Array<Omit<MarketFxSnapshot, 'id'>> = [];
    const toPut: MarketFxSnapshot[] = [];
    for (const f of fx) {
      const existingId = fxIdMap.get(`${f.baseCurrency}__${f.quoteCurrency}__${f.date}`);
      if (existingId !== undefined) {
        toPut.push({ ...f, id: existingId });
      } else {
        toAdd.push({ ...f });
      }
    }
    if (toPut.length > 0) await dbInstance.fxSnapshots.bulkPut(toPut);
    if (toAdd.length > 0) await dbInstance.fxSnapshots.bulkAdd(toAdd);
  }
}

/**
 * 套用完整 Supabase 行情備份至本機 IndexedDB
 * 保留使用者本機「手動輸入」之改價紀錄，其餘遠端資料原子覆寫對齊。
 *
 * @param payload - 完整備份資料與最新同步中繼資料
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 */
export async function applyMarketFullBackup(
  payload: {
    trackedAssets: TrackedAssetCacheRecord[];
    prices: Array<Omit<MarketPriceSnapshot, 'id'>>;
    fx: Array<Omit<MarketFxSnapshot, 'id'>>;
    metadata: MarketSyncMetadata;
  },
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<void> {
  const tables = [
    dbInstance.trackedAssets,
    dbInstance.priceSnapshots,
    dbInstance.fxSnapshots,
    dbInstance.syncMetadata,
  ].filter(Boolean);

  await dbInstance.transaction('rw', tables, async () => {
    if (dbInstance.trackedAssets) {
      await dbInstance.trackedAssets.clear();
      if (payload.trackedAssets.length > 0) {
        await dbInstance.trackedAssets.bulkPut(payload.trackedAssets.map((item) => ({ ...item })));
      }
    }

    // 保留本機手動輸入快照，清除舊有遠端同步快照後重建完整備份
    const manualPrices = (await dbInstance.priceSnapshots.toArray()).filter(
      (p) => p.source === '手動輸入',
    );
    await dbInstance.priceSnapshots.clear();
    if (manualPrices.length > 0) {
      await dbInstance.priceSnapshots.bulkAdd(manualPrices.map(({ id: _id, ...rest }) => rest));
    }

    const manualFx = (await dbInstance.fxSnapshots.toArray()).filter(
      (f) => f.source === '手動輸入',
    );
    await dbInstance.fxSnapshots.clear();
    if (manualFx.length > 0) {
      await dbInstance.fxSnapshots.bulkAdd(manualFx.map(({ id: _id, ...rest }) => rest));
    }

    await batchUpsertSnapshotsInTx(dbInstance, payload.prices, payload.fx);

    if (dbInstance.syncMetadata) {
      await dbInstance.syncMetadata.put({ ...payload.metadata, key: 'market_backup' });
    }
  });
}

/**
 * 套用增量 Supabase 行情更新至本機 IndexedDB
 *
 * @param payload - 增量更新資料與最新同步中繼資料
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 */
export async function applyMarketIncrementalBackup(
  payload: {
    trackedAssets: TrackedAssetCacheRecord[];
    prices: Array<Omit<MarketPriceSnapshot, 'id'>>;
    fx: Array<Omit<MarketFxSnapshot, 'id'>>;
    metadata: MarketSyncMetadata;
  },
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<void> {
  const tables = [
    dbInstance.trackedAssets,
    dbInstance.priceSnapshots,
    dbInstance.fxSnapshots,
    dbInstance.syncMetadata,
  ].filter(Boolean);

  await dbInstance.transaction('rw', tables, async () => {
    if (dbInstance.trackedAssets && payload.trackedAssets.length > 0) {
      await dbInstance.trackedAssets.bulkPut(payload.trackedAssets.map((item) => ({ ...item })));
    }

    await batchUpsertSnapshotsInTx(dbInstance, payload.prices, payload.fx);

    if (dbInstance.syncMetadata) {
      await dbInstance.syncMetadata.put({ ...payload.metadata, key: 'market_backup' });
    }
  });
}

// ============================================================================
// 投資標的代號與名稱字典 CRUD（比照日常設定項目規則）
// ============================================================================

/**
 * 取得所有已管理之投資標的清單（依代號自然排序）
 *
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 投資標的字典紀錄陣列
 */
export async function getInvestmentSymbols(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<InvestmentSymbolRecord[]> {
  if (!dbInstance.symbols) return [];
  const rows = await dbInstance.symbols.toArray();
  return rows.sort((a, b) => naturalCompare(a.symbol, b.symbol));
}

/**
 * 新增或更新單筆投資標的代號與選填名稱（供交易／配息儲存時自動記錄）
 *
 * @param input - 標的代號與選填名稱
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 標的紀錄 ID，若代號為空則回傳 null
 */
export async function upsertInvestmentSymbol(
  input: { symbol: string; assetName?: string },
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number | null> {
  if (!dbInstance.symbols) return null;
  const cleanSymbol = (input.symbol ?? '').trim();
  if (!cleanSymbol) return null;

  const cleanName = (input.assetName ?? '').trim();
  const now = Date.now();
  const existing = await dbInstance.symbols.where('symbol').equals(cleanSymbol).first();

  if (existing?.id !== undefined) {
    if (cleanName && cleanName !== (existing.assetName ?? '')) {
      await dbInstance.symbols.update(existing.id, {
        assetName: cleanName,
        updatedAt: now,
      });
    }
    return existing.id;
  }

  const id = await dbInstance.symbols.add({
    symbol: cleanSymbol,
    ...(cleanName ? { assetName: cleanName } : {}),
    updatedAt: now,
  });
  return id as number;
}

/**
 * 新增投資標的紀錄（供設定頁手動新增；代號不可為空或重複）
 *
 * @param input - 標的代號與選填名稱
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 新增記錄之自動遞增 ID
 */
export async function addInvestmentSymbol(
  input: { symbol: string; assetName?: string },
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number> {
  const cleanSymbol = (input.symbol ?? '').trim();
  if (!cleanSymbol) {
    throw new Error('標的代號不可為空白');
  }
  const cleanName = (input.assetName ?? '').trim();
  const existing = await dbInstance.symbols.where('symbol').equals(cleanSymbol).first();
  if (existing) {
    throw new Error(`標的代號「${cleanSymbol}」已存在`);
  }
  const id = await dbInstance.symbols.add({
    symbol: cleanSymbol,
    ...(cleanName ? { assetName: cleanName } : {}),
    updatedAt: Date.now(),
  });
  return id as number;
}

/**
 * 更新指定 ID 之投資標的代號與名稱，並比照日常設定規則同步批次更新既有歷史事件
 *
 * @param id - 標的 ID
 * @param input - 新的標的代號與選填名稱
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 * @returns 受影響之筆數（1 表示成功，0 表示查無記錄）
 */
export async function updateInvestmentSymbol(
  id: number,
  input: { symbol: string; assetName?: string },
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number> {
  const cleanSymbol = (input.symbol ?? '').trim();
  if (!cleanSymbol) {
    throw new Error('標的代號不可為空白');
  }
  const cleanName = (input.assetName ?? '').trim();
  const now = Date.now();

  return await dbInstance.transaction(
    'rw',
    [dbInstance.symbols, dbInstance.events],
    async () => {
      const existing = await dbInstance.symbols.get(id);
      if (!existing) return 0;

      const duplicate = await dbInstance.symbols.where('symbol').equals(cleanSymbol).first();
      if (duplicate && duplicate.id !== id) {
        throw new Error(`標的代號「${cleanSymbol}」已存在`);
      }

      const oldSymbol = existing.symbol;
      await dbInstance.symbols.update(id, {
        symbol: cleanSymbol,
        assetName: cleanName || undefined,
        updatedAt: now,
      });

      // 比照日常設定規則：同步批次更新所有關聯歷史交易事件的標的代號與名稱
      const relatedEvents = await dbInstance.events.where('symbol').equals(oldSymbol).toArray();
      for (const ev of relatedEvents) {
        if (ev.id === undefined) continue;
        await dbInstance.events.update(ev.id, {
          symbol: cleanSymbol,
          assetName: cleanName || undefined,
          updatedAt: now,
        });
      }

      return 1;
    },
  );
}

/**
 * 刪除指定 ID 之投資標的紀錄（比照日常設定規則，不影響既有歷史交易事件）
 *
 * @param id - 標的 ID
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 */
export async function deleteInvestmentSymbol(
  id: number,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<void> {
  if (!dbInstance.symbols) return;
  await dbInstance.symbols.delete(id);
}

// ============================================================================
// 清空投資資料庫
// ============================================================================

/**
 * 清空投資資料庫中的所有資料表（帳戶、事件、股價快照、匯率快照、追蹤清單、同步狀態與標的字典）
 * 絕不觸及日常收支資料庫（MobileExpenseTrackerDB），並自動重設 autoIncrement 計數器
 *
 * @param dbInstance - 選填之資料庫實例，預設使用 investmentDb
 */
export async function clearAllInvestmentData(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<void> {
  const tables = [
    dbInstance.accounts,
    dbInstance.events,
    dbInstance.priceSnapshots,
    dbInstance.fxSnapshots,
    dbInstance.trackedAssets,
    dbInstance.syncMetadata,
    dbInstance.symbols,
  ].filter(Boolean);

  await dbInstance.transaction('rw', tables, async () => {
    if (dbInstance.accounts) await dbInstance.accounts.clear();
    if (dbInstance.events) await dbInstance.events.clear();
    if (dbInstance.priceSnapshots) await dbInstance.priceSnapshots.clear();
    if (dbInstance.fxSnapshots) await dbInstance.fxSnapshots.clear();
    if (dbInstance.trackedAssets) await dbInstance.trackedAssets.clear();
    if (dbInstance.syncMetadata) await dbInstance.syncMetadata.clear();
    if (dbInstance.symbols) await dbInstance.symbols.clear();
  });

  if (dbInstance === investmentDb) {
    try {
      const storage =
        typeof localStorage !== 'undefined'
          ? localStorage
          : typeof window !== 'undefined'
            ? window.localStorage
            : undefined;
      storage?.removeItem('sanddollar_inv_preferred_symbols');
      storage?.removeItem('sanddollar_inv_pnl_scheme');
    } catch {
      /* 略過受限環境例外 */
    }
  }
}
