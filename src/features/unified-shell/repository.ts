import {
  getExpenses,
  getIncomes,
  getRewards,
  deleteExpense,
  deleteIncome,
  deleteReward,
  clearAllDatabaseData,
} from '@/db';
import {
  getInvestmentAccounts,
  getInvestmentEvents,
  getLatestPriceSnapshots,
  getLatestFxSnapshots,
  deleteInvestmentEvent,
  clearAllInvestmentData,
} from '@/db/investmentDb';
import { replayLedger } from '@/investment/engine/ledgerEngine';
import { readLocalStorage, writeLocalStorage, removeLocalStorage } from '@/storage/browserStorage';
import { getTodayDateString } from '@/utils/date';
import {
  DEFAULT_DAILY_ACCOUNT_ID,
  EXTERNAL_FUND_ACCOUNT_ID,
  type FxValuationResult,
  type NewAccountInput,
  type StockSplitInput,
  type UnifiedAccount,
  type UnifiedBackupPayload,
  type UnifiedHolding,
  type UnifiedHoldingLot,
  type UnifiedRepository,
  type UnifiedTransaction,
} from './types';

const ACCOUNTS_KEY = 'sanddollar_v2_accounts';
const TRANSACTIONS_KEY = 'sanddollar_v2_transactions';
const SPLITS_KEY = 'sanddollar_v2_splits';
const MANUAL_PRICES_KEY = 'sanddollar_v2_manual_prices';

interface StoredAccount {
  id: string;
  name: string;
  kind: 'daily' | 'investment';
  currency: string;
  initialBalance: number;
  initialDate: string;
  note?: string;
}

function readJson<T>(key: string, fallback: T): T {
  const raw = readLocalStorage(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson<T>(key: string, value: T): void {
  writeLocalStorage(key, JSON.stringify(value));
}

function mapLegacyInvestmentType(
  type: string,
  tradeKind?: string,
  incomeCategory?: string,
): { direction: 'expense' | 'income' | 'transfer'; category: string } {
  if (type === 'buy') {
    return { direction: 'expense', category: tradeKind === 'ipo' ? '新股申購' : '買入證券' };
  }
  if (type === 'sell') return { direction: 'income', category: '賣出證券' };
  if (type === 'dividend') {
    if (incomeCategory === 'securities_lending') return { direction: 'income', category: '借券費' };
    if (incomeCategory === 'interest') return { direction: 'income', category: '存款息' };
    return { direction: 'income', category: '現金股利' };
  }
  if (type === 'deposit') return { direction: 'transfer', category: '外部轉入' };
  if (type === 'withdraw') return { direction: 'transfer', category: '帳戶轉出' };
  if (type === 'fx_exchange') return { direction: 'transfer', category: '換匯轉帳' };
  if (type === 'transfer') return { direction: 'transfer', category: '帳戶轉帳' };
  return { direction: 'expense', category: '其他' };
}

function applyUnifiedTxDelta(accountId: string, baseBalance: number, txs: UnifiedTransaction[]): number {
  let balance = baseBalance;
  for (const tx of txs) {
    if (tx.settlementStatus === 'pending_settlement') continue;
    if (tx.type === 'expense' && tx.accountId === accountId && tx.amount !== null) {
      balance -= tx.amount;
    } else if (tx.type === 'income' && tx.accountId === accountId && tx.amount !== null) {
      balance += tx.amount;
    } else if (tx.type === 'transfer') {
      if (tx.accountId === accountId && tx.amount !== null) {
        balance -= tx.amount + (tx.fee ?? 0);
      }
      if (tx.toAccountId === accountId) {
        balance += Math.max(0, (tx.toAmount ?? tx.amount ?? 0) - (tx.toFee ?? 0));
      }
    }
  }
  return balance;
}

class TransitionalUnifiedRepository implements UnifiedRepository {
  async listAccounts(): Promise<UnifiedAccount[]> {
    const customAccounts = readJson<StoredAccount[]>(ACCOUNTS_KEY, []);
    const unifiedTxs = readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []);
    const allTransactions = await this.listTransactions();
    const manualPrices = readJson<Record<string, number>>(MANUAL_PRICES_KEY, {});

    const baseAccounts: StoredAccount[] = [
      {
        id: DEFAULT_DAILY_ACCOUNT_ID,
        name: '台幣日常',
        kind: 'daily',
        currency: 'TWD',
        initialBalance: 0,
        initialDate: '2026-01-01',
      },
      ...customAccounts,
    ];

    const existingIds = new Set(baseAccounts.map((a) => a.id));
    let legacyInvAccounts: Awaited<ReturnType<typeof getInvestmentAccounts>> = [];
    let legacyEvents: Awaited<ReturnType<typeof getInvestmentEvents>> = [];
    let prices: Awaited<ReturnType<typeof getLatestPriceSnapshots>> = [];
    try {
      [legacyInvAccounts, legacyEvents, prices] = await Promise.all([
        getInvestmentAccounts(),
        getInvestmentEvents(),
        getLatestPriceSnapshots(),
      ]);
    } catch {
      legacyInvAccounts = [];
      legacyEvents = [];
      prices = [];
    }

    const replay = replayLedger(legacyInvAccounts, legacyEvents, { priceSnapshots: prices });
    const marketValueByKey = new Map<string, number>();
    for (const h of replay.holdings) {
      const key = `inv:${h.accountId}:${h.currency}`;
      const price = manualPrices[h.symbol] ?? h.currentPrice;
      const mv = price !== undefined ? h.totalQuantity * price : (h.marketValue ?? h.totalCost);
      marketValueByKey.set(key, (marketValueByKey.get(key) ?? 0) + mv);
    }

    const unifiedHoldingMv = new Map<string, number>();
    for (const tx of unifiedTxs) {
      if (!tx.symbol || !tx.quantity) continue;
      if (tx.category !== '買入證券' && tx.category !== '新股申購' && tx.category !== '賣出證券') continue;
      const price = manualPrices[tx.symbol] ?? tx.unitPrice ?? 0;
      const delta = tx.type === 'expense' ? tx.quantity * price : -tx.quantity * price;
      unifiedHoldingMv.set(tx.accountId, Math.max(0, (unifiedHoldingMv.get(tx.accountId) ?? 0) + delta));
    }

    const result: UnifiedAccount[] = baseAccounts.map((acc) => {
      const txsForBalance =
        acc.id === DEFAULT_DAILY_ACCOUNT_ID ? allTransactions : unifiedTxs;
      const balance = applyUnifiedTxDelta(acc.id, acc.initialBalance, txsForBalance);
      return {
        ...acc,
        balance,
        marketValue: acc.kind === 'investment' ? (unifiedHoldingMv.get(acc.id) ?? 0) : undefined,
        isDefault: acc.id === DEFAULT_DAILY_ACCOUNT_ID,
        canDelete: acc.id !== DEFAULT_DAILY_ACCOUNT_ID,
      };
    });

    for (const inv of legacyInvAccounts) {
      if (inv.id === undefined) continue;
      const state = replay.accountStates[inv.id];
      const poolCurrencies = state ? Object.keys(state.cashPools) : ['TWD'];
      const currencies = poolCurrencies.length > 0 ? poolCurrencies : ['TWD'];
      const isMulti = currencies.length > 1;

      for (const cur of currencies) {
        const id = cur === 'TWD' ? `inv:${inv.id}` : `inv:${inv.id}:${cur}`;
        if (existingIds.has(id)) continue;
        const pool = state?.cashPools[cur];
        const baseCash = pool ? pool.balance : cur === 'TWD' ? inv.initialCapitalTwd : 0;
        const cashWithNewTxs = applyUnifiedTxDelta(id, baseCash, unifiedTxs);
        const mv =
          (marketValueByKey.get(`inv:${inv.id}:${cur}`) ?? 0) + (unifiedHoldingMv.get(id) ?? 0);
        result.push({
          id,
          name: isMulti ? `${inv.name} (${cur})` : inv.name,
          kind: 'investment',
          currency: cur,
          initialBalance: cur === 'TWD' ? inv.initialCapitalTwd : 0,
          initialDate: inv.initialCapitalDate,
          balance: cashWithNewTxs,
          marketValue: mv,
          note: inv.note,
          canDelete: false,
        });
      }
    }

    return result;
  }

  async createAccount(input: NewAccountInput): Promise<UnifiedAccount> {
    const customAccounts = readJson<StoredAccount[]>(ACCOUNTS_KEY, []);
    const created: StoredAccount = {
      id: `${input.kind}:${Date.now()}`,
      name: input.name.trim(),
      kind: input.kind,
      currency: input.currency,
      initialBalance: Number(input.initialBalance) || 0,
      initialDate: input.initialDate || getTodayDateString(),
      note: input.note?.trim() || undefined,
    };
    customAccounts.push(created);
    writeJson(ACCOUNTS_KEY, customAccounts);
    return {
      ...created,
      balance: created.initialBalance,
      marketValue: created.kind === 'investment' ? 0 : undefined,
      canDelete: true,
    };
  }

  async deleteAccount(accountId: string): Promise<boolean> {
    if (accountId === DEFAULT_DAILY_ACCOUNT_ID) return false;
    const customAccounts = readJson<StoredAccount[]>(ACCOUNTS_KEY, []);
    const exists = customAccounts.some((a) => a.id === accountId);
    if (!exists) return false;
    writeJson(
      ACCOUNTS_KEY,
      customAccounts.filter((a) => a.id !== accountId),
    );
    return true;
  }

  async listTransactions(): Promise<UnifiedTransaction[]> {
    const stored = readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []);
    const merged: UnifiedTransaction[] = [...stored];

    try {
      const [expenses, incomes, rewards] = await Promise.all([
        getExpenses(),
        getIncomes(),
        getRewards(),
      ]);

      for (const e of expenses) {
        merged.push({
          id: `legacy:exp:${e.id}`,
          accountId: DEFAULT_DAILY_ACCOUNT_ID,
          type: 'expense',
          category: e.items[0]?.category || '其他',
          date: e.date,
          amount: e.totalAmount,
          fee: e.fee,
          merchant: e.merchant,
          paymentMethod: e.paymentMethod,
          items: e.items.map((it) => ({ id: it.id, name: it.name, amount: it.subtotal })),
          foreignCurrency: e.isForeign ? e.currency : undefined,
          foreignAmount: e.isForeign ? e.foreignAmount : undefined,
          settlementStatus: 'settled',
          note: e.note,
          createdAt: e.createdAt,
          legacySource: 'daily_expense',
          legacyId: e.id,
        });
      }

      for (const inc of incomes) {
        merged.push({
          id: `legacy:inc:${inc.id}`,
          accountId: DEFAULT_DAILY_ACCOUNT_ID,
          type: 'income',
          category: inc.category || '其他',
          date: inc.date,
          amount: inc.amount,
          fee: inc.fee,
          source: inc.source,
          foreignCurrency: inc.isForeign ? inc.currency : undefined,
          foreignAmount: inc.isForeign ? inc.foreignAmount : undefined,
          settlementStatus: 'settled',
          note: inc.note,
          createdAt: inc.createdAt,
          legacySource: 'daily_income',
          legacyId: inc.id,
        });
      }

      for (const rew of rewards) {
        merged.push({
          id: `legacy:rew:${rew.id}`,
          accountId: DEFAULT_DAILY_ACCOUNT_ID,
          type: 'income',
          category: '刷卡回饋',
          date: `${rew.yearMonth}-01`,
          amount: rew.amount,
          source: rew.sourceName,
          settlementStatus: 'settled',
          note: rew.note,
          createdAt: rew.createdAt,
          legacySource: 'daily_reward',
          legacyId: rew.id,
        });
      }
    } catch {
      // 忽略測試環境未初始化的舊資料表
    }

    try {
      const invEvents = await getInvestmentEvents();
      for (const ev of invEvents) {
        if (ev.type === 'corporate_action') continue;
        const mapped = mapLegacyInvestmentType(ev.type, ev.tradeKind, ev.incomeCategory);
        const accKey = ev.currency === 'TWD' ? `inv:${ev.accountId}` : `inv:${ev.accountId}:${ev.currency}`;
        const computedAmt =
          ev.type === 'buy' || ev.type === 'sell'
            ? (ev.quantity ?? 0) * (ev.unitPrice ?? 0) +
              (ev.type === 'buy' ? (ev.fee ?? 0) : -(ev.fee ?? 0) - (ev.tax ?? 0))
            : ev.type === 'fx_exchange'
              ? ev.fromAmount ?? 0
              : ev.amount ?? 0;

        merged.push({
          id: `legacy:inv:${ev.id}`,
          accountId: ev.type === 'deposit' ? EXTERNAL_FUND_ACCOUNT_ID : accKey,
          toAccountId:
            ev.type === 'deposit'
              ? accKey
              : ev.type === 'withdraw'
                ? EXTERNAL_FUND_ACCOUNT_ID
                : ev.targetAccountId !== undefined
                  ? `inv:${ev.targetAccountId}`
                  : undefined,
          fromCurrency: ev.fromCurrency ?? ev.currency,
          toCurrency: ev.toCurrency ?? ev.currency,
          type: mapped.direction,
          category: mapped.category,
          date: ev.date,
          amount: Math.max(0, computedAmt),
          toAmount: ev.type === 'fx_exchange' ? ev.toAmount : undefined,
          fee: ev.fee,
          tax: ev.tax,
          symbol: ev.symbol,
          assetName: ev.assetName,
          quantity: ev.quantity,
          unitPrice: ev.unitPrice,
          allocationMode: ev.allocationMode,
          settlementStatus: 'settled',
          note: ev.note,
          createdAt: ev.createdAt,
          legacySource: 'investment_event',
          legacyId: ev.id,
        });
      }
    } catch {
      // 忽略測試環境未初始化的舊投資資料表
    }

    return merged.sort((a, b) => {
      const dateCmp = b.date.localeCompare(a.date);
      if (dateCmp !== 0) return dateCmp;
      return b.createdAt - a.createdAt;
    });
  }

  async saveTransaction(
    input: Omit<UnifiedTransaction, 'id' | 'createdAt'> & { id?: string },
  ): Promise<UnifiedTransaction> {
    const stored = readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []);
    const now = Date.now();

    if (input.id) {
      const idx = stored.findIndex((t) => t.id === input.id);
      if (idx >= 0) {
        const updated: UnifiedTransaction = {
          ...stored[idx],
          ...input,
          id: input.id,
          createdAt: stored[idx].createdAt,
          legacySource: 'unified',
        };
        stored[idx] = updated;
        writeJson(TRANSACTIONS_KEY, stored);
        return updated;
      }
    }

    const created: UnifiedTransaction = {
      ...input,
      id: `u:${now}:${Math.random().toString(36).slice(2, 6)}`,
      createdAt: now,
      legacySource: 'unified',
    };
    stored.unshift(created);
    writeJson(TRANSACTIONS_KEY, stored);
    return created;
  }

  async settleForeignTransaction(
    id: string,
    twdAmount: number,
    fee: number,
  ): Promise<UnifiedTransaction | null> {
    const stored = readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []);
    const idx = stored.findIndex((t) => t.id === id);
    if (idx < 0) return null;
    const target = stored[idx];
    const total = Math.round((Number(twdAmount) || 0) + (Number(fee) || 0));
    const foreignTotal = target.foreignAmount ?? 0;
    const rate = foreignTotal > 0 ? total / foreignTotal : undefined;

    let allocatedItems = target.items;
    if (target.items && target.items.length > 0 && foreignTotal > 0) {
      let remainingTwd = total;
      allocatedItems = target.items.map((item, i) => {
        const origForeign = item.foreignAmount ?? item.amount;
        if (i === target.items!.length - 1) {
          return { ...item, foreignAmount: origForeign, amount: Math.max(0, remainingTwd) };
        }
        const share = Math.round((origForeign / foreignTotal) * total);
        remainingTwd -= share;
        return { ...item, foreignAmount: origForeign, amount: share };
      });
    }

    const updated: UnifiedTransaction = {
      ...target,
      amount: total,
      fee: Number(fee) || 0,
      exchangeRate: rate,
      items: allocatedItems,
      settlementStatus: 'settled',
    };
    stored[idx] = updated;
    writeJson(TRANSACTIONS_KEY, stored);
    return updated;
  }

  async deleteTransaction(id: string): Promise<void> {
    if (id.startsWith('legacy:exp:')) {
      await deleteExpense(Number(id.replace('legacy:exp:', '')));
      return;
    }
    if (id.startsWith('legacy:inc:')) {
      await deleteIncome(Number(id.replace('legacy:inc:', '')));
      return;
    }
    if (id.startsWith('legacy:rew:')) {
      await deleteReward(Number(id.replace('legacy:rew:', '')));
      return;
    }
    if (id.startsWith('legacy:inv:')) {
      await deleteInvestmentEvent(Number(id.replace('legacy:inv:', '')));
      return;
    }
    const stored = readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []);
    writeJson(
      TRANSACTIONS_KEY,
      stored.filter((t) => t.id !== id),
    );
  }

  async listHoldings(): Promise<UnifiedHolding[]> {
    const accounts = await this.listAccounts();
    const accountMap = new Map(accounts.map((a) => [a.id, a]));
    const manualPrices = readJson<Record<string, number>>(MANUAL_PRICES_KEY, {});
    const lotMap = new Map<string, UnifiedHolding>();

    try {
      const [invAccounts, invEvents, prices] = await Promise.all([
        getInvestmentAccounts(),
        getInvestmentEvents(),
        getLatestPriceSnapshots(),
      ]);
      const replay = replayLedger(invAccounts, invEvents, { priceSnapshots: prices });
      for (const h of replay.holdings) {
        const accId = h.currency === 'TWD' ? `inv:${h.accountId}` : `inv:${h.accountId}:${h.currency}`;
        const key = `${accId}:${h.symbol}`;
        const lots: UnifiedHoldingLot[] = replay.openLots
          .filter((l) => l.accountId === h.accountId && l.symbol === h.symbol)
          .map((l) => ({
            id: `legacy-lot:${l.buyEventId}`,
            buyDate: l.buyDate,
            remainingQuantity: l.remainingQuantity,
            unitCost: l.unitCost,
          }));
        const currentPrice = manualPrices[h.symbol] ?? h.currentPrice;
        const mv = currentPrice !== undefined ? h.totalQuantity * currentPrice : (h.marketValue ?? h.totalCost);
        const pnl = currentPrice !== undefined ? mv - h.totalCost : h.unrealizedPnl;
        const pnlRate =
          pnl !== undefined && h.totalCost > 0 ? pnl / h.totalCost : h.unrealizedPnlRate;
        lotMap.set(key, {
          id: key,
          accountId: accId,
          accountName: accountMap.get(accId)?.name ?? '投資帳戶',
          symbol: h.symbol,
          assetName: h.assetName || h.symbol,
          currency: h.currency,
          quantity: h.totalQuantity,
          avgCost: h.avgUnitCost,
          currentPrice,
          marketValue: mv,
          unrealizedPnl: pnl,
          unrealizedPnlRate: pnlRate,
          lots,
        });
      }
    } catch {
      // 忽略舊資料表未初始化
    }

    const stored = readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []);
    const splits = readJson<StockSplitInput[]>(SPLITS_KEY, []);

    const chronological = [...stored].sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
    for (const tx of chronological) {
      if (!tx.symbol || !tx.quantity) continue;
      if (tx.category !== '買入證券' && tx.category !== '新股申購' && tx.category !== '賣出證券') continue;
      const key = `${tx.accountId}:${tx.symbol}`;
      const acc = accountMap.get(tx.accountId);
      const current = lotMap.get(key) ?? {
        id: key,
        accountId: tx.accountId,
        accountName: acc?.name ?? '投資帳戶',
        symbol: tx.symbol,
        assetName: tx.assetName || tx.symbol,
        currency: acc?.currency ?? 'TWD',
        quantity: 0,
        avgCost: tx.unitPrice ?? 0,
        marketValue: 0,
        lots: [],
      };

      if (tx.type === 'expense') {
        const unitCost = tx.quantity > 0 ? (tx.amount ?? 0) / tx.quantity : (tx.unitPrice ?? 0);
        current.lots.push({
          id: tx.id,
          buyDate: tx.date,
          remainingQuantity: tx.quantity,
          unitCost,
        });
      } else if (tx.type === 'income') {
        if (tx.allocationMode === 'manual' && tx.lotAllocations && tx.lotAllocations.length > 0) {
          for (const alloc of tx.lotAllocations) {
            const lot = current.lots.find((l) => l.id === alloc.lotId);
            if (lot) {
              lot.remainingQuantity = Math.max(0, lot.remainingQuantity - alloc.quantity);
            }
          }
        } else {
          let toSell = tx.quantity;
          for (const lot of current.lots) {
            if (toSell <= 0) break;
            const take = Math.min(lot.remainingQuantity, toSell);
            lot.remainingQuantity -= take;
            toSell -= take;
          }
        }
        current.lots = current.lots.filter((l) => l.remainingQuantity > 0);
      }

      const totalQty = current.lots.reduce((s, l) => s + l.remainingQuantity, 0);
      const totalCost = current.lots.reduce((s, l) => s + l.remainingQuantity * l.unitCost, 0);
      current.quantity = totalQty;
      current.avgCost = totalQty > 0 ? totalCost / totalQty : 0;
      const price = manualPrices[tx.symbol] ?? current.currentPrice ?? tx.unitPrice ?? current.avgCost;
      current.currentPrice = price;
      current.marketValue = totalQty * price;
      current.unrealizedPnl = current.marketValue - totalCost;
      current.unrealizedPnlRate = totalCost > 0 ? current.unrealizedPnl / totalCost : 0;
      lotMap.set(key, current);
    }

    for (const sp of splits) {
      const key = `${sp.accountId}:${sp.symbol}`;
      const target = lotMap.get(key);
      if (!target || sp.denominator <= 0) continue;
      const ratio = sp.numerator / sp.denominator;
      for (const lot of target.lots) {
        lot.remainingQuantity =
          sp.actionKind === 'reverse_split'
            ? Math.floor(lot.remainingQuantity * ratio)
            : lot.remainingQuantity * ratio;
        lot.unitCost = ratio > 0 ? lot.unitCost / ratio : lot.unitCost;
      }
      const totalQty = target.lots.reduce((s, l) => s + l.remainingQuantity, 0);
      const totalCost = target.lots.reduce((s, l) => s + l.remainingQuantity * l.unitCost, 0);
      target.quantity = totalQty;
      target.avgCost = totalQty > 0 ? totalCost / totalQty : 0;
      if (target.currentPrice !== undefined) {
        target.marketValue = totalQty * target.currentPrice;
        target.unrealizedPnl = target.marketValue - totalCost;
      }
    }

    return Array.from(lotMap.values()).filter((h) => h.quantity > 0);
  }

  async applyStockSplit(input: StockSplitInput): Promise<void> {
    const splits = readJson<StockSplitInput[]>(SPLITS_KEY, []);
    splits.push(input);
    writeJson(SPLITS_KEY, splits);
  }

  async updateManualPrice(symbol: string, price: number): Promise<void> {
    const prices = readJson<Record<string, number>>(MANUAL_PRICES_KEY, {});
    prices[symbol.trim().toUpperCase()] = price;
    writeJson(MANUAL_PRICES_KEY, prices);
  }

  private async loadFxMap(): Promise<Map<string, number>> {
    const map = new Map<string, number>([['TWD', 1]]);
    try {
      const fxList = await getLatestFxSnapshots();
      for (const fx of fxList) {
        if (fx.quoteCurrency === 'TWD' && fx.rate > 0) {
          map.set(fx.baseCurrency, fx.rate);
        }
      }
    } catch {
      // 無後端匯率快照時僅保留 TWD
    }
    return map;
  }

  async getTotalAssetsTwd(accounts: UnifiedAccount[]): Promise<FxValuationResult> {
    const fxMap = await this.loadFxMap();
    let total = 0;
    for (const acc of accounts) {
      const rate = fxMap.get(acc.currency);
      if (rate === undefined) {
        return { ok: false, error: `缺少 ${acc.currency} 匯率，無法計算` };
      }
      total += (acc.balance + (acc.marketValue ?? 0)) * rate;
    }
    return { ok: true, totalTwd: Math.round(total) };
  }

  async getSummaryTwd(
    transactions: UnifiedTransaction[],
    accounts: UnifiedAccount[],
  ): Promise<{ ok: true; expense: number; income: number } | { ok: false; error: string }> {
    const fxMap = await this.loadFxMap();
    const accMap = new Map(accounts.map((a) => [a.id, a]));
    let expense = 0;
    let income = 0;

    for (const tx of transactions) {
      if (tx.settlementStatus === 'pending_settlement' || tx.amount === null) continue;

      if (tx.type === 'expense') {
        const cur = tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? 'TWD';
        const rate = fxMap.get(cur);
        if (rate === undefined) return { ok: false, error: `缺少 ${cur} 匯率，無法計算` };
        expense += tx.amount * rate;
      } else if (tx.type === 'income') {
        const cur = tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? 'TWD';
        const rate = fxMap.get(cur);
        if (rate === undefined) return { ok: false, error: `缺少 ${cur} 匯率，無法計算` };
        income += tx.amount * rate;
      } else if (tx.type === 'transfer') {
        if (tx.accountId !== EXTERNAL_FUND_ACCOUNT_ID) {
          const fromCur = tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? 'TWD';
          const fromRate = fxMap.get(fromCur);
          if (fromRate === undefined) return { ok: false, error: `缺少 ${fromCur} 匯率，無法計算` };
          expense += (tx.amount + (tx.fee ?? 0)) * fromRate;
        }
        if (tx.toAccountId && tx.toAccountId !== EXTERNAL_FUND_ACCOUNT_ID) {
          const toCur = tx.toCurrency ?? accMap.get(tx.toAccountId)?.currency ?? 'TWD';
          const toRate = fxMap.get(toCur);
          if (toRate === undefined) return { ok: false, error: `缺少 ${toCur} 匯率，無法計算` };
          const netIn = Math.max(0, (tx.toAmount ?? tx.amount) - (tx.toFee ?? 0));
          income += netIn * toRate;
        }
      }
    }

    return { ok: true, expense: Math.round(expense), income: Math.round(income) };
  }

  async getCategoryBreakdownTwd(
    transactions: UnifiedTransaction[],
    accounts: UnifiedAccount[],
    direction: 'expense' | 'income',
  ): Promise<
    | { ok: true; items: Array<{ name: string; amountTwd: number; ratio: number }> }
    | { ok: false; error: string }
  > {
    const fxMap = await this.loadFxMap();
    const accMap = new Map(accounts.map((a) => [a.id, a]));
    const map = new Map<string, number>();
    let total = 0;

    for (const tx of transactions) {
      if (tx.settlementStatus === 'pending_settlement' || tx.amount === null) continue;
      if (tx.type !== direction) continue;
      const cur = tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? 'TWD';
      const rate = fxMap.get(cur);
      if (rate === undefined) {
        return { ok: false, error: `缺少 ${cur} 匯率，無法計算` };
      }
      const twd = tx.amount * rate;
      map.set(tx.category, (map.get(tx.category) ?? 0) + twd);
      total += twd;
    }

    const items = Array.from(map.entries())
      .map(([name, amountTwd]) => ({
        name,
        amountTwd: Math.round(amountTwd),
        ratio: total > 0 ? Math.round((amountTwd / total) * 100) : 0,
      }))
      .sort((a, b) => b.amountTwd - a.amountTwd);

    return { ok: true, items };
  }

  async getHoldingsAllocationTwd(
    holdings: UnifiedHolding[],
  ): Promise<{ ok: true; ratios: Record<string, number> } | { ok: false; error: string }> {
    const fxMap = await this.loadFxMap();
    const twdValues: Array<{ id: string; twd: number }> = [];
    let total = 0;

    for (const h of holdings) {
      const rate = fxMap.get(h.currency);
      if (rate === undefined) {
        return { ok: false, error: `缺少 ${h.currency} 匯率，無法計算` };
      }
      const twd = (h.marketValue ?? 0) * rate;
      twdValues.push({ id: h.id, twd });
      total += twd;
    }

    const ratios: Record<string, number> = {};
    for (const entry of twdValues) {
      ratios[entry.id] = total > 0 ? Math.round((entry.twd / total) * 100) : 0;
    }
    return { ok: true, ratios };
  }

  async exportUnifiedBackup(): Promise<string> {
    const payload: UnifiedBackupPayload = {
      version: 2,
      exportedAt: new Date().toISOString(),
      unifiedAccounts: readJson<StoredAccount[]>(ACCOUNTS_KEY, []),
      unifiedTransactions: readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []),
      unifiedSplits: readJson<StockSplitInput[]>(SPLITS_KEY, []),
      manualPrices: readJson<Record<string, number>>(MANUAL_PRICES_KEY, {}),
    };
    return JSON.stringify(payload, null, 2);
  }

  async importUnifiedBackup(
    jsonText: string,
  ): Promise<{ addedTransactions: number; addedAccounts: number }> {
    const parsed = JSON.parse(jsonText) as Partial<UnifiedBackupPayload>;
    const curAccs = readJson<StoredAccount[]>(ACCOUNTS_KEY, []);
    const curTxs = readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []);
    const accIds = new Set(curAccs.map((a) => a.id));
    const txIds = new Set(curTxs.map((t) => t.id));

    let addedAccounts = 0;
    if (Array.isArray(parsed.unifiedAccounts)) {
      for (const raw of parsed.unifiedAccounts) {
        const item = raw as StoredAccount;
        if (item?.id && !accIds.has(item.id)) {
          curAccs.push(item);
          accIds.add(item.id);
          addedAccounts += 1;
        }
      }
      writeJson(ACCOUNTS_KEY, curAccs);
    }

    let addedTransactions = 0;
    if (Array.isArray(parsed.unifiedTransactions)) {
      for (const raw of parsed.unifiedTransactions) {
        const item = raw as UnifiedTransaction;
        if (item?.id && !txIds.has(item.id)) {
          curTxs.push(item);
          txIds.add(item.id);
          addedTransactions += 1;
        }
      }
      writeJson(TRANSACTIONS_KEY, curTxs);
    }

    if (Array.isArray(parsed.unifiedSplits)) {
      writeJson(SPLITS_KEY, parsed.unifiedSplits);
    }
    if (parsed.manualPrices && typeof parsed.manualPrices === 'object') {
      const curPrices = readJson<Record<string, number>>(MANUAL_PRICES_KEY, {});
      writeJson(MANUAL_PRICES_KEY, { ...curPrices, ...parsed.manualPrices });
    }

    return { addedTransactions, addedAccounts };
  }

  async clearAllData(): Promise<void> {
    removeLocalStorage(ACCOUNTS_KEY);
    removeLocalStorage(TRANSACTIONS_KEY);
    removeLocalStorage(SPLITS_KEY);
    removeLocalStorage(MANUAL_PRICES_KEY);
    await Promise.all([
      clearAllDatabaseData().catch(() => undefined),
      clearAllInvestmentData().catch(() => undefined),
    ]);
  }
}

export const unifiedRepository: UnifiedRepository = new TransitionalUnifiedRepository();
