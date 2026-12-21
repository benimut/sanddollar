import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, nextTick, type ComponentPublicInstance } from 'vue';
import { handleMarketRequest, type MarketEnv } from '../../../worker/market/handlers';
import { computeRealtimeMetrics } from '../../../worker/market/providers';
import { createMockEdgeCache } from './helpers/mockCloudflare';
import {
  clearAllInvestmentData,
  investmentDb,
  addInvestmentSymbol,
  upsertPriceSnapshot,
  InvestmentDatabase,
} from '@/db/investmentDb';
import {
  generateDefaultStealthAlias,
  resolveUniqueStealthAliasMap,
} from '@/investment/utils/stealthAlias';
import {
  INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY,
  INVESTMENT_SYMBOL_ALIASES_STORAGE_KEY,
  useInvestmentPreferences,
} from '@/investment/composables/useInvestmentPreferences';
import { fetchMarketRealtimeBatch } from '@/investment/utils/marketApi';
import {
  exportInvestmentBackupData,
  importInvestmentBackupData,
} from '@/investment/utils/investmentBackup';
import App from '@/App.vue';
import { StealthWatchlistReport } from '@/features/investment-report';
import { InvestmentSettingsView } from '@/features/investment-settings';
import { removeLocalStorage, writeLocalStorage } from '@/storage/browserStorage';

interface MountResult {
  app: ReturnType<typeof createApp>;
  vm: ComponentPublicInstance;
  container: HTMLElement;
  cleanup: () => void;
}

function mountStealthReport(props: Record<string, unknown> = {}): MountResult {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const app = createApp(StealthWatchlistReport, props);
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

async function flushAsync(ms = 40): Promise<void> {
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, ms));
  await nextTick();
}

describe('常用標的技術文件偽裝報表與批次即時報價 (stealthWatchlistReport.spec.ts)', () => {
  let cleanups: Array<() => void> = [];

  beforeEach(async () => {
    removeLocalStorage(INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY);
    removeLocalStorage(INVESTMENT_SYMBOL_ALIASES_STORAGE_KEY);
    await clearAllInvestmentData(investmentDb);
  });

  afterEach(async () => {
    cleanups.forEach((fn) => fn());
    cleanups = [];
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    removeLocalStorage(INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY);
    removeLocalStorage(INVESTMENT_SYMBOL_ALIASES_STORAGE_KEY);
    await clearAllInvestmentData(investmentDb);
  });

  describe('1. 後端 Worker POST /api/market/realtime', () => {
    it('computeRealtimeMetrics 應正確計算震幅與漲跌幅並防止除以 0', () => {
      const m1 = computeRealtimeMetrics({
        latestPrice: 985,
        previousClose: 970,
        highPrice: 990,
        lowPrice: 965,
      });
      expect(m1.amplitudePercent).toBe(2.58);
      expect(m1.changeAmount).toBe(15);
      expect(m1.changePercent).toBe(1.55);

      const mZero = computeRealtimeMetrics({
        latestPrice: 100,
        previousClose: 0,
        highPrice: 105,
        lowPrice: 95,
      });
      expect(mZero.amplitudePercent).toBeNull();
      expect(mZero.changePercent).toBeNull();
    });

    it('應單次批次查詢 TWSE 上市、降級 TPEx 上櫃並整合 Yahoo 美股開高低與震幅，且命中 30 秒 Edge Cache', async () => {
      const externalUrls: string[] = [];
      const mockFetcher: typeof fetch = async (input) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        externalUrls.push(urlStr);

        if (urlStr.includes('mis.twse.com.tw/stock/api/getStockInfo.jsp')) {
          const parsed = new URL(urlStr);
          const exCh = parsed.searchParams.get('ex_ch') ?? '';
          if (exCh.includes('tse_')) {
            return new Response(
              JSON.stringify({
                rtcode: '0000',
                msgArray: [
                  {
                    c: '2330',
                    n: '台積電',
                    o: '975.00',
                    h: '990.00',
                    l: '970.00',
                    y: '970.00',
                    z: '985.00',
                    d: '20261221',
                    t: '11:32:10',
                  },
                  {
                    c: 't00',
                    n: '發行量加權股價指數',
                    o: '23050.00',
                    h: '23200.00',
                    l: '22970.00',
                    y: '23000.00',
                    z: '23115.00',
                    d: '20261221',
                    t: '11:32:10',
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (exCh.includes('otc_00679B.tw')) {
            return new Response(
              JSON.stringify({
                rtcode: '0000',
                msgArray: [
                  {
                    c: '00679B',
                    n: '元大美債20年',
                    o: '30.10',
                    h: '30.40',
                    l: '29.95',
                    y: '30.00',
                    z: '30.30',
                    d: '20261221',
                    t: '11:32:10',
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ rtcode: '0000', msgArray: [] }), { status: 200 });
        }

        if (urlStr.includes('query1.finance.yahoo.com/v8/finance/chart/AAPL')) {
          return new Response(
            JSON.stringify({
              chart: {
                result: [
                  {
                    meta: {
                      symbol: 'AAPL',
                      currency: 'USD',
                      shortName: 'Apple Inc.',
                      exchangeTimezoneName: 'America/New_York',
                      marketState: 'REGULAR',
                      regularMarketPrice: 204.0,
                      regularMarketOpen: 201.0,
                      regularMarketDayHigh: 206.0,
                      regularMarketDayLow: 200.0,
                      chartPreviousClose: 200.0,
                      regularMarketTime: 1766329200,
                    },
                    timestamp: [1766329200],
                    indicators: {
                      quote: [{ open: [201.0], high: [206.0], low: [200.0], close: [204.0] }],
                    },
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
      };

      const env: MarketEnv = {};
      const edgeCache = createMockEdgeCache();
      const url = new URL('https://example.com/api/market/realtime');
      const body = JSON.stringify({
        assets: [
          { symbol: '2330', assetType: 'tw_stock' },
          { symbol: '00679B', assetType: 'tw_etf' },
          { symbol: 'TWII', assetType: 'index' },
          { symbol: 'AAPL', assetType: 'us_stock' },
        ],
      });

      const res1 = await handleMarketRequest(
        new Request(url, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } }),
        env,
        url,
        { fetcher: mockFetcher, today: '2026-12-21', nowIso: '2026-12-21T03:32:10.000Z', edgeCache },
      );

      expect(res1.status).toBe(200);
      const data1 = (await res1.json()) as {
        quotes: Array<{
          symbol: string;
          openPrice: number | null;
          previousClose: number | null;
          latestPrice: number;
          amplitudePercent: number | null;
          changePercent: number | null;
          source: string;
        }>;
        errors: unknown[];
      };

      expect(data1.errors).toEqual([]);
      expect(data1.quotes).toHaveLength(4);

      const q2330 = data1.quotes[0];
      expect(q2330.symbol).toBe('2330');
      expect(q2330.openPrice).toBe(975);
      expect(q2330.previousClose).toBe(970);
      expect(q2330.latestPrice).toBe(985);
      expect(q2330.amplitudePercent).toBe(2.06);
      expect(q2330.changePercent).toBe(1.55);
      expect(q2330.source).toBe('TWSE');

      const qBond = data1.quotes[1];
      expect(qBond.symbol).toBe('00679B');
      expect(qBond.source).toBe('TPEx');
      expect(qBond.amplitudePercent).toBe(1.5);
      expect(qBond.changePercent).toBe(1);

      const qTwii = data1.quotes[2];
      expect(qTwii.symbol).toBe('TWII');
      expect(qTwii.amplitudePercent).toBe(1);
      expect(qTwii.changePercent).toBe(0.5);

      const qAapl = data1.quotes[3];
      expect(qAapl.symbol).toBe('AAPL');
      expect(qAapl.openPrice).toBe(201);
      expect(qAapl.previousClose).toBe(200);
      expect(qAapl.latestPrice).toBe(204);
      expect(qAapl.amplitudePercent).toBe(3);
      expect(qAapl.changePercent).toBe(2);

      // TWSE 批次 1 次 + TPEx 批次 1 次 + Yahoo 1 次 = 3 次外部請求
      expect(externalUrls).toHaveLength(3);

      // 第二次相同查詢應命中 Edge Cache，不再呼叫上游
      const res2 = await handleMarketRequest(
        new Request(url, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } }),
        env,
        url,
        { fetcher: mockFetcher, today: '2026-12-21', nowIso: '2026-12-21T03:32:15.000Z', edgeCache },
      );
      expect(res2.status).toBe(200);
      expect(externalUrls).toHaveLength(3);
    });

    it('應正確攔截非 POST、無效代碼與超過 30 檔上限請求', async () => {
      const env: MarketEnv = {};
      const url = new URL('https://example.com/api/market/realtime');

      const getRes = await handleMarketRequest(new Request(url, { method: 'GET' }), env, url);
      expect(getRes.status).toBe(405);

      const invalidRes = await handleMarketRequest(
        new Request(url, {
          method: 'POST',
          body: JSON.stringify({ assets: [{ symbol: 'bad symbol!!' }] }),
        }),
        env,
        url,
      );
      expect(invalidRes.status).toBe(400);

      const tooMany = Array.from({ length: 31 }, (_, i) => ({ symbol: `S${1000 + i}` }));
      const limitRes = await handleMarketRequest(
        new Request(url, {
          method: 'POST',
          body: JSON.stringify({ assets: tooMany }),
        }),
        env,
        url,
      );
      expect(limitRes.status).toBe(400);
    });
  });

  describe('2. 假名產生器、偏好設定與備份還原', () => {
    it('generateDefaultStealthAlias 應具確定性、不含原代號，且 resolveUniqueStealthAliasMap 能處理碰撞', () => {
      const a1 = generateDefaultStealthAlias('2330');
      const a2 = generateDefaultStealthAlias('2330');
      expect(a1).toBe(a2);
      expect(a1).not.toContain('2330');
      for (const sym of ['2330', '0050', 'AAPL', 'DJI', 'SOX', 'GSPC', 'TWII']) {
        expect(generateDefaultStealthAlias(sym)).toMatch(/^[A-Za-z]+-[A-Za-z]+-\d{2}$/);
      }

      const uniqueMap = resolveUniqueStealthAliasMap(['2330', '0050'], {
        '2330': 'Auth-Node',
        '0050': 'Auth-Node',
      });
      expect(uniqueMap.get('2330')).toBe('Auth-Node');
      expect(uniqueMap.get('0050')).toBe('Auth-Node-2');
    });

    it('useInvestmentPreferences 與 investmentBackup 應持久化並還原自訂假名', async () => {
      const prefs = useInvestmentPreferences();
      prefs.setSymbolAlias('2330', 'Core-Scheduler');
      expect(prefs.getCustomSymbolAlias('2330')).toBe('Core-Scheduler');
      expect(prefs.getEffectiveSymbolAlias('2330')).toBe('Core-Scheduler');

      const sourceDb = new InvestmentDatabase(`TestStealthSource_${Date.now()}`);
      const targetDb = new InvestmentDatabase(`TestStealthTarget_${Date.now()}`);
      try {
        const backupJson = await exportInvestmentBackupData(sourceDb);
        const parsed = JSON.parse(backupJson) as { data: { symbolAliases?: Record<string, string> } };
        expect(parsed.data.symbolAliases).toEqual({ '2330': 'Core-Scheduler' });

        prefs.clearSymbolAlias('2330');
        expect(prefs.getCustomSymbolAlias('2330')).toBe('');

        const importRes = await importInvestmentBackupData(backupJson, targetDb);
        expect(importRes.success).toBe(true);

        const reloaded = useInvestmentPreferences();
        expect(reloaded.getCustomSymbolAlias('2330')).toBe('Core-Scheduler');
      } finally {
        await sourceDb.delete();
        await targetDb.delete();
      }
    });
  });

  describe('3. fetchMarketRealtimeBatch 用戶端 API', () => {
    it('應去重並每 30 檔切批呼叫 POST /api/market/realtime', async () => {
      const batchSizes: number[] = [];
      const mockFetcher: typeof fetch = async (_input, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { assets: Array<{ symbol: string }> };
        batchSizes.push(parsed.assets.length);
        return new Response(
          JSON.stringify({
            quotes: parsed.assets.map((a) => ({
              symbol: a.symbol,
              currency: 'TWD',
              asOfDate: '2026-12-21',
              asOfTime: '11:30',
              openPrice: 100,
              previousClose: 99,
              highPrice: 102,
              lowPrice: 98,
              latestPrice: 101,
              amplitudePercent: 4.04,
              changeAmount: 2,
              changePercent: 2.02,
              marketState: 'REGULAR',
              source: 'TWSE',
            })),
            errors: [],
            cachedAt: '2026-12-21T03:30:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const assets = [
        ...Array.from({ length: 35 }, (_, i) => ({ symbol: `${2000 + i}` })),
        { symbol: '2000' },
      ];
      const res = await fetchMarketRealtimeBatch({ assets, fetcher: mockFetcher });
      expect(res.ok).toBe(true);
      expect(batchSizes).toEqual([30, 5]);
      expect(res.quotes).toHaveLength(35);
    });
  });

  describe('4. StealthWatchlistReport 元件偽裝與互動驗證', () => {
    it('應切換分頁標題、以假名呈現常用標的開盤/昨收/震幅/即時報價/漲跌幅且完全不洩露真實代號與名稱', async () => {
      document.title = 'Sand Dollar';
      writeLocalStorage(INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY, JSON.stringify(['2330', 'AAPL']));
      writeLocalStorage(
        INVESTMENT_SYMBOL_ALIASES_STORAGE_KEY,
        JSON.stringify({ '2330': 'Gateway-Alpha' }),
      );

      const mockFetcher: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            quotes: [
              {
                symbol: '2330',
                assetName: '台積電',
                currency: 'TWD',
                asOfDate: '2026-12-21',
                asOfTime: '11:35',
                openPrice: 975,
                previousClose: 970,
                highPrice: 990,
                lowPrice: 970,
                latestPrice: 985,
                amplitudePercent: 2.06,
                changeAmount: 15,
                changePercent: 1.55,
                marketState: 'REGULAR',
                source: 'TWSE',
              },
              {
                symbol: 'AAPL',
                assetName: 'Apple Inc.',
                currency: 'USD',
                asOfDate: '2026-12-21',
                asOfTime: '10:15',
                openPrice: 201,
                previousClose: 200,
                highPrice: 206,
                lowPrice: 200,
                latestPrice: 198,
                amplitudePercent: 3.0,
                changeAmount: -2,
                changePercent: -1.0,
                marketState: 'REGULAR',
                source: 'Yahoo Finance',
              },
            ],
            errors: [],
            cachedAt: '2026-12-21T03:35:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );

      const mounted = mountStealthReport({ autoRefreshMs: 0, fetcher: mockFetcher });
      cleanups.push(mounted.cleanup);
      await flushAsync();

      expect(document.title).toContain('Engineering Docs');

      const tableText = mounted.container.querySelector('[data-testid="stealth-metrics-table"]')?.textContent ?? '';
      expect(tableText).toContain('Gateway-Alpha');
      expect(tableText).toContain(generateDefaultStealthAlias('AAPL'));
      expect(tableText).toContain('970.00');
      expect(tableText).toContain('975.00');
      expect(tableText).toContain('2.06%');
      expect(tableText).toContain('985.00');
      expect(tableText).toContain('+1.55%');
      expect(tableText).toContain('-1.00%');

      // 主畫面絕不可出現真實股票代碼與公司名稱
      const pageText = mounted.container.textContent ?? '';
      expect(pageText).not.toContain('2330');
      expect(pageText).not.toContain('台積電');
      expect(pageText).not.toContain('AAPL');
      expect(pageText).not.toContain('Apple Inc.');

      // 打開名詞對照彈窗編輯假名後，表格即時更新
      const openBtn = mounted.container.querySelector<HTMLButtonElement>('[data-testid="btn-stealth-open-mapping"]');
      openBtn?.click();
      await nextTick();

      const aliasInput = mounted.container.querySelector<HTMLInputElement>('[data-testid="stealth-alias-input-AAPL"]');
      expect(aliasInput).not.toBeNull();
      if (aliasInput) {
        aliasInput.value = 'Cache-Worker-09';
        aliasInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await nextTick();

      const doneBtn = mounted.container.querySelector<HTMLButtonElement>('[data-testid="btn-stealth-mapping-done"]');
      doneBtn?.click();
      await nextTick();

      const updatedTableText =
        mounted.container.querySelector('[data-testid="stealth-metrics-table"]')?.textContent ?? '';
      expect(updatedTableText).toContain('Cache-Worker-09');
      expect(mounted.container.textContent ?? '').not.toContain('AAPL');

      // 卸載時應還原原本的 document.title
      mounted.cleanup();
      cleanups = [];
      expect(document.title).toBe('Sand Dollar');
    });

    it('遠端失敗時應優雅降級顯示本機最新快取價格，且按下 Esc 可觸發 exit', async () => {
      writeLocalStorage(INVESTMENT_PREFERRED_SYMBOLS_STORAGE_KEY, JSON.stringify(['0050']));
      await upsertPriceSnapshot({
        symbol: '0050',
        date: '2026-12-20',
        price: 194.5,
        currency: 'TWD',
        source: 'TWSE',
        updatedAt: Date.now(),
      });

      const failingFetcher: typeof fetch = async () =>
        new Response(JSON.stringify({ error: 'offline' }), { status: 502 });

      const onExit = vi.fn();
      const mounted = mountStealthReport({
        autoRefreshMs: 0,
        fetcher: failingFetcher,
        onExit,
      });
      cleanups.push(mounted.cleanup);
      await flushAsync();

      const tableText = mounted.container.querySelector('[data-testid="stealth-metrics-table"]')?.textContent ?? '';
      expect(tableText).toContain('194.50');
      expect(tableText).toContain('(cached)');

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      expect(onExit).toHaveBeenCalledTimes(1);
    });

    it('投資設定頁應支援行內編輯與重設標的假名', async () => {
      await addInvestmentSymbol({ symbol: '2330', assetName: '台積電' }, investmentDb);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const app = createApp(InvestmentSettingsView);
      app.mount(container);
      cleanups.push(() => {
        app.unmount();
        container.remove();
      });
      await flushAsync(60);

      const editBtn = container.querySelector<HTMLButtonElement>('[data-testid="btn-edit-alias-2330"]');
      expect(editBtn).not.toBeNull();
      editBtn?.click();
      await nextTick();

      const input = container.querySelector<HTMLInputElement>('[data-testid="input-alias-2330"]');
      expect(input).not.toBeNull();
      if (input) {
        input.value = 'Edge-Router-X1';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await nextTick();

      const saveBtn = container.querySelector<HTMLButtonElement>('[data-testid="btn-save-alias-2330"]');
      saveBtn?.click();
      await nextTick();

      expect(useInvestmentPreferences().getCustomSymbolAlias('2330')).toBe('Edge-Router-X1');
      expect(container.querySelector('[data-testid="managed-symbol-alias-2330"]')?.textContent?.trim()).toBe(
        'Edge-Router-X1',
      );

      editBtn?.click();
      await nextTick();
      const resetBtn = container.querySelector<HTMLButtonElement>('[data-testid="btn-reset-alias-2330"]');
      resetBtn?.click();
      await nextTick();

      expect(useInvestmentPreferences().getCustomSymbolAlias('2330')).toBe('');
      expect(container.querySelector('[data-testid="managed-symbol-alias-2330"]')?.textContent?.trim()).toBe(
        generateDefaultStealthAlias('2330'),
      );
    });

    it('網址帶有 ?view=docs 掛載 App.vue 應直達全寬技術文件偽裝檢視，點擊返回後退回主介面並清除參數', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ quotes: [], errors: [], cachedAt: '' }), { status: 200 })),
      );
      window.history.replaceState({}, '', '/?view=docs');

      const container = document.createElement('div');
      document.body.appendChild(container);
      const app = createApp(App);
      app.mount(container);
      cleanups.push(() => {
        app.unmount();
        container.remove();
        window.history.replaceState({}, '', '/');
      });
      await flushAsync(80);

      expect(container.querySelector('[data-testid="stealth-docs-view"]')).not.toBeNull();
      expect(container.textContent).not.toContain('Sand Dollar');
      expect(window.location.search).toContain('view=docs');

      const exitBtn = container.querySelector<HTMLButtonElement>('[data-testid="btn-stealth-exit"]');
      expect(exitBtn).not.toBeNull();
      exitBtn?.click();
      await flushAsync(80);

      expect(container.querySelector('[data-testid="stealth-docs-view"]')).toBeNull();
      expect(container.textContent).toContain('Sand Dollar');
      expect(window.location.search).toBe('');
    });

    it('應顯示目前設定抓取的各國指數即時指標，並支援依本機 trackedAssets 動態納入與假名編輯', async () => {
      await investmentDb.trackedAssets.bulkPut([
        {
          symbol: 'TWII',
          assetName: '台灣加權指數',
          assetType: 'index',
          currency: 'TWD',
          providerHint: 'auto',
          lastSource: 'TWSE',
          isPinned: true,
          isActive: true,
          lastFetchedDate: '2026-12-21',
          lastError: null,
          updatedAt: '2026-12-21T03:00:00.000Z',
        },
        {
          symbol: 'GSPC',
          assetName: 'S&P 500 指數',
          assetType: 'index',
          currency: 'USD',
          providerHint: 'auto',
          lastSource: 'Yahoo Finance',
          isPinned: true,
          isActive: true,
          lastFetchedDate: '2026-12-21',
          lastError: null,
          updatedAt: '2026-12-21T03:00:00.000Z',
        },
        {
          symbol: 'HSI',
          assetName: '恒生指數',
          assetType: 'index',
          currency: 'HKD',
          providerHint: 'auto',
          lastSource: 'Yahoo Finance',
          isPinned: false,
          isActive: false,
          lastFetchedDate: '2026-12-20',
          lastError: null,
          updatedAt: '2026-12-20T03:00:00.000Z',
        },
      ]);

      const requestedAssets: Array<{ symbol: string; assetType?: string }> = [];
      const mockFetcher: typeof fetch = async (_input, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          assets: Array<{ symbol: string; assetType?: string }>;
        };
        requestedAssets.push(...parsed.assets);
        return new Response(
          JSON.stringify({
            quotes: [
              {
                symbol: 'TWII',
                assetName: '台灣加權指數',
                currency: 'TWD',
                asOfDate: '2026-12-21',
                asOfTime: '11:40',
                openPrice: 23050,
                previousClose: 23000,
                highPrice: 23230,
                lowPrice: 23000,
                latestPrice: 23115,
                amplitudePercent: 1.0,
                changeAmount: 115,
                changePercent: 0.5,
                marketState: 'REGULAR',
                source: 'TWSE',
              },
              {
                symbol: 'GSPC',
                assetName: 'S&P 500 指數',
                currency: 'USD',
                asOfDate: '2026-12-21',
                asOfTime: '16:00',
                openPrice: 6010,
                previousClose: 6000,
                highPrice: 6060,
                lowPrice: 5970,
                latestPrice: 6045,
                amplitudePercent: 1.5,
                changeAmount: 45,
                changePercent: 0.75,
                marketState: 'CLOSED',
                source: 'Yahoo Finance',
              },
            ],
            errors: [],
            cachedAt: '2026-12-21T03:40:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const mounted = mountStealthReport({ autoRefreshMs: 0, fetcher: mockFetcher });
      cleanups.push(mounted.cleanup);
      await flushAsync();

      expect(requestedAssets).toHaveLength(2);
      expect(requestedAssets).toEqual(
        expect.arrayContaining([
          { symbol: 'TWII', assetType: 'index' },
          { symbol: 'GSPC', assetType: 'index' },
        ]),
      );

      const idxTableText =
        mounted.container.querySelector('[data-testid="stealth-indices-table"]')?.textContent ?? '';
      expect(idxTableText).toContain(generateDefaultStealthAlias('TWII'));
      expect(idxTableText).toContain(generateDefaultStealthAlias('GSPC'));
      expect(idxTableText).toContain('23,115.00');
      expect(idxTableText).toContain('6,045.00');
      expect(idxTableText).toContain('1.50%');
      expect(idxTableText).toContain('+0.75%');

      // 停用的指數不應出現，且主畫面絕不洩露真實指數代號與名稱
      expect(mounted.container.querySelector('[data-testid="stealth-index-row-HSI"]')).toBeNull();
      const pageText = mounted.container.textContent ?? '';
      expect(pageText).not.toContain('TWII');
      expect(pageText).not.toContain('台灣加權');
      expect(pageText).not.toContain('GSPC');
      expect(pageText).not.toContain('S&P 500');

      // 在名詞對照彈窗自訂指數假名後，指數表格應立即反映
      mounted.container
        .querySelector<HTMLButtonElement>('[data-testid="btn-stealth-open-mapping"]')
        ?.click();
      await nextTick();

      const twiiInput = mounted.container.querySelector<HTMLInputElement>(
        '[data-testid="stealth-alias-input-TWII"]',
      );
      expect(twiiInput).not.toBeNull();
      if (twiiInput) {
        twiiInput.value = 'Cluster-AP-East';
        twiiInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await nextTick();

      mounted.container
        .querySelector<HTMLButtonElement>('[data-testid="btn-stealth-mapping-done"]')
        ?.click();
      await nextTick();

      expect(
        mounted.container.querySelector('[data-testid="stealth-indices-table"]')?.textContent ?? '',
      ).toContain('Cluster-AP-East');
    });

    it('GET /api/market/tracked 在 D1 尚未種入指數時應自動補齊 7 大固定指數，且設定頁投資標的管理與公開行情皆應直接顯示指數', async () => {
      const { createMockD1Database } = await import('./helpers/mockCloudflare');
      const db = createMockD1Database();

      const trackedUrl = new URL('https://example.com/api/market/tracked');
      const res1 = await handleMarketRequest(
        new Request(trackedUrl, { method: 'GET' }),
        { MARKET_DB: db },
        trackedUrl,
        { nowIso: '2026-12-21T04:00:00.000Z' },
      );
      expect(res1.status).toBe(200);
      const data1 = (await res1.json()) as { items: Array<{ symbol: string; assetType: string }> };
      const indexSymbols = data1.items
        .filter((item) => item.assetType === 'index')
        .map((item) => item.symbol);
      expect(indexSymbols).toEqual(expect.arrayContaining(['TWII', 'DJI', 'GSPC', 'IXIC', 'SOX', 'N225', 'KS11']));

      const writesAfterFirst = db.writeCount;
      const res2 = await handleMarketRequest(
        new Request(trackedUrl, { method: 'GET' }),
        { MARKET_DB: db },
        trackedUrl,
        { nowIso: '2026-12-21T04:05:00.000Z' },
      );
      expect(res2.status).toBe(200);
      expect(db.writeCount).toBe(writesAfterFirst);

      // 設定頁：投資標的管理應顯示系統追蹤各國指數，且公開行情追蹤清單預設將指數置頂並支援「大盤指數」篩選
      await investmentDb.trackedAssets.bulkPut([
        {
          symbol: '0050',
          assetName: '元大台灣50',
          assetType: 'tw_etf',
          currency: 'TWD',
          providerHint: 'auto',
          lastSource: 'TWSE',
          isPinned: true,
          isActive: true,
          lastFetchedDate: '2026-12-21',
          lastError: null,
          updatedAt: '2026-12-21T04:00:00.000Z',
        },
        {
          symbol: 'TWII',
          assetName: '台灣加權指數',
          assetType: 'index',
          currency: 'TWD',
          providerHint: 'auto',
          lastSource: 'TWSE',
          isPinned: true,
          isActive: true,
          lastFetchedDate: '2026-12-21',
          lastError: null,
          updatedAt: '2026-12-21T04:00:00.000Z',
        },
      ]);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const app = createApp(InvestmentSettingsView);
      app.mount(container);
      cleanups.push(() => {
        app.unmount();
        container.remove();
      });
      await flushAsync(60);

      expect(container.querySelector('[data-testid="managed-index-TWII"]')).not.toBeNull();
      const trackedItems = Array.from(
        container.querySelectorAll('[data-testid^="tracked-asset-"]'),
      ).map((el) => el.getAttribute('data-testid'));
      expect(trackedItems[0]).toBe('tracked-asset-TWII');

      container.querySelector<HTMLButtonElement>('[data-testid="tracked-filter-index"]')?.click();
      await nextTick();
      const onlyIndexItems = Array.from(
        container.querySelectorAll('[data-testid^="tracked-asset-"]'),
      ).map((el) => el.getAttribute('data-testid'));
      expect(onlyIndexItems).toEqual(['tracked-asset-TWII']);
    });
  });
});
