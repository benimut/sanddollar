import {
  getExpenses,
  getIncomes,
  getRewards,
  updateExpense,
  updateIncome,
  updateReward,
  deleteExpense,
  deleteIncome,
  deleteReward,
  addMerchant,
  clearAllDatabaseData,
} from '@/db';
import {
  addInvestmentAccount,
  getInvestmentAccounts,
  updateInvestmentAccount,
  deleteInvestmentAccount,
  getInvestmentEvents,
  updateInvestmentEvent,
  getLatestPriceSnapshots,
  getLatestFxSnapshots,
  upsertPriceSnapshot,
  upsertFxSnapshot,
  deleteInvestmentEvent,
  clearAllInvestmentData,
} from '@/db/investmentDb';
import { replayLedger, validateLedgerMutation } from '@/investment/engine/ledgerEngine';
import { readLocalStorage, writeLocalStorage, removeLocalStorage } from '@/storage/browserStorage';
import { getTodayDateString } from '@/utils/date';
import {
  BASE_CURRENCY,
  BASE_CURRENCY_CODE,
  DEFAULT_DAILY_ACCOUNT_ID,
  EXTERNAL_FUND_ACCOUNT_ID,
  type CategoryBreakdownResult,
  type FxValuationResult,
  type HoldingsAllocationResult,
  type NewAccountInput,
  type StockSplitInput,
  type UnifiedAccount,
  type UnifiedBackupPayload,
  type UnifiedBackupPreview,
  type UnifiedCurrency,
  type UnifiedHolding,
  type UnifiedHoldingLot,
  type UnifiedRepository,
  type UnifiedTransaction,
  type UpdateAccountInput,
} from './types';

const CURRENCIES_KEY = 'sanddollar_v2_currencies';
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
  legacyAccountId?: number;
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
  if (type === 'corporate_action') return { direction: 'transfer', category: '股票分割' };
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

function escapeCsvCell(value: unknown): string {
  const s = value === undefined || value === null ? '' : String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

class TransitionalUnifiedRepository implements UnifiedRepository {
  async listCurrencies(): Promise<UnifiedCurrency[]> {
    const custom = readJson<UnifiedCurrency[]>(CURRENCIES_KEY, []);
    const map = new Map<string, UnifiedCurrency>([[BASE_CURRENCY_CODE, BASE_CURRENCY]]);
    for (const c of custom) {
      const code = c.code.trim().toUpperCase();
      if (!code || code === BASE_CURRENCY_CODE) continue;
      map.set(code, { code, label: c.label.trim() || code, symbol: c.symbol.trim() || `${code} ` });
    }
    return Array.from(map.values());
  }

  async saveCurrency(currency: Omit<UnifiedCurrency, 'isBase'>): Promise<UnifiedCurrency[]> {
    const code = currency.code.trim().toUpperCase();
    if (!code || code === BASE_CURRENCY_CODE) return this.listCurrencies();
    const custom = readJson<UnifiedCurrency[]>(CURRENCIES_KEY, []);
    const next: UnifiedCurrency = {
      code,
      label: currency.label.trim() || code,
      symbol: currency.symbol.trim() || `${code} `,
    };
    const idx = custom.findIndex((c) => c.code.toUpperCase() === code);
    if (idx >= 0) custom[idx] = next;
    else custom.push(next);
    writeJson(CURRENCIES_KEY, custom);
    return this.listCurrencies();
  }

  async deleteCurrency(code: string): Promise<UnifiedCurrency[]> {
    const upper = code.trim().toUpperCase();
    if (upper === BASE_CURRENCY_CODE) return this.listCurrencies();
    const custom = readJson<UnifiedCurrency[]>(CURRENCIES_KEY, []);
    writeJson(
      CURRENCIES_KEY,
      custom.filter((c) => c.code.toUpperCase() !== upper),
    );
    return this.listCurrencies();
  }

  async listAccounts(): Promise<UnifiedAccount[]> {
    const customAccounts = readJson<StoredAccount[]>(ACCOUNTS_KEY, []);
    const unifiedTxs = readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []);
    const allTransactions = await this.listTransactions();
    const manualPrices = readJson<Record<string, number>>(MANUAL_PRICES_KEY, {});

    const defaultOverride = customAccounts.find((a) => a.id === DEFAULT_DAILY_ACCOUNT_ID);
    const baseAccounts: StoredAccount[] = [
      {
        id: DEFAULT_DAILY_ACCOUNT_ID,
        name: '台幣日常',
        initialBalance: 0,
        initialDate: '2026-01-01',
        ...defaultOverride,
        kind: 'daily',
        currency: BASE_CURRENCY_CODE,
      },
      ...customAccounts.filter((a) => a.id !== DEFAULT_DAILY_ACCOUNT_ID),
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

    const linkedLegacyIds = new Set(
      customAccounts.map((a) => a.legacyAccountId).filter((id): id is number => id !== undefined),
    );

    for (const inv of legacyInvAccounts) {
      if (inv.id === undefined || linkedLegacyIds.has(inv.id)) continue;
      const state = replay.accountStates[inv.id];
      const poolCurrencies = state ? Object.keys(state.cashPools) : [BASE_CURRENCY_CODE];
      const currencies = poolCurrencies.length > 0 ? poolCurrencies : [BASE_CURRENCY_CODE];
      const isMulti = currencies.length > 1;

      for (const cur of currencies) {
        const id = cur === BASE_CURRENCY_CODE ? `inv:${inv.id}` : `inv:${inv.id}:${cur}`;
        if (existingIds.has(id)) continue;
        const pool = state?.cashPools[cur];
        const baseCash = pool ? pool.balance : cur === BASE_CURRENCY_CODE ? inv.initialCapitalTwd : 0;
        const cashWithNewTxs = applyUnifiedTxDelta(id, baseCash, unifiedTxs);
        const mv =
          (marketValueByKey.get(`inv:${inv.id}:${cur}`) ?? 0) + (unifiedHoldingMv.get(id) ?? 0);
        result.push({
          id,
          name: isMulti ? `${inv.name} (${cur})` : inv.name,
          kind: 'investment',
          currency: cur,
          initialBalance: cur === BASE_CURRENCY_CODE ? inv.initialCapitalTwd : 0,
          initialDate: inv.initialCapitalDate,
          balance: cashWithNewTxs,
          marketValue: mv,
          note: inv.note,
          canDelete: false,
          legacyAccountId: inv.id,
        });
      }
    }

    return result;
  }

  async createAccount(input: NewAccountInput): Promise<UnifiedAccount> {
    const customAccounts = readJson<StoredAccount[]>(ACCOUNTS_KEY, []);
    const initialDate = input.initialDate || getTodayDateString();
    let legacyAccountId: number | undefined;
    if (input.kind === 'investment') {
      try {
        const now = Date.now();
        legacyAccountId = await addInvestmentAccount({
          name: input.name.trim(),
          initialCapitalTwd: input.currency === BASE_CURRENCY_CODE ? Number(input.initialBalance) || 0 : 0,
          initialCapitalDate: initialDate,
          note: input.note?.trim() || undefined,
          createdAt: now,
          updatedAt: now,
        });
      } catch {
        legacyAccountId = undefined;
      }
    }
    const created: StoredAccount = {
      id: `${input.kind}:${Date.now()}`,
      name: input.name.trim(),
      kind: input.kind,
      currency: input.currency,
      initialBalance: Number(input.initialBalance) || 0,
      initialDate,
      note: input.note?.trim() || undefined,
      legacyAccountId,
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

  async updateAccount(input: UpdateAccountInput): Promise<void> {
    const customAccounts = readJson<StoredAccount[]>(ACCOUNTS_KEY, []);
    let idx = customAccounts.findIndex((a) => a.id === input.id);
    if (idx < 0 && input.id === DEFAULT_DAILY_ACCOUNT_ID) {
      customAccounts.push({
        id: DEFAULT_DAILY_ACCOUNT_ID,
        name: '台幣日常',
        kind: 'daily',
        currency: BASE_CURRENCY_CODE,
        initialBalance: 0,
        initialDate: '2026-01-01',
      });
      idx = customAccounts.length - 1;
    }
    if (idx >= 0) {
      const target = customAccounts[idx];
      customAccounts[idx] = {
        ...target,
        name: input.name.trim(),
        initialBalance: Number(input.initialBalance) || 0,
        initialDate: input.initialDate || target.initialDate,
        note: input.note?.trim() || undefined,
      };
      writeJson(ACCOUNTS_KEY, customAccounts);
      if (target.legacyAccountId !== undefined) {
        await updateInvestmentAccount(target.legacyAccountId, {
          name: input.name.trim(),
          initialCapitalTwd:
            target.currency === BASE_CURRENCY_CODE ? Number(input.initialBalance) || 0 : 0,
          initialCapitalDate: input.initialDate || target.initialDate,
          note: input.note?.trim() || undefined,
          updatedAt: Date.now(),
        }).catch(() => undefined);
      }
      return;
    }

    if (input.id.startsWith('inv:')) {
      const legacyId = Number(input.id.split(':')[1]);
      if (Number.isFinite(legacyId)) {
        await updateInvestmentAccount(legacyId, {
          name: input.name.trim(),
          initialCapitalTwd: Number(input.initialBalance) || 0,
          initialCapitalDate: input.initialDate,
          note: input.note?.trim() || undefined,
          updatedAt: Date.now(),
        });
      }
    }
  }

  async deleteAccount(accountId: string): Promise<{ ok: boolean; error?: string }> {
    if (accountId === DEFAULT_DAILY_ACCOUNT_ID) {
      return { ok: false, error: '預設台幣日常帳戶不可刪除' };
    }
    const txs = await this.listTransactions();
    const inUse = txs.some((t) => t.accountId === accountId || t.toAccountId === accountId);
    if (inUse) {
      return { ok: false, error: '此帳戶仍有交易紀錄，無法刪除' };
    }
    const customAccounts = readJson<StoredAccount[]>(ACCOUNTS_KEY, []);
    const target = customAccounts.find((a) => a.id === accountId);
    if (!target) return { ok: false, error: '既有投資帳戶請於資料遷移後移除' };
    writeJson(
      ACCOUNTS_KEY,
      customAccounts.filter((a) => a.id !== accountId),
    );
    if (target.legacyAccountId !== undefined) {
      await deleteInvestmentAccount(target.legacyAccountId).catch(() => undefined);
    }
    return { ok: true };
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
          category: e.items[0]?.category || '',
          date: e.date,
          amount: e.totalAmount,
          fee: e.fee,
          merchant: e.merchant,
          paymentMethod: e.paymentMethod,
          items: e.items.map((it) => ({
            id: it.id,
            type: it.type ?? 'item',
            name: it.name,
            category: it.category,
            quantity: it.quantity,
            unitPrice: it.unitPrice,
            amount: it.subtotal,
          })),
          foreignCurrency: e.isForeign ? e.currency : undefined,
          foreignAmount: e.isForeign ? e.foreignAmount : undefined,
          exchangeRate: e.exchangeRate,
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
          category: inc.category || '',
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
      const [invAccounts, invEvents] = await Promise.all([
        getInvestmentAccounts(),
        getInvestmentEvents(),
      ]);
      const replay = replayLedger(invAccounts, invEvents);
      const openLotMap = new Map(replay.openLots.map((l) => [l.buyEventId, l.remainingQuantity]));
      const realizedMap = new Map(replay.realizedTrades.map((r) => [r.sellEventId, r.realizedPnl]));

      for (const ev of invEvents) {
        const mapped = mapLegacyInvestmentType(ev.type, ev.tradeKind, ev.incomeCategory);
        const accKey =
          ev.currency === BASE_CURRENCY_CODE ? `inv:${ev.accountId}` : `inv:${ev.accountId}:${ev.currency}`;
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
          assetType: ev.assetType,
          quantity: ev.quantity,
          unitPrice: ev.unitPrice,
          remainingQuantity: ev.id !== undefined ? openLotMap.get(ev.id) : undefined,
          realizedPnl: ev.id !== undefined ? realizedMap.get(ev.id) : undefined,
          allocationMode: ev.allocationMode,
          splitSummary:
            ev.type === 'corporate_action'
              ? `${ev.actionKind === 'reverse_split' ? '反分割' : '分割'} ${ev.ratioNumerator ?? 1}:${ev.ratioDenominator ?? 1}`
              : undefined,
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

    const splits = readJson<StockSplitInput[]>(SPLITS_KEY, []);
    for (let i = 0; i < splits.length; i++) {
      const sp = splits[i];
      merged.push({
        id: `u:split:${i}:${sp.accountId}:${sp.symbol}:${sp.date}`,
        accountId: sp.accountId,
        type: 'transfer',
        category: '股票分割',
        date: sp.date,
        amount: sp.cashRefund ?? 0,
        symbol: sp.symbol,
        splitSummary: `${sp.actionKind === 'reverse_split' ? '反分割' : '分割'} ${sp.numerator}:${sp.denominator}`,
        settlementStatus: 'settled',
        note: sp.note,
        createdAt: i,
        legacySource: 'unified',
      });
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
    const now = Date.now();
    if (input.merchant?.trim()) {
      await addMerchant(input.merchant.trim()).catch(() => undefined);
    }

    if (input.id?.startsWith('legacy:exp:')) {
      const legacyId = Number(input.id.replace('legacy:exp:', ''));
      await updateExpense(legacyId, {
        date: input.date,
        merchant: input.merchant ?? '',
        paymentMethod: input.paymentMethod ?? '',
        totalAmount: input.amount ?? 0,
        isForeign: Boolean(input.foreignCurrency),
        currency: input.foreignCurrency,
        foreignAmount: input.foreignAmount,
        fee: input.fee,
        exchangeRate: input.exchangeRate,
        items: (input.items ?? []).map((it) => ({
          id: it.id,
          type: it.type,
          name: it.name,
          quantity: it.quantity,
          unitPrice: it.unitPrice,
          subtotal: it.amount,
          category: it.category,
        })),
        note: input.note,
        updatedAt: now,
      });
      return { ...input, id: input.id, createdAt: now, legacySource: 'daily_expense', legacyId };
    }

    if (input.id?.startsWith('legacy:inc:')) {
      const legacyId = Number(input.id.replace('legacy:inc:', ''));
      await updateIncome(legacyId, {
        date: input.date,
        source: input.source ?? '',
        category: input.category,
        amount: input.amount ?? 0,
        note: input.note,
        updatedAt: now,
      });
      return { ...input, id: input.id, createdAt: now, legacySource: 'daily_income', legacyId };
    }

    if (input.id?.startsWith('legacy:rew:')) {
      const legacyId = Number(input.id.replace('legacy:rew:', ''));
      await updateReward(legacyId, {
        yearMonth: input.date.slice(0, 7),
        sourceName: input.source ?? '',
        amount: input.amount ?? 0,
        note: input.note,
      });
      return { ...input, id: input.id, createdAt: now, legacySource: 'daily_reward', legacyId };
    }

    if (input.id?.startsWith('legacy:inv:')) {
      const legacyId = Number(input.id.replace('legacy:inv:', ''));
      await updateInvestmentEvent(legacyId, {
        date: input.date,
        amount: input.amount ?? 0,
        fromAmount: input.type === 'transfer' ? (input.amount ?? 0) : undefined,
        toAmount: input.toAmount,
        fee: input.fee,
        tax: input.tax,
        symbol: input.symbol,
        assetName: input.assetName,
        quantity: input.quantity,
        unitPrice: input.unitPrice,
        allocationMode: input.allocationMode,
        note: input.note,
        updatedAt: now,
      });
      return { ...input, id: input.id, createdAt: now, legacySource: 'investment_event', legacyId };
    }

    const stored = readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []);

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
          return { ...item, foreignAmount: origForeign, amount: remainingTwd };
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

  async deleteTransaction(id: string): Promise<{ ok: boolean; error?: string }> {
    if (id.startsWith('legacy:exp:')) {
      await deleteExpense(Number(id.replace('legacy:exp:', '')));
      return { ok: true };
    }
    if (id.startsWith('legacy:inc:')) {
      await deleteIncome(Number(id.replace('legacy:inc:', '')));
      return { ok: true };
    }
    if (id.startsWith('legacy:rew:')) {
      await deleteReward(Number(id.replace('legacy:rew:', '')));
      return { ok: true };
    }
    if (id.startsWith('legacy:inv:')) {
      const eventId = Number(id.replace('legacy:inv:', ''));
      const [invAccounts, invEvents] = await Promise.all([
        getInvestmentAccounts(),
        getInvestmentEvents(),
      ]);
      const validation = validateLedgerMutation(invAccounts, invEvents, {
        kind: 'delete_event',
        eventId,
      });
      if (!validation.valid) {
        return { ok: false, error: validation.issues[0]?.message || '刪除此筆將導致持倉超賣' };
      }
      await deleteInvestmentEvent(eventId);
      return { ok: true };
    }
    if (id.startsWith('u:split:')) {
      const idx = Number(id.split(':')[2]);
      const splits = readJson<StockSplitInput[]>(SPLITS_KEY, []);
      if (Number.isFinite(idx) && idx >= 0 && idx < splits.length) {
        splits.splice(idx, 1);
        writeJson(SPLITS_KEY, splits);
      }
      return { ok: true };
    }
    const stored = readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []);
    writeJson(
      TRANSACTIONS_KEY,
      stored.filter((t) => t.id !== id),
    );
    return { ok: true };
  }

  async listHoldings(): Promise<UnifiedHolding[]> {
    const accounts = await this.listAccounts();
    const accountMap = new Map(accounts.map((a) => [a.id, a]));
    const legacyAccountMap = new Map<string, string>();
    for (const acc of accounts) {
      if (acc.legacyAccountId !== undefined) {
        legacyAccountMap.set(`${acc.legacyAccountId}:${acc.currency}`, acc.id);
      }
    }
    const normalizeSymbol = (raw: string): string =>
      raw.trim().toUpperCase().replace(/\.(TW|TWO)$/, '');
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
        const mappedId = legacyAccountMap.get(`${h.accountId}:${h.currency}`);
        const accId =
          mappedId ??
          (h.currency === BASE_CURRENCY_CODE ? `inv:${h.accountId}` : `inv:${h.accountId}:${h.currency}`);
        const normSym = normalizeSymbol(h.symbol);
        const key = `${accId}:${normSym}`;
        const lots: UnifiedHoldingLot[] = replay.openLots
          .filter((l) => l.accountId === h.accountId && normalizeSymbol(l.symbol) === normSym)
          .map((l) => ({
            id: `legacy-lot:${l.buyEventId}`,
            buyDate: l.buyDate,
            remainingQuantity: l.remainingQuantity,
            unitCost: l.unitCost,
          }));
        const currentPrice = manualPrices[h.symbol] ?? manualPrices[normSym] ?? h.currentPrice;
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
          assetType: h.assetType,
          currency: h.currency,
          quantity: h.totalQuantity,
          avgCost: h.avgUnitCost,
          totalCost: h.totalCost,
          currentPrice,
          priceDate: h.priceDate,
          priceSource:
            manualPrices[h.symbol] !== undefined || manualPrices[normSym] !== undefined
              ? '手動輸入'
              : h.priceSource,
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

    const chronological = [...stored].sort(
      (a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt,
    );
    for (const tx of chronological) {
      if (!tx.symbol || !tx.quantity) continue;
      if (tx.category !== '買入證券' && tx.category !== '新股申購' && tx.category !== '賣出證券') continue;
      const normSym = normalizeSymbol(tx.symbol);
      const key = `${tx.accountId}:${normSym}`;
      const acc = accountMap.get(tx.accountId);
      const current = lotMap.get(key) ?? {
        id: key,
        accountId: tx.accountId,
        accountName: acc?.name ?? '投資帳戶',
        symbol: tx.symbol,
        assetName: tx.assetName || tx.symbol,
        assetType: tx.assetType,
        currency: acc?.currency ?? BASE_CURRENCY_CODE,
        quantity: 0,
        avgCost: tx.unitPrice ?? 0,
        totalCost: 0,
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
      current.totalCost = totalCost;
      current.avgCost = totalQty > 0 ? totalCost / totalQty : 0;
      const price =
        manualPrices[current.symbol] ??
        manualPrices[tx.symbol] ??
        manualPrices[normSym] ??
        current.currentPrice ??
        tx.unitPrice ??
        current.avgCost;
      current.currentPrice = price;
      current.marketValue = totalQty * price;
      current.unrealizedPnl = current.marketValue - totalCost;
      current.unrealizedPnlRate = totalCost > 0 ? current.unrealizedPnl / totalCost : 0;
      lotMap.set(key, current);
    }

    for (const sp of splits) {
      const key = `${sp.accountId}:${normalizeSymbol(sp.symbol)}`;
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
      target.totalCost = totalCost;
      target.avgCost = totalQty > 0 ? totalCost / totalQty : 0;
      if (target.currentPrice !== undefined) {
        target.marketValue = totalQty * target.currentPrice;
        target.unrealizedPnl = target.marketValue - totalCost;
        target.unrealizedPnlRate = totalCost > 0 ? target.unrealizedPnl / totalCost : 0;
      }
    }

    return Array.from(lotMap.values()).filter((h) => h.quantity > 0);
  }

  async applyStockSplit(input: StockSplitInput): Promise<void> {
    const splits = readJson<StockSplitInput[]>(SPLITS_KEY, []);
    splits.push(input);
    writeJson(SPLITS_KEY, splits);
  }

  async updateManualPrice(
    symbol: string,
    price: number,
    date = getTodayDateString(),
    currency = BASE_CURRENCY_CODE,
  ): Promise<void> {
    const sym = symbol.trim().toUpperCase();
    const prices = readJson<Record<string, number>>(MANUAL_PRICES_KEY, {});
    prices[sym] = price;
    writeJson(MANUAL_PRICES_KEY, prices);
    await upsertPriceSnapshot({
      symbol: sym,
      date,
      price,
      currency,
      source: '手動輸入',
      updatedAt: Date.now(),
    }).catch(() => undefined);
  }

  async updateManualFx(
    baseCurrency: string,
    rate: number,
    date = getTodayDateString(),
  ): Promise<void> {
    await upsertFxSnapshot({
      baseCurrency: baseCurrency.trim().toUpperCase(),
      quoteCurrency: BASE_CURRENCY_CODE,
      date,
      rate,
      source: '手動輸入',
      updatedAt: Date.now(),
    }).catch(() => undefined);
  }

  private async loadFxMap(): Promise<Map<string, number>> {
    const map = new Map<string, number>([[BASE_CURRENCY_CODE, 1]]);
    try {
      const fxList = await getLatestFxSnapshots();
      for (const fx of fxList) {
        if (fx.quoteCurrency === BASE_CURRENCY_CODE && fx.rate > 0) {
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
      if (tx.category === '股票分割') continue;

      if (tx.type === 'expense') {
        const cur = tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? BASE_CURRENCY_CODE;
        const rate = fxMap.get(cur);
        if (rate === undefined) return { ok: false, error: `缺少 ${cur} 匯率，無法計算` };
        expense += tx.amount * rate;
      } else if (tx.type === 'income') {
        const cur = tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? BASE_CURRENCY_CODE;
        const rate = fxMap.get(cur);
        if (rate === undefined) return { ok: false, error: `缺少 ${cur} 匯率，無法計算` };
        income += tx.amount * rate;
      } else if (tx.type === 'transfer') {
        if (tx.accountId !== EXTERNAL_FUND_ACCOUNT_ID) {
          const fromCur = tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? BASE_CURRENCY_CODE;
          const fromRate = fxMap.get(fromCur);
          if (fromRate === undefined) return { ok: false, error: `缺少 ${fromCur} 匯率，無法計算` };
          expense += (tx.amount + (tx.fee ?? 0)) * fromRate;
        }
        if (tx.toAccountId && tx.toAccountId !== EXTERNAL_FUND_ACCOUNT_ID) {
          const toCur = tx.toCurrency ?? accMap.get(tx.toAccountId)?.currency ?? BASE_CURRENCY_CODE;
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
  ): Promise<CategoryBreakdownResult> {
    const fxMap = await this.loadFxMap();
    const accMap = new Map(accounts.map((a) => [a.id, a]));
    const map = new Map<string, number>();
    let total = 0;

    for (const tx of transactions) {
      if (tx.settlementStatus === 'pending_settlement' || tx.amount === null) continue;
      if (tx.type !== direction) continue;
      const cur = tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? BASE_CURRENCY_CODE;
      const rate = fxMap.get(cur);
      if (rate === undefined) {
        return { ok: false, error: `缺少 ${cur} 匯率，無法計算` };
      }

      if (direction === 'expense' && tx.items && tx.items.length > 0) {
        for (const it of tx.items) {
          const catName = it.category || tx.category || '未分類';
          const twd = it.amount * rate;
          map.set(catName, (map.get(catName) ?? 0) + twd);
          total += twd;
        }
      } else {
        const catName = tx.category || '未分類';
        const twd = tx.amount * rate;
        map.set(catName, (map.get(catName) ?? 0) + twd);
        total += twd;
      }
    }

    const items = Array.from(map.entries())
      .filter(([, v]) => v > 0)
      .map(([name, amountTwd]) => ({
        name,
        amountTwd: Math.round(amountTwd),
        ratio: total > 0 ? Math.round((amountTwd / total) * 100) : 0,
      }))
      .sort((a, b) => b.amountTwd - a.amountTwd);

    return { ok: true, items };
  }

  async getHoldingsAllocationTwd(holdings: UnifiedHolding[]): Promise<HoldingsAllocationResult> {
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

  async getHoldingsValuationTwd(
    holdings: UnifiedHolding[],
  ): Promise<
    { ok: true; totalCostTwd: number; totalUnrealizedPnlTwd: number } | { ok: false; error: string }
  > {
    const fxMap = await this.loadFxMap();
    let totalCostTwd = 0;
    let totalUnrealizedPnlTwd = 0;

    for (const h of holdings) {
      const rate = fxMap.get(h.currency);
      if (rate === undefined) {
        return { ok: false, error: `缺少 ${h.currency} 匯率，無法計算` };
      }
      totalCostTwd += h.totalCost * rate;
      totalUnrealizedPnlTwd += (h.unrealizedPnl ?? 0) * rate;
    }
    return {
      ok: true,
      totalCostTwd: Math.round(totalCostTwd),
      totalUnrealizedPnlTwd: Math.round(totalUnrealizedPnlTwd),
    };
  }

  async getTopItemsTwd(
    transactions: UnifiedTransaction[],
    accounts: UnifiedAccount[],
  ): Promise<{ ok: true; items: Array<{ name: string; amountTwd: number }> } | { ok: false; error: string }> {
    const fxMap = await this.loadFxMap();
    const accMap = new Map(accounts.map((a) => [a.id, a]));
    const map = new Map<string, number>();

    for (const tx of transactions) {
      if (tx.settlementStatus === 'pending_settlement' || tx.amount === null) continue;
      if (tx.type !== 'expense') continue;
      const cur = tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? BASE_CURRENCY_CODE;
      const rate = fxMap.get(cur);
      if (rate === undefined) {
        return { ok: false, error: `缺少 ${cur} 匯率，無法計算` };
      }
      if (tx.items && tx.items.length > 0) {
        for (const it of tx.items) {
          if (it.type === 'discount' || it.amount <= 0) continue;
          const key = it.name || it.category || '未命名';
          map.set(key, (map.get(key) ?? 0) + it.amount * rate);
        }
      } else if (tx.amount > 0) {
        const key = tx.merchant || tx.category || '未分類';
        map.set(key, (map.get(key) ?? 0) + tx.amount * rate);
      }
    }

    const items = Array.from(map.entries())
      .map(([name, amountTwd]) => ({ name, amountTwd: Math.round(amountTwd) }))
      .sort((a, b) => b.amountTwd - a.amountTwd);
    return { ok: true, items };
  }

  async getMonthlyTrendTwd(
    transactions: UnifiedTransaction[],
    accounts: UnifiedAccount[],
    months: string[],
  ): Promise<
    | { ok: true; rows: Array<{ month: string; expenseTwd: number; incomeTwd: number }> }
    | { ok: false; error: string }
  > {
    const fxMap = await this.loadFxMap();
    const accMap = new Map(accounts.map((a) => [a.id, a]));
    const monthSet = new Set(months);
    const expMap = new Map<string, number>();
    const incMap = new Map<string, number>();

    for (const tx of transactions) {
      const m = tx.date.slice(0, 7);
      if (!monthSet.has(m)) continue;
      if (tx.settlementStatus === 'pending_settlement' || tx.amount === null) continue;
      if (tx.type !== 'expense' && tx.type !== 'income') continue;
      const cur = tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? BASE_CURRENCY_CODE;
      const rate = fxMap.get(cur);
      if (rate === undefined) {
        return { ok: false, error: `缺少 ${cur} 匯率，無法計算` };
      }
      const twd = tx.amount * rate;
      if (tx.type === 'expense') expMap.set(m, (expMap.get(m) ?? 0) + twd);
      else incMap.set(m, (incMap.get(m) ?? 0) + twd);
    }

    return {
      ok: true,
      rows: months.map((month) => ({
        month,
        expenseTwd: Math.round(expMap.get(month) ?? 0),
        incomeTwd: Math.round(incMap.get(month) ?? 0),
      })),
    };
  }

  async getInvestmentTrendTwd(
    transactions: UnifiedTransaction[],
    accounts: UnifiedAccount[],
  ): Promise<{ ok: true; points: Array<{ date: string; cumulativeTwd: number }> } | { ok: false; error: string }> {
    const fxMap = await this.loadFxMap();
    const accMap = new Map(accounts.map((a) => [a.id, a]));
    const invIds = new Set(accounts.filter((a) => a.kind === 'investment').map((a) => a.id));
    const events = transactions
      .filter((t) => {
        if (t.settlementStatus === 'pending_settlement' || t.amount === null) return false;
        if (t.category === '買入證券' || t.category === '新股申購' || t.category === '賣出證券') {
          return true;
        }
        if (t.type === 'transfer') {
          return invIds.has(t.accountId) || (t.toAccountId !== undefined && invIds.has(t.toAccountId));
        }
        return false;
      })
      .sort((a, b) => a.date.localeCompare(b.date));

    const byDate = new Map<string, number>();
    for (const tx of events) {
      if (tx.type === 'transfer') {
        if (tx.toAccountId && invIds.has(tx.toAccountId) && !invIds.has(tx.accountId)) {
          const cur = tx.toCurrency ?? accMap.get(tx.toAccountId)?.currency ?? BASE_CURRENCY_CODE;
          const rate = fxMap.get(cur);
          if (rate === undefined) return { ok: false, error: `缺少 ${cur} 匯率，無法計算` };
          const amt = Math.max(0, (tx.toAmount ?? tx.amount ?? 0) - (tx.toFee ?? 0));
          byDate.set(tx.date, (byDate.get(tx.date) ?? 0) + amt * rate);
        } else if (invIds.has(tx.accountId) && (!tx.toAccountId || !invIds.has(tx.toAccountId))) {
          const cur = tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? BASE_CURRENCY_CODE;
          const rate = fxMap.get(cur);
          if (rate === undefined) return { ok: false, error: `缺少 ${cur} 匯率，無法計算` };
          byDate.set(tx.date, (byDate.get(tx.date) ?? 0) - (tx.amount ?? 0) * rate);
        }
      } else {
        const cur = tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? BASE_CURRENCY_CODE;
        const rate = fxMap.get(cur);
        if (rate === undefined) return { ok: false, error: `缺少 ${cur} 匯率，無法計算` };
        const delta = tx.category === '賣出證券' ? -(tx.amount ?? 0) * rate : (tx.amount ?? 0) * rate;
        byDate.set(tx.date, (byDate.get(tx.date) ?? 0) + delta);
      }
    }

    let running = 0;
    const points: Array<{ date: string; cumulativeTwd: number }> = [];
    for (const [date, delta] of Array.from(byDate.entries()).sort(([a], [b]) => a.localeCompare(b))) {
      running += delta;
      points.push({ date, cumulativeTwd: Math.round(running) });
    }
    return { ok: true, points };
  }

  async exportUnifiedBackup(): Promise<string> {
    const payload: UnifiedBackupPayload = {
      version: 3,
      exportedAt: new Date().toISOString(),
      currencies: readJson<UnifiedCurrency[]>(CURRENCIES_KEY, []),
      unifiedAccounts: readJson<StoredAccount[]>(ACCOUNTS_KEY, []),
      unifiedTransactions: readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []),
      unifiedSplits: readJson<StockSplitInput[]>(SPLITS_KEY, []),
      manualPrices: readJson<Record<string, number>>(MANUAL_PRICES_KEY, {}),
    };
    return JSON.stringify(payload, null, 2);
  }

  async previewUnifiedBackup(jsonText: string): Promise<UnifiedBackupPreview> {
    const parsed = JSON.parse(jsonText) as Partial<UnifiedBackupPayload>;
    const curAccIds = new Set(readJson<StoredAccount[]>(ACCOUNTS_KEY, []).map((a) => a.id));
    const curTxIds = new Set(readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []).map((t) => t.id));
    const curCurCodes = new Set(
      readJson<UnifiedCurrency[]>(CURRENCIES_KEY, []).map((c) => c.code.toUpperCase()),
    );
    curCurCodes.add(BASE_CURRENCY_CODE);

    let addedAccounts = 0;
    if (Array.isArray(parsed.unifiedAccounts)) {
      for (const raw of parsed.unifiedAccounts as StoredAccount[]) {
        if (raw?.id && !curAccIds.has(raw.id)) addedAccounts += 1;
      }
    }

    let addedTransactions = 0;
    let skippedTransactions = 0;
    if (Array.isArray(parsed.unifiedTransactions)) {
      for (const raw of parsed.unifiedTransactions as UnifiedTransaction[]) {
        if (raw?.id && !curTxIds.has(raw.id)) addedTransactions += 1;
        else skippedTransactions += 1;
      }
    }

    let addedCurrencies = 0;
    if (Array.isArray(parsed.currencies)) {
      for (const c of parsed.currencies) {
        if (c?.code && !curCurCodes.has(c.code.toUpperCase())) addedCurrencies += 1;
      }
    }

    return {
      exportedAt: parsed.exportedAt,
      addedAccounts,
      addedTransactions,
      addedCurrencies,
      skippedTransactions,
      rawText: jsonText,
    };
  }

  async importUnifiedBackup(
    jsonText: string,
  ): Promise<{ addedTransactions: number; addedAccounts: number }> {
    const parsed = JSON.parse(jsonText) as Partial<UnifiedBackupPayload>;
    const curAccs = readJson<StoredAccount[]>(ACCOUNTS_KEY, []);
    const curTxs = readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []);
    const curCurs = readJson<UnifiedCurrency[]>(CURRENCIES_KEY, []);
    const accIds = new Set(curAccs.map((a) => a.id));
    const txIds = new Set(curTxs.map((t) => t.id));
    const curCodes = new Set(curCurs.map((c) => c.code.toUpperCase()));
    curCodes.add(BASE_CURRENCY_CODE);

    if (Array.isArray(parsed.currencies)) {
      for (const c of parsed.currencies) {
        if (c?.code && !curCodes.has(c.code.toUpperCase())) {
          curCurs.push(c);
          curCodes.add(c.code.toUpperCase());
        }
      }
      writeJson(CURRENCIES_KEY, curCurs);
    }

    let addedAccounts = 0;
    if (Array.isArray(parsed.unifiedAccounts)) {
      for (const raw of parsed.unifiedAccounts as StoredAccount[]) {
        if (raw?.id && !accIds.has(raw.id)) {
          curAccs.push(raw);
          accIds.add(raw.id);
          addedAccounts += 1;
        }
      }
      writeJson(ACCOUNTS_KEY, curAccs);
    }

    let addedTransactions = 0;
    if (Array.isArray(parsed.unifiedTransactions)) {
      for (const raw of parsed.unifiedTransactions as UnifiedTransaction[]) {
        if (raw?.id && !txIds.has(raw.id)) {
          curTxs.push(raw);
          txIds.add(raw.id);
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

  async exportTransactionsCsv(): Promise<string> {
    const [accounts, txs] = await Promise.all([this.listAccounts(), this.listTransactions()]);
    const accMap = new Map(accounts.map((a) => [a.id, a.name]));
    const header = ['日期', '帳戶', '類型', '分類', '對象/標的', '金額', '手續費', '備註'];
    const rows = txs.map((t) => [
      t.date,
      accMap.get(t.accountId) ?? t.accountId,
      t.type,
      t.category,
      t.symbol || t.merchant || t.source || '',
      t.amount ?? '',
      t.fee ?? 0,
      t.note ?? '',
    ]);
    return [header, ...rows].map((r) => r.map(escapeCsvCell).join(',')).join('\n');
  }

  async exportRealizedPnlCsv(): Promise<string> {
    const [invAccounts, invEvents, allAccounts] = await Promise.all([
      getInvestmentAccounts(),
      getInvestmentEvents(),
      this.listAccounts(),
    ]);
    const replay = replayLedger(invAccounts, invEvents);
    const accMap = new Map(allAccounts.map((a) => [a.id, a]));
    const header = ['日期', '標的', '幣別', '股數', '單價', '實收淨額', '成本', '已實現損益'];
    const rows: Array<Array<string | number>> = replay.realizedTrades.map((r) => [
      r.date,
      r.symbol,
      r.currency,
      r.quantity,
      r.unitPrice,
      r.netProceeds,
      r.costBasis,
      r.realizedPnl,
    ]);

    const unifiedTxs = readJson<UnifiedTransaction[]>(TRANSACTIONS_KEY, []);
    for (const tx of unifiedTxs) {
      if (tx.category !== '賣出證券' || tx.realizedPnl === undefined) continue;
      const netProceeds = tx.amount ?? 0;
      const costBasis = Math.round(netProceeds - tx.realizedPnl);
      rows.push([
        tx.date,
        tx.symbol ?? '',
        tx.fromCurrency ?? accMap.get(tx.accountId)?.currency ?? BASE_CURRENCY_CODE,
        tx.quantity ?? 0,
        tx.unitPrice ?? 0,
        netProceeds,
        costBasis,
        tx.realizedPnl,
      ]);
    }
    rows.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
    return [header, ...rows].map((r) => r.map(escapeCsvCell).join(',')).join('\n');
  }

  async clearAllData(): Promise<void> {
    removeLocalStorage(CURRENCIES_KEY);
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
