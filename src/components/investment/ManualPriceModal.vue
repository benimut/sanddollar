<script setup lang="ts">
/**
 * @file ManualPriceModal.vue
 * @description 手動更新標的市價／基金淨值或匯率原生對話框元件
 *
 * 核心職責：
 * 1. 支援 `price`（更新標的收盤價／淨值）與 `fx`（更新對台幣參考匯率）兩種模式。
 * 2. 驗證輸入數值須大於 0 且日期有效，送出後寫入獨立投資資料庫對應快照表，
 *    來源統一標註為「手動輸入」。
 * 3. 採用原生 `<dialog>` 並相容測試環境之 open 退回屬性及背景捲動隔離樣式。
 */

import { ref, computed, watch, onMounted } from 'vue';
import { upsertPriceSnapshot, upsertFxSnapshot } from '@/db/investmentDb';
import { getTodayDateString } from '@/utils/date';

/**
 * 手動改價／改匯率彈窗目標描述（Discriminated Union）
 */
export type ManualPriceModalTarget =
  | {
      mode: 'price';
      symbol: string;
      assetName?: string;
      currency: string;
      currentPrice?: number;
    }
  | {
      mode: 'fx';
      baseCurrency: string;
      quoteCurrency: string;
      currentRate?: number;
    };

const props = defineProps<{
  /** 是否顯示對話框 */
  isOpen: boolean;
  /** 本次更新之標的價格或匯率目標 */
  target: ManualPriceModalTarget | null;
}>();

const emit = defineEmits<{
  (e: 'saved'): void;
  (e: 'cancel'): void;
}>();

/** 原生 <dialog> DOM 參照 */
const dialogRef = ref<HTMLDialogElement | null>(null);

/** 表單輸入狀態（v-model 於 type="number" 時可能為 number 或 string） */
const numericInput = ref<string | number>('');
const snapshotDate = ref(getTodayDateString());
const errorMessage = ref('');
const isSaving = ref(false);

const isFxMode = computed(() => props.target?.mode === 'fx');

/**
 * 依據傳入之 target 重置輸入欄位與錯誤狀態
 */
function resetFormFromTarget(): void {
  errorMessage.value = '';
  isSaving.value = false;
  snapshotDate.value = getTodayDateString();

  if (!props.target) {
    numericInput.value = '';
    return;
  }

  if (props.target.mode === 'price') {
    numericInput.value =
      props.target.currentPrice !== undefined && Number.isFinite(props.target.currentPrice)
        ? String(props.target.currentPrice)
        : '';
  } else {
    numericInput.value =
      props.target.currentRate !== undefined && Number.isFinite(props.target.currentRate)
        ? String(props.target.currentRate)
        : '';
  }
}

/**
 * 開啟原生 <dialog>（相容測試環境無 showModal 時退回 open 屬性）
 */
function openNativeDialog(): void {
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
 * 關閉原生 <dialog> 元素，並依是否會觸發 native close 事件決定是否由呼叫端補發 cancel
 *
 * @returns 若已透過 native `el.close()` 關閉（會由 `@close` 觸發 emit）則回傳 `true`
 */
function closeNativeDialogElement(): boolean {
  const el = dialogRef.value;
  if (!el) return false;
  if (typeof el.close === 'function') {
    if (el.open) {
      el.close();
      return true;
    }
    return false;
  }
  el.removeAttribute('open');
  return false;
}

/**
 * 使用者點擊取消／關閉按鈕
 */
function handleRequestCancel(): void {
  if (isSaving.value) return;
  const closedByNative = closeNativeDialogElement();
  if (!closedByNative) {
    emit('cancel');
  }
}

/**
 * 監聽原生 <dialog> close 事件
 */
function handleDialogClose(): void {
  const el = dialogRef.value;
  if (el) {
    el.returnValue = '';
  }
  if (props.isOpen) {
    emit('cancel');
  }
}

/**
 * 寫入期間阻擋 Esc 關閉
 */
function handleDialogCancel(event: Event): void {
  if (isSaving.value) {
    event.preventDefault();
  }
}

/**
 * 驗證並寫入價格或匯率快照至 IndexedDB
 */
async function handleSubmit(): Promise<void> {
  if (isSaving.value || !props.target) return;
  errorMessage.value = '';

  const trimmedVal = String(numericInput.value ?? '').trim();
  const parsedVal = trimmedVal === '' ? Number.NaN : Number(trimmedVal);
  if (!Number.isFinite(parsedVal) || parsedVal <= 0) {
    errorMessage.value = isFxMode.value
      ? '請輸入大於 0 的有效匯率數值。'
      : '請輸入大於 0 的有效單價或淨值。';
    return;
  }

  const trimmedDate = snapshotDate.value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
    errorMessage.value = '請選擇有效的報價日期。';
    return;
  }

  isSaving.value = true;
  try {
    const now = Date.now();
    if (props.target.mode === 'price') {
      await upsertPriceSnapshot({
        symbol: props.target.symbol,
        date: trimmedDate,
        price: parsedVal,
        currency: props.target.currency,
        source: '手動輸入',
        updatedAt: now,
      });
    } else {
      await upsertFxSnapshot({
        baseCurrency: props.target.baseCurrency,
        quoteCurrency: props.target.quoteCurrency,
        date: trimmedDate,
        rate: parsedVal,
        source: '手動輸入',
        updatedAt: now,
      });
    }

    closeNativeDialogElement();
    emit('saved');
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '儲存行情快照失敗，請稍後再試。';
  } finally {
    isSaving.value = false;
  }
}

watch(
  () => [props.isOpen, props.target] as const,
  ([open, target]) => {
    if (open && target) {
      resetFormFromTarget();
      openNativeDialog();
    } else {
      closeNativeDialogElement();
    }
  },
  { flush: 'post' },
);

onMounted(() => {
  if (props.isOpen && props.target) {
    resetFormFromTarget();
    openNativeDialog();
  }
});
</script>

<template>
  <dialog
    ref="dialogRef"
    data-testid="manual-price-dialog"
    aria-labelledby="manual-price-dialog-title"
    class="inv-modal-dialog m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl border border-slate-200 bg-white p-0 text-slate-800 shadow-xl"
    @close="handleDialogClose"
    @cancel="handleDialogCancel"
  >
    <div v-if="isOpen && target" class="flex max-h-[85dvh] flex-col">
      <!-- 頂部標題列 -->
      <header class="flex items-center justify-between bg-cyan-900 px-4 py-3.5 text-white shrink-0">
        <h1 id="manual-price-dialog-title" class="text-base font-bold">
          {{ isFxMode ? '手動更新參考匯率' : '手動更新標的價格' }}
        </h1>
        <button
          type="button"
          :disabled="isSaving"
          class="rounded-lg bg-cyan-800 px-3 py-1 text-xs font-medium text-cyan-100 hover:bg-cyan-700 disabled:opacity-50"
          @click="handleRequestCancel"
        >
          取消
        </button>
      </header>

      <!-- 表單主內容區 -->
      <form class="flex-1 overflow-y-auto p-4 space-y-4" @submit.prevent="handleSubmit">
        <!-- 目標摘要資訊卡 -->
        <div class="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs space-y-1">
          <template v-if="target.mode === 'price'">
            <div class="flex items-center justify-between">
              <span class="font-bold text-slate-800 text-sm">{{ target.symbol }}</span>
              <span class="rounded-md bg-cyan-100 px-2 py-0.5 font-semibold text-cyan-900">
                {{ target.currency }}
              </span>
            </div>
            <p v-if="target.assetName" class="text-slate-500">
              {{ target.assetName }}
            </p>
          </template>
          <template v-else>
            <div class="flex items-center justify-between">
              <span class="font-bold text-slate-800 text-sm">
                {{ target.baseCurrency }} / {{ target.quoteCurrency }}
              </span>
              <span class="rounded-md bg-cyan-100 px-2 py-0.5 font-semibold text-cyan-900">
                匯率換算
              </span>
            </div>
            <p class="text-slate-500">
              設定 1 {{ target.baseCurrency }} 等值 {{ target.quoteCurrency }} 參考匯率
            </p>
          </template>
        </div>

        <!-- 價格或匯率數值輸入 -->
        <div class="space-y-1.5">
          <label for="manual-price-value" class="block text-xs font-bold text-slate-700">
            {{
              target.mode === 'price'
                ? `最新市價／單價（${target.currency}）`
                : `參考匯率（${target.baseCurrency} → ${target.quoteCurrency}）`
            }}
            <span class="text-rose-500">*</span>
          </label>
          <input
            id="manual-price-value"
            v-model="numericInput"
            type="number"
            min="0"
            step="any"
            inputmode="decimal"
            autofocus
            :placeholder="isFxMode ? '例如：32.5' : '請輸入最新收盤價或淨值'"
            class="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 tabular-nums focus:border-cyan-700 focus:outline-none focus:ring-2 focus:ring-cyan-700/20"
          />
        </div>

        <!-- 快照日期 -->
        <div class="space-y-1.5">
          <label for="manual-price-date" class="block text-xs font-bold text-slate-700">
            報價日期 <span class="text-rose-500">*</span>
          </label>
          <input
            id="manual-price-date"
            v-model="snapshotDate"
            type="date"
            class="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 tabular-nums focus:border-cyan-700 focus:outline-none focus:ring-2 focus:ring-cyan-700/20"
          />
        </div>

        <!-- 錯誤提示 -->
        <div
          v-if="errorMessage"
          role="alert"
          data-testid="manual-price-error"
          class="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-700"
        >
          {{ errorMessage }}
        </div>
      </form>

      <!-- 底部按鈕列 -->
      <footer class="flex gap-2.5 border-t border-slate-100 bg-slate-50/70 p-4 shrink-0">
        <button
          type="button"
          :disabled="isSaving"
          class="flex-1 min-h-[44px] rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50"
          @click="handleRequestCancel"
        >
          取消
        </button>
        <button
          type="button"
          :disabled="isSaving"
          class="flex-1 min-h-[44px] rounded-xl bg-cyan-800 px-4 py-2 text-xs font-bold text-white shadow-xs transition-colors hover:bg-cyan-900 disabled:opacity-50"
          @click="handleSubmit"
        >
          {{ isSaving ? '儲存中...' : '儲存' }}
        </button>
      </footer>
    </div>
  </dialog>
</template>

<style>
/* 原生 <dialog> 背景捲動隔離 */
.inv-modal-dialog:modal {
  overscroll-behavior: contain;
}

.inv-modal-dialog::backdrop {
  background: rgba(15, 23, 42, 0.55);
  overflow: hidden;
  overscroll-behavior: contain;
}
</style>
