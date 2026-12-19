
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
  accounts!: Table<InvestmentAccount, number>;
  events!: Table<InvestmentEvent, number>;
  priceSnapshots!: Table<MarketPriceSnapshot, number>;
  fxSnapshots!: Table<MarketFxSnapshot, number>;
  trackedAssets!: Table<TrackedAssetCacheRecord, string>;
  syncMetadata!: Table<MarketSyncMetadata, string>;
  symbols!: Table<InvestmentSymbolRecord, number>;

  constructor(dbName = 'SandDollarInvestmentDB') {
    super(dbName);

    this.version(1).stores({
      accounts: '++id, name, initialCapitalDate',
      events: '++id, accountId, date, type, symbol, currency, targetAccountId, [accountId+date]',
      priceSnapshots: '++id, symbol, date, [symbol+date]',
      fxSnapshots: '++id, baseCurrency, quoteCurrency, date, [baseCurrency+quoteCurrency+date]',
    });

    this.version(2).stores({
      accounts: '++id, name, initialCapitalDate',
      events: '++id, accountId, date, type, symbol, currency, targetAccountId, [accountId+date]',
      priceSnapshots: '++id, symbol, date, [symbol+date]',
      fxSnapshots: '++id, baseCurrency, quoteCurrency, date, [baseCurrency+quoteCurrency+date]',
      trackedAssets: 'symbol, assetType, isActive, updatedAt',
      syncMetadata: 'key',
    });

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

export async function addInvestmentAccount(
  account: Omit<InvestmentAccount, 'id'>,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number> {
  const id = await dbInstance.accounts.add({ ...account });
  return id as number;
}

export async function getInvestmentAccounts(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<InvestmentAccount[]> {
  return await dbInstance.accounts.orderBy('id').toArray();
}

export async function updateInvestmentAccount(
  id: number,
  changes: Partial<Omit<InvestmentAccount, 'id'>>,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number> {
  return await dbInstance.accounts.update(id, { ...changes });
}

export async function deleteInvestmentAccount(
  id: number,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<void> {
  await dbInstance.accounts.delete(id);
}

export async function addInvestmentEvent(
  event: Omit<InvestmentEvent, 'id'>,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number> {
  const payload = sanitizeEventPayload(event);
  const id = await dbInstance.events.add(payload);
  return id as number;
}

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

export async function updateInvestmentEvent(
  id: number,
  changes: Partial<Omit<InvestmentEvent, 'id'>>,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<number> {
  const payload = sanitizeEventPayload(changes);
  return await dbInstance.events.update(id, payload);
}

export async function deleteInvestmentEvent(
  id: number,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<void> {
  await dbInstance.events.delete(id);
}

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

export async function getMarketSyncMetadata(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<MarketSyncMetadata | null> {
  if (!dbInstance.syncMetadata) return null;
  return (await dbInstance.syncMetadata.get('market_backup')) ?? null;
}

export async function saveMarketSyncMetadata(
  meta: MarketSyncMetadata,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<void> {
  if (!dbInstance.syncMetadata) return;
  await dbInstance.syncMetadata.put({ ...meta, key: 'market_backup' });
}

export async function getAllTrackedAssetsCache(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<TrackedAssetCacheRecord[]> {
  if (!dbInstance.trackedAssets) return [];
  return await dbInstance.trackedAssets.toArray();
}

export async function getAllPriceSnapshots(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<MarketPriceSnapshot[]> {
  return await dbInstance.priceSnapshots.toArray();
}

export async function getAllFxSnapshots(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<MarketFxSnapshot[]> {
  return await dbInstance.fxSnapshots.toArray();
}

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
 * 套用完整雲端行情備份至本機 IndexedDB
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
 * 套用增量雲端行情更新至本機 IndexedDB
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

export async function getInvestmentSymbols(
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<InvestmentSymbolRecord[]> {
  if (!dbInstance.symbols) return [];
  const rows = await dbInstance.symbols.toArray();
  return rows.sort((a, b) => naturalCompare(a.symbol, b.symbol));
}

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

export async function deleteInvestmentSymbol(
  id: number,
  dbInstance: InvestmentDatabase = investmentDb,
): Promise<void> {
  if (!dbInstance.symbols) return;
  await dbInstance.symbols.delete(id);
}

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
