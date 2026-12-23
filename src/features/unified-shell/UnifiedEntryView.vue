<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue';
import { TransactionForm } from '@/features/daily-entry';
import type { TransactionEditTarget } from '@/types';
import type { InvestmentEvent, InvestmentFormPreset } from '@/types/investment';
import UnifiedAccountBar from './UnifiedAccountBar.vue';
import type { UnifiedAccountOption } from './types';

const InvestmentFormShell = defineAsyncComponent(() =>
  import('@/features/investment-entry').then((m) => m.InvestmentFormShell)
);

const props = defineProps<{
  accounts: UnifiedAccountOption[];
  selectedAccountId: string;
  editDailyTarget?: TransactionEditTarget | null;
  editInvestmentEvent?: InvestmentEvent | null;
  investmentPreset?: InvestmentFormPreset;
}>();

const emit = defineEmits<{
  (e: 'update:selectedAccountId', id: string): void;
  (e: 'savedDaily'): void;
  (e: 'cancelDaily'): void;
  (e: 'savedInvestment'): void;
  (e: 'cancelInvestment'): void;
}>();

const isEditing = computed(
  () => Boolean(props.editDailyTarget) || Boolean(props.editInvestmentEvent)
);

const activeAccount = computed<UnifiedAccountOption | undefined>(() =>
  props.accounts.find((a) => a.id === props.selectedAccountId) ?? props.accounts[0]
);

const isInvestment = computed(() => {
  if (props.editInvestmentEvent) return true;
  if (props.editDailyTarget) return false;
  return activeAccount.value?.kind === 'investment';
});

const effectivePreset = computed<InvestmentFormPreset | undefined>(() => {
  const accId = activeAccount.value?.investmentAccountId;
  if (!props.investmentPreset && accId === undefined) return undefined;
  return {
    ...props.investmentPreset,
    accountId: props.investmentPreset?.accountId ?? accId,
  };
});
</script>

<template>
  <div>
    <UnifiedAccountBar
      :accounts="accounts"
      :model-value="selectedAccountId"
      :disabled="isEditing"
      @update:model-value="emit('update:selectedAccountId', $event)"
    />

    <InvestmentFormShell
      v-if="isInvestment"
      :preset="effectivePreset"
      :edit-event="editInvestmentEvent"
      @saved="emit('savedInvestment')"
      @cancel="emit('cancelInvestment')"
    />
    <TransactionForm
      v-else
      :edit-target="editDailyTarget"
      @saved="emit('savedDaily')"
      @cancel="emit('cancelDaily')"
    />
  </div>
</template>
