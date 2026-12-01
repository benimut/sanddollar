<script setup lang="ts">
/**
 * @file PriceHistoryModal.vue
 * @description 同一家商店之同一項產品價格變化圖表全螢幕檢視元件
 *
 * 核心業務職責：
 * 1. 提供「先選商店、再選該商店的產品」互動挑選（複用 SelectModal，支援搜尋與購買次數標註）。
 * 2. 呈現價格摘要指標（最新單價、累計漲跌幅、歷史最低價、歷史最高價）。
 * 3. 整合 Chart.js LineController 繪製單價隨時間變化之折線圖，並支援互動 Tooltip 顯示日期、單價、數量與價差。
 * 4. 呈現依時間降冪排列之歷史購買紀錄列表（日期、單價、數量與前次價差徽章）。
 */

import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue';
import {
  Chart,
  LineController,
  LineElement,
  PointElement,
  CategoryScale,
  LinearScale,
  Tooltip,
  Filler,
} from 'chart.js';
import { ChevronDown, Store, Package } from 'lucide-vue-next';
import SelectModal, { type SelectItem } from './SelectModal.vue';
import {
  extractMerchantsWithProducts,
  extractProductsByMerchant,
  buildProductPriceHistory,
  type MerchantOptionSummary,
  type MerchantProductSummary,
} from '@/utils/priceHistory';
import type { ExpenseRecord } from '@/types';

// 註冊 Chart.js 折線圖所需控制器與元件
Chart.register(
  LineController,
  LineElement,
  PointElement,
  CategoryScale,
  LinearScale,
  Tooltip,
  Filler
);

const props = defineProps<{
  /** 是否顯示價格趨勢視窗 */
  isOpen: boolean;
  /** 全部歷史消費支出記錄（跨月份） */
  expenses: ExpenseRecord[];
  /** 預設帶入之商店名稱 */
  initialMerchant: string;
  /** 預設帶入之產品名稱 */
  initialProductName: string;
}>();

const emit = defineEmits<{
  /** 關閉價格趨勢視窗 */
  (e: 'close'): void;
}>();

// 目前選取之商店與產品
const selectedMerchant = ref('');
const selectedProduct = ref('');

// SelectModal 開關狀態
const isMerchantModalOpen = ref(false);
const isProductModalOpen = ref(false);

// Chart.js 畫布與實例參考
const chartCanvasRef = ref<HTMLCanvasElement | null>(null);
let priceChartInstance: Chart | null = null;

/** 所有含商品紀錄的商店清單 */
const merchantSummaries = computed<MerchantOptionSummary[]>(() =>
  extractMerchantsWithProducts(props.expenses)
);

/** 供商店 SelectModal 使用的選項清單 */
const merchantSelectItems = computed<SelectItem<MerchantOptionSummary>[]>(() =>
  merchantSummaries.value.map((m) => ({
    name: m.merchant,
    detail: `${m.productCount} 種商品 · ${m.recordCount} 筆`,
    raw: m,
  }))
);

/** 目前選定商店買過的所有產品清單 */
const productSummaries = computed<MerchantProductSummary[]>(() =>
  extractProductsByMerchant(props.expenses, selectedMerchant.value)
);

/** 供產品 SelectModal 使用的選項清單 */
const productSelectItems = computed<SelectItem<MerchantProductSummary>[]>(() =>
  productSummaries.value.map((p) => ({
    name: p.name,
    detail: `購買 ${p.purchaseCount} 次 · 最新 $${p.latestUnitPrice.toLocaleString()}`,
    raw: p,
  }))
);

/** 目前選定「商店 × 產品」的價格歷史結果 */
const historyResult = computed(() =>
  buildProductPriceHistory(props.expenses, selectedMerchant.value, selectedProduct.value)
);

/** 依時間降冪排列的歷史購買紀錄（最新在上） */
const descendingHistoryPoints = computed(() => [...historyResult.value.points].reverse());

/** 累計漲跌幅顯示文字與色彩樣式 */
const changeDisplay = computed(() => {
  const { totalDiff, changePercent } = historyResult.value.summary;
  if (totalDiff === null) {
    return { text: '--', className: 'text-slate-400', subText: '需至少 2 筆紀錄' };
  }
  const pctText =
    changePercent !== null
      ? ` (${changePercent > 0 ? '+' : ''}${changePercent.toFixed(1)}%)`
      : '';
  if (totalDiff > 0) {
    return {
      text: `+$${totalDiff.toLocaleString()}`,
      className: 'text-rose-600',
      subText: `較首次上漲${pctText}`,
    };
  }
  if (totalDiff < 0) {
    return {
      text: `-$${Math.abs(totalDiff).toLocaleString()}`,
      className: 'text-emerald-600',
      subText: `較首次下降${pctText}`,
    };
  }
  return {
    text: '持平',
    className: 'text-slate-600',
    subText: '與首次相同 (0.0%)',
  };
});

/**
 * 格式化單價金額
 */
function formatPrice(val: number | null): string {
  if (val === null) return '--';
  return `NT$ ${val.toLocaleString()}`;
}

/**
 * 取得逐筆價差徽章文字與樣式
 */
function getDiffBadge(diff: number | null): { text: string; className: string } {
  if (diff === null) {
    return { text: '首次', className: 'bg-slate-100 text-slate-500' };
  }
  if (diff > 0) {
    return { text: `+$${diff.toLocaleString()}`, className: 'bg-rose-50 text-rose-600 border border-rose-100' };
  }
  if (diff < 0) {
    return { text: `-$${Math.abs(diff).toLocaleString()}`, className: 'bg-emerald-50 text-emerald-600 border border-emerald-100' };
  }
  return { text: '持平', className: 'bg-slate-100 text-slate-600' };
}

/**
 * 銷毀既有 Chart.js 實例
 */
function destroyChart() {
  if (priceChartInstance) {
    priceChartInstance.destroy();
    priceChartInstance = null;
  }
}

/**
 * 繪製或更新商品價格變化折線圖
 */
function renderPriceChart() {
  destroyChart();
  if (!props.isOpen || !chartCanvasRef.value) return;

  const points = historyResult.value.points;
  if (points.length === 0) return;

  const ctx = chartCanvasRef.value.getContext('2d');
  if (!ctx) return;

  const labels = points.map((pt) => pt.date);
  const prices = points.map((pt) => pt.unitPrice);

  priceChartInstance = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: `${historyResult.value.productName} 單價`,
          data: prices,
          borderColor: '#0F766E',
          backgroundColor: 'rgba(15, 118, 110, 0.12)',
          borderWidth: 2.5,
          fill: true,
          tension: 0.2,
          pointRadius: 5,
          pointHoverRadius: 7,
          pointBackgroundColor: '#0F766E',
          pointBorderColor: '#FFFFFF',
          pointBorderWidth: 2,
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
      scales: {
        x: {
          grid: {
            display: false,
          },
          ticks: {
            maxRotation: 45,
            minRotation: 0,
            font: {
              size: 11,
            },
          },
        },
        y: {
          beginAtZero: false,
          grace: '15%',
          suggestedMin: 0,
          ticks: {
            font: {
              size: 11,
            },
            callback: (val) => `$${Number(val).toLocaleString()}`,
          },
        },
      },
      plugins: {
        legend: {
          display: false,
        },
        tooltip: {
          callbacks: {
            title: (items) => {
              const idx = items[0]?.dataIndex ?? 0;
              return points[idx]?.date ?? '';
            },
            label: (item) => {
              const pt = points[item.dataIndex];
              if (!pt) return '';
              return ` 單價: NT$ ${pt.unitPrice.toLocaleString()} (數量 ×${pt.quantity})`;
            },
            afterLabel: (item) => {
              const pt = points[item.dataIndex];
              if (!pt) return '';
              if (pt.diffFromPrevious === null) return ' 首次購買紀錄';
              if (pt.diffFromPrevious > 0) return ` 較前次：+$${pt.diffFromPrevious.toLocaleString()}`;
              if (pt.diffFromPrevious < 0) return ` 較前次：-$${Math.abs(pt.diffFromPrevious).toLocaleString()}`;
              return ' 較前次：持平';
            },
          },
        },
      },
    },
  });
}

/**
 * 處理使用者於 SelectModal 切換商店
 * 若新商店不含原本選定的產品，自動選擇該商店購買次數最多的產品
 */
function handleSelectMerchant(item: SelectItem<MerchantOptionSummary>) {
  selectedMerchant.value = item.name;
  const products = extractProductsByMerchant(props.expenses, item.name);
  const keepSame = products.find((p) => p.name === selectedProduct.value);
  if (keepSame) {
    selectedProduct.value = keepSame.name;
  } else if (products.length > 0) {
    // 優先選取該店購買次數最多者，次數相同則依自然排序取第一項
    const topProduct = [...products].sort((a, b) => b.purchaseCount - a.purchaseCount)[0];
    selectedProduct.value = topProduct.name;
  } else {
    selectedProduct.value = '';
  }
}

/**
 * 處理使用者於 SelectModal 切換產品
 */
function handleSelectProduct(item: SelectItem<MerchantProductSummary>) {
  selectedProduct.value = item.name;
}

/**
 * 當開啟視窗或初始目標變更時，同步商店與產品並繪製圖表
 */
watch(
  () => [props.isOpen, props.initialMerchant, props.initialProductName] as const,
  async ([isOpen, initMerchant, initProduct]) => {
    if (!isOpen) {
      destroyChart();
      return;
    }
    selectedMerchant.value = initMerchant.trim();
    selectedProduct.value = initProduct.trim();
    await nextTick();
    renderPriceChart();
  },
  { immediate: true }
);

/**
 * 當選取之商店、產品或歷史支出資料更新時即時重繪圖表
 */
watch(
  [selectedMerchant, selectedProduct, () => props.expenses],
  async () => {
    if (!props.isOpen) return;
    await nextTick();
    renderPriceChart();
  }
);

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && props.isOpen && !isMerchantModalOpen.value && !isProductModalOpen.value) {
    emit('close');
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeydown);
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown);
  destroyChart();
});
</script>

<template>
  <div
    v-if="isOpen"
    class="fixed inset-0 z-50 bg-slate-100 flex flex-col font-sans"
    role="dialog"
    aria-modal="true"
    aria-label="商品價格趨勢"
    data-testid="price-history-modal"
  >
    <!-- 頂部標題列 -->
    <header class="bg-teal-700 text-white shadow-sm shrink-0">
      <div class="max-w-md mx-auto px-4 py-3.5 flex items-center justify-between">
        <h2 class="text-base font-bold">商品價格趨勢</h2>
        <button
          type="button"
          class="text-sm bg-teal-800/80 hover:bg-teal-800 px-3 py-1 rounded-lg text-teal-100 transition-colors"
          data-testid="btn-close-price-history"
          @click="$emit('close')"
        >
          關閉
        </button>
      </div>
    </header>

    <!-- 主內容區 -->
    <main class="flex-1 overflow-y-auto">
      <div class="max-w-md mx-auto p-4 space-y-4">
        <!-- 商店與產品挑選卡片 -->
        <div class="bg-white rounded-2xl p-4 shadow-sm border border-slate-100 space-y-2.5">
          <!-- 商店選擇按鈕 -->
          <button
            type="button"
            data-testid="btn-pick-merchant"
            class="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-slate-50 hover:bg-teal-50/70 border border-slate-200 transition-colors text-left"
            @click="isMerchantModalOpen = true"
          >
            <div class="flex items-center gap-2 min-w-0">
              <Store class="w-4 h-4 text-teal-700 shrink-0" aria-hidden="true" />
              <div class="min-w-0">
                <span class="block text-[10px] text-slate-400">商店</span>
                <span class="block text-sm font-bold text-slate-800 truncate" data-testid="selected-merchant-label">
                  {{ selectedMerchant || '請選擇商店' }}
                </span>
              </div>
            </div>
            <ChevronDown class="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
          </button>

          <!-- 產品選擇按鈕 -->
          <button
            type="button"
            data-testid="btn-pick-product"
            :disabled="!selectedMerchant || productSelectItems.length === 0"
            class="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-slate-50 hover:bg-teal-50/70 border border-slate-200 transition-colors text-left disabled:opacity-50 disabled:cursor-not-allowed"
            @click="isProductModalOpen = true"
          >
            <div class="flex items-center gap-2 min-w-0">
              <Package class="w-4 h-4 text-teal-700 shrink-0" aria-hidden="true" />
              <div class="min-w-0">
                <span class="block text-[10px] text-slate-400">產品</span>
                <span class="block text-sm font-bold text-slate-800 truncate" data-testid="selected-product-label">
                  {{ selectedProduct || '請選擇產品' }}
                </span>
              </div>
            </div>
            <ChevronDown class="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
          </button>
        </div>

        <!-- 無資料狀態 -->
        <div
          v-if="historyResult.points.length === 0"
          class="bg-white rounded-2xl p-8 text-center text-slate-400 text-xs border border-slate-100"
          data-testid="price-history-empty"
        >
          尚無此商店商品的購買紀錄，請選擇其他商店或產品。
        </div>

        <template v-else>
          <!-- 價格摘要指標 (2x2 網格) -->
          <div class="grid grid-cols-2 gap-3" data-testid="price-history-summary">
            <!-- 最新單價 -->
            <div class="bg-white rounded-2xl p-3.5 shadow-sm border border-slate-100">
              <span class="block text-[11px] text-slate-400 font-medium">最新單價</span>
              <span class="block text-lg font-extrabold text-teal-700 tabular-nums mt-0.5" data-testid="summary-latest-price">
                {{ formatPrice(historyResult.summary.latestPrice) }}
              </span>
              <span class="block text-[10px] text-slate-400 mt-0.5">
                {{ historyResult.summary.latestDate }} · 共 {{ historyResult.summary.purchaseCount }} 次
              </span>
            </div>

            <!-- 累計漲跌幅 -->
            <div class="bg-white rounded-2xl p-3.5 shadow-sm border border-slate-100">
              <span class="block text-[11px] text-slate-400 font-medium">累計漲跌幅</span>
              <span
                class="block text-lg font-extrabold tabular-nums mt-0.5"
                :class="changeDisplay.className"
                data-testid="summary-price-change"
              >
                {{ changeDisplay.text }}
              </span>
              <span class="block text-[10px] text-slate-400 mt-0.5">
                {{ changeDisplay.subText }}
              </span>
            </div>

            <!-- 歷史最低價 -->
            <div class="bg-white rounded-2xl p-3.5 shadow-sm border border-slate-100">
              <span class="block text-[11px] text-slate-400 font-medium">歷史最低價</span>
              <span class="block text-base font-extrabold text-emerald-700 tabular-nums mt-0.5" data-testid="summary-min-price">
                {{ formatPrice(historyResult.summary.minPrice) }}
              </span>
              <span class="block text-[10px] text-slate-400 mt-0.5">
                {{ historyResult.summary.minDate }}
              </span>
            </div>

            <!-- 歷史最高價 -->
            <div class="bg-white rounded-2xl p-3.5 shadow-sm border border-slate-100">
              <span class="block text-[11px] text-slate-400 font-medium">歷史最高價</span>
              <span class="block text-base font-extrabold text-rose-700 tabular-nums mt-0.5" data-testid="summary-max-price">
                {{ formatPrice(historyResult.summary.maxPrice) }}
              </span>
              <span class="block text-[10px] text-slate-400 mt-0.5">
                {{ historyResult.summary.maxDate }}
              </span>
            </div>
          </div>

          <!-- 價格變化折線圖卡片 -->
          <div class="bg-white rounded-2xl p-4 shadow-sm border border-slate-100 space-y-2.5">
            <div class="flex items-center justify-between">
              <h3 class="text-sm font-bold text-slate-800">單價變化曲線</h3>
              <span class="text-[11px] text-slate-400">單位：新台幣 (NT$)</span>
            </div>

            <div class="h-56 relative">
              <canvas ref="chartCanvasRef" class="w-full h-full" data-testid="price-history-canvas"></canvas>
            </div>

            <p
              v-if="historyResult.points.length === 1"
              class="text-[11px] text-slate-500 bg-slate-50 rounded-lg px-3 py-2 text-center"
              data-testid="single-point-notice"
            >
              目前僅有 1 筆購買紀錄，未來再次購買後即可呈現價格變化曲線
            </p>
          </div>

          <!-- 歷史購買紀錄列表（最新在上） -->
          <div class="bg-white rounded-2xl p-4 shadow-sm border border-slate-100 space-y-2.5">
            <h3 class="text-sm font-bold text-slate-800">
              歷史購買紀錄（{{ descendingHistoryPoints.length }} 筆）
            </h3>

            <div class="divide-y divide-slate-100" data-testid="price-history-list">
              <div
                v-for="(pt, idx) in descendingHistoryPoints"
                :key="`${pt.expenseId ?? 'exp'}-${pt.date}-${idx}`"
                class="py-2.5 flex items-center justify-between gap-2"
                data-testid="price-history-row"
              >
                <div class="min-w-0">
                  <div class="flex items-center gap-2">
                    <span class="text-xs font-semibold text-slate-700 tabular-nums">{{ pt.date }}</span>
                    <span class="text-[11px] text-slate-400 tabular-nums">數量 ×{{ pt.quantity }}</span>
                  </div>
                  <p v-if="pt.note" class="text-[11px] text-slate-400 truncate mt-0.5">
                    備註：{{ pt.note }}
                  </p>
                </div>

                <div class="flex items-center gap-2 shrink-0 tabular-nums">
                  <span
                    class="text-[11px] font-semibold px-2 py-0.5 rounded-full"
                    :class="getDiffBadge(pt.diffFromPrevious).className"
                  >
                    {{ getDiffBadge(pt.diffFromPrevious).text }}
                  </span>
                  <span class="text-sm font-extrabold text-slate-800">
                    NT$ {{ pt.unitPrice.toLocaleString() }}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </template>
      </div>
    </main>

    <!-- 商店挑選彈窗（複用既有 SelectModal） -->
    <SelectModal
      :is-open="isMerchantModalOpen"
      title="選擇商店"
      :items="merchantSelectItems"
      placeholder="搜尋商店名稱..."
      @select="handleSelectMerchant"
      @close="isMerchantModalOpen = false"
    />

    <!-- 產品挑選彈窗（複用既有 SelectModal） -->
    <SelectModal
      :is-open="isProductModalOpen"
      :title="`選擇產品（${selectedMerchant}）`"
      :items="productSelectItems"
      placeholder="搜尋產品名稱..."
      @select="handleSelectProduct"
      @close="isProductModalOpen = false"
    />
  </div>
</template>
