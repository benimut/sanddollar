
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  TrackerDatabase,
  clearAllDatabaseData,
  getExpenses,
} from '@/db';
import {
  investmentDb,
  clearAllInvestmentData,
} from '@/db/investmentDb';
import type { InvestmentEvent } from '@/types/investment';
import {
  syncInvestmentEventToDaily,
  updateSyncedDailyRecord,
  deleteSyncedDailyRecord,
} from '@/investment/utils/dailySync';

type SyncedInvestmentEvent = InvestmentEvent & {
  syncedDailyType?: 'expense' | 'income';
  syncedDailyRecordId?: number;
  tradeKind?: 'market' | 'ipo';
  incomeCategory?: 'dividend' | 'securities_lending' | 'interest';
};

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

      const expenses = await isolatedDailyDb.expenses.toArray();
      expect(expenses).toHaveLength(1);
      expect(expenses[0].id).toBe(syncResult!.syncedDailyRecordId);
      expect(expenses[0].date).toBe('2026-03-05');
      expect(expenses[0].totalAmount).toBe(50000);
      expect(expenses[0].paymentMethod).toBe('銀行轉帳');
      expect(expenses[0].items[0].category).toBe('投資');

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

      await isolatedDailyDb.expenses.delete(recordId);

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

});
