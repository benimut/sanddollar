<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import type { SettingsSubTab } from './types';

const SettingsView = defineAsyncComponent(() =>
  import('@/features/daily-settings').then((m) => m.SettingsView)
);
const InvestmentSettingsView = defineAsyncComponent(() =>
  import('@/features/investment-settings').then((m) => m.InvestmentSettingsView)
);

defineProps<{
  subTab: SettingsSubTab;
  autoOpenBugReport: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:subTab', tab: SettingsSubTab): void;
  (e: 'bugReportHandled'): void;
}>();
</script>

<template>
  <div>
    <div
      class="flex items-center gap-5 border-b border-sand-border mb-4"
      aria-label="設定切換"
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
        日常設定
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
        投資設定
      </button>
    </div>

    <InvestmentSettingsView v-if="subTab === 'investment'" />
    <SettingsView
      v-else
      :auto-open-bug-report="autoOpenBugReport"
      @bug-report-handled="emit('bugReportHandled')"
    />
  </div>
</template>
