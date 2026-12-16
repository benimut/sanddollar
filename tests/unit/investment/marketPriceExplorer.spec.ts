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

const mockChartInstances: Array<{
  config: {
    type?: string;
    data?: {
      datasets?: Array<{
        label?: string;
        order?: number;
      }>;
    };
  };
  destroy: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
}> = [];

vi.mock('chart.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  class MockChart {
    static register = vi.fn();
    config: unknown;
    destroy = vi.fn();
    update = vi.fn();
    constructor(_ctx: unknown, config: unknown) {
      this.config = config;
      mockChartInstances.push(this as unknown as (typeof mockChartInstances)[number]);
    }
  }
  return {
    ...actual,
    Chart: MockChart,
    default: MockChart,
  };
});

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
    mockChartInstances.length = 0;
    // happy-dom 預設 getContext('2d') 回傳 null，模擬 2D context 讓 renderChart() 建立 Chart 實例
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      {} as unknown as RenderingContext,
    );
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
          syncedSymbolsKey: '0050',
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

  it('MarketPriceExplorer 預設不預選任何標的，且不觸發 backup/history/intraday/quotes 遠端請求', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const { container, cleanup } = mountComponent(MarketPriceExplorer);
    await flushUi();

    const calledUrls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(calledUrls.every((u) => u.includes('/api/market/symbols'))).toBe(true);
    expect(container.querySelector('[data-testid="single-empty-prompt"]')).not.toBeNull();

    // 切換至多標的比較模式也應維持不預選
    const multiBtn = container.querySelector('[data-testid="market-mode-multi"]') as HTMLButtonElement;
    multiBtn.click();
    await flushUi();
    expect(container.querySelector('[data-testid="multi-empty-prompt"]')).not.toBeNull();
    const calledUrlsAfter = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(calledUrlsAfter.every((u) => u.includes('/api/market/symbols'))).toBe(true);

    cleanup();
  });

  it('MarketPriceExplorer 傳入 initialSymbol 時自動選取該標的並顯示「行情報表」與買賣標記（圖層 order：收盤價 < 賣出 < 買入）', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const accounts = await investmentDb.accounts.toArray();
    if (accounts.length > 0) {
      await addInvestmentEvent(
        {
          accountId: accounts[0].id!,
          date: '2026-11-10',
          type: 'sell',
          currency: 'TWD',
          symbol: '0050',
          assetName: '元大台灣50',
          assetType: 'tw_etf',
          quantity: 100,
          unitPrice: 198,
          fee: 0,
          tax: 0,
          createdAt: 3,
          updatedAt: 3,
        },
        investmentDb,
      );
    }

    const { container, cleanup } = mountComponent(MarketPriceExplorer, {
      initialSymbol: '0050',
    });
    await flushUi();

    const calledUrls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(calledUrls.every((u) => u.includes('/api/market/symbols'))).toBe(true);
    expect(container.textContent).toContain('行情報表');
    expect(container.textContent).not.toContain('市場行情與價格表');
    expect(container.querySelector('[data-testid="trade-markers-legend"]')?.textContent).toContain(
      '買入 1 日',
    );
    const tableText = container.querySelector('[data-testid="single-price-table"]')?.textContent || '';
    expect(tableText).toContain('2026-11-10');
    expect(tableText).toContain('198');
    // 買入實際金額 180255
    expect(tableText).toContain('180,255');

    // 驗證 Chart.js dataset order：收盤價 (1) < 賣出時間點 (2) < 買入時間點 (3)
    const latestChart = mockChartInstances[mockChartInstances.length - 1];
    expect(latestChart).toBeDefined();
    const datasets = latestChart.config.data?.datasets ?? [];
    const closeDs = datasets.find((d) => d.label?.includes('收盤價'));
    const sellDs = datasets.find((d) => d.label?.includes('賣出'));
    const buyDs = datasets.find((d) => d.label?.includes('買入'));
    expect(closeDs?.order).toBe(1);
    expect(sellDs?.order).toBe(2);
    expect(buyDs?.order).toBe(3);

    cleanup();
  });

  it('設定頁應於投資標的管理支援偏好標的複選，單一標的走勢不出現「常用標的」與 ★，且多標的模式不再存在「套用常用」按鈕', async () => {
    const accounts = await investmentDb.accounts.toArray();
    if (accounts.length > 0) {
      await addInvestmentEvent(
        {
          accountId: accounts[0].id!,
          date: '2026-11-02',
          type: 'buy',
          currency: 'USD',
          symbol: 'VOO',
          assetName: 'Vanguard S&P 500',
          assetType: 'us_etf',
          quantity: 1,
          unitPrice: 500,
          fee: 0,
          createdAt: 4,
          updatedAt: 4,
        },
        investmentDb,
      );
    }

    const { container: settingsContainer, cleanup: cleanupSettings } =
      mountComponent(InvestmentSettingsView);
    await flushUi();

    const symbolsSection = settingsContainer.querySelector(
      '[data-testid="investment-symbols-section"]',
    );
    expect(symbolsSection).not.toBeNull();
    const btn0050 = symbolsSection!.querySelector(
      '[data-testid="btn-prefer-symbol-0050"]',
    ) as HTMLButtonElement;
    const btnVoo = symbolsSection!.querySelector(
      '[data-testid="btn-prefer-symbol-VOO"]',
    ) as HTMLButtonElement;

    expect(btn0050).not.toBeNull();
    expect(btnVoo).not.toBeNull();
    // 驗證星號樣式對齊日常設定：純星號、不含 Prefer 英文字
    expect(btn0050.textContent?.trim()).toBe('☆');
    expect(settingsContainer.textContent).not.toContain('Prefer');

    btn0050.click();
    btnVoo.click();
    await flushUi(2);
    expect(btn0050.textContent?.trim()).toBe('★');

    const stored = JSON.parse(
      window.localStorage.getItem(INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY) || '[]',
    );
    expect(stored).toEqual(['0050', 'VOO']);
    expect(useInvestmentPreferences().preferredSymbols.value).toEqual(['0050', 'VOO']);
    cleanupSettings();

    // 開啟 MarketPriceExplorer 驗證單標的檢索與多標的共用 SymbolSearchInput
    const { container: explorerContainer, cleanup: cleanupExplorer } =
      mountComponent(MarketPriceExplorer);
    await flushUi();

    expect(explorerContainer.textContent).not.toContain('Prefer');
    expect(explorerContainer.textContent).toContain('行情報表');

    // 單一標的改用共用 SymbolSearchInput：focus 空框即可展開全部候選清單
    const singleSearch = explorerContainer.querySelector(
      '[data-testid="input-single-market-search"]',
    ) as HTMLInputElement;
    expect(singleSearch).not.toBeNull();
    singleSearch.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    await flushUi();
    const singleDropdown = explorerContainer.querySelector(
      '[data-testid="symbol-search-dropdown"]',
    );
    expect(singleDropdown).not.toBeNull();
    expect(singleDropdown?.textContent).toContain('0050');
    expect(singleDropdown?.textContent).toContain('VOO');

    // 輸入「0050」即時過濾並選取
    singleSearch.value = '0050';
    singleSearch.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    const singleOption0050 = explorerContainer.querySelector(
      '[data-testid="symbol-option-0050"]',
    );
    expect(singleOption0050).not.toBeNull();
    expect(explorerContainer.querySelector('[data-testid="symbol-option-VOO"]')).toBeNull();

    // 切換至多標的比較：常用標的改由上方 quick-chips 提供，下方標籤列僅顯示已選項目且不存在「套用常用」按鈕
    (explorerContainer.querySelector('[data-testid="market-mode-multi"]') as HTMLButtonElement).click();
    await flushUi();

    expect(explorerContainer.querySelector('[data-testid="btn-apply-preferred-targets"]')).toBeNull();
    expect(explorerContainer.querySelector('[data-testid="multi-target-selector"]')).toBeNull();
    const multiQuickChips = explorerContainer.querySelector(
      '[data-testid="multi-quick-chips"]',
    );
    expect(multiQuickChips?.textContent).toContain('★ 0050');
    expect(multiQuickChips?.textContent).toContain('★ VOO');

    // 點擊上方 quick-chips 的 0050 與 VOO 加入多標的比較，下方隨即出現已選標籤
    const quickButtons = Array.from(multiQuickChips?.querySelectorAll('button') ?? []);
    quickButtons.find((b) => b.textContent?.includes('0050'))?.click();
    quickButtons.find((b) => b.textContent?.includes('VOO'))?.click();
    await flushUi();

    expect(explorerContainer.querySelector('[data-testid="multi-target-chip-0050"]')).not.toBeNull();
    expect(explorerContainer.querySelector('[data-testid="multi-target-chip-VOO"]')).not.toBeNull();
    expect(explorerContainer.querySelector('[data-testid="multi-target-chip-FX:USD/TWD"]')).toBeNull();

    // 透過搜尋框 focus 展開全部並搜尋「USD」加入比較
    const multiSearch = explorerContainer.querySelector(
      '[data-testid="input-multi-market-search"]',
    ) as HTMLInputElement;
    multiSearch.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    await flushUi();
    expect(explorerContainer.querySelector('[data-testid="symbol-search-dropdown"]')).not.toBeNull();

    multiSearch.value = 'USD';
    multiSearch.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    const usdOption = explorerContainer.querySelector(
      '[data-testid="symbol-option-FX:USD/TWD"]',
    );
    expect(usdOption).not.toBeNull();
    usdOption?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await flushUi();
    expect(explorerContainer.querySelector('[data-testid="multi-target-chip-FX:USD/TWD"]')).not.toBeNull();

    // 選取尚未收錄於本機的標的 2317 加入比較，下方列表應顯示「（未收錄）」，且點下方標籤可移除
    await useInvestmentPreferences().togglePreferredSymbol('2317');
    await flushUi();
    const chipBtn2317 = Array.from(
      explorerContainer.querySelector('[data-testid="multi-quick-chips"]')?.querySelectorAll('button') ?? [],
    ).find((b) => b.textContent?.includes('2317'));
    expect(chipBtn2317).toBeDefined();
    chipBtn2317?.click();
    await flushUi();

    expect(explorerContainer.querySelector('[data-testid="multi-target-chip-2317"]')).not.toBeNull();
    expect(explorerContainer.querySelector('[data-testid="multi-price-table"]')?.textContent).toContain('未收錄');
    (
      explorerContainer.querySelector('[data-testid="multi-target-chip-2317"]') as HTMLButtonElement
    ).click();
    await flushUi();
    expect(explorerContainer.querySelector('[data-testid="multi-target-chip-2317"]')).toBeNull();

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

  it('InvestmentHoldingsView 應顯示本機最新資料時間，且遠端無更新時不重複同步並提示「已同步最新資料」', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/market/sync-status')) {
        return new Response(
          JSON.stringify({
            trackedUpdatedAt: '2026-11-10T22:30:00Z',
            pricesUpdatedAt: '2026-11-10T22:30:00Z',
            fxUpdatedAt: '2026-11-10T22:30:00Z',
            trackedCount: 2,
            pricesCount: 4,
            fxCount: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`不應在無更新狀態下呼叫 ${url}`);
    });

    const { container, cleanup } = mountComponent(InvestmentHoldingsView);
    await flushUi();

    // 依執行環境本地時區推算預期的 YYYY/MM/DD 與 YYYY/MM/DD HH:mm 字串（對應植入的 2026-11-10T22:30:00Z）
    const expectedDate = new Date('2026-11-10T22:30:00Z');
    const expectedDatePart = [
      expectedDate.getFullYear(),
      String(expectedDate.getMonth() + 1).padStart(2, '0'),
      String(expectedDate.getDate()).padStart(2, '0'),
    ].join('/');
    const expectedLocalLabel = `${expectedDatePart} ${String(expectedDate.getHours()).padStart(2, '0')}:${String(expectedDate.getMinutes()).padStart(2, '0')}`;

    // 按鈕外應顯示本地化最新資料時間，按鈕內不含該本地日期與時間文字
    const syncBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('同步最新報價'),
    ) as HTMLButtonElement;
    expect(syncBtn).toBeDefined();
    expect(syncBtn.textContent).not.toContain(expectedDatePart);
    expect(syncBtn.textContent).not.toContain(expectedLocalLabel);
    expect(container.textContent).toContain(`最新資料：${expectedLocalLabel}`);

    syncBtn.click();
    await flushUi(5);

    // 確認僅呼叫 sync-status，未呼叫 /api/market/quotes 或 /api/market/backup
    const calledUrls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(calledUrls.some((u) => u.includes('/api/market/sync-status'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('/api/market/quotes'))).toBe(false);
    expect(calledUrls.some((u) => u.includes('/api/market/backup'))).toBe(false);
    expect(container.textContent).toContain('已同步最新資料');

    cleanup();
  });

  it('MarketPriceExplorer 切換「當日 (1D)」應按需呼叫 GET /api/market/intraday 並支援 1m/5m 粒度切換', async () => {
    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      const parsed = new URL(url, 'https://example.com');
      const interval = parsed.searchParams.get('interval') ?? '5m';
      return new Response(
        JSON.stringify({
          symbol: '0050',
          assetName: '元大台灣50',
          currency: 'TWD',
          interval,
          timezone: 'Asia/Taipei',
          asOfDate: '2026-12-01',
          asOfTime: '11:38',
          latestPrice: interval === '1m' ? 199.5 : 199,
          previousClose: 198,
          changeAmount: 1,
          changePercent: 0.51,
          marketState: 'REGULAR',
          source: 'TWSE + Yahoo Finance',
          points: [
            { timestamp: 1700000000, timeLabel: '09:05', price: 198.5 },
            { timestamp: 1700000300, timeLabel: '09:10', price: interval === '1m' ? 199.5 : 199 },
          ],
          cachedAt: '2026-12-01T01:10:00Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const { container, cleanup } = mountComponent(MarketPriceExplorer, {
      initialSymbol: '0050',
    });
    await flushUi();

    const btn1d = container.querySelector('[data-testid="quick-range-1d"]') as HTMLButtonElement;
    expect(btn1d).not.toBeNull();
    btn1d.click();
    await flushUi(5);

    expect(requestedUrls.some((u) => u.includes('/api/market/intraday?symbol=0050&interval=5m'))).toBe(true);
    const summaryText = container.querySelector('[data-testid="intraday-summary-cards"]')?.textContent || '';
    expect(summaryText).toContain('199');
    expect(summaryText).toContain('2026-12-01 11:38');
    expect(container.querySelector('[data-testid="intraday-chart-container"]')).not.toBeNull();

    const btn1m = container.querySelector('[data-testid="intraday-interval-1m"]') as HTMLButtonElement;
    btn1m.click();
    await flushUi(5);
    expect(requestedUrls.some((u) => u.includes('/api/market/intraday?symbol=0050&interval=1m'))).toBe(true);
    expect(container.querySelector('[data-testid="intraday-summary-cards"]')?.textContent).toContain('199.5');

    cleanup();
  });

  it('MarketPriceExplorer 選取本機僅 1 筆價格之追蹤標的時，應按需呼叫 POST /api/market/history 補齊歷史日線', async () => {
    await investmentDb.trackedAssets.put({
      symbol: '2317',
      assetName: '鴻海',
      assetType: 'tw_stock',
      currency: 'TWD',
      providerHint: 'auto',
      lastSource: 'TWSE',
      isPinned: true,
      isActive: true,
      lastFetchedDate: '2026-11-10',
      lastError: null,
      updatedAt: '2026-11-10T07:00:00Z',
    });
    await investmentDb.priceSnapshots.put({
      symbol: '2317',
      date: '2026-11-10',
      price: 210,
      currency: 'TWD',
      source: 'TWSE',
      updatedAt: 10,
    });

    const historyBodies: Array<{ symbols?: string[] }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/market/history')) {
        historyBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(
          JSON.stringify({
            prices: [
              { symbol: '2317', date: '2020-01-02', price: 90.5, currency: 'TWD', source: 'Yahoo Finance' },
              { symbol: '2317', date: '2026-11-10', price: 210, currency: 'TWD', source: 'TWSE' },
            ],
            fx: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const { container, cleanup } = mountComponent(MarketPriceExplorer, {
      initialSymbol: '2317',
    });
    await flushUi(5);

    expect(historyBodies.some((b) => b.symbols?.includes('2317'))).toBe(true);
    const tableText = container.querySelector('[data-testid="single-price-table"]')?.textContent || '';
    expect(tableText).toContain('2020-01-02');
    expect(tableText).toContain('90.5');

    cleanup();
  });

  it('InvestmentSettingsView 應移除手動輸入名稱與編輯改名按鈕，追蹤清單移除 0050 固定與手動停用/切換按鈕並合併狀態為待補齊/排程中/失敗/已移除', async () => {
    await investmentDb.trackedAssets.put({
      symbol: '0050',
      assetName: '元大台灣50',
      assetType: 'tw_etf',
      currency: 'TWD',
      providerHint: 'auto',
      lastSource: 'TWSE',
      isPinned: true,
      isActive: true,
      backfillStatus: 'done',
      historyBackfilledFrom: '2020-01-01',
      lastFetchedDate: '2026-11-10',
      lastError: null,
      updatedAt: '2026-11-10T07:00:00Z',
    });
    await investmentDb.trackedAssets.put({
      symbol: 'TWII',
      assetName: '台灣加權指數',
      assetType: 'index',
      currency: 'TWD',
      providerHint: 'auto',
      lastSource: 'TWSE',
      isPinned: true,
      isActive: true,
      backfillStatus: 'pending',
      lastFetchedDate: '2026-11-10',
      lastError: null,
      updatedAt: '2026-11-10T07:00:00Z',
    });

    const { container, cleanup } = mountComponent(InvestmentSettingsView);
    await flushUi();

    expect(container.querySelector('[data-testid="input-new-symbol-name"]')).toBeNull();
    expect(container.querySelector('[data-testid="input-edit-symbol-name"]')).toBeNull();
    expect(container.querySelector('[data-testid^="btn-edit-symbol-"]')).toBeNull();

    const trackedSection = container.querySelector('[data-testid="tracked-assets-section"]')!;
    expect(trackedSection.textContent).toContain('3 / 500 檔');
    expect(trackedSection.textContent).not.toContain('0050 固定');
    expect(trackedSection.textContent).not.toContain('停用追蹤');
    expect(trackedSection.textContent).not.toContain('切換為手動');
    expect(trackedSection.textContent).toContain('排程中');
    expect(trackedSection.textContent).toContain('待補齊');
    expect(trackedSection.textContent).toContain('大盤指數');
    expect(trackedSection.querySelector('[data-testid="input-search-tracked-assets"]')).not.toBeNull();

    cleanup();
  });
});
