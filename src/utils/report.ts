
import type { ExpenseRecord, IncomeRecord, MonthlyReward, FinancialSummary } from '@/types';

export interface FinancialSummaryPercentages {
  expenseRate: number | null;
  incomeRate: number | null;
  balanceRate: number | null;
}

export interface CategoryPieChartData {
  labels: string[];
  datasets: Array<{
    data: number[];
    backgroundColor: string[];
  }>;
}

export interface DetailPieOptions {
  targetMonth?: string;
  topN?: number;
}

export interface StackedBarDataset {
  label: string;
  data: number[];
  backgroundColor: string;
  stack: string;
  categoryType?: 'income' | 'reward' | 'expense';
}

export interface StackedBarChartData {
  labels: string[];
  datasets: StackedBarDataset[];
}

export interface ExtractMonthsOptions {
  order?: 'asc' | 'desc';
  extraMonths?: (string | null | undefined)[];
}

const VALID_MONTH_REGEX = /^(\d{4}-(?:0[1-9]|1[0-2]))(?:$|[-T\s])/;

/**
 * 解析並正規化月份字串，若符合 YYYY-MM 格式則回傳，否則回傳 null
 * 
 * @param value 欲檢查的日期或月份值
 * @returns 正規化之 YYYY-MM 字串或 null
 */
function parseValidYearMonth(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  const match = trimmed.match(VALID_MONTH_REGEX);
  return match ? match[1] : null;
}

/**
 * 擷取並排序可用月份集合 (YYYY-MM)
 * 
 * 從消費支出記錄、收入記錄、每月回饋記錄與額外指定月份清單中，
 * 萃取有效符合 YYYY-MM 格式之不重複月份集合，並依指定方向進行排序。
 * 
 * @param expenses 消費支出記錄列表（選填）
 * @param incomes 收入記錄列表（選填）
 * @param rewards 每月回饋記錄列表（選填）
 * @param options 選項設定（包含 order 與 extraMonths）
 * @returns 排序後之不重複有效月份字串陣列 (YYYY-MM)
 */
export function extractAvailableMonths(
  expenses?: Array<{ date?: string } | null | undefined> | null,
  incomes?: Array<{ date?: string } | null | undefined> | null,
  rewards?: Array<{ yearMonth?: string } | null | undefined> | null,
  options?: ExtractMonthsOptions
): string[] {
  const monthSet = new Set<string>();

  if (Array.isArray(expenses)) {
    for (const exp of expenses) {
      if (exp && exp.date) {
        const ym = parseValidYearMonth(exp.date);
        if (ym) {
          monthSet.add(ym);
        }
      }
    }
  }

  if (Array.isArray(incomes)) {
    for (const inc of incomes) {
      if (inc && inc.date) {
        const ym = parseValidYearMonth(inc.date);
        if (ym) {
          monthSet.add(ym);
        }
      }
    }
  }

  if (Array.isArray(rewards)) {
    for (const rew of rewards) {
      if (rew && rew.yearMonth) {
        const ym = parseValidYearMonth(rew.yearMonth);
        if (ym) {
          monthSet.add(ym);
        }
      }
    }
  }

  if (Array.isArray(options?.extraMonths)) {
    for (const m of options.extraMonths) {
      const ym = parseValidYearMonth(m);
      if (ym) {
        monthSet.add(ym);
      }
    }
  }

  const order = options?.order ?? 'desc';
  const result = Array.from(monthSet);
  result.sort((a, b) => (order === 'asc' ? a.localeCompare(b) : b.localeCompare(a)));

  return result;
}

const OTHER_SLICE_COLOR = '#94A3B8';

const DEFAULT_PALETTE: string[] = [
  '#4E79A7', '#F28E2B', '#E15759', '#76B7B2', '#59A14F',
  '#EDC948', '#B07AA1', '#FF9DA7', '#9C755F', '#BAB0AC',
  '#2E7D32', '#0288D1', '#7B1FA2', '#F57C00', '#C2185B',
  '#00796B', '#512DA8', '#689F38', '#E64A19', '#455A64'
];

const INCOME_PALETTE: string[] = [
  '#0F766E', '#0284C7', '#16A34A', '#0D9488',
  '#2563EB', '#059669', '#0891B2', '#4F46E5',
];

const EXPENSE_PALETTE: string[] = [
  '#DC2626', '#F59E0B', '#9333EA', '#FB7185',
  '#B45309', '#F97316', '#881337', '#FACC15',
];

function getColor(index: number, palette: string[] = DEFAULT_PALETTE): string {
  return palette[index % palette.length];
}

export function calculateFinancialSummary(
  expenses: ExpenseRecord[],
  incomes: IncomeRecord[],
  rewards: MonthlyReward[],
  targetMonth?: string
): FinancialSummary {
  const monthFilter = targetMonth?.trim();
  const hasMonthFilter = Boolean(monthFilter && monthFilter.length > 0);

  const targetExpenses = hasMonthFilter
    ? (expenses || []).filter((exp) => typeof exp?.date === 'string' && exp.date.startsWith(monthFilter!))
    : (expenses || []);

  const targetIncomes = hasMonthFilter
    ? (incomes || []).filter((inc) => typeof inc?.date === 'string' && inc.date.startsWith(monthFilter!))
    : (incomes || []);

  // 3. 篩選每月回饋記錄 (注意：MonthlyReward 欄位為 yearMonth，格式為 YYYY-MM)
  const targetRewards = hasMonthFilter
    ? (rewards || []).filter((rew) => typeof rew?.yearMonth === 'string' && rew.yearMonth.startsWith(monthFilter!))
    : (rewards || []);

  const totalExpense = targetExpenses.reduce((sum, exp) => sum + (Number(exp?.totalAmount) || 0), 0);

  const incomeSum = targetIncomes.reduce((sum, inc) => sum + (Number(inc?.amount) || 0), 0);
  const rewardSum = targetRewards.reduce((sum, rew) => sum + (Number(rew?.amount) || 0), 0);
  const totalIncome = incomeSum + rewardSum;

  const balance = totalIncome - totalExpense;

  return {
    totalIncome: Number.isNaN(totalIncome) ? 0 : totalIncome,
    totalExpense: Number.isNaN(totalExpense) ? 0 : totalExpense,
    balance: Number.isNaN(balance) ? 0 : balance,
  };
}

/**
 * 依財務摘要計算各項百分比（以總進帳 totalIncome 為 100% 基準）
 *
 * 當總進帳小於等於 0 或無效時，三項比率皆回傳 null（由顯示層呈現「—」），避免除以 0。
 *
 * @param summary 財務摘要物件 (totalIncome, totalExpense, balance)
 * @returns 各項百分比數值物件（單位：%）
 */
export function calculateSummaryPercentages(
  summary: FinancialSummary
): FinancialSummaryPercentages {
  if (!summary || !Number.isFinite(summary.totalIncome) || summary.totalIncome <= 0) {
    return {
      expenseRate: null,
      incomeRate: null,
      balanceRate: null,
    };
  }

  const totalIncome = summary.totalIncome;
  const totalExpense = Number.isFinite(summary.totalExpense) ? summary.totalExpense : 0;
  const balance = Number.isFinite(summary.balance) ? summary.balance : totalIncome - totalExpense;

  return {
    expenseRate: (totalExpense / totalIncome) * 100,
    incomeRate: 100,
    balanceRate: (balance / totalIncome) * 100,
  };
}

/**
 * 將百分比數值格式化為小數點後 1 位之百分比字串
 *
 * - 當傳入 null 或非有限數值時，回傳破折號「—」
 * - 避免極小負數在四捨五入後顯示為「-0.0%」
 *
 * @param rate 百分比數值或 null
 * @returns 格式化字串（例如 "58.3%"、"-12.5%" 或 "—"）
 */
export function formatSummaryPercentage(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) {
    return '—';
  }
  const normalized = Math.abs(rate) < 0.05 ? 0 : rate;
  return `${normalized.toFixed(1)}%`;
}

function formatShortMonthDay(dateStr?: string): string {
  if (typeof dateStr !== 'string') {
    return '';
  }
  const match = dateStr.trim().match(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:$|T|\s)/);
  return match ? `${match[1]}/${match[2]}` : '';
}

function formatExpenseDetailLabel(itemName?: string, merchant?: string, dateStr?: string): string {
  const name = itemName?.trim() || '未命名品項';
  const merchantText = merchant?.trim() || '';
  const shortDate = formatShortMonthDay(dateStr);
  const meta = [merchantText, shortDate].filter(Boolean).join(' ');
  return meta ? `${name} (${meta})` : name;
}

function formatIncomeDetailLabel(sourceName?: string, dateStr?: string): string {
  const source = sourceName?.trim() || '未命名收入';
  const shortDate = formatShortMonthDay(dateStr);
  return shortDate ? `${source} (${shortDate})` : source;
}

export function generateCategoryPieData(
  expenses: ExpenseRecord[],
  incomes: IncomeRecord[],
  mode: 'expense' | 'income',
  targetMonth?: string
): CategoryPieChartData {
  const monthFilter = targetMonth?.trim();
  const hasMonthFilter = Boolean(monthFilter && monthFilter.length > 0);
  const categoryMap = new Map<string, number>();

  if (mode === 'expense') {
    const targetExpenses = hasMonthFilter
      ? (expenses || []).filter((exp) => typeof exp?.date === 'string' && exp.date.startsWith(monthFilter!))
      : (expenses || []);

    for (const exp of targetExpenses) {
      if (!exp.items || exp.items.length === 0) {
        continue;
      }
      for (const item of exp.items) {
        const cat = item.category?.trim() || '未分類';
        const currentAmount = categoryMap.get(cat) || 0;
        categoryMap.set(cat, currentAmount + (item.subtotal || 0));
      }
    }
  } else {
    const targetIncomes = hasMonthFilter
      ? (incomes || []).filter((inc) => typeof inc?.date === 'string' && inc.date.startsWith(monthFilter!))
      : (incomes || []);

    for (const inc of targetIncomes) {
      const cat = inc.category?.trim() || '其他';
      const currentAmount = categoryMap.get(cat) || 0;
      categoryMap.set(cat, currentAmount + (inc.amount || 0));
    }
  }

  // 過濾淨額小於等於 0 的分類，避免折扣折抵後出現負值或零值切片
  const labels = Array.from(categoryMap.entries())
    .filter(([, amount]) => amount > 0)
    .map(([label]) => label);
  const data: number[] = [];
  const backgroundColor: string[] = [];

  labels.forEach((label, index) => {
    data.push(categoryMap.get(label) || 0);
    backgroundColor.push(getColor(index));
  });

  return {
    labels,
    datasets: [
      {
        data,
        backgroundColor,
      },
    ],
  };
}

export function generateDetailPieData(
  expenses: ExpenseRecord[],
  incomes: IncomeRecord[],
  mode: 'expense' | 'income',
  options?: DetailPieOptions
): CategoryPieChartData {
  const monthFilter = options?.targetMonth?.trim();
  const hasMonthFilter = Boolean(monthFilter && monthFilter.length > 0);
  const rawTopN = options?.topN;
  const topN =
    typeof rawTopN === 'number' && Number.isFinite(rawTopN) && rawTopN >= 1
      ? Math.floor(rawTopN)
      : 5;

  const entries: Array<{ label: string; amount: number }> = [];

  if (mode === 'expense') {
    const targetExpenses = hasMonthFilter
      ? (expenses || []).filter((exp) => typeof exp?.date === 'string' && exp.date.startsWith(monthFilter!))
      : (expenses || []);

    for (const exp of targetExpenses) {
      if (!exp?.items || exp.items.length === 0) {
        continue;
      }
      for (const item of exp.items) {
        const amount = Number(item?.subtotal);
        if (!Number.isFinite(amount) || amount <= 0) {
          continue;
        }
        entries.push({
          label: formatExpenseDetailLabel(item?.name, exp.merchant, exp.date),
          amount,
        });
      }
    }
  } else {
    const targetIncomes = hasMonthFilter
      ? (incomes || []).filter((inc) => typeof inc?.date === 'string' && inc.date.startsWith(monthFilter!))
      : (incomes || []);

    for (const inc of targetIncomes) {
      const amount = Number(inc?.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        continue;
      }
      entries.push({
        label: formatIncomeDetailLabel(inc?.source, inc?.date),
        amount,
      });
    }
  }

  entries.sort((a, b) => b.amount - a.amount);

  const labels: string[] = [];
  const data: number[] = [];
  const backgroundColor: string[] = [];

  if (entries.length <= topN) {
    entries.forEach((entry, index) => {
      labels.push(entry.label);
      data.push(entry.amount);
      backgroundColor.push(getColor(index));
    });
  } else {
    const topEntries = entries.slice(0, topN);
    const otherAmount = entries.slice(topN).reduce((sum, entry) => sum + entry.amount, 0);

    topEntries.forEach((entry, index) => {
      labels.push(entry.label);
      data.push(entry.amount);
      backgroundColor.push(getColor(index));
    });

    if (otherAmount > 0) {
      labels.push('其他');
      data.push(otherAmount);
      backgroundColor.push(OTHER_SLICE_COLOR);
    }
  }

  return {
    labels,
    datasets: [
      {
        data,
        backgroundColor,
      },
    ],
  };
}

export function generateStackedBarData(
  expenses: ExpenseRecord[],
  incomes: IncomeRecord[],
  rewards: MonthlyReward[],
  months?: string[]
): StackedBarChartData {
  // 若有外部指定月份陣列（含空陣列），依指定清單生成；未傳入 (undefined) 時自動擷取不重複月份並升冪排序
  const targetMonths: string[] = Array.isArray(months)
    ? [...months]
    : extractAvailableMonths(expenses, incomes, rewards, { order: 'asc' });

  if (targetMonths.length === 0) {
    return {
      labels: [],
      datasets: [],
    };
  }

  const datasets: StackedBarDataset[] = [];
  let incomeColorIndex = 0;
  let expenseColorIndex = 0;

  const incomeCategories = new Set<string>();
  for (const inc of incomes) {
    const cat = inc.category?.trim() || '其他';
    incomeCategories.add(cat);
  }

  for (const cat of incomeCategories) {
    const monthData = targetMonths.map((m) => {
      const matchingIncomes = incomes.filter(
        (inc) => inc.date?.startsWith(m) && (inc.category?.trim() || '其他') === cat
      );
      const sum = matchingIncomes.reduce((acc, inc) => acc + (inc.amount || 0), 0);
      return sum > 0 ? sum : 0;
    });

    datasets.push({
      label: `收入 - ${cat}`,
      data: monthData,
      backgroundColor: getColor(incomeColorIndex++, INCOME_PALETTE),
      stack: 'income',
      categoryType: 'income',
    });
  }

  if (rewards && rewards.length > 0) {
    const rewardMonthData = targetMonths.map((m) => {
      const matchingRewards = rewards.filter((r) => r.yearMonth?.startsWith(m));
      const sum = matchingRewards.reduce((acc, rew) => acc + (rew.amount || 0), 0);
      return sum > 0 ? sum : 0;
    });

    datasets.push({
      label: '每月回饋',
      data: rewardMonthData,
      backgroundColor: getColor(incomeColorIndex++, INCOME_PALETTE),
      stack: 'income',
      categoryType: 'reward',
    });
  }

  const expenseCategories = new Set<string>();
  for (const exp of expenses) {
    if (exp.items) {
      for (const item of exp.items) {
        const cat = item.category?.trim() || '未分類';
        expenseCategories.add(cat);
      }
    }
  }

  for (const cat of expenseCategories) {
    const monthData = targetMonths.map((m) => {
      const matchingExpenses = expenses.filter((e) => e.date?.startsWith(m));
      let sum = 0;
      for (const exp of matchingExpenses) {
        if (exp.items) {
          for (const item of exp.items) {
            if ((item.category?.trim() || '未分類') === cat) {
              sum += item.subtotal || 0;
            }
          }
        }
      }
      return sum > 0 ? sum : 0;
    });

    datasets.push({
      label: `支出 - ${cat}`,
      data: monthData,
      backgroundColor: getColor(expenseColorIndex++, EXPENSE_PALETTE),
      stack: 'expense',
      categoryType: 'expense',
    });
  }

  return {
    labels: targetMonths,
    datasets,
  };
}

export function filterMonthsByCustomRange(
  months: string[],
  startMonth?: string,
  endMonth?: string
): string[] {
  if (!months || months.length === 0) {
    return [];
  }

  let start = (startMonth ?? '').trim();
  let end = (endMonth ?? '').trim();

  if (!start && !end) {
    return [...months];
  }

  if (start && end && start > end) {
    const temp = start;
    start = end;
    end = temp;
  }

  return months.filter((m) => {
    if (start && m < start) return false;
    if (end && m > end) return false;
    return true;
  });
}

export function expandMonthRange(startMonth: string, endMonth: string): string[] {
  let start = parseValidYearMonth(startMonth);
  let end = parseValidYearMonth(endMonth);
  if (!start || !end) {
    return [];
  }

  if (start > end) {
    const temp = start;
    start = end;
    end = temp;
  }

  const [startYear, startMon] = start.split('-').map(Number);
  const [endYear, endMon] = end.split('-').map(Number);

  const result: string[] = [];
  let y = startYear;
  let m = startMon;
  const maxMonths = 1200;

  while ((y < endYear || (y === endYear && m <= endMon)) && result.length < maxMonths) {
    result.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }

  return result;
}
