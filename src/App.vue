<script setup lang="ts">
/**
 * @file App.vue
 * @description Sand Dollar 應用程式根版面配置與雙模式導覽管理元件
 *
 * 核心業務職責：
 * 1. 頂層版面配置 (Layout)：固定頂部 AppBar 標題區（支援「💰 日常｜📈 投資」雙模式切換）與底部 NavigationBar 導覽列。
 * 2. 日常記帳模式（bg-teal-700）：管理 currentTab 狀態（'list' 明細、'transaction' 記帳、'report' 報表、'settings' 設定）。
 * 3. 投資帳本模式（bg-cyan-900）：預設進入 'holdings' 持倉總覽，並提供 5 分頁導覽（持倉、明細、紀錄、報表、管理）。
 * 4. 響應式與無障礙支援：底部導覽具備 role="navigation" 與 aria-selected 標記（頂部模式切換不使用 role="tab"）。
 */

import { ref, onMounted } from 'vue';
import TransactionList from './components/TransactionList.vue';
import TransactionForm from './components/TransactionForm.vue';
import ReportView from './components/ReportView.vue';
import SettingsView from './components/SettingsView.vue';
import InvestmentHoldingsView from './components/investment/InvestmentHoldingsView.vue';
import InvestmentTransactionList from './components/investment/InvestmentTransactionList.vue';
import InvestmentFormShell from './components/investment/InvestmentFormShell.vue';
import InvestmentReportView from './components/investment/InvestmentReportView.vue';
import InvestmentSettingsView from './components/investment/InvestmentSettingsView.vue';
import { useInvestmentPreferences } from './investment/composables/useInvestmentPreferences';
import { checkAndSyncMarketBackup } from './investment/utils/marketApi';
import type { TransactionEditTarget } from './types';
import type {
  InvestmentEvent,
  InvestmentFormPreset,
  InvestmentReportPreset,
} from './types/investment';

/** 應用程式頂層模式：日常記帳或投資帳本 */
type AppMode = 'daily' | 'investment';

/** 投資模式底部 5 分頁代碼 */
type InvestmentTab = 'holdings' | 'list' | 'trade' | 'report' | 'settings';

/** 由網址查詢參數讀取初始目標模式、分頁與錯誤回報意圖 */
function readInitialRouteIntent(): {
  mode: AppMode;
  openSettings: boolean;
  openBugReport: boolean;
} {
  if (typeof window === 'undefined') {
    return { mode: 'daily', openSettings: false, openBugReport: false };
  }
  const params = new URLSearchParams(window.location.search);
  const mode: AppMode = params.get('mode') === 'investment' ? 'investment' : 'daily';
  const openBugReport = params.get('reportBug') === '1';
  const openSettings = openBugReport || params.get('tab') === 'settings';
  return { mode, openSettings, openBugReport };
}

const initialIntent = readInitialRouteIntent();

/** 目前應用程式頂層模式：預設為日常記帳模式 */
const appMode = ref<AppMode>(initialIntent.mode);

/** 日常模式目前選取的分頁視圖：'list' 為明細、'transaction' 為記帳、'report' 為報表、'settings' 為設定 */
const currentTab = ref<'list' | 'transaction' | 'report' | 'settings'>(
  initialIntent.openSettings ? 'settings' : 'transaction'
);

/** 投資模式目前選取的分頁視圖：預設為 'holdings'（持倉總覽） */
const investmentTab = ref<InvestmentTab>('holdings');

/** 投資模組共用損益配色偏好（跨持倉、報表與管理頁即時同步） */
const { pnlScheme } = useInvestmentPreferences();

/** 從持倉總覽跳轉至紀錄表單時帶入的預填設定 */
const investmentFormPreset = ref<InvestmentFormPreset | undefined>(undefined);

/** 從持倉總覽跳轉至市場行情圖表時帶入的預填設定 */
const investmentReportPreset = ref<InvestmentReportPreset | undefined>(undefined);

/** 當前正在編輯的投資事件（若無則為 null 處於新增模式） */
const editingInvestmentEvent = ref<InvestmentEvent | null>(null);

/** 認證導回後是否自動開啟錯誤回報表單 */
const autoOpenBugReport = ref(initialIntent.openBugReport);

/** 當前正在編輯的記錄（若無則為 null 處於新增模式） */
const editingTransaction = ref<TransactionEditTarget | null>(null);

onMounted(() => {
  // 開啟 App 時於背景靜默比對本地與遠端最後更新時間（維持 Supabase 7 天活躍，無差異不傳輸價格資料）
  void checkAndSyncMarketBackup().catch(() => undefined);

  if (typeof window === 'undefined' || !window.location.search) return;
  const params = new URLSearchParams(window.location.search);
  if (!params.has('tab') && !params.has('reportBug') && !params.has('mode')) return;

  // 立即清理網址參數，避免使用者重新整理頁面時重複觸發初始意圖
  params.delete('tab');
  params.delete('reportBug');
  params.delete('mode');
  const nextQuery = params.toString();
  const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash || ''}`;
  try {
    window.history.replaceState(window.history.state, '', nextUrl);
  } catch {
    // 測試或受限環境下安全忽略
  }
});

/**
 * 切換頂層應用程式模式（日常記帳 ↔ 投資帳本）
 */
function switchAppMode(targetMode: AppMode) {
  appMode.value = targetMode;
  if (targetMode === 'investment') {
    investmentTab.value = 'holdings';
    editingInvestmentEvent.value = null;
    investmentFormPreset.value = undefined;
    investmentReportPreset.value = undefined;
  }
}

/**
 * 切換投資底部導覽分頁，並清理殘留的編輯／跨頁預填狀態
 */
function switchInvestmentTab(targetTab: InvestmentTab) {
  investmentTab.value = targetTab;
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  investmentReportPreset.value = undefined;
}

/**
 * 處理持倉總覽頁點擊「賣出此標的」或「記一筆交易」跳轉
 */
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

/**
 * 處理持倉總覽頁點擊「📈 走勢」跳轉至市場行情與價格表
 */
function handleGoToMarketChart(payload: { symbol: string }) {
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  investmentReportPreset.value = {
    subTab: 'market',
    symbol: payload.symbol,
  };
  investmentTab.value = 'report';
}

/**
 * 處理持倉總覽頁點擊「匯入明細」跳轉至投資管理頁
 */
function handleGoToInvestmentImport() {
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  investmentReportPreset.value = undefined;
  investmentTab.value = 'settings';
}

/**
 * 處理投資明細列表點擊「編輯」請求
 */
function handleEditInvestmentEvent(event: InvestmentEvent) {
  investmentFormPreset.value = undefined;
  editingInvestmentEvent.value = event;
  investmentTab.value = 'trade';
}

/**
 * 處理投資記帳儲存完成，重設狀態並切回投資明細分頁
 */
function handleInvestmentFormSaved() {
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  investmentTab.value = 'list';
}

/**
 * 處理投資表單取消操作（若為編輯模式則返回明細列表）
 */
function handleInvestmentFormCancel() {
  const wasEditing = Boolean(editingInvestmentEvent.value);
  editingInvestmentEvent.value = null;
  investmentFormPreset.value = undefined;
  if (wasEditing) {
    investmentTab.value = 'list';
  }
}

/**
 * 處理來自明細列表之編輯請求
 */
function handleEditTransaction(payload: TransactionEditTarget) {
  editingTransaction.value = payload;
  currentTab.value = 'transaction';
}

/**
 * 處理記帳儲存完成，自動切換回明細分頁
 */
function handleTransactionSaved() {
  editingTransaction.value = null;
  currentTab.value = 'list';
}

/**
 * 處理取消編輯，重設編輯狀態回到新增模式
 */
function handleTransactionCancel() {
  editingTransaction.value = null;
}
</script>

<template>
  <div class="min-h-screen bg-slate-100 flex flex-col font-sans text-slate-800 pb-20">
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
