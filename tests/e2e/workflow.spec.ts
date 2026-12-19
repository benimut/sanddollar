import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { test, expect, type Page } from '@playwright/test';

/**
 * Sand Dollar 端對端核心業務流程測試
 * 涵蓋切片 5（記帳介面與店家推薦）、切片 6（收入模組）、切片 8（報表與備份）
 *
 * 採用連貫 Session (test.describe.serial 搭配共用 Page/Context)，
 * 確保由支出、收入記帳產生的 IndexedDB 本地儲存資料在後續報表檢視與備份匯出中無縫延續。
 */
test.describe.configure({ mode: 'serial' });

test.describe('Sand Dollar 端對端核心業務流程 (E2E Workflow)', () => {
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    // 建立共用 BrowserContext 與單一 Page，維持連貫 IndexedDB 會話
    const context = await browser.newContext();
    page = await context.newPage();
    await page.goto('/');
  });

  test.afterAll(async () => {
    if (page) {
      await page.close();
    }
  });

  test('1. 支出記帳流程：包含店家、商品、折扣項目、總額計算與歷史推薦連動', async () => {
    const navTransaction = page.getByRole('navigation').getByRole('tab', { name: /記帳/i });
    if (await navTransaction.isVisible()) {
      await navTransaction.click();
    }

    const expenseTab = page.locator('#tab-expense');
    if (await expenseTab.isVisible()) {
      await expenseTab.click();
    }

    const merchantInput = page.locator('#merchant-input');
    await merchantInput.fill('全家便利商店');

    const itemNameInput = page.locator('#expense-name');
    await itemNameInput.fill('美式咖啡');

    const itemPriceInput = page.locator('#expense-amount');
    await itemPriceInput.fill('35');

    const itemQtyInput = page.locator('#item-qty-0');
    await itemQtyInput.fill('2');
    await itemQtyInput.blur();

    const itemCategorySelect = page.locator('#expense-category');
    if (await itemCategorySelect.isVisible()) {
      const options = await itemCategorySelect.locator('option').allTextContents();
      if (!options.includes('餐飲')) {
        await itemCategorySelect.selectOption('__add_new__');
        const customCatInput = page.locator('#custom-expense-category-input');
        await expect(customCatInput).toBeVisible();
        await customCatInput.fill('餐飲');
        await page.locator('#btn-confirm-expense-category').click();
      } else {
        await itemCategorySelect.selectOption('餐飲');
      }
    }

    const addDiscountButton = page.getByRole('button', { name: /新增折扣|折抵/i });
    await addDiscountButton.click();

    const discountNameInput = page.locator('#disc-name-0');
    await discountNameInput.fill('自備飲料杯折抵');

    const discountAmountInput = page.locator('#disc-amount-0');
    await discountAmountInput.fill('5');

    const customPaymentInput = page.locator('#custom-payment-input');
    if (await customPaymentInput.isVisible()) {
      await customPaymentInput.fill('現金');
    }

    const totalAmountDisplay = page.getByText(/總額|總計|合計/i);
    await expect(totalAmountDisplay).toBeVisible();
    await expect(page.getByText('65')).toBeVisible();

    const saveExpenseButton = page.locator('#btn-submit-expense');
    await saveExpenseButton.click();

    await expect(page.getByText('全家便利商店').first()).toBeVisible();
    await expect(page.getByText('美式咖啡').first()).toBeVisible();

    await page.getByRole('navigation').getByRole('tab', { name: /記帳/i }).click();

    await merchantInput.fill('全家便利商店');

    const selectItemButton = page.locator('.btn-select-item').first();
    await selectItemButton.click();

    const itemOption = page.getByRole('dialog').getByRole('button', { name: /美式咖啡/ });
    await expect(itemOption).toBeVisible();
    await itemOption.click();

    await expect(itemNameInput).toHaveValue('美式咖啡');
    await expect(itemPriceInput).toHaveValue('35');
  });

  test('2. 海外支出與換算：支援手續費預設 1.5% 與實質匯率反推', async () => {
    const navTransaction = page.getByRole('navigation').getByRole('tab', { name: /記帳/i });
    if (await navTransaction.isVisible()) {
      await navTransaction.click();
    }

    const expenseTab = page.locator('#tab-expense');
    if (await expenseTab.isVisible()) {
      await expenseTab.click();
    }

    const foreignSwitch = page.getByRole('button', { name: '海外' });
    await foreignSwitch.click();

    const merchantInput = page.locator('#merchant-input');
    await merchantInput.fill('Amazon JP');

    // 填寫商品明細單價 USD 100，驗證外幣金額為唯讀並自動同步為 100
    await page.locator('#expense-name').fill('Amazon 商品');
    await page.locator('#expense-amount').fill('100');
    const foreignAmountInput = page.locator('#foreign-expense-amount');
    await expect(foreignAmountInput).toHaveAttribute('readonly', '');
    await expect(foreignAmountInput).toHaveValue('100');

    const twdAmountInput = page.locator('#net-twd-amount');
    await twdAmountInput.fill('3200');

    const feeAmountInput = page.locator('#expense-fee-amount');
    await feeAmountInput.fill('48');

    await expect(page.getByText('1.50%')).toBeVisible();

    await expect(page.getByText('3248')).toBeVisible();

    await expect(page.getByText(/32\.48/)).toBeVisible();

    const saveExpenseButton = page.locator('#btn-submit-expense');
    await saveExpenseButton.click();

    await expect(page.getByText('Amazon JP').first()).toBeVisible();
  });

  test('3. 收入記帳流程：記錄本幣薪資與外幣接案收入（手續費 0、實質匯率反推）', async () => {
    const navTransaction = page.getByRole('navigation').getByRole('tab', { name: /記帳/i });
    if (await navTransaction.isVisible()) {
      await navTransaction.click();
    }

    const incomeTab = page.locator('#tab-income');
    await incomeTab.click();

    async function selectOrAddIncomeSource(sourceName: string) {
      const sourceSelect = page.locator('#income-source-select');
      await expect(sourceSelect).toBeVisible();
      const options = await sourceSelect.locator('option').allTextContents();
      if (options.some((opt) => opt.includes(sourceName))) {
        await sourceSelect.selectOption({ label: sourceName });
      } else {
        await sourceSelect.selectOption('__add_new__');
        const customInput = page.locator('#custom-income-source-input');
        await expect(customInput).toBeVisible();
        await customInput.fill(sourceName);
        const confirmBtn = page.locator('#btn-confirm-income-source');
        if (await confirmBtn.isVisible()) {
          await confirmBtn.click();
        }
      }
    }

    await selectOrAddIncomeSource('11月薪水');

    const categorySelect = page.locator('#income-category');
    if (await categorySelect.isVisible()) {
      const options = await categorySelect.locator('option').allTextContents();
      if (!options.includes('薪資')) {
        await categorySelect.selectOption('__add_new__');
        const customCatInput = page.locator('#custom-income-category-input');
        await expect(customCatInput).toBeVisible();
        await customCatInput.fill('薪資');
        await page.locator('#btn-confirm-income-category').click();
      } else {
        await categorySelect.selectOption('薪資');
      }
    }

    const amountInput = page.locator('#income-amount');
    await amountInput.fill('50000');

    const saveIncomeButton = page.locator('#btn-submit-income');
    await saveIncomeButton.click();

    await expect(page.getByText('11月薪水').first()).toBeVisible();

    await page.getByRole('navigation').getByRole('tab', { name: /記帳/i }).click();
    await page.locator('#tab-income').click();

    await selectOrAddIncomeSource('海外接案');

    if (await categorySelect.isVisible()) {
      const options = await categorySelect.locator('option').allTextContents();
      if (!options.includes('兼職')) {
        await categorySelect.selectOption('__add_new__');
        const customCatInput = page.locator('#custom-income-category-input');
        await expect(customCatInput).toBeVisible();
        await customCatInput.fill('兼職');
        await page.locator('#btn-confirm-income-category').click();
      } else {
        await categorySelect.selectOption('兼職');
      }
    }

    const foreignIncomeSwitch = page.getByRole('button', { name: '海外' });
    await foreignIncomeSwitch.click();

    const foreignAmountInput = page.locator('#foreign-income-amount');
    await foreignAmountInput.fill('1000');

    await amountInput.fill('32000');
    await page.locator('#income-fee-amount').fill('0');

    await expect(page.getByText(/折合台幣手續費：|手續費：/)).toBeVisible();
    await expect(page.getByText(/NT\$\s*0/)).toBeVisible();

    await expect(page.getByText(/32(\.00)?/)).toBeVisible();

    await saveIncomeButton.click();
    await expect(page.getByText('海外接案').first()).toBeVisible();
  });

  test('4. 報表檢視：驗證財務核心摘要（預設百分比與切換金額 82000、總支出、結餘）、圓餅圖切換與 0 軸堆疊長條圖', async () => {
    const reportTab = page.getByRole('navigation').getByRole('tab', { name: /報表/i });
    await reportTab.click();

    await expect(page.getByTestId('summary-expense-card')).toContainText('4.0%');
    await expect(page.getByTestId('summary-income-card')).toContainText('100.0%');
    await expect(page.getByTestId('summary-balance-card')).toContainText('96.0%');

    await page.getByRole('group', { name: '摘要顯示單位' }).getByRole('button', { name: '金額' }).click();

    await expect(page.getByText(/總進帳/i)).toBeVisible();
    await expect(page.getByText(/82,?000/)).toBeVisible();

    await expect(page.getByText(/總支出/i)).toBeVisible();
    await expect(page.getByText(/3,?313/)).toBeVisible();

    await expect(page.getByText(/當[期月]結餘|結餘/i)).toBeVisible();
    await expect(page.getByText(/78,?687/)).toBeVisible();

    const expensePieBtn = page.getByRole('button', { name: '支出分類' });
    const incomePieBtn = page.getByRole('button', { name: '收入分類' });

    await expect(expensePieBtn).toBeVisible();
    await expect(incomePieBtn).toBeVisible();

    await incomePieBtn.click();
    const pieCanvas = page.locator('canvas').first();
    await expect(pieCanvas).toBeVisible();

    await expensePieBtn.click();
    await expect(pieCanvas).toBeVisible();

    const barCanvas = page.locator('canvas').nth(1);
    await expect(barCanvas).toBeVisible();
  });

  test('5. 備份與合併匯入：驗證 JSON 匯出、重複去重預覽與預覽確認合併還原', async () => {
    const settingsTab = page.getByRole('navigation').getByRole('tab', { name: /設定/i });
    await settingsTab.click();

    const exportButton = page.getByRole('button', { name: /匯出備份\s*\(JSON\)/i });
    await expect(exportButton).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      exportButton.click(),
    ]);

    expect(download.suggestedFilename()).toMatch(/\.json$/i);

    const tempBackupPath = path.join(os.tmpdir(), `test-backup-${Date.now()}.json`);
    await download.saveAs(tempBackupPath);

    try {
      const fileContent = fs.readFileSync(tempBackupPath, 'utf-8');
      const backupData = JSON.parse(fileContent);

      expect(backupData).toHaveProperty('version');
      expect(backupData).toHaveProperty('exportedAt');
      expect(backupData).toHaveProperty('data');
      expect(backupData).not.toHaveProperty('expenses');
      expect(backupData).not.toHaveProperty('incomes');
      expect(backupData).not.toHaveProperty('rewards');
      expect(backupData).not.toHaveProperty('categories');

      expect(backupData.data).toHaveProperty('expenses');
      expect(backupData.data).toHaveProperty('incomes');
      expect(backupData.data).toHaveProperty('rewards');
      expect(backupData.data).toHaveProperty('categories');
      expect(Array.isArray(backupData.data.expenses)).toBe(true);
      expect(Array.isArray(backupData.data.incomes)).toBe(true);
      expect(Array.isArray(backupData.data.rewards)).toBe(true);
      expect(Array.isArray(backupData.data.categories)).toBe(true);
      expect(backupData.data.expenses.length).toBeGreaterThanOrEqual(2);
      expect(backupData.data.incomes.length).toBeGreaterThanOrEqual(2);

      const fileInput = page.locator('#backup-file-input');
      const previewDialog = page.getByTestId('backup-import-dialog');

      await fileInput.setInputFiles(tempBackupPath);
      await expect(previewDialog).toBeVisible({ timeout: 5000 });
      await expect(previewDialog.getByTestId('backup-preview-empty-notice')).toBeVisible();
      await expect(previewDialog.locator('#btn-confirm-backup-import')).toBeDisabled();
      await previewDialog.locator('#btn-cancel-backup-import').click();
      await expect(previewDialog).toBeHidden();

      await page.locator('#btn-clear-all-data').click();
      await page.locator('#btn-confirm-clear-1').click();
      await page.locator('#btn-confirm-clear-2').click();
      await expect(page.locator('#clear-success-message')).toBeVisible({ timeout: 5000 });

      await fileInput.setInputFiles(tempBackupPath);
      await expect(previewDialog).toBeVisible({ timeout: 5000 });
      await expect(previewDialog.getByTestId('backup-preview-expenses')).toContainText('支出記錄（將新增 2 筆）');
      await expect(previewDialog.getByTestId('backup-preview-incomes')).toContainText('收入記錄（將新增 2 筆）');
      await expect(previewDialog.locator('#btn-confirm-backup-import')).toBeEnabled();
      await previewDialog.locator('#btn-confirm-backup-import').click();
      await expect(previewDialog).toBeHidden({ timeout: 5000 });

      const successBanner = page.locator('#backup-status-message');
      await expect(successBanner).toBeVisible({ timeout: 5000 });
      await expect(successBanner).toContainText(/匯入成功！已加入/);
      await expect(successBanner).toContainText(/支出\s*2\s*筆/);
      await expect(successBanner).toContainText(/收入\s*2\s*筆/);

      // 9. 重新載入頁面，驗證 IndexedDB 資料持久性與完整性
      await page.reload();

      const reportTab = page.getByRole('navigation').getByRole('tab', { name: /報表/i });
      await reportTab.click();

      await expect(page.getByTestId('summary-expense-card')).toContainText('4.0%');
      await expect(page.getByTestId('summary-income-card')).toContainText('100.0%');
      await expect(page.getByTestId('summary-balance-card')).toContainText('96.0%');

      await page.getByRole('group', { name: '摘要顯示單位' }).getByRole('button', { name: '金額' }).click();

      await expect(page.getByText(/總進帳/i)).toBeVisible();
      await expect(page.getByText(/82,?000/)).toBeVisible();
      await expect(page.getByText(/總支出/i)).toBeVisible();
      await expect(page.getByText(/3,?313/)).toBeVisible();
      await expect(page.getByText(/當[期月]結餘|結餘/i)).toBeVisible();
      await expect(page.getByText(/78,?687/)).toBeVisible();

      const navTransaction = page.getByRole('navigation').getByRole('tab', { name: /記帳/i });
      if (await navTransaction.isVisible()) {
        await navTransaction.click();
      }
      const merchantInput = page.locator('#merchant-input');
      await merchantInput.fill('全家便利商店');
      const selectItemButton = page.locator('.btn-select-item').first();
      await selectItemButton.click();
      const itemOption = page.getByRole('dialog').getByRole('button', { name: /美式咖啡/ });
      await expect(itemOption).toBeVisible();
    } finally {
      if (fs.existsSync(tempBackupPath)) {
        fs.unlinkSync(tempBackupPath);
      }
    }
  });
});
