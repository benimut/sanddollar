/**
 * @file backup.ts
 * @description Sanddollar 本機 JSON 資料備份與合併匯入工具模組
 * 支援純本地匯出 (exportBackupData)、匯入前差異預覽 (previewBackupImport) 與嚴謹格式驗證合併匯入 (importBackupData)。
 * 匯入一律採用安全合併 (merge) 模式，保留系統既有資料並自動比對去重，確保資料不遺失且不重複寫入。
 */

import type { Table } from 'dexie';
import { TrackerDatabase, db, ensureAllPreferredDefaults, clearMerchantItemsCache } from '@/db';
import type {
  ExpenseRecord,
  IncomeRecord,
  MonthlyReward,
  CategoryRecord,
  PaymentMethodRecord,
  IncomeSourceRecord,
  RewardSourceRecord,
  MerchantRecord,
  BackupDataPayload,
  BackupTableCounts,
  BackupImportPreviewData,
  BackupImportPreviewItems,
  BackupImportPreviewResult,
  ImportBackupResult,
} from '@/types';

export type {
  BackupDataPayload,
  BackupTableCounts,
  BackupImportPreviewData,
  BackupImportPreviewItems,
  BackupImportPreviewResult,
  ImportBackupResult,
};

/**
 * 建立全零的 8 表筆數統計物件
 */
function createEmptyTableCounts(): BackupTableCounts {
  return {
    expenses: 0,
    incomes: 0,
    rewards: 0,
    categories: 0,
    paymentMethods: 0,
    incomeSources: 0,
    rewardSources: 0,
    merchants: 0,
  };
}

/**
 * 計算 8 表筆數統計總和
 */
function sumTableCounts(counts: BackupTableCounts): number {
  return (
    counts.expenses +
    counts.incomes +
    counts.rewards +
    counts.categories +
    counts.paymentMethods +
    counts.incomeSources +
    counts.rewardSources +
    counts.merchants
  );
}

/**
 * 字串欄位正規化（非字串回傳空字串，字串執行 trim）
 */
function normalizeString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

/**
 * 數值欄位正規化（非合法有限數值回傳 null）
 */
function normalizeNullableNumber(val: unknown): number | null {
  return typeof val === 'number' && !Number.isNaN(val) ? val : null;
}

/**
 * 建立支出記錄之正規化內容指紋（忽略主鍵 id、updatedAt 與品項隨機 item.id）
 */
function buildExpenseFingerprint(record: ExpenseRecord): string {
  const normalizedItems = Array.isArray(record.items)
    ? record.items.map((item) => ({
        type: item?.type === 'discount' ? 'discount' : 'item',
        name: normalizeString(item?.name),
        quantity: normalizeNullableNumber(item?.quantity),
        unitPrice: normalizeNullableNumber(item?.unitPrice),
        subtotal: normalizeNullableNumber(item?.subtotal),
        category: normalizeString(item?.category),
      }))
    : [];

  return JSON.stringify({
    date: normalizeString(record.date),
    merchant: normalizeString(record.merchant),
    paymentMethod: normalizeString(record.paymentMethod),
    totalAmount: normalizeNullableNumber(record.totalAmount),
    isForeign: Boolean(record.isForeign),
    currency: normalizeString(record.currency),
    foreignAmount: normalizeNullableNumber(record.foreignAmount),
    netTwdAmount: normalizeNullableNumber(record.netTwdAmount),
    fee: normalizeNullableNumber(record.fee),
    exchangeRate: normalizeNullableNumber(record.exchangeRate),
    invoiceNumber: normalizeString(record.invoiceNumber),
    invoiceRandomCode: normalizeString(record.invoiceRandomCode),
    note: normalizeString(record.note),
    createdAt: normalizeNullableNumber(record.createdAt),
    items: normalizedItems,
  });
}

/**
 * 建立收入記錄之正規化內容指紋（忽略主鍵 id 與 updatedAt）
 */
function buildIncomeFingerprint(record: IncomeRecord): string {
  return JSON.stringify({
    date: normalizeString(record.date),
    source: normalizeString(record.source),
    category: normalizeString(record.category),
    amount: normalizeNullableNumber(record.amount),
    isForeign: Boolean(record.isForeign),
    currency: normalizeString(record.currency),
    foreignAmount: normalizeNullableNumber(record.foreignAmount),
    fee: normalizeNullableNumber(record.fee),
    exchangeRate: normalizeNullableNumber(record.exchangeRate),
    note: normalizeString(record.note),
    createdAt: normalizeNullableNumber(record.createdAt),
  });
}

/**
 * 建立每月回饋記錄之正規化內容指紋（忽略主鍵 id）
 */
function buildRewardFingerprint(record: MonthlyReward): string {
  return JSON.stringify({
    yearMonth: normalizeString(record.yearMonth),
    sourceName: normalizeString(record.sourceName),
    amount: normalizeNullableNumber(record.amount),
    note: normalizeString(record.note),
    createdAt: normalizeNullableNumber(record.createdAt),
  });
}

/**
 * 建立分類去重鍵值（同類型 + 正規化名稱）
 */
function buildCategoryKey(record: Pick<CategoryRecord, 'type' | 'name'>): string {
  return `${record.type}::${normalizeString(record.name)}`;
}

/**
 * 內部解析後之標準化備份結構
 */
interface NormalizedBackupPayload {
  exportedAt?: string;
  expenses: ExpenseRecord[];
  incomes: IncomeRecord[];
  rewards: MonthlyReward[];
  categories: CategoryRecord[];
  paymentMethods: PaymentMethodRecord[];
  incomeSources: IncomeSourceRecord[];
  rewardSources: RewardSourceRecord[];
  merchants: MerchantRecord[];
}

/**
 * 解析並嚴格驗證 JSON 備份字串之結構、陣列型別與單選預設項目唯一性
 *
 * @param jsonString - 待驗證的 JSON 備份字串
 * @returns 驗證通過時回傳標準化資料，失敗時回傳具體錯誤訊息
 */
function parseAndValidateBackupPayload(
  jsonString: string
): { valid: true; data: NormalizedBackupPayload } | { valid: false; error: string } {
  // 1. 解析 JSON 字串
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonString);
  } catch {
    return { valid: false, error: '無效的 JSON 字串格式' };
  }

  // 2. 驗證資料結構完整性
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, error: '備份資料格式錯誤：根節點必須為物件' };
  }

  const payload = parsed as Partial<BackupDataPayload>;

  if (typeof payload.version !== 'number' || Number.isNaN(payload.version)) {
    return { valid: false, error: '備份資料格式錯誤：缺少或無效的 version 版本號' };
  }

  if (!payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) {
    return { valid: false, error: '備份資料格式錯誤：缺少或無效的 data 結構' };
  }

  if (!Array.isArray(payload.data.expenses)) {
    return {
      valid: false,
      error: '備份資料格式錯誤：缺少或無效的 data 結構，expenses 表格必須為陣列',
    };
  }

  if (!Array.isArray(payload.data.incomes)) {
    return {
      valid: false,
      error: '備份資料格式錯誤：缺少或無效的 data 結構，incomes 表格必須為陣列',
    };
  }

  if (!Array.isArray(payload.data.rewards)) {
    return {
      valid: false,
      error: '備份資料格式錯誤：缺少或無效的 data 結構，rewards 表格必須為陣列',
    };
  }

  if (!Array.isArray(payload.data.categories)) {
    return { valid: false, error: '備份資料格式錯誤：categories 必須為陣列' };
  }

  if (payload.data.paymentMethods !== undefined && !Array.isArray(payload.data.paymentMethods)) {
    return { valid: false, error: '備份資料格式錯誤：paymentMethods 必須為陣列' };
  }

  if (payload.data.incomeSources !== undefined && !Array.isArray(payload.data.incomeSources)) {
    return { valid: false, error: '備份資料格式錯誤：incomeSources 必須為陣列' };
  }

  if (payload.data.rewardSources !== undefined && !Array.isArray(payload.data.rewardSources)) {
    return { valid: false, error: '備份資料格式錯誤：rewardSources 必須為陣列' };
  }

  if (payload.data.merchants !== undefined && !Array.isArray(payload.data.merchants)) {
    return { valid: false, error: '備份資料格式錯誤：merchants 必須為陣列' };
  }

  const categories = payload.data.categories;
  const paymentMethods = Array.isArray(payload.data.paymentMethods) ? payload.data.paymentMethods : [];
  const incomeSources = Array.isArray(payload.data.incomeSources) ? payload.data.incomeSources : [];
  const rewardSources = Array.isArray(payload.data.rewardSources) ? payload.data.rewardSources : [];
  const merchants = Array.isArray(payload.data.merchants) ? payload.data.merchants : [];

  // 3. 驗證單選預設設定表不可包含多筆 isPreferred: true（店家為多選常用，不限制）
  const preferredExpenseCategories = categories.filter(
    (c) => c && c.type === 'expense' && c.isPreferred === true
  );
  if (preferredExpenseCategories.length > 1) {
    return {
      valid: false,
      error: '備份資料格式錯誤：支出分類不可同時包含多筆預設項目 (isPreferred)',
    };
  }

  const preferredIncomeCategories = categories.filter(
    (c) => c && c.type === 'income' && c.isPreferred === true
  );
  if (preferredIncomeCategories.length > 1) {
    return {
      valid: false,
      error: '備份資料格式錯誤：收入分類不可同時包含多筆預設項目 (isPreferred)',
    };
  }

  if (paymentMethods.filter((m) => m && m.isPreferred === true).length > 1) {
    return {
      valid: false,
      error: '備份資料格式錯誤：支付方式不可同時包含多筆預設項目 (isPreferred)',
    };
  }

  if (incomeSources.filter((s) => s && s.isPreferred === true).length > 1) {
    return {
      valid: false,
      error: '備份資料格式錯誤：收入來源不可同時包含多筆預設項目 (isPreferred)',
    };
  }

  if (rewardSources.filter((r) => r && r.isPreferred === true).length > 1) {
    return {
      valid: false,
      error: '備份資料格式錯誤：回饋來源不可同時包含多筆預設項目 (isPreferred)',
    };
  }

  return {
    valid: true,
    data: {
      exportedAt: typeof payload.exportedAt === 'string' ? payload.exportedAt : undefined,
      expenses: payload.data.expenses,
      incomes: payload.data.incomes,
      rewards: payload.data.rewards,
      categories,
      paymentMethods,
      incomeSources,
      rewardSources,
      merchants,
    },
  };
}

/**
 * 比對備份資料與目標資料庫現況，計算實際將加入與略過的項目明細（純唯讀，僅與既有資料庫比對）
 *
 * @param payload - 已通過驗證之標準化備份資料
 * @param targetDb - 目標資料庫實例
 * @returns 合併預覽資料結構
 */
async function computeMergePlan(
  payload: NormalizedBackupPayload,
  targetDb: TrackerDatabase
): Promise<BackupImportPreviewData> {
  const existingExpenses = await targetDb.expenses.toArray();
  const existingIncomes = await targetDb.incomes.toArray();
  const existingRewards = await targetDb.rewards.toArray();
  const existingCategories = targetDb.categories ? await targetDb.categories.toArray() : [];
  const existingPaymentMethods = targetDb.paymentMethods ? await targetDb.paymentMethods.toArray() : [];
  const existingIncomeSources = targetDb.incomeSources ? await targetDb.incomeSources.toArray() : [];
  const existingRewardSources = targetDb.rewardSources ? await targetDb.rewardSources.toArray() : [];
  const existingMerchants = targetDb.merchants ? await targetDb.merchants.toArray() : [];

  // 建立既有資料指紋集合（僅包含目前系統資料庫既有記錄）
  const existingExpenseKeys = new Set(existingExpenses.map(buildExpenseFingerprint));
  const existingIncomeKeys = new Set(existingIncomes.map(buildIncomeFingerprint));
  const existingRewardKeys = new Set(existingRewards.map(buildRewardFingerprint));
  const existingCategoryKeys = new Set(existingCategories.map(buildCategoryKey));
  const existingPaymentMethodKeys = new Set(existingPaymentMethods.map((m) => normalizeString(m.name)));
  const existingIncomeSourceKeys = new Set(existingIncomeSources.map((s) => normalizeString(s.name)));
  const existingRewardSourceKeys = new Set(existingRewardSources.map((r) => normalizeString(r.name)));
  const existingMerchantKeys = new Set(existingMerchants.map((m) => normalizeString(m.name)));

  // 檢查系統既有單選設定表是否已存在預設項目（若已存在，新併入項目不覆蓋原預設）
  const hasPreferredExpenseCategory = existingCategories.some(
    (c) => c.type === 'expense' && c.isPreferred === true
  );
  const hasPreferredIncomeCategory = existingCategories.some(
    (c) => c.type === 'income' && c.isPreferred === true
  );
  const hasPreferredPaymentMethod = existingPaymentMethods.some((m) => m.isPreferred === true);
  const hasPreferredIncomeSource = existingIncomeSources.some((s) => s.isPreferred === true);
  const hasPreferredRewardSource = existingRewardSources.some((r) => r.isPreferred === true);

  const toAdd: BackupImportPreviewItems = {
    expenses: [],
    incomes: [],
    rewards: [],
    categories: [],
    paymentMethods: [],
    incomeSources: [],
    rewardSources: [],
    merchants: [],
  };
  const skippedCount = createEmptyTableCounts();

  for (const item of payload.expenses) {
    if (existingExpenseKeys.has(buildExpenseFingerprint(item))) {
      skippedCount.expenses++;
    } else {
      const { id: _id, ...rest } = item;
      toAdd.expenses.push(rest);
    }
  }

  for (const item of payload.incomes) {
    if (existingIncomeKeys.has(buildIncomeFingerprint(item))) {
      skippedCount.incomes++;
    } else {
      const { id: _id, ...rest } = item;
      toAdd.incomes.push(rest);
    }
  }

  for (const item of payload.rewards) {
    if (existingRewardKeys.has(buildRewardFingerprint(item))) {
      skippedCount.rewards++;
    } else {
      const { id: _id, ...rest } = item;
      toAdd.rewards.push(rest);
    }
  }

  if (targetDb.categories) {
    for (const item of payload.categories) {
      if (existingCategoryKeys.has(buildCategoryKey(item))) {
        skippedCount.categories++;
      } else {
        const { id: _id, ...rest } = item;
        const groupHasPreferred =
          rest.type === 'expense' ? hasPreferredExpenseCategory : hasPreferredIncomeCategory;
        toAdd.categories.push(
          groupHasPreferred && rest.isPreferred ? { ...rest, isPreferred: false } : rest
        );
      }
    }
  }

  if (targetDb.paymentMethods) {
    for (const item of payload.paymentMethods) {
      if (existingPaymentMethodKeys.has(normalizeString(item.name))) {
        skippedCount.paymentMethods++;
      } else {
        const { id: _id, ...rest } = item;
        toAdd.paymentMethods.push(
          hasPreferredPaymentMethod && rest.isPreferred ? { ...rest, isPreferred: false } : rest
        );
      }
    }
  }

  if (targetDb.incomeSources) {
    for (const item of payload.incomeSources) {
      if (existingIncomeSourceKeys.has(normalizeString(item.name))) {
        skippedCount.incomeSources++;
      } else {
        const { id: _id, ...rest } = item;
        toAdd.incomeSources.push(
          hasPreferredIncomeSource && rest.isPreferred ? { ...rest, isPreferred: false } : rest
        );
      }
    }
  }

  if (targetDb.rewardSources) {
    for (const item of payload.rewardSources) {
      if (existingRewardSourceKeys.has(normalizeString(item.name))) {
        skippedCount.rewardSources++;
      } else {
        const { id: _id, ...rest } = item;
        toAdd.rewardSources.push(
          hasPreferredRewardSource && rest.isPreferred ? { ...rest, isPreferred: false } : rest
        );
      }
    }
  }

  if (targetDb.merchants) {
    for (const item of payload.merchants) {
      if (existingMerchantKeys.has(normalizeString(item.name))) {
        skippedCount.merchants++;
      } else {
        const { id: _id, ...rest } = item;
        toAdd.merchants.push(rest);
      }
    }
  }

  const toAddCount: BackupTableCounts = {
    expenses: toAdd.expenses.length,
    incomes: toAdd.incomes.length,
    rewards: toAdd.rewards.length,
    categories: toAdd.categories.length,
    paymentMethods: toAdd.paymentMethods.length,
    incomeSources: toAdd.incomeSources.length,
    rewardSources: toAdd.rewardSources.length,
    merchants: toAdd.merchants.length,
  };

  return {
    exportedAt: payload.exportedAt,
    toAdd,
    toAddCount,
    skippedCount,
    totalToAdd: sumTableCounts(toAddCount),
    totalSkipped: sumTableCounts(skippedCount),
  };
}

/**
 * 匯出本地 IndexedDB 資料庫資料為 JSON 字串
 * 包含支出、收入、回饋、分類、支付方式、收入來源、回饋來源與店家之完整備份
 *
 * @param dbInstance - 選填的資料庫實例，若未指定則使用全域預設 db
 * @returns 格式化後的 JSON 備份字串
 */
export async function exportBackupData(dbInstance?: TrackerDatabase): Promise<string> {
  const targetDb = dbInstance ?? db;

  const expenses = await targetDb.expenses.toArray();
  const incomes = await targetDb.incomes.toArray();
  const rewards = await targetDb.rewards.toArray();
  const allCategories = targetDb.categories ? await targetDb.categories.toArray() : [];
  const paymentMethods = targetDb.paymentMethods ? await targetDb.paymentMethods.toArray() : [];
  const incomeSources = targetDb.incomeSources ? await targetDb.incomeSources.toArray() : [];
  const rewardSources = targetDb.rewardSources ? await targetDb.rewardSources.toArray() : [];
  const merchants = targetDb.merchants ? await targetDb.merchants.toArray() : [];

  // 若資料庫為全新空資料庫（完全無支出、收入、回饋記錄且無任何自訂分類），匯出之各表格為空陣列；
  // 若包含任一筆使用者業務數據或自訂分類，則完整匯出所有分類記錄（含預設種子分類與自訂分類）
  const hasUserData =
    expenses.length > 0 ||
    incomes.length > 0 ||
    rewards.length > 0 ||
    paymentMethods.length > 0 ||
    incomeSources.length > 0 ||
    rewardSources.length > 0 ||
    merchants.length > 0 ||
    allCategories.some((c) => !c.isDefault);
  const categories = hasUserData ? allCategories : [];

  const payload: BackupDataPayload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    data: {
      expenses,
      incomes,
      rewards,
      categories,
      paymentMethods,
      incomeSources,
      rewardSources,
      merchants,
    },
  };

  return JSON.stringify(payload, null, 2);
}

/**
 * 預覽 JSON 備份合併匯入結果（純唯讀，不異動資料庫）
 * 用於在寫入前向使用者列出實際會新增的內容明細與已存在略過的筆數
 *
 * @param jsonString - 待預覽的 JSON 備份字串
 * @param dbInstance - 選填的資料庫實例，若未指定則使用全域預設 db
 * @returns 預覽結果（含驗證錯誤或合併預覽明細）
 */
export async function previewBackupImport(
  jsonString: string,
  dbInstance?: TrackerDatabase
): Promise<BackupImportPreviewResult> {
  const validated = parseAndValidateBackupPayload(jsonString);
  if (!validated.valid) {
    return {
      success: false,
      error: validated.error,
    };
  }

  const targetDb = dbInstance ?? db;
  try {
    const preview = await computeMergePlan(validated.data, targetDb);
    return {
      success: true,
      preview,
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : '讀取資料庫比對備份時發生未知錯誤',
    };
  }
}

/**
 * 以合併（merge）模式匯入 JSON 備份資料至本地 IndexedDB 資料庫
 * 永遠保留系統既有資料，僅將尚未存在的新記錄去除主鍵 id 後安全追加寫入
 *
 * @param jsonString - 待匯入的 JSON 備份字串
 * @param dbInstance - 選填的資料庫實例，若未指定則使用全域預設 db
 * @returns 匯入結果、實際新增筆數與略過重複筆數統計
 */
export async function importBackupData(
  jsonString: string,
  dbInstance?: TrackerDatabase
): Promise<ImportBackupResult> {
  const emptyCount = createEmptyTableCounts();

  const validated = parseAndValidateBackupPayload(jsonString);
  if (!validated.valid) {
    return {
      success: false,
      importedCount: emptyCount,
      skippedCount: createEmptyTableCounts(),
      error: validated.error,
    };
  }

  const targetDb = dbInstance ?? db;
  const tables: Table[] = [targetDb.expenses, targetDb.incomes, targetDb.rewards];
  if (targetDb.categories) tables.push(targetDb.categories);
  if (targetDb.paymentMethods) tables.push(targetDb.paymentMethods);
  if (targetDb.incomeSources) tables.push(targetDb.incomeSources);
  if (targetDb.rewardSources) tables.push(targetDb.rewardSources);
  if (targetDb.merchants) tables.push(targetDb.merchants);

  try {
    let plan!: BackupImportPreviewData;

    await targetDb.transaction('rw', tables, async () => {
      plan = await computeMergePlan(validated.data, targetDb);

      if (plan.toAdd.expenses.length > 0) {
        await targetDb.expenses.bulkAdd(plan.toAdd.expenses as ExpenseRecord[]);
      }
      if (plan.toAdd.incomes.length > 0) {
        await targetDb.incomes.bulkAdd(plan.toAdd.incomes as IncomeRecord[]);
      }
      if (plan.toAdd.rewards.length > 0) {
        await targetDb.rewards.bulkAdd(plan.toAdd.rewards as MonthlyReward[]);
      }
      if (targetDb.categories && plan.toAdd.categories.length > 0) {
        await targetDb.categories.bulkAdd(plan.toAdd.categories as CategoryRecord[]);
      }
      if (targetDb.paymentMethods && plan.toAdd.paymentMethods.length > 0) {
        await targetDb.paymentMethods.bulkAdd(plan.toAdd.paymentMethods as PaymentMethodRecord[]);
      }
      if (targetDb.incomeSources && plan.toAdd.incomeSources.length > 0) {
        await targetDb.incomeSources.bulkAdd(plan.toAdd.incomeSources as IncomeSourceRecord[]);
      }
      if (targetDb.rewardSources && plan.toAdd.rewardSources.length > 0) {
        await targetDb.rewardSources.bulkAdd(plan.toAdd.rewardSources as RewardSourceRecord[]);
      }
      if (targetDb.merchants && plan.toAdd.merchants.length > 0) {
        await targetDb.merchants.bulkAdd(plan.toAdd.merchants as MerchantRecord[]);
      }
    });

    // 確保舊版備份合併後各非空設定清單皆具備預設項目
    await ensureAllPreferredDefaults(targetDb);

    // 若更新了全域預設資料庫之支出記錄，清空店家品項快取以保持推薦清單一致
    if (targetDb === db && plan.toAddCount.expenses > 0) {
      clearMerchantItemsCache();
    }

    return {
      success: true,
      importedCount: plan.toAddCount,
      skippedCount: plan.skippedCount,
    };
  } catch (err) {
    return {
      success: false,
      importedCount: createEmptyTableCounts(),
      skippedCount: createEmptyTableCounts(),
      error: err instanceof Error ? err.message : '寫入資料庫時發生未知錯誤',
    };
  }
}
