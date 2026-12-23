<script setup lang="ts">
import { ref, onMounted, defineAsyncComponent } from 'vue';
import { List, Plus, Wallet, LineChart, Settings } from 'lucide-vue-next';
import {
  UnifiedLedgerView,
  UnifiedEntryView,
  UnifiedAssetsView,
  UnifiedReportView,
  UnifiedSettingsView,
  unifiedRepository,
  DEFAULT_DAILY_ACCOUNT_ID,
  BASE_CURRENCY,
  type UnifiedTab,
  type UnifiedAccount,
  type UnifiedCurrency,
  type UnifiedTransaction,
  type UnifiedHolding,
  type ReportSubTab,
  type UnifiedTransactionType,
} from '@/features/unified-shell';
import { checkAndSyncMarketBackup } from './investment/utils/marketApi';

const StealthWatchlistReport = defineAsyncComponent(() =>
  import('@/features/investment-report').then((m) => m.StealthWatchlistReport),
);

function readInitialRouteIntent(): {
  tab: UnifiedTab;
  reportSubTab: ReportSubTab;
  openBugReport: boolean;
  openStealthDocs: boolean;
} {
  if (typeof window === 'undefined') {
    return {
      tab: 'entry',
      reportSubTab: 'daily',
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
    openBugReport,
    openStealthDocs,
  };
}

const initialIntent = readInitialRouteIntent();

const isStealthDocsOpen = ref<boolean>(initialIntent.openStealthDocs);
const activeTab = ref<UnifiedTab>(initialIntent.tab);
const reportSubTab = ref<ReportSubTab>(initialIntent.reportSubTab);
const initialMarketSymbol = ref<string | undefined>(undefined);

const currencies = ref<UnifiedCurrency[]>([BASE_CURRENCY]);
const accounts = ref<UnifiedAccount[]>([
  {
    id: DEFAULT_DAILY_ACCOUNT_ID,
    name: '台幣日常',
    kind: 'daily',
    currency: 'TWD',
    initialBalance: 0,
    initialDate: '2026-01-01',
    balance: 0,
    isDefault: true,
    canDelete: false,
  },
]);
const transactions = ref<UnifiedTransaction[]>([]);
const holdings = ref<UnifiedHolding[]>([]);
const selectedAccountId = ref<string>('all');

const editingTransaction = ref<UnifiedTransaction | null>(null);
const entryPresetSymbol = ref<string | undefined>(undefined);
const entryPresetType = ref<UnifiedTransactionType | undefined>(undefined);
const entryPresetCategory = ref<string | undefined>(undefined);
const autoOpenBugReport = ref(initialIntent.openBugReport);

let refreshSeq = 0;

async function refreshAll(): Promise<void> {
  const seq = ++refreshSeq;
  const [curList, accList, txList, holdList] = await Promise.all([
    unifiedRepository.listCurrencies(),
    unifiedRepository.listAccounts(),
    unifiedRepository.listTransactions(),
    unifiedRepository.listHoldings(),
  ]);
  if (seq !== refreshSeq) return;
  currencies.value = curList.length > 0 ? curList : [BASE_CURRENCY];
  accounts.value = accList;
  transactions.value = txList;
  holdings.value = holdList;
  if (
    selectedAccountId.value !== 'all' &&
    !accList.some((a) => a.id === selectedAccountId.value)
  ) {
    selectedAccountId.value = 'all';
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
  syncStealthQueryParam(false);
}

onMounted(() => {
  void refreshAll();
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
  editingTransaction.value = null;
  entryPresetSymbol.value = undefined;
  entryPresetType.value = undefined;
  entryPresetCategory.value = undefined;
  if (targetTab !== 'report') {
    initialMarketSymbol.value = undefined;
  }
  void refreshAll();
}

function handleEditTransaction(tx: UnifiedTransaction): void {
  editingTransaction.value = tx;
  selectedAccountId.value = tx.accountId;
  activeTab.value = 'entry';
}

async function handleEntrySaved(): Promise<void> {
  editingTransaction.value = null;
  entryPresetSymbol.value = undefined;
  entryPresetType.value = undefined;
  entryPresetCategory.value = undefined;
  await refreshAll();
  activeTab.value = 'list';
}

function handleEntryCancel(): void {
  editingTransaction.value = null;
  activeTab.value = 'list';
}

function handleSellHolding(payload: { accountId: string; symbol: string }): void {
  editingTransaction.value = null;
  selectedAccountId.value = payload.accountId;
  entryPresetType.value = 'income';
  entryPresetCategory.value = '賣出證券';
  entryPresetSymbol.value = payload.symbol;
  activeTab.value = 'entry';
}

function handleOpenMarketChart(symbol: string): void {
  initialMarketSymbol.value = symbol;
  reportSubTab.value = 'market';
  activeTab.value = 'report';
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
          <img src="/favicon.png" alt="" class="w-6 h-6 rounded-md" />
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
        :currencies="currencies"
        :transactions="transactions"
        :selected-account-id="selectedAccountId"
        :repository="unifiedRepository"
        @update:selected-account-id="selectedAccountId = $event"
        @edit="handleEditTransaction"
        @changed="refreshAll"
      />
      <UnifiedEntryView
        v-else-if="activeTab === 'entry'"
        :accounts="accounts"
        :currencies="currencies"
        :holdings="holdings"
        :selected-account-id="selectedAccountId"
        :edit-target="editingTransaction"
        :preset-symbol="entryPresetSymbol"
        :preset-type="entryPresetType"
        :preset-category="entryPresetCategory"
        :repository="unifiedRepository"
        @update:selected-account-id="selectedAccountId = $event"
        @saved="handleEntrySaved"
        @cancel="handleEntryCancel"
      />
      <UnifiedAssetsView
        v-else-if="activeTab === 'assets'"
        :accounts="accounts"
        :currencies="currencies"
        :holdings="holdings"
        :repository="unifiedRepository"
        @changed="refreshAll"
        @sell-holding="handleSellHolding"
        @open-market-chart="handleOpenMarketChart"
      />
      <UnifiedReportView
        v-else-if="activeTab === 'report'"
        :sub-tab="reportSubTab"
        :initial-market-symbol="initialMarketSymbol"
        :accounts="accounts"
        :currencies="currencies"
        :transactions="transactions"
        :holdings="holdings"
        :repository="unifiedRepository"
        @update:sub-tab="reportSubTab = $event"
        @open-stealth-report="handleOpenStealthDocs"
      />
      <UnifiedSettingsView
        v-else-if="activeTab === 'settings'"
        :accounts="accounts"
        :currencies="currencies"
        :repository="unifiedRepository"
        :auto-open-bug-report="autoOpenBugReport"
        @changed="refreshAll"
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
