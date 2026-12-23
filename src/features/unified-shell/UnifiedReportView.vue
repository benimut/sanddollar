<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import type { InvestmentReportPreset } from '@/types/investment';
import type { PnlColorScheme } from '@/investment/utils/pnlStyle';
import type { ReportSubTab } from './types';

const ReportView = defineAsyncComponent(() =>
  import('@/features/daily-report').then((m) => m.ReportView)
);
const InvestmentReportView = defineAsyncComponent(() =>
  import('@/features/investment-report').then((m) => m.InvestmentReportView)
);

defineProps<{
  subTab: ReportSubTab;
  pnlScheme: PnlColorScheme;
  investmentPreset?: InvestmentReportPreset;
}>();

const emit = defineEmits<{
  (e: 'update:subTab', tab: ReportSubTab): void;
  (e: 'openStealthReport'): void;
}>();
</script>

<template>
  <div>
    <div
      class="flex items-center gap-5 border-b border-sand-border mb-4"
      aria-label="報表切換"
    >
      <button
        type="button"
        :aria-pressed="subTab === 'daily'"
        class="pb-2.5 text-sm transition-colors border-b-2 -mb-px"
        :class="
          subTab === 'daily'
            ? 'border-primary-600 text-primary-600 font-bold'
            : 'border-transparent text-sand-muted hover:text-sand-ink font-medium'
        "
        @click="emit('update:subTab', 'daily')"
      >
        收支報表
      </button>
      <button
        type="button"
        :aria-pressed="subTab === 'investment'"
        class="pb-2.5 text-sm transition-colors border-b-2 -mb-px"
        :class="
          subTab === 'investment'
            ? 'border-primary-600 text-primary-600 font-bold'
            : 'border-transparent text-sand-muted hover:text-sand-ink font-medium'
        "
        @click="emit('update:subTab', 'investment')"
      >
        投資報表
      </button>
    </div>

    <InvestmentReportView
      v-if="subTab === 'investment'"
      :pnl-scheme="pnlScheme"
      :preset="investmentPreset"
      @open-stealth-report="emit('openStealthReport')"
    />
    <ReportView v-else />
  </div>
</template>
