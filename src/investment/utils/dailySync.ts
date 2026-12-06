/**
 * @file dailySync.ts
 * @description Sanddollar 投資模組與日常收支帳本跨帳本單向同步工具
 *
 * 核心職責：
 * 1. 將投資「入金 (deposit)」、「出金 (withdraw)」與「現金配息 (dividend)」單向同步至日常帳本 (expenses / incomes)。
 * 2. 強制檢核同步啟用時必須指定非空日常分類，絕不自動寫入預設分類或「其他」。
 * 3. 提供編輯更新（updateSyncedDailyRecord）與連動刪除（deleteSyncedDailyRecord）之安全機制，
 *    當日常帳本對應紀錄已被使用者手動刪除時安全略過而不拋錯。
 */

import { db, TrackerDatabase } from '@/db';
import type { ExpenseRecord, IncomeRecord } from '@/types';
import type { InvestmentEvent } from '@/types/investment';

/** 模組內遞增計數器，確保同毫秒連續建立日常支出明細時 ID 絕對唯一 */
let expenseItemIdSeq = 0;

/**
 * 產生唯一之日常支出明細項目 ID（結合 crypto.randomUUID 與遞增計數器，保證同毫秒不撞碼）
 *
 * @returns 唯一識別字串
 */
export function generateExpenseItemId(): string {
  expenseItemIdSeq += 1;
  const randomSuffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `inv-sync-${Date.now()}-${expenseItemIdSeq}-${randomSuffix}`;
}

/**
 * 清洗同步至日常帳本之備註文字，剝除委託書號與連續 10～16 位疑似銀行帳號等敏感金融資訊
 *
 * @param note - 原始投資事件備註
 * @returns 清洗後之安全備註文字；若無剩餘有效內容則回傳 undefined
 */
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

/**
 * 跨帳本同步設定選項
 */
export interface DailySyncOptions {
  /** 是否啟用同步至日常帳本 */
  enabled: boolean;
  /** 目標同步之日常紀錄類型（出金可選 'income' 或 'expense'，未指定時依事件預設類型決定） */
  targetDailyType?: 'income' | 'expense';
  /** 目標日常分類名稱（啟用同步時必填，不可為空字串） */
  category: string;
  /** 支出支付方式（入金或出金同步支出時使用） */
  paymentMethod?: string;
  /** 收入來源名稱（出金／配息同步收入時使用） */
  incomeSource?: string;
  /** 投資帳戶名稱（未指定店家時作為預設支出店家說明） */
  accountName?: string;
  /** 消費店家名稱（同步支出時優先使用） */
  merchant?: string;
  /** 支出明細品項名稱（未指定時依事件類型帶入預設品項名稱） */
  itemName?: string;
}

/**
 * 同步寫入日常帳本後回傳之關聯鍵資訊
 */
export interface DailySyncResult {
  /** 對應日常紀錄類型 */
  syncedDailyType: 'expense' | 'income';
  /** 對應日常紀錄主鍵 ID */
  syncedDailyRecordId: number;
}

/**
 * 更新日常連動紀錄之欄位變更參數
 */
export interface DailyRecordUpdatePayload {
  /** 目標同步日常紀錄類型 */
  targetDailyType?: 'income' | 'expense';
  /** 交易日期（YYYY-MM-DD） */
  date?: string;
  /** 台幣金額 */
  amount?: number;
  /** 日常分類名稱 */
  category?: string;
  /** 支付方式（支出用） */
  paymentMethod?: string;
  /** 收入來源（收入用） */
  incomeSource?: string;
  /** 帳戶名稱（無自訂店家時之 fallback 支出店家） */
  accountName?: string;
  /** 自訂消費店家（支出用，優先於 accountName） */
  merchant?: string;
  /** 支出明細品項名稱 */
  itemName?: string;
  /** 備註 */
  note?: string;
}

/**
 * 計算配息事件應同步至日常收入之台幣實領淨額
 *
 * @param event - 投資配息事件
 * @returns 實領淨額
 */
function resolveDividendNetAmount(event: InvestmentEvent): number {
  if (event.currency !== 'TWD' && event.twdEquivalent !== undefined && Number.isFinite(event.twdEquivalent)) {
    return Math.max(0, event.twdEquivalent);
  }
  const gross = event.amount ?? 0;
  const fee = event.fee ?? 0;
  const tax = event.tax ?? 0;
  return Math.max(0, gross - fee - tax);
}

/**
 * 計算出金事件應同步至日常收入之台幣入帳金額（外幣優先使用 twdEquivalent）
 *
 * @param event - 投資出金事件
 * @returns 台幣入帳金額
 */
function resolveWithdrawTwdAmount(event: InvestmentEvent): number {
  if (event.currency === 'TWD') {
    return event.amount ?? 0;
  }
  if (event.twdEquivalent !== undefined && Number.isFinite(event.twdEquivalent)) {
    return event.twdEquivalent;
  }
  return event.amount ?? 0;
}

/**
 * 共用建構日常支出寫入酬載（統一處理入金與出金消費支出）
 *
 * @param event - 投資事件（deposit 或 withdraw）
 * @param cleanCategory - 已驗證非空之日常支出分類名稱
 * @param syncOptions - 跨帳本同步設定選項
 * @param now - 建立時間戳記（毫秒）
 * @returns 可直接寫入日常 expenses 資料表之 ExpenseRecord
 * @throws {Error} 當未選擇支付方式時拋出錯誤
 */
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

/**
 * 將單筆投資事件單向同步寫入日常帳本資料庫
 *
 * @param event - 已驗證之投資事件（支援 deposit / withdraw / dividend）
 * @param syncOptions - 跨帳本同步選項
 * @param dailyDb - 選填日常帳本資料庫實例（測試隔離用，預設全域 db）
 * @returns 若已同步則回傳同步類型與紀錄 ID；若未啟用同步則回傳 null
 * @throws {Error} 當啟用同步但未選擇有效分類，或事件類型不支援同步時拋出錯誤
 */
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

/**
 * 更新已同步至日常帳本之支出或收入紀錄
 * 若對應日常紀錄已遭手動刪除，則安全略過並回傳 { status: 'missing' }，絕不拋錯阻擋投資端編輯
 *
 * @param dailyType - 對應日常紀錄類型（'expense' | 'income'）
 * @param recordId - 對應日常紀錄 ID
 * @param changes - 欲同步更新的欄位內容
 * @param dailyDb - 選填日常帳本資料庫實例（預設全域 db）
 * @returns 更新狀態結果（updated 或 missing）
 */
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
    // 若原本為非「投資入金」之自訂消費店家，不可在未指定 merchant 時遭 accountName 覆寫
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

/**
 * 刪除已同步至日常帳本之支出或收入紀錄
 * 若對應日常紀錄早已不存在，則安全略過並回傳 { deleted: false }，絕不拋錯
 *
 * @param dailyType - 對應日常紀錄類型（'expense' | 'income'）
 * @param recordId - 對應日常紀錄 ID
 * @param dailyDb - 選填日常帳本資料庫實例（預設全域 db）
 * @returns 是否實際執行刪除
 */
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
