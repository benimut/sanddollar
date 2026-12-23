<script setup lang="ts">
import { defineAsyncComponent } from 'vue';

const InvestmentHoldingsView = defineAsyncComponent(() =>
  import('@/features/investment-holdings').then((m) => m.InvestmentHoldingsView)
);

const emit = defineEmits<{
  (e: 'goToTrade', payload?: { mode: 'buy' | 'sell'; accountId?: number; symbol?: string }): void;
  (e: 'goToImport'): void;
  (e: 'goToMarketChart', payload: { symbol: string }): void;
}>();
</script>

<template>
  <InvestmentHoldingsView
    @go-to-trade="emit('goToTrade', $event)"
    @go-to-import="emit('goToImport')"
    @go-to-market-chart="emit('goToMarketChart', $event)"
  />
</template>
