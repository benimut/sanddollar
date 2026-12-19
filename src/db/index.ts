/**
 * @file index.ts
 * @description Sanddollar 本機 IndexedDB 核心資料庫模組
 * 基於 Dexie.js 實現純前端瀏覽器端儲存，絕無任何遠端通訊或 /api/sync 端點（符合無外洩隱私規格）。
 * 提供支出 (expenses)、收入 (incomes)、回饋 (rewards) 與分類 (categories) 之 CRUD 與去重查詢。
 */

import Dexie, { type Table, type Transaction, type UpdateSpec } from 'dexie';
import type {
  ExpenseRecord,
  IncomeRecord,
  MonthlyReward,
  ExpenseItem,
  CategoryRecord,
  CategoryType,
  PaymentMethodRecord,
  IncomeSourceRecord,
  RewardSourceRecord,
  MerchantRecord,
} from '@/types';
import { sortStringsNaturally, sortByNameNaturally } from '@/utils/sort';

/** 資料庫實例計數器，用於在測試環境建立隔離之資料庫實例 */
let dbCounter = 0;

/**
 * 預設分類種子資料 (支出 6 種、收入 6 種)
 * 符合軟體規格書 L56 預設分類定義
 */
export const DEFAULT_CATEGORIES: Array<Omit<CategoryRecord, 'id'>> = [
  // 支出分類
  { name: '餐飲', type: 'expense', isDefault: true },
  { name: '交通', type: 'expense', isDefault: true },
  { name: '生活', type: 'expense', isDefault: true },
  { name: '娛樂', type: 'expense', isDefault: true },
  { name: '醫療', type: 'expense', isDefault: true },
  { name: '其他', type: 'expense', isDefault: true },
  // 收入分類
  { name: '薪資', type: 'income', isDefault: true },
  { name: '轉帳', type: 'income', isDefault: true },
  { name: '獎金', type: 'income', isDefault: true },
  { name: '兼職', type: 'income', isDefault: true },
  { name: '投資', type: 'income', isDefault: true },
  { name: '其他', type: 'income', isDefault: true },
];

/**
 * 版本遷移輔助函式：從來源資料表讀取指定欄位之去重非空字串，批次加入目標設定表
 *
 * @param trans - Dexie 交易物件 (Transaction)
 * @param sourceTable - 來源資料表名稱（如 'incomes', 'rewards'）
 * @param sourceField - 來源記錄之字串欄位名稱（如 'source', 'sourceName'）
 * @param targetTable - 目標設定資料表名稱（如 'incomeSources', 'rewardSources'）
 */
async function migrateUniqueField(
  trans: Transaction,
  sourceTable: string,
  sourceField: string,
  targetTable: string
): Promise<void> {
  const src = trans.table(sourceTable);
  const tgt = trans.table(targetTable);
  const records = await src.toArray();
  const set = new Set<string>();

  for (const r of records) {
    if (r && typeof r[sourceField] === 'string') {
      const trimmed = r[sourceField].trim();
      if (trimmed.length > 0) {
        set.add(trimmed);
      }
    }
  }

  if (set.size > 0) {
    await tgt.bulkAdd(Array.from(set).map((name) => ({ name, isDefault: false })));
  }
}

/**
 * 記帳應用程式本機 IndexedDB 資料庫類別
 * 繼承自 Dexie，管理支出、收入、每月回饋、分類、支付方式、收入來源與回饋來源資料表
 */
export class TrackerDatabase extends Dexie {
  /** 支出表記錄資料表 (支援 date, merchant, paymentMethod, totalAmount, isForeign 索引) */
  expenses!: Table<ExpenseRecord, number>;
  /** 收入表記錄資料表 (支援 date, source, category, amount, isForeign 索引) */
  incomes!: Table<IncomeRecord, number>;
  /** 每月回饋記錄資料表 (支援 yearMonth, sourceName 索引) */
  rewards!: Table<MonthlyReward, number>;
  /** 分類表記錄資料表 (支援 name, type, isDefault 索引) */
  categories!: Table<CategoryRecord, number>;
  /** 支付方式表記錄資料表 (支援 name, isDefault 索引) */
  paymentMethods!: Table<PaymentMethodRecord, number>;
  /** 收入來源表記錄資料表 (支援 name, isDefault 索引) */
  incomeSources!: Table<IncomeSourceRecord, number>;
  /** 回饋來源表記錄資料表 (支援 name, isDefault 索引) */
  rewardSources!: Table<RewardSourceRecord, number>;
  /** 店家表記錄資料表 (支援 name, isDefault 索引) */
  merchants!: Table<MerchantRecord, number>;

  /**
   * 初始化 TrackerDatabase 資料庫結構與版本定義
   *
   * @param dbName - 資料庫名稱，預設為 'MobileExpenseTrackerDB' 或依序生成的唯一名稱
   */
  constructor(dbName?: string) {
    const name = dbName ?? (dbCounter === 0 ? 'MobileExpenseTrackerDB' : `MobileExpenseTrackerDB_${dbCounter}`);
    dbCounter++;
    super(name);

    // 定義資料庫表格與索引欄位
    // 版本 3 定義 (支援升級相容)
    this.version(3).stores({
      expenses: '++id, date, merchant, paymentMethod, totalAmount, isForeign',
      incomes: '++id, date, source, category, amount, isForeign',
      rewards: '++id, yearMonth, sourceName',
      categories: '++id, name, type, isDefault, [type+name]',
      paymentMethods: '++id, name, isDefault',
    });

    // 版本 4 定義：新增收入來源與回饋來源表，並執行歷史來源自動遷移
    this.version(4).stores({
      expenses: '++id, date, merchant, paymentMethod, totalAmount, isForeign',
      incomes: '++id, date, source, category, amount, isForeign',
      rewards: '++id, yearMonth, sourceName',
      categories: '++id, name, type, isDefault, [type+name]',
      paymentMethods: '++id, name, isDefault',
      incomeSources: '++id, name, isDefault',
      rewardSources: '++id, name, isDefault',
    }).upgrade(async (trans) => {
      await migrateUniqueField(trans, 'incomes', 'source', 'incomeSources');
      await migrateUniqueField(trans, 'rewards', 'sourceName', 'rewardSources');
    });

    // 版本 5 定義：為既有非空設定清單自動補齊使用者選單預設項目 (isPreferred)
    this.version(5).stores({
      expenses: '++id, date, merchant, paymentMethod, totalAmount, isForeign',
      incomes: '++id, date, source, category, amount, isForeign',
      rewards: '++id, yearMonth, sourceName',
      categories: '++id, name, type, isDefault, [type+name]',
      paymentMethods: '++id, name, isDefault',
      incomeSources: '++id, name, isDefault',
      rewardSources: '++id, name, isDefault',
    }).upgrade(async (trans) => {
      const catTable = trans.table<CategoryRecord, number>('categories');
      for (const catType of ['expense', 'income'] as const) {
        const cats = await catTable.where('type').equals(catType).toArray();
        await ensurePreferredInRecords(catTable, cats);
      }
      for (const tableName of ['paymentMethods', 'incomeSources', 'rewardSources'] as const) {
        const tbl = trans.table<{ id?: number; name: string; isPreferred?: boolean }, number>(tableName);
        const rows = await tbl.toArray();
        await ensurePreferredInRecords(tbl, rows);
      }
    });

    // 版本 6 定義：新增店家設定表 (merchants)，並自動遷移既有消費記錄之不重複店家
    // 注意：常用店家不是必填，可全不設，因此不套用 ensurePreferredInRecords 自動設定預設
    this.version(6).stores({
      expenses: '++id, date, merchant, paymentMethod, totalAmount, isForeign',
      incomes: '++id, date, source, category, amount, isForeign',
      rewards: '++id, yearMonth, sourceName',
      categories: '++id, name, type, isDefault, [type+name]',
      paymentMethods: '++id, name, isDefault',
      incomeSources: '++id, name, isDefault',
      rewardSources: '++id, name, isDefault',
      merchants: '++id, name, isDefault',
    }).upgrade(async (trans) => {
      await migrateUniqueField(trans, 'expenses', 'merchant', 'merchants');
    });

    this.setupAutoIncrementReset(this.expenses);
    this.setupAutoIncrementReset(this.incomes);
    this.setupAutoIncrementReset(this.rewards);
    this.setupAutoIncrementReset(this.categories);
    this.setupAutoIncrementReset(this.paymentMethods);
    this.setupAutoIncrementReset(this.incomeSources);
    this.setupAutoIncrementReset(this.rewardSources);
    this.setupAutoIncrementReset(this.merchants);
  }

  /**
   * 封裝 table.clear 方法，在清空資料時重設假資料庫之 autoIncrement 計數器，確保測試隔離性
   */
  private setupAutoIncrementReset(table: Table) {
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
 * 全域預設單例資料庫實例
 */
export const db = new TrackerDatabase();

/**
 * 內部輔助函式：確保指定記錄清單在非空時至少有一項被標記為使用者預設 (isPreferred)
 * 若尚無任何預設項目，自動將自然排序第一項標記為預設。
 *
 * @param table - Dexie 資料表實例
 * @param records - 已查詢出的該群組記錄陣列
 */
async function ensurePreferredInRecords<T extends { id?: number; name: string; isPreferred?: boolean }>(
  table: Table<T, number>,
  records: T[]
): Promise<void> {
  if (records.length === 0) return;
  if (records.some((r) => r.isPreferred === true)) return;
  const first = sortByNameNaturally(records)[0];
  if (first?.id !== undefined) {
    await table.update(first.id, (obj) => {
      obj.isPreferred = true;
    });
  }
}

/**
 * 內部輔助函式：將資料表中的指定記錄設為唯一預設項目
 *
 * @param table - Dexie 資料表實例
 * @param id - 目標記錄 ID
 * @param records - 同群組記錄陣列
 */
async function markPreferredInRecords<T extends { id?: number; isPreferred?: boolean }>(
  table: Table<T, number>,
  id: number,
  records: T[]
): Promise<void> {
  const target = records.find((r) => r.id === id);
  if (!target) return;

  for (const record of records) {
    if (record.id === undefined) continue;
    const shouldBePreferred = record.id === id;
    if (Boolean(record.isPreferred) !== shouldBePreferred) {
      await table.update(record.id, (obj) => {
        obj.isPreferred = shouldBePreferred;
      });
    }
  }
}

/**
 * 內部輔助函式：從同群組記錄中取得預設項目名稱（無標記時回傳自然排序第一項）
 *
 * @param records - 同群組記錄陣列
 * @returns 預設項目名稱，若清單為空則回傳空字串
 */
function resolvePreferredName<T extends { name: string; isPreferred?: boolean }>(records: T[]): string {
  if (records.length === 0) return '';
  const preferred = records.find((r) => r.isPreferred === true);
  if (preferred) return preferred.name;
  return sortByNameNaturally(records)[0]?.name ?? '';
}

/**
 * 確保資料庫中所有設定清單（支出分類、收入分類、支付方式、收入來源、回饋來源）
 * 在非空狀態下皆具備預設項目 (isPreferred)
 * 主要用於舊版備份還原後的資料補齊
 *
 * @param dbInstance - 選填之資料庫實例，預設使用全域 db
 */
export async function ensureAllPreferredDefaults(dbInstance?: TrackerDatabase): Promise<void> {
  const targetDb = dbInstance ?? db;
  const tables: Table[] = [];
  if (targetDb.categories) tables.push(targetDb.categories);
  if (targetDb.paymentMethods) tables.push(targetDb.paymentMethods);
  if (targetDb.incomeSources) tables.push(targetDb.incomeSources);
  if (targetDb.rewardSources) tables.push(targetDb.rewardSources);
  if (tables.length === 0) return;

  await targetDb.transaction('rw', tables, async () => {
    if (targetDb.categories) {
      for (const catType of ['expense', 'income'] as const) {
        const cats = await targetDb.categories.where('type').equals(catType).toArray();
        await ensurePreferredInRecords(targetDb.categories, cats);
      }
    }
    if (targetDb.paymentMethods) {
      await ensurePreferredInRecords(targetDb.paymentMethods, await targetDb.paymentMethods.toArray());
    }
    if (targetDb.incomeSources) {
      await ensurePreferredInRecords(targetDb.incomeSources, await targetDb.incomeSources.toArray());
    }
    if (targetDb.rewardSources) {
      await ensurePreferredInRecords(targetDb.rewardSources, await targetDb.rewardSources.toArray());
    }
  });
}

/**
 * 取得分類清單，可選依支出或收入類別進行過濾
 * 純淨資料庫模式：不自動塞入預設種子分類，完全依據資料庫實際記錄回傳
 *
 * @param type - 選填分類類型 ('expense' | 'income')
 * @returns 分類記錄陣列
 */
export async function getCategories(type?: 'expense' | 'income'): Promise<CategoryRecord[]> {
  const records =
    type !== undefined
      ? await db.categories.where('type').equals(type).toArray()
      : await db.categories.toArray();
  return sortByNameNaturally(records);
}

/**
 * 新增一筆分類記錄至本機 categories 資料表
 * 具備字串修剪 (trim)、未填自動 Fallback「其他」、型別防呆檢查與同類型防重複 (Deduplication) 機制
 *
 * @param category - 分類物件 (包含 name, type, isDefault)
 * @returns 新增記錄的自動遞增識別碼 (ID)
 * @throws {Error} 當分類類型無效或該類型下已存在同名自訂分類時拋出錯誤
 */
export async function addCategory(category: Omit<CategoryRecord, 'id'>): Promise<number> {
  // 1. 防呆驗證：分類類型
  if (!category || (category.type !== 'expense' && category.type !== 'income')) {
    throw new Error('無效的分類類型');
  }

  // 2. 名稱處理與未填寫自動 Fallback「其他」
  const rawName = typeof category.name === 'string' ? category.name.trim() : '';
  const cleanName = rawName.length > 0 ? rawName : '其他';

  // 3. 原子交易與去重檢查
  return await db.transaction('rw', db.categories, async () => {
    const existing = await db.categories
      .where('[type+name]')
      .equals([category.type, cleanName])
      .first();

    if (existing) {
      if (rawName.length === 0) {
        // Fallback 為「其他」且已存在時，安全回傳既有識別碼
        return existing.id as number;
      }
      throw new Error(`分類「${cleanName}」已存在`);
    }

    const sameTypeRecords = await db.categories.where('type').equals(category.type).toArray();
    const hasPreferred = sameTypeRecords.some((c) => c.isPreferred === true);

    const id = await db.categories.add({
      name: cleanName,
      type: category.type,
      isDefault: category.isDefault ?? false,
      isPreferred: category.isPreferred ?? !hasPreferred,
    });
    return id as number;
  });
}

/**
 * 更新指定 ID 之分類名稱
 * 具備字串修剪、防呆驗證、同類型去重與歷史記錄（支出品項或收入分類）批次同步更新機制
 *
 * @param id - 分類 ID
 * @param name - 新分類名稱
 * @returns 受影響之筆數 (1 為成功，0 為記錄不存在)
 * @throws {Error} 當名稱為空或同類型下已存在同名自訂分類時拋出錯誤
 */
export async function updateCategory(id: number, name: string): Promise<number> {
  const cleanName = name ? name.trim() : '';
  if (!cleanName) {
    throw new Error('分類名稱不可為空');
  }

  const existing = await db.categories.get(id);
  if (!existing) {
    return 0;
  }

  // 同類型去重檢查
  const sameTypeRecords = await db.categories.where('type').equals(existing.type).toArray();
  const dup = sameTypeRecords.find((c) => c.id !== id && c.name.trim() === cleanName);
  if (dup) {
    throw new Error(`分類「${cleanName}」已存在`);
  }

  // 若自身同名，無須異動歷史表記錄，直接回傳 1
  if (existing.name.trim() === cleanName) {
    return 1;
  }

  const oldName = existing.name;

  return await db.transaction('rw', [db.categories, db.expenses, db.incomes], async () => {
    await db.categories.update(id, { name: cleanName });

    if (existing.type === 'expense') {
      // 同步更新所有包含該舊分類品項之支出記錄
      const expenses = await db.expenses.toArray();
      for (const exp of expenses) {
        if (exp.items && Array.isArray(exp.items)) {
          let hasChanged = false;
          const updatedItems = exp.items.map((it) => {
            if (it.category === oldName) {
              hasChanged = true;
              return { ...it, category: cleanName };
            }
            return it;
          });
          if (hasChanged) {
            await db.expenses.update(exp.id!, { items: updatedItems });
          }
        }
      }
    } else if (existing.type === 'income') {
      // 同步更新所有使用該舊分類之收入記錄
      const incomes = await db.incomes.where('category').equals(oldName).toArray();
      for (const inc of incomes) {
        await db.incomes.update(inc.id!, { category: cleanName });
      }
    }

    return 1;
  });
}

/**
 * 刪除指定 ID 之分類記錄
 * 若刪除的剛好是預設分類，自動將同類型剩餘自然排序第一項設為預設
 *
 * @param id - 分類 ID
 */
export async function deleteCategory(id: number): Promise<void> {
  await db.transaction('rw', db.categories, async () => {
    const target = await db.categories.get(id);
    await db.categories.delete(id);
    if (target) {
      const remaining = await db.categories.where('type').equals(target.type).toArray();
      await ensurePreferredInRecords(db.categories, remaining);
    }
  });
}

/**
 * 將指定 ID 之分類設為同類型中的預設項目
 *
 * @param id - 分類 ID
 */
export async function setPreferredCategory(id: number): Promise<void> {
  await db.transaction('rw', db.categories, async () => {
    const target = await db.categories.get(id);
    if (!target) return;
    const sameTypeRecords = await db.categories.where('type').equals(target.type).toArray();
    await markPreferredInRecords(db.categories, id, sameTypeRecords);
  });
}

/**
 * 取得指定分類類型目前的預設分類名稱（若無標記則回傳自然排序第一項，空清單回傳空字串）
 *
 * @param type - 分類類型 ('expense' | 'income')
 * @returns 預設分類名稱
 */
export async function getPreferredCategoryName(type: CategoryType): Promise<string> {
  const records = await db.categories.where('type').equals(type).toArray();
  return resolvePreferredName(records);
}

/**
 * 內部輔助函式：從指定資料表提取所有非空名稱去重回傳字串清單
 *
 * @param table - Dexie 資料表實例
 * @returns 去重之名稱字串陣列
 */
async function fetchDistinctNames<T extends { name: string }>(
  table?: Table<T, number>
): Promise<string[]> {
  if (!table) return [];
  const records = await table.toArray();
  const set = new Set<string>();
  for (const record of records) {
    if (record.name && typeof record.name === 'string') {
      const trimmed = record.name.trim();
      if (trimmed.length > 0) {
        set.add(trimmed);
      }
    }
  }
  return sortStringsNaturally(Array.from(set));
}

/**
 * 內部輔助函式：新增設定項目表記錄，具備字串修剪、防呆驗證與去重檢查
 *
 * @param table - 目標設定資料表
 * @param typeLabel - 項目類型中文名稱（如「支付方式」、「收入來源」、「回饋來源」）
 * @param rawName - 原始輸入名稱
 * @param options - 選擇性防呆配置（預設 fallback 名稱、是否允許重複時回傳既有識別碼）
 * @returns 新增或既有記錄之 ID
 */
async function addItemRecord<
  T extends { id?: number; name: string; isDefault?: boolean; isPreferred?: boolean }
>(
  table: Table<T, number>,
  typeLabel: string,
  rawName: string,
  options?: { defaultFallback?: string; allowFallbackExisting?: boolean; autoPreferFirst?: boolean }
): Promise<number> {
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
  let cleanName = trimmed;
  if (!cleanName) {
    if (options?.defaultFallback) {
      cleanName = options.defaultFallback;
    } else {
      throw new Error(`${typeLabel}名稱不可為空`);
    }
  }

  return await db.transaction('rw', table, async () => {
    const existing = await table.where('name').equals(cleanName).first();

    if (existing) {
      if (trimmed.length === 0 && options?.allowFallbackExisting) {
        return existing.id as number;
      }
      throw new Error(`${typeLabel}「${cleanName}」已存在`);
    }

    let shouldPrefer = false;
    if (options?.autoPreferFirst !== false) {
      const allRecords = await table.toArray();
      shouldPrefer = !allRecords.some((r) => r.isPreferred === true);
    }

    const id = await table.add({
      name: cleanName,
      isDefault: false,
      isPreferred: shouldPrefer,
    } as unknown as T);
    return id as number;
  });
}

/**
 * 內部輔助函式：刪除設定項目並在該項目為預設時自動遞補剩餘第一項為預設
 *
 * @param table - 目標設定資料表
 * @param id - 欲刪除之項目 ID
 */
async function deleteItemAndEnsurePreferred<
  T extends { id?: number; name: string; isPreferred?: boolean }
>(table: Table<T, number>, id: number): Promise<void> {
  await db.transaction('rw', table, async () => {
    await table.delete(id);
    const remaining = await table.toArray();
    await ensurePreferredInRecords(table, remaining);
  });
}

/**
 * 內部輔助函式：將資料表指定 ID 設為唯一預設項目
 *
 * @param table - 目標設定資料表
 * @param id - 目標項目 ID
 */
async function setPreferredInTable<T extends { id?: number; isPreferred?: boolean }>(
  table: Table<T, number>,
  id: number
): Promise<void> {
  await db.transaction('rw', table, async () => {
    const records = await table.toArray();
    await markPreferredInRecords(table, id, records);
  });
}

/**
 * 內部輔助函式：取得資料表目前的預設項目名稱（無標記時回傳自然排序第一項）
 *
 * @param table - 目標設定資料表
 * @returns 預設項目名稱，若資料表為空則回傳空字串
 */
async function getPreferredItemName<T extends { name: string; isPreferred?: boolean }>(
  table?: Table<T, number>
): Promise<string> {
  if (!table) return '';
  const records = await table.toArray();
  return resolvePreferredName(records);
}

/**
 * 內部輔助函式：更新設定項目名稱並在同一交易中批次同步歷史記錄
 *
 * @param itemTable - 設定項目資料表
 * @param historyTable - 關聯之歷史記錄資料表
 * @param historyForeignKey - 歷史資料表中參照名稱之欄位名稱
 * @param typeLabel - 項目類型中文名稱
 * @param id - 設定項目 ID
 * @param newName - 新名稱
 * @returns 受影響筆數 (1 為成功，0 為記錄不存在)
 */
async function updateItemAndSyncHistory<
  T extends { id?: number; name: string },
  H extends { id?: number }
>(
  itemTable: Table<T, number>,
  historyTable: Table<H, number>,
  historyForeignKey: keyof H,
  typeLabel: string,
  id: number,
  newName: string
): Promise<number> {
  const cleanName = newName ? newName.trim() : '';
  if (!cleanName) {
    throw new Error(`${typeLabel}名稱不可為空`);
  }

  const existing = await itemTable.get(id);
  if (!existing) {
    return 0;
  }

  const allRecords = await itemTable.toArray();
  const dup = allRecords.find((r) => r.id !== id && r.name.trim() === cleanName);
  if (dup) {
    throw new Error(`${typeLabel}「${cleanName}」已存在`);
  }

  if (existing.name.trim() === cleanName) {
    return 1;
  }

  const oldName = existing.name;

  return await db.transaction('rw', [itemTable, historyTable], async () => {
    await itemTable.update(id, (obj) => {
      obj.name = cleanName;
    });
    const histories = await historyTable.where(historyForeignKey as string).equals(oldName).toArray();
    for (const h of histories) {
      await historyTable.update(h.id!, { [historyForeignKey]: cleanName } as UpdateSpec<H>);
    }
    return 1;
  });
}

/**
 * 取得所有收入來源名稱清單
 * 純粹只讀取 db.incomeSources 設定表去重回傳（當設定表為空時回傳空陣列 []，嚴禁回退讀取歷史表記錄）
 *
 * @returns 收入來源名稱字串陣列
 */
export async function getDistinctIncomeSources(): Promise<string[]> {
  return db.incomeSources ? fetchDistinctNames(db.incomeSources) : [];
}

/**
 * 新增一筆支出記錄
 *
 * @param record - 支出記錄物件
 * @returns 新增記錄的自動遞增識別碼 (ID)
 */
export async function addExpense(record: ExpenseRecord): Promise<number> {
  const id = await db.expenses.add(record);
  return id as number;
}

/**
 * 取得所有支出記錄清單
 *
 * @returns 支出記錄陣列
 */
export async function getExpenses(): Promise<ExpenseRecord[]> {
  return await db.expenses.toArray();
}

/**
 * 新增一筆收入記錄
 *
 * @param record - 收入記錄物件
 * @returns 新增記錄的自動遞增識別碼 (ID)
 */
export async function addIncome(record: IncomeRecord): Promise<number> {
  const id = await db.incomes.add(record);
  return id as number;
}

/**
 * 取得所有收入記錄清單
 *
 * @returns 收入記錄陣列
 */
export async function getIncomes(): Promise<IncomeRecord[]> {
  return await db.incomes.toArray();
}

/**
 * 新增一筆每月回饋記錄
 *
 * @param record - 每月回饋記錄物件
 * @returns 新增記錄的自動遞增識別碼 (ID)
 */
export async function addReward(record: MonthlyReward): Promise<number> {
  const id = await db.rewards.add(record);
  return id as number;
}

/**
 * 取得所有每月回饋記錄清單
 *
 * @returns 每月回饋記錄陣列
 */
export async function getRewards(): Promise<MonthlyReward[]> {
  return await db.rewards.toArray();
}

/**
 * 刪除指定 ID 之支出記錄
 *
 * @param id - 支出記錄 ID
 */
export async function deleteExpense(id: number): Promise<void> {
  await db.expenses.delete(id);
}

/**
 * 更新指定 ID 之支出記錄
 *
 * @param id - 支出記錄 ID
 * @param changes - 欲局部更新之欄位物件
 * @returns 受影響之筆數 (1 為成功，0 為無記錄)
 */
export async function updateExpense(
  id: number,
  changes: Partial<ExpenseRecord>
): Promise<number> {
  return await db.expenses.update(id, changes);
}

/**
 * 刪除指定 ID 之收入記錄
 *
 * @param id - 收入記錄 ID
 */
export async function deleteIncome(id: number): Promise<void> {
  await db.incomes.delete(id);
}

/**
 * 更新指定 ID 之收入記錄
 *
 * @param id - 收入記錄 ID
 * @param changes - 欲局部更新之欄位物件
 * @returns 受影響之筆數 (1 為成功，0 為無記錄)
 */
export async function updateIncome(
  id: number,
  changes: Partial<IncomeRecord>
): Promise<number> {
  return await db.incomes.update(id, changes);
}

/**
 * 刪除指定 ID 之每月回饋記錄
 *
 * @param id - 回饋記錄 ID
 */
export async function deleteReward(id: number): Promise<void> {
  await db.rewards.delete(id);
}

/**
 * 更新指定 ID 之每月回饋記錄
 *
 * @param id - 回饋記錄 ID
 * @param changes - 欲局部更新之欄位物件
 * @returns 受影響之筆數
 */
export async function updateReward(
  id: number,
  changes: Partial<MonthlyReward>
): Promise<number> {
  return await db.rewards.update(id, changes);
}

/**
 * 系統預設常用支付方式清單（純淨模式：依規格要求預設為空陣列）
 */
export const DEFAULT_PAYMENT_METHODS: string[] = [];

/**
 * 取得支付方式字串清單
 * 純淨資料庫模式：完全依據資料庫實際記錄回傳，不預載種子
 *
 * @returns 支付方式字串陣列
 */
export async function getPaymentMethods(): Promise<string[]> {
  return fetchDistinctNames(db.paymentMethods);
}

/**
 * 取得支付方式完整表記錄清單
 *
 * @returns 支付方式記錄陣列
 */
export async function getPaymentMethodRecords(): Promise<PaymentMethodRecord[]> {
  return db.paymentMethods ? sortByNameNaturally(await db.paymentMethods.toArray()) : [];
}

/**
 * 新增自訂支付方式
 * 具備字串修剪 (trim)、未填自動 Fallback「現金」、型別防呆檢查與防重複 (Deduplication) 機制
 *
 * @param name - 支付方式名稱
 * @returns 新增記錄之自動遞增 ID
 * @throws {Error} 當名稱無效或已存在同名支付方式時拋出錯誤
 */
export async function addPaymentMethod(name: string): Promise<number> {
  return addItemRecord(db.paymentMethods, '支付方式', name, {
    defaultFallback: '現金',
    allowFallbackExisting: true,
  });
}

/**
 * 更新指定 ID 之支付方式名稱
 * 具備字串修剪、防呆驗證、去重檢查與所有歷史支出記錄同步批次更新機制
 *
 * @param id - 支付方式 ID
 * @param name - 新支付方式名稱
 * @returns 受影響之筆數 (1 為成功，0 為記錄不存在)
 * @throws {Error} 當名稱為空或已存在同名支付方式時拋出錯誤
 */
export async function updatePaymentMethod(id: number, name: string): Promise<number> {
  return updateItemAndSyncHistory(
    db.paymentMethods,
    db.expenses,
    'paymentMethod',
    '支付方式',
    id,
    name
  );
}

/**
 * 刪除指定 ID 之支付方式記錄
 *
 * @param id - 支付方式 ID
 */
export async function deletePaymentMethod(id: number): Promise<void> {
  await deleteItemAndEnsurePreferred(db.paymentMethods, id);
}

/**
 * 將指定 ID 之支付方式設為預設項目
 *
 * @param id - 支付方式 ID
 */
export async function setPreferredPaymentMethod(id: number): Promise<void> {
  await setPreferredInTable(db.paymentMethods, id);
}

/**
 * 取得目前的預設支付方式名稱
 *
 * @returns 預設支付方式名稱，若清單為空則回傳空字串
 */
export async function getPreferredPaymentMethod(): Promise<string> {
  return getPreferredItemName(db.paymentMethods);
}

/**
 * 取得所有收入來源記錄清單
 *
 * @returns 收入來源記錄陣列
 */
export async function getIncomeSourceRecords(): Promise<IncomeSourceRecord[]> {
  return db.incomeSources ? sortByNameNaturally(await db.incomeSources.toArray()) : [];
}

/**
 * 新增自訂收入來源
 * 具備字串修剪 (trim)、未填空白防呆驗證與防重複 (Deduplication) 機制
 *
 * @param name - 收入來源名稱
 * @returns 新增記錄之自動遞增 ID
 * @throws {Error} 當名稱為空或已存在同名收入來源時拋出錯誤
 */
export async function addIncomeSource(name: string): Promise<number> {
  return addItemRecord(db.incomeSources, '收入來源', name);
}

/**
 * 更新指定 ID 之收入來源名稱
 * 具備字串修剪、防呆驗證、去重檢查與所有歷史收入記錄同步批次更新機制
 *
 * @param id - 收入來源 ID
 * @param name - 新收入來源名稱
 * @returns 受影響之筆數 (1 為成功，0 為記錄不存在)
 * @throws {Error} 當名稱為空或已存在同名收入來源時拋出錯誤
 */
export async function updateIncomeSource(id: number, name: string): Promise<number> {
  return updateItemAndSyncHistory(
    db.incomeSources,
    db.incomes,
    'source',
    '收入來源',
    id,
    name
  );
}

/**
 * 刪除指定 ID 之收入來源記錄
 *
 * @param id - 收入來源 ID
 */
export async function deleteIncomeSource(id: number): Promise<void> {
  await deleteItemAndEnsurePreferred(db.incomeSources, id);
}

/**
 * 將指定 ID 之收入來源設為預設項目
 *
 * @param id - 收入來源 ID
 */
export async function setPreferredIncomeSource(id: number): Promise<void> {
  await setPreferredInTable(db.incomeSources, id);
}

/**
 * 取得目前的預設收入來源名稱
 *
 * @returns 預設收入來源名稱，若清單為空則回傳空字串
 */
export async function getPreferredIncomeSource(): Promise<string> {
  return getPreferredItemName(db.incomeSources);
}

/**
 * 取得所有回饋來源記錄清單
 *
 * @returns 回饋來源記錄陣列
 */
export async function getRewardSourceRecords(): Promise<RewardSourceRecord[]> {
  return db.rewardSources ? sortByNameNaturally(await db.rewardSources.toArray()) : [];
}

/**
 * 新增自訂回饋來源
 * 具備字串修剪 (trim)、未填空白防呆驗證與防重複 (Deduplication) 機制
 *
 * @param name - 回饋來源名稱
 * @returns 新增記錄之自動遞增 ID
 * @throws {Error} 當名稱為空或已存在同名回饋來源時拋出錯誤
 */
export async function addRewardSource(name: string): Promise<number> {
  return addItemRecord(db.rewardSources, '回饋來源', name);
}

/**
 * 取得所有設定之回饋來源名稱清單
 * 只讀取 rewardSources 設定表，提取所有非空名稱去重回傳字串陣列（不讀取 rewards 歷史表記錄）
 *
 * @returns 回饋來源名稱字串陣列
 */
export async function getDistinctRewardSources(): Promise<string[]> {
  return fetchDistinctNames(db.rewardSources);
}

/**
 * 更新指定 ID 之回饋來源名稱
 * 具備字串修剪、防呆驗證、去重檢查與所有歷史回饋記錄同步批次更新機制
 *
 * @param id - 回饋來源 ID
 * @param name - 新回饋來源名稱
 * @returns 受影響之筆數 (1 為成功，0 為記錄不存在)
 * @throws {Error} 當名稱為空或已存在同名回饋來源時拋出錯誤
 */
export async function updateRewardSource(id: number, name: string): Promise<number> {
  return updateItemAndSyncHistory(
    db.rewardSources,
    db.rewards,
    'sourceName',
    '回饋來源',
    id,
    name
  );
}

/**
 * 刪除指定 ID 之回饋來源記錄
 *
 * @param id - 回饋來源 ID
 */
export async function deleteRewardSource(id: number): Promise<void> {
  await deleteItemAndEnsurePreferred(db.rewardSources, id);
}

/**
 * 將指定 ID 之回饋來源設為預設項目
 *
 * @param id - 回饋來源 ID
 */
export async function setPreferredRewardSource(id: number): Promise<void> {
  await setPreferredInTable(db.rewardSources, id);
}

/**
 * 取得目前的預設回饋來源名稱
 *
 * @returns 預設回饋來源名稱，若清單為空則回傳空字串
 */
export async function getPreferredRewardSource(): Promise<string> {
  return getPreferredItemName(db.rewardSources);
}

/**
 * 清除本地 IndexedDB 所有資料庫資料表內容
 * 包含支出、收入、回饋、分類、支付方式、收入來源、回饋來源與店家，並一併清除商家商品快取
 */
export async function clearAllDatabaseData(): Promise<void> {
  const tables = [
    db.expenses,
    db.incomes,
    db.rewards,
    db.categories,
    db.paymentMethods,
    db.incomeSources,
    db.rewardSources,
    db.merchants,
  ].filter(Boolean);

  await db.transaction('rw', tables, async () => {
    if (db.expenses) await db.expenses.clear();
    if (db.incomes) await db.incomes.clear();
    if (db.rewards) await db.rewards.clear();
    if (db.categories) await db.categories.clear();
    if (db.paymentMethods) await db.paymentMethods.clear();
    if (db.incomeSources) await db.incomeSources.clear();
    if (db.rewardSources) await db.rewardSources.clear();
    if (db.merchants) await db.merchants.clear();
  });

  // 一併清空商家品項記憶體快取
  clearMerchantItemsCache();
}

/**
 * 取得所有店家設定記錄清單
 *
 * @returns 店家記錄陣列（依名稱自然排序）
 */
export async function getMerchantRecords(): Promise<MerchantRecord[]> {
  return db.merchants ? sortByNameNaturally(await db.merchants.toArray()) : [];
}

/**
 * 新增店家設定記錄
 * 具備字串修剪 (trim)、未填空白防呆驗證與防重複 (Deduplication) 機制，且不自動設為常用
 *
 * @param name - 店家名稱
 * @returns 新增記錄之自動遞增 ID
 * @throws {Error} 當名稱為空或已存在同名店家時拋出錯誤
 */
export async function addMerchant(name: string): Promise<number> {
  return addItemRecord(db.merchants, '店家', name, { autoPreferFirst: false });
}

/**
 * 取得店家設定表中所有不重複的店家名稱清單
 *
 * @returns 店家名稱字串陣列（依名稱自然排序）
 */
export async function getDistinctMerchants(): Promise<string[]> {
  return db.merchants ? fetchDistinctNames(db.merchants) : [];
}

/**
 * 取得所有已標記為預設／常用 (isPreferred === true) 的店家名稱清單
 *
 * @returns 常用店家名稱字串陣列（依名稱自然排序）
 */
export async function getPreferredMerchants(): Promise<string[]> {
  if (!db.merchants) return [];
  const records = await db.merchants.toArray();
  const names = new Set<string>();
  for (const r of records) {
    if (r.isPreferred === true && r.name && r.name.trim() !== '') {
      names.add(r.name.trim());
    }
  }
  return sortStringsNaturally(Array.from(names));
}

/**
 * 更新指定 ID 之店家名稱
 * 具備字串修剪、防呆驗證、去重檢查與所有歷史消費記錄同步批次更新機制
 *
 * @param id - 店家 ID
 * @param name - 新店家名稱
 * @returns 受影響之筆數 (1 為成功，0 為記錄不存在)
 * @throws {Error} 當名稱為空或已存在同名店家時拋出錯誤
 */
export async function updateMerchant(id: number, name: string): Promise<number> {
  return updateItemAndSyncHistory(
    db.merchants,
    db.expenses,
    'merchant',
    '店家',
    id,
    name
  );
}

/**
 * 刪除指定 ID 之店家記錄（不影響既有歷史消費記錄，亦不自動補齊預設）
 *
 * @param id - 店家 ID
 */
export async function deleteMerchant(id: number): Promise<void> {
  if (db.merchants) {
    await db.merchants.delete(id);
  }
}

/**
 * 切換指定 ID 之店家的預設／常用狀態 (多選切換，不影響其他店家)
 *
 * @param id - 店家 ID
 */
export async function togglePreferredMerchant(id: number): Promise<void> {
  if (!db.merchants) return;
  const record = await db.merchants.get(id);
  if (!record) return;
  await db.merchants.update(id, { isPreferred: !record.isPreferred });
}

/**
 * 記憶體快取：儲存各店家的常買推薦品項，提供 0 延遲即時查詢
 * 限制最多保留 100 家店家資料，防止記憶體無限增長
 */
const MAX_MERCHANT_CACHE_SIZE = 100;
const merchantItemsCache = new Map<string, Array<{ name: string; unitPrice: number; category: string }>>();

/**
 * 清空店家推薦品項之記憶體快取（主要供測試隔離或重置使用）
 */
export function clearMerchantItemsCache(): void {
  merchantItemsCache.clear();
}

/**
 * 將指定店家的品項明細寫入記憶體快取中
 * 自動排除折扣項目 (type === 'discount') 並依商品名稱去重，提供即時商品推薦
 *
 * @param merchant - 目標店家名稱
 * @param items - 該筆消費之商品明細陣列
 */
export function cacheMerchantItems(merchant: string, items: ExpenseItem[]): void {
  if (!merchant || !items || items.length === 0) return;
  const list = merchantItemsCache.get(merchant) || [];
  for (const it of items) {
    if (it.type !== 'discount' && it.name && !list.some(x => x.name === it.name)) {
      list.push({ name: it.name, unitPrice: it.unitPrice, category: it.category });
    }
  }
  // 若快取超出上限且此商家為新鍵，移除最舊的一筆 (FIFO)
  if (!merchantItemsCache.has(merchant) && merchantItemsCache.size >= MAX_MERCHANT_CACHE_SIZE) {
    const oldestKey = merchantItemsCache.keys().next().value;
    if (oldestKey !== undefined) {
      merchantItemsCache.delete(oldestKey);
    }
  }
  merchantItemsCache.set(merchant, list);
}

/**
 * 根據店家名稱查詢曾購買過的歷史商品清單
 * 依商品名稱進行去重，並排除純折扣項目 (type === 'discount')
 *
 * @param merchant - 目標店家名稱
 * @returns 商品簡要資訊清單 (包含名稱、單價、分類)
 */
export async function getItemsByMerchant(
  merchant: string
): Promise<Array<{ name: string; unitPrice: number; category: string }>> {
  if (!merchant || merchant.trim() === '') {
    return [];
  }

  const cleanMerchant = merchant.trim();
  const itemMap = new Map<string, { name: string; unitPrice: number; category: string }>();

  // 1. 優先從記憶體快取讀取（提供即時連動推薦）
  const cached = merchantItemsCache.get(cleanMerchant);
  if (cached && Array.isArray(cached)) {
    for (const it of cached) {
      itemMap.set(it.name, it);
    }
  }

  // 2. 查詢該店家的所有消費記錄
  const expenses = await db.expenses
    .where('merchant')
    .equals(cleanMerchant)
    .toArray();

  for (const expense of expenses) {
    if (!expense.items || !Array.isArray(expense.items)) {
      continue;
    }

    for (const item of expense.items) {
      // 排除折扣項目
      if (item.type === 'discount') {
        continue;
      }

      // 依品名去重，若未曾加入則收錄
      if (item.name && !itemMap.has(item.name)) {
        itemMap.set(item.name, {
          name: item.name,
          unitPrice: item.unitPrice,
          category: item.category,
        });
      }
    }
  }

  return sortByNameNaturally(Array.from(itemMap.values()));
}
