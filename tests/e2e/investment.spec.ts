import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { test, expect, type BrowserContext, type Page } from '@playwright/test';

/**
 * Sand Dollar 投資模組端對端完整驗收測試（Wave 3）
 *
 * 涵蓋流程：
 * 1. 雙模式切換與持倉空狀態引導
 * 2. 建立兩個投資帳戶（設定新台幣起始資金）
 * 3. 資金異動（入金同步日常支出）與嚴格分類不預設防呆驗證
 * 4. 帳戶內換匯（TWD -> USD）與買入負餘額提醒（允許確認買入）
 * 5. 多批買入台美股、同步模擬公開行情與手動改價重算
 * 6. 個別辨認賣出與明細頁面批次重配（FIFO / Manual 切換）
 * 7. 標準 CSV 匯入精靈、公開行情追蹤清單互動（無手動新增入口）與獨立 JSON 備份合併預覽
 * 8. 投資六大報表檢視（總覽/XIRR、日線/圓餅 4 維度/柱狀月季年、區間快選、標的批次展開）
 * 9. 切回日常模式驗證跨帳本同步紀錄與零干擾隔離性
 */

test.describe.configure({ mode: 'serial' });

interface MockTrackedItem {
  symbol: string;
  assetName: string;
  assetType: string;
  currency: string;
  providerHint: 'auto' | 'manual_only';
  lastSource: string;
  isActive: boolean;
  lastFetchedDate: string | null;
  lastError: string | null;
  updatedAt: string;
}

/** 取得今日 YYYY-MM-DD 字串 */
function getTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

test.describe('Sand Dollar 投資模組端對端驗收流程 (Investment E2E)', () => {
  let context: BrowserContext;
  let page: Page;
  const todayStr = getTodayIso();

  /** 記憶體內模擬公開行情追蹤清單與報價表 */
  const trackedAssets = new Map<string, MockTrackedItem>();
  const patchCalls: Array<{ symbol: string; body: Record<string, unknown> }> = [];

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();

    // 攔截所有 /api/market/** 請求，提供穩定可預期之模擬公開行情與追蹤清單回應
    await context.route('**/api/market/**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const pathname = url.pathname.replace(/\/+$/, '');
      const method = req.method().toUpperCase();

      // 0. GET /api/market/symbols（KV 公開代號-名稱對照表）
      if (pathname === '/api/market/symbols' && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({
            items: [
              { symbol: '0050', name: '元大台灣50', assetType: 'tw_etf', market: 'TWSE' },
              { symbol: '2330', name: '台積電', assetType: 'tw_stock', market: 'TWSE' },
              { symbol: 'VOO', name: 'Vanguard S&P 500 ETF', assetType: 'us_etf' },
            ],
            updatedAt: new Date().toISOString(),
          }),
        });
        return;
      }

      // 0.1 GET /api/market/intraday（盤中 1D 分時走勢）
      if (pathname === '/api/market/intraday' && method === 'GET') {
        const sym = url.searchParams.get('symbol') || '2330';
        const interval = url.searchParams.get('interval') || '5m';
        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({
            symbol: sym,
            assetName: sym === '2330' ? '台積電' : sym,
            currency: sym === 'VOO' ? 'USD' : 'TWD',
            interval,
            timezone: 'Asia/Taipei',
            asOfDate: todayStr,
            latestPrice: sym === '2330' ? 925 : 532,
            previousClose: sym === '2330' ? 920 : 530,
            changeAmount: sym === '2330' ? 5 : 2,
            changePercent: 0.54,
            marketState: 'REGULAR',
            source: 'Yahoo Finance',
            points: [
              { timestamp: 1700000000, timeLabel: '09:05', price: sym === '2330' ? 921 : 531 },
              { timestamp: 1700000300, timeLabel: '09:10', price: sym === '2330' ? 925 : 532 },
            ],
            cachedAt: new Date().toISOString(),
          }),
        });
        return;
      }

      // 1. POST /api/market/quotes
      if (pathname === '/api/market/quotes' && method === 'POST') {
        const body = JSON.parse(req.postData() || '{}') as {
          assets?: Array<{
            symbol: string;
            assetName?: string;
            assetType?: string;
            currency?: string;
          }>;
          currencies?: string[];
        };

        const mockPriceTable: Record<string, { price: number; source: string; currency: string }> = {
          '2330': { price: 920, source: 'TWSE', currency: 'TWD' },
          '0050': { price: 185, source: 'TWSE', currency: 'TWD' },
          VOO: { price: 530, source: 'Yahoo Finance', currency: 'USD' },
        };

        const prices: Array<{
          symbol: string;
          date: string;
          price: number;
          currency: string;
          source: string;
        }> = [];
        const fx: Array<{
          baseCurrency: string;
          quoteCurrency: string;
          date: string;
          rate: number;
          source: string;
        }> = [];

        for (const asset of body.assets ?? []) {
          const sym = asset.symbol;
          const preset = mockPriceTable[sym] ?? {
            price: 100,
            source: asset.assetType?.startsWith('us_') ? 'Yahoo Finance' : 'TWSE',
            currency: asset.currency || 'TWD',
          };

          if (!trackedAssets.has(sym)) {
            trackedAssets.set(sym, {
              symbol: sym,
              assetName: asset.assetName || sym,
              assetType: asset.assetType || 'tw_stock',
              currency: asset.currency || preset.currency,
              providerHint: 'auto',
              lastSource: preset.source,
              isActive: true,
              lastFetchedDate: todayStr,
              lastError: null,
              updatedAt: new Date().toISOString(),
            });
          }

          const tracked = trackedAssets.get(sym)!;
          if (tracked.isActive && tracked.providerHint !== 'manual_only') {
            prices.push({
              symbol: sym,
              date: todayStr,
              price: preset.price,
              currency: tracked.currency,
              source: preset.source,
            });
          }
        }

        for (const cur of body.currencies ?? []) {
          if (cur === 'USD') {
            fx.push({
              baseCurrency: 'USD',
              quoteCurrency: 'TWD',
              date: todayStr,
              rate: 32.5,
              source: 'EXR',
            });
          }
        }

        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ prices, fx, errors: [] }),
        });
        return;
      }

      // 2. POST /api/market/history
      if (pathname === '/api/market/history' && method === 'POST') {
        const body = JSON.parse(req.postData() || '{}') as {
          symbols?: string[];
          currencies?: string[];
        };
        const prices = (body.symbols ?? []).map((sym) => ({
          symbol: sym,
          date: '2026-01-25',
          price: sym === 'VOO' ? 515 : sym === '0050' ? 182 : 900,
          currency: sym === 'VOO' ? 'USD' : 'TWD',
          source: sym === 'VOO' ? 'Yahoo Finance' : 'TWSE',
        }));
        const fx = (body.currencies ?? []).includes('USD')
          ? [
              {
                baseCurrency: 'USD',
                quoteCurrency: 'TWD',
                date: '2026-01-25',
                rate: 32.2,
                source: 'EXR',
              },
            ]
          : [];

        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ prices, fx }),
        });
        return;
      }

      // 3. GET /api/market/tracked
      if (pathname === '/api/market/tracked' && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ items: Array.from(trackedAssets.values()) }),
        });
        return;
      }

      // 4. POST /api/market/tracked（明確阻擋手動新增）
      if (pathname === '/api/market/tracked' && method === 'POST') {
        await route.fulfill({
          status: 405,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ error: '不允許手動新增追蹤標的' }),
        });
        return;
      }

      // 5. PATCH /api/market/tracked/:symbol
      if (pathname.startsWith('/api/market/tracked/') && method === 'PATCH') {
        const symbol = decodeURIComponent(pathname.slice('/api/market/tracked/'.length));
        const body = JSON.parse(req.postData() || '{}') as {
          isActive?: boolean;
          providerHint?: 'auto' | 'manual_only';
        };
        patchCalls.push({ symbol, body });

        const existing = trackedAssets.get(symbol);
        if (!existing) {
          await route.fulfill({
            status: 404,
            contentType: 'application/json; charset=utf-8',
            body: JSON.stringify({ error: `找不到追蹤標的：${symbol}` }),
          });
          return;
        }

        const updated: MockTrackedItem = {
          ...existing,
          ...(typeof body.isActive === 'boolean' ? { isActive: body.isActive } : {}),
          ...(body.providerHint ? { providerHint: body.providerHint } : {}),
          updatedAt: new Date().toISOString(),
        };
        trackedAssets.set(symbol, updated);

        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ item: updated }),
        });
        return;
      }

      // 6. GET /api/market/sync-status（行情同步狀態檢查）
      if (pathname === '/api/market/sync-status' && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({
            trackedUpdatedAt: null,
            pricesUpdatedAt: null,
            fxUpdatedAt: null,
            trackedCount: 0,
            pricesCount: 0,
            fxCount: 0,
          }),
        });
        return;
      }

      // 7. GET /api/market/backup（雲端行情備份下載）
      if (pathname === '/api/market/backup' && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({
            trackedAssets: [],
            prices: [],
            fx: [],
            status: {
              trackedUpdatedAt: null,
              pricesUpdatedAt: null,
              fxUpdatedAt: null,
              trackedCount: 0,
              pricesCount: 0,
              fxCount: 0,
            },
          }),
        });
        return;
      }

      await route.fulfill({
        status: 404,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: '未定義的測試行情端點' }),
      });
    });

    page = await context.newPage();
    await page.goto('/');
  });

  test.afterAll(async () => {
    if (page) {
      await page.close();
    }
    if (context) {
      await context.close();
    }
  });

  /** 切換至投資導覽列指定分頁 */
  async function goToInvestmentTab(tabPattern: RegExp) {
    const nav = page.getByRole('navigation', { name: '投資導覽' });
    await nav.getByRole('tab', { name: tabPattern }).click();
  }

  /** 切換至日常導覽列指定分頁 */
  async function goToDailyTab(tabPattern: RegExp) {
    const nav = page.getByRole('navigation', { name: '主要導覽' });
    await nav.getByRole('tab', { name: tabPattern }).click();
  }

  test('1. 雙模式切換與持倉空狀態引導', async () => {
    // 預設應為日常模式
    const dailyModeBtn = page.getByRole('button', { name: /日常/ });
    const investModeBtn = page.getByRole('button', { name: /投資/ });
    await expect(dailyModeBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('navigation', { name: '主要導覽' })).toBeVisible();

    // 切換至投資模式
    await investModeBtn.click();
    await expect(investModeBtn).toHaveAttribute('aria-pressed', 'true');

    // 底部應顯示 5 個投資導覽分頁，且預設選中「💼 持倉」
    const investNav = page.getByRole('navigation', { name: '投資導覽' });
    await expect(investNav).toBeVisible();
    await expect(investNav.getByRole('tab', { name: /持倉/ })).toHaveAttribute('aria-selected', 'true');
    await expect(investNav.getByRole('tab', { name: /明細/ })).toBeVisible();
    await expect(investNav.getByRole('tab', { name: /紀錄/ })).toBeVisible();
    await expect(investNav.getByRole('tab', { name: /報表/ })).toBeVisible();
    await expect(investNav.getByRole('tab', { name: /管理/ })).toBeVisible();

    // 無帳戶時只顯示「尚未建立帳戶」，不再渲染 2 步驟引導按鈕
    await expect(page.getByText('尚未建立帳戶')).toBeVisible();
    await expect(page.getByRole('button', { name: /新增投資帳戶/ })).toHaveCount(0);
  });

  test('2. 透過管理頁建立投資帳戶並設定新台幣起始資金', async () => {
    // 改由「⚙️ 管理」建立第一個帳戶：「永豐台股」，起始資金 100000
    await goToInvestmentTab(/管理/);
    await page.getByTestId('btn-open-add-account').click();
    await page.getByTestId('input-account-name').fill('永豐台股');
    await page.getByTestId('input-account-capital').fill('100000');
    await page.getByTestId('input-account-date').fill('2026-01-01');
    await page.getByTestId('btn-submit-account').click();
    await expect(page.locator('[data-testid^="account-item-"]').filter({ hasText: '永豐台股' })).toBeVisible();

    // 建立第二個帳戶：「複委託美股」，起始資金 200000
    await page.getByTestId('btn-open-add-account').click();
    await page.getByTestId('input-account-name').fill('複委託美股');
    await page.getByTestId('input-account-capital').fill('200000');
    await page.getByTestId('input-account-date').fill('2026-01-01');
    await page.getByTestId('btn-submit-account').click();
    await expect(page.locator('[data-testid^="account-item-"]').filter({ hasText: '複委託美股' })).toBeVisible();

    // 切回「💼 持倉」確認帳戶下拉選單包含兩個帳戶，且全部帳戶合計可用現金為 NT$ 300,000
    await goToInvestmentTab(/持倉/);
    const summaryCard = page.getByTestId('portfolio-summary-card');
    await expect(summaryCard).toBeVisible();
    const accountSelect = page.getByLabel('選擇投資帳戶');
    await expect(accountSelect).toContainText('永豐台股');
    await expect(accountSelect).toContainText('複委託美股');
    await accountSelect.selectOption('all');
    await expect(summaryCard).toContainText('300,000');
  });

  test('3. 資金異動（入金同步日常支出）與嚴格分類不預設驗證', async () => {
    // 先於日常模式設定建立支出分類「投資理財」與支付方式「銀行轉帳」
    await page.getByRole('button', { name: /日常/ }).click();
    await goToDailyTab(/設定/);

    await page.locator('#tab-category-expense').click();
    await page.locator('#input-category-name').fill('投資理財');
    await page.locator('#btn-add-category').click();
    await expect(page.locator('#category-list')).toContainText('投資理財');

    await page.locator('#input-payment-method-name').fill('銀行轉帳');
    await page.locator('#btn-add-payment-method').click();
    await expect(page.getByText('銀行轉帳').first()).toBeVisible();

    // 切回投資模式並前往「✍️ 紀錄」
    await page.getByRole('button', { name: /投資/ }).click();
    await goToInvestmentTab(/紀錄/);

    // 切換至「資金異動」->「入金」
    await page.getByRole('tablist', { name: '投資記帳類型' }).getByRole('tab', { name: '資金異動' }).click();
    await page.getByRole('button', { name: '入金', exact: true }).click();

    // 選擇「永豐台股」、日期 2026-01-05、入金 50000 (TWD)
    await page.locator('select[name="accountId"]').selectOption({ label: '永豐台股' });
    await page.locator('input[name="date"]').fill('2026-01-05');
    await page.locator('input[name="amount"]').fill('50000');

    // 開啟「同步寫入日常支出帳本」
    const syncCheckbox = page.getByLabel(/同步寫入日常支出帳本/);
    await syncCheckbox.check();

    // 驗證比照日常自動帶入預設分類與支付方式，且切至新增未確認時送出按鈕被鎖定
    const dailyCategorySelect = page.locator('select[name="dailyCategory"]');
    const dailyPaymentSelect = page.locator('select[name="dailyPaymentMethod"]');
    const submitBtn = page.getByRole('button', { name: /確認儲存/ });
    await expect(dailyCategorySelect).not.toHaveValue('');
    await expect(dailyPaymentSelect).not.toHaveValue('');

    await dailyCategorySelect.selectOption('__add_new__');
    await expect(page.getByText(/請選擇或新增日常分類/)).toBeVisible();
    await expect(submitBtn).toBeDisabled();

    // 選取分類「投資理財」與支付方式「銀行轉帳」後送出
    await dailyCategorySelect.selectOption('投資理財');
    await dailyPaymentSelect.selectOption('銀行轉帳');
    await expect(submitBtn).toBeEnabled();
    await submitBtn.click();

    // 驗證寫入成功（回持倉或保留頁籤後確認永豐台股總現金增至 150,000）
    await goToInvestmentTab(/持倉/);
    await page.getByLabel('選擇投資帳戶').selectOption({ label: '永豐台股' });
    await expect(page.getByTestId('portfolio-summary-card')).toContainText('150,000');
  });

  test('4. 帳戶內換匯（TWD -> USD）與買入負餘額提醒但仍可確認買入', async () => {
    await goToInvestmentTab(/紀錄/);
    await page.getByRole('tablist', { name: '投資記帳類型' }).getByRole('tab', { name: '資金異動' }).click();
    await page.getByRole('button', { name: '換匯', exact: true }).click();

    // 對「複委託美股」換匯 160000 TWD -> 5000 USD
    await page.locator('select[name="accountId"]').selectOption({ label: '複委託美股' });
    await page.locator('input[name="date"]').fill('2026-01-06');
    await page.locator('select[name="fromCurrency"]').selectOption('TWD');
    await page.locator('select[name="toCurrency"]').selectOption('USD');
    await page.locator('input[name="fromAmount"]').fill('160000');
    await page.locator('input[name="toAmount"]').fill('5000');
    await page.locator('input[name="fee"]').fill('0');
    await page.getByRole('button', { name: /確認儲存/ }).click();

    // 切換至「買賣交易」測試超過可用餘額買入
    await goToInvestmentTab(/紀錄/);
    await page.getByRole('tablist', { name: '投資記帳類型' }).getByRole('tab', { name: '買賣交易' }).click();
    await page.getByRole('button', { name: '買入', exact: true }).click();

    await page.locator('select[name="accountId"]').selectOption({ label: '永豐台股' });
    await page.locator('input[name="date"]').fill('2026-01-10');
    await page.locator('input[name="symbol"]').fill('2330');
    await page.locator('input[name="quantity"]').fill('250');
    await page.locator('input[name="unitPrice"]').fill('800');

    // 永豐台股可用 TWD 為 150,000，買入 200,000 應顯示負餘額提醒，但不鎖定確認買入按鈕
    await expect(page.getByText(/負餘額|尚缺\s*TWD\s*50,000|缺口.*50,000/)).toBeVisible();
    const confirmBuyBtn = page.getByRole('button', { name: '確認買入' });
    await expect(confirmBuyBtn).toBeEnabled();

    // 確認送出後，前往持倉檢核永豐台股可用現金呈現負餘額 -50,000
    await confirmBuyBtn.click();
    await goToInvestmentTab(/持倉/);
    await page.getByLabel('選擇投資帳戶').selectOption({ label: '永豐台股' });
    await expect(page.getByTestId('portfolio-summary-card')).toContainText('-50,000');

    // 清理該筆負現金測試買單，保持後續測試 5~8 之永豐台股初始基準為 150,000
    await goToInvestmentTab(/明細/);
    await page.getByRole('group', { name: '時間區間快選' }).getByRole('button', { name: '全部', exact: true }).click();
    const testBuyItem = page.locator('li[data-event-type="buy"]').filter({ hasText: '2330' }).first();
    await expect(testBuyItem).toBeVisible();
    await testBuyItem.getByRole('button', { name: '刪除' }).click();
    const deleteDialog = page.getByTestId('delete-confirm-dialog');
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByRole('button', { name: '確認刪除' }).click();
    await expect(deleteDialog).toBeHidden();
  });

  test('5. 買入多批台美股、同步公開行情與手動改價重算', async () => {
    // 確保在「✍️ 紀錄」->「買賣交易」->「買入」
    await goToInvestmentTab(/紀錄/);
    await page.getByRole('tablist', { name: '投資記帳類型' }).getByRole('tab', { name: '買賣交易' }).click();
    await page.getByRole('button', { name: '買入', exact: true }).click();

    // 第一批買入台積電 2330：2026-01-10 100 股 @ 600（總扣款 60,000）
    await page.locator('select[name="accountId"]').selectOption({ label: '永豐台股' });
    await page.locator('input[name="date"]').fill('2026-01-10');
    await page.locator('select[name="assetType"]').selectOption('tw_stock');
    await expect(page.locator('input[name="assetName"]')).toHaveCount(0);
    await page.locator('input[name="symbol"]').fill('2330');
    await expect(page.getByTestId('resolved-asset-name')).toContainText('台積電');
    await page.locator('input[name="quantity"]').fill('100');
    await page.locator('input[name="unitPrice"]').fill('600');
    await page.locator('input[name="fee"]').fill('0');
    await page.getByRole('button', { name: '確認買入' }).click();

    // 第二批買入台積電 2330：2026-01-20 100 股 @ 700（總扣款 70,000，合計 130,000 <= 150,000）
    await goToInvestmentTab(/紀錄/);
    await page.getByRole('tablist', { name: '投資記帳類型' }).getByRole('tab', { name: '買賣交易' }).click();
    await page.getByRole('button', { name: '買入', exact: true }).click();
    await page.locator('select[name="accountId"]').selectOption({ label: '永豐台股' });
    await page.locator('input[name="date"]').fill('2026-01-20');
    await page.locator('select[name="assetType"]').selectOption('tw_stock');
    await page.locator('input[name="symbol"]').fill('2330');
    await expect(page.getByTestId('resolved-asset-name')).toContainText('台積電');
    await page.locator('input[name="quantity"]').fill('100');
    await page.locator('input[name="unitPrice"]').fill('700');
    await page.locator('input[name="fee"]').fill('0');
    await page.getByRole('button', { name: '確認買入' }).click();

    // 在「複委託美股」買入 VOO：2026-01-22 5 股 @ 500 USD（總扣款 2,500 USD）
    await goToInvestmentTab(/紀錄/);
    await page.getByRole('tablist', { name: '投資記帳類型' }).getByRole('tab', { name: '買賣交易' }).click();
    await page.getByRole('button', { name: '買入', exact: true }).click();
    await page.locator('select[name="accountId"]').selectOption({ label: '複委託美股' });
    await page.locator('input[name="date"]').fill('2026-01-22');
    await page.locator('select[name="assetType"]').selectOption('us_etf');
    await expect(page.locator('select[name="currency"]')).toHaveValue('USD');
    await page.locator('input[name="symbol"]').fill('VOO');
    await expect(page.getByTestId('resolved-asset-name')).toContainText('Vanguard S&P 500 ETF');
    await page.locator('input[name="quantity"]').fill('5');
    await page.locator('input[name="unitPrice"]').fill('500');
    await page.locator('input[name="fee"]').fill('0');
    await page.getByRole('button', { name: '確認買入' }).click();

    // 前往「💼 持倉」，切換全部帳戶並點擊同步最新報價
    await goToInvestmentTab(/持倉/);
    await page.getByLabel('選擇投資帳戶').selectOption('all');
    await page.getByRole('button', { name: /同步最新報價/ }).click();

    // 驗證由 mock /api/market/quotes 回傳之價格與來源已寫入持倉畫面
    const tsmcCard = page.locator('article').filter({ hasText: '2330' }).first();
    const vooCard = page.locator('article').filter({ hasText: 'VOO' }).first();
    await expect(tsmcCard).toContainText('920');
    await expect(tsmcCard).toContainText('TWSE');
    await expect(vooCard).toContainText('530');
    await expect(vooCard).toContainText('Yahoo Finance');

    // 點擊 2330 卡片之「手動修改市價」，手動修改為 950 並確認重算
    await tsmcCard.getByRole('button', { name: /手動修改市價/ }).click();
    const priceDialog = page.getByTestId('manual-price-dialog');
    await expect(priceDialog).toBeVisible();
    await priceDialog.locator('#manual-price-value').fill('950');
    await priceDialog.getByRole('button', { name: '儲存' }).click();
    await expect(priceDialog).toBeHidden();

    // 200 股 * 950 = 190,000；成本 130,000 -> 未實現損益 +60,000
    await expect(tsmcCard).toContainText('TWD 950');
    await expect(tsmcCard).toContainText('190,000');
    await expect(tsmcCard).toContainText('+TWD 60,000');
  });

  test('6. 個別辨認賣出與明細確認（無調整批次按鈕）', async () => {
    // 透過持倉卡片展開「交易紀錄 (2)」，點擊「賣出」進入賣出表單
    const tsmcCard = page.locator('article').filter({ hasText: '2330' }).first();
    await tsmcCard.getByRole('button', { name: /交易紀錄\s*\(2\)/ }).click();
    await tsmcCard.getByRole('button', { name: '賣出', exact: true }).click();

    // 確認進入「✍️ 紀錄」賣出模式並帶入 2330
    await expect(page.locator('input[name="symbol"]')).toHaveValue('2330');
    await page.locator('input[name="date"]').fill('2026-01-25');
    await page.locator('input[name="quantity"]').fill('50');
    await page.locator('input[name="unitPrice"]').fill('900');
    await page.locator('input[name="fee"]').fill('0');
    await page.locator('input[name="tax"]').fill('0');

    // 手動指定沖銷第二批（2026-01-20 買進 @ 700）50 股
    const lotInputs = page.locator('input[data-lot-buy-id]');
    await expect(lotInputs).toHaveCount(2);
    await lotInputs.nth(0).fill('0');
    await lotInputs.nth(1).fill('50');

    // 預估已實現損益 = 50 * (900 - 700) = +10,000
    await expect(page.getByText(/\+TWD\s*10,000/)).toBeVisible();
    await page.getByRole('button', { name: '確認賣出' }).click();

    // 前往「📋 明細」，點擊「全部」顯示 2026-01 交易
    await goToInvestmentTab(/明細/);
    await page.getByRole('group', { name: '時間區間快選' }).getByRole('button', { name: '全部', exact: true }).click();

    const sellItem = page.locator('li[data-event-type="sell"]').filter({ hasText: '2330' }).first();
    await expect(sellItem).toBeVisible();
    await expect(sellItem).toContainText('指定批次');
    await expect(sellItem).toContainText('+TWD 10,000');
    await expect(sellItem.getByRole('button', { name: '調整批次' })).toHaveCount(0);
  });

  test('7. 標準 CSV 匯入精靈、公開行情追蹤清單管理與獨立 JSON 備份合併預覽', async () => {
    await goToInvestmentTab(/管理/);

    // 1. 測試標準 CSV 匯入一筆 0050 買入交易
    const tempCsvPath = path.join(os.tmpdir(), `inv-e2e-import-${Date.now()}.csv`);
    const csvContent = [
      'date,type,currency,symbol,assetName,assetType,quantity,unitPrice,fee,tax,note',
      '2026-01-28,buy,TWD,0050,元大台灣50,tw_etf,100,180,0,0,CSV匯入測試',
    ].join('\n');
    fs.writeFileSync(tempCsvPath, `\uFEFF${csvContent}`, 'utf-8');

    const tempBackupPath = path.join(os.tmpdir(), `inv-e2e-backup-${Date.now()}.json`);

    try {
      await page.getByTestId('btn-open-import-wizard').click();
      const wizardDialog = page.locator('dialog').filter({ hasText: '匯入' }).first();
      await expect(wizardDialog).toBeVisible();

      // 步驟 1（格式預設 sand_dollar_csv）-> 下一步
      await page.getByTestId('wizard-next-step').click();
      // 步驟 2 選取永豐台股 -> 下一步
      const importAccountSelect = page.getByTestId('import-account-select');
      const targetAccountValue = await importAccountSelect.locator('option').evaluateAll((options) => {
        const matched = options.find((opt) => (opt.textContent ?? '').includes('永豐台股'));
        return matched ? (matched as HTMLOptionElement).value : '';
      });
      expect(targetAccountValue).toBeTruthy();
      await importAccountSelect.selectOption(targetAccountValue);
      await page.getByTestId('wizard-next-step').click();
      // 步驟 3 上傳 CSV 並確認寫入
      await page.getByTestId('import-csv-file-input').setInputFiles(tempCsvPath);
      await expect(page.getByTestId('btn-commit-import')).toBeEnabled();
      await page.getByTestId('btn-commit-import').click();
      await expect(page.getByTestId('import-commit-success')).toBeVisible();
      await page.getByRole('button', { name: '完成並關閉' }).click();

      // 2. 驗證公開行情追蹤清單管理（顯示來源、支援切換開關，且無手動新增代碼入口）
      const trackedSection = page.locator('section').filter({ hasText: /公開行情追蹤清單|追蹤清單/ }).first();
      await expect(trackedSection).toBeVisible();
      await expect(trackedSection).toContainText('2330');
      await expect(trackedSection).toContainText('TWSE');
      await expect(trackedSection).toContainText('VOO');
      await expect(trackedSection).toContainText('Yahoo Finance');
      // 嚴禁存在手動新增觀察代碼輸入框或按鈕
      await expect(trackedSection.getByRole('button', { name: /新增標的|加入追蹤|新增代碼/ })).toHaveCount(0);

      // 切換其中一筆追蹤狀態（確認觸發 PATCH /api/market/tracked/:symbol）
      const prevPatchCount = patchCalls.length;
      const toggleBtn = trackedSection.getByRole('button', { name: /停用|啟用|手動|自動/ }).first();
      await toggleBtn.click();
      await expect.poll(() => patchCalls.length).toBeGreaterThan(prevPatchCount);

      // 3. 匯出獨立投資 JSON 備份，驗證不含日常支出／收入欄位
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByTestId('btn-export-inv-backup').click(),
      ]);
      expect(download.suggestedFilename()).toMatch(/\.json$/i);
      await download.saveAs(tempBackupPath);

      const exportedJson = JSON.parse(fs.readFileSync(tempBackupPath, 'utf-8'));
      expect(exportedJson.data).toHaveProperty('accounts');
      expect(exportedJson.data).toHaveProperty('events');
      expect(exportedJson.data).not.toHaveProperty('expenses');
      expect(exportedJson.data).not.toHaveProperty('incomes');

      // 直接重複匯入：合併預覽應顯示預計新增 0 筆且確認按鈕停用
      const backupInput = page.getByTestId('input-import-inv-backup');
      const previewDialog = page.getByTestId('inv-backup-preview-dialog');
      await backupInput.setInputFiles(tempBackupPath);
      await expect(previewDialog).toBeVisible();
      await expect(previewDialog).toContainText('預計新增');
      await expect(previewDialog).toContainText('0 筆');
      await expect(page.getByTestId('btn-confirm-inv-backup-import')).toBeDisabled();
      await page.getByTestId('btn-cancel-inv-backup-import').click();
      await expect(previewDialog).toBeHidden();

      // 清空投資資料後重新匯入：驗證合併差異預覽新增筆數 > 0 並成功還原
      await page.getByTestId('btn-clear-inv-data').click();
      await page.getByTestId('btn-confirm-clear-inv-1').click();
      await page.getByTestId('btn-confirm-clear-inv-2').click();
      await expect(page.getByText(/已清空所有投資資料庫資料/)).toBeVisible();

      await backupInput.setInputFiles(tempBackupPath);
      await expect(previewDialog).toBeVisible();
      await expect(page.getByTestId('btn-confirm-inv-backup-import')).toBeEnabled();
      await page.getByTestId('btn-confirm-inv-backup-import').click();
      await expect(previewDialog).toBeHidden();
      await expect(page.getByText(/合併還原完成/)).toBeVisible();
    } finally {
      if (fs.existsSync(tempCsvPath)) fs.unlinkSync(tempCsvPath);
      if (fs.existsSync(tempBackupPath)) fs.unlinkSync(tempBackupPath);
    }
  });

  test('8. 投資六大報表檢視（總覽/XIRR、3 圖表、區間快選與批次明細展開）', async () => {
    await goToInvestmentTab(/報表/);

    // 驗證總覽卡片可見（移除年化報酬率/XIRR 與最大回撤）
    const overviewCard = page.getByTestId('inv-overview-card');
    await expect(overviewCard).toBeVisible();
    await expect(overviewCard).toContainText('當前總資產');
    await expect(overviewCard).toContainText('累積淨投入');
    await expect(overviewCard).not.toContainText('年化報酬率');
    await expect(overviewCard).not.toContainText('XIRR');

    // 驗證 3 個 Chart.js Canvas（日線、圓餅、柱狀）皆渲染
    const canvases = page.locator('canvas');
    await expect(canvases).toHaveCount(3);
    await expect(canvases.nth(0)).toBeVisible();
    await expect(canvases.nth(1)).toBeVisible();
    await expect(canvases.nth(2)).toBeVisible();

    // 切換資產配置圓餅圖 4 個維度：標的、類別、帳戶、幣別
    const pieGroup = page.getByRole('group', { name: '資產配置統計維度' });
    for (const dim of ['類別', '帳戶', '幣別', '標的']) {
      const btn = pieGroup.getByRole('button', { name: dim });
      await btn.click();
      await expect(btn).toHaveAttribute('aria-pressed', 'true');
    }

    // 切換損益長條圖 3 種粒度：月、季、年
    const barGroup = page.getByRole('group', { name: '損益長條圖時間粒度' });
    for (const bucket of ['季', '年', '月']) {
      const btn = barGroup.getByRole('button', { name: bucket });
      await btn.click();
      await expect(btn).toHaveAttribute('aria-pressed', 'true');
    }

    // 測試區間快選：「近 6 月」->「近 1 年」->「全部」
    await page.getByRole('button', { name: '近 6 月' }).click();
    await page.getByRole('button', { name: '近 1 年' }).click();
    await page.getByRole('button', { name: '全部' }).click();

    // 在「全部」區間下驗證標的排行與展開未沖銷批次明細
    const tsmcRow = page.getByTestId('ranking-row-2330');
    await expect(tsmcRow).toBeVisible();
    await tsmcRow.click();
    const tsmcLots = page.getByTestId('ranking-lots-2330');
    await expect(tsmcLots).toBeVisible();
    await expect(tsmcLots).toContainText('未賣出持倉明細');
  });

  test('9. 切回日常模式確認跨帳本同步紀錄存在且投資交易零干擾', async () => {
    // 點擊頂部「💰 日常」切回日常模式
    await page.getByRole('button', { name: /日常/ }).click();
    await expect(page.getByRole('navigation', { name: '主要導覽' })).toBeVisible();

    // 進入日常「📋 明細」，切換月份至 2026-01 驗證同步的 50,000 支出存在
    await goToDailyTab(/明細/);
    await page.locator('#list-month-selector').fill('2026-01');
    const syncedExpenseCard = page
      .getByTestId('transaction-card')
      .filter({ hasText: /50,000/ })
      .first();
    await expect(syncedExpenseCard).toBeVisible();

    // 點擊明細卡片開啟唯讀詳情彈窗，驗證分類「投資理財」與支付方式「銀行轉帳」
    await syncedExpenseCard.click();
    const detailModal = page.getByTestId('transaction-detail-modal');
    await expect(detailModal).toBeVisible();
    await expect(detailModal).toContainText('投資理財');
    await expect(detailModal).toContainText('銀行轉帳');
    await expect(detailModal).toContainText('50,000');
    await detailModal.getByRole('button', { name: '關閉', exact: true }).click();
    await expect(detailModal).toBeHidden();

    // 投資買賣標的不應出現在日常明細卡片中
    await expect(page.getByTestId('transaction-card').filter({ hasText: '2330' })).toHaveCount(0);
    await expect(page.getByTestId('transaction-card').filter({ hasText: 'VOO' })).toHaveCount(0);
    await expect(page.getByTestId('transaction-card').filter({ hasText: '0050' })).toHaveCount(0);

    // 進入日常「📊 報表」，切至 2026-01 並切換「金額」模式驗證總支出僅為 50000
    await goToDailyTab(/報表/);
    await page.locator('#summary-month-select').selectOption('2026-01');
    await page.getByRole('group', { name: '摘要顯示單位' }).getByRole('button', { name: '金額' }).click();
    await expect(page.getByTestId('summary-expense-card')).toContainText('50000');
  });
});
