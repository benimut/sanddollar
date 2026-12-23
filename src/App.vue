<script setup lang="ts">
import { ref, computed, onMounted, defineAsyncComponent } from 'vue';
import { List, Plus, Wallet, LineChart, Settings } from 'lucide-vue-next';
import {
  UnifiedLedgerView,
  UnifiedEntryView,
  UnifiedAssetsView,
  UnifiedReportView,
  UnifiedSettingsView,
  loadUnifiedAccountOptions,
  DEFAULT_DAILY_ACCOUNT_ID,
  ALL_INVESTMENT_ACCOUNT_ID,
  buildInvestmentAccountOptionId,
  type UnifiedTab,
  type UnifiedAccountOption,
  type ReportSubTab,
  type SettingsSubTab,
} from '@/features/unified-shell';
import { useInvestmentPreferences } from './investment/composables/useInvestmentPreferences';
import { checkAndSyncMarketBackup } from './investment/utils/marketApi';
import type { TransactionEditTarget } from './types';
import type {
  InvestmentEvent,
  InvestmentFormPreset,
  InvestmentReportPreset,
} from './types/investment';

const StealthWatchlistReport = defineAsyncComponent(() =>
  import('@/features/investment-report').then((m) => m.StealthWatchlistReport)
);

function readInitialRouteIntent(): {
  tab: UnifiedTab;
  reportSubTab: ReportSubTab;
  settingsSubTab: SettingsSubTab;
  openBugReport: boolean;
  openStealthDocs: boolean;
} {
  if (typeof window === 'undefined') {
    return {
      tab: 'entry',
      reportSubTab: 'daily',
      settingsSubTab: 'daily',
      openBugReport: false,
      openStealthDocs: false,
    };
  }
  const params = new URLSearchParams(window.location.search);
  const openStealthDocs = params.get('view') === 'docs' || params.get('mode') === 'docs';
  const openBugReport = params.get('reportBug') === '1';
  const openSettings = openBugReport || params.get('tab') === 'settings';
  const openInvestment = params.get('mode') === 'investment';

  let tab: UnifiedTab = 'entry';
  if (openStealthDocs) tab = 'report';
  else if (openSettings) tab = 'settings';
  else if (openInvestment) tab = 'assets';

  return {
    tab,
    reportSubTab: openStealthDocs || openInvestment ? 'investment' : 'daily',
    settingsSubTab: 'daily',
    openBugReport,
    openStealthDocs,
  };
}

const initialIntent = readInitialRouteIntent();

const isStealthDocsOpen = ref<boolean>(initialIntent.openStealthDocs);
const activeTab = ref<UnifiedTab>(initialIntent.tab);
const reportSubTab = ref<ReportSubTab>(initialIntent.reportSubTab);
const settingsSubTab = ref<SettingsSubTab>(initialIntent.settingsSubTab);

const accounts = ref<UnifiedAccountOption[]>([
  { id: DEFAULT_DAILY_ACCOUNT_ID, name: '台幣日常', kind: 'daily', currency: 'TWD' },
  { id: ALL_INVESTMENT_ACCOUNT_ID, name: '全部投資', kind: 'investment', currency: 'TWD' },
]);
const selectedAccountId = ref<string>(DEFAULT_DAILY_ACCOUNT_ID);

const { pnlScheme } = useInvestmentPreferences();
const investmentFormPreset = ref<InvestmentFormPreset | undefined>(undefined);
const investmentReportPreset = ref<InvestmentReportPreset | undefined>(undefined);
const editingInvestmentEvent = ref<InvestmentEvent | null>(null);
const editingTransaction = ref<TransactionEditTarget | null>(null);
const autoOpenBugReport = ref(initialIntent.openBugReport);

const entryAccounts = computed<UnifiedAccountOption[]>(() => {
  const hasSpecificInv = accounts.value.some(
    (a) => a.kind === 'investment' && a.investmentAccountId !== undefined
  );
  if (!hasSpecificInv) return accounts.value;
  return accounts.value.filter((a) => a.id !== ALL_INVESTMENT_ACCOUNT_ID);
});

const effectiveEntryAccountId = computed<string>(() => {
  if (entryAccounts.value.some((a) => a.id === selectedAccountId.value)) {
    return selectedAccountId.value;
  }
  const firstInv = entryAccounts.value.find((a) => a.kind === 'investment');
  if (selectedAccountId.value === ALL_INVESTMENT_ACCOUNT_ID && firstInv) {
    return firstInv.id;
  }
  return DEFAULT_DAILY_ACCOUNT_ID;
});

async function refreshAccounts(): Promise<void> {
  const list = await loadUnifiedAccountOptions({ includeAllInvestment: true });
  accounts.value = list;
  if (!list.some((a) => a.id === selectedAccountId.value)) {
    selectedAccountId.value = DEFAULT_DAILY_ACCOUNT_ID;
  }
}

function syncStealthQueryParam(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  if (enabled) {
    params.set('view', 'docs');
    params.delete('mode');
  } else {
    params.delete('view');
    if (params.get('mode') === 'docs') {
      params.delete('mode');
    }
  }
  const nextQuery = params.toString();
  const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash || ''}`;
  try {
    window.history.replaceState(window.history.state, '', nextUrl);
  } catch {
    // 測試或受限環境下忽略 history 寫入限制
  }
}

function handleOpenStealthDocs(): void {
  isStealthDocsOpen.value = true;
  syncStealthQueryParam(true);
}

function handleExitStealthDocs(target: 'report' | 'settings' = 'report'): void {
  isStealthDocsOpen.value = false;
  activeTab.value = target;
  if (target === 'report') reportSubTab.value = 'investment';
  if (target === 'settings') settingsSubTab.value = 'investment';
  syncStealthQueryParam(false);
}

onMounted(() => {
  void refreshAccounts();
  void checkAndSyncMarketBackup().catch(() => undefined);

  if (typeof window === 'undefined' || !window.location.search) return;
  const params = new URLSearchParams(window.location.search);
  if (!params.has('tab') && !params.has('reportBug') && !params.has('mode')) return;

  params.delete('tab');
  params.delete('reportBug');
  if (params.get('mode') === 'docs') {
    params.delete('mode');
    params.set('view', 'docs');
  } else {
    params.delete('mode');
  }
  const nextQuery = params.toString();
  const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash || ''}`;
  try {
    window.history.replaceState(window.history.state, '', nextUrl);
  } catch {
    // 測試或受限環境下忽略 history 寫入限制
  }
});

function switchTab(targetTab: UnifiedTab): void {
  activeTab.value = targetTab;
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  investmentReportPreset.value = undefined;
  if (targetTab === 'list' || targetTab === 'entry' || targetTab === 'assets') {
    void refreshAccounts();
  }
}

function handleGoToInvestmentTrade(payload?: {
  mode: 'buy' | 'sell';
  accountId?: number;
  symbol?: string;
}): void {
  editingInvestmentEvent.value = null;
  editingTransaction.value = null;
  investmentReportPreset.value = undefined;
  if (payload?.accountId !== undefined) {
    selectedAccountId.value = buildInvestmentAccountOptionId(payload.accountId);
  } else {
    selectedAccountId.value = ALL_INVESTMENT_ACCOUNT_ID;
  }
  investmentFormPreset.value = {
    tab: 'trade',
    tradeSide: payload?.mode ?? 'buy',
    accountId: payload?.accountId,
    symbol: payload?.symbol,
  };
  activeTab.value = 'entry';
}

function handleGoToMarketChart(payload: { symbol: string }): void {
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  investmentReportPreset.value = {
    subTab: 'market',
    symbol: payload.symbol,
  };
  reportSubTab.value = 'investment';
  activeTab.value = 'report';
}

function handleGoToInvestmentImport(): void {
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  investmentReportPreset.value = undefined;
  settingsSubTab.value = 'investment';
  activeTab.value = 'settings';
}

function handleEditInvestmentEvent(event: InvestmentEvent): void {
  editingTransaction.value = null;
  investmentFormPreset.value = undefined;
  editingInvestmentEvent.value = event;
  selectedAccountId.value = buildInvestmentAccountOptionId(event.accountId);
  activeTab.value = 'entry';
}

function handleInvestmentFormSaved(): void {
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  activeTab.value = 'list';
}

function handleInvestmentFormCancel(): void {
  const wasEditing = Boolean(editingInvestmentEvent.value);
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  if (wasEditing) {
    activeTab.value = 'list';
  }
}

function handleEditTransaction(payload: TransactionEditTarget): void {
  editingInvestmentEvent.value = null;
  editingTransaction.value = payload;
  selectedAccountId.value = DEFAULT_DAILY_ACCOUNT_ID;
  activeTab.value = 'entry';
}

function handleTransactionSaved(): void {
  editingTransaction.value = null;
  selectedAccountId.value = DEFAULT_DAILY_ACCOUNT_ID;
  activeTab.value = 'list';
}

function handleTransactionCancel(): void {
  editingTransaction.value = null;
}

const navItems = [
  { key: 'list', label: '明細', icon: List },
  { key: 'entry', label: '記帳', icon: Plus },
  { key: 'assets', label: '資產', icon: Wallet },
  { key: 'report', label: '報表', icon: LineChart },
  { key: 'settings', label: '設定', icon: Settings },
] as const;
</script>

<template>
  <StealthWatchlistReport
    v-if="isStealthDocsOpen"
    @exit="handleExitStealthDocs('report')"
    @go-to-settings="handleExitStealthDocs('settings')"
  />
  <div v-else class="min-h-screen bg-sand-bg flex flex-col font-sans text-sand-ink pb-20">
    <header class="bg-white border-b border-sand-border sticky top-0 z-30">
      <div class="max-w-md mx-auto px-4 py-3 flex items-center justify-between">
        <div class="flex items-center gap-2">
          <img
            src="/favicon.png"
            alt=""
            class="w-6 h-6 rounded-md"
          />
          <h1 class="text-base font-bold tracking-tight text-sand-ink">Sand Dollar</h1>
        </div>
        <span class="text-xs font-semibold text-sand-muted">
          {{ navItems.find((n) => n.key === activeTab)?.label }}
        </span>
      </div>
    </header>

    <main class="flex-1 max-w-md mx-auto w-full px-4 py-4">
      <UnifiedLedgerView
        v-if="activeTab === 'list'"
        :accounts="accounts"
        :selected-account-id="selectedAccountId"
        @update:selected-account-id="selectedAccountId = $event"
        @edit-daily="handleEditTransaction"
        @edit-investment="handleEditInvestmentEvent"
      />
      <UnifiedEntryView
        v-else-if="activeTab === 'entry'"
        :accounts="entryAccounts"
        :selected-account-id="effectiveEntryAccountId"
        :edit-daily-target="editingTransaction"
        :edit-investment-event="editingInvestmentEvent"
        :investment-preset="investmentFormPreset"
        @update:selected-account-id="selectedAccountId = $event"
        @saved-daily="handleTransactionSaved"
        @cancel-daily="handleTransactionCancel"
        @saved-investment="handleInvestmentFormSaved"
        @cancel-investment="handleInvestmentFormCancel"
      />
      <UnifiedAssetsView
        v-else-if="activeTab === 'assets'"
        @go-to-trade="handleGoToInvestmentTrade"
        @go-to-import="handleGoToInvestmentImport"
        @go-to-market-chart="handleGoToMarketChart"
      />
      <UnifiedReportView
        v-else-if="activeTab === 'report'"
        :sub-tab="reportSubTab"
        :pnl-scheme="pnlScheme"
        :investment-preset="investmentReportPreset"
        @update:sub-tab="reportSubTab = $event"
        @open-stealth-report="handleOpenStealthDocs"
      />
      <UnifiedSettingsView
        v-else-if="activeTab === 'settings'"
        :sub-tab="settingsSubTab"
        :auto-open-bug-report="autoOpenBugReport"
        @update:sub-tab="settingsSubTab = $event"
        @bug-report-handled="autoOpenBugReport = false"
      />
    </main>

    <nav
      class="fixed bottom-0 left-0 right-0 bg-white/95 backdrop-blur-md border-t border-sand-border z-40 max-w-md mx-auto"
      role="navigation"
      aria-label="主要導覽"
    >
      <div class="flex justify-around items-center h-16 px-1">
        <button
          v-for="item in navItems"
          :key="item.key"
          type="button"
          role="tab"
          :aria-selected="activeTab === item.key"
          class="flex flex-col items-center justify-center flex-1 py-1.5 rounded-xl transition-colors"
          :class="
            activeTab === item.key
              ? 'text-primary-600 font-bold'
              : 'text-sand-muted hover:text-sand-ink font-medium'
          "
          @click="switchTab(item.key)"
        >
          <component :is="item.icon" class="w-5 h-5" :stroke-width="activeTab === item.key ? 2.25 : 1.75" />
          <span class="text-xs mt-1">{{ item.label }}</span>
        </button>
      </div>
    </nav>
  </div>
</template>
