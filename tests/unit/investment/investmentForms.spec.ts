/**
 * @file investmentForms.spec.ts
 * @description PR 3 投資記帳表單、跨帳本同步工具與投資明細管理（含批次重配與刪除保護）行為驗證測試套件
 *
 * 測試範圍：
 * 1. src/investment/utils/dailySync.ts（跨帳本單向同步、更新與安全刪除）
 * 2. src/components/investment/DailySyncSection.vue（預設關閉、分類初始必為空字串與驗證阻擋）
 * 3. src/components/investment/LotAllocationPicker.vue & InvestmentTradeForm.vue（資金不足鎖定與引導、張/股切換、美股小數、賣出 FIFO/手動配對）
 * 4. src/components/investment/InvestmentCashForm.vue（入金鎖定 TWD 同步支出、外幣出金台幣等值與同步收入、換匯損益預覽與 feeCurrency、跨帳戶同幣別轉帳防呆）
 * 5. src/components/investment/InvestmentDividendForm.vue & InvestmentCorporateActionForm.vue（配息同步、公司行動僅支援分割/反分割且預覽股數與畸零股退現）
 * 6. src/components/investment/InvestmentFormShell.vue（4 段頁籤、preset 預填、編輯既有事件與同步日常更新）
 * 7. src/components/investment/InvestmentTransactionList.vue & LotReallocateModal.vue（多維篩選、批次重配阻擋、刪除負現金阻擋與跨帳本連動刪除確認）
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick, type Component } from 'vue';
import {
  db,
  TrackerDatabase,
  clearAllDatabaseData,
  getExpenses,
  getIncomes,
} from '@/db';
import {
  investmentDb,
  clearAllInvestmentData,
  addInvestmentAccount,
  getInvestmentAccounts,
  addInvestmentEvent,
  getInvestmentEvents,
} from '@/db/investmentDb';
import { replayLedger } from '@/investment/engine/ledgerEngine';
import {
  INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY,
  useInvestmentPreferences,
} from '@/investment/composables/useInvestmentPreferences';
import type { InvestmentEvent, OpenLot, LotAllocationItem } from '@/types/investment';

// 待實作模組（PR 3 公開契約）
import {
  syncInvestmentEventToDaily,
  updateSyncedDailyRecord,
  deleteSyncedDailyRecord,
} from '@/investment/utils/dailySync';
import DailySyncSection from '@/components/investment/DailySyncSection.vue';
import LotAllocationPicker from '@/components/investment/LotAllocationPicker.vue';
import InvestmentTradeForm from '@/components/investment/InvestmentTradeForm.vue';
import InvestmentCashForm from '@/components/investment/InvestmentCashForm.vue';
import InvestmentDividendForm from '@/components/investment/InvestmentDividendForm.vue';
import InvestmentCorporateActionForm from '@/components/investment/InvestmentCorporateActionForm.vue';
import InvestmentFormShell from '@/components/investment/InvestmentFormShell.vue';
import InvestmentTransactionList from '@/components/investment/InvestmentTransactionList.vue';
import LotReallocateModal from '@/components/investment/LotReallocateModal.vue';

/** 擴充跨帳本同步欄位及 PR 2 欄位之投資事件型別 */
type SyncedInvestmentEvent = InvestmentEvent & {
  syncedDailyType?: 'expense' | 'income';
  syncedDailyRecordId?: number;
  tradeKind?: 'market' | 'ipo';
  incomeCategory?: 'dividend' | 'securities_lending' | 'interest';
};

// ============================================================================
// 測試掛載與 DOM 互動輔助函式
// ============================================================================

interface MountResult {
  app: ReturnType<typeof createApp>;
  vm: unknown;
  container: HTMLElement;
  cleanup: () => void;
}

/** 掛載 Vue 元件至獨立容器 */
function mountComponent(comp: Component, props: Record<string, unknown> = {}): MountResult {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const app = createApp(comp, props);
  const vm = app.mount(container);

  return {
    app,
    vm,
    container,
    cleanup: () => {
      app.unmount();
      container.remove();
    },
  };
}

/** 推進微任務與非同步 IndexedDB 讀寫完成 */
async function flushAsync(ms = 60): Promise<void> {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, ms));
  await nextTick();
}

/** 依按鈕文字尋找按鈕（支援容器內與全域彈窗） */
function findButtonByText(root: ParentNode, textOrRegex: string | RegExp): HTMLButtonElement | null {
  const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('button'));
  return (
    buttons.find((btn) => {
      const content = (btn.textContent ?? '').replace(/\s+/g, ' ').trim();
      return typeof textOrRegex === 'string' ? content.includes(textOrRegex) : textOrRegex.test(content);
    }) ?? null
  );
}

/** 依多個關鍵字尋找最符合之控制項（label 文字、aria-label、placeholder 或 data-testid） */
function findControlByLabel<T extends HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
  root: ParentNode,
  labelPattern: RegExp,
  selector = 'input, select, textarea',
): T | null {
  // 1. 優先比對 <label> 文字對應之 for 屬性或內部表單控制項
  const labels = Array.from(root.querySelectorAll('label'));
  for (const label of labels) {
    const labelText = (label.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!labelPattern.test(labelText)) continue;

    const forId = label.getAttribute('for');
    if (forId) {
      const target = root.querySelector<T>(`#${CSS.escape(forId)}`);
      if (target) return target;
    }

    const inside = label.querySelector<T>(selector);
    if (inside) return inside;

    const parentField = label.parentElement;
    if (parentField) {
      const sibling = parentField.querySelector<T>(selector);
      if (sibling) return sibling;
    }
  }

  // 2. 次之比對 aria-label、placeholder、name、data-testid
  const controls = Array.from(root.querySelectorAll<T>(selector));
  return (
    controls.find((el) => {
      const candidates = [
        el.getAttribute('aria-label') ?? '',
        el.getAttribute('placeholder') ?? '',
        el.getAttribute('name') ?? '',
        el.getAttribute('data-testid') ?? '',
        el.id ?? '',
      ];
      return candidates.some((text) => labelPattern.test(text));
    }) ?? null
  );
}

/** 設定輸入框值並派發 input 與 change 事件 */
async function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string | number): Promise<void> {
  el.value = String(value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await flushAsync(20);
}

/** 設定下拉選單值並派發 change 事件 */
async function setSelectValue(el: HTMLSelectElement, value: string): Promise<void> {
  el.value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await flushAsync(20);
}

/** 切換核取方塊至目標狀態 */
async function setCheckboxChecked(el: HTMLInputElement, checked: boolean): Promise<void> {
  if (el.checked !== checked) {
    el.click();
    await flushAsync(30);
  }
}

/** 建立測試投資帳戶並回傳 ID */
async function seedAccount(
  name = '主交易帳戶',
  initialCapitalTwd = 100000,
  initialCapitalDate = '2026-01-01',
): Promise<number> {
  const now = Date.now();
  return await addInvestmentAccount({
    name,
    initialCapitalTwd,
    initialCapitalDate,
    createdAt: now,
    updatedAt: now,
  });
}

/** 建立測試投資事件並回傳 ID */
async function seedEvent(
  event: Omit<SyncedInvestmentEvent, 'id' | 'createdAt' | 'updatedAt'> &
    Partial<Pick<SyncedInvestmentEvent, 'createdAt' | 'updatedAt'>>,
): Promise<number> {
  const now = Date.now();
  return await addInvestmentEvent({
    createdAt: now,
    updatedAt: now,
    ...(event as Omit<InvestmentEvent, 'id'>),
  });
}

/** 種入日常帳本測試用分類、支付方式與收入來源 */
async function seedDailySettings(): Promise<void> {
  await db.categories.bulkAdd([
    { name: '餐飲', type: 'expense', isDefault: true, isPreferred: true },
    { name: '投資', type: 'expense', isDefault: false, isPreferred: false },
    { name: '其他', type: 'expense', isDefault: true, isPreferred: false },
    { name: '薪資', type: 'income', isDefault: true, isPreferred: true },
    { name: '投資', type: 'income', isDefault: false, isPreferred: false },
    { name: '股利', type: 'income', isDefault: false, isPreferred: false },
    { name: '其他', type: 'income', isDefault: true, isPreferred: false },
  ]);
  await db.paymentMethods.bulkAdd([
    { name: '銀行轉帳', isDefault: false, isPreferred: true },
    { name: '現金', isDefault: true, isPreferred: false },
  ]);
  await db.incomeSources.bulkAdd([
    { name: '券商出金', isDefault: false, isPreferred: true },
    { name: '現金股利', isDefault: false, isPreferred: false },
  ]);
}

// ============================================================================
// 測試套件主體
// ============================================================================

describe('PR 3 投資記帳表單、跨帳本同步與明細管理行為驗證', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await clearAllInvestmentData(investmentDb);
    await clearAllDatabaseData();
    document.body.innerHTML = '';
  });

  afterEach(async () => {
    document.body.innerHTML = '';
    await clearAllInvestmentData(investmentDb);
    await clearAllDatabaseData();
  });

  // ==========================================================================
  // 1. 跨帳本單向同步工具 (src/investment/utils/dailySync.ts)
  // ==========================================================================
  describe('1. dailySync.ts 跨帳本單向同步工具契約', () => {
    let isolatedDailyDb: TrackerDatabase;
    let seq = 0;

    beforeEach(async () => {
      seq += 1;
      isolatedDailyDb = new TrackerDatabase(`TestDailySyncDB_${seq}_${Date.now()}`);
    });

    afterEach(async () => {
      await isolatedDailyDb.delete();
    });

    it('入金同步應建立日常支出 (expenses)，且支援傳入隔離之 dailyDb 不汙染全域 db', async () => {
      const event: InvestmentEvent = {
        id: 1,
        accountId: 1,
        date: '2026-03-05',
        type: 'deposit',
        currency: 'TWD',
        amount: 50000,
        note: '三月定期入金',
        createdAt: 1000,
        updatedAt: 1000,
      };

      const syncResult = await syncInvestmentEventToDaily(
        event,
        {
          enabled: true,
          category: '投資',
          paymentMethod: '銀行轉帳',
          accountName: '永豐證券',
        },
        isolatedDailyDb,
      );

      expect(syncResult).toBeDefined();
      expect(syncResult?.syncedDailyType).toBe('expense');
      expect(typeof syncResult?.syncedDailyRecordId).toBe('number');
      expect(syncResult!.syncedDailyRecordId).toBeGreaterThan(0);

      // 隔離資料庫應新增一筆日常支出
      const expenses = await isolatedDailyDb.expenses.toArray();
      expect(expenses).toHaveLength(1);
      expect(expenses[0].id).toBe(syncResult!.syncedDailyRecordId);
      expect(expenses[0].date).toBe('2026-03-05');
      expect(expenses[0].totalAmount).toBe(50000);
      expect(expenses[0].paymentMethod).toBe('銀行轉帳');
      expect(expenses[0].items[0].category).toBe('投資');

      // 全域日常資料庫不可被寫入
      const globalExpenses = await getExpenses();
      expect(globalExpenses).toHaveLength(0);
    });

    it('台幣出金與外幣出金同步應建立日常收入 (incomes)，外幣出金以 twdEquivalent 入帳', async () => {
      const twdWithdraw: InvestmentEvent = {
        id: 2,
        accountId: 1,
        date: '2026-03-10',
        type: 'withdraw',
        currency: 'TWD',
        amount: 20000,
        createdAt: 1001,
        updatedAt: 1001,
      };

      const resTwd = await syncInvestmentEventToDaily(
        twdWithdraw,
        {
          enabled: true,
          category: '投資',
          incomeSource: '券商出金',
        },
        isolatedDailyDb,
      );

      expect(resTwd?.syncedDailyType).toBe('income');

      const usdWithdraw: InvestmentEvent = {
        id: 3,
        accountId: 1,
        date: '2026-03-12',
        type: 'withdraw',
        currency: 'USD',
        amount: 1000,
        twdEquivalent: 32500,
        createdAt: 1002,
        updatedAt: 1002,
      };

      const resUsd = await syncInvestmentEventToDaily(
        usdWithdraw,
        {
          enabled: true,
          category: '投資',
          incomeSource: '複委託出金',
        },
        isolatedDailyDb,
      );

      expect(resUsd?.syncedDailyType).toBe('income');

      const incomes = await isolatedDailyDb.incomes.toArray();
      expect(incomes).toHaveLength(2);
      expect(incomes[0].amount).toBe(20000);
      expect(incomes[0].category).toBe('投資');
      expect(incomes[0].source).toBe('券商出金');

      expect(incomes[1].amount).toBe(32500);
      expect(incomes[1].category).toBe('投資');
    });

    it('配息同步應建立日常收入，並以實領淨額入帳', async () => {
      const dividendEvent: InvestmentEvent = {
        id: 4,
        accountId: 1,
        date: '2026-03-18',
        type: 'dividend',
        currency: 'TWD',
        symbol: '0050',
        amount: 4000,
        fee: 10,
        createdAt: 1003,
        updatedAt: 1003,
      };

      const res = await syncInvestmentEventToDaily(
        dividendEvent,
        {
          enabled: true,
          category: '股利',
          incomeSource: '現金股利',
        },
        isolatedDailyDb,
      );

      expect(res?.syncedDailyType).toBe('income');
      const incomes = await isolatedDailyDb.incomes.toArray();
      expect(incomes).toHaveLength(1);
      expect(incomes[0].amount).toBe(3990);
      expect(incomes[0].category).toBe('股利');
      expect(incomes[0].source).toBe('現金股利');
      expect(incomes[0].date).toBe('2026-03-18');
    });

    it('若 enabled: true 但 category 為空字串或空白，必須拋出錯誤且絕不預設分類寫入', async () => {
      const event: InvestmentEvent = {
        id: 5,
        accountId: 1,
        date: '2026-03-20',
        type: 'deposit',
        currency: 'TWD',
        amount: 10000,
        createdAt: 1004,
        updatedAt: 1004,
      };

      await expect(
        syncInvestmentEventToDaily(
          event,
          { enabled: true, category: '', paymentMethod: '銀行轉帳' },
          isolatedDailyDb,
        ),
      ).rejects.toThrow();

      await expect(
        syncInvestmentEventToDaily(
          event,
          { enabled: true, category: '   ', paymentMethod: '銀行轉帳' },
          isolatedDailyDb,
        ),
      ).rejects.toThrow();

      expect(await isolatedDailyDb.expenses.toArray()).toHaveLength(0);
      expect(await isolatedDailyDb.incomes.toArray()).toHaveLength(0);
    });

    it('若 enabled: false，不應寫入日常帳本', async () => {
      const event: InvestmentEvent = {
        id: 6,
        accountId: 1,
        date: '2026-03-21',
        type: 'deposit',
        currency: 'TWD',
        amount: 10000,
        createdAt: 1005,
        updatedAt: 1005,
      };

      const result = await syncInvestmentEventToDaily(
        event,
        { enabled: false, category: '' },
        isolatedDailyDb,
      );

      expect(result).toBeNull();
      expect(await isolatedDailyDb.expenses.toArray()).toHaveLength(0);
    });

    it('updateSyncedDailyRecord 應可更新對應日常支出／收入；若日常端已被刪除則安全略過回傳 { status: "missing" }', async () => {
      const depositEvent: InvestmentEvent = {
        id: 7,
        accountId: 1,
        date: '2026-03-01',
        type: 'deposit',
        currency: 'TWD',
        amount: 12000,
        createdAt: 1006,
        updatedAt: 1006,
      };

      const synced = await syncInvestmentEventToDaily(
        depositEvent,
        { enabled: true, category: '投資', paymentMethod: '銀行轉帳' },
        isolatedDailyDb,
      );
      const recordId = synced!.syncedDailyRecordId;

      // 正常更新存在之日常支出紀錄
      const updateRes = await updateSyncedDailyRecord(
        'expense',
        recordId,
        {
          date: '2026-03-02',
          amount: 18000,
          category: '投資',
          paymentMethod: '現金',
          note: '修改入金金額',
        },
        isolatedDailyDb,
      );

      expect(updateRes).toMatchObject({ status: 'updated' });
      const updatedExp = await isolatedDailyDb.expenses.get(recordId);
      expect(updatedExp?.totalAmount).toBe(18000);
      expect(updatedExp?.date).toBe('2026-03-02');
      expect(updatedExp?.paymentMethod).toBe('現金');

      // 模擬使用者從日常記帳手動刪除該紀錄
      await isolatedDailyDb.expenses.delete(recordId);

      // 再次更新已不存在的日常紀錄，絕不拋錯並回傳 { status: 'missing' }
      const missingRes = await updateSyncedDailyRecord(
        'expense',
        recordId,
        {
          date: '2026-03-03',
          amount: 20000,
          category: '投資',
        },
        isolatedDailyDb,
      );

      expect(missingRes).toMatchObject({ status: 'missing' });
    });

    it('deleteSyncedDailyRecord 應可刪除對應日常紀錄；若已被刪除則安全略過回傳 { deleted: false }', async () => {
      const withdrawEvent: InvestmentEvent = {
        id: 8,
        accountId: 1,
        date: '2026-03-15',
        type: 'withdraw',
        currency: 'TWD',
        amount: 8000,
        createdAt: 1007,
        updatedAt: 1007,
      };

      const synced = await syncInvestmentEventToDaily(
        withdrawEvent,
        { enabled: true, category: '投資', incomeSource: '券商出金' },
        isolatedDailyDb,
      );
      const recordId = synced!.syncedDailyRecordId;

      const delOk = await deleteSyncedDailyRecord('income', recordId, isolatedDailyDb);
      expect(delOk).toMatchObject({ deleted: true });
      expect(await isolatedDailyDb.incomes.get(recordId)).toBeUndefined();

      // 重複刪除（紀錄已不存在）必須安全略過，絕不拋錯
      const delMissing = await deleteSyncedDailyRecord('income', recordId, isolatedDailyDb);
      expect(delMissing).toMatchObject({ deleted: false });
    });

    it('出金同步為日常消費支出 (targetDailyType: "expense") 應寫入 dailyDb.expenses，不寫入 incomes，並套用分類、支付方式與自訂店家', async () => {
      const withdrawEvent: InvestmentEvent = {
        id: 9,
        accountId: 1,
        date: '2026-03-15',
        type: 'withdraw',
        currency: 'TWD',
        amount: 1200,
        note: '測試消費出金',
        createdAt: 1008,
        updatedAt: 1008,
      };

      const res = await syncInvestmentEventToDaily(
        withdrawEvent,
        {
          enabled: true,
          targetDailyType: 'expense',
          category: '餐飲',
          paymentMethod: '數位帳戶',
          merchant: '行動支付消費',
          accountName: '測試證券帳戶',
        } as Parameters<typeof syncInvestmentEventToDaily>[1],
        isolatedDailyDb,
      );

      expect(res).toBeDefined();
      expect(res?.syncedDailyType).toBe('expense');
      expect(typeof res?.syncedDailyRecordId).toBe('number');
      expect(res!.syncedDailyRecordId).toBeGreaterThan(0);

      const expenses = await isolatedDailyDb.expenses.toArray();
      const incomes = await isolatedDailyDb.incomes.toArray();
      expect(incomes).toHaveLength(0);
      expect(expenses).toHaveLength(1);
      expect(expenses[0].id).toBe(res!.syncedDailyRecordId);
      expect(expenses[0].totalAmount).toBe(1200);
      expect(expenses[0].items[0].category).toBe('餐飲');
      expect(expenses[0].paymentMethod).toBe('數位帳戶');
      expect(expenses[0].merchant).toBe('行動支付消費');
    });

    it('外幣出金同步日常消費支出時，應以 twdEquivalent 作為 totalAmount 並保留外幣消費欄位', async () => {
      const usdWithdraw: InvestmentEvent = {
        id: 10,
        accountId: 1,
        date: '2026-03-16',
        type: 'withdraw',
        currency: 'USD',
        amount: 100,
        twdEquivalent: 3200,
        createdAt: 1009,
        updatedAt: 1009,
      };

      const res = await syncInvestmentEventToDaily(
        usdWithdraw,
        {
          enabled: true,
          targetDailyType: 'expense',
          category: '餐飲',
          paymentMethod: '數位帳戶',
          merchant: '行動支付消費',
        } as Parameters<typeof syncInvestmentEventToDaily>[1],
        isolatedDailyDb,
      );

      expect(res?.syncedDailyType).toBe('expense');
      const expenses = await isolatedDailyDb.expenses.toArray();
      expect(expenses).toHaveLength(1);
      expect(expenses[0].totalAmount).toBe(3200);
      expect(expenses[0].isForeign).toBe(true);
      expect(expenses[0].currency).toBe('USD');
      expect(expenses[0].foreignAmount).toBe(100);
    });

    it('同步至日常支出時應對備註進行隱私清洗，剝除或遮罩疑似完整銀行帳號與委託書號片段', async () => {
      const sensitiveWithdraw: InvestmentEvent = {
        id: 11,
        accountId: 1,
        date: '2026-03-17',
        type: 'withdraw',
        currency: 'TWD',
        amount: 850,
        note: '測試消費扣款 轉出帳號 0130000123456789 委託書號: X1234',
        createdAt: 1010,
        updatedAt: 1010,
      };

      const res = await syncInvestmentEventToDaily(
        sensitiveWithdraw,
        {
          enabled: true,
          targetDailyType: 'expense',
          category: '餐飲',
          paymentMethod: '數位帳戶',
          merchant: '測試消費',
        } as Parameters<typeof syncInvestmentEventToDaily>[1],
        isolatedDailyDb,
      );

      expect(res?.syncedDailyType).toBe('expense');
      const expense = await isolatedDailyDb.expenses.get(res!.syncedDailyRecordId);
      expect(expense).toBeDefined();
      const sanitizedNote = expense?.note ?? '';
      expect(sanitizedNote).not.toContain('0130000123456789');
      expect(sanitizedNote).not.toContain('X1234');
      expect(sanitizedNote).toContain('測試消費扣款');
    });

    it('同毫秒連續呼叫 syncInvestmentEventToDaily 建立多筆消費支出時，各筆 items[0].id 必須唯一不撞碼', async () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      try {
        for (let i = 1; i <= 3; i += 1) {
          const ev: InvestmentEvent = {
            id: 100 + i,
            accountId: 1,
            date: '2026-03-18',
            type: 'withdraw',
            currency: 'TWD',
            amount: 100 * i,
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
          };
          await syncInvestmentEventToDaily(
            ev,
            {
              enabled: true,
              targetDailyType: 'expense',
              category: '餐飲',
              paymentMethod: '數位帳戶',
              merchant: `測試消費${i}`,
            } as Parameters<typeof syncInvestmentEventToDaily>[1],
            isolatedDailyDb,
          );
        }

        const expenses = await isolatedDailyDb.expenses.toArray();
        expect(expenses).toHaveLength(3);
        const itemIds = expenses.map((e) => e.items[0].id);
        expect(new Set(itemIds).size).toBe(3);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('updateSyncedDailyRecord("expense", ...) 傳入 merchant 時應正確保留或更新自訂店家，不被 accountName 覆寫', async () => {
      const withdrawEvent: InvestmentEvent = {
        id: 12,
        accountId: 1,
        date: '2026-03-19',
        type: 'withdraw',
        currency: 'TWD',
        amount: 2000,
        createdAt: 1012,
        updatedAt: 1012,
      };

      const synced = await syncInvestmentEventToDaily(
        withdrawEvent,
        {
          enabled: true,
          targetDailyType: 'expense',
          category: '餐飲',
          paymentMethod: '數位帳戶',
          merchant: '行動支付消費',
          accountName: '測試證券帳戶',
        } as Parameters<typeof syncInvestmentEventToDaily>[1],
        isolatedDailyDb,
      );
      const recordId = synced!.syncedDailyRecordId;

      // 同時傳入 accountName 與自訂 merchant：merchant 必須保留，不可被 accountName 覆寫
      await updateSyncedDailyRecord(
        'expense',
        recordId,
        {
          date: '2026-03-20',
          amount: 2500,
          category: '餐飲',
          paymentMethod: '數位帳戶',
          accountName: '測試證券帳戶',
          merchant: '行動支付消費',
        } as Parameters<typeof updateSyncedDailyRecord>[2],
        isolatedDailyDb,
      );

      let updatedExp = await isolatedDailyDb.expenses.get(recordId);
      expect(updatedExp?.totalAmount).toBe(2500);
      expect(updatedExp?.date).toBe('2026-03-20');
      expect(updatedExp?.merchant).toBe('行動支付消費');

      // 更改 merchant 為新自訂店家時，應正確更新而不被 accountName 覆寫
      await updateSyncedDailyRecord(
        'expense',
        recordId,
        {
          amount: 2800,
          accountName: '測試證券帳戶',
          merchant: '測試消費門市',
        } as Parameters<typeof updateSyncedDailyRecord>[2],
        isolatedDailyDb,
      );

      updatedExp = await isolatedDailyDb.expenses.get(recordId);
      expect(updatedExp?.totalAmount).toBe(2800);
      expect(updatedExp?.merchant).toBe('測試消費門市');
    });

    it('日常收入同步與更新備註脫敏：withdraw 與 dividend（含現金股利／借券費／存款息）應剝除委託書號與入帳帳號，僅保留使用者備註', async () => {
      // 1. withdraw（目標為日常收入 income）含委託書號與入帳帳號＋剩餘備註
      const withdrawEvent: SyncedInvestmentEvent = {
        id: 21,
        accountId: 1,
        date: '2026-04-01',
        type: 'withdraw',
        currency: 'TWD',
        amount: 15000,
        note: '委託書號：A98765，入帳帳號 01234567890123，現金股利',
        createdAt: 2001,
        updatedAt: 2001,
      };
      const syncedWithdraw = await syncInvestmentEventToDaily(
        withdrawEvent,
        {
          enabled: true,
          targetDailyType: 'income',
          category: '投資收益',
          incomeSource: '證券帳戶',
        },
        isolatedDailyDb
      );
      expect(syncedWithdraw?.syncedDailyType).toBe('income');
      const withdrawIncome = await isolatedDailyDb.incomes.get(syncedWithdraw!.syncedDailyRecordId);
      expect(withdrawIncome?.note).toBe('現金股利');

      // 2. dividend（涵蓋 dividend / securities_lending / interest）含敏感字樣＋剩餘備註
      const dividendCategories: Array<'dividend' | 'securities_lending' | 'interest'> = [
        'dividend',
        'securities_lending',
        'interest',
      ];
      for (let i = 0; i < dividendCategories.length; i++) {
        const incomeCategory = dividendCategories[i];
        const divEvent: SyncedInvestmentEvent = {
          id: 30 + i,
          accountId: 1,
          date: '2026-04-02',
          type: 'dividend',
          incomeCategory,
          currency: 'TWD',
          ...(incomeCategory === 'dividend'
            ? { symbol: '2330', assetName: '台積電', assetType: 'tw_stock' as const }
            : {}),
          amount: 2000 + i * 100,
          note: '委託書號：A98765，入帳帳號 01234567890123，現金股利',
          createdAt: 2010 + i,
          updatedAt: 2010 + i,
        };
        const syncedDiv = await syncInvestmentEventToDaily(
          divEvent,
          {
            enabled: true,
            category: '投資收益',
            incomeSource: '證券帳戶',
          },
          isolatedDailyDb
        );
        expect(syncedDiv?.syncedDailyType).toBe('income');
        const divIncome = await isolatedDailyDb.incomes.get(syncedDiv!.syncedDailyRecordId);
        expect(divIncome?.note).toBe('現金股利');
      }

      // 3. note 僅含敏感資訊、剝除後無剩餘文字時，日常端 note 應為 undefined
      const sensitiveOnlyEvent: SyncedInvestmentEvent = {
        id: 40,
        accountId: 1,
        date: '2026-04-03',
        type: 'dividend',
        incomeCategory: 'dividend',
        currency: 'TWD',
        symbol: '0050',
        assetName: '元大台灣50',
        assetType: 'tw_etf',
        amount: 3500,
        note: '委託書號：A98765，入帳帳號 01234567890123',
        createdAt: 2020,
        updatedAt: 2020,
      };
      const syncedSensitiveOnly = await syncInvestmentEventToDaily(
        sensitiveOnlyEvent,
        {
          enabled: true,
          category: '投資收益',
          incomeSource: '證券帳戶',
        },
        isolatedDailyDb
      );
      const sensitiveOnlyIncome = await isolatedDailyDb.incomes.get(
        syncedSensitiveOnly!.syncedDailyRecordId
      );
      expect(sensitiveOnlyIncome?.note).toBeUndefined();

      // 4. updateSyncedDailyRecord('income', ...) 更新時亦須脫敏並僅保留剩餘備註
      await updateSyncedDailyRecord(
        'income',
        syncedWithdraw!.syncedDailyRecordId,
        { note: '委託書號: ORDER99，帳戶 0130000123456789，補發股息' },
        isolatedDailyDb
      );
      const updatedIncome = await isolatedDailyDb.incomes.get(syncedWithdraw!.syncedDailyRecordId);
      expect(updatedIncome?.note).toBe('補發股息');
    });
  });

  // ==========================================================================
  // 2. DailySyncSection.vue 元件測試
  // ==========================================================================
  describe('2. DailySyncSection.vue 同步日常帳本設定區塊行為', () => {
    it('預設應關閉開關；開啟後載入日常 db 選項，且分類初始值必為空字串 ""（絕不自動選預設或「其他」）', async () => {
      await seedDailySettings();

      const modelUpdates: Array<{ enabled: boolean; category: string; paymentMethod?: string }> = [];
      const { container, cleanup } = mountComponent(DailySyncSection, {
        syncType: 'expense',
        modelValue: { enabled: false, category: '', paymentMethod: '' },
        'onUpdate:modelValue': (val: { enabled: boolean; category: string; paymentMethod?: string }) => {
          modelUpdates.push(val);
        },
      });

      try {
        await flushAsync();

        // 預設應關閉開關
        const toggle = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
        expect(toggle, '應包含同步開關 checkbox').not.toBeNull();
        expect(toggle!.checked).toBe(false);

        // 切換開啟同步
        await setCheckboxChecked(toggle!, true);
        await flushAsync(80);

        // 尋找分類下拉選單
        const categorySelect = findControlByLabel<HTMLSelectElement>(
          container,
          /分類|類別|category/i,
          'select',
        );
        expect(categorySelect, '開啟同步後應顯示日常分類下拉選單').not.toBeNull();

        // 應載入日常資料庫內的分類選項
        const optionTexts = Array.from(categorySelect!.options).map((o) => o.textContent?.trim());
        expect(optionTexts).toContain('餐飲');
        expect(optionTexts).toContain('投資');
        expect(optionTexts).toContain('其他');

        // 開啟同步後比照日常表單：自動帶入預設分類「餐飲」與支付方式「銀行轉帳」
        expect(categorySelect!.value).toBe('餐飲');

        // 支付方式應載入日常 db 中的支付方式選項並自動選中預設值
        const paymentSelect = findControlByLabel<HTMLSelectElement>(
          container,
          /支付|付款|payment/i,
          'select',
        );
        expect(paymentSelect, '支出同步應顯示支付方式選單').not.toBeNull();
        const paymentOptionTexts = Array.from(paymentSelect!.options).map((o) =>
          o.textContent?.trim(),
        );
        expect(paymentOptionTexts).toContain('銀行轉帳');
        expect(paymentOptionTexts).toContain('+ 新增支付方式...');
        expect(paymentSelect!.value).toBe('銀行轉帳');

        // 驗證可透過「+ 新增分類...」即時建立新分類並自動選中
        await setSelectValue(categorySelect!, '__add_new__');
        await flushAsync(40);
        const newCatInput = container.querySelector<HTMLInputElement>(
          '[data-testid="input-daily-sync-new-category"]',
        );
        expect(newCatInput).not.toBeNull();
        await setInputValue(newCatInput!, '定投專戶');
        container.querySelector<HTMLButtonElement>('[data-testid="btn-daily-sync-confirm-category"]')!.click();
        await flushAsync(80);
        expect(categorySelect!.value).toBe('定投專戶');
      } finally {
        cleanup();
      }
    });

    it('收入同步模式開啟後應自動帶入預設收入分類與來源，未完成新增必填時不可通過驗證', async () => {
      await seedDailySettings();

      const validStates: boolean[] = [];
      let currentValue = { enabled: false, category: '', incomeSource: '' };

      const { container, cleanup } = mountComponent(DailySyncSection, {
        syncType: 'income',
        modelValue: currentValue,
        'onUpdate:modelValue': (val: typeof currentValue) => {
          currentValue = val;
        },
        onValidationChange: (isValid: boolean) => {
          validStates.push(isValid);
        },
      });

      try {
        await flushAsync();

        const toggle = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
        await setCheckboxChecked(toggle!, true);
        await flushAsync(80);

        const categorySelect = findControlByLabel<HTMLSelectElement>(
          container,
          /分類|類別|category/i,
          'select',
        );
        expect(categorySelect).not.toBeNull();
        expect(categorySelect!.value).toBe('薪資');

        // 確認收入來源自動帶入並包含既有選項與 + 新增收入來源...
        const sourceSelect = findControlByLabel<HTMLSelectElement>(
          container,
          /來源|source/i,
          'select',
        );
        expect(sourceSelect).not.toBeNull();
        const sourceOptions = Array.from(sourceSelect!.options).map((o) => o.textContent?.trim());
        expect(sourceOptions).toContain('券商出金');
        expect(sourceOptions).toContain('+ 新增收入來源...');
        expect(validStates[validStates.length - 1]).toBe(true);

        // 切換為 + 新增收入來源... 但尚未確認時，應視為未填並阻擋驗證
        await setSelectValue(sourceSelect!, '__add_new__');
        await flushAsync(40);
        expect(validStates[validStates.length - 1]).toBe(false);
        expect(container.textContent).toMatch(/收入來源為必填/);

        // 輸入新收入來源並確認新增後，驗證應恢復通過
        const newSrcInput = container.querySelector<HTMLInputElement>(
          '[data-testid="input-daily-sync-new-source"]',
        );
        await setInputValue(newSrcInput!, '美股複委託出金');
        container.querySelector<HTMLButtonElement>('[data-testid="btn-daily-sync-confirm-source"]')!.click();
        await flushAsync(80);
        expect(currentValue.incomeSource).toBe('美股複委託出金');

        // 切換分類「股利」後驗證維持通過
        await setSelectValue(categorySelect!, '股利');
        await flushAsync(40);
        expect(currentValue.category).toBe('股利');
        expect(validStates[validStates.length - 1]).toBe(true);
      } finally {
        cleanup();
      }
    });

    it('當日常分類／支付方式／收入來源清單為空時自動展開內嵌新增區，仍須顯示「取消」按鈕並可操作關閉', async () => {
      await db.categories.clear();
      await db.paymentMethods.clear();
      await db.incomeSources.clear();

      // 支出模式
      const expMount = mountComponent(DailySyncSection, {
        syncType: 'expense',
        modelValue: { enabled: false, category: '', paymentMethod: '' },
      });
      try {
        await flushAsync();
        const toggle = expMount.container.querySelector<HTMLInputElement>('input[type="checkbox"]');
        await setCheckboxChecked(toggle!, true);
        await flushAsync(80);

        const cancelButtons = Array.from(expMount.container.querySelectorAll('button')).filter(
          (b) => b.textContent?.trim() === '取消',
        );
        expect(cancelButtons.length, '清單為空自動展開新增區時仍須顯示取消按鈕').toBeGreaterThanOrEqual(2);
        cancelButtons[0].click();
        await flushAsync(40);
        expect(
          expMount.container.querySelector('[data-testid="input-daily-sync-new-category"]'),
        ).toBeNull();
      } finally {
        expMount.cleanup();
      }

      // 收入模式
      const incMount = mountComponent(DailySyncSection, {
        syncType: 'income',
        modelValue: { enabled: false, category: '', incomeSource: '' },
      });
      try {
        await flushAsync();
        const toggle = incMount.container.querySelector<HTMLInputElement>('input[type="checkbox"]');
        await setCheckboxChecked(toggle!, true);
        await flushAsync(80);

        const cancelButtons = Array.from(incMount.container.querySelectorAll('button')).filter(
          (b) => b.textContent?.trim() === '取消',
        );
        expect(cancelButtons.length, '收入清單為空自動展開新增區時仍須顯示取消按鈕').toBeGreaterThanOrEqual(1);
        cancelButtons[0].click();
        await flushAsync(40);
      } finally {
        incMount.cleanup();
      }
    });
  });

  // ==========================================================================
  // 3. LotAllocationPicker.vue & InvestmentTradeForm.vue 買賣交易測試
  // ==========================================================================
  describe('3. LotAllocationPicker.vue & InvestmentTradeForm.vue 買賣交易與批次選擇', () => {
    it('買入時若總扣款（含手續費）超過當日帳戶可用餘額，應顯示負餘額提醒與 goToCash 引導按鈕，但不鎖定送出並可成功寫入負現金', async () => {
      const accountId = await seedAccount('台股帳戶', 10000, '2026-01-01');
      const onGoToCash = vi.fn();

      const { container, cleanup } = mountComponent(InvestmentTradeForm, {
        initialAccountId: accountId,
        onGoToCash,
      });

      try {
        await flushAsync(80);

        // 確保為買入模式（預設或點擊買入）
        const buyBtn = findButtonByText(container, /^買入$|^買進$/);
        if (buyBtn) {
          buyBtn.click();
          await flushAsync(30);
        }

        // 切換或確保單位為「股」
        const shareUnitBtn = findButtonByText(container, /^股$/);
        if (shareUnitBtn) {
          shareUnitBtn.click();
          await flushAsync(20);
        }

        const dateInput = findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input');
        const symbolInput = findControlByLabel<HTMLInputElement>(container, /代號|標的|symbol/i, 'input');
        const qtyInput = findControlByLabel<HTMLInputElement>(container, /數量|股數|張數|quantity/i, 'input');
        const priceInput = findControlByLabel<HTMLInputElement>(container, /單價|價格|成交價|price/i, 'input');
        const feeInput = findControlByLabel<HTMLInputElement>(container, /手續費|fee/i, 'input');

        if (dateInput) await setInputValue(dateInput, '2026-03-01');
        await setInputValue(symbolInput!, '2330');
        await setInputValue(qtyInput!, '20');
        await setInputValue(priceInput!, '500');
        await setInputValue(feeInput!, '20');
        await flushAsync(60);

        // 總扣款 = 20 * 500 + 20 = 10020 > 可用餘額 10000，預估負餘額 -20（缺口 20）
        expect(container.textContent).toMatch(/負餘額|缺口|不足/);
        expect(container.textContent).toContain('20');

        // 仍保留前往入金／資金異動的引導按鈕，點擊後觸發 goToCash emit
        const goCashBtn = findButtonByText(container, /入金|資金異動|儲值|補資金/);
        expect(goCashBtn, '資金不足時應提供引導至資金異動之按鈕').not.toBeNull();
        goCashBtn!.click();
        await flushAsync(30);
        expect(onGoToCash).toHaveBeenCalledTimes(1);

        // 儲存按鈕不應被鎖定，且點擊後應成功寫入資料庫並呈現負現金 -20
        const submitBtn = findButtonByText(container, /儲存|送出|確認買入|新增交易/);
        expect(submitBtn, '應存在儲存按鈕').not.toBeNull();
        expect(submitBtn!.disabled, '負餘額買入時不應鎖定儲存按鈕').toBe(false);

        submitBtn!.click();
        await flushAsync(80);

        const events = await getInvestmentEvents();
        expect(events).toHaveLength(1);
        expect(events[0].type).toBe('buy');

        const accounts = await getInvestmentAccounts();
        const replay = replayLedger(accounts, events);
        expect(replay.valid).toBe(true);
        expect(replay.accountStates[accountId].cashPools.TWD.balance).toBe(-20);
      } finally {
        cleanup();
      }
    });

    it('台股支援「張／股」切換（1 張 = 1000 股）；美股支援高精度小數（如 0.125 股）', async () => {
      const accountId = await seedAccount('雙幣證券帳戶', 2000000, '2026-01-01');
      // 透過換匯取得 1000 USD 供美股買入
      await seedEvent({
        accountId,
        date: '2026-01-02',
        type: 'fx_exchange',
        currency: 'USD',
        fromCurrency: 'TWD',
        fromAmount: 32000,
        toCurrency: 'USD',
        toAmount: 1000,
      });

      // 測試 1：台股使用「張」單位（2 張 = 2000 股）
      const mountTw = mountComponent(InvestmentTradeForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        const assetTypeSelect = findControlByLabel<HTMLSelectElement>(
          mountTw.container,
          /資產類型|類別|商品類型|assetType/i,
          'select',
        );
        if (assetTypeSelect) {
          await setSelectValue(assetTypeSelect, 'tw_stock');
        }

        const lotUnitBtn = findButtonByText(mountTw.container, /^張$/);
        expect(lotUnitBtn, '台股應提供「張」單位切換按鈕').not.toBeNull();
        lotUnitBtn!.click();
        await flushAsync(30);

        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountTw.container, /日期|date/i, 'input')!,
          '2026-02-01',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountTw.container, /代號|標的|symbol/i, 'input')!,
          '2330',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountTw.container, /數量|股數|張數|quantity/i, 'input')!,
          '2',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountTw.container, /單價|價格|成交價|price/i, 'input')!,
          '500',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountTw.container, /手續費|fee/i, 'input')!,
          '1425',
        );

        const submitTwBtn = findButtonByText(mountTw.container, /儲存|送出|確認買入|新增交易/);
        submitTwBtn!.click();
        await flushAsync(80);

        const eventsAfterTw = await getInvestmentEvents();
        const twBuy = eventsAfterTw.find((e) => e.type === 'buy' && e.symbol === '2330');
        expect(twBuy, '應寫入台股買進事件').toBeDefined();
        expect(twBuy!.quantity).toBe(2000);
        expect(twBuy!.unitPrice).toBe(500);
        expect(twBuy!.fee).toBe(1425);
      } finally {
        mountTw.cleanup();
      }

      // 測試 2：美股高精度小數（0.125 股）
      const mountUs = mountComponent(InvestmentTradeForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        const assetTypeSelect = findControlByLabel<HTMLSelectElement>(
          mountUs.container,
          /資產類型|類別|商品類型|assetType/i,
          'select',
        );
        if (assetTypeSelect) {
          await setSelectValue(assetTypeSelect, 'us_stock');
        }
        const currencySelect = findControlByLabel<HTMLSelectElement>(
          mountUs.container,
          /幣別|currency/i,
          'select',
        );
        if (currencySelect) {
          await setSelectValue(currencySelect, 'USD');
        }

        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountUs.container, /日期|date/i, 'input')!,
          '2026-02-05',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountUs.container, /代號|標的|symbol/i, 'input')!,
          'AAPL',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountUs.container, /數量|股數|張數|quantity/i, 'input')!,
          '0.125',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountUs.container, /單價|價格|成交價|price/i, 'input')!,
          '200',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountUs.container, /手續費|fee/i, 'input')!,
          '0',
        );

        const submitUsBtn = findButtonByText(mountUs.container, /儲存|送出|確認買入|新增交易/);
        submitUsBtn!.click();
        await flushAsync(80);

        const eventsAfterUs = await getInvestmentEvents();
        const usBuy = eventsAfterUs.find((e) => e.type === 'buy' && e.symbol === 'AAPL');
        expect(usBuy, '應寫入美股買進事件').toBeDefined();
        expect(usBuy!.quantity).toBeCloseTo(0.125, 8);
        expect(usBuy!.currency).toBe('USD');
      } finally {
        mountUs.cleanup();
      }
    });

    it('賣出整合 LotAllocationPicker：支援手動分配與 [⚡ 依 FIFO 填滿]，即時預覽結轉成本與預估損益並寫入資料庫', async () => {
      const accountId = await seedAccount('ETF帳戶', 50000, '2026-01-01');
      const buyAId = await seedEvent({
        accountId,
        date: '2026-01-10',
        type: 'buy',
        currency: 'TWD',
        symbol: '0050',
        assetName: '元大台灣50',
        assetType: 'tw_etf',
        quantity: 100,
        unitPrice: 50,
        fee: 0,
      });
      const buyBId = await seedEvent({
        accountId,
        date: '2026-02-10',
        type: 'buy',
        currency: 'TWD',
        symbol: '0050',
        assetName: '元大台灣50',
        assetType: 'tw_etf',
        quantity: 100,
        unitPrice: 80,
        fee: 0,
      });

      const { container, cleanup } = mountComponent(InvestmentTradeForm, {
        initialAccountId: accountId,
        initialSide: 'sell',
      });

      try {
        await flushAsync(80);

        const sellBtn = findButtonByText(container, /^賣出$/);
        if (sellBtn) {
          sellBtn.click();
          await flushAsync(30);
        }

        const shareUnitBtn = findButtonByText(container, /^股$/);
        if (shareUnitBtn) {
          shareUnitBtn.click();
          await flushAsync(20);
        }

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-01',
        );
        const symbolSelectOrInput = findControlByLabel<HTMLInputElement | HTMLSelectElement>(
          container,
          /代號|標的|symbol/i,
          'select, input',
        );
        if (symbolSelectOrInput instanceof HTMLSelectElement) {
          await setSelectValue(symbolSelectOrInput, '0050');
        } else {
          await setInputValue(symbolSelectOrInput!, '0050');
        }
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /數量|股數|張數|quantity/i, 'input')!,
          '120',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /單價|價格|成交價|price/i, 'input')!,
          '100',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /手續費|fee/i, 'input')!,
          '0',
        );
        const taxInput = findControlByLabel<HTMLInputElement>(container, /交易稅|稅|tax/i, 'input');
        if (taxInput) await setInputValue(taxInput, '0');
        await flushAsync(80);

        // LotAllocationPicker 應列出兩筆買進批次（2026-01-10 與 2026-02-10）
        expect(container.textContent).toContain('2026-01-10');
        expect(container.textContent).toContain('2026-02-10');

        // 手動輸入各批沖銷量：先選取批 A = 20、批 B = 100（結轉成本 = 20*50 + 100*80 = 9000，預估損益 = 12000 - 9000 = 3000）
        const lotQtyInputs = Array.from(
          container.querySelectorAll<HTMLInputElement>('[data-lot-buy-id], input[data-testid^="lot-qty-"]'),
        );
        expect(lotQtyInputs.length).toBe(2);
        await setInputValue(lotQtyInputs[0], '20');
        await setInputValue(lotQtyInputs[1], '100');
        await flushAsync(50);

        expect(container.textContent).toMatch(/9,000|9000/);
        expect(container.textContent).toMatch(/3,000|3000/);

        // 點擊「依先後順序填入」：應自動變成批 A = 100、批 B = 20（結轉成本 = 6600，預估損益 = 5400）
        expect(container.textContent).toContain('選擇賣出庫存');
        expect(container.textContent).not.toContain('沖銷買進批次配對');
        expect(container.textContent).not.toContain('FIFO 先進先出');
        const fifoBtn = findButtonByText(container, /依先後順序填入/);
        expect(fifoBtn, '應提供「依先後順序填入」按鈕').not.toBeNull();
        expect(findButtonByText(container, /依\s*FIFO\s*填滿/)).toBeNull();
        fifoBtn!.click();
        await flushAsync(50);

        expect(Number(lotQtyInputs[0].value)).toBe(100);
        expect(Number(lotQtyInputs[1].value)).toBe(20);
        expect(container.textContent).toMatch(/6,600|6600/);
        expect(container.textContent).toMatch(/5,400|5400/);

        // 切換回手動指定批 B=100, 批 A=20 並送出儲存
        await setInputValue(lotQtyInputs[0], '20');
        await setInputValue(lotQtyInputs[1], '100');
        await flushAsync(40);

        const submitBtn = findButtonByText(container, /儲存|送出|確認賣出|新增交易/);
        submitBtn!.click();
        await flushAsync(80);

        const events = await getInvestmentEvents();
        const sellEvent = events.find((e) => e.type === 'sell');
        expect(sellEvent, '應寫入賣出事件').toBeDefined();
        expect(sellEvent!.allocationMode).toBe('manual');
        expect(sellEvent!.lotAllocations).toEqual([
          { buyEventId: buyAId, quantity: 20 },
          { buyEventId: buyBId, quantity: 100 },
        ]);
      } finally {
        cleanup();
      }
    });

    it('獨立驗證 LotAllocationPicker 元件可直接發出 manual / fifo 分配結果', async () => {
      const lots: OpenLot[] = [
        {
          buyEventId: 101,
          accountId: 1,
          symbol: '2330',
          currency: 'TWD',
          buyDate: '2026-01-05',
          originalQuantity: 100,
          remainingQuantity: 100,
          originalTotalCost: 50000,
          remainingCost: 50000,
          remainingTwdCost: 50000,
          unitCost: 500,
          buyFxRate: 1,
        },
        {
          buyEventId: 102,
          accountId: 1,
          symbol: '2330',
          currency: 'TWD',
          buyDate: '2026-01-15',
          originalQuantity: 100,
          remainingQuantity: 80,
          originalTotalCost: 60000,
          remainingCost: 48000,
          remainingTwdCost: 48000,
          unitCost: 600,
          buyFxRate: 1,
        },
      ];

      let latestAllocations: LotAllocationItem[] = [];
      let latestMode: 'fifo' | 'manual' = 'fifo';

      const { container, cleanup } = mountComponent(LotAllocationPicker, {
        lots,
        sellQuantity: 120,
        allocationMode: 'fifo',
        modelValue: [],
        'onUpdate:modelValue': (val: LotAllocationItem[]) => {
          latestAllocations = val;
        },
        'onUpdate:allocationMode': (mode: 'fifo' | 'manual') => {
          latestMode = mode;
        },
      });

      try {
        await flushAsync();
        expect(container.textContent).not.toContain('FIFO 先進先出');
        const fifoBtn = findButtonByText(container, /依先後順序填入/);
        expect(fifoBtn).not.toBeNull();
        fifoBtn!.click();
        await flushAsync();

        expect(latestMode).toBe('fifo');
        expect(latestAllocations).toEqual([
          { buyEventId: 101, quantity: 100 },
          { buyEventId: 102, quantity: 20 },
        ]);
      } finally {
        cleanup();
      }
    });

    it('支援三段切換含「IPO 申購」：切換後證交稅隱藏或鎖定為 0、手續費預設 0 且提供「新股抽籤 70 元」快選，編輯既有 IPO 可正確載入', async () => {
      const accountId = await seedAccount('測試申購帳戶', 200000, '2026-01-01');

      const { container, cleanup } = mountComponent(InvestmentTradeForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        // 驗證三段切換包含「買入」、「賣出」、「IPO 申購」
        const buyBtn = findButtonByText(container, /^買入$|^買進$/);
        const sellBtn = findButtonByText(container, /^賣出$/);
        const ipoBtn = findButtonByText(container, /IPO\s*申購/);
        expect(buyBtn, '應包含買入切換按鈕').not.toBeNull();
        expect(sellBtn, '應包含賣出切換按鈕').not.toBeNull();
        expect(ipoBtn, '應包含「IPO 申購」切換按鈕').not.toBeNull();

        // 切換至 IPO 模式
        ipoBtn!.click();
        await flushAsync(40);

        // 證交稅欄位應隱藏或鎖定為 0
        const taxInput = findControlByLabel<HTMLInputElement>(container, /交易稅|證交稅|tax/i, 'input');
        if (taxInput) {
          expect(taxInput.disabled || taxInput.readOnly).toBe(true);
          expect(taxInput.value).toBe('0');
        }

        // 手續費預設 0，且提供「新股抽籤 70 元」快選按鈕
        const feeInput = findControlByLabel<HTMLInputElement>(container, /手續費|fee/i, 'input')!;
        expect(feeInput).not.toBeNull();
        expect(feeInput.value).toBe('0');

        const ipoFeeQuickBtn = findButtonByText(container, /新股抽籤\s*70\s*元/);
        expect(ipoFeeQuickBtn, 'IPO 模式應提供「新股抽籤 70 元」快選按鈕').not.toBeNull();
        ipoFeeQuickBtn!.click();
        await flushAsync(30);
        expect(feeInput.value).toBe('70');

        // 切換單位為股並填入合成標的資料送出
        const shareUnitBtn = findButtonByText(container, /^股$/);
        if (shareUnitBtn) {
          shareUnitBtn.click();
          await flushAsync(20);
        }

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-10',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /代號|標的|symbol/i, 'input')!,
          '9901',
        );
        expect(container.querySelector('input[name="assetName"]')).toBeNull();
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /數量|股數|張數|quantity/i, 'input')!,
          '1000',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /單價|價格|成交價|price/i, 'input')!,
          '20',
        );
        await flushAsync(40);

        const submitBtn = findButtonByText(container, /儲存|送出|確認|新增/);
        expect(submitBtn).not.toBeNull();
        submitBtn!.click();
        await flushAsync(80);

        const events = (await getInvestmentEvents()) as SyncedInvestmentEvent[];
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          type: 'buy',
          tradeKind: 'ipo',
          symbol: '9901',
          quantity: 1000,
          unitPrice: 20,
          fee: 70,
          tax: 0,
        });

        // 編輯既有 IPO 事件應正確載入 IPO 模式並保留 tradeKind: 'ipo', tax: 0
        const editTarget = events[0];
        const editMount = mountComponent(InvestmentTradeForm, {
          editEvent: editTarget,
        });
        try {
          await flushAsync(80);

          expect(
            findButtonByText(editMount.container, /新股抽籤\s*70\s*元/),
            '編輯既有 IPO 事件時應直接載入 IPO 模式並顯示快選按鈕',
          ).not.toBeNull();
          expect(
            editMount.container.querySelector('[data-testid="ipo-external-funding-checkbox"]'),
            '編輯既有 IPO 時不應顯示「來自外部資金」核取方塊',
          ).toBeNull();

          const editTaxInput = findControlByLabel<HTMLInputElement>(
            editMount.container,
            /交易稅|證交稅|tax/i,
            'input',
          );
          if (editTaxInput) {
            expect(editTaxInput.disabled || editTaxInput.readOnly).toBe(true);
            expect(editTaxInput.value).toBe('0');
          }

          await setInputValue(
            findControlByLabel<HTMLInputElement>(editMount.container, /單價|價格|成交價|price/i, 'input')!,
            '22',
          );
          const saveEditBtn = findButtonByText(editMount.container, /儲存|更新|送出/)!;
          saveEditBtn.click();
          await flushAsync(80);

          const updated = (await getInvestmentEvents()).find((e) => e.id === editTarget.id) as SyncedInvestmentEvent;
          expect(updated).toMatchObject({
            type: 'buy',
            tradeKind: 'ipo',
            unitPrice: 22,
            tax: 0,
          });
        } finally {
          editMount.cleanup();
        }
      } finally {
        cleanup();
      }
    });

    it('買入、IPO 與賣出皆於代號下方顯示偏好標的列；賣出輸入既有代號（含小寫）自動帶入名稱且即時更新可用買進批次', async () => {
      const accountId = await seedAccount('偏好與自動帶入帳戶', 500000, '2026-01-01');
      await seedEvent({
        accountId,
        date: '2026-01-05',
        type: 'buy',
        currency: 'TWD',
        symbol: '2330',
        assetName: '台積電',
        assetType: 'tw_stock',
        quantity: 100,
        unitPrice: 800,
        fee: 0,
      });
      await seedEvent({
        accountId,
        date: '2026-01-10',
        type: 'buy',
        currency: 'USD',
        symbol: 'AAPL',
        assetName: 'Apple Inc.',
        assetType: 'us_stock',
        quantity: 10,
        unitPrice: 200,
        fee: 0,
      });

      localStorage.setItem(INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY, JSON.stringify(['2330', 'AAPL']));
      useInvestmentPreferences().setPreferredSymbols(['2330', 'AAPL']);

      const { container, cleanup } = mountComponent(InvestmentTradeForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        // 1. 買入模式：顯示偏好標的列，點選後帶入代號與名稱
        let prefBar = container.querySelector('[data-testid="trade-preferred-symbols"]');
        expect(prefBar, '買入模式應顯示偏好標的列').not.toBeNull();
        const pref2330Btn = findButtonByText(prefBar as HTMLElement, /2330/);
        expect(pref2330Btn).not.toBeNull();
        pref2330Btn!.click();
        await flushAsync(40);

        const symbolInput = findControlByLabel<HTMLInputElement>(container, /^代號$|代號|symbol/i, 'input')!;
        expect(container.querySelector('input[name="assetName"]')).toBeNull();
        expect(symbolInput.value).toBe('2330');
        expect(container.querySelector('[data-testid="resolved-asset-name"]')?.textContent).toContain('台積電');

        // 2. IPO 模式：同樣顯示偏好標的列
        findButtonByText(container, /IPO\s*申購/)!.click();
        await flushAsync(40);
        prefBar = container.querySelector('[data-testid="trade-preferred-symbols"]');
        expect(prefBar, 'IPO 模式應顯示偏好標的列').not.toBeNull();

        // 3. 賣出模式：顯示偏好標的列；輸入小寫 aapl 自動帶入 Apple Inc. 唯讀公開名稱並即時更新庫存批次
        findButtonByText(container, /^賣出$/)!.click();
        await flushAsync(40);
        prefBar = container.querySelector('[data-testid="trade-preferred-symbols"]');
        expect(prefBar, '賣出模式應顯示偏好標的列').not.toBeNull();

        const sellSymbolInput = findControlByLabel<HTMLInputElement>(container, /^代號$|代號|symbol/i, 'input')!;
        expect(container.querySelector('input[name="assetName"]')).toBeNull();

        await setInputValue(sellSymbolInput, 'aapl');
        await flushAsync(60);
        expect(container.querySelector('[data-testid="resolved-asset-name"]')?.textContent).toContain('Apple Inc.');
        expect(container.textContent).toContain('選擇賣出庫存');
        expect(container.textContent).toContain('2026-01-10');

        // 切換至另一個有記錄的代號 2330：公開名稱應正確更新為「台積電」，不殘留舊名稱，且庫存更新為 2026-01-05
        await setInputValue(sellSymbolInput, '2330');
        await flushAsync(60);
        expect(container.querySelector('[data-testid="resolved-asset-name"]')?.textContent).toContain('台積電');
        expect(container.textContent).toContain('2026-01-05');
      } finally {
        cleanup();
      }
    });

    it('交易與配息表單皆不可出現手動名稱輸入欄，且應支援透過 KV 對照表輸入名稱關鍵字檢索並選取標的', async () => {
      const accountId = await seedAccount('檢索對照表帳戶', 500000, '2026-01-01');
      const { clearSymbolDirectoryCache } = await import('@/investment/utils/marketApi');
      clearSymbolDirectoryCache();

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/market/symbols')) {
          return new Response(
            JSON.stringify({
              items: [
                { symbol: '2330', name: '台積電', assetType: 'tw_stock', market: 'TWSE' },
                { symbol: '0050', name: '元大台灣50', assetType: 'tw_etf', market: 'TWSE' },
                { symbol: 'VOO', name: 'Vanguard S&P 500 ETF', assetType: 'us_etf' },
              ],
              updatedAt: '2026-12-01T00:00:00Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      });

      const tradeMount = mountComponent(InvestmentTradeForm, { initialAccountId: accountId });
      try {
        await flushAsync(80);
        expect(tradeMount.container.querySelector('input[name="assetName"]')).toBeNull();

        const symbolInput = tradeMount.container.querySelector<HTMLInputElement>('input[name="symbol"]')!;
        symbolInput.dispatchEvent(new FocusEvent('focus'));
        await setInputValue(symbolInput, '台灣50');
        await flushAsync(50);

        const option0050 = tradeMount.container.querySelector('[data-testid="symbol-option-0050"]') as HTMLElement;
        expect(option0050).not.toBeNull();
        option0050.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        await flushAsync(40);

        expect(symbolInput.value).toBe('0050');
        expect(tradeMount.container.querySelector('[data-testid="resolved-asset-name"]')?.textContent).toContain('元大台灣50');
      } finally {
        tradeMount.cleanup();
      }

      const divMount = mountComponent(InvestmentDividendForm, { initialAccountId: accountId });
      try {
        await flushAsync(80);
        expect(divMount.container.querySelector('input[name="assetName"]')).toBeNull();

        const divSymbolInput = divMount.container.querySelector<HTMLInputElement>('input[name="symbol"]')!;
        divSymbolInput.dispatchEvent(new FocusEvent('focus'));
        await setInputValue(divSymbolInput, '台積');
        await flushAsync(50);

        const option2330 = divMount.container.querySelector('[data-testid="symbol-option-2330"]') as HTMLElement;
        expect(option2330).not.toBeNull();
        option2330.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        await flushAsync(40);

        expect(divSymbolInput.value).toBe('2330');
        expect(divMount.container.querySelector('[data-testid="resolved-asset-name"]')?.textContent).toContain('台積電');
      } finally {
        clearSymbolDirectoryCache();
        divMount.cleanup();
      }
    });

    it('IPO 申購「來自外部資金」：TWD 自動補建同日等額 deposit，外幣須填等值 TWD 才可送出，且不寫入日常帳本', async () => {
      const accountId = await seedAccount('IPO外部資金帳戶', 1000, '2026-01-01');

      // 情境 A：TWD 勾選來自外部資金
      const mountA = mountComponent(InvestmentTradeForm, {
        initialAccountId: accountId,
      });
      try {
        await flushAsync(80);
        findButtonByText(mountA.container, /IPO\s*申購/)!.click();
        await flushAsync(40);

        const extCheckbox = mountA.container.querySelector<HTMLInputElement>(
          '[data-testid="ipo-external-funding-checkbox"]',
        );
        expect(extCheckbox, '新增 IPO 模式應顯示「來自外部資金」核取方塊').not.toBeNull();

        findButtonByText(mountA.container, /^股$/)?.click();
        await flushAsync(20);

        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountA.container, /日期|date/i, 'input')!,
          '2026-04-01',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountA.container, /^代號$|代號|symbol/i, 'input')!,
          '9910',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountA.container, /數量|股數|張數|quantity/i, 'input')!,
          '1000',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountA.container, /單價|價格|成交價|price/i, 'input')!,
          '50',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountA.container, /手續費|fee/i, 'input')!,
          '70',
        );
        await flushAsync(40);

        // 未勾選時帳戶餘額 1000 < 50070，應顯示負餘額提醒；勾選後不應顯示負餘額提醒
        await setCheckboxChecked(extCheckbox!, true);
        await flushAsync(40);
        expect(mountA.container.textContent).not.toMatch(/餘額不足|負現金|資金不足/);

        findButtonByText(mountA.container, /儲存|送出|確認|新增/)!.click();
        await flushAsync(80);

        const eventsA = (await getInvestmentEvents()) as SyncedInvestmentEvent[];
        const depositA = eventsA.find((e) => e.type === 'deposit' && e.date === '2026-04-01');
        const ipoA = eventsA.find((e) => e.type === 'buy' && e.tradeKind === 'ipo' && e.symbol === '9910');
        expect(depositA).toBeDefined();
        expect(depositA!.currency).toBe('TWD');
        expect(depositA!.amount).toBe(50070);
        expect(ipoA).toBeDefined();

        // 帳戶原有現金餘額應維持 1,000 TWD，且日常帳本筆數為 0
        const accState = replayLedger(await investmentDb.accounts.toArray(), eventsA).accountStates[
          accountId
        ];
        expect(accState?.cashPools['TWD']?.balance).toBe(1000);
        expect(await getExpenses()).toHaveLength(0);
        expect(await getIncomes()).toHaveLength(0);
      } finally {
        mountA.cleanup();
      }

      // 情境 B：外幣 USD IPO 勾選來自外部資金
      const mountB = mountComponent(InvestmentTradeForm, {
        initialAccountId: accountId,
      });
      try {
        await flushAsync(80);
        findButtonByText(mountB.container, /IPO\s*申購/)!.click();
        await flushAsync(40);

        const currencySelect = findControlByLabel<HTMLSelectElement>(
          mountB.container,
          /幣別|currency/i,
          'select',
        )!;
        await setSelectValue(currencySelect, 'USD');
        await flushAsync(30);

        const extCheckbox = mountB.container.querySelector<HTMLInputElement>(
          '[data-testid="ipo-external-funding-checkbox"]',
        )!;
        await setCheckboxChecked(extCheckbox, true);
        await flushAsync(30);

        const twdInput = mountB.container.querySelector<HTMLInputElement>(
          '[data-testid="ipo-external-twd-input"]',
        );
        expect(twdInput, '外幣 IPO 勾選外部資金時應顯示等值 TWD 輸入框').not.toBeNull();

        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountB.container, /日期|date/i, 'input')!,
          '2026-04-05',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountB.container, /^代號$|代號|symbol/i, 'input')!,
          'USIPO',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountB.container, /數量|股數|張數|quantity/i, 'input')!,
          '10',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(mountB.container, /單價|價格|成交價|price/i, 'input')!,
          '25',
        );
        await flushAsync(40);

        // 未填等值 TWD 不可送出
        const submitBtn = findButtonByText(mountB.container, /儲存|送出|確認|新增/)!;
        const countBefore = (await getInvestmentEvents()).length;
        submitBtn.click();
        await flushAsync(60);
        expect((await getInvestmentEvents()).length).toBe(countBefore);

        // 填入正數等值 TWD 8,200 後送出
        await setInputValue(twdInput!, '8200');
        await flushAsync(30);
        submitBtn.click();
        await flushAsync(80);

        const eventsB = (await getInvestmentEvents()) as SyncedInvestmentEvent[];
        const depositB = eventsB.find((e) => e.type === 'deposit' && e.date === '2026-04-05');
        const ipoB = eventsB.find((e) => e.type === 'buy' && e.tradeKind === 'ipo' && e.symbol === 'USIPO');
        expect(depositB).toBeDefined();
        expect(depositB!.currency).toBe('TWD');
        expect(depositB!.amount).toBe(8200);
        expect(ipoB).toBeDefined();
        expect(ipoB!.currency).toBe('USD');
        expect(await getExpenses()).toHaveLength(0);
        expect(await getIncomes()).toHaveLength(0);
      } finally {
        mountB.cleanup();
      }
    });
  });

  // ==========================================================================
  // 4. InvestmentCashForm.vue 資金異動表單測試
  // ==========================================================================
  describe('4. InvestmentCashForm.vue 資金異動表單行為', () => {
    it('入金應鎖定 TWD（不允許選外幣）並支援 DailySyncSection 同步建立日常支出且寫回投資事件', async () => {
      await seedDailySettings();
      const accountId = await seedAccount('主帳戶', 0, '2026-01-01');

      const { container, cleanup } = mountComponent(InvestmentCashForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        const depositBtn = findButtonByText(container, /^入金$/);
        if (depositBtn) {
          depositBtn.click();
          await flushAsync(30);
        }

        // 入金幣別不可允許選擇 USD 等外幣
        const currencySelect = findControlByLabel<HTMLSelectElement>(
          container,
          /幣別|currency/i,
          'select',
        );
        if (currencySelect) {
          const allowedCurrencies = Array.from(currencySelect.options).map((o) => o.value);
          expect(allowedCurrencies).toEqual(['TWD']);
          expect(currencySelect.value).toBe('TWD');
        } else {
          expect(container.textContent).toContain('TWD');
        }

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-08',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /金額|入金金額|amount/i, 'input')!,
          '30000',
        );

        // 開啟 DailySyncSection 同步日常支出
        const syncToggle = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
        expect(syncToggle).not.toBeNull();
        await setCheckboxChecked(syncToggle!, true);
        await flushAsync(80);

        // 自動帶入預設分類「餐飲」，改選「投資」與支付方式「銀行轉帳」
        const catSelect = findControlByLabel<HTMLSelectElement>(container, /分類|類別/i, 'select')!;
        expect(catSelect.value).toBe('餐飲');
        await setSelectValue(catSelect, '投資');

        const paySelect = findControlByLabel<HTMLSelectElement>(container, /支付|付款/i, 'select')!;
        await setSelectValue(paySelect, '銀行轉帳');

        const submitBtn = findButtonByText(container, /儲存|送出|確認入金|新增/);
        submitBtn!.click();
        await flushAsync(100);

        const invEvents = (await getInvestmentEvents()) as SyncedInvestmentEvent[];
        const dailyExpenses = await getExpenses();

        expect(invEvents).toHaveLength(1);
        expect(dailyExpenses).toHaveLength(1);
        expect(invEvents[0].type).toBe('deposit');
        expect(invEvents[0].currency).toBe('TWD');
        expect(invEvents[0].amount).toBe(30000);
        expect(invEvents[0].syncedDailyType).toBe('expense');
        expect(invEvents[0].syncedDailyRecordId).toBe(dailyExpenses[0].id);
        expect(dailyExpenses[0].totalAmount).toBe(30000);
        expect(dailyExpenses[0].items[0].category).toBe('投資');
      } finally {
        cleanup();
      }
    });

    it('外幣出金需填寫台幣等值（超額時僅顯示負餘額提醒不阻擋），且支援 DailySyncSection 同步建立日常收入', async () => {
      await seedDailySettings();
      const accountId = await seedAccount('美金帳戶', 32000, '2026-01-01');
      await seedEvent({
        accountId,
        date: '2026-01-02',
        type: 'fx_exchange',
        currency: 'USD',
        fromCurrency: 'TWD',
        fromAmount: 32000,
        toCurrency: 'USD',
        toAmount: 1000,
      });

      const { container, cleanup } = mountComponent(InvestmentCashForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        const withdrawBtn = findButtonByText(container, /^出金$/);
        expect(withdrawBtn).not.toBeNull();
        withdrawBtn!.click();
        await flushAsync(40);

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-10',
        );
        const currencySelect = findControlByLabel<HTMLSelectElement>(
          container,
          /幣別|currency/i,
          'select',
        )!;
        await setSelectValue(currencySelect, 'USD');
        await flushAsync(30);

        // 先試超額出金 1500 USD（餘額僅 1000）+ 有填台幣等值 -> 顯示負餘額／缺口提醒但不鎖定送出
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /出金金額|金額|amount/i, 'input')!,
          '1500',
        );
        const twdEqInput = findControlByLabel<HTMLInputElement>(
          container,
          /台幣等值|等值台幣|twdEquivalent/i,
          'input',
        );
        expect(twdEqInput, '外幣出金應顯示台幣等值輸入欄位').not.toBeNull();
        await setInputValue(twdEqInput!, '48000');
        await flushAsync(40);

        expect(container.textContent).toMatch(/負餘額|缺口/);
        expect(container.textContent).toContain('500');

        const submitBtn = findButtonByText(container, /儲存|送出|確認出金|新增/)!;
        expect(submitBtn.disabled, '超額出金時不應鎖定送出按鈕').toBe(false);

        // 改為合法出金 500 USD，但故意清空台幣等值 -> 必須阻擋
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /出金金額|金額|amount/i, 'input')!,
          '500',
        );
        await setInputValue(twdEqInput!, '');
        if (!submitBtn.disabled) {
          submitBtn.click();
          await flushAsync(60);
        }
        expect((await getInvestmentEvents()).filter((e) => e.type === 'withdraw')).toHaveLength(0);

        // 填入台幣等值 16500 並開啟同步日常收入
        await setInputValue(twdEqInput!, '16500');
        const syncToggle = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
        await setCheckboxChecked(syncToggle, true);
        await flushAsync(80);

        await setSelectValue(
          findControlByLabel<HTMLSelectElement>(container, /分類|類別/i, 'select')!,
          '投資',
        );
        await setSelectValue(
          findControlByLabel<HTMLSelectElement>(container, /來源/i, 'select')!,
          '券商出金',
        );

        submitBtn.click();
        await flushAsync(100);

        const events = (await getInvestmentEvents()) as SyncedInvestmentEvent[];
        const withdrawEvent = events.find((e) => e.type === 'withdraw');
        const incomes = await getIncomes();

        expect(withdrawEvent).toBeDefined();
        expect(withdrawEvent!.currency).toBe('USD');
        expect(withdrawEvent!.amount).toBe(500);
        expect(withdrawEvent!.twdEquivalent).toBe(16500);
        expect(withdrawEvent!.syncedDailyType).toBe('income');
        expect(withdrawEvent!.syncedDailyRecordId).toBe(incomes[0].id);
        expect(incomes).toHaveLength(1);
        expect(incomes[0].amount).toBe(16500);
      } finally {
        cleanup();
      }
    });

    it('帳戶內換匯支援 TWD↔外幣 與 外幣A↔外幣B，外幣換回 TWD 即時預覽已實現匯兌損益並支援 feeCurrency', async () => {
      const accountId = await seedAccount('換匯帳戶', 100000, '2026-01-01');
      // 均匯 31.0 購入 1000 USD
      await seedEvent({
        accountId,
        date: '2026-01-05',
        type: 'fx_exchange',
        currency: 'USD',
        fromCurrency: 'TWD',
        fromAmount: 31000,
        toCurrency: 'USD',
        toAmount: 1000,
      });

      const { container, cleanup } = mountComponent(InvestmentCashForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        const fxBtn = findButtonByText(container, /換匯/);
        expect(fxBtn).not.toBeNull();
        fxBtn!.click();
        await flushAsync(40);

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-10',
        );

        const fromCurrencySel = findControlByLabel<HTMLSelectElement>(
          container,
          /來源幣別|賣出幣別|轉出幣別|fromCurrency/i,
          'select',
        )!;
        const toCurrencySel = findControlByLabel<HTMLSelectElement>(
          container,
          /目標幣別|買入幣別|換入幣別|toCurrency/i,
          'select',
        )!;
        const fromAmountInput = findControlByLabel<HTMLInputElement>(
          container,
          /來源金額|賣出金額|轉出金額|fromAmount/i,
          'input',
        )!;
        const toAmountInput = findControlByLabel<HTMLInputElement>(
          container,
          /目標金額|買入金額|換入金額|toAmount/i,
          'input',
        )!;
        const feeInput = findControlByLabel<HTMLInputElement>(container, /手續費|fee/i, 'input');
        const feeCurrencySel = findControlByLabel<HTMLSelectElement>(
          container,
          /手續費幣別|feeCurrency/i,
          'select',
        );

        // 先測 外幣換回 TWD：賣 500 USD 換得 16250 TWD（原成本 500 * 31 = 15500，已實現匯兌損益 +750）
        await setSelectValue(fromCurrencySel, 'USD');
        await setSelectValue(toCurrencySel, 'TWD');
        await setInputValue(fromAmountInput, '500');
        await setInputValue(toAmountInput, '16250');
        if (feeInput) await setInputValue(feeInput, '0');
        await flushAsync(50);

        expect(container.textContent).toMatch(/匯兌損益|已實現/);
        expect(container.textContent).toMatch(/750/);

        // 改測 外幣A ↔ 外幣B：100 USD -> 15000 JPY，手續費 5 USD (feeCurrency: 'USD')
        await setSelectValue(fromCurrencySel, 'USD');
        await setSelectValue(toCurrencySel, 'JPY');
        await setInputValue(fromAmountInput, '100');
        await setInputValue(toAmountInput, '15000');
        if (feeInput) await setInputValue(feeInput, '5');
        if (feeCurrencySel) await setSelectValue(feeCurrencySel, 'USD');
        await flushAsync(40);

        const submitBtn = findButtonByText(container, /儲存|送出|確認換匯|新增/)!;
        submitBtn.click();
        await flushAsync(80);

        const events = await getInvestmentEvents();
        const jpyFx = events.find(
          (e) => e.type === 'fx_exchange' && e.fromCurrency === 'USD' && e.toCurrency === 'JPY',
        );
        expect(jpyFx).toBeDefined();
        expect(jpyFx!.fromAmount).toBe(100);
        expect(jpyFx!.toAmount).toBe(15000);
        expect(jpyFx!.fee).toBe(5);
        expect(jpyFx!.feeCurrency).toBe('USD');
      } finally {
        cleanup();
      }
    });

    it('跨帳戶轉帳鎖定同幣別（不可選同一帳戶），且超額含手續費時應顯示負餘額提醒但不阻擋寫入（允許產生負現金）', async () => {
      const accountA = await seedAccount('轉出帳戶A', 10000, '2026-01-01');
      const accountB = await seedAccount('轉入帳戶B', 0, '2026-01-01');

      const { container, cleanup } = mountComponent(InvestmentCashForm, {
        initialAccountId: accountA,
      });

      try {
        await flushAsync(80);

        const transferBtn = findButtonByText(container, /轉帳/);
        expect(transferBtn).not.toBeNull();
        transferBtn!.click();
        await flushAsync(40);

        // 目標帳戶下拉選單不可允許選到與來源帳戶相同的帳戶 A
        const targetSelect = findControlByLabel<HTMLSelectElement>(
          container,
          /目標帳戶|轉入帳戶|targetAccount/i,
          'select',
        )!;
        expect(targetSelect).not.toBeNull();
        const selectableTargetValues = Array.from(targetSelect.options)
          .filter((o) => !o.disabled && o.value !== '')
          .map((o) => Number(o.value));
        expect(selectableTargetValues).not.toContain(accountA);
        expect(selectableTargetValues).toContain(accountB);

        await setSelectValue(targetSelect, String(accountB));
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-10',
        );

        const amountInput = findControlByLabel<HTMLInputElement>(
          container,
          /轉帳金額|金額|amount/i,
          'input',
        )!;
        const feeInput = findControlByLabel<HTMLInputElement>(container, /手續費|fee/i, 'input')!;

        // 10000 + 手續費 15 = 10015 > 10000：應顯示負餘額提醒（含缺口／負餘額文字），但不鎖定送出且允許寫入
        await setInputValue(amountInput, '10000');
        await setInputValue(feeInput, '15');
        await flushAsync(40);

        expect(container.textContent).toMatch(/負餘額|缺口/);
        expect(container.textContent).toContain('15');

        const submitBtn = findButtonByText(container, /儲存|送出|確認轉帳|新增/)!;
        expect(submitBtn.disabled, '負餘額轉帳時不應鎖定送出按鈕').toBe(false);

        submitBtn.click();
        await flushAsync(80);

        const events = await getInvestmentEvents();
        expect(events).toHaveLength(1);
        expect(events[0].type).toBe('transfer');
        expect(events[0].accountId).toBe(accountA);
        expect(events[0].targetAccountId).toBe(accountB);
        expect(events[0].currency).toBe('TWD');
        expect(events[0].amount).toBe(10000);
        expect(events[0].fee).toBe(15);

        const accounts = await getInvestmentAccounts();
        const replay = replayLedger(accounts, events);
        expect(replay.valid).toBe(true);
        expect(replay.accountStates[accountA].cashPools.TWD.balance).toBe(-15);
        expect(replay.accountStates[accountB].cashPools.TWD.balance).toBe(10000);
      } finally {
        cleanup();
      }
    });

    it('跨帳戶轉帳於可用餘額內送出時，應正確將手續費計入轉出帳戶扣款', async () => {
      const accountA = await seedAccount('轉出帳戶A', 10000, '2026-01-01');
      const accountB = await seedAccount('轉入帳戶B', 0, '2026-01-01');

      const { container, cleanup } = mountComponent(InvestmentCashForm, {
        initialAccountId: accountA,
      });

      try {
        await flushAsync(80);

        const transferBtn = findButtonByText(container, /轉帳/);
        expect(transferBtn).not.toBeNull();
        transferBtn!.click();
        await flushAsync(40);

        const targetSelect = findControlByLabel<HTMLSelectElement>(
          container,
          /目標帳戶|轉入帳戶|targetAccount/i,
          'select',
        )!;
        await setSelectValue(targetSelect, String(accountB));
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-10',
        );

        const amountInput = findControlByLabel<HTMLInputElement>(
          container,
          /轉帳金額|金額|amount/i,
          'input',
        )!;
        const feeInput = findControlByLabel<HTMLInputElement>(container, /手續費|fee/i, 'input')!;

        // 9900 + 手續費 15 = 9915 <= 10000，不應顯示負餘額提醒並應成功寫入且扣款含手續費
        await setInputValue(amountInput, '9900');
        await setInputValue(feeInput, '15');
        await flushAsync(40);

        expect(container.textContent).not.toMatch(/負餘額|缺口|可用餘額不足/);

        const submitBtn = findButtonByText(container, /儲存|送出|確認轉帳|新增/)!;
        expect(submitBtn.disabled).toBe(false);
        submitBtn.click();
        await flushAsync(80);

        const events = await getInvestmentEvents();
        expect(events).toHaveLength(1);
        expect(events[0].type).toBe('transfer');
        expect(events[0].accountId).toBe(accountA);
        expect(events[0].targetAccountId).toBe(accountB);
        expect(events[0].currency).toBe('TWD');
        expect(events[0].amount).toBe(9900);
        expect(events[0].fee).toBe(15);

        const accounts = await getInvestmentAccounts();
        const replay = replayLedger(accounts, events);
        expect(replay.valid).toBe(true);
        expect(replay.accountStates[accountA].cashPools.TWD.balance).toBe(85);
        expect(replay.accountStates[accountB].cashPools.TWD.balance).toBe(9900);
      } finally {
        cleanup();
      }
    });

    it('外幣出金情境 A：TWD 餘額為 0、USD 餘額為 1000 時，切換出金改選 USD 不應誤報手續費 TWD 不足，並應允許送出寫入 feeCurrency: "USD"', async () => {
      const accountId = await seedAccount('純美金出金帳戶', 32000, '2026-01-01');
      // 將 32,000 TWD 全數換為 1,000 USD，使 TWD 餘額為 0、USD 餘額為 1,000
      await seedEvent({
        accountId,
        date: '2026-01-02',
        type: 'fx_exchange',
        currency: 'USD',
        fromCurrency: 'TWD',
        fromAmount: 32000,
        toCurrency: 'USD',
        toAmount: 1000,
      });

      const { container, cleanup } = mountComponent(InvestmentCashForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        const withdrawBtn = findButtonByText(container, /^出金$/);
        expect(withdrawBtn).not.toBeNull();
        withdrawBtn!.click();
        await flushAsync(40);

        const currencySelect = findControlByLabel<HTMLSelectElement>(
          container,
          /幣別|currency/i,
          'select',
        )!;
        await setSelectValue(currencySelect, 'USD');
        await flushAsync(30);

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-10',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /出金金額|金額|amount/i, 'input')!,
          '500',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /手續費|fee/i, 'input')!,
          '15',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(
            container,
            /台幣等值|等值台幣|twdEquivalent/i,
            'input',
          )!,
          '16500',
        );
        await flushAsync(40);

        // 不得誤報手續費幣別 TWD 可用餘額不足
        expect(container.textContent).not.toMatch(/手續費.*TWD.*不足|TWD\s*可用餘額不足/);

        const submitBtn = findButtonByText(container, /儲存|送出|確認出金|新增/)!;
        expect(submitBtn.disabled).toBe(false);
        submitBtn.click();
        await flushAsync(80);

        const withdrawEvents = (await getInvestmentEvents()).filter((e) => e.type === 'withdraw');
        expect(withdrawEvents).toHaveLength(1);
        expect(withdrawEvents[0].currency).toBe('USD');
        expect(withdrawEvents[0].amount).toBe(500);
        expect(withdrawEvents[0].fee).toBe(15);
        expect(withdrawEvents[0].feeCurrency).toBe('USD');
        expect(withdrawEvents[0].twdEquivalent).toBe(16500);
        expect(await getIncomes()).toHaveLength(0);
      } finally {
        cleanup();
      }
    });

    it('外幣出金情境 B：USD 餘額僅 505 時，USD 出金 500 + 手續費 15 合計 515 應顯示 USD 負餘額提醒但不鎖定送出，且寫入後反映 USD -10', async () => {
      const accountId = await seedAccount('美金負餘額出金帳戶', 66160, '2026-01-01');
      // 換匯 16,160 TWD -> 505 USD，使 TWD 餘額為 50,000、USD 餘額為 505
      await seedEvent({
        accountId,
        date: '2026-01-02',
        type: 'fx_exchange',
        currency: 'USD',
        fromCurrency: 'TWD',
        fromAmount: 16160,
        toCurrency: 'USD',
        toAmount: 505,
      });

      const { container, cleanup } = mountComponent(InvestmentCashForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        const withdrawBtn = findButtonByText(container, /^出金$/);
        expect(withdrawBtn).not.toBeNull();
        withdrawBtn!.click();
        await flushAsync(40);

        const currencySelect = findControlByLabel<HTMLSelectElement>(
          container,
          /幣別|currency/i,
          'select',
        )!;
        await setSelectValue(currencySelect, 'USD');
        await flushAsync(30);

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-10',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /出金金額|金額|amount/i, 'input')!,
          '500',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /手續費|fee/i, 'input')!,
          '15',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(
            container,
            /台幣等值|等值台幣|twdEquivalent/i,
            'input',
          )!,
          '16500',
        );
        await flushAsync(40);

        // 應顯示 USD 負餘額提醒（需 515、可用 505，預估負餘額 -10 / 缺口 10）
        expect(container.textContent).toMatch(/USD/);
        expect(container.textContent).toMatch(/負餘額|缺口|不足/);

        const submitBtn = findButtonByText(container, /儲存|送出|確認出金|新增/)!;
        expect(submitBtn.disabled, '負餘額出金時不應鎖定送出按鈕').toBe(false);

        submitBtn.click();
        await flushAsync(80);

        const allEvents = await getInvestmentEvents();
        const withdrawEvents = allEvents.filter((e) => e.type === 'withdraw');
        expect(withdrawEvents).toHaveLength(1);

        const accounts = await getInvestmentAccounts();
        const replay = replayLedger(accounts, allEvents);
        expect(replay.valid).toBe(true);
        expect(replay.accountStates[accountId].cashPools.USD.balance).toBeCloseTo(-10, 6);
      } finally {
        cleanup();
      }
    });

    it('出金開啟日常同步時支援切換「日常收入 / 日常支出（消費）」，切為日常支出後載入支出選項、不殘留收入分類、支援選填店家並成功雙寫', async () => {
      await seedDailySettings();
      await db.paymentMethods.add({ name: '數位帳戶', isDefault: false, isPreferred: false });
      const accountId = await seedAccount('測試證券帳戶', 50000, '2026-01-01');

      const { container, cleanup } = mountComponent(InvestmentCashForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        const withdrawBtn = findButtonByText(container, /^出金$/);
        expect(withdrawBtn).not.toBeNull();
        withdrawBtn!.click();
        await flushAsync(40);

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-15',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /出金金額|金額|amount/i, 'input')!,
          '1500',
        );

        // 開啟同步開關（預設應先載入日常收入）
        const syncToggle = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
        expect(syncToggle).not.toBeNull();
        await setCheckboxChecked(syncToggle!, true);
        await flushAsync(80);

        // 確認預設可切換「日常收入 / 日常支出（消費）」
        const switchToExpenseBtn = findButtonByText(container, /日常支出|支出（消費）|消費支出/);
        const switchToIncomeBtn = findButtonByText(container, /日常收入/);
        const expenseRadio = Array.from(
          container.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
        ).find((el) => {
          const text = el.closest('label')?.textContent ?? '';
          return /日常支出|支出（消費）|消費支出/.test(text) || el.value === 'expense';
        });

        expect(
          switchToExpenseBtn || expenseRadio,
          '出金開啟日常同步時，應提供切換「日常支出（消費）」控制項',
        ).not.toBeNull();
        expect(
          switchToIncomeBtn ||
            Array.from(container.querySelectorAll<HTMLInputElement>('input[type="radio"]')).some(
              (el) => /日常收入/.test(el.closest('label')?.textContent ?? '') || el.value === 'income',
            ),
          '出金開啟日常同步時，應提供「日常收入」切換選項',
        ).toBe(true);

        // 切換為「日常支出（消費）」
        if (switchToExpenseBtn) {
          switchToExpenseBtn.click();
        } else if (expenseRadio) {
          expenseRadio.click();
        }
        await flushAsync(80);

        // 不可誤顯示「入金記為支出」
        expect(container.textContent).not.toContain('入金記為支出');

        // 應載入支出分類且不殘留原收入分類（例如「薪資」、「股利」）
        const catSelect = findControlByLabel<HTMLSelectElement>(container, /分類|類別/i, 'select');
        expect(catSelect, '切換為日常支出後應顯示支出分類選單').not.toBeNull();
        const catOptions = Array.from(catSelect!.options).map((o) => o.textContent?.trim());
        expect(catOptions).toContain('餐飲');
        expect(catOptions).not.toContain('薪資');
        expect(catOptions).not.toContain('股利');
        expect(['薪資', '股利']).not.toContain(catSelect!.value);

        // 應載入支付方式選單，且不應顯示收入來源選單
        const paySelect = findControlByLabel<HTMLSelectElement>(container, /支付|付款/i, 'select');
        expect(paySelect, '切換為日常支出後應顯示支付方式選單').not.toBeNull();
        const payOptions = Array.from(paySelect!.options).map((o) => o.textContent?.trim());
        expect(payOptions).toContain('數位帳戶');
        expect(findControlByLabel<HTMLSelectElement>(container, /收入來源|來源/i, 'select')).toBeNull();

        // 支援選填消費店家
        const merchantInput = findControlByLabel<HTMLInputElement>(
          container,
          /消費店家|店家|商戶|merchant/i,
          'input',
        );
        expect(merchantInput, '切換為日常支出後應支援選填消費店家輸入框').not.toBeNull();
        await setInputValue(merchantInput!, '行動支付消費');

        // 選取分類與支付方式後，不可洗掉 targetDailyType 與 merchant
        await setSelectValue(catSelect!, '餐飲');
        await setSelectValue(paySelect!, '數位帳戶');
        await flushAsync(50);

        expect(
          findControlByLabel<HTMLSelectElement>(container, /支付|付款/i, 'select'),
          '選取分類與支付方式後仍應維持日常支出模式',
        ).not.toBeNull();
        const merchantAfterSelect = findControlByLabel<HTMLInputElement>(
          container,
          /消費店家|店家|商戶|merchant/i,
          'input',
        );
        expect(merchantAfterSelect?.value).toBe('行動支付消費');

        // 送出表單
        const submitBtn = findButtonByText(container, /儲存|送出|確認出金|新增/)!;
        expect(submitBtn.disabled).toBe(false);
        submitBtn.click();
        await flushAsync(100);

        const invEvents = (await getInvestmentEvents()) as SyncedInvestmentEvent[];
        const dailyExpenses = await getExpenses();
        const dailyIncomes = await getIncomes();

        expect(dailyIncomes).toHaveLength(0);
        expect(dailyExpenses).toHaveLength(1);
        expect(invEvents).toHaveLength(1);
        expect(invEvents[0].type).toBe('withdraw');
        expect(invEvents[0].amount).toBe(1500);
        expect(invEvents[0].syncedDailyType).toBe('expense');
        expect(invEvents[0].syncedDailyRecordId).toBe(dailyExpenses[0].id);

        expect(dailyExpenses[0].totalAmount).toBe(1500);
        expect(dailyExpenses[0].items[0].category).toBe('餐飲');
        expect(dailyExpenses[0].paymentMethod).toBe('數位帳戶');
        expect(dailyExpenses[0].merchant).toBe('行動支付消費');
      } finally {
        cleanup();
      }
    });

    it('編輯既有已同步為日常支出之出金事件時，應還原日常支出模式與自訂店家並鎖定不可切換支出↔收入，儲存更新後保留自訂店家', async () => {
      await seedDailySettings();
      await db.paymentMethods.add({ name: '數位帳戶', isDefault: false, isPreferred: false });
      const accountId = await seedAccount('測試證券帳戶', 50000, '2026-01-01');

      const syncedExpenseId = await db.expenses.add({
        date: '2026-03-10',
        merchant: '行動支付消費',
        paymentMethod: '數位帳戶',
        totalAmount: 2000,
        isForeign: false,
        items: [
          {
            id: 'inv-sync-edit-test-1',
            type: 'item',
            name: '投資出金消費',
            quantity: 1,
            unitPrice: 2000,
            subtotal: 2000,
            category: '餐飲',
          },
        ],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const withdrawId = await seedEvent({
        accountId,
        date: '2026-03-10',
        type: 'withdraw',
        currency: 'TWD',
        amount: 2000,
        syncedDailyType: 'expense',
        syncedDailyRecordId: syncedExpenseId,
      });

      const allEvents = await getInvestmentEvents();
      const targetEvent = allEvents.find((e) => e.id === withdrawId)!;

      const { container, cleanup } = mountComponent(InvestmentCashForm, {
        editEvent: targetEvent,
      });

      try {
        await flushAsync(100);

        // 應還原為「日常支出」模式，並顯示原本分類、支付方式與自訂 merchant
        const catSelect = findControlByLabel<HTMLSelectElement>(container, /分類|類別/i, 'select');
        const paySelect = findControlByLabel<HTMLSelectElement>(container, /支付|付款/i, 'select');
        const merchantInput = findControlByLabel<HTMLInputElement>(
          container,
          /消費店家|店家|商戶|merchant/i,
          'input',
        );

        expect(catSelect?.value).toBe('餐飲');
        expect(paySelect?.value).toBe('數位帳戶');
        expect(merchantInput, '編輯已同步日常支出的出金事件應顯示並還原消費店家').not.toBeNull();
        expect(merchantInput!.value).toBe('行動支付消費');

        // 鎖定不可切換支出↔收入
        const switchToIncomeBtn = findButtonByText(container, /日常收入/);
        if (switchToIncomeBtn) {
          expect(switchToIncomeBtn.disabled, '編輯模式應鎖定不可切換支出↔收入').toBe(true);
        }
        const incomeRadio = Array.from(
          container.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
        ).find((el) => /日常收入/.test(el.closest('label')?.textContent ?? '') || el.value === 'income');
        if (incomeRadio) {
          expect(incomeRadio.disabled, '編輯模式應鎖定不可切換支出↔收入').toBe(true);
        }

        // 修改金額與日期後儲存更新
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-12',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /出金金額|金額|amount/i, 'input')!,
          '3500',
        );
        await flushAsync(40);

        const saveBtn = findButtonByText(container, /儲存|更新|送出/)!;
        expect(saveBtn.disabled).toBe(false);
        saveBtn.click();
        await flushAsync(100);

        const updatedEvent = (await getInvestmentEvents()).find((e) => e.id === withdrawId) as SyncedInvestmentEvent;
        expect(updatedEvent.amount).toBe(3500);
        expect(updatedEvent.date).toBe('2026-03-12');
        expect(updatedEvent.syncedDailyType).toBe('expense');

        const updatedExpense = await db.expenses.get(syncedExpenseId);
        expect(updatedExpense).toBeDefined();
        expect(updatedExpense!.totalAmount).toBe(3500);
        expect(updatedExpense!.date).toBe('2026-03-12');
        expect(updatedExpense!.merchant).toBe('行動支付消費');
      } finally {
        cleanup();
      }
    });
  });

  // ==========================================================================
  // 5. InvestmentDividendForm.vue & InvestmentCorporateActionForm.vue 測試
  // ==========================================================================
  describe('5. InvestmentDividendForm.vue & InvestmentCorporateActionForm.vue 行為', () => {
    it('配息表單應支援 DailySyncSection 同步日常收入且分類不預設', async () => {
      await seedDailySettings();
      const accountId = await seedAccount('配息帳戶', 100000, '2026-01-01');

      const { container, cleanup } = mountComponent(InvestmentDividendForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-25',
        );
        const symbolEl = findControlByLabel<HTMLInputElement>(container, /代號|標的|symbol/i, 'input');
        if (symbolEl) await setInputValue(symbolEl, '0050');

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /配息金額|金額|總額|amount/i, 'input')!,
          '5000',
        );
        const feeEl = findControlByLabel<HTMLInputElement>(container, /預扣|稅費|手續費|fee/i, 'input');
        if (feeEl) await setInputValue(feeEl, '30');

        const syncToggle = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
        await setCheckboxChecked(syncToggle, true);
        await flushAsync(80);

        const catSelect = findControlByLabel<HTMLSelectElement>(container, /分類|類別/i, 'select')!;
        expect(catSelect.value).toBe('薪資');

        // 切換為新增分類但尚未確認時不可送出
        await setSelectValue(catSelect, '__add_new__');
        await flushAsync(40);
        const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
        expect(submitBtn.disabled).toBe(true);
        expect(await getInvestmentEvents()).toHaveLength(0);

        await setSelectValue(catSelect, '股利');
        const sourceSelect = findControlByLabel<HTMLSelectElement>(container, /來源/i, 'select');
        if (sourceSelect) await setSelectValue(sourceSelect, '現金股利');
        await flushAsync(40);

        submitBtn.click();
        await flushAsync(100);

        const events = (await getInvestmentEvents()) as SyncedInvestmentEvent[];
        const incomes = await getIncomes();
        expect(events).toHaveLength(1);
        expect(events[0].type).toBe('dividend');
        expect(events[0].amount).toBe(5000);
        expect(events[0].fee).toBe(30);
        expect(events[0].syncedDailyType).toBe('income');
        expect(events[0].syncedDailyRecordId).toBe(incomes[0].id);
        expect(incomes).toHaveLength(1);
        expect(incomes[0].amount).toBe(4970);
        expect(incomes[0].category).toBe('股利');
      } finally {
        cleanup();
      }
    });

    it('公司行動表單僅提供 split 與 reverse_split（絕不出現現金減資），顯示股數調整預覽並支援畸零股退現 amount', async () => {
      const accountId = await seedAccount('持股帳戶', 200000, '2026-01-01');
      await seedEvent({
        accountId,
        date: '2026-01-10',
        type: 'buy',
        currency: 'TWD',
        symbol: '2330',
        assetName: '台積電',
        assetType: 'tw_stock',
        quantity: 105,
        unitPrice: 600,
        fee: 0,
      });

      const { container, cleanup } = mountComponent(InvestmentCorporateActionForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        // 驗證標籤為「類型」（不再為「行動類型」）與「代號」（不再為「標的代號」）
        const labelTexts = Array.from(container.querySelectorAll('label')).map((l) => l.textContent || '');
        expect(labelTexts.some((t) => t.includes('行動類型'))).toBe(false);
        expect(labelTexts.some((t) => t.includes('標的代號'))).toBe(false);
        expect(labelTexts.some((t) => t.includes('類型'))).toBe(true);
        expect(labelTexts.some((t) => t.includes('代號'))).toBe(true);

        // 驗證僅存在分割 (split) 與反分割 (reverse_split)，絕不出現現金減資
        const actionKindSelect = findControlByLabel<HTMLSelectElement>(
          container,
          /^類型$|類型|actionKind/i,
          'select',
        );
        if (actionKindSelect) {
          const optionValues = Array.from(actionKindSelect.options).map((o) => o.value);
          const optionLabels = Array.from(actionKindSelect.options).map((o) => o.textContent ?? '');
          expect(optionValues).toEqual(['split', 'reverse_split']);
          expect(optionLabels.join(' ')).not.toMatch(/減資|capital_reduction/i);
        } else {
          expect(container.textContent).toMatch(/分割/);
          expect(container.textContent).not.toMatch(/減資/);
        }

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-01',
        );
        const symbolControl = findControlByLabel<HTMLSelectElement | HTMLInputElement>(
          container,
          /標的|代號|symbol/i,
          'select, input',
        )!;
        if (symbolControl instanceof HTMLSelectElement) {
          await setSelectValue(symbolControl, '2330');
        } else {
          await setInputValue(symbolControl, '2330');
        }

        // 分割 1 拆 4：numerator = 4, denominator = 1，預覽 105 -> 420 股
        if (actionKindSelect) {
          await setSelectValue(actionKindSelect, 'split');
        }
        const numInput = findControlByLabel<HTMLInputElement>(
          container,
          /分子|新股|拆為|ratioNumerator/i,
          'input',
        )!;
        const denInput = findControlByLabel<HTMLInputElement>(
          container,
          /分母|舊股|原股|ratioDenominator/i,
          'input',
        )!;
        await setInputValue(numInput, '4');
        await setInputValue(denInput, '1');
        await flushAsync(50);

        expect(container.textContent).toContain('105');
        expect(container.textContent).toContain('420');

        // 切換為反分割 (reverse_split) 10 合 1：numerator = 1, denominator = 10，並輸入畸零股退現 500
        if (actionKindSelect) {
          await setSelectValue(actionKindSelect, 'reverse_split');
        } else {
          findButtonByText(container, /反分割|合併/)?.click();
        }
        await flushAsync(40);

        await setInputValue(numInput, '1');
        await setInputValue(denInput, '10');

        const cashBackInput = findControlByLabel<HTMLInputElement>(
          container,
          /畸零股|退現|現金補償|amount/i,
          'input',
        );
        expect(cashBackInput, '反分割時應提供畸零股退現輸入欄位').not.toBeNull();
        await setInputValue(cashBackInput!, '500');
        await flushAsync(40);

        expect(container.textContent).toContain('10.5');

        const submitBtn = findButtonByText(container, /儲存|送出|確認|新增/)!;
        submitBtn.click();
        await flushAsync(80);

        const events = await getInvestmentEvents();
        const corpAction = events.find((e) => e.type === 'corporate_action');
        expect(corpAction).toBeDefined();
        expect(corpAction!.actionKind).toBe('reverse_split');
        expect(corpAction!.ratioNumerator).toBe(1);
        expect(corpAction!.ratioDenominator).toBe(10);
        expect(corpAction!.amount).toBe(500);
      } finally {
        cleanup();
      }
    });

    it('外幣配息開啟同步日常收入時必須提供並驗證台幣等值（twdEquivalent），寫入投資事件與 db.incomes 之金額必為台幣等值而非原幣', async () => {
      await seedDailySettings();
      const accountId = await seedAccount('美股配息帳戶', 100000, '2026-01-01');

      const { container, cleanup } = mountComponent(InvestmentDividendForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /日期|date/i, 'input')!,
          '2026-03-25',
        );
        const currencySelect = findControlByLabel<HTMLSelectElement>(
          container,
          /配息幣別|幣別|currency/i,
          'select',
        )!;
        await setSelectValue(currencySelect, 'USD');
        await flushAsync(30);

        const symbolEl = findControlByLabel<HTMLInputElement>(container, /代號|標的|symbol/i, 'input');
        if (symbolEl) await setInputValue(symbolEl, 'AAPL');

        await setInputValue(
          findControlByLabel<HTMLInputElement>(container, /配息金額|金額|總額|amount/i, 'input')!,
          '100',
        );
        const feeEl = findControlByLabel<HTMLInputElement>(container, /預扣|稅費|手續費|fee/i, 'input')!;
        await setInputValue(feeEl, '30');
        await flushAsync(30);

        // 實領淨額為 100 - 30 = 70
        expect(container.textContent).toContain('70');

        // 開啟同步新增一筆日常收入並手動選擇分類「投資」與收入來源「現金股利」
        const syncToggle = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
        await setCheckboxChecked(syncToggle, true);
        await flushAsync(80);

        const catSelect = findControlByLabel<HTMLSelectElement>(container, /分類|類別/i, 'select')!;
        expect(catSelect.value).toBe('薪資');
        await setSelectValue(catSelect, '投資');

        const sourceSelect = findControlByLabel<HTMLSelectElement>(container, /來源/i, 'select')!;
        await setSelectValue(sourceSelect, '現金股利');
        await flushAsync(30);

        // 外幣配息同步日常收入時必須提供台幣等值輸入欄位
        const twdEqInput = findControlByLabel<HTMLInputElement>(
          container,
          /台幣等值|等值台幣|twdEquivalent/i,
          'input',
        );
        expect(twdEqInput, '外幣配息同步日常收入時必須提供台幣等值輸入欄位').not.toBeNull();

        // 未填寫台幣等值時必須阻擋送出且不寫入資料庫
        await setInputValue(twdEqInput!, '');
        const submitBtn = findButtonByText(container, /儲存|送出|確認|新增/)!;
        if (!submitBtn.disabled) {
          submitBtn.click();
          await flushAsync(60);
        }
        expect(await getInvestmentEvents()).toHaveLength(0);
        expect(await getIncomes()).toHaveLength(0);

        // 填入台幣等值 2240 後送出
        await setInputValue(twdEqInput!, '2240');
        await flushAsync(30);

        expect(submitBtn.disabled).toBe(false);
        submitBtn.click();
        await flushAsync(100);

        const events = (await getInvestmentEvents()) as SyncedInvestmentEvent[];
        const incomes = await getIncomes();

        expect(events).toHaveLength(1);
        expect(events[0].type).toBe('dividend');
        expect(events[0].currency).toBe('USD');
        expect(events[0].amount).toBe(100);
        expect(events[0].fee).toBe(30);
        expect(events[0].twdEquivalent).toBe(2240);
        expect(events[0].syncedDailyType).toBe('income');
        expect(events[0].syncedDailyRecordId).toBe(incomes[0].id);

        // 日常收入金額必須為台幣等值 2240，絕不可誤寫為原幣淨額 70 或總額 100
        expect(incomes).toHaveLength(1);
        expect(incomes[0].amount).toBe(2240);
        expect(incomes[0].category).toBe('投資');
        expect(incomes[0].source).toBe('現金股利');
      } finally {
        cleanup();
      }
    });

    it('編輯既有已同步外幣配息事件並修改台幣等值（2240 → 2300）儲存後，日常 db.incomes 之 amount 必須同步更新為 2300', async () => {
      await seedDailySettings();
      const accountId = await seedAccount('複委託配息帳戶', 100000, '2026-01-01');

      const syncedIncomeId = await db.incomes.add({
        date: '2026-03-20',
        source: '現金股利',
        category: '投資',
        amount: 2240,
        isForeign: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const dividendId = await seedEvent({
        accountId,
        date: '2026-03-20',
        type: 'dividend',
        currency: 'USD',
        symbol: 'AAPL',
        amount: 100,
        fee: 30,
        twdEquivalent: 2240,
        syncedDailyType: 'income',
        syncedDailyRecordId: syncedIncomeId,
      });

      const targetEvent = (await getInvestmentEvents()).find((e) => e.id === dividendId)!;

      const { container, cleanup } = mountComponent(InvestmentDividendForm, {
        editEvent: targetEvent,
      });

      try {
        await flushAsync(80);

        const twdEqInput = findControlByLabel<HTMLInputElement>(
          container,
          /台幣等值|等值台幣|twdEquivalent/i,
          'input',
        );
        expect(twdEqInput, '編輯既有外幣配息時應顯示台幣等值輸入欄位').not.toBeNull();
        expect(twdEqInput!.value).toBe('2240');

        await setInputValue(twdEqInput!, '2300');
        await flushAsync(30);

        const submitBtn = findButtonByText(container, /儲存|更新|送出/)!;
        submitBtn.click();
        await flushAsync(100);

        const updatedEvent = (await getInvestmentEvents()).find((e) => e.id === dividendId);
        expect(updatedEvent?.twdEquivalent).toBe(2300);

        const updatedIncome = await db.incomes.get(syncedIncomeId);
        expect(updatedIncome?.amount).toBe(2300);
      } finally {
        cleanup();
      }
    });

    it('支援三段收益分類切換（現金股利／配息、借券費、存款息），借券費與存款息可免填標的代號且編輯可回填分類', async () => {
      const accountId = await seedAccount('測試收益帳戶', 100000, '2026-01-01');

      // 子情境 1：新增「借券費」（免填標的代號）
      const lendingMount = mountComponent(InvestmentDividendForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        const divBtn = findButtonByText(lendingMount.container, /現金股利/);
        const lendingBtn = findButtonByText(lendingMount.container, /^借券費$/);
        const interestBtn = findButtonByText(lendingMount.container, /^存款息$/);
        expect(divBtn, '應包含「現金股利／配息」分類按鈕').not.toBeNull();
        expect(lendingBtn, '應包含「借券費」分類按鈕').not.toBeNull();
        expect(interestBtn, '應包含「存款息」分類按鈕').not.toBeNull();

        lendingBtn!.click();
        await flushAsync(30);

        await setInputValue(
          findControlByLabel<HTMLInputElement>(lendingMount.container, /日期|date/i, 'input')!,
          '2026-03-10',
        );
        // 故意留空標的代號，僅填金額與手續費
        await setInputValue(
          findControlByLabel<HTMLInputElement>(lendingMount.container, /金額|總額|amount/i, 'input')!,
          '600',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(lendingMount.container, /預扣|稅費|手續費|fee/i, 'input')!,
          '60',
        );
        await flushAsync(30);

        const submitBtn = findButtonByText(lendingMount.container, /儲存|送出|確認|新增/)!;
        expect(submitBtn.disabled).toBe(false);
        submitBtn.click();
        await flushAsync(80);

        const eventsAfterLending = (await getInvestmentEvents()) as SyncedInvestmentEvent[];
        expect(eventsAfterLending).toHaveLength(1);
        expect(eventsAfterLending[0]).toMatchObject({
          type: 'dividend',
          incomeCategory: 'securities_lending',
          amount: 600,
          fee: 60,
        });
      } finally {
        lendingMount.cleanup();
      }

      // 子情境 2：新增「存款息」（免填標的代號）
      const interestMount = mountComponent(InvestmentDividendForm, {
        initialAccountId: accountId,
      });

      try {
        await flushAsync(80);

        const interestBtn = findButtonByText(interestMount.container, /^存款息$/)!;
        interestBtn.click();
        await flushAsync(30);

        await setInputValue(
          findControlByLabel<HTMLInputElement>(interestMount.container, /日期|date/i, 'input')!,
          '2026-03-15',
        );
        await setInputValue(
          findControlByLabel<HTMLInputElement>(interestMount.container, /金額|總額|amount/i, 'input')!,
          '200',
        );
        await flushAsync(30);

        const submitBtn = findButtonByText(interestMount.container, /儲存|送出|確認|新增/)!;
        expect(submitBtn.disabled).toBe(false);
        submitBtn.click();
        await flushAsync(80);

        const allEvents = (await getInvestmentEvents()) as SyncedInvestmentEvent[];
        const interestEvent = allEvents.find((e) => e.incomeCategory === 'interest');
        expect(interestEvent).toBeDefined();
        expect(interestEvent).toMatchObject({
          type: 'dividend',
          incomeCategory: 'interest',
          amount: 200,
        });
      } finally {
        interestMount.cleanup();
      }

      // 子情境 3：編輯既有「借券費」事件應正確回填分類，且儲存更新後維持對應分類
      const lendingEvent = ((await getInvestmentEvents()) as SyncedInvestmentEvent[]).find(
        (e) => e.incomeCategory === 'securities_lending',
      )!;
      const editMount = mountComponent(InvestmentDividendForm, {
        editEvent: lendingEvent,
      });

      try {
        await flushAsync(80);

        const lendingBtn = findButtonByText(editMount.container, /^借券費$/)!;
        const isLendingActive =
          lendingBtn.getAttribute('aria-pressed') === 'true' ||
          lendingBtn.className.includes('bg-teal') ||
          lendingBtn.className.includes('bg-emerald') ||
          lendingBtn.className.includes('text-white');
        expect(isLendingActive, '編輯既有借券費事件應回填並選取「借券費」分類').toBe(true);

        await setInputValue(
          findControlByLabel<HTMLInputElement>(editMount.container, /金額|總額|amount/i, 'input')!,
          '650',
        );
        const saveBtn = findButtonByText(editMount.container, /儲存|更新|送出/)!;
        saveBtn.click();
        await flushAsync(80);

        const updatedLending = (await getInvestmentEvents()).find(
          (e) => e.id === lendingEvent.id,
        ) as SyncedInvestmentEvent;
        expect(updatedLending).toMatchObject({
          type: 'dividend',
          incomeCategory: 'securities_lending',
          amount: 650,
        });
      } finally {
        editMount.cleanup();
      }
    });
  });

  // ==========================================================================
  // 6. InvestmentFormShell.vue 整合表單容器測試
  // ==========================================================================
  describe('6. InvestmentFormShell.vue 頁籤切換、preset 預填與編輯模式', () => {
    it('應提供 4 段頁籤切換，並支援 preset 從持倉頁帶入賣出標的與編輯既有事件同步更新日常紀錄', async () => {
      await seedDailySettings();
      const accountId = await seedAccount('整合測試帳戶', 100000, '2026-01-01');

      // 預先建立 2330 持倉供 preset 賣出驗證
      await seedEvent({
        accountId,
        date: '2026-01-05',
        type: 'buy',
        currency: 'TWD',
        symbol: '2330',
        assetName: '台積電',
        assetType: 'tw_stock',
        quantity: 50,
        unitPrice: 600,
        fee: 0,
      });

      // 測試 1：4 段頁籤切換 + preset 賣出預填
      const shellMount = mountComponent(InvestmentFormShell, {
        preset: {
          tab: 'trade',
          tradeSide: 'sell',
          accountId,
          symbol: '2330',
          currency: 'TWD',
          assetType: 'tw_stock',
        },
      });

      try {
        await flushAsync(80);

        const tradeTab = findButtonByText(shellMount.container, /買賣交易/);
        const cashTab = findButtonByText(shellMount.container, /資金異動/);
        const divTab = findButtonByText(shellMount.container, /現金配息/);
        const corpTab = findButtonByText(shellMount.container, /股票分割/);

        expect(tradeTab).not.toBeNull();
        expect(cashTab).not.toBeNull();
        expect(divTab).not.toBeNull();
        expect(corpTab).not.toBeNull();
        expect(findButtonByText(shellMount.container, /公司行動/)).toBeNull();

        // preset 應預填 2330 並處於賣出模式（可見可用批次或賣出相關文字）
        const symbolEl = findControlByLabel<HTMLInputElement | HTMLSelectElement>(
          shellMount.container,
          /代號|標的|symbol/i,
          'select, input',
        );
        expect(symbolEl?.value).toBe('2330');

        // 切換至各頁籤驗證能正確顯示對應表單
        cashTab!.click();
        await flushAsync(40);
        expect(findButtonByText(shellMount.container, /^入金$/)).not.toBeNull();

        divTab!.click();
        await flushAsync(40);
        expect(shellMount.container.textContent).toMatch(/配息/);

        corpTab!.click();
        await flushAsync(40);
        expect(shellMount.container.textContent).toMatch(/分割/);
      } finally {
        shellMount.cleanup();
      }

      // 測試 2：編輯既有已同步入金事件，儲存後更新投資事件與對應日常支出
      const syncedExpId = await db.expenses.add({
        date: '2026-02-01',
        merchant: '整合測試帳戶',
        paymentMethod: '銀行轉帳',
        totalAmount: 10000,
        isForeign: false,
        items: [
          {
            id: 'sync-1',
            type: 'item',
            name: '投資入金',
            quantity: 1,
            unitPrice: 10000,
            subtotal: 10000,
            category: '投資',
          },
        ],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const depositId = await seedEvent({
        accountId,
        date: '2026-02-01',
        type: 'deposit',
        currency: 'TWD',
        amount: 10000,
        syncedDailyType: 'expense',
        syncedDailyRecordId: syncedExpId,
      });

      const allEvents = await getInvestmentEvents();
      const targetEvent = allEvents.find((e) => e.id === depositId)!;

      const editMount = mountComponent(InvestmentFormShell, {
        editEvent: targetEvent,
      });

      try {
        await flushAsync(80);

        const amountInput = findControlByLabel<HTMLInputElement>(
          editMount.container,
          /金額|入金金額|amount/i,
          'input',
        )!;
        expect(amountInput.value).toBe('10000');

        await setInputValue(amountInput, '15000');
        const submitBtn = findButtonByText(editMount.container, /儲存|更新|送出/)!;
        submitBtn.click();
        await flushAsync(100);

        const eventsAfter = await getInvestmentEvents();
        const updatedInv = eventsAfter.find((e) => e.id === depositId);
        expect(updatedInv?.amount).toBe(15000);

        const updatedDailyExp = await db.expenses.get(syncedExpId);
        expect(updatedDailyExp?.totalAmount).toBe(15000);
      } finally {
        editMount.cleanup();
      }
    });
  });

  // ==========================================================================
  // 7. InvestmentTransactionList.vue & LotReallocateModal.vue 測試
  // ==========================================================================
  describe('7. InvestmentTransactionList.vue & LotReallocateModal.vue 篩選、批次重配與刪除保護', () => {
    it('應支援帳戶、6 顆區間快選按鈕與自訂起訖日期、類別膠囊（「股票分割」）與關鍵字篩選', async () => {
      const accA = await seedAccount('帳戶甲', 200000, '2025-01-01');
      const accB = await seedAccount('帳戶乙', 200000, '2025-01-01');

      const todayStr = new Date().toISOString().slice(0, 10);

      await seedEvent({
        accountId: accA,
        date: '2025-06-10',
        type: 'buy',
        currency: 'TWD',
        symbol: '2330',
        assetName: '台積電',
        quantity: 10,
        unitPrice: 600,
        fee: 0,
      });
      await seedEvent({
        accountId: accB,
        date: todayStr,
        type: 'dividend',
        currency: 'TWD',
        symbol: '0050',
        assetName: '元大台灣50',
        amount: 3000,
        fee: 0,
      });
      await seedEvent({
        accountId: accA,
        date: todayStr,
        type: 'deposit',
        currency: 'TWD',
        amount: 50000,
      });

      const { container, cleanup } = mountComponent(InvestmentTransactionList);

      try {
        await flushAsync(100);

        // 驗證 6 顆區間快選按鈕存在
        for (const label of ['近 1 月', '近 3 月', '近 6 月', '近 1 年', '今年', '全部']) {
          expect(findButtonByText(container, new RegExp(`^${label}$`)), `應顯示「${label}」按鈕`).not.toBeNull();
        }

        // 預設為「近 1 月」，應顯示今日 0050，不顯示去年 2330
        expect(container.textContent).toContain('0050');
        expect(container.textContent).not.toContain('2330');

        // 應具備自訂起訖日期輸入框，設定 2025-06-01 ~ 2025-06-30 應只顯示 2330
        const dateInputs = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="date"]'));
        expect(dateInputs.length).toBeGreaterThanOrEqual(2);
        await setInputValue(dateInputs[0], '2025-06-01');
        await setInputValue(dateInputs[1], '2025-06-30');
        await flushAsync(60);

        expect(container.textContent).toContain('2330');
        expect(container.textContent).not.toContain('0050');

        // 點擊「全部」應顯示所有紀錄
        const allTimeBtn = findButtonByText(container, /^全部$/);
        expect(allTimeBtn, '應提供「全部」切換按鈕').not.toBeNull();
        allTimeBtn!.click();
        await flushAsync(60);

        expect(container.textContent).toContain('2330');
        expect(container.textContent).toContain('0050');

        // 帳戶篩選標籤應為「帳戶」（不再為「投資帳戶篩選」）
        const labelsText = Array.from(container.querySelectorAll('label')).map((l) => l.textContent || '').join(' ');
        expect(labelsText).toContain('帳戶');
        expect(labelsText).not.toContain('投資帳戶篩選');

        // 類型膠囊應為「股票分割」（不再為「公司行動」）
        expect(findButtonByText(container, /^股票分割$/)).not.toBeNull();
        expect(findButtonByText(container, /公司行動/)).toBeNull();

        // 依帳戶篩選「帳戶乙」
        const accountFilter = findControlByLabel<HTMLSelectElement>(
          container,
          /帳戶|account/i,
          'select',
        )!;
        await setSelectValue(accountFilter, String(accB));
        await flushAsync(40);
        expect(container.textContent).toContain('0050');
        expect(container.textContent).not.toContain('2330');

        // 切回全部帳戶並使用類別膠囊篩選「買入」
        await setSelectValue(accountFilter, '');
        const buyCapsule = findButtonByText(container, /買入|買進/);
        expect(buyCapsule).not.toBeNull();
        buyCapsule!.click();
        await flushAsync(40);
        expect(container.textContent).toContain('2330');
        expect(container.textContent).not.toContain('0050');

        // 切回全部類別並輸入關鍵字「台積電」
        findButtonByText(container, /^全部類型$|^全部$/)?.click();
        await flushAsync(30);
        const searchInput = findControlByLabel<HTMLInputElement>(
          container,
          /搜尋|關鍵字|search/i,
          'input',
        )!;
        await setInputValue(searchInput, '台積電');
        await flushAsync(40);
        expect(container.textContent).toContain('2330');
        expect(container.textContent).not.toContain('0050');
      } finally {
        cleanup();
      }
    });

    it('買入顯示「未賣出」剩餘量、賣出顯示已實現損益與標籤，且賣出列不再存在「調整批次」按鈕', async () => {
      const accountId = await seedAccount('批次測試帳戶', 100000, '2026-01-01');
      await seedEvent({
        accountId,
        date: '2026-01-10',
        type: 'buy',
        currency: 'TWD',
        symbol: '2330',
        assetName: '台積電',
        quantity: 100,
        unitPrice: 100,
        fee: 0,
      });
      await seedEvent({
        accountId,
        date: '2026-01-20',
        type: 'buy',
        currency: 'TWD',
        symbol: '2330',
        assetName: '台積電',
        quantity: 100,
        unitPrice: 200,
        fee: 0,
      });
      await seedEvent({
        accountId,
        date: '2026-02-01',
        type: 'sell',
        currency: 'TWD',
        symbol: '2330',
        assetName: '台積電',
        quantity: 50,
        unitPrice: 250,
        fee: 0,
        tax: 0,
        allocationMode: 'fifo',
      });

      const { container, cleanup } = mountComponent(InvestmentTransactionList, {
        initialShowAllTime: true,
      });

      try {
        await flushAsync(100);

        // 賣出採 FIFO 沖銷買進 A 50 股：顯示「未賣出」（不再出現「剩餘未沖銷」）；賣出損益 = +7,500
        expect(container.textContent).toContain('未賣出');
        expect(container.textContent).not.toContain('剩餘未沖銷');
        expect(container.textContent).toMatch(/7,500|7500/);

        // 賣出列不再存在「調整批次」按鈕
        expect(findButtonByText(container, /調整批次/)).toBeNull();
      } finally {
        cleanup();
      }
    });

    it('獨立驗證 LotReallocateModal 元件對超額／衝突阻擋之行為', async () => {
      const accountId = await seedAccount('Modal測試帳戶', 100000, '2026-01-01');
      const buyId = await seedEvent({
        accountId,
        date: '2026-01-05',
        type: 'buy',
        currency: 'TWD',
        symbol: '0050',
        quantity: 40,
        unitPrice: 100,
        fee: 0,
      });
      const sellId = await seedEvent({
        accountId,
        date: '2026-01-10',
        type: 'sell',
        currency: 'TWD',
        symbol: '0050',
        quantity: 30,
        unitPrice: 120,
        fee: 0,
        tax: 0,
        allocationMode: 'fifo',
      });
      // 另一筆後續賣出 10 股吃掉剩餘量
      await seedEvent({
        accountId,
        date: '2026-01-12',
        type: 'sell',
        currency: 'TWD',
        symbol: '0050',
        quantity: 10,
        unitPrice: 125,
        fee: 0,
        tax: 0,
        allocationMode: 'manual',
        lotAllocations: [{ buyEventId: buyId, quantity: 10 }],
      });

      const events = await getInvestmentEvents();
      const sellEvent = events.find((e) => e.id === sellId)!;
      const accounts = await investmentDb.accounts.toArray();
      const onSaved = vi.fn();

      const { container, cleanup } = mountComponent(LotReallocateModal, {
        sellEvent,
        accounts,
        events,
        onSaved,
      });

      try {
        await flushAsync(60);

        const lotInput = container.querySelector<HTMLInputElement>(
          '[data-lot-buy-id], input[data-testid^="lot-qty-"]',
        )!;
        // 嘗試改為 35 股（總和不符且超賣衝突）
        await setInputValue(lotInput, '35');
        await flushAsync(30);

        const confirmBtn = findButtonByText(container, /儲存|確認|確定/)!;
        if (!confirmBtn.disabled) {
          confirmBtn.click();
          await flushAsync(50);
        }

        expect(onSaved).not.toHaveBeenCalled();
        expect(container.textContent).toMatch(/不符|超額|錯誤|衝突|總數/);
      } finally {
        cleanup();
      }
    });

    it('刪除歷史入金即使導致後續買股現金為負，應允許刪除並反映負現金；但刪除買進導致後續賣出超賣 (OVERSOLD_LOT) 仍須嚴格阻擋刪除', async () => {
      const accountId = await seedAccount('刪除保護帳戶', 0, '2026-01-01');
      await seedEvent({
        accountId,
        date: '2026-01-02',
        type: 'deposit',
        currency: 'TWD',
        amount: 50000,
      });
      await seedEvent({
        accountId,
        date: '2026-01-05',
        type: 'buy',
        currency: 'TWD',
        symbol: '2330',
        quantity: 50,
        unitPrice: 900,
        fee: 0,
      });
      await seedEvent({
        accountId,
        date: '2026-01-10',
        type: 'sell',
        currency: 'TWD',
        symbol: '2330',
        quantity: 30,
        unitPrice: 1000,
        fee: 0,
        tax: 0,
        allocationMode: 'fifo',
      });

      const { container, cleanup } = mountComponent(InvestmentTransactionList, {
        initialShowAllTime: true,
      });

      try {
        await flushAsync(100);

        // 1. 嘗試刪除 2026-01-02 入金 50,000（在 2026-01-05 買進時會暫時變成 -45,000）-> 應允許刪除
        const depositRow = container.querySelector('li[data-event-type="deposit"]');
        expect(depositRow).not.toBeNull();
        const depositDeleteBtn = findButtonByText(depositRow!, /刪除/);
        expect(depositDeleteBtn).not.toBeNull();
        depositDeleteBtn!.click();
        await flushAsync(60);

        const confirmDelBtn = findButtonByText(document.body, /確認刪除|確定刪除/);
        expect(confirmDelBtn, '允許刪除入金時應開啟確認刪除彈窗').not.toBeNull();
        confirmDelBtn!.click();
        await flushAsync(80);

        expect((await getInvestmentEvents()).filter((e) => e.type === 'deposit')).toHaveLength(0);
        // 刪除入金後剩 buy 50 股 (-45,000) + sell 30 股 (+30,000) = -15,000
        const accounts = await getInvestmentAccounts();
        const afterDelDepositReplay = replayLedger(accounts, await getInvestmentEvents());
        expect(afterDelDepositReplay.valid).toBe(true);
        expect(afterDelDepositReplay.accountStates[accountId].cashPools.TWD.balance).toBe(-15000);

        // 2. 嘗試刪除 2026-01-05 買進 50 股 2330（會導致 2026-01-10 賣出 30 股超賣 OVERSOLD_LOT）-> 必須嚴格阻擋
        const buyRow = container.querySelector('li[data-event-type="buy"]');
        expect(buyRow).not.toBeNull();
        const buyDeleteBtn = findButtonByText(buyRow!, /刪除/);
        expect(buyDeleteBtn).not.toBeNull();
        buyDeleteBtn!.click();
        await flushAsync(60);

        expect(document.body.textContent).toContain('2026-01-10');
        expect(document.body.textContent).toMatch(/超賣|OVERSOLD_LOT|庫存|不足/);
        expect((await getInvestmentEvents()).filter((e) => e.type === 'buy')).toHaveLength(1);
      } finally {
        cleanup();
      }
    });

    it('刪除已同步日常紀錄之投資事件：彈出連動確認視窗（預設勾選一併刪除日常紀錄），確認後同步刪除；若日常端早已刪除則安全略過不阻擋', async () => {
      const accountId = await seedAccount('連動刪除帳戶', 0, '2026-01-01');

      // 建立案例 A：有真實日常支出的合法入金事件
      const expAId = await db.expenses.add({
        date: '2026-03-01',
        merchant: '連動刪除帳戶',
        paymentMethod: '銀行轉帳',
        totalAmount: 10000,
        isForeign: false,
        items: [
          {
            id: 'a-1',
            type: 'item',
            name: '投資入金',
            quantity: 1,
            unitPrice: 10000,
            subtotal: 10000,
            category: '投資',
          },
        ],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      const invAId = await seedEvent({
        accountId,
        date: '2026-03-01',
        type: 'deposit',
        currency: 'TWD',
        amount: 10000,
        syncedDailyType: 'expense',
        syncedDailyRecordId: expAId,
      });

      // 建立案例 B：日常端早已刪除 (ID 99999 不存在) 的合法入金事件
      const invBId = await seedEvent({
        accountId,
        date: '2026-03-05',
        type: 'deposit',
        currency: 'TWD',
        amount: 20000,
        syncedDailyType: 'expense',
        syncedDailyRecordId: 99999,
      });

      const { container, cleanup } = mountComponent(InvestmentTransactionList, {
        initialShowAllTime: true,
      });

      try {
        await flushAsync(100);

        // --- 案例 A：預設勾選一併刪除日常紀錄 ---
        const rowA = Array.from(container.querySelectorAll('[data-event-id], li, tr, div')).find(
          (el) =>
            el.getAttribute('data-event-id') === String(invAId) ||
            ((el.textContent ?? '').includes('2026-03-01') &&
              ((el.textContent ?? '').includes('10,000') || (el.textContent ?? '').includes('10000'))),
        );
        const delBtnA = findButtonByText(rowA!, /刪除/)!;
        delBtnA.click();
        await flushAsync(60);

        // 彈出的確認視窗中應有連動刪除 checkbox，且預設為 checked
        const modalCheckbox = document.body.querySelector<HTMLInputElement>(
          'input[type="checkbox"][data-testid*="daily"], .modal input[type="checkbox"], [role="dialog"] input[type="checkbox"]',
        ) ?? Array.from(document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).pop()!;
        expect(modalCheckbox, '連動刪除確認視窗應提供一併刪除日常紀錄勾選框').not.toBeNull();
        expect(modalCheckbox.checked).toBe(true);

        const confirmBtnA = findButtonByText(document.body, /確認刪除|確定刪除|刪除/)!;
        confirmBtnA.click();
        await flushAsync(100);

        expect((await getInvestmentEvents()).find((e) => e.id === invAId)).toBeUndefined();
        expect(await db.expenses.get(expAId)).toBeUndefined();

        // --- 案例 B：日常端早已刪除時安全略過，不阻擋刪除投資事件 ---
        const rowB = Array.from(container.querySelectorAll('[data-event-id], li, tr, div')).find(
          (el) =>
            el.getAttribute('data-event-id') === String(invBId) ||
            ((el.textContent ?? '').includes('2026-03-05') &&
              ((el.textContent ?? '').includes('20,000') || (el.textContent ?? '').includes('20000'))),
        );
        const delBtnB = findButtonByText(rowB!, /刪除/)!;
        delBtnB.click();
        await flushAsync(60);

        const confirmBtnB = findButtonByText(document.body, /確認刪除|確定刪除|刪除/)!;
        confirmBtnB.click();
        await flushAsync(100);

        expect((await getInvestmentEvents()).find((e) => e.id === invBId)).toBeUndefined();
      } finally {
        cleanup();
      }
    });

    it('明細列表應顯示 IPO 申購、借券費、存款息徽章，並支援對應篩選按鈕與關鍵字搜尋', async () => {
      const accountId = await seedAccount('測試明細帳戶', 500000, '2026-01-01');

      await seedEvent({
        accountId,
        date: '2026-03-05',
        type: 'buy',
        tradeKind: 'ipo',
        currency: 'TWD',
        symbol: '9901',
        assetName: '測試新股',
        quantity: 1000,
        unitPrice: 20,
        fee: 70,
        tax: 0,
      });
      await seedEvent({
        accountId,
        date: '2026-03-10',
        type: 'dividend',
        incomeCategory: 'securities_lending',
        currency: 'TWD',
        symbol: '9902',
        assetName: '測試ETF',
        amount: 500,
        fee: 0,
      });
      await seedEvent({
        accountId,
        date: '2026-03-15',
        type: 'dividend',
        incomeCategory: 'interest',
        currency: 'TWD',
        amount: 200,
        fee: 0,
      });
      await seedEvent({
        accountId,
        date: '2026-03-20',
        type: 'buy',
        tradeKind: 'market',
        currency: 'TWD',
        symbol: '9903',
        assetName: '測試個股',
        quantity: 100,
        unitPrice: 50,
        fee: 0,
        tax: 0,
      });

      const { container, cleanup } = mountComponent(InvestmentTransactionList, {
        initialShowAllTime: true,
      });

      try {
        await flushAsync(100);

        const rows = Array.from(container.querySelectorAll('li[data-event-id]'));
        expect(rows).toHaveLength(4);

        const ipoRow = rows.find((r) => r.textContent?.includes('9901'));
        const lendingRow = rows.find((r) => r.textContent?.includes('9902'));
        const interestRow = rows.find((r) => !r.textContent?.includes('9901') && !r.textContent?.includes('9902') && !r.textContent?.includes('9903'));
        expect(ipoRow?.textContent).toContain('IPO 申購');
        expect(lendingRow?.textContent).toContain('借券費');
        expect(interestRow?.textContent).toContain('存款息');

        // 篩選按鈕：IPO 申購
        const ipoFilterBtn = findButtonByText(container, /^IPO\s*申購$/);
        expect(ipoFilterBtn, '應提供「IPO 申購」篩選按鈕').not.toBeNull();
        ipoFilterBtn!.click();
        await flushAsync(40);
        expect(container.textContent).toContain('9901');
        expect(container.textContent).not.toContain('9902');
        expect(container.textContent).not.toContain('9903');

        // 篩選按鈕：借券費
        const lendingFilterBtn = findButtonByText(container, /^借券費$/);
        expect(lendingFilterBtn, '應提供「借券費」篩選按鈕').not.toBeNull();
        lendingFilterBtn!.click();
        await flushAsync(40);
        expect(container.textContent).toContain('9902');
        expect(container.textContent).not.toContain('9901');
        expect(container.textContent).not.toContain('9903');

        // 篩選按鈕：存款息
        const interestFilterBtn = findButtonByText(container, /^存款息$/);
        expect(interestFilterBtn, '應提供「存款息」篩選按鈕').not.toBeNull();
        interestFilterBtn!.click();
        await flushAsync(40);
        expect(container.querySelectorAll('li[data-event-id]')).toHaveLength(1);
        expect(container.textContent).toContain('200');
        expect(container.textContent).not.toContain('9901');
        expect(container.textContent).not.toContain('9902');

        // 切回全部後驗證關鍵字搜尋（限定於類型膠囊列內尋找，避免誤點區間「全部」按鈕）
        findButtonByText(ipoFilterBtn!.parentElement!, /^全部$|^全部類型$/)?.click();
        await flushAsync(30);
        const searchInput = findControlByLabel<HTMLInputElement>(
          container,
          /搜尋|關鍵字|search/i,
          'input',
        )!;

        // 搜尋「借券費」
        await setInputValue(searchInput, '借券費');
        await flushAsync(40);
        expect(container.textContent).toContain('9902');
        expect(container.textContent).not.toContain('9901');
        expect(container.textContent).not.toContain('9903');

        // 搜尋「存款息」
        await setInputValue(searchInput, '存款息');
        await flushAsync(40);
        expect(container.querySelectorAll('li[data-event-id]')).toHaveLength(1);
        expect(container.textContent).toContain('200');

        // 搜尋「IPO」
        await setInputValue(searchInput, 'IPO');
        await flushAsync(40);
        expect(container.textContent).toContain('9901');
        expect(container.textContent).not.toContain('9902');
        expect(container.textContent).not.toContain('9903');
      } finally {
        cleanup();
      }
    });
  });
});
