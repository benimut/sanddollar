
import { db, TrackerDatabase } from '@/db';
import type { ExpenseRecord, IncomeRecord } from '@/types';
import type { InvestmentEvent } from '@/types/investment';

let expenseItemIdSeq = 0;

export function generateExpenseItemId(): string {
  expenseItemIdSeq += 1;
  const randomSuffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `inv-sync-${Date.now()}-${expenseItemIdSeq}-${randomSuffix}`;
}

export function sanitizeDailySyncNote(note?: string): string | undefined {
  if (typeof note !== 'string') return undefined;
  const trimmed = note.trim();
  if (!trimmed) return undefined;

  const cleaned = trimmed
    // 移除委託書號片段（例如「委託書號: X1234」、「委託書號：A001」）
    .replace(/委託書號\s*[:：]?\s*[A-Za-z0-9_-]+/gi, '')
    // 移除「入帳帳號／帳戶／帳號」標籤連帶之連續 10～16 位銀行帳號數字
    .replace(/(?:入帳帳號|銀行帳號|匯入帳號|帳號|帳戶)\s*[:：]?\s*\d{10,16}/gi, '')
    // 移除其餘未帶標籤之連續 10～16 位疑似銀行帳號數字
    .replace(/(?<!\d)\d{10,16}(?!\d)/g, '')
    // 整理多餘空白與標點
    .replace(/\s{2,}/g, ' ')
    .replace(/\s*([，,、；;。])\s*/g, '$1')
    .replace(/([，,、；;])\1+/g, '$1')
    .replace(/^[\s，,、；;。:：]+|[\s，,、；;。:：]+$/g, '')
    .trim();

  return cleaned || undefined;
}

export interface DailySyncOptions {
  enabled: boolean;
  targetDailyType?: 'income' | 'expense';
  category: string;
  paymentMethod?: string;
  incomeSource?: string;
  accountName?: string;
  merchant?: string;
  itemName?: string;
}

export interface DailySyncResult {
  syncedDailyType: 'expense' | 'income';
  syncedDailyRecordId: number;
}

export interface DailyRecordUpdatePayload {
  targetDailyType?: 'income' | 'expense';
  date?: string;
  amount?: number;
  category?: string;
  paymentMethod?: string;
  incomeSource?: string;
  accountName?: string;
  merchant?: string;
  itemName?: string;
  note?: string;
}

function resolveDividendNetAmount(event: InvestmentEvent): number {
  if (event.currency !== 'TWD' && event.twdEquivalent !== undefined && Number.isFinite(event.twdEquivalent)) {
    return Math.max(0, event.twdEquivalent);
  }
  const gross = event.amount ?? 0;
  const fee = event.fee ?? 0;
  const tax = event.tax ?? 0;
  return Math.max(0, gross - fee - tax);
}

function resolveWithdrawTwdAmount(event: InvestmentEvent): number {
  if (event.currency === 'TWD') {
    return event.amount ?? 0;
  }
  if (event.twdEquivalent !== undefined && Number.isFinite(event.twdEquivalent)) {
    return event.twdEquivalent;
  }
  return event.amount ?? 0;
}

function buildExpensePayload(
  event: InvestmentEvent,
  cleanCategory: string,
  syncOptions: DailySyncOptions,
  now: number,
): ExpenseRecord {
  const paymentMethod = syncOptions.paymentMethod?.trim() || '';
  if (!paymentMethod) {
    throw new Error('啟用同步至日常支出帳本時，必須選擇支付方式');
  }

  const isWithdrawExpense = event.type === 'withdraw';
  const totalAmount = isWithdrawExpense ? resolveWithdrawTwdAmount(event) : (event.amount ?? 0);
  const isForeign = isWithdrawExpense && event.currency !== 'TWD';
  const foreignAmount = isForeign ? event.amount : undefined;
  const exchangeRate =
    isForeign && foreignAmount !== undefined && foreignAmount > 0
      ? totalAmount / foreignAmount
      : undefined;

  const merchantName =
    syncOptions.merchant?.trim() || syncOptions.accountName?.trim() || '投資帳戶';
  const itemName =
    syncOptions.itemName?.trim() || (isWithdrawExpense ? '投資出金消費' : '投資入金');
  const safeNote = sanitizeDailySyncNote(event.note);

  return {
    date: event.date,
    merchant: merchantName,
    paymentMethod,
    totalAmount,
    isForeign,
    ...(isForeign
      ? {
          currency: event.currency,
          ...(foreignAmount !== undefined ? { foreignAmount } : {}),
          ...(exchangeRate !== undefined ? { exchangeRate } : {}),
        }
      : {}),
    items: [
      {
        id: generateExpenseItemId(),
        type: 'item',
        name: itemName,
        quantity: 1,
        unitPrice: totalAmount,
        subtotal: totalAmount,
        category: cleanCategory,
      },
    ],
    ...(safeNote !== undefined ? { note: safeNote } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export async function syncInvestmentEventToDaily(
  event: InvestmentEvent,
  syncOptions: DailySyncOptions,
  dailyDb: TrackerDatabase = db,
): Promise<DailySyncResult | null> {
  if (!syncOptions.enabled) {
    return null;
  }

  const cleanCategory = typeof syncOptions.category === 'string' ? syncOptions.category.trim() : '';
  if (!cleanCategory) {
    throw new Error('啟用同步至日常帳本時，必須選擇日常分類');
  }

  const now = Date.now();

  if (event.type === 'deposit') {
    const expensePayload = buildExpensePayload(event, cleanCategory, syncOptions, now);
    const recordId = (await dailyDb.expenses.add(expensePayload)) as number;
    return {
      syncedDailyType: 'expense',
      syncedDailyRecordId: recordId,
    };
  }

  if (event.type === 'withdraw') {
    if (syncOptions.targetDailyType === 'expense') {
      const expensePayload = buildExpensePayload(event, cleanCategory, syncOptions, now);
      const recordId = (await dailyDb.expenses.add(expensePayload)) as number;
      return {
        syncedDailyType: 'expense',
        syncedDailyRecordId: recordId,
      };
    }

    const twdAmount = resolveWithdrawTwdAmount(event);
    const isForeign = event.currency !== 'TWD';
    const source = syncOptions.incomeSource?.trim() || '';
    if (!source) {
      throw new Error('啟用同步至日常收入帳本時，必須選擇收入來源');
    }

    const incomePayload: IncomeRecord = {
      date: event.date,
      source,
      category: cleanCategory,
      amount: twdAmount,
      isForeign,
      ...(isForeign && event.amount
        ? {
            currency: event.currency,
            foreignAmount: event.amount,
            exchangeRate: event.amount > 0 ? twdAmount / event.amount : undefined,
          }
        : {}),
      note: sanitizeDailySyncNote(event.note),
      createdAt: now,
      updatedAt: now,
    };

    const recordId = (await dailyDb.incomes.add(incomePayload)) as number;
    return {
      syncedDailyType: 'income',
      syncedDailyRecordId: recordId,
    };
  }

  if (event.type === 'dividend') {
    const netAmount = resolveDividendNetAmount(event);
    const isForeign = event.currency !== 'TWD';
    const source = syncOptions.incomeSource?.trim() || '';
    if (!source) {
      throw new Error('啟用同步至日常收入帳本時，必須選擇收入來源');
    }

    const incomePayload: IncomeRecord = {
      date: event.date,
      source,
      category: cleanCategory,
      amount: netAmount,
      isForeign,
      ...(isForeign ? { currency: event.currency } : {}),
      note: sanitizeDailySyncNote(event.note),
      createdAt: now,
      updatedAt: now,
    };

    const recordId = (await dailyDb.incomes.add(incomePayload)) as number;
    return {
      syncedDailyType: 'income',
      syncedDailyRecordId: recordId,
    };
  }

  throw new Error(`事件類型「${event.type}」不支援同步至日常帳本`);
}

export async function updateSyncedDailyRecord(
  dailyType: 'expense' | 'income',
  recordId: number,
  changes: DailyRecordUpdatePayload,
  dailyDb: TrackerDatabase = db,
): Promise<{ status: 'updated' | 'missing' }> {
  const now = Date.now();

  if (dailyType === 'expense') {
    const existing = await dailyDb.expenses.get(recordId);
    if (!existing) {
      return { status: 'missing' };
    }

    const updatedItems = Array.isArray(existing.items)
      ? existing.items.map((item, idx) => {
          if (idx !== 0) return item;
          const nextAmount = changes.amount ?? item.subtotal;
          return {
            ...item,
            name: changes.itemName?.trim() || item.name,
            unitPrice: nextAmount,
            subtotal: nextAmount,
            category: changes.category?.trim() || item.category,
          };
        })
      : [];

    const cleanPayment = changes.paymentMethod?.trim();
    const cleanMerchant = changes.merchant?.trim();
    const cleanAccountName = changes.accountName?.trim();
    const hasCustomMerchant =
      Boolean(existing.merchant?.trim()) &&
      existing.merchant !== '投資帳戶' &&
      existing.items?.[0]?.name !== '投資入金';

    let nextMerchant: string | undefined;
    if (changes.merchant !== undefined && cleanMerchant) {
      nextMerchant = cleanMerchant;
    } else if (
      changes.merchant === undefined &&
      changes.accountName !== undefined &&
      cleanAccountName &&
      !hasCustomMerchant
    ) {
      nextMerchant = cleanAccountName;
    }

    const updatePayload: Partial<ExpenseRecord> = {
      updatedAt: now,
      ...(changes.date !== undefined ? { date: changes.date } : {}),
      ...(changes.amount !== undefined ? { totalAmount: changes.amount } : {}),
      ...(cleanPayment ? { paymentMethod: cleanPayment } : {}),
      ...(nextMerchant !== undefined ? { merchant: nextMerchant } : {}),
      ...(changes.note !== undefined ? { note: sanitizeDailySyncNote(changes.note) } : {}),
      ...(updatedItems.length > 0 ? { items: updatedItems } : {}),
    };

    await dailyDb.expenses.update(recordId, updatePayload);
    return { status: 'updated' };
  }

  const existing = await dailyDb.incomes.get(recordId);
  if (!existing) {
    return { status: 'missing' };
  }

  const cleanSource = changes.incomeSource?.trim();
  const updatePayload: Partial<IncomeRecord> = {
    updatedAt: now,
    ...(changes.date !== undefined ? { date: changes.date } : {}),
    ...(changes.amount !== undefined ? { amount: changes.amount } : {}),
    ...(changes.category !== undefined && changes.category.trim()
      ? { category: changes.category.trim() }
      : {}),
    ...(cleanSource ? { source: cleanSource } : {}),
    ...(changes.note !== undefined ? { note: sanitizeDailySyncNote(changes.note) } : {}),
  };

  await dailyDb.incomes.update(recordId, updatePayload);
  return { status: 'updated' };
}

export async function deleteSyncedDailyRecord(
  dailyType: 'expense' | 'income',
  recordId: number,
  dailyDb: TrackerDatabase = db,
): Promise<{ deleted: boolean }> {
  if (dailyType === 'expense') {
    const existing = await dailyDb.expenses.get(recordId);
    if (!existing) {
      return { deleted: false };
    }
    await dailyDb.expenses.delete(recordId);
    return { deleted: true };
  }

  const existing = await dailyDb.incomes.get(recordId);
  if (!existing) {
    return { deleted: false };
  }
  await dailyDb.incomes.delete(recordId);
  return { deleted: true };
}
