
export interface ExpenseItem {
  id: string;
  type: 'item' | 'discount';
  name: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  category: string;
}

/**
 * 消費支出表記錄介面 (IndexedDB expenses 表資料結構)
 * 記錄單筆消費支出交易之完整細節，包含國內與海外交易、發票資訊及明細品項
 */
export interface ExpenseRecord {
  /** 本地資料庫主鍵，自動遞增識別碼 (選填，新增時由 IndexedDB 自動產生) */
  id?: number;
  date: string;
  merchant: string;
  paymentMethod: string;
  totalAmount: number;
  isForeign: boolean;
  currency?: string;
  foreignAmount?: number;
  netTwdAmount?: number;
  fee?: number;
  exchangeRate?: number;
  invoiceNumber?: string;
  invoiceRandomCode?: string;
  items: ExpenseItem[];
  note?: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * 收入表記錄介面 (IndexedDB incomes 表資料結構)
 * 記錄各類收入來源、入帳帳戶與到帳金額，支援外幣收入與手續費內扣換算
 */
export interface IncomeRecord {
  /** 本地資料庫主鍵，自動遞增識別碼 (選填，新增時由 IndexedDB 自動產生) */
  id?: number;
  date: string;
  source: string;
  category: string;
  amount: number;
  isForeign: boolean;
  currency?: string;
  foreignAmount?: number;
  fee?: number;
  exchangeRate?: number;
  note?: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * 每月回饋表記錄介面 (IndexedDB rewards 表資料結構)
 * 記錄信用卡回饋、行動支付點數等非固定月份之進帳回饋
 */
export interface MonthlyReward {
  /** 本地資料庫主鍵，自動遞增識別碼 (選填，新增時由 IndexedDB 自動產生) */
  id?: number;
  yearMonth: string;
  sourceName: string;
  amount: number;
  note?: string;
  createdAt: number;
}

export interface FinancialSummary {
  totalIncome: number;
  totalExpense: number;
  balance: number;
}

/**
 * 分類資料表記錄介面 (IndexedDB categories 表資料結構)
 * 依規格書 L56 建立之支出與收入分類維護模型
 */
export interface CategoryRecord {
  /** 本地資料庫主鍵，自動遞增識別碼 (選填，新增時由 IndexedDB 自動產生) */
  id?: number;
  name: string;
  type: 'expense' | 'income';
  isDefault: boolean;
  isPreferred?: boolean;
}

export type CategoryType = CategoryRecord['type'];

/**
 * 支付方式表記錄介面 (IndexedDB paymentMethods 表資料結構)
 */
export interface PaymentMethodRecord {
  /** 本地資料庫主鍵，自動遞增識別碼 (選填，新增時由 IndexedDB 自動產生) */
  id?: number;
  name: string;
  isDefault?: boolean;
  isPreferred?: boolean;
}

export type TransactionEditTarget =
  | { type: 'expense'; data: ExpenseRecord }
  | { type: 'income'; data: IncomeRecord }
  | { type: 'reward'; data: MonthlyReward };

/**
 * 收入來源表記錄介面 (IndexedDB incomeSources 表資料結構)
 */
export interface IncomeSourceRecord {
  /** 本地資料庫主鍵，自動遞增識別碼 (選填，新增時由 IndexedDB 自動產生) */
  id?: number;
  name: string;
  isDefault?: boolean;
  isPreferred?: boolean;
}

/**
 * 回饋來源表記錄介面 (IndexedDB rewardSources 表資料結構)
 */
export interface RewardSourceRecord {
  /** 本地資料庫主鍵，自動遞增識別碼 (選填，新增時由 IndexedDB 自動產生) */
  id?: number;
  name: string;
  isDefault?: boolean;
  isPreferred?: boolean;
}

/**
 * 店家表記錄介面 (IndexedDB merchants 表資料結構)
 */
export interface MerchantRecord {
  /** 本地資料庫主鍵，自動遞增識別碼 (選填，新增時由 IndexedDB 自動產生) */
  id?: number;
  name: string;
  isDefault?: boolean;
  isPreferred?: boolean;
}

export interface BackupDataPayload {
  version: number;
  exportedAt: string;
  data: {
    expenses: ExpenseRecord[];
    incomes: IncomeRecord[];
    rewards: MonthlyReward[];
    categories: CategoryRecord[];
    paymentMethods?: PaymentMethodRecord[];
    incomeSources?: IncomeSourceRecord[];
    rewardSources?: RewardSourceRecord[];
    merchants?: MerchantRecord[];
  };
}

export interface BackupTableCounts {
  expenses: number;
  incomes: number;
  rewards: number;
  categories: number;
  paymentMethods: number;
  incomeSources: number;
  rewardSources: number;
  merchants: number;
}

export interface BackupImportPreviewItems {
  expenses: Omit<ExpenseRecord, 'id'>[];
  incomes: Omit<IncomeRecord, 'id'>[];
  rewards: Omit<MonthlyReward, 'id'>[];
  categories: Omit<CategoryRecord, 'id'>[];
  paymentMethods: Omit<PaymentMethodRecord, 'id'>[];
  incomeSources: Omit<IncomeSourceRecord, 'id'>[];
  rewardSources: Omit<RewardSourceRecord, 'id'>[];
  merchants: Omit<MerchantRecord, 'id'>[];
}

export interface BackupImportPreviewData {
  exportedAt?: string;
  toAdd: BackupImportPreviewItems;
  toAddCount: BackupTableCounts;
  skippedCount: BackupTableCounts;
  totalToAdd: number;
  totalSkipped: number;
}

export interface BackupImportPreviewResult {
  success: boolean;
  preview?: BackupImportPreviewData;
  error?: string;
}

export interface ImportBackupResult {
  success: boolean;
  importedCount: BackupTableCounts;
  skippedCount: BackupTableCounts;
  error?: string;
}

