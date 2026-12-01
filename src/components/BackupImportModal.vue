<script setup lang="ts">
/**
 * @file BackupImportModal.vue
 * @description 備份 JSON 合併匯入預覽確認視窗元件
 *
 * 核心職責：
 * 1. 於真正寫入 IndexedDB 前，完整列出合併模式下實際會加入的各類筆數、交易明細摘要與設定項目名稱。
 * 2. 明確呈現已存在而自動略過的重複筆數，確保使用者充分掌握變更範圍後再確認寫入。
 * 3. 使用原生 <dialog> 實作無障礙彈窗並相容測試環境（無 showModal 時退回 open 屬性）。
 */

import { ref, computed, watch, onMounted } from 'vue';
import type { BackupImportPreviewData, ExpenseRecord } from '@/types';

const props = withDefaults(
  defineProps<{
    /** 是否開啟預覽確認視窗 */
    isOpen: boolean;
    /** 選取的備份檔案名稱 */
    fileName?: string;
    /** 備份合併差異預覽資料 */
    preview: BackupImportPreviewData | null;
    /** 是否正在寫入資料庫中 */
    isImporting?: boolean;
    /** 確認寫入階段發生的錯誤訊息 */
    errorMessage?: string;
  }>(),
  {
    fileName: '',
    isImporting: false,
    errorMessage: '',
  }
);

const emit = defineEmits<{
  (e: 'confirm'): void;
  (e: 'cancel'): void;
}>();

/** 原生 <dialog> 元素參照 */
const dialogRef = ref<HTMLDialogElement | null>(null);

/** 格式化後的備份匯出時間 */
const formattedExportedAt = computed(() => {
  const raw = props.preview?.exportedAt;
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString('zh-TW', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
});

/** 各資料表筆數統計摘要清單 */
const summaryRows = computed(() => {
  const p = props.preview;
  if (!p) return [];
  return [
    { key: 'expenses', label: '支出', add: p.toAddCount.expenses, skip: p.skippedCount.expenses },
    { key: 'incomes', label: '收入', add: p.toAddCount.incomes, skip: p.skippedCount.incomes },
    { key: 'rewards', label: '回饋', add: p.toAddCount.rewards, skip: p.skippedCount.rewards },
    { key: 'categories', label: '分類', add: p.toAddCount.categories, skip: p.skippedCount.categories },
    {
      key: 'paymentMethods',
      label: '支付方式',
      add: p.toAddCount.paymentMethods,
      skip: p.skippedCount.paymentMethods,
    },
    { key: 'merchants', label: '店家', add: p.toAddCount.merchants, skip: p.skippedCount.merchants },
    {
      key: 'incomeSources',
      label: '收入來源',
      add: p.toAddCount.incomeSources,
      skip: p.skippedCount.incomeSources,
    },
    {
      key: 'rewardSources',
      label: '回饋來源',
      add: p.toAddCount.rewardSources,
      skip: p.skippedCount.rewardSources,
    },
  ];
});

/** 是否包含至少一項設定表新增內容 */
const hasNewSettings = computed(() => {
  const p = props.preview;
  if (!p) return false;
  return (
    p.toAddCount.categories > 0 ||
    p.toAddCount.paymentMethods > 0 ||
    p.toAddCount.merchants > 0 ||
    p.toAddCount.incomeSources > 0 ||
    p.toAddCount.rewardSources > 0
  );
});

/**
 * 格式化新台幣金額顯示
 */
function formatCurrency(amount: number): string {
  const safe = typeof amount === 'number' && !Number.isNaN(amount) ? amount : 0;
  return `NT$ ${safe.toLocaleString('zh-TW')}`;
}

/**
 * 組合支出明細之簡要品項說明文字
 */
function summarizeExpenseItems(expense: Omit<ExpenseRecord, 'id'>): string {
  const items = Array.isArray(expense.items) ? expense.items : [];
  if (items.length === 0) return '';
  const firstName = items[0]?.name?.trim() || '未命名品項';
  return items.length === 1 ? firstName : `${firstName} 等 ${items.length} 項`;
}

/**
 * 開啟原生 <dialog> 視窗（相容無 showModal 之測試環境）
 */
function openNativeDialog() {
  const el = dialogRef.value;
  if (!el) return;

  if (typeof el.showModal === 'function') {
    if (!el.open) {
      el.showModal();
    }
  } else {
    el.setAttribute('open', '');
  }
}

/**
 * 關閉原生 <dialog> 視窗並通知父元件取消
 */
function closeNativeDialog() {
  const el = dialogRef.value;
  if (!el) {
    emit('cancel');
    return;
  }

  if (typeof el.close === 'function') {
    if (el.open) {
      el.close();
      return;
    }
  } else {
    el.removeAttribute('open');
  }
  emit('cancel');
}

/**
 * 處理使用者點擊關閉或取消按鈕
 */
function handleRequestCancel() {
  if (props.isImporting) return;
  closeNativeDialog();
}

/**
 * 監聽原生 dialog close 事件並同步通知父元件
 */
function handleDialogClose() {
  const el = dialogRef.value;
  if (el) {
    el.returnValue = '';
  }
  if (props.isOpen) {
    emit('cancel');
  }
}

/**
 * 攔截 Esc 關閉事件：正在寫入資料庫期間禁止中途關閉
 */
function handleDialogCancel(event: Event) {
  if (props.isImporting) {
    event.preventDefault();
  }
}

/**
 * 觸發確認匯入
 */
function handleConfirm() {
  if (props.isImporting || !props.preview || props.preview.totalToAdd === 0) return;
  emit('confirm');
}

watch(
  () => props.isOpen,
  (open) => {
    if (open) {
      openNativeDialog();
    } else {
      const el = dialogRef.value;
      if (el && typeof el.close === 'function' && el.open) {
        el.close();
      } else {
        el?.removeAttribute('open');
      }
    }
  },
  { flush: 'post' }
);

onMounted(() => {
  if (props.isOpen) {
    openNativeDialog();
  }
});
</script>

<template>
  <dialog
    ref="dialogRef"
    data-testid="backup-import-dialog"
    aria-labelledby="backup-import-dialog-title"
    class="backup-import-dialog m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl border border-slate-200 bg-white p-0 text-slate-800 shadow-xl"
    @close="handleDialogClose"
    @cancel="handleDialogCancel"
  >
    <div v-if="preview" class="flex max-h-[85dvh] flex-col">
      <!-- 頂部標題列 -->
      <header class="flex items-center justify-between bg-teal-700 px-4 py-3.5 text-white shrink-0">
        <div class="flex items-center gap-2">
          <span aria-hidden="true">📂</span>
          <h2 id="backup-import-dialog-title" class="text-base font-bold">
            確認匯入備份（合併模式）
          </h2>
        </div>
        <button
          type="button"
          data-testid="backup-import-close-btn"
          :disabled="isImporting"
          class="rounded-lg bg-teal-800/80 px-3 py-1 text-sm text-teal-100 hover:bg-teal-800 disabled:opacity-50"
          @click="handleRequestCancel"
        >
          關閉
        </button>
      </header>

      <!-- 主內容可捲動區 -->
      <div class="flex-1 overflow-y-auto p-4 space-y-4">
        <!-- 檔案資訊與合併安全說明 -->
        <div class="rounded-xl bg-teal-50/70 border border-teal-100 p-3 space-y-1 text-xs">
          <p class="font-semibold text-teal-900">
            保留系統既有資料，僅加入以下尚未存在的新項目。
          </p>
          <p v-if="fileName" class="text-teal-700 break-all">
            來源檔案：{{ fileName }}
          </p>
          <p v-if="formattedExportedAt" class="text-teal-700">
            備份匯出時間：{{ formattedExportedAt }}
          </p>
        </div>

        <!-- 總覽筆數卡片 -->
        <div class="grid grid-cols-2 gap-2.5">
          <div
            data-testid="backup-preview-total-add"
            class="rounded-xl border border-teal-200 bg-teal-50 p-3 text-center"
          >
            <div class="text-[11px] font-medium text-teal-700">預計新增</div>
            <div class="text-xl font-extrabold text-teal-800 mt-0.5">
              {{ preview.totalToAdd }} <span class="text-xs font-semibold">筆</span>
            </div>
          </div>
          <div
            data-testid="backup-preview-total-skip"
            class="rounded-xl border border-slate-200 bg-slate-50 p-3 text-center"
          >
            <div class="text-[11px] font-medium text-slate-500">已存在略過</div>
            <div class="text-xl font-extrabold text-slate-700 mt-0.5">
              {{ preview.totalSkipped }} <span class="text-xs font-semibold">筆</span>
            </div>
          </div>
        </div>

        <!-- 各類筆數摘要網格 -->
        <div class="grid grid-cols-2 gap-1.5 text-xs">
          <div
            v-for="row in summaryRows"
            :key="row.key"
            class="flex items-center justify-between rounded-lg bg-slate-50 px-2.5 py-1.5 border border-slate-100"
          >
            <span class="text-slate-600 font-medium">{{ row.label }}</span>
            <span class="font-semibold">
              <span :class="row.add > 0 ? 'text-teal-700' : 'text-slate-400'">+{{ row.add }}</span>
              <span v-if="row.skip > 0" class="text-[11px] text-slate-400 ml-1">
                (略過 {{ row.skip }})
              </span>
            </span>
          </div>
        </div>

        <!-- 全數重複提示 -->
        <div
          v-if="preview.totalToAdd === 0"
          data-testid="backup-preview-empty-notice"
          class="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-center space-y-1"
        >
          <p class="text-xs font-bold text-amber-900">沒有需要新增的項目</p>
          <p class="text-[11px] text-amber-700 leading-relaxed">
            備份檔案中的所有資料皆已存在於系統中，無需重複匯入。
          </p>
        </div>

        <!-- 實際會加入的明細清單 -->
        <div v-else data-testid="backup-preview-details" class="space-y-3">
          <!-- 支出明細 -->
          <details
            v-if="preview.toAdd.expenses.length > 0"
            open
            data-testid="backup-preview-expenses"
            class="rounded-xl border border-slate-200 bg-white overflow-hidden"
          >
            <summary class="cursor-pointer select-none bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 flex items-center justify-between">
              <span>💸 支出記錄（將新增 {{ preview.toAdd.expenses.length }} 筆）</span>
              <span class="text-[11px] font-normal text-slate-400">展開／收合</span>
            </summary>
            <ul class="divide-y divide-slate-100 max-h-48 overflow-y-auto">
              <li
                v-for="(item, idx) in preview.toAdd.expenses"
                :key="`exp-${idx}`"
                class="px-3 py-2 text-xs flex items-start justify-between gap-2"
              >
                <div class="min-w-0">
                  <div class="font-semibold text-slate-800 truncate">
                    {{ item.merchant || '未填店家' }}
                  </div>
                  <div class="text-[11px] text-slate-500 flex flex-wrap items-center gap-x-1.5">
                    <span>{{ item.date }}</span>
                    <span>·</span>
                    <span>{{ item.paymentMethod || '未填支付方式' }}</span>
                    <template v-if="summarizeExpenseItems(item)">
                      <span>·</span>
                      <span class="truncate max-w-[160px]">{{ summarizeExpenseItems(item) }}</span>
                    </template>
                  </div>
                </div>
                <div class="text-right shrink-0">
                  <div class="font-bold text-rose-600">{{ formatCurrency(item.totalAmount) }}</div>
                  <div
                    v-if="item.isForeign && item.currency && item.foreignAmount !== undefined"
                    class="text-[10px] text-slate-400"
                  >
                    {{ item.currency }} {{ item.foreignAmount.toLocaleString('zh-TW') }}
                  </div>
                </div>
              </li>
            </ul>
          </details>

          <!-- 收入明細 -->
          <details
            v-if="preview.toAdd.incomes.length > 0"
            open
            data-testid="backup-preview-incomes"
            class="rounded-xl border border-slate-200 bg-white overflow-hidden"
          >
            <summary class="cursor-pointer select-none bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 flex items-center justify-between">
              <span>💰 收入記錄（將新增 {{ preview.toAdd.incomes.length }} 筆）</span>
              <span class="text-[11px] font-normal text-slate-400">展開／收合</span>
            </summary>
            <ul class="divide-y divide-slate-100 max-h-48 overflow-y-auto">
              <li
                v-for="(item, idx) in preview.toAdd.incomes"
                :key="`inc-${idx}`"
                class="px-3 py-2 text-xs flex items-start justify-between gap-2"
              >
                <div class="min-w-0">
                  <div class="font-semibold text-slate-800 truncate">
                    {{ item.source || '未填來源' }}
                  </div>
                  <div class="text-[11px] text-slate-500">
                    {{ item.date }} · {{ item.category || '未分類' }}
                  </div>
                </div>
                <div class="text-right shrink-0">
                  <div class="font-bold text-teal-700">{{ formatCurrency(item.amount) }}</div>
                  <div
                    v-if="item.isForeign && item.currency && item.foreignAmount !== undefined"
                    class="text-[10px] text-slate-400"
                  >
                    {{ item.currency }} {{ item.foreignAmount.toLocaleString('zh-TW') }}
                  </div>
                </div>
              </li>
            </ul>
          </details>

          <!-- 每月回饋明細 -->
          <details
            v-if="preview.toAdd.rewards.length > 0"
            open
            data-testid="backup-preview-rewards"
            class="rounded-xl border border-slate-200 bg-white overflow-hidden"
          >
            <summary class="cursor-pointer select-none bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 flex items-center justify-between">
              <span>🎁 每月回饋（將新增 {{ preview.toAdd.rewards.length }} 筆）</span>
              <span class="text-[11px] font-normal text-slate-400">展開／收合</span>
            </summary>
            <ul class="divide-y divide-slate-100 max-h-48 overflow-y-auto">
              <li
                v-for="(item, idx) in preview.toAdd.rewards"
                :key="`rew-${idx}`"
                class="px-3 py-2 text-xs flex items-start justify-between gap-2"
              >
                <div class="min-w-0">
                  <div class="font-semibold text-slate-800 truncate">
                    {{ item.sourceName || '未填回饋來源' }}
                  </div>
                  <div class="text-[11px] text-slate-500">
                    {{ item.yearMonth }}<span v-if="item.note"> · {{ item.note }}</span>
                  </div>
                </div>
                <div class="font-bold text-amber-600 shrink-0">
                  {{ formatCurrency(item.amount) }}
                </div>
              </li>
            </ul>
          </details>

          <!-- 設定項目標籤預覽 -->
          <div
            v-if="hasNewSettings"
            data-testid="backup-preview-settings"
            class="rounded-xl border border-slate-200 bg-white p-3 space-y-2.5"
          >
            <div class="text-xs font-bold text-slate-700">⚙️ 將新增的設定項目</div>

            <div v-if="preview.toAdd.categories.length > 0" class="space-y-1">
              <div class="text-[11px] font-semibold text-slate-500">
                分類（{{ preview.toAdd.categories.length }}）
              </div>
              <div class="flex flex-wrap gap-1.5">
                <span
                  v-for="(cat, idx) in preview.toAdd.categories"
                  :key="`cat-${idx}`"
                  class="inline-flex items-center gap-1 rounded-full bg-teal-50 border border-teal-200 px-2 py-0.5 text-[11px] font-medium text-teal-800"
                >
                  <span class="text-[10px] text-teal-600">
                    {{ cat.type === 'expense' ? '支出' : '收入' }}
                  </span>
                  <span>{{ cat.name }}</span>
                </span>
              </div>
            </div>

            <div v-if="preview.toAdd.paymentMethods.length > 0" class="space-y-1">
              <div class="text-[11px] font-semibold text-slate-500">
                支付方式（{{ preview.toAdd.paymentMethods.length }}）
              </div>
              <div class="flex flex-wrap gap-1.5">
                <span
                  v-for="(pm, idx) in preview.toAdd.paymentMethods"
                  :key="`pm-${idx}`"
                  class="rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                >
                  {{ pm.name }}
                </span>
              </div>
            </div>

            <div v-if="preview.toAdd.merchants.length > 0" class="space-y-1">
              <div class="text-[11px] font-semibold text-slate-500">
                店家（{{ preview.toAdd.merchants.length }}）
              </div>
              <div class="flex flex-wrap gap-1.5">
                <span
                  v-for="(m, idx) in preview.toAdd.merchants"
                  :key="`m-${idx}`"
                  class="rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                >
                  {{ m.name }}
                </span>
              </div>
            </div>

            <div v-if="preview.toAdd.incomeSources.length > 0" class="space-y-1">
              <div class="text-[11px] font-semibold text-slate-500">
                收入來源（{{ preview.toAdd.incomeSources.length }}）
              </div>
              <div class="flex flex-wrap gap-1.5">
                <span
                  v-for="(src, idx) in preview.toAdd.incomeSources"
                  :key="`is-${idx}`"
                  class="rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                >
                  {{ src.name }}
                </span>
              </div>
            </div>

            <div v-if="preview.toAdd.rewardSources.length > 0" class="space-y-1">
              <div class="text-[11px] font-semibold text-slate-500">
                回饋來源（{{ preview.toAdd.rewardSources.length }}）
              </div>
              <div class="flex flex-wrap gap-1.5">
                <span
                  v-for="(rs, idx) in preview.toAdd.rewardSources"
                  :key="`rs-${idx}`"
                  class="rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                >
                  {{ rs.name }}
                </span>
              </div>
            </div>
          </div>
        </div>

        <!-- 匯入寫入階段錯誤提示 -->
        <div
          v-if="errorMessage"
          role="alert"
          data-testid="backup-import-modal-error"
          class="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-700"
        >
          {{ errorMessage }}
        </div>
      </div>

      <!-- 底部操作按鈕列 -->
      <footer class="flex gap-2.5 border-t border-slate-100 bg-slate-50/70 p-4 shrink-0">
        <button
          id="btn-cancel-backup-import"
          type="button"
          :disabled="isImporting"
          class="flex-1 min-h-[44px] rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50"
          @click="handleRequestCancel"
        >
          {{ preview.totalToAdd === 0 ? '關閉' : '取消' }}
        </button>
        <button
          id="btn-confirm-backup-import"
          type="button"
          :disabled="isImporting || preview.totalToAdd === 0"
          class="flex-1 min-h-[44px] rounded-xl bg-teal-600 px-4 py-2 text-xs font-bold text-white shadow-xs transition-colors hover:bg-teal-700 disabled:opacity-50 disabled:cursor-not-allowed"
          @click="handleConfirm"
        >
          {{
            isImporting
              ? '匯入中...'
              : `確認加入（共 ${preview.totalToAdd} 筆）`
          }}
        </button>
      </footer>
    </div>
  </dialog>
</template>

<style>
/* 原生 <dialog> 背景捲動隔離：於 modal 與 ::backdrop 同時設定 overscroll-behavior: contain */
.backup-import-dialog:modal {
  overscroll-behavior: contain;
}

.backup-import-dialog::backdrop {
  background: rgba(15, 23, 42, 0.55);
  overflow: hidden;
  overscroll-behavior: contain;
}
</style>
