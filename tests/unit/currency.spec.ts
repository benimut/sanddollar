import { describe, it, expect } from 'vitest';
import {
  calculateForeignExpense,
  calculateForeignIncome,
  calculateForeignTransaction,
  DEFAULT_FEE_RATE,
} from '@/utils/currency';

describe('匯率與手續費計算核心模組 (currency utility)', () => {
  describe('calculateForeignExpense - 海外支出換算', () => {
    it('應正確使用預設 1.5% 手續費率計算手續費、最終扣款總額與實質匯率', () => {
      const result = calculateForeignExpense(100, 3200);

      expect(result.feeAmount).toBe(48);
      expect(result.totalTwdAmount).toBe(3248);
      expect(result.effectiveRate).toBeCloseTo(32.48, 4);
    });

    it('應支援自訂手續費率計算', () => {
      const result = calculateForeignExpense(1000, 210, 0.02);

      expect(result.feeAmount).toBe(4);
      expect(result.totalTwdAmount).toBe(214);
      expect(result.effectiveRate).toBeCloseTo(0.214, 4);
    });

    it('手續費率為 0 時應正確計算', () => {
      const result = calculateForeignExpense(50, 1600, 0);

      expect(result.feeAmount).toBe(0);
      expect(result.totalTwdAmount).toBe(1600);
      expect(result.effectiveRate).toBeCloseTo(32, 4);
    });

    it('手續費計算應正確進行四捨五入', () => {
      const result = calculateForeignExpense(10, 105, 0.015);

      expect(result.feeAmount).toBe(2);
      expect(result.totalTwdAmount).toBe(107);
      expect(result.effectiveRate).toBeCloseTo(10.7, 4);
    });

    it('當外幣金額或台幣金額為 0 或負數時，應安全回傳保護值 (0) 且不產生 NaN 或 Infinity', () => {
      const zeroForeign = calculateForeignExpense(0, 3200);
      expect(zeroForeign.feeAmount).toBe(0);
      expect(zeroForeign.totalTwdAmount).toBe(0);
      expect(zeroForeign.effectiveRate).toBe(0);
      expect(Number.isNaN(zeroForeign.effectiveRate)).toBe(false);

      const negativeForeign = calculateForeignExpense(-50, 1600);
      expect(negativeForeign.feeAmount).toBe(0);
      expect(negativeForeign.totalTwdAmount).toBe(0);
      expect(negativeForeign.effectiveRate).toBe(0);

      const negativeTwd = calculateForeignExpense(100, -500);
      expect(negativeTwd.feeAmount).toBe(0);
      expect(negativeTwd.totalTwdAmount).toBe(0);
      expect(negativeTwd.effectiveRate).toBe(0);
    });
  });

  describe('calculateForeignIncome - 海外收入換算', () => {
    it('應正確使用預設 0% 手續費率計算海外收入與實質匯率', () => {
      const result = calculateForeignIncome(500, 16000);

      expect(result.feeAmount).toBe(0);
      expect(result.totalTwdAmount).toBe(16000);
      expect(result.effectiveRate).toBeCloseTo(32, 4);
    });

    it('應支援自訂扣除手續費率計算', () => {
      const result = calculateForeignIncome(1000, 35000, 0.01);

      expect(result.feeAmount).toBe(350);
      expect(result.totalTwdAmount).toBe(34650);
      expect(result.effectiveRate).toBeCloseTo(34.65, 4);
    });

    it('手續費計算應正確四捨五入並扣除', () => {
      const result = calculateForeignIncome(10, 333, 0.015);

      expect(result.feeAmount).toBe(5);
      expect(result.totalTwdAmount).toBe(328);
      expect(result.effectiveRate).toBeCloseTo(32.8, 4);
    });

    it('當外幣金額或台幣金額為 0 或負數時，應安全回傳保護值 (0) 且不產生 NaN 或 Infinity', () => {
      const zeroForeign = calculateForeignIncome(0, 16000);
      expect(zeroForeign.feeAmount).toBe(0);
      expect(zeroForeign.totalTwdAmount).toBe(0);
      expect(zeroForeign.effectiveRate).toBe(0);
      expect(Number.isNaN(zeroForeign.effectiveRate)).toBe(false);

      const negativeForeign = calculateForeignIncome(-100, 3200);
      expect(negativeForeign.feeAmount).toBe(0);
      expect(negativeForeign.totalTwdAmount).toBe(0);
      expect(negativeForeign.effectiveRate).toBe(0);

      const negativeTwd = calculateForeignIncome(100, -100);
      expect(negativeTwd.feeAmount).toBe(0);
      expect(negativeTwd.totalTwdAmount).toBe(0);
      expect(negativeTwd.effectiveRate).toBe(0);
    });
  });

  describe('DEFAULT_FEE_RATE - 預設海外手續費率常數', () => {
    it('DEFAULT_FEE_RATE 應被定義為 0.015 (1.5%)', () => {
      expect(DEFAULT_FEE_RATE).toBe(0.015);
    });
  });

  describe('calculateForeignTransaction - 共用外幣交易換算核心', () => {
    it('支出與收入換算結果應完整包含相容別名欄位 (fee 與 totalTwd)', () => {
      const exp = calculateForeignTransaction('expense', 100, 3200);
      expect(exp.fee).toBe(exp.feeAmount);
      expect(exp.totalTwd).toBe(exp.totalTwdAmount);

      const inc = calculateForeignTransaction('income', 500, 16000);
      expect(inc.fee).toBe(inc.feeAmount);
      expect(inc.totalTwd).toBe(inc.totalTwdAmount);
    });

    it('面對邊界零值與負數金額時，應安全回傳保護值且 effectiveRate 為 0 不產生 NaN', () => {
      const zero = calculateForeignTransaction('expense', 0, 3200);
      expect(zero.effectiveRate).toBe(0);
      expect(Number.isNaN(zero.effectiveRate)).toBe(false);

      const neg = calculateForeignTransaction('income', -100, 3200);
      expect(neg.effectiveRate).toBe(0);
      expect(Number.isNaN(neg.effectiveRate)).toBe(false);
    });
  });
});
