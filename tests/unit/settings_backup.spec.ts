/**
 * @file settings_backup.spec.ts
 * @description 備份與還原工具層（切片 2：支援 incomeSources 與 rewardSources 匯出、還原與向下相容）單元測試
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TrackerDatabase } from '@/db';
import { exportBackupData, previewBackupImport, importBackupData } from '@/utils/backup';
import type { IncomeSourceRecord, RewardSourceRecord } from '@/types';

describe('備份與合併匯入工具層 - 收入來源與回饋來源擴充 (settings_backup.spec.ts)', () => {
  let testDb: TrackerDatabase;

  beforeEach(async () => {
    // 每個測試獨立建立專屬資料庫實例，並清空資料表確保隔離性
    testDb = new TrackerDatabase(`test_settings_backup_${Date.now()}_${Math.random()}`);
    await testDb.open();
    if (testDb.expenses) await testDb.expenses.clear();
    if (testDb.incomes) await testDb.incomes.clear();
    if (testDb.rewards) await testDb.rewards.clear();
    if (testDb.categories) await testDb.categories.clear();
    if (testDb.paymentMethods) await testDb.paymentMethods.clear();
    if (testDb.incomeSources) await testDb.incomeSources.clear();
    if (testDb.rewardSources) await testDb.rewardSources.clear();
    if (testDb.merchants) await testDb.merchants.clear();
  });

  afterEach(async () => {
    if (testDb) {
      await testDb.delete();
    }
  });

  describe('匯出測試 (exportBackupData)', () => {
    it('匯出的 JSON 物件 data 必須包含 incomeSources 與 rewardSources 陣列', async () => {
      const json = await exportBackupData(testDb);
      const parsed = JSON.parse(json);

      expect(parsed).toHaveProperty('data');
      expect(parsed.data).toHaveProperty('incomeSources');
      expect(Array.isArray(parsed.data.incomeSources)).toBe(true);
      expect(parsed.data).toHaveProperty('rewardSources');
      expect(Array.isArray(parsed.data.rewardSources)).toBe(true);
    });

    it('匯出內容應正確包含已新增之自訂收入來源與回饋來源記錄', async () => {
      const customIncomeSource: IncomeSourceRecord = {
        name: '自由接案外包',
        isDefault: false,
      };
      const customRewardSource: RewardSourceRecord = {
        name: '信用卡現金回饋折抵',
        isDefault: false,
      };

      await testDb.incomeSources.add(customIncomeSource);
      await testDb.rewardSources.add(customRewardSource);

      const json = await exportBackupData(testDb);
      const parsed = JSON.parse(json);

      expect(parsed.data.incomeSources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: '自由接案外包', isDefault: false }),
        ])
      );
      expect(parsed.data.rewardSources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: '信用卡現金回饋折抵', isDefault: false }),
        ])
      );
    });
  });

  describe('合併匯入與預覽測試 (previewBackupImport / importBackupData)', () => {
    describe('純合併去重 (merge)', () => {
      it('應保留既有記錄，預覽與寫入皆僅將新項目去重追加至 incomeSources、rewardSources 與 merchants', async () => {
        // 預先寫入既有資料
        await testDb.incomeSources.add({ name: '基本工資', isDefault: true, isPreferred: true });
        await testDb.rewardSources.add({ name: '信用卡紅利', isDefault: true, isPreferred: true });
        await testDb.merchants.add({ name: '全家便利商店', isDefault: false, isPreferred: true });

        const backupData = {
          version: 1,
          exportedAt: new Date().toISOString(),
          data: {
            expenses: [],
            incomes: [],
            rewards: [],
            categories: [],
            paymentMethods: [],
            incomeSources: [
              { name: '基本工資', isDefault: true }, // 重複項目，不應新增
              { name: '年終獎金', isDefault: false, isPreferred: true }, // 新項目，系統已有預設應轉非預設
            ],
            rewardSources: [
              { name: '信用卡紅利', isDefault: true }, // 重複項目，不應新增
              { name: '街口幣', isDefault: false }, // 新項目，應追加
            ],
            merchants: [
              { name: '全家便利商店', isDefault: false }, // 重複項目，不應新增
              { name: '星巴克', isDefault: false, isPreferred: true }, // 新項目，保留常用狀態
            ],
          },
        };

        const jsonStr = JSON.stringify(backupData);

        // 先驗證預覽內容準確且不寫入
        const previewRes = await previewBackupImport(jsonStr, testDb);
        expect(previewRes.success).toBe(true);
        expect(previewRes.preview?.toAdd.incomeSources.map((s) => s.name)).toEqual(['年終獎金']);
        expect(previewRes.preview?.toAdd.rewardSources.map((r) => r.name)).toEqual(['街口幣']);
        expect(previewRes.preview?.toAdd.merchants.map((m) => m.name)).toEqual(['星巴克']);
        expect(previewRes.preview?.skippedCount).toMatchObject({
          incomeSources: 1,
          rewardSources: 1,
          merchants: 1,
        });
        expect(await testDb.incomeSources.count()).toBe(1);

        // 確認後實際合併匯入
        const result = await importBackupData(jsonStr, testDb);
        expect(result.success).toBe(true);
        expect(result.importedCount).toMatchObject({
          incomeSources: 1,
          rewardSources: 1,
          merchants: 1,
        });
        expect(result.skippedCount).toMatchObject({
          incomeSources: 1,
          rewardSources: 1,
          merchants: 1,
        });

        const currentIncomeSources = await testDb.incomeSources.toArray();
        expect(currentIncomeSources).toHaveLength(2);
        expect(currentIncomeSources.map((s) => s.name)).toEqual(
          expect.arrayContaining(['基本工資', '年終獎金'])
        );
        expect(currentIncomeSources.filter((s) => s.isPreferred === true)).toHaveLength(1);

        const currentRewardSources = await testDb.rewardSources.toArray();
        expect(currentRewardSources).toHaveLength(2);
        expect(currentRewardSources.map((s) => s.name)).toEqual(
          expect.arrayContaining(['信用卡紅利', '街口幣'])
        );

        const currentMerchants = await testDb.merchants.toArray();
        expect(currentMerchants).toHaveLength(2);
        expect(currentMerchants.filter((m) => m.isPreferred === true)).toHaveLength(2);
      });
    });

    describe('向下相容舊版備份測試', () => {
      it('若備份 JSON 的 data 缺少 incomeSources 或 rewardSources，應正常合併成功且不清空既有資料', async () => {
        await testDb.incomeSources.add({ name: '既有薪資帳戶', isDefault: false });
        await testDb.rewardSources.add({ name: '既有點數平台', isDefault: false });

        // 舊版備份格式完全不包含 incomeSources 與 rewardSources 欄位
        const legacyBackupData = {
          version: 1,
          exportedAt: new Date().toISOString(),
          data: {
            expenses: [],
            incomes: [],
            rewards: [],
            categories: [],
            paymentMethods: [],
          },
        };

        const result = await importBackupData(JSON.stringify(legacyBackupData), testDb);
        expect(result.success).toBe(true);
        // 原有資料必須保留不被清空
        expect((await testDb.incomeSources.toArray()).map((s) => s.name)).toContain('既有薪資帳戶');
        expect((await testDb.rewardSources.toArray()).map((s) => s.name)).toContain('既有點數平台');

        // 僅缺少 incomeSources 但有 rewardSources
        const partialBackupWithoutIncomeSources = {
          version: 1,
          exportedAt: new Date().toISOString(),
          data: {
            expenses: [],
            incomes: [],
            rewards: [],
            categories: [],
            paymentMethods: [],
            rewardSources: [{ name: 'LINE POINTS', isDefault: true }],
          },
        };

        const resultPartial1 = await importBackupData(
          JSON.stringify(partialBackupWithoutIncomeSources),
          testDb
        );
        expect(resultPartial1.success).toBe(true);
        const rewardSourcesAfterPartial1 = await testDb.rewardSources.toArray();
        expect(rewardSourcesAfterPartial1.map((s) => s.name)).toEqual(
          expect.arrayContaining(['既有點數平台', 'LINE POINTS'])
        );

        // 僅缺少 rewardSources 但有 incomeSources
        const partialBackupWithoutRewardSources = {
          version: 1,
          exportedAt: new Date().toISOString(),
          data: {
            expenses: [],
            incomes: [],
            rewards: [],
            categories: [],
            paymentMethods: [],
            incomeSources: [{ name: '兼職打工', isDefault: false }],
          },
        };

        const resultPartial2 = await importBackupData(
          JSON.stringify(partialBackupWithoutRewardSources),
          testDb
        );
        expect(resultPartial2.success).toBe(true);
        const incomeSourcesAfterPartial2 = await testDb.incomeSources.toArray();
        expect(incomeSourcesAfterPartial2.map((s) => s.name)).toEqual(
          expect.arrayContaining(['既有薪資帳戶', '兼職打工'])
        );
      });
    });

    describe('格式錯誤測試', () => {
      it('若 data.incomeSources 存在但型態不是陣列，應回傳 success: false 與格式錯誤訊息', async () => {
        const invalidData = {
          version: 1,
          exportedAt: new Date().toISOString(),
          data: {
            expenses: [],
            incomes: [],
            rewards: [],
            categories: [],
            paymentMethods: [],
            incomeSources: 'this-is-not-an-array',
          },
        };

        const result = await importBackupData(JSON.stringify(invalidData), testDb);

        expect(result.success).toBe(false);
        expect(result.error).toBeDefined();
        expect(result.error).toMatch(/incomeSources.*陣列/i);
      });

      it('若 data.rewardSources 存在但型態不是陣列，應回傳 success: false 與格式錯誤訊息', async () => {
        const invalidData = {
          version: 1,
          exportedAt: new Date().toISOString(),
          data: {
            expenses: [],
            incomes: [],
            rewards: [],
            categories: [],
            paymentMethods: [],
            rewardSources: { key: 'not-an-array' },
          },
        };

        const result = await importBackupData(JSON.stringify(invalidData), testDb);

        expect(result.success).toBe(false);
        expect(result.error).toBeDefined();
        expect(result.error).toMatch(/rewardSources.*陣列/i);
      });
    });
  });
});
