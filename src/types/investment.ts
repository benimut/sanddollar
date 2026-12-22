
export type InvestmentCurrency = string;

export type InvestmentAssetType =
  | 'tw_stock'
  | 'tw_etf'
  | 'us_stock'
  | 'us_etf'
  | 'fund'
  | 'bond'
  | 'crypto'
  | 'index'
  | 'other'
  | (string & {});

export type InvestmentEventType =
  | 'deposit'
  | 'transfer'
  | 'dividend'
  | 'fx_exchange'
  | 'corporate_action'
  | 'buy'
  | 'sell'
  | 'withdraw';

export type CorporateActionKind = 'split' | 'reverse_split';

export type LotAllocationMode = 'fifo' | 'manual';

export type InvestmentTradeKind = 'market' | 'ipo';

export type InvestmentIncomeCategory = 'dividend' | 'securities_lending' | 'interest';

export interface LotAllocationItem {
  buyEventId: number;
  quantity: number;
}

/**
 * 投資帳戶資料結構（IndexedDB accounts 表）
 */
export interface InvestmentAccount {
  id?: number;
  name: string;
  initialCapitalTwd: number;
  initialCapitalDate: string;
  note?: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * 投資帳務事件資料結構（IndexedDB events 表）
 */
export interface InvestmentEvent {
  id?: number;
  accountId: number;
  date: string;
  type: InvestmentEventType;
  tradeKind?: InvestmentTradeKind;
  incomeCategory?: InvestmentIncomeCategory;
  currency: InvestmentCurrency;
  amount?: number;
  twdEquivalent?: number;
  targetAccountId?: number;
  fromCurrency?: InvestmentCurrency;
  fromAmount?: number;
  toCurrency?: InvestmentCurrency;
  toAmount?: number;
  symbol?: string;
  assetName?: string;
  assetType?: InvestmentAssetType;
  quantity?: number;
  unitPrice?: number;
  fee?: number;
  feeCurrency?: InvestmentCurrency;
  tax?: number;
  allocationMode?: LotAllocationMode;
  lotAllocations?: LotAllocationItem[];
  actionKind?: CorporateActionKind;
  ratioNumerator?: number;
  ratioDenominator?: number;
  note?: string;
  /** 外部券商原始委託書號或交易識別碼之單向不可逆短雜湊（16 位小寫 hex，僅供精準去重，絕不存明文） */
  externalRefHash?: string;
  syncedDailyType?: 'expense' | 'income';
  syncedDailyRecordId?: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * 市場收盤價／淨值歷史快照（IndexedDB priceSnapshots 表）
 */
export interface MarketPriceSnapshot {
  id?: number;
  symbol: string;
  date: string;
  price: number;
  currency: InvestmentCurrency;
  /** 行情資料來源名稱（例如：TWSE、Yahoo Finance、手動輸入） */
  source: string;
  updatedAt: number;
}

/**
 * 市場匯率歷史快照（IndexedDB fxSnapshots 表）
 */
export interface MarketFxSnapshot {
  id?: number;
  baseCurrency: InvestmentCurrency;
  quoteCurrency: InvestmentCurrency;
  date: string;
  rate: number;
  source: string;
  updatedAt: number;
}

export interface CashPoolState {
  currency: InvestmentCurrency;
  balance: number;
  totalTwdCost: number;
  avgRate: number;
  lastKnownAvgRate: number;
}

export interface AccountLedgerState {
  accountId: number;
  name: string;
  initialCapitalTwd: number;
  initialCapitalDate: string;
  netCapitalTwd: number;
  cashPools: Record<string, CashPoolState>;
}

export interface OpenLot {
  buyEventId: number;
  accountId: number;
  symbol: string;
  assetName?: string;
  assetType?: InvestmentAssetType;
  currency: InvestmentCurrency;
  buyDate: string;
  tradeKind?: InvestmentTradeKind;
  originalQuantity: number;
  remainingQuantity: number;
  originalTotalCost: number;
  remainingCost: number;
  remainingTwdCost: number;
  unitCost: number;
  buyFxRate: number;
}

export interface HoldingSummary {
  accountId: number;
  symbol: string;
  assetName?: string;
  assetType?: InvestmentAssetType;
  currency: InvestmentCurrency;
  totalQuantity: number;
  totalCost: number;
  avgUnitCost: number;
  totalCostTwd: number;
  currentPrice?: number;
  priceDate?: string;
  priceSource?: string;
  marketValue?: number;
  unrealizedPnl?: number;
  unrealizedPnlRate?: number;
  fxRateToTwd?: number;
  fxDate?: string;
  marketValueTwd?: number;
  unrealizedPnlTwd?: number;
}

export interface RealizedTrade {
  sellEventId: number;
  accountId: number;
  date: string;
  symbol: string;
  assetName?: string;
  assetType?: InvestmentAssetType;
  currency: InvestmentCurrency;
  quantity: number;
  unitPrice: number;
  fee: number;
  tax: number;
  grossProceeds: number;
  netProceeds: number;
  costBasis: number;
  realizedPnl: number;
  realizedPnlRate: number;
  twdNetProceeds: number;
  twdCostBasis: number;
  realizedPnlTwd: number;
  allocationMode: LotAllocationMode;
  allocations: LotAllocationItem[];
}

export interface RealizedFxDetail {
  eventId: number;
  accountId: number;
  date: string;
  eventType: 'fx_exchange' | 'withdraw';
  currency: InvestmentCurrency;
  foreignAmount: number;
  twdProceeds: number;
  twdCostBasis: number;
  realizedFxPnl: number;
}

export interface DividendRecord {
  eventId: number;
  accountId: number;
  date: string;
  symbol?: string;
  assetName?: string;
  currency: InvestmentCurrency;
  grossAmount: number;
  fee: number;
  netAmount: number;
  twdNetAmount: number;
  incomeCategory?: InvestmentIncomeCategory;
}

export type LedgerIssueCode =
  | 'NON_TWD_DEPOSIT'
  /** @deprecated 系統已允許台幣與外幣現金池為負值，帳務引擎不再產生此異常代碼（保留型別以維持向下相容） */
  | 'NEGATIVE_CASH'
  | 'OVERSOLD_LOT'
  | 'INVALID_TRANSFER'
  | 'ACCOUNT_IN_USE'
  | 'INVALID_EVENT'
  | 'INVALID_CORPORATE_ACTION'
  | 'UNKNOWN_ACCOUNT'
  | 'BEFORE_INITIAL_CAPITAL_DATE';

export interface LedgerIssue {
  code: LedgerIssueCode;
  message: string;
  date?: string;
  accountId?: number;
  eventId?: number;
  currency?: InvestmentCurrency;
  symbol?: string;
  shortage?: number;
}

export interface LedgerReplayOptions {
  priceSnapshots?: MarketPriceSnapshot[];
  fxSnapshots?: MarketFxSnapshot[];
}

export interface LedgerReplayResult {
  valid: boolean;
  issues: LedgerIssue[];
  accountStates: Record<number, AccountLedgerState>;
  totalNetCapitalTwd: number;
  openLots: OpenLot[];
  holdings: HoldingSummary[];
  realizedTrades: RealizedTrade[];
  realizedFxDetails: RealizedFxDetail[];
  dividendEvents: DividendRecord[];
  totalCashTwdEquivalent?: number;
  totalMarketValueTwd?: number;
  totalAssetsTwd?: number;
}

/**
 * 寫入前全時間序防呆試算異動描述（Discriminated Union）
 */
export type LedgerMutation =
  | { kind: 'upsert_event'; event: InvestmentEvent }
  | { kind: 'delete_event'; eventId: number }
  | { kind: 'upsert_account'; account: InvestmentAccount }
  | { kind: 'delete_account'; accountId: number }
  | { kind: 'batch_import_events'; events: InvestmentEvent[] };

export interface LedgerValidationResult {
  valid: boolean;
  issues: LedgerIssue[];
  replayResult?: LedgerReplayResult;
}

export interface DailySyncFormState {
  enabled: boolean;
  targetDailyType?: 'income' | 'expense';
  category: string;
  paymentMethod?: string;
  incomeSource?: string;
  merchant?: string;
}

export type InvestmentFormTab = 'trade' | 'cash' | 'dividend' | 'corporate_action';

export interface InvestmentFormPreset {
  tab?: InvestmentFormTab;
  tradeSide?: 'buy' | 'sell';
  tradeKind?: InvestmentTradeKind;
  incomeCategory?: InvestmentIncomeCategory;
  cashMode?: 'deposit' | 'withdraw' | 'fx_exchange' | 'transfer';
  accountId?: number;
  symbol?: string;
  assetName?: string;
  assetType?: InvestmentAssetType;
  currency?: InvestmentCurrency;
}

export const INVESTMENT_CURRENCIES: readonly string[] = [
  'TWD',
  'USD',
  'JPY',
  'EUR',
  'HKD',
  'CNY',
  'GBP',
];

export const INVESTMENT_ASSET_TYPE_OPTIONS: ReadonlyArray<{
  value: InvestmentAssetType;
  label: string;
}> = [
  { value: 'tw_stock', label: '台股' },
  { value: 'tw_etf', label: '台股 ETF' },
  { value: 'us_stock', label: '美股' },
  { value: 'us_etf', label: '美股 ETF' },
  { value: 'fund', label: '基金' },
  { value: 'bond', label: '債券' },
  { value: 'crypto', label: '加密貨幣' },
  { value: 'other', label: '其他' },
];

export const INVESTMENT_EVENT_TYPE_LABELS: Record<InvestmentEventType, string> = {
  buy: '買入',
  sell: '賣出',
  deposit: '入金',
  withdraw: '出金',
  fx_exchange: '換匯',
  transfer: '轉帳',
  dividend: '配息',
  corporate_action: '股票分割',
};

export const INVESTMENT_TRADE_KIND_LABELS: Record<InvestmentTradeKind, string> = {
  market: '一般買入',
  ipo: 'IPO 申購',
};

export const INVESTMENT_INCOME_CATEGORY_LABELS: Record<InvestmentIncomeCategory, string> = {
  dividend: '現金股利',
  securities_lending: '借券費',
  interest: '存款息',
};

export function getInvestmentEventDisplayLabel(
  event: Pick<InvestmentEvent, 'type' | 'tradeKind' | 'incomeCategory'>,
  baseLabels: Partial<Record<InvestmentEventType, string>> = INVESTMENT_EVENT_TYPE_LABELS,
): string {
  if (event.type === 'buy' && event.tradeKind === 'ipo') {
    return INVESTMENT_TRADE_KIND_LABELS.ipo;
  }
  if (event.type === 'dividend') {
    const category = event.incomeCategory ?? 'dividend';
    if (category !== 'dividend') {
      return INVESTMENT_INCOME_CATEGORY_LABELS[category] ?? INVESTMENT_EVENT_TYPE_LABELS.dividend;
    }
    return baseLabels.dividend ?? INVESTMENT_EVENT_TYPE_LABELS.dividend;
  }
  return baseLabels[event.type] ?? INVESTMENT_EVENT_TYPE_LABELS[event.type] ?? event.type;
}

export function normalizeEventTradeKindForFingerprint(
  event: Pick<InvestmentEvent, 'type' | 'tradeKind'>,
): string {
  if (event.type !== 'buy') return '';
  const raw = typeof event.tradeKind === 'string' ? event.tradeKind.trim() : '';
  return raw || 'market';
}

export function normalizeEventIncomeCategoryForFingerprint(
  event: Pick<InvestmentEvent, 'type' | 'incomeCategory'>,
): string {
  if (event.type !== 'dividend') return '';
  const raw = typeof event.incomeCategory === 'string' ? event.incomeCategory.trim() : '';
  return raw || 'dividend';
}

/**
 * 本機快取之雲端公開行情追蹤標的（IndexedDB trackedAssets 表，對應 Cloudflare D1）
 */
export interface TrackedAssetCacheRecord {
  symbol: string;
  assetName: string;
  assetType: string;
  currency: string;
  providerHint: string;
  lastSource: string;
  /** 是否為固定追蹤標的（如 0050 及其成分股，永不遭 LRU 淘汰） */
  isPinned?: boolean;
  isActive: boolean;
  /** 最近查詢時間（ISO 8601，供 LRU 排序） */
  lastAccessedAt?: string;
  backfillStatus?: 'pending' | 'done' | 'failed';
  backfillAttempts?: number;
  historyBackfilledFrom?: string | null;
  lastFetchedDate: string | null;
  lastError: string | null;
  updatedAt: string;
}

/**
 * 本機 Cloudflare D1 行情備份同步中繼資料（IndexedDB syncMetadata 表）
 */
export interface MarketSyncMetadata {
  key: 'market_backup';
  trackedUpdatedAt: string | null;
  pricesUpdatedAt: string | null;
  fxUpdatedAt: string | null;
  trackedCount: number;
  pricesCount: number;
  fxCount: number;
  syncedSymbolsKey?: string;
  lastCheckedAt: number;
  lastSyncedAt: number | null;
}

export interface MarketSyncStatusDto {
  trackedUpdatedAt: string | null;
  pricesUpdatedAt: string | null;
  fxUpdatedAt: string | null;
  trackedCount: number;
  pricesCount: number;
  fxCount: number;
}

export interface MarketBackupResponseDto {
  trackedAssets: TrackedAssetCacheRecord[];
  prices: Array<{
    symbol: string;
    date: string;
    price: number;
    currency: InvestmentCurrency;
    source: string;
    updatedAt: string;
  }>;
  fx: Array<{
    baseCurrency: InvestmentCurrency;
    quoteCurrency: InvestmentCurrency;
    date: string;
    rate: number;
    source: string;
    updatedAt: string;
  }>;
  status: MarketSyncStatusDto;
}

/**
 * Cloudflare KV 公開「代號-名稱對照表」單一條目
 */
export interface SymbolDirectoryItem {
  symbol: string;
  name: string;
  assetType: InvestmentAssetType;
  market?: 'TWSE' | 'TPEx';
}

export interface MarketIntradayPoint {
  timestamp: number;
  timeLabel: string;
  price: number;
}

export interface MarketIntradayResponseDto {
  symbol: string;
  assetName?: string;
  currency: string;
  interval: '1m' | '5m';
  timezone: string;
  asOfDate: string;
  asOfTime?: string;
  latestPrice: number;
  previousClose: number | null;
  changeAmount: number | null;
  changePercent: number | null;
  marketState: string;
  source: string;
  points: MarketIntradayPoint[];
  cachedAt: string;
}

export interface MarketRealtimeQuoteItem {
  symbol: string;
  assetName?: string;
  currency: string;
  asOfDate: string;
  asOfTime: string;
  openPrice: number | null;
  previousClose: number | null;
  highPrice: number | null;
  lowPrice: number | null;
  latestPrice: number;
  amplitudePercent: number | null;
  changeAmount: number | null;
  changePercent: number | null;
  marketState: string;
  source: string;
}

export interface MarketRealtimeResponseDto {
  quotes: MarketRealtimeQuoteItem[];
  errors: Array<{ symbol: string; error: string }>;
  cachedAt: string;
}

export interface InvestmentReportPreset {
  subTab?: 'performance' | 'market';
  symbol?: string;
}

export interface InvestmentSymbolRecord {
  id?: number;
  symbol: string;
  assetName?: string;
  updatedAt: number;
}

