<script setup lang="ts">
/**
 * @file LotAllocationPicker.vue
 * @description 賣出沖銷買進批次選擇器元件
 *
 * 核心職責：
 * 1. 列出目前帳戶與標的的所有未清倉買進批次（買進日期、剩餘可賣股數、單位原幣成本）。
 * 2. 提供每筆批次之手動沖銷數量輸入框，支援高精度小數股數（如美股 0.125 股）。
 * 3. 提供「⚡ 依 FIFO 填滿」按鈕，自動依先進先出順序計算各批沖銷量。
 * 4. 即時彙總已分配股數與待分配差額，供賣出表單與批次重配視窗共用。
 */

import { computed } from 'vue';
import { computeFifoAllocations, LEDGER_EPSILON } from '@/investment/engine/ledgerEngine';
import type { LotAllocationItem, LotAllocationMode, OpenLot } from '@/types/investment';

const props = withDefaults(
  defineProps<{
    /** 可供沖銷的開放買進批次清單 */
    lots: OpenLot[];
    /** 目標賣出總股數 */
    sellQuantity: number;
    /** 目前配對模式（'fifo' 或 'manual'） */
    allocationMode: LotAllocationMode;
    /** 雙向綁定之批次分配明細 */
    modelValue: LotAllocationItem[];
  }>(),
  {},
);

const emit = defineEmits<{
  (e: 'update:modelValue', value: LotAllocationItem[]): void;
  (e: 'update:allocationMode', mode: LotAllocationMode): void;
}>();

/** 依 buyEventId 建立目前輸入數量映射表 */
const quantityByLotId = computed<Map<number, number>>(() => {
  const map = new Map<number, number>();
  for (const item of props.modelValue) {
    map.set(item.buyEventId, (map.get(item.buyEventId) ?? 0) + item.quantity);
  }
  return map;
});

/** 所有可用批次之總可賣股數 */
const totalAvailableQuantity = computed(() =>
  props.lots.reduce((sum, lot) => sum + lot.remainingQuantity, 0),
);

/** 目前各批次合計已分配股數 */
const totalAllocatedQuantity = computed(() =>
  props.modelValue.reduce((sum, item) => sum + (Number.isFinite(item.quantity) ? item.quantity : 0), 0),
);

/** 與目標賣出股數之差額 */
const quantityMismatch = computed(() => {
  if (!Number.isFinite(props.sellQuantity) || props.sellQuantity <= 0) return false;
  return Math.abs(totalAllocatedQuantity.value - props.sellQuantity) > LEDGER_EPSILON;
});

/** 是否有任一批次分配量超過該批剩餘可用股數或小於 0 */
const hasLotOverflow = computed(() =>
  props.lots.some((lot) => {
    const qty = quantityByLotId.value.get(lot.buyEventId) ?? 0;
    return qty < -LEDGER_EPSILON || qty - lot.remainingQuantity > LEDGER_EPSILON;
  }),
);

/**
 * 格式化數字顯示（保留最多 6 位小數並去除尾隨零）
 */
function formatQty(val: number): string {
  if (!Number.isFinite(val)) return '0';
  return Number(val.toFixed(6)).toLocaleString('zh-TW', {
    maximumFractionDigits: 6,
  });
}

/**
 * 取得特定批次目前的分配數量字串供輸入框顯示
 */
function getInputDisplayValue(buyEventId: number): string {
  const val = quantityByLotId.value.get(buyEventId);
  if (val === undefined || val === 0) return '0';
  return String(Number(val.toFixed(8)));
}

/**
 * 一鍵依先進先出（FIFO）填滿賣出股數
 */
function handleFillFifo(): void {
  const targetQty = Number.isFinite(props.sellQuantity) ? Math.max(0, props.sellQuantity) : 0;
  const fifoList = computeFifoAllocations(props.lots, targetQty);
  emit('update:allocationMode', 'fifo');
  emit('update:modelValue', fifoList);
}

/**
 * 使用者手動修改單一批次的沖銷股數
 */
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
          沖銷買進批次配對
          <span
            class="ml-1.5 inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold"
            :class="
              allocationMode === 'fifo'
                ? 'bg-teal-100 text-teal-800'
                : 'bg-indigo-100 text-indigo-800'
            "
          >
            {{ allocationMode === 'fifo' ? 'FIFO 先進先出' : '手動個別辨認' }}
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
        ⚡ 依 FIFO 填滿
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
