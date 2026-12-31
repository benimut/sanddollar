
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
import { MarketPriceExplorer } from '@/features/investment-market';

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
    expect(tableText).toContain('180,255');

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

});
