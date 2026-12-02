/**
 * @file ledgerEngine.ts
 * @description Sanddollar 投資帳務確定性重放與個別辨認損益引擎
 * 核心職責：
 * 1. 全時間軸確定性排序重放（依日期升冪及固定事件類型優先序）
 * 2. 多幣別現金池加權移動平均換匯成本與已實現匯兌損益計算
 * 3. 個別辨認（Manual）與先進先出（FIFO）賣出批次配對及清倉尾差（1e-8）歸零
 * 4. 公司行動（僅支援 split 與 reverse_split）股數與成本調整
 * 5. 寫入前全時間序防呆檢核（validateLedgerMutation）
 */

import type {
  AccountLedgerState,
  CashPoolState,
  DividendRecord,
  HoldingSummary,
  InvestmentAccount,
  InvestmentEvent,
  InvestmentEventType,
  LedgerIssue,
  LedgerMutation,
  LedgerReplayOptions,
  LedgerReplayResult,
  LedgerValidationResult,
  LotAllocationItem,
  MarketFxSnapshot,
  MarketPriceSnapshot,
  OpenLot,
  RealizedFxDetail,
  RealizedTrade,
} from '@/types/investment';

/**
 * 浮點數清倉容差與尾差歸零門檻（1e-8）
 */
export const LEDGER_EPSILON = 1e-8;

/**
 * 同日投資事件固定執行優先序（數字越小越先執行）
 * 順序：deposit -> transfer -> dividend -> fx_exchange -> corporate_action -> buy -> sell -> withdraw
 */
export const EVENT_TYPE_PRIORITY: Record<InvestmentEventType, number> = {
  deposit: 1,
  transfer: 2,
  dividend: 3,
  fx_exchange: 4,
  corporate_action: 5,
  buy: 6,
  sell: 7,
  withdraw: 8,
};

/**
 * 重放引擎內部執行上下文
 */
interface ReplayContext {
  accountStates: Record<number, AccountLedgerState>;
  openLots: OpenLot[];
  realizedTrades: RealizedTrade[];
  realizedFxDetails: RealizedFxDetail[];
  dividendEvents: DividendRecord[];
  issues: LedgerIssue[];
  /** 記錄某帳戶某日是否存在賣出事件（鍵值為 `${accountId}__${date}`），供買入缺錢時產生友善說明 */
  sameDaySellKeys: Set<string>;
}

/**
 * 對投資事件陣列進行確定性排序：
 * 日期升冪 -> 固定事件優先序升冪 -> 建立時間升冪 -> 事件 ID 升冪
 *
 * @param events - 原始投資事件陣列
 * @returns 已排序的新陣列（不修改原陣列）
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
 * 取得或初始化指定帳戶中特定幣別的現金池狀態
 *
 * @param accountState - 帳戶帳務狀態
 * @param currency - 幣別代碼
 * @returns 現金池狀態物件
 */
function getOrCreateCashPool(accountState: AccountLedgerState, currency: string): CashPoolState {
  let pool = accountState.cashPools[currency];
  if (!pool) {
    const isTwd = currency === 'TWD';
    pool = {
      currency,
      balance: 0,
      totalTwdCost: 0,
      avgRate: isTwd ? 1 : 0,
      lastKnownAvgRate: isTwd ? 1 : 0,
    };
    accountState.cashPools[currency] = pool;
  }
  return pool;
}

/**
 * 取得現金池目前的參考對台幣均匯（若外幣池已清零則沿用 lastKnownAvgRate）
 *
 * @param pool - 現金池狀態
 * @returns 對台幣換算均匯
 */
function getEffectivePoolRate(pool: CashPoolState): number {
  if (pool.currency === 'TWD') return 1;
  if (pool.balance > LEDGER_EPSILON && pool.avgRate > 0) {
    return pool.avgRate;
  }
  return pool.lastKnownAvgRate;
}

/**
 * 檢查特定帳戶與幣別之現金池是否足夠支應扣款，不足時寫入 NEGATIVE_CASH 錯誤
 *
 * @param ctx - 重放上下文
 * @param accountState - 目標帳戶狀態
 * @param currency - 扣款幣別
 * @param requiredAmount - 所需金額
 * @param event - 觸發之投資事件
 * @returns 是否足夠扣款（true 表示足夠）
 */
function checkCashSufficient(
  ctx: ReplayContext,
  accountState: AccountLedgerState,
  currency: string,
  requiredAmount: number,
  event: InvestmentEvent,
): boolean {
  const pool = getOrCreateCashPool(accountState, currency);
  if (pool.balance + LEDGER_EPSILON >= requiredAmount) {
    return true;
  }

  const shortage = requiredAmount - Math.max(0, pool.balance);
  let message = `帳戶「${accountState.name}」於 ${event.date} ${currency} 現金不足，需 ${requiredAmount}、可用 ${pool.balance}，缺口 ${shortage}`;

  // 當買入現金不足且同帳戶同日存在賣出事件時，補充說明同日固定優先序
  if (event.type === 'buy' && ctx.sameDaySellKeys.has(`${event.accountId}__${event.date}`)) {
    message += '（註：同日事件依固定優先序採「先買入後賣出」，當日賣出所得無法支應同日買入）';
  }

  ctx.issues.push({
    code: 'NEGATIVE_CASH',
    message,
    date: event.date,
    accountId: event.accountId,
    eventId: event.id,
    currency,
    shortage,
  });

  return false;
}

/**
 * 自現金池扣除指定金額，並依均匯結轉對應新台幣帳面成本；若達清零門檻則強制歸零並保留 lastKnownAvgRate
 *
 * @param pool - 現金池狀態
 * @param amount - 扣減金額（必須大於等於 0）
 * @returns 本次扣減所對應之新台幣帳面成本
 */
function deductCashPool(pool: CashPoolState, amount: number): number {
  if (amount <= 0) return 0;

  if (pool.currency === 'TWD') {
    const nextBalance = pool.balance - amount;
    if (nextBalance <= LEDGER_EPSILON) {
      pool.balance = 0;
      pool.totalTwdCost = 0;
    } else {
      pool.balance = nextBalance;
      pool.totalTwdCost = nextBalance;
    }
    pool.avgRate = 1;
    pool.lastKnownAvgRate = 1;
    return amount;
  }

  // 外幣池扣款：若餘額即將歸零，結轉全部剩餘台幣成本以避免浮點誤差殘留
  if (pool.balance - amount <= LEDGER_EPSILON) {
    const twdCostOut = pool.totalTwdCost;
    pool.balance = 0;
    pool.totalTwdCost = 0;
    // 保持 avgRate 與 lastKnownAvgRate 不變，以便清零後配息或賣股沿用
    return twdCostOut;
  }

  const effectiveRate = getEffectivePoolRate(pool);
  const twdCostOut = amount * effectiveRate;
  pool.balance -= amount;
  pool.totalTwdCost = Math.max(0, pool.totalTwdCost - twdCostOut);
  pool.avgRate = pool.totalTwdCost / pool.balance;
  if (pool.avgRate > 0) {
    pool.lastKnownAvgRate = pool.avgRate;
  }
  return twdCostOut;
}

/**
 * 將資金及對應新台幣成本寫入現金池（用於換匯買入外幣或跨帳戶轉入）
 *
 * @param pool - 現金池狀態
 * @param amount - 增加金額
 * @param twdCostToAdd - 增加之新台幣成本（TWD 池會自動貼齊 balance）
 */
function creditCashPoolWithCost(pool: CashPoolState, amount: number, twdCostToAdd: number): void {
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
    if (pool.avgRate > 0) {
      pool.lastKnownAvgRate = pool.avgRate;
    }
  }
}

/**
 * 非換匯情境（配息、賣股所得、畸零股退現）流入現金池：沿用現有均匯或 lastKnownAvgRate 計算新台幣成本
 *
 * @param pool - 現金池狀態
 * @param amount - 流入原幣金額
 * @returns 依均匯折算之新台幣入池金額
 */
function creditCashPoolByKnownRate(pool: CashPoolState, amount: number): number {
  if (amount <= 0) return 0;
  const rate = getEffectivePoolRate(pool);
  const twdAmount = amount * rate;
  creditCashPoolWithCost(pool, amount, twdAmount);
  return twdAmount;
}

/**
 * 處理入金事件（僅允許新台幣 TWD 入金）
 */
function processDeposit(ctx: ReplayContext, account: AccountLedgerState, event: InvestmentEvent): void {
  if (event.currency !== 'TWD') {
    ctx.issues.push({
      code: 'NON_TWD_DEPOSIT',
      message: `入金僅支援新台幣 (TWD)，不允許直接入金 ${event.currency}`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      currency: event.currency,
    });
    return;
  }

  const amount = event.amount ?? 0;
  if (!Number.isFinite(amount) || amount <= 0) {
    ctx.issues.push({
      code: 'INVALID_EVENT',
      message: `入金金額必須大於 0`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      currency: event.currency,
    });
    return;
  }

  const twdPool = getOrCreateCashPool(account, 'TWD');
  creditCashPoolWithCost(twdPool, amount, amount);
  account.netCapitalTwd += amount;
}

/**
 * 處理出金事件（支援台幣出金與外幣出金匯兌損益認列）
 */
function processWithdraw(ctx: ReplayContext, account: AccountLedgerState, event: InvestmentEvent): void {
  const amount = event.amount ?? 0;
  const fee = event.fee ?? 0;
  const feeCurrency = event.feeCurrency ?? event.currency;

  if (!Number.isFinite(amount) || amount <= 0 || fee < 0) {
    ctx.issues.push({
      code: 'INVALID_EVENT',
      message: `出金金額必須大於 0 且手續費不可為負`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      currency: event.currency,
    });
    return;
  }

  if (feeCurrency === event.currency) {
    if (!checkCashSufficient(ctx, account, event.currency, amount + fee, event)) return;
  } else {
    const okMain = checkCashSufficient(ctx, account, event.currency, amount, event);
    const okFee = fee > 0 ? checkCashSufficient(ctx, account, feeCurrency, fee, event) : true;
    if (!okMain || !okFee) return;
  }

  const pool = getOrCreateCashPool(account, event.currency);
  const twdCostBasis = deductCashPool(pool, amount);

  if (fee > 0) {
    const feePool = getOrCreateCashPool(account, feeCurrency);
    deductCashPool(feePool, fee);
  }

  if (event.currency === 'TWD') {
    account.netCapitalTwd -= amount;
    return;
  }

  const twdProceeds =
    event.twdEquivalent !== undefined && Number.isFinite(event.twdEquivalent)
      ? event.twdEquivalent
      : twdCostBasis;
  const realizedFxPnl = twdProceeds - twdCostBasis;

  account.netCapitalTwd -= twdProceeds;
  ctx.realizedFxDetails.push({
    eventId: event.id ?? 0,
    accountId: event.accountId,
    date: event.date,
    eventType: 'withdraw',
    currency: event.currency,
    foreignAmount: amount,
    twdProceeds,
    twdCostBasis,
    realizedFxPnl,
  });
}

/**
 * 處理跨帳戶同幣別轉帳事件（依轉出方均匯結轉台幣成本，手續費由轉出帳戶承擔，不認列匯差）
 */
function processTransfer(ctx: ReplayContext, fromAccount: AccountLedgerState, event: InvestmentEvent): void {
  const targetId = event.targetAccountId;
  if (targetId === undefined || targetId === event.accountId) {
    ctx.issues.push({
      code: 'INVALID_TRANSFER',
      message: `轉帳目標帳戶無效或不可轉入相同帳戶`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      currency: event.currency,
    });
    return;
  }

  if (
    (event.toCurrency && event.toCurrency !== event.currency) ||
    (event.fromCurrency && event.fromCurrency !== event.currency)
  ) {
    ctx.issues.push({
      code: 'INVALID_TRANSFER',
      message: `跨帳戶轉帳僅限相同幣別，不允許從 ${event.currency} 轉出至 ${event.toCurrency ?? event.fromCurrency}`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      currency: event.currency,
    });
    return;
  }

  const toAccount = ctx.accountStates[targetId];
  if (!toAccount) {
    ctx.issues.push({
      code: 'UNKNOWN_ACCOUNT',
      message: `找不到轉入目標帳戶 (ID: ${targetId})`,
      date: event.date,
      accountId: targetId,
      eventId: event.id,
    });
    return;
  }

  const amount = event.amount ?? 0;
  const fee = event.fee ?? 0;
  const feeCurrency = event.feeCurrency ?? event.currency;

  if (!Number.isFinite(amount) || amount <= 0 || fee < 0) {
    ctx.issues.push({
      code: 'INVALID_TRANSFER',
      message: `轉帳金額必須大於 0 且手續費不可為負`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      currency: event.currency,
    });
    return;
  }

  if (feeCurrency === event.currency) {
    if (!checkCashSufficient(ctx, fromAccount, event.currency, amount + fee, event)) return;
  } else {
    const okMain = checkCashSufficient(ctx, fromAccount, event.currency, amount, event);
    const okFee = fee > 0 ? checkCashSufficient(ctx, fromAccount, feeCurrency, fee, event) : true;
    if (!okMain || !okFee) return;
  }

  const fromPool = getOrCreateCashPool(fromAccount, event.currency);
  const transferredTwdCost = deductCashPool(fromPool, amount);

  if (fee > 0) {
    const feePool = getOrCreateCashPool(fromAccount, feeCurrency);
    deductCashPool(feePool, fee);
  }

  const toPool = getOrCreateCashPool(toAccount, event.currency);
  creditCashPoolWithCost(toPool, amount, transferredTwdCost);
}

/**
 * 處理現金股利／配息事件
 */
function processDividend(ctx: ReplayContext, account: AccountLedgerState, event: InvestmentEvent): void {
  const grossAmount = event.amount ?? 0;
  const fee = event.fee ?? 0;
  const tax = event.tax ?? 0;
  const totalDeduction = fee + tax;
  const feeCurrency = event.feeCurrency ?? event.currency;

  if (!Number.isFinite(grossAmount) || grossAmount < 0 || fee < 0 || tax < 0) {
    ctx.issues.push({
      code: 'INVALID_EVENT',
      message: `配息與稅費金額不可為負`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      currency: event.currency,
    });
    return;
  }

  let netAmount = grossAmount;
  if (feeCurrency === event.currency) {
    netAmount = grossAmount - totalDeduction;
  } else {
    netAmount = grossAmount - tax;
    if (fee > 0 && !checkCashSufficient(ctx, account, feeCurrency, fee, event)) {
      return;
    }
  }

  const pool = getOrCreateCashPool(account, event.currency);
  let twdNetAmount = 0;

  if (netAmount >= 0) {
    twdNetAmount = creditCashPoolByKnownRate(pool, netAmount);
  } else {
    if (!checkCashSufficient(ctx, account, event.currency, Math.abs(netAmount), event)) {
      return;
    }
    twdNetAmount = -deductCashPool(pool, Math.abs(netAmount));
  }

  if (feeCurrency !== event.currency && fee > 0) {
    const feePool = getOrCreateCashPool(account, feeCurrency);
    deductCashPool(feePool, fee);
  }

  ctx.dividendEvents.push({
    eventId: event.id ?? 0,
    accountId: event.accountId,
    date: event.date,
    symbol: event.symbol,
    assetName: event.assetName,
    currency: event.currency,
    grossAmount,
    fee: totalDeduction,
    netAmount,
    twdNetAmount,
  });
}

/**
 * 處理換匯事件（支援 TWD <-> 外幣、外幣 <-> 外幣，及任意幣別手續費扣除）
 */
function processFxExchange(ctx: ReplayContext, account: AccountLedgerState, event: InvestmentEvent): void {
  const fromCurrency = event.fromCurrency;
  const toCurrency = event.toCurrency;
  const fromAmount = event.fromAmount ?? 0;
  const toAmount = event.toAmount ?? 0;
  const fee = event.fee ?? 0;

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
    ctx.issues.push({
      code: 'INVALID_EVENT',
      message: `換匯幣別或金額設定無效`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      currency: event.currency,
    });
    return;
  }

  const feeCurrency = event.feeCurrency ?? fromCurrency;

  // 檢核來源幣別與手續費幣別現金是否足夠
  if (feeCurrency === fromCurrency) {
    if (!checkCashSufficient(ctx, account, fromCurrency, fromAmount + fee, event)) return;
  } else {
    if (!checkCashSufficient(ctx, account, fromCurrency, fromAmount, event)) return;
    if (fee > 0 && feeCurrency !== toCurrency) {
      if (!checkCashSufficient(ctx, account, feeCurrency, fee, event)) return;
    } else if (fee > 0 && feeCurrency === toCurrency && toAmount < fee) {
      if (!checkCashSufficient(ctx, account, toCurrency, fee - toAmount, event)) return;
    }
  }

  const fromPool = getOrCreateCashPool(account, fromCurrency);
  const toPool = getOrCreateCashPool(account, toCurrency);

  // 1. 扣除來源幣別
  const deductFromQty = feeCurrency === fromCurrency ? fromAmount + fee : fromAmount;
  const fromTwdCost = deductCashPool(fromPool, deductFromQty);

  // 2. 若手續費為第三方台幣（例如 USD -> JPY 收取 TWD 手續費），計入台幣換匯成本
  let thirdPartyTwdFeeCost = 0;
  if (fee > 0 && feeCurrency && feeCurrency !== fromCurrency && feeCurrency !== toCurrency) {
    const feePool = getOrCreateCashPool(account, feeCurrency);
    thirdPartyTwdFeeCost = deductCashPool(feePool, fee);
  }

  // 3. 入帳目標幣別並處理台幣匯兌損益認列
  const netToAmount = feeCurrency === toCurrency ? toAmount - fee : toAmount;

  if (toCurrency === 'TWD') {
    // 外幣換回台幣：正式認列已實現匯兌損益
    if (netToAmount >= 0) {
      creditCashPoolWithCost(toPool, netToAmount, netToAmount);
    } else {
      deductCashPool(toPool, Math.abs(netToAmount));
    }

    const realizedFxPnl = netToAmount - fromTwdCost;
    ctx.realizedFxDetails.push({
      eventId: event.id ?? 0,
      accountId: event.accountId,
      date: event.date,
      eventType: 'fx_exchange',
      currency: fromCurrency,
      foreignAmount: fromAmount,
      twdProceeds: netToAmount,
      twdCostBasis: fromTwdCost,
      realizedFxPnl,
    });
    return;
  }

  // 台幣換外幣 或 外幣互轉：結轉台幣總成本，不認列匯兌損益
  const addedTwdCost = fromTwdCost + thirdPartyTwdFeeCost;
  if (netToAmount >= 0) {
    creditCashPoolWithCost(toPool, netToAmount, addedTwdCost);
  } else {
    deductCashPool(toPool, Math.abs(netToAmount));
  }
}

/**
 * 處理公司行動事件（僅支援 split 分割與 reverse_split 反分割）
 */
function processCorporateAction(
  ctx: ReplayContext,
  account: AccountLedgerState,
  event: InvestmentEvent,
): void {
  const { actionKind, symbol, ratioNumerator, ratioDenominator } = event;
  if (
    (actionKind !== 'split' && actionKind !== 'reverse_split') ||
    !symbol ||
    !ratioNumerator ||
    !ratioDenominator ||
    ratioNumerator <= 0 ||
    ratioDenominator <= 0
  ) {
    ctx.issues.push({
      code: 'INVALID_CORPORATE_ACTION',
      message: `公司行動僅支援有效的 split 或 reverse_split 及正數換算比例`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      symbol,
    });
    return;
  }

  const targetLots = ctx.openLots.filter(
    (lot) =>
      lot.accountId === event.accountId &&
      lot.symbol === symbol &&
      lot.remainingQuantity > LEDGER_EPSILON,
  );
  if (targetLots.length === 0) return;

  const ratio = ratioNumerator / ratioDenominator;

  if (actionKind === 'split') {
    for (const lot of targetLots) {
      lot.remainingQuantity *= ratio;
      lot.unitCost =
        lot.remainingQuantity > LEDGER_EPSILON ? lot.remainingCost / lot.remainingQuantity : 0;
    }
    return;
  }

  // reverse_split（反分割）
  const cashInLieu = event.amount ?? 0;
  if (cashInLieu < 0) {
    ctx.issues.push({
      code: 'INVALID_CORPORATE_ACTION',
      message: `反分割畸零股退現金額不可為負`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      symbol,
    });
    return;
  }

  const scaledQuantities = targetLots.map((lot) => lot.remainingQuantity * ratio);
  const totalTheoretical = scaledQuantities.reduce((sum, q) => sum + q, 0);

  if (cashInLieu <= 0) {
    targetLots.forEach((lot, idx) => {
      lot.remainingQuantity = scaledQuantities[idx];
      lot.unitCost =
        lot.remainingQuantity > LEDGER_EPSILON ? lot.remainingCost / lot.remainingQuantity : 0;
    });
    return;
  }

  // 含畸零股退現：總持倉股數取整股（無條件捨去小數部分），並自各批次沖減對應成本
  const targetTotalQty = Math.floor(totalTheoretical + 1e-10);
  let qtyToTrim = Math.max(0, totalTheoretical - targetTotalQty);

  targetLots.forEach((lot, idx) => {
    lot.remainingQuantity = scaledQuantities[idx];
  });

  if (qtyToTrim > LEDGER_EPSILON) {
    for (let i = targetLots.length - 1; i >= 0 && qtyToTrim > LEDGER_EPSILON; i -= 1) {
      const lot = targetLots[i];
      const trim = Math.min(lot.remainingQuantity, qtyToTrim);
      lot.remainingQuantity -= trim;
      qtyToTrim -= trim;
      if (lot.remainingQuantity <= LEDGER_EPSILON) {
        lot.remainingQuantity = 0;
      }
    }
  }

  // 將畸零股退現金額依各批次原有剩餘成本比例沖減持倉成本，並將現金存入帳戶對應幣別池
  const totalRemainingCost = targetLots.reduce((sum, l) => sum + l.remainingCost, 0);
  const actualCostOffset = Math.min(totalRemainingCost, cashInLieu);

  if (totalRemainingCost > LEDGER_EPSILON && actualCostOffset > 0) {
    let remainingOffset = actualCostOffset;
    targetLots.forEach((lot, idx) => {
      const offsetForLot =
        idx === targetLots.length - 1
          ? Math.min(lot.remainingCost, remainingOffset)
          : Math.min(lot.remainingCost, actualCostOffset * (lot.remainingCost / totalRemainingCost));
      const costRatio = lot.remainingCost > LEDGER_EPSILON ? offsetForLot / lot.remainingCost : 0;
      lot.remainingCost -= offsetForLot;
      lot.remainingTwdCost = Math.max(0, lot.remainingTwdCost * (1 - costRatio));
      remainingOffset -= offsetForLot;
      lot.unitCost =
        lot.remainingQuantity > LEDGER_EPSILON ? lot.remainingCost / lot.remainingQuantity : 0;
    });
  }

  const cashPool = getOrCreateCashPool(account, event.currency);
  creditCashPoolByKnownRate(cashPool, cashInLieu);
}

/**
 * 處理買入資產事件：扣除現金池並建立可追蹤持倉批次（OpenLot）
 */
function processBuy(
  ctx: ReplayContext,
  account: AccountLedgerState,
  event: InvestmentEvent,
  fallbackId: number,
): void {
  const quantity = event.quantity ?? 0;
  const unitPrice = event.unitPrice ?? 0;
  const fee = event.fee ?? 0;
  const tax = event.tax ?? 0;
  const feeCurrency = event.feeCurrency ?? event.currency;

  if (!event.symbol || !Number.isFinite(quantity) || quantity <= 0 || unitPrice < 0 || fee < 0 || tax < 0) {
    ctx.issues.push({
      code: 'INVALID_EVENT',
      message: `買入標的、股數、單價或手續費格式無效`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      symbol: event.symbol,
    });
    return;
  }

  const principal = quantity * unitPrice;
  const mainOut = feeCurrency === event.currency ? principal + fee + tax : principal + tax;

  if (feeCurrency === event.currency) {
    if (!checkCashSufficient(ctx, account, event.currency, mainOut, event)) return;
  } else {
    const okMain = checkCashSufficient(ctx, account, event.currency, mainOut, event);
    const okFee = fee > 0 ? checkCashSufficient(ctx, account, feeCurrency, fee, event) : true;
    if (!okMain || !okFee) return;
  }

  const mainPool = getOrCreateCashPool(account, event.currency);
  const fxRate = getEffectivePoolRate(mainPool);
  const mainTwdOut = deductCashPool(mainPool, mainOut);

  let extraFeeTwd = 0;
  if (feeCurrency !== event.currency && fee > 0) {
    const feePool = getOrCreateCashPool(account, feeCurrency);
    extraFeeTwd = deductCashPool(feePool, fee);
  }

  const lotTotalTwdCost = mainTwdOut + extraFeeTwd;
  const buyEventId = event.id ?? fallbackId;

  ctx.openLots.push({
    buyEventId,
    accountId: event.accountId,
    symbol: event.symbol,
    assetName: event.assetName,
    assetType: event.assetType,
    currency: event.currency,
    buyDate: event.date,
    originalQuantity: quantity,
    remainingQuantity: quantity,
    originalTotalCost: mainOut,
    remainingCost: mainOut,
    remainingTwdCost: lotTotalTwdCost,
    unitCost: mainOut / quantity,
    buyFxRate: fxRate,
  });
}

/**
 * 處理賣出資產事件：支援手動個別辨認與 FIFO 配對、執行清倉尾差（1e-8）歸零並認列已實現損益
 */
function processSell(ctx: ReplayContext, account: AccountLedgerState, event: InvestmentEvent): void {
  const quantity = event.quantity ?? 0;
  const unitPrice = event.unitPrice ?? 0;
  const fee = event.fee ?? 0;
  const tax = event.tax ?? 0;
  const feeCurrency = event.feeCurrency ?? event.currency;

  if (!event.symbol || !Number.isFinite(quantity) || quantity <= 0 || unitPrice < 0 || fee < 0 || tax < 0) {
    ctx.issues.push({
      code: 'INVALID_EVENT',
      message: `賣出標的、股數、單價或稅費格式無效`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      symbol: event.symbol,
    });
    return;
  }

  // 篩選該帳戶與標的目前可賣出之開放批次
  const availableLots = ctx.openLots.filter(
    (lot) =>
      lot.accountId === event.accountId &&
      lot.symbol === event.symbol &&
      lot.remainingQuantity > LEDGER_EPSILON,
  );
  const totalAvailable = availableLots.reduce((sum, l) => sum + l.remainingQuantity, 0);

  if (quantity - totalAvailable > LEDGER_EPSILON) {
    const shortage = quantity - totalAvailable;
    ctx.issues.push({
      code: 'OVERSOLD_LOT',
      message: `帳戶「${account.name}」於 ${event.date} 賣出 ${event.symbol} ${quantity} 股，超過可用庫存 ${totalAvailable} 股（缺口 ${shortage} 股）`,
      date: event.date,
      accountId: event.accountId,
      eventId: event.id,
      symbol: event.symbol,
      currency: event.currency,
      shortage,
    });
    return;
  }

  const hasExplicitLots = Array.isArray(event.lotAllocations) && event.lotAllocations.length > 0;
  const allocationMode =
    event.allocationMode === 'manual' || (event.allocationMode === undefined && hasExplicitLots)
      ? 'manual'
      : 'fifo';
  const useExplicitAllocations = allocationMode === 'manual' || hasExplicitLots;

  let allocations: LotAllocationItem[];
  if (useExplicitAllocations) {
    const manualList = event.lotAllocations ?? [];
    const requestedSum = manualList.reduce((sum, item) => sum + item.quantity, 0);
    if (Math.abs(requestedSum - quantity) > LEDGER_EPSILON) {
      ctx.issues.push({
        code: 'INVALID_EVENT',
        message: `手動指定沖銷股數總和 (${requestedSum}) 必須等於賣出股數 (${quantity})`,
        date: event.date,
        accountId: event.accountId,
        eventId: event.id,
        symbol: event.symbol,
      });
      return;
    }

    // 驗證每筆指定批次是否有足夠剩餘股數
    const lotMap = new Map(availableLots.map((l) => [l.buyEventId, l]));
    const requestedByLot = new Map<number, number>();
    for (const item of manualList) {
      if (item.quantity <= 0) {
        ctx.issues.push({
          code: 'INVALID_EVENT',
          message: `指定沖銷批次數量必須大於 0`,
          date: event.date,
          accountId: event.accountId,
          eventId: event.id,
          symbol: event.symbol,
        });
        return;
      }
      const prev = requestedByLot.get(item.buyEventId) ?? 0;
      requestedByLot.set(item.buyEventId, prev + item.quantity);
    }

    for (const [buyEventId, reqQty] of requestedByLot.entries()) {
      const lot = lotMap.get(buyEventId);
      const avail = lot?.remainingQuantity ?? 0;
      if (!lot || reqQty - avail > LEDGER_EPSILON) {
        const shortage = reqQty - avail;
        ctx.issues.push({
          code: 'OVERSOLD_LOT',
          message: `指定沖銷買進批次 #${buyEventId} 數量 (${reqQty}) 超過可用餘額 (${avail})`,
          date: event.date,
          accountId: event.accountId,
          eventId: event.id,
          symbol: event.symbol,
          shortage,
        });
        return;
      }
    }

    allocations = manualList.map((item) => ({ ...item }));
  } else {
    allocations = computeFifoAllocations(availableLots, quantity);
  }

  // 計算賣出毛額與淨額，並預先確認手續費幣別餘額
  const grossProceeds = quantity * unitPrice;
  const netProceeds =
    feeCurrency === event.currency ? grossProceeds - fee - tax : grossProceeds - tax;

  if (netProceeds < 0 && !checkCashSufficient(ctx, account, event.currency, Math.abs(netProceeds), event)) {
    return;
  }
  if (feeCurrency !== event.currency && fee > 0) {
    if (!checkCashSufficient(ctx, account, feeCurrency, fee, event)) return;
  }

  // 逐批執行沖銷與 1e-8 浮點尾差強制清倉歸零
  const lotMap = new Map(availableLots.map((l) => [l.buyEventId, l]));
  let totalCostBasis = 0;
  let totalTwdCostBasis = 0;

  for (const alloc of allocations) {
    const lot = lotMap.get(alloc.buyEventId);
    if (!lot) continue;

    if (lot.remainingQuantity - alloc.quantity <= LEDGER_EPSILON) {
      // 達清倉容差：強制結轉全部剩餘原幣與台幣成本，並將股數與成本完全歸零
      totalCostBasis += lot.remainingCost;
      totalTwdCostBasis += lot.remainingTwdCost;
      lot.remainingQuantity = 0;
      lot.remainingCost = 0;
      lot.remainingTwdCost = 0;
      lot.unitCost = 0;
    } else {
      const ratio = alloc.quantity / lot.remainingQuantity;
      const takenCost = lot.remainingCost * ratio;
      const takenTwdCost = lot.remainingTwdCost * ratio;
      totalCostBasis += takenCost;
      totalTwdCostBasis += takenTwdCost;
      lot.remainingQuantity -= alloc.quantity;
      lot.remainingCost -= takenCost;
      lot.remainingTwdCost -= takenTwdCost;
      lot.unitCost =
        lot.remainingQuantity > LEDGER_EPSILON ? lot.remainingCost / lot.remainingQuantity : 0;
    }
  }

  // 賣出淨額存入對應幣別現金池
  const cashPool = getOrCreateCashPool(account, event.currency);
  let twdNetProceeds = 0;
  if (netProceeds >= 0) {
    twdNetProceeds = creditCashPoolByKnownRate(cashPool, netProceeds);
  } else {
    twdNetProceeds = -deductCashPool(cashPool, Math.abs(netProceeds));
  }

  if (feeCurrency !== event.currency && fee > 0) {
    const feePool = getOrCreateCashPool(account, feeCurrency);
    deductCashPool(feePool, fee);
  }

  const realizedPnl = netProceeds - totalCostBasis;
  const realizedPnlRate = totalCostBasis > LEDGER_EPSILON ? realizedPnl / totalCostBasis : 0;
  const realizedPnlTwd = twdNetProceeds - totalTwdCostBasis;

  ctx.realizedTrades.push({
    sellEventId: event.id ?? 0,
    accountId: event.accountId,
    date: event.date,
    symbol: event.symbol,
    assetName: event.assetName,
    assetType: event.assetType,
    currency: event.currency,
    quantity,
    unitPrice,
    fee,
    tax,
    grossProceeds,
    netProceeds,
    costBasis: totalCostBasis,
    realizedPnl,
    realizedPnlRate,
    twdNetProceeds,
    twdCostBasis: totalTwdCostBasis,
    realizedPnlTwd,
    allocationMode,
    allocations,
  });
}

/**
 * 從快照清單整理每個標的之最新價格快照
 */
function buildLatestPriceMap(snapshots: MarketPriceSnapshot[] = []): Map<string, MarketPriceSnapshot> {
  const map = new Map<string, MarketPriceSnapshot>();
  for (const snap of snapshots) {
    const current = map.get(snap.symbol);
    if (
      !current ||
      snap.date > current.date ||
      (snap.date === current.date && snap.updatedAt >= current.updatedAt)
    ) {
      map.set(snap.symbol, snap);
    }
  }
  return map;
}

/**
 * 從匯率快照清單整理各外幣對台幣（TWD）之最新匯率快照
 */
function buildLatestFxToTwdMap(snapshots: MarketFxSnapshot[] = []): Map<string, MarketFxSnapshot> {
  const map = new Map<string, MarketFxSnapshot>();
  for (const snap of snapshots) {
    if (snap.quoteCurrency !== 'TWD') continue;
    const current = map.get(snap.baseCurrency);
    if (
      !current ||
      snap.date > current.date ||
      (snap.date === current.date && snap.updatedAt >= current.updatedAt)
    ) {
      map.set(snap.baseCurrency, snap);
    }
  }
  return map;
}

/**
 * 執行全時間軸確定性帳務重放計算
 *
 * @param accounts - 所有投資帳戶清單
 * @param events - 所有投資事件清單（函式內部會自動確定性排序）
 * @param options - 選填最新市場股價與匯率快照以重估現值與未實現損益
 * @returns 完整帳務重放結果，包含各帳戶狀態、持倉批次、已實現／未實現損益與防呆問題清單
 */
export function replayLedger(
  accounts: InvestmentAccount[],
  events: InvestmentEvent[],
  options: LedgerReplayOptions = {},
): LedgerReplayResult {
  const accountStates: Record<number, AccountLedgerState> = {};

  for (const acc of accounts) {
    if (acc.id === undefined) continue;
    accountStates[acc.id] = {
      accountId: acc.id,
      name: acc.name,
      initialCapitalTwd: acc.initialCapitalTwd,
      initialCapitalDate: acc.initialCapitalDate,
      netCapitalTwd: acc.initialCapitalTwd,
      cashPools: {
        TWD: {
          currency: 'TWD',
          balance: acc.initialCapitalTwd,
          totalTwdCost: acc.initialCapitalTwd,
          avgRate: 1,
          lastKnownAvgRate: 1,
        },
      },
    };
  }

  const sameDaySellKeys = new Set<string>();
  for (const ev of events) {
    if (ev.type === 'sell') {
      sameDaySellKeys.add(`${ev.accountId}__${ev.date}`);
    }
  }

  const ctx: ReplayContext = {
    accountStates,
    openLots: [],
    realizedTrades: [],
    realizedFxDetails: [],
    dividendEvents: [],
    issues: [],
    sameDaySellKeys,
  };

  const sortedEvents = sortEventsDeterministically(events);

  sortedEvents.forEach((event, idx) => {
    const account = ctx.accountStates[event.accountId];
    if (!account) {
      ctx.issues.push({
        code: 'UNKNOWN_ACCOUNT',
        message: `找不到事件所屬投資帳戶 (ID: ${event.accountId})`,
        date: event.date,
        accountId: event.accountId,
        eventId: event.id,
      });
      return;
    }

    if (account.initialCapitalDate && event.date < account.initialCapitalDate) {
      ctx.issues.push({
        code: 'BEFORE_INITIAL_CAPITAL_DATE',
        message: `事件日期 (${event.date}) 早於帳戶「${account.name}」起始資金基準日 (${account.initialCapitalDate})`,
        date: event.date,
        accountId: event.accountId,
        eventId: event.id,
      });
      return;
    }

    switch (event.type) {
      case 'deposit':
        processDeposit(ctx, account, event);
        break;
      case 'withdraw':
        processWithdraw(ctx, account, event);
        break;
      case 'transfer':
        processTransfer(ctx, account, event);
        break;
      case 'dividend':
        processDividend(ctx, account, event);
        break;
      case 'fx_exchange':
        processFxExchange(ctx, account, event);
        break;
      case 'corporate_action':
        processCorporateAction(ctx, account, event);
        break;
      case 'buy':
        processBuy(ctx, account, event, -(idx + 1));
        break;
      case 'sell':
        processSell(ctx, account, event);
        break;
    }
  });

  // 僅保留未清倉之持有批次
  const remainingOpenLots = ctx.openLots.filter((lot) => lot.remainingQuantity > LEDGER_EPSILON);

  // 建立最新行情與匯率對照表
  const latestPriceMap = buildLatestPriceMap(options.priceSnapshots);
  const latestFxMap = buildLatestFxToTwdMap(options.fxSnapshots);

  // 依帳戶與標的聚合持倉摘要
  const holdingMap = new Map<string, HoldingSummary>();
  for (const lot of remainingOpenLots) {
    const key = `${lot.accountId}__${lot.symbol}`;
    let holding = holdingMap.get(key);
    if (!holding) {
      holding = {
        accountId: lot.accountId,
        symbol: lot.symbol,
        assetName: lot.assetName,
        assetType: lot.assetType,
        currency: lot.currency,
        totalQuantity: 0,
        totalCost: 0,
        avgUnitCost: 0,
        totalCostTwd: 0,
      };
      holdingMap.set(key, holding);
    }

    holding.totalQuantity += lot.remainingQuantity;
    holding.totalCost += lot.remainingCost;
    holding.totalCostTwd += lot.remainingTwdCost;
    if (!holding.assetName && lot.assetName) holding.assetName = lot.assetName;
    if (!holding.assetType && lot.assetType) holding.assetType = lot.assetType;
  }

  const holdings: HoldingSummary[] = [];
  let totalMarketValueTwd = 0;

  for (const holding of holdingMap.values()) {
    holding.avgUnitCost =
      holding.totalQuantity > LEDGER_EPSILON ? holding.totalCost / holding.totalQuantity : 0;

    const priceSnap = latestPriceMap.get(holding.symbol);
    if (priceSnap) {
      holding.currentPrice = priceSnap.price;
      holding.priceDate = priceSnap.date;
      holding.priceSource = priceSnap.source;
      holding.marketValue = holding.totalQuantity * priceSnap.price;
      holding.unrealizedPnl = holding.marketValue - holding.totalCost;
      holding.unrealizedPnlRate =
        holding.totalCost > LEDGER_EPSILON ? holding.unrealizedPnl / holding.totalCost : 0;
    }

    const fxSnap = holding.currency === 'TWD' ? undefined : latestFxMap.get(holding.currency);
    const pool = ctx.accountStates[holding.accountId]?.cashPools[holding.currency];
    const fallbackRate = pool ? getEffectivePoolRate(pool) : 0;

    if (holding.currency === 'TWD') {
      holding.fxRateToTwd = 1;
    } else if (fxSnap) {
      holding.fxRateToTwd = fxSnap.rate;
      holding.fxDate = fxSnap.date;
    } else if (fallbackRate > 0) {
      holding.fxRateToTwd = fallbackRate;
    }

    if (holding.marketValue !== undefined && holding.fxRateToTwd !== undefined) {
      holding.marketValueTwd = holding.marketValue * holding.fxRateToTwd;
      holding.unrealizedPnlTwd = holding.marketValueTwd - holding.totalCostTwd;
      totalMarketValueTwd += holding.marketValueTwd;
    }

    holdings.push(holding);
  }

  let totalNetCapitalTwd = 0;
  let totalCashTwdEquivalent = 0;
  for (const state of Object.values(ctx.accountStates)) {
    totalNetCapitalTwd += state.netCapitalTwd;
    for (const pool of Object.values(state.cashPools)) {
      if (pool.balance <= LEDGER_EPSILON) continue;
      if (pool.currency === 'TWD') {
        totalCashTwdEquivalent += pool.balance;
      } else {
        const fxSnap = latestFxMap.get(pool.currency);
        const rate = fxSnap ? fxSnap.rate : getEffectivePoolRate(pool);
        totalCashTwdEquivalent += pool.balance * rate;
      }
    }
  }

  return {
    valid: ctx.issues.length === 0,
    issues: ctx.issues,
    accountStates: ctx.accountStates,
    totalNetCapitalTwd,
    openLots: remainingOpenLots,
    holdings,
    realizedTrades: ctx.realizedTrades,
    realizedFxDetails: ctx.realizedFxDetails,
    dividendEvents: ctx.dividendEvents,
    totalCashTwdEquivalent,
    totalMarketValueTwd,
    totalAssetsTwd: totalCashTwdEquivalent + totalMarketValueTwd,
  };
}

/**
 * 查詢指定帳戶與標的在特定日期（含當日已執行買進與公司行動後）尚可用於賣出之買進批次清單
 * 用於新增或編輯賣出表單（傳入 excludeSellEventId 可排除當前正在編輯的賣出事件）
 *
 * @param accounts - 投資帳戶清單
 * @param events - 投資事件清單
 * @param accountId - 目標投資帳戶 ID
 * @param symbol - 目標標的代號
 * @param asOfDate - 賣出目標日期（YYYY-MM-DD）
 * @param excludeSellEventId - 編輯既有賣出事件時排除該事件 ID，以還原當時可選批次數量
 * @returns 依買進順序排列之可用開放批次陣列
 */
export function getAvailableLotsForSell(
  accounts: InvestmentAccount[],
  events: InvestmentEvent[],
  accountId: number,
  symbol: string,
  asOfDate: string,
  excludeSellEventId?: number,
): OpenLot[] {
  const filteredEvents = events.filter((ev) => {
    if (excludeSellEventId !== undefined && ev.id === excludeSellEventId) {
      return false;
    }
    if (ev.date < asOfDate) return true;
    if (ev.date > asOfDate) return false;
    // 同日僅納入優先序早於或等於 sell 的事件（出金不影響持股批次）
    return ev.type !== 'withdraw';
  });

  const result = replayLedger(accounts, filteredEvents);
  return result.openLots.filter(
    (lot) =>
      lot.accountId === accountId &&
      lot.symbol === symbol &&
      lot.remainingQuantity > LEDGER_EPSILON,
  );
}

/**
 * 依先進先出（FIFO）順序對可用批次清單計算賣出配對明細
 *
 * @param availableLots - 可供沖銷的買進批次清單
 * @param sellQuantity - 預計賣出總股數
 * @returns 批次沖銷配對項目陣列
 */
export function computeFifoAllocations(
  availableLots: OpenLot[],
  sellQuantity: number,
): LotAllocationItem[] {
  if (!Number.isFinite(sellQuantity) || sellQuantity <= 0) {
    return [];
  }

  let remainingToSell = sellQuantity;
  const allocations: LotAllocationItem[] = [];

  for (const lot of availableLots) {
    if (remainingToSell <= LEDGER_EPSILON) break;
    if (lot.remainingQuantity <= LEDGER_EPSILON) continue;

    // 若剩餘待賣數量與本批次剩餘量差值在清倉容差內，直接吃下本批剩餘或需求數量避免殘渣
    let take: number;
    if (lot.remainingQuantity >= remainingToSell - LEDGER_EPSILON) {
      take = Math.min(lot.remainingQuantity, remainingToSell);
      if (lot.remainingQuantity < remainingToSell) {
        // 差額在 LEDGER_EPSILON 內（如 0.09999999999999998 vs 0.1），直接視為清倉此批並結束賣出需求
        remainingToSell = 0;
        allocations.push({ buyEventId: lot.buyEventId, quantity: take });
        break;
      }
    } else {
      take = lot.remainingQuantity;
    }

    allocations.push({
      buyEventId: lot.buyEventId,
      quantity: take,
    });
    remainingToSell -= take;
  }

  return allocations;
}

/**
 * 寫入前全時間序防呆試算檢核
 * 模擬執行單筆事件異動、帳戶異動、刪除或批次匯入後的全時間軸重放，確認不會破壞任何時間點的現金或庫存完整性
 *
 * @param accounts - 現有投資帳戶清單
 * @param events - 現有投資事件清單
 * @param mutation - 擬執行之異動操作描述
 * @param options - 選填行情快照參數
 * @returns 異動驗證結果（含 valid、issues 與完整 replayResult）
 */
export function validateLedgerMutation(
  accounts: InvestmentAccount[],
  events: InvestmentEvent[],
  mutation: LedgerMutation,
  options?: LedgerReplayOptions,
): LedgerValidationResult {
  let nextAccounts = [...accounts];
  let nextEvents = [...events];

  switch (mutation.kind) {
    case 'upsert_event': {
      const target = mutation.event;
      if (target.id !== undefined && nextEvents.some((e) => e.id === target.id)) {
        nextEvents = nextEvents.map((e) => (e.id === target.id ? target : e));
      } else {
        nextEvents = [...nextEvents, target];
      }
      break;
    }
    case 'delete_event': {
      nextEvents = nextEvents.filter((e) => e.id !== mutation.eventId);
      break;
    }
    case 'upsert_account': {
      const target = mutation.account;
      if (target.id !== undefined && nextAccounts.some((a) => a.id === target.id)) {
        nextAccounts = nextAccounts.map((a) => (a.id === target.id ? target : a));
      } else {
        nextAccounts = [...nextAccounts, target];
      }
      break;
    }
    case 'delete_account': {
      const referencingEvents = nextEvents.filter(
        (e) => e.accountId === mutation.accountId || e.targetAccountId === mutation.accountId,
      );
      if (referencingEvents.length > 0) {
        const accountName =
          accounts.find((a) => a.id === mutation.accountId)?.name ?? `#${mutation.accountId}`;
        const issues: LedgerIssue[] = referencingEvents.map((ev) => ({
          code: 'ACCOUNT_IN_USE',
          message: `帳戶「${accountName}」仍有歷史交易或轉帳關聯（事件日期 ${ev.date}），無法刪除`,
          date: ev.date,
          accountId: mutation.accountId,
          eventId: ev.id,
        }));
        return {
          valid: false,
          issues,
        };
      }
      nextAccounts = nextAccounts.filter((a) => a.id !== mutation.accountId);
      break;
    }
    case 'batch_import_events': {
      for (const incoming of mutation.events) {
        if (incoming.id !== undefined && nextEvents.some((e) => e.id === incoming.id)) {
          nextEvents = nextEvents.map((e) => (e.id === incoming.id ? incoming : e));
        } else {
          nextEvents.push(incoming);
        }
      }
      break;
    }
  }

  const replayResult = replayLedger(nextAccounts, nextEvents, options);
  return {
    valid: replayResult.valid,
    issues: replayResult.issues,
    replayResult,
  };
}
