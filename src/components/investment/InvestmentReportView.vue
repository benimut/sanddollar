<script setup lang="ts">
/**
 * @file InvestmentReportView.vue
 * @description Sanddollar 投資模組綜合績效報表與視覺化圖表檢視元件
 *
 * 核心業務職責：
 * 1. 帳戶與日期篩選：支援全部／單一投資帳戶切換、區間快選（本月／近 3 月／近 6 月／近 1 年／YTD／全部）與自訂起訖日期。
 * 2. 區間績效總覽卡片：呈現期末總資產、累積淨投入、各幣別現金餘額、已實現／未實現損益、配息、匯差、費用、總報酬率與 XIRR。
 * 3. 日線走勢與最大回撤圖表：整合 Chart.js LineController 繪製總資產與累積淨投入對比折線，並標示 Max Drawdown。
 * 4. 4 維度資產配置圖表：整合 Chart.js DoughnutController，支援「標的 / 類別 / 帳戶 / 幣別」即時切換。
 * 5. 週期損益長條圖：整合 Chart.js BarController，支援「月 / 季 / 年」分桶切換呈現價差、匯差與配息。
 * 6. 標的績效排行表：支援多欄位排序與單列點擊展開未沖銷買進批次（openLots）明細。
 */

import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue';
import {
  Chart,
  LineController,
  LineElement,
  PointElement,
  DoughnutController,
  ArcElement,
  BarController,
  BarElement,
  CategoryScale,
  LinearScale,
  Tooltip,
  Legend,
  Filler,
} from 'chart.js';
import {
  investmentDb,
  getInvestmentAccounts,
  getInvestmentEvents,
} from '@/db/investmentDb';
import {
  generateInvestmentReport,
  type AllocationSlice,
  type InvestmentReportResult,
  type ReportPeriodBucket,
  type SymbolRankingRow,
} from '@/investment/engine/reportEngine';
import { getTodayDateString, shiftMonth } from '@/utils/date';
import { isBrowserOffline } from '@/utils/cloudflareApi';
import { fetchMarketHistory } from '@/investment/utils/marketApi';
import MarketPriceExplorer from './MarketPriceExplorer.vue';
import type {
  InvestmentAccount,
  InvestmentEvent,
  InvestmentReportPreset,
  MarketFxSnapshot,
  MarketPriceSnapshot,
} from '@/types/investment';

// 註冊 Chart.js 所需繪圖控制器與元素
Chart.register(
  LineController,
  LineElement,
  PointElement,
  DoughnutController,
  ArcElement,
  BarController,
  BarElement,
  CategoryScale,
  LinearScale,
  Tooltip,
  Legend,
  Filler,
);

/** 損益漲跌配色方案型別：'green_up' / 'intl' 為綠賺紅賠，'red_up' / 'tw' 為紅賺綠賠 */
type PnlScheme = 'green_up' | 'red_up' | 'intl' | 'tw';

const props = withDefaults(
  defineProps<{
    /** 損益漲跌配色慣例：預設 'green_up'（綠賺紅賠），同時支援 'intl'、'red_up' 與 'tw' */
    pnlScheme?: PnlScheme;
    /** 由持倉頁跳轉帶入之子頁籤與預設標的參數 */
    preset?: InvestmentReportPreset;
  }>(),
  {
    pnlScheme: 'green_up',
    preset: undefined,
  },
);

/** 報表頂部子頁籤：績效報表 | 市場行情與價格表 */
const activeSubTab = ref<'performance' | 'market'>(
  props.preset?.subTab === 'market' ? 'market' : 'performance',
);
const marketPresetSymbol = ref<string | undefined>(props.preset?.symbol);

watch(
  () => props.preset,
  (nextPreset) => {
    if (!nextPreset) return;
    if (nextPreset.subTab === 'market') {
      activeSubTab.value = 'market';
    }
    if (nextPreset.symbol) {
      marketPresetSymbol.value = nextPreset.symbol;
    }
  },
  { deep: true },
);

// ============================================================================
// 原始資料庫狀態與篩選控制狀態
// ============================================================================

const isLoading = ref(true);
const accounts = ref<InvestmentAccount[]>([]);
const events = ref<InvestmentEvent[]>([]);
const priceSnapshots = ref<MarketPriceSnapshot[]>([]);
const fxSnapshots = ref<MarketFxSnapshot[]>([]);

/** 篩選帳戶 ID 字串：'all' 代表全部帳戶，其餘為帳戶 ID 字串 */
const selectedAccountId = ref<string>('all');

/** 報表起訖日期與快選狀態 */
const todayStr = () => getTodayDateString();
const startDate = ref<string>(`${todayStr().slice(0, 4)}-01-01`);
const endDate = ref<string>(todayStr());
type QuickRangeKey = 'month' | '3m' | '6m' | '1y' | 'ytd' | 'all';
const QUICK_RANGE_OPTIONS: ReadonlyArray<{ key: QuickRangeKey; label: string }> = [
  { key: 'month', label: '本月' },
  { key: '3m', label: '近 3 月' },
  { key: '6m', label: '近 6 月' },
  { key: '1y', label: '近 1 年' },
  { key: 'ytd', label: '今年' },
  { key: 'all', label: '全部' },
];
const activeQuickRange = ref<QuickRangeKey | 'custom'>('all');

/** 圓餅圖配置維度與長條圖分桶粒度 */
type AllocationDimension = 'symbol' | 'assetClass' | 'account' | 'currency';
const pieDimension = ref<AllocationDimension>('symbol');
const periodBucket = ref<ReportPeriodBucket>('month');

/** 標的排行排序與展開列狀態 */
type RankingSortKey =
  | 'totalReturnTwd'
  | 'realizedPnlTwd'
  | 'unrealizedPnlTwd'
  | 'totalReturnRate'
  | 'winRate'
  | 'tradeCount';
const rankingSortKey = ref<RankingSortKey>('totalReturnTwd');
const rankingSortDesc = ref<boolean>(true);
const expandedSymbols = ref<Set<string>>(new Set());

/** 報表計算結果 */
const report = ref<InvestmentReportResult | null>(null);

// ============================================================================
// Chart.js Canvas 與實例管理
// ============================================================================

const lineCanvasRef = ref<HTMLCanvasElement | null>(null);
const pieCanvasRef = ref<HTMLCanvasElement | null>(null);
const barCanvasRef = ref<HTMLCanvasElement | null>(null);

let lineChartInstance: Chart | null = null;
let pieChartInstance: Chart | null = null;
let barChartInstance: Chart | null = null;

const CHART_PALETTE = [
  '#0f766e', // teal-700
  '#0284c7', // sky-600
  '#d97706', // amber-600
  '#7c3aed', // violet-600
  '#db2777', // pink-600
  '#64748b', // slate-500 (其他)
];

function destroyChart(instance: Chart | null): null {
  if (instance) {
    instance.destroy();
  }
  return null;
}

// ============================================================================
// 日期範圍計算與重算報表邏輯
// ============================================================================

/**
 * 取得資料庫中所有帳戶、事件與快照的最早與最晚日期邊界
 */
function resolveAllTimeBounds(): { minDate: string; maxDate: string } {
  const today = todayStr();
  const candidates: string[] = [];

  for (const acc of accounts.value) {
    if (acc.initialCapitalDate) candidates.push(acc.initialCapitalDate);
  }
  for (const ev of events.value) {
    if (ev.date) candidates.push(ev.date);
  }
  if (candidates.length === 0) {
    return { minDate: `${today.slice(0, 4)}-01-01`, maxDate: today };
  }

  candidates.sort();
  const minDate = candidates[0] < today ? candidates[0] : candidates[0];
  let maxDate = today;
  for (const ev of events.value) {
    if (ev.date > maxDate) maxDate = ev.date;
  }
  return { minDate, maxDate };
}

/**
 * 將 YYYY-MM-DD 日期依指定年數偏移（符合 TradingView 1Y 定義：去年同月同日，遇閏年 2/29 自動退回 2/28）
 */
function shiftDateByYears(dateStr: string, deltaYears: number): string {
  const [yearStr, monthStr, dayStr] = dateStr.split('-');
  const targetYear = Number(yearStr) + deltaYears;
  const month = Number(monthStr);
  const day = Number(dayStr);
  const maxDay = new Date(Date.UTC(targetYear, month, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDay);
  return `${String(targetYear).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

/**
 * 套用區間快選（本月 / 近 3 月 / 近 6 月 / 近 1 年 / 今年 / 全部）
 */
function applyQuickRange(range: QuickRangeKey): void {
  activeQuickRange.value = range;
  const today = todayStr();
  const currentMonth = today.slice(0, 7);

  if (range === 'month') {
    startDate.value = `${currentMonth}-01`;
    endDate.value = today;
  } else if (range === '3m') {
    startDate.value = `${shiftMonth(currentMonth, -2)}-01`;
    endDate.value = today;
  } else if (range === '6m') {
    startDate.value = `${shiftMonth(currentMonth, -5)}-01`;
    endDate.value = today;
  } else if (range === '1y') {
    startDate.value = shiftDateByYears(today, -1);
    endDate.value = today;
  } else if (range === 'ytd') {
    startDate.value = `${today.slice(0, 4)}-01-01`;
    endDate.value = today;
  } else {
    const bounds = resolveAllTimeBounds();
    startDate.value = bounds.minDate;
    endDate.value = bounds.maxDate;
  }

  // 若非初次載入且使用者手動點擊快選，立即重算報表確保數值同步更新
  if (!isLoading.value) {
    recomputeReport();
  }
}

/**
 * 處理自訂日期手動輸入變更
 */
function handleCustomDateChange(): void {
  activeQuickRange.value = 'custom';
}

/**
 * 根據當前篩選條件重新計算完整投資報表
 */
function recomputeReport(): void {
  if (!startDate.value || !endDate.value || startDate.value > endDate.value) {
    return;
  }
  const parsedAccountId =
    selectedAccountId.value === 'all' ? undefined : Number(selectedAccountId.value);

  report.value = generateInvestmentReport({
    accounts: accounts.value,
    events: events.value,
    priceSnapshots: priceSnapshots.value,
    fxSnapshots: fxSnapshots.value,
    accountId: Number.isFinite(parsedAccountId) ? parsedAccountId : undefined,
    startDate: startDate.value,
    endDate: endDate.value,
    periodBucket: periodBucket.value,
  });
}

// ============================================================================
// Chart.js 圖表渲染函式
// ============================================================================

/**
 * 渲染或更新「總資產 vs 累積淨投入」日線走勢圖
 */
function renderLineChart(): void {
  if (!lineCanvasRef.value || !report.value) return;
  lineChartInstance = destroyChart(lineChartInstance);

  const ctx = lineCanvasRef.value.getContext('2d');
  if (!ctx) return;

  const points = report.value.dailySeries.points;
  const labels = points.map((p) => p.date);
  const assetsData = points.map((p) => Math.round(p.totalAssetsTwd));
  const capitalData = points.map((p) => Math.round(p.netCapitalTwd));

  lineChartInstance = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: '總資產 (NT$)',
          data: assetsData,
          borderColor: '#0f766e',
          backgroundColor: 'rgba(15, 118, 110, 0.12)',
          fill: true,
          tension: 0.2,
          pointRadius: points.length > 45 ? 0 : 2,
          borderWidth: 2,
        },
        {
          label: '累積淨投入 (NT$)',
          data: capitalData,
          borderColor: '#64748b',
          borderDash: [5, 4],
          fill: false,
          tension: 0.1,
          pointRadius: 0,
          borderWidth: 1.5,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: {
        mode: 'index',
        intersect: false,
      },
      plugins: {
        legend: {
          position: 'bottom',
          labels: { boxWidth: 12, font: { size: 11 } },
        },
        tooltip: {
          callbacks: {
            label: (item) =>
              ` ${item.dataset.label}: NT$ ${Number(item.raw ?? 0).toLocaleString('zh-TW')}`,
          },
        },
      },
      scales: {
        x: {
          grid: { display: false },
          ticks: {
            maxTicksLimit: 6,
            font: { size: 10 },
            minRotation: 35,
            maxRotation: 45,
            autoSkip: true,
            callback(_val, index) {
              const dateStr = labels[index];
              if (!dateStr || dateStr.length < 7) return dateStr ?? '';
              return `${dateStr.slice(2, 4)}'${dateStr.slice(5, 7)}`;
            },
          },
        },
        y: {
          ticks: {
            font: { size: 10 },
            callback: (val) => `NT$ ${Number(val).toLocaleString('zh-TW')}`,
          },
        },
      },
    },
  });
}

/**
 * 取得當前選定維度之資產配置資料
 */
const activeAllocationSlices = computed<AllocationSlice[]>(() => {
  if (!report.value) return [];
  const { allocations } = report.value;
  switch (pieDimension.value) {
    case 'symbol':
      return allocations.bySymbolTop5;
    case 'assetClass':
      return allocations.byAssetClass;
    case 'account':
      return allocations.byAccount;
    case 'currency':
      return allocations.byCurrency;
  }
});

/**
 * 渲染或更新 4 維度資產配置甜甜圈圖
 */
function renderPieChart(): void {
  if (!pieCanvasRef.value || !report.value) return;
  pieChartInstance = destroyChart(pieChartInstance);

  const ctx = pieCanvasRef.value.getContext('2d');
  if (!ctx) return;

  const slices = activeAllocationSlices.value;
  const hasData = slices.length > 0;
  const labels = hasData ? slices.map((s) => s.label) : ['尚無資料'];
  const data = hasData ? slices.map((s) => Math.round(s.amountTwd)) : [1];
  const colors = hasData
    ? slices.map((_, idx) => CHART_PALETTE[idx % CHART_PALETTE.length])
    : ['#e2e8f0'];

  pieChartInstance = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels,
      datasets: [
        {
          data,
          backgroundColor: colors,
          borderWidth: 1,
          borderColor: '#ffffff',
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '58%',
      plugins: {
        legend: {
          position: 'bottom',
          labels: { boxWidth: 12, font: { size: 11 } },
        },
        tooltip: {
          callbacks: {
            label: (item) => {
              if (!hasData) return ' 尚無資料';
              const slice = slices[item.dataIndex];
              const pct = slice ? (slice.ratio * 100).toFixed(1) : '0.0';
              return ` ${item.label}: NT$ ${Number(item.raw ?? 0).toLocaleString('zh-TW')} (${pct}%)`;
            },
          },
        },
      },
    },
  });
}

/**
 * 渲染或更新「月／季／年已實現損益與配息」堆疊長條圖
 */
function renderBarChart(): void {
  if (!barCanvasRef.value || !report.value) return;
  barChartInstance = destroyChart(barChartInstance);

  const ctx = barCanvasRef.value.getContext('2d');
  if (!ctx) return;

  const bars = report.value.periodPnlBars;
  const labels = bars.map((b) => b.period);

  barChartInstance = new Chart(ctx, {
    type: 'bar',
    data: {
      labels,
      datasets: [
        {
          label: '已實現價差',
          data: bars.map((b) => Math.round(b.realizedTradingPnlTwd)),
          backgroundColor: '#0f766e',
          stack: 'pnl',
        },
        {
          label: '已實現匯差',
          data: bars.map((b) => Math.round(b.realizedFxPnlTwd)),
          backgroundColor: '#0284c7',
          stack: 'pnl',
        },
        {
          label: '現金股利／配息',
          data: bars.map((b) => Math.round(b.dividendTwd)),
          backgroundColor: '#d97706',
          stack: 'pnl',
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          position: 'bottom',
          labels: { boxWidth: 12, font: { size: 11 } },
        },
        tooltip: {
          callbacks: {
            label: (item) =>
              ` ${item.dataset.label}: NT$ ${Number(item.raw ?? 0).toLocaleString('zh-TW')}`,
          },
        },
      },
      scales: {
        x: {
          stacked: true,
          grid: { display: false },
          ticks: { font: { size: 11 } },
        },
        y: {
          stacked: true,
          ticks: {
            font: { size: 10 },
            callback: (val) => `NT$ ${Number(val).toLocaleString('zh-TW')}`,
          },
        },
      },
    },
  });
}

function renderAllCharts(): void {
  renderLineChart();
  renderPieChart();
  renderBarChart();
}

// ============================================================================
// 標的排行排序與批次明細展開互動
// ============================================================================

function toggleSort(key: RankingSortKey): void {
  if (rankingSortKey.value === key) {
    rankingSortDesc.value = !rankingSortDesc.value;
  } else {
    rankingSortKey.value = key;
    rankingSortDesc.value = true;
  }
}

function toggleExpandSymbol(symbol: string): void {
  const next = new Set(expandedSymbols.value);
  if (next.has(symbol)) {
    next.delete(symbol);
  } else {
    next.add(symbol);
  }
  expandedSymbols.value = next;
}

const sortedRankings = computed<SymbolRankingRow[]>(() => {
  if (!report.value) return [];
  const rows = [...report.value.symbolRankings];
  const key = rankingSortKey.value;
  const dir = rankingSortDesc.value ? -1 : 1;

  return rows.sort((a, b) => {
    const valA = a[key] ?? -Infinity;
    const valB = b[key] ?? -Infinity;
    if (valA === valB) return a.symbol.localeCompare(b.symbol);
    return (Number(valA) - Number(valB)) * dir;
  });
});

// ============================================================================
// 顯示格式化與損益配色工具
// ============================================================================

/**
 * 依據損益數值正負與當前配色方案回傳對應文字色階類別
 */
function getPnlColorClass(value: number): string {
  if (Math.abs(value) <= 1e-8) return 'text-slate-500';
  const isPositive = value > 0;
  if (props.pnlScheme === 'red_up' || props.pnlScheme === 'tw') {
    return isPositive ? 'text-rose-600' : 'text-emerald-600';
  }
  return isPositive ? 'text-emerald-600' : 'text-rose-600';
}

function formatTwd(value: number): string {
  return Math.round(value).toLocaleString('zh-TW');
}

function formatSignedTwd(value: number): string {
  const rounded = Math.round(value);
  if (rounded > 0) return `+${rounded.toLocaleString('zh-TW')}`;
  return rounded.toLocaleString('zh-TW');
}

function formatNumber(value: number, maxDecimals = 4): string {
  if (!Number.isFinite(value)) return '0';
  if (Math.abs(value - Math.round(value)) <= 1e-8) {
    return Math.round(value).toLocaleString('zh-TW');
  }
  return Number(value.toFixed(maxDecimals)).toLocaleString('zh-TW');
}

function formatPercent(rate: number | null, withSign = true): string {
  if (rate === null || !Number.isFinite(rate)) return '—';
  const pct = (rate * 100).toFixed(2);
  if (withSign && rate > 0) return `+${pct}%`;
  return `${pct}%`;
}

// ============================================================================
// 資料載入、歷史行情補抓與響應式監聽
// ============================================================================

let isComponentUnmounted = false;
let historySyncSeq = 0;
const syncedRangeKeys = new Set<string>();

/**
 * 自所有投資事件提取歷史補抓所需的標的代號與非 TWD 外幣清單
 */
function extractReportMarketTargets(): { symbols: string[]; currencies: string[] } {
  const symbolSet = new Set<string>();
  const currencySet = new Set<string>();

  for (const ev of events.value) {
    if (ev.symbol?.trim()) {
      symbolSet.add(ev.symbol.trim());
    }
    const candidates = [ev.currency, ev.fromCurrency, ev.toCurrency];
    for (const raw of candidates) {
      const code = raw?.trim().toUpperCase();
      if (code && code !== 'TWD') {
        currencySet.add(code);
      }
    }
  }

  return {
    symbols: Array.from(symbolSet),
    currencies: Array.from(currencySet),
  };
}

/**
 * 於在線環境非同步嘗試向後端補抓區間歷史收盤價與匯率並寫入本機快照；
 * 離線或任何異常時靜默退回本機快照（LOCF），絕不阻斷報表顯示。
 */
async function syncHistoryForCurrentRange(): Promise<void> {
  if (isComponentUnmounted || isBrowserOffline()) return;
  if (!startDate.value || !endDate.value || startDate.value > endDate.value) return;

  const rangeKey = `${startDate.value}__${endDate.value}`;
  if (syncedRangeKeys.has(rangeKey)) return;

  const { symbols, currencies } = extractReportMarketTargets();
  if (symbols.length === 0 && currencies.length === 0) return;

  const currentSeq = ++historySyncSeq;
  try {
    const res = await fetchMarketHistory({
      symbols,
      currencies,
      startDate: startDate.value,
      endDate: endDate.value,
      dbInstance: investmentDb,
    });

    if (isComponentUnmounted || currentSeq !== historySyncSeq) return;
    if (!res.ok) return;

    syncedRangeKeys.add(rangeKey);
    if (res.prices.length === 0 && res.fx.length === 0) return;

    const [updatedPrices, updatedFx] = await Promise.all([
      investmentDb.priceSnapshots.toArray(),
      investmentDb.fxSnapshots.toArray(),
    ]);
    if (isComponentUnmounted || currentSeq !== historySyncSeq) return;

    priceSnapshots.value = updatedPrices;
    fxSnapshots.value = updatedFx;
    recomputeReport();
    await nextTick();
    renderAllCharts();
  } catch {
    // 歷史補抓任何非預期異常均靜默略過，確保本機快照 LOCF 報表正常顯示
  }
}

async function loadData(): Promise<void> {
  isLoading.value = true;
  try {
    const [accRows, eventRows, priceRows, fxRows] = await Promise.all([
      getInvestmentAccounts(investmentDb),
      getInvestmentEvents(investmentDb),
      investmentDb.priceSnapshots.toArray(),
      investmentDb.fxSnapshots.toArray(),
    ]);
    accounts.value = accRows;
    events.value = eventRows;
    priceSnapshots.value = priceRows;
    fxSnapshots.value = fxRows;

    if (activeQuickRange.value !== 'custom') {
      applyQuickRange(activeQuickRange.value);
    }
    recomputeReport();
  } finally {
    isLoading.value = false;
  }

  await nextTick();
  if (activeSubTab.value === 'performance') {
    renderAllCharts();
    void syncHistoryForCurrentRange();
  }
}

watch([selectedAccountId, startDate, endDate], async () => {
  if (isLoading.value) return;
  recomputeReport();
  await nextTick();
  if (activeSubTab.value === 'performance') {
    renderAllCharts();
    void syncHistoryForCurrentRange();
  }
});

watch(activeSubTab, async (nextTab) => {
  if (nextTab === 'performance' && !isLoading.value) {
    await nextTick();
    renderAllCharts();
  }
});

watch(pieDimension, async () => {
  if (isLoading.value) return;
  await nextTick();
  renderPieChart();
});

watch(periodBucket, async () => {
  if (isLoading.value) return;
  recomputeReport();
  await nextTick();
  renderBarChart();
});

onMounted(async () => {
  isComponentUnmounted = false;
  await loadData();
});

onUnmounted(() => {
  isComponentUnmounted = true;
  lineChartInstance = destroyChart(lineChartInstance);
  pieChartInstance = destroyChart(pieChartInstance);
  barChartInstance = destroyChart(barChartInstance);
});
</script>

<template>
  <div class="space-y-4">
    <!-- ==================== 頂部報表子頁籤切換 ==================== -->
    <div class="grid grid-cols-2 gap-1.5 rounded-2xl border border-slate-200 bg-white p-1.5 shadow-xs">
      <button
        type="button"
        data-testid="report-subtab-performance"
        :aria-selected="activeSubTab === 'performance'"
        class="rounded-xl px-3 py-2 text-xs font-bold transition-colors"
        :class="
          activeSubTab === 'performance'
            ? 'bg-cyan-900 text-white shadow-xs'
            : 'text-slate-600 hover:bg-slate-50'
        "
        @click="activeSubTab = 'performance'"
      >
        績效報表
      </button>
      <button
        type="button"
        data-testid="report-subtab-market"
        :aria-selected="activeSubTab === 'market'"
        class="rounded-xl px-3 py-2 text-xs font-bold transition-colors"
        :class="
          activeSubTab === 'market'
            ? 'bg-cyan-900 text-white shadow-xs'
            : 'text-slate-600 hover:bg-slate-50'
        "
        @click="activeSubTab = 'market'"
      >
        市場行情與價格表
      </button>
    </div>

    <MarketPriceExplorer
      v-if="activeSubTab === 'market'"
      :initial-symbol="marketPresetSymbol"
    />

    <template v-else>
    <!-- ==================== 頂部帳戶篩選與區間控制列 ==================== -->
    <div class="bg-white rounded-2xl p-4 shadow-sm border border-slate-100 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="text-base font-bold text-slate-800">投資績效報表</h2>

        <select
          id="inv-report-account-select"
          v-model="selectedAccountId"
          aria-label="篩選投資帳戶"
          class="min-h-[32px] text-xs border border-slate-200 rounded-lg px-2.5 py-1 bg-slate-50 text-slate-700 font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600"
        >
          <option value="all">全部帳戶</option>
          <option v-for="acc in accounts" :key="acc.id" :value="String(acc.id)">
            {{ acc.name }}
          </option>
        </select>
      </div>

      <!-- 區間快選按鈕 -->
      <div class="flex flex-wrap items-center gap-1.5 text-xs">
        <button
          v-for="opt in QUICK_RANGE_OPTIONS"
          :key="opt.key"
          type="button"
          class="px-2.5 py-1 rounded-lg border font-medium transition-colors"
          :class="
            activeQuickRange === opt.key
              ? 'bg-teal-700 text-white border-teal-700'
              : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
          "
          @click="applyQuickRange(opt.key)"
        >
          {{ opt.label }}
        </button>
      </div>

      <!-- 自訂起訖日期 -->
      <div class="flex flex-wrap items-center gap-2 p-2.5 bg-slate-50 rounded-xl border border-slate-100 text-xs">
        <span class="text-slate-500 font-medium">區間：</span>
        <input
          id="inv-report-start-date"
          v-model="startDate"
          type="date"
          aria-label="報表開始日期"
          class="border border-slate-200 rounded-lg px-2 py-1 text-xs bg-white text-slate-700 tabular-nums"
          @input="handleCustomDateChange"
          @change="handleCustomDateChange"
        />
        <span class="text-slate-400">至</span>
        <input
          id="inv-report-end-date"
          v-model="endDate"
          type="date"
          aria-label="報表結束日期"
          class="border border-slate-200 rounded-lg px-2 py-1 text-xs bg-white text-slate-700 tabular-nums"
          @input="handleCustomDateChange"
          @change="handleCustomDateChange"
        />
      </div>
      <p v-if="startDate > endDate" class="text-xs text-rose-600 font-medium">
        開始日期不可晚於結束日期
      </p>
    </div>

    <!-- ==================== 卡片 1：區間績效總覽 ==================== -->
    <div
      v-if="report"
      class="bg-white rounded-2xl p-5 shadow-sm border border-slate-100 space-y-4"
      data-testid="inv-overview-card"
    >
      <div class="flex items-center justify-between">
        <h3 class="text-base font-bold text-slate-800">區間績效總覽</h3>
        <span class="text-[11px] font-medium px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 tabular-nums">
          {{ startDate }} ~ {{ endDate }}
        </span>
      </div>

      <!-- 核心資產與報酬指標 -->
      <div class="grid grid-cols-2 gap-3">
        <div class="bg-teal-50/60 rounded-xl p-3 border border-teal-100">
          <span class="block text-xs text-teal-700 font-medium mb-1">期末總資產</span>
          <span class="text-lg font-extrabold text-teal-900 tabular-nums">
            NT$ {{ formatTwd(report.overview.totalAssetsTwd) }}
          </span>
        </div>

        <div class="bg-slate-50 rounded-xl p-3 border border-slate-200">
          <span class="block text-xs text-slate-500 font-medium mb-1">累積淨投入</span>
          <span class="text-lg font-extrabold text-slate-800 tabular-nums">
            NT$ {{ formatTwd(report.overview.netCapitalTwd) }}
          </span>
        </div>

        <div class="bg-slate-50 rounded-xl p-3 border border-slate-100">
          <span class="block text-xs text-slate-500 font-medium mb-1">總報酬／報酬率</span>
          <span class="text-base font-extrabold tabular-nums" :class="getPnlColorClass(report.overview.totalReturnTwd)">
            NT$ {{ formatSignedTwd(report.overview.totalReturnTwd) }}
          </span>
          <span class="block text-xs font-semibold mt-0.5 tabular-nums" :class="getPnlColorClass(report.overview.totalReturnTwd)">
            ({{ formatPercent(report.overview.totalReturnRate) }})
          </span>
        </div>

        <div class="bg-slate-50 rounded-xl p-3 border border-slate-100">
          <span class="block text-xs text-slate-500 font-medium mb-1">年化報酬率 (XIRR)</span>
          <span
            class="text-base font-extrabold tabular-nums"
            :class="report.overview.xirr !== null ? getPnlColorClass(report.overview.xirr) : 'text-slate-500'"
          >
            {{ formatPercent(report.overview.xirr) }}
          </span>
          <span class="block text-[11px] text-slate-400 mt-0.5 tabular-nums">
            持倉市值 NT$ {{ formatTwd(report.overview.totalMarketValueTwd) }}
          </span>
        </div>
      </div>

      <!-- 區間損益與費用明細 -->
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-slate-100 text-xs">
        <div class="p-2 rounded-lg bg-slate-50">
          <span class="block text-slate-500">未實現損益</span>
          <span class="font-bold tabular-nums" :class="getPnlColorClass(report.overview.unrealizedPnlTwd)">
            NT$ {{ formatSignedTwd(report.overview.unrealizedPnlTwd) }}
          </span>
        </div>
        <div class="p-2 rounded-lg bg-slate-50">
          <span class="block text-slate-500">
            已實現損益<span class="text-[11px] text-slate-400">(匯兌損益/費用)</span>
          </span>
          <span
            class="font-bold tabular-nums"
            :class="getPnlColorClass(report.overview.realizedTradingPnlTwd + report.overview.realizedFxPnlTwd)"
          >
            NT$ {{ formatSignedTwd(report.overview.realizedTradingPnlTwd + report.overview.realizedFxPnlTwd) }}
          </span>
          <span class="text-[11px] text-slate-500 tabular-nums">
            (NT$ {{ formatSignedTwd(report.overview.realizedFxPnlTwd) }}/NT$ {{ formatTwd(report.overview.totalFeesTwd) }})
          </span>
        </div>
        <div class="p-2 rounded-lg bg-slate-50">
          <span class="block text-slate-500">現金股利／配息</span>
          <span class="font-bold tabular-nums" :class="getPnlColorClass(report.overview.dividendTwd)">
            NT$ {{ formatSignedTwd(report.overview.dividendTwd) }}
          </span>
        </div>
      </div>

      <!-- 各幣別可用現金明細 -->
      <div
        v-if="report.overview.cashBalances.length > 0"
        class="pt-2 border-t border-slate-100 space-y-1.5 text-xs"
      >
        <div class="flex items-center justify-between text-slate-500 font-medium">
          <span>可用現金明細</span>
          <span class="tabular-nums">合計約當 NT$ {{ formatTwd(report.overview.totalCashTwd) }}</span>
        </div>
        <div class="flex flex-wrap gap-2">
          <span
            v-for="cash in report.overview.cashBalances"
            :key="cash.currency"
            class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700"
          >
            <span class="font-semibold">{{ cash.currency }}</span>
            <span class="tabular-nums">{{ formatNumber(cash.balance, 2) }}</span>
            <span v-if="cash.currency !== 'TWD'" class="text-[11px] text-slate-500 tabular-nums">
              (約 NT$ {{ formatTwd(cash.twdEquivalent) }})
            </span>
          </span>
        </div>
      </div>
    </div>

    <!-- ==================== 卡片 2：日線走勢與最大回撤 ==================== -->
    <div class="bg-white rounded-2xl p-5 shadow-sm border border-slate-100 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="text-base font-bold text-slate-800">資產走勢與最大回撤</h3>
        <div
          v-if="report"
          class="text-[11px] px-2.5 py-1 rounded-lg bg-amber-50 border border-amber-100 text-amber-800 font-medium tabular-nums"
        >
          最大回撤：NT$ {{ formatTwd(report.dailySeries.maxDrawdownAmountTwd) }}
          ({{ formatPercent(report.dailySeries.maxDrawdownRate, false) }})
          <span v-if="report.dailySeries.peakDate && report.dailySeries.troughDate">
            · {{ report.dailySeries.peakDate }} → {{ report.dailySeries.troughDate }}
          </span>
        </div>
      </div>

      <div class="h-64 relative flex items-center justify-center">
        <canvas ref="lineCanvasRef" class="w-full h-full"></canvas>
      </div>
    </div>

    <!-- ==================== 卡片 3：4 維度資產配置 ==================== -->
    <div class="bg-white rounded-2xl p-5 shadow-sm border border-slate-100 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="text-base font-bold text-slate-800">資產配置分佈</h3>

        <div
          role="group"
          aria-label="資產配置統計維度"
          class="flex rounded-lg bg-slate-100 p-0.5 text-xs font-medium"
        >
          <button
            type="button"
            :aria-pressed="pieDimension === 'symbol'"
            class="min-h-[28px] px-2.5 py-1 rounded-md transition-all"
            :class="
              pieDimension === 'symbol'
                ? 'bg-white text-teal-700 font-bold shadow-sm'
                : 'text-slate-500 hover:text-slate-800'
            "
            @click="pieDimension = 'symbol'"
          >
            標的
          </button>
          <button
            type="button"
            :aria-pressed="pieDimension === 'assetClass'"
            class="min-h-[28px] px-2.5 py-1 rounded-md transition-all"
            :class="
              pieDimension === 'assetClass'
                ? 'bg-white text-teal-700 font-bold shadow-sm'
                : 'text-slate-500 hover:text-slate-800'
            "
            @click="pieDimension = 'assetClass'"
          >
            類別
          </button>
          <button
            type="button"
            :aria-pressed="pieDimension === 'account'"
            class="min-h-[28px] px-2.5 py-1 rounded-md transition-all"
            :class="
              pieDimension === 'account'
                ? 'bg-white text-teal-700 font-bold shadow-sm'
                : 'text-slate-500 hover:text-slate-800'
            "
            @click="pieDimension = 'account'"
          >
            帳戶
          </button>
          <button
            type="button"
            :aria-pressed="pieDimension === 'currency'"
            class="min-h-[28px] px-2.5 py-1 rounded-md transition-all"
            :class="
              pieDimension === 'currency'
                ? 'bg-white text-teal-700 font-bold shadow-sm'
                : 'text-slate-500 hover:text-slate-800'
            "
            @click="pieDimension = 'currency'"
          >
            幣別
          </button>
        </div>
      </div>

      <div class="h-64 relative flex items-center justify-center">
        <canvas ref="pieCanvasRef" class="w-full h-full"></canvas>
      </div>

      <div v-if="activeAllocationSlices.length > 0" class="space-y-1.5 pt-2 border-t border-slate-100 text-xs">
        <div
          v-for="(slice, idx) in activeAllocationSlices"
          :key="slice.key"
          class="flex items-center justify-between"
        >
          <div class="flex items-center gap-2 min-w-0">
            <span
              class="w-2.5 h-2.5 rounded-full shrink-0"
              :style="{ backgroundColor: CHART_PALETTE[idx % CHART_PALETTE.length] }"
            ></span>
            <span class="text-slate-700 truncate">{{ slice.label }}</span>
          </div>
          <div class="text-right shrink-0 tabular-nums">
            <span class="font-semibold text-slate-800">NT$ {{ formatTwd(slice.amountTwd) }}</span>
            <span class="text-slate-500 ml-1.5">({{ (slice.ratio * 100).toFixed(1) }}%)</span>
          </div>
        </div>
      </div>
    </div>

    <!-- ==================== 卡片 4：月／季／年已實現損益與配息 ==================== -->
    <div class="bg-white rounded-2xl p-5 shadow-sm border border-slate-100 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="text-base font-bold text-slate-800">已實現損益與配息</h3>

        <div
          role="group"
          aria-label="損益長條圖時間粒度"
          class="flex rounded-lg bg-slate-100 p-0.5 text-xs font-medium"
        >
          <button
            type="button"
            :aria-pressed="periodBucket === 'month'"
            class="min-h-[28px] px-2.5 py-1 rounded-md transition-all"
            :class="
              periodBucket === 'month'
                ? 'bg-white text-teal-700 font-bold shadow-sm'
                : 'text-slate-500 hover:text-slate-800'
            "
            @click="periodBucket = 'month'"
          >
            月
          </button>
          <button
            type="button"
            :aria-pressed="periodBucket === 'quarter'"
            class="min-h-[28px] px-2.5 py-1 rounded-md transition-all"
            :class="
              periodBucket === 'quarter'
                ? 'bg-white text-teal-700 font-bold shadow-sm'
                : 'text-slate-500 hover:text-slate-800'
            "
            @click="periodBucket = 'quarter'"
          >
            季
          </button>
          <button
            type="button"
            :aria-pressed="periodBucket === 'year'"
            class="min-h-[28px] px-2.5 py-1 rounded-md transition-all"
            :class="
              periodBucket === 'year'
                ? 'bg-white text-teal-700 font-bold shadow-sm'
                : 'text-slate-500 hover:text-slate-800'
            "
            @click="periodBucket = 'year'"
          >
            年
          </button>
        </div>
      </div>

      <div class="h-64 relative flex items-center justify-center">
        <canvas ref="barCanvasRef" class="w-full h-full"></canvas>
      </div>
    </div>

    <!-- ==================== 卡片 5：標的績效排行與未沖銷批次明細 ==================== -->
    <div
      v-if="report"
      class="bg-white rounded-2xl p-5 shadow-sm border border-slate-100 space-y-3"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="text-base font-bold text-slate-800">標的績效排行</h3>

        <!-- 排序控制按鈕列 -->
        <div class="flex flex-wrap items-center gap-1 text-[11px]">
          <button
            type="button"
            class="px-2 py-1 rounded-md border transition-colors"
            :class="
              rankingSortKey === 'totalReturnTwd'
                ? 'bg-teal-700 text-white border-teal-700'
                : 'bg-slate-50 text-slate-600 border-slate-200'
            "
            @click="toggleSort('totalReturnTwd')"
          >
            總報酬 {{ rankingSortKey === 'totalReturnTwd' ? (rankingSortDesc ? '↓' : '↑') : '' }}
          </button>
          <button
            type="button"
            class="px-2 py-1 rounded-md border transition-colors"
            :class="
              rankingSortKey === 'totalReturnRate'
                ? 'bg-teal-700 text-white border-teal-700'
                : 'bg-slate-50 text-slate-600 border-slate-200'
            "
            @click="toggleSort('totalReturnRate')"
          >
            報酬率 {{ rankingSortKey === 'totalReturnRate' ? (rankingSortDesc ? '↓' : '↑') : '' }}
          </button>
          <button
            type="button"
            class="px-2 py-1 rounded-md border transition-colors"
            :class="
              rankingSortKey === 'winRate'
                ? 'bg-teal-700 text-white border-teal-700'
                : 'bg-slate-50 text-slate-600 border-slate-200'
            "
            @click="toggleSort('winRate')"
          >
            勝率 {{ rankingSortKey === 'winRate' ? (rankingSortDesc ? '↓' : '↑') : '' }}
          </button>
        </div>
      </div>

      <div v-if="sortedRankings.length === 0" class="text-xs text-slate-400 text-center py-6">
        此篩選區間內尚無標的交易或持倉紀錄
      </div>

      <div v-else class="space-y-2">
        <div
          v-for="row in sortedRankings"
          :key="row.symbol"
          class="border border-slate-200 rounded-xl overflow-hidden"
        >
          <button
            type="button"
            :data-testid="`ranking-row-${row.symbol}`"
            class="w-full text-left p-3 bg-slate-50/70 hover:bg-slate-100/80 transition-colors space-y-2"
            @click="toggleExpandSymbol(row.symbol)"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="min-w-0">
                <span class="font-bold text-sm text-slate-800">{{ row.symbol }}</span>
                <span v-if="row.assetName" class="text-xs text-slate-500 ml-1.5">
                  {{ row.assetName }}
                </span>
                <span class="ml-2 text-[11px] px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-500">
                  {{ row.currency }}
                </span>
              </div>

              <div class="text-right shrink-0 tabular-nums">
                <span class="text-sm font-extrabold" :class="getPnlColorClass(row.totalReturnTwd)">
                  NT$ {{ formatSignedTwd(row.totalReturnTwd) }}
                </span>
                <span class="block text-[11px] font-semibold" :class="getPnlColorClass(row.totalReturnTwd)">
                  {{ formatPercent(row.totalReturnRate) }}
                </span>
              </div>
            </div>

            <div class="grid grid-cols-4 gap-1.5 text-[11px] text-slate-600">
              <div>
                <span class="block text-slate-400">交易 / 勝率</span>
                <span class="font-medium tabular-nums">
                  {{ row.tradeCount }} 次 / {{ row.winRate !== null ? formatPercent(row.winRate, false) : '—' }}
                </span>
              </div>
              <div>
                <span class="block text-slate-400">已實現</span>
                <span class="font-medium tabular-nums" :class="getPnlColorClass(row.realizedPnlTwd)">
                  {{ formatSignedTwd(row.realizedPnlTwd) }}
                </span>
              </div>
              <div>
                <span class="block text-slate-400">配息 / 未實現</span>
                <span class="font-medium tabular-nums">
                  {{ formatTwd(row.dividendTwd) }} /
                  <span :class="getPnlColorClass(row.unrealizedPnlTwd)">
                    {{ formatSignedTwd(row.unrealizedPnlTwd) }}
                  </span>
                </span>
              </div>
              <div class="text-right">
                <span class="block text-slate-400">持有 / 費用</span>
                <span class="font-medium tabular-nums">
                  {{ formatNumber(row.holdingQuantity) }} 股 · {{ formatTwd(row.totalFeesTwd) }}
                </span>
              </div>
            </div>
          </button>

          <!-- 展開顯示未沖銷買進批次 (openLots) 明細 -->
          <div
            v-if="expandedSymbols.has(row.symbol)"
            class="p-3 bg-white border-t border-slate-200 space-y-2 text-xs"
            :data-testid="`ranking-lots-${row.symbol}`"
          >
            <div class="font-semibold text-slate-700">未沖銷買進批次明細 (Open Lots)</div>
            <div v-if="row.openLots.length === 0" class="text-slate-400">
              目前已全數清倉，無未沖銷批次
            </div>
            <div
              v-for="lot in row.openLots"
              :key="lot.buyEventId"
              class="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-slate-50 border border-slate-100"
            >
              <div class="tabular-nums">
                <span class="font-medium text-slate-700">買進日 {{ lot.buyDate }}</span>
                <span class="text-slate-400 ml-2">剩餘 {{ formatNumber(lot.remainingQuantity) }} 股</span>
              </div>
              <div class="text-right text-slate-600 tabular-nums">
                <span>單位成本 {{ formatNumber(lot.unitCost) }} {{ lot.currency }}</span>
                <span class="block text-[11px] text-slate-400">
                  剩餘台幣成本 NT$ {{ formatTwd(lot.remainingTwdCost) }}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    </template>
  </div>
</template>
