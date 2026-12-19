<script setup lang="ts">

import { ref, computed, watch, onMounted } from 'vue';
import { upsertPriceSnapshot, upsertFxSnapshot } from '@/db/investmentDb';
import { getTodayDateString } from '@/utils/date';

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
  isOpen: boolean;
  target: ManualPriceModalTarget | null;
}>();

const emit = defineEmits<{
  (e: 'saved'): void;
  (e: 'cancel'): void;
}>();

const dialogRef = ref<HTMLDialogElement | null>(null);

const numericInput = ref<string | number>('');
const snapshotDate = ref(getTodayDateString());
const errorMessage = ref('');
const isSaving = ref(false);

const isFxMode = computed(() => props.target?.mode === 'fx');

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

function handleRequestCancel(): void {
  if (isSaving.value) return;
  const closedByNative = closeNativeDialogElement();
  if (!closedByNative) {
    emit('cancel');
  }
}

function handleDialogClose(): void {
  const el = dialogRef.value;
  if (el) {
    el.returnValue = '';
  }
  if (props.isOpen) {
    emit('cancel');
  }
}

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
          {{ isFxMode ? '手動更新參考匯率' : '手動修改市價' }}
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
                ? `市價（${target.currency}）`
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
