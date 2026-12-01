import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { TrackerDatabase, db } from '@/db';
import { exportBackupData, previewBackupImport, importBackupData } from '@/utils/backup';
import type { ExpenseRecord, IncomeRecord, MonthlyReward, CategoryRecord } from '@/types';

describe('純本地 JSON 匯出與合併匯入模組 (backup.ts)', () => {
  beforeEach(async () => {
    // 每個測試前清理預設資料庫所有資料表
    if (db) {
      if (db.expenses) await db.expenses.clear();
      if (db.incomes) await db.incomes.clear();
      if (db.rewards) await db.rewards.clear();
      if (db.categories) await db.categories.clear();
      if (db.paymentMethods) await db.paymentMethods.clear();
      if (db.incomeSources) await db.incomeSources.clear();
      if (db.rewardSources) await db.rewardSources.clear();
      if (db.merchants) await db.merchants.clear();
    }
  });

  const mockExpenses: ExpenseRecord[] = [
    {
      id: 1,
      date: '2026-11-01',
      merchant: '統一超商',
      paymentMethod: '悠遊卡',
      totalAmount: 85,
      isForeign: false,
      items: [
        {
          id: 'item-1',
          type: 'item',
          name: '御飯糰',
          quantity: 2,
          unitPrice: 35,
          subtotal: 70,
          category: '餐飲食品',
        },
        {
          id: 'item-2',
          type: 'item',
          name: '無糖綠茶',
          quantity: 1,
          unitPrice: 25,
          subtotal: 25,
          category: '餐飲食品',
        },
        {
          id: 'disc-1',
          type: 'discount',
          name: '超值組合折抵',
          quantity: 1,
          unitPrice: -10,
          subtotal: -10,
          category: '餐飲食品',
        },
      ],
      createdAt: 1730419200000,
      updatedAt: 1730419200000,
    },
    {
      id: 2,
      date: '2026-11-02',
      merchant: 'Amazon JP',
      paymentMethod: '信用卡',
      totalAmount: 1100,
      isForeign: true,
      currency: 'JPY',
      foreignAmount: 5000,
      netTwdAmount: 1084,
      fee: 16,
      exchangeRate: 0.22,
      items: [
        {
          id: 'item-3',
          type: 'item',
          name: '日文書籍',
          quantity: 1,
          unitPrice: 5000,
          subtotal: 5000,
          category: '教育學習',
        },
      ],
      createdAt: 1730505600000,
      updatedAt: 1730505600000,
    },
  ];

  const mockIncomes: IncomeRecord[] = [
    {
      id: 1,
      date: '2026-11-05',
      source: '11月薪資',
      account: '台新銀行',
      category: '薪資',
      amount: 60000,
      isForeign: false,
      fee: 0,
      createdAt: 1730764800000,
      updatedAt: 1730764800000,
    },
    {
      id: 2,
      date: '2026-11-06',
      source: '美股股利',
      account: '富邦銀行',
      category: '投資',
      amount: 3200,
      isForeign: true,
      currency: 'USD',
      foreignAmount: 100,
      fee: 0,
      exchangeRate: 32.0,
      createdAt: 1730851200000,
      updatedAt: 1730851200000,
    },
  ];

  const mockRewards: MonthlyReward[] = [
    {
      id: 1,
      yearMonth: '2026-11',
      sourceName: '台新黑狗卡回饋',
      amount: 350,
      note: '街口支付 3.8%',
      createdAt: 1730851200000,
    },
  ];

  describe('exportBackupData 匯出功能', () => {
    it('空資料庫時應產出符合規格的合法 JSON 字串，內含 version、exportedAt 及空的陣列', async () => {
      const jsonStr = await exportBackupData();
      expect(typeof jsonStr).toBe('string');

      const parsed = JSON.parse(jsonStr);
      expect(parsed).toHaveProperty('version');
      expect(parsed).toHaveProperty('exportedAt');
      expect(typeof parsed.exportedAt).toBe('string');
      // 驗證 ISO 日期字串格式
      expect(new Date(parsed.exportedAt).toISOString()).toBe(parsed.exportedAt);

      // 嚴格單一層級契約：根節點僅允許 version, exportedAt, data，不得含有任何資料表陣列
      expect(parsed).toHaveProperty('data');
      expect(parsed).not.toHaveProperty('expenses');
      expect(parsed).not.toHaveProperty('incomes');
      expect(parsed).not.toHaveProperty('rewards');
      expect(parsed).not.toHaveProperty('categories');
      expect(parsed).not.toHaveProperty('paymentMethods');
      expect(Object.keys(parsed).sort()).toEqual(['data', 'exportedAt', 'version']);

      // data 節點內必須完整包含四個表格陣列
      expect(Array.isArray(parsed.data.expenses)).toBe(true);
      expect(Array.isArray(parsed.data.incomes)).toBe(true);
      expect(Array.isArray(parsed.data.rewards)).toBe(true);
      expect(Array.isArray(parsed.data.categories)).toBe(true);
      expect(parsed.data.expenses.length).toBe(0);
      expect(parsed.data.incomes.length).toBe(0);
      expect(parsed.data.rewards.length).toBe(0);
      expect(parsed.data.categories.length).toBe(0);
    });

    it('資料庫有支出、收入與回饋時，應能完整將所有資料導出為 JSON', async () => {
      // 注入資料
      for (const e of mockExpenses) await db.expenses.add(e);
      for (const i of mockIncomes) await db.incomes.add(i);
      for (const r of mockRewards) await db.rewards.add(r);

      const jsonStr = await exportBackupData();
      const parsed = JSON.parse(jsonStr);

      // 驗證根節點無資料表陣列
      expect(parsed).not.toHaveProperty('expenses');
      expect(parsed).not.toHaveProperty('incomes');
      expect(parsed).not.toHaveProperty('rewards');
      expect(parsed).not.toHaveProperty('categories');
      expect(parsed).not.toHaveProperty('paymentMethods');

      expect(parsed.data.expenses).toHaveLength(2);
      expect(parsed.data.incomes).toHaveLength(2);
      expect(parsed.data.rewards).toHaveLength(1);
      expect(Array.isArray(parsed.data.categories)).toBe(true);

      // 驗證明細項與外幣屬性是否完整保留
      expect(parsed.data.expenses[0].merchant).toBe('統一超商');
      expect(parsed.data.expenses[0].items).toHaveLength(3);
      expect(parsed.data.expenses[1].isForeign).toBe(true);
      expect(parsed.data.incomes[0].amount).toBe(60000);
      expect(parsed.data.rewards[0].sourceName).toBe('台新黑狗卡回饋');
    });

    it('應能支援傳入自訂的 dbInstance', async () => {
      const customDb = new TrackerDatabase();
      await customDb.expenses.clear();
      await customDb.incomes.clear();
      await customDb.rewards.clear();

      await customDb.expenses.add(mockExpenses[0]);

      const jsonStr = await exportBackupData(customDb);
      const parsed = JSON.parse(jsonStr);

      expect(parsed).not.toHaveProperty('expenses');
      expect(parsed.data.expenses).toHaveLength(1);
      expect(parsed.data.expenses[0].merchant).toBe('統一超商');

      // 預設 db 應該仍是空的
      const defaultExpenses = await db.expenses.toArray();
      expect(defaultExpenses).toHaveLength(0);

      await customDb.delete();
    });

    it('exportBackupData 匯出 JSON 應包含完整 categories 資料表 (含預設與自訂分類)', async () => {
      // 確保至少有一筆自訂分類
      await (db as any).categories.add({
        name: '特設自訂分類',
        type: 'expense',
        isDefault: false,
      });

      const jsonStr = await exportBackupData(db);
      const parsed = JSON.parse(jsonStr);

      // 檢查 root 層不含 categories，僅在 data 層包含完整 categories
      expect(parsed.data).toBeDefined();
      expect(Array.isArray(parsed.data.categories)).toBe(true);
      expect(parsed.data.categories.length).toBeGreaterThan(0);
      expect(parsed).not.toHaveProperty('categories');
      expect(parsed).not.toHaveProperty('expenses');
      expect(parsed).not.toHaveProperty('incomes');
      expect(parsed).not.toHaveProperty('rewards');
      expect(parsed).not.toHaveProperty('paymentMethods');

      const hasCustom = parsed.data.categories.some(
        (c: CategoryRecord) => c.name === '特設自訂分類' && c.isDefault === false
      );
      expect(hasCustom).toBe(true);
    });
  });

  describe('importBackupData 資料驗證與錯誤處理', () => {
    it('傳入非合法 JSON 字串時應失敗（回傳 success: false 或拋出 Error）', async () => {
      const invalidJson = '{ not-a-valid-json';
      let errorThrown = false;
      let result;

      try {
        result = await importBackupData(invalidJson);
      } catch (err) {
        errorThrown = true;
      }

      // 滿足「拋出 Error 或回傳 success: false」
      if (!errorThrown) {
        expect(result?.success).toBe(false);
      } else {
        expect(errorThrown).toBe(true);
      }
    });

    it('傳入缺少 version 或 data 或 data 結構不完整的 JSON 時應失敗', async () => {
      const malformedPayloads = [
        JSON.stringify({ exportedAt: new Date().toISOString() }), // 缺少 version, data
        JSON.stringify({ version: 1, exportedAt: new Date().toISOString() }), // 缺少 data
        JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), data: 'not an object' }),
        JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), data: { expenses: 'invalid' } }),
        JSON.stringify({
          version: 1,
          exportedAt: new Date().toISOString(),
          data: { expenses: [], incomes: [], rewards: [] }, // 缺少 categories
        }),
        JSON.stringify({
          version: 1,
          exportedAt: new Date().toISOString(),
          data: { expenses: [], incomes: [], rewards: [], categories: 'not-an-array' },
        }),
      ];

      for (const payload of malformedPayloads) {
        let errorThrown = false;
        let result;
        try {
          result = await importBackupData(payload);
        } catch {
          errorThrown = true;
        }

        if (!errorThrown) {
          expect(result?.success).toBe(false);
        } else {
          expect(errorThrown).toBe(true);
        }
      }
    });
  });

  describe('importBackupData 純合併 (merge) 行為與去重機制', () => {
    it('匯入備份時一律保留既有資料，並僅追加系統中尚未存在之新資料', async () => {
      // 寫入原有資料
      await db.expenses.add({
        date: '2026-10-01',
        merchant: '原有支出商店',
        paymentMethod: '現金',
        totalAmount: 200,
        isForeign: false,
        items: [],
        createdAt: 1727740800000,
        updatedAt: 1727740800000,
      });

      const backupPayload = JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          expenses: mockExpenses,
          incomes: mockIncomes,
          rewards: mockRewards,
          categories: [],
          paymentMethods: [],
        },
      });

      const res = await importBackupData(backupPayload);
      expect(res.success).toBe(true);
      expect(res.importedCount).toMatchObject({
        expenses: 2,
        incomes: 2,
        rewards: 1,
        categories: 0,
      });
      expect(res.skippedCount).toMatchObject({
        expenses: 0,
        incomes: 0,
        rewards: 0,
        categories: 0,
      });

      const expenses = await db.expenses.toArray();
      expect(expenses).toHaveLength(3); // 原有 1 筆 + 匯入 2 筆
      expect(expenses.some((e) => e.merchant === '原有支出商店')).toBe(true);
      expect(expenses.some((e) => e.merchant === '統一超商')).toBe(true);

      const incomes = await db.incomes.toArray();
      expect(incomes).toHaveLength(2);
    });

    it('匯入資料帶有現存主鍵 id 時，應移除原 id 並自動重新指派，不產生主鍵衝突也不覆蓋既有資料', async () => {
      // 先加入一筆 id 為 1 的記錄
      const existingId = await db.expenses.add({
        date: '2026-10-01',
        merchant: '既有ID為1的記錄',
        paymentMethod: '現金',
        totalAmount: 50,
        isForeign: false,
        items: [],
        createdAt: 1727740800000,
        updatedAt: 1727740800000,
      });
      expect(existingId).toBe(1);

      // 備份中也有 id 為 1 的記錄 (mockExpenses[0].id === 1)
      const backupPayload = JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          expenses: [mockExpenses[0]],
          incomes: [],
          rewards: [],
          categories: [],
          paymentMethods: [],
        },
      });

      const res = await importBackupData(backupPayload);
      expect(res.success).toBe(true);

      const expenses = await db.expenses.toArray();
      expect(expenses).toHaveLength(2);

      // 原有記錄依然存在
      const original = expenses.find((e) => e.merchant === '既有ID為1的記錄');
      expect(original).toBeDefined();

      // 新匯入的記錄也存在，且兩者 id 不相同
      const imported = expenses.find((e) => e.merchant === '統一超商');
      expect(imported).toBeDefined();
      expect(imported?.id).not.toBe(original?.id);
    });

    it('重複匯入同一份備份（含支出、收入、回饋）時應自動比對去重略過，不造成重複記帳', async () => {
      const backupPayload = JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          expenses: mockExpenses,
          incomes: mockIncomes,
          rewards: mockRewards,
          categories: [{ name: '餐飲食品', type: 'expense', isDefault: true }],
          paymentMethods: [{ name: '悠遊卡', isDefault: false }],
          merchants: [{ name: '統一超商', isDefault: false, isPreferred: true }],
        },
      });

      // 第一次匯入：全部新增
      const firstRes = await importBackupData(backupPayload);
      expect(firstRes.success).toBe(true);
      expect(firstRes.importedCount).toMatchObject({
        expenses: 2,
        incomes: 2,
        rewards: 1,
        categories: 1,
        paymentMethods: 1,
        merchants: 1,
      });

      // 第二次匯入同一份備份：全部略過
      const secondRes = await importBackupData(backupPayload);
      expect(secondRes.success).toBe(true);
      expect(secondRes.importedCount).toMatchObject({
        expenses: 0,
        incomes: 0,
        rewards: 0,
        categories: 0,
        paymentMethods: 0,
        merchants: 0,
      });
      expect(secondRes.skippedCount).toMatchObject({
        expenses: 2,
        incomes: 2,
        rewards: 1,
        categories: 1,
        paymentMethods: 1,
        merchants: 1,
      });

      expect(await db.expenses.count()).toBe(2);
      expect(await db.incomes.count()).toBe(2);
      expect(await db.rewards.count()).toBe(1);
    });

    it('同一天不同建立時間 (createdAt) 之同店同額消費不應誤判為重複，兩筆皆應保留', async () => {
      const morningCoffee: ExpenseRecord = {
        date: '2026-11-10',
        merchant: '7-11',
        paymentMethod: '悠遊卡',
        totalAmount: 55,
        isForeign: false,
        items: [
          {
            id: 'coffee-1',
            type: 'item',
            name: '美式咖啡',
            quantity: 1,
            unitPrice: 55,
            subtotal: 55,
            category: '餐飲',
          },
        ],
        createdAt: 1762732800000,
        updatedAt: 1762732800000,
      };
      await db.expenses.add(morningCoffee);

      const afternoonCoffee: ExpenseRecord = {
        ...morningCoffee,
        items: [{ ...morningCoffee.items[0], id: 'coffee-2' }],
        createdAt: 1762758000000,
        updatedAt: 1762758000000,
      };

      const backupPayload = JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          expenses: [morningCoffee, afternoonCoffee],
          incomes: [],
          rewards: [],
          categories: [],
        },
      });

      const res = await importBackupData(backupPayload);
      expect(res.success).toBe(true);
      expect(res.importedCount.expenses).toBe(1);
      expect(res.skippedCount.expenses).toBe(1);
      expect(await db.expenses.count()).toBe(2);
    });

    it('應正確追加新分類並對重複同名同類型分類去重，同時精準回報實際新增與略過筆數', async () => {
      await (db as any).categories.clear();
      await (db as any).categories.bulkAdd([
        { name: '餐飲食品', type: 'expense', isDefault: true, isPreferred: true },
        { name: '既有專屬分類', type: 'expense', isDefault: false, isPreferred: false },
      ]);

      const backupPayload = JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          expenses: [],
          incomes: [],
          rewards: [],
          categories: [
            { name: '餐飲食品', type: 'expense', isDefault: true }, // 重複，應略過
            { name: '全新匯入分類', type: 'expense', isDefault: false, isPreferred: true }, // 新分類，因系統已有預設，應降為非預設
            { name: '餐飲食品', type: 'income', isDefault: false }, // 名稱相同但類型不同，應允許新增
          ],
          paymentMethods: [],
        },
      });

      const res = await importBackupData(backupPayload);
      expect(res.success).toBe(true);
      expect(res.importedCount.categories).toBe(2);
      expect(res.skippedCount.categories).toBe(1);

      const allCategories = await (db as any).categories.toArray();
      expect(allCategories).toHaveLength(4);

      const dupExpense = allCategories.filter((c: CategoryRecord) => c.name === '餐飲食品' && c.type === 'expense');
      expect(dupExpense).toHaveLength(1);

      // 驗證支出分類沒有產生兩個預設項目（保留原有的餐飲食品）
      const preferredExpenseCats = allCategories.filter(
        (c: CategoryRecord) => c.type === 'expense' && c.isPreferred === true
      );
      expect(preferredExpenseCats).toHaveLength(1);
      expect(preferredExpenseCats[0].name).toBe('餐飲食品');

      expect(allCategories.some((c: CategoryRecord) => c.name === '全新匯入分類')).toBe(true);
      expect(allCategories.some((c: CategoryRecord) => c.name === '既有專屬分類')).toBe(true);
      expect(allCategories.some((c: CategoryRecord) => c.name === '餐飲食品' && c.type === 'income')).toBe(true);
    });
  });

  describe('previewBackupImport 匯入前差異預覽 (純唯讀)', () => {
    it('預覽應準確列出將新增之明細與略過重複筆數，且完全不異動資料庫', async () => {
      // 預先放入一筆支出與一個支付方式
      await db.expenses.add(mockExpenses[0]);
      await db.paymentMethods.add({ name: '悠遊卡', isDefault: false, isPreferred: true });

      const exportedAt = '2026-11-20T08:00:00.000Z';
      const backupPayload = JSON.stringify({
        version: 1,
        exportedAt,
        data: {
          expenses: mockExpenses, // 第 1 筆重複，第 2 筆新增
          incomes: mockIncomes, // 2 筆皆新增
          rewards: mockRewards, // 1 筆新增
          categories: [{ name: '餐飲', type: 'expense', isDefault: true }],
          paymentMethods: [
            { name: '悠遊卡', isDefault: false }, // 重複
            { name: '街口支付', isDefault: false }, // 新增
          ],
          merchants: [{ name: '星巴克', isDefault: false, isPreferred: true }],
        },
      });

      const previewRes = await previewBackupImport(backupPayload);
      expect(previewRes.success).toBe(true);
      expect(previewRes.preview).toBeDefined();

      const preview = previewRes.preview!;
      expect(preview.exportedAt).toBe(exportedAt);
      expect(preview.toAddCount).toMatchObject({
        expenses: 1,
        incomes: 2,
        rewards: 1,
        categories: 1,
        paymentMethods: 1,
        merchants: 1,
      });
      expect(preview.skippedCount).toMatchObject({
        expenses: 1,
        incomes: 0,
        rewards: 0,
        categories: 0,
        paymentMethods: 1,
        merchants: 0,
      });
      expect(preview.totalToAdd).toBe(7);
      expect(preview.totalSkipped).toBe(2);

      // 驗證預覽清單只包含真正將加入的項目
      expect(preview.toAdd.expenses).toHaveLength(1);
      expect(preview.toAdd.expenses[0].merchant).toBe('Amazon JP');
      expect(preview.toAdd.paymentMethods.map((p) => p.name)).toEqual(['街口支付']);

      // 驗證資料庫完全未被預覽函式寫入
      expect(await db.expenses.count()).toBe(1);
      expect(await db.incomes.count()).toBe(0);
      expect(await db.rewards.count()).toBe(0);
      expect(await db.paymentMethods.count()).toBe(1);
    });
  });

  describe('單一契約驗證與單選預設 (isPreferred) 異常防禦', () => {
    it('還原缺少 categories 的舊版備份檔案時應視為無效格式並拒絕匯入', async () => {
      await (db as any).categories.add({ name: '既有分類', type: 'expense', isDefault: true });
      const beforeCount = await (db as any).categories.count();
      expect(beforeCount).toBeGreaterThan(0);

      const legacyBackupPayload = JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          expenses: mockExpenses,
          incomes: mockIncomes,
          rewards: mockRewards,
        },
      });

      const previewRes = await previewBackupImport(legacyBackupPayload);
      expect(previewRes.success).toBe(false);
      expect(previewRes.error).toMatch(/categories|缺少或無效/i);

      const res = await importBackupData(legacyBackupPayload);
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/categories|缺少或無效/i);

      const afterCount = await (db as any).categories.count();
      expect(afterCount).toBe(beforeCount);
    });

    it('當 categories 欄位型態不為陣列時應回傳格式錯誤', async () => {
      const invalidPayload = JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          expenses: [],
          incomes: [],
          rewards: [],
          categories: 'not-an-array',
          paymentMethods: [],
        },
      });

      const res = await importBackupData(invalidPayload);
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/categories 必須為陣列/);
    });

    it('若缺少 expenses、incomes 或 rewards 任一資料表時均應拒絕匯入', async () => {
      const missingExpenses = JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          incomes: [],
          rewards: [],
          categories: [],
          paymentMethods: [],
        },
      });

      const res = await importBackupData(missingExpenses);
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/expenses|缺少或無效/i);
    });

    it('任一單選設定群組包含多筆 isPreferred: true 時應於檢查階段直接報錯拒絕，但店家 (merchants) 允許多選', async () => {
      const invalidCases = [
        {
          label: '支出分類多筆預設',
          data: {
            expenses: [],
            incomes: [],
            rewards: [],
            categories: [
              { name: '餐飲', type: 'expense', isDefault: true, isPreferred: true },
              { name: '交通', type: 'expense', isDefault: true, isPreferred: true },
            ],
          },
          expectedPattern: /支出分類.*isPreferred/,
        },
        {
          label: '收入分類多筆預設',
          data: {
            expenses: [],
            incomes: [],
            rewards: [],
            categories: [
              { name: '薪資', type: 'income', isDefault: true, isPreferred: true },
              { name: '投資', type: 'income', isDefault: true, isPreferred: true },
            ],
          },
          expectedPattern: /收入分類.*isPreferred/,
        },
        {
          label: '支付方式多筆預設',
          data: {
            expenses: [],
            incomes: [],
            rewards: [],
            categories: [],
            paymentMethods: [
              { name: '現金', isPreferred: true },
              { name: '信用卡', isPreferred: true },
            ],
          },
          expectedPattern: /支付方式.*isPreferred/,
        },
        {
          label: '收入來源多筆預設',
          data: {
            expenses: [],
            incomes: [],
            rewards: [],
            categories: [],
            incomeSources: [
              { name: '公司薪資', isPreferred: true },
              { name: '兼職接案', isPreferred: true },
            ],
          },
          expectedPattern: /收入來源.*isPreferred/,
        },
        {
          label: '回饋來源多筆預設',
          data: {
            expenses: [],
            incomes: [],
            rewards: [],
            categories: [],
            rewardSources: [
              { name: 'LINE POINTS', isPreferred: true },
              { name: '街口幣', isPreferred: true },
            ],
          },
          expectedPattern: /回饋來源.*isPreferred/,
        },
      ];

      for (const testCase of invalidCases) {
        const json = JSON.stringify({
          version: 1,
          exportedAt: new Date().toISOString(),
          data: testCase.data,
        });

        const previewRes = await previewBackupImport(json);
        expect(previewRes.success, `${testCase.label} 預覽應失敗`).toBe(false);
        expect(previewRes.error).toMatch(testCase.expectedPattern);

        const importRes = await importBackupData(json);
        expect(importRes.success, `${testCase.label} 匯入應失敗`).toBe(false);
        expect(importRes.error).toMatch(testCase.expectedPattern);
      }

      // 驗證資料庫完全未被寫入
      expect(await db.categories.count()).toBe(0);
      expect(await db.paymentMethods.count()).toBe(0);

      // 店家 (merchants) 支援多選常用，多筆 isPreferred: true 必須合法通過
      const validMultiMerchantJson = JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          expenses: [],
          incomes: [],
          rewards: [],
          categories: [],
          merchants: [
            { name: '全家便利商店', isPreferred: true },
            { name: '星巴克', isPreferred: true },
          ],
        },
      });
      const merchantRes = await importBackupData(validMultiMerchantJson);
      expect(merchantRes.success).toBe(true);
      expect(merchantRes.importedCount.merchants).toBe(2);
      const savedMerchants = await db.merchants.toArray();
      expect(savedMerchants.filter((m) => m.isPreferred === true)).toHaveLength(2);
    });
  });

  describe('支付方式 (paymentMethods) 匯出與合併支援', () => {
    it('exportBackupData 匯出的 JSON 應完整包含 data.paymentMethods 陣列', async () => {
      await db.paymentMethods.bulkAdd([
        { id: 1, name: '街口支付', isDefault: false },
        { id: 2, name: 'LINE Pay', isDefault: false },
      ]);

      const jsonStr = await exportBackupData();
      const parsed = JSON.parse(jsonStr);

      expect(parsed).not.toHaveProperty('paymentMethods');
      expect(Array.isArray(parsed.data.paymentMethods)).toBe(true);
      expect(parsed.data.paymentMethods).toHaveLength(2);
      expect(parsed.data.paymentMethods.map((p: any) => p.name)).toContain('街口支付');
    });

    it('importBackupData 支援同名支付方式安全去重追加並正確回報新增與略過筆數', async () => {
      await db.paymentMethods.bulkAdd([
        { id: 1, name: '現金', isDefault: true },
        { id: 2, name: '玉山信用卡', isDefault: false },
      ]);

      const backupPayload = {
        version: 1,
        exportedAt: new Date().toISOString(),
        data: {
          expenses: [],
          incomes: [],
          rewards: [],
          categories: [],
          paymentMethods: [
            { id: 99, name: '現金', isDefault: true },
            { id: 100, name: '街口支付', isDefault: false },
          ],
        },
      };

      const result = await importBackupData(JSON.stringify(backupPayload));
      expect(result.success).toBe(true);
      expect(result.importedCount.paymentMethods).toBe(1);
      expect(result.skippedCount.paymentMethods).toBe(1);

      const allMethods = await db.paymentMethods.toArray();
      expect(allMethods).toHaveLength(3);
      expect(allMethods.filter((m: any) => m.name === '現金')).toHaveLength(1);
      expect(allMethods.some((m: any) => m.name === '街口支付')).toBe(true);
    });
  });

  describe('端到端匯出與合併還原往返 (Roundtrip)', () => {
    it('匯出完整資料庫後，於另一個空資料庫實例合併還原應完全一致，且重複匯入不會產生重複資料', async () => {
      // 1. 在預設 db 中塞入多筆資料
      for (const e of mockExpenses) await db.expenses.add(e);
      for (const i of mockIncomes) await db.incomes.add(i);
      for (const r of mockRewards) await db.rewards.add(r);
      await (db as any).categories.add({ name: '餐飲食品', type: 'expense', isDefault: true });

      // 2. 匯出
      const backupJson = await exportBackupData(db);

      // 3. 建立目標空資料庫並執行合併還原
      const targetDb = new TrackerDatabase();
      await targetDb.expenses.clear();
      await targetDb.incomes.clear();
      await targetDb.rewards.clear();
      await (targetDb as any).categories.clear();

      const importResult = await importBackupData(backupJson, targetDb);
      expect(importResult.success).toBe(true);
      expect(importResult.importedCount).toMatchObject({
        expenses: 2,
        incomes: 2,
        rewards: 1,
        categories: 1,
      });

      // 4. 驗證目標資料庫與原資料
      const restoredExpenses = await targetDb.expenses.toArray();
      const restoredIncomes = await targetDb.incomes.toArray();
      const restoredRewards = await targetDb.rewards.toArray();
      const restoredCategories = await (targetDb as any).categories.toArray();

      expect(restoredExpenses).toHaveLength(2);
      expect(restoredIncomes).toHaveLength(2);
      expect(restoredRewards).toHaveLength(1);
      expect(restoredCategories).toHaveLength(1);

      expect(restoredExpenses[0].merchant).toBe(mockExpenses[0].merchant);
      expect(restoredExpenses[0].items).toEqual(mockExpenses[0].items);
      expect(restoredExpenses[1].currency).toBe('JPY');
      expect(restoredExpenses[1].fee).toBe(16);

      expect(restoredIncomes[1].source).toBe('美股股利');
      expect(restoredIncomes[1].exchangeRate).toBe(32.0);

      expect(restoredRewards[0].sourceName).toBe('台新黑狗卡回饋');
      expect(restoredRewards[0].amount).toBe(350);

      // 5. 再次匯入同一份備份至 targetDb，所有資料應自動去重略過
      const secondImport = await importBackupData(backupJson, targetDb);
      expect(secondImport.success).toBe(true);
      expect(secondImport.importedCount).toMatchObject({
        expenses: 0,
        incomes: 0,
        rewards: 0,
        categories: 0,
      });
      expect(await targetDb.expenses.count()).toBe(2);

      await targetDb.delete();
    });
  });
});
