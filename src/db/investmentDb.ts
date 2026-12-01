/**
 * @file investmentDb.ts
 * @description Sanddollar 獨立投資模組 IndexedDB 資料庫服務
 * 基於 Dexie.js 建立獨立之 SandDollarInvestmentDB，與日常收支資料庫 MobileExpenseTrackerDB 完全隔離。
 * 提供投資帳戶、投資事件、市場收盤價快照與匯率快照之 CRUD、Upsert 與區間查詢。
 */

import Dexie, { type Table } from 'dexie';
import type {
  InvestmentAccount,
  InvestmentEvent,
  MarketPriceSnapshot,
  MarketFxSnapshot,
} from '@/types/investment';

/**
 * 投資模組獨立本機 IndexedDB 資料庫類別
 * 繼承自 Dexie，管理 accounts、events、priceSnapshots 與 fxSnapshots 四張資料表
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

    this.setupAutoIncrementReset(this.accounts);
    this.setupAutoIncrementReset(this.events);
    this.setupAutoIncrementReset(this.priceSnapshots);
    this.setupAutoIncrementReset(this.fxSnapshots);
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
// 清空投資資料庫
// ============================================================================

/**
 * 清空投資資料庫中的所有四張資料表（帳戶、事件、股價快照、匯率快照）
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
  ].filter(Boolean);

  await dbInstance.transaction('rw', tables, async () => {
    if (dbInstance.accounts) await dbInstance.accounts.clear();
    if (dbInstance.events) await dbInstance.events.clear();
    if (dbInstance.priceSnapshots) await dbInstance.priceSnapshots.clear();
    if (dbInstance.fxSnapshots) await dbInstance.fxSnapshots.clear();
  });
}
