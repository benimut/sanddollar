<script setup lang="ts">
/**
 * @file InvestmentImportWizardModal.vue
 * @description 投資模組券商／標準 CSV 3 步驟匯入精靈原生 <dialog> 視窗元件
 *
 * 核心職責：
 * 1. 步驟一：選取內建唯讀註冊表之匯入格式（不開放自訂外掛腳本）並支援下載標準 CSV 範本。
 * 2. 步驟二：選取目標匯入投資帳戶。
 * 3. 步驟三：上傳 CSV 檔案自動偵測 UTF-8 / Big5 編碼、檢視欄位與全時間序帳務防呆（紅燈阻擋寫入）、
 *    切換強匯疑似重複列，並以單一交易原子寫入資料庫。
 */

import { computed, onMounted, ref, watch } from 'vue';
import { db, getCategories, getPaymentMethods } from '@/db';
import {
  getInvestmentAccounts,
  getInvestmentEvents,
  investmentDb,
} from '@/db/investmentDb';
import { getBrokerImportPluginById, getBrokerImportPlugins } from '@/investment/importers/registry';
import { commitBrokerImport, previewBrokerImport } from '@/investment/importers/pipeline';
import type {
  BrokerImportPreviewResult,
  ImportDailySyncDefaults,
} from '@/investment/importers/types';
import { sortStringsNaturally } from '@/utils/sort';
import {
  getInvestmentEventDisplayLabel,
  type InvestmentAccount,
  type InvestmentEventType,
} from '@/types/investment';

const props = withDefaults(
  defineProps<{
    /** 是否開啟匯入精靈彈窗 */
    isOpen: boolean;
    /** 選填之外部傳入帳戶清單（未傳入時自動從 investmentDb 載入） */
    accounts?: InvestmentAccount[];
    /** 預設選取之目標帳戶 ID */
    defaultAccountId?: number;
  }>(),
  {
    accounts: undefined,
    defaultAccountId: undefined,
  },
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'imported', payload: { importedCount: number; accountId: number }): void;
}>();

/** 原生 <dialog> 元素參照 */
const dialogRef = ref<HTMLDialogElement | null>(null);
/** 目前精靈步驟（1: 格式、2: 帳戶、3: 上傳預覽） */
const currentStep = ref<1 | 2 | 3>(1);
/** 唯讀內建匯入格式清單 */
const plugins = getBrokerImportPlugins();
/** 已選取之外掛 ID */
const selectedPluginId = ref<string>(plugins[0]?.id ?? 'sand_dollar_csv');
/** 可用投資帳戶清單 */
const availableAccounts = ref<InvestmentAccount[]>([]);
/** 已選取之目標投資帳戶 ID */
const selectedAccountId = ref<number | undefined>(undefined);
/** 原始上傳檔案名稱 */
const selectedFileName = ref('');
/** 原始檔案位元組（用於切換強制匯入重複列時重算預覽） */
const rawFileBytes = ref<ArrayBuffer | null>(null);
/** 強制納入寫入之重複列索引集合 */
const forceDuplicateIndices = ref<number[]>([]);
/** 預覽檢核結果 */
const previewResult = ref<BrokerImportPreviewResult | null>(null);
/** 讀取或寫入中狀態 */
const isProcessing = ref(false);
/** 原子寫入完成摘要 */
const commitSummary = ref<{ importedCount: number; accountName: string } | null>(null);
/** 操作錯誤訊息 */
const actionError = ref('');

/** 日常消費同步批次補齊選項與設定（初始必為空字串，避免未選即通過驗證） */
const dailyExpenseCategories = ref<string[]>([]);
const dailyPaymentMethods = ref<string[]>([]);
const batchDailyCategory = ref('');
const batchDailyPaymentMethod = ref('');
const batchDailyMerchant = ref('');

/** 預覽請求序號，確保快速變更批次設定時不會以舊預覽結果覆蓋新狀態 */
let previewRequestSeq = 0;

/** 匯入精靈基礎事件類型繁體中文顯示對照（保留「買進」「現金股利」既有呈現） */
const EVENT_TYPE_LABELS: Partial<Record<InvestmentEventType, string>> = {
  deposit: '入金',
  withdraw: '出金',
  transfer: '跨帳轉帳',
  dividend: '現金股利',
  fx_exchange: '換匯',
  corporate_action: '公司行動',
  buy: '買進',
  sell: '賣出',
};

/** 當前選中之外掛 */
const selectedPlugin = computed(() => getBrokerImportPluginById(selectedPluginId.value));

/** 是否存在標記同步至日常消費支出之資料列 */
const hasDailyExpenseSyncRows = computed(() =>
  Boolean(
    previewResult.value?.rows.some(
      (row) => row.dailySyncMeta?.targetDailyType === 'expense',
    ),
  ),
);

/** 組裝目前批次日常消費同步預設參數 */
const currentDailySyncDefaults = computed<ImportDailySyncDefaults>(() => ({
  category: batchDailyCategory.value.trim() || undefined,
  paymentMethod: batchDailyPaymentMethod.value.trim() || undefined,
  merchant: batchDailyMerchant.value.trim() || undefined,
}));

/** 是否允許執行原子寫入 */
const canCommit = computed(() => {
  if (isProcessing.value || commitSummary.value !== null) return false;
  if (!previewResult.value) return false;
  return previewResult.value.valid && previewResult.value.eventsToCommit.length > 0;
});

/** 載入日常帳本之支出分類與支付方式選項 */
async function loadDailyExpenseOptions() {
  const [categories, methods] = await Promise.all([
    getCategories('expense'),
    getPaymentMethods(),
  ]);
  dailyExpenseCategories.value = sortStringsNaturally(categories.map((c) => c.name));
  dailyPaymentMethods.value = sortStringsNaturally(Array.isArray(methods) ? methods : []);
}

/** 載入可用投資帳戶清單 */
async function loadAccounts() {
  if (props.accounts && props.accounts.length > 0) {
    availableAccounts.value = [...props.accounts];
  } else {
    availableAccounts.value = await getInvestmentAccounts(investmentDb);
  }

  if (
    props.defaultAccountId !== undefined &&
    availableAccounts.value.some((a) => a.id === props.defaultAccountId)
  ) {
    selectedAccountId.value = props.defaultAccountId;
  } else if (
    selectedAccountId.value === undefined ||
    !availableAccounts.value.some((a) => a.id === selectedAccountId.value)
  ) {
    selectedAccountId.value = availableAccounts.value[0]?.id;
  }
}

/** 重置精靈狀態（重新開啟時呼叫） */
function resetWizardState() {
  currentStep.value = 1;
  selectedPluginId.value = plugins[0]?.id ?? 'sand_dollar_csv';
  selectedFileName.value = '';
  rawFileBytes.value = null;
  forceDuplicateIndices.value = [];
  previewResult.value = null;
  commitSummary.value = null;
  actionError.value = '';
  isProcessing.value = false;
  batchDailyCategory.value = '';
  batchDailyPaymentMethod.value = '';
  batchDailyMerchant.value = '';
}

/** 下載目前選取格式之標準 CSV 範本（含 UTF-8 BOM） */
function handleDownloadTemplate() {
  const plugin = selectedPlugin.value;
  if (!plugin) return;

  const csvContent = plugin.generateTemplateCsv();
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${plugin.id}-template.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/** 前往下一步 */
function goToNextStep() {
  if (currentStep.value === 1) {
    currentStep.value = 2;
  } else if (currentStep.value === 2 && selectedAccountId.value !== undefined) {
    currentStep.value = 3;
  }
}

/** 返回上一步 */
function goToPrevStep() {
  if (currentStep.value === 3) {
    currentStep.value = 2;
  } else if (currentStep.value === 2) {
    currentStep.value = 1;
  }
}

/** 執行或重新執行預覽管線 */
async function runPreview() {
  if (!rawFileBytes.value || selectedAccountId.value === undefined) return;
  const seq = ++previewRequestSeq;
  isProcessing.value = true;
  actionError.value = '';
  try {
    const [latestAccounts, latestEvents] = await Promise.all([
      availableAccounts.value.length > 0
        ? Promise.resolve(availableAccounts.value)
        : getInvestmentAccounts(investmentDb),
      getInvestmentEvents(investmentDb),
    ]);

    const result = await previewBrokerImport({
      pluginId: selectedPluginId.value,
      rawData: rawFileBytes.value,
      accountId: selectedAccountId.value,
      existingAccounts: latestAccounts,
      existingEvents: latestEvents,
      forceIncludeDuplicateIndices: forceDuplicateIndices.value,
      dailySyncDefaults: currentDailySyncDefaults.value,
    });
    if (seq !== previewRequestSeq) return;
    previewResult.value = result;

    if (result.rows.some((row) => row.dailySyncMeta?.targetDailyType === 'expense')) {
      await loadDailyExpenseOptions();
    }
  } catch (err) {
    if (seq !== previewRequestSeq) return;
    actionError.value = err instanceof Error ? err.message : '解析匯入檔案時發生錯誤';
    previewResult.value = null;
  } finally {
    if (seq === previewRequestSeq) {
      isProcessing.value = false;
    }
  }
}

/** 變更批次日常消費同步設定時重新執行預覽驗證 */
async function handleBatchDailySettingChange() {
  await runPreview();
}

/** 處理 CSV 檔案上傳 */
async function handleFileSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;

  selectedFileName.value = file.name;
  forceDuplicateIndices.value = [];
  commitSummary.value = null;
  actionError.value = '';

  try {
    if (typeof file.arrayBuffer === 'function') {
      rawFileBytes.value = await file.arrayBuffer();
    } else {
      const text = await file.text();
      rawFileBytes.value = new TextEncoder().encode(text).buffer;
    }
    await runPreview();
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : '讀取檔案失敗';
  }
}

/** 切換單筆疑似重複列是否強制納入本次匯入 */
async function toggleForceDuplicate(rowIndex: number) {
  const exists = forceDuplicateIndices.value.includes(rowIndex);
  if (exists) {
    forceDuplicateIndices.value = forceDuplicateIndices.value.filter((idx) => idx !== rowIndex);
  } else {
    forceDuplicateIndices.value = [...forceDuplicateIndices.value, rowIndex];
  }
  await runPreview();
}

/** 執行原子寫入資料庫 */
async function handleCommitImport() {
  if (!canCommit.value || !previewResult.value || selectedAccountId.value === undefined) return;

  isProcessing.value = true;
  actionError.value = '';
  try {
    const result = await commitBrokerImport({
      accountId: selectedAccountId.value,
      previewResult: previewResult.value,
      dbInstance: investmentDb,
      dailyDb: db,
      dailySyncDefaults: currentDailySyncDefaults.value,
    });

    if (!result.success) {
      actionError.value = result.errors.join('；') || '匯入寫入失敗';
      return;
    }

    const accountName =
      availableAccounts.value.find((a) => a.id === selectedAccountId.value)?.name ??
      `#${selectedAccountId.value}`;

    commitSummary.value = {
      importedCount: result.importedCount,
      accountName,
    };

    emit('imported', {
      importedCount: result.importedCount,
      accountId: selectedAccountId.value,
    });
  } catch (err) {
    actionError.value = err instanceof Error ? err.message : '寫入資料庫時發生未知錯誤';
  } finally {
    isProcessing.value = false;
  }
}

/** 開啟原生 <dialog>（無 showModal 時退回 open 屬性以相容測試環境） */
function openNativeDialog() {
  const el = dialogRef.value;
  if (!el) return;
  if (typeof el.showModal === 'function') {
    if (!el.open) {
      el.showModal();
    }
  } else {
    el.setAttribute('open', '');
  }
}

/** 關閉原生 <dialog> 並通知父元件 */
function closeNativeDialog() {
  const el = dialogRef.value;
  if (!el) {
    emit('close');
    return;
  }
  if (typeof el.close === 'function') {
    if (el.open) {
      el.close();
      return;
    }
  } else {
    el.removeAttribute('open');
  }
  emit('close');
}

function handleRequestClose() {
  if (isProcessing.value) return;
  closeNativeDialog();
}

function handleDialogClose() {
  const el = dialogRef.value;
  if (el) {
    el.returnValue = '';
  }
  if (props.isOpen) {
    emit('close');
  }
}

function handleDialogCancel(event: Event) {
  if (isProcessing.value) {
    event.preventDefault();
  }
}

watch(
  () => props.accounts,
  () => {
    void loadAccounts();
  },
  { deep: true },
);

watch(
  () => props.isOpen,
  async (open) => {
    if (open) {
      resetWizardState();
      await loadAccounts();
      openNativeDialog();
    } else {
      const el = dialogRef.value;
      if (el && typeof el.close === 'function' && el.open) {
        el.close();
      } else {
        el?.removeAttribute('open');
      }
    }
  },
  { flush: 'post' },
);

onMounted(async () => {
  await loadAccounts();
  if (props.isOpen) {
    openNativeDialog();
  }
});
</script>

<template>
  <dialog
    ref="dialogRef"
    data-testid="investment-import-wizard-dialog"
    aria-labelledby="import-wizard-title"
    class="inv-wizard-dialog m-auto w-[calc(100%-2rem)] max-w-2xl rounded-2xl border border-slate-200 bg-white p-0 text-slate-800 shadow-xl"
    @close="handleDialogClose"
    @cancel="handleDialogCancel"
  >
    <div class="flex max-h-[88dvh] flex-col">
      <!-- 頂部標題列 -->
      <header class="flex items-center justify-between bg-teal-700 px-4 py-3.5 text-white shrink-0">
        <div>
          <h1 id="import-wizard-title" class="text-base font-bold">
            匯入券商 / 標準 CSV 交易紀錄
          </h1>
          <p class="text-[11px] text-teal-100 mt-0.5">
            步驟 {{ currentStep }} / 3
          </p>
        </div>
        <button
          type="button"
          data-testid="wizard-close-btn"
          :disabled="isProcessing"
          class="rounded-lg bg-teal-800/80 px-3 py-1 text-xs font-medium text-teal-100 hover:bg-teal-800 disabled:opacity-50"
          @click="handleRequestClose"
        >
          關閉
        </button>
      </header>

      <!-- 步驟進度條 -->
      <div class="grid grid-cols-3 border-b border-slate-100 bg-slate-50 text-center text-xs font-semibold shrink-0">
        <div
          class="py-2.5 px-2 border-b-2 transition-colors"
          :class="currentStep === 1 ? 'border-teal-600 text-teal-700 bg-white' : 'border-transparent text-slate-500'"
        >
          1. 選擇格式
        </div>
        <div
          class="py-2.5 px-2 border-b-2 transition-colors"
          :class="currentStep === 2 ? 'border-teal-600 text-teal-700 bg-white' : 'border-transparent text-slate-500'"
        >
          2. 目標帳戶
        </div>
        <div
          class="py-2.5 px-2 border-b-2 transition-colors"
          :class="currentStep === 3 ? 'border-teal-600 text-teal-700 bg-white' : 'border-transparent text-slate-500'"
        >
          3. 上傳與預覽
        </div>
      </div>

      <!-- 主內容區域 -->
      <div class="flex-1 overflow-y-auto p-4 space-y-4">
        <!-- 步驟 1：選擇內建格式 -->
        <section v-if="currentStep === 1" class="space-y-4">
          <div class="space-y-1.5">
            <label for="import-format-select" class="block text-xs font-bold text-slate-700">
              選擇內建交易檔案格式
            </label>
            <select
              id="import-format-select"
              v-model="selectedPluginId"
              data-testid="import-format-select"
              class="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-800 focus:border-teal-500 focus:outline-none"
            >
              <option v-for="plugin in plugins" :key="plugin.id" :value="plugin.id">
                {{ plugin.name }}
              </option>
            </select>
            <p v-if="selectedPlugin" class="text-xs text-slate-500 leading-relaxed">
              {{ selectedPlugin.description }}
            </p>
          </div>

          <div class="rounded-xl border border-teal-100 bg-teal-50/70 p-3.5 flex items-center justify-between gap-3">
            <div class="text-xs text-teal-900 space-y-0.5">
              <div class="font-bold">需要標準格式範本？</div>
              <div class="text-teal-700">下載含 UTF-8 BOM 的 CSV 範本檔案，可用 Excel 直接編輯。</div>
            </div>
            <button
              type="button"
              data-testid="btn-download-csv-template"
              class="shrink-0 rounded-xl border border-teal-300 bg-white px-3 py-2 text-xs font-bold text-teal-700 hover:bg-teal-50"
              @click="handleDownloadTemplate"
            >
              下載標準範本
            </button>
          </div>
        </section>

        <!-- 步驟 2：選擇目標帳戶 -->
        <section v-else-if="currentStep === 2" class="space-y-4">
          <div class="space-y-1.5">
            <label for="import-account-select" class="block text-xs font-bold text-slate-700">
              選擇匯入目標投資帳戶
            </label>
            <select
              id="import-account-select"
              v-model.number="selectedAccountId"
              data-testid="import-account-select"
              class="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-800 focus:border-teal-500 focus:outline-none"
            >
              <option v-for="acc in availableAccounts" :key="acc.id" :value="acc.id">
                {{ acc.name }}（基準日 {{ acc.initialCapitalDate }}）
              </option>
            </select>
            <p v-if="availableAccounts.length === 0" class="text-xs text-rose-600 font-medium">
              尚未建立任何投資帳戶，請先於投資設定中新增帳戶後再匯入交易。
            </p>
          </div>
        </section>

        <!-- 步驟 3：檔案上傳、防呆預覽與寫入完成摘要 -->
        <section v-else class="space-y-4">
          <!-- 寫入完成摘要畫面 -->
          <div
            v-if="commitSummary"
            data-testid="import-commit-success"
            class="rounded-2xl border border-emerald-200 bg-emerald-50 p-5 text-center space-y-2"
          >
            <div class="text-base font-extrabold text-emerald-800">
              匯入完成
            </div>
            <p class="text-xs text-emerald-700">
              已成功寫入 <span class="font-bold">{{ commitSummary.importedCount }}</span> 筆交易事件至帳戶「{{ commitSummary.accountName }}」。
            </p>
          </div>

          <template v-else>
            <!-- 檔案上傳區塊 -->
            <div class="rounded-xl border border-dashed border-slate-300 bg-slate-50 p-4 space-y-2">
              <label for="import-csv-file-input" class="block text-xs font-bold text-slate-700">
                選取 CSV 交易檔案（自動支援 UTF-8 / Big5 編碼與民國／西元日期）
              </label>
              <input
                id="import-csv-file-input"
                type="file"
                accept=".csv,text/csv"
                data-testid="import-csv-file-input"
                class="block w-full text-xs text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-teal-600 file:px-3 file:py-2 file:text-xs file:font-bold file:text-white hover:file:bg-teal-700"
                @change="handleFileSelected"
              />
              <p v-if="selectedFileName" class="text-[11px] text-slate-500">
                已載入檔案：{{ selectedFileName }}
              </p>
            </div>

            <!-- 預覽結果區 -->
            <div v-if="previewResult" class="space-y-3">
              <!-- 檔案級錯誤 -->
              <div
                v-if="previewResult.fileErrors.length > 0"
                role="alert"
                class="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700 space-y-1"
              >
                <div class="font-bold">檔案格式錯誤</div>
                <ul class="list-disc pl-4 space-y-0.5">
                  <li v-for="(err, idx) in previewResult.fileErrors" :key="idx">{{ err }}</li>
                </ul>
              </div>

              <!-- 帳務全時間序防呆衝突（紅燈警示） -->
              <div
                v-if="previewResult.ledgerIssues.length > 0"
                role="alert"
                data-testid="import-ledger-issues"
                class="rounded-xl border border-rose-300 bg-rose-50 p-3 text-xs text-rose-800 space-y-1"
              >
                <div class="font-bold">帳務時間序檢核異常（已阻擋寫入）</div>
                <ul class="list-disc pl-4 space-y-0.5">
                  <li v-for="(issue, idx) in previewResult.ledgerIssues" :key="idx">
                    [{{ issue.code }}] {{ issue.message }}
                  </li>
                </ul>
              </div>

              <!-- 統計摘要卡片 -->
              <div class="grid grid-cols-3 gap-2 text-center text-xs">
                <div class="rounded-xl border border-slate-200 bg-slate-50 p-2.5">
                  <div class="text-[11px] text-slate-500">解析總列數</div>
                  <div class="text-base font-bold text-slate-800">{{ previewResult.rows.length }}</div>
                </div>
                <div class="rounded-xl border border-amber-200 bg-amber-50 p-2.5">
                  <div class="text-[11px] text-amber-700">疑似重複列</div>
                  <div class="text-base font-bold text-amber-800">{{ previewResult.duplicateCount }}</div>
                </div>
                <div class="rounded-xl border border-teal-200 bg-teal-50 p-2.5">
                  <div class="text-[11px] text-teal-700">預計寫入筆數</div>
                  <div class="text-base font-bold text-teal-800">{{ previewResult.eventsToCommit.length }}</div>
                </div>
              </div>

              <!-- 同步日常消費設定批次選填區塊（偵測到出金同步日常支出列時顯示） -->
              <div
                v-if="hasDailyExpenseSyncRows"
                data-testid="batch-daily-sync-section"
                class="rounded-xl border border-teal-200 bg-teal-50/70 p-3.5 space-y-3"
              >
                <div>
                  <h2 class="text-xs font-bold text-teal-900">
                    同步日常消費設定
                  </h2>
                  <p class="text-[11px] text-teal-700 mt-0.5">
                    部分或全部出金列已標記同步為日常消費支出，請選擇本批預設日常分類與支付方式（CSV 已填寫之列將保留原欄位設定）。
                  </p>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div class="space-y-1">
                    <label for="batch-daily-category" class="block text-[11px] font-semibold text-slate-700">
                      日常支出分類 <span class="text-rose-600">*</span>
                    </label>
                    <select
                      id="batch-daily-category"
                      v-model="batchDailyCategory"
                      data-testid="batch-daily-category"
                      class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
                      @change="handleBatchDailySettingChange"
                    >
                      <option value="">-- 請選擇分類 --</option>
                      <option v-for="cat in dailyExpenseCategories" :key="cat" :value="cat">
                        {{ cat }}
                      </option>
                    </select>
                  </div>

                  <div class="space-y-1">
                    <label for="batch-daily-payment-method" class="block text-[11px] font-semibold text-slate-700">
                      支付方式 <span class="text-rose-600">*</span>
                    </label>
                    <select
                      id="batch-daily-payment-method"
                      v-model="batchDailyPaymentMethod"
                      data-testid="batch-daily-payment-method"
                      class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
                      @change="handleBatchDailySettingChange"
                    >
                      <option value="">-- 請選擇支付方式 --</option>
                      <option v-for="pm in dailyPaymentMethods" :key="pm" :value="pm">
                        {{ pm }}
                      </option>
                    </select>
                  </div>

                  <div class="space-y-1">
                    <label for="batch-daily-merchant" class="block text-[11px] font-semibold text-slate-700">
                      消費店家（選填）
                    </label>
                    <input
                      id="batch-daily-merchant"
                      v-model="batchDailyMerchant"
                      name="dailyMerchant"
                      type="text"
                      data-testid="batch-daily-merchant"
                      placeholder="未填預設投資帳戶名稱"
                      class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
                      @change="handleBatchDailySettingChange"
                    />
                  </div>
                </div>
              </div>

              <!-- 逐列預覽明細 -->
              <div class="rounded-xl border border-slate-200 overflow-hidden">
                <div class="bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 border-b border-slate-200">
                  交易列預覽明細
                </div>
                <ul class="divide-y divide-slate-100 max-h-60 overflow-y-auto">
                  <li
                    v-for="row in previewResult.rows"
                    :key="row.rowIndex"
                    class="p-3 text-xs space-y-1.5"
                    :class="row.errors.length > 0 ? 'bg-rose-50/50' : row.isDuplicate && !row.included ? 'bg-amber-50/40' : ''"
                  >
                    <div class="flex items-center justify-between gap-2">
                      <div class="font-semibold text-slate-800">
                        <span class="text-slate-400 mr-1.5">#{{ row.lineNumber }}</span>
                        <template v-if="row.event">
                          <span>{{ row.event.date }}</span>
                          <span class="mx-1.5">·</span>
                          <span>{{ getInvestmentEventDisplayLabel(row.event, EVENT_TYPE_LABELS) }}</span>
                          <span v-if="row.event.symbol" class="ml-1.5 font-bold text-teal-700">
                            {{ row.event.symbol }}
                          </span>
                        </template>
                        <template v-else>
                          <span class="text-rose-700">格式解析失敗</span>
                        </template>
                      </div>
                      <div class="flex items-center gap-2 shrink-0">
                        <!-- 賣出交易預設採先進先出（FIFO）批次成本配對 -->
                        <span
                          v-if="row.event?.type === 'sell'"
                          class="rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-bold text-indigo-700"
                        >
                          FIFO 預設配對
                        </span>
                        <span
                          v-if="row.errors.length > 0"
                          class="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-700"
                        >
                          格式錯誤
                        </span>
                        <span
                          v-else-if="row.isDuplicate"
                          class="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800"
                        >
                          疑似重複
                        </span>
                        <span
                          v-else
                          class="rounded-full bg-teal-100 px-2 py-0.5 text-[10px] font-bold text-teal-700"
                        >
                          預計寫入
                        </span>
                      </div>
                    </div>

                    <div v-if="row.event" class="text-[11px] text-slate-500 flex flex-wrap gap-x-3">
                      <span v-if="row.event.quantity !== undefined">股數：{{ row.event.quantity }}</span>
                      <span v-if="row.event.unitPrice !== undefined">單價：{{ row.event.unitPrice }}</span>
                      <span v-if="row.event.amount !== undefined">金額：{{ row.event.amount }}</span>
                      <span>幣別：{{ row.event.currency }}</span>
                    </div>

                    <!-- 重複列強匯切換核取方塊 -->
                    <label
                      v-if="row.isDuplicate && row.errors.length === 0"
                      class="inline-flex items-center gap-1.5 text-[11px] font-medium text-amber-900 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        :data-testid="`toggle-force-duplicate-${row.rowIndex}`"
                        :checked="row.included"
                        class="rounded border-amber-400 text-teal-600 focus:ring-teal-500"
                        @change="toggleForceDuplicate(row.rowIndex)"
                      />
                      <span>強制納入本次匯入（忽略重複提醒）</span>
                    </label>

                    <!-- 列級錯誤訊息 -->
                    <ul v-if="row.errors.length > 0" class="list-disc pl-4 text-[11px] text-rose-700 space-y-0.5">
                      <li v-for="(err, idx) in row.errors" :key="idx">{{ err }}</li>
                    </ul>
                  </li>
                </ul>
              </div>
            </div>

            <!-- 操作階段錯誤訊息 -->
            <div
              v-if="actionError"
              role="alert"
              class="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-700"
            >
              {{ actionError }}
            </div>
          </template>
        </section>
      </div>

      <!-- 底部導覽與執行按鈕 -->
      <footer class="flex items-center justify-between gap-2.5 border-t border-slate-100 bg-slate-50/70 p-4 shrink-0">
        <template v-if="commitSummary">
          <button
            type="button"
            class="w-full min-h-[44px] rounded-xl bg-teal-600 px-4 py-2 text-xs font-bold text-white hover:bg-teal-700"
            @click="handleRequestClose"
          >
            完成並關閉
          </button>
        </template>
        <template v-else>
          <button
            v-if="currentStep > 1"
            type="button"
            data-testid="wizard-prev-step"
            :disabled="isProcessing"
            class="min-h-[44px] rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
            @click="goToPrevStep"
          >
            上一步
          </button>
          <div v-else />

          <div class="flex items-center gap-2">
            <button
              v-if="currentStep < 3"
              type="button"
              data-testid="wizard-next-step"
              :disabled="currentStep === 2 && selectedAccountId === undefined"
              class="min-h-[44px] rounded-xl bg-teal-600 px-5 py-2 text-xs font-bold text-white hover:bg-teal-700 disabled:opacity-50 disabled:cursor-not-allowed"
              @click="goToNextStep"
            >
              下一步
            </button>
            <button
              v-else
              type="button"
              data-testid="btn-commit-import"
              :disabled="!canCommit"
              class="min-h-[44px] rounded-xl bg-teal-600 px-5 py-2 text-xs font-bold text-white hover:bg-teal-700 disabled:opacity-50 disabled:cursor-not-allowed"
              @click="handleCommitImport"
            >
              {{ isProcessing ? '寫入中...' : '確認匯入' }}
            </button>
          </div>
        </template>
      </footer>
    </div>
  </dialog>
</template>

<style>
/* 原生 <dialog> 背景捲動隔離：於 modal 與 ::backdrop 同時設定 overscroll-behavior: contain */
.inv-wizard-dialog:modal {
  overscroll-behavior: contain;
}

.inv-wizard-dialog::backdrop {
  background: rgba(15, 23, 42, 0.55);
  overflow: hidden;
  overscroll-behavior: contain;
}
</style>
