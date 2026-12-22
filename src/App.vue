<script setup lang="ts">

import { ref, onMounted, defineAsyncComponent } from 'vue';
import { TransactionForm } from '@/features/daily-entry';
import { useInvestmentPreferences } from './investment/composables/useInvestmentPreferences';
import { checkAndSyncMarketBackup } from './investment/utils/marketApi';

const TransactionList = defineAsyncComponent(() =>
  import('@/features/daily-ledger').then((m) => m.TransactionList)
);
const ReportView = defineAsyncComponent(() =>
  import('@/features/daily-report').then((m) => m.ReportView)
);
const SettingsView = defineAsyncComponent(() =>
  import('@/features/daily-settings').then((m) => m.SettingsView)
);
const InvestmentHoldingsView = defineAsyncComponent(() =>
  import('@/features/investment-holdings').then((m) => m.InvestmentHoldingsView)
);
const InvestmentTransactionList = defineAsyncComponent(() =>
  import('@/features/investment-ledger').then((m) => m.InvestmentTransactionList)
);
const InvestmentFormShell = defineAsyncComponent(() =>
  import('@/features/investment-entry').then((m) => m.InvestmentFormShell)
);
const InvestmentReportView = defineAsyncComponent(() =>
  import('@/features/investment-report').then((m) => m.InvestmentReportView)
);
const StealthWatchlistReport = defineAsyncComponent(() =>
  import('@/features/investment-report').then((m) => m.StealthWatchlistReport)
);
const InvestmentSettingsView = defineAsyncComponent(() =>
  import('@/features/investment-settings').then((m) => m.InvestmentSettingsView)
);
import type { TransactionEditTarget } from './types';
import type {
  InvestmentEvent,
  InvestmentFormPreset,
  InvestmentReportPreset,
} from './types/investment';

type AppMode = 'daily' | 'investment';

type InvestmentTab = 'holdings' | 'list' | 'trade' | 'report' | 'settings';

function readInitialRouteIntent(): {
  mode: AppMode;
  openSettings: boolean;
  openBugReport: boolean;
  openStealthDocs: boolean;
} {
  if (typeof window === 'undefined') {
    return { mode: 'daily', openSettings: false, openBugReport: false, openStealthDocs: false };
  }
  const params = new URLSearchParams(window.location.search);
  const openStealthDocs = params.get('view') === 'docs' || params.get('mode') === 'docs';
  const mode: AppMode =
    openStealthDocs || params.get('mode') === 'investment' ? 'investment' : 'daily';
  const openBugReport = params.get('reportBug') === '1';
  const openSettings = openBugReport || params.get('tab') === 'settings';
  return { mode, openSettings, openBugReport, openStealthDocs };
}

const initialIntent = readInitialRouteIntent();

const isStealthDocsOpen = ref<boolean>(initialIntent.openStealthDocs);

const appMode = ref<AppMode>(initialIntent.mode);

const currentTab = ref<'list' | 'transaction' | 'report' | 'settings'>(
  initialIntent.openSettings ? 'settings' : 'transaction'
);

const investmentTab = ref<InvestmentTab>(initialIntent.openStealthDocs ? 'report' : 'holdings');

const { pnlScheme } = useInvestmentPreferences();

const investmentFormPreset = ref<InvestmentFormPreset | undefined>(undefined);

const investmentReportPreset = ref<InvestmentReportPreset | undefined>(undefined);

const editingInvestmentEvent = ref<InvestmentEvent | null>(null);

const autoOpenBugReport = ref(initialIntent.openBugReport);

const editingTransaction = ref<TransactionEditTarget | null>(null);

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
    // 測試或受限環境下安全忽略
  }
}

function handleOpenStealthDocs(): void {
  isStealthDocsOpen.value = true;
  syncStealthQueryParam(true);
}

function handleExitStealthDocs(targetTab: InvestmentTab = 'report'): void {
  isStealthDocsOpen.value = false;
  appMode.value = 'investment';
  investmentTab.value = targetTab;
  syncStealthQueryParam(false);
}

onMounted(() => {
  void checkAndSyncMarketBackup().catch(() => undefined);

  if (typeof window === 'undefined' || !window.location.search) return;
  const params = new URLSearchParams(window.location.search);
  if (!params.has('tab') && !params.has('reportBug') && !params.has('mode')) return;

  // 立即清理網址參數（保留 ?view=docs 方便上班書籤直達）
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
    // 測試或受限環境下安全忽略
  }
});

function switchAppMode(targetMode: AppMode) {
  appMode.value = targetMode;
  if (targetMode === 'investment') {
    investmentTab.value = 'holdings';
    editingInvestmentEvent.value = null;
    investmentFormPreset.value = undefined;
    investmentReportPreset.value = undefined;
  }
}

function switchInvestmentTab(targetTab: InvestmentTab) {
  investmentTab.value = targetTab;
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  investmentReportPreset.value = undefined;
}

function handleGoToInvestmentTrade(payload?: {
  mode: 'buy' | 'sell';
  accountId?: number;
  symbol?: string;
}) {
  editingInvestmentEvent.value = null;
  investmentReportPreset.value = undefined;
  investmentFormPreset.value = {
    tab: 'trade',
    tradeSide: payload?.mode ?? 'buy',
    accountId: payload?.accountId,
    symbol: payload?.symbol,
  };
  investmentTab.value = 'trade';
}

function handleGoToMarketChart(payload: { symbol: string }) {
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  investmentReportPreset.value = {
    subTab: 'market',
    symbol: payload.symbol,
  };
  investmentTab.value = 'report';
}

function handleGoToInvestmentImport() {
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  investmentReportPreset.value = undefined;
  investmentTab.value = 'settings';
}

function handleEditInvestmentEvent(event: InvestmentEvent) {
  investmentFormPreset.value = undefined;
  editingInvestmentEvent.value = event;
  investmentTab.value = 'trade';
}

function handleInvestmentFormSaved() {
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  investmentTab.value = 'list';
}

function handleInvestmentFormCancel() {
  const wasEditing = Boolean(editingInvestmentEvent.value);
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  if (wasEditing) {
    investmentTab.value = 'list';
  }
}

function handleEditTransaction(payload: TransactionEditTarget) {
  editingTransaction.value = payload;
  currentTab.value = 'transaction';
}

function handleTransactionSaved() {
  editingTransaction.value = null;
  currentTab.value = 'list';
}

function handleTransactionCancel() {
  editingTransaction.value = null;
}
</script>

<template>
  <StealthWatchlistReport
    v-if="isStealthDocsOpen"
    @exit="handleExitStealthDocs('report')"
    @go-to-settings="handleExitStealthDocs('settings')"
  />
  <div v-else class="min-h-screen bg-slate-100 flex flex-col font-sans text-slate-800 pb-20">
    <!-- 頂部應用程式列（依模式切換 Teal / Cyan-900 主題色） -->
    <header
      class="text-white shadow-sm sticky top-0 z-30 transition-colors"
      :class="appMode === 'investment' ? 'bg-cyan-900' : 'bg-teal-700'"
    >
      <div class="max-w-md mx-auto px-4 py-3 flex items-center justify-between gap-2">
        <h1 class="text-lg font-bold tracking-tight">Sand Dollar</h1>

        <!-- 頂部雙模式切換（不可使用 role="tab"，以免干擾底部導覽列語意） -->
        <div
          class="inline-flex items-center rounded-xl bg-black/20 p-0.5 text-xs font-bold"
          aria-label="帳本模式切換"
        >
          <button
            type="button"
            :aria-pressed="appMode === 'daily'"
            class="rounded-lg px-2.5 py-1 transition-colors"
            :class="
              appMode === 'daily'
                ? 'bg-white text-teal-800 shadow-xs'
                : 'text-white/80 hover:text-white'
            "
            @click="switchAppMode('daily')"
          >
            💰 日常
          </button>
          <button
            type="button"
            :aria-pressed="appMode === 'investment'"
            class="rounded-lg px-2.5 py-1 transition-colors"
            :class="
              appMode === 'investment'
                ? 'bg-white text-cyan-900 shadow-xs'
                : 'text-white/80 hover:text-white'
            "
            @click="switchAppMode('investment')"
          >
            📈 投資
          </button>
        </div>
      </div>
    </header>

    <!-- 主要內容區 -->
    <main class="flex-1 max-w-md mx-auto w-full p-4">
      <!-- 日常記帳模式視圖 -->
      <template v-if="appMode === 'daily'">
        <TransactionList
          v-if="currentTab === 'list'"
          @edit="handleEditTransaction"
        />
        <TransactionForm
          v-else-if="currentTab === 'transaction'"
          :edit-target="editingTransaction"
          @saved="handleTransactionSaved"
          @cancel="handleTransactionCancel"
        />
        <ReportView v-else-if="currentTab === 'report'" />
        <SettingsView
          v-else-if="currentTab === 'settings'"
          :auto-open-bug-report="autoOpenBugReport"
          @bug-report-handled="autoOpenBugReport = false"
        />
      </template>

      <!-- 投資帳本模式視圖 -->
      <template v-else>
        <InvestmentHoldingsView
          v-if="investmentTab === 'holdings'"
          @go-to-trade="handleGoToInvestmentTrade"
          @go-to-import="handleGoToInvestmentImport"
          @go-to-market-chart="handleGoToMarketChart"
        />
        <InvestmentTransactionList
          v-else-if="investmentTab === 'list'"
          @edit="handleEditInvestmentEvent"
        />
        <InvestmentFormShell
          v-else-if="investmentTab === 'trade'"
          :preset="investmentFormPreset"
          :edit-event="editingInvestmentEvent"
          @saved="handleInvestmentFormSaved"
          @cancel="handleInvestmentFormCancel"
        />
        <InvestmentReportView
          v-else-if="investmentTab === 'report'"
          :pnl-scheme="pnlScheme"
          :preset="investmentReportPreset"
          @open-stealth-report="handleOpenStealthDocs"
        />
        <InvestmentSettingsView
          v-else-if="investmentTab === 'settings'"
        />
      </template>
    </main>

    <!-- 底部導覽列：日常模式（4 分頁） -->
    <nav
      v-if="appMode === 'daily'"
      class="fixed bottom-0 left-0 right-0 bg-white/95 backdrop-blur-md border-t border-slate-200 z-40 max-w-md mx-auto"
      role="navigation"
      aria-label="主要導覽"
    >
      <div class="flex justify-around items-center h-16 px-2">
        <!-- 明細列表分頁按鈕 -->
        <button
          type="button"
          role="tab"
          :aria-selected="currentTab === 'list'"
          class="flex flex-col items-center justify-center flex-1 py-1 rounded-xl transition-all"
          :class="currentTab === 'list' ? 'text-teal-700 font-bold' : 'text-slate-400 hover:text-slate-600 font-medium'"
          @click="currentTab = 'list'"
        >
          <span class="text-lg">📋</span>
          <span class="text-xs mt-0.5">明細</span>
        </button>

        <!-- 記帳分頁按鈕 -->
        <button
          type="button"
          role="tab"
          :aria-selected="currentTab === 'transaction'"
          class="flex flex-col items-center justify-center flex-1 py-1 rounded-xl transition-all"
          :class="currentTab === 'transaction' ? 'text-teal-700 font-bold' : 'text-slate-400 hover:text-slate-600 font-medium'"
          @click="currentTab = 'transaction'"
        >
          <span class="text-lg">✍️</span>
          <span class="text-xs mt-0.5">記帳</span>
        </button>

        <!-- 報表分頁按鈕 -->
        <button
          type="button"
          role="tab"
          :aria-selected="currentTab === 'report'"
          class="flex flex-col items-center justify-center flex-1 py-1 rounded-xl transition-all"
          :class="currentTab === 'report' ? 'text-teal-700 font-bold' : 'text-slate-400 hover:text-slate-600 font-medium'"
          @click="currentTab = 'report'"
        >
          <span class="text-lg">📊</span>
          <span class="text-xs mt-0.5">報表</span>
        </button>

        <!-- 設定分頁按鈕 -->
        <button
          type="button"
          role="tab"
          :aria-selected="currentTab === 'settings'"
          class="flex flex-col items-center justify-center flex-1 py-1 rounded-xl transition-all"
          :class="currentTab === 'settings' ? 'text-teal-700 font-bold' : 'text-slate-400 hover:text-slate-600 font-medium'"
          @click="currentTab = 'settings'"
        >
          <span class="text-lg">⚙️</span>
          <span class="text-xs mt-0.5">設定</span>
        </button>
      </div>
    </nav>

    <!-- 底部導覽列：投資模式（5 分頁） -->
    <nav
      v-else
      class="fixed bottom-0 left-0 right-0 bg-white/95 backdrop-blur-md border-t border-slate-200 z-40 max-w-md mx-auto"
      role="navigation"
      aria-label="投資導覽"
    >
      <div class="flex justify-around items-center h-16 px-1">
        <button
          type="button"
          role="tab"
          :aria-selected="investmentTab === 'holdings'"
          class="flex flex-col items-center justify-center flex-1 py-1 rounded-xl transition-all"
          :class="investmentTab === 'holdings' ? 'text-cyan-900 font-bold' : 'text-slate-400 hover:text-slate-600 font-medium'"
          @click="switchInvestmentTab('holdings')"
        >
          <span class="text-lg">💼</span>
          <span class="text-xs mt-0.5">持倉</span>
        </button>

        <button
          type="button"
          role="tab"
          :aria-selected="investmentTab === 'list'"
          class="flex flex-col items-center justify-center flex-1 py-1 rounded-xl transition-all"
          :class="investmentTab === 'list' ? 'text-cyan-900 font-bold' : 'text-slate-400 hover:text-slate-600 font-medium'"
          @click="switchInvestmentTab('list')"
        >
          <span class="text-lg">📋</span>
          <span class="text-xs mt-0.5">明細</span>
        </button>

        <button
          type="button"
          role="tab"
          :aria-selected="investmentTab === 'trade'"
          class="flex flex-col items-center justify-center flex-1 py-1 rounded-xl transition-all"
          :class="investmentTab === 'trade' ? 'text-cyan-900 font-bold' : 'text-slate-400 hover:text-slate-600 font-medium'"
          @click="switchInvestmentTab('trade')"
        >
          <span class="text-lg">✍️</span>
          <span class="text-xs mt-0.5">紀錄</span>
        </button>

        <button
          type="button"
          role="tab"
          :aria-selected="investmentTab === 'report'"
          class="flex flex-col items-center justify-center flex-1 py-1 rounded-xl transition-all"
          :class="investmentTab === 'report' ? 'text-cyan-900 font-bold' : 'text-slate-400 hover:text-slate-600 font-medium'"
          @click="switchInvestmentTab('report')"
        >
          <span class="text-lg">📊</span>
          <span class="text-xs mt-0.5">報表</span>
        </button>

        <button
          type="button"
          role="tab"
          :aria-selected="investmentTab === 'settings'"
          class="flex flex-col items-center justify-center flex-1 py-1 rounded-xl transition-all"
          :class="investmentTab === 'settings' ? 'text-cyan-900 font-bold' : 'text-slate-400 hover:text-slate-600 font-medium'"
          @click="switchInvestmentTab('settings')"
        >
          <span class="text-lg">⚙️</span>
          <span class="text-xs mt-0.5">管理</span>
        </button>
      </div>
    </nav>
  </div>
</template>
