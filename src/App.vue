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
import type { TransactionEditTarget } from './types';

/** 應用程式頂層模式：日常記帳或投資帳本 */
type AppMode = 'daily' | 'investment';

/** 投資模式底部 5 分頁代碼 */
type InvestmentTab = 'holdings' | 'list' | 'trade' | 'report' | 'settings';

/** 投資模式佔位分頁說明對照表（Wave 3 接通前顯示） */
const INVESTMENT_PLACEHOLDER_META: Record<
  Exclude<InvestmentTab, 'holdings'>,
  { icon: string; title: string; description: string }
> = {
  list: {
    icon: '📋',
    title: '投資交易明細',
    description: '交易流水篩選、賣出批次重配與歷史紀錄編輯／刪除功能將於 Wave 3 接通。',
  },
  trade: {
    icon: '✍️',
    title: '新增投資紀錄',
    description: '買賣交易、資金異動（入金／出金／換匯／轉帳）、配息與公司行動表單將於 Wave 3 接通。',
  },
  report: {
    icon: '📊',
    title: '投資區間報表',
    description: '區間績效總覽、XIRR 年化報酬率、資產配置與走勢圖表將於 Wave 3 接通。',
  },
  settings: {
    icon: '⚙️',
    title: '投資帳本管理',
    description: '標準 CSV 匯入精靈、投資獨立 JSON 備份還原與公開追蹤清單管理將於 Wave 3 接通。',
  },
};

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

/** 從持倉總覽跳轉至紀錄／匯入頁時暫存的導引提示訊息 */
const investmentPendingHint = ref('');

/** 認證導回後是否自動開啟錯誤回報表單 */
const autoOpenBugReport = ref(initialIntent.openBugReport);

/** 當前正在編輯的記錄（若無則為 null 處於新增模式） */
const editingTransaction = ref<TransactionEditTarget | null>(null);

onMounted(() => {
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
    investmentPendingHint.value = '';
  }
}

/**
 * 處理持倉總覽頁點擊「賣出此標的」或「記一筆交易」跳轉
 */
function handleGoToInvestmentTrade(payload?: {
  mode: 'buy' | 'sell';
  accountId?: number;
  symbol?: string;
}) {
  investmentTab.value = 'trade';
  if (payload?.mode === 'sell' && payload.symbol) {
    investmentPendingHint.value = `已帶入賣出標的「${payload.symbol}」，完整下單表單將於 Wave 3 接通。`;
  } else {
    investmentPendingHint.value = '';
  }
}

/**
 * 處理持倉總覽頁點擊「匯入明細」跳轉至投資管理頁
 */
function handleGoToInvestmentImport() {
  investmentTab.value = 'settings';
  investmentPendingHint.value = '標準 CSV 交易匯入精靈將於 Wave 3 接通。';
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
        />

        <!-- 其餘 4 分頁簡潔佔位提示（待 Wave 3 接通） -->
        <section
          v-else
          class="rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-xs space-y-3"
        >
          <div class="text-3xl">{{ INVESTMENT_PLACEHOLDER_META[investmentTab].icon }}</div>
          <h2 class="text-base font-bold text-slate-800">
            {{ INVESTMENT_PLACEHOLDER_META[investmentTab].title }}
          </h2>
          <p class="text-xs text-slate-500 leading-relaxed">
            {{ INVESTMENT_PLACEHOLDER_META[investmentTab].description }}
          </p>
          <p
            v-if="investmentPendingHint"
            class="rounded-xl border border-cyan-100 bg-cyan-50 px-3 py-2 text-xs font-medium text-cyan-800"
          >
            {{ investmentPendingHint }}
          </p>
          <button
            type="button"
            class="mt-2 inline-flex items-center justify-center rounded-xl bg-cyan-800 px-4 py-2 text-xs font-bold text-white hover:bg-cyan-900"
            @click="
              investmentTab = 'holdings';
              investmentPendingHint = '';
            "
          >
            返回 💼 持倉總覽
          </button>
        </section>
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
          @click="investmentTab = 'holdings'; investmentPendingHint = ''"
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
          @click="investmentTab = 'list'; investmentPendingHint = ''"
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
          @click="investmentTab = 'trade'; investmentPendingHint = ''"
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
          @click="investmentTab = 'report'; investmentPendingHint = ''"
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
          @click="investmentTab = 'settings'; investmentPendingHint = ''"
        >
          <span class="text-lg">⚙️</span>
          <span class="text-xs mt-0.5">管理</span>
        </button>
      </div>
    </nav>
  </div>
</template>
