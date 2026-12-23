<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue';
import type { TransactionEditTarget } from '@/types';
import type { InvestmentEvent } from '@/types/investment';
import UnifiedAccountBar from './UnifiedAccountBar.vue';
import type { UnifiedAccountOption } from './types';

const TransactionList = defineAsyncComponent(() =>
  import('@/features/daily-ledger').then((m) => m.TransactionList)
);
const InvestmentTransactionList = defineAsyncComponent(() =>
  import('@/features/investment-ledger').then((m) => m.InvestmentTransactionList)
);

const props = defineProps<{
  accounts: UnifiedAccountOption[];
  selectedAccountId: string;
}>();

const emit = defineEmits<{
  (e: 'update:selectedAccountId', id: string): void;
  (e: 'editDaily', target: TransactionEditTarget): void;
  (e: 'editInvestment', event: InvestmentEvent): void;
}>();

const activeAccount = computed<UnifiedAccountOption | undefined>(() =>
  props.accounts.find((a) => a.id === props.selectedAccountId) ?? props.accounts[0]
);

const isInvestment = computed(() => activeAccount.value?.kind === 'investment');
</script>

<template>
  <div>
    <UnifiedAccountBar
      :accounts="accounts"
      :model-value="selectedAccountId"
      @update:model-value="emit('update:selectedAccountId', $event)"
    />

    <InvestmentTransactionList
      v-if="isInvestment"
      :external-account-id="activeAccount?.investmentAccountId ?? null"
      @edit="emit('editInvestment', $event)"
    />
    <TransactionList
      v-else
      @edit="emit('editDaily', $event)"
    />
  </div>
</template>
