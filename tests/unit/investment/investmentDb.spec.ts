import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Dexie from 'dexie';
import {
  db as dailyDb,
  TrackerDatabase,
  addExpense,
  getExpenses,
  addIncome,
  getIncomes,
} from '@/db';
import {
  InvestmentDatabase,
  investmentDb,
  addInvestmentAccount,
  getInvestmentAccounts,
  updateInvestmentAccount,
  deleteInvestmentAccount,
  addInvestmentEvent,
  getInvestmentEvents,
  updateInvestmentEvent,
  deleteInvestmentEvent,
  upsertPriceSnapshot,
  getLatestPriceSnapshots,
  getPriceSnapshotsByRange,
  upsertFxSnapshot,
  getLatestFxSnapshots,
  getFxSnapshotsByRange,
  getInvestmentSymbols,
  addInvestmentSymbol,
  upsertInvestmentSymbol,
  updateInvestmentSymbol,
  deleteInvestmentSymbol,
  clearAllInvestmentData,
} from '@/db/investmentDb';
import type {
  InvestmentAccount,
  InvestmentEvent,
  MarketPriceSnapshot,
  MarketFxSnapshot,
} from '@/types/investment';

describe('SandDollarInvestmentDB 獨立投資資料庫服務 (investmentDb)', () => {
  let testDb: InvestmentDatabase;
  let testDailyDb: TrackerDatabase;
  let dbSeq = 0;

  beforeEach(async () => {
    dbSeq += 1;
    testDb = new InvestmentDatabase(`TestInvestmentDB_${dbSeq}_${Date.now()}`);
    testDailyDb = new TrackerDatabase(`TestDailyDB_${dbSeq}_${Date.now()}`);
    await clearAllInvestmentData(testDb);
  });

  afterEach(async () => {
    await testDb.delete();
    await testDailyDb.delete();
  });

  describe('資料庫隔離與結構初始化', () => {
    it('InvestmentDatabase 應繼承 Dexie 並包含 accounts、events、priceSnapshots、fxSnapshots 四張資料表', () => {
      expect(InvestmentDatabase).toBeDefined();
      expect(testDb).toBeInstanceOf(Dexie);
      expect(testDb.accounts).toBeDefined();
      expect(testDb.events).toBeDefined();
      expect(testDb.priceSnapshots).toBeDefined();
      expect(testDb.fxSnapshots).toBeDefined();
    });

    it('預設單例 investmentDb 名稱應為 SandDollarInvestmentDB，與日常資料庫 MobileExpenseTrackerDB 完全分離', () => {
      expect(investmentDb).toBeInstanceOf(InvestmentDatabase);
      expect(investmentDb.name).toBe('SandDollarInvestmentDB');
      expect(dailyDb.name).toBe('MobileExpenseTrackerDB');
      expect(investmentDb.name).not.toBe(dailyDb.name);
    });

    it('不同名稱之 InvestmentDatabase 實例應完全隔離資料讀寫', async () => {
      const otherDb = new InvestmentDatabase(`OtherIsolatedInvestmentDB_${Date.now()}`);
      try {
        const now = Date.now();
        await addInvestmentAccount(
          {
            name: '測試主帳戶',
            initialCapitalTwd: 100000,
            initialCapitalDate: '2026-01-01',
            createdAt: now,
            updatedAt: now,
          },
          testDb,
        );

        const accountsInTest = await getInvestmentAccounts(testDb);
        const accountsInOther = await getInvestmentAccounts(otherDb);

        expect(accountsInTest).toHaveLength(1);
        expect(accountsInOther).toHaveLength(0);
      } finally {
        await otherDb.delete();
      }
    });

    it('清空資料表後應重設 autoIncrement 計數器（setupAutoIncrementReset）', async () => {
      const now = Date.now();
      const firstId = await addInvestmentAccount(
        {
          name: '帳戶一',
          initialCapitalTwd: 50000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        testDb,
      );
      expect(firstId).toBe(1);

      await clearAllInvestmentData(testDb);

      const secondId = await addInvestmentAccount(
        {
          name: '清空後新帳戶',
          initialCapitalTwd: 80000,
          initialCapitalDate: '2026-01-02',
          createdAt: now,
          updatedAt: now,
        },
        testDb,
      );
      expect(secondId).toBe(1);
    });
  });

  describe('投資帳戶 CRUD 操作', () => {
    it('應能新增、讀取、更新與刪除投資帳戶並保留完整欄位', async () => {
      const now = Date.now();
      const accountPayload: Omit<InvestmentAccount, 'id'> = {
        name: '永豐複委託',
        initialCapitalTwd: 300000,
        initialCapitalDate: '2026-01-05',
        note: '美股長期投資帳戶',
        createdAt: now,
        updatedAt: now,
      };

      const id = await addInvestmentAccount(accountPayload, testDb);
      expect(id).toBeGreaterThan(0);

      let accounts = await getInvestmentAccounts(testDb);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]).toMatchObject({
        id,
        name: '永豐複委託',
        initialCapitalTwd: 300000,
        initialCapitalDate: '2026-01-05',
        note: '美股長期投資帳戶',
      });

      const updatedCount = await updateInvestmentAccount(
        id,
        { name: '永豐證券主力戶', initialCapitalTwd: 350000, updatedAt: now + 1000 },
        testDb,
      );
      expect(updatedCount).toBe(1);

      accounts = await getInvestmentAccounts(testDb);
      expect(accounts[0].name).toBe('永豐證券主力戶');
      expect(accounts[0].initialCapitalTwd).toBe(350000);

      await deleteInvestmentAccount(id, testDb);
      accounts = await getInvestmentAccounts(testDb);
      expect(accounts).toHaveLength(0);
    });
  });

  describe('投資事件 CRUD 操作', () => {
    it('應能新增、讀取、更新與刪除多類型投資事件（含巢狀 lotAllocations 與手續費幣別）', async () => {
      const now = Date.now();
      const accountId = await addInvestmentAccount(
        {
          name: '台股帳戶',
          initialCapitalTwd: 500000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        testDb,
      );

      const buyEvent: Omit<InvestmentEvent, 'id'> = {
        accountId,
        date: '2026-01-10',
        type: 'buy',
        currency: 'TWD',
        symbol: '0050',
        assetName: '元大台灣50',
        assetType: 'tw_etf',
        quantity: 1000,
        unitPrice: 180,
        fee: 256,
        feeCurrency: 'TWD',
        createdAt: now,
        updatedAt: now,
      };
      const buyId = await addInvestmentEvent(buyEvent, testDb);

      const sellEvent: Omit<InvestmentEvent, 'id'> = {
        accountId,
        date: '2026-02-15',
        type: 'sell',
        currency: 'TWD',
        symbol: '0050',
        assetName: '元大台灣50',
        assetType: 'tw_etf',
        quantity: 400,
        unitPrice: 195,
        fee: 111,
        feeCurrency: 'TWD',
        tax: 78,
        allocationMode: 'manual',
        lotAllocations: [{ buyEventId: buyId, quantity: 400 }],
        createdAt: now,
        updatedAt: now,
      };
      const sellId = await addInvestmentEvent(sellEvent, testDb);

      let events = await getInvestmentEvents(testDb);
      expect(events).toHaveLength(2);
      const savedSell = events.find((e) => e.id === sellId);
      expect(savedSell).toBeDefined();
      expect(savedSell?.lotAllocations).toEqual([{ buyEventId: buyId, quantity: 400 }]);
      expect(savedSell?.feeCurrency).toBe('TWD');

      const affected = await updateInvestmentEvent(
        sellId,
        { note: '部分獲利了結', updatedAt: now + 500 },
        testDb,
      );
      expect(affected).toBe(1);

      events = await getInvestmentEvents(testDb);
      expect(events.find((e) => e.id === sellId)?.note).toBe('部分獲利了結');

      await deleteInvestmentEvent(sellId, testDb);
      events = await getInvestmentEvents(testDb);
      expect(events).toHaveLength(1);
      expect(events[0].id).toBe(buyId);
    });
  });

  describe('市場行情快照 Upsert 與查詢', () => {
    it('同標的同日價格快照重複 upsert 應覆寫原紀錄而非產生重複資料', async () => {
      const first: Omit<MarketPriceSnapshot, 'id'> = {
        symbol: '2330',
        date: '2026-03-10',
        price: 980,
        currency: 'TWD',
        source: 'TWSE',
        updatedAt: 1000,
      };
      const second: Omit<MarketPriceSnapshot, 'id'> = {
        symbol: '2330',
        date: '2026-03-10',
        price: 995,
        currency: 'TWD',
        source: '手動輸入',
        updatedAt: 2000,
      };
      const nextDay: Omit<MarketPriceSnapshot, 'id'> = {
        symbol: '2330',
        date: '2026-03-11',
        price: 1010,
        currency: 'TWD',
        source: 'TWSE',
        updatedAt: 3000,
      };
      const otherSymbol: Omit<MarketPriceSnapshot, 'id'> = {
        symbol: 'VOO',
        date: '2026-03-09',
        price: 520,
        currency: 'USD',
        source: 'Yahoo Finance',
        updatedAt: 1500,
      };

      await upsertPriceSnapshot(first, testDb);
      await upsertPriceSnapshot(second, testDb);
      await upsertPriceSnapshot(nextDay, testDb);
      await upsertPriceSnapshot(otherSymbol, testDb);

      const rangeRows = await getPriceSnapshotsByRange('2330', '2026-03-01', '2026-03-31', testDb);
      expect(rangeRows).toHaveLength(2);
      const mar10 = rangeRows.find((r) => r.date === '2026-03-10');
      expect(mar10?.price).toBe(995);
      expect(mar10?.source).toBe('手動輸入');

      const latest = await getLatestPriceSnapshots(testDb);
      expect(latest).toHaveLength(2);
      expect(latest.find((r) => r.symbol === '2330')?.date).toBe('2026-03-11');
      expect(latest.find((r) => r.symbol === '2330')?.price).toBe(1010);
      expect(latest.find((r) => r.symbol === 'VOO')?.price).toBe(520);
    });

    it('同幣別對同日匯率快照重複 upsert 應覆寫原紀錄不重複，並正確依日期區間與最新值查詢', async () => {
      const fx1: Omit<MarketFxSnapshot, 'id'> = {
        baseCurrency: 'USD',
        quoteCurrency: 'TWD',
        date: '2026-03-10',
        rate: 31.8,
        source: 'TWSE',
        updatedAt: 1000,
      };
      const fx1Updated: Omit<MarketFxSnapshot, 'id'> = {
        baseCurrency: 'USD',
        quoteCurrency: 'TWD',
        date: '2026-03-10',
        rate: 32.05,
        source: '手動輸入',
        updatedAt: 2000,
      };
      const fx2: Omit<MarketFxSnapshot, 'id'> = {
        baseCurrency: 'USD',
        quoteCurrency: 'TWD',
        date: '2026-03-12',
        rate: 32.3,
        source: 'Yahoo Finance',
        updatedAt: 3000,
      };
      const jpyFx: Omit<MarketFxSnapshot, 'id'> = {
        baseCurrency: 'JPY',
        quoteCurrency: 'TWD',
        date: '2026-03-11',
        rate: 0.215,
        source: 'Yahoo Finance',
        updatedAt: 2500,
      };

      await upsertFxSnapshot(fx1, testDb);
      await upsertFxSnapshot(fx1Updated, testDb);
      await upsertFxSnapshot(fx2, testDb);
      await upsertFxSnapshot(jpyFx, testDb);

      const usdRange = await getFxSnapshotsByRange('USD', 'TWD', '2026-03-10', '2026-03-12', testDb);
      expect(usdRange).toHaveLength(2);
      expect(usdRange.find((r) => r.date === '2026-03-10')?.rate).toBe(32.05);

      const latestFx = await getLatestFxSnapshots(testDb);
      expect(latestFx).toHaveLength(2);
      expect(latestFx.find((r) => r.baseCurrency === 'USD')?.rate).toBe(32.3);
      expect(latestFx.find((r) => r.baseCurrency === 'JPY')?.rate).toBe(0.215);
    });
  });

  describe('清空投資資料不影響日常資料庫', () => {
    it('呼叫 clearAllInvestmentData 僅清空四張投資表，絕不影響日常支出與收入資料庫', async () => {
      // 先在日常單例 db 寫入測試收支資料（測試後還原清除）
      await dailyDb.expenses.clear();
      await dailyDb.incomes.clear();

      const expId = await addExpense({
        date: '2026-03-01',
        merchant: '日常測試商店',
        paymentMethod: '現金',
        totalAmount: 250,
        isForeign: false,
        items: [{ name: '午餐', category: '餐飲', amount: 250 }],
      });
      const incId = await addIncome({
        date: '2026-03-01',
        source: '公司',
        category: '薪資',
        amount: 60000,
        isForeign: false,
      });

      try {
        const now = Date.now();
        await clearAllInvestmentData();
        const accId = await addInvestmentAccount({
          name: '預設投資帳戶',
          initialCapitalTwd: 200000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        });
        await addInvestmentEvent({
          accountId: accId,
          date: '2026-01-05',
          type: 'deposit',
          currency: 'TWD',
          amount: 50000,
          createdAt: now,
          updatedAt: now,
        });
        await upsertPriceSnapshot({
          symbol: '0050',
          date: '2026-03-01',
          price: 190,
          currency: 'TWD',
          source: 'TWSE',
          updatedAt: now,
        });
        await upsertFxSnapshot({
          baseCurrency: 'USD',
          quoteCurrency: 'TWD',
          date: '2026-03-01',
          rate: 32,
          source: 'TWSE',
          updatedAt: now,
        });

        // 清空投資資料庫
        await clearAllInvestmentData();

        expect(await getInvestmentAccounts()).toHaveLength(0);
        expect(await getInvestmentEvents()).toHaveLength(0);
        expect(await getLatestPriceSnapshots()).toHaveLength(0);
        expect(await getLatestFxSnapshots()).toHaveLength(0);

        // 驗證日常資料庫完全未受影響
        const expenses = await getExpenses();
        const incomes = await getIncomes();
        expect(expenses.some((e) => e.id === expId && e.merchant === '日常測試商店')).toBe(true);
        expect(incomes.some((i) => i.id === incId && i.amount === 60000)).toBe(true);
      } finally {
        await dailyDb.expenses.clear();
        await dailyDb.incomes.clear();
      }
    });

    it('呼叫 clearAllInvestmentData 應連動清除 localStorage 投資偏好鍵並保留無關日常偏好鍵', async () => {
      const storageMap = new Map<string, string>();
      const mockStorage = {
        getItem: (key: string) => storageMap.get(key) ?? null,
        setItem: (key: string, val: string) => {
          storageMap.set(key, String(val));
        },
        removeItem: (key: string) => {
          storageMap.delete(key);
        },
        clear: () => {
          storageMap.clear();
        },
      };
      const originalWindowDesc =
        typeof window !== 'undefined'
          ? Object.getOwnPropertyDescriptor(window, 'localStorage')
          : undefined;
      vi.stubGlobal('localStorage', mockStorage);
      if (typeof window !== 'undefined') {
        Object.defineProperty(window, 'localStorage', {
          value: mockStorage,
          configurable: true,
        });
      }

      try {
        localStorage.setItem('sanddollar_inv_preferred_symbols', '["2330","0050"]');
        localStorage.setItem('sanddollar_inv_pnl_scheme', 'red_profit');
        localStorage.setItem('sanddollar_daily_pref', 'keep_me');

        await clearAllInvestmentData();

        expect(localStorage.getItem('sanddollar_inv_preferred_symbols')).toBeNull();
        expect(localStorage.getItem('sanddollar_inv_pnl_scheme')).toBeNull();
        expect(localStorage.getItem('sanddollar_daily_pref')).toBe('keep_me');
      } finally {
        vi.unstubAllGlobals();
        if (typeof window !== 'undefined' && originalWindowDesc) {
          Object.defineProperty(window, 'localStorage', originalWindowDesc);
        }
      }
    });
  });

  describe('投資標的字典 CRUD（比照日常設定規則）', () => {
    it('應支援新增與 upsert 標的代號與選填名稱，且修改時同步批次更新歷史事件、刪除時不影響歷史事件', async () => {
      const now = Date.now();
      const accId = await addInvestmentAccount(
        { name: '台股帳戶', initialCapitalTwd: 100000, initialCapitalDate: '2026-01-01', createdAt: now, updatedAt: now },
        testDb,
      );
      const buyId = await addInvestmentEvent(
        {
          accountId: accId,
          date: '2026-02-01',
          type: 'buy',
          symbol: '0050',
          assetName: '舊台灣50',
          assetType: 'tw_etf',
          currency: 'TWD',
          quantity: 1000,
          unitPrice: 50,
          createdAt: now,
          updatedAt: now,
        },
        testDb,
      );

      const symId = await addInvestmentSymbol({ symbol: '0050', assetName: '舊台灣50' }, testDb);
      await upsertInvestmentSymbol({ symbol: '2330', assetName: '台積電' }, testDb);
      await upsertInvestmentSymbol({ symbol: '2330' }, testDb); // 不應覆蓋已有名稱

      const list = await getInvestmentSymbols(testDb);
      expect(list.map((s) => s.symbol)).toEqual(['0050', '2330']);
      expect(list.find((s) => s.symbol === '2330')?.assetName).toBe('台積電');

      // 修改 0050 名稱應同步批次更新既有歷史事件
      await updateInvestmentSymbol(symId, { symbol: '0050', assetName: '元大台灣50' }, testDb);
      const updatedEvent = (await getInvestmentEvents(testDb)).find((e) => e.id === buyId);
      expect(updatedEvent?.assetName).toBe('元大台灣50');

      // 刪除 0050 不應影響既有歷史事件
      await deleteInvestmentSymbol(symId, testDb);
      expect((await getInvestmentSymbols(testDb)).some((s) => s.symbol === '0050')).toBe(false);
      const eventAfterDelete = (await getInvestmentEvents(testDb)).find((e) => e.id === buyId);
      expect(eventAfterDelete?.symbol).toBe('0050');
      expect(eventAfterDelete?.assetName).toBe('元大台灣50');
    });
  });
});
