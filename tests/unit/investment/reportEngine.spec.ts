
import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';
import { calculateXirr, generateInvestmentReport } from '@/investment/engine/reportEngine';
import type {
  InvestmentAccount,
  InvestmentEvent,
  MarketPriceSnapshot,
  MarketFxSnapshot,
} from '@/types/investment';

const mockChartInstances: Array<{
  ctx: unknown;
  config: {
    type?: string;
    data?: {
      labels?: string[];
      datasets?: Array<{
        label?: string;
        data?: number[];
        stack?: string;
      }>;
    };
    options?: Record<string, unknown>;
  };
  destroy: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
}> = [];

vi.mock('chart.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  class MockChart {
    static register = vi.fn();
    ctx: unknown;
    config: unknown;
    destroy = vi.fn();
    update = vi.fn();
    constructor(ctx: unknown, config: unknown) {
      this.ctx = ctx;
      this.config = config;
      mockChartInstances.push(
        this as unknown as (typeof mockChartInstances)[number],
      );
    }
  }
  return {
    ...actual,
    Chart: MockChart,
    default: MockChart,
  };
});

function makeAccount(
  id: number,
  initialCapitalTwd: number,
  initialCapitalDate = '2026-01-01',
  name = `投資帳戶_${id}`,
): InvestmentAccount {
  return {
    id,
    name,
    initialCapitalTwd,
    initialCapitalDate,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeEvent(
  id: number,
  overrides: Partial<InvestmentEvent> &
    Pick<InvestmentEvent, 'accountId' | 'date' | 'type' | 'currency'>,
): InvestmentEvent {
  return {
    id,
    createdAt: 1000 + id,
    updatedAt: 1000 + id,
    ...overrides,
  };
}

function makePrice(
  symbol: string,
  date: string,
  price: number,
  currency = 'TWD',
  source = 'TWSE',
): MarketPriceSnapshot {
  return {
    symbol,
    date,
    price,
    currency,
    source,
    updatedAt: 2000,
  };
}

function makeFx(
  baseCurrency: string,
  date: string,
  rate: number,
  quoteCurrency = 'TWD',
  source = 'TAIFEX',
): MarketFxSnapshot {
  return {
    baseCurrency,
    quoteCurrency,
    date,
    rate,
    source,
    updatedAt: 2000,
  };
}

/** 獨立計算不規則現金流之淨現值 (NPV)，用於驗證 XIRR 收斂精確度 */
function computeXirrNpv(
  cashFlows: Array<{ date: string; amount: number }>,
  rate: number,
): number {
  const sorted = [...cashFlows].sort((a, b) => a.date.localeCompare(b.date));
  const t0 = new Date(`${sorted[0].date}T00:00:00Z`).getTime();
  const msPerDay = 86_400_000;
  return sorted.reduce((sum, cf) => {
    const ti = new Date(`${cf.date}T00:00:00Z`).getTime();
    const years = (ti - t0) / (msPerDay * 365);
    return sum + cf.amount / Math.pow(1 + rate, years);
  }, 0);
}

function buildComprehensiveScenarioData() {
  const accounts: InvestmentAccount[] = [
    makeAccount(1, 200000, '2026-01-01', '台股主帳戶'),
    makeAccount(2, 0, '2026-01-01', '美股複委託'),
  ];

  const events: InvestmentEvent[] = [
    makeEvent(1, {
      accountId: 1,
      date: '2026-01-05',
      type: 'buy',
      currency: 'TWD',
      symbol: '2330',
      assetName: '台積電',
      assetType: 'tw_stock',
      quantity: 100,
      unitPrice: 1000,
      fee: 100,
    }),
    makeEvent(2, {
      accountId: 2,
      date: '2026-01-10',
      type: 'deposit',
      currency: 'TWD',
      amount: 100000,
    }),
    makeEvent(3, {
      accountId: 2,
      date: '2026-01-10',
      type: 'fx_exchange',
      currency: 'TWD',
      fromCurrency: 'TWD',
      fromAmount: 90000,
      toCurrency: 'USD',
      toAmount: 3000,
    }),
    makeEvent(4, {
      accountId: 2,
      date: '2026-01-15',
      type: 'buy',
      currency: 'USD',
      symbol: 'VOO',
      assetName: 'Vanguard S&P 500 ETF',
      assetType: 'us_etf',
      quantity: 5,
      unitPrice: 500,
      fee: 10,
    }),
    makeEvent(5, {
      accountId: 1,
      date: '2026-02-10',
      type: 'sell',
      currency: 'TWD',
      symbol: '2330',
      assetName: '台積電',
      assetType: 'tw_stock',
      quantity: 50,
      unitPrice: 1200,
      fee: 50,
      tax: 180,
      allocationMode: 'fifo',
    }),
    makeEvent(6, {
      accountId: 1,
      date: '2026-03-15',
      type: 'buy',
      currency: 'TWD',
      symbol: '0050',
      assetName: '元大台灣50',
      assetType: 'tw_etf',
      quantity: 200,
      unitPrice: 200,
      fee: 50,
    }),
    makeEvent(7, {
      accountId: 1,
      date: '2026-03-20',
      type: 'dividend',
      currency: 'TWD',
      symbol: '2330',
      assetName: '台積電',
      amount: 1000,
    }),
    makeEvent(8, {
      accountId: 2,
      date: '2026-04-05',
      type: 'dividend',
      currency: 'USD',
      symbol: 'VOO',
      assetName: 'Vanguard S&P 500 ETF',
      amount: 100,
      fee: 30,
    }),
    makeEvent(9, {
      accountId: 2,
      date: '2026-04-20',
      type: 'fx_exchange',
      currency: 'USD',
      fromCurrency: 'USD',
      fromAmount: 200,
      toCurrency: 'TWD',
      toAmount: 6400,
    }),
    makeEvent(10, {
      accountId: 1,
      date: '2026-05-10',
      type: 'buy',
      currency: 'TWD',
      symbol: 'FUND01',
      assetName: '全球科技基金',
      assetType: 'fund',
      quantity: 1000,
      unitPrice: 20,
      fee: 0,
    }),
    makeEvent(11, {
      accountId: 1,
      date: '2026-05-20',
      type: 'sell',
      currency: 'TWD',
      symbol: '2330',
      assetName: '台積電',
      assetType: 'tw_stock',
      quantity: 20,
      unitPrice: 900,
      fee: 20,
      tax: 54,
      allocationMode: 'fifo',
    }),
  ];

  const priceSnapshots: MarketPriceSnapshot[] = [
    makePrice('2330', '2026-06-30', 1100, 'TWD', 'TWSE'),
    makePrice('0050', '2026-06-30', 210, 'TWD', 'TWSE'),
    makePrice('FUND01', '2026-06-30', 22, 'TWD', '台灣基金淨值'),
    makePrice('VOO', '2026-06-30', 540, 'USD', 'Yahoo Finance'),
  ];

  const fxSnapshots: MarketFxSnapshot[] = [
    makeFx('USD', '2026-01-10', 30),
    makeFx('USD', '2026-04-05', 30),
    makeFx('USD', '2026-04-20', 32),
    makeFx('USD', '2026-06-30', 32),
  ];

  return { accounts, events, priceSnapshots, fxSnapshots };
}

describe('投資報表計算引擎 (reportEngine)', () => {
  // 1. calculateXirr 年化內部報酬率
  describe('calculateXirr - 年化內部報酬率計算', () => {
    it('單筆投入與一年後終值應計算出精確 XIRR（-100,000 於 2026-01-01，+120,000 於 2027-01-01 約為 0.20）', () => {
      const rate = calculateXirr([
        { date: '2026-01-01', amount: -100000 },
        { date: '2027-01-01', amount: 120000 },
      ]);

      expect(rate).not.toBeNull();
      expect(rate!).toBeCloseTo(0.2, 6);
    });

    it('應正確計算多年度複利與負報酬 XIRR', () => {
      const twoYearPositive = calculateXirr([
        { date: '2026-01-01', amount: -100000 },
        { date: '2028-01-01', amount: 121000 },
      ]);
      expect(twoYearPositive).not.toBeNull();
      expect(twoYearPositive!).toBeCloseTo(0.1, 6);

      const oneYearLoss = calculateXirr([
        { date: '2026-01-01', amount: -100000 },
        { date: '2027-01-01', amount: 85000 },
      ]);
      expect(oneYearLoss).not.toBeNull();
      expect(oneYearLoss!).toBeCloseTo(-0.15, 6);
    });

    it('多筆不規則日期現金流（投入／追加／出金／期末終值）應收斂且 NPV 趨近於 0，且不受輸入順序影響', () => {
      const cashFlows = [
        { date: '2026-01-01', amount: -100000 },
        { date: '2026-04-11', amount: -50000 },
        { date: '2026-09-08', amount: 30000 },
        { date: '2027-01-01', amount: 145000 },
      ];

      const rate = calculateXirr(cashFlows);
      expect(rate).not.toBeNull();
      expect(Number.isFinite(rate!)).toBe(true);
      expect(rate!).toBeGreaterThan(0);

      const npv = computeXirrNpv(cashFlows, rate!);
      expect(Math.abs(npv)).toBeLessThan(1e-3);

      const shuffledRate = calculateXirr([
        cashFlows[2],
        cashFlows[0],
        cashFlows[3],
        cashFlows[1],
      ]);
      expect(shuffledRate).not.toBeNull();
      expect(shuffledRate!).toBeCloseTo(rate!, 6);
    });

    it('無效現金流（空陣列、單筆、全正、全負、同日 0 天、全零）應安全回傳 null', () => {
      expect(calculateXirr([])).toBeNull();
      expect(calculateXirr([{ date: '2026-01-01', amount: -100000 }])).toBeNull();
      expect(
        calculateXirr([
          { date: '2026-01-01', amount: 50000 },
          { date: '2026-06-01', amount: 60000 },
        ]),
      ).toBeNull();
      expect(
        calculateXirr([
          { date: '2026-01-01', amount: -50000 },
          { date: '2026-06-01', amount: -60000 },
        ]),
      ).toBeNull();
      expect(
        calculateXirr([
          { date: '2026-01-01', amount: -100000 },
          { date: '2026-01-01', amount: 120000 },
        ]),
      ).toBeNull();
      expect(
        calculateXirr([
          { date: '2026-01-01', amount: 0 },
          { date: '2027-01-01', amount: 0 },
        ]),
      ).toBeNull();
    });
  });

  describe('generateInvestmentReport - 區間績效總覽 (overview)', () => {
    it('全帳戶全區間（2026-01-01 ~ 2026-06-30）各項總覽指標與 XIRR 應與獨立手算完全相符', () => {
      const { accounts, events, priceSnapshots, fxSnapshots } =
        buildComprehensiveScenarioData();

      const report = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        fxSnapshots,
        startDate: '2026-01-01',
        endDate: '2026-06-30',
        periodBucket: 'month',
      });

      const { overview } = report;

      expect(overview.netCapitalTwd).toBe(300000);
      expect(overview.totalCashTwd).toBe(146466);
      expect(overview.totalCostTwd).toBe(165380);
      expect(overview.totalMarketValueTwd).toBe(183400);
      expect(overview.unrealizedPnlTwd).toBe(18020);
      expect(overview.totalAssetsTwd).toBe(329866);

      const twdCash = overview.cashBalances.find((c) => c.currency === 'TWD');
      const usdCash = overview.cashBalances.find((c) => c.currency === 'USD');
      expect(twdCash).toBeDefined();
      expect(twdCash!.balance).toBe(134946);
      expect(twdCash!.twdEquivalent).toBe(134946);
      expect(usdCash).toBeDefined();
      expect(usdCash!.balance).toBe(360);
      expect(usdCash!.fxRateToTwd).toBe(32);
      expect(usdCash!.twdEquivalent).toBe(11520);

      expect(overview.realizedTradingPnlTwd).toBe(7626);
      expect(overview.dividendTwd).toBe(3100);
      expect(overview.realizedFxPnlTwd).toBe(400);
      expect(overview.totalFeesTwd).toBe(1654);

      // 4. 總報酬金額、報酬率與 XIRR
      expect(overview.totalReturnTwd).toBe(29866);
      expect(overview.totalReturnRate).toBeCloseTo(29866 / 300000, 6);

      // 未滿 1 年（180 天）依 GIPS 規範不予年化外推，XIRR 必為 null
      expect(overview.xirr).toBeNull();

      // 確認跨越滿 1 年（>= 365 天）時 calculateXirr 可正常收斂回傳年化報酬率
      const fullYearXirr = calculateXirr([
        { date: '2026-01-01', amount: -200000 },
        { date: '2026-01-10', amount: -100000 },
        { date: '2027-01-01', amount: 329866 },
      ]);
      expect(fullYearXirr).not.toBeNull();
      expect(fullYearXirr!).toBeGreaterThan(0.09);
    });

    it('指定單一帳戶 (accountId: 1) 時，應僅統計該帳戶之資產、現金與區間損益', () => {
      const { accounts, events, priceSnapshots, fxSnapshots } =
        buildComprehensiveScenarioData();

      const report = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        fxSnapshots,
        accountId: 1,
        startDate: '2026-01-01',
        endDate: '2026-06-30',
      });

      const { overview } = report;
      expect(overview.netCapitalTwd).toBe(200000);
      expect(overview.totalCashTwd).toBe(118546);
      expect(overview.totalCostTwd).toBe(90080);
      expect(overview.totalMarketValueTwd).toBe(97000);
      expect(overview.unrealizedPnlTwd).toBe(6920);
      expect(overview.totalAssetsTwd).toBe(215546);
      expect(overview.realizedTradingPnlTwd).toBe(7626);
      expect(overview.dividendTwd).toBe(1000);
      expect(overview.realizedFxPnlTwd).toBe(0);
      expect(overview.totalFeesTwd).toBe(454);
    });

    it('指定子區間 (2026-04-01 ~ 2026-06-30) 時，區間已實現價差／配息／匯差／費用應僅計入該區間內事件，且期初已發生之帳戶狀態仍完整延續', () => {
      const { accounts, events, priceSnapshots, fxSnapshots } =
        buildComprehensiveScenarioData();

      const report = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        fxSnapshots,
        startDate: '2026-04-01',
        endDate: '2026-06-30',
      });

      const { overview } = report;
      expect(overview.totalAssetsTwd).toBe(329866);
      expect(overview.netCapitalTwd).toBe(300000);

      expect(overview.realizedTradingPnlTwd).toBe(-2094);
      expect(overview.dividendTwd).toBe(2100);
      expect(overview.realizedFxPnlTwd).toBe(400);
      expect(overview.totalFeesTwd).toBe(974);
    });
  });

  describe('generateInvestmentReport - 4 維度資產配置 (allocations)', () => {
    it('應正確產出 byAssetClass（股票／ETF／基金／現金）、byAccount 與 byCurrency，且各維度 ratio 加總等於 1', () => {
      const { accounts, events, priceSnapshots, fxSnapshots } =
        buildComprehensiveScenarioData();

      const { allocations } = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        fxSnapshots,
        startDate: '2026-01-01',
        endDate: '2026-06-30',
      });

      const stockSlice = allocations.byAssetClass.find((s) => s.label === '股票');
      const etfSlice = allocations.byAssetClass.find((s) => s.label === 'ETF');
      const fundSlice = allocations.byAssetClass.find((s) => s.label === '基金');
      const cashSlice = allocations.byAssetClass.find((s) => s.label === '現金');

      expect(stockSlice?.amountTwd).toBe(33000);
      expect(etfSlice?.amountTwd).toBe(128400);
      expect(fundSlice?.amountTwd).toBe(22000);
      expect(cashSlice?.amountTwd).toBe(146466);

      const acc1Slice = allocations.byAccount.find((s) => s.label === '台股主帳戶');
      const acc2Slice = allocations.byAccount.find((s) => s.label === '美股複委託');
      expect(acc1Slice?.amountTwd).toBe(215546);
      expect(acc2Slice?.amountTwd).toBe(114320);

      const twdSlice = allocations.byCurrency.find((s) => s.label === 'TWD');
      const usdSlice = allocations.byCurrency.find((s) => s.label === 'USD');
      expect(twdSlice?.amountTwd).toBe(231946);
      expect(usdSlice?.amountTwd).toBe(97920);

      for (const dimension of [
        allocations.bySymbolTop5,
        allocations.byAssetClass,
        allocations.byAccount,
        allocations.byCurrency,
      ]) {
        expect(dimension.length).toBeGreaterThan(0);
        const sumRatio = dimension.reduce((acc, item) => acc + item.ratio, 0);
        expect(sumRatio).toBeCloseTo(1, 6);
      }
    });

    it('當持有標的超過 5 檔時，bySymbolTop5 應保留前 5 大標的並將其餘標的合併為「其他」，且 ratio 加總等於 1', () => {
      const accounts = [makeAccount(1, 210000, '2026-01-01', '集中帳戶')];
      const holdingsSpec = [
        { symbol: 'AAA', qty: 60 },
        { symbol: 'BBB', qty: 50 },
        { symbol: 'CCC', qty: 40 },
        { symbol: 'DDD', qty: 30 },
        { symbol: 'EEE', qty: 20 },
        { symbol: 'FFF', qty: 5 },
        { symbol: 'GGG', qty: 5 },
      ];

      const events: InvestmentEvent[] = holdingsSpec.map((item, idx) =>
        makeEvent(idx + 1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'buy',
          currency: 'TWD',
          symbol: item.symbol,
          assetName: `標的_${item.symbol}`,
          assetType: 'tw_stock',
          quantity: item.qty,
          unitPrice: 1000,
          fee: 0,
        }),
      );

      const priceSnapshots: MarketPriceSnapshot[] = holdingsSpec.map((item) =>
        makePrice(item.symbol, '2026-01-31', 1000),
      );

      const { allocations } = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        startDate: '2026-01-01',
        endDate: '2026-01-31',
      });

      const top5 = allocations.bySymbolTop5;
      expect(top5).toHaveLength(6);
      expect(top5.slice(0, 5).map((s) => s.amountTwd)).toEqual([
        60000, 50000, 40000, 30000, 20000,
      ]);

      const otherSlice = top5[5];
      expect(otherSlice.label).toBe('其他');
      expect(otherSlice.amountTwd).toBe(10000);

      const ratioSum = top5.reduce((sum, item) => sum + item.ratio, 0);
      expect(ratioSum).toBeCloseTo(1, 6);
    });
  });

  describe('generateInvestmentReport - 區間已實現損益與配息分桶 (periodPnlBars)', () => {
    it('應支援 periodBucket = "month" | "quarter" | "year" 正確分桶並彙總價差、匯差與配息', () => {
      const { accounts, events, priceSnapshots, fxSnapshots } =
        buildComprehensiveScenarioData();

      const monthlyReport = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        fxSnapshots,
        startDate: '2026-01-01',
        endDate: '2026-06-30',
        periodBucket: 'month',
      });

      expect(monthlyReport.periodPnlBars.map((b) => b.period)).toEqual([
        '2026-01',
        '2026-02',
        '2026-03',
        '2026-04',
        '2026-05',
        '2026-06',
      ]);

      const febBar = monthlyReport.periodPnlBars.find((b) => b.period === '2026-02')!;
      expect(febBar.realizedTradingPnlTwd).toBe(9720);
      expect(febBar.realizedFxPnlTwd).toBe(0);
      expect(febBar.dividendTwd).toBe(0);

      const marBar = monthlyReport.periodPnlBars.find((b) => b.period === '2026-03')!;
      expect(marBar.dividendTwd).toBe(1000);

      const aprBar = monthlyReport.periodPnlBars.find((b) => b.period === '2026-04')!;
      expect(aprBar.realizedFxPnlTwd).toBe(400);
      expect(aprBar.dividendTwd).toBe(2100);

      const mayBar = monthlyReport.periodPnlBars.find((b) => b.period === '2026-05')!;
      expect(mayBar.realizedTradingPnlTwd).toBe(-2094);

      const quarterlyReport = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        fxSnapshots,
        startDate: '2026-01-01',
        endDate: '2026-06-30',
        periodBucket: 'quarter',
      });

      expect(quarterlyReport.periodPnlBars.map((b) => b.period)).toEqual([
        '2026-Q1',
        '2026-Q2',
      ]);
      expect(quarterlyReport.periodPnlBars[0]).toMatchObject({
        period: '2026-Q1',
        realizedTradingPnlTwd: 9720,
        realizedFxPnlTwd: 0,
        dividendTwd: 1000,
      });
      expect(quarterlyReport.periodPnlBars[1]).toMatchObject({
        period: '2026-Q2',
        realizedTradingPnlTwd: -2094,
        realizedFxPnlTwd: 400,
        dividendTwd: 2100,
      });

      const yearlyReport = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        fxSnapshots,
        startDate: '2026-01-01',
        endDate: '2026-06-30',
        periodBucket: 'year',
      });

      expect(yearlyReport.periodPnlBars).toHaveLength(1);
      expect(yearlyReport.periodPnlBars[0]).toMatchObject({
        period: '2026',
        realizedTradingPnlTwd: 7626,
        realizedFxPnlTwd: 400,
        dividendTwd: 3100,
      });
    });
  });

  describe('generateInvestmentReport - 標的績效排行表 (symbolRankings)', () => {
    it('應正確計算各標的交易次數、已實現損益、配息、未實現損益、勝率、累計費用、總報酬率與 openLots 批次明細', () => {
      const { accounts, events, priceSnapshots, fxSnapshots } =
        buildComprehensiveScenarioData();

      const { symbolRankings } = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        fxSnapshots,
        startDate: '2026-01-01',
        endDate: '2026-06-30',
      });

      const tsmc = symbolRankings.find((r) => r.symbol === '2330');
      expect(tsmc).toBeDefined();
      expect(tsmc!.tradeCount).toBe(3);
      expect(tsmc!.sellCount).toBe(2);
      expect(tsmc!.winSellCount).toBe(1);
      expect(tsmc!.winRate).toBeCloseTo(0.5, 6);
      expect(tsmc!.realizedPnlTwd).toBe(7626);
      expect(tsmc!.dividendTwd).toBe(1000);
      expect(tsmc!.unrealizedPnlTwd).toBe(2970);
      expect(tsmc!.totalFeesTwd).toBe(404);
      expect(tsmc!.totalReturnTwd).toBe(11596);
      expect(tsmc!.totalReturnRate).toBeCloseTo(11596 / 100100, 5);
      expect(tsmc!.openLots).toHaveLength(1);
      expect(tsmc!.openLots[0]).toMatchObject({
        buyEventId: 1,
        remainingQuantity: 30,
        remainingTwdCost: 30030,
      });

      const voo = symbolRankings.find((r) => r.symbol === 'VOO');
      expect(voo).toBeDefined();
      expect(voo!.tradeCount).toBe(1);
      expect(voo!.sellCount).toBe(0);
      expect(voo!.winRate).toBeNull();
      expect(voo!.realizedPnlTwd).toBe(0);
      expect(voo!.dividendTwd).toBe(2100);
      expect(voo!.unrealizedPnlTwd).toBe(11100);
      expect(voo!.totalFeesTwd).toBe(1200);
      expect(voo!.totalReturnTwd).toBe(13200);
      expect(voo!.openLots).toHaveLength(1);
      expect(voo!.openLots[0].remainingQuantity).toBe(5);
    });
  });

  describe('generateInvestmentReport - 日線走勢與最大回撤 (dailySeries)', () => {
    it('休市日應自動沿用前日市價與匯率 (LOCF)，並正確繪製每日總資產與累積淨投入及計算最大回撤', () => {
      const accounts = [makeAccount(1, 100000, '2026-01-01', '台股測試帳戶')];
      const events: InvestmentEvent[] = [
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-01',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 1000,
          fee: 0,
        }),
      ];

      // 1/03 ~ 1/04: 休市（無快照 -> LOCF 維持 120,000）
      const priceSnapshots: MarketPriceSnapshot[] = [
        makePrice('2330', '2026-01-01', 1000),
        makePrice('2330', '2026-01-02', 1200),
        makePrice('2330', '2026-01-05', 960),
        makePrice('2330', '2026-01-06', 1500),
        makePrice('2330', '2026-01-07', 1125),
      ];

      const { dailySeries } = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        startDate: '2026-01-01',
        endDate: '2026-01-07',
      });

      expect(dailySeries.points).toHaveLength(7);
      expect(dailySeries.points.map((p) => p.date)).toEqual([
        '2026-01-01',
        '2026-01-02',
        '2026-01-03',
        '2026-01-04',
        '2026-01-05',
        '2026-01-06',
        '2026-01-07',
      ]);

      expect(dailySeries.points[2].totalAssetsTwd).toBe(120000);
      expect(dailySeries.points[3].totalAssetsTwd).toBe(120000);
      for (const pt of dailySeries.points) {
        expect(pt.netCapitalTwd).toBe(100000);
      }

      expect(dailySeries.peakDate).toBe('2026-01-06');
      expect(dailySeries.troughDate).toBe('2026-01-07');
      expect(dailySeries.maxDrawdownAmountTwd).toBe(37500);
      expect(dailySeries.maxDrawdownRate).toBeCloseTo(0.25, 6);
    });

    it('外幣標的於休市日應同時對股價與匯率執行 LOCF 沿用', () => {
      const accounts = [makeAccount(1, 30000, '2026-01-01', '美股帳戶')];
      const events: InvestmentEvent[] = [
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-01',
          type: 'fx_exchange',
          currency: 'TWD',
          fromCurrency: 'TWD',
          fromAmount: 30000,
          toCurrency: 'USD',
          toAmount: 1000,
        }),
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-01',
          type: 'buy',
          currency: 'USD',
          symbol: 'VOO',
          assetType: 'us_etf',
          quantity: 2,
          unitPrice: 500,
          fee: 0,
        }),
      ];

      const priceSnapshots = [
        makePrice('VOO', '2026-01-01', 500, 'USD', 'Yahoo Finance'),
        makePrice('VOO', '2026-01-02', 520, 'USD', 'Yahoo Finance'),
      ];
      const fxSnapshots = [
        makeFx('USD', '2026-01-01', 30),
        makeFx('USD', '2026-01-02', 31),
      ];

      const { dailySeries } = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        fxSnapshots,
        startDate: '2026-01-01',
        endDate: '2026-01-03',
      });

      expect(dailySeries.points.map((p) => p.totalAssetsTwd)).toEqual([
        30000, // 2 * 500 * 30
        32240, // 2 * 520 * 31
        32240, // 1/03 休市日沿用 520 USD 與 31 TWD/USD
      ]);
      expect(dailySeries.maxDrawdownAmountTwd).toBe(0);
      expect(dailySeries.maxDrawdownRate).toBe(0);
    });

    it('期間內曾出現負台幣與負外幣現金餘額（先買後補入金）時，日線走勢、overview.totalCashTwd、cashBalances 與報酬率皆須忠實扣減負現金，且外幣負餘額匯率不可退回 1', () => {
      const accounts = [makeAccount(1, 10000, '2026-01-01', '負現金測試帳戶')];
      const events: InvestmentEvent[] = [
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 6000,
          toCurrency: 'USD',
          toAmount: 200,
        }),
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-02',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetName: '台積電',
          assetType: 'tw_stock',
          quantity: 20,
          unitPrice: 1000,
          fee: 0,
        }),
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-02',
          type: 'buy',
          currency: 'USD',
          symbol: 'AAPL',
          assetName: 'Apple',
          assetType: 'us_stock',
          quantity: 5,
          unitPrice: 100,
          fee: 0,
        }),
        makeEvent(4, {
          accountId: 1,
          date: '2026-01-04',
          type: 'deposit',
          currency: 'TWD',
          amount: 20000,
        }),
      ];

      const priceSnapshots: MarketPriceSnapshot[] = [
        makePrice('2330', '2026-01-02', 1000, 'TWD', 'TWSE'),
        makePrice('2330', '2026-01-05', 1100, 'TWD', 'TWSE'),
        makePrice('AAPL', '2026-01-02', 100, 'USD', 'Yahoo Finance'),
        makePrice('AAPL', '2026-01-05', 120, 'USD', 'Yahoo Finance'),
      ];
      const fxSnapshots: MarketFxSnapshot[] = [
        makeFx('USD', '2026-01-02', 30),
        makeFx('USD', '2026-01-05', 32),
      ];

      const report = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        fxSnapshots,
        startDate: '2026-01-01',
        endDate: '2026-01-05',
      });

      expect(report.dailySeries.points.map((p) => p.cashTwd)).toEqual([
        10000,
        -25000,
        -25000,
        -5000,
        -5600,
      ]);
      expect(report.dailySeries.points.map((p) => p.marketValueTwd)).toEqual([
        0,
        35000,
        35000,
        35000,
        41200,
      ]);
      expect(report.dailySeries.points.map((p) => p.totalAssetsTwd)).toEqual([
        10000,
        10000,
        10000,
        30000,
        35600,
      ]);

      const { overview } = report;
      expect(overview.netCapitalTwd).toBe(30000);
      expect(overview.totalCashTwd).toBeCloseTo(-5600, 6);
      expect(overview.totalMarketValueTwd).toBeCloseTo(41200, 6);
      expect(overview.totalAssetsTwd).toBeCloseTo(35600, 6);
      expect(overview.totalReturnTwd).toBeCloseTo(5600, 6);
      expect(overview.totalReturnRate).toBeCloseTo(5600 / 30000, 6);

      const twdCash = overview.cashBalances.find((c) => c.currency === 'TWD');
      const usdCash = overview.cashBalances.find((c) => c.currency === 'USD');
      expect(twdCash).toBeDefined();
      expect(twdCash!.balance).toBeCloseTo(4000, 6);
      expect(twdCash!.twdEquivalent).toBeCloseTo(4000, 6);

      expect(usdCash).toBeDefined();
      expect(usdCash!.balance).toBeCloseTo(-300, 6);
      expect(usdCash!.fxRateToTwd).toBeCloseTo(32, 6);
      expect(usdCash!.twdEquivalent).toBeCloseTo(-9600, 6);

      const noFxReport = generateInvestmentReport({
        accounts,
        events,
        priceSnapshots,
        fxSnapshots: [],
        startDate: '2026-01-01',
        endDate: '2026-01-05',
      });
      const usdCashNoFx = noFxReport.overview.cashBalances.find((c) => c.currency === 'USD');
      expect(usdCashNoFx).toBeDefined();
      expect(usdCashNoFx!.balance).toBeCloseTo(-300, 6);
      expect(usdCashNoFx!.fxRateToTwd).toBeCloseTo(30, 6);
      expect(usdCashNoFx!.twdEquivalent).toBeCloseTo(-9000, 6);
      expect(noFxReport.overview.totalCashTwd).toBeCloseTo(-5000, 6);
    });
  });
});

