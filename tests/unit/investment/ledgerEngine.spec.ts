import { describe, it, expect } from 'vitest';
import {
  EVENT_TYPE_PRIORITY,
  LEDGER_EPSILON,
  replayLedger,
  validateLedgerMutation,
  getAvailableLotsForSell,
  computeFifoAllocations,
} from '@/investment/engine/ledgerEngine';
import type {
  InvestmentAccount,
  InvestmentEvent,
  MarketPriceSnapshot,
  MarketFxSnapshot,
} from '@/types/investment';

/** 建立測試用投資帳戶輔助函式 */
function makeAccount(
  id: number,
  initialCapitalTwd: number,
  initialCapitalDate = '2026-01-01',
  name = `帳戶_${id}`,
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

/** 建立測試用投資事件輔助函式（相容 PR 2 擴充欄位 tradeKind / incomeCategory） */
type TestInvestmentEventInput = Partial<InvestmentEvent> &
  Pick<InvestmentEvent, 'accountId' | 'date' | 'type' | 'currency'> & {
    tradeKind?: 'market' | 'ipo';
    incomeCategory?: 'dividend' | 'securities_lending' | 'interest';
  };

function makeEvent(id: number, overrides: TestInvestmentEventInput): InvestmentEvent {
  return {
    id,
    createdAt: 1000 + id,
    updatedAt: 1000 + id,
    ...overrides,
  } as InvestmentEvent;
}

describe('投資帳務個別辨認損益與資金重放引擎 (ledgerEngine)', () => {
  describe('核心常數與優先序定義', () => {
    it('LEDGER_EPSILON 應為 1e-8 且 EVENT_TYPE_PRIORITY 應符合同日固定優先序', () => {
      expect(LEDGER_EPSILON).toBe(1e-8);
      expect(EVENT_TYPE_PRIORITY.deposit).toBeLessThan(EVENT_TYPE_PRIORITY.dividend);
      expect(EVENT_TYPE_PRIORITY.dividend).toBeLessThan(EVENT_TYPE_PRIORITY.fx_exchange);
      expect(EVENT_TYPE_PRIORITY.fx_exchange).toBeLessThan(EVENT_TYPE_PRIORITY.corporate_action);
      expect(EVENT_TYPE_PRIORITY.corporate_action).toBeLessThan(EVENT_TYPE_PRIORITY.buy);
      expect(EVENT_TYPE_PRIORITY.buy).toBeLessThan(EVENT_TYPE_PRIORITY.sell);
      expect(EVENT_TYPE_PRIORITY.sell).toBeLessThan(EVENT_TYPE_PRIORITY.withdraw);
    });
  });

  describe('場景 1：台幣起始資金、入金、出金與 NON_TWD_DEPOSIT 防呆', () => {
    it('應正確累計起始資金、台幣入金與台幣出金並反映於現金池與淨投入本金', () => {
      const accounts = [makeAccount(1, 100000, '2026-01-01', '台幣主帳戶')];
      const events: InvestmentEvent[] = [
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-05',
          type: 'deposit',
          currency: 'TWD',
          amount: 50000,
        }),
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-10',
          type: 'withdraw',
          currency: 'TWD',
          amount: 20000,
        }),
      ];

      const result = replayLedger(accounts, events);

      expect(result.valid).toBe(true);
      expect(result.issues).toEqual([]);
      // 100,000 + 50,000 - 20,000 = 130,000
      expect(result.accountStates[1].cashPools.TWD.balance).toBe(130000);
      expect(result.accountStates[1].netCapitalTwd).toBe(130000);
      expect(result.totalNetCapitalTwd).toBe(130000);
    });

    it('非台幣入金應以 NON_TWD_DEPOSIT 錯誤碼阻擋', () => {
      const accounts = [makeAccount(1, 100000, '2026-01-01')];
      const usdDeposit = makeEvent(1, {
        accountId: 1,
        date: '2026-01-05',
        type: 'deposit',
        currency: 'USD',
        amount: 1000,
      });

      const replayResult = replayLedger(accounts, [usdDeposit]);
      expect(replayResult.valid).toBe(false);
      expect(replayResult.issues.some((i) => i.code === 'NON_TWD_DEPOSIT')).toBe(true);
      const issue = replayResult.issues.find((i) => i.code === 'NON_TWD_DEPOSIT');
      expect(issue).toMatchObject({
        code: 'NON_TWD_DEPOSIT',
        date: '2026-01-05',
        accountId: 1,
        currency: 'USD',
      });

      const mutationCheck = validateLedgerMutation(accounts, [], {
        kind: 'upsert_event',
        event: usdDeposit,
      });
      expect(mutationCheck.valid).toBe(false);
      expect(mutationCheck.issues.some((i) => i.code === 'NON_TWD_DEPOSIT')).toBe(true);
    });
  });

  describe('場景 2：多幣別移動平均換匯成本與匯兌損益', () => {
    it('TWD → USD 兩次不同匯率換匯（含 feeCurrency: TWD 與 feeCurrency: USD）應正確計算加權平均成本', () => {
      const accounts = [makeAccount(1, 100000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        // 第一次：30,000 TWD + 100 TWD 手續費換得 1,000 USD -> 成本 30,100 TWD，得 1,000 USD，均匯 30.1
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 30000,
          toCurrency: 'USD',
          toAmount: 1000,
          fee: 100,
          feeCurrency: 'TWD',
        }),
        // 第二次：32,000 TWD 換得 1,000 USD，手續費 10 USD 自 USD 池扣除 -> 淨增 990 USD，台幣成本加 32,000
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-03',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 32000,
          toCurrency: 'USD',
          toAmount: 1000,
          fee: 10,
          feeCurrency: 'USD',
        }),
      ];

      const result = replayLedger(accounts, events);
      expect(result.valid).toBe(true);

      // TWD 剩餘：100,000 - 30,100 - 32,000 = 37,900
      expect(result.accountStates[1].cashPools.TWD.balance).toBeCloseTo(37900, 6);

      // USD 餘額：1,000 + (1,000 - 10) = 1,990
      // USD 台幣總成本：30,100 + 32,000 = 62,100
      // USD 均匯：62,100 / 1,990 ≈ 31.20603015
      const usdPool = result.accountStates[1].cashPools.USD;
      expect(usdPool.balance).toBeCloseTo(1990, 6);
      expect(usdPool.totalTwdCost).toBeCloseTo(62100, 6);
      expect(usdPool.avgRate).toBeCloseTo(62100 / 1990, 6);
      expect(usdPool.lastKnownAvgRate).toBeCloseTo(62100 / 1990, 6);
    });

    it('USD → JPY 外幣互轉應按 USD 均匯結轉台幣成本給 JPY，且不認列匯兌損益', () => {
      const accounts = [makeAccount(1, 100000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        // 30,000 TWD 換 1,000 USD（avgRate = 30）
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 30000,
          toCurrency: 'USD',
          toAmount: 1000,
          fee: 0,
        }),
        // 400 USD 換 60,000 JPY -> 結轉成本 400 * 30 = 12,000 TWD
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-05',
          type: 'fx_exchange',
          currency: 'JPY',
          fromCurrency: 'USD',
          fromAmount: 400,
          toCurrency: 'JPY',
          toAmount: 60000,
          fee: 0,
        }),
      ];

      const result = replayLedger(accounts, events);
      expect(result.valid).toBe(true);
      expect(result.realizedFxDetails).toHaveLength(0);

      const usdPool = result.accountStates[1].cashPools.USD;
      expect(usdPool.balance).toBeCloseTo(600, 6);
      expect(usdPool.totalTwdCost).toBeCloseTo(18000, 6);
      expect(usdPool.avgRate).toBeCloseTo(30, 6);

      const jpyPool = result.accountStates[1].cashPools.JPY;
      expect(jpyPool.balance).toBeCloseTo(60000, 6);
      expect(jpyPool.totalTwdCost).toBeCloseTo(12000, 6);
      expect(jpyPool.avgRate).toBeCloseTo(0.2, 6);
    });

    it('外幣買股依均匯扣減成本（均匯不變）；外幣池曾清零後再配息或賣股應沿用 lastKnownAvgRate', () => {
      const accounts = [makeAccount(1, 200000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        // 1. 換匯 31,000 TWD -> 1,000 USD (avgRate = 31)
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 31000,
          toCurrency: 'USD',
          toAmount: 1000,
          fee: 0,
        }),
        // 2. 先買 1 股 VOO（495 + fee 5 = 500 USD），此時池餘額 500 USD、均匯仍為 31
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-03',
          type: 'buy',
          currency: 'USD',
          symbol: 'VOO',
          assetName: 'Vanguard S&P 500 ETF',
          assetType: 'us_etf',
          quantity: 1,
          unitPrice: 495,
          fee: 5,
          feeCurrency: 'USD',
        }),
        // 3. 再買 1 股 VOO（495 + fee 5 = 500 USD），使 USD 現金池完全清零
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-04',
          type: 'buy',
          currency: 'USD',
          symbol: 'VOO',
          assetName: 'Vanguard S&P 500 ETF',
          assetType: 'us_etf',
          quantity: 1,
          unitPrice: 495,
          fee: 5,
          feeCurrency: 'USD',
        }),
      ];

      // 驗證清零瞬間：餘額為 0，但 lastKnownAvgRate 保留 31
      const zeroedState = replayLedger(accounts, events);
      expect(zeroedState.valid).toBe(true);
      expect(zeroedState.accountStates[1].cashPools.USD.balance).toBeCloseTo(0, 6);
      expect(zeroedState.accountStates[1].cashPools.USD.totalTwdCost).toBeCloseTo(0, 6);
      expect(zeroedState.accountStates[1].cashPools.USD.lastKnownAvgRate).toBeCloseTo(31, 6);

      // 驗證未清零前（僅執行至事件 2）：均匯維持 31 不變
      const midState = replayLedger(accounts, events.slice(0, 2));
      expect(midState.accountStates[1].cashPools.USD.balance).toBeCloseTo(500, 6);
      expect(midState.accountStates[1].cashPools.USD.totalTwdCost).toBeCloseTo(15500, 6);
      expect(midState.accountStates[1].cashPools.USD.avgRate).toBeCloseTo(31, 6);

      // 4. 清零後收到配息（總額 50 USD，預扣稅費 15 USD，淨額 35 USD）
      // 5. 清零後再賣出 1 股 VOO（520 - fee 5 = 515 USD）
      const fullEvents: InvestmentEvent[] = [
        ...events,
        makeEvent(4, {
          accountId: 1,
          date: '2026-01-10',
          type: 'dividend',
          currency: 'USD',
          symbol: 'VOO',
          assetName: 'Vanguard S&P 500 ETF',
          assetType: 'us_etf',
          amount: 50,
          fee: 15,
        }),
        makeEvent(5, {
          accountId: 1,
          date: '2026-01-15',
          type: 'sell',
          currency: 'USD',
          symbol: 'VOO',
          assetName: 'Vanguard S&P 500 ETF',
          assetType: 'us_etf',
          quantity: 1,
          unitPrice: 520,
          fee: 5,
          tax: 0,
        }),
      ];

      const finalResult = replayLedger(accounts, fullEvents);
      expect(finalResult.valid).toBe(true);

      // 驗證配息統計清單（原幣總額 50、扣費 15、淨額 35）
      expect(finalResult.dividendEvents).toHaveLength(1);
      expect(finalResult.dividendEvents[0]).toMatchObject({
        eventId: 4,
        accountId: 1,
        symbol: 'VOO',
        currency: 'USD',
        grossAmount: 50,
        fee: 15,
        netAmount: 35,
      });

      // 驗證 USD 池沿用 lastKnownAvgRate = 31：總流入 35 + 515 = 550 USD，台幣成本 550 * 31 = 17,050
      const finalUsd = finalResult.accountStates[1].cashPools.USD;
      expect(finalUsd.balance).toBeCloseTo(550, 6);
      expect(finalUsd.totalTwdCost).toBeCloseTo(17050, 6);
      expect(finalUsd.avgRate).toBeCloseTo(31, 6);

      // 驗證賣股損益：淨得 515 - 批 1 成本 500 = +15 USD
      expect(finalResult.realizedTrades).toHaveLength(1);
      expect(finalResult.realizedTrades[0]).toMatchObject({
        sellEventId: 5,
        netProceeds: 515,
        costBasis: 500,
        realizedPnl: 15,
      });
    });

    it('USD → TWD 換回與外幣出金應正式認列已實現匯兌損益 realizedFxPnl', () => {
      const accounts = [makeAccount(1, 100000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        // 30,000 TWD -> 1,000 USD (avgRate = 30)
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 30000,
          toCurrency: 'USD',
          toAmount: 1000,
          fee: 0,
        }),
        // 換回：400 USD 換 12,800 TWD，手續費 50 TWD -> 實得台幣 12,750，成本 400*30 = 12,000，匯差 +750
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-10',
          type: 'fx_exchange',
          currency: 'TWD',
          fromCurrency: 'USD',
          fromAmount: 400,
          toCurrency: 'TWD',
          toAmount: 12800,
          fee: 50,
          feeCurrency: 'TWD',
        }),
        // 外幣出金：200 USD，台幣等值 5,800 TWD -> 成本 200*30 = 6,000，匯差 -200
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-15',
          type: 'withdraw',
          currency: 'USD',
          amount: 200,
          twdEquivalent: 5800,
        }),
      ];

      const result = replayLedger(accounts, events);
      expect(result.valid).toBe(true);
      expect(result.realizedFxDetails).toHaveLength(2);

      expect(result.realizedFxDetails[0]).toMatchObject({
        eventId: 2,
        eventType: 'fx_exchange',
        currency: 'USD',
        foreignAmount: 400,
        twdProceeds: 12750,
        twdCostBasis: 12000,
        realizedFxPnl: 750,
      });

      expect(result.realizedFxDetails[1]).toMatchObject({
        eventId: 3,
        eventType: 'withdraw',
        currency: 'USD',
        foreignAmount: 200,
        twdProceeds: 5800,
        twdCostBasis: 6000,
        realizedFxPnl: -200,
      });

      // 剩餘 USD = 400，台幣成本 = 12,000；剩餘 TWD = 100,000 - 30,000 + 12,750 = 82,750
      expect(result.accountStates[1].cashPools.USD.balance).toBeCloseTo(400, 6);
      expect(result.accountStates[1].cashPools.USD.totalTwdCost).toBeCloseTo(12000, 6);
      expect(result.accountStates[1].cashPools.TWD.balance).toBeCloseTo(82750, 6);
      // 淨投入：起始 100,000 - 出金台幣等值 5,800 = 94,200
      expect(result.totalNetCapitalTwd).toBeCloseTo(94200, 6);
    });

    it('總資產與未實現損益應採用最新 priceSnapshots 與 fxSnapshots 重估台幣現值', () => {
      const accounts = [makeAccount(1, 100000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        // 60,000 TWD -> 2,000 USD (avgRate = 30)
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 60000,
          toCurrency: 'USD',
          toAmount: 2000,
          fee: 0,
        }),
        // 買入 AAPL 10 股 * 150 = 1,500 USD（帳面台幣成本 1,500 * 30 = 45,000 TWD）
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-05',
          type: 'buy',
          currency: 'USD',
          symbol: 'AAPL',
          assetName: 'Apple Inc.',
          assetType: 'us_stock',
          quantity: 10,
          unitPrice: 150,
          fee: 0,
        }),
      ];

      const priceSnapshots: MarketPriceSnapshot[] = [
        { symbol: 'AAPL', date: '2026-01-20', price: 160, currency: 'USD', source: 'Yahoo Finance', updatedAt: 1 },
        { symbol: 'AAPL', date: '2026-01-25', price: 180, currency: 'USD', source: 'Yahoo Finance', updatedAt: 2 },
      ];
      const fxSnapshots: MarketFxSnapshot[] = [
        { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-01-20', rate: 31, source: 'TWSE', updatedAt: 1 },
        { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-01-25', rate: 32, source: 'TWSE', updatedAt: 2 },
      ];

      const result = replayLedger(accounts, events, { priceSnapshots, fxSnapshots });
      expect(result.valid).toBe(true);
      expect(result.holdings).toHaveLength(1);

      const aapl = result.holdings[0];
      expect(aapl.symbol).toBe('AAPL');
      expect(aapl.totalQuantity).toBe(10);
      expect(aapl.totalCost).toBe(1500);
      expect(aapl.avgUnitCost).toBe(150);
      expect(aapl.currentPrice).toBe(180);
      expect(aapl.priceDate).toBe('2026-01-25');
      expect(aapl.priceSource).toBe('Yahoo Finance');
      expect(aapl.marketValue).toBe(1800);
      expect(aapl.unrealizedPnl).toBe(300);
      expect(aapl.unrealizedPnlRate).toBeCloseTo(0.2, 6);
      // 台幣重估：現值 1,800 * 最新匯率 32 = 57,600；買入台幣成本 1,500 * 30 = 45,000；未實現台幣損益 = 12,600
      expect(aapl.marketValueTwd).toBeCloseTo(57600, 6);
      expect(aapl.totalCostTwd).toBeCloseTo(45000, 6);
      expect(aapl.unrealizedPnlTwd).toBeCloseTo(12600, 6);
    });
  });

  describe('場景 3：同日事件固定優先序嚴格執行', () => {
    it('同日「先買後賣」當原現金餘額為 0 時，依固定優先序先買入產生暫時負現金並於賣出後結算回正，不應回報 NEGATIVE_CASH；但無庫存超賣仍應回報 OVERSOLD_LOT', () => {
      const accounts = [makeAccount(1, 50000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        // 2026-01-02 花光 50,000 買入 0050，現金歸零
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetType: 'tw_etf',
          quantity: 500,
          unitPrice: 100,
          fee: 0,
        }),
        // 2026-02-01 陣列故意先放賣出（可得 60,000），再放買入（需 40,000）
        // 依固定優先序先執行 buy（TWD 暫為 -40,000）再執行 sell（+60,000 -> +20,000），允許負現金過渡
        makeEvent(2, {
          accountId: 1,
          date: '2026-02-01',
          type: 'sell',
          currency: 'TWD',
          symbol: '0050',
          assetType: 'tw_etf',
          quantity: 500,
          unitPrice: 120,
          fee: 0,
          tax: 0,
        }),
        makeEvent(3, {
          accountId: 1,
          date: '2026-02-01',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetType: 'tw_stock',
          quantity: 40,
          unitPrice: 1000,
          fee: 0,
        }),
      ];

      const result = replayLedger(accounts, events);
      expect(result.valid).toBe(true);
      expect(result.issues.some((i) => i.code === 'NEGATIVE_CASH')).toBe(false);
      expect(result.accountStates[1].cashPools.TWD.balance).toBe(20000);
      expect(result.totalCashTwdEquivalent).toBe(20000);
      expect(result.holdings).toHaveLength(1);
      expect(result.holdings[0].symbol).toBe('2330');

      // 保護測試：同日先買後賣若沒有任何庫存或賣出超賣，仍應嚴格回報 OVERSOLD_LOT
      const oversellSameDayEvents: InvestmentEvent[] = [
        makeEvent(10, {
          accountId: 1,
          date: '2026-02-01',
          type: 'sell',
          currency: 'TWD',
          symbol: '2330',
          assetType: 'tw_stock',
          quantity: 60,
          unitPrice: 1100,
          fee: 0,
          tax: 0,
        }),
        makeEvent(11, {
          accountId: 1,
          date: '2026-02-01',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetType: 'tw_stock',
          quantity: 40,
          unitPrice: 1000,
          fee: 0,
        }),
      ];
      const oversellResult = replayLedger(accounts, oversellSameDayEvents);
      expect(oversellResult.valid).toBe(false);
      expect(oversellResult.issues.some((i) => i.code === 'OVERSOLD_LOT')).toBe(true);

      // 毫無庫存直接賣出 0050 也必須阻擋 OVERSOLD_LOT
      const nakedSellResult = replayLedger(accounts, [
        makeEvent(12, {
          accountId: 1,
          date: '2026-02-01',
          type: 'sell',
          currency: 'TWD',
          symbol: '0050',
          assetType: 'tw_etf',
          quantity: 10,
          unitPrice: 120,
          fee: 0,
          tax: 0,
        }),
      ]);
      expect(nakedSellResult.valid).toBe(false);
      expect(nakedSellResult.issues.some((i) => i.code === 'OVERSOLD_LOT')).toBe(true);
    });

    it('同日「入金 / 轉入 / 配息 / 換匯」先於「買入」，且「公司行動」先於「買賣」應順利執行成功', () => {
      const accounts = [
        makeAccount(1, 0, '2026-01-01', '帳戶甲'),
        makeAccount(2, 20000, '2026-01-01', '帳戶乙'),
      ];
      // 前一日在帳戶甲有 10 股 TSLA 供後續分割測試（由帳戶乙先買再轉？改用獨立帳戶丙或直接先入金買）
      const events: InvestmentEvent[] = [
        // 陣列故意把買入排在最前面，但同日有入金 + 轉入 + 配息 + 換匯提供資金
        makeEvent(1, {
          accountId: 1,
          date: '2026-02-01',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetType: 'tw_etf',
          quantity: 500,
          unitPrice: 100,
          fee: 0,
        }),
        // 入金 30,000 TWD（先於 buy）
        makeEvent(2, {
          accountId: 1,
          date: '2026-02-01',
          type: 'deposit',
          currency: 'TWD',
          amount: 30000,
        }),
        // 帳戶乙轉入 20,000 TWD 至帳戶甲（轉入先於 buy）
        makeEvent(3, {
          accountId: 2,
          date: '2026-02-01',
          type: 'transfer',
          currency: 'TWD',
          amount: 20000,
          targetAccountId: 1,
          fee: 0,
        }),
        // 同日再領配息 1,000 TWD、接著換匯出 1,000 TWD 換 30 USD，並用 30 USD 買入美股（均同一天完成）
        makeEvent(4, {
          accountId: 1,
          date: '2026-02-01',
          type: 'buy',
          currency: 'USD',
          symbol: 'KO',
          assetType: 'us_stock',
          quantity: 1,
          unitPrice: 30,
          fee: 0,
        }),
        makeEvent(5, {
          accountId: 1,
          date: '2026-02-01',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 1000,
          toCurrency: 'USD',
          toAmount: 30,
          fee: 0,
        }),
        makeEvent(6, {
          accountId: 1,
          date: '2026-02-01',
          type: 'dividend',
          currency: 'TWD',
          symbol: '0050',
          amount: 1000,
          fee: 0,
        }),
        // 隔日 2026-02-02：同日對 KO 執行 1 拆 4 公司行動（陣列先把賣 3 股放前面，靠優先序先拆股後賣出成功）
        makeEvent(7, {
          accountId: 1,
          date: '2026-02-02',
          type: 'sell',
          currency: 'USD',
          symbol: 'KO',
          assetType: 'us_stock',
          quantity: 3,
          unitPrice: 10,
          fee: 0,
        }),
        makeEvent(8, {
          accountId: 1,
          date: '2026-02-02',
          type: 'corporate_action',
          currency: 'USD',
          symbol: 'KO',
          actionKind: 'split',
          ratioNumerator: 4,
          ratioDenominator: 1,
        }),
      ];

      const result = replayLedger(accounts, events);
      expect(result.valid).toBe(true);
      expect(result.issues).toEqual([]);
      // 帳戶甲 TWD：30,000 + 20,000 + 1,000 - 1,000 - 50,000 = 0
      expect(result.accountStates[1].cashPools.TWD.balance).toBeCloseTo(0, 6);
      // 帳戶甲 KO 剩 4 - 3 = 1 股
      const koHolding = result.holdings.find((h) => h.accountId === 1 && h.symbol === 'KO');
      expect(koHolding?.totalQuantity).toBeCloseTo(1, 6);
    });
  });

  describe('場景 4：跨帳戶同幣別轉帳與異常阻擋', () => {
    it('台幣跨帳戶轉帳手續費應由轉出帳戶額外扣，且不改變整體淨投入本金', () => {
      const accounts = [
        makeAccount(1, 100000, '2026-01-01', '帳戶一'),
        makeAccount(2, 10000, '2026-01-01', '帳戶二'),
      ];
      const events: InvestmentEvent[] = [
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-05',
          type: 'transfer',
          currency: 'TWD',
          amount: 30000,
          fee: 15,
          feeCurrency: 'TWD',
          targetAccountId: 2,
        }),
      ];

      const result = replayLedger(accounts, events);
      expect(result.valid).toBe(true);
      expect(result.accountStates[1].cashPools.TWD.balance).toBe(69985);
      expect(result.accountStates[2].cashPools.TWD.balance).toBe(40000);
      expect(result.totalNetCapitalTwd).toBe(110000);
    });

    it('外幣同幣別跨帳戶轉帳應按轉出帳戶均匯結轉台幣成本給轉入帳戶，不認列匯差', () => {
      const accounts = [
        makeAccount(1, 100000, '2026-01-01', '帳戶一'),
        makeAccount(2, 100000, '2026-01-01', '帳戶二'),
      ];
      const events: InvestmentEvent[] = [
        // 帳戶一：30,000 TWD -> 1,000 USD (avgRate = 30)
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 30000,
          toCurrency: 'USD',
          toAmount: 1000,
          fee: 0,
        }),
        // 帳戶二：34,000 TWD -> 1,000 USD (avgRate = 34)
        makeEvent(2, {
          accountId: 2,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 34000,
          toCurrency: 'USD',
          toAmount: 1000,
          fee: 0,
        }),
        // 帳戶一轉出 500 USD（外幣手續費 0）至帳戶二 -> 結轉成本 500 * 30 = 15,000 TWD
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-05',
          type: 'transfer',
          currency: 'USD',
          amount: 500,
          fee: 0,
          targetAccountId: 2,
        }),
      ];

      const result = replayLedger(accounts, events);
      expect(result.valid).toBe(true);
      expect(result.realizedFxDetails).toHaveLength(0);

      expect(result.accountStates[1].cashPools.USD.balance).toBeCloseTo(500, 6);
      expect(result.accountStates[1].cashPools.USD.totalTwdCost).toBeCloseTo(15000, 6);
      expect(result.accountStates[1].cashPools.USD.avgRate).toBeCloseTo(30, 6);

      // 帳戶二：1,000 + 500 = 1,500 USD，成本 34,000 + 15,000 = 49,000 TWD
      expect(result.accountStates[2].cashPools.USD.balance).toBeCloseTo(1500, 6);
      expect(result.accountStates[2].cashPools.USD.totalTwdCost).toBeCloseTo(49000, 6);
      expect(result.accountStates[2].cashPools.USD.avgRate).toBeCloseTo(49000 / 1500, 6);
    });

    it('應嚴格阻擋同帳戶轉帳與跨幣別轉帳', () => {
      const accounts = [
        makeAccount(1, 100000, '2026-01-01'),
        makeAccount(2, 100000, '2026-01-01'),
      ];

      // 同帳戶轉帳
      const sameAccountTransfer = makeEvent(1, {
        accountId: 1,
        date: '2026-01-05',
        type: 'transfer',
        currency: 'TWD',
        amount: 10000,
        targetAccountId: 1,
      });
      const sameRes = replayLedger(accounts, [sameAccountTransfer]);
      expect(sameRes.valid).toBe(false);
      expect(sameRes.issues.length).toBeGreaterThan(0);

      // 跨幣別轉帳（例如帶入不同的 toCurrency）
      const crossCurrencyTransfer = makeEvent(2, {
        accountId: 1,
        date: '2026-01-05',
        type: 'transfer',
        currency: 'TWD',
        toCurrency: 'USD',
        amount: 30000,
        targetAccountId: 2,
      });
      const crossRes = replayLedger(accounts, [crossCurrencyTransfer]);
      expect(crossRes.valid).toBe(false);
      expect(crossRes.issues.length).toBeGreaterThan(0);
    });
  });

  describe('場景 5：個別辨認批次追蹤、FIFO 配對與浮點清倉尾差歸零', () => {
    it('應支援手動指定多筆買進批次（含部分沖銷）精算已實現損益與剩餘成本', () => {
      const accounts = [makeAccount(1, 500000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        // 批 101：100 股 * 500 + 71 = 50,071（每股 500.71）
        makeEvent(101, {
          accountId: 1,
          date: '2026-01-02',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 500,
          fee: 71,
        }),
        // 批 102：100 股 * 600 + 85 = 60,085（每股 600.85）
        makeEvent(102, {
          accountId: 1,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 600,
          fee: 85,
        }),
        // 賣出 120 股，指定先全沖批 102（100股），再沖批 101（20股）
        makeEvent(201, {
          accountId: 1,
          date: '2026-01-10',
          type: 'sell',
          currency: 'TWD',
          symbol: '2330',
          assetType: 'tw_stock',
          quantity: 120,
          unitPrice: 650,
          fee: 111,
          tax: 234,
          allocationMode: 'manual',
          lotAllocations: [
            { buyEventId: 102, quantity: 100 },
            { buyEventId: 101, quantity: 20 },
          ],
        }),
      ];

      const result = replayLedger(accounts, events);
      expect(result.valid).toBe(true);
      expect(result.realizedTrades).toHaveLength(1);

      const trade = result.realizedTrades[0];
      // gross = 78,000, net = 78,000 - 111 - 234 = 77,655
      // costBasis = 60,085 + 50,071 * (20 / 100) = 60,085 + 10,014.2 = 70,099.2
      // realizedPnl = 77,655 - 70,099.2 = 7,555.8
      expect(trade.sellEventId).toBe(201);
      expect(trade.allocationMode).toBe('manual');
      expect(trade.grossProceeds).toBeCloseTo(78000, 6);
      expect(trade.netProceeds).toBeCloseTo(77655, 6);
      expect(trade.costBasis).toBeCloseTo(70099.2, 6);
      expect(trade.realizedPnl).toBeCloseTo(7555.8, 6);

      // 剩餘持倉應為批 101 的 80 股，總成本 40,056.8
      expect(result.openLots).toHaveLength(1);
      expect(result.openLots[0].buyEventId).toBe(101);
      expect(result.openLots[0].remainingQuantity).toBeCloseTo(80, 6);
      expect(result.holdings[0].totalQuantity).toBeCloseTo(80, 6);
      expect(result.holdings[0].totalCost).toBeCloseTo(40056.8, 6);
    });

    it('getAvailableLotsForSell 與 computeFifoAllocations 應正確回傳當日前可用批次與 FIFO 配對，且未指定批次之賣出預設採 FIFO', () => {
      const accounts = [makeAccount(1, 500000, '2026-01-01')];
      const baseEvents: InvestmentEvent[] = [
        makeEvent(101, {
          accountId: 1,
          date: '2026-01-02',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetType: 'tw_etf',
          quantity: 100,
          unitPrice: 150,
          fee: 0,
        }),
        makeEvent(102, {
          accountId: 1,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetType: 'tw_etf',
          quantity: 100,
          unitPrice: 160,
          fee: 0,
        }),
        makeEvent(103, {
          accountId: 1,
          date: '2026-01-20',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetType: 'tw_etf',
          quantity: 50,
          unitPrice: 170,
          fee: 0,
        }),
      ];

      // 查詢 2026-01-10（含）前可用批次，不應包含 2026-01-20 的批 103
      const availableLots = getAvailableLotsForSell(accounts, baseEvents, 1, '0050', '2026-01-10');
      expect(availableLots.map((l) => l.buyEventId)).toEqual([101, 102]);

      const fifoAlloc = computeFifoAllocations(availableLots, 120);
      expect(fifoAlloc).toEqual([
        { buyEventId: 101, quantity: 100 },
        { buyEventId: 102, quantity: 20 },
      ]);

      // 未指定 lotAllocations 之賣出自動走 FIFO
      const autoSell = makeEvent(201, {
        accountId: 1,
        date: '2026-01-10',
        type: 'sell',
        currency: 'TWD',
        symbol: '0050',
        assetType: 'tw_etf',
        quantity: 120,
        unitPrice: 180,
        fee: 0,
        tax: 0,
      });

      const replay = replayLedger(accounts, [...baseEvents, autoSell]);
      expect(replay.valid).toBe(true);
      expect(replay.realizedTrades[0].allocationMode).toBe('fifo');
      expect(replay.realizedTrades[0].allocations).toEqual(fifoAlloc);
      // 成本 = 100*150 + 20*160 = 15,000 + 3,200 = 18,200；淨得 = 21,600；損益 = 3,400
      expect(replay.realizedTrades[0].costBasis).toBeCloseTo(18200, 6);
      expect(replay.realizedTrades[0].realizedPnl).toBeCloseTo(3400, 6);

      // 若編輯該筆賣出並傳入 excludeSellEventId=201，應能看回原本批 101 與 102 的完整可沖銷量
      const lotsForEdit = getAvailableLotsForSell(
        accounts,
        [...baseEvents, autoSell],
        1,
        '0050',
        '2026-01-10',
        201,
      );
      expect(lotsForEdit.map((l) => l.remainingQuantity)).toEqual([100, 100]);
    });

    it('清倉浮點尾差小於 1e-8 時應強制結轉全部剩餘成本並歸零，不留殘餘負數或殘渣', () => {
      const accounts = [makeAccount(1, 200000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        // 換匯 USD
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 150000,
          toCurrency: 'USD',
          toAmount: 5000,
          fee: 0,
        }),
        // 買入 0.3 股（總成本 3,000 USD）
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-03',
          type: 'buy',
          currency: 'USD',
          symbol: 'BTC_ETF',
          assetType: 'us_etf',
          quantity: 0.3,
          unitPrice: 10000,
          fee: 0,
        }),
        // 連續三次各賣出 0.1 股（0.3 - 0.1 - 0.1 - 0.1 在浮點運算會產生極小尾差）
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-04',
          type: 'sell',
          currency: 'USD',
          symbol: 'BTC_ETF',
          assetType: 'us_etf',
          quantity: 0.1,
          unitPrice: 11000,
          fee: 0,
          tax: 0,
        }),
        makeEvent(4, {
          accountId: 1,
          date: '2026-01-05',
          type: 'sell',
          currency: 'USD',
          symbol: 'BTC_ETF',
          assetType: 'us_etf',
          quantity: 0.1,
          unitPrice: 11000,
          fee: 0,
          tax: 0,
        }),
        makeEvent(5, {
          accountId: 1,
          date: '2026-01-06',
          type: 'sell',
          currency: 'USD',
          symbol: 'BTC_ETF',
          assetType: 'us_etf',
          quantity: 0.1,
          unitPrice: 11000,
          fee: 0,
          tax: 0,
        }),
      ];

      const result = replayLedger(accounts, events);
      expect(result.valid).toBe(true);
      expect(result.issues).toEqual([]);
      expect(result.openLots).toHaveLength(0);
      expect(result.holdings).toHaveLength(0);

      const totalCostBasis = result.realizedTrades.reduce((sum, t) => sum + t.costBasis, 0);
      expect(totalCostBasis).toBeCloseTo(3000, 10);
      expect(result.realizedTrades[2].costBasis).toBeGreaterThan(0);

      // 另外驗證買入 1.000000005 股後賣出 1 股（殘留 5e-9 < 1e-8）亦視為完全清倉
      const tinyResidueEvents: InvestmentEvent[] = [
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 150000,
          toCurrency: 'USD',
          toAmount: 5000,
          fee: 0,
        }),
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-03',
          type: 'buy',
          currency: 'USD',
          symbol: 'NVDA',
          assetType: 'us_stock',
          quantity: 1.000000005,
          unitPrice: 1000,
          fee: 0,
        }),
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-04',
          type: 'sell',
          currency: 'USD',
          symbol: 'NVDA',
          assetType: 'us_stock',
          quantity: 1,
          unitPrice: 1200,
          fee: 0,
          tax: 0,
        }),
      ];
      const tinyResult = replayLedger(accounts, tinyResidueEvents);
      expect(tinyResult.valid).toBe(true);
      expect(tinyResult.openLots).toHaveLength(0);
      expect(tinyResult.holdings).toHaveLength(0);
      expect(tinyResult.realizedTrades[0].costBasis).toBeCloseTo(1000.000005, 8);
    });
  });

  describe('場景 6：公司行動（split 分割與 reverse_split 反分割）', () => {
    it('split（1 拆 4）應使先前各批次剩餘股數 × 4 且各批次總成本維持不變', () => {
      const accounts = [makeAccount(1, 500000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 300000,
          toCurrency: 'USD',
          toAmount: 10000,
          fee: 0,
        }),
        // 批 2：10 股 * 400 = 4,000 USD
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-03',
          type: 'buy',
          currency: 'USD',
          symbol: 'AVGO',
          assetType: 'us_stock',
          quantity: 10,
          unitPrice: 400,
          fee: 0,
        }),
        // 批 3：5 股 * 500 = 2,500 USD
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-05',
          type: 'buy',
          currency: 'USD',
          symbol: 'AVGO',
          assetType: 'us_stock',
          quantity: 5,
          unitPrice: 500,
          fee: 0,
        }),
        // 1 拆 4
        makeEvent(4, {
          accountId: 1,
          date: '2026-01-10',
          type: 'corporate_action',
          currency: 'USD',
          symbol: 'AVGO',
          actionKind: 'split',
          ratioNumerator: 4,
          ratioDenominator: 1,
        }),
      ];

      const splitResult = replayLedger(accounts, events);
      expect(splitResult.valid).toBe(true);
      expect(splitResult.holdings[0].totalQuantity).toBeCloseTo(60, 6);
      expect(splitResult.holdings[0].totalCost).toBeCloseTo(6500, 6);
      expect(splitResult.holdings[0].avgUnitCost).toBeCloseTo(6500 / 60, 6);
      expect(splitResult.openLots.map((l) => l.remainingQuantity)).toEqual([40, 20]);

      // 分割後依新股數 FIFO 賣出 30 股（全自批 2 扣除，批 2 每股新成本為 4000 / 40 = 100）
      const afterSell = replayLedger(accounts, [
        ...events,
        makeEvent(5, {
          accountId: 1,
          date: '2026-01-15',
          type: 'sell',
          currency: 'USD',
          symbol: 'AVGO',
          assetType: 'us_stock',
          quantity: 30,
          unitPrice: 120,
          fee: 0,
          tax: 0,
        }),
      ]);
      expect(afterSell.realizedTrades[0].costBasis).toBeCloseTo(3000, 6);
      expect(afterSell.realizedTrades[0].realizedPnl).toBeCloseTo(600, 6);
    });

    it('reverse_split（4 合 1）應正確縮減股數，且支援 amount 畸零股退現沖減成本入現金池', () => {
      const accounts = [makeAccount(1, 200000, '2026-01-01')];
      const baseFx = makeEvent(1, {
        accountId: 1,
        date: '2026-01-02',
        type: 'fx_exchange',
        currency: 'USD',
        fromCurrency: 'TWD',
        fromAmount: 150000,
        toCurrency: 'USD',
        toAmount: 5000,
        fee: 0,
      });

      // 子情境 A：整除無畸零股退現（40 股 4 合 1 -> 10 股，成本維持 4,000）
      const exactEvents: InvestmentEvent[] = [
        baseFx,
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-03',
          type: 'buy',
          currency: 'USD',
          symbol: 'XYZ',
          assetType: 'us_stock',
          quantity: 40,
          unitPrice: 100,
          fee: 0,
        }),
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-10',
          type: 'corporate_action',
          currency: 'USD',
          symbol: 'XYZ',
          actionKind: 'reverse_split',
          ratioNumerator: 1,
          ratioDenominator: 4,
        }),
      ];
      const exactResult = replayLedger(accounts, exactEvents);
      expect(exactResult.valid).toBe(true);
      expect(exactResult.holdings[0].totalQuantity).toBeCloseTo(10, 6);
      expect(exactResult.holdings[0].totalCost).toBeCloseTo(4000, 6);
      expect(exactResult.accountStates[1].cashPools.USD.balance).toBeCloseTo(1000, 6);

      // 子情境 B：10 股 4 合 1（理論 2.5 股），含 amount = 200 USD 畸零股退現
      // 剩餘 2 股，退現 200 USD 入 USD 現金池，並沖減持倉成本 1,000 - 200 = 800 USD
      const fractionalEvents: InvestmentEvent[] = [
        baseFx,
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-03',
          type: 'buy',
          currency: 'USD',
          symbol: 'ABC',
          assetType: 'us_stock',
          quantity: 10,
          unitPrice: 100,
          fee: 0,
        }),
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-10',
          type: 'corporate_action',
          currency: 'USD',
          symbol: 'ABC',
          actionKind: 'reverse_split',
          ratioNumerator: 1,
          ratioDenominator: 4,
          amount: 200,
        }),
      ];
      const fracResult = replayLedger(accounts, fractionalEvents);
      expect(fracResult.valid).toBe(true);
      expect(fracResult.holdings[0].totalQuantity).toBeCloseTo(2, 6);
      expect(fracResult.holdings[0].totalCost).toBeCloseTo(800, 6);
      // 原本 5,000 - 買股 1,000 + 退現 200 = 4,200 USD
      expect(fracResult.accountStates[1].cashPools.USD.balance).toBeCloseTo(4200, 6);
    });
  });

  describe('場景 7：全時間序帳務重放與負現金／防呆驗證 validateLedgerMutation', () => {
    it('允許台幣與外幣現金池成為負值，並忠實計入 accountStates、totalCashTwdEquivalent 與 totalAssetsTwd', () => {
      const accounts = [makeAccount(1, 10000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        // 換匯 3,000 TWD -> 100 USD（均匯 30；剩餘 TWD 7,000）
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 3000,
          toCurrency: 'USD',
          toAmount: 100,
          fee: 0,
        }),
        // 買入台股 17,000 TWD，使 TWD 成為 -10,000
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetType: 'tw_stock',
          quantity: 17,
          unitPrice: 1000,
          fee: 0,
        }),
        // 買入美股 300 USD，使 USD 成為 -200
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-06',
          type: 'buy',
          currency: 'USD',
          symbol: 'AAPL',
          assetType: 'us_stock',
          quantity: 3,
          unitPrice: 100,
          fee: 0,
        }),
      ];

      const priceSnapshots: MarketPriceSnapshot[] = [
        { symbol: '2330', date: '2026-01-10', price: 1000, currency: 'TWD', source: 'TWSE', updatedAt: 1000 },
        { symbol: 'AAPL', date: '2026-01-10', price: 100, currency: 'USD', source: 'Yahoo', updatedAt: 1000 },
      ];
      const fxSnapshots: MarketFxSnapshot[] = [
        { baseCurrency: 'USD', quoteCurrency: 'TWD', date: '2026-01-10', rate: 32, source: 'Yahoo', updatedAt: 1000 },
      ];

      const result = replayLedger(accounts, events, { priceSnapshots, fxSnapshots });
      expect(result.valid).toBe(true);
      expect(result.issues.some((i) => i.code === 'NEGATIVE_CASH')).toBe(false);

      const twdPool = result.accountStates[1].cashPools.TWD;
      const usdPool = result.accountStates[1].cashPools.USD;
      expect(twdPool.balance).toBe(-10000);
      expect(usdPool.balance).toBe(-200);
      expect(usdPool.lastKnownAvgRate).toBeCloseTo(30, 6);

      // 總現金約當 = -10,000 + (-200 * 32) = -16,400（不可靜默略過或夾為 0）
      expect(result.totalCashTwdEquivalent).toBeCloseTo(-16400, 6);
      // 總持倉市值 = 17*1000 + 3*100*32 = 17,000 + 9,600 = 26,600
      expect(result.totalMarketValueTwd).toBeCloseTo(26600, 6);
      // 總資產 = -16,400 + 26,600 = 10,200
      expect(result.totalAssetsTwd).toBeCloseTo(10200, 6);
    });

    it('外幣負餘額跨 0 回補均匯：負餘額時保留 lastKnownAvgRate，換匯跨 0 回補為正數時應以本次入池匯率重算均匯', () => {
      const accounts = [makeAccount(1, 300000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        // 1. 換匯 3,000 TWD -> 100 USD（均匯 30）
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 3000,
          toCurrency: 'USD',
          toAmount: 100,
          fee: 0,
        }),
        // 2. 買股扣 300 USD -> USD 餘額成為 -200
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-05',
          type: 'buy',
          currency: 'USD',
          symbol: 'VOO',
          assetType: 'us_etf',
          quantity: 1,
          unitPrice: 300,
          fee: 0,
        }),
      ];

      const negativeResult = replayLedger(accounts, events);
      expect(negativeResult.valid).toBe(true);
      const usdDuringDebt = negativeResult.accountStates[1].cashPools.USD;
      expect(usdDuringDebt.balance).toBe(-200);
      // 負餘額期間 lastKnownAvgRate 維持 30，不可變負數或異常
      expect(usdDuringDebt.lastKnownAvgRate).toBeCloseTo(30, 6);

      // 3. 以匯率 32 換匯補入 250 USD（花費 8,000 TWD），使 USD 餘額跨 0 成為 +50 USD
      const crossZeroEvents: InvestmentEvent[] = [
        ...events,
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-10',
          type: 'fx_exchange',
          currency: 'USD',
          fromCurrency: 'TWD',
          fromAmount: 8000,
          toCurrency: 'USD',
          toAmount: 250,
          fee: 0,
        }),
      ];

      const positiveResult = replayLedger(accounts, crossZeroEvents);
      expect(positiveResult.valid).toBe(true);
      const usdAfterRecovery = positiveResult.accountStates[1].cashPools.USD;
      expect(usdAfterRecovery.balance).toBeCloseTo(50, 6);
      // 跨 0 回補後，新均匯必須等於本次入池匯率 32，totalTwdCost = 50 * 32 = 1600，絕不可因負債殘留而均匯暴衝
      expect(usdAfterRecovery.avgRate).toBeCloseTo(32, 6);
      expect(usdAfterRecovery.lastKnownAvgRate).toBeCloseTo(32, 6);
      expect(usdAfterRecovery.totalTwdCost).toBeCloseTo(1600, 6);
    });

    it('刪除歷史入金導致後續買入成為負現金時，應允許刪除（valid: true）並反映負餘額，不含 NEGATIVE_CASH', () => {
      const accounts = [makeAccount(1, 0, '2026-01-01')];
      const events: InvestmentEvent[] = [
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'deposit',
          currency: 'TWD',
          amount: 100000,
        }),
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetType: 'tw_etf',
          quantity: 400,
          unitPrice: 200,
          fee: 0,
        }),
      ];

      const check = validateLedgerMutation(accounts, events, {
        kind: 'delete_event',
        eventId: 1,
      });

      expect(check.valid).toBe(true);
      expect(check.issues.some((i) => i.code === 'NEGATIVE_CASH')).toBe(false);
      expect(check.replayResult?.accountStates[1].cashPools.TWD.balance).toBe(-80000);
      expect(check.replayResult?.totalCashTwdEquivalent).toBe(-80000);
    });

    it('下修帳戶起始資金導致後續交易產生負現金時，應允許儲存（valid: true）並反映負餘額，不含 NEGATIVE_CASH', () => {
      const account = makeAccount(1, 100000, '2026-01-01');
      const events: InvestmentEvent[] = [
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-05',
          type: 'buy',
          currency: 'TWD',
          symbol: '2330',
          assetType: 'tw_stock',
          quantity: 100,
          unitPrice: 900,
          fee: 0,
        }),
      ];

      const check = validateLedgerMutation([account], events, {
        kind: 'upsert_account',
        account: { ...account, initialCapitalTwd: 50000 },
      });

      expect(check.valid).toBe(true);
      expect(check.issues.some((i) => i.code === 'NEGATIVE_CASH')).toBe(false);
      expect(check.replayResult?.accountStates[1].cashPools.TWD.balance).toBe(-40000);
      expect(check.replayResult?.totalCashTwdEquivalent).toBe(-40000);
    });

    it('補登過去大額出金導致未來事件現金成為負數時，應允許儲存（valid: true）並反映負餘額，不含 NEGATIVE_CASH', () => {
      const accounts = [makeAccount(1, 100000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-10',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetType: 'tw_etf',
          quantity: 300,
          unitPrice: 200,
          fee: 0,
        }),
      ];

      const backdatedWithdraw = makeEvent(2, {
        accountId: 1,
        date: '2026-01-05',
        type: 'withdraw',
        currency: 'TWD',
        amount: 50000,
      });

      const check = validateLedgerMutation(accounts, events, {
        kind: 'upsert_event',
        event: backdatedWithdraw,
      });

      expect(check.valid).toBe(true);
      expect(check.issues.some((i) => i.code === 'NEGATIVE_CASH')).toBe(false);
      expect(check.replayResult?.accountStates[1].cashPools.TWD.balance).toBe(-10000);
      expect(check.replayResult?.totalCashTwdEquivalent).toBe(-10000);
    });

    it('賣出超額或批次匯入造成超賣時，應回傳 OVERSOLD_LOT 與超賣股數缺口', () => {
      const accounts = [makeAccount(1, 100000, '2026-01-01')];
      const events: InvestmentEvent[] = [
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-02',
          type: 'buy',
          currency: 'TWD',
          symbol: '0050',
          assetType: 'tw_etf',
          quantity: 10,
          unitPrice: 200,
          fee: 0,
        }),
      ];

      const oversellEvent = makeEvent(2, {
        accountId: 1,
        date: '2026-01-10',
        type: 'sell',
        currency: 'TWD',
        symbol: '0050',
        assetType: 'tw_etf',
        quantity: 15,
        unitPrice: 210,
        fee: 0,
        tax: 0,
      });

      const upsertCheck = validateLedgerMutation(accounts, events, {
        kind: 'upsert_event',
        event: oversellEvent,
      });
      expect(upsertCheck.valid).toBe(false);
      expect(upsertCheck.issues).toContainEqual(
        expect.objectContaining({
          code: 'OVERSOLD_LOT',
          date: '2026-01-10',
          accountId: 1,
          symbol: '0050',
          shortage: 5,
        }),
      );

      const batchCheck = validateLedgerMutation(accounts, events, {
        kind: 'batch_import_events',
        events: [oversellEvent],
      });
      expect(batchCheck.valid).toBe(false);
      expect(batchCheck.issues.some((i) => i.code === 'OVERSOLD_LOT')).toBe(true);
    });

    it('刪除仍有後續轉入依賴或存在交易關聯之帳戶應能於 delete_account 檢核中攔截', () => {
      const accounts = [
        makeAccount(1, 100000, '2026-01-01'),
        makeAccount(2, 0, '2026-01-01'),
      ];
      const events: InvestmentEvent[] = [
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-05',
          type: 'transfer',
          currency: 'TWD',
          amount: 20000,
          targetAccountId: 2,
        }),
      ];

      const check = validateLedgerMutation(accounts, events, {
        kind: 'delete_account',
        accountId: 2,
      });
      expect(check.valid).toBe(false);
      expect(check.issues.length).toBeGreaterThan(0);
    });
  });

  describe('場景 8：PR 2 IPO 申購批次追蹤與收益分類保留', () => {
    it('type: "buy", tradeKind: "ipo" 事件應建立 OpenLot 持倉批次並保留 tradeKind，後續賣出可透過 FIFO 與 manual 正確沖銷計算已實現損益', () => {
      const accounts = [makeAccount(1, 200000, '2026-01-01', '測試帳戶')];
      const events: InvestmentEvent[] = [
        // 1. 2026-01-05 一般市場買入 1000 股 9901（單價 15、無手續費 -> 成本 15,000）
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-05',
          type: 'buy',
          tradeKind: 'market',
          currency: 'TWD',
          symbol: '9901',
          assetName: '測試新股',
          assetType: 'tw_stock',
          quantity: 1000,
          unitPrice: 15,
          fee: 0,
          tax: 0,
        }),
        // 2. 2026-01-10 IPO 申購 1000 股 9901（單價 20、手續費 70、證交稅 0 -> 總成本 20,070）
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-10',
          type: 'buy',
          tradeKind: 'ipo',
          currency: 'TWD',
          symbol: '9901',
          assetName: '測試新股',
          assetType: 'tw_stock',
          quantity: 1000,
          unitPrice: 20,
          fee: 70,
          tax: 0,
        }),
      ];

      // 驗證僅買入時 OpenLot 正確建立
      const buyOnlyResult = replayLedger(accounts, events);
      expect(buyOnlyResult.valid).toBe(true);
      expect(buyOnlyResult.openLots).toHaveLength(2);
      const ipoLot = buyOnlyResult.openLots.find((lot) => lot.buyEventId === 2) as
        | (typeof buyOnlyResult.openLots[number] & { tradeKind?: string })
        | undefined;
      expect(ipoLot).toBeDefined();
      expect(ipoLot).toMatchObject({
        buyEventId: 2,
        symbol: '9901',
        originalQuantity: 1000,
        remainingQuantity: 1000,
        originalTotalCost: 20070,
        tradeKind: 'ipo',
      });
      // 現金餘額：200,000 - 15,000 - 20,070 = 164,930
      expect(buyOnlyResult.accountStates[1].cashPools.TWD.balance).toBe(164930);

      // 子情境 A：透過 manual 指定沖銷 IPO 批次（事件 2）500 股 @ 30（無手續費與稅）
      const manualSellEvents: InvestmentEvent[] = [
        ...events,
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-20',
          type: 'sell',
          currency: 'TWD',
          symbol: '9901',
          assetName: '測試新股',
          assetType: 'tw_stock',
          quantity: 500,
          unitPrice: 30,
          fee: 0,
          tax: 0,
          allocationMode: 'manual',
          lotAllocations: [{ buyEventId: 2, quantity: 500 }],
        }),
      ];
      const manualResult = replayLedger(accounts, manualSellEvents);
      expect(manualResult.valid).toBe(true);
      expect(manualResult.realizedTrades).toHaveLength(1);
      // 賣出淨額 15,000 - 結轉 IPO 成本 (500/1000 * 20,070 = 10,035) = +4,965
      expect(manualResult.realizedTrades[0]).toMatchObject({
        sellEventId: 3,
        allocationMode: 'manual',
        allocations: [{ buyEventId: 2, quantity: 500 }],
        netProceeds: 15000,
        costBasis: 10035,
        realizedPnl: 4965,
      });
      const ipoLotAfterManual = manualResult.openLots.find((lot) => lot.buyEventId === 2);
      expect(ipoLotAfterManual?.remainingQuantity).toBe(500);

      // 子情境 B：純 IPO 持倉透過 FIFO 賣出 400 股 @ 25（手續費 20、稅 30 -> 淨額 9,950）
      const fifoSellEvents: InvestmentEvent[] = [
        events[1],
        makeEvent(4, {
          accountId: 1,
          date: '2026-01-25',
          type: 'sell',
          currency: 'TWD',
          symbol: '9901',
          assetName: '測試新股',
          assetType: 'tw_stock',
          quantity: 400,
          unitPrice: 25,
          fee: 20,
          tax: 30,
          allocationMode: 'fifo',
        }),
      ];
      const fifoResult = replayLedger(accounts, fifoSellEvents);
      expect(fifoResult.valid).toBe(true);
      expect(fifoResult.realizedTrades).toHaveLength(1);
      // 賣出淨額 9,950 - 結轉 IPO 成本 (400/1000 * 20,070 = 8,028) = +1,922
      expect(fifoResult.realizedTrades[0]).toMatchObject({
        sellEventId: 4,
        allocationMode: 'fifo',
        allocations: [{ buyEventId: 2, quantity: 400 }],
        netProceeds: 9950,
        costBasis: 8028,
        realizedPnl: 1922,
      });
    });

    it('processDividend 產生之 DividendRecord 應保留 incomeCategory（缺省為 "dividend"），且所有收益分類皆不膨脹投入本金', () => {
      const accounts = [makeAccount(1, 100000, '2026-01-01', '測試帳戶')];
      const events: InvestmentEvent[] = [
        // 1. 缺省 incomeCategory -> 應預設為 'dividend'
        makeEvent(1, {
          accountId: 1,
          date: '2026-01-10',
          type: 'dividend',
          currency: 'TWD',
          symbol: '9902',
          assetName: '測試ETF',
          amount: 1000,
          fee: 0,
        }),
        // 2. 借券費 'securities_lending'
        makeEvent(2, {
          accountId: 1,
          date: '2026-01-15',
          type: 'dividend',
          incomeCategory: 'securities_lending',
          currency: 'TWD',
          symbol: '9902',
          assetName: '測試ETF',
          amount: 500,
          fee: 50,
        }),
        // 3. 存款息 'interest'（免填標的）
        makeEvent(3, {
          accountId: 1,
          date: '2026-01-20',
          type: 'dividend',
          incomeCategory: 'interest',
          currency: 'TWD',
          amount: 200,
          fee: 0,
        }),
      ];

      const result = replayLedger(accounts, events);
      expect(result.valid).toBe(true);
      expect(result.issues).toEqual([]);
      expect(result.dividendEvents).toHaveLength(3);

      expect(result.dividendEvents[0]).toMatchObject({
        eventId: 1,
        symbol: '9902',
        grossAmount: 1000,
        fee: 0,
        netAmount: 1000,
        incomeCategory: 'dividend',
      });
      expect(result.dividendEvents[1]).toMatchObject({
        eventId: 2,
        symbol: '9902',
        grossAmount: 500,
        fee: 50,
        netAmount: 450,
        incomeCategory: 'securities_lending',
      });
      expect(result.dividendEvents[2]).toMatchObject({
        eventId: 3,
        grossAmount: 200,
        fee: 0,
        netAmount: 200,
        incomeCategory: 'interest',
      });

      // 現金池應入帳合計 1000 + 450 + 200 = 1650，但淨投入本金維持 100,000 不膨脹
      expect(result.accountStates[1].cashPools.TWD.balance).toBe(101650);
      expect(result.accountStates[1].netCapitalTwd).toBe(100000);
      expect(result.totalNetCapitalTwd).toBe(100000);
    });
  });
});
