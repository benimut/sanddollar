
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import App from '@/App.vue';
import { SettingsView } from '@/features/daily-settings';
import { ExpenseForm, IncomeForm, RewardForm } from '@/features/daily-entry';
import { db } from '@/db';
import * as dbModule from '@/db';

interface MountResult {
  app: any;
  vm: any;
  container: HTMLElement;
  cleanup: () => void;
}

function mountComponent(Component: any, props = {}): MountResult {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const app = createApp(Component, props);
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

async function flushAsync(ms = 60) {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, ms));
  await nextTick();
}

async function loadSettingsViewComponent(): Promise<any> {
  return SettingsView;
}

describe('Sand Dollar 設定頁面與導覽整合單元測試 (settings_view.spec.ts)', () => {
  let activeCleanups: Array<() => void> = [];

  beforeEach(async () => {
    // 重設 IndexedDB 各資料表
    if (db) {
      if (db.expenses) await db.expenses.clear();
      if (db.incomes) await db.incomes.clear();
      if (db.rewards) await db.rewards.clear();
      if (db.categories) await db.categories.clear();
      if (db.paymentMethods) await db.paymentMethods.clear();
      if (db.incomeSources) await db.incomeSources.clear();
      if (db.rewardSources) await db.rewardSources.clear();
    }
  });

  afterEach(() => {
    activeCleanups.forEach((cleanup) => cleanup());
    activeCleanups = [];
    vi.restoreAllMocks();
  });

  describe('1. 導覽與標題/元件渲染 (App.vue 整合)', () => {
    it('渲染 App.vue 時，底部導覽列包含「設定」分頁按鈕，點擊後能切換至設定頁面', async () => {
      const { container, cleanup } = mountComponent(App);
      activeCleanups.push(cleanup);
      await flushAsync();

      const tabs = Array.from(container.querySelectorAll('button[role="tab"]')) as HTMLButtonElement[];
      
      const settingsTab = tabs.find((btn) => btn.textContent?.includes('設定'));
      expect(settingsTab, '底部導覽列必須包含「設定」分頁按鈕').toBeDefined();

      settingsTab?.click();
      await flushAsync();

      const hasSettingsContent =
        container.textContent?.includes('設定') ||
        container.querySelector('#settings-view') !== null ||
        container.querySelector('.settings-container') !== null;
      expect(hasSettingsContent, '點擊設定按鈕後應切換至設定頁面').toBe(true);
    });

    it('驗證 App.vue 底部導覽列設定 Tab 僅包含「設定」，不依賴「備份」輔助文字', async () => {
      const { container, cleanup } = mountComponent(App);
      activeCleanups.push(cleanup);
      await flushAsync();

      const tabs = Array.from(container.querySelectorAll('button[role="tab"]')) as HTMLButtonElement[];
      const settingsTab = tabs.find((btn) => btn.textContent?.includes('設定'));
      expect(settingsTab, '底部導覽列必須包含「設定」分頁按鈕').toBeDefined();

      const tabText = settingsTab?.textContent || '';
      expect(tabText).toContain('設定');
      expect(tabText, '設定 Tab 不得再包含「備份」文字').not.toContain('備份');
    });

    it('設定頁面具備備份匯出與合併匯入按鈕 (#backup-file-input, #btn-restore-backup, #btn-export-backup)', async () => {
      const { container, cleanup } = mountComponent(App);
      activeCleanups.push(cleanup);
      await flushAsync();

      const tabs = Array.from(container.querySelectorAll('button[role="tab"]')) as HTMLButtonElement[];
      const settingsTab = tabs.find((btn) => btn.textContent?.includes('設定'));
      expect(settingsTab, '底部導覽列必須具備「設定」分頁按鈕').toBeDefined();
      settingsTab?.click();
      await flushAsync();

      const backupFileInput = container.querySelector('#backup-file-input');
      expect(backupFileInput, '介面必須具備備份檔案選擇器 (#backup-file-input)').not.toBeNull();

      const restoreBackupBtn = container.querySelector('#btn-restore-backup');
      expect(restoreBackupBtn, '介面必須具備匯入備份按鈕 (#btn-restore-backup)').not.toBeNull();
      expect(restoreBackupBtn?.textContent).toContain('匯入備份 (JSON)');

      const allButtons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[];
      const exportBtn = allButtons.find((btn) =>
        btn.id === 'btn-export-backup' || btn.textContent?.includes('匯出備份') || btn.textContent?.includes('匯出')
      );
      expect(exportBtn, '介面必須具備匯出備份按鈕').toBeDefined();
    });

    it('選擇備份檔後先列出會加入的內容預覽（未寫入），取消不異動資料，確認後才合併寫入並顯示各類筆數', async () => {
      await db.paymentMethods.add({ name: '現金', isDefault: false, isPreferred: true });

      const SettingsViewComp = await loadSettingsViewComponent();
      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const backupFileInput = container.querySelector('#backup-file-input') as HTMLInputElement;
      expect(backupFileInput, '介面必須具備備份檔案選擇器 (#backup-file-input)').not.toBeNull();

      const mockBackup = {
        version: 1,
        exportedAt: '2026-11-20T08:00:00.000Z',
        data: {
          expenses: [
            {
              date: '2026-11-18',
              merchant: '星巴克',
              paymentMethod: 'LINE Pay',
              totalAmount: 165,
              isForeign: false,
              items: [
                {
                  id: 'i-1',
                  type: 'item',
                  name: '那堤',
                  quantity: 1,
                  unitPrice: 165,
                  subtotal: 165,
                  category: '餐飲',
                },
              ],
              createdAt: 1763424000000,
              updatedAt: 1763424000000,
            },
          ],
          incomes: [
            {
              date: '2026-11-15',
              source: '兼職外包',
              category: '兼職',
              amount: 12000,
              isForeign: false,
              createdAt: 1763164800000,
              updatedAt: 1763164800000,
            },
          ],
          rewards: [
            {
              yearMonth: '2026-11',
              sourceName: 'LINE POINTS',
              amount: 88,
              createdAt: 1763251200000,
            },
          ],
          categories: [{ name: '餐飲', type: 'expense', isDefault: true }],
          paymentMethods: [
            { name: '現金', isDefault: false }, // 與既有重複，應略過
            { name: 'LINE Pay', isDefault: false },
          ],
          incomeSources: [{ name: '兼職外包', isDefault: false }],
          rewardSources: [{ name: 'LINE POINTS', isDefault: false }],
          merchants: [{ name: '星巴克', isDefault: false }],
        },
      };

      const dispatchBackupFile = async (payloadObj: unknown, fileName = 'backup.json') => {
        const file = new File([JSON.stringify(payloadObj)], fileName, { type: 'application/json' });
        Object.defineProperty(backupFileInput, 'files', {
          value: [file],
          writable: true,
          configurable: true,
        });
        backupFileInput.dispatchEvent(new Event('change'));
        await flushAsync(100);
      };

      await dispatchBackupFile(mockBackup);

      const dialog = container.querySelector('[data-testid="backup-import-dialog"]') as HTMLDialogElement;
      expect(dialog, '應顯示備份預覽確認視窗').not.toBeNull();
      expect(dialog.hasAttribute('open')).toBe(true);
      expect(dialog.textContent).toContain('星巴克');
      expect(dialog.textContent).toContain('兼職外包');
      expect(dialog.textContent).toContain('LINE Pay');
      expect(dialog.textContent).toContain('LINE POINTS');
      expect(dialog.querySelector('[data-testid="backup-preview-total-add"]')?.textContent).toContain('8');
      expect(dialog.querySelector('[data-testid="backup-preview-total-skip"]')?.textContent).toContain('1');

      expect(await db.expenses.count()).toBe(0);
      expect(await db.paymentMethods.count()).toBe(1);

      const cancelBtn = dialog.querySelector('#btn-cancel-backup-import') as HTMLButtonElement;
      cancelBtn.click();
      await flushAsync(50);
      expect(dialog.hasAttribute('open')).toBe(false);
      expect(await db.expenses.count()).toBe(0);
      expect(await db.paymentMethods.count()).toBe(1);

      await dispatchBackupFile(mockBackup);
      const confirmBtn = dialog.querySelector('#btn-confirm-backup-import') as HTMLButtonElement;
      expect(confirmBtn.disabled).toBe(false);
      confirmBtn.click();
      await flushAsync(120);

      expect(dialog.hasAttribute('open')).toBe(false);
      expect(await db.expenses.count()).toBe(1);
      expect(await db.incomes.count()).toBe(1);
      expect(await db.rewards.count()).toBe(1);
      expect((await db.paymentMethods.toArray()).map((m) => m.name)).toEqual(
        expect.arrayContaining(['現金', 'LINE Pay'])
      );

      const statusEl = container.querySelector('#backup-status-message');
      const statusText = statusEl?.textContent || '';
      expect(statusText, '匯入成功訊息應包含「支付方式」筆數回饋').toContain('支付方式 1 筆');
      expect(statusText, '匯入成功訊息應包含「收入來源」筆數回饋').toContain('收入來源 1 筆');
      expect(statusText, '匯入成功訊息應包含「回饋來源」筆數回饋').toContain('回饋來源 1 筆');
      expect(statusText, '匯入成功訊息應包含「店家」筆數回饋').toContain('店家 1 筆');
      expect(statusText, '應提示略過的重複筆數').toContain('略過 1 筆');

      await dispatchBackupFile(mockBackup);
      expect(dialog.hasAttribute('open')).toBe(true);
      expect(dialog.querySelector('[data-testid="backup-preview-empty-notice"]')).not.toBeNull();
      const disabledConfirmBtn = dialog.querySelector('#btn-confirm-backup-import') as HTMLButtonElement;
      expect(disabledConfirmBtn.disabled).toBe(true);
    });

    it('選擇含多筆單選預設項目 (isPreferred: true) 的異常備份檔時應直接報錯，不開啟預覽視窗', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const backupFileInput = container.querySelector('#backup-file-input') as HTMLInputElement;
      const invalidBackup = {
        version: 1,
        exportedAt: new Date().toISOString(),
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
      };

      const file = new File([JSON.stringify(invalidBackup)], 'invalid.json', { type: 'application/json' });
      Object.defineProperty(backupFileInput, 'files', {
        value: [file],
        writable: true,
        configurable: true,
      });
      backupFileInput.dispatchEvent(new Event('change'));
      await flushAsync(100);

      const dialog = container.querySelector('[data-testid="backup-import-dialog"]') as HTMLDialogElement;
      expect(dialog.hasAttribute('open')).toBe(false);

      const statusEl = container.querySelector('#backup-status-message');
      expect(statusEl?.textContent).toMatch(/匯入失敗.*支付方式.*isPreferred/);
      expect(await db.paymentMethods.count()).toBe(0);
    });
  });

  describe('2. 分類 CRUD 測試', () => {
    it('顯示分類列表，並支援支出分類與收入分類切換', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在並成功匯入').toBeTruthy();

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const expenseTab = container.querySelector('#tab-category-expense') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('支出'));
      const incomeTab = container.querySelector('#tab-category-income') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('收入'));

      expect(expenseTab, '必須具備切換支出分類的按鈕或標籤').toBeDefined();
      expect(incomeTab, '必須具備切換收入分類的按鈕或標籤').toBeDefined();

      (expenseTab as HTMLElement)?.click();
      await flushAsync();
      expect(container.querySelector('#category-list, .category-list'), '應能呈現分類列表').not.toBeNull();
    });

    it('新增分類：填入名稱後點擊新增，列表成功出現新分類', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const expenseTab = container.querySelector('#tab-category-expense') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('支出'));
      (expenseTab as HTMLElement)?.click();
      await flushAsync();

      const input = (container.querySelector('#input-category-name') ||
        container.querySelector('input[placeholder*="分類"]')) as HTMLInputElement;
      expect(input, '必須具備分類名稱輸入框').not.toBeNull();
      input.value = '寵物日常';
      input.dispatchEvent(new Event('input'));
      await flushAsync();

      const addBtn = (container.querySelector('#btn-add-category') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('新增分類') || b.textContent?.includes('新增'))) as HTMLButtonElement;
      expect(addBtn, '必須具備新增分類按鈕').not.toBeNull();
      addBtn.click();
      await flushAsync();

      expect(container.textContent).toContain('寵物日常');
    });

    it('編輯分類：點擊編輯按鈕後修改名稱儲存，列表內容更新', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      if (db?.categories) {
        await db.categories.add({ name: '舊分類名', type: 'expense', isDefault: false });
      }

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const editBtn = (container.querySelector('.btn-edit-category') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('編輯') || b.getAttribute('aria-label') === '編輯')) as HTMLButtonElement;
      expect(editBtn, '分類列表項目應具備編輯按鈕').toBeDefined();
      editBtn?.click();
      await flushAsync();

      const editInput = (container.querySelector('.input-edit-category') ||
        container.querySelector('#input-category-name') ||
        container.querySelector('input[type="text"]')) as HTMLInputElement;
      expect(editInput, '編輯模式下應出現編輯輸入框').not.toBeNull();
      editInput.value = '更新分類名';
      editInput.dispatchEvent(new Event('input'));
      await flushAsync();

      const saveBtn = (container.querySelector('.btn-save-category') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('儲存') || b.textContent?.includes('確認'))) as HTMLButtonElement;
      saveBtn?.click();
      await flushAsync();

      expect(container.textContent).toContain('更新分類名');
      expect(container.textContent).not.toContain('舊分類名');
    });

    it('刪除分類：點擊刪除按鈕後，該分類自列表中移除', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      if (db?.categories) {
        await db.categories.add({ name: '欲刪除分類', type: 'expense', isDefault: false });
      }

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      expect(container.textContent).toContain('欲刪除分類');

      const deleteBtn = (container.querySelector('.btn-delete-category') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('刪除') || b.getAttribute('aria-label') === '刪除')) as HTMLButtonElement;
      expect(deleteBtn, '分類項目應具備刪除按鈕').toBeDefined();
      deleteBtn?.click();
      await flushAsync();

      expect(container.textContent).not.toContain('欲刪除分類');
    });
  });

  describe('3. 支付方式 CRUD 測試', () => {
    it('新增支付方式：輸入名稱並新增，列表顯示新支付方式', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const input = (container.querySelector('#input-payment-method-name') ||
        container.querySelector('input[placeholder*="支付方式"]')) as HTMLInputElement;
      expect(input, '必須具備支付方式輸入框').not.toBeNull();
      input.value = '台灣Pay錢包';
      input.dispatchEvent(new Event('input'));
      await flushAsync();

      const addBtn = (container.querySelector('#btn-add-payment-method') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('新增支付') || b.id === 'btn-add-payment-method')) as HTMLButtonElement;
      expect(addBtn, '必須具備新增支付方式按鈕').not.toBeNull();
      addBtn.click();
      await flushAsync();

      expect(container.textContent).toContain('台灣Pay錢包');
    });

    it('編輯支付方式：點擊編輯修改名稱，儲存後更新', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      if (db?.paymentMethods) {
        await db.paymentMethods.add({ name: '舊悠遊聯名卡', isDefault: false });
      }

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const editBtn = (container.querySelector('.btn-edit-payment-method') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('編輯'))) as HTMLButtonElement;
      expect(editBtn, '支付方式項目應有編輯按鈕').toBeDefined();
      editBtn?.click();
      await flushAsync();

      const editInput = (container.querySelector('.input-edit-payment-method') ||
        container.querySelector('#input-payment-method-name') ||
        container.querySelector('input[type="text"]')) as HTMLInputElement;
      editInput.value = '新悠遊一卡通';
      editInput.dispatchEvent(new Event('input'));
      await flushAsync();

      const saveBtn = (container.querySelector('.btn-save-payment-method') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('儲存') || b.textContent?.includes('確認'))) as HTMLButtonElement;
      saveBtn?.click();
      await flushAsync();

      expect(container.textContent).toContain('新悠遊一卡通');
    });

    it('刪除支付方式：點擊刪除後自列表中移除', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      if (db?.paymentMethods) {
        await db.paymentMethods.add({ name: '欲刪除支付方式', isDefault: false });
      }

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const deleteBtn = (container.querySelector('.btn-delete-payment-method') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('刪除'))) as HTMLButtonElement;
      deleteBtn?.click();
      await flushAsync();

      expect(container.textContent).not.toContain('欲刪除支付方式');
    });
  });

  describe('4. 收入來源 CRUD 測試', () => {
    it('新增收入來源：輸入名稱並新增，列表顯示新收入來源', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const input = (container.querySelector('#input-income-source-name') ||
        container.querySelector('input[placeholder*="收入來源"]')) as HTMLInputElement;
      expect(input, '必須具備收入來源輸入框').not.toBeNull();
      input.value = '自由業接案收入';
      input.dispatchEvent(new Event('input'));
      await flushAsync();

      const addBtn = (container.querySelector('#btn-add-income-source') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('新增收入來源') || b.id === 'btn-add-income-source')) as HTMLButtonElement;
      expect(addBtn, '必須具備新增收入來源按鈕').not.toBeNull();
      addBtn.click();
      await flushAsync();

      expect(container.textContent).toContain('自由業接案收入');
    });

    it('編輯收入來源：修改名稱儲存後更新', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      if (db?.incomeSources) {
        await db.incomeSources.add({ name: '舊薪資來源', isDefault: false });
      }

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const editBtn = (container.querySelector('.btn-edit-income-source') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('編輯'))) as HTMLButtonElement;
      expect(editBtn, '收入來源項目應有編輯按鈕').toBeDefined();
      editBtn?.click();
      await flushAsync();

      const editInput = (container.querySelector('.input-edit-income-source') ||
        container.querySelector('#input-income-source-name') ||
        container.querySelector('input[type="text"]')) as HTMLInputElement;
      editInput.value = '新專案外包薪資';
      editInput.dispatchEvent(new Event('input'));
      await flushAsync();

      const saveBtn = (container.querySelector('.btn-save-income-source') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('儲存') || b.textContent?.includes('確認'))) as HTMLButtonElement;
      saveBtn?.click();
      await flushAsync();

      expect(container.textContent).toContain('新專案外包薪資');
    });

    it('刪除收入來源：點擊刪除後移除', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      if (db?.incomeSources) {
        await db.incomeSources.add({ name: '欲刪除收入來源', isDefault: false });
      }

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const deleteBtn = (container.querySelector('.btn-delete-income-source') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('刪除'))) as HTMLButtonElement;
      deleteBtn?.click();
      await flushAsync();

      expect(container.textContent).not.toContain('欲刪除收入來源');
    });
  });

  describe('5. 回饋來源 CRUD 測試', () => {
    it('新增回饋來源：輸入名稱並新增，列表顯示新回饋來源', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const input = (container.querySelector('#input-reward-source-name') ||
        container.querySelector('input[placeholder*="回饋來源"]')) as HTMLInputElement;
      expect(input, '必須具備回饋來源輸入框').not.toBeNull();
      input.value = '街口幣回饋活動';
      input.dispatchEvent(new Event('input'));
      await flushAsync();

      const addBtn = (container.querySelector('#btn-add-reward-source') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('新增回饋來源') || b.id === 'btn-add-reward-source')) as HTMLButtonElement;
      expect(addBtn, '必須具備新增回饋來源按鈕').not.toBeNull();
      addBtn.click();
      await flushAsync();

      expect(container.textContent).toContain('街口幣回饋活動');
    });

    it('編輯回饋來源：修改名稱儲存後更新', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      if (db?.rewardSources) {
        await db.rewardSources.add({ name: '舊點數活動', isDefault: false });
      }

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const editBtn = (container.querySelector('.btn-edit-reward-source') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('編輯'))) as HTMLButtonElement;
      expect(editBtn, '回饋來源項目應有編輯按鈕').toBeDefined();
      editBtn?.click();
      await flushAsync();

      const editInput = (container.querySelector('.input-edit-reward-source') ||
        container.querySelector('#input-reward-source-name') ||
        container.querySelector('input[type="text"]')) as HTMLInputElement;
      editInput.value = '新 LINE POINTS 點數折抵';
      editInput.dispatchEvent(new Event('input'));
      await flushAsync();

      const saveBtn = (container.querySelector('.btn-save-reward-source') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('儲存') || b.textContent?.includes('確認'))) as HTMLButtonElement;
      saveBtn?.click();
      await flushAsync();

      expect(container.textContent).toContain('新 LINE POINTS 點數折抵');
    });

    it('刪除回饋來源：點擊刪除後移除', async () => {
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      if (db?.rewardSources) {
        await db.rewardSources.add({ name: '欲刪除回饋來源', isDefault: false });
      }

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const deleteBtn = (container.querySelector('.btn-delete-reward-source') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('刪除'))) as HTMLButtonElement;
      deleteBtn?.click();
      await flushAsync();

      expect(container.textContent).not.toContain('欲刪除回饋來源');
    });
  });

  // 6. 清除所有資料（二次同意防呆機制）測試
  describe('6. 清除所有資料（二次同意防呆機制）測試', () => {
    async function seedTestData() {
      if (db.expenses) {
        await db.expenses.add({
          date: '2026-11-10',
          merchant: '測試超市',
          paymentMethod: '現金',
          totalAmount: 300,
          isForeign: false,
          items: [{ id: '1', type: 'item', name: '蘋果', quantity: 1, unitPrice: 300, subtotal: 300, category: '餐飲' }],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      }
      if (db.incomes) {
        await db.incomes.add({
          date: '2026-11-05',
          source: '薪資帳戶',
          category: '薪資',
          amount: 50000,
          isForeign: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      }
      if (db.rewards) {
        await db.rewards.add({
          yearMonth: '2026-11',
          sourceName: '信用卡回饋',
          amount: 500,
          createdAt: Date.now(),
        });
      }
    }

    it('點擊「清除所有資料」按鈕 (#btn-clear-all-data)，展開第一次確認提示；若點擊取消，資料不被清除', async () => {
      await seedTestData();
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const clearBtn = container.querySelector('#btn-clear-all-data') as HTMLButtonElement;
      expect(clearBtn, '必須具備「清除所有資料」觸發按鈕 (#btn-clear-all-data)').not.toBeNull();
      clearBtn.click();
      await flushAsync();

      const confirmBtn1 = container.querySelector('#btn-confirm-clear-1');
      expect(confirmBtn1, '點擊後應出現第一次確認按鈕 (#btn-confirm-clear-1)').not.toBeNull();

      const cancelBtn1 = (container.querySelector('#btn-cancel-clear-1') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('取消'))) as HTMLButtonElement;
      expect(cancelBtn1, '應具備第一次取消按鈕').not.toBeNull();
      cancelBtn1.click();
      await flushAsync();

      const expensesCount = await db.expenses.count();
      const incomesCount = await db.incomes.count();
      expect(expensesCount).toBeGreaterThan(0);
      expect(incomesCount).toBeGreaterThan(0);
    });

    it('點擊第一次確認按鈕 (#btn-confirm-clear-1)，出現第二次警示確認；若點擊取消，資料不被清除', async () => {
      await seedTestData();
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const clearBtn = container.querySelector('#btn-clear-all-data') as HTMLButtonElement;
      clearBtn?.click();
      await flushAsync();

      const confirmBtn1 = container.querySelector('#btn-confirm-clear-1') as HTMLButtonElement;
      confirmBtn1?.click();
      await flushAsync();

      const confirmBtn2 = container.querySelector('#btn-confirm-clear-2');
      expect(confirmBtn2, '點擊第一次確認後應出現第二次防呆警示確認按鈕 (#btn-confirm-clear-2)').not.toBeNull();

      const cancelBtn2 = (container.querySelector('#btn-cancel-clear-2') ||
        Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('取消'))) as HTMLButtonElement;
      expect(cancelBtn2, '應具備第二次取消按鈕').not.toBeNull();
      cancelBtn2.click();
      await flushAsync();

      const expensesCount = await db.expenses.count();
      expect(expensesCount).toBeGreaterThan(0);
    });

    it('點擊第二次確認按鈕 (#btn-confirm-clear-2)，資料庫完全被清空（呼叫 clearAllDatabaseData），並顯示清除成功訊息', async () => {
      await seedTestData();
      const SettingsViewComp = await loadSettingsViewComponent();
      expect(SettingsViewComp, 'SettingsView.vue 元件必須存在').toBeTruthy();

      const clearSpy = vi.spyOn(dbModule, 'clearAllDatabaseData');

      const { container, cleanup } = mountComponent(SettingsViewComp);
      activeCleanups.push(cleanup);
      await flushAsync();

      const clearBtn = container.querySelector('#btn-clear-all-data') as HTMLButtonElement;
      clearBtn?.click();
      await flushAsync();

      const confirmBtn1 = container.querySelector('#btn-confirm-clear-1') as HTMLButtonElement;
      confirmBtn1?.click();
      await flushAsync();

      const confirmBtn2 = container.querySelector('#btn-confirm-clear-2') as HTMLButtonElement;
      confirmBtn2?.click();
      await flushAsync(100);

      expect(clearSpy).toHaveBeenCalled();

      const expensesCount = await db.expenses.count();
      const incomesCount = await db.incomes.count();
      const rewardsCount = await db.rewards.count();
      expect(expensesCount, '支出資料表應清空').toBe(0);
      expect(incomesCount, '收入資料表應清空').toBe(0);
      expect(rewardsCount, '回饋資料表應清空').toBe(0);

      const successMsg = container.querySelector('#clear-success-message');
      expect(successMsg, '介面必須具備清除成功訊息元素 (#clear-success-message)').not.toBeNull();
      expect(successMsg?.textContent).toContain('成功');
    });
  });

  describe('7. 表單與設定連動測試', () => {
    describe('IncomeForm.vue 收入來源連動', () => {
      it('驗證收入來源下拉選單選項來自 incomeSources 設定表', async () => {
        await db.incomeSources.bulkAdd([
          { name: '薪資收入', isDefault: true },
          { name: '專案接案', isDefault: false },
        ]);

        const { container, cleanup } = mountComponent(IncomeForm);
        activeCleanups.push(cleanup);
        await flushAsync(60);

        const select = container.querySelector('#income-source-select') as HTMLSelectElement;
        expect(select, 'IncomeForm 必須包含 #income-source-select 下拉選單').not.toBeNull();

        const options = Array.from(select.options).map((opt) => opt.value);
        expect(options).toContain('薪資收入');
        expect(options).toContain('專案接案');
      });

      it('資料庫歷史記錄 incomes 中若有「舊外包」，但 incomeSources 設定表中沒有，選單中不應包含「舊外包」', async () => {
        await db.incomeSources.bulkAdd([
          { name: '薪資', isDefault: true },
        ]);

        await db.incomes.add({
          date: '2026-10-01',
          source: '舊外包',
          category: '薪資',
          amount: 20000,
          isForeign: false,
        });

        const { container, cleanup } = mountComponent(IncomeForm);
        activeCleanups.push(cleanup);
        await flushAsync(60);

        const select = container.querySelector('#income-source-select') as HTMLSelectElement;
        expect(select, 'IncomeForm 必須包含 #income-source-select 下拉選單').not.toBeNull();

        const options = Array.from(select.options).map((opt) => opt.value);
        expect(options).toContain('薪資');
        expect(options).not.toContain('舊外包');
      });

      it('驗證當選取「+ 新增收入來源...」並送出儲存時，會自動呼叫 addIncomeSource 將新來源持久化至設定表', async () => {
        await db.categories.add({ name: '薪資', type: 'income', isDefault: true });
        const addIncomeSourceSpy = vi.spyOn(dbModule, 'addIncomeSource');

        const { container, cleanup } = mountComponent(IncomeForm);
        activeCleanups.push(cleanup);
        await flushAsync(60);

        const select = container.querySelector('#income-source-select') as HTMLSelectElement;
        expect(select, 'IncomeForm 必須包含 #income-source-select 下拉選單').not.toBeNull();

        select.value = '__add_new__';
        select.dispatchEvent(new Event('change'));
        await flushAsync();

        const customInput = container.querySelector('#custom-income-source-input') as HTMLInputElement;
        expect(customInput, '選取新增來源時應出現自訂輸入框 (#custom-income-source-input)').not.toBeNull();
        customInput.value = '獎金紅包';
        customInput.dispatchEvent(new Event('input'));
        await flushAsync();

        const amountInput = container.querySelector('#income-amount') as HTMLInputElement;
        if (amountInput) {
          amountInput.value = '8800';
          amountInput.dispatchEvent(new Event('input'));
        }
        await flushAsync();

        const submitBtn = (container.querySelector('#btn-submit-income') ||
          container.querySelector('button[type="submit"]')) as HTMLButtonElement;
        expect(submitBtn, '必須具備儲存收入按鈕 (#btn-submit-income)').not.toBeNull();
        submitBtn.click();
        await flushAsync(100);

        expect(addIncomeSourceSpy).toHaveBeenCalledWith('獎金紅包');
      });

      it('當使用者在 IncomeForm.vue 選取「+ 新增收入來源...」但未填寫自訂名稱直接送出儲存時，應阻擋儲存並顯示錯誤提示，嚴禁呼叫 addIncome 或 addIncomeSource', async () => {
        await db.categories.add({ name: '薪資', type: 'income', isDefault: true });
        const addIncomeSourceSpy = vi.spyOn(dbModule, 'addIncomeSource');
        const addIncomeSpy = vi.spyOn(dbModule, 'addIncome');

        const { container, cleanup } = mountComponent(IncomeForm);
        activeCleanups.push(cleanup);
        await flushAsync(60);

        const select = container.querySelector('#income-source-select') as HTMLSelectElement;
        expect(select, 'IncomeForm 必須包含 #income-source-select 下拉選單').not.toBeNull();

        select.value = '__add_new__';
        select.dispatchEvent(new Event('change'));
        await flushAsync();

        const customInput = container.querySelector('#custom-income-source-input') as HTMLInputElement;
        expect(customInput, '選取新增來源時應出現自訂輸入框 (#custom-income-source-input)').not.toBeNull();
        customInput.value = '';
        customInput.dispatchEvent(new Event('input'));
        await flushAsync();

        const amountInput = container.querySelector('#income-amount') as HTMLInputElement;
        if (amountInput) {
          amountInput.value = '6600';
          amountInput.dispatchEvent(new Event('input'));
        }
        await flushAsync();

        const submitBtn = (container.querySelector('#btn-submit-income') ||
          container.querySelector('button[type="submit"]')) as HTMLButtonElement;
        expect(submitBtn, '必須具備儲存收入按鈕 (#btn-submit-income)').not.toBeNull();
        submitBtn.click();
        await flushAsync(100);

        expect(addIncomeSpy).not.toHaveBeenCalled();
        expect(addIncomeSourceSpy).not.toHaveBeenCalled();
        expect(container.querySelector('#income-error-message')?.textContent).toContain('請輸入新收入來源名稱');
      });
    });

    describe('RewardForm.vue 回饋來源連動', () => {
      it('驗證回饋來源下拉選單選項來自 rewardSources 設定表', async () => {
        await db.rewardSources.bulkAdd([
          { name: '街口幣', isDefault: false },
          { name: '悠遊付回饋金', isDefault: false },
        ]);

        const { container, cleanup } = mountComponent(RewardForm);
        activeCleanups.push(cleanup);
        await flushAsync(60);

        const select = container.querySelector('#reward-source-select') as HTMLSelectElement;
        expect(select, 'RewardForm 必須包含 #reward-source-select 下拉選單').not.toBeNull();

        const options = Array.from(select.options).map((opt) => opt.value);
        expect(options).toContain('街口幣');
        expect(options).toContain('悠遊付回饋金');
      });

      it('資料庫歷史記錄 rewards 中若有「舊點數」，但 rewardSources 設定表中沒有，選單中不應包含「舊點數」', async () => {
        await db.rewardSources.bulkAdd([
          { name: '現金回饋', isDefault: false },
        ]);

        await db.rewards.add({
          yearMonth: '2026-10',
          sourceName: '舊點數',
          amount: 100,
        });

        const { container, cleanup } = mountComponent(RewardForm);
        activeCleanups.push(cleanup);
        await flushAsync(60);

        const select = container.querySelector('#reward-source-select') as HTMLSelectElement;
        expect(select, 'RewardForm 必須包含 #reward-source-select 下拉選單').not.toBeNull();

        const options = Array.from(select.options).map((opt) => opt.value);
        expect(options).toContain('現金回饋');
        expect(options).not.toContain('舊點數');
      });

      it('驗證當選取「+ 新增回饋來源...」並送出儲存時，會自動呼叫 addRewardSource 將新來源持久化至設定表', async () => {
        const addRewardSourceSpy = vi.spyOn(dbModule, 'addRewardSource');

        const { container, cleanup } = mountComponent(RewardForm);
        activeCleanups.push(cleanup);
        await flushAsync(60);

        const select = container.querySelector('#reward-source-select') as HTMLSelectElement;
        expect(select, 'RewardForm 必須包含 #reward-source-select 下拉選單').not.toBeNull();

        select.value = '__add_new__';
        select.dispatchEvent(new Event('change'));
        await flushAsync();

        const customInput = container.querySelector('#custom-reward-source-input') as HTMLInputElement;
        expect(customInput, '選取新增來源時應出現自訂輸入框 (#custom-reward-source-input)').not.toBeNull();
        customInput.value = 'P幣回饋';
        customInput.dispatchEvent(new Event('input'));
        await flushAsync();

        const amountInput = container.querySelector('#reward-amount') as HTMLInputElement;
        if (amountInput) {
          amountInput.value = '120';
          amountInput.dispatchEvent(new Event('input'));
        }
        await flushAsync();

        const submitBtn = (container.querySelector('#btn-submit-reward') ||
          container.querySelector('button[type="submit"]')) as HTMLButtonElement;
        expect(submitBtn, '必須具備儲存回饋按鈕 (#btn-submit-reward)').not.toBeNull();
        submitBtn.click();
        await flushAsync(100);

        expect(addRewardSourceSpy).toHaveBeenCalledWith('P幣回饋');
      });
    });
  });

  describe('8. 設為預設功能 UI 與表單自動帶入預設驗證', () => {
    it('設定頁點擊星號按鈕後應切換各清單的預設項目，且實心/空心星號正確顯示', async () => {
      await db.categories.bulkAdd([
        { name: '交通', type: 'expense', isDefault: false, isPreferred: true },
        { name: '餐飲', type: 'expense', isDefault: false, isPreferred: false },
      ]);
      await db.paymentMethods.bulkAdd([
        { name: '信用卡', isDefault: false, isPreferred: true },
        { name: '現金', isDefault: false, isPreferred: false },
      ]);

      const { container, cleanup } = mountComponent(SettingsView);
      activeCleanups.push(cleanup);
      await flushAsync(80);

      const catDefaultBtns = Array.from(container.querySelectorAll('.btn-default-category')) as HTMLButtonElement[];
      expect(catDefaultBtns).toHaveLength(2);
      expect(catDefaultBtns[0].getAttribute('data-is-default')).toBe('true');
      expect(catDefaultBtns[1].getAttribute('data-is-default')).toBe('false');

      catDefaultBtns[1].click();
      await flushAsync(80);

      const updatedCatBtns = Array.from(container.querySelectorAll('.btn-default-category')) as HTMLButtonElement[];
      expect(updatedCatBtns[0].getAttribute('data-is-default')).toBe('false');
      expect(updatedCatBtns[1].getAttribute('data-is-default')).toBe('true');
      expect(await dbModule.getPreferredCategoryName('expense')).toBe('餐飲');

      const pmDefaultBtns = Array.from(container.querySelectorAll('.btn-default-payment-method')) as HTMLButtonElement[];
      expect(pmDefaultBtns).toHaveLength(2);
      pmDefaultBtns[1].click();
      await flushAsync(80);
      expect(await dbModule.getPreferredPaymentMethod()).toBe('現金');
    });

    it('ExpenseForm 新增模式應自動帶入預設支出分類與支付方式，且新增商品明細沿用上一筆分類', async () => {
      await db.categories.bulkAdd([
        { name: '交通', type: 'expense', isDefault: false, isPreferred: false },
        { name: '餐飲', type: 'expense', isDefault: false, isPreferred: true },
      ]);
      await db.paymentMethods.bulkAdd([
        { name: '信用卡', isDefault: false, isPreferred: false },
        { name: '現金', isDefault: false, isPreferred: true },
      ]);

      const { container, cleanup } = mountComponent(ExpenseForm);
      activeCleanups.push(cleanup);
      await flushAsync(80);

      const catSelect0 = container.querySelector('#expense-category') as HTMLSelectElement;
      const pmSelect = container.querySelector('#payment-method') as HTMLSelectElement;
      expect(catSelect0.value).toBe('餐飲');
      expect(pmSelect.value).toBe('現金');

      catSelect0.value = '交通';
      catSelect0.dispatchEvent(new Event('change'));
      await flushAsync();

      const addItemBtn = container.querySelector('#btn-add-item') as HTMLButtonElement;
      addItemBtn.click();
      await flushAsync();

      const catSelect1 = container.querySelector('#item-cat-1') as HTMLSelectElement;
      expect(catSelect1.value).toBe('交通');
    });

    it('IncomeForm 與 RewardForm 新增模式應自動帶入預設分類與預設來源', async () => {
      await db.categories.bulkAdd([
        { name: '投資', type: 'income', isDefault: false, isPreferred: false },
        { name: '薪資', type: 'income', isDefault: false, isPreferred: true },
      ]);
      await db.incomeSources.bulkAdd([
        { name: '接案', isDefault: false, isPreferred: false },
        { name: '本業公司', isDefault: false, isPreferred: true },
      ]);
      await db.rewardSources.bulkAdd([
        { name: 'LINE POINTS', isDefault: false, isPreferred: false },
        { name: '玉山 Pi', isDefault: false, isPreferred: true },
      ]);

      const incMount = mountComponent(IncomeForm);
      activeCleanups.push(incMount.cleanup);
      await flushAsync(80);

      const incCatSelect = incMount.container.querySelector('select[name="income-category"], #income-category') as HTMLSelectElement;
      const incSrcSelect = incMount.container.querySelector('#income-source-select') as HTMLSelectElement;
      if (incCatSelect) {
        expect(incCatSelect.value).toBe('薪資');
      }
      expect(incSrcSelect.value).toBe('本業公司');

      const rewMount = mountComponent(RewardForm);
      activeCleanups.push(rewMount.cleanup);
      await flushAsync(80);

      const rewSrcSelect = rewMount.container.querySelector('#reward-source-select') as HTMLSelectElement;
      expect(rewSrcSelect.value).toBe('玉山 Pi');
    });
  });

  describe('9. 紙本發票 AI 辨識設定與持久化驗證', () => {
    let originalLocalStorageDescriptor: PropertyDescriptor | undefined;
    let mockStorageMap: Map<string, string>;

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
    });

    afterEach(() => {
      mockStorageMap.clear();
      if (originalLocalStorageDescriptor) {
        Object.defineProperty(window, 'localStorage', originalLocalStorageDescriptor);
      } else {
        delete (window as unknown as { localStorage?: Storage }).localStorage;
      }
    });

    it('預設選取 gemini-3.6-flash / minimal / medium，切換至 gemini-3.8-flash 時應自動將思考層級調整為合法的 low 並持久化', async () => {
      window.localStorage.removeItem('sanddollar_ai_invoice_settings');

      const firstMount = mountComponent(SettingsView);
      activeCleanups.push(firstMount.cleanup);
      await flushAsync(60);

      const modelSelect = firstMount.container.querySelector('#ai-invoice-model-select') as HTMLSelectElement;
      const thinkingSelect = firstMount.container.querySelector('#ai-invoice-thinking-select') as HTMLSelectElement;
      const resolutionSelect = firstMount.container.querySelector('#ai-invoice-resolution-select') as HTMLSelectElement;

      expect(modelSelect).not.toBeNull();
      expect(thinkingSelect).not.toBeNull();
      expect(resolutionSelect).not.toBeNull();

      expect(modelSelect.value).toBe('gemini-3.6-flash');
      expect(thinkingSelect.value).toBe('minimal');
      expect(resolutionSelect.value).toBe('medium');

      // 切換為不支援 minimal 思考的 gemini-3.8-flash
      modelSelect.value = 'gemini-3.8-flash';
      modelSelect.dispatchEvent(new Event('change'));
      await flushAsync(40);

      expect(thinkingSelect.value, '不支援 minimal 的模型應自動降為合法的 low').toBe('low');
      const thinkingValues = Array.from(thinkingSelect.options).map((opt) => opt.value);
      expect(thinkingValues).not.toContain('minimal');
      expect(thinkingValues).toEqual(['low', 'medium', 'high']);

      resolutionSelect.value = 'low';
      resolutionSelect.dispatchEvent(new Event('change'));
      await flushAsync(40);

      expect(firstMount.container.querySelector('[data-testid="ai-settings-saved-notice"]')?.textContent).toContain('已自動儲存');

      firstMount.cleanup();
      const secondMount = mountComponent(SettingsView);
      activeCleanups.push(secondMount.cleanup);
      await flushAsync(60);

      expect((secondMount.container.querySelector('#ai-invoice-model-select') as HTMLSelectElement).value).toBe(
        'gemini-3.8-flash'
      );
      expect((secondMount.container.querySelector('#ai-invoice-thinking-select') as HTMLSelectElement).value).toBe(
        'low'
      );
      expect((secondMount.container.querySelector('#ai-invoice-resolution-select') as HTMLSelectElement).value).toBe(
        'low'
      );
    });

    it('選取 gemini-helium 時應提供 minimal 至 high 思考層級、維持 minimal 並於重新掛載後還原', async () => {
      window.localStorage.removeItem('sanddollar_ai_invoice_settings');

      const firstMount = mountComponent(SettingsView);
      activeCleanups.push(firstMount.cleanup);
      await flushAsync(60);

      const modelSelect = firstMount.container.querySelector('#ai-invoice-model-select') as HTMLSelectElement;
      const thinkingSelect = firstMount.container.querySelector('#ai-invoice-thinking-select') as HTMLSelectElement;

      expect(modelSelect).not.toBeNull();
      expect(thinkingSelect).not.toBeNull();

      modelSelect.value = 'gemini-helium';
      modelSelect.dispatchEvent(new Event('change'));
      await flushAsync(40);

      const thinkingValues = Array.from(thinkingSelect.options).map((opt) => opt.value);
      expect(thinkingValues).toEqual(['minimal', 'low', 'medium', 'high']);
      expect(thinkingSelect.value).toBe('minimal');

      const storedRaw = window.localStorage.getItem('sanddollar_ai_invoice_settings');
      expect(storedRaw).not.toBeNull();
      const stored = JSON.parse(storedRaw as string) as { model?: string; thinkingLevel?: string };
      expect(stored.model).toBe('gemini-helium');
      expect(stored.thinkingLevel).toBe('minimal');

      firstMount.cleanup();
      const secondMount = mountComponent(SettingsView);
      activeCleanups.push(secondMount.cleanup);
      await flushAsync(60);

      expect((secondMount.container.querySelector('#ai-invoice-model-select') as HTMLSelectElement).value).toBe(
        'gemini-helium'
      );
      expect((secondMount.container.querySelector('#ai-invoice-thinking-select') as HTMLSelectElement).value).toBe(
        'minimal'
      );
    });

    it('點擊「登出 Cloudflare 授權」時應先檢查授權狀態：未授權僅提示不跳轉，已授權則導向動態登出端點', async () => {
      const originalLocation = window.location;
      const assignMock = vi.fn();
      Object.defineProperty(window, 'location', {
        value: {
          pathname: '/',
          search: '',
          assign: assignMock,
        },
        configurable: true,
      });

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          type: 'opaqueredirect',
          redirected: false,
          status: 302,
          ok: false,
          headers: new Headers(),
        } as Response)
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ authenticated: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      vi.stubGlobal('fetch', fetchMock);

      const mounted = mountComponent(SettingsView);
      activeCleanups.push(mounted.cleanup);
      await flushAsync(60);

      try {
        const logoutBtn = mounted.container.querySelector('#btn-cloudflare-logout') as HTMLButtonElement;
        expect(logoutBtn).not.toBeNull();

        logoutBtn.click();
        await flushAsync(40);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(assignMock).not.toHaveBeenCalled();
        expect(
          mounted.container.querySelector('[data-testid="cloudflare-logout-message"]')?.textContent
        ).toContain('尚未授權登入 Cloudflare');

        logoutBtn.click();
        await flushAsync(40);

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(assignMock).toHaveBeenCalledWith('/api/auth?logout=1&returnTo=%2F');
      } finally {
        vi.unstubAllGlobals();
        Object.defineProperty(window, 'location', {
          value: originalLocation,
          configurable: true,
        });
      }
    });

    it('點擊「檢測執行機房」時呼叫 /api/auth?check=1&trace=1 並顯示機房與 AI Gateway 狀態', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            authenticated: true,
            colo: 'NRT',
            loc: 'JP',
            aiGatewayEnabled: true,
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'cf-placement': 'remote-NRT',
            },
          }
        )
      );
      vi.stubGlobal('fetch', fetchMock);

      const mounted = mountComponent(SettingsView);
      activeCleanups.push(mounted.cleanup);
      await flushAsync(60);

      try {
        const checkBtn = mounted.container.querySelector(
          '#btn-check-worker-placement'
        ) as HTMLButtonElement;
        expect(checkBtn).not.toBeNull();

        checkBtn.click();
        await flushAsync(40);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String(fetchMock.mock.calls[0][0])).toContain('/api/auth?check=1&trace=1');
        const statusEl = mounted.container.querySelector('[data-testid="worker-placement-status"]');
        expect(statusEl).not.toBeNull();
        expect(statusEl?.textContent).toContain('NRT（JP）');
        expect(statusEl?.textContent).toContain('remote-NRT');
        expect(statusEl?.textContent).toContain('AI Gateway：已啟用');
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});
