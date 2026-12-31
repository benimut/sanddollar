
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  db as dailyDb,
  addExpense,
  addIncome,
  getExpenses,
  getIncomes,
  clearAllDatabaseData as clearAllDailyData,
} from '@/db';
import {
  InvestmentDatabase,
  investmentDb,
  addInvestmentAccount,
  getInvestmentAccounts,
  addInvestmentEvent,
  getInvestmentEvents,
  upsertPriceSnapshot,
  upsertFxSnapshot,
  clearAllInvestmentData,
} from '@/db/investmentDb';
import { replayLedger } from '@/investment/engine/ledgerEngine';
import {
  exportInvestmentBackupData,
  previewInvestmentBackupImport,
  importInvestmentBackupData,
  exportInvestmentEventsCsv,
  exportRealizedPnlCsv,
} from '@/investment/utils/investmentBackup';
import { parseCsvRows } from '@/investment/importers/utils';
import type { InvestmentEvent } from '@/types/investment';

describe('投資模組獨立備份還原與投資設定介面行為驗證 (investmentBackup.spec.ts)', () => {
  let sourceDb: InvestmentDatabase;
  let targetDb: InvestmentDatabase;
  let dbSeq = 0;
  let activeCleanups: Array<() => void> = [];

  beforeEach(async () => {
    dbSeq += 1;
    sourceDb = new InvestmentDatabase(`TestInvBackupSourceDB_${dbSeq}_${Date.now()}`);
    targetDb = new InvestmentDatabase(`TestInvBackupTargetDB_${dbSeq}_${Date.now()}`);
    await clearAllInvestmentData(sourceDb);
    await clearAllInvestmentData(targetDb);
    await clearAllInvestmentData(investmentDb);
    await clearAllDailyData();
  });

  afterEach(async () => {
    activeCleanups.forEach((fn) => fn());
    activeCleanups = [];
    vi.restoreAllMocks();
    await clearAllInvestmentData(investmentDb);
    await clearAllDailyData();
    await sourceDb.delete();
    await targetDb.delete();
  });

  describe('1. 投資備份匯出、純合併差異預覽與安全還原 (investmentBackup.ts)', () => {
    it('exportInvestmentBackupData 應完整匯出 accounts、events、priceSnapshots、fxSnapshots 四張資料表', async () => {
      const now = 1700000000000;
      const acc1 = await addInvestmentAccount(
        {
          name: '台股主戶',
          initialCapitalTwd: 500000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        sourceDb,
      );
      const acc2 = await addInvestmentAccount(
        {
          name: '複委託帳戶',
          initialCapitalTwd: 200000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        sourceDb,
      );

      const buyId = await addInvestmentEvent(
        {
          accountId: acc1,
          date: '2026-01-10',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 900,
          fee: 100,
          tax: 0,
          createdAt: now + 1000,
          updatedAt: now + 1000,
        },
        sourceDb,
      );

      await addInvestmentEvent(
        {
          accountId: acc1,
          date: '2026-01-15',
          type: 'transfer',
          currency: 'TWD',
          amount: 50000,
          targetAccountId: acc2,
          createdAt: now + 2000,
          updatedAt: now + 2000,
        },
        sourceDb,
      );

      await addInvestmentEvent(
        {
          accountId: acc1,
          date: '2026-02-01',
          type: 'sell',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 40,
          unitPrice: 1000,
          fee: 50,
          tax: 120,
          allocationMode: 'manual',
          lotAllocations: [{ buyEventId: buyId, quantity: 40 }],
          createdAt: now + 3000,
          updatedAt: now + 3000,
        },
        sourceDb,
      );

      await upsertPriceSnapshot(
        {
          symbol: '2330',
          date: '2026-02-01',
          price: 1010,
          currency: 'TWD',
          source: 'TWSE',
          updatedAt: now + 4000,
        },
        sourceDb,
      );

      await upsertFxSnapshot(
        {
          baseCurrency: 'USD',
          quoteCurrency: 'TWD',
          date: '2026-02-01',
          rate: 32.5,
          source: 'BOT',
          updatedAt: now + 5000,
        },
        sourceDb,
      );

      const json = await exportInvestmentBackupData(sourceDb);
      const parsed = JSON.parse(json);

      expect(typeof parsed.version).toBe('number');
      expect(typeof parsed.exportedAt).toBe('string');
      expect(parsed.data).toBeDefined();
      expect(parsed.data.accounts).toHaveLength(2);
      expect(parsed.data.events).toHaveLength(3);
      expect(parsed.data.priceSnapshots).toHaveLength(1);
      expect(parsed.data.fxSnapshots).toHaveLength(1);
    });

    it('previewInvestmentBackupImport 應為純唯讀差異預覽（不寫入資料庫），並正確計算新增與略過筆數', async () => {
      const now = 1700000000000;
      const sharedAccount = {
        name: '永豐證券',
        initialCapitalTwd: 300000,
        initialCapitalDate: '2026-01-01',
        createdAt: now,
        updatedAt: now,
      };
      const existingAccId = await addInvestmentAccount(sharedAccount, targetDb);
      await addInvestmentEvent(
        {
          accountId: existingAccId,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetName: '元大台灣50',
          assetType: 'tw_etf',
          quantity: 100,
          unitPrice: 180,
          fee: 20,
          tax: 0,
          createdAt: now + 1000,
          updatedAt: now + 1000,
        },
        targetDb,
      );

      const srcAcc1 = await addInvestmentAccount(sharedAccount, sourceDb);
      const srcAcc2 = await addInvestmentAccount(
        {
          name: '新美股戶',
          initialCapitalTwd: 150000,
          initialCapitalDate: '2026-01-01',
          createdAt: now + 500,
          updatedAt: now + 500,
        },
        sourceDb,
      );
      await addInvestmentEvent(
        {
          accountId: srcAcc1,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetName: '元大台灣50',
          assetType: 'tw_etf',
          quantity: 100,
          unitPrice: 180,
          fee: 20,
          tax: 0,
          createdAt: now + 1000,
          updatedAt: now + 1000,
        },
        sourceDb,
      );
      await addInvestmentEvent(
        {
          accountId: srcAcc2,
          date: '2026-01-12',
          type: 'deposit',
          currency: 'TWD',
          amount: 50000,
          createdAt: now + 2000,
          updatedAt: now + 2000,
        },
        sourceDb,
      );

      const backupJson = await exportInvestmentBackupData(sourceDb);
      const previewRes = await previewInvestmentBackupImport(backupJson, targetDb);

      expect(previewRes.success).toBe(true);
      expect(previewRes.preview).toBeDefined();
      expect(previewRes.preview?.toAddCount.accounts).toBe(1);
      expect(previewRes.preview?.skippedCount.accounts).toBe(1);
      expect(previewRes.preview?.toAddCount.events).toBe(1);
      expect(previewRes.preview?.skippedCount.events).toBe(1);

      expect(await targetDb.accounts.count()).toBe(1);
      expect(await targetDb.events.count()).toBe(1);

      const badRes = await previewInvestmentBackupImport('{bad json', targetDb);
      expect(badRes.success).toBe(false);
    });

    it('ID 重編驗證：當目標庫已有其他帳戶與事件佔用 ID 時，合併還原能正確重編 accountId、targetAccountId 與 lotAllocations[].buyEventId', async () => {
      const now = 1700000000000;

      const existingAcc1 = await addInvestmentAccount(
        {
          name: '目標既有戶A',
          initialCapitalTwd: 400000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        targetDb,
      );
      const existingAcc2 = await addInvestmentAccount(
        {
          name: '目標既有戶B',
          initialCapitalTwd: 100000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        targetDb,
      );
      await addInvestmentEvent(
        {
          accountId: existingAcc1,
          date: '2026-01-02',
          type: 'deposit',
          currency: 'TWD',
          amount: 50000,
          createdAt: now + 100,
          updatedAt: now + 100,
        },
        targetDb,
      );
      await addInvestmentEvent(
        {
          accountId: existingAcc1,
          date: '2026-01-03',
          type: 'buy',
          currency: 'TWD',
          symbol: '0056',
          assetName: '元大高股息',
          assetType: 'tw_etf',
          quantity: 1000,
          unitPrice: 35,
          fee: 0,
          tax: 0,
          createdAt: now + 200,
          updatedAt: now + 200,
        },
        targetDb,
      );
      await addInvestmentEvent(
        {
          accountId: existingAcc2,
          date: '2026-01-04',
          type: 'deposit',
          currency: 'TWD',
          amount: 10000,
          createdAt: now + 300,
          updatedAt: now + 300,
        },
        targetDb,
      );

      const srcA = await addInvestmentAccount(
        {
          name: '匯入來源主戶',
          initialCapitalTwd: 300000,
          initialCapitalDate: '2026-01-01',
          createdAt: now + 1000,
          updatedAt: now + 1000,
        },
        sourceDb,
      );
      const srcB = await addInvestmentAccount(
        {
          name: '匯入來源副戶',
          initialCapitalTwd: 50000,
          initialCapitalDate: '2026-01-01',
          createdAt: now + 1000,
          updatedAt: now + 1000,
        },
        sourceDb,
      );

      const srcBuy1 = await addInvestmentEvent(
        {
          accountId: srcA,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 50,
          unitPrice: 500,
          fee: 0,
          tax: 0,
          createdAt: now + 2000,
          updatedAt: now + 2000,
        },
        sourceDb,
      );
      const srcBuy2 = await addInvestmentEvent(
        {
          accountId: srcA,
          date: '2026-01-06',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 50,
          unitPrice: 600,
          fee: 0,
          tax: 0,
          createdAt: now + 3000,
          updatedAt: now + 3000,
        },
        sourceDb,
      );
      await addInvestmentEvent(
        {
          accountId: srcA,
          targetAccountId: srcB,
          date: '2026-01-08',
          type: 'transfer',
          currency: 'TWD',
          amount: 40000,
          createdAt: now + 4000,
          updatedAt: now + 4000,
        },
        sourceDb,
      );
      await addInvestmentEvent(
        {
          accountId: srcA,
          date: '2026-02-01',
          type: 'sell',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 40,
          unitPrice: 700,
          fee: 0,
          tax: 0,
          allocationMode: 'manual',
          lotAllocations: [
            { buyEventId: srcBuy2, quantity: 30 },
            { buyEventId: srcBuy1, quantity: 10 },
          ],
          createdAt: now + 5000,
          updatedAt: now + 5000,
        },
        sourceDb,
      );

      const backupJson = await exportInvestmentBackupData(sourceDb);

      const importRes = await importInvestmentBackupData(backupJson, targetDb);
      expect(importRes.success).toBe(true);
      expect(importRes.importedCount.accounts).toBe(2);
      expect(importRes.importedCount.events).toBe(4);

      const finalAccounts = await getInvestmentAccounts(targetDb);
      const finalEvents = await getInvestmentEvents(targetDb);
      expect(finalAccounts).toHaveLength(4);
      expect(finalEvents).toHaveLength(7);

      const importedAccA = finalAccounts.find((a) => a.name === '匯入來源主戶');
      const importedAccB = finalAccounts.find((a) => a.name === '匯入來源副戶');
      expect(importedAccA?.id).toBeGreaterThan(2);
      expect(importedAccB?.id).toBeGreaterThan(2);

      const importedBuy1 = finalEvents.find(
        (e) => e.accountId === importedAccA!.id && e.type === 'buy' && e.unitPrice === 500,
      );
      const importedBuy2 = finalEvents.find(
        (e) => e.accountId === importedAccA!.id && e.type === 'buy' && e.unitPrice === 600,
      );
      const importedTransfer = finalEvents.find(
        (e) => e.accountId === importedAccA!.id && e.type === 'transfer',
      );
      const importedSell = finalEvents.find(
        (e) => e.accountId === importedAccA!.id && e.type === 'sell',
      );

      expect(importedBuy1?.id).toBeGreaterThan(3);
      expect(importedBuy2?.id).toBeGreaterThan(3);
      expect(importedTransfer?.targetAccountId).toBe(importedAccB!.id);
      expect(importedSell?.allocationMode).toBe('manual');
      expect(importedSell?.lotAllocations).toEqual([
        { buyEventId: importedBuy2!.id!, quantity: 30 },
        { buyEventId: importedBuy1!.id!, quantity: 10 },
      ]);

      const replay = replayLedger(finalAccounts, finalEvents);
      expect(replay.valid).toBe(true);
      expect(replay.issues).toEqual([]);

      const realized = replay.realizedTrades.find((t) => t.accountId === importedAccA!.id);
      expect(realized?.costBasis).toBeCloseTo(23000, 6);
      expect(realized?.realizedPnl).toBeCloseTo(5000, 6);
      expect(replay.accountStates[importedAccB!.id!]?.cashPools.TWD.balance).toBeCloseTo(90000, 6);
    });

    it('合併驗證：與既有事件合併後造成負現金應允許合併匯入並維持負現金餘額；超賣 (OVERSOLD_LOT) 或引用不存在買進批次則仍須嚴格阻擋並維持資料庫原狀', async () => {
      const now = 1700000000000;
      const sharedAccount = {
        name: '防呆測試帳戶',
        initialCapitalTwd: 100000,
        initialCapitalDate: '2026-01-01',
        createdAt: now,
        updatedAt: now,
      };

      const targetAccId = await addInvestmentAccount(sharedAccount, targetDb);
      await addInvestmentEvent(
        {
          accountId: targetAccId,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetName: '元大台灣50',
          assetType: 'tw_etf',
          quantity: 400,
          unitPrice: 200,
          fee: 0,
          tax: 0,
          createdAt: now + 100,
          updatedAt: now + 100,
        },
        targetDb,
      );

      const srcAccId = await addInvestmentAccount(sharedAccount, sourceDb);
      await addInvestmentEvent(
        {
          accountId: srcAccId,
          date: '2026-01-10',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 50,
          unitPrice: 1000,
          fee: 0,
          tax: 0,
          createdAt: now + 200,
          updatedAt: now + 200,
        },
        sourceDb,
      );

      const negCashJson = await exportInvestmentBackupData(sourceDb);

      const previewRes = await previewInvestmentBackupImport(negCashJson, targetDb);
      expect(previewRes.success).toBe(true);

      const importRes = await importInvestmentBackupData(negCashJson, targetDb);
      expect(importRes.success).toBe(true);
      expect(await targetDb.accounts.count()).toBe(1);
      expect(await targetDb.events.count()).toBe(2);

      const mergedAccounts = await getInvestmentAccounts(targetDb);
      const mergedEvents = await getInvestmentEvents(targetDb);
      const mergedReplay = replayLedger(mergedAccounts, mergedEvents);
      expect(mergedReplay.valid).toBe(true);
      expect(mergedReplay.accountStates[targetAccId].cashPools.TWD.balance).toBe(-30000);

      const oversellPayload = JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          accounts: [
            {
              id: 55,
              ...sharedAccount,
            },
          ],
          events: [
            {
              id: 555,
              accountId: 55,
              date: '2026-01-15',
              type: 'sell',
              currency: 'TWD',
              symbol: '0050',
              quantity: 500, // 目標庫只有 400 股 -> 超賣 100 股
              unitPrice: 220,
              fee: 0,
              tax: 0,
              createdAt: now + 300,
              updatedAt: now + 300,
            },
          ],
          priceSnapshots: [],
          fxSnapshots: [],
        },
      });

      const oversellPreview = await previewInvestmentBackupImport(oversellPayload, targetDb);
      expect(oversellPreview.success).toBe(false);
      expect(oversellPreview.error).toBeTruthy();

      const oversellImport = await importInvestmentBackupData(oversellPayload, targetDb);
      expect(oversellImport.success).toBe(false);
      expect(await targetDb.accounts.count()).toBe(1);
      expect(await targetDb.events.count()).toBe(2);

      const brokenPayload = JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          accounts: [
            {
              id: 99,
              name: '壞損備份帳戶',
              initialCapitalTwd: 200000,
              initialCapitalDate: '2026-01-01',
              createdAt: now,
              updatedAt: now,
            },
          ],
          events: [
            {
              id: 888,
              accountId: 99,
              date: '2026-01-15',
              type: 'sell',
              currency: 'TWD',
              symbol: '2330',
              quantity: 10,
              unitPrice: 900,
              allocationMode: 'manual',
              lotAllocations: [{ buyEventId: 77777, quantity: 10 }],
              createdAt: now,
              updatedAt: now,
            },
          ],
          priceSnapshots: [],
          fxSnapshots: [],
        },
      });

      const brokenPreview = await previewInvestmentBackupImport(brokenPayload, targetDb);
      expect(brokenPreview.success).toBe(false);

      const brokenImport = await importInvestmentBackupData(brokenPayload, targetDb);
      expect(brokenImport.success).toBe(false);
      expect(await targetDb.accounts.count()).toBe(1);
      expect(await targetDb.events.count()).toBe(2);
    });

    it('importInvestmentBackupData 成功合併後應保留既有投資資料，且日常記帳 db 完全不受任何影響', async () => {
      await addExpense({
        date: '2026-11-01',
        merchant: '全聯福利中心',
        paymentMethod: '現金',
        totalAmount: 350,
        isForeign: false,
        items: [{ id: 'i1', type: 'item', name: '牛奶', quantity: 1, unitPrice: 350, subtotal: 350, category: '餐飲' }],
      });
      await addIncome({
        date: '2026-11-05',
        source: '公司薪資',
        category: '薪資',
        amount: 65000,
        isForeign: false,
      });

      const now = 1700000000000;
      await addInvestmentAccount(
        {
          name: '既有投資戶',
          initialCapitalTwd: 100000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        targetDb,
      );

      await addInvestmentAccount(
        {
          name: '新併入投資戶',
          initialCapitalTwd: 250000,
          initialCapitalDate: '2026-01-01',
          createdAt: now + 500,
          updatedAt: now + 500,
        },
        sourceDb,
      );

      const backupJson = await exportInvestmentBackupData(sourceDb);
      const importRes = await importInvestmentBackupData(backupJson, targetDb);

      expect(importRes.success).toBe(true);
      expect(await targetDb.accounts.count()).toBe(2);

      const dailyExpenses = await getExpenses();
      const dailyIncomes = await getIncomes();
      expect(dailyExpenses).toHaveLength(1);
      expect(dailyExpenses[0].merchant).toBe('全聯福利中心');
      expect(dailyIncomes).toHaveLength(1);
      expect(dailyIncomes[0].amount).toBe(65000);
      expect(dailyDb.name).toBe('MobileExpenseTrackerDB');
    });

    it('exportInvestmentEventsCsv 與 exportRealizedPnlCsv 應正確輸出含 UTF-8 BOM 的 CSV 字串', () => {
      const accounts = [
        {
          id: 1,
          name: '永豐,旗艦戶',
          initialCapitalTwd: 500000,
          initialCapitalDate: '2026-01-01',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        },
      ];
      const events = [
        {
          id: 1,
          accountId: 1,
          date: '2026-01-05',
          type: 'buy' as const,
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 900,
          fee: 100,
          tax: 0,
          note: '分批"買進",測試',
          createdAt: 1700000010000,
          updatedAt: 1700000010000,
        },
        {
          id: 2,
          accountId: 1,
          date: '2026-02-01',
          type: 'sell' as const,
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 50,
          unitPrice: 1000,
          fee: 50,
          tax: 150,
          allocationMode: 'fifo' as const,
          lotAllocations: [{ buyEventId: 1, quantity: 50 }],
          createdAt: 1700000020000,
          updatedAt: 1700000020000,
        },
      ];

      const replay = replayLedger(accounts, events);
      expect(replay.valid).toBe(true);

      const eventsCsv = exportInvestmentEventsCsv(events, accounts);
      expect(eventsCsv.startsWith('\uFEFF')).toBe(true);
      expect(eventsCsv).toContain('2330');
      expect(eventsCsv).toContain('台積電');
      expect(eventsCsv).toContain('"分批""買進"",測試"');

      const pnlCsv = exportRealizedPnlCsv(replay.realizedTrades, accounts);
      expect(pnlCsv.startsWith('\uFEFF')).toBe(true);
      expect(pnlCsv).toContain('2330');
      expect(pnlCsv).toContain('4750');
    });

    it('exportInvestmentEventsCsv 與 exportRealizedPnlCsv 公式注入防護：公式前綴應前置單引號，真實負數不加單引號', () => {
      const accounts = [
        {
          id: 1,
          name: '=CMD|\' /C calc\'!A0',
          initialCapitalTwd: 500000,
          initialCapitalDate: '2026-01-01',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        },
        {
          id: 2,
          name: '+SUM(A1:A2)',
          initialCapitalTwd: 500000,
          initialCapitalDate: '2026-01-01',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        },
      ];
      const events: InvestmentEvent[] = [
        {
          id: 1,
          accountId: 1,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '-HYPERLINK("https://evil.test")',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 100,
          fee: 0,
          tax: 0,
          note: '@SUM(1,2)',
          createdAt: 1700000010000,
          updatedAt: 1700000010000,
        },
        {
          id: 2,
          accountId: 1,
          date: '2026-02-01',
          type: 'sell',
          currency: 'TWD',
          symbol: '2330',
          assetName: '\t=1+1',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 87.495,
          fee: 0,
          tax: 0,
          allocationMode: 'fifo',
          lotAllocations: [{ buyEventId: 1, quantity: 100 }],
          note: '  =1+1',
          createdAt: 1700000020000,
          updatedAt: 1700000020000,
        },
        {
          id: 3,
          accountId: 2,
          date: '2026-02-05',
          type: 'deposit',
          currency: 'TWD',
          amount: 1000,
          note: '正常備註',
          createdAt: 1700000030000,
          updatedAt: 1700000030000,
        },
      ];

      const replay = replayLedger(accounts, events);
      expect(replay.valid).toBe(true);
      expect(replay.realizedTrades[0].realizedPnl).toBeCloseTo(-1250.5, 4);

      const eventsCsv = exportInvestmentEventsCsv(events, accounts);
      const eventRows = parseCsvRows(eventsCsv.replace(/^\uFEFF/, ''));
      const eventHeader = eventRows[0];
      const accountIdx = eventHeader.indexOf('帳戶名稱');
      const assetNameIdx = eventHeader.indexOf('標的名稱');
      const noteIdx = eventHeader.indexOf('備註');

      expect(eventRows[1][accountIdx]).toBe("'=CMD|' /C calc'!A0");
      expect(eventRows[1][assetNameIdx]).toBe('\'-HYPERLINK("https://evil.test")');
      expect(eventRows[1][noteIdx]).toBe("'@SUM(1,2)");
      expect(eventRows[2][assetNameIdx]).toBe("'\t=1+1");
      expect(eventRows[2][noteIdx]).toBe("'  =1+1");
      expect(eventRows[3][accountIdx]).toBe("'+SUM(A1:A2)");

      const pnlCsv = exportRealizedPnlCsv(replay.realizedTrades, accounts);
      const pnlRows = parseCsvRows(pnlCsv.replace(/^\uFEFF/, ''));
      const pnlHeader = pnlRows[0];
      const pnlAccountIdx = pnlHeader.indexOf('帳戶名稱');
      const pnlAssetNameIdx = pnlHeader.indexOf('標的名稱');
      const pnlValueIdx = pnlHeader.findIndex((h) => h.includes('已實現損益'));
      expect(pnlValueIdx).toBeGreaterThan(-1);

      expect(pnlRows[1][pnlAccountIdx]).toBe("'=CMD|' /C calc'!A0");
      expect(pnlRows[1][pnlAssetNameIdx]).toBe("'\t=1+1");
      expect(pnlRows[1][pnlValueIdx]).toBe('-1250.5');
      expect(pnlRows[1][pnlValueIdx].startsWith("'")).toBe(false);
    });

    it('備份合併去重指紋應區分不同 tradeKind (market vs ipo) 與不同 incomeCategory (dividend vs securities_lending vs interest)', async () => {
      const sameTs = 1700000000000;
      const sharedAccount = {
        name: '測試證券帳戶',
        initialCapitalTwd: 200000,
        initialCapitalDate: '2026-01-01',
        createdAt: sameTs,
        updatedAt: sameTs,
      };

      const targetAccId = await addInvestmentAccount(sharedAccount, targetDb);
      await addInvestmentEvent(
        {
          accountId: targetAccId,
          date: '2026-03-10',
          type: 'buy',
          tradeKind: 'market',
          currency: 'TWD',
          symbol: '9901',
          assetName: '測試新股',
          assetType: 'tw_stock',
          quantity: 1000,
          unitPrice: 20,
          fee: 0,
          tax: 0,
          createdAt: sameTs,
          updatedAt: sameTs,
        } as Omit<InvestmentEvent, 'id'>,
        targetDb,
      );
      await addInvestmentEvent(
        {
          accountId: targetAccId,
          date: '2026-03-15',
          type: 'dividend',
          incomeCategory: 'dividend',
          currency: 'TWD',
          symbol: '9902',
          assetName: '測試ETF',
          amount: 500,
          fee: 0,
          createdAt: sameTs,
          updatedAt: sameTs,
        } as Omit<InvestmentEvent, 'id'>,
        targetDb,
      );

      const srcAccId = await addInvestmentAccount(sharedAccount, sourceDb);
      // 1. 與目標一般買入完全同日同價量，但 tradeKind 為 ipo -> 不得誤判重複
      await addInvestmentEvent(
        {
          accountId: srcAccId,
          date: '2026-03-10',
          type: 'buy',
          tradeKind: 'ipo',
          currency: 'TWD',
          symbol: '9901',
          assetName: '測試新股',
          assetType: 'tw_stock',
          quantity: 1000,
          unitPrice: 20,
          fee: 0,
          tax: 0,
          createdAt: sameTs,
          updatedAt: sameTs,
        } as Omit<InvestmentEvent, 'id'>,
        sourceDb,
      );
      // 2. 與目標股利同日同標的同金額，但 incomeCategory 為 securities_lending -> 不得誤判重複
      await addInvestmentEvent(
        {
          accountId: srcAccId,
          date: '2026-03-15',
          type: 'dividend',
          incomeCategory: 'securities_lending',
          currency: 'TWD',
          symbol: '9902',
          assetName: '測試ETF',
          amount: 500,
          fee: 0,
          createdAt: sameTs,
          updatedAt: sameTs,
        } as Omit<InvestmentEvent, 'id'>,
        sourceDb,
      );
      // 3. 同日同標的同金額，incomeCategory 為 interest -> 不得誤判重複
      await addInvestmentEvent(
        {
          accountId: srcAccId,
          date: '2026-03-15',
          type: 'dividend',
          incomeCategory: 'interest',
          currency: 'TWD',
          symbol: '9902',
          assetName: '測試ETF',
          amount: 500,
          fee: 0,
          createdAt: sameTs,
          updatedAt: sameTs,
        } as Omit<InvestmentEvent, 'id'>,
        sourceDb,
      );
      await addInvestmentEvent(
        {
          accountId: srcAccId,
          date: '2026-03-15',
          type: 'dividend',
          incomeCategory: 'dividend',
          currency: 'TWD',
          symbol: '9902',
          assetName: '測試ETF',
          amount: 500,
          fee: 0,
          createdAt: sameTs,
          updatedAt: sameTs,
        } as Omit<InvestmentEvent, 'id'>,
        sourceDb,
      );

      const backupJson = await exportInvestmentBackupData(sourceDb);
      const preview = await previewInvestmentBackupImport(backupJson, targetDb);
      expect(preview.success).toBe(true);
      expect(preview.preview?.toAddCount.events).toBe(3);
      expect(preview.preview?.skippedCount.events).toBe(1);

      const importRes = await importInvestmentBackupData(backupJson, targetDb);
      expect(importRes.success).toBe(true);
      expect(importRes.importedCount.events).toBe(3);
      expect(importRes.skippedCount.events).toBe(1);

      const mergedEvents = (await getInvestmentEvents(targetDb)) as Array<
        InvestmentEvent & { tradeKind?: string; incomeCategory?: string }
      >;
      expect(mergedEvents).toHaveLength(5);
      expect(mergedEvents.some((e) => e.type === 'buy' && e.tradeKind === 'ipo')).toBe(true);
      expect(mergedEvents.some((e) => e.type === 'dividend' && e.incomeCategory === 'securities_lending')).toBe(true);
      expect(mergedEvents.some((e) => e.type === 'dividend' && e.incomeCategory === 'interest')).toBe(true);
    });

    it('exportInvestmentEventsCsv 匯出字串應包含 tradeKind 與 incomeCategory 欄位與對應值', () => {
      const accounts = [
        {
          id: 1,
          name: '測試綜合帳戶',
          initialCapitalTwd: 200000,
          initialCapitalDate: '2026-01-01',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        },
      ];
      const events = [
        {
          id: 1,
          accountId: 1,
          date: '2026-03-01',
          type: 'buy' as const,
          tradeKind: 'ipo',
          currency: 'TWD',
          symbol: '9901',
          assetName: '測試新股',
          assetType: 'tw_stock',
          quantity: 1000,
          unitPrice: 20,
          fee: 70,
          tax: 0,
          createdAt: 1700000010000,
          updatedAt: 1700000010000,
        },
        {
          id: 2,
          accountId: 1,
          date: '2026-03-05',
          type: 'dividend' as const,
          incomeCategory: 'securities_lending',
          currency: 'TWD',
          symbol: '9902',
          assetName: '測試ETF',
          amount: 500,
          fee: 0,
          createdAt: 1700000020000,
          updatedAt: 1700000020000,
        },
        {
          id: 3,
          accountId: 1,
          date: '2026-03-10',
          type: 'dividend' as const,
          incomeCategory: 'interest',
          currency: 'TWD',
          amount: 200,
          fee: 0,
          createdAt: 1700000030000,
          updatedAt: 1700000030000,
        },
      ] as InvestmentEvent[];

      const csv = exportInvestmentEventsCsv(events, accounts);
      expect(csv.startsWith('\uFEFF')).toBe(true);

      const rows = parseCsvRows(csv.replace(/^\uFEFF/, ''));
      expect(rows.length).toBe(4);
      const header = rows[0];
      const tradeKindIdx = header.findIndex((col) => col.includes('tradeKind'));
      const incomeCategoryIdx = header.findIndex((col) => col.includes('incomeCategory'));
      expect(tradeKindIdx).toBeGreaterThanOrEqual(0);
      expect(incomeCategoryIdx).toBeGreaterThanOrEqual(0);

      expect(rows[1][tradeKindIdx]).toBe('ipo');
      expect(rows[2][incomeCategoryIdx]).toBe('securities_lending');
      expect(rows[3][incomeCategoryIdx]).toBe('interest');
    });

    it('備份合併去重指紋應區分不同 externalRefHash（不互相去重），同 externalRefHash 則正確識別為重複並略過', async () => {
      const sameTs = 1700000000000;
      const sharedAccount = {
        name: '合成券商帳戶',
        initialCapitalTwd: 300000,
        initialCapitalDate: '2026-01-01',
        createdAt: sameTs,
        updatedAt: sameTs,
      };

      const targetAccId = await addInvestmentAccount(sharedAccount, targetDb);
      await addInvestmentEvent(
        {
          accountId: targetAccId,
          date: '2026-04-10',
          type: 'buy',
          tradeKind: 'market',
          currency: 'TWD',
          symbol: '9901',
          assetName: '範例電子',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 50,
          fee: 7,
          tax: 0,
          externalRefHash: 'aaaa1111bbbb2222',
          createdAt: sameTs,
          updatedAt: sameTs,
        } as Omit<InvestmentEvent, 'id'>,
        targetDb,
      );

      const srcAccId = await addInvestmentAccount(sharedAccount, sourceDb);
      await addInvestmentEvent(
        {
          accountId: srcAccId,
          date: '2026-04-10',
          type: 'buy',
          tradeKind: 'market',
          currency: 'TWD',
          symbol: '9901',
          assetName: '範例電子',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 50,
          fee: 7,
          tax: 0,
          externalRefHash: 'aaaa1111bbbb2222',
          createdAt: sameTs,
          updatedAt: sameTs,
        } as Omit<InvestmentEvent, 'id'>,
        sourceDb,
      );
      await addInvestmentEvent(
        {
          accountId: srcAccId,
          date: '2026-04-10',
          type: 'buy',
          tradeKind: 'market',
          currency: 'TWD',
          symbol: '9901',
          assetName: '範例電子',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 50,
          fee: 7,
          tax: 0,
          externalRefHash: 'cccc3333dddd4444',
          createdAt: sameTs,
          updatedAt: sameTs,
        } as Omit<InvestmentEvent, 'id'>,
        sourceDb,
      );

      const backupJsonA = await exportInvestmentBackupData(sourceDb);
      const previewA = await previewInvestmentBackupImport(backupJsonA, targetDb);
      expect(previewA.success).toBe(true);
      expect(previewA.preview?.toAddCount.events).toBe(1);
      expect(previewA.preview?.skippedCount.events).toBe(1);

      const importResA = await importInvestmentBackupData(backupJsonA, targetDb);
      expect(importResA.success).toBe(true);
      expect(importResA.importedCount.events).toBe(1);
      expect(importResA.skippedCount.events).toBe(1);

      const mergedAfterA = (await getInvestmentEvents(targetDb)) as Array<
        InvestmentEvent & { externalRefHash?: string }
      >;
      expect(mergedAfterA).toHaveLength(2);
      expect(mergedAfterA.map((e) => e.externalRefHash).sort()).toEqual([
        'aaaa1111bbbb2222',
        'cccc3333dddd4444',
      ]);

      const freshTargetDb = new InvestmentDatabase(`TestInvBackupFreshTarget_${Date.now()}`);
      try {
        await clearAllInvestmentData(freshTargetDb);
        const previewB = await previewInvestmentBackupImport(backupJsonA, freshTargetDb);
        expect(previewB.success).toBe(true);
        expect(previewB.preview?.toAddCount.events).toBe(2);
        expect(previewB.preview?.skippedCount.events).toBe(0);

        const importResB = await importInvestmentBackupData(backupJsonA, freshTargetDb);
        expect(importResB.success).toBe(true);
        expect(importResB.importedCount.events).toBe(2);
        expect(await getInvestmentEvents(freshTargetDb)).toHaveLength(2);
      } finally {
        await freshTargetDb.delete();
      }
    });

    it('exportInvestmentEventsCsv 應保留既有欄位順序不變，並在 CSV 最末欄正確輸出 externalRefHash', () => {
      const accounts = [
        {
          id: 1,
          name: '合成券商帳戶',
          initialCapitalTwd: 200000,
          initialCapitalDate: '2026-01-01',
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        },
      ];
      const events = [
        {
          id: 1,
          accountId: 1,
          date: '2026-04-10',
          type: 'buy' as const,
          tradeKind: 'market',
          currency: 'TWD',
          symbol: '9901',
          assetName: '範例電子',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 50,
          fee: 7,
          tax: 0,
          externalRefHash: 'aaaa1111bbbb2222',
          createdAt: 1700000010000,
          updatedAt: 1700000010000,
        },
        {
          id: 2,
          accountId: 1,
          date: '2026-04-11',
          type: 'deposit' as const,
          currency: 'TWD',
          amount: 10000,
          fee: 0,
          createdAt: 1700000020000,
          updatedAt: 1700000020000,
        },
      ] as InvestmentEvent[];

      const csv = exportInvestmentEventsCsv(events, accounts);
      expect(csv.startsWith('\uFEFF')).toBe(true);

      const rows = parseCsvRows(csv.replace(/^\uFEFF/, ''));
      expect(rows).toHaveLength(3);

      const header = rows[0];
      expect(header.slice(0, 26)).toEqual([
        '日期',
        '帳戶名稱',
        '事件類型',
        '交易種類(tradeKind)',
        '收益分類(incomeCategory)',
        '幣別',
        '標的代號',
        '標的名稱',
        '資產類型',
        '股數',
        '單價',
        '金額',
        '手續費',
        '手續費幣別',
        '交易稅',
        '台幣約當金額',
        '目標帳戶',
        '換匯來源幣別',
        '換匯來源金額',
        '換匯目標幣別',
        '換匯目標金額',
        '沖銷模式',
        '公司行動種類',
        '比例分子',
        '比例分母',
        '備註',
      ]);
      expect(header[header.length - 1]).toBe('externalRefHash');
      expect(rows[1][header.length - 1]).toBe('aaaa1111bbbb2222');
      expect(rows[2][header.length - 1]).toBe('');
    });

    it('跨機備份匯入預覽與寫入應剝除日常帳本關聯鍵（syncedDailyType / syncedDailyRecordId）', async () => {
      const now = 1700000000000;
      const backupPayload = {
        version: 1,
        exportedAt: '2026-03-01T00:00:00.000Z',
        data: {
          accounts: [
            {
              id: 1,
              name: '跨機測試帳戶',
              initialCapitalTwd: 200000,
              initialCapitalDate: '2026-01-01',
              createdAt: now,
              updatedAt: now,
            },
          ],
          events: [
            {
              id: 1,
              accountId: 1,
              date: '2026-02-01',
              type: 'deposit',
              currency: 'TWD',
              amount: 30000,
              syncedDailyType: 'expense',
              syncedDailyRecordId: 99,
              createdAt: now + 1000,
              updatedAt: now + 1000,
            },
            {
              id: 2,
              accountId: 1,
              date: '2026-02-02',
              type: 'withdraw',
              currency: 'TWD',
              amount: 10000,
              syncedDailyType: 'income',
              syncedDailyRecordId: 105,
              createdAt: now + 2000,
              updatedAt: now + 2000,
            },
            {
              id: 3,
              accountId: 1,
              date: '2026-02-03',
              type: 'dividend',
              currency: 'TWD',
              symbol: '2330',
              assetName: '台積電',
              assetType: 'tw_stock',
              amount: 2500,
              syncedDailyType: 'income',
              syncedDailyRecordId: 106,
              createdAt: now + 3000,
              updatedAt: now + 3000,
            },
          ],
          priceSnapshots: [],
          fxSnapshots: [],
        },
      };

      const backupJson = JSON.stringify(backupPayload);
      const previewRes = await previewInvestmentBackupImport(backupJson, targetDb);
      expect(previewRes.success).toBe(true);
      expect(previewRes.preview).toBeDefined();

      const previewEvents = (
        previewRes.preview as unknown as { toAdd: { events: Array<Record<string, unknown>> } }
      ).toAdd.events;
      expect(previewEvents).toHaveLength(3);
      for (const evt of previewEvents) {
        expect(evt.syncedDailyType).toBeUndefined();
        expect(evt.syncedDailyRecordId).toBeUndefined();
        expect(Object.prototype.hasOwnProperty.call(evt, 'syncedDailyType')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(evt, 'syncedDailyRecordId')).toBe(false);
      }

      const importRes = await importInvestmentBackupData(backupJson, targetDb);
      expect(importRes.success).toBe(true);
      expect(importRes.importedCount.events).toBe(3);

      const savedEvents = (await targetDb.events.toArray()) as unknown as Array<
        Record<string, unknown>
      >;
      expect(savedEvents).toHaveLength(3);
      for (const evt of savedEvents) {
        expect(evt.syncedDailyType).toBeUndefined();
        expect(evt.syncedDailyRecordId).toBeUndefined();
        expect(Object.prototype.hasOwnProperty.call(evt, 'syncedDailyType')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(evt, 'syncedDailyRecordId')).toBe(false);
      }
    });

    it('四張核心表欄位白名單清洗：accounts、events、priceSnapshots、fxSnapshots 應剝除未知屬性', async () => {
      const now = 1700000000000;
      const backupPayload = {
        version: 1,
        exportedAt: '2026-03-01T00:00:00.000Z',
        data: {
          accounts: [
            {
              id: 1,
              name: '白名單測試帳戶',
              initialCapitalTwd: 100000,
              initialCapitalDate: '2026-01-01',
              createdAt: now,
              updatedAt: now,
              injectedProp: 'evil',
              unexpectedFlag: true,
            },
          ],
          events: [
            {
              id: 1,
              accountId: 1,
              date: '2026-02-10',
              type: 'deposit',
              currency: 'TWD',
              amount: 50000,
              createdAt: now + 1000,
              updatedAt: now + 1000,
              injectedProp: 'evil',
              unexpectedFlag: true,
            },
          ],
          priceSnapshots: [
            {
              symbol: '2330',
              date: '2026-02-10',
              price: 980,
              currency: 'TWD',
              source: 'TWSE',
              updatedAt: now + 2000,
              injectedProp: 'evil',
              unexpectedFlag: true,
            },
          ],
          fxSnapshots: [
            {
              baseCurrency: 'USD',
              quoteCurrency: 'TWD',
              date: '2026-02-10',
              rate: 32.4,
              source: 'BOT',
              updatedAt: now + 3000,
              injectedProp: 'evil',
              unexpectedFlag: true,
            },
          ],
        },
      };

      const backupJson = JSON.stringify(backupPayload);
      const previewRes = await previewInvestmentBackupImport(backupJson, targetDb);
      expect(previewRes.success).toBe(true);

      const previewToAdd = (
        previewRes.preview as unknown as {
          toAdd: {
            accounts: Array<Record<string, unknown>>;
            events: Array<Record<string, unknown>>;
            priceSnapshots: Array<Record<string, unknown>>;
            fxSnapshots: Array<Record<string, unknown>>;
          };
        }
      ).toAdd;

      for (const row of [
        ...previewToAdd.accounts,
        ...previewToAdd.events,
        ...previewToAdd.priceSnapshots,
        ...previewToAdd.fxSnapshots,
      ]) {
        expect(row.injectedProp).toBeUndefined();
        expect(row.unexpectedFlag).toBeUndefined();
        expect(Object.prototype.hasOwnProperty.call(row, 'injectedProp')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(row, 'unexpectedFlag')).toBe(false);
      }

      const importRes = await importInvestmentBackupData(backupJson, targetDb);
      expect(importRes.success).toBe(true);

      const savedAccounts = (await targetDb.accounts.toArray()) as unknown as Array<
        Record<string, unknown>
      >;
      const savedEvents = (await targetDb.events.toArray()) as unknown as Array<
        Record<string, unknown>
      >;
      const savedPrices = (await targetDb.priceSnapshots.toArray()) as unknown as Array<
        Record<string, unknown>
      >;
      const savedFx = (await targetDb.fxSnapshots.toArray()) as unknown as Array<
        Record<string, unknown>
      >;

      expect(savedAccounts).toHaveLength(1);
      expect(savedEvents).toHaveLength(1);
      expect(savedPrices).toHaveLength(1);
      expect(savedFx).toHaveLength(1);

      for (const row of [...savedAccounts, ...savedEvents, ...savedPrices, ...savedFx]) {
        expect(row.injectedProp).toBeUndefined();
        expect(row.unexpectedFlag).toBeUndefined();
        expect(Object.prototype.hasOwnProperty.call(row, 'injectedProp')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(row, 'unexpectedFlag')).toBe(false);
      }
    });

    it('無效 priceSnapshots 或 fxSnapshots（非物件、缺必填欄位或 price/rate <= 0 或 null）應阻擋預覽與匯入', async () => {
      const now = 1700000000000;
      await addInvestmentAccount(
        {
          name: '目標保留帳戶',
          initialCapitalTwd: 50000,
          initialCapitalDate: '2026-01-01',
          createdAt: now,
          updatedAt: now,
        },
        targetDb
      );

      const basePayload = {
        version: 1,
        exportedAt: '2026-03-01T00:00:00.000Z',
        data: {
          accounts: [
            {
              id: 1,
              name: '新匯入帳戶',
              initialCapitalTwd: 100000,
              initialCapitalDate: '2026-01-01',
              createdAt: now + 100,
              updatedAt: now + 100,
            },
          ],
          events: [],
          priceSnapshots: [] as unknown[],
          fxSnapshots: [] as unknown[],
        },
      };

      const invalidPriceCases: unknown[] = [
        null,
        'invalid-row',
        { symbol: '   ', date: '2026-02-10', price: 100, currency: 'TWD', source: 'TWSE', updatedAt: now },
        { symbol: '2330', date: '', price: 100, currency: 'TWD', source: 'TWSE', updatedAt: now },
        { symbol: '2330', date: '2026-02-10', price: 0, currency: 'TWD', source: 'TWSE', updatedAt: now },
        { symbol: '2330', date: '2026-02-10', price: -5, currency: 'TWD', source: 'TWSE', updatedAt: now },
        { symbol: '2330', date: '2026-02-10', price: null, currency: 'TWD', source: 'TWSE', updatedAt: now },
      ];

      for (const badPrice of invalidPriceCases) {
        const json = JSON.stringify({
          ...basePayload,
          data: { ...basePayload.data, priceSnapshots: [badPrice] },
        });
        const previewRes = await previewInvestmentBackupImport(json, targetDb);
        expect(previewRes.success).toBe(false);
        const importRes = await importInvestmentBackupData(json, targetDb);
        expect(importRes.success).toBe(false);
      }

      const invalidFxCases: unknown[] = [
        null,
        'invalid-fx',
        { baseCurrency: ' ', quoteCurrency: 'TWD', date: '2026-02-10', rate: 32, source: 'BOT', updatedAt: now },
        { baseCurrency: 'USD', quoteCurrency: '', date: '2026-02-10', rate: 32, source: 'BOT', updatedAt: now },
        { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '  ', rate: 32, source: 'BOT', updatedAt: now },
        { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-02-10', rate: 0, source: 'BOT', updatedAt: now },
        { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-02-10', rate: -1.5, source: 'BOT', updatedAt: now },
        { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-02-10', rate: null, source: 'BOT', updatedAt: now },
      ];

      for (const badFx of invalidFxCases) {
        const json = JSON.stringify({
          ...basePayload,
          data: { ...basePayload.data, fxSnapshots: [badFx] },
        });
        const previewRes = await previewInvestmentBackupImport(json, targetDb);
        expect(previewRes.success).toBe(false);
        const importRes = await importInvestmentBackupData(json, targetDb);
        expect(importRes.success).toBe(false);
      }

      expect(await targetDb.accounts.count()).toBe(1);
      expect(await targetDb.events.count()).toBe(0);
      expect(await targetDb.priceSnapshots.count()).toBe(0);
      expect(await targetDb.fxSnapshots.count()).toBe(0);
    });
  });

});
