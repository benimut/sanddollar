<script setup lang="ts">
/**
 * @file MarketPriceExplorer.vue
 * @description 本地快取與雲端隨選行情之圖表與價格明細表檢視元件
 *
 * 核心業務職責：
 * 1. 優先讀取本機 IndexedDB（SandDollarInvestmentDB）行情快照，並支援非持倉標的之隨選歷史日線查詢。
 * 2. 支援「當日（1D）」開盤按需盤中分時波動圖（Edge Cache 60 秒快取，1m / 5m 粒度與手動刷新）。
 * 3. 提供「單一標的走勢」與「多標的比較」明確切換按鈕；兩模式預設皆不預選任何標的（僅由持倉頁跳轉帶入時自動選取）。
 * 4. 單一標的走勢圖疊加本地買入／賣出時間點標記，Tooltip 顯示買賣方向、股數、單價與實際交易金額。
 */

import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue';
import {
  Chart,
  LineController,
  LineElement,
  PointElement,
  CategoryScale,
  LinearScale,
  Tooltip,
  Legend,
  Filler,
} from 'chart.js';
import {
  getAllFxSnapshots,
  getAllPriceSnapshots,
  getAllTrackedAssetsCache,
  getInvestmentEvents,
  getMarketSyncMetadata,
} from '@/db/investmentDb';
import { useInvestmentPreferences } from '@/investment/composables/useInvestmentPreferences';
import {
  buildMultiTargetComparisonSeries,
  buildSelectableMarketTargets,
  buildSingleTargetPriceSeries,
  extractTradeMarkersForSymbol,
  type ChartTradeMarkerPoint,
  type SelectableMarketTarget,
} from '@/investment/engine/marketChartEngine';
import {
  fetchMarketHistory,
  fetchMarketIntraday,
} from '@/investment/utils/marketApi';
import type {
  InvestmentEvent,
  MarketFxSnapshot,
  MarketIntradayResponseDto,
  MarketPriceSnapshot,
  MarketSyncMetadata,
  TrackedAssetCacheRecord,
} from '@/types/investment';
import {
  getTodayDateString,
  shiftDateByMonths,
  shiftDateByYears,
  formatTradingViewDateTick,
} from '@/utils/date';

Chart.register(
  LineController,
  LineElement,
  PointElement,
  CategoryScale,
  LinearScale,
  Tooltip,
  Legend,
  Filler,
);

const props = defineProps<{
  /** 由持倉總覽頁點擊「走勢」跳轉帶入之標的代碼 */
  initialSymbol?: string;
}>();

const { preferredSymbols } = useInvestmentPreferences();

/** 視圖模式：單一標的走勢 | 多標的比較 */
type ExplorerMode = 'single' | 'multi';
const activeMode = ref<ExplorerMode>('single');

/** 區間快選類型 */
type QuickRange = '1d' | '1m' | '3m' | '6m' | 'ytd' | '1y' | 'all' | 'custom';
const quickRange = ref<QuickRange>('all');
const startDate = ref<string>('');
const endDate = ref<string>('');

/** 選取狀態（預設皆不預選任何標的） */
const singleSelectedKey = ref<string>('');
const multiSelectedKeys = ref<string[]>([]);

/** 單一標的與多標的即時檢索關鍵字 */
const singleSearchQuery = ref<string>('');
const multiSearchQuery = ref<string>('');

/** 本機資料庫載入狀態 */
const isLoading = ref(true);
const trackedAssets = ref<TrackedAssetCacheRecord[]>([]);
const priceSnapshots = ref<MarketPriceSnapshot[]>([]);
const fxSnapshots = ref<MarketFxSnapshot[]>([]);
const investmentEvents = ref<InvestmentEvent[]>([]);
const syncMeta = ref<MarketSyncMetadata | null>(null);

/** 當日（1D）盤中分時即時報價狀態 */
const intradayInterval = ref<'1m' | '5m'>('5m');
const intradayData = ref<MarketIntradayResponseDto | null>(null);
const isLoadingIntraday = ref(false);
const intradayError = ref('');

/** 非持倉標的隨選歷史日線載入狀態 */
const isLoadingHistory = ref(false);
const historyNotice = ref('');
const onDemandFetchedSymbols = new Set<string>();

/** 是否處於單一標的「當日（1D）」盤中分時模式 */
const isIntradayMode = computed(
  () => activeMode.value === 'single' && quickRange.value === '1d',
);

/** Chart.js Canvas 與實例 */
const chartCanvasRef = ref<HTMLCanvasElement | null>(null);
let chartInstance: Chart | null = null;

/** 多線圖色盤 */
const MULTI_COLORS = [
  '#0f766e',
  '#0284c7',
  '#d97706',
  '#7c3aed',
  '#db2777',
  '#059669',
  '#ea580c',
  '#4f46e5',
];

/** 可選市場標的清單（常用標的置頂） */
const selectableTargets = computed<SelectableMarketTarget[]>(() => {
  return buildSelectableMarketTargets(
    trackedAssets.value,
    priceSnapshots.value,
    fxSnapshots.value,
    preferredSymbols.value,
  );
});

const targetMap = computed(() => {
  const map = new Map<string, SelectableMarketTarget>();
  for (const t of selectableTargets.value) {
    map.set(t.key, t);
  }
  return map;
});

/** 單一標的清單（不依常用標的排序，依類型與代號自然排序） */
const singleTargets = computed<SelectableMarketTarget[]>(() => {
  return [...selectableTargets.value].sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'asset' ? -1 : 1;
    }
    return a.symbol.localeCompare(b.symbol);
  });
});

/** 單一標的檢索過濾後清單（保留已選項目以免下拉值消失，不依常用標的排序） */
const filteredSingleTargets = computed<SelectableMarketTarget[]>(() => {
  const q = singleSearchQuery.value.trim().toLowerCase();
  if (!q) return singleTargets.value;
  return singleTargets.value.filter(
    (t) =>
      t.key === singleSelectedKey.value ||
      t.symbol.toLowerCase().includes(q) ||
      (t.name ?? '').toLowerCase().includes(q),
  );
});

/** 多標的標籤列預設只顯示常用偏好標的與目前已選入比較之標的 */
const visibleMultiChipTargets = computed<SelectableMarketTarget[]>(() => {
  return selectableTargets.value.filter(
    (t) => t.isPreferred || multiSelectedKeys.value.includes(t.key),
  );
});

/** 多標的搜尋輸入框即時符合之候選清單（供搜尋加入非偏好標的） */
const multiSearchMatches = computed<SelectableMarketTarget[]>(() => {
  const q = multiSearchQuery.value.trim().toLowerCase();
  if (!q) return [];
  return selectableTargets.value.filter(
    (t) =>
      t.symbol.toLowerCase().includes(q) ||
      (t.name ?? '').toLowerCase().includes(q),
  );
});

/** 計算套用至引擎的有效起訖日 */
const effectiveDateRange = computed<{ start?: string; end?: string }>(() => {
  if (quickRange.value === 'all') {
    return {};
  }
  if (quickRange.value === 'custom') {
    return {
      start: startDate.value.trim() || undefined,
      end: endDate.value.trim() || undefined,
    };
  }

  const todayStr = getTodayDateString();

  if (quickRange.value === 'ytd') {
    return { start: `${todayStr.slice(0, 4)}-01-01`, end: todayStr };
  }
  if (quickRange.value === '1m') {
    return { start: shiftDateByMonths(todayStr, -1), end: todayStr };
  }
  if (quickRange.value === '3m') {
    return { start: shiftDateByMonths(todayStr, -3), end: todayStr };
  }
  if (quickRange.value === '6m') {
    return { start: shiftDateByMonths(todayStr, -6), end: todayStr };
  }
  if (quickRange.value === '1y') {
    return { start: shiftDateByYears(todayStr, -1), end: todayStr };
  }

  return { start: todayStr, end: todayStr };
});

/** 單一標的運算結果 */
const singleResult = computed(() => {
  if (activeMode.value !== 'single' || !singleSelectedKey.value) {
    return null;
  }
  return buildSingleTargetPriceSeries(
    priceSnapshots.value,
    fxSnapshots.value,
    singleSelectedKey.value,
    effectiveDateRange.value.start,
    effectiveDateRange.value.end,
  );
});

/** 單一標的買入／賣出標記點 */
const singleTradeMarkers = computed(() => {
  if (activeMode.value !== 'single' || !singleSelectedKey.value || !singleResult.value) {
    return { buyMarkers: [] as ChartTradeMarkerPoint[], sellMarkers: [] as ChartTradeMarkerPoint[] };
  }
  return extractTradeMarkersForSymbol(
    investmentEvents.value,
    singleSelectedKey.value,
    singleResult.value.points,
    effectiveDateRange.value.start,
    effectiveDateRange.value.end,
  );
});

/** 單日交易標記查詢索引（供明細表顯示交易徽章） */
const tradeBadgeByDate = computed(() => {
  const map = new Map<string, { buys: ChartTradeMarkerPoint[]; sells: ChartTradeMarkerPoint[] }>();
  for (const m of singleTradeMarkers.value.buyMarkers) {
    const entry = map.get(m.date) ?? { buys: [], sells: [] };
    entry.buys.push(m);
    map.set(m.date, entry);
  }
  for (const m of singleTradeMarkers.value.sellMarkers) {
    const entry = map.get(m.date) ?? { buys: [], sells: [] };
    entry.sells.push(m);
    map.set(m.date, entry);
  }
  return map;
});

/** 單一標的明細表列（最新日期在前） */
const singleTableRows = computed(() => {
  if (!singleResult.value) return [];
  return [...singleResult.value.points].reverse();
});

/** 多標的比較運算結果 */
const multiResult = computed(() => {
  if (activeMode.value !== 'multi' || multiSelectedKeys.value.length === 0) {
    return null;
  }
  return buildMultiTargetComparisonSeries(
    priceSnapshots.value,
    fxSnapshots.value,
    multiSelectedKeys.value,
    effectiveDateRange.value.start,
    effectiveDateRange.value.end,
  );
});

/** 格式化數字 */
function formatPrice(val: number | null, decimals = 2): string {
  if (val === null || !Number.isFinite(val)) return '—';
  return val.toLocaleString('zh-TW', {
    minimumFractionDigits: 0,
    maximumFractionDigits: decimals,
  });
}

/** 格式化百分比 */
function formatPercent(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(2)}%`;
}

/** 格式化同步時間 */
const formattedSyncTime = computed(() => {
  const ts = syncMeta.value?.lastSyncedAt;
  if (!ts) return '尚未完成雲端備份同步';
  return new Date(ts).toLocaleString('zh-TW', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
});

/** 切換單一標的／多標的模式 */
function switchExplorerMode(mode: ExplorerMode) {
  if (mode === 'multi' && quickRange.value === '1d') {
    quickRange.value = '1m';
  }
  activeMode.value = mode;
}

/** 切換多標的複選 */
function toggleMultiTarget(key: string) {
  if (multiSelectedKeys.value.includes(key)) {
    multiSelectedKeys.value = multiSelectedKeys.value.filter((k) => k !== key);
  } else {
    multiSelectedKeys.value = [...multiSelectedKeys.value, key];
  }
}

/** 清除多標的選取 */
function clearMultiSelection() {
  multiSelectedKeys.value = [];
}

/** 銷毀既有 Chart 實例 */
function destroyChart() {
  if (chartInstance) {
    chartInstance.destroy();
    chartInstance = null;
  }
}

/** 繪製或更新 Chart.js 折線圖 */
function renderChart() {
  destroyChart();
  const canvas = chartCanvasRef.value;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  if (isIntradayMode.value) {
    const intra = intradayData.value;
    if (!intra || intra.points.length === 0) {
      return;
    }

    const labels = intra.points.map((pt) => pt.timeLabel);
    const prices = intra.points.map((pt) => pt.price);
    const datasets: Chart['data']['datasets'] = [
      {
        label: `${intra.symbol} 分時價格 (${intra.interval})`,
        data: prices,
        borderColor: '#0284c7',
        backgroundColor: 'rgba(2, 132, 199, 0.10)',
        borderWidth: 2,
        pointRadius: labels.length > 80 ? 0 : 2,
        pointHoverRadius: 5,
        spanGaps: true,
        fill: true,
        tension: 0.15,
        order: 1,
      },
    ];

    if (intra.previousClose !== null && Number.isFinite(intra.previousClose)) {
      const prevClose = intra.previousClose;
      datasets.push({
        label: '昨收參考價',
        data: labels.map(() => prevClose),
        borderColor: '#94a3b8',
        borderDash: [4, 4],
        borderWidth: 1,
        pointRadius: 0,
        pointHoverRadius: 0,
        fill: false,
        order: 2,
      });
    }

    chartInstance = new Chart(ctx, {
      type: 'line',
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: {
            display: true,
            position: 'top',
            labels: { boxWidth: 10, font: { size: 11 } },
          },
        },
        scales: {
          x: {
            ticks: {
              maxTicksLimit: 8,
              font: { size: 10 },
              minRotation: 0,
              maxRotation: 0,
              autoSkip: true,
            },
            grid: { display: false },
          },
          y: {
            ticks: { font: { size: 10 } },
          },
        },
      },
    });
    return;
  }

  if (activeMode.value === 'single') {
    const res = singleResult.value;
    if (!res || (res.points.length === 0 && singleTradeMarkers.value.buyMarkers.length === 0 && singleTradeMarkers.value.sellMarkers.length === 0)) {
      return;
    }

    // 合併價格日期與交易日期，確保若交易日無快照也能在圖上標記
    const dateSet = new Set<string>(res.points.map((p) => p.date));
    for (const m of singleTradeMarkers.value.buyMarkers) dateSet.add(m.date);
    for (const m of singleTradeMarkers.value.sellMarkers) dateSet.add(m.date);
    const labels = Array.from(dateSet).sort((a, b) => a.localeCompare(b));

    const priceByDate = new Map(res.points.map((p) => [p.date, p.price]));
    const buyByDate = new Map(singleTradeMarkers.value.buyMarkers.map((m) => [m.date, m]));
    const sellByDate = new Map(singleTradeMarkers.value.sellMarkers.map((m) => [m.date, m]));

    const lineData = labels.map((d) => priceByDate.get(d) ?? null);
    const buyData = labels.map((d) => buyByDate.get(d)?.yValue ?? null);
    const sellData = labels.map((d) => sellByDate.get(d)?.yValue ?? null);

    const datasets: Chart['data']['datasets'] = [
      {
        label: `${res.targetKey} 收盤價`,
        data: lineData,
        borderColor: '#0e7490',
        backgroundColor: 'rgba(14, 116, 144, 0.08)',
        borderWidth: 2,
        pointRadius: labels.length > 60 ? 0 : 2.5,
        pointHoverRadius: 5,
        spanGaps: true,
        fill: true,
        tension: 0.15,
        order: 1,
      },
    ];

    if (singleTradeMarkers.value.buyMarkers.length > 0) {
      datasets.push({
        label: '買入時間點',
        data: buyData,
        borderColor: '#059669',
        backgroundColor: '#10b981',
        pointStyle: 'triangle',
        pointRadius: 7,
        pointHoverRadius: 9,
        showLine: false,
        order: 3,
      });
    }

    if (singleTradeMarkers.value.sellMarkers.length > 0) {
      datasets.push({
        label: '賣出時間點',
        data: sellData,
        borderColor: '#e11d48',
        backgroundColor: '#f43f5e',
        pointStyle: 'rectRot',
        pointRadius: 7,
        pointHoverRadius: 9,
        showLine: false,
        order: 2,
      });
    }

    chartInstance = new Chart(ctx, {
      type: 'line',
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: {
            display: true,
            position: 'top',
            labels: { boxWidth: 10, font: { size: 11 } },
          },
          tooltip: {
            callbacks: {
              afterBody: (items) => {
                const dateLabel = items[0]?.label;
                if (!dateLabel) return [];
                const lines: string[] = [];
                const buyMarker = buyByDate.get(dateLabel);
                if (buyMarker) {
                  for (const t of buyMarker.trades) {
                    lines.push(
                      `▲ 買入 ${t.quantity} 股 @ ${formatPrice(t.unitPrice)}｜實際金額 ${t.currency} ${formatPrice(t.actualAmount)}`,
                    );
                  }
                }
                const sellMarker = sellByDate.get(dateLabel);
                if (sellMarker) {
                  for (const t of sellMarker.trades) {
                    lines.push(
                      `◆ 賣出 ${t.quantity} 股 @ ${formatPrice(t.unitPrice)}｜實際金額 ${t.currency} ${formatPrice(t.actualAmount)}`,
                    );
                  }
                }
                return lines;
              },
            },
          },
        },
        scales: {
          x: {
            ticks: {
              maxTicksLimit: 6,
              font: { size: 10 },
              minRotation: 0,
              maxRotation: 0,
              autoSkip: true,
              autoSkipPadding: 16,
              callback(val, tickIndex, ticks) {
                const labelIdx = typeof val === 'number' ? val : Number(val);
                return formatTradingViewDateTick(labels, labelIdx, tickIndex, ticks);
              },
            },
            grid: { display: false },
          },
          y: {
            ticks: { font: { size: 10 } },
          },
        },
      },
    });
    return;
  }

  // 多標的比較模式
  const mRes = multiResult.value;
  if (!mRes || mRes.dates.length === 0 || mRes.series.length === 0) {
    return;
  }

  chartInstance = new Chart(ctx, {
    type: 'line',
    data: {
      labels: mRes.dates,
      datasets: mRes.series.map((s, idx) => {
        const color = MULTI_COLORS[idx % MULTI_COLORS.length];
        return {
          label: s.targetKey,
          data: s.percentValues,
          borderColor: color,
          backgroundColor: color,
          borderWidth: 2,
          pointRadius: mRes.dates.length > 60 ? 0 : 2,
          pointHoverRadius: 5,
          spanGaps: true,
          tension: 0.15,
        };
      }),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: {
          display: true,
          position: 'top',
          labels: { boxWidth: 10, font: { size: 11 } },
        },
        tooltip: {
          callbacks: {
            label: (ctxItem) => {
              const val = ctxItem.parsed.y;
              if (val === null || !Number.isFinite(val)) {
                return `${ctxItem.dataset.label}: —`;
              }
              return `${ctxItem.dataset.label}: ${formatPercent(val)}`;
            },
          },
        },
      },
      scales: {
        x: {
          ticks: {
            maxTicksLimit: 6,
            font: { size: 10 },
            minRotation: 0,
            maxRotation: 0,
            autoSkip: true,
            autoSkipPadding: 16,
            callback(val, tickIndex, ticks) {
              const labelIdx = typeof val === 'number' ? val : Number(val);
              return formatTradingViewDateTick(mRes.dates, labelIdx, tickIndex, ticks);
            },
          },
          grid: { display: false },
        },
        y: {
          ticks: {
            font: { size: 10 },
            callback: (value) => `${Number(value) > 0 ? '+' : ''}${value}%`,
          },
        },
      },
    },
  });
}

/** 僅從本機 IndexedDB 載入所有行情備份與本地交易事件 */
async function loadLocalData() {
  isLoading.value = true;
  try {
    const [tracked, prices, fx, events, meta] = await Promise.all([
      getAllTrackedAssetsCache(),
      getAllPriceSnapshots(),
      getAllFxSnapshots(),
      getInvestmentEvents(),
      getMarketSyncMetadata(),
    ]);
    trackedAssets.value = tracked;
    priceSnapshots.value = prices;
    fxSnapshots.value = fx;
    investmentEvents.value = events;
    syncMeta.value = meta;
  } finally {
    isLoading.value = false;
  }
}

/** 針對本機少於 2 筆之單一非匯率標的，按需向雲端 D1 查詢 2020 至今歷史日線並寫回 IndexedDB */
async function ensureOnDemandHistory(rawKey: string) {
  const cleaned = rawKey.trim();
  if (!cleaned || cleaned.startsWith('FX:')) return;

  const upper = cleaned.toUpperCase();
  if (onDemandFetchedSymbols.has(upper)) return;

  const localCount = priceSnapshots.value.filter(
    (p) => p.symbol.toUpperCase() === upper,
  ).length;
  onDemandFetchedSymbols.add(upper);

  // 若本機已有 >= 2 筆日線快照，直接沿用本機資料（保護離線檢視效能與測試隔離）
  if (localCount > 1) return;

  isLoadingHistory.value = true;
  historyNotice.value = '';
  try {
    const res = await fetchMarketHistory({
      symbols: [cleaned],
      startDate: '2020-01-01',
      endDate: getTodayDateString(),
    });
    if (res.ok && res.prices.length > 0) {
      priceSnapshots.value = await getAllPriceSnapshots();
    } else if (!res.ok) {
      historyNotice.value = res.message || '暫時無法從雲端載入完整歷史日線';
    }
  } finally {
    isLoadingHistory.value = false;
  }
}

/** 按需取得單一標的當日（1D）盤中分時波動報價 */
async function loadIntradayData() {
  const cleaned = singleSelectedKey.value.trim();
  if (!cleaned || !isIntradayMode.value) {
    intradayData.value = null;
    intradayError.value = '';
    return;
  }

  if (cleaned.startsWith('FX:')) {
    intradayData.value = null;
    intradayError.value = '匯率標的暫不提供當日分時走勢，請切換近 1 月以上歷史日線。';
    return;
  }

  isLoadingIntraday.value = true;
  intradayError.value = '';
  try {
    const res = await fetchMarketIntraday({
      symbol: cleaned,
      interval: intradayInterval.value,
    });
    if (!res.ok || !res.data) {
      intradayData.value = null;
      intradayError.value = res.message || '目前無當日盤中分時資料';
      return;
    }
    intradayData.value = res.data;
  } finally {
    isLoadingIntraday.value = false;
  }
}

watch(
  () => props.initialSymbol,
  (sym) => {
    const cleaned = sym?.trim();
    if (cleaned) {
      activeMode.value = 'single';
      singleSelectedKey.value = cleaned;
    }
  },
  { immediate: true },
);

watch(
  [activeMode, singleSelectedKey, quickRange],
  ([mode, sym, range]) => {
    if (mode !== 'single' || !sym?.trim()) {
      intradayData.value = null;
      intradayError.value = '';
      return;
    }
    if (range === '1d') {
      void loadIntradayData();
    } else {
      void ensureOnDemandHistory(sym);
    }
  },
);

watch(intradayInterval, () => {
  if (isIntradayMode.value && singleSelectedKey.value.trim()) {
    void loadIntradayData();
  }
});

watch(
  [activeMode, quickRange, singleResult, multiResult, singleTradeMarkers, intradayData],
  async () => {
    await nextTick();
    renderChart();
  },
  { deep: true },
);

onMounted(async () => {
  await loadLocalData();
  if (activeMode.value === 'single' && singleSelectedKey.value.trim()) {
    if (quickRange.value === '1d') {
      await loadIntradayData();
    } else {
      await ensureOnDemandHistory(singleSelectedKey.value);
    }
  }
  await nextTick();
  renderChart();
});

onUnmounted(() => {
  destroyChart();
});
</script>

<template>
  <div class="space-y-4" data-testid="market-price-explorer">
    <!-- 頂部控制與本地備份狀態 -->
    <section class="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
      <div class="flex items-center justify-between gap-2">
        <div>
          <h3 class="text-sm font-bold text-slate-800">行情報表</h3>
          <p class="text-[11px] text-slate-500">
            本機快取（{{ priceSnapshots.length }} 筆股價 / {{ fxSnapshots.length }} 筆匯率）｜支援隨選歷史與盤中分時
          </p>
        </div>
        <span class="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600">
          {{ formattedSyncTime }}
        </span>
      </div>

      <!-- 模式切換按鈕：單一標的走勢 vs 多標的比較 -->
      <div class="grid grid-cols-2 gap-2">
        <button
          type="button"
          data-testid="market-mode-single"
          :aria-pressed="activeMode === 'single'"
          class="rounded-xl border px-3 py-2 text-xs font-bold transition-colors"
          :class="
            activeMode === 'single'
              ? 'border-cyan-700 bg-cyan-50 text-cyan-900'
              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
          "
          @click="switchExplorerMode('single')"
        >
          單一標的走勢
        </button>
        <button
          type="button"
          data-testid="market-mode-multi"
          :aria-pressed="activeMode === 'multi'"
          class="rounded-xl border px-3 py-2 text-xs font-bold transition-colors"
          :class="
            activeMode === 'multi'
              ? 'border-cyan-700 bg-cyan-50 text-cyan-900'
              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
          "
          @click="switchExplorerMode('multi')"
        >
          多標的比較
        </button>
      </div>

      <!-- 時間區間篩選 -->
      <div class="flex flex-wrap gap-1.5">
        <button
          v-for="item in [
            { id: '1d', label: '當日' },
            { id: '1m', label: '近1月' },
            { id: '3m', label: '近3月' },
            { id: '6m', label: '近6月' },
            { id: 'ytd', label: '今年' },
            { id: '1y', label: '近1年' },
            { id: 'all', label: '全部' },
            { id: 'custom', label: '自訂' },
          ]"
          :key="item.id"
          type="button"
          :data-testid="`quick-range-${item.id}`"
          class="rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors"
          :class="
            quickRange === item.id
              ? 'bg-cyan-800 text-white'
              : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
          "
          @click="
            () => {
              if (item.id === '1d' && activeMode === 'multi') {
                activeMode = 'single';
              }
              quickRange = item.id as QuickRange;
            }
          "
        >
          {{ item.label }}
        </button>
      </div>

      <div v-if="quickRange === 'custom'" class="grid grid-cols-2 gap-2">
        <input
          v-model="startDate"
          type="date"
          aria-label="起始日期"
          class="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700"
        />
        <input
          v-model="endDate"
          type="date"
          aria-label="結束日期"
          class="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700"
        />
      </div>
    </section>

    <!-- 無備份資料空狀態 -->
    <div
      v-if="!isLoading && selectableTargets.length === 0 && !singleSelectedKey"
      class="rounded-2xl border border-slate-200 bg-white p-6 text-center text-xs text-slate-500"
    >
      目前本機尚無雲端行情快取資料，請先於「⚙️ 管理」頁執行同步備份，或透過持倉更新報價（也可直接於上方選取標的載入歷史日線或盤中分時）。
    </div>

    <!-- 模式 A：單一標的走勢 -->
    <template v-else-if="activeMode === 'single'">
      <section class="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
        <div class="space-y-2">
          <label for="single-target-select" class="block text-xs font-bold text-slate-700">
            選擇追蹤標的
          </label>
          <input
            v-model="singleSearchQuery"
            type="search"
            data-testid="input-single-market-search"
            placeholder="檢索代號或名稱..."
            aria-label="檢索追蹤標的"
            class="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-800 focus:border-cyan-700 focus:bg-white focus:outline-none"
          />
          <select
            id="single-target-select"
            v-model="singleSelectedKey"
            data-testid="select-single-market-target"
            class="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800 focus:border-cyan-700 focus:outline-none"
          >
            <option value="">-- 請選擇標的 --</option>
            <option
              v-for="t in filteredSingleTargets"
              :key="t.key"
              :value="t.key"
            >
              {{ t.symbol }}{{ t.name ? ` · ${t.name}` : '' }}（{{ t.pointCount }} 筆）
            </option>
          </select>
        </div>

        <div
          v-if="!singleSelectedKey"
          data-testid="single-empty-prompt"
          class="rounded-xl bg-slate-50 p-6 text-center text-xs text-slate-500"
        >
          請從上方下拉選單選擇一檔標的，檢視價格走勢圖與買賣標記。
        </div>

        <!-- 當日（1D）按需盤中分時面板 -->
        <template v-else-if="isIntradayMode">
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-sky-100 bg-sky-50/70 px-3 py-2">
            <div class="flex items-center gap-1.5">
              <span class="text-[11px] font-bold text-sky-900">盤中粒度</span>
              <button
                type="button"
                data-testid="intraday-interval-1m"
                class="rounded-lg px-2 py-0.5 text-[11px] font-bold transition-colors"
                :class="
                  intradayInterval === '1m'
                    ? 'bg-sky-700 text-white'
                    : 'bg-white text-slate-600 border border-slate-200'
                "
                @click="intradayInterval = '1m'"
              >
                1m
              </button>
              <button
                type="button"
                data-testid="intraday-interval-5m"
                class="rounded-lg px-2 py-0.5 text-[11px] font-bold transition-colors"
                :class="
                  intradayInterval === '5m'
                    ? 'bg-sky-700 text-white'
                    : 'bg-white text-slate-600 border border-slate-200'
                "
                @click="intradayInterval = '5m'"
              >
                5m
              </button>
            </div>
            <div class="flex items-center gap-2">
              <span class="text-[10px] text-sky-800">Edge Cache 60 秒節流，不寫入歷史快照</span>
              <button
                type="button"
                data-testid="btn-refresh-intraday"
                :disabled="isLoadingIntraday"
                class="rounded-lg border border-sky-300 bg-white px-2.5 py-1 text-[11px] font-bold text-sky-900 hover:bg-sky-100 disabled:opacity-50"
                @click="loadIntradayData"
              >
                {{ isLoadingIntraday ? '更新中...' : '刷新分時' }}
              </button>
            </div>
          </div>

          <div
            v-if="isLoadingIntraday && !intradayData"
            class="rounded-xl bg-slate-50 p-6 text-center text-xs text-slate-500"
          >
            正在載入 {{ singleSelectedKey }} 當日盤中分時報價...
          </div>

          <div
            v-else-if="intradayError"
            role="alert"
            class="rounded-xl border border-amber-200 bg-amber-50 p-4 text-center text-xs text-amber-800"
          >
            {{ intradayError }}
          </div>

          <template v-else-if="intradayData">
            <div class="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="intraday-summary-cards">
              <div class="rounded-xl bg-slate-50 p-2.5">
                <div class="text-[10px] text-slate-500">盤中最新價</div>
                <div class="text-sm font-extrabold text-slate-900 tabular-nums">
                  {{ formatPrice(intradayData.latestPrice) }}
                </div>
                <div class="text-[10px] text-slate-400 tabular-nums">
                  {{ intradayData.asOfDate }}{{ intradayData.asOfTime ? ` ${intradayData.asOfTime}` : '' }} · {{ intradayData.currency }}
                </div>
              </div>
              <div class="rounded-xl bg-slate-50 p-2.5">
                <div class="text-[10px] text-slate-500">當日漲跌幅</div>
                <div
                  class="text-sm font-extrabold tabular-nums"
                  :class="
                    (intradayData.changePercent ?? 0) > 0
                      ? 'text-emerald-600'
                      : (intradayData.changePercent ?? 0) < 0
                        ? 'text-rose-600'
                        : 'text-slate-700'
                  "
                >
                  {{ formatPercent(intradayData.changePercent) }}
                </div>
                <div class="text-[10px] text-slate-400 tabular-nums">
                  {{
                    intradayData.changeAmount !== null
                      ? `${intradayData.changeAmount > 0 ? '+' : ''}${formatPrice(intradayData.changeAmount)}`
                      : '—'
                  }}
                </div>
              </div>
              <div class="rounded-xl bg-slate-50 p-2.5">
                <div class="text-[10px] text-slate-500">昨收參考價</div>
                <div class="text-sm font-bold text-slate-800 tabular-nums">
                  {{ formatPrice(intradayData.previousClose) }}
                </div>
                <div class="text-[10px] text-slate-400">
                  {{ intradayData.source }}
                </div>
              </div>
              <div class="rounded-xl bg-slate-50 p-2.5">
                <div class="text-[10px] text-slate-500">分時點數</div>
                <div class="text-sm font-bold text-slate-800 tabular-nums">
                  {{ intradayData.points.length }} 筆
                </div>
                <div class="text-[10px] text-slate-400">
                  狀態：{{ intradayData.marketState }}
                </div>
              </div>
            </div>

            <div class="h-64 w-full" data-testid="intraday-chart-container">
              <canvas ref="chartCanvasRef" />
            </div>
          </template>
        </template>

        <template v-else>
          <div
            v-if="isLoadingHistory"
            class="rounded-xl border border-cyan-100 bg-cyan-50 px-3 py-2 text-xs text-cyan-800"
          >
            正在從雲端資料庫補充 {{ singleSelectedKey }} 歷史日線...
          </div>
          <div
            v-else-if="historyNotice"
            class="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800"
          >
            {{ historyNotice }}
          </div>

          <template v-if="singleResult">
          <!-- 統計摘要卡片 -->
          <div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div class="rounded-xl bg-slate-50 p-2.5">
              <div class="text-[10px] text-slate-500">最新價</div>
              <div class="text-sm font-extrabold text-slate-900 tabular-nums">
                {{ formatPrice(singleResult.summary.latestPrice) }}
              </div>
              <div class="text-[10px] text-slate-400 tabular-nums">
                {{ singleResult.summary.latestDate || '—' }}
              </div>
            </div>
            <div class="rounded-xl bg-slate-50 p-2.5">
              <div class="text-[10px] text-slate-500">區間漲跌幅</div>
              <div
                class="text-sm font-extrabold tabular-nums"
                :class="
                  (singleResult.summary.changePercent ?? 0) > 0
                    ? 'text-emerald-600'
                    : (singleResult.summary.changePercent ?? 0) < 0
                      ? 'text-rose-600'
                      : 'text-slate-700'
                "
              >
                {{ formatPercent(singleResult.summary.changePercent) }}
              </div>
              <div class="text-[10px] text-slate-400 tabular-nums">
                {{ singleResult.summary.pointCount }} 筆資料
              </div>
            </div>
            <div class="rounded-xl bg-slate-50 p-2.5">
              <div class="text-[10px] text-slate-500">區間最高</div>
              <div class="text-sm font-bold text-slate-800 tabular-nums">
                {{ formatPrice(singleResult.summary.maxPrice) }}
              </div>
              <div class="text-[10px] text-slate-400 tabular-nums">
                {{ singleResult.summary.maxDate || '—' }}
              </div>
            </div>
            <div class="rounded-xl bg-slate-50 p-2.5">
              <div class="text-[10px] text-slate-500">區間最低</div>
              <div class="text-sm font-bold text-slate-800 tabular-nums">
                {{ formatPrice(singleResult.summary.minPrice) }}
              </div>
              <div class="text-[10px] text-slate-400 tabular-nums">
                {{ singleResult.summary.minDate || '—' }}
              </div>
            </div>
          </div>

          <!-- 折線圖（含買賣標記） -->
          <div class="h-64 w-full" data-testid="single-price-chart-container">
            <canvas ref="chartCanvasRef" />
          </div>

          <!-- 買賣紀錄標記說明（若有） -->
          <div
            v-if="singleTradeMarkers.buyMarkers.length > 0 || singleTradeMarkers.sellMarkers.length > 0"
            data-testid="trade-markers-legend"
            class="rounded-xl border border-cyan-100 bg-cyan-50/70 px-3 py-2 text-[11px] text-cyan-900 flex flex-wrap gap-3"
          >
            <span>圖表已標記本機交易紀錄：</span>
            <span class="font-semibold text-emerald-700">
              ▲ 買入 {{ singleTradeMarkers.buyMarkers.length }} 日
            </span>
            <span class="font-semibold text-rose-700">
              ◆ 賣出 {{ singleTradeMarkers.sellMarkers.length }} 日
            </span>
          </div>

          <!-- 每日歷史價格明細表 -->
          <div class="overflow-x-auto rounded-xl border border-slate-200">
            <table class="w-full text-left text-xs" data-testid="single-price-table">
              <thead class="bg-slate-50 text-[11px] text-slate-500">
                <tr>
                  <th class="px-3 py-2 font-semibold">日期</th>
                  <th class="px-3 py-2 font-semibold text-right">收盤價</th>
                  <th class="px-3 py-2 font-semibold text-right">日漲跌</th>
                  <th class="px-3 py-2 font-semibold">交易 / 來源</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
                <tr v-if="singleTableRows.length === 0">
                  <td colspan="4" class="px-3 py-4 text-center text-slate-400">
                    選定區間內無價格資料
                  </td>
                </tr>
                <tr v-for="pt in singleTableRows" :key="pt.date" class="hover:bg-slate-50">
                  <td class="px-3 py-2 font-medium text-slate-800 tabular-nums">{{ pt.date }}</td>
                  <td class="px-3 py-2 text-right font-bold text-slate-900 tabular-nums">
                    {{ formatPrice(pt.price) }}
                  </td>
                  <td
                    class="px-3 py-2 text-right font-semibold tabular-nums"
                    :class="
                      (pt.diffFromPrevious ?? 0) > 0
                        ? 'text-emerald-600'
                        : (pt.diffFromPrevious ?? 0) < 0
                          ? 'text-rose-600'
                          : 'text-slate-400'
                    "
                  >
                    {{
                      pt.diffFromPrevious === null
                        ? '—'
                        : `${pt.diffFromPrevious > 0 ? '+' : ''}${formatPrice(pt.diffFromPrevious)}`
                    }}
                  </td>
                  <td class="px-3 py-2 text-[11px] text-slate-500 space-y-0.5">
                    <div v-if="tradeBadgeByDate.get(pt.date)">
                      <span
                        v-for="(bm, i) in tradeBadgeByDate.get(pt.date)?.buys"
                        :key="`b-${i}`"
                        class="inline-block rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800 mr-1"
                      >
                        買入 {{ formatPrice(bm.totalActualAmount) }}
                      </span>
                      <span
                        v-for="(sm, i) in tradeBadgeByDate.get(pt.date)?.sells"
                        :key="`s-${i}`"
                        class="inline-block rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-800 mr-1"
                      >
                        賣出 {{ formatPrice(sm.totalActualAmount) }}
                      </span>
                    </div>
                    <div class="text-[10px] text-slate-400">{{ pt.source || '—' }}</div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          </template>
        </template>
      </section>
    </template>

    <!-- 模式 B：多標的比較 -->
    <template v-else>
      <section class="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-xs font-bold text-slate-700">
            複選比較標的（已選 {{ multiSelectedKeys.length }} 檔）
          </span>
          <div class="flex gap-1.5">
            <button
              v-if="multiSelectedKeys.length > 0"
              type="button"
              class="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-50"
              @click="clearMultiSelection"
            >
              清除
            </button>
          </div>
        </div>

        <!-- 多標的搜尋加入框（可檢索並加入非偏好標的） -->
        <div class="space-y-1.5">
          <input
            v-model="multiSearchQuery"
            type="search"
            data-testid="input-multi-market-search"
            placeholder="搜尋代號或名稱以加入比較..."
            aria-label="搜尋加入比較標的"
            class="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-800 focus:border-cyan-700 focus:bg-white focus:outline-none"
          />
          <div
            v-if="multiSearchQuery.trim()"
            data-testid="multi-search-results"
            class="rounded-xl border border-slate-200 bg-slate-50 p-2 space-y-1 max-h-40 overflow-y-auto"
          >
            <div v-if="multiSearchMatches.length === 0" class="text-center py-2 text-[11px] text-slate-400">
              查無符合「{{ multiSearchQuery.trim() }}」的追蹤標的
            </div>
            <button
              v-for="t in multiSearchMatches"
              :key="`search-${t.key}`"
              type="button"
              :data-testid="`multi-search-item-${t.key}`"
              class="w-full flex items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors"
              :class="
                multiSelectedKeys.includes(t.key)
                  ? 'bg-cyan-50 text-cyan-900 font-bold'
                  : 'bg-white text-slate-700 hover:bg-slate-100'
              "
              @click="toggleMultiTarget(t.key)"
            >
              <span class="truncate">
                {{ t.isPreferred ? '★ ' : '' }}{{ t.symbol }}{{ t.name ? ` · ${t.name}` : '' }}
              </span>
              <span class="text-[11px] shrink-0 ml-2">
                {{ multiSelectedKeys.includes(t.key) ? '✓ 已選' : '+ 加入' }}
              </span>
            </button>
          </div>
        </div>

        <!-- 複選標籤列（僅顯示常用偏好標的＋目前已選標的） -->
        <div class="flex flex-wrap gap-1.5" data-testid="multi-target-selector">
          <button
            v-for="t in visibleMultiChipTargets"
            :key="t.key"
            type="button"
            :data-testid="`multi-target-chip-${t.key}`"
            :aria-pressed="multiSelectedKeys.includes(t.key)"
            class="rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-colors"
            :class="
              multiSelectedKeys.includes(t.key)
                ? 'border-cyan-700 bg-cyan-800 text-white'
                : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
            "
            @click="toggleMultiTarget(t.key)"
          >
            {{ t.isPreferred ? '★ ' : '' }}{{ t.symbol }}
          </button>
          <span
            v-if="visibleMultiChipTargets.length === 0"
            class="text-[11px] text-slate-400"
          >
            尚未設定常用標的，請透過上方搜尋框檢索並加入比較標的。
          </span>
        </div>

        <div
          v-if="multiSelectedKeys.length === 0"
          data-testid="multi-empty-prompt"
          class="rounded-xl bg-slate-50 p-6 text-center text-xs text-slate-500"
        >
          請點擊上方常用標的標籤或透過搜尋框加入標的進行比較。
        </div>

        <template v-else-if="multiResult">
          <!-- 多標的基準日漲跌幅比較圖 -->
          <div class="h-64 w-full" data-testid="multi-price-chart-container">
            <canvas ref="chartCanvasRef" />
          </div>

          <!-- 多標的統計比較表 -->
          <div class="overflow-x-auto rounded-xl border border-slate-200">
            <table class="w-full text-left text-xs" data-testid="multi-price-table">
              <thead class="bg-slate-50 text-[11px] text-slate-500">
                <tr>
                  <th class="px-3 py-2 font-semibold">標的</th>
                  <th class="px-3 py-2 font-semibold text-right">最新價</th>
                  <th class="px-3 py-2 font-semibold text-right">區間漲跌</th>
                  <th class="px-3 py-2 font-semibold text-right">區間高低</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
                <tr v-for="row in multiResult.rows" :key="row.targetKey" class="hover:bg-slate-50">
                  <td class="px-3 py-2">
                    <div class="font-bold text-slate-800">
                      {{ targetMap.get(row.targetKey)?.isPreferred ? '★ ' : '' }}{{ row.targetKey }}
                    </div>
                    <div class="text-[10px] text-slate-400 tabular-nums">
                      {{ row.latestDate || '—' }}（{{ row.pointCount }} 筆）
                    </div>
                  </td>
                  <td class="px-3 py-2 text-right font-bold text-slate-900 tabular-nums">
                    {{ formatPrice(row.latestPrice) }}
                  </td>
                  <td
                    class="px-3 py-2 text-right font-bold tabular-nums"
                    :class="
                      (row.changePercent ?? 0) > 0
                        ? 'text-emerald-600'
                        : (row.changePercent ?? 0) < 0
                          ? 'text-rose-600'
                          : 'text-slate-500'
                    "
                  >
                    {{ formatPercent(row.changePercent) }}
                  </td>
                  <td class="px-3 py-2 text-right text-[11px] text-slate-600 tabular-nums">
                    {{ formatPrice(row.minPrice) }} ~ {{ formatPrice(row.maxPrice) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </section>
    </template>
  </div>
</template>
