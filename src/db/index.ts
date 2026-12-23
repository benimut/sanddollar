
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

let dbCounter = 0;

export const DEFAULT_CATEGORIES: Array<Omit<CategoryRecord, 'id'>> = [
  { name: '餐飲', type: 'expense', isDefault: true },
  { name: '交通', type: 'expense', isDefault: true },
  { name: '生活', type: 'expense', isDefault: true },
  { name: '娛樂', type: 'expense', isDefault: true },
  { name: '醫療', type: 'expense', isDefault: true },
  { name: '其他', type: 'expense', isDefault: true },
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
  expenses!: Table<ExpenseRecord, number>;
  incomes!: Table<IncomeRecord, number>;
  rewards!: Table<MonthlyReward, number>;
  categories!: Table<CategoryRecord, number>;
  paymentMethods!: Table<PaymentMethodRecord, number>;
  incomeSources!: Table<IncomeSourceRecord, number>;
  rewardSources!: Table<RewardSourceRecord, number>;
  merchants!: Table<MerchantRecord, number>;

  constructor(dbName?: string) {
    const name = dbName ?? (dbCounter === 0 ? 'MobileExpenseTrackerDB' : `MobileExpenseTrackerDB_${dbCounter}`);
    dbCounter++;
    super(name);

    this.version(3).stores({
      expenses: '++id, date, merchant, paymentMethod, totalAmount, isForeign',
      incomes: '++id, date, source, category, amount, isForeign',
      rewards: '++id, yearMonth, sourceName',
      categories: '++id, name, type, isDefault, [type+name]',
      paymentMethods: '++id, name, isDefault',
    });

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
  }
}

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

function resolvePreferredName<T extends { name: string; isPreferred?: boolean }>(records: T[]): string {
  if (records.length === 0) return '';
  const preferred = records.find((r) => r.isPreferred === true);
  if (preferred) return preferred.name;
  return sortByNameNaturally(records)[0]?.name ?? '';
}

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

  const rawName = typeof category.name === 'string' ? category.name.trim() : '';
  const cleanName = rawName.length > 0 ? rawName : '其他';

  return await db.transaction('rw', db.categories, async () => {
    const existing = await db.categories
      .where('[type+name]')
      .equals([category.type, cleanName])
      .first();

    if (existing) {
      if (rawName.length === 0) {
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

  const sameTypeRecords = await db.categories.where('type').equals(existing.type).toArray();
  const dup = sameTypeRecords.find((c) => c.id !== id && c.name.trim() === cleanName);
  if (dup) {
    throw new Error(`分類「${cleanName}」已存在`);
  }

  if (existing.name.trim() === cleanName) {
    return 1;
  }

  const oldName = existing.name;

  return await db.transaction('rw', [db.categories, db.expenses, db.incomes], async () => {
    await db.categories.update(id, { name: cleanName });

    if (existing.type === 'expense') {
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
      const incomes = await db.incomes.where('category').equals(oldName).toArray();
      for (const inc of incomes) {
        await db.incomes.update(inc.id!, { category: cleanName });
      }
    }

    return 1;
  });
}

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

export async function setPreferredCategory(id: number): Promise<void> {
  await db.transaction('rw', db.categories, async () => {
    const target = await db.categories.get(id);
    if (!target) return;
    const sameTypeRecords = await db.categories.where('type').equals(target.type).toArray();
    await markPreferredInRecords(db.categories, id, sameTypeRecords);
  });
}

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

async function deleteItemAndEnsurePreferred<
  T extends { id?: number; name: string; isPreferred?: boolean }
>(table: Table<T, number>, id: number): Promise<void> {
  await db.transaction('rw', table, async () => {
    await table.delete(id);
    const remaining = await table.toArray();
    await ensurePreferredInRecords(table, remaining);
  });
}

async function setPreferredInTable<T extends { id?: number; isPreferred?: boolean }>(
  table: Table<T, number>,
  id: number
): Promise<void> {
  await db.transaction('rw', table, async () => {
    const records = await table.toArray();
    await markPreferredInRecords(table, id, records);
  });
}

async function getPreferredItemName<T extends { name: string; isPreferred?: boolean }>(
  table?: Table<T, number>
): Promise<string> {
  if (!table) return '';
  const records = await table.toArray();
  return resolvePreferredName(records);
}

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

export async function addExpense(record: ExpenseRecord): Promise<number> {
  const id = await db.expenses.add(record);
  return id as number;
}

export async function getExpenses(): Promise<ExpenseRecord[]> {
  return await db.expenses.toArray();
}

export async function addIncome(record: IncomeRecord): Promise<number> {
  const id = await db.incomes.add(record);
  return id as number;
}

export async function getIncomes(): Promise<IncomeRecord[]> {
  return await db.incomes.toArray();
}

export async function addReward(record: MonthlyReward): Promise<number> {
  const id = await db.rewards.add(record);
  return id as number;
}

export async function getRewards(): Promise<MonthlyReward[]> {
  return await db.rewards.toArray();
}

export async function deleteExpense(id: number): Promise<void> {
  await db.expenses.delete(id);
}

export async function updateExpense(
  id: number,
  changes: Partial<ExpenseRecord>
): Promise<number> {
  return await db.expenses.update(id, changes);
}

export async function deleteIncome(id: number): Promise<void> {
  await db.incomes.delete(id);
}

export async function updateIncome(
  id: number,
  changes: Partial<IncomeRecord>
): Promise<number> {
  return await db.incomes.update(id, changes);
}

export async function deleteReward(id: number): Promise<void> {
  await db.rewards.delete(id);
}

export async function updateReward(
  id: number,
  changes: Partial<MonthlyReward>
): Promise<number> {
  return await db.rewards.update(id, changes);
}

export const DEFAULT_PAYMENT_METHODS: string[] = [];

export async function getPaymentMethods(): Promise<string[]> {
  return fetchDistinctNames(db.paymentMethods);
}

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

export async function deletePaymentMethod(id: number): Promise<void> {
  await deleteItemAndEnsurePreferred(db.paymentMethods, id);
}

export async function setPreferredPaymentMethod(id: number): Promise<void> {
  await setPreferredInTable(db.paymentMethods, id);
}

export async function getPreferredPaymentMethod(): Promise<string> {
  return getPreferredItemName(db.paymentMethods);
}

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

export async function deleteIncomeSource(id: number): Promise<void> {
  await deleteItemAndEnsurePreferred(db.incomeSources, id);
}

export async function setPreferredIncomeSource(id: number): Promise<void> {
  await setPreferredInTable(db.incomeSources, id);
}

export async function getPreferredIncomeSource(): Promise<string> {
  return getPreferredItemName(db.incomeSources);
}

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

export async function deleteRewardSource(id: number): Promise<void> {
  await deleteItemAndEnsurePreferred(db.rewardSources, id);
}

export async function setPreferredRewardSource(id: number): Promise<void> {
  await setPreferredInTable(db.rewardSources, id);
}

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

  clearMerchantItemsCache();
}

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

export async function deleteMerchant(id: number): Promise<void> {
  if (db.merchants) {
    await db.merchants.delete(id);
  }
}

export async function togglePreferredMerchant(id: number): Promise<void> {
  if (!db.merchants) return;
  const record = await db.merchants.get(id);
  if (!record) return;
  await db.merchants.update(id, { isPreferred: !record.isPreferred });
}

interface CachedMerchantEntry {
  type: 'item' | 'discount';
  name: string;
  unitPrice: number;
  category: string;
}

const MAX_MERCHANT_CACHE_SIZE = 100;
const merchantItemsCache = new Map<string, CachedMerchantEntry[]>();

export function clearMerchantItemsCache(): void {
  merchantItemsCache.clear();
}

export function cacheMerchantItems(merchant: string, items: ExpenseItem[]): void {
  const cleanMerchant = merchant ? merchant.trim() : '';
  if (!cleanMerchant || !items || items.length === 0) return;
  const list = [...(merchantItemsCache.get(cleanMerchant) || [])];
  for (const it of items) {
    const cleanName = it.name ? it.name.trim() : '';
    if (!cleanName) continue;
    const entryType: 'item' | 'discount' = it.type === 'discount' ? 'discount' : 'item';
    const entry: CachedMerchantEntry = {
      type: entryType,
      name: cleanName,
      unitPrice: entryType === 'discount' ? Math.abs(it.unitPrice) : it.unitPrice,
      category: it.category,
    };
    const existingIdx = list.findIndex((x) => x.type === entryType && x.name === cleanName);
    if (existingIdx >= 0) {
      list[existingIdx] = entry;
    } else {
      list.push(entry);
    }
  }
  if (!merchantItemsCache.has(cleanMerchant) && merchantItemsCache.size >= MAX_MERCHANT_CACHE_SIZE) {
    const oldestKey = merchantItemsCache.keys().next().value;
    if (oldestKey !== undefined) {
      merchantItemsCache.delete(oldestKey);
    }
  }
  merchantItemsCache.set(cleanMerchant, list);
}

function compareExpensesChronologically(a: ExpenseRecord, b: ExpenseRecord): number {
  const dateDiff = (a.date || '').localeCompare(b.date || '');
  if (dateDiff !== 0) return dateDiff;
  const timeDiff = (a.updatedAt ?? a.createdAt ?? 0) - (b.updatedAt ?? b.createdAt ?? 0);
  if (timeDiff !== 0) return timeDiff;
  return (a.id ?? 0) - (b.id ?? 0);
}

export async function getItemsByMerchant(
  merchant: string,
  type: 'item' | 'discount' = 'item'
): Promise<Array<{ name: string; unitPrice: number; category: string }>> {
  if (!merchant || merchant.trim() === '') {
    return [];
  }

  const cleanMerchant = merchant.trim();
  const itemMap = new Map<string, { name: string; unitPrice: number; category: string }>();

  const cached = merchantItemsCache.get(cleanMerchant);
  if (cached && Array.isArray(cached)) {
    for (const it of cached) {
      if (it.type !== type) continue;
      itemMap.set(it.name, {
        name: it.name,
        unitPrice: type === 'discount' ? Math.abs(it.unitPrice) : it.unitPrice,
        category: it.category,
      });
    }
  }

  const expenses = await db.expenses
    .where('merchant')
    .equals(cleanMerchant)
    .toArray();

  expenses.sort(compareExpensesChronologically);

  for (const expense of expenses) {
    if (!expense.items || !Array.isArray(expense.items)) {
      continue;
    }

    for (const item of expense.items) {
      const itemType: 'item' | 'discount' = item.type === 'discount' ? 'discount' : 'item';
      if (itemType !== type) {
        continue;
      }

      const cleanName = item.name ? item.name.trim() : '';
      if (cleanName) {
        itemMap.set(cleanName, {
          name: cleanName,
          unitPrice: type === 'discount' ? Math.abs(item.unitPrice) : item.unitPrice,
          category: item.category,
        });
      }
    }
  }

  return sortByNameNaturally(Array.from(itemMap.values()));
}

export async function getLastPaymentMethodByMerchant(merchant: string): Promise<string | null> {
  if (!merchant || merchant.trim() === '') {
    return null;
  }

  const cleanMerchant = merchant.trim();
  const expenses = await db.expenses
    .where('merchant')
    .equals(cleanMerchant)
    .toArray();

  if (expenses.length === 0) {
    return null;
  }

  expenses.sort(compareExpensesChronologically);

  for (let i = expenses.length - 1; i >= 0; i--) {
    const pm = expenses[i]?.paymentMethod?.trim();
    if (pm) {
      return pm;
    }
  }

  return null;
}
