/**
 * @file investment.ts
 * @description Sanddollar 投資模組核心型別定義
 * 定義獨立投資資料庫（SandDollarInvestmentDB）與投資帳務重放引擎（ledgerEngine）所需之資料模型、
 * 事件類型、持倉批次、已實現／未實現損益、多幣別現金池與防呆驗證契約。
 */

/**
 * 投資幣別代碼（預設支援 TWD、USD、JPY 等常用幣別字串）
 */
export type InvestmentCurrency = string;

/**
 * 投資資產分類類型
 */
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

/**
 * 投資事件類型（對應同日確定性重放優先序）
 */
export type InvestmentEventType =
  | 'deposit'
  | 'transfer'
  | 'dividend'
  | 'fx_exchange'
  | 'corporate_action'
  | 'buy'
  | 'sell'
  | 'withdraw';

/**
 * 公司行動種類（僅支援股票分割與反分割）
 */
export type CorporateActionKind = 'split' | 'reverse_split';

/**
 * 賣出沖銷批次配對模式
 */
export type LotAllocationMode = 'fifo' | 'manual';

/**
 * 買入交易種類（一般市場買入或 IPO 申購）
 */
export type InvestmentTradeKind = 'market' | 'ipo';

/**
 * 收益事件分類（現金股利、借券費收入、交割戶存款息）
 */
export type InvestmentIncomeCategory = 'dividend' | 'securities_lending' | 'interest';

/**
 * 單筆買進批次指定沖銷明細
 */
export interface LotAllocationItem {
  /** 對應買進事件 ID */
  buyEventId: number;
  /** 本次自該批次沖銷之股數／單位數 */
  quantity: number;
}

/**
 * 投資帳戶資料結構（IndexedDB accounts 表）
 */
export interface InvestmentAccount {
  /** 本地資料庫主鍵，自動遞增識別碼 */
  id?: number;
  /** 帳戶名稱（例如：「永豐複委託」、「台股主帳戶」） */
  name: string;
  /** 帳戶起始新台幣資金 */
  initialCapitalTwd: number;
  /** 起始資金基準日期（格式：YYYY-MM-DD） */
  initialCapitalDate: string;
  /** 使用者自訂備註 */
  note?: string;
  /** 記錄建立時間戳記（毫秒 Epoch 時間） */
  createdAt: number;
  /** 記錄最後更新時間戳記（毫秒 Epoch 時間） */
  updatedAt: number;
}

/**
 * 投資帳務事件資料結構（IndexedDB events 表）
 */
export interface InvestmentEvent {
  /** 本地資料庫主鍵，自動遞增識別碼 */
  id?: number;
  /** 所屬投資帳戶 ID */
  accountId: number;
  /** 交易或事件日期（格式：YYYY-MM-DD） */
  date: string;
  /** 事件類型 */
  type: InvestmentEventType;
  /** 買入交易種類（僅 buy 使用，缺省視為 'market'） */
  tradeKind?: InvestmentTradeKind;
  /** 收益事件分類（僅 dividend 使用，缺省視為 'dividend'） */
  incomeCategory?: InvestmentIncomeCategory;
  /** 主要交易或現金池幣別代碼 */
  currency: InvestmentCurrency;
  /** 事件金額（用於入金、出金、轉帳、配息總額或反分割畸零股退現） */
  amount?: number;
  /** 外幣出金時之新台幣等值金額（用於計算外幣出金已實現匯兌損益與淨投入本金） */
  twdEquivalent?: number;
  /** 跨帳戶轉帳目標帳戶 ID（僅 transfer 使用） */
  targetAccountId?: number;
  /** 換匯來源幣別（僅 fx_exchange 使用） */
  fromCurrency?: InvestmentCurrency;
  /** 換匯來源扣款金額（僅 fx_exchange 使用） */
  fromAmount?: number;
  /** 換匯目標幣別（fx_exchange 使用；亦用於檢核誤傳入之跨幣別轉帳） */
  toCurrency?: InvestmentCurrency;
  /** 換匯目標入帳金額（僅 fx_exchange 使用） */
  toAmount?: number;
  /** 標的代號（例如：2330、0050、AAPL、VOO） */
  symbol?: string;
  /** 標的名稱 */
  assetName?: string;
  /** 標的資產分類 */
  assetType?: InvestmentAssetType;
  /** 買賣數量／股數 */
  quantity?: number;
  /** 買賣原幣成交單價 */
  unitPrice?: number;
  /** 交易手續費或預扣稅費 */
  fee?: number;
  /** 手續費扣款幣別（預設等於事件主要幣別或換匯來源幣別） */
  feeCurrency?: InvestmentCurrency;
  /** 交易稅額（例如台股證交稅） */
  tax?: number;
  /** 賣出配對模式：'fifo' 先進先出或 'manual' 個別辨認指定 */
  allocationMode?: LotAllocationMode;
  /** 手動指定沖銷買進批次清單 */
  lotAllocations?: LotAllocationItem[];
  /** 公司行動種類（僅 split 或 reverse_split） */
  actionKind?: CorporateActionKind;
  /** 公司行動股數換算分子（例如 1 拆 4 為 4，4 合 1 為 1） */
  ratioNumerator?: number;
  /** 公司行動股數換算分母（例如 1 拆 4 為 1，4 合 1 為 4） */
  ratioDenominator?: number;
  /** 使用者自訂備註 */
  note?: string;
  /** 外部券商原始委託書號或交易識別碼之單向不可逆短雜湊（16 位小寫 hex，僅供精準去重，絕不存明文） */
  externalRefHash?: string;
  /** 跨帳本同步至日常帳本之紀錄類型（'expense' 支出或 'income' 收入） */
  syncedDailyType?: 'expense' | 'income';
  /** 跨帳本同步至日常帳本之紀錄主鍵 ID */
  syncedDailyRecordId?: number;
  /** 記錄建立時間戳記（毫秒 Epoch 時間） */
  createdAt: number;
  /** 記錄最後更新時間戳記（毫秒 Epoch 時間） */
  updatedAt: number;
}

/**
 * 市場收盤價／淨值歷史快照（IndexedDB priceSnapshots 表）
 */
export interface MarketPriceSnapshot {
  /** 本地資料庫主鍵，自動遞增識別碼 */
  id?: number;
  /** 標的代號 */
  symbol: string;
  /** 快照日期（格式：YYYY-MM-DD） */
  date: string;
  /** 收盤價或參考單價 */
  price: number;
  /** 報價幣別代碼 */
  currency: InvestmentCurrency;
  /** 行情資料來源名稱（例如：TWSE、Yahoo Finance、手動輸入） */
  source: string;
  /** 最後更新時間戳記（毫秒 Epoch 時間） */
  updatedAt: number;
}

/**
 * 市場匯率歷史快照（IndexedDB fxSnapshots 表）
 */
export interface MarketFxSnapshot {
  /** 本地資料庫主鍵，自動遞增識別碼 */
  id?: number;
  /** 基礎幣別（例如：USD、JPY） */
  baseCurrency: InvestmentCurrency;
  /** 報價幣別（通常為 TWD） */
  quoteCurrency: InvestmentCurrency;
  /** 快照日期（格式：YYYY-MM-DD） */
  date: string;
  /** 換算匯率（1 單位 baseCurrency 等值 quoteCurrency 數量） */
  rate: number;
  /** 匯率資料來源名稱 */
  source: string;
  /** 最後更新時間戳記（毫秒 Epoch 時間） */
  updatedAt: number;
}

/**
 * 單一帳戶單一幣別之現金池狀態
 */
export interface CashPoolState {
  /** 幣別代碼 */
  currency: InvestmentCurrency;
  /** 現金池目前可用餘額（原幣） */
  balance: number;
  /** 該外幣池目前對應之新台幣總成本（TWD 池等於 balance） */
  totalTwdCost: number;
  /** 目前加權移動平均匯率（TWD 池恆為 1） */
  avgRate: number;
  /** 最後已知非零均匯（當外幣池清零後，後續配息或賣股入帳沿用此均匯） */
  lastKnownAvgRate: number;
}

/**
 * 單一投資帳戶於重放結束後之帳務狀態
 */
export interface AccountLedgerState {
  /** 投資帳戶 ID */
  accountId: number;
  /** 帳戶名稱 */
  name: string;
  /** 帳戶起始新台幣資金 */
  initialCapitalTwd: number;
  /** 起始資金基準日期 */
  initialCapitalDate: string;
  /** 該帳戶外部淨投入新台幣本金（起始資金 + 入金 - 出金台幣等值） */
  netCapitalTwd: number;
  /** 各幣別現金池狀態映射表 */
  cashPools: Record<string, CashPoolState>;
}

/**
 * 尚未完全沖銷之買進持倉批次（個別辨認追蹤單位）
 */
export interface OpenLot {
  /** 對應原始買進事件 ID */
  buyEventId: number;
  /** 所屬投資帳戶 ID */
  accountId: number;
  /** 標的代號 */
  symbol: string;
  /** 標的名稱 */
  assetName?: string;
  /** 標的資產分類 */
  assetType?: InvestmentAssetType;
  /** 交易計價幣別 */
  currency: InvestmentCurrency;
  /** 買進日期 */
  buyDate: string;
  /** 買入交易種類（例如 'market' 或 'ipo'） */
  tradeKind?: InvestmentTradeKind;
  /** 原始買進股數／單位數 */
  originalQuantity: number;
  /** 目前剩餘可賣股數／單位數 */
  remainingQuantity: number;
  /** 原始含手續費原幣總成本 */
  originalTotalCost: number;
  /** 目前剩餘原幣總成本 */
  remainingCost: number;
  /** 目前剩餘帳面新台幣成本（依買進時該幣別現金池均匯計算） */
  remainingTwdCost: number;
  /** 目前每股／每單位原幣平均成本 */
  unitCost: number;
  /** 買進當下該幣別對台幣之帳面匯率 */
  buyFxRate: number;
}

/**
 * 帳戶與標的維度之持倉彙總資訊
 */
export interface HoldingSummary {
  /** 所屬投資帳戶 ID */
  accountId: number;
  /** 標的代號 */
  symbol: string;
  /** 標的名稱 */
  assetName?: string;
  /** 標的資產分類 */
  assetType?: InvestmentAssetType;
  /** 報價與成本幣別 */
  currency: InvestmentCurrency;
  /** 總持有股數／單位數 */
  totalQuantity: number;
  /** 剩餘原幣總成本 */
  totalCost: number;
  /** 平均每單位原幣成本 */
  avgUnitCost: number;
  /** 剩餘帳面新台幣總成本 */
  totalCostTwd: number;
  /** 最新市場參考單價（若提供 priceSnapshots） */
  currentPrice?: number;
  /** 最新市價日期 */
  priceDate?: string;
  /** 最新市價來源 */
  priceSource?: string;
  /** 最新原幣市值 */
  marketValue?: number;
  /** 原幣未實現損益 */
  unrealizedPnl?: number;
  /** 原幣未實現報酬率（小數，例如 0.2 代表 +20%） */
  unrealizedPnlRate?: number;
  /** 重估使用之最新對台幣匯率 */
  fxRateToTwd?: number;
  /** 最新匯率日期 */
  fxDate?: string;
  /** 最新新台幣換算市值 */
  marketValueTwd?: number;
  /** 新台幣未實現總損益（含匯率變動影響） */
  unrealizedPnlTwd?: number;
}

/**
 * 賣出交易已實現損益明細
 */
export interface RealizedTrade {
  /** 賣出事件 ID */
  sellEventId: number;
  /** 所屬投資帳戶 ID */
  accountId: number;
  /** 賣出日期 */
  date: string;
  /** 標的代號 */
  symbol: string;
  /** 標的名稱 */
  assetName?: string;
  /** 標的資產分類 */
  assetType?: InvestmentAssetType;
  /** 交易幣別 */
  currency: InvestmentCurrency;
  /** 賣出總股數 */
  quantity: number;
  /** 賣出成交單價 */
  unitPrice: number;
  /** 賣出手續費 */
  fee: number;
  /** 賣出交易稅 */
  tax: number;
  /** 賣出原幣成交毛額（quantity * unitPrice） */
  grossProceeds: number;
  /** 扣除手續費與交易稅後之賣出原幣淨額 */
  netProceeds: number;
  /** 依個別辨認或 FIFO 結轉之原幣成本基礎 */
  costBasis: number;
  /** 原幣已實現損益（netProceeds - costBasis） */
  realizedPnl: number;
  /** 原幣已實現報酬率 */
  realizedPnlRate: number;
  /** 賣出淨額依入池匯率換算之新台幣金額 */
  twdNetProceeds: number;
  /** 對應批次結轉之新台幣帳面成本 */
  twdCostBasis: number;
  /** 新台幣已實現損益 */
  realizedPnlTwd: number;
  /** 本筆賣出實際採用的沖銷模式 */
  allocationMode: LotAllocationMode;
  /** 實際沖銷的買進批次與數量明細 */
  allocations: LotAllocationItem[];
}

/**
 * 外幣換回台幣或外幣出金時正式認列之已實現匯兌損益明細
 */
export interface RealizedFxDetail {
  /** 觸發事件 ID */
  eventId: number;
  /** 所屬投資帳戶 ID */
  accountId: number;
  /** 事件日期 */
  date: string;
  /** 觸發事件類型 */
  eventType: 'fx_exchange' | 'withdraw';
  /** 流出之外幣幣別代碼 */
  currency: InvestmentCurrency;
  /** 流出之外幣金額 */
  foreignAmount: number;
  /** 實際換回或出金認定之新台幣金額 */
  twdProceeds: number;
  /** 該外幣流出部分所結轉之原新台幣成本 */
  twdCostBasis: number;
  /** 已實現匯兌損益（twdProceeds - twdCostBasis） */
  realizedFxPnl: number;
}

/**
 * 現金股利／配息統計紀錄
 */
export interface DividendRecord {
  /** 配息事件 ID */
  eventId: number;
  /** 所屬投資帳戶 ID */
  accountId: number;
  /** 配息日期 */
  date: string;
  /** 標的代號（選填，支援整體帳戶利息或特定標的股利） */
  symbol?: string;
  /** 標的名稱 */
  assetName?: string;
  /** 配息幣別 */
  currency: InvestmentCurrency;
  /** 配息總額（未扣稅費） */
  grossAmount: number;
  /** 預扣稅費／手續費 */
  fee: number;
  /** 實領配息淨額（grossAmount - fee） */
  netAmount: number;
  /** 依帳戶該幣別均匯折算之新台幣淨配息 */
  twdNetAmount: number;
  /** 收益事件分類（缺省為 'dividend'） */
  incomeCategory?: InvestmentIncomeCategory;
}

/**
 * 帳務重放或異動檢核異常代碼
 */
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

/**
 * 帳務檢核失敗或異常細節結構
 */
export interface LedgerIssue {
  /** 異常錯誤代碼 */
  code: LedgerIssueCode;
  /** 繁體中文友善錯誤說明 */
  message: string;
  /** 衝突發生日期（YYYY-MM-DD） */
  date?: string;
  /** 衝突發生帳戶 ID */
  accountId?: number;
  /** 衝突發生事件 ID */
  eventId?: number;
  /** 相關幣別代碼 */
  currency?: InvestmentCurrency;
  /** 相關標的代號 */
  symbol?: string;
  /** 現金不足金額或超賣股數缺口 */
  shortage?: number;
}

/**
 * 帳務重放選填市場快照參數
 */
export interface LedgerReplayOptions {
  /** 最新或歷史股價快照清單 */
  priceSnapshots?: MarketPriceSnapshot[];
  /** 最新或歷史匯率快照清單 */
  fxSnapshots?: MarketFxSnapshot[];
}

/**
 * 全時間軸重放計算完整結果
 */
export interface LedgerReplayResult {
  /** 帳務是否完全合法且無任何時間序衝突 */
  valid: boolean;
  /** 檢核出的問題清單（依時間序排列） */
  issues: LedgerIssue[];
  /** 各帳戶重放完成後之狀態映射 */
  accountStates: Record<number, AccountLedgerState>;
  /** 全體帳戶合計外部淨投入新台幣本金 */
  totalNetCapitalTwd: number;
  /** 全部未清倉買進批次清單 */
  openLots: OpenLot[];
  /** 依帳戶與標的彙總之現有持倉清單 */
  holdings: HoldingSummary[];
  /** 所有已完成賣出之已實現損益明細 */
  realizedTrades: RealizedTrade[];
  /** 所有外幣換回與外幣出金之已實現匯兌損益明細 */
  realizedFxDetails: RealizedFxDetail[];
  /** 所有現金股利／配息明細 */
  dividendEvents: DividendRecord[];
  /** 各帳戶現金依最新匯率換算之總新台幣約當價值 */
  totalCashTwdEquivalent?: number;
  /** 所有持倉依最新市價與匯率換算之總新台幣市值 */
  totalMarketValueTwd?: number;
  /** 總新台幣資產（現金約當價值 + 持倉總市值） */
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

/**
 * 異動試算檢核結果
 */
export interface LedgerValidationResult {
  /** 異動後全時間序是否合法可寫入 */
  valid: boolean;
  /** 若不合法則包含所有衝突與阻擋原因 */
  issues: LedgerIssue[];
  /** 完整重放試算結果 */
  replayResult?: LedgerReplayResult;
}

/**
 * 投資表單同步日常帳本設定狀態
 */
export interface DailySyncFormState {
  /** 是否啟用同步寫入日常帳本 */
  enabled: boolean;
  /** 目標同步之日常紀錄類型（出金可選 'income' 收入或 'expense' 消費支出） */
  targetDailyType?: 'income' | 'expense';
  /** 目標日常分類（啟用時必填，預設必為空字串 ''） */
  category: string;
  /** 支出支付方式（入金或出金同步支出時使用） */
  paymentMethod?: string;
  /** 收入來源（出金／配息同步收入時使用） */
  incomeSource?: string;
  /** 消費店家名稱（出金同步日常消費支出時選填，未填時預設使用投資帳戶名稱） */
  merchant?: string;
}

/**
 * 投資表單殼層支援之頁籤類型
 */
export type InvestmentFormTab = 'trade' | 'cash' | 'dividend' | 'corporate_action';

/**
 * 從其他頁面（如持倉頁）跳轉至投資記帳表單時帶入之預填參數
 */
export interface InvestmentFormPreset {
  /** 預設頁籤 */
  tab?: InvestmentFormTab;
  /** 買賣方向 */
  tradeSide?: 'buy' | 'sell';
  /** 買入交易種類（例如 'market' 或 'ipo'） */
  tradeKind?: InvestmentTradeKind;
  /** 收益事件分類（例如 'dividend'、'securities_lending'、'interest'） */
  incomeCategory?: InvestmentIncomeCategory;
  /** 資金異動子模式 */
  cashMode?: 'deposit' | 'withdraw' | 'fx_exchange' | 'transfer';
  /** 預選帳戶 ID */
  accountId?: number;
  /** 預填標的代號 */
  symbol?: string;
  /** 預填標的名稱 */
  assetName?: string;
  /** 預填資產類型 */
  assetType?: InvestmentAssetType;
  /** 預填幣別 */
  currency?: InvestmentCurrency;
}

/**
 * 投資表單支援之預設幣別選項清單
 */
export const INVESTMENT_CURRENCIES: readonly string[] = [
  'TWD',
  'USD',
  'JPY',
  'EUR',
  'HKD',
  'CNY',
  'GBP',
];

/**
 * 投資資產分類選單選項清單
 */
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

/**
 * 投資事件類型繁體中文顯示標籤映射
 */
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

/**
 * 買入交易種類繁體中文顯示標籤映射
 */
export const INVESTMENT_TRADE_KIND_LABELS: Record<InvestmentTradeKind, string> = {
  market: '一般買入',
  ipo: 'IPO 申購',
};

/**
 * 收益分類繁體中文顯示標籤映射
 */
export const INVESTMENT_INCOME_CATEGORY_LABELS: Record<InvestmentIncomeCategory, string> = {
  dividend: '現金股利',
  securities_lending: '借券費',
  interest: '存款息',
};

/**
 * 取得投資事件（含 IPO 申購、借券費、存款息等子分類）的繁體中文顯示標籤
 *
 * @param event - 投資事件或包含 type / tradeKind / incomeCategory 的片段物件
 * @param baseLabels - 選填之基礎事件類型標籤覆寫（例如匯入精靈使用「買進」／「現金股利」）
 * @returns 對應繁體中文標籤字串
 */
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

/**
 * 將買入事件之 tradeKind 正規化為去重指紋專用字串（僅 buy 有效，缺省視為 'market'）
 *
 * @param event - 投資事件或含 type / tradeKind 的片段物件
 * @returns 正規化後之 tradeKind 字串，非 buy 事件回傳空字串
 */
export function normalizeEventTradeKindForFingerprint(
  event: Pick<InvestmentEvent, 'type' | 'tradeKind'>,
): string {
  if (event.type !== 'buy') return '';
  const raw = typeof event.tradeKind === 'string' ? event.tradeKind.trim() : '';
  return raw || 'market';
}

/**
 * 將收益事件之 incomeCategory 正規化為去重指紋專用字串（僅 dividend 有效，缺省視為 'dividend'）
 *
 * @param event - 投資事件或含 type / incomeCategory 的片段物件
 * @returns 正規化後之 incomeCategory 字串，非 dividend 事件回傳空字串
 */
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
  /** 標的代號（主鍵） */
  symbol: string;
  /** 標的名稱 */
  assetName: string;
  /** 資產類型 */
  assetType: string;
  /** 計價幣別 */
  currency: string;
  /** 報價來源提示（auto / manual_only 等） */
  providerHint: string;
  /** 上次成功抓取之報價來源 */
  lastSource: string;
  /** 是否為固定追蹤標的（如 0050 及其成分股，永不遭 LRU 淘汰） */
  isPinned?: boolean;
  /** 是否啟用排程 */
  isActive: boolean;
  /** 最近查詢時間（ISO 8601，供 LRU 排序） */
  lastAccessedAt?: string;
  /** 2020 歷史價格回補狀態 */
  backfillStatus?: 'pending' | 'done' | 'failed';
  /** 歷史價格回補連續失敗次數 */
  backfillAttempts?: number;
  /** 已完成回補之起始日期（YYYY-MM-DD） */
  historyBackfilledFrom?: string | null;
  /** 上次成功抓取日期（YYYY-MM-DD） */
  lastFetchedDate: string | null;
  /** 最近一次錯誤訊息 */
  lastError: string | null;
  /** 遠端最後更新時間（ISO 8601） */
  updatedAt: string;
}

/**
 * 本機 Cloudflare D1 行情備份同步中繼資料（IndexedDB syncMetadata 表）
 */
export interface MarketSyncMetadata {
  /** 固定鍵名 */
  key: 'market_backup';
  /** 遠端追蹤清單最後更新時間（ISO 8601） */
  trackedUpdatedAt: string | null;
  /** 遠端每日股價／淨值最後更新時間（ISO 8601） */
  pricesUpdatedAt: string | null;
  /** 遠端每日匯率最後更新時間（ISO 8601） */
  fxUpdatedAt: string | null;
  /** 遠端追蹤清單總筆數 */
  trackedCount: number;
  /** 遠端每日股價／淨值總筆數 */
  pricesCount: number;
  /** 遠端每日匯率總筆數 */
  fxCount: number;
  /** 最近一次同步涵蓋之使用者持倉／常用標的代碼指紋 */
  syncedSymbolsKey?: string;
  /** 本機最後比對檢查時間（毫秒 Epoch） */
  lastCheckedAt: number;
  /** 本機最後實際寫入同步時間（毫秒 Epoch） */
  lastSyncedAt: number | null;
}

/**
 * Worker /api/market/sync-status 回傳之輕量比對狀態（最小化傳輸）
 */
export interface MarketSyncStatusDto {
  trackedUpdatedAt: string | null;
  pricesUpdatedAt: string | null;
  fxUpdatedAt: string | null;
  trackedCount: number;
  pricesCount: number;
  fxCount: number;
}

/**
 * Worker /api/market/backup 回傳之完整／增量備份資料酬載
 */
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

/**
 * 單筆當日盤中分時走勢資料點
 */
export interface MarketIntradayPoint {
  timestamp: number;
  timeLabel: string;
  price: number;
}

/**
 * Worker /api/market/intraday 回傳之當日分時即時報價資料
 */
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

/**
 * 從持倉頁跳轉至投資報表頁時帶入之預設顯示設定
 */
export interface InvestmentReportPreset {
  /** 目標子頁籤：績效報表或市場行情與價格表 */
  subTab?: 'performance' | 'market';
  /** 欲自動選取並顯示單一走勢圖之標的代號 */
  symbol?: string;
}

/**
 * 投資標的字典紀錄（供交易／配息表單挑選與設定頁管理）
 */
export interface InvestmentSymbolRecord {
  /** 主鍵 ID（自動遞增） */
  id?: number;
  /** 標的代號（唯一，例如 0050、2330、AAPL） */
  symbol: string;
  /** 標的名稱（選填，例如 元大台灣50、台積電） */
  assetName?: string;
  /** 最後更新時間戳（毫秒） */
  updatedAt: number;
}


