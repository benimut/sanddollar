import { test, expect } from '@playwright/test';

/**
 * Cloudflare D1 行情局部同步、市場行情圖表、持倉走勢跳轉與 Prefer 追蹤標的（複選）E2E 驗收
 */
test.describe('市場行情備份與圖表表格 E2E 驗收', () => {
  test('開 App 最小化同步、持倉跳轉走勢與買賣標記、Prefer 複選與離線圖表切換', async ({ page }) => {
    let syncStatusCalls = 0;
    let backupCalls = 0;

    const mockStatus = {
      trackedUpdatedAt: '2026-11-10T07:00:00Z',
      pricesUpdatedAt: '2026-11-10T07:05:00Z',
      fxUpdatedAt: '2026-11-10T07:06:00Z',
      trackedCount: 2,
      pricesCount: 4,
      fxCount: 1,
    };

    await page.route('**/api/market/**', async (route) => {
      const url = new URL(route.request().url());
      const pathname = url.pathname.replace(/\/+$/, '');

      if (pathname === '/api/market/symbols') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            items: [
              { symbol: '0050', name: '元大台灣50', assetType: 'tw_etf', market: 'TWSE' },
              { symbol: '2330', name: '台積電', assetType: 'tw_stock', market: 'TWSE' },
              { symbol: 'VOO', name: 'Vanguard S&P 500 ETF', assetType: 'us_etf' },
            ],
            updatedAt: '2026-11-10T07:00:00Z',
          }),
        });
      }

      if (pathname === '/api/market/intraday') {
        const sym = url.searchParams.get('symbol') || '0050';
        const interval = url.searchParams.get('interval') || '5m';
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            symbol: sym,
            assetName: sym === '0050' ? '元大台灣50' : sym,
            currency: sym === 'VOO' ? 'USD' : 'TWD',
            interval,
            timezone: 'Asia/Taipei',
            asOfDate: '2026-11-10',
            latestPrice: 199,
            previousClose: 198,
            changeAmount: 1,
            changePercent: 0.51,
            marketState: 'REGULAR',
            source: 'Yahoo Finance',
            points: [
              { timestamp: 1700000000, timeLabel: '09:05', price: 198.5 },
              { timestamp: 1700000300, timeLabel: '09:10', price: 199 },
            ],
            cachedAt: '2026-11-10T01:10:00Z',
          }),
        });
      }

      if (pathname === '/api/market/sync-status') {
        syncStatusCalls += 1;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(mockStatus),
        });
      }

      if (pathname === '/api/market/backup') {
        backupCalls += 1;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            trackedAssets: [
              {
                symbol: '0050',
                assetName: '元大台灣50',
                assetType: 'tw_etf',
                currency: 'TWD',
                providerHint: 'auto',
                lastSource: 'TWSE',
                isActive: true,
                lastFetchedDate: '2026-11-10',
                lastError: null,
                updatedAt: '2026-11-10T07:00:00Z',
              },
              {
                symbol: 'VOO',
                assetName: 'Vanguard S&P 500',
                assetType: 'us_etf',
                currency: 'USD',
                providerHint: 'auto',
                lastSource: 'Yahoo Finance',
                isActive: true,
                lastFetchedDate: '2026-11-10',
                lastError: null,
                updatedAt: '2026-11-10T22:30:00Z',
              },
            ],
            prices: [
              { symbol: '0050', date: '2026-11-01', price: 180, currency: 'TWD', source: 'TWSE', updatedAt: '2026-11-01T07:00:00Z' },
              { symbol: '0050', date: '2026-11-10', price: 198, currency: 'TWD', source: 'TWSE', updatedAt: '2026-11-10T07:05:00Z' },
              { symbol: 'VOO', date: '2026-11-01', price: 500, currency: 'USD', source: 'Yahoo Finance', updatedAt: '2026-11-01T22:30:00Z' },
              { symbol: 'VOO', date: '2026-11-10', price: 525, currency: 'USD', source: 'Yahoo Finance', updatedAt: '2026-11-10T22:30:00Z' },
            ],
            fx: [
              { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-11-10', rate: 32.5, source: 'FX', updatedAt: '2026-11-10T07:06:00Z' },
            ],
            status: mockStatus,
          }),
        });
      }

      if (pathname === '/api/market/history') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ prices: [], fx: [] }),
        });
      }

      return route.fulfill({ status: 404, body: '{}' });
    });

    // 1. 首次開啟 App：應呼叫 sync-status 並完成一次備份同步
    await page.goto('/?mode=investment');
    await expect.poll(() => syncStatusCalls).toBe(1);
    await expect.poll(() => backupCalls).toBe(1);

    // 2. 重新整理頁面：因資料一致，只應呼叫 sync-status，不應再呼叫 backup
    await page.reload();
    await expect.poll(() => syncStatusCalls).toBe(2);
    expect(backupCalls).toBe(1);
    await page.getByRole('button', { name: /投資/ }).click();

    // 3. 改由「管理」頁建立帳戶與買入 0050，驗證持倉頁點擊「📈 走勢」跳轉圖表
    await page.getByRole('tab', { name: /管理/ }).click();
    await page.getByTestId('btn-open-add-account').click();
    await page.getByTestId('input-account-name').fill('主帳戶');
    await page.getByTestId('input-account-capital').fill('500000');
    await page.getByTestId('input-account-date').fill('2026-10-01');
    await page.getByTestId('btn-submit-account').click();
    await expect(page.locator('[data-testid^="account-item-"]').filter({ hasText: '主帳戶' })).toBeVisible();

    await page.getByRole('tab', { name: /紀錄/ }).click();
    await page.locator('input[name="date"]').fill('2026-11-01');
    await page.locator('select[name="assetType"]').selectOption('tw_etf');
    await expect(page.locator('input[name="assetName"]')).toHaveCount(0);
    await page.locator('input[name="symbol"]').fill('0050');
    await expect(page.getByTestId('resolved-asset-name')).toContainText('元大台灣50');
    await page.locator('input[name="quantity"]').fill('1000');
    await page.locator('input[name="unitPrice"]').fill('180');
    await page.locator('input[name="fee"]').fill('255');
    await page.getByRole('button', { name: '確認買入' }).click();

    await page.getByRole('tab', { name: /持倉/ }).click();
    await page.getByTestId('btn-holding-chart-0050').click();

    // 應自動切換至報表的「行情報表」單一標的走勢，並顯示買入標記與明細表
    await expect(page.getByTestId('market-price-explorer')).toBeVisible();
    await expect(page.getByTestId('market-price-explorer')).toContainText('行情報表');
    await expect(page.getByTestId('trade-markers-legend')).toContainText('買入 1 日');
    await expect(page.getByTestId('single-price-table')).toContainText('180,255');

    // 4. 切至「⚙️ 管理」於投資標的管理複選偏好標的（公開行情追蹤清單不再有偏好星號）
    await page.getByRole('tab', { name: /管理/ }).click();
    await page.getByTestId('btn-prefer-symbol-0050').click();
    await expect(page.locator('[data-testid^="btn-prefer-tracked-"]')).toHaveCount(0);

    // 5. 從底部導覽進入「📊 報表」→「行情報表」，確認預設不預選標的且無額外 backup 呼叫
    const backupBeforeChart = backupCalls;
    await page.getByRole('tab', { name: /報表/ }).click();
    await page.getByTestId('report-subtab-market').click();
    await expect(page.getByTestId('single-empty-prompt')).toBeVisible();

    await page.getByTestId('market-mode-multi').click();
    await expect(page.getByTestId('btn-apply-preferred-targets')).toHaveCount(0);
    await page.getByTestId('multi-quick-chips').getByRole('button', { name: /0050/ }).click();
    await expect(page.getByTestId('multi-target-chip-0050')).toBeVisible();
    await expect(page.getByTestId('multi-price-table')).toContainText('0050');
    expect(backupCalls).toBe(backupBeforeChart);
  });
});
