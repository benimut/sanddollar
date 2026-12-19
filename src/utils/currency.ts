
export interface ForeignCalculationResult {
  feeAmount: number;
  fee: number;
  twdAmount: number;
  totalTwdAmount: number;
  totalTwd: number;
  effectiveRate: number;
}

export const DEFAULT_FEE_RATE = 0.015;

export const DEFAULT_EXPENSE_FEE_RATE = DEFAULT_FEE_RATE;

const DEFAULT_INCOME_FEE_RATE = 0;

export function calculateForeignTransaction(
  type: 'expense' | 'income',
  foreignAmount: number,
  netTwdAmount: number,
  feeRate?: number
): ForeignCalculationResult {
  if (foreignAmount <= 0 || netTwdAmount <= 0) {
    return {
      feeAmount: 0,
      fee: 0,
      twdAmount: 0,
      totalTwdAmount: 0,
      totalTwd: 0,
      effectiveRate: 0,
    };
  }

  let safeFeeRate: number;
  if (feeRate === undefined || feeRate < 0) {
    safeFeeRate = type === 'expense' ? DEFAULT_EXPENSE_FEE_RATE : DEFAULT_INCOME_FEE_RATE;
  } else {
    safeFeeRate = feeRate;
  }

  const fee = Math.round(netTwdAmount * safeFeeRate);
  const totalTwd = type === 'expense' ? netTwdAmount + fee : netTwdAmount - fee;
  const effectiveRate = foreignAmount > 0 ? totalTwd / foreignAmount : 0;

  return {
    feeAmount: fee,
    fee,
    twdAmount: netTwdAmount,
    totalTwdAmount: totalTwd,
    totalTwd,
    effectiveRate,
  };
}

export function calculateForeignExpense(
  foreignAmount: number,
  netTwdAmount: number,
  feeRate: number = DEFAULT_FEE_RATE
): ForeignCalculationResult {
  return calculateForeignTransaction('expense', foreignAmount, netTwdAmount, feeRate);
}

export function calculateForeignIncome(
  foreignAmount: number,
  netTwdAmount: number,
  feeRate: number = DEFAULT_INCOME_FEE_RATE
): ForeignCalculationResult {
  return calculateForeignTransaction('income', foreignAmount, netTwdAmount, feeRate);
}

export interface CustomFeeForeignResult {
  feeAmount: number;
  feeRatePercent: number;
  netTwdAmount: number;
  totalTwdAmount: number;
  effectiveRate: number;
}

export function calculateForeignExpenseWithCustomFee(
  foreignAmount: number,
  netTwdAmount: number,
  feeAmount: number
): CustomFeeForeignResult {
  const safeForeign = Number(foreignAmount) || 0;
  const safeNetTwd = Number(netTwdAmount) || 0;
  const safeFee = Number(feeAmount) || 0;

  if (safeNetTwd <= 0) {
    return {
      feeAmount: safeFee > 0 ? safeFee : 0,
      feeRatePercent: 0,
      netTwdAmount: 0,
      totalTwdAmount: 0,
      effectiveRate: 0,
    };
  }

  const effectiveFee = safeFee >= 0 ? safeFee : 0;
  const totalTwd = safeNetTwd + effectiveFee;
  const feeRatePercent = (effectiveFee / safeNetTwd) * 100;
  const effectiveRate = safeForeign > 0 ? totalTwd / safeForeign : 0;

  return {
    feeAmount: effectiveFee,
    feeRatePercent,
    netTwdAmount: safeNetTwd,
    totalTwdAmount: totalTwd,
    effectiveRate,
  };
}
