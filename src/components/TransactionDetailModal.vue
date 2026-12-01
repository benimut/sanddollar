<script setup lang="ts">
/**
 * @file TransactionDetailModal.vue
 * @description 收支與回饋明細唯讀完整檢視彈窗元件
 *
 * 核心業務職責：
 * 1. 以唯讀模式完整顯示單筆支出、收入或每月回饋的所有欄位資訊，避免檢視時誤入編輯表單。
 * 2. 針對支出記錄呈現全部商品品項（不截斷數量），並支援點擊一般商品品項快速查看該「商店 × 產品」價格變化圖表。
 * 3. 完整顯示海外外幣資訊、電子發票資訊與備註內容。
 */

import { computed, onMounted, onUnmounted } from 'vue';
import { X, TrendingUp } from 'lucide-vue-next';
import { isRegularProductItem } from '@/utils/priceHistory';
import type { ExpenseItem, ExpenseRecord, IncomeRecord, MonthlyReward, TransactionEditTarget } from '@/types';

const props = defineProps<{
  /** 是否顯示彈窗 */
  isOpen: boolean;
  /** 欲檢視之目標記錄（支出、收入或回饋） */
  target: TransactionEditTarget | null;
}>();

const emit = defineEmits<{
  /** 關閉唯讀檢視彈窗 */
  (e: 'close'): void;
  /** 點擊支出中之一般商品品項，請求查看價格變化圖表 */
  (e: 'view-price-history', payload: { merchant: string; productName: string }): void;
}>();

/** 視窗標題依記錄類型動態切換 */
const modalTitle = computed(() => {
  if (!props.target) return '明細內容';
  if (props.target.type === 'expense') return '支出明細';
  if (props.target.type === 'income') return '收入明細';
  return '回饋明細';
});

/** 強型別取得支出資料 */
const expenseData = computed<ExpenseRecord | null>(() =>
  props.target?.type === 'expense' ? props.target.data : null
);

/** 強型別取得收入資料 */
const incomeData = computed<IncomeRecord | null>(() =>
  props.target?.type === 'income' ? props.target.data : null
);

/** 強型別取得回饋資料 */
const rewardData = computed<MonthlyReward | null>(() =>
  props.target?.type === 'reward' ? props.target.data : null
);

/**
 * 計算品項小計金額（向下相容未填入 subtotal 之舊資料）
 */
function getItemSubtotal(item: ExpenseItem): number {
  if (Number.isFinite(Number(item.subtotal))) {
    return Number(item.subtotal);
  }
  return (Number(item.quantity) || 1) * (Number(item.unitPrice) || 0);
}

/**
 * 格式化數字為千分位字串
 */
function formatAmount(num?: number): string {
  return (Number(num) || 0).toLocaleString();
}

/**
 * 判斷商品項目是否可檢視價格變化趨勢（回傳 boolean 避免樣板 v-else 過度收斂型別）
 */
function canViewPriceHistory(item: ExpenseItem): boolean {
  return isRegularProductItem(item);
}

/**
 * 點擊一般商品品項，通知父層開啟同商店同產品價格變化圖表
 */
function handleProductClick(item: ExpenseItem) {
  if (!expenseData.value || !canViewPriceHistory(item)) return;
  emit('view-price-history', {
    merchant: expenseData.value.merchant,
    productName: item.name,
  });
}

/**
 * 支援按下 Escape 鍵快速關閉彈窗
 */
function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && props.isOpen) {
    emit('close');
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeydown);
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown);
});
</script>

<template>
  <div
    v-if="isOpen && target"
    class="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-end sm:items-center justify-center p-0 sm:p-4 font-sans"
    role="dialog"
    aria-modal="true"
    :aria-label="modalTitle"
    data-testid="transaction-detail-modal"
    @click.self="$emit('close')"
  >
    <div class="bg-white w-full max-w-md rounded-t-2xl sm:rounded-2xl shadow-xl max-h-[85vh] flex flex-col overflow-hidden">
      <!-- 頂部標題列 -->
      <header class="bg-teal-700 text-white px-4 py-3.5 flex items-center justify-between shrink-0">
        <h2 class="text-base font-bold">{{ modalTitle }}</h2>
        <button
          type="button"
          class="p-1 rounded-lg text-teal-100 hover:bg-teal-800 hover:text-white transition-colors"
          aria-label="關閉明細視窗"
          data-testid="btn-close-detail-modal"
          @click="$emit('close')"
        >
          <X class="w-5 h-5" aria-hidden="true" />
        </button>
      </header>

      <!-- 主體捲動內容區 -->
      <div class="flex-1 overflow-y-auto p-4 space-y-4">
        <!-- ==================== 支出完整明細 ==================== -->
        <template v-if="expenseData">
          <!-- 店家與總額卡片 -->
          <div class="bg-rose-50/60 border border-rose-100 rounded-xl p-4 space-y-2">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <p class="text-xs text-slate-500">消費店家</p>
                <p class="text-base font-bold text-slate-800 break-words" data-testid="detail-merchant">
                  {{ expenseData.merchant }}
                </p>
              </div>
              <div class="text-right shrink-0 tabular-nums">
                <p class="text-xs text-rose-500">總支出</p>
                <p class="text-lg font-extrabold text-rose-600">
                  -NT$ {{ formatAmount(expenseData.totalAmount) }}
                </p>
              </div>
            </div>

            <div class="grid grid-cols-2 gap-2 pt-2 border-t border-rose-100 text-xs">
              <div>
                <span class="text-slate-400 block">消費日期</span>
                <span class="font-medium text-slate-700">{{ expenseData.date }}</span>
              </div>
              <div>
                <span class="text-slate-400 block">支付方式</span>
                <span class="font-medium text-slate-700">{{ expenseData.paymentMethod || '未填寫' }}</span>
              </div>
            </div>
          </div>

          <!-- 海外消費外幣資訊（若有） -->
          <div
            v-if="expenseData.isForeign"
            class="bg-amber-50/70 border border-amber-100 rounded-xl p-3.5 text-xs space-y-1.5"
          >
            <p class="font-bold text-amber-800">海外消費換算明細</p>
            <div class="grid grid-cols-2 gap-y-1 text-slate-700">
              <span>外幣金額：{{ expenseData.currency }} {{ formatAmount(expenseData.foreignAmount) }}</span>
              <span>台幣淨額：NT$ {{ formatAmount(expenseData.netTwdAmount) }}</span>
              <span>海外手續費：NT$ {{ formatAmount(expenseData.fee) }}</span>
              <span v-if="expenseData.exchangeRate">實質匯率：{{ expenseData.exchangeRate }}</span>
            </div>
          </div>

          <!-- 電子發票資訊（若有） -->
          <div
            v-if="expenseData.invoiceNumber || expenseData.invoiceRandomCode"
            class="bg-slate-50 border border-slate-100 rounded-xl p-3.5 text-xs flex flex-wrap gap-x-4 gap-y-1 text-slate-600"
          >
            <span v-if="expenseData.invoiceNumber">
              發票號碼：<strong class="text-slate-800">{{ expenseData.invoiceNumber }}</strong>
            </span>
            <span v-if="expenseData.invoiceRandomCode">
              隨機碼：<strong class="text-slate-800">{{ expenseData.invoiceRandomCode }}</strong>
            </span>
          </div>

          <!-- 完整商品品項清單 -->
          <div class="space-y-2">
            <div class="flex items-center justify-between">
              <h3 class="text-xs font-bold text-slate-700">
                商品明細（共 {{ expenseData.items?.length || 0 }} 項）
              </h3>
              <span class="text-[11px] text-teal-700 font-medium">點選商品可看價格變化</span>
            </div>

            <div
              v-if="!expenseData.items || expenseData.items.length === 0"
              class="text-xs text-slate-400 bg-slate-50 rounded-xl p-4 text-center"
            >
              此筆消費未記錄細項商品
            </div>

            <div v-else class="space-y-2">
              <template v-for="(item, idx) in expenseData.items" :key="item.id || idx">
                <!-- 一般商品：可點擊查看同店同品項價格趨勢 -->
                <button
                  v-if="canViewPriceHistory(item)"
                  type="button"
                  data-testid="detail-product-item"
                  :aria-label="`查看 ${item.name} 的價格變化`"
                  class="w-full text-left bg-slate-50 hover:bg-teal-50/70 active:scale-[0.99] border border-slate-100 hover:border-teal-200 rounded-xl p-3 transition-all flex items-center justify-between gap-2"
                  @click="handleProductClick(item)"
                >
                  <div class="min-w-0 space-y-1">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="text-sm font-semibold text-slate-800 break-words">
                        {{ item.name }}
                      </span>
                      <span
                        v-if="item.category"
                        class="text-[10px] px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-500"
                      >
                        {{ item.category }}
                      </span>
                    </div>
                    <p class="text-xs text-slate-500 tabular-nums">
                      單價 NT$ {{ formatAmount(item.unitPrice) }} × {{ item.quantity }}
                    </p>
                  </div>

                  <div class="flex items-center gap-2 shrink-0">
                    <span class="text-sm font-bold text-slate-800 tabular-nums">
                      NT$ {{ formatAmount(getItemSubtotal(item)) }}
                    </span>
                    <span
                      class="inline-flex items-center gap-0.5 text-[11px] font-semibold text-teal-700 bg-teal-50 border border-teal-200 px-2 py-1 rounded-lg"
                    >
                      <TrendingUp class="w-3.5 h-3.5" aria-hidden="true" />
                      <span>趨勢</span>
                    </span>
                  </div>
                </button>

                <!-- 折扣項目：唯讀顯示，不提供價格趨勢 -->
                <div
                  v-else
                  data-testid="detail-discount-item"
                  class="bg-slate-50/70 border border-dashed border-slate-200 rounded-xl p-3 flex items-center justify-between gap-2"
                >
                  <div class="min-w-0 space-y-0.5">
                    <div class="flex items-center gap-1.5">
                      <span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 font-medium">
                        折扣
                      </span>
                      <span class="text-sm font-medium text-slate-700 break-words">
                        {{ item.name || '折抵項目' }}
                      </span>
                    </div>
                  </div>
                  <span class="text-sm font-bold text-emerald-600 tabular-nums shrink-0">
                    NT$ {{ formatAmount(getItemSubtotal(item)) }}
                  </span>
                </div>
              </template>
            </div>
          </div>

          <!-- 備註 -->
          <div v-if="expenseData.note" class="bg-slate-50 border border-slate-100 rounded-xl p-3.5 space-y-1">
            <p class="text-[11px] font-semibold text-slate-500">備註</p>
            <p class="text-xs text-slate-700 whitespace-pre-wrap break-words">{{ expenseData.note }}</p>
          </div>
        </template>

        <!-- ==================== 收入完整明細 ==================== -->
        <template v-else-if="incomeData">
          <div class="bg-emerald-50/60 border border-emerald-100 rounded-xl p-4 space-y-2">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <p class="text-xs text-slate-500">收入來源</p>
                <p class="text-base font-bold text-slate-800 break-words">{{ incomeData.source }}</p>
              </div>
              <div class="text-right shrink-0 tabular-nums">
                <p class="text-xs text-emerald-600">實收金額</p>
                <p class="text-lg font-extrabold text-emerald-700">
                  +NT$ {{ formatAmount(incomeData.amount) }}
                </p>
              </div>
            </div>

            <div class="grid grid-cols-2 gap-2 pt-2 border-t border-emerald-100 text-xs">
              <div>
                <span class="text-slate-400 block">入帳日期</span>
                <span class="font-medium text-slate-700">{{ incomeData.date }}</span>
              </div>
              <div>
                <span class="text-slate-400 block">收入分類</span>
                <span class="font-medium text-slate-700">{{ incomeData.category || '未分類' }}</span>
              </div>
            </div>
          </div>

          <div
            v-if="incomeData.isForeign"
            class="bg-amber-50/70 border border-amber-100 rounded-xl p-3.5 text-xs space-y-1.5"
          >
            <p class="font-bold text-amber-800">外幣收入換算明細</p>
            <div class="grid grid-cols-2 gap-y-1 text-slate-700">
              <span>外幣金額：{{ incomeData.currency }} {{ formatAmount(incomeData.foreignAmount) }}</span>
              <span>收款手續費：NT$ {{ formatAmount(incomeData.fee) }}</span>
              <span v-if="incomeData.exchangeRate">實質匯率：{{ incomeData.exchangeRate }}</span>
            </div>
          </div>

          <div v-if="incomeData.note" class="bg-slate-50 border border-slate-100 rounded-xl p-3.5 space-y-1">
            <p class="text-[11px] font-semibold text-slate-500">備註</p>
            <p class="text-xs text-slate-700 whitespace-pre-wrap break-words">{{ incomeData.note }}</p>
          </div>
        </template>

        <!-- ==================== 回饋完整明細 ==================== -->
        <template v-else-if="rewardData">
          <div class="bg-blue-50/60 border border-blue-100 rounded-xl p-4 space-y-2">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <p class="text-xs text-slate-500">回饋來源</p>
                <p class="text-base font-bold text-slate-800 break-words">{{ rewardData.sourceName }}</p>
              </div>
              <div class="text-right shrink-0 tabular-nums">
                <p class="text-xs text-blue-600">回饋金額</p>
                <p class="text-lg font-extrabold text-blue-700">
                  +NT$ {{ formatAmount(rewardData.amount) }}
                </p>
              </div>
            </div>

            <div class="pt-2 border-t border-blue-100 text-xs">
              <span class="text-slate-400 block">所屬月份</span>
              <span class="font-medium text-slate-700">{{ rewardData.yearMonth }}</span>
            </div>
          </div>

          <div v-if="rewardData.note" class="bg-slate-50 border border-slate-100 rounded-xl p-3.5 space-y-1">
            <p class="text-[11px] font-semibold text-slate-500">備註</p>
            <p class="text-xs text-slate-700 whitespace-pre-wrap break-words">{{ rewardData.note }}</p>
          </div>
        </template>
      </div>

      <!-- 底部關閉按鈕 -->
      <footer class="p-3.5 border-t border-slate-100 bg-slate-50/70 shrink-0">
        <button
          type="button"
          class="w-full py-2.5 rounded-xl bg-white border border-slate-200 text-sm font-semibold text-slate-700 hover:bg-slate-100 transition-colors"
          @click="$emit('close')"
        >
          關閉
        </button>
      </footer>
    </div>
  </div>
</template>
