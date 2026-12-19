<script setup lang="ts">

import { ref, computed, watch, onMounted, useId } from 'vue';
import { updateInvestmentEvent } from '@/db/investmentDb';
import {
  getAvailableLotsForSell,
  computeFifoAllocations,
  validateLedgerMutation,
  LEDGER_EPSILON,
} from '@/investment/engine/ledgerEngine';
import type {
  InvestmentAccount,
  InvestmentEvent,
  LotAllocationItem,
  LotAllocationMode,
  OpenLot,
} from '@/types/investment';
import LotAllocationPicker from './LotAllocationPicker.vue';

const props = withDefaults(
  defineProps<{
    sellEvent: InvestmentEvent;
    accounts: InvestmentAccount[];
    events: InvestmentEvent[];
    isOpen?: boolean;
  }>(),
  {
    isOpen: true,
  },
);

const emit = defineEmits<{
  (e: 'saved', updatedEvent: InvestmentEvent): void;
  (e: 'cancel'): void;
  (e: 'close'): void;
}>();

const uid = useId();
const titleId = `lot-reallocate-title-${uid}`;
const dialogRef = ref<HTMLDialogElement | null>(null);

const allocationMode = ref<LotAllocationMode>('fifo');
const lotAllocations = ref<LotAllocationItem[]>([]);
const isSaving = ref(false);
const saveError = ref('');

const availableLots = computed<OpenLot[]>(() => {
  if (!props.sellEvent.symbol) return [];
  return getAvailableLotsForSell(
    props.accounts,
    props.events,
    props.sellEvent.accountId,
    props.sellEvent.symbol,
    props.sellEvent.date,
    props.sellEvent.id,
  );
});

const sellQuantity = computed(() => props.sellEvent.quantity ?? 0);

function initAllocations(): void {
  saveError.value = '';
  const ev = props.sellEvent;
  if (ev.allocationMode === 'manual' && Array.isArray(ev.lotAllocations) && ev.lotAllocations.length > 0) {
    allocationMode.value = 'manual';
    lotAllocations.value = ev.lotAllocations.map((item) => ({ ...item }));
  } else {
    allocationMode.value = 'fifo';
    lotAllocations.value = computeFifoAllocations(availableLots.value, sellQuantity.value);
  }
}

function buildCandidateSellEvent(): InvestmentEvent {
  const cleaned = lotAllocations.value
    .filter((item) => item.quantity > LEDGER_EPSILON)
    .map((item) => ({ buyEventId: item.buyEventId, quantity: item.quantity }));

  return {
    ...props.sellEvent,
    allocationMode: allocationMode.value,
    ...(allocationMode.value === 'manual' ? { lotAllocations: cleaned } : { lotAllocations: undefined }),
    updatedAt: Date.now(),
  };
}

const validationError = computed<string>(() => {
  const sum = lotAllocations.value.reduce((acc, item) => acc + item.quantity, 0);
  if (Math.abs(sum - sellQuantity.value) > LEDGER_EPSILON) {
    return `指定沖銷總數 (${sum}) 與賣出股數 (${sellQuantity.value}) 不符`;
  }

  const lotMap = new Map(availableLots.value.map((l) => [l.buyEventId, l]));
  for (const item of lotAllocations.value) {
    if (item.quantity < 0) {
      return '沖銷數量不可為負數';
    }
    const lot = lotMap.get(item.buyEventId);
    if (!lot || item.quantity - lot.remainingQuantity > LEDGER_EPSILON) {
      return `批次 #${item.buyEventId} 指定股數超過可用餘額（超額）`;
    }
  }

  const candidate = buildCandidateSellEvent();
  const ledgerCheck = validateLedgerMutation(props.accounts, props.events, {
    kind: 'upsert_event',
    event: candidate,
  });

  if (!ledgerCheck.valid) {
    return ledgerCheck.issues.map((i) => i.message).join('；');
  }

  return '';
});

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

function closeNativeDialog(): void {
  const el = dialogRef.value;
  if (!el) return;
  if (typeof el.close === 'function') {
    if (el.open) {
      el.close();
    }
  } else {
    el.removeAttribute('open');
  }
}

function handleCancelClick(): void {
  if (isSaving.value) return;
  closeNativeDialog();
  emit('cancel');
  emit('close');
}

function handleDialogClose(): void {
  const el = dialogRef.value;
  if (el) {
    el.returnValue = '';
  }
  emit('cancel');
  emit('close');
}

function handleDialogCancel(event: Event): void {
  if (isSaving.value) {
    event.preventDefault();
  }
}

/** 儲存重配結果至 IndexedDB */
async function handleSave(): Promise<void> {
  saveError.value = '';
  if (validationError.value) {
    saveError.value = validationError.value;
    return;
  }

  if (props.sellEvent.id === undefined) {
    saveError.value = '缺少賣出事件識別碼，無法儲存重配。';
    return;
  }

  const candidate = buildCandidateSellEvent();
  isSaving.value = true;
  try {
    await updateInvestmentEvent(props.sellEvent.id, {
      allocationMode: candidate.allocationMode,
      lotAllocations: candidate.lotAllocations,
      updatedAt: candidate.updatedAt,
    });
    closeNativeDialog();
    emit('saved', candidate);
  } catch (err) {
    saveError.value = err instanceof Error ? err.message : '儲存批次重配時發生錯誤';
  } finally {
    isSaving.value = false;
  }
}

watch(
  () => props.sellEvent,
  () => {
    initAllocations();
  },
  { immediate: true },
);

watch(
  () => props.isOpen,
  (open) => {
    if (open) {
      initAllocations();
      openNativeDialog();
    } else {
      closeNativeDialog();
    }
  },
  { flush: 'post' },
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
    :aria-labelledby="titleId"
    data-testid="lot-reallocate-dialog"
    class="lot-reallocate-dialog m-auto w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-slate-200 bg-white p-0 text-slate-800 shadow-xl"
    @close="handleDialogClose"
    @cancel="handleDialogCancel"
  >
    <div class="flex max-h-[85dvh] flex-col">
      <header class="flex items-center justify-between bg-teal-700 px-4 py-3 text-white shrink-0">
        <h1 :id="titleId" class="text-sm font-bold">
          調整賣出沖銷批次（{{ sellEvent.symbol }} · {{ sellEvent.date }}）
        </h1>
        <button
          type="button"
          :disabled="isSaving"
          class="rounded-lg bg-teal-800/80 px-2.5 py-1 text-xs font-semibold text-teal-100 hover:bg-teal-800"
          @click="handleCancelClick"
        >
          關閉
        </button>
      </header>

      <div class="flex-1 overflow-y-auto p-4 space-y-3">
        <div class="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-700 flex items-center justify-between">
          <span>賣出總股數：</span>
          <span class="font-bold">{{ sellQuantity }} 股</span>
        </div>

        <LotAllocationPicker
          v-model="lotAllocations"
          v-model:allocation-mode="allocationMode"
          :lots="availableLots"
          :sell-quantity="sellQuantity"
        />

        <p
          v-if="saveError || validationError"
          role="alert"
          class="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700"
        >
          {{ saveError || validationError }}
        </p>
      </div>

      <footer class="flex gap-2.5 border-t border-slate-100 bg-slate-50/70 p-4 shrink-0">
        <button
          type="button"
          :disabled="isSaving"
          class="flex-1 rounded-xl border border-slate-300 bg-white py-2 text-xs font-bold text-slate-700 hover:bg-slate-100"
          @click="handleCancelClick"
        >
          取消
        </button>
        <button
          type="button"
          :disabled="isSaving || validationError !== ''"
          class="flex-1 rounded-xl bg-teal-600 py-2 text-xs font-bold text-white shadow-xs hover:bg-teal-700 disabled:cursor-not-allowed disabled:opacity-50"
          @click="handleSave"
        >
          {{ isSaving ? '儲存中...' : '儲存重配' }}
        </button>
      </footer>
    </div>
  </dialog>
</template>

<style>
.lot-reallocate-dialog:modal {
  overscroll-behavior: contain;
}

.lot-reallocate-dialog::backdrop {
  background: rgba(15, 23, 42, 0.55);
  overflow: hidden;
  overscroll-behavior: contain;
}
</style>
