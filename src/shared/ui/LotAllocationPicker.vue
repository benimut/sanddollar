<script setup lang="ts">

import { computed } from 'vue';
import { computeFifoAllocations, LEDGER_EPSILON } from '@/investment/engine/ledgerEngine';
import type { LotAllocationItem, LotAllocationMode, OpenLot } from '@/types/investment';

const props = withDefaults(
  defineProps<{
    lots: OpenLot[];
    sellQuantity: number;
    allocationMode: LotAllocationMode;
    modelValue: LotAllocationItem[];
  }>(),
  {},
);

const emit = defineEmits<{
  (e: 'update:modelValue', value: LotAllocationItem[]): void;
  (e: 'update:allocationMode', mode: LotAllocationMode): void;
}>();

const quantityByLotId = computed<Map<number, number>>(() => {
  const map = new Map<number, number>();
  for (const item of props.modelValue) {
    map.set(item.buyEventId, (map.get(item.buyEventId) ?? 0) + item.quantity);
  }
  return map;
});

const totalAvailableQuantity = computed(() =>
  props.lots.reduce((sum, lot) => sum + lot.remainingQuantity, 0),
);

const totalAllocatedQuantity = computed(() =>
  props.modelValue.reduce((sum, item) => sum + (Number.isFinite(item.quantity) ? item.quantity : 0), 0),
);

const quantityMismatch = computed(() => {
  if (!Number.isFinite(props.sellQuantity) || props.sellQuantity <= 0) return false;
  return Math.abs(totalAllocatedQuantity.value - props.sellQuantity) > LEDGER_EPSILON;
});

const hasLotOverflow = computed(() =>
  props.lots.some((lot) => {
    const qty = quantityByLotId.value.get(lot.buyEventId) ?? 0;
    return qty < -LEDGER_EPSILON || qty - lot.remainingQuantity > LEDGER_EPSILON;
  }),
);

function formatQty(val: number): string {
  if (!Number.isFinite(val)) return '0';
  return Number(val.toFixed(6)).toLocaleString('zh-TW', {
    maximumFractionDigits: 6,
  });
}

function getInputDisplayValue(buyEventId: number): string {
  const val = quantityByLotId.value.get(buyEventId);
  if (val === undefined || val === 0) return '0';
  return String(Number(val.toFixed(8)));
}

function handleFillFifo(): void {
  const targetQty = Number.isFinite(props.sellQuantity) ? Math.max(0, props.sellQuantity) : 0;
  const fifoList = computeFifoAllocations(props.lots, targetQty);
  emit('update:allocationMode', 'fifo');
  emit('update:modelValue', fifoList);
}

function handleLotQtyInput(buyEventId: number, event: Event): void {
  const rawStr = (event.target as HTMLInputElement).value.trim();
  const parsed = rawStr === '' ? 0 : Number(rawStr);
  const nextVal = Number.isFinite(parsed) ? parsed : 0;

  const nextMap = new Map<number, number>(quantityByLotId.value);
  nextMap.set(buyEventId, nextVal);

  const nextAllocations: LotAllocationItem[] = [];
  for (const lot of props.lots) {
    const q = nextMap.get(lot.buyEventId) ?? 0;
    if (q !== 0) {
      nextAllocations.push({
        buyEventId: lot.buyEventId,
        quantity: q,
      });
    }
  }

  emit('update:allocationMode', 'manual');
  emit('update:modelValue', nextAllocations);
}
</script>

<template>
  <div class="rounded-xl border border-slate-200 bg-slate-50/70 p-3 space-y-2.5">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="space-y-0.5">
        <h3 class="text-xs font-bold text-slate-800">
          選擇賣出庫存
          <span
            v-if="allocationMode === 'manual'"
            class="ml-1.5 inline-block rounded-full bg-indigo-100 px-2 py-0.5 text-[11px] font-semibold text-indigo-800"
          >
            手動個別辨認
          </span>
        </h3>
        <p class="text-[11px] text-slate-500">
          可賣總庫存：{{ formatQty(totalAvailableQuantity) }} 股 · 已指定：{{ formatQty(totalAllocatedQuantity) }} / {{ formatQty(sellQuantity || 0) }} 股
        </p>
      </div>

      <button
        type="button"
        class="rounded-lg border border-teal-300 bg-teal-50 px-2.5 py-1 text-xs font-semibold text-teal-800 hover:bg-teal-100 transition-colors"
        @click="handleFillFifo"
      >
        ⚡ 依先後順序填入
      </button>
    </div>

    <div v-if="lots.length === 0" class="rounded-lg bg-white border border-slate-200 p-3 text-xs text-slate-500 text-center">
      此帳戶與標的目前無可用之未清倉買進批次。
    </div>

    <div v-else class="space-y-2 max-h-60 overflow-y-auto pr-0.5">
      <div
        v-for="lot in lots"
        :key="lot.buyEventId"
        class="flex items-center justify-between gap-3 rounded-lg border bg-white px-3 py-2 text-xs"
        :class="
          (quantityByLotId.get(lot.buyEventId) ?? 0) - lot.remainingQuantity > LEDGER_EPSILON ||
          (quantityByLotId.get(lot.buyEventId) ?? 0) < 0
            ? 'border-rose-300 bg-rose-50/40'
            : 'border-slate-200'
        "
      >
        <div class="min-w-0 space-y-0.5">
          <div class="font-semibold text-slate-800">
            買進日 {{ lot.buyDate }}
            <span class="text-[11px] font-normal text-slate-400">#{{ lot.buyEventId }}</span>
          </div>
          <div class="text-[11px] text-slate-500">
            剩餘 {{ formatQty(lot.remainingQuantity) }} 股 · 單位成本 {{ lot.currency }} {{ formatQty(lot.unitCost) }}
          </div>
        </div>

        <div class="shrink-0 w-28">
          <label :for="`lot-qty-input-${lot.buyEventId}`" class="sr-only">
            批次 {{ lot.buyDate }} 沖銷股數
          </label>
          <input
            :id="`lot-qty-input-${lot.buyEventId}`"
            type="number"
            step="any"
            min="0"
            :max="lot.remainingQuantity"
            :data-lot-buy-id="lot.buyEventId"
            :data-testid="`lot-qty-${lot.buyEventId}`"
            :value="getInputDisplayValue(lot.buyEventId)"
            class="w-full rounded-lg border border-slate-300 bg-white px-2 py-1 text-right text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
            @input="handleLotQtyInput(lot.buyEventId, $event)"
          />
        </div>
      </div>
    </div>

    <p v-if="hasLotOverflow" class="text-xs font-medium text-rose-600">
      部分批次指定股數超過該批可用餘額或為負數，請調整分配數量。
    </p>
    <p v-else-if="quantityMismatch && modelValue.length > 0" class="text-xs font-medium text-amber-700">
      目前分配總數（{{ formatQty(totalAllocatedQuantity) }}）與賣出總股數（{{ formatQty(sellQuantity) }}）不符。
    </p>
  </div>
</template>
