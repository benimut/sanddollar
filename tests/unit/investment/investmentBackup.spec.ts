/**
 * @file investmentBackup.spec.ts
 * @description 投資模組獨立備份還原（investmentBackup.ts）、CSV 匯出與投資設定頁面（InvestmentSettingsView.vue）行為驗證測試
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick, type ComponentPublicInstance } from 'vue';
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
import InvestmentSettingsView from '@/components/investment/InvestmentSettingsView.vue';

/** 掛載測試結果結構 */
interface MountResult {
  app: ReturnType<typeof createApp>;
  vm: ComponentPublicInstance;
  container: HTMLElement;
  cleanup: () => void;
}

/**
 * 將 Vue 元件掛載至真實 DOM 容器中
 */
function mountSettingsView(props: Record<string, unknown> = {}): MountResult {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const app = createApp(InvestmentSettingsView, props);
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

/**
 * 等待 Vue 響應式週期與非同步操作完成
 */
async function flushAsync(ms = 70): Promise<void> {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, ms));
  await nextTick();
}

/**
 * 模擬為 <input type="file"> 注入檔案並觸發 change 事件
 */
function dispatchFileUpload(fileInput: HTMLInputElement, file: File): void {
  Object.defineProperty(fileInput, 'files', {
    value: [file],
    configurable: true,
  });
  fileInput.dispatchEvent(new Event('change', { bubbles: true }));
}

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

  // ============================================================================
  // 1. 投資 JSON 備份與合併還原工具（src/investment/utils/investmentBackup.ts）
  // ============================================================================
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

      // 來源庫有 1 個與目標庫重複的帳戶＋事件，以及 1 個新帳戶＋新事件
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

      // 確認純預覽絕未改動資料庫
      expect(await targetDb.accounts.count()).toBe(1);
      expect(await targetDb.events.count()).toBe(1);

      // 非法 JSON 應回報失敗
      const badRes = await previewInvestmentBackupImport('{bad json', targetDb);
      expect(badRes.success).toBe(false);
    });

    it('ID 重編驗證：當目標庫已有其他帳戶與事件佔用 ID 時，合併還原能正確重編 accountId、targetAccountId 與 lotAllocations[].buyEventId', async () => {
      const now = 1700000000000;

      // 1. 先在目標庫建立干擾用的既有帳戶與事件，讓新寫入的 ID 必然位移（不為 1, 2）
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

      // 2. 在來源庫建立兩帳戶、兩筆買進、一筆跨帳轉帳與一筆手動個別辨認賣出（舊 ID 分別為 1,2 與 1,2,3,4）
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
      // 跨帳戶轉帳（srcA -> srcB）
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
      // 手動個別辨認賣出：指定沖銷第 2 批（30股）與第 1 批（10股）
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

      // 3. 執行合併還原至目標庫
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

      // 4. 全時間軸帳務重放必須完全合法，且個別辨認成本正確：30*600 + 10*500 = 23000，損益 40*700 - 23000 = 5000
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

      // 目標庫在該帳戶已花掉 80,000，僅剩 20,000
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

      // 情境 A：備份檔在同一帳戶買入 50,000（合併後餘額為負 -30,000）-> 應允許預覽與合併匯入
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

      // 情境 B：賣出超賣 (OVERSOLD_LOT) 仍必須嚴格阻擋並維持資料庫原狀（仍只有 1 個帳戶、2 筆事件）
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

      // 情境 C：賣出事件引用不存在的 buyEventId 仍必須嚴格阻擋並維持資料庫原狀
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
      // 預先於日常 db 寫入支出與收入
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

      // 日常記帳 db 資料完全不受影響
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
      // 含逗號與引號應有 CSV 引號跳脫
      expect(eventsCsv).toContain('"分批""買進"",測試"');

      const pnlCsv = exportRealizedPnlCsv(replay.realizedTrades, accounts);
      expect(pnlCsv.startsWith('\uFEFF')).toBe(true);
      expect(pnlCsv).toContain('2330');
      expect(pnlCsv).toContain('4750'); // (50*1000 - 50 - 150) - (50*(900+1)) = 49800 - 45050 = 4750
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
      // 確認真實負數損益：(100 * 87.495) - (100 * 100) = -1250.5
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
      // 真實負數數值不可前置單引號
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

      // 目標資料庫：既有一般買入 (market) 與一般現金股利 (dividend)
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

      // 來源資料庫：同帳戶、同日、同標的、同金額與同 createdAt，但 tradeKind / incomeCategory 不同 + 1 筆完全相同之重複對照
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
      // 4. 完全相同的 dividend（對照驗證：真正重複的事件仍應略過）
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

      // 目標庫已有 1 筆帶 externalRefHash = 'aaaa1111bbbb2222' 之買入事件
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

      // 情境 A：來源庫有 2 筆完全同日同帳戶同標的同股數同單價同手續費，但其中 1 筆同 externalRefHash、另 1 筆不同 externalRefHash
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

      // 情境 B：空白目標庫匯入同時包含兩筆不同 externalRefHash 的同日同股數同價量事件 -> 兩筆皆判定為新增（不互相去重）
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
      // 保留既有前 26 欄順序不變，且最末欄為 externalRefHash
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

      // 確認資料庫維持不變
      expect(await targetDb.accounts.count()).toBe(1);
      expect(await targetDb.events.count()).toBe(0);
      expect(await targetDb.priceSnapshots.count()).toBe(0);
      expect(await targetDb.fxSnapshots.count()).toBe(0);
    });
  });

  // ============================================================================
  // 2. 投資設定與帳戶管理介面（InvestmentSettingsView.vue）
  // ============================================================================
  describe('2. 投資設定與帳戶管理介面行為驗證 (InvestmentSettingsView.vue)', () => {
    let originalLocalStorageDescriptor: PropertyDescriptor | undefined;
    let mockStorageMap: Map<string, string>;
    let fetchSpy: ReturnType<typeof vi.spyOn> | undefined;

    beforeEach(() => {
      originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
      mockStorageMap = new Map<string, string>();
      Object.defineProperty(window, 'localStorage', {
        value: {
          getItem: (key: string) => mockStorageMap.get(key) ?? null,
          setItem: (key: string, val: string) => {
            mockStorageMap.set(key, String(val));
          },
          removeItem: (key: string) => {
            mockStorageMap.delete(key);
          },
          clear: () => {
            mockStorageMap.clear();
          },
        },
        configurable: true,
      });

      // 攔截設定頁掛載時主動發出的公開行情與標的對照表請求，避免測試環境嘗試真實連線 localhost:3000 產生 ECONNREFUSED
      fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;

        if (url.includes('/api/market/tracked')) {
          return new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (url.includes('/api/market/symbols')) {
          return new Response(
            JSON.stringify({
              items: [],
              updatedAt: '2026-01-01T00:00:00Z',
              errors: [],
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }

        return new Response(JSON.stringify({ error: `未預期之測試請求：${url}` }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      });
    });

    afterEach(() => {
      fetchSpy?.mockRestore();
      fetchSpy = undefined;
      mockStorageMap.clear();
      if (originalLocalStorageDescriptor) {
        Object.defineProperty(window, 'localStorage', originalLocalStorageDescriptor);
      }
    });

    /** 輔助：依關鍵字或選擇器找按鈕 */
    function findButton(container: HTMLElement, keyword: string, selector?: string): HTMLButtonElement | null {
      if (selector) {
        const el = container.querySelector(selector) as HTMLButtonElement | null;
        if (el) return el;
      }
      return (
        (Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes(keyword),
        ) as HTMLButtonElement | undefined) ?? null
      );
    }

    it('應支援投資帳戶新增與編輯，並阻擋刪除仍在交易中的帳戶且顯示錯誤訊息', async () => {
      // 預先建立「有交易帳戶」與「閒置帳戶」
      const activeAccId = await addInvestmentAccount(
        {
          name: '交易中帳戶',
          initialCapitalTwd: 200000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );
      await addInvestmentEvent(
        {
          accountId: activeAccId,
          date: '2026-01-05',
          type: 'deposit',
          currency: 'TWD',
          amount: 50000,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );
      await addInvestmentAccount(
        {
          name: '待編輯閒置帳戶',
          initialCapitalTwd: 50000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );

      const { container, cleanup } = mountSettingsView();
      activeCleanups.push(cleanup);
      await flushAsync(80);

      expect(container.textContent).toContain('交易中帳戶');
      expect(container.textContent).toContain('待編輯閒置帳戶');

      // 1. 新增帳戶
      const openAddBtn = findButton(container, '新增帳戶', '[data-testid="btn-open-add-account"]');
      if (openAddBtn && !container.querySelector('[data-testid="input-account-name"]')) {
        openAddBtn.click();
        await flushAsync(40);
      }

      const nameInput = (container.querySelector('[data-testid="input-account-name"]') ||
        container.querySelector('#inv-account-name') ||
        container.querySelector('input[placeholder*="帳戶名稱"]')) as HTMLInputElement | null;
      const capitalInput = (container.querySelector('[data-testid="input-account-capital"]') ||
        container.querySelector('#inv-account-capital') ||
        container.querySelector('input[type="number"]')) as HTMLInputElement | null;
      const dateInput = (container.querySelector('[data-testid="input-account-date"]') ||
        container.querySelector('#inv-account-date') ||
        container.querySelector('input[type="date"]')) as HTMLInputElement | null;

      expect(nameInput, '必須提供帳戶名稱輸入框').not.toBeNull();
      expect(capitalInput, '必須提供起始資金輸入框').not.toBeNull();
      expect(dateInput, '必須提供起始基準日輸入框').not.toBeNull();

      nameInput!.value = '新開複委託帳戶';
      nameInput!.dispatchEvent(new Event('input', { bubbles: true }));
      capitalInput!.value = '120000';
      capitalInput!.dispatchEvent(new Event('input', { bubbles: true }));
      dateInput!.value = '2026-02-01';
      dateInput!.dispatchEvent(new Event('input', { bubbles: true }));
      await flushAsync(30);

      const submitAddBtn = findButton(container, '新增', '[data-testid="btn-submit-account"]') ??
        findButton(container, '儲存');
      expect(submitAddBtn).not.toBeNull();
      submitAddBtn!.click();
      await flushAsync(80);

      expect(container.textContent).toContain('新開複委託帳戶');
      expect((await getInvestmentAccounts(investmentDb)).some((a) => a.name === '新開複委託帳戶')).toBe(
        true,
      );

      // 2. 編輯「待編輯閒置帳戶」
      const idleRow = Array.from(container.querySelectorAll('[data-testid^="account-item-"], li, tr, div')).find(
        (el) => el.textContent?.includes('待編輯閒置帳戶') && el.querySelector('button'),
      ) as HTMLElement | undefined;
      const editBtn = idleRow
        ? (Array.from(idleRow.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('編輯'),
          ) as HTMLButtonElement | undefined)
        : undefined;
      expect(editBtn, '帳戶列表項目應有編輯按鈕').toBeDefined();
      editBtn!.click();
      await flushAsync(40);

      // 管理 #1：行內編輯表單必須包含 4 個對應 <label>
      const editLabelsText = Array.from(container.querySelectorAll('label'))
        .map((l) => l.textContent?.trim() || '')
        .join(' | ');
      expect(editLabelsText).toContain('帳戶名稱');
      expect(editLabelsText).toContain('起始資金 (TWD)');
      expect(editLabelsText).toContain('起始基準日');
      expect(editLabelsText).toContain('備註（選填）');

      const editNameInput = (container.querySelector('[data-testid="input-edit-account-name"]') ||
        container.querySelector('[data-testid="input-account-name"]') ||
        container.querySelector('input[type="text"]')) as HTMLInputElement | null;
      expect(editNameInput).not.toBeNull();
      editNameInput!.value = '已更名閒置帳戶';
      editNameInput!.dispatchEvent(new Event('input', { bubbles: true }));
      await flushAsync(20);

      const saveEditBtn = findButton(container, '儲存', '[data-testid="btn-save-account"]') ??
        findButton(container, '確認');
      saveEditBtn?.click();
      await flushAsync(80);

      expect(container.textContent).toContain('已更名閒置帳戶');
      expect((await getInvestmentAccounts(investmentDb)).some((a) => a.name === '已更名閒置帳戶')).toBe(
        true,
      );

      // 3. 嘗試刪除「交易中帳戶」，應阻擋刪除並顯示錯誤訊息
      const activeRow = Array.from(container.querySelectorAll('[data-testid^="account-item-"], li, tr, div')).find(
        (el) => el.textContent?.includes('交易中帳戶') && el.querySelector('button'),
      ) as HTMLElement | undefined;
      const deleteActiveBtn = activeRow
        ? (Array.from(activeRow.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('刪除'),
          ) as HTMLButtonElement | undefined)
        : undefined;
      expect(deleteActiveBtn, '帳戶列表項目應有刪除按鈕').toBeDefined();
      deleteActiveBtn!.click();
      await flushAsync(80);

      // 不可刪除，資料庫仍保有「交易中帳戶」，且畫面顯示錯誤提示
      expect((await getInvestmentAccounts(investmentDb)).some((a) => a.name === '交易中帳戶')).toBe(
        true,
      );
      expect(container.textContent).toMatch(/無法刪除|尚有|交易|關聯/);

      // 4. 刪除「已更名閒置帳戶」應成功移除
      const updatedIdleRow = Array.from(
        container.querySelectorAll('[data-testid^="account-item-"], li, tr, div'),
      ).find((el) => el.textContent?.includes('已更名閒置帳戶') && el.querySelector('button')) as
        | HTMLElement
        | undefined;
      const deleteIdleBtn = updatedIdleRow
        ? (Array.from(updatedIdleRow.querySelectorAll('button')).find((b) =>
            b.textContent?.includes('刪除'),
          ) as HTMLButtonElement | undefined)
        : undefined;
      expect(deleteIdleBtn).toBeDefined();
      deleteIdleBtn!.click();
      await flushAsync(80);

      expect((await getInvestmentAccounts(investmentDb)).some((a) => a.name === '已更名閒置帳戶')).toBe(
        false,
      );
    });

    it('應支援投資備份匯出與合併預覽確認對話框（無覆寫選項，取消不寫入、確認才合併寫入）', async () => {
      await addInvestmentAccount(
        {
          name: '本地原有帳戶',
          initialCapitalTwd: 100000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );

      // 準備來源備份檔（包含 1 筆新帳戶）
      await addInvestmentAccount(
        {
          name: '備份合併帳戶',
          initialCapitalTwd: 300000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now() + 1000,
          updatedAt: Date.now() + 1000,
        },
        sourceDb,
      );
      const backupJson = await exportInvestmentBackupData(sourceDb);

      const capturedBlobs: Blob[] = [];
      const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
        if (obj instanceof Blob) capturedBlobs.push(obj);
        return 'blob:mock-inv-backup-url';
      });
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

      const { container, cleanup } = mountSettingsView();
      activeCleanups.push(cleanup);
      await flushAsync(80);

      // 1. 測試匯出投資備份 JSON
      const exportBtn = findButton(container, '匯出投資備份', '[data-testid="btn-export-inv-backup"]') ??
        findButton(container, '匯出備份');
      expect(exportBtn, '必須提供匯出投資備份按鈕').not.toBeNull();
      exportBtn!.click();
      await flushAsync(80);

      expect(createObjectUrlSpy).toHaveBeenCalled();
      expect(capturedBlobs.length).toBeGreaterThan(0);
      const exportedText = await capturedBlobs[0].text();
      const exportedObj = JSON.parse(exportedText);
      expect(exportedObj.data).toHaveProperty('accounts');
      expect(exportedObj.data).toHaveProperty('events');
      expect(exportedObj.data).toHaveProperty('priceSnapshots');
      expect(exportedObj.data).toHaveProperty('fxSnapshots');

      // 2. 選取備份檔，應先呈現合併預覽對話框且不寫入資料庫，且無直接覆寫選項
      const fileInput = (container.querySelector('[data-testid="input-import-inv-backup"]') ||
        container.querySelector('input[type="file"][accept*="json"]') ||
        container.querySelector('input[type="file"]')) as HTMLInputElement | null;
      expect(fileInput, '必須提供投資備份 JSON 檔案輸入').not.toBeNull();

      const jsonFile = new File([backupJson], 'inv-backup.json', { type: 'application/json' });
      dispatchFileUpload(fileInput!, jsonFile);
      await flushAsync(100);

      // 預覽確認對話框應開啟，顯示新增/略過統計，且不可有覆寫模式選項
      expect(container.textContent).toMatch(/預覽|新增|略過/);
      expect(container.textContent).not.toContain('覆寫現有資料');
      expect(container.textContent).not.toContain('清空並覆寫');
      expect(await investmentDb.accounts.count()).toBe(1);

      // 先點擊取消：資料庫應仍只有 1 筆帳戶
      const cancelBtn = findButton(container, '取消', '[data-testid="btn-cancel-inv-backup-import"]');
      expect(cancelBtn, '預覽對話框應具備取消按鈕').not.toBeNull();
      cancelBtn!.click();
      await flushAsync(60);
      expect(await investmentDb.accounts.count()).toBe(1);

      // 再次選檔並點擊確認合併：資料庫才寫入變成 2 筆帳戶
      dispatchFileUpload(fileInput!, new File([backupJson], 'inv-backup.json', { type: 'application/json' }));
      await flushAsync(100);

      const confirmBtn = findButton(container, '確認匯入', '[data-testid="btn-confirm-inv-backup-import"]') ??
        findButton(container, '確認合併') ??
        findButton(container, '確認');
      expect(confirmBtn, '預覽對話框應具備確認匯入按鈕').not.toBeNull();
      confirmBtn!.click();
      await flushAsync(100);

      const finalAccounts = await getInvestmentAccounts(investmentDb);
      expect(finalAccounts).toHaveLength(2);
      expect(finalAccounts.map((a) => a.name)).toEqual(
        expect.arrayContaining(['本地原有帳戶', '備份合併帳戶']),
      );
    });

    it('空白初始狀態預設選取綠賺紅賠，切換紅賺綠賠／綠賺紅賠應更新 localStorage (sanddollar_inv_pnl_scheme) 並於重掛載後維持狀態', async () => {
      /** 輔助：判斷選項控制項在 UI 上是否呈現選取狀態 */
      const isSchemeSelected = (el: HTMLElement): boolean => {
        if (el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox')) {
          return el.checked;
        }
        if (el.getAttribute('aria-pressed') === 'true') return true;
        if (el.getAttribute('aria-pressed') === 'false') return false;
        if (el.getAttribute('aria-checked') === 'true') return true;
        if (el.getAttribute('aria-checked') === 'false') return false;
        if (el.getAttribute('data-selected') === 'true') return true;
        const cls = el.className || '';
        return (
          cls.includes('border-teal-600') ||
          cls.includes('bg-teal-50') ||
          cls.includes('border-emerald-') ||
          cls.includes('bg-emerald-') ||
          cls.includes('border-rose-') ||
          cls.includes('bg-rose-')
        );
      };

      /** 輔助：尋找盈虧配色選項控制項 */
      const findSchemeControl = (
        container: HTMLElement,
        selectors: string[],
        textPatterns: RegExp[],
      ): HTMLElement | undefined => {
        for (const sel of selectors) {
          const found = container.querySelector(sel) as HTMLElement | null;
          if (found) return found;
        }
        return Array.from(container.querySelectorAll('button, label')).find((el) =>
          textPatterns.some((pattern) => pattern.test(el.textContent ?? '')),
        ) as HTMLElement | undefined;
      };

      const findGreenUpControl = (container: HTMLElement) =>
        findSchemeControl(
          container,
          [
            '[data-testid="pnl-scheme-green-up"]',
            '[data-testid="pnl-scheme-intl"]',
            'input[value="green_up"]',
            'input[value="intl"]',
            'input[value="global"]',
          ],
          [/綠賺紅賠/, /綠漲紅跌/],
        );

      const findRedUpControl = (container: HTMLElement) =>
        findSchemeControl(
          container,
          [
            '[data-testid="pnl-scheme-red-up"]',
            '[data-testid="pnl-scheme-tw"]',
            'input[value="red_up"]',
            'input[value="tw"]',
          ],
          [/紅賺綠賠/, /紅漲綠跌/],
        );

      // 1. 空白初始狀態（未設定 localStorage）掛載元件：預設應選取「綠賺紅賠」，而非台股「紅漲綠跌」
      window.localStorage.removeItem('sanddollar_inv_pnl_scheme');
      const mount1 = mountSettingsView();
      activeCleanups.push(mount1.cleanup);
      await flushAsync(60);

      const greenUpBtn1 = findGreenUpControl(mount1.container);
      const redUpBtn1 = findRedUpControl(mount1.container);
      expect(greenUpBtn1, '必須提供「綠賺紅賠」盈虧配色切換控制項').toBeDefined();
      expect(redUpBtn1, '必須提供「紅賺綠賠」盈虧配色切換控制項').toBeDefined();

      // 管理 #3：標題為「盈虧顯示」，按鈕文字不含括號
      expect(mount1.container.textContent).toContain('盈虧顯示');
      expect(greenUpBtn1!.textContent?.trim()).toBe('綠賺紅賠');
      expect(redUpBtn1!.textContent?.trim()).toBe('紅賺綠賠');

      expect(isSchemeSelected(greenUpBtn1!), '未設定 localStorage 時預設應選取「綠賺紅賠」').toBe(true);
      expect(isSchemeSelected(redUpBtn1!), '未設定 localStorage 時不應預設選取「紅賺綠賠 / 紅漲綠跌」').toBe(false);

      const initialStored = window.localStorage.getItem('sanddollar_inv_pnl_scheme');
      if (initialStored !== null) {
        expect(['green_up', 'intl']).toContain(initialStored);
      }

      // 2. 點擊切換為「紅賺綠賠」：應寫入 'red_up' 或 'tw'，且重掛載後維持選取「紅賺綠賠」
      redUpBtn1!.click();
      await flushAsync(50);

      const redScheme = window.localStorage.getItem('sanddollar_inv_pnl_scheme');
      expect(['red_up', 'tw']).toContain(redScheme);
      expect(isSchemeSelected(redUpBtn1!)).toBe(true);
      expect(isSchemeSelected(greenUpBtn1!)).toBe(false);

      mount1.cleanup();
      const mount2 = mountSettingsView();
      activeCleanups.push(mount2.cleanup);
      await flushAsync(60);

      expect(window.localStorage.getItem('sanddollar_inv_pnl_scheme')).toBe(redScheme);
      const greenUpBtn2 = findGreenUpControl(mount2.container);
      const redUpBtn2 = findRedUpControl(mount2.container);
      expect(greenUpBtn2).toBeDefined();
      expect(redUpBtn2).toBeDefined();
      expect(isSchemeSelected(redUpBtn2!), '重掛載後應維持「紅賺綠賠」選取狀態').toBe(true);
      expect(isSchemeSelected(greenUpBtn2!)).toBe(false);

      // 3. 再次點擊切換回「綠賺紅賠」：應更新 localStorage，且重掛載後維持選取「綠賺紅賠」
      greenUpBtn2!.click();
      await flushAsync(50);

      const greenScheme = window.localStorage.getItem('sanddollar_inv_pnl_scheme');
      expect(['green_up', 'intl']).toContain(greenScheme);
      expect(isSchemeSelected(greenUpBtn2!)).toBe(true);
      expect(isSchemeSelected(redUpBtn2!)).toBe(false);

      mount2.cleanup();
      const mount3 = mountSettingsView();
      activeCleanups.push(mount3.cleanup);
      await flushAsync(60);

      expect(window.localStorage.getItem('sanddollar_inv_pnl_scheme')).toBe(greenScheme);
      const greenUpBtn3 = findGreenUpControl(mount3.container);
      const redUpBtn3 = findRedUpControl(mount3.container);
      expect(greenUpBtn3).toBeDefined();
      expect(redUpBtn3).toBeDefined();
      expect(isSchemeSelected(greenUpBtn3!), '再次重掛載後應維持「綠賺紅賠」選取狀態').toBe(true);
      expect(isSchemeSelected(redUpBtn3!)).toBe(false);
    });

    it('清除本機行情快取僅清空 priceSnapshots 與 fxSnapshots，保留帳戶與事件', async () => {
      const accId = await addInvestmentAccount(
        {
          name: '保留帳戶',
          initialCapitalTwd: 100000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );
      await addInvestmentEvent(
        {
          accountId: accId,
          date: '2026-01-05',
          type: 'deposit',
          currency: 'TWD',
          amount: 20000,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );
      await upsertPriceSnapshot(
        {
          symbol: '2330',
          date: '2026-02-01',
          price: 990,
          currency: 'TWD',
          source: 'TWSE',
          updatedAt: Date.now(),
        },
        investmentDb,
      );
      await upsertFxSnapshot(
        {
          baseCurrency: 'USD',
          quoteCurrency: 'TWD',
          date: '2026-02-01',
          rate: 32.1,
          source: 'BOT',
          updatedAt: Date.now(),
        },
        investmentDb,
      );

      const { container, cleanup } = mountSettingsView();
      activeCleanups.push(cleanup);
      await flushAsync(80);

      const clearCacheBtn = findButton(container, '清除本機行情快取', '[data-testid="btn-clear-market-cache"]') ??
        findButton(container, '清除行情快取');
      expect(clearCacheBtn, '必須提供清除本機行情快取按鈕').not.toBeNull();
      clearCacheBtn!.click();
      await flushAsync(80);

      expect(await investmentDb.priceSnapshots.count()).toBe(0);
      expect(await investmentDb.fxSnapshots.count()).toBe(0);
      expect(await investmentDb.accounts.count()).toBe(1);
      expect(await investmentDb.events.count()).toBe(1);
    });

    it('二次確認危險清空區僅清空 investmentDb 四表，日常 db 之支出與收入必須完整保留', async () => {
      // 1. 同時於日常 db 與投資 investmentDb 建立資料
      await addExpense({
        date: '2026-11-10',
        merchant: '日常超商',
        paymentMethod: '現金',
        totalAmount: 150,
        isForeign: false,
        items: [{ id: 'd1', type: 'item', name: '咖啡', quantity: 1, unitPrice: 150, subtotal: 150, category: '餐飲' }],
      });
      await addIncome({
        date: '2026-11-01',
        source: '本業薪資',
        category: '薪資',
        amount: 55000,
        isForeign: false,
      });

      const accId = await addInvestmentAccount(
        {
          name: '將被清空的投資戶',
          initialCapitalTwd: 200000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );
      await addInvestmentEvent(
        {
          accountId: accId,
          date: '2026-01-10',
          type: 'deposit',
          currency: 'TWD',
          amount: 10000,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );
      await upsertPriceSnapshot(
        {
          symbol: '0050',
          date: '2026-01-10',
          price: 185,
          currency: 'TWD',
          source: 'TWSE',
          updatedAt: Date.now(),
        },
        investmentDb,
      );
      await upsertFxSnapshot(
        {
          baseCurrency: 'USD',
          quoteCurrency: 'TWD',
          date: '2026-01-10',
          rate: 32.0,
          source: 'BOT',
          updatedAt: Date.now(),
        },
        investmentDb,
      );

      const { container, cleanup } = mountSettingsView();
      activeCleanups.push(cleanup);
      await flushAsync(80);

      // 觸發清空投資資料按鈕
      const triggerClearBtn = findButton(container, '清空投資', '[data-testid="btn-clear-inv-data"]') ??
        findButton(container, '清除投資') ??
        findButton(container, '清除所有投資資料');
      expect(triggerClearBtn, '必須具備危險清空投資資料按鈕').not.toBeNull();
      triggerClearBtn!.click();
      await flushAsync(50);

      // 第一次確認點擊取消 -> 投資資料應完整保留
      const cancelBtn1 = findButton(container, '取消', '[data-testid="btn-cancel-clear-inv-1"]');
      expect(cancelBtn1).not.toBeNull();
      cancelBtn1!.click();
      await flushAsync(40);
      expect(await investmentDb.accounts.count()).toBe(1);

      // 重新觸發並通過第一次確認，第二次確認點擊取消 -> 投資資料應完整保留
      triggerClearBtn!.click();
      await flushAsync(40);
      const confirmBtn1 = findButton(container, '確認', '[data-testid="btn-confirm-clear-inv-1"]') ??
        findButton(container, '繼續');
      expect(confirmBtn1).not.toBeNull();
      confirmBtn1!.click();
      await flushAsync(40);

      const cancelBtn2 = findButton(container, '取消', '[data-testid="btn-cancel-clear-inv-2"]');
      expect(cancelBtn2).not.toBeNull();
      cancelBtn2!.click();
      await flushAsync(40);
      expect(await investmentDb.accounts.count()).toBe(1);

      // 通過完整兩次確認 -> investmentDb 四表全清空，日常 db 完全保留
      triggerClearBtn!.click();
      await flushAsync(40);
      const confirmBtn1Again = findButton(container, '確認', '[data-testid="btn-confirm-clear-inv-1"]') ??
        findButton(container, '繼續');
      confirmBtn1Again!.click();
      await flushAsync(40);

      const confirmBtn2 = findButton(container, '確認清空', '[data-testid="btn-confirm-clear-inv-2"]') ??
        findButton(container, '永久清空') ??
        findButton(container, '確定清除') ??
        findButton(container, '確認');
      expect(confirmBtn2, '必須具備第二次防呆確認清空按鈕').not.toBeNull();
      confirmBtn2!.click();
      await flushAsync(100);

      // investmentDb 四張表全部清空
      expect(await investmentDb.accounts.count()).toBe(0);
      expect(await investmentDb.events.count()).toBe(0);
      expect(await investmentDb.priceSnapshots.count()).toBe(0);
      expect(await investmentDb.fxSnapshots.count()).toBe(0);

      // 日常記帳 db 資料必須 100% 保留
      expect(await getExpenses()).toHaveLength(1);
      expect(await getIncomes()).toHaveLength(1);
    });

    it('管理 #2 & #4 & #5：整頁區塊順序、資料維護內部按鈕順序與星號偏好位置應符合規格', async () => {
      const accId = await addInvestmentAccount(
        {
          name: '順序測試帳戶',
          initialCapitalTwd: 100000,
          initialCapitalDate: '2026-01-01',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );
      await addInvestmentEvent(
        {
          accountId: accId,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 10,
          unitPrice: 900,
          fee: 0,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        investmentDb,
      );

      const { container, cleanup } = mountSettingsView();
      activeCleanups.push(cleanup);
      await flushAsync(80);

      const fullText = container.textContent ?? '';

      // 1. 整頁五大區塊出現順序：投資帳戶管理 → 盈虧顯示 → 投資標的管理 → 公開行情追蹤清單 → 資料維護
      const sectionTitles = [
        '投資帳戶管理',
        '盈虧顯示',
        '投資標的管理',
        '公開行情追蹤清單',
        '資料維護',
      ];
      let prevIdx = -1;
      for (const title of sectionTitles) {
        const idx = fullText.indexOf(title);
        expect(idx, `頁面應包含「${title}」區塊`).toBeGreaterThan(-1);
        expect(idx, `「${title}」應排在前一個區塊之後`).toBeGreaterThan(prevIdx);
        prevIdx = idx;
      }

      // 2. 星號偏好鈕僅存在於「投資標的管理」，公開行情追蹤清單不應有 btn-prefer-tracked-*
      const symbolsSection = container.querySelector('[data-testid="investment-symbols-section"]');
      expect(symbolsSection).not.toBeNull();
      expect(symbolsSection!.querySelector('[data-testid="btn-prefer-symbol-2330"]')).not.toBeNull();
      expect(container.querySelector('[data-testid^="btn-prefer-tracked-"]')).toBeNull();

      // 3. 資料維護區塊內部按鈕順序
      const maintenanceStart = fullText.indexOf('資料維護');
      const maintenanceText = fullText.slice(maintenanceStart);
      const expectedButtonsOrder = [
        '匯入外部交易明細',
        '匯出交易明細 CSV',
        '匯出已實現損益 CSV',
        '匯出投資備份',
        '匯入投資備份',
        '立即檢查並同步雲端行情備份',
        '清除本機行情快取',
      ];
      let prevBtnIdx = -1;
      for (const btnLabel of expectedButtonsOrder) {
        const idx = maintenanceText.indexOf(btnLabel);
        expect(idx, `資料維護區塊應包含「${btnLabel}」`).toBeGreaterThan(-1);
        expect(idx, `「${btnLabel}」應位於前項按鈕之後`).toBeGreaterThan(prevBtnIdx);
        prevBtnIdx = idx;
      }
    });

    it('選擇超過 10 MB 之備份 JSON 檔案時應顯示 10 MB 上限錯誤訊息且不呼叫 text()', async () => {
      const { container, cleanup } = mountSettingsView();
      activeCleanups.push(cleanup);
      await flushAsync(80);

      const fileInput = (container.querySelector('[data-testid="input-import-inv-backup"]') ||
        container.querySelector('input[type="file"][accept*="json"]') ||
        container.querySelector('input[type="file"]')) as HTMLInputElement | null;
      expect(fileInput, '必須提供投資備份 JSON 檔案輸入').not.toBeNull();

      const oversizedJsonFile = new File(['{}'], 'oversized-backup.json', {
        type: 'application/json',
      });
      Object.defineProperty(oversizedJsonFile, 'size', { value: 11 * 1024 * 1024 });
      const textSpy = vi.spyOn(oversizedJsonFile, 'text');

      dispatchFileUpload(fileInput!, oversizedJsonFile);
      await flushAsync(80);

      expect(container.textContent).toMatch(/10\s*MB/i);
      expect(textSpy).not.toHaveBeenCalled();
    });
  });
});
