/**
 * @file reportEngine.ts
 * @description Sanddollar 投資報表統計與績效分析引擎
 * 核心職責：
 * 1. 不規則現金流年化內部報酬率（XIRR）牛頓－二分混合求解（calculateXirr）
 * 2. 區間績效總覽（期末總資產、淨投入、各幣別現金、已實現／未實現損益、配息、匯差、費用、報酬率與 XIRR）
 * 3. 4 維度資產配置（依標的 Top 5 + 其他、依資產類別、依帳戶、依幣別）
 * 4. 月／季／年已實現損益與配息分桶統計（periodPnlBars）
 * 5. 標的績效排行表含勝率、累計費用、總報酬率與未沖銷批次明細（symbolRankings）
 * 6. 區間日線走勢（含休市日市價／匯率 LOCF 沿用）與最大回撤（Max Drawdown）計算
 */

import {
  EVENT_TYPE_PRIORITY,
  LEDGER_EPSILON,
  replayLedger,
} from '@/investment/engine/ledgerEngine';
import type {
  CashPoolState,
  InvestmentAccount,
  InvestmentAssetType,
  InvestmentCurrency,
  InvestmentEvent,
  LedgerReplayResult,
  LotAllocationItem,
  MarketFxSnapshot,
  MarketPriceSnapshot,
  OpenLot,
} from '@/types/investment';

const MS_PER_DAY = 86_400_000;
const DAYS_PER_YEAR = 365;

// ============================================================================
// 公開型別定義
// ============================================================================

/**
 * XIRR 現金流單筆資料結構
 * 金額正負慣例：資金投入（淨投入／期初資產）為負數，資金贖回（出金／期末終值）為正數
 */
export interface XirrCashFlow {
  /** 現金流發生日期（YYYY-MM-DD） */
  date: string;
  /** 新台幣現金流金額 */
  amount: number;
}

/**
 * 報表損益分桶週期粒度
 */
export type ReportPeriodBucket = 'month' | 'quarter' | 'year';

/**
 * 報表生成函式輸入參數
 */
export interface GenerateInvestmentReportInput {
  /** 所有投資帳戶清單 */
  accounts: InvestmentAccount[];
  /** 所有投資帳務事件清單 */
  events: InvestmentEvent[];
  /** 市場收盤價／淨值歷史快照 */
  priceSnapshots?: MarketPriceSnapshot[];
  /** 市場匯率歷史快照 */
  fxSnapshots?: MarketFxSnapshot[];
  /** 選填：僅篩選單一投資帳戶 ID；未傳入代表彙總全部帳戶 */
  accountId?: number;
  /** 報表統計起始日期（YYYY-MM-DD） */
  startDate: string;
  /** 報表統計結束日期（YYYY-MM-DD） */
  endDate: string;
  /** 長條圖時間分桶粒度，預設為 'month' */
  periodBucket?: ReportPeriodBucket;
}

/**
 * 各幣別現金餘額明細
 */
export interface ReportCashBalance {
  /** 幣別代碼 */
  currency: InvestmentCurrency;
  /** 原幣可用餘額 */
  balance: number;
  /** 期末對新台幣換算匯率 */
  fxRateToTwd: number;
  /** 新台幣約當金額 */
  twdEquivalent: number;
}

/**
 * 區間績效總覽指標
 */
export interface ReportOverview {
  /** 期末總資產（新台幣：現金約當總額 + 持倉總市值） */
  totalAssetsTwd: number;
  /** 累積外部淨投入新台幣本金 */
  netCapitalTwd: number;
  /** 期末現金總約當新台幣 */
  totalCashTwd: number;
  /** 各幣別期末現金餘額明細 */
  cashBalances: ReportCashBalance[];
  /** 期末持倉剩餘帳面新台幣總成本 */
  totalCostTwd: number;
  /** 期末持倉新台幣總市值 */
  totalMarketValueTwd: number;
  /** 期末未實現總損益（新台幣） */
  unrealizedPnlTwd: number;
  /** 區間內賣出已實現價差（新台幣） */
  realizedTradingPnlTwd: number;
  /** 區間內現金股利／配息淨額（新台幣） */
  dividendTwd: number;
  /** 區間內外幣換回／出金已實現匯兌損益（新台幣） */
  realizedFxPnlTwd: number;
  /** 區間內累計手續費與交易稅費（新台幣） */
  totalFeesTwd: number;
  /** 總報酬金額（新台幣：期末總資產 - 累積淨投入） */
  totalReturnTwd: number;
  /** 總報酬率（小數，例如 0.15 代表 +15%；若無淨投入基準則為 null） */
  totalReturnRate: number | null;
  /** 年化內部報酬率（XIRR，小數；若現金流不足或無法收斂則為 null） */
  xirr: number | null;
}

/**
 * 單一資產配置圓餅分片項目
 */
export interface AllocationSlice {
  /** 識別鍵值 */
  key: string;
  /** 繁體中文顯示名稱 */
  label: string;
  /** 新台幣市值／金額 */
  amountTwd: number;
  /** 佔比（0 ~ 1，同維度加總為 1） */
  ratio: number;
}

/**
 * 4 維度資產配置結構
 */
export interface ReportAllocations {
  /** 依標的（市值前 5 大 + 其他） */
  bySymbolTop5: AllocationSlice[];
  /** 依資產類別（股票／ETF／基金／債券／加密貨幣／現金等） */
  byAssetClass: AllocationSlice[];
  /** 依投資帳戶 */
  byAccount: AllocationSlice[];
  /** 依計價與現金幣別 */
  byCurrency: AllocationSlice[];
}

/**
 * 單一時間分桶之已實現損益與配息彙總
 */
export interface PeriodPnlBar {
  /** 週期標籤（YYYY-MM、YYYY-Q1 或 YYYY） */
  period: string;
  /** 賣出已實現價差（新台幣） */
  realizedTradingPnlTwd: number;
  /** 已實現匯兌損益（新台幣） */
  realizedFxPnlTwd: number;
  /** 實領配息淨額（新台幣） */
  dividendTwd: number;
  /** 三項合計損益（新台幣） */
  totalTwd: number;
}

/**
 * 標的績效排行單列資料
 */
export interface SymbolRankingRow {
  /** 標的代號 */
  symbol: string;
  /** 標的名稱 */
  assetName?: string;
  /** 標的資產分類 */
  assetType?: InvestmentAssetType;
  /** 交易與報價幣別 */
  currency: InvestmentCurrency;
  /** 區間內買進與賣出交易總筆數 */
  tradeCount: number;
  /** 區間內買進筆數 */
  buyCount: number;
  /** 區間內賣出筆數 */
  sellCount: number;
  /** 區間內獲利賣出筆數 */
  winSellCount: number;
  /** 賣出勝率（winSellCount / sellCount；無賣出時為 null） */
  winRate: number | null;
  /** 區間內已實現價差（新台幣） */
  realizedPnlTwd: number;
  /** 區間內實領配息（新台幣） */
  dividendTwd: number;
  /** 期末未實現損益（新台幣） */
  unrealizedPnlTwd: number;
  /** 區間內累計手續費與稅費（新台幣） */
  totalFeesTwd: number;
  /** 總報酬金額（已實現價差 + 配息 + 未實現損益） */
  totalReturnTwd: number;
  /** 總報酬率（總報酬 / 投入成本基準；無成本基準時為 null） */
  totalReturnRate: number | null;
  /** 期末尚持有股數／單位數 */
  holdingQuantity: number;
  /** 期末剩餘帳面台幣成本 */
  holdingCostTwd: number;
  /** 期末台幣市值 */
  marketValueTwd: number;
  /** 期末尚未沖銷之買進批次明細 */
  openLots: OpenLot[];
}

/**
 * 單日總資產與淨投入走勢資料點
 */
export interface DailySeriesPoint {
  /** 日期（YYYY-MM-DD） */
  date: string;
  /** 當日總資產（新台幣） */
  totalAssetsTwd: number;
  /** 截至當日之累積外部淨投入（新台幣） */
  netCapitalTwd: number;
  /** 當日現金約當總額（新台幣） */
  cashTwd: number;
  /** 當日持倉總市值（新台幣） */
  marketValueTwd: number;
}

/**
 * 日線走勢與最大回撤分析結果
 */
export interface DailySeriesResult {
  /** 區間內每日走勢點陣列 */
  points: DailySeriesPoint[];
  /** 最大回撤高點日期（YYYY-MM-DD；無回撤或無資料時為 null） */
  peakDate: string | null;
  /** 最大回撤谷底日期（YYYY-MM-DD；無回撤或無資料時為 null） */
  troughDate: string | null;
  /** 最大回撤金額（新台幣，恆 >= 0） */
  maxDrawdownAmountTwd: number;
  /** 最大回撤比例（0 ~ 1，恆 >= 0） */
  maxDrawdownRate: number;
}

/**
 * 完整投資報表輸出結果
 */
export interface InvestmentReportResult {
  /** 區間績效總覽 */
  overview: ReportOverview;
  /** 4 維度資產配置 */
  allocations: ReportAllocations;
  /** 月／季／年已實現損益與配息分桶 */
  periodPnlBars: PeriodPnlBar[];
  /** 標的績效排行清單 */
  symbolRankings: SymbolRankingRow[];
  /** 日線走勢與最大回撤 */
  dailySeries: DailySeriesResult;
}

// ============================================================================
// 日期與數值處理輔助工具
// ============================================================================

/**
 * 將 YYYY-MM-DD 字串解析為 UTC 午夜毫秒時間戳記，失敗時回傳 null
 */
function parseIsoDateUtcMs(dateStr: string): number | null {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 將 UTC 毫秒時間戳記格式化為 YYYY-MM-DD
 */
function formatUtcMsToIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * 計算指定日期的前一日（YYYY-MM-DD）
 */
function getPreviousIsoDate(dateStr: string): string {
  const ms = parseIsoDateUtcMs(dateStr);
  if (ms === null) return dateStr;
  return formatUtcMsToIsoDate(ms - MS_PER_DAY);
}

/**
 * 展開起訖日期區間內的所有連續日期（含起訖日）
 */
function expandDateRange(startDate: string, endDate: string): string[] {
  const startMs = parseIsoDateUtcMs(startDate);
  const endMs = parseIsoDateUtcMs(endDate);
  if (startMs === null || endMs === null || startMs > endMs) return [];

  const dates: string[] = [];
  for (let cur = startMs; cur <= endMs; cur += MS_PER_DAY) {
    dates.push(formatUtcMsToIsoDate(cur));
  }
  return dates;
}

/**
 * 取得日期對應之時間分桶鍵值
 */
function getPeriodKey(dateStr: string, bucket: ReportPeriodBucket): string {
  const year = dateStr.slice(0, 4);
  if (bucket === 'year') return year;
  if (bucket === 'month') return dateStr.slice(0, 7);
  const month = Number(dateStr.slice(5, 7));
  const quarter = Math.floor((month - 1) / 3) + 1;
  return `${year}-Q${quarter}`;
}

/**
 * 展開起訖日期區間內的所有連續時間分桶鍵值（無資料的區間仍保留填 0）
 */
function expandPeriodKeys(
  startDate: string,
  endDate: string,
  bucket: ReportPeriodBucket,
): string[] {
  if (!startDate || !endDate || startDate > endDate) return [];

  const startYear = Number(startDate.slice(0, 4));
  const endYear = Number(endDate.slice(0, 4));
  const startMonth = Number(startDate.slice(5, 7));
  const endMonth = Number(endDate.slice(5, 7));

  if (
    !Number.isInteger(startYear) ||
    !Number.isInteger(endYear) ||
    !Number.isInteger(startMonth) ||
    !Number.isInteger(endMonth)
  ) {
    return [];
  }

  const keys: string[] = [];
  if (bucket === 'year') {
    for (let y = startYear; y <= endYear; y += 1) {
      keys.push(String(y));
    }
    return keys;
  }

  if (bucket === 'month') {
    let y = startYear;
    let m = startMonth;
    while (y < endYear || (y === endYear && m <= endMonth)) {
      keys.push(`${y}-${String(m).padStart(2, '0')}`);
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    return keys;
  }

  // quarter
  let y = startYear;
  let q = Math.floor((startMonth - 1) / 3) + 1;
  const endQ = Math.floor((endMonth - 1) / 3) + 1;
  while (y < endYear || (y === endYear && q <= endQ)) {
    keys.push(`${y}-Q${q}`);
    q += 1;
    if (q > 4) {
      q = 1;
      y += 1;
    }
  }
  return keys;
}

/**
 * 對投資事件依確定性順序排序（日期 -> 類型優先序 -> 建立時間 -> ID）
 */
function sortEventsDeterministically(events: InvestmentEvent[]): InvestmentEvent[] {
  return events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => {
      const dateCmp = a.event.date.localeCompare(b.event.date);
      if (dateCmp !== 0) return dateCmp;

      const prioA = EVENT_TYPE_PRIORITY[a.event.type] ?? 99;
      const prioB = EVENT_TYPE_PRIORITY[b.event.type] ?? 99;
      if (prioA !== prioB) return prioA - prioB;

      const createdCmp = (a.event.createdAt ?? 0) - (b.event.createdAt ?? 0);
      if (createdCmp !== 0) return createdCmp;

      const idCmp = (a.event.id ?? 0) - (b.event.id ?? 0);
      if (idCmp !== 0) return idCmp;

      return a.index - b.index;
    })
    .map((item) => item.event);
}

/**
 * 將資產分類代碼轉換為繁體中文報表維度顯示標籤
 */
function mapAssetTypeToCategoryLabel(assetType?: InvestmentAssetType): string {
  switch (assetType) {
    case 'tw_stock':
    case 'us_stock':
      return '股票';
    case 'tw_etf':
    case 'us_etf':
      return 'ETF';
    case 'fund':
      return '基金';
    case 'bond':
      return '債券';
    case 'crypto':
      return '加密貨幣';
    default:
      return '其他';
  }
}

// ============================================================================
// XIRR 年化內部報酬率求解器
// ============================================================================

/**
 * 計算不規則現金流之年化內部報酬率（XIRR）
 * 採用牛頓切線法（Newton-Raphson）搭配多區間掃描與二分法（Bisection）作為後援，確保各種報酬結構皆能穩定收斂。
 *
 * @param cashFlows - 現金流清單（需同時包含至少一筆正數與至少一筆負數，且跨越至少一天）
 * @returns 年化內部報酬率小數（例如 0.20 代表 +20%）；無效或無法收斂時回傳 null
 */
export function calculateXirr(cashFlows: XirrCashFlow[]): number | null {
  if (!Array.isArray(cashFlows) || cashFlows.length < 2) {
    return null;
  }

  const parsed: Array<{ ms: number; amount: number }> = [];
  for (const cf of cashFlows) {
    if (!Number.isFinite(cf.amount)) return null;
    const ms = parseIsoDateUtcMs(cf.date);
    if (ms === null) return null;
    parsed.push({ ms, amount: cf.amount });
  }

  parsed.sort((a, b) => a.ms - b.ms);
  const t0 = parsed[0].ms;
  const maxMs = parsed[parsed.length - 1].ms;

  // 依 GIPS 規範，投資期間未滿 1 年（< 365 天）不進行年化外推
  if (maxMs - t0 < DAYS_PER_YEAR * MS_PER_DAY) {
    return null;
  }

  // 依相同時間戳合併現金流，降低數值雜訊
  const merged = new Map<number, number>();
  for (const item of parsed) {
    const years = (item.ms - t0) / (MS_PER_DAY * DAYS_PER_YEAR);
    merged.set(years, (merged.get(years) ?? 0) + item.amount);
  }

  const flows = Array.from(merged.entries())
    .map(([years, amount]) => ({ years, amount }))
    .filter((f) => Math.abs(f.amount) > 1e-12);

  if (flows.length < 2) return null;

  const hasPositive = flows.some((f) => f.amount > 0);
  const hasNegative = flows.some((f) => f.amount < 0);
  if (!hasPositive || !hasNegative) {
    return null;
  }

  const npv = (rate: number): number => {
    const base = 1 + rate;
    if (base <= 0) return Number.NaN;
    let sum = 0;
    for (const f of flows) {
      sum += f.amount / Math.pow(base, f.years);
    }
    return sum;
  };

  const dNpv = (rate: number): number => {
    const base = 1 + rate;
    if (base <= 0) return Number.NaN;
    let sum = 0;
    for (const f of flows) {
      if (f.years === 0) continue;
      sum -= (f.years * f.amount) / Math.pow(base, f.years + 1);
    }
    return sum;
  };

  // 1. 先以多個常見初始值執行牛頓法
  const initialGuesses = [0.1, 0.0, -0.1, 0.3, -0.3, 0.8, -0.6];
  for (const guess of initialGuesses) {
    let rate = guess;
    for (let iter = 0; iter < 80; iter += 1) {
      const fVal = npv(rate);
      if (!Number.isFinite(fVal)) break;
      if (Math.abs(fVal) < 1e-7) {
        return rate;
      }
      const dfVal = dNpv(rate);
      if (!Number.isFinite(dfVal) || Math.abs(dfVal) < 1e-12) break;
      const nextRate = rate - fVal / dfVal;
      if (!Number.isFinite(nextRate) || nextRate <= -0.999999) break;
      if (Math.abs(nextRate - rate) < 1e-10 && Math.abs(npv(nextRate)) < 1e-5) {
        return nextRate;
      }
      rate = nextRate;
    }
  }

  // 2. 牛頓法未命中時，以網格搜尋變號區間並執行二分法收斂
  const grid = [
    -0.9999, -0.99, -0.95, -0.9, -0.75, -0.5, -0.25, -0.1, 0,
    0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50, 100, 500,
  ];
  for (let i = 0; i < grid.length - 1; i += 1) {
    let low = grid[i];
    let high = grid[i + 1];
    let fLow = npv(low);
    let fHigh = npv(high);
    if (!Number.isFinite(fLow) || !Number.isFinite(fHigh)) continue;
    if (Math.abs(fLow) < 1e-7) return low;
    if (Math.abs(fHigh) < 1e-7) return high;
    if (fLow * fHigh > 0) continue;

    for (let iter = 0; iter < 120; iter += 1) {
      const mid = (low + high) / 2;
      const fMid = npv(mid);
      if (!Number.isFinite(fMid)) break;
      if (Math.abs(fMid) < 1e-8 || Math.abs(high - low) < 1e-11) {
        return mid;
      }
      if (fLow * fMid <= 0) {
        high = mid;
        fHigh = fMid;
      } else {
        low = mid;
        fLow = fMid;
      }
    }
  }

  return null;
}

// ============================================================================
// 時間軸增量追蹤器（供費用匯率、每日淨值與 XIRR 現金流計算）
// ============================================================================

interface SimHoldingLotInfo {
  buyEventId: number;
  remainingQuantity: number;
  remainingCost: number;
  costTwd: number;
  currency: InvestmentCurrency;
  buyFxRate: number;
}

interface SimAccountState {
  accountId: number;
  initialCapitalTwd: number;
  initialCapitalDate: string;
  activated: boolean;
  netCapitalTwd: number;
  cashPools: Record<string, CashPoolState>;
  /** 各標的持倉批次（支援個別辨認與 FIFO，與 ledgerEngine 完全對齊） */
  symbolLots: Record<string, SimHoldingLotInfo[]>;
}

/**
 * 預整理並排序市場快照查詢結構（支援指定日期下之 LOCF 查詢）
 */
interface SnapshotLookup {
  pricesBySymbol: Map<string, MarketPriceSnapshot[]>;
  fxByBase: Map<string, MarketFxSnapshot[]>;
}

function buildSnapshotLookup(
  priceSnapshots: MarketPriceSnapshot[] = [],
  fxSnapshots: MarketFxSnapshot[] = [],
): SnapshotLookup {
  const pricesBySymbol = new Map<string, MarketPriceSnapshot[]>();
  for (const snap of priceSnapshots) {
    const list = pricesBySymbol.get(snap.symbol) ?? [];
    list.push(snap);
    pricesBySymbol.set(snap.symbol, list);
  }
  for (const list of pricesBySymbol.values()) {
    list.sort((a, b) => a.date.localeCompare(b.date) || a.updatedAt - b.updatedAt);
  }

  const fxByBase = new Map<string, MarketFxSnapshot[]>();
  for (const snap of fxSnapshots) {
    if (snap.quoteCurrency !== 'TWD') continue;
    const list = fxByBase.get(snap.baseCurrency) ?? [];
    list.push(snap);
    fxByBase.set(snap.baseCurrency, list);
  }
  for (const list of fxByBase.values()) {
    list.sort((a, b) => a.date.localeCompare(b.date) || a.updatedAt - b.updatedAt);
  }

  return { pricesBySymbol, fxByBase };
}

/**
 * 查詢在 targetDate 當天或之前最後一筆快照（LOCF）
 */
function findLocfSnapshot<T extends { date: string }>(
  sortedList: T[] | undefined,
  targetDate: string,
): T | undefined {
  if (!sortedList || sortedList.length === 0) return undefined;
  let lo = 0;
  let hi = sortedList.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sortedList[mid].date <= targetDate) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans >= 0 ? sortedList[ans] : undefined;
}

function getSimPool(account: SimAccountState, currency: string): CashPoolState {
  let pool = account.cashPools[currency];
  if (!pool) {
    const isTwd = currency === 'TWD';
    pool = {
      currency,
      balance: 0,
      totalTwdCost: 0,
      avgRate: isTwd ? 1 : 0,
      lastKnownAvgRate: isTwd ? 1 : 0,
    };
    account.cashPools[currency] = pool;
  }
  return pool;
}

function getSimEffectiveRate(pool: CashPoolState): number {
  if (pool.currency === 'TWD') return 1;
  if (pool.balance > LEDGER_EPSILON && pool.avgRate > 0) return pool.avgRate;
  return pool.lastKnownAvgRate;
}

function deductSimPool(pool: CashPoolState, amount: number): number {
  if (amount <= 0) return 0;
  if (pool.currency === 'TWD') {
    const next = pool.balance - amount;
    pool.balance = next <= LEDGER_EPSILON ? 0 : next;
    pool.totalTwdCost = pool.balance;
    return amount;
  }
  if (pool.balance - amount <= LEDGER_EPSILON) {
    const out = pool.totalTwdCost;
    pool.balance = 0;
    pool.totalTwdCost = 0;
    return out;
  }
  const rate = getSimEffectiveRate(pool);
  const out = amount * rate;
  pool.balance -= amount;
  pool.totalTwdCost = Math.max(0, pool.totalTwdCost - out);
  pool.avgRate = pool.totalTwdCost / pool.balance;
  if (pool.avgRate > 0) pool.lastKnownAvgRate = pool.avgRate;
  return out;
}

function creditSimPool(pool: CashPoolState, amount: number, twdCostToAdd: number): void {
  if (amount <= 0) return;
  pool.balance += amount;
  if (pool.currency === 'TWD') {
    pool.totalTwdCost = pool.balance;
    pool.avgRate = 1;
    pool.lastKnownAvgRate = 1;
    return;
  }
  pool.totalTwdCost += twdCostToAdd;
  if (pool.balance > LEDGER_EPSILON) {
    pool.avgRate = pool.totalTwdCost / pool.balance;
    if (pool.avgRate > 0) pool.lastKnownAvgRate = pool.avgRate;
  }
}

/**
 * 非換匯情境（配息、賣股所得、畸零股退現）流入現金池：沿用現有均匯或 lastKnownAvgRate，不查閱外部匯率快照
 */
function creditSimPoolByKnownRate(pool: CashPoolState, amount: number): number {
  if (amount <= 0) return 0;
  const rate = getSimEffectiveRate(pool);
  const twdAmount = amount * rate;
  creditSimPool(pool, amount, twdAmount);
  return twdAmount;
}

/**
 * 檢查模擬帳戶特定幣別現金池餘額是否足以支應扣款
 */
function hasSimCashSufficient(
  acc: SimAccountState,
  currency: string,
  requiredAmount: number,
): boolean {
  const pool = getSimPool(acc, currency);
  return pool.balance + LEDGER_EPSILON >= requiredAmount;
}

/**
 * 依 FIFO 原則計算模擬賣出批次分配清單
 */
function computeSimFifoAllocations(
  availableLots: SimHoldingLotInfo[],
  sellQuantity: number,
): LotAllocationItem[] {
  let remaining = sellQuantity;
  const allocations: LotAllocationItem[] = [];
  for (const lot of availableLots) {
    if (remaining <= LEDGER_EPSILON) break;
    const take = Math.min(lot.remainingQuantity, remaining);
    if (take > LEDGER_EPSILON) {
      allocations.push({ buyEventId: lot.buyEventId, quantity: take });
      remaining -= take;
    }
  }
  return allocations;
}

/**
 * 單筆事件在時間軸上的台幣費用與台幣現金流快照資訊
 */
interface EventAnalyticsMeta {
  /** 該事件所屬費用（手續費 + 交易稅）之台幣折算金額 */
  feeTwd: number;
  /** 若為買入事件，該筆買入付出之總台幣成本 */
  buyCostTwd: number;
  /** 若為跨帳戶轉帳，實際結轉的台幣成本（供單帳戶篩選 XIRR 使用） */
  transferTwd: number;
  /** 若為出金，認定之台幣出金淨額 */
  withdrawTwd: number;
}

/**
 * 建立初始時間軸模擬狀態並提供「單筆事件推進」能力
 */
function createTimelineSimulator(
  accounts: InvestmentAccount[],
  lookup: SnapshotLookup,
) {
  const states: Record<number, SimAccountState> = {};

  for (const acc of accounts) {
    if (acc.id === undefined) continue;
    states[acc.id] = {
      accountId: acc.id,
      initialCapitalTwd: acc.initialCapitalTwd,
      initialCapitalDate: acc.initialCapitalDate,
      activated: false,
      netCapitalTwd: 0,
      cashPools: {
        TWD: {
          currency: 'TWD',
          balance: 0,
          totalTwdCost: 0,
          avgRate: 1,
          lastKnownAvgRate: 1,
        },
      },
      symbolLots: {},
    };
  }

  /**
   * 啟用起始基準日 <= date 的帳戶初始資金
   */
  const activateAccountsUpTo = (date: string): void => {
    for (const acc of Object.values(states)) {
      if (!acc.activated && (!acc.initialCapitalDate || acc.initialCapitalDate <= date)) {
        acc.activated = true;
        if (acc.initialCapitalTwd > 0) {
          const twdPool = getSimPool(acc, 'TWD');
          creditSimPool(twdPool, acc.initialCapitalTwd, acc.initialCapitalTwd);
          acc.netCapitalTwd += acc.initialCapitalTwd;
        }
      }
    }
  };

  /**
   * 取得特定帳戶與幣別在指定日期的有效對台幣匯率
   */
  const resolveCurrencyRate = (
    acc: SimAccountState,
    currency: string,
    date: string,
  ): number => {
    if (currency === 'TWD') return 1;
    const pool = getSimPool(acc, currency);
    const poolRate = getSimEffectiveRate(pool);
    if (poolRate > 0) return poolRate;
    const fxSnap = findLocfSnapshot(lookup.fxByBase.get(currency), date);
    return fxSnap?.rate ?? 0;
  };

  /**
   * 套用單筆投資事件至模擬狀態並回傳費用與流向中繼資訊（與 ledgerEngine.ts 規則完全對齊）
   */
  const applyEvent = (event: InvestmentEvent, fallbackId = 0): EventAnalyticsMeta => {
    activateAccountsUpTo(event.date);

    const acc = states[event.accountId];
    const meta: EventAnalyticsMeta = {
      feeTwd: 0,
      buyCostTwd: 0,
      transferTwd: 0,
      withdrawTwd: 0,
    };
    if (!acc) return meta;
    if (acc.initialCapitalDate && event.date < acc.initialCapitalDate) return meta;

    const fee = event.fee ?? 0;
    const tax = event.tax ?? 0;
    const feeCurrency =
      event.feeCurrency ??
      (event.type === 'fx_exchange' ? (event.fromCurrency ?? event.currency) : event.currency);

    const computeEventFeesTwd = (): number => {
      let total = 0;
      if (fee > 0) {
        total += fee * resolveCurrencyRate(acc, feeCurrency, event.date);
      }
      if (tax > 0) {
        total += tax * resolveCurrencyRate(acc, event.currency, event.date);
      }
      return total;
    };

    switch (event.type) {
      case 'deposit': {
        const amount = event.amount ?? 0;
        if (event.currency === 'TWD' && Number.isFinite(amount) && amount > 0) {
          creditSimPool(getSimPool(acc, 'TWD'), amount, amount);
          acc.netCapitalTwd += amount;
        }
        break;
      }
      case 'withdraw': {
        const amount = event.amount ?? 0;
        if (!Number.isFinite(amount) || amount <= 0 || fee < 0) break;
        if (feeCurrency === event.currency) {
          if (!hasSimCashSufficient(acc, event.currency, amount + fee)) break;
        } else {
          if (!hasSimCashSufficient(acc, event.currency, amount)) break;
          if (fee > 0 && !hasSimCashSufficient(acc, feeCurrency, fee)) break;
        }
        meta.feeTwd = computeEventFeesTwd();

        const pool = getSimPool(acc, event.currency);
        const twdCost = deductSimPool(pool, amount);
        if (fee > 0) deductSimPool(getSimPool(acc, feeCurrency), fee);

        const withdrawTwd =
          event.currency === 'TWD'
            ? amount
            : event.twdEquivalent !== undefined && Number.isFinite(event.twdEquivalent)
              ? event.twdEquivalent
              : twdCost;
        acc.netCapitalTwd -= withdrawTwd;
        meta.withdrawTwd = withdrawTwd;
        break;
      }
      case 'transfer': {
        const targetId = event.targetAccountId;
        const target = targetId !== undefined ? states[targetId] : undefined;
        const amount = event.amount ?? 0;
        if (
          !target ||
          targetId === event.accountId ||
          (event.toCurrency && event.toCurrency !== event.currency) ||
          (event.fromCurrency && event.fromCurrency !== event.currency) ||
          !Number.isFinite(amount) ||
          amount <= 0 ||
          fee < 0
        ) {
          break;
        }
        if (feeCurrency === event.currency) {
          if (!hasSimCashSufficient(acc, event.currency, amount + fee)) break;
        } else {
          if (!hasSimCashSufficient(acc, event.currency, amount)) break;
          if (fee > 0 && !hasSimCashSufficient(acc, feeCurrency, fee)) break;
        }
        meta.feeTwd = computeEventFeesTwd();

        const transferredTwd = deductSimPool(getSimPool(acc, event.currency), amount);
        if (fee > 0) deductSimPool(getSimPool(acc, feeCurrency), fee);
        creditSimPool(getSimPool(target, event.currency), amount, transferredTwd);
        meta.transferTwd = transferredTwd;
        break;
      }
      case 'dividend': {
        const gross = event.amount ?? 0;
        if (!Number.isFinite(gross) || gross < 0 || fee < 0 || tax < 0) break;
        const net = feeCurrency === event.currency ? gross - fee - tax : gross - tax;
        if (feeCurrency !== event.currency && fee > 0 && !hasSimCashSufficient(acc, feeCurrency, fee)) {
          break;
        }
        if (net < 0 && !hasSimCashSufficient(acc, event.currency, Math.abs(net))) {
          break;
        }
        meta.feeTwd = computeEventFeesTwd();

        const pool = getSimPool(acc, event.currency);
        if (net >= 0) {
          // 非換匯入池：餘額為 0 時沿用 lastKnownAvgRate，與 ledgerEngine 完全一致
          creditSimPoolByKnownRate(pool, net);
        } else {
          deductSimPool(pool, Math.abs(net));
        }
        if (feeCurrency !== event.currency && fee > 0) {
          deductSimPool(getSimPool(acc, feeCurrency), fee);
        }
        break;
      }
      case 'fx_exchange': {
        const { fromCurrency, toCurrency, fromAmount = 0, toAmount = 0 } = event;
        if (
          !fromCurrency ||
          !toCurrency ||
          fromCurrency === toCurrency ||
          !Number.isFinite(fromAmount) ||
          !Number.isFinite(toAmount) ||
          fromAmount <= 0 ||
          toAmount <= 0 ||
          fee < 0
        ) {
          break;
        }
        if (feeCurrency === fromCurrency) {
          if (!hasSimCashSufficient(acc, fromCurrency, fromAmount + fee)) break;
        } else {
          if (!hasSimCashSufficient(acc, fromCurrency, fromAmount)) break;
          if (fee > 0 && feeCurrency !== toCurrency && !hasSimCashSufficient(acc, feeCurrency, fee)) {
            break;
          }
          if (fee > 0 && feeCurrency === toCurrency && toAmount < fee) {
            if (!hasSimCashSufficient(acc, toCurrency, fee - toAmount)) break;
          }
        }
        meta.feeTwd = computeEventFeesTwd();

        const deductQty = feeCurrency === fromCurrency ? fromAmount + fee : fromAmount;
        const fromTwdCost = deductSimPool(getSimPool(acc, fromCurrency), deductQty);
        let thirdPartyFeeTwd = 0;
        if (fee > 0 && feeCurrency !== fromCurrency && feeCurrency !== toCurrency) {
          thirdPartyFeeTwd = deductSimPool(getSimPool(acc, feeCurrency), fee);
        }

        const netTo = feeCurrency === toCurrency ? toAmount - fee : toAmount;
        const toPool = getSimPool(acc, toCurrency);
        if (toCurrency === 'TWD') {
          if (netTo >= 0) creditSimPool(toPool, netTo, netTo);
          else deductSimPool(toPool, Math.abs(netTo));
        } else {
          const addedTwd = fromTwdCost + thirdPartyFeeTwd;
          if (netTo >= 0) creditSimPool(toPool, netTo, addedTwd);
          else deductSimPool(toPool, Math.abs(netTo));
        }
        break;
      }
      case 'corporate_action': {
        const { actionKind, symbol, ratioNumerator, ratioDenominator } = event;
        if (
          (actionKind !== 'split' && actionKind !== 'reverse_split') ||
          !symbol ||
          !ratioNumerator ||
          !ratioDenominator ||
          ratioNumerator <= 0 ||
          ratioDenominator <= 0
        ) {
          break;
        }
        const allLots = acc.symbolLots[symbol] ?? [];
        const targetLots = allLots.filter((l) => l.remainingQuantity > LEDGER_EPSILON);
        if (targetLots.length === 0) break;
        const ratio = ratioNumerator / ratioDenominator;

        if (actionKind === 'split') {
          for (const lot of targetLots) lot.remainingQuantity *= ratio;
          break;
        }

        const cashInLieu = event.amount ?? 0;
        if (cashInLieu < 0) break;

        const scaled = targetLots.map((l) => l.remainingQuantity * ratio);
        if (cashInLieu <= 0) {
          targetLots.forEach((l, i) => {
            l.remainingQuantity = scaled[i];
          });
          break;
        }

        const totalTheo = scaled.reduce((s, q) => s + q, 0);
        const targetTotal = Math.floor(totalTheo + 1e-10);
        let trim = Math.max(0, totalTheo - targetTotal);
        targetLots.forEach((l, i) => {
          l.remainingQuantity = scaled[i];
        });
        if (trim > LEDGER_EPSILON) {
          for (let i = targetLots.length - 1; i >= 0 && trim > LEDGER_EPSILON; i -= 1) {
            const cut = Math.min(targetLots[i].remainingQuantity, trim);
            targetLots[i].remainingQuantity -= cut;
            trim -= cut;
            if (targetLots[i].remainingQuantity <= LEDGER_EPSILON) {
              targetLots[i].remainingQuantity = 0;
            }
          }
        }

        // 依各未沖銷批次「原幣剩餘成本比例」扣減原幣與台幣帳面成本（超過總原幣成本時才完全歸零）
        const totalRemainingCost = targetLots.reduce((sum, l) => sum + l.remainingCost, 0);
        const actualCostOffset = Math.min(totalRemainingCost, cashInLieu);

        if (totalRemainingCost > LEDGER_EPSILON && actualCostOffset > 0) {
          let remainingOffset = actualCostOffset;
          targetLots.forEach((lot, idx) => {
            const offsetForLot =
              idx === targetLots.length - 1
                ? Math.min(lot.remainingCost, remainingOffset)
                : Math.min(
                    lot.remainingCost,
                    actualCostOffset * (lot.remainingCost / totalRemainingCost),
                  );
            const costRatio =
              lot.remainingCost > LEDGER_EPSILON ? offsetForLot / lot.remainingCost : 0;
            lot.remainingCost -= offsetForLot;
            lot.costTwd = Math.max(0, lot.costTwd * (1 - costRatio));
            remainingOffset -= offsetForLot;
          });
        }

        creditSimPoolByKnownRate(getSimPool(acc, event.currency), cashInLieu);
        acc.symbolLots[symbol] = allLots.filter((l) => l.remainingQuantity > LEDGER_EPSILON);
        break;
      }
      case 'buy': {
        const qty = event.quantity ?? 0;
        const unitPrice = event.unitPrice ?? 0;
        if (!event.symbol || !Number.isFinite(qty) || qty <= 0 || unitPrice < 0 || fee < 0 || tax < 0) {
          break;
        }
        const principal = qty * unitPrice;
        const mainOut = feeCurrency === event.currency ? principal + fee + tax : principal + tax;
        if (feeCurrency === event.currency) {
          if (!hasSimCashSufficient(acc, event.currency, mainOut)) break;
        } else {
          if (!hasSimCashSufficient(acc, event.currency, mainOut)) break;
          if (fee > 0 && !hasSimCashSufficient(acc, feeCurrency, fee)) break;
        }
        meta.feeTwd = computeEventFeesTwd();

        const mainPool = getSimPool(acc, event.currency);
        const buyFxRate = getSimEffectiveRate(mainPool);
        const mainTwdOut = deductSimPool(mainPool, mainOut);
        let extraFeeTwd = 0;
        if (feeCurrency !== event.currency && fee > 0) {
          extraFeeTwd = deductSimPool(getSimPool(acc, feeCurrency), fee);
        }
        const totalBuyTwd = mainTwdOut + extraFeeTwd;
        meta.buyCostTwd = totalBuyTwd;

        const list = acc.symbolLots[event.symbol] ?? [];
        list.push({
          buyEventId: event.id ?? fallbackId,
          remainingQuantity: qty,
          remainingCost: mainOut,
          costTwd: totalBuyTwd,
          currency: event.currency,
          buyFxRate,
        });
        acc.symbolLots[event.symbol] = list;
        break;
      }
      case 'sell': {
        const qty = event.quantity ?? 0;
        const unitPrice = event.unitPrice ?? 0;
        if (!event.symbol || !Number.isFinite(qty) || qty <= 0 || unitPrice < 0 || fee < 0 || tax < 0) {
          break;
        }

        const lots = acc.symbolLots[event.symbol] ?? [];
        const availableLots = lots.filter((l) => l.remainingQuantity > LEDGER_EPSILON);
        const totalAvailable = availableLots.reduce((sum, l) => sum + l.remainingQuantity, 0);
        if (qty - totalAvailable > LEDGER_EPSILON) break;

        const useManual =
          event.allocationMode === 'manual' ||
          (Array.isArray(event.lotAllocations) && event.lotAllocations.length > 0);

        const lotMap = new Map(availableLots.map((l) => [l.buyEventId, l]));
        let allocations: LotAllocationItem[];

        if (useManual) {
          const manualList = event.lotAllocations ?? [];
          const requestedSum = manualList.reduce((sum, item) => sum + item.quantity, 0);
          if (Math.abs(requestedSum - qty) > LEDGER_EPSILON) break;

          const requestedByLot = new Map<number, number>();
          let validManual = true;
          for (const item of manualList) {
            if (item.quantity <= 0) {
              validManual = false;
              break;
            }
            requestedByLot.set(
              item.buyEventId,
              (requestedByLot.get(item.buyEventId) ?? 0) + item.quantity,
            );
          }
          if (!validManual) break;

          for (const [buyEventId, reqQty] of requestedByLot.entries()) {
            const lot = lotMap.get(buyEventId);
            const avail = lot?.remainingQuantity ?? 0;
            if (!lot || reqQty - avail > LEDGER_EPSILON) {
              validManual = false;
              break;
            }
          }
          if (!validManual) break;

          allocations = manualList.map((item) => ({ ...item }));
        } else {
          allocations = computeSimFifoAllocations(availableLots, qty);
        }

        const gross = qty * unitPrice;
        const net = feeCurrency === event.currency ? gross - fee - tax : gross - tax;
        if (net < 0 && !hasSimCashSufficient(acc, event.currency, Math.abs(net))) break;
        if (feeCurrency !== event.currency && fee > 0 && !hasSimCashSufficient(acc, feeCurrency, fee)) {
          break;
        }

        meta.feeTwd = computeEventFeesTwd();

        // 依指定或 FIFO 批次執行沖銷與清倉尾差（1e-8）歸零
        for (const alloc of allocations) {
          const lot = lotMap.get(alloc.buyEventId);
          if (!lot) continue;

          if (lot.remainingQuantity - alloc.quantity <= LEDGER_EPSILON) {
            lot.remainingQuantity = 0;
            lot.remainingCost = 0;
            lot.costTwd = 0;
          } else {
            const ratio = alloc.quantity / lot.remainingQuantity;
            const takenCost = lot.remainingCost * ratio;
            const takenTwdCost = lot.costTwd * ratio;
            lot.remainingQuantity -= alloc.quantity;
            lot.remainingCost -= takenCost;
            lot.costTwd -= takenTwdCost;
          }
        }
        acc.symbolLots[event.symbol] = lots.filter((l) => l.remainingQuantity > LEDGER_EPSILON);

        const pool = getSimPool(acc, event.currency);
        if (net >= 0) {
          // 非換匯入池：餘額為 0 時沿用 lastKnownAvgRate，與 ledgerEngine 完全一致
          creditSimPoolByKnownRate(pool, net);
        } else {
          deductSimPool(pool, Math.abs(net));
        }
        if (feeCurrency !== event.currency && fee > 0) {
          deductSimPool(getSimPool(acc, feeCurrency), fee);
        }
        break;
      }
    }

    return meta;
  };

  /**
   * 計算指定日期（套用當天所有事件後）之篩選帳戶群組快照市值與總資產（使用 LOCF 市價與匯率）
   */
  const evaluatePortfolioAtDate = (
    date: string,
    targetAccountId?: number,
  ): {
    totalAssetsTwd: number;
    netCapitalTwd: number;
    cashTwd: number;
    marketValueTwd: number;
  } => {
    activateAccountsUpTo(date);

    let netCapitalTwd = 0;
    let cashTwd = 0;
    let marketValueTwd = 0;

    const targetAccounts = Object.values(states).filter(
      (s) => targetAccountId === undefined || s.accountId === targetAccountId,
    );

    for (const acc of targetAccounts) {
      if (!acc.activated) continue;
      netCapitalTwd += acc.netCapitalTwd;

      for (const pool of Object.values(acc.cashPools)) {
        if (pool.balance <= LEDGER_EPSILON) continue;
        if (pool.currency === 'TWD') {
          cashTwd += pool.balance;
        } else {
          const fxSnap = findLocfSnapshot(lookup.fxByBase.get(pool.currency), date);
          const rate = fxSnap ? fxSnap.rate : getSimEffectiveRate(pool);
          cashTwd += pool.balance * rate;
        }
      }

      for (const [symbol, lots] of Object.entries(acc.symbolLots)) {
        const totalQty = lots.reduce((s, l) => s + l.remainingQuantity, 0);
        if (totalQty <= LEDGER_EPSILON) continue;

        const lotCurrency = lots[0].currency;
        const priceSnap = findLocfSnapshot(lookup.pricesBySymbol.get(symbol), date);
        if (priceSnap) {
          let fxRate = 1;
          if (lotCurrency !== 'TWD') {
            const fxSnap = findLocfSnapshot(lookup.fxByBase.get(lotCurrency), date);
            const pool = acc.cashPools[lotCurrency];
            fxRate = fxSnap
              ? fxSnap.rate
              : pool
                ? getSimEffectiveRate(pool)
                : lots[0].buyFxRate;
          }
          marketValueTwd += totalQty * priceSnap.price * fxRate;
        } else {
          // 尚無任何收盤價快照時，以帳面台幣成本作為保守估計
          marketValueTwd += lots.reduce((s, l) => s + l.costTwd, 0);
        }
      }
    }

    return {
      totalAssetsTwd: cashTwd + marketValueTwd,
      netCapitalTwd,
      cashTwd,
      marketValueTwd,
    };
  };

  return {
    states,
    activateAccountsUpTo,
    applyEvent,
    evaluatePortfolioAtDate,
  };
}

// ============================================================================
// 資產配置與排行輔助建構函式
// ============================================================================

/**
 * 將原始金額映射轉換為佔比加總嚴格等於 1 之配置分片陣列
 */
function toAllocationSlices(
  items: Array<{ key: string; label: string; amountTwd: number }>,
): AllocationSlice[] {
  const positive = items
    .filter((item) => item.amountTwd > LEDGER_EPSILON)
    .sort((a, b) => b.amountTwd - a.amountTwd);

  const total = positive.reduce((sum, item) => sum + item.amountTwd, 0);
  if (total <= LEDGER_EPSILON) return [];

  return positive.map((item) => ({
    key: item.key,
    label: item.label,
    amountTwd: item.amountTwd,
    ratio: item.amountTwd / total,
  }));
}

/**
 * 依據持倉市值取得單一持倉之台幣估值（無市價快照時以帳面台幣成本備援）
 */
function getHoldingMarketValueTwd(holding: {
  marketValueTwd?: number;
  totalCostTwd: number;
}): number {
  return holding.marketValueTwd !== undefined ? holding.marketValueTwd : holding.totalCostTwd;
}

/**
 * 依據最新匯率快照或現金池均匯計算單一帳戶總現金台幣約當金額
 */
function getCashPoolTwdValue(
  pool: CashPoolState,
  fxMap: Map<string, MarketFxSnapshot>,
): { fxRate: number; twdEquivalent: number } {
  if (pool.currency === 'TWD') {
    return { fxRate: 1, twdEquivalent: pool.balance };
  }
  const snap = fxMap.get(pool.currency);
  const poolRate =
    pool.balance > LEDGER_EPSILON && pool.avgRate > 0 ? pool.avgRate : pool.lastKnownAvgRate;
  const fxRate = snap ? snap.rate : poolRate;
  return { fxRate, twdEquivalent: pool.balance * fxRate };
}

/**
 * 依帳戶重放結果與期末快照產出 4 維度資產配置
 */
function buildAllocations(
  replayEnd: LedgerReplayResult,
  accounts: InvestmentAccount[],
  latestFxMap: Map<string, MarketFxSnapshot>,
  accountId?: number,
): ReportAllocations {
  const targetAccounts = accounts.filter(
    (acc) => acc.id !== undefined && (accountId === undefined || acc.id === accountId),
  );
  const filteredHoldings = replayEnd.holdings.filter(
    (h) => accountId === undefined || h.accountId === accountId,
  );

  // 1. 依標的（市值前 5 大 + 其他）
  const bySymbolMap = new Map<string, { label: string; amountTwd: number }>();
  for (const h of filteredHoldings) {
    const val = getHoldingMarketValueTwd(h);
    if (val <= LEDGER_EPSILON) continue;
    const prev = bySymbolMap.get(h.symbol);
    if (prev) {
      prev.amountTwd += val;
    } else {
      bySymbolMap.set(h.symbol, {
        label: h.assetName ? `${h.symbol} ${h.assetName}` : h.symbol,
        amountTwd: val,
      });
    }
  }
  const sortedSymbols = Array.from(bySymbolMap.entries())
    .map(([symbol, info]) => ({ key: symbol, label: info.label, amountTwd: info.amountTwd }))
    .sort((a, b) => b.amountTwd - a.amountTwd);

  let bySymbolTop5: AllocationSlice[] = [];
  if (sortedSymbols.length > 5) {
    const top5 = sortedSymbols.slice(0, 5);
    const othersSum = sortedSymbols.slice(5).reduce((s, item) => s + item.amountTwd, 0);
    bySymbolTop5 = toAllocationSlices([
      ...top5,
      { key: 'other', label: '其他', amountTwd: othersSum },
    ]);
  } else if (sortedSymbols.length > 0) {
    bySymbolTop5 = toAllocationSlices(sortedSymbols);
  } else {
    // 若無任何持股但持有現金，提供單一現金分片以避免圖表全空
    let totalCash = 0;
    for (const acc of targetAccounts) {
      const state = acc.id !== undefined ? replayEnd.accountStates[acc.id] : undefined;
      if (!state) continue;
      for (const pool of Object.values(state.cashPools)) {
        if (pool.balance <= LEDGER_EPSILON) continue;
        totalCash += getCashPoolTwdValue(pool, latestFxMap).twdEquivalent;
      }
    }
    if (totalCash > LEDGER_EPSILON) {
      bySymbolTop5 = [{ key: 'CASH', label: '現金', amountTwd: totalCash, ratio: 1 }];
    }
  }

  // 2. 依資產類別（股票 / ETF / 基金 / 債券 / 加密貨幣 / 其他 / 現金）
  const classMap = new Map<string, number>();
  for (const h of filteredHoldings) {
    const val = getHoldingMarketValueTwd(h);
    if (val <= LEDGER_EPSILON) continue;
    const cat = mapAssetTypeToCategoryLabel(h.assetType);
    classMap.set(cat, (classMap.get(cat) ?? 0) + val);
  }
  let cashTotalForClass = 0;
  for (const acc of targetAccounts) {
    const state = acc.id !== undefined ? replayEnd.accountStates[acc.id] : undefined;
    if (!state) continue;
    for (const pool of Object.values(state.cashPools)) {
      if (pool.balance <= LEDGER_EPSILON) continue;
      cashTotalForClass += getCashPoolTwdValue(pool, latestFxMap).twdEquivalent;
    }
  }
  if (cashTotalForClass > LEDGER_EPSILON) {
    classMap.set('現金', (classMap.get('現金') ?? 0) + cashTotalForClass);
  }
  const byAssetClass = toAllocationSlices(
    Array.from(classMap.entries()).map(([label, amountTwd]) => ({
      key: label,
      label,
      amountTwd,
    })),
  );

  // 3. 依帳戶
  const accountAmountMap = new Map<number, { label: string; amountTwd: number }>();
  for (const acc of targetAccounts) {
    if (acc.id === undefined) continue;
    const state = replayEnd.accountStates[acc.id];
    let cashSum = 0;
    if (state) {
      for (const pool of Object.values(state.cashPools)) {
        if (pool.balance <= LEDGER_EPSILON) continue;
        cashSum += getCashPoolTwdValue(pool, latestFxMap).twdEquivalent;
      }
    }
    accountAmountMap.set(acc.id, { label: acc.name, amountTwd: cashSum });
  }
  for (const h of filteredHoldings) {
    const entry = accountAmountMap.get(h.accountId);
    if (entry) {
      entry.amountTwd += getHoldingMarketValueTwd(h);
    }
  }
  const byAccount = toAllocationSlices(
    Array.from(accountAmountMap.entries()).map(([id, info]) => ({
      key: String(id),
      label: info.label,
      amountTwd: info.amountTwd,
    })),
  );

  // 4. 依幣別（該幣別現金約當 + 該幣別持倉台幣市值）
  const currencyMap = new Map<string, number>();
  for (const acc of targetAccounts) {
    const state = acc.id !== undefined ? replayEnd.accountStates[acc.id] : undefined;
    if (!state) continue;
    for (const pool of Object.values(state.cashPools)) {
      if (pool.balance <= LEDGER_EPSILON) continue;
      const val = getCashPoolTwdValue(pool, latestFxMap).twdEquivalent;
      currencyMap.set(pool.currency, (currencyMap.get(pool.currency) ?? 0) + val);
    }
  }
  for (const h of filteredHoldings) {
    const val = getHoldingMarketValueTwd(h);
    if (val <= LEDGER_EPSILON) continue;
    currencyMap.set(h.currency, (currencyMap.get(h.currency) ?? 0) + val);
  }
  const byCurrency = toAllocationSlices(
    Array.from(currencyMap.entries()).map(([currency, amountTwd]) => ({
      key: currency,
      label: currency,
      amountTwd,
    })),
  );

  return {
    bySymbolTop5,
    byAssetClass,
    byAccount,
    byCurrency,
  };
}

// ============================================================================
// 主報表生成函式
// ============================================================================

/**
 * 依據投資帳戶、事件與市場歷史快照，產出完整的區間投資報表
 *
 * @param input - 報表查詢條件與資料庫原始記錄
 * @returns 涵蓋總覽、資產配置、週期損益長條圖、標的排行與日線最大回撤之完整報表
 */
export function generateInvestmentReport(
  input: GenerateInvestmentReportInput,
): InvestmentReportResult {
  const {
    accounts,
    events,
    priceSnapshots = [],
    fxSnapshots = [],
    accountId,
    startDate,
    endDate,
    periodBucket = 'month',
  } = input;

  // 篩選截至報表結束日（含）的帳戶、事件與快照，確保查詢歷史區間時不被未來事件污染
  const validAccounts = accounts.filter(
    (acc) =>
      acc.id !== undefined && (!acc.initialCapitalDate || acc.initialCapitalDate <= endDate),
  );
  const eventsUpToEnd = sortEventsDeterministically(
    events.filter((ev) => ev.date <= endDate),
  );
  const pricesUpToEnd = priceSnapshots.filter((p) => p.date <= endDate);
  const fxUpToEnd = fxSnapshots.filter((f) => f.date <= endDate);

  // 1. 呼叫核心帳務重放引擎取得截至 endDate 的權威狀態
  const replayEnd = replayLedger(validAccounts, eventsUpToEnd, {
    priceSnapshots: pricesUpToEnd,
    fxSnapshots: fxUpToEnd,
  });

  // 建立截至 endDate 各外幣最新匯率對照表
  const latestFxMap = new Map<string, MarketFxSnapshot>();
  for (const snap of fxUpToEnd) {
    if (snap.quoteCurrency !== 'TWD') continue;
    const cur = latestFxMap.get(snap.baseCurrency);
    if (!cur || snap.date > cur.date || (snap.date === cur.date && snap.updatedAt >= cur.updatedAt)) {
      latestFxMap.set(snap.baseCurrency, snap);
    }
  }

  // 若為子區間，取得 startDate 前一日的權威期初狀態（供 XIRR 期初資產與標的投入成本基準使用）
  const prevDate = getPreviousIsoDate(startDate);
  const earliestAccountDate = validAccounts.reduce(
    (min, acc) =>
      acc.initialCapitalDate && acc.initialCapitalDate < min ? acc.initialCapitalDate : min,
    endDate,
  );
  const hasPriorHistory = startDate > earliestAccountDate;

  const replayBeforeStart = hasPriorHistory
    ? replayLedger(
        validAccounts.filter(
          (acc) => !acc.initialCapitalDate || acc.initialCapitalDate <= prevDate,
        ),
        eventsUpToEnd.filter((ev) => ev.date <= prevDate),
        {
          priceSnapshots: pricesUpToEnd.filter((p) => p.date <= prevDate),
          fxSnapshots: fxUpToEnd.filter((f) => f.date <= prevDate),
        },
      )
    : null;

  // 2. 執行時間軸增量推進：
  //    - 記錄區間內每筆事件的台幣費用與買入台幣成本
  //    - 收集區間內 XIRR 外部現金流
  //    - 產生每日 LOCF 走勢與最大回撤
  const lookup = buildSnapshotLookup(pricesUpToEnd, fxUpToEnd);
  const simulator = createTimelineSimulator(validAccounts, lookup);
  const eventFallbackIdMap = new Map<InvestmentEvent, number>();
  eventsUpToEnd.forEach((ev, idx) => {
    eventFallbackIdMap.set(ev, -(idx + 1));
  });

  const eventMetas = new Map<InvestmentEvent, EventAnalyticsMeta>();
  const eventsBeforeStart = eventsUpToEnd.filter((ev) => ev.date < startDate);
  for (const ev of eventsBeforeStart) {
    eventMetas.set(ev, simulator.applyEvent(ev, eventFallbackIdMap.get(ev)));
  }

  // 在區間開始前若帳戶基準日早於 startDate，確保初始資金已啟用
  if (hasPriorHistory) {
    simulator.activateAccountsUpTo(prevDate);
  }

  // 計算 XIRR 期初總資產（僅當存在早於 startDate 之歷史時納入）
  const xirrCashFlows: XirrCashFlow[] = [];
  if (hasPriorHistory && replayBeforeStart) {
    const openingSnapshot = simulator.evaluatePortfolioAtDate(prevDate, accountId);
    if (openingSnapshot.totalAssetsTwd > LEDGER_EPSILON) {
      xirrCashFlows.push({ date: startDate, amount: -openingSnapshot.totalAssetsTwd });
    }
  }

  // 將起始基準日落在 [startDate, endDate] 區間內之帳戶初始資金納入 XIRR 外部投入
  for (const acc of validAccounts) {
    if (accountId !== undefined && acc.id !== accountId) continue;
    const capDate = acc.initialCapitalDate || startDate;
    if (capDate >= startDate && capDate <= endDate && acc.initialCapitalTwd > 0) {
      xirrCashFlows.push({ date: capDate, amount: -acc.initialCapitalTwd });
    }
  }

  // 按日期分組區間內事件，同時推進日線與統計事件中繼資訊
  const eventsInRangeByDate = new Map<string, InvestmentEvent[]>();
  const eventsInRange = eventsUpToEnd.filter(
    (ev) => ev.date >= startDate && ev.date <= endDate,
  );
  for (const ev of eventsInRange) {
    const list = eventsInRangeByDate.get(ev.date) ?? [];
    list.push(ev);
    eventsInRangeByDate.set(ev.date, list);
  }

  const dailyDates = expandDateRange(startDate, endDate);
  const dailyPoints: DailySeriesPoint[] = [];

  for (const date of dailyDates) {
    simulator.activateAccountsUpTo(date);
    const dayEvents = eventsInRangeByDate.get(date) ?? [];

    for (const ev of dayEvents) {
      const meta = simulator.applyEvent(ev, eventFallbackIdMap.get(ev));
      eventMetas.set(ev, meta);

      const belongsToTarget = accountId === undefined || ev.accountId === accountId;
      const incomingTransfer =
        accountId !== undefined && ev.type === 'transfer' && ev.targetAccountId === accountId;

      if (ev.type === 'deposit' && belongsToTarget && (ev.amount ?? 0) > 0) {
        xirrCashFlows.push({ date: ev.date, amount: -(ev.amount ?? 0) });
      } else if (ev.type === 'withdraw' && belongsToTarget && meta.withdrawTwd > 0) {
        xirrCashFlows.push({ date: ev.date, amount: meta.withdrawTwd });
      } else if (accountId !== undefined && ev.type === 'transfer' && meta.transferTwd > 0) {
        if (belongsToTarget) {
          xirrCashFlows.push({ date: ev.date, amount: meta.transferTwd });
        } else if (incomingTransfer) {
          xirrCashFlows.push({ date: ev.date, amount: -meta.transferTwd });
        }
      }
    }

    const pt = simulator.evaluatePortfolioAtDate(date, accountId);
    dailyPoints.push({
      date,
      totalAssetsTwd: pt.totalAssetsTwd,
      netCapitalTwd: pt.netCapitalTwd,
      cashTwd: pt.cashTwd,
      marketValueTwd: pt.marketValueTwd,
    });
  }

  // 計算最大回撤 (Max Drawdown)
  let runningPeak = -Infinity;
  let runningPeakDate: string | null = null;
  let maxDrawdownAmountTwd = 0;
  let maxDrawdownRate = 0;
  let peakDate: string | null = null;
  let troughDate: string | null = null;

  for (const pt of dailyPoints) {
    if (pt.totalAssetsTwd > runningPeak) {
      runningPeak = pt.totalAssetsTwd;
      runningPeakDate = pt.date;
    }
    if (runningPeak > LEDGER_EPSILON) {
      const ddAmount = Math.max(0, runningPeak - pt.totalAssetsTwd);
      const ddRate = ddAmount / runningPeak;
      if (
        ddRate > maxDrawdownRate + 1e-12 ||
        (Math.abs(ddRate - maxDrawdownRate) <= 1e-12 && ddAmount > maxDrawdownAmountTwd)
      ) {
        maxDrawdownRate = ddRate;
        maxDrawdownAmountTwd = ddAmount;
        peakDate = runningPeakDate;
        troughDate = pt.date;
      }
    }
  }
  if (maxDrawdownAmountTwd <= LEDGER_EPSILON) {
    maxDrawdownAmountTwd = 0;
    maxDrawdownRate = 0;
    peakDate = null;
    troughDate = null;
  }

  // 3. 計算期末總覽存量指標（依 accountId 篩選）
  const targetAccounts = validAccounts.filter(
    (acc) => accountId === undefined || acc.id === accountId,
  );
  const cashByCurrencyMap = new Map<
    string,
    { balance: number; twdEquivalent: number; weightedRateSum: number }
  >();

  let netCapitalTwd = 0;
  let totalCashTwd = 0;

  for (const acc of targetAccounts) {
    if (acc.id === undefined) continue;
    const state = replayEnd.accountStates[acc.id];
    if (!state) continue;
    netCapitalTwd += state.netCapitalTwd;

    for (const pool of Object.values(state.cashPools)) {
      if (pool.balance <= LEDGER_EPSILON) continue;
      const { fxRate, twdEquivalent } = getCashPoolTwdValue(pool, latestFxMap);
      totalCashTwd += twdEquivalent;

      const cur = cashByCurrencyMap.get(pool.currency) ?? {
        balance: 0,
        twdEquivalent: 0,
        weightedRateSum: 0,
      };
      cur.balance += pool.balance;
      cur.twdEquivalent += twdEquivalent;
      cur.weightedRateSum += fxRate * pool.balance;
      cashByCurrencyMap.set(pool.currency, cur);
    }
  }

  const cashBalances: ReportCashBalance[] = Array.from(cashByCurrencyMap.entries())
    .map(([currency, agg]) => ({
      currency,
      balance: agg.balance,
      fxRateToTwd: agg.balance > LEDGER_EPSILON ? agg.weightedRateSum / agg.balance : 1,
      twdEquivalent: agg.twdEquivalent,
    }))
    .sort((a, b) => (a.currency === 'TWD' ? -1 : b.currency === 'TWD' ? 1 : b.twdEquivalent - a.twdEquivalent));

  const filteredHoldings = replayEnd.holdings.filter(
    (h) => accountId === undefined || h.accountId === accountId,
  );
  let totalCostTwd = 0;
  let totalMarketValueTwd = 0;
  for (const h of filteredHoldings) {
    totalCostTwd += h.totalCostTwd;
    totalMarketValueTwd += getHoldingMarketValueTwd(h);
  }
  const unrealizedPnlTwd = totalMarketValueTwd - totalCostTwd;
  const totalAssetsTwd = totalCashTwd + totalMarketValueTwd;

  // 4. 計算區間流量指標（僅納入 [startDate, endDate] 內且符合 accountId 的事件）
  const isInRangeAndAccount = (date: string, evAccountId: number): boolean =>
    date >= startDate &&
    date <= endDate &&
    (accountId === undefined || evAccountId === accountId);

  const rangeRealizedTrades = replayEnd.realizedTrades.filter((t) =>
    isInRangeAndAccount(t.date, t.accountId),
  );
  const rangeDividends = replayEnd.dividendEvents.filter((d) =>
    isInRangeAndAccount(d.date, d.accountId),
  );
  const rangeRealizedFx = replayEnd.realizedFxDetails.filter((fx) =>
    isInRangeAndAccount(fx.date, fx.accountId),
  );

  const realizedTradingPnlTwd = rangeRealizedTrades.reduce(
    (sum, t) => sum + t.realizedPnlTwd,
    0,
  );
  const dividendTwd = rangeDividends.reduce((sum, d) => sum + d.twdNetAmount, 0);
  const realizedFxPnlTwd = rangeRealizedFx.reduce((sum, fx) => sum + fx.realizedFxPnl, 0);

  let totalFeesTwd = 0;
  for (const ev of eventsInRange) {
    if (accountId !== undefined && ev.accountId !== accountId) continue;
    totalFeesTwd += eventMetas.get(ev)?.feeTwd ?? 0;
  }

  const totalReturnTwd = totalAssetsTwd - netCapitalTwd;
  const totalReturnRate =
    netCapitalTwd > LEDGER_EPSILON ? totalReturnTwd / netCapitalTwd : null;

  // 加入期末終值作為 XIRR 最後一筆正現金流並求解
  if (totalAssetsTwd > LEDGER_EPSILON) {
    xirrCashFlows.push({ date: endDate, amount: totalAssetsTwd });
  }
  const xirr = calculateXirr(xirrCashFlows);

  const overview: ReportOverview = {
    totalAssetsTwd,
    netCapitalTwd,
    totalCashTwd,
    cashBalances,
    totalCostTwd,
    totalMarketValueTwd,
    unrealizedPnlTwd,
    realizedTradingPnlTwd,
    dividendTwd,
    realizedFxPnlTwd,
    totalFeesTwd,
    totalReturnTwd,
    totalReturnRate,
    xirr,
  };

  // 5. 4 維度資產配置
  const allocations = buildAllocations(replayEnd, validAccounts, latestFxMap, accountId);

  // 6. 月／季／年已實現損益與配息分桶
  const periodKeys = expandPeriodKeys(startDate, endDate, periodBucket);
  const barMap = new Map<string, PeriodPnlBar>();
  for (const period of periodKeys) {
    barMap.set(period, {
      period,
      realizedTradingPnlTwd: 0,
      realizedFxPnlTwd: 0,
      dividendTwd: 0,
      totalTwd: 0,
    });
  }

  for (const t of rangeRealizedTrades) {
    const bar = barMap.get(getPeriodKey(t.date, periodBucket));
    if (bar) bar.realizedTradingPnlTwd += t.realizedPnlTwd;
  }
  for (const fx of rangeRealizedFx) {
    const bar = barMap.get(getPeriodKey(fx.date, periodBucket));
    if (bar) bar.realizedFxPnlTwd += fx.realizedFxPnl;
  }
  for (const d of rangeDividends) {
    const bar = barMap.get(getPeriodKey(d.date, periodBucket));
    if (bar) bar.dividendTwd += d.twdNetAmount;
  }

  const periodPnlBars = Array.from(barMap.values()).map((bar) => ({
    ...bar,
    totalTwd: bar.realizedTradingPnlTwd + bar.realizedFxPnlTwd + bar.dividendTwd,
  }));

  // 7. 標的績效排行表
  const rankingMap = new Map<
    string,
    SymbolRankingRow & { investedCostBasisTwd: number }
  >();

  const getOrCreateRanking = (
    symbol: string,
    currency: string,
    assetName?: string,
    assetType?: InvestmentAssetType,
  ) => {
    let row = rankingMap.get(symbol);
    if (!row) {
      row = {
        symbol,
        assetName,
        assetType,
        currency,
        tradeCount: 0,
        buyCount: 0,
        sellCount: 0,
        winSellCount: 0,
        winRate: null,
        realizedPnlTwd: 0,
        dividendTwd: 0,
        unrealizedPnlTwd: 0,
        totalFeesTwd: 0,
        totalReturnTwd: 0,
        totalReturnRate: null,
        holdingQuantity: 0,
        holdingCostTwd: 0,
        marketValueTwd: 0,
        openLots: [],
        investedCostBasisTwd: 0,
      };
      rankingMap.set(symbol, row);
    } else {
      if (!row.assetName && assetName) row.assetName = assetName;
      if (!row.assetType && assetType) row.assetType = assetType;
    }
    return row;
  };

  // 期初剩餘持倉成本納入該標的投入成本基準
  if (replayBeforeStart) {
    for (const h of replayBeforeStart.holdings) {
      if (accountId !== undefined && h.accountId !== accountId) continue;
      const row = getOrCreateRanking(h.symbol, h.currency, h.assetName, h.assetType);
      row.investedCostBasisTwd += h.totalCostTwd;
    }
  }

  // 累計區間內買進、賣出與配息事件費用及次數
  for (const ev of eventsInRange) {
    if (!ev.symbol) continue;
    if (accountId !== undefined && ev.accountId !== accountId) continue;
    if (ev.type !== 'buy' && ev.type !== 'sell' && ev.type !== 'dividend') continue;

    const row = getOrCreateRanking(ev.symbol, ev.currency, ev.assetName, ev.assetType);
    const meta = eventMetas.get(ev);
    row.totalFeesTwd += meta?.feeTwd ?? 0;

    if (ev.type === 'buy') {
      row.buyCount += 1;
      row.tradeCount += 1;
      row.investedCostBasisTwd += meta?.buyCostTwd ?? 0;
    } else if (ev.type === 'sell') {
      row.sellCount += 1;
      row.tradeCount += 1;
    }
  }

  for (const t of rangeRealizedTrades) {
    const row = getOrCreateRanking(t.symbol, t.currency, t.assetName, t.assetType);
    row.realizedPnlTwd += t.realizedPnlTwd;
    if (t.realizedPnlTwd > 0) {
      row.winSellCount += 1;
    }
  }

  for (const d of rangeDividends) {
    if (!d.symbol) continue;
    const row = getOrCreateRanking(d.symbol, d.currency, d.assetName);
    row.dividendTwd += d.twdNetAmount;
  }

  // 聚合期末持倉與未沖銷批次
  for (const h of filteredHoldings) {
    const row = getOrCreateRanking(h.symbol, h.currency, h.assetName, h.assetType);
    const mv = getHoldingMarketValueTwd(h);
    row.holdingQuantity += h.totalQuantity;
    row.holdingCostTwd += h.totalCostTwd;
    row.marketValueTwd += mv;
    row.unrealizedPnlTwd += mv - h.totalCostTwd;
  }

  for (const lot of replayEnd.openLots) {
    if (accountId !== undefined && lot.accountId !== accountId) continue;
    const row = getOrCreateRanking(lot.symbol, lot.currency, lot.assetName, lot.assetType);
    row.openLots.push(lot);
  }

  const symbolRankings: SymbolRankingRow[] = Array.from(rankingMap.values())
    .map(({ investedCostBasisTwd, ...row }) => {
      const winRate = row.sellCount > 0 ? row.winSellCount / row.sellCount : null;
      const totalReturnTwd = row.realizedPnlTwd + row.dividendTwd + row.unrealizedPnlTwd;
      const totalReturnRate =
        investedCostBasisTwd > LEDGER_EPSILON
          ? totalReturnTwd / investedCostBasisTwd
          : null;

      return {
        ...row,
        winRate,
        totalReturnTwd,
        totalReturnRate,
      };
    })
    .sort((a, b) => b.totalReturnTwd - a.totalReturnTwd);

  return {
    overview,
    allocations,
    periodPnlBars,
    symbolRankings,
    dailySeries: {
      points: dailyPoints,
      peakDate,
      troughDate,
      maxDrawdownAmountTwd,
      maxDrawdownRate,
    },
  };
}
