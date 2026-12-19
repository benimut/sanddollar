<script setup lang="ts">

import { ref, computed, watch } from 'vue';
import type {
  InvestmentEvent,
  InvestmentFormPreset,
  InvestmentFormTab,
} from '@/types/investment';
import InvestmentTradeForm from './InvestmentTradeForm.vue';
import InvestmentCashForm from './InvestmentCashForm.vue';
import InvestmentDividendForm from './InvestmentDividendForm.vue';
import InvestmentCorporateActionForm from './InvestmentCorporateActionForm.vue';

const props = withDefaults(
  defineProps<{
    preset?: InvestmentFormPreset;
    editEvent?: InvestmentEvent | null;
  }>(),
  {},
);

const emit = defineEmits<{
  (e: 'saved', event: InvestmentEvent): void;
  (e: 'cancel'): void;
}>();

const isEditMode = computed(() => Boolean(props.editEvent?.id));

function resolveInitialTab(): InvestmentFormTab {
  const ev = props.editEvent;
  if (ev) {
    if (ev.type === 'buy' || ev.type === 'sell') return 'trade';
    if (
      ev.type === 'deposit' ||
      ev.type === 'withdraw' ||
      ev.type === 'fx_exchange' ||
      ev.type === 'transfer'
    ) {
      return 'cash';
    }
    if (ev.type === 'dividend') return 'dividend';
    return 'corporate_action';
  }
  return props.preset?.tab ?? 'trade';
}

const activeTab = ref<InvestmentFormTab>(resolveInitialTab());
const cashRedirectAccountId = ref<number | undefined>(props.preset?.accountId);
const cashRedirectMode = ref<'deposit' | 'withdraw' | 'fx_exchange' | 'transfer' | undefined>(
  props.preset?.cashMode,
);

watch(
  () => [props.editEvent, props.preset] as const,
  () => {
    activeTab.value = resolveInitialTab();
    cashRedirectAccountId.value = props.preset?.accountId;
    cashRedirectMode.value = props.preset?.cashMode;
  },
);

const tabs: ReadonlyArray<{ key: InvestmentFormTab; label: string }> = [
  { key: 'trade', label: '買賣交易' },
  { key: 'cash', label: '資金異動' },
  { key: 'dividend', label: '現金配息' },
  { key: 'corporate_action', label: '股票分割' },
];

function handleGoToCash(payload: { accountId: number; currency: string; shortage: number }): void {
  cashRedirectAccountId.value = payload.accountId;
  cashRedirectMode.value = payload.currency === 'TWD' ? 'deposit' : 'fx_exchange';
  activeTab.value = 'cash';
}
</script>

<template>
  <div class="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-4">
    <!-- 編輯模式標題提示 -->
    <div
      v-if="isEditMode"
      class="flex items-center justify-between rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs font-semibold text-amber-800"
    >
      <span>編輯既有投資紀錄</span>
      <button
        type="button"
        class="text-amber-900 underline hover:no-underline"
        @click="emit('cancel')"
      >
        取消編輯
      </button>
    </div>

    <!-- 4 段頁籤導覽列 -->
    <div role="tablist" aria-label="投資記帳類型" class="grid grid-cols-4 gap-1.5 rounded-xl bg-slate-100 p-1">
      <button
        v-for="tab in tabs"
        :key="tab.key"
        type="button"
        role="tab"
        :aria-selected="activeTab === tab.key"
        :disabled="isEditMode && activeTab !== tab.key"
        class="rounded-lg py-2 text-xs sm:text-sm font-bold transition-colors disabled:opacity-40"
        :class="
          activeTab === tab.key
            ? 'bg-white text-teal-700 shadow-xs'
            : 'text-slate-600 hover:text-slate-900'
        "
        @click="activeTab = tab.key"
      >
        {{ tab.label }}
      </button>
    </div>

    <!-- 子表單內容區 -->
    <InvestmentTradeForm
      v-if="activeTab === 'trade'"
      :initial-account-id="preset?.accountId"
      :initial-side="preset?.tradeSide"
      :initial-trade-kind="preset?.tradeKind"
      :preset="preset"
      :edit-event="editEvent"
      @go-to-cash="handleGoToCash"
      @saved="emit('saved', $event)"
      @cancel="emit('cancel')"
    />

    <InvestmentCashForm
      v-else-if="activeTab === 'cash'"
      :initial-account-id="cashRedirectAccountId"
      :initial-mode="cashRedirectMode"
      :edit-event="editEvent"
      @saved="emit('saved', $event)"
      @cancel="emit('cancel')"
    />

    <InvestmentDividendForm
      v-else-if="activeTab === 'dividend'"
      :initial-account-id="preset?.accountId"
      :initial-income-category="preset?.incomeCategory"
      :preset="preset"
      :edit-event="editEvent"
      @saved="emit('saved', $event)"
      @cancel="emit('cancel')"
    />

    <InvestmentCorporateActionForm
      v-else
      :initial-account-id="preset?.accountId"
      :preset="preset"
      :edit-event="editEvent"
      @saved="emit('saved', $event)"
      @cancel="emit('cancel')"
    />
  </div>
</template>
