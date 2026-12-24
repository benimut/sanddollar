export type UnifiedTab = 'list' | 'entry' | 'assets' | 'report' | 'settings';

export type UnifiedAccountKind = 'daily' | 'investment';

export type UnifiedTransactionType = 'expense' | 'income' | 'transfer';

export type SettlementStatus = 'settled' | 'pending_settlement';

export type ReportSubTab = 'daily' | 'investment' | 'market';

export const DEFAULT_DAILY_ACCOUNT_ID = 'daily:twd';
export const EXTERNAL_FUND_ACCOUNT_ID = 'external';
export const BASE_CURRENCY_CODE = 'TWD';

export interface UnifiedCurrency {
  code: string;
  label: string;
  symbol: string;
  isBase?: boolean;
}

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
  legacyAccountId?: number;
}

export interface UnifiedExpenseLine {
  id: string;
  type: 'item' | 'discount';
  name: string;
  category: string;
  quantity: number;
  unitPrice: number;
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
  assetType?: string;
  quantity?: number;
  unitPrice?: number;
  remainingQuantity?: number;
  realizedPnl?: number;
  allocationMode?: 'fifo' | 'manual';
  lotAllocations?: UnifiedLotAllocation[];
  splitSummary?: string;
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
  assetType?: string;
  currency: string;
  quantity: number;
  avgCost: number;
  totalCost: number;
  currentPrice?: number;
  priceDate?: string;
  priceSource?: string;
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

export interface UpdateAccountInput {
  id: string;
  name: string;
  initialBalance: number;
  initialDate: string;
  note?: string;
}

export interface UnifiedBackupPreview {
  exportedAt?: string;
  addedAccounts: number;
  addedTransactions: number;
  addedCurrencies: number;
  skippedTransactions: number;
  rawText: string;
}

export interface UnifiedBackupPayload {
  version: number;
  exportedAt: string;
  currencies?: UnifiedCurrency[];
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
  listCurrencies(): Promise<UnifiedCurrency[]>;
  saveCurrency(currency: Omit<UnifiedCurrency, 'isBase'>): Promise<UnifiedCurrency[]>;
  deleteCurrency(code: string): Promise<UnifiedCurrency[]>;
  listAccounts(): Promise<UnifiedAccount[]>;
  createAccount(input: NewAccountInput): Promise<UnifiedAccount>;
  updateAccount(input: UpdateAccountInput): Promise<void>;
  deleteAccount(accountId: string): Promise<{ ok: boolean; error?: string }>;
  listTransactions(): Promise<UnifiedTransaction[]>;
  saveTransaction(tx: Omit<UnifiedTransaction, 'id' | 'createdAt'> & { id?: string }): Promise<UnifiedTransaction>;
  settleForeignTransaction(id: string, twdAmount: number, fee: number): Promise<UnifiedTransaction | null>;
  deleteTransaction(id: string): Promise<{ ok: boolean; error?: string }>;
  listHoldings(): Promise<UnifiedHolding[]>;
  applyStockSplit(input: StockSplitInput): Promise<void>;
  updateManualPrice(symbol: string, price: number, date?: string, currency?: string): Promise<void>;
  updateManualFx(baseCurrency: string, rate: number, date?: string): Promise<void>;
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
  getHoldingsValuationTwd(
    holdings: UnifiedHolding[],
  ): Promise<
    { ok: true; totalCostTwd: number; totalUnrealizedPnlTwd: number } | { ok: false; error: string }
  >;
  getTopItemsTwd(
    transactions: UnifiedTransaction[],
    accounts: UnifiedAccount[],
  ): Promise<{ ok: true; items: Array<{ name: string; amountTwd: number }> } | { ok: false; error: string }>;
  getMonthlyTrendTwd(
    transactions: UnifiedTransaction[],
    accounts: UnifiedAccount[],
    months: string[],
  ): Promise<
    | { ok: true; rows: Array<{ month: string; expenseTwd: number; incomeTwd: number }> }
    | { ok: false; error: string }
  >;
  getInvestmentTrendTwd(
    transactions: UnifiedTransaction[],
    accounts: UnifiedAccount[],
  ): Promise<{ ok: true; points: Array<{ date: string; cumulativeTwd: number }> } | { ok: false; error: string }>;
  exportUnifiedBackup(): Promise<string>;
  previewUnifiedBackup(jsonText: string): Promise<UnifiedBackupPreview>;
  importUnifiedBackup(jsonText: string): Promise<{ addedTransactions: number; addedAccounts: number }>;
  exportTransactionsCsv(): Promise<string>;
  exportRealizedPnlCsv(): Promise<string>;
  clearAllData(): Promise<void>;
}

export const BASE_CURRENCY: UnifiedCurrency = {
  code: BASE_CURRENCY_CODE,
  label: '台幣',
  symbol: '$',
  isBase: true,
};

export function getCurrencyLabelFromList(code: string, list: UnifiedCurrency[]): string {
  return list.find((c) => c.code === code)?.label ?? (code === 'TWD' ? '台幣' : code);
}

export function getCurrencySymbolFromList(code: string, list: UnifiedCurrency[]): string {
  return list.find((c) => c.code === code)?.symbol ?? (code === 'TWD' ? '$' : `${code} `);
}

export const INVESTMENT_EXPENSE_CATEGORIES = ['買入證券', '新股申購'] as const;
export const INVESTMENT_INCOME_CATEGORIES = ['賣出證券', '現金股利', '借券費', '存款息'] as const;
