/**
 * @file marketPriceExplorer.spec.ts
 * @description 市場行情與價格表 (MarketPriceExplorer)、持倉走勢跳轉與 Prefer 複選設定之元件行為驗證測試
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import {
  addInvestmentAccount,
  addInvestmentEvent,
  applyMarketFullBackup,
  clearAllInvestmentData,
  investmentDb,
} from '@/db/investmentDb';
import {
  INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY,
  useInvestmentPreferences,
} from '@/investment/composables/useInvestmentPreferences';
import MarketPriceExplorer from '@/components/investment/MarketPriceExplorer.vue';
import InvestmentSettingsView from '@/components/investment/InvestmentSettingsView.vue';
import InvestmentHoldingsView from '@/components/investment/InvestmentHoldingsView.vue';

function mountComponent(Component: any, props: Record<string, any> = {}) {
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

async function flushUi(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await nextTick();
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('市場行情圖表、持倉跳轉與 Prefer 複選設定', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    await clearAllInvestmentData(investmentDb);

    // 植入本機完整備份資料與一筆帳戶/買賣事件
    await applyMarketFullBackup(
      {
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
          { symbol: '0050', date: '2026-11-01', price: 180, currency: 'TWD', source: 'TWSE', updatedAt: 100 },
          { symbol: '0050', date: '2026-11-10', price: 198, currency: 'TWD', source: 'TWSE', updatedAt: 200 },
          { symbol: 'VOO', date: '2026-11-01', price: 500, currency: 'USD', source: 'Yahoo Finance', updatedAt: 100 },
          { symbol: 'VOO', date: '2026-11-10', price: 525, currency: 'USD', source: 'Yahoo Finance', updatedAt: 200 },
        ],
        fx: [
          { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-11-10', rate: 32.5, source: 'FX', updatedAt: 200 },
        ],
        metadata: {
          key: 'market_backup',
          trackedUpdatedAt: '2026-11-10T22:30:00Z',
          pricesUpdatedAt: '2026-11-10T22:30:00Z',
          fxUpdatedAt: '2026-11-10T22:30:00Z',
          trackedCount: 2,
          pricesCount: 4,
          fxCount: 1,
          lastCheckedAt: Date.now(),
          lastSyncedAt: Date.now(),
        },
      },
      investmentDb,
    );

    const accId = await addInvestmentAccount(
      {
        name: '台股帳戶',
        initialCapitalTwd: 500000,
        initialCapitalDate: '2026-10-01',
        createdAt: 1,
        updatedAt: 1,
      },
      investmentDb,
    );

    await addInvestmentEvent(
      {
        accountId: accId,
        date: '2026-11-01',
        type: 'buy',
        currency: 'TWD',
        symbol: '0050',
        assetName: '元大台灣50',
        assetType: 'tw_etf',
        quantity: 1000,
        unitPrice: 180,
        fee: 255,
        createdAt: 2,
        updatedAt: 2,
      },
      investmentDb,
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await clearAllInvestmentData(investmentDb);
  });

  it('MarketPriceExplorer 預設不預選任何標的，且全程不發送遠端 fetch 請求', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { container, cleanup } = mountComponent(MarketPriceExplorer);
    await flushUi();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="single-empty-prompt"]')).not.toBeNull();

    // 切換至多標的比較模式也應維持不預選
    const multiBtn = container.querySelector('[data-testid="market-mode-multi"]') as HTMLButtonElement;
    multiBtn.click();
    await flushUi();
    expect(container.querySelector('[data-testid="multi-empty-prompt"]')).not.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    cleanup();
  });

  it('MarketPriceExplorer 傳入 initialSymbol 時自動選取該標的並顯示價格表格與買賣標記', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { container, cleanup } = mountComponent(MarketPriceExplorer, {
      initialSymbol: '0050',
    });
    await flushUi();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="trade-markers-legend"]')?.textContent).toContain(
      '買入 1 日',
    );
    const tableText = container.querySelector('[data-testid="single-price-table"]')?.textContent || '';
    expect(tableText).toContain('2026-11-10');
    expect(tableText).toContain('198');
    // 買入實際金額 180255
    expect(tableText).toContain('180,255');

    cleanup();
  });

  it('設定頁應支援 Prefer 追蹤標的複選，且多標的模式可一鍵套用 Prefer 標的', async () => {
    const { container: settingsContainer, cleanup: cleanupSettings } =
      mountComponent(InvestmentSettingsView);
    await flushUi();

    const btn0050 = settingsContainer.querySelector(
      '[data-testid="btn-prefer-tracked-0050"]',
    ) as HTMLButtonElement;
    const btnVoo = settingsContainer.querySelector(
      '[data-testid="btn-prefer-tracked-VOO"]',
    ) as HTMLButtonElement;

    expect(btn0050).not.toBeNull();
    expect(btnVoo).not.toBeNull();

    btn0050.click();
    btnVoo.click();
    await flushUi(2);

    const stored = JSON.parse(
      window.localStorage.getItem(INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY) || '[]',
    );
    expect(stored).toEqual(['0050', 'VOO']);
    expect(useInvestmentPreferences().preferredSymbols.value).toEqual(['0050', 'VOO']);
    cleanupSettings();

    // 開啟 MarketPriceExplorer 切換多標的比較並套用 Prefer
    const { container: explorerContainer, cleanup: cleanupExplorer } =
      mountComponent(MarketPriceExplorer);
    await flushUi();

    (explorerContainer.querySelector('[data-testid="market-mode-multi"]') as HTMLButtonElement).click();
    await flushUi();

    const applyBtn = explorerContainer.querySelector(
      '[data-testid="btn-apply-preferred-targets"]',
    ) as HTMLButtonElement;
    expect(applyBtn).not.toBeNull();
    applyBtn.click();
    await flushUi();

    const multiTableText =
      explorerContainer.querySelector('[data-testid="multi-price-table"]')?.textContent || '';
    expect(multiTableText).toContain('0050');
    expect(multiTableText).toContain('VOO');
    cleanupExplorer();
  });

  it('InvestmentHoldingsView 點擊持倉卡片「📈 走勢」應觸發 goToMarketChart 事件', async () => {
    const emitted: Array<{ symbol: string }> = [];
    const { container, cleanup } = mountComponent(InvestmentHoldingsView, {
      onGoToMarketChart: (payload: { symbol: string }) => {
        emitted.push(payload);
      },
    });
    await flushUi();

    const chartBtn = container.querySelector(
      '[data-testid="btn-holding-chart-0050"]',
    ) as HTMLButtonElement;
    expect(chartBtn).not.toBeNull();
    chartBtn.click();

    expect(emitted).toEqual([{ symbol: '0050' }]);
    cleanup();
  });
});
