<script setup lang="ts">

import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import SettingsItemManager from './SettingsItemManager.vue';
import BugReportModal from './BugReportModal.vue';
import BackupImportModal from './BackupImportModal.vue';
import {
  AI_INVOICE_MODELS,
  AI_MEDIA_RESOLUTION_OPTIONS,
  AI_THINKING_LEVEL_OPTIONS,
  getSupportedThinkingLevels,
  loadAiInvoiceSettings,
  saveAiInvoiceSettings,
  type AiInvoiceSettings,
} from '@/utils/aiInvoiceSettings';
import {
  getCategories,
  addCategory,
  updateCategory,
  deleteCategory,
  setPreferredCategory,
  getPaymentMethodRecords,
  addPaymentMethod,
  updatePaymentMethod,
  deletePaymentMethod,
  setPreferredPaymentMethod,
  getIncomeSourceRecords,
  addIncomeSource,
  updateIncomeSource,
  deleteIncomeSource,
  setPreferredIncomeSource,
  getRewardSourceRecords,
  addRewardSource,
  updateRewardSource,
  deleteRewardSource,
  setPreferredRewardSource,
  getMerchantRecords,
  addMerchant,
  updateMerchant,
  deleteMerchant,
  togglePreferredMerchant,
  clearAllDatabaseData,
} from './owner';
import { exportBackupData, previewBackupImport, importBackupData } from '@/utils/backup';
import { getTodayDateString } from '@/utils/date';
import { sortByNameNaturally } from '@/utils/sort';
import {
  classifyCloudflareJsonResponse,
  isBrowserOffline,
  CLOUDFLARE_NETWORK_ERROR_MESSAGE,
} from '@/utils/cloudflareApi';
import type {
  CategoryRecord,
  PaymentMethodRecord,
  IncomeSourceRecord,
  RewardSourceRecord,
  MerchantRecord,
  BackupImportPreviewData,
} from '@/types';

const selectedCategoryType = ref<'expense' | 'income'>('expense');
const categoryList = ref<CategoryRecord[]>([]);
const newCategoryName = ref('');
const editingCategoryId = ref<number | null>(null);
const editingCategoryName = ref('');

const effectiveDefaultCategoryId = computed<number | undefined>(() => {
  const preferred = categoryList.value.find((c) => c.isPreferred === true);
  if (preferred?.id !== undefined) return preferred.id;
  return categoryList.value[0]?.id;
});

async function loadCategories() {
  categoryList.value = sortByNameNaturally(await getCategories(selectedCategoryType.value));
}

async function switchCategoryType(type: 'expense' | 'income') {
  selectedCategoryType.value = type;
  editingCategoryId.value = null;
  await loadCategories();
}

async function handleAddCategory() {
  const name = newCategoryName.value.trim();
  if (!name) return;
  try {
    await addCategory({
      name,
      type: selectedCategoryType.value,
      isDefault: false,
    });
    newCategoryName.value = '';
    await loadCategories();
  } catch (err: unknown) {
    alert(err instanceof Error ? err.message : '新增分類失敗');
  }
}

function startEditCategory(cat: CategoryRecord) {
  if (cat.id !== undefined) {
    editingCategoryId.value = cat.id;
    editingCategoryName.value = cat.name;
  }
}

async function handleSaveCategory(id: number) {
  const name = editingCategoryName.value.trim();
  if (!name) return;
  try {
    await updateCategory(id, name);
    editingCategoryId.value = null;
    await loadCategories();
  } catch (err: unknown) {
    alert(err instanceof Error ? err.message : '更新分類失敗');
  }
}

async function handleDeleteCategory(id: number) {
  await deleteCategory(id);
  if (editingCategoryId.value === id) {
    editingCategoryId.value = null;
  }
  await loadCategories();
}

async function handleSetDefaultCategory(id: number) {
  if (effectiveDefaultCategoryId.value === id) return;
  await setPreferredCategory(id);
  await loadCategories();
}

const paymentMethodList = ref<PaymentMethodRecord[]>([]);

async function loadPaymentMethods() {
  paymentMethodList.value = await getPaymentMethodRecords();
}

async function handleAddPaymentMethod(name: string) {
  try {
    await addPaymentMethod(name);
    await loadPaymentMethods();
  } catch (err: unknown) {
    alert(err instanceof Error ? err.message : '新增支付方式失敗');
  }
}

async function handleUpdatePaymentMethod(payload: { id: number; name: string }) {
  try {
    await updatePaymentMethod(payload.id, payload.name);
    await loadPaymentMethods();
  } catch (err: unknown) {
    alert(err instanceof Error ? err.message : '更新支付方式失敗');
  }
}

async function handleDeletePaymentMethod(id: number) {
  await deletePaymentMethod(id);
  await loadPaymentMethods();
}

async function handleSetDefaultPaymentMethod(id: number) {
  await setPreferredPaymentMethod(id);
  await loadPaymentMethods();
}

const incomeSourceList = ref<IncomeSourceRecord[]>([]);

async function loadIncomeSources() {
  incomeSourceList.value = await getIncomeSourceRecords();
}

async function handleAddIncomeSource(name: string) {
  try {
    await addIncomeSource(name);
    await loadIncomeSources();
  } catch (err: unknown) {
    alert(err instanceof Error ? err.message : '新增收入來源失敗');
  }
}

async function handleUpdateIncomeSource(payload: { id: number; name: string }) {
  try {
    await updateIncomeSource(payload.id, payload.name);
    await loadIncomeSources();
  } catch (err: unknown) {
    alert(err instanceof Error ? err.message : '更新收入來源失敗');
  }
}

async function handleDeleteIncomeSource(id: number) {
  await deleteIncomeSource(id);
  await loadIncomeSources();
}

async function handleSetDefaultIncomeSource(id: number) {
  await setPreferredIncomeSource(id);
  await loadIncomeSources();
}

const rewardSourceList = ref<RewardSourceRecord[]>([]);

async function loadRewardSources() {
  rewardSourceList.value = await getRewardSourceRecords();
}

async function handleAddRewardSource(name: string) {
  try {
    await addRewardSource(name);
    await loadRewardSources();
  } catch (err: unknown) {
    alert(err instanceof Error ? err.message : '新增回饋來源失敗');
  }
}

async function handleUpdateRewardSource(payload: { id: number; name: string }) {
  try {
    await updateRewardSource(payload.id, payload.name);
    await loadRewardSources();
  } catch (err: unknown) {
    alert(err instanceof Error ? err.message : '更新回饋來源失敗');
  }
}

async function handleDeleteRewardSource(id: number) {
  await deleteRewardSource(id);
  await loadRewardSources();
}

async function handleSetDefaultRewardSource(id: number) {
  await setPreferredRewardSource(id);
  await loadRewardSources();
}

const merchantList = ref<MerchantRecord[]>([]);

async function loadMerchants() {
  merchantList.value = await getMerchantRecords();
}

async function handleAddMerchant(name: string) {
  try {
    await addMerchant(name);
    await loadMerchants();
  } catch (err: unknown) {
    alert(err instanceof Error ? err.message : '新增店家失敗');
  }
}

async function handleUpdateMerchant(payload: { id: number; name: string }) {
  try {
    await updateMerchant(payload.id, payload.name);
    await loadMerchants();
  } catch (err: unknown) {
    alert(err instanceof Error ? err.message : '更新店家失敗');
  }
}

async function handleDeleteMerchant(id: number) {
  await deleteMerchant(id);
  await loadMerchants();
}

async function handleTogglePreferredMerchant(id: number) {
  await togglePreferredMerchant(id);
  await loadMerchants();
}

const fileInputRef = ref<HTMLInputElement | null>(null);
const backupStatusMessage = ref('');
const isBackupError = ref(false);
const isImportModalOpen = ref(false);
const pendingImportJson = ref('');
const pendingImportFileName = ref('');
const importPreviewData = ref<BackupImportPreviewData | null>(null);
const isImportingBackup = ref(false);
const importModalError = ref('');

async function handleExport() {
  try {
    const jsonString = await exportBackupData();
    const blob = new Blob([jsonString], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const dateStr = getTodayDateString().replace(/-/g, '');
    const filename = `sanddollar-backup-${dateStr}.json`;

    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    backupStatusMessage.value = '備份檔案匯出成功！';
    isBackupError.value = false;
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err) || '未知錯誤';
    backupStatusMessage.value = `匯出失敗：${errorMessage}`;
    isBackupError.value = true;
  }
}

function triggerFileInput() {
  fileInputRef.value?.click();
}

function resetPendingImportState() {
  isImportModalOpen.value = false;
  pendingImportJson.value = '';
  pendingImportFileName.value = '';
  importPreviewData.value = null;
  importModalError.value = '';
}

async function handleFileChange(event: Event) {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = async (e) => {
    try {
      const content = e.target?.result as string;
      const previewResult = await previewBackupImport(content);

      if (previewResult.success && previewResult.preview) {
        pendingImportJson.value = content;
        pendingImportFileName.value = file.name;
        importPreviewData.value = previewResult.preview;
        importModalError.value = '';
        backupStatusMessage.value = '';
        isBackupError.value = false;
        isImportModalOpen.value = true;
      } else {
        resetPendingImportState();
        backupStatusMessage.value = `匯入失敗：${previewResult.error || '資料格式錯誤'}`;
        isBackupError.value = true;
      }
    } catch (err: unknown) {
      resetPendingImportState();
      const errorMessage = err instanceof Error ? err.message : String(err) || '檔案解析異常';
      backupStatusMessage.value = `匯入失敗：${errorMessage}`;
      isBackupError.value = true;
    } finally {
      if (fileInputRef.value) {
        fileInputRef.value.value = '';
      }
    }
  };

  reader.readAsText(file);
}

function handleCancelImport() {
  if (isImportingBackup.value) return;
  resetPendingImportState();
}

async function handleConfirmImport() {
  if (isImportingBackup.value || !pendingImportJson.value) return;

  isImportingBackup.value = true;
  importModalError.value = '';
  try {
    const result = await importBackupData(pendingImportJson.value);

    if (result.success) {
      const totalSkipped =
        result.skippedCount.expenses +
        result.skippedCount.incomes +
        result.skippedCount.rewards +
        result.skippedCount.categories +
        result.skippedCount.paymentMethods +
        result.skippedCount.incomeSources +
        result.skippedCount.rewardSources +
        result.skippedCount.merchants;

      const skippedSuffix = totalSkipped > 0 ? `（已存在略過 ${totalSkipped} 筆）` : '';
      backupStatusMessage.value = `匯入成功！已加入：支出 ${result.importedCount.expenses} 筆、收入 ${result.importedCount.incomes} 筆、回饋 ${result.importedCount.rewards} 筆、分類 ${result.importedCount.categories} 筆、支付方式 ${result.importedCount.paymentMethods} 筆、收入來源 ${result.importedCount.incomeSources} 筆、回饋來源 ${result.importedCount.rewardSources} 筆、店家 ${result.importedCount.merchants} 筆${skippedSuffix}`;
      isBackupError.value = false;
      resetPendingImportState();
      await loadAllData();
    } else {
      importModalError.value = `匯入失敗：${result.error || '資料格式錯誤'}`;
    }
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err) || '寫入資料庫異常';
    importModalError.value = `匯入失敗：${errorMessage}`;
  } finally {
    isImportingBackup.value = false;
  }
}

/** 清除流程狀態：0 為未觸發，1 為第一次確認中，2 為第二次防呆確認中 */
const clearConfirmStep = ref<0 | 1 | 2>(0);
const clearSuccessMessage = ref('');

function handleStartClear() {
  clearConfirmStep.value = 1;
  clearSuccessMessage.value = '';
}

function handleCancelClear() {
  clearConfirmStep.value = 0;
}

function handleConfirmClearStep1() {
  clearConfirmStep.value = 2;
}

async function handleConfirmClearStep2() {
  try {
    await clearAllDatabaseData();
    clearConfirmStep.value = 0;
    clearSuccessMessage.value = '資料清除成功！所有記帳記錄與設定已全數清空。';
    await loadAllData();
  } catch (err: unknown) {
    alert(err instanceof Error ? err.message : '清除資料失敗');
  }
}

const aiSettings = ref<AiInvoiceSettings>(loadAiInvoiceSettings());
const aiSettingsSavedNotice = ref('');
let aiSettingsNoticeTimer: ReturnType<typeof setTimeout> | null = null;

const selectedAiModelOption = computed(() => {
  return (
    AI_INVOICE_MODELS.find((opt) => opt.id === aiSettings.value.model) || AI_INVOICE_MODELS[0]
  );
});

const availableThinkingLevels = computed(() => {
  const supported = new Set(getSupportedThinkingLevels(aiSettings.value.model));
  return AI_THINKING_LEVEL_OPTIONS.filter((opt) => supported.has(opt.value));
});

const selectedThinkingOption = computed(() => {
  return (
    availableThinkingLevels.value.find((opt) => opt.value === aiSettings.value.thinkingLevel) ||
    availableThinkingLevels.value[0]
  );
});

const selectedResolutionOption = computed(() => {
  return (
    AI_MEDIA_RESOLUTION_OPTIONS.find((opt) => opt.value === aiSettings.value.mediaResolution) ||
    AI_MEDIA_RESOLUTION_OPTIONS[1]
  );
});

function showAiSavedFeedback() {
  aiSettingsSavedNotice.value = '已自動儲存';
  if (aiSettingsNoticeTimer) {
    clearTimeout(aiSettingsNoticeTimer);
  }
  aiSettingsNoticeTimer = setTimeout(() => {
    aiSettingsSavedNotice.value = '';
    aiSettingsNoticeTimer = null;
  }, 2000);
}

function handleAiModelChange() {
  aiSettings.value = saveAiInvoiceSettings(aiSettings.value);
  showAiSavedFeedback();
}

function handleAiSettingsChange() {
  aiSettings.value = saveAiInvoiceSettings(aiSettings.value);
  showAiSavedFeedback();
}

/** 是否正在檢查 Cloudflare 授權登入狀態 */
const isCheckingLogout = ref(false);
/** Cloudflare 登出操作提示訊息 */
const cloudflareLogoutMessage = ref('');

/**
 * 動態檢查目前是否已通過 Cloudflare Access 授權；若已授權則導向動態登出端點（不影響本機記帳資料）
 */
async function handleCloudflareLogout() {
  if (isCheckingLogout.value) return;
  cloudflareLogoutMessage.value = '';

  if (isBrowserOffline()) {
    cloudflareLogoutMessage.value = '目前處於離線狀態，無法聯絡 Cloudflare 登出服務。';
    return;
  }

  isCheckingLogout.value = true;
  try {
    const response = await fetch('/api/auth?check=1', {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'manual',
      cache: 'no-store',
    });

    const classified = await classifyCloudflareJsonResponse(response);
    if (classified.kind === 'auth_required') {
      cloudflareLogoutMessage.value = '目前此裝置尚未授權登入 Cloudflare，無需登出。';
      return;
    }

    if (classified.kind !== 'ok') {
      cloudflareLogoutMessage.value = classified.message;
      return;
    }

    const returnTo = `${window.location.pathname}${window.location.search}` || '/';
    window.location.assign(`/api/auth?logout=1&returnTo=${encodeURIComponent(returnTo)}`);
  } catch {
    cloudflareLogoutMessage.value = isBrowserOffline()
      ? '目前處於離線狀態，無法聯絡 Cloudflare 登出服務。'
      : '目前此裝置尚未授權登入 Cloudflare，無需登出。';
  } finally {
    isCheckingLogout.value = false;
  }
}

const isCheckingPlacement = ref(false);
const workerPlacementMessage = ref('');
const workerPlacementWarning = ref(false);

async function handleCheckWorkerPlacement() {
  if (isCheckingPlacement.value) return;
  workerPlacementMessage.value = '';
  workerPlacementWarning.value = false;

  if (isBrowserOffline()) {
    workerPlacementMessage.value = '目前處於離線狀態，無法檢測執行機房。';
    return;
  }

  isCheckingPlacement.value = true;
  try {
    const response = await fetch('/api/auth?check=1&trace=1', {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'manual',
      cache: 'no-store',
    });

    const classified = await classifyCloudflareJsonResponse<{
      authenticated?: boolean;
      colo?: string;
      loc?: string;
      aiGatewayEnabled?: boolean;
    }>(response);
    if (classified.kind === 'auth_required') {
      workerPlacementMessage.value =
        '尚未完成 Cloudflare 認證，請先於發票掃描頁完成認證後再檢測。';
      return;
    }

    if (classified.kind !== 'ok') {
      workerPlacementMessage.value = classified.message;
      return;
    }

    const colo = classified.data.colo?.trim() || '';
    const loc = classified.data.loc?.trim() || '';
    const aiGatewayEnabled = Boolean(classified.data.aiGatewayEnabled);
    const placementHeader = response.headers?.get?.('cf-placement')?.trim() || '';

    const locationText = colo
      ? `${loc ? `${colo}（${loc}）` : colo}${placementHeader ? ` [${placementHeader}]` : ''}`
      : placementHeader || '未知';
    const gatewayText = aiGatewayEnabled ? 'AI Gateway：已啟用' : 'AI Gateway：未啟用';
    const isHkg = /hkg/i.test(colo) || /hkg/i.test(placementHeader);

    workerPlacementWarning.value = !aiGatewayEnabled && isHkg;
    workerPlacementMessage.value = `目前執行機房：${locationText} ｜ ${gatewayText}${
      workerPlacementWarning.value ? '（香港機房可能遭 Gemini API 封鎖）' : ''
    }`;
  } catch {
    workerPlacementMessage.value = isBrowserOffline()
      ? '目前處於離線狀態，無法檢測執行機房。'
      : CLOUDFLARE_NETWORK_ERROR_MESSAGE;
  } finally {
    isCheckingPlacement.value = false;
  }
}

const props = withDefaults(
  defineProps<{
    autoOpenBugReport?: boolean;
  }>(),
  {
    autoOpenBugReport: false,
  }
);

const emit = defineEmits<{
  (e: 'bug-report-handled'): void;
}>();

/** 是否正在檢查 Cloudflare Access 授權狀態 */
const isCheckingBugReportAuth = ref(false);
/** 是否因尚未登入 Cloudflare Access 需引導使用者前往認證 */
const bugReportNeedsAuth = ref(false);
const bugReportStatusMessage = ref('');
const isBugReportModalOpen = ref(false);

/**
 * 點擊「填寫回報表單」時先檢核離線與 Cloudflare Access 授權狀態，通過後再開啟表單
 */
async function handleOpenBugReport() {
  if (isCheckingBugReportAuth.value) return;
  bugReportStatusMessage.value = '';
  bugReportNeedsAuth.value = false;

  if (isBrowserOffline()) {
    bugReportStatusMessage.value = '目前處於離線狀態，無法傳送錯誤回報。';
    return;
  }

  isCheckingBugReportAuth.value = true;
  try {
    const response = await fetch('/api/auth?check=1', {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'manual',
      cache: 'no-store',
    });

    const classified = await classifyCloudflareJsonResponse(response);
    if (classified.kind === 'ok') {
      isBugReportModalOpen.value = true;
      return;
    }

    if (classified.kind === 'auth_required') {
      bugReportNeedsAuth.value = true;
      return;
    }

    bugReportStatusMessage.value = classified.message;
  } catch {
    if (isBrowserOffline()) {
      bugReportStatusMessage.value = CLOUDFLARE_NETWORK_ERROR_MESSAGE;
    } else {
      bugReportNeedsAuth.value = true;
    }
  } finally {
    isCheckingBugReportAuth.value = false;
  }
}

/**
 * 導向 Cloudflare Access 完成認證，並於完成後自動返回設定頁開啟錯誤回報表單
 */
function handleStartBugReportAuth() {
  const params = new URLSearchParams(window.location.search);
  params.set('tab', 'settings');
  params.set('reportBug', '1');
  const returnTo = `${window.location.pathname}?${params.toString()}`;
  window.location.assign(`/api/auth?returnTo=${encodeURIComponent(returnTo)}`);
}

/**
 * 消耗認證導回後自動開啟錯誤回報之意圖（避免重複觸發）
 */
function consumeAutoOpenBugReport() {
  if (!props.autoOpenBugReport || isCheckingBugReportAuth.value || isBugReportModalOpen.value) {
    return;
  }
  emit('bug-report-handled');
  void handleOpenBugReport();
}

async function loadAllData() {
  await Promise.all([
    loadCategories(),
    loadPaymentMethods(),
    loadIncomeSources(),
    loadRewardSources(),
    loadMerchants(),
  ]);
}

watch(
  () => props.autoOpenBugReport,
  (shouldOpen) => {
    if (shouldOpen) {
      consumeAutoOpenBugReport();
    }
  }
);

onMounted(() => {
  loadAllData();
  if (props.autoOpenBugReport) {
    consumeAutoOpenBugReport();
  }
});

onUnmounted(() => {
  if (aiSettingsNoticeTimer) {
    clearTimeout(aiSettingsNoticeTimer);
    aiSettingsNoticeTimer = null;
  }
});
</script>

<template>
  <div id="settings-view" class="settings-container space-y-6 max-w-md mx-auto pb-10">
    <!-- 頂部標題列 -->
    <div class="flex items-center justify-between pb-2 border-b border-slate-200">
      <div>
        <h2 class="text-xl font-bold text-slate-800">設定與資料維護</h2>
        <p class="text-xs text-slate-500 mt-0.5">管理分類、支付方式、來源與備份</p>
      </div>
      <div class="text-2xl">⚙️</div>
    </div>

    <!-- 1. 分類管理區塊 -->
    <section class="bg-white rounded-2xl p-4 shadow-sm border border-slate-100 space-y-4">
      <div class="flex items-center justify-between">
        <h3 class="text-sm font-bold text-slate-700 flex items-center gap-1.5">
          <span>🏷️</span>
          <span>分類管理</span>
        </h3>
        <!-- 支出 / 收入 分類切換標籤 -->
        <div class="flex bg-slate-100 p-0.5 rounded-lg text-xs">
          <button
            id="tab-category-expense"
            type="button"
            class="px-2.5 py-1 rounded-md font-medium transition-colors"
            :class="selectedCategoryType === 'expense' ? 'bg-white text-teal-700 shadow-xs font-bold' : 'text-slate-500 hover:text-slate-700'"
            @click="switchCategoryType('expense')"
          >
            支出分類
          </button>
          <button
            id="tab-category-income"
            type="button"
            class="px-2.5 py-1 rounded-md font-medium transition-colors"
            :class="selectedCategoryType === 'income' ? 'bg-white text-teal-700 shadow-xs font-bold' : 'text-slate-500 hover:text-slate-700'"
            @click="switchCategoryType('income')"
          >
            收入分類
          </button>
        </div>
      </div>

      <!-- 新增分類輸入區 -->
      <div class="flex gap-2">
        <input
          id="input-category-name"
          v-model="newCategoryName"
          type="text"
          :placeholder="selectedCategoryType === 'expense' ? '輸入新支出分類名稱...' : '輸入新收入分類名稱...'"
          class="flex-1 px-3 py-2 text-xs border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-teal-500/20 focus:border-teal-600 bg-slate-50/50"
          @keyup.enter="handleAddCategory"
        />
        <button
          id="btn-add-category"
          type="button"
          class="px-3.5 py-2 bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs rounded-xl shadow-xs transition-colors shrink-0"
          @click="handleAddCategory"
        >
          新增
        </button>
      </div>

      <!-- 分類列表 -->
      <div id="category-list" class="category-list space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
        <div
          v-for="cat in categoryList"
          :key="cat.id"
          class="flex items-center justify-between p-2 rounded-xl bg-slate-50 border border-slate-100 hover:bg-slate-100/70 transition-colors text-xs"
        >
          <!-- 編輯中狀態 -->
          <template v-if="editingCategoryId === cat.id">
            <input
              v-model="editingCategoryName"
              type="text"
              class="input-edit-category flex-1 px-2 py-1 text-xs border border-teal-500 rounded-lg mr-2 bg-white"
              @keyup.enter="handleSaveCategory(cat.id!)"
            />
            <div class="flex gap-1">
              <button
                type="button"
                class="btn-save-category px-2 py-1 bg-teal-600 text-white rounded-lg font-medium text-xs hover:bg-teal-700"
                @click="handleSaveCategory(cat.id!)"
              >
                儲存
              </button>
              <button
                type="button"
                class="px-2 py-1 bg-slate-200 text-slate-600 rounded-lg text-xs hover:bg-slate-300"
                @click="editingCategoryId = null"
              >
                取消
              </button>
            </div>
          </template>

          <!-- 正常瀏覽狀態 -->
          <template v-else>
            <div class="flex items-center gap-1.5">
              <button
                type="button"
                class="btn-default-category px-1.5 py-1 rounded-lg transition-colors text-sm leading-none"
                :class="
                  effectiveDefaultCategoryId === cat.id
                    ? 'text-amber-500 bg-amber-50/70'
                    : 'text-slate-300 hover:text-amber-500 hover:bg-amber-50'
                "
                :title="effectiveDefaultCategoryId === cat.id ? '目前偏好' : '設為偏好'"
                :aria-label="effectiveDefaultCategoryId === cat.id ? '目前偏好' : '設為偏好'"
                :data-is-default="effectiveDefaultCategoryId === cat.id ? 'true' : 'false'"
                @click="handleSetDefaultCategory(cat.id!)"
              >
                {{ effectiveDefaultCategoryId === cat.id ? '★' : '☆' }}
              </button>
              <span class="font-medium text-slate-700">{{ cat.name }}</span>
            </div>
            <div class="flex items-center gap-1">
              <button
                type="button"
                class="btn-edit-category px-2 py-1 text-slate-500 hover:text-teal-700 hover:bg-teal-50 rounded-lg transition-colors"
                @click="startEditCategory(cat)"
              >
                編輯
              </button>
              <button
                type="button"
                class="btn-delete-category px-2 py-1 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors"
                @click="handleDeleteCategory(cat.id!)"
              >
                刪除
              </button>
            </div>
          </template>
        </div>

        <div v-if="categoryList.length === 0" class="text-center py-4 text-xs text-slate-400">
          尚無任何分類記錄
        </div>
      </div>
    </section>

    <!-- 2. 支付方式管理區塊 -->
    <SettingsItemManager
      title="支付方式管理"
      icon="💳"
      placeholder="輸入新支付方式名稱 (如: 街口支付、悠遊卡)..."
      id-prefix="payment-method"
      :items="paymentMethodList"
      empty-text="尚無任何自訂支付方式記錄"
      @add="handleAddPaymentMethod"
      @update="handleUpdatePaymentMethod"
      @delete="handleDeletePaymentMethod"
      @set-default="handleSetDefaultPaymentMethod"
    />

    <!-- 2.5 店家管理區塊（多選常用） -->
    <SettingsItemManager
      title="店家管理"
      icon="🏪"
      placeholder="輸入新店家名稱 (如: 全家便利商店、星巴克)..."
      id-prefix="merchant"
      :items="merchantList"
      :multi-default="true"
      empty-text="尚無任何店家記錄"
      @add="handleAddMerchant"
      @update="handleUpdateMerchant"
      @delete="handleDeleteMerchant"
      @set-default="handleTogglePreferredMerchant"
    />

    <!-- 3. 常用收入來源管理區塊 -->
    <SettingsItemManager
      title="常用收入來源管理"
      icon="💼"
      placeholder="輸入新收入來源名稱 (如: 自由接案、股息)..."
      id-prefix="income-source"
      :items="incomeSourceList"
      empty-text="尚無任何收入來源記錄"
      @add="handleAddIncomeSource"
      @update="handleUpdateIncomeSource"
      @delete="handleDeleteIncomeSource"
      @set-default="handleSetDefaultIncomeSource"
    />

    <!-- 4. 回饋來源管理區塊 -->
    <SettingsItemManager
      title="回饋來源管理"
      icon="🎁"
      placeholder="輸入新回饋來源名稱 (如: LINE POINTS、玉山 Pi 拍錢包)..."
      id-prefix="reward-source"
      :items="rewardSourceList"
      empty-text="尚無任何回饋來源記錄"
      @add="handleAddRewardSource"
      @update="handleUpdateRewardSource"
      @delete="handleDeleteRewardSource"
      @set-default="handleSetDefaultRewardSource"
    />

    <!-- 4.5 紙本發票 AI 辨識設定 -->
    <section
      data-testid="ai-invoice-settings-section"
      class="bg-white rounded-2xl p-4 shadow-sm border border-slate-100 space-y-3.5"
    >
      <div class="flex items-start justify-between gap-2">
        <div class="flex items-center gap-2">
          <span class="text-base">🤖</span>
          <div>
            <h3 class="text-sm font-bold text-slate-700">紙本發票 AI 辨識設定</h3>
            <p class="text-xs text-slate-500">
              調整 Gemini 模型、思考層級與圖片解析度以平衡速度與準確率（變更立即套用）
            </p>
          </div>
        </div>
        <span
          v-if="aiSettingsSavedNotice"
          data-testid="ai-settings-saved-notice"
          class="text-[11px] font-semibold text-teal-600 shrink-0"
        >
          ✓ {{ aiSettingsSavedNotice }}
        </span>
      </div>

      <div class="space-y-3 pt-1">
        <!-- 模型選擇 -->
        <div class="space-y-1">
          <label
            for="ai-invoice-model-select"
            class="block text-xs font-semibold text-slate-600"
          >
            AI 模型
          </label>
          <select
            id="ai-invoice-model-select"
            v-model="aiSettings.model"
            class="w-full px-3 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
            @change="handleAiModelChange"
          >
            <option v-for="opt in AI_INVOICE_MODELS" :key="opt.id" :value="opt.id">
              {{ opt.label }}
            </option>
          </select>
          <p class="text-[11px] text-slate-500 leading-relaxed">
            {{ selectedAiModelOption.description }}
          </p>
        </div>

        <!-- 思考層級選擇 -->
        <div class="space-y-1">
          <label
            for="ai-invoice-thinking-select"
            class="block text-xs font-semibold text-slate-600"
          >
            思考層級（Thinking Level）
          </label>
          <select
            id="ai-invoice-thinking-select"
            v-model="aiSettings.thinkingLevel"
            class="w-full px-3 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
            @change="handleAiSettingsChange"
          >
            <option v-for="opt in availableThinkingLevels" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
          <p class="text-[11px] text-slate-500 leading-relaxed">
            {{ selectedThinkingOption?.description }}
          </p>
        </div>

        <!-- 圖片解析度選擇 -->
        <div class="space-y-1">
          <label
            for="ai-invoice-resolution-select"
            class="block text-xs font-semibold text-slate-600"
          >
            圖片輸入解析度（Media Resolution）
          </label>
          <select
            id="ai-invoice-resolution-select"
            v-model="aiSettings.mediaResolution"
            class="w-full px-3 py-2 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
            @change="handleAiSettingsChange"
          >
            <option v-for="opt in AI_MEDIA_RESOLUTION_OPTIONS" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
          <p class="text-[11px] text-slate-500 leading-relaxed">
            {{ selectedResolutionOption?.description }}
          </p>
        </div>
      </div>

      <div class="pt-3 border-t border-slate-100 space-y-2">
        <div class="flex items-center justify-between gap-2">
          <p class="text-[11px] text-slate-500 leading-relaxed">
            檢測目前連線的 Cloudflare Worker 執行機房（需先完成認證）。
          </p>
          <button
            id="btn-check-worker-placement"
            data-testid="btn-check-worker-placement"
            type="button"
            :disabled="isCheckingPlacement"
            class="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold text-xs rounded-xl transition-colors shrink-0 disabled:opacity-50"
            @click="handleCheckWorkerPlacement"
          >
            {{ isCheckingPlacement ? '檢測中...' : '檢測執行機房' }}
          </button>
        </div>
        <p
          v-if="workerPlacementMessage"
          data-testid="worker-placement-status"
          class="text-[11px] font-medium"
          :class="workerPlacementWarning ? 'text-amber-700' : 'text-teal-700'"
        >
          {{ workerPlacementMessage }}
        </p>
      </div>

      <!-- Cloudflare Access 授權管理（僅清除授權 Cookie，不動本機記帳資料） -->
      <div class="pt-3 border-t border-slate-100 space-y-2">
        <div class="flex items-center justify-between gap-2">
          <p class="text-[11px] text-slate-500 leading-relaxed">
            登出僅清除 Cloudflare AI 授權 Cookie，不會影響本機記帳與設定資料。
          </p>
          <button
            id="btn-cloudflare-logout"
            type="button"
            :disabled="isCheckingLogout"
            class="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold text-xs rounded-xl transition-colors shrink-0 disabled:opacity-50"
            @click="handleCloudflareLogout"
          >
            {{ isCheckingLogout ? '檢查授權狀態中...' : '登出 Cloudflare 授權' }}
          </button>
        </div>
        <p
          v-if="cloudflareLogoutMessage"
          data-testid="cloudflare-logout-message"
          class="text-[11px] text-slate-600 font-medium"
        >
          {{ cloudflareLogoutMessage }}
        </p>
      </div>
    </section>

    <!-- 5. 本地資料備份與還原 -->
    <section class="bg-white rounded-2xl p-4 shadow-sm border border-slate-100 space-y-4">
      <div class="flex items-center gap-2">
        <span class="text-base">💾</span>
        <div>
          <h3 class="text-sm font-bold text-slate-700">資料備份與還原</h3>
          <p class="text-xs text-slate-500">
            將記帳與各項設定匯出為 JSON，或由本機檔案合併匯入（保留既有資料）
          </p>
        </div>
      </div>

      <div class="grid grid-cols-2 gap-3 pt-1">
        <!-- 匯出按鈕 -->
        <button
          id="btn-export-backup"
          type="button"
          class="py-2.5 px-3 bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs rounded-xl shadow-xs transition-colors flex items-center justify-center gap-1.5"
          @click="handleExport"
        >
          <span>📥</span>
          <span>匯出備份 (JSON)</span>
        </button>

        <!-- 匯入備份按鈕（合併預覽確認） -->
        <button
          id="btn-restore-backup"
          type="button"
          class="py-2.5 px-3 bg-slate-800 hover:bg-slate-900 text-white font-bold text-xs rounded-xl shadow-xs transition-colors flex items-center justify-center gap-1.5"
          @click="triggerFileInput"
        >
          <span>📂</span>
          <span>匯入備份 (JSON)</span>
        </button>

        <!-- 隱藏檔案選取器 -->
        <input
          id="backup-file-input"
          ref="fileInputRef"
          type="file"
          accept=".json,application/json"
          class="hidden"
          @change="handleFileChange"
        />
      </div>

      <!-- 備份狀態提示 -->
      <div
        v-if="backupStatusMessage"
        id="backup-status-message"
        class="p-3 rounded-xl text-xs font-medium border"
        :class="isBackupError ? 'bg-rose-50 text-rose-700 border-rose-200' : 'bg-teal-50 text-teal-800 border-teal-200'"
      >
        {{ backupStatusMessage }}
      </div>
    </section>

    <!-- 5.5 問題與錯誤回報 -->
    <section
      data-testid="bug-report-section"
      class="bg-white rounded-2xl p-4 shadow-sm border border-slate-100 space-y-3"
    >
      <div class="flex items-center gap-2">
        <span class="text-base">🐛</span>
        <div>
          <h3 class="text-sm font-bold text-slate-700">問題與錯誤回報</h3>
          <p class="text-xs text-slate-500">
            遇到異常狀況或有功能建議？可直接填寫回報表單送出追蹤
          </p>
        </div>
      </div>

      <button
        id="btn-open-bug-report"
        type="button"
        :disabled="isCheckingBugReportAuth"
        class="w-full py-2.5 px-3 bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs rounded-xl shadow-xs transition-colors flex items-center justify-center gap-1.5 disabled:opacity-60"
        @click="handleOpenBugReport"
      >
        <span>📝</span>
        <span>{{ isCheckingBugReportAuth ? '檢查授權狀態中...' : '填寫回報表單' }}</span>
      </button>

      <!-- 離線或異常狀態提示 -->
      <div
        v-if="bugReportStatusMessage"
        data-testid="bug-report-status-message"
        class="p-3 rounded-xl text-xs font-medium bg-rose-50 text-rose-700 border border-rose-200"
      >
        {{ bugReportStatusMessage }}
      </div>

      <!-- 前置 Cloudflare Access 認證引導卡片 -->
      <div
        v-if="bugReportNeedsAuth"
        data-testid="bug-report-auth-prompt"
        class="p-3.5 bg-teal-50 border border-teal-200 rounded-xl space-y-2.5 text-center"
      >
        <p class="text-xs font-semibold text-teal-900">
          送出錯誤回報前需先完成 Cloudflare 認證
        </p>
        <p class="text-[11px] text-teal-700 leading-relaxed">
          登入驗證完成後將自動導回此頁面並開啟表單，確保系統不受垃圾訊息干擾。
        </p>
        <button
          id="btn-bug-report-auth"
          type="button"
          class="w-full py-2.5 px-4 bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs rounded-xl shadow-xs transition-colors"
          @click="handleStartBugReportAuth"
        >
          前往 Cloudflare 認證
        </button>
      </div>
    </section>

    <!-- 6. 危險區域：清除所有資料 (二次同意) -->
    <section class="bg-rose-50/40 rounded-2xl p-4 border border-rose-100 space-y-3">
      <div class="flex items-center gap-2 text-rose-700">
        <span class="text-base">⚠️</span>
        <h3 class="text-sm font-bold">危險區域</h3>
      </div>
      <p class="text-xs text-rose-600/80 leading-relaxed">
        清空目前瀏覽器中本機 IndexedDB 的所有支出、收入、回饋記錄與所有自訂分類設定。
      </p>

      <!-- 觸發按鈕（未進入確認階段時顯示） -->
      <div v-if="clearConfirmStep === 0">
        <button
          id="btn-clear-all-data"
          type="button"
          class="w-full py-2.5 bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs rounded-xl shadow-xs transition-colors flex items-center justify-center gap-1.5"
          @click="handleStartClear"
        >
          <span>🗑️</span>
          <span>清除所有資料</span>
        </button>
      </div>

      <!-- 第一次確認區塊 -->
      <div v-else-if="clearConfirmStep === 1" class="bg-white p-3.5 rounded-xl border border-rose-200 space-y-3 shadow-xs">
        <div class="text-xs font-bold text-rose-800 flex items-center gap-1">
          <span>⚠️ 第一次確認：</span>
          <span>您確定要清除所有資料嗎？</span>
        </div>
        <p class="text-xs text-slate-500">
          此動作將清空所有記帳記錄與設定，若未備份資料將無法找回。
        </p>
        <div class="flex gap-2">
          <button
            id="btn-confirm-clear-1"
            type="button"
            class="flex-1 py-2 bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs rounded-lg transition-colors"
            @click="handleConfirmClearStep1"
          >
            確定繼續
          </button>
          <button
            id="btn-cancel-clear-1"
            type="button"
            class="flex-1 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-lg transition-colors"
            @click="handleCancelClear"
          >
            取消
          </button>
        </div>
      </div>

      <!-- 第二次防呆警示確認區塊 -->
      <div v-else-if="clearConfirmStep === 2" class="bg-rose-100/70 p-3.5 rounded-xl border border-rose-300 space-y-3 shadow-xs">
        <div class="text-xs font-bold text-rose-900 flex items-center gap-1">
          <span>🚨 極度危險警告：</span>
          <span>此操作完全無法復原！</span>
        </div>
        <p class="text-xs text-rose-800 font-medium leading-relaxed">
          請再次確認：所有本機資料（支出、收入、回饋、自訂分類與支付方式）將立刻被永久刪除！
        </p>
        <div class="flex gap-2">
          <button
            id="btn-confirm-clear-2"
            type="button"
            class="flex-1 py-2 bg-rose-700 hover:bg-rose-800 text-white font-bold text-xs rounded-lg shadow-xs transition-colors"
            @click="handleConfirmClearStep2"
          >
            我完全了解風險，確認清除
          </button>
          <button
            id="btn-cancel-clear-2"
            type="button"
            class="flex-1 py-2 bg-white hover:bg-slate-100 text-slate-700 font-bold text-xs rounded-lg border border-slate-200 transition-colors"
            @click="handleCancelClear"
          >
            取消
          </button>
        </div>
      </div>

      <!-- 清除成功訊息提示 -->
      <div
        v-if="clearSuccessMessage"
        id="clear-success-message"
        class="text-teal-700 bg-teal-50 border border-teal-200 font-bold text-xs p-3 rounded-xl flex items-center gap-1.5"
      >
        <span>✅</span>
        <span>{{ clearSuccessMessage }}</span>
      </div>
    </section>

    <!-- 錯誤回報彈出表單 -->
    <BugReportModal
      :is-open="isBugReportModalOpen"
      @close="isBugReportModalOpen = false"
    />

    <!-- 備份合併匯入預覽確認視窗 -->
    <BackupImportModal
      :is-open="isImportModalOpen"
      :file-name="pendingImportFileName"
      :preview="importPreviewData"
      :is-importing="isImportingBackup"
      :error-message="importModalError"
      @confirm="handleConfirmImport"
      @cancel="handleCancelImport"
    />
  </div>
</template>
