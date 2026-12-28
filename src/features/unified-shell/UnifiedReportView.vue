<script setup lang="ts">
import { ref, computed, watch, defineAsyncComponent } from 'vue';
import { FileText, ChevronLeft, ChevronRight } from 'lucide-vue-next';
import {
  Chart as ChartJS,
  ArcElement,
  BarElement,
  LineElement,
  PointElement,
  CategoryScale,
  LinearScale,
  Tooltip,
  Legend,
} from 'chart.js';
import { Pie, Bar, Doughnut, Line } from 'vue-chartjs';
import { getCurrentMonthString, shiftMonth } from '@/utils/date';
import { getPnlTextClass } from '@/investment/utils/pnlStyle';
import { useInvestmentPreferences } from './settingsOwner';
import {
  getCurrencySymbolFromList,
  type CategoryBreakdownResult,
  type FxValuationResult,
  type HoldingsAllocationResult,
  type ReportSubTab,
  EXTERNAL_FUND_ACCOUNT_ID,
  type UnifiedAccount,
  type UnifiedCurrency,
  type UnifiedHolding,
  type UnifiedRepository,
  type UnifiedTransaction,
} from './types';

ChartJS.register(
  ArcElement,
  BarElement,
  LineElement,
  PointElement,
  CategoryScale,
  LinearScale,
  Tooltip,
  Legend,
);

const MarketPriceExplorer = defineAsyncComponent(() =>
  import('@/features/investment-market').then((m) => m.MarketPriceExplorer)
);

const props = defineProps<{
  subTab: ReportSubTab;
  selectedAccountId: string;
  accounts: UnifiedAccount[];
  currencies: UnifiedCurrency[];
  transactions: UnifiedTransaction[];
  holdings: UnifiedHolding[];
  initialMarketSymbol?: string;
  repository: UnifiedRepository;
}>();

const emit = defineEmits<{
  (e: 'update:subTab', tab: ReportSubTab): void;
  (e: 'update:selectedAccountId', id: string): void;
  (e: 'openStealthReport'): void;
}>();

const { pnlScheme } = useInvestmentPreferences();

const selectedMonth = ref<string>(getCurrentMonthString());
const summaryUnit = ref<'amount' | 'percent'>('amount');
const reportDirection = ref<'expense' | 'income'>('expense');
const pieDimension = ref<'category' | 'item'>('category');
const barRange = ref<3 | 6 | 12>(6);
const invAllocDim = ref<'symbol' | 'account' | 'currency'>('symbol');
const invSortBy = ref<'pnl' | 'rate'>('pnl');

const monthSummary = ref<{ ok: true; expense: number; income: number } | { ok: false; error: string }>({
  ok: true,
  expense: 0,
  income: 0,
});

const categoryBreakdown = ref<CategoryBreakdownResult>({ ok: true, items: [] });
const topItemsResult = ref<
  { ok: true; items: Array<{ name: string; amountTwd: number }> } | { ok: false; error: string }
>({ ok: true, items: [] });
const monthlyTrendResult = ref<
  | { ok: true; rows: Array<{ month: string; expenseTwd: number; incomeTwd: number }> }
  | { ok: false; error: string }
>({ ok: true, rows: [] });
const invValuation = ref<FxValuationResult>({ ok: true, totalTwd: 0 });
const holdingsAllocation = ref<HoldingsAllocationResult>({ ok: true, ratios: {} });
const invTrendResult = ref<
  { ok: true; points: Array<{ date: string; cumulativeTwd: number }> } | { ok: false; error: string }
>({ ok: true, points: [] });

const CHART_PALETTE = ['#2B7CB8', '#5BA3D9', '#B47B2B', '#0F766E', '#64748B', '#D97706'];

const selectedAccount = computed<UnifiedAccount | undefined>(() =>
  props.selectedAccountId === 'all'
    ? undefined
    : props.accounts.find((a) => a.id === props.selectedAccountId),
);

const activeCurrencySymbol = computed(() => {
  if (!selectedAccount.value) return '$';
  return getCurrencySymbolFromList(selectedAccount.value.currency, props.currencies);
});

const scopedTransactions = computed<UnifiedTransaction[]>(() => {
  const id = props.selectedAccountId;
  if (id === 'all') return props.transactions;
  const out: UnifiedTransaction[] = [];
  for (const tx of props.transactions) {
    if (tx.type !== 'transfer') {
      if (tx.accountId === id) out.push(tx);
      continue;
    }
    const fromMatch = tx.accountId === id;
    const toMatch = tx.toAccountId === id;
    if (fromMatch && toMatch) out.push(tx);
    else if (fromMatch) out.push({ ...tx, toAccountId: EXTERNAL_FUND_ACCOUNT_ID });
    else if (toMatch) out.push({ ...tx, accountId: EXTERNAL_FUND_ACCOUNT_ID });
  }
  return out;
});

const scopedHoldings = computed(() =>
  props.selectedAccountId === 'all'
    ? props.holdings
    : props.holdings.filter((h) => h.accountId === props.selectedAccountId),
);

const monthTransactions = computed(() =>
  scopedTransactions.value.filter((tx) => tx.date.startsWith(selectedMonth.value)),
);

const pendingCount = computed(
  () => monthTransactions.value.filter((tx) => tx.settlementStatus === 'pending_settlement').length,
);

const investmentAccounts = computed(() =>
  props.accounts.filter(
    (a) =>
      a.kind === 'investment' &&
      (props.selectedAccountId === 'all' || a.id === props.selectedAccountId),
  ),
);

const trendMonths = computed(() => {
  const months: string[] = [];
  for (let i = barRange.value - 1; i >= 0; i--) {
    months.push(shiftMonth(selectedMonth.value, -i));
  }
  return months;
});

function computeNativeSummary(txs: UnifiedTransaction[], accountId: string): { expense: number; income: number } {
  let expense = 0;
  let income = 0;
  for (const tx of txs) {
    if (tx.settlementStatus === 'pending_settlement' || tx.amount === null) continue;
    if (tx.category === '股票分割') continue;
    if (tx.type === 'expense' && tx.accountId === accountId) {
      expense += tx.amount;
    } else if (tx.type === 'income' && tx.accountId === accountId) {
      income += tx.amount;
    } else if (tx.type === 'transfer') {
      if (tx.accountId === accountId) {
        expense += tx.amount + (tx.fee ?? 0);
      }
      if (tx.toAccountId === accountId) {
        income += Math.max(0, (tx.toAmount ?? tx.amount) - (tx.toFee ?? 0));
      }
    }
  }
  return { expense: Math.round(expense * 100) / 100, income: Math.round(income * 100) / 100 };
}

function computeNativeCategoryBreakdown(
  txs: UnifiedTransaction[],
  direction: 'expense' | 'income',
): CategoryBreakdownResult {
  const map = new Map<string, number>();
  for (const tx of txs) {
    if (tx.settlementStatus === 'pending_settlement' || tx.amount === null) continue;
    if (tx.type !== direction) continue;
    if (direction === 'expense' && tx.items && tx.items.length > 0) {
      for (const it of tx.items) {
        const key = it.category || tx.category || '其他';
        map.set(key, (map.get(key) ?? 0) + it.amount);
      }
    } else {
      const key = tx.category || '其他';
      map.set(key, (map.get(key) ?? 0) + tx.amount);
    }
  }
  const positive = Array.from(map.entries())
    .map(([name, amt]) => ({ name, amountTwd: Math.round(amt * 100) / 100 }))
    .filter((it) => it.amountTwd > 0)
    .sort((a, b) => b.amountTwd - a.amountTwd);
  const sum = positive.reduce((s, it) => s + it.amountTwd, 0);
  const items = positive.map((it) => ({
    ...it,
    ratio: sum > 0 ? Math.round((it.amountTwd / sum) * 1000) / 10 : 0,
  }));
  return { ok: true, items };
}

function computeNativeTopItems(
  txs: UnifiedTransaction[],
): { ok: true; items: Array<{ name: string; amountTwd: number }> } {
  const map = new Map<string, number>();
  for (const tx of txs) {
    if (tx.settlementStatus === 'pending_settlement' || tx.amount === null) continue;
    if (tx.type !== 'expense') continue;
    if (tx.items && tx.items.length > 0) {
      for (const it of tx.items) {
        if (it.amount <= 0) continue;
        const name = it.name?.trim() || it.category || '其他';
        map.set(name, (map.get(name) ?? 0) + it.amount);
      }
    } else if (tx.amount > 0) {
      const name = tx.merchant?.trim() || tx.category || '其他';
      map.set(name, (map.get(name) ?? 0) + tx.amount);
    }
  }
  const items = Array.from(map.entries())
    .map(([name, amt]) => ({ name, amountTwd: Math.round(amt * 100) / 100 }))
    .sort((a, b) => b.amountTwd - a.amountTwd);
  return { ok: true, items };
}

watch(
  [
    monthTransactions,
    scopedTransactions,
    () => props.accounts,
    () => props.selectedAccountId,
    reportDirection,
    trendMonths,
  ],
  async () => {
    if (props.selectedAccountId !== 'all') {
      const sum = computeNativeSummary(monthTransactions.value, props.selectedAccountId);
      monthSummary.value = { ok: true, ...sum };
      categoryBreakdown.value = computeNativeCategoryBreakdown(
        monthTransactions.value,
        reportDirection.value,
      );
      topItemsResult.value = computeNativeTopItems(monthTransactions.value);
      monthlyTrendResult.value = {
        ok: true,
        rows: trendMonths.value.map((month) => {
          const mTxs = scopedTransactions.value.filter((tx) => tx.date.startsWith(month));
          const mSum = computeNativeSummary(mTxs, props.selectedAccountId);
          return { month, expenseTwd: mSum.expense, incomeTwd: mSum.income };
        }),
      };
      return;
    }

    const [summary, breakdown, topItems, monthlyTrend] = await Promise.all([
      props.repository.getSummaryTwd(monthTransactions.value, props.accounts),
      props.repository.getCategoryBreakdownTwd(
        monthTransactions.value,
        props.accounts,
        reportDirection.value,
      ),
      props.repository.getTopItemsTwd(monthTransactions.value, props.accounts),
      props.repository.getMonthlyTrendTwd(scopedTransactions.value, props.accounts, trendMonths.value),
    ]);
    monthSummary.value = summary;
    categoryBreakdown.value = breakdown;
    topItemsResult.value = topItems;
    monthlyTrendResult.value = monthlyTrend;
  },
  { immediate: true },
);

watch(
  [
    investmentAccounts,
    scopedHoldings,
    scopedTransactions,
    () => props.accounts,
    () => props.selectedAccountId,
  ],
  async () => {
    if (props.selectedAccountId !== 'all') {
      const totalNative = investmentAccounts.value.reduce(
        (s, a) => s + a.balance + (a.marketValue ?? 0),
        0,
      );
      invValuation.value = { ok: true, totalTwd: Math.round(totalNative * 100) / 100 };

      const vals = scopedHoldings.value.map((h) => ({
        id: h.id,
        val: Math.max(0, h.marketValue ?? h.totalCost),
      }));
      const sumVal = vals.reduce((s, v) => s + v.val, 0);
      const ratios: Record<string, number> = {};
      for (const v of vals) {
        ratios[v.id] = sumVal > 0 ? Math.round((v.val / sumVal) * 1000) / 10 : 0;
      }
      holdingsAllocation.value = { ok: true, ratios };

      const sortedInv = [...scopedTransactions.value]
        .filter((tx) => tx.amount !== null && (tx.symbol || tx.category === '賣出證券'))
        .sort((a, b) => a.date.localeCompare(b.date));
      let accAmt = 0;
      const points: Array<{ date: string; cumulativeTwd: number }> = [];
      for (const tx of sortedInv) {
        accAmt += tx.type === 'expense' ? (tx.amount ?? 0) : -(tx.amount ?? 0);
        points.push({ date: tx.date, cumulativeTwd: Math.round(accAmt * 100) / 100 });
      }
      invTrendResult.value = { ok: true, points };
      return;
    }

    const [val, alloc, invTrend] = await Promise.all([
      props.repository.getTotalAssetsTwd(investmentAccounts.value),
      props.repository.getHoldingsAllocationTwd(scopedHoldings.value),
      props.repository.getInvestmentTrendTwd(scopedTransactions.value, props.accounts),
    ]);
    invValuation.value = val;
    holdingsAllocation.value = alloc;
    invTrendResult.value = invTrend;
  },
  { immediate: true },
);

const itemTop5Data = computed(() => {
  if (!topItemsResult.value.ok) return [];
  const sorted = topItemsResult.value.items;
  const top5: Array<[string, number]> = sorted.slice(0, 5).map((r) => [r.name, r.amountTwd]);
  const rest = sorted.slice(5).reduce((s, r) => s + r.amountTwd, 0);
  if (rest > 0) top5.push(['其他', rest]);
  return top5;
});

const dailyPieFxError = computed(() => {
  if (pieDimension.value === 'category') {
    return categoryBreakdown.value.ok ? null : categoryBreakdown.value.error;
  }
  return topItemsResult.value.ok ? null : topItemsResult.value.error;
});

const dailyPieChartData = computed(() => {
  if (dailyPieFxError.value) return null;
  if (pieDimension.value === 'category') {
    if (!categoryBreakdown.value.ok) return null;
    const rows = categoryBreakdown.value.items;
    if (rows.length === 0) return null;
    return {
      labels: rows.map((r) => r.name),
      datasets: [
        {
          data: rows.map((r) => r.amountTwd),
          backgroundColor: rows.map((_, i) => CHART_PALETTE[i % CHART_PALETTE.length]),
        },
      ],
    };
  }
  if (itemTop5Data.value.length === 0) return null;
  return {
    labels: itemTop5Data.value.map(([name]) => name),
    datasets: [
      {
        data: itemTop5Data.value.map(([, v]) => Math.round(v)),
        backgroundColor: itemTop5Data.value.map((_, i) => CHART_PALETTE[i % CHART_PALETTE.length]),
      },
    ],
  };
});

const multiMonthBarData = computed(() => {
  if (!monthlyTrendResult.value.ok) return null;
  const rows = monthlyTrendResult.value.rows;
  return {
    labels: rows.map((r) => `${Number(r.month.slice(5))}月`),
    datasets: [
      { label: '收入', data: rows.map((r) => r.incomeTwd), backgroundColor: '#2B7CB8' },
      { label: '支出', data: rows.map((r) => r.expenseTwd), backgroundColor: '#B47B2B' },
    ],
  };
});

const invDoughnutData = computed(() => {
  if (!holdingsAllocation.value.ok || scopedHoldings.value.length === 0) return null;
  const map = new Map<string, number>();
  for (const h of scopedHoldings.value) {
    const key =
      invAllocDim.value === 'symbol'
        ? h.symbol
        : invAllocDim.value === 'account'
          ? h.accountName
          : h.currency;
    map.set(key, (map.get(key) ?? 0) + (holdingsAllocation.value.ratios[h.id] ?? 0));
  }
  const entries = Array.from(map.entries()).filter(([, v]) => v > 0);
  if (entries.length === 0) return null;
  return {
    labels: entries.map(([k]) => k),
    datasets: [
      {
        data: entries.map(([, v]) => v),
        backgroundColor: entries.map((_, i) => CHART_PALETTE[i % CHART_PALETTE.length]),
      },
    ],
  };
});

const invTrendLineData = computed(() => {
  if (!invTrendResult.value.ok || invTrendResult.value.points.length === 0) return null;
  return {
    labels: invTrendResult.value.points.map((p) => p.date.slice(5)),
    datasets: [
      {
        label: '累積投入',
        data: invTrendResult.value.points.map((p) => Math.max(0, p.cumulativeTwd)),
        borderColor: '#2B7CB8',
        backgroundColor: 'rgba(43, 124, 184, 0.12)',
        tension: 0.25,
      },
    ],
  };
});

const sortedHoldings = computed(() =>
  [...scopedHoldings.value].sort((a, b) =>
    invSortBy.value === 'rate'
      ? (b.unrealizedPnlRate ?? 0) - (a.unrealizedPnlRate ?? 0)
      : (b.unrealizedPnl ?? 0) - (a.unrealizedPnl ?? 0),
  ),
);

const supportsCanvas2d = (() => {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext && canvas.getContext('2d'));
  } catch {
    return false;
  }
})();

const chartOptions = {
  responsive: true,
  maintainAspectRatio: false,
  plugins: { legend: { position: 'bottom' as const } },
};

const monthDisplay = computed(() => {
  const [y, m] = selectedMonth.value.split('-');
  return `${y}年${Number(m)}月`;
});

function formatNum(val: number): string {
  return Number(val).toLocaleString('zh-TW', { maximumFractionDigits: 2 });
}
</script>

<template>
  <div>
    <div
      v-if="subTab !== 'market'"
      class="flex items-center gap-4 overflow-x-auto no-scrollbar border-b border-sand-border mb-3"
      aria-label="帳戶切換"
    >
      <button
        v-for="opt in [{ id: 'all', name: '全部' }, ...accounts.map((a) => ({ id: a.id, name: a.name }))]"
        :key="opt.id"
        type="button"
        :data-testid="`report-account-${opt.id}`"
        :aria-pressed="selectedAccountId === opt.id"
        class="pb-2.5 text-sm whitespace-nowrap border-b-2 -mb-px transition-colors"
        :class="
          selectedAccountId === opt.id
            ? 'border-primary-600 text-primary-600 font-bold'
            : 'border-transparent text-sand-muted hover:text-sand-ink font-medium'
        "
        @click="emit('update:selectedAccountId', opt.id)"
      >
        {{ opt.name }}
      </button>
    </div>
    <div class="flex items-center justify-between border-b border-sand-border mb-4">
      <div class="flex items-center gap-5" aria-label="報表切換">
        <button
          v-for="tab in [
            { k: 'daily', l: '收支' },
            { k: 'investment', l: '投資' },
            { k: 'market', l: '行情' },
          ]"
          :key="tab.k"
          type="button"
          :aria-pressed="subTab === tab.k"
          class="pb-2.5 text-sm transition-colors border-b-2 -mb-px"
          :class="
            subTab === tab.k
              ? 'border-primary-600 text-primary-600 font-bold'
              : 'border-transparent text-sand-muted hover:text-sand-ink font-medium'
          "
          @click="emit('update:subTab', tab.k as ReportSubTab)"
        >
          {{ tab.l }}
        </button>
      </div>

      <button
        type="button"
        aria-label="文件檢視"
        class="pb-2 text-sand-muted hover:text-primary-600"
        @click="emit('openStealthReport')"
      >
        <FileText class="w-4 h-4" />
      </button>
    </div>

    <div v-if="subTab === 'daily'" class="space-y-5">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="上月"
            class="p-1.5 text-sand-muted hover:text-sand-ink"
            @click="selectedMonth = shiftMonth(selectedMonth, -1)"
          >
            <ChevronLeft class="w-4 h-4" />
          </button>
          <span class="text-sm font-bold tabular-nums">{{ monthDisplay }}</span>
          <button
            type="button"
            aria-label="下月"
            class="p-1.5 text-sand-muted hover:text-sand-ink"
            @click="selectedMonth = shiftMonth(selectedMonth, 1)"
          >
            <ChevronRight class="w-4 h-4" />
          </button>
        </div>

        <div class="flex items-center gap-2">
          <span
            v-if="pendingCount > 0"
            data-testid="report-pending-badge"
            class="px-2 py-0.5 rounded-md bg-gold-soft text-gold-text text-xs font-bold"
          >
            {{ pendingCount }} 筆待補
          </span>
          <div class="inline-flex rounded-md bg-sand-soft p-0.5 text-xs font-semibold">
            <button
              type="button"
              class="px-2 py-0.5 rounded"
              :class="summaryUnit === 'amount' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="summaryUnit = 'amount'"
            >
              金額
            </button>
            <button
              type="button"
              class="px-2 py-0.5 rounded"
              :class="summaryUnit === 'percent' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="summaryUnit = 'percent'"
            >
              比例
            </button>
          </div>
        </div>
      </div>

      <div v-if="monthSummary.ok" class="grid grid-cols-3 gap-3 py-3 border-y border-sand-border">
        <div>
          <div class="text-xs text-sand-muted">總流出</div>
          <div class="text-base font-bold tabular-nums text-rose-600 mt-0.5" data-testid="report-expense">
            <template v-if="summaryUnit === 'amount'">{{ activeCurrencySymbol }}{{ formatNum(monthSummary.expense) }}</template>
            <template v-else>
              {{ monthSummary.income > 0 ? `${Math.round((monthSummary.expense / monthSummary.income) * 100)}%` : '-' }}
            </template>
          </div>
        </div>
        <div>
          <div class="text-xs text-sand-muted">總流入</div>
          <div class="text-base font-bold tabular-nums text-emerald-700 mt-0.5" data-testid="report-income">
            <template v-if="summaryUnit === 'amount'">{{ activeCurrencySymbol }}{{ formatNum(monthSummary.income) }}</template>
            <template v-else>{{ monthSummary.income > 0 ? '100%' : '-' }}</template>
          </div>
        </div>
        <div>
          <div class="text-xs text-sand-muted">淨額</div>
          <div class="text-base font-bold tabular-nums text-sand-ink mt-0.5">
            <template v-if="summaryUnit === 'amount'">
              {{ activeCurrencySymbol }}{{ formatNum(monthSummary.income - monthSummary.expense) }}
            </template>
            <template v-else>
              {{
                monthSummary.income > 0
                  ? `${Math.round(((monthSummary.income - monthSummary.expense) / monthSummary.income) * 100)}%`
                  : '-'
              }}
            </template>
          </div>
        </div>
      </div>
      <div
        v-else
        data-testid="report-fx-error"
        class="rounded-lg bg-gold-soft px-3 py-2 text-xs font-semibold text-gold-text"
      >
        {{ monthSummary.error }}
      </div>

      <div class="space-y-3">
        <div class="flex items-center justify-between gap-2">
          <div class="inline-flex rounded-md bg-sand-soft p-0.5 text-xs font-semibold">
            <button
              type="button"
              class="px-2 py-1 rounded"
              :class="pieDimension === 'category' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="pieDimension = 'category'"
            >
              分類
            </button>
            <button
              type="button"
              class="px-2 py-1 rounded"
              :class="pieDimension === 'item' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="pieDimension = 'item'"
            >
              細項
            </button>
          </div>
          <div class="inline-flex rounded-md bg-sand-soft p-0.5 text-xs font-semibold">
            <button
              type="button"
              class="px-2.5 py-1 rounded"
              :class="reportDirection === 'expense' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="reportDirection = 'expense'"
            >
              支出
            </button>
            <button
              type="button"
              class="px-2.5 py-1 rounded"
              :class="reportDirection === 'income' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="reportDirection = 'income'"
            >
              收入
            </button>
          </div>
        </div>

        <div
          v-if="dailyPieFxError"
          data-testid="report-category-fx-error"
          class="rounded-lg bg-gold-soft px-3 py-2 text-xs font-semibold text-gold-text"
        >
          {{ dailyPieFxError }}
        </div>
        <div v-else-if="!dailyPieChartData" class="py-8 text-center text-xs text-sand-muted">
          尚無資料
        </div>
        <div v-else class="bg-white border border-sand-border rounded-xl p-3 h-56">
          <Pie v-if="supportsCanvas2d" :data="dailyPieChartData" :options="chartOptions" />
        </div>
      </div>

      <div class="space-y-2.5">
        <div class="flex items-center justify-between">
          <h2 class="text-xs font-bold text-sand-muted">月度趨勢</h2>
          <div class="inline-flex rounded-md bg-sand-soft p-0.5 text-xs font-semibold">
            <button
              v-for="n in ([3, 6, 12] as const)"
              :key="n"
              type="button"
              class="px-2 py-0.5 rounded"
              :class="barRange === n ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="barRange = n"
            >
              近{{ n }}月
            </button>
          </div>
        </div>
        <div
          v-if="!monthlyTrendResult.ok"
          data-testid="report-trend-fx-error"
          class="rounded-lg bg-gold-soft px-3 py-2 text-xs font-semibold text-gold-text"
        >
          {{ monthlyTrendResult.error }}
        </div>
        <div v-else-if="multiMonthBarData" class="bg-white border border-sand-border rounded-xl p-3 h-52">
          <Bar v-if="supportsCanvas2d" :data="multiMonthBarData" :options="chartOptions" />
        </div>
      </div>
    </div>

    <div v-else-if="subTab === 'investment'" class="space-y-5">
      <div class="py-3 border-b border-sand-border">
        <div class="text-xs text-sand-muted">投資總資產</div>
        <div
          v-if="invValuation.ok"
          data-testid="report-inv-total"
          class="text-2xl font-bold tabular-nums text-sand-ink mt-1"
        >
          {{ activeCurrencySymbol }}{{ formatNum(invValuation.totalTwd) }}
        </div>
        <div
          v-else
          data-testid="report-inv-fx-error"
          class="mt-1 text-xs font-semibold text-gold-text bg-gold-soft px-2.5 py-1 rounded-md inline-block"
        >
          {{ invValuation.error }}
        </div>
      </div>

      <div v-if="!invTrendResult.ok || invTrendLineData" class="space-y-2">
        <h2 class="text-xs font-bold text-sand-muted">投入走勢</h2>
        <div
          v-if="!invTrendResult.ok"
          data-testid="report-inv-trend-fx-error"
          class="rounded-lg bg-gold-soft px-3 py-2 text-xs font-semibold text-gold-text"
        >
          {{ invTrendResult.error }}
        </div>
        <div v-else-if="invTrendLineData" class="bg-white border border-sand-border rounded-xl p-3 h-48">
          <Line v-if="supportsCanvas2d" :data="invTrendLineData" :options="chartOptions" />
        </div>
      </div>

      <div class="space-y-2.5">
        <div class="flex items-center justify-between">
          <h2 class="text-xs font-bold text-sand-muted">資產配置</h2>
          <div class="inline-flex rounded-md bg-sand-soft p-0.5 text-xs font-semibold">
            <button
              v-for="d in [
                { k: 'symbol', l: '標的' },
                { k: 'account', l: '帳戶' },
                { k: 'currency', l: '幣別' },
              ]"
              :key="d.k"
              type="button"
              class="px-2 py-0.5 rounded"
              :class="invAllocDim === d.k ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="invAllocDim = d.k as typeof invAllocDim"
            >
              {{ d.l }}
            </button>
          </div>
        </div>
        <div
          v-if="!holdingsAllocation.ok"
          data-testid="report-holdings-fx-error"
          class="rounded-lg bg-gold-soft px-3 py-2 text-xs font-semibold text-gold-text"
        >
          {{ holdingsAllocation.error }}
        </div>
        <div v-else-if="invDoughnutData" class="bg-white border border-sand-border rounded-xl p-3 h-52">
          <Doughnut v-if="supportsCanvas2d" :data="invDoughnutData" :options="chartOptions" />
        </div>
      </div>

      <div class="space-y-2.5">
        <div class="flex items-center justify-between">
          <h2 class="text-xs font-bold text-sand-muted">標的排行</h2>
          <div class="inline-flex rounded-md bg-sand-soft p-0.5 text-xs font-semibold">
            <button
              type="button"
              class="px-2 py-0.5 rounded"
              :class="invSortBy === 'pnl' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="invSortBy = 'pnl'"
            >
              損益
            </button>
            <button
              type="button"
              class="px-2 py-0.5 rounded"
              :class="invSortBy === 'rate' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="invSortBy = 'rate'"
            >
              報酬率
            </button>
          </div>
        </div>

        <div v-if="sortedHoldings.length === 0" class="py-8 text-center text-xs text-sand-muted">
          尚無持倉
        </div>
        <div v-else class="divide-y divide-sand-border border-y border-sand-border">
          <div
            v-for="h in sortedHoldings"
            :key="h.id"
            class="py-3 flex items-center justify-between text-xs"
          >
            <div>
              <div class="font-bold text-sand-ink">{{ h.symbol }}</div>
              <div class="text-sand-muted">{{ h.accountName }}・{{ formatNum(h.quantity) }}股</div>
            </div>
            <div class="text-right tabular-nums">
              <div class="font-bold text-sand-ink">
                {{ getCurrencySymbolFromList(h.currency, currencies) }}{{ formatNum(h.marketValue ?? 0) }}
              </div>
              <div
                v-if="h.unrealizedPnl !== undefined"
                class="font-semibold"
                :class="getPnlTextClass(h.unrealizedPnl, pnlScheme)"
              >
                {{ h.unrealizedPnl >= 0 ? '+' : '' }}{{ formatNum(h.unrealizedPnl) }}
                <template v-if="holdingsAllocation.ok">
                  ・{{ holdingsAllocation.ratios[h.id] ?? 0 }}%
                </template>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <MarketPriceExplorer v-else :initial-symbol="initialMarketSymbol" />
  </div>
</template>
