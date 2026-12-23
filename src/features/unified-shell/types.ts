export type UnifiedTab = 'list' | 'entry' | 'assets' | 'report' | 'settings';

export type UnifiedAccountKind = 'daily' | 'investment';

export type UnifiedTransactionType = 'expense' | 'income' | 'transfer';

export type SettlementStatus = 'settled' | 'pending_settlement';

export type ReportSubTab = 'daily' | 'investment' | 'market';

export const DEFAULT_DAILY_ACCOUNT_ID = 'daily:twd';
export const EXTERNAL_FUND_ACCOUNT_ID = 'external';

export interface UnifiedAccount {
  id: string;
  name: string;
  kind: UnifiedAccountKind;
  currency: string;
  initialBalance: number;
  initialDate: string;
  balance: number;
  marketValue?: number;
  note?: string;
  isDefault?: boolean;
  canDelete?: boolean;
}

export interface UnifiedExpenseLine {
  id: string;
  name: string;
  amount: number;
  foreignAmount?: number;
}

export interface UnifiedLotAllocation {
  lotId: string;
  quantity: number;
}

export interface UnifiedTransaction {
  id: string;
  accountId: string;
  toAccountId?: string;
  fromCurrency?: string;
  toCurrency?: string;
  type: UnifiedTransactionType;
  category: string;
  date: string;
  amount: number | null;
  toAmount?: number;
  exchangeRate?: number;
  fee?: number;
  toFee?: number;
  tax?: number;
  merchant?: string;
  paymentMethod?: string;
  source?: string;
  items?: UnifiedExpenseLine[];
  foreignCurrency?: string;
  foreignAmount?: number;
  settlementStatus: SettlementStatus;
  symbol?: string;
  assetName?: string;
  quantity?: number;
  unitPrice?: number;
  allocationMode?: 'fifo' | 'manual';
  lotAllocations?: UnifiedLotAllocation[];
  note?: string;
  createdAt: number;
  legacySource?: 'daily_expense' | 'daily_income' | 'daily_reward' | 'investment_event' | 'unified';
  legacyId?: number;
}

export interface UnifiedHoldingLot {
  id: string;
  buyDate: string;
  remainingQuantity: number;
  unitCost: number;
}

export interface UnifiedHolding {
  id: string;
  accountId: string;
  accountName: string;
  symbol: string;
  assetName: string;
  currency: string;
  quantity: number;
  avgCost: number;
  currentPrice?: number;
  marketValue?: number;
  unrealizedPnl?: number;
  unrealizedPnlRate?: number;
  lots: UnifiedHoldingLot[];
}

export interface StockSplitInput {
  accountId: string;
  symbol: string;
  date: string;
  actionKind: 'split' | 'reverse_split';
  numerator: number;
  denominator: number;
  cashRefund?: number;
  note?: string;
}

export type FxValuationResult =
  | { ok: true; totalTwd: number }
  | { ok: false; error: string };

export interface NewAccountInput {
  name: string;
  kind: UnifiedAccountKind;
  currency: string;
  initialBalance: number;
  initialDate: string;
  note?: string;
}

export interface UnifiedBackupPayload {
  version: number;
  exportedAt: string;
  unifiedAccounts: unknown[];
  unifiedTransactions: unknown[];
  unifiedSplits: unknown[];
  manualPrices: Record<string, number>;
}

export type CategoryBreakdownResult =
  | { ok: true; items: Array<{ name: string; amountTwd: number; ratio: number }> }
  | { ok: false; error: string };

export type HoldingsAllocationResult =
  | { ok: true; ratios: Record<string, number> }
  | { ok: false; error: string };

export interface UnifiedRepository {
  listAccounts(): Promise<UnifiedAccount[]>;
  createAccount(input: NewAccountInput): Promise<UnifiedAccount>;
  deleteAccount(accountId: string): Promise<boolean>;
  listTransactions(): Promise<UnifiedTransaction[]>;
  saveTransaction(tx: Omit<UnifiedTransaction, 'id' | 'createdAt'> & { id?: string }): Promise<UnifiedTransaction>;
  settleForeignTransaction(id: string, twdAmount: number, fee: number): Promise<UnifiedTransaction | null>;
  deleteTransaction(id: string): Promise<void>;
  listHoldings(): Promise<UnifiedHolding[]>;
  applyStockSplit(input: StockSplitInput): Promise<void>;
  updateManualPrice(symbol: string, price: number): Promise<void>;
  getTotalAssetsTwd(accounts: UnifiedAccount[]): Promise<FxValuationResult>;
  getSummaryTwd(
    transactions: UnifiedTransaction[],
    accounts: UnifiedAccount[],
  ): Promise<{ ok: true; expense: number; income: number } | { ok: false; error: string }>;
  getCategoryBreakdownTwd(
    transactions: UnifiedTransaction[],
    accounts: UnifiedAccount[],
    direction: 'expense' | 'income',
  ): Promise<CategoryBreakdownResult>;
  getHoldingsAllocationTwd(holdings: UnifiedHolding[]): Promise<HoldingsAllocationResult>;
  exportUnifiedBackup(): Promise<string>;
  importUnifiedBackup(jsonText: string): Promise<{ addedTransactions: number; addedAccounts: number }>;
  clearAllData(): Promise<void>;
}

export const CURRENCY_OPTIONS: ReadonlyArray<{ code: string; label: string; symbol: string }> = [
  { code: 'TWD', label: '台幣', symbol: '$' },
  { code: 'JPY', label: '日幣', symbol: '¥' },
  { code: 'USD', label: '美金', symbol: 'US$' },
  { code: 'EUR', label: '歐元', symbol: '€' },
  { code: 'KRW', label: '韓元', symbol: '₩' },
  { code: 'HKD', label: '港幣', symbol: 'HK$' },
  { code: 'GBP', label: '英鎊', symbol: '£' },
  { code: 'CNY', label: '人民幣', symbol: 'CN¥' },
];

export function getCurrencyLabel(code: string): string {
  return CURRENCY_OPTIONS.find((c) => c.code === code)?.label ?? code;
}

export function getCurrencySymbol(code: string): string {
  return CURRENCY_OPTIONS.find((c) => c.code === code)?.symbol ?? '';
}

export const DAILY_EXPENSE_CATEGORIES = ['餐飲', '日用品', '購物', '交通', '居住', '娛樂', '其他'] as const;
export const DAILY_INCOME_CATEGORIES = ['薪資', '獎金', '刷卡回饋', '利息', '其他'] as const;
export const INVESTMENT_EXPENSE_CATEGORIES = ['買入證券', '新股申購'] as const;
export const INVESTMENT_INCOME_CATEGORIES = ['賣出證券', '現金股利', '借券費', '存款息'] as const;
