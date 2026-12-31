<script setup lang="ts">
import { ref, onMounted, watch, defineAsyncComponent } from 'vue';
import {
  ChevronRight,
  ChevronLeft,
  Trash2,
  Plus,
  Download,
  Upload,
  Bug,
  Pencil,
  Check,
  X,
  Star,
  LogOut,
  FileSpreadsheet,
  RotateCcw,
} from 'lucide-vue-next';
import {
  AI_INVOICE_MODELS,
  AI_MEDIA_RESOLUTION_OPTIONS,
  getSupportedThinkingLevels,
  loadAiInvoiceSettings,
  saveAiInvoiceSettings,
  type AiInvoiceSettings,
} from '@/utils/aiInvoiceSettings';
import { classifyCloudflareJsonResponse, isBrowserOffline } from '@/utils/cloudflareApi';
import { SymbolSearchInput, type SymbolSearchSelectPayload } from '@/features/investment-market';
import type {
  CategoryRecord,
  CategoryType,
  IncomeSourceRecord,
  MerchantRecord,
  PaymentMethodRecord,
} from '@/types';
import type { InvestmentAccount, InvestmentSymbolRecord } from '@/types/investment';
import {
  loadSettingsCategories,
  createSettingsCategory,
  renameSettingsCategory,
  preferSettingsCategory,
  removeSettingsCategory,
  loadSettingsPaymentMethods,
  createSettingsPaymentMethod,
  renameSettingsPaymentMethod,
  preferSettingsPaymentMethod,
  removeSettingsPaymentMethod,
  loadSettingsIncomeSources,
  createSettingsIncomeSource,
  renameSettingsIncomeSource,
  preferSettingsIncomeSource,
  removeSettingsIncomeSource,
  loadSettingsMerchants,
  createSettingsMerchant,
  renameSettingsMerchant,
  toggleSettingsPreferredMerchant,
  removeSettingsMerchant,
  loadSettingsSymbols,
  createSettingsSymbol,
  removeSettingsSymbol,
  useInvestmentPreferences,
} from './settingsOwner';
import {
  BASE_CURRENCY_CODE,
  getCurrencyLabelFromList,
  type UnifiedAccount,
  type UnifiedAccountKind,
  type UnifiedBackupPreview,
  type UnifiedCurrency,
  type UnifiedRepository,
} from './types';

const BugReportModal = defineAsyncComponent(() =>
  import('@/features/daily-settings').then((m) => m.BugReportModal),
);
const InvestmentImportWizardModal = defineAsyncComponent(() =>
  import('@/features/investment-import').then((m) => m.InvestmentImportWizardModal),
);

type SettingsSection =
  | 'menu'
  | 'accounts'
  | 'currencies'
  | 'categories'
  | 'symbols'
  | 'backup'
  | 'invoice'
  | 'feedback'
  | 'auth'
  | 'clear';

const props = defineProps<{
  accounts: UnifiedAccount[];
  currencies: UnifiedCurrency[];
  repository: UnifiedRepository;
  autoOpenBugReport: boolean;
}>();

const emit = defineEmits<{
  (e: 'changed'): void;
  (e: 'bugReportHandled'): void;
}>();

const activeSection = ref<SettingsSection>(props.autoOpenBugReport ? 'feedback' : 'menu');
const showBugReport = ref(props.autoOpenBugReport);
const showImportWizard = ref(false);

const {
  pnlScheme,
  setPnlScheme,
  getCustomSymbolAlias,
  setSymbolAlias,
  clearSymbolAlias,
} = useInvestmentPreferences();

const newAccName = ref('');
const newAccKind = ref<UnifiedAccountKind>('daily');
const newAccCurrency = ref(BASE_CURRENCY_CODE);
const newAccInitialBalance = ref<number | string>(0);
const newAccInitialDate = ref(new Date().toISOString().slice(0, 10));
const newAccNote = ref('');

const editingAccountId = ref<string | null>(null);
const editAccName = ref('');
const editAccInitialBalance = ref<number | string>(0);
const editAccInitialDate = ref('');
const editAccNote = ref('');

const newCurrencyCode = ref('');
const newCurrencyLabel = ref('');
const newCurrencySymbol = ref('');

const categoryType = ref<CategoryType>('expense');
const categories = ref<CategoryRecord[]>([]);
const newCategoryName = ref('');
const editingCatId = ref<number | null>(null);
const editingCatName = ref('');

const paymentMethods = ref<PaymentMethodRecord[]>([]);
const newPaymentName = ref('');
const editingPmId = ref<number | null>(null);
const editingPmName = ref('');

const merchants = ref<MerchantRecord[]>([]);
const newMerchantName = ref('');
const editingMerchantId = ref<number | null>(null);
const editingMerchantName = ref('');

const incomeSources = ref<IncomeSourceRecord[]>([]);
const newIncomeSourceName = ref('');
const editingSourceId = ref<number | null>(null);
const editingSourceName = ref('');

const symbols = ref<InvestmentSymbolRecord[]>([]);
const legacyAccounts = ref<InvestmentAccount[]>([]);
const symbolSearchQuery = ref('');
const symbolSearchAssetName = ref('');
const editingAliasSymbol = ref<string | null>(null);
const aliasDraft = ref('');
const aliasRefreshKey = ref(0);

const aiSettings = ref<AiInvoiceSettings>(loadAiInvoiceSettings());
const isCheckingLogout = ref(false);
const cloudflareLogoutMsg = ref('');

const statusMsg = ref('');
const errorMsg = ref('');
const clearStep = ref<0 | 1 | 2>(0);
const importFileRef = ref<HTMLInputElement | null>(null);
const backupPreview = ref<UnifiedBackupPreview | null>(null);

watch(
  () => props.currencies,
  (list) => {
    if (!list.some((c) => c.code === newAccCurrency.value)) {
      newAccCurrency.value = list[0]?.code ?? BASE_CURRENCY_CODE;
    }
  },
  { immediate: true },
);

watch(
  () => props.accounts,
  () => {
    void loadSubData();
  },
);

function clearFeedback(): void {
  statusMsg.value = '';
  errorMsg.value = '';
}

async function loadSubData(): Promise<void> {
  const [cats, pms, merchList, srcList, symData] = await Promise.all([
    loadSettingsCategories(categoryType.value),
    loadSettingsPaymentMethods(),
    loadSettingsMerchants(),
    loadSettingsIncomeSources(),
    loadSettingsSymbols(),
  ]);
  categories.value = cats;
  paymentMethods.value = pms;
  merchants.value = merchList;
  incomeSources.value = srcList;
  symbols.value = symData.symbols;
  legacyAccounts.value = symData.legacyAccounts;
}

onMounted(() => {
  void loadSubData();
});

async function handleCreateAccount(): Promise<void> {
  clearFeedback();
  const name = newAccName.value.trim();
  if (!name) return;
  await props.repository.createAccount({
    name,
    kind: newAccKind.value,
    currency: newAccCurrency.value,
    initialBalance: Number(newAccInitialBalance.value) || 0,
    initialDate: newAccInitialDate.value || new Date().toISOString().slice(0, 10),
    note: newAccNote.value.trim() || undefined,
  });
  newAccName.value = '';
  newAccInitialBalance.value = 0;
  newAccNote.value = '';
  statusMsg.value = '已新增帳戶';
  emit('changed');
}

function startEditAccount(acc: UnifiedAccount): void {
  clearFeedback();
  editingAccountId.value = acc.id;
  editAccName.value = acc.name;
  editAccInitialBalance.value = acc.initialBalance;
  editAccInitialDate.value = acc.initialDate;
  editAccNote.value = acc.note ?? '';
}

async function handleSaveAccountEdit(): Promise<void> {
  if (!editingAccountId.value || !editAccName.value.trim()) return;
  clearFeedback();
  await props.repository.updateAccount({
    id: editingAccountId.value,
    name: editAccName.value.trim(),
    initialBalance: Number(editAccInitialBalance.value) || 0,
    initialDate: editAccInitialDate.value || new Date().toISOString().slice(0, 10),
    note: editAccNote.value.trim() || undefined,
  });
  editingAccountId.value = null;
  statusMsg.value = '已更新帳戶';
  emit('changed');
}

async function handleDeleteAccount(id: string): Promise<void> {
  clearFeedback();
  const res = await props.repository.deleteAccount(id);
  if (!res.ok) {
    errorMsg.value = res.error ?? '無法刪除帳戶';
    return;
  }
  statusMsg.value = '已刪除帳戶';
  emit('changed');
}

async function handleSaveCurrency(): Promise<void> {
  clearFeedback();
  const code = newCurrencyCode.value.trim().toUpperCase();
  const label = newCurrencyLabel.value.trim();
  const symbol = newCurrencySymbol.value.trim();
  if (!code || !label) {
    errorMsg.value = '請輸入幣別代號與名稱';
    return;
  }
  await props.repository.saveCurrency({
    code,
    label,
    symbol: symbol || `${code} `,
  });
  newCurrencyCode.value = '';
  newCurrencyLabel.value = '';
  newCurrencySymbol.value = '';
  statusMsg.value = '已儲存幣別';
  emit('changed');
}

function startEditCurrency(cur: UnifiedCurrency): void {
  newCurrencyCode.value = cur.code;
  newCurrencyLabel.value = cur.label;
  newCurrencySymbol.value = cur.symbol;
}

async function handleDeleteCurrency(code: string): Promise<void> {
  clearFeedback();
  if (code === BASE_CURRENCY_CODE) return;
  if (props.accounts.some((a) => a.currency === code)) {
    errorMsg.value = '此幣別仍有帳戶使用中';
    return;
  }
  await props.repository.deleteCurrency(code);
  statusMsg.value = '已刪除幣別';
  emit('changed');
}

let categoryLoadSeq = 0;

async function handleSwitchCategoryType(type: CategoryType): Promise<void> {
  clearFeedback();
  categoryType.value = type;
  editingCatId.value = null;
  const seq = ++categoryLoadSeq;
  const loaded = await loadSettingsCategories(type);
  if (seq === categoryLoadSeq && categoryType.value === type) {
    categories.value = loaded;
  }
}

async function handleAddCategory(): Promise<void> {
  const name = newCategoryName.value.trim();
  if (!name) return;
  clearFeedback();
  try {
    await createSettingsCategory(name, categoryType.value);
    newCategoryName.value = '';
    categories.value = await loadSettingsCategories(categoryType.value);
    emit('changed');
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '新增分類失敗';
  }
}

async function handleSaveCategoryRename(id: number): Promise<void> {
  const name = editingCatName.value.trim();
  if (!name) return;
  clearFeedback();
  try {
    await renameSettingsCategory(id, name);
    editingCatId.value = null;
    categories.value = await loadSettingsCategories(categoryType.value);
    emit('changed');
  } catch (err) {
    errorMsg.value = err instanceof Error ? err.message : '更新分類失敗';
  }
}

async function handlePreferCategory(id?: number): Promise<void> {
  if (id === undefined) return;
  clearFeedback();
  await preferSettingsCategory(id);
  categories.value = await loadSettingsCategories(categoryType.value);
  emit('changed');
}

async function handleRemoveCategory(id?: number): Promise<void> {
  if (id === undefined) return;
  clearFeedback();
  await removeSettingsCategory(id);
  categories.value = await loadSettingsCategories(categoryType.value);
  emit('changed');
}

async function handleAddPayment(): Promise<void> {
  if (!newPaymentName.value.trim()) return;
  await createSettingsPaymentMethod(newPaymentName.value.trim());
  newPaymentName.value = '';
  paymentMethods.value = await loadSettingsPaymentMethods();
}

async function handleSavePaymentRename(id: number): Promise<void> {
  if (!editingPmName.value.trim()) return;
  await renameSettingsPaymentMethod(id, editingPmName.value.trim());
  editingPmId.value = null;
  paymentMethods.value = await loadSettingsPaymentMethods();
}

async function handlePreferPayment(id?: number): Promise<void> {
  if (id === undefined) return;
  await preferSettingsPaymentMethod(id);
  paymentMethods.value = await loadSettingsPaymentMethods();
}

async function handleRemovePayment(id?: number): Promise<void> {
  if (id === undefined) return;
  await removeSettingsPaymentMethod(id);
  paymentMethods.value = await loadSettingsPaymentMethods();
}

async function handleAddMerchant(): Promise<void> {
  if (!newMerchantName.value.trim()) return;
  await createSettingsMerchant(newMerchantName.value.trim());
  newMerchantName.value = '';
  merchants.value = await loadSettingsMerchants();
}

async function handleSaveMerchantRename(id: number): Promise<void> {
  if (!editingMerchantName.value.trim()) return;
  await renameSettingsMerchant(id, editingMerchantName.value.trim());
  editingMerchantId.value = null;
  merchants.value = await loadSettingsMerchants();
}

async function handleTogglePreferMerchant(id?: number): Promise<void> {
  if (id === undefined) return;
  await toggleSettingsPreferredMerchant(id);
  merchants.value = await loadSettingsMerchants();
}

async function handleRemoveMerchant(id?: number): Promise<void> {
  if (id === undefined) return;
  await removeSettingsMerchant(id);
  merchants.value = await loadSettingsMerchants();
}

async function handleAddIncomeSource(): Promise<void> {
  if (!newIncomeSourceName.value.trim()) return;
  await createSettingsIncomeSource(newIncomeSourceName.value.trim());
  newIncomeSourceName.value = '';
  incomeSources.value = await loadSettingsIncomeSources();
}

async function handleSaveSourceRename(id: number): Promise<void> {
  if (!editingSourceName.value.trim()) return;
  await renameSettingsIncomeSource(id, editingSourceName.value.trim());
  editingSourceId.value = null;
  incomeSources.value = await loadSettingsIncomeSources();
}

async function handlePreferSource(id?: number): Promise<void> {
  if (id === undefined) return;
  await preferSettingsIncomeSource(id);
  incomeSources.value = await loadSettingsIncomeSources();
}

async function handleRemoveIncomeSource(id?: number): Promise<void> {
  if (id === undefined) return;
  await removeSettingsIncomeSource(id);
  incomeSources.value = await loadSettingsIncomeSources();
}

function handleSymbolSelect(payload: SymbolSearchSelectPayload): void {
  symbolSearchQuery.value = payload.symbol;
  symbolSearchAssetName.value = payload.assetName;
}

async function handleAddSymbol(): Promise<void> {
  clearFeedback();
  const sym = symbolSearchQuery.value.trim().toUpperCase();
  if (!sym) return;
  await createSettingsSymbol(sym, symbolSearchAssetName.value.trim() || undefined);
  symbolSearchQuery.value = '';
  symbolSearchAssetName.value = '';
  const res = await loadSettingsSymbols();
  symbols.value = res.symbols;
  statusMsg.value = '已新增標的';
}

async function handleRemoveSymbol(id?: number): Promise<void> {
  if (id === undefined) return;
  await removeSettingsSymbol(id);
  const res = await loadSettingsSymbols();
  symbols.value = res.symbols;
}

function startEditAlias(symbol: string): void {
  editingAliasSymbol.value = symbol;
  aliasDraft.value = getCustomSymbolAlias(symbol);
}

function handleSaveAlias(symbol: string): void {
  const val = aliasDraft.value.trim();
  if (val) {
    setSymbolAlias(symbol, val);
  } else {
    clearSymbolAlias(symbol);
  }
  editingAliasSymbol.value = null;
  aliasRefreshKey.value += 1;
}

function handleResetAlias(symbol: string): void {
  clearSymbolAlias(symbol);
  editingAliasSymbol.value = null;
  aliasRefreshKey.value += 1;
}

function getAliasLabel(symbol: string): string {
  void aliasRefreshKey.value;
  return getCustomSymbolAlias(symbol);
}

function handleSaveAi(): void {
  saveAiInvoiceSettings(aiSettings.value);
  statusMsg.value = '已儲存';
}

async function handleCloudflareLogout(): Promise<void> {
  if (isCheckingLogout.value) return;
  cloudflareLogoutMsg.value = '';
  if (isBrowserOffline()) {
    cloudflareLogoutMsg.value = '目前處於離線狀態，無法聯絡 Cloudflare 登出服務。';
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
      cloudflareLogoutMsg.value = '目前此裝置尚未授權登入 Cloudflare，無需登出。';
      return;
    }
    if (classified.kind !== 'ok') {
      cloudflareLogoutMsg.value = classified.message;
      return;
    }
    const returnTo = `${window.location.pathname}${window.location.search}` || '/';
    window.location.assign(`/api/auth?logout=1&returnTo=${encodeURIComponent(returnTo)}`);
  } catch {
    cloudflareLogoutMsg.value = isBrowserOffline()
      ? '目前處於離線狀態，無法聯絡 Cloudflare 登出服務。'
      : '目前此裝置尚未授權登入 Cloudflare，無需登出。';
  } finally {
    isCheckingLogout.value = false;
  }
}

function triggerDownload(content: string, filename: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

async function handleExportBackup(): Promise<void> {
  clearFeedback();
  const json = await props.repository.exportUnifiedBackup();
  triggerDownload(json, `sanddollar-backup-${new Date().toISOString().slice(0, 10)}.json`, 'application/json');
  statusMsg.value = '已匯出備份';
}

async function handleSelectImportFile(event: Event): Promise<void> {
  clearFeedback();
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    backupPreview.value = await props.repository.previewUnifiedBackup(text);
  } catch {
    errorMsg.value = '備份格式錯誤';
  } finally {
    input.value = '';
  }
}

async function handleConfirmImportBackup(): Promise<void> {
  if (!backupPreview.value) return;
  clearFeedback();
  try {
    const res = await props.repository.importUnifiedBackup(backupPreview.value.rawText);
    backupPreview.value = null;
    statusMsg.value = `已匯入 ${res.addedAccounts} 帳戶、${res.addedTransactions} 筆紀錄`;
    emit('changed');
  } catch {
    errorMsg.value = '匯入失敗';
  }
}

async function handleExportTransactionsCsv(): Promise<void> {
  clearFeedback();
  const csv = await props.repository.exportTransactionsCsv();
  triggerDownload(csv, `sanddollar-transactions-${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv;charset=utf-8');
  statusMsg.value = '已匯出明細';
}

async function handleExportRealizedPnlCsv(): Promise<void> {
  clearFeedback();
  const csv = await props.repository.exportRealizedPnlCsv();
  triggerDownload(csv, `sanddollar-realized-pnl-${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv;charset=utf-8');
  statusMsg.value = '已匯出損益';
}

async function handleConfirmClear(): Promise<void> {
  clearFeedback();
  await props.repository.clearAllData();
  clearStep.value = 0;
  statusMsg.value = '已清除所有資料';
  await loadSubData();
  emit('changed');
}

const sections: ReadonlyArray<{ key: SettingsSection; label: string }> = [
  { key: 'accounts', label: '帳戶管理' },
  { key: 'currencies', label: '幣別管理' },
  { key: 'categories', label: '分類與項目' },
  { key: 'symbols', label: '標的管理' },
  { key: 'invoice', label: '發票模型' },
  { key: 'auth', label: 'Cloudflare 授權' },
  { key: 'feedback', label: '問題回報' },
  { key: 'backup', label: '備份與匯入' },
];
</script>

<template>
  <div class="space-y-4">
    <div
      v-if="statusMsg"
      class="rounded-lg bg-primary-50 px-3 py-2 text-xs font-semibold text-primary-700"
    >
      {{ statusMsg }}
    </div>
    <div
      v-if="errorMsg"
      class="rounded-lg bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700"
    >
      {{ errorMsg }}
    </div>

    <div v-if="activeSection === 'menu'" class="space-y-4" aria-label="設定選單">
      <div class="divide-y divide-sand-border border border-sand-border bg-white rounded-xl overflow-hidden">
        <button
          v-for="sec in sections"
          :key="sec.key"
          type="button"
          class="w-full px-4 py-3.5 flex items-center justify-between text-left hover:bg-sand-bg"
          @click="activeSection = sec.key; clearFeedback();"
        >
          <span class="text-sm font-semibold text-sand-ink">
            {{ sec.label }}
          </span>
          <ChevronRight class="w-4 h-4 text-sand-muted" />
        </button>
      </div>

      <div class="bg-white border border-rose-200 rounded-xl overflow-hidden">
        <button
          type="button"
          class="w-full px-4 py-3.5 flex items-center justify-between text-left hover:bg-rose-50 transition-colors"
          @click="activeSection = 'clear'; clearFeedback();"
        >
          <span class="text-sm font-bold text-rose-600">清除資料</span>
          <ChevronRight class="w-4 h-4 text-rose-400" />
        </button>
      </div>
    </div>

    <template v-else>
      <button
        type="button"
        class="inline-flex items-center gap-1 text-xs font-bold text-primary-600"
        @click="activeSection = 'menu'; clearStep = 0; editingAccountId = null; clearFeedback();"
      >
        <ChevronLeft class="w-4 h-4" /> 返回設定
      </button>

      <div v-if="activeSection === 'accounts'" class="space-y-3">
        <div class="bg-white border border-sand-border rounded-xl p-3 space-y-2.5">
          <div class="grid grid-cols-2 gap-2">
            <select
              v-model="newAccKind"
              aria-label="類型"
              class="rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            >
              <option value="daily">日常</option>
              <option value="investment">投資</option>
            </select>
            <select
              v-model="newAccCurrency"
              aria-label="幣別"
              class="rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            >
              <option v-for="c in currencies" :key="c.code" :value="c.code">
                {{ c.label }} ({{ c.code }})
              </option>
            </select>
          </div>
          <div class="grid grid-cols-2 gap-2">
            <input
              v-model.number="newAccInitialBalance"
              type="number"
              step="any"
              aria-label="起始餘額"
              placeholder="起始餘額"
              class="rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold tabular-nums"
            />
            <input
              v-model="newAccInitialDate"
              type="date"
              aria-label="起始日期"
              class="rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
          </div>
          <input
            v-model="newAccNote"
            type="text"
            aria-label="備註"
            placeholder="備註"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs"
          />
          <div class="flex gap-2">
            <input
              v-model="newAccName"
              type="text"
              placeholder="帳戶名稱"
              class="flex-1 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
            <button
              type="button"
              aria-label="新增帳戶"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold inline-flex items-center gap-1"
              @click="handleCreateAccount"
            >
              <Plus class="w-3.5 h-3.5" /> 新增
            </button>
          </div>
        </div>

        <div class="bg-white border border-sand-border rounded-xl divide-y divide-sand-border">
          <div v-for="acc in accounts" :key="acc.id" class="px-4 py-3 space-y-2">
            <div v-if="editingAccountId === acc.id" class="space-y-2 text-xs">
              <input
                v-model="editAccName"
                type="text"
                aria-label="帳戶名稱"
                class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-1.5 font-semibold"
              />
              <div class="grid grid-cols-2 gap-2">
                <input
                  v-model.number="editAccInitialBalance"
                  type="number"
                  step="any"
                  aria-label="起始餘額"
                  class="rounded-lg bg-sand-bg border border-sand-border px-2.5 py-1.5 font-semibold tabular-nums"
                />
                <input
                  v-model="editAccInitialDate"
                  type="date"
                  aria-label="起始日期"
                  class="rounded-lg bg-sand-bg border border-sand-border px-2.5 py-1.5 font-semibold"
                />
              </div>
              <input
                v-model="editAccNote"
                type="text"
                placeholder="備註"
                class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-1.5"
              />
              <div class="flex gap-2">
                <button
                  type="button"
                  class="flex-1 py-1.5 rounded-lg border border-sand-border text-sand-muted font-semibold"
                  @click="editingAccountId = null"
                >
                  取消
                </button>
                <button
                  type="button"
                  class="flex-1 py-1.5 rounded-lg bg-primary-600 text-white font-bold"
                  @click="handleSaveAccountEdit"
                >
                  儲存
                </button>
              </div>
            </div>
            <div v-else class="flex items-center justify-between">
              <div>
                <div class="text-sm font-semibold text-sand-ink">{{ acc.name }}</div>
                <div class="text-xs text-sand-muted">
                  {{ acc.kind === 'investment' ? '投資' : '日常' }}・{{ getCurrencyLabelFromList(acc.currency, currencies) }}
                </div>
              </div>
              <div class="flex items-center gap-1">
                <button
                  type="button"
                  aria-label="編輯帳戶"
                  class="p-1.5 text-sand-muted hover:text-primary-600"
                  @click="startEditAccount(acc)"
                >
                  <Pencil class="w-4 h-4" />
                </button>
                <button
                  v-if="acc.canDelete"
                  type="button"
                  aria-label="刪除帳戶"
                  class="p-1.5 text-sand-muted hover:text-rose-600"
                  @click="handleDeleteAccount(acc.id)"
                >
                  <Trash2 class="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="activeSection === 'currencies'" class="space-y-3">
        <div class="bg-white border border-sand-border rounded-xl p-3 space-y-2.5 text-xs">
          <div class="grid grid-cols-3 gap-2">
            <input
              v-model="newCurrencyCode"
              type="text"
              placeholder="代號 JPY"
              aria-label="幣別代號"
              class="rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 font-semibold uppercase"
            />
            <input
              v-model="newCurrencyLabel"
              type="text"
              placeholder="名稱 日圓"
              aria-label="幣別名稱"
              class="rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 font-semibold"
            />
            <input
              v-model="newCurrencySymbol"
              type="text"
              placeholder="符號 ¥"
              aria-label="幣別符號"
              class="rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 font-semibold"
            />
          </div>
          <button
            type="button"
            aria-label="儲存幣別"
            class="w-full py-2 rounded-lg bg-primary-600 text-white font-bold inline-flex items-center justify-center gap-1"
            @click="handleSaveCurrency"
          >
            <Plus class="w-3.5 h-3.5" /> 儲存幣別
          </button>
        </div>

        <div class="bg-white border border-sand-border rounded-xl divide-y divide-sand-border">
          <div
            v-for="cur in currencies"
            :key="cur.code"
            class="px-4 py-3 flex items-center justify-between text-xs"
          >
            <div>
              <span class="text-sm font-semibold text-sand-ink">{{ cur.label }}</span>
              <span class="ml-2 text-sand-muted">{{ cur.code }}・{{ cur.symbol }}</span>
            </div>
            <div v-if="!cur.isBase" class="flex items-center gap-1">
              <button
                type="button"
                aria-label="編輯幣別"
                class="p-1.5 text-sand-muted hover:text-primary-600"
                @click="startEditCurrency(cur)"
              >
                <Pencil class="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                aria-label="刪除幣別"
                class="p-1.5 text-sand-muted hover:text-rose-600"
                @click="handleDeleteCurrency(cur.code)"
              >
                <Trash2 class="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="activeSection === 'categories'" class="space-y-4">
        <div class="bg-white border border-sand-border rounded-xl p-3 space-y-3">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-sand-muted">分類管理</span>
            <div class="inline-flex rounded-md bg-sand-soft p-0.5 text-xs font-semibold">
              <button
                type="button"
                class="px-2.5 py-1 rounded"
                :class="categoryType === 'expense' ? 'bg-white text-primary-600' : 'text-sand-muted'"
                @click="handleSwitchCategoryType('expense')"
              >
                支出
              </button>
              <button
                type="button"
                class="px-2.5 py-1 rounded"
                :class="categoryType === 'income' ? 'bg-white text-primary-600' : 'text-sand-muted'"
                @click="handleSwitchCategoryType('income')"
              >
                收入
              </button>
            </div>
          </div>
          <div class="flex gap-2">
            <input
              v-model="newCategoryName"
              type="text"
              placeholder="新增分類"
              class="flex-1 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
            <button
              type="button"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold"
              @click="handleAddCategory"
            >
              新增
            </button>
          </div>
          <div v-if="categories.length === 0" class="py-3 text-center text-xs text-sand-muted">
            尚無分類
          </div>
          <div v-else class="divide-y divide-sand-border max-h-48 overflow-y-auto">
            <div
              v-for="cat in categories"
              :key="cat.id"
              class="py-2 flex items-center justify-between gap-2 text-xs"
            >
              <template v-if="editingCatId === cat.id && cat.id !== undefined">
                <input
                  v-model="editingCatName"
                  type="text"
                  class="flex-1 rounded bg-sand-bg border border-sand-border px-2 py-1 font-semibold"
                />
                <button type="button" aria-label="儲存" class="p-1 text-primary-600" @click="handleSaveCategoryRename(cat.id)">
                  <Check class="w-3.5 h-3.5" />
                </button>
                <button type="button" aria-label="取消" class="p-1 text-sand-muted" @click="editingCatId = null">
                  <X class="w-3.5 h-3.5" />
                </button>
              </template>
              <template v-else>
                <span class="font-semibold flex-1">{{ cat.name }}</span>
                <button
                  type="button"
                  aria-label="設為常用分類"
                  class="p-1"
                  :class="cat.isPreferred ? 'text-gold' : 'text-sand-muted hover:text-gold'"
                  @click="handlePreferCategory(cat.id)"
                >
                  <Star class="w-3.5 h-3.5" :fill="cat.isPreferred ? 'currentColor' : 'none'" />
                </button>
                <button
                  type="button"
                  aria-label="改名分類"
                  class="p-1 text-sand-muted hover:text-primary-600"
                  @click="editingCatId = cat.id ?? null; editingCatName = cat.name;"
                >
                  <Pencil class="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="刪除分類"
                  class="p-1 text-sand-muted hover:text-rose-600"
                  @click="handleRemoveCategory(cat.id)"
                >
                  <Trash2 class="w-3.5 h-3.5" />
                </button>
              </template>
            </div>
          </div>
        </div>

        <div class="bg-white border border-sand-border rounded-xl p-3 space-y-3">
          <span class="text-xs font-bold text-sand-muted">支付方式</span>
          <div class="flex gap-2">
            <input
              v-model="newPaymentName"
              type="text"
              placeholder="新增支付方式"
              class="flex-1 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
            <button
              type="button"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold"
              @click="handleAddPayment"
            >
              新增
            </button>
          </div>
          <div v-if="paymentMethods.length === 0" class="py-3 text-center text-xs text-sand-muted">
            尚無支付方式
          </div>
          <div v-else class="divide-y divide-sand-border max-h-40 overflow-y-auto">
            <div
              v-for="pm in paymentMethods"
              :key="pm.id"
              class="py-2 flex items-center justify-between gap-2 text-xs"
            >
              <template v-if="editingPmId === pm.id && pm.id !== undefined">
                <input
                  v-model="editingPmName"
                  type="text"
                  class="flex-1 rounded bg-sand-bg border border-sand-border px-2 py-1 font-semibold"
                />
                <button type="button" aria-label="儲存" class="p-1 text-primary-600" @click="handleSavePaymentRename(pm.id)">
                  <Check class="w-3.5 h-3.5" />
                </button>
                <button type="button" aria-label="取消" class="p-1 text-sand-muted" @click="editingPmId = null">
                  <X class="w-3.5 h-3.5" />
                </button>
              </template>
              <template v-else>
                <span class="font-semibold flex-1">{{ pm.name }}</span>
                <button
                  type="button"
                  aria-label="設為常用支付"
                  class="p-1"
                  :class="pm.isPreferred ? 'text-gold' : 'text-sand-muted hover:text-gold'"
                  @click="handlePreferPayment(pm.id)"
                >
                  <Star class="w-3.5 h-3.5" :fill="pm.isPreferred ? 'currentColor' : 'none'" />
                </button>
                <button
                  type="button"
                  aria-label="改名支付"
                  class="p-1 text-sand-muted hover:text-primary-600"
                  @click="editingPmId = pm.id ?? null; editingPmName = pm.name;"
                >
                  <Pencil class="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="刪除支付"
                  class="p-1 text-sand-muted hover:text-rose-600"
                  @click="handleRemovePayment(pm.id)"
                >
                  <Trash2 class="w-3.5 h-3.5" />
                </button>
              </template>
            </div>
          </div>
        </div>

        <div class="bg-white border border-sand-border rounded-xl p-3 space-y-3">
          <span class="text-xs font-bold text-sand-muted">店家管理</span>
          <div class="flex gap-2">
            <input
              v-model="newMerchantName"
              type="text"
              placeholder="新增店家"
              class="flex-1 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
            <button
              type="button"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold"
              @click="handleAddMerchant"
            >
              新增
            </button>
          </div>
          <div v-if="merchants.length === 0" class="py-3 text-center text-xs text-sand-muted">
            尚無店家
          </div>
          <div v-else class="divide-y divide-sand-border max-h-40 overflow-y-auto">
            <div
              v-for="m in merchants"
              :key="m.id"
              class="py-2 flex items-center justify-between gap-2 text-xs"
            >
              <template v-if="editingMerchantId === m.id && m.id !== undefined">
                <input
                  v-model="editingMerchantName"
                  type="text"
                  class="flex-1 rounded bg-sand-bg border border-sand-border px-2 py-1 font-semibold"
                />
                <button type="button" aria-label="儲存" class="p-1 text-primary-600" @click="handleSaveMerchantRename(m.id)">
                  <Check class="w-3.5 h-3.5" />
                </button>
                <button type="button" aria-label="取消" class="p-1 text-sand-muted" @click="editingMerchantId = null">
                  <X class="w-3.5 h-3.5" />
                </button>
              </template>
              <template v-else>
                <span class="font-semibold flex-1">{{ m.name }}</span>
                <button
                  type="button"
                  aria-label="切換常用店家"
                  class="p-1"
                  :class="m.isPreferred ? 'text-gold' : 'text-sand-muted hover:text-gold'"
                  @click="handleTogglePreferMerchant(m.id)"
                >
                  <Star class="w-3.5 h-3.5" :fill="m.isPreferred ? 'currentColor' : 'none'" />
                </button>
                <button
                  type="button"
                  aria-label="改名店家"
                  class="p-1 text-sand-muted hover:text-primary-600"
                  @click="editingMerchantId = m.id ?? null; editingMerchantName = m.name;"
                >
                  <Pencil class="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="刪除店家"
                  class="p-1 text-sand-muted hover:text-rose-600"
                  @click="handleRemoveMerchant(m.id)"
                >
                  <Trash2 class="w-3.5 h-3.5" />
                </button>
              </template>
            </div>
          </div>
        </div>

        <div class="bg-white border border-sand-border rounded-xl p-3 space-y-3">
          <span class="text-xs font-bold text-sand-muted">收入來源</span>
          <div class="flex gap-2">
            <input
              v-model="newIncomeSourceName"
              type="text"
              placeholder="新增收入來源"
              class="flex-1 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
            <button
              type="button"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold"
              @click="handleAddIncomeSource"
            >
              新增
            </button>
          </div>
          <div v-if="incomeSources.length === 0" class="py-3 text-center text-xs text-sand-muted">
            尚無收入來源
          </div>
          <div v-else class="divide-y divide-sand-border max-h-40 overflow-y-auto">
            <div
              v-for="src in incomeSources"
              :key="src.id"
              class="py-2 flex items-center justify-between gap-2 text-xs"
            >
              <template v-if="editingSourceId === src.id && src.id !== undefined">
                <input
                  v-model="editingSourceName"
                  type="text"
                  class="flex-1 rounded bg-sand-bg border border-sand-border px-2 py-1 font-semibold"
                />
                <button type="button" aria-label="儲存" class="p-1 text-primary-600" @click="handleSaveSourceRename(src.id)">
                  <Check class="w-3.5 h-3.5" />
                </button>
                <button type="button" aria-label="取消" class="p-1 text-sand-muted" @click="editingSourceId = null">
                  <X class="w-3.5 h-3.5" />
                </button>
              </template>
              <template v-else>
                <span class="font-semibold flex-1">{{ src.name }}</span>
                <button
                  type="button"
                  aria-label="設為常用來源"
                  class="p-1"
                  :class="src.isPreferred ? 'text-gold' : 'text-sand-muted hover:text-gold'"
                  @click="handlePreferSource(src.id)"
                >
                  <Star class="w-3.5 h-3.5" :fill="src.isPreferred ? 'currentColor' : 'none'" />
                </button>
                <button
                  type="button"
                  aria-label="改名來源"
                  class="p-1 text-sand-muted hover:text-primary-600"
                  @click="editingSourceId = src.id ?? null; editingSourceName = src.name;"
                >
                  <Pencil class="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="刪除來源"
                  class="p-1 text-sand-muted hover:text-rose-600"
                  @click="handleRemoveIncomeSource(src.id)"
                >
                  <Trash2 class="w-3.5 h-3.5" />
                </button>
              </template>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="activeSection === 'symbols'" class="space-y-3">
        <div class="bg-white border border-sand-border rounded-xl p-3 flex items-center justify-between text-xs">
          <span class="font-bold text-sand-ink">盈虧配色</span>
          <div class="inline-flex rounded-md bg-sand-soft p-0.5 font-semibold">
            <button
              type="button"
              class="px-2.5 py-1 rounded"
              :class="pnlScheme === 'green_up' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="setPnlScheme('green_up')"
            >
              綠賺紅賠
            </button>
            <button
              type="button"
              class="px-2.5 py-1 rounded"
              :class="pnlScheme === 'red_up' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="setPnlScheme('red_up')"
            >
              紅賺綠賠
            </button>
          </div>
        </div>

        <div class="bg-white border border-sand-border rounded-xl p-3 space-y-2.5 text-xs">
          <div class="font-bold text-sand-muted">新增常用標的</div>
          <div class="flex gap-2 items-start">
            <div class="flex-1">
              <SymbolSearchInput
                v-model="symbolSearchQuery"
                v-model:asset-name="symbolSearchAssetName"
                placeholder="輸入代號或名稱"
                @select="handleSymbolSelect"
              />
            </div>
            <button
              type="button"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white font-bold shrink-0"
              @click="handleAddSymbol"
            >
              新增
            </button>
          </div>
        </div>

        <div class="bg-white border border-sand-border rounded-xl p-3 space-y-2 text-xs">
          <div class="font-bold text-sand-muted">常用標的與文件假名</div>
          <div v-if="symbols.length === 0" class="py-4 text-center text-sand-muted">尚無標的</div>
          <div v-else class="divide-y divide-sand-border">
            <div v-for="sym in symbols" :key="sym.id" class="py-2.5 space-y-1.5">
              <div class="flex items-center justify-between">
                <div>
                  <span class="font-semibold text-sand-ink">{{ sym.symbol }} {{ sym.assetName || '' }}</span>
                  <span v-if="getAliasLabel(sym.symbol)" class="ml-1.5 text-[11px] text-sand-muted">
                    ({{ getAliasLabel(sym.symbol) }})
                  </span>
                </div>
                <div class="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="編輯假名"
                    class="p-1 text-sand-muted hover:text-primary-600"
                    @click="startEditAlias(sym.symbol)"
                  >
                    <Pencil class="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="刪除標的"
                    class="p-1 text-sand-muted hover:text-rose-600"
                    @click="handleRemoveSymbol(sym.id)"
                  >
                    <Trash2 class="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              <div v-if="editingAliasSymbol === sym.symbol" class="flex items-center gap-1.5">
                <input
                  v-model="aliasDraft"
                  type="text"
                  placeholder="自訂假名"
                  class="flex-1 rounded bg-sand-bg border border-sand-border px-2 py-1"
                />
                <button
                  type="button"
                  aria-label="儲存假名"
                  class="p-1 text-primary-600"
                  @click="handleSaveAlias(sym.symbol)"
                >
                  <Check class="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="重設假名"
                  class="p-1 text-sand-muted hover:text-sand-ink"
                  @click="handleResetAlias(sym.symbol)"
                >
                  <RotateCcw class="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="取消"
                  class="p-1 text-sand-muted"
                  @click="editingAliasSymbol = null"
                >
                  <X class="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="activeSection === 'invoice'" class="space-y-3">
        <div class="bg-white border border-sand-border rounded-xl p-4 space-y-3 text-xs">
          <div>
            <label for="ai-model" class="block font-semibold text-sand-muted mb-1">辨識模型</label>
            <select
              id="ai-model"
              v-model="aiSettings.model"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 font-semibold"
              @change="handleSaveAi"
            >
              <option v-for="m in AI_INVOICE_MODELS" :key="m.id" :value="m.id">{{ m.label }}</option>
            </select>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label for="ai-thinking" class="block font-semibold text-sand-muted mb-1">思考層級</label>
              <select
                id="ai-thinking"
                v-model="aiSettings.thinkingLevel"
                class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 font-semibold"
                @change="handleSaveAi"
              >
                <option v-for="t in getSupportedThinkingLevels(aiSettings.model)" :key="t" :value="t">
                  {{ t }}
                </option>
              </select>
            </div>
            <div>
              <label for="ai-res" class="block font-semibold text-sand-muted mb-1">圖片解析</label>
              <select
                id="ai-res"
                v-model="aiSettings.mediaResolution"
                class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 font-semibold"
                @change="handleSaveAi"
              >
                <option v-for="r in AI_MEDIA_RESOLUTION_OPTIONS" :key="r.value" :value="r.value">
                  {{ r.label }}
                </option>
              </select>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="activeSection === 'feedback'" class="bg-white border border-sand-border rounded-xl p-4 space-y-3">
        <button
          type="button"
          data-testid="btn-open-bug-report"
          class="w-full py-2.5 rounded-lg bg-primary-600 text-white text-sm font-bold inline-flex items-center justify-center gap-1.5"
          @click="showBugReport = true"
        >
          <Bug class="w-4 h-4" /> 問題與錯誤回報
        </button>
      </div>

      <div v-else-if="activeSection === 'auth'" class="bg-white border border-sand-border rounded-xl p-4 space-y-3">
        <button
          id="btn-cloudflare-logout"
          type="button"
          :disabled="isCheckingLogout"
          class="w-full py-2.5 rounded-lg border border-sand-border bg-sand-bg text-sm font-bold text-sand-ink inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
          @click="handleCloudflareLogout"
        >
          <LogOut class="w-4 h-4 text-sand-muted" />
          {{ isCheckingLogout ? '檢查中...' : '登出授權' }}
        </button>
        <p
          v-if="cloudflareLogoutMsg"
          data-testid="cloudflare-logout-message"
          class="text-xs text-sand-muted px-1"
        >
          {{ cloudflareLogoutMsg }}
        </p>
      </div>

      <div v-else-if="activeSection === 'backup'" class="bg-white border border-sand-border rounded-xl p-4 space-y-3">
        <button
          id="btn-export-backup"
          type="button"
          class="w-full py-2.5 rounded-lg bg-primary-600 text-white text-sm font-bold inline-flex items-center justify-center gap-1.5"
          @click="handleExportBackup"
        >
          <Download class="w-4 h-4" /> 匯出備份
        </button>

        <input
          id="backup-file-input"
          ref="importFileRef"
          type="file"
          accept="application/json"
          class="hidden"
          @change="handleSelectImportFile"
        />
        <button
          id="btn-restore-backup"
          type="button"
          class="w-full py-2.5 rounded-lg border border-sand-border bg-sand-bg text-sm font-bold text-sand-ink inline-flex items-center justify-center gap-1.5"
          @click="importFileRef?.click()"
        >
          <Upload class="w-4 h-4" /> 匯入備份
        </button>

        <button
          type="button"
          data-testid="btn-open-import-wizard"
          class="w-full py-2.5 rounded-lg border border-sand-border bg-white text-sm font-bold text-primary-600 inline-flex items-center justify-center gap-1.5"
          @click="showImportWizard = true"
        >
          <Upload class="w-4 h-4" /> 匯入交易明細
        </button>

        <div class="pt-2 border-t border-sand-border grid grid-cols-2 gap-2">
          <button
            type="button"
            class="py-2 rounded-lg border border-sand-border text-xs font-bold text-sand-ink inline-flex items-center justify-center gap-1"
            @click="handleExportTransactionsCsv"
          >
            <FileSpreadsheet class="w-3.5 h-3.5 text-primary-600" /> 明細 CSV
          </button>
          <button
            type="button"
            class="py-2 rounded-lg border border-sand-border text-xs font-bold text-sand-ink inline-flex items-center justify-center gap-1"
            @click="handleExportRealizedPnlCsv"
          >
            <FileSpreadsheet class="w-3.5 h-3.5 text-gold" /> 損益 CSV
          </button>
        </div>
      </div>

      <div v-else-if="activeSection === 'clear'" class="bg-white border border-rose-200 rounded-xl p-4 space-y-3">
        <button
          v-if="clearStep === 0"
          type="button"
          data-testid="btn-clear-step1"
          class="w-full py-2.5 rounded-lg bg-rose-600 text-white text-sm font-bold"
          @click="clearStep = 1"
        >
          清除所有資料
        </button>
        <div v-else-if="clearStep === 1" class="space-y-2">
          <div class="text-xs font-semibold text-rose-700 text-center">此操作將清空全部紀錄，確定繼續？</div>
          <div class="flex gap-2">
            <button
              type="button"
              class="flex-1 py-2.5 rounded-lg border border-sand-border text-sm font-semibold text-sand-muted"
              @click="clearStep = 0"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="btn-clear-step2"
              class="flex-1 py-2.5 rounded-lg bg-rose-600 text-white text-sm font-bold"
              @click="clearStep = 2"
            >
              下一步確認
            </button>
          </div>
        </div>
        <div v-else class="space-y-2">
          <div class="text-xs font-bold text-rose-700 text-center">最後確認：刪除後無法復原</div>
          <div class="flex gap-2">
            <button
              type="button"
              class="flex-1 py-2.5 rounded-lg border border-sand-border text-sm font-semibold text-sand-muted"
              @click="clearStep = 0"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="btn-clear-confirm"
              class="flex-1 py-2.5 rounded-lg bg-rose-700 text-white text-sm font-bold"
              @click="handleConfirmClear"
            >
              永久刪除
            </button>
          </div>
        </div>
      </div>
    </template>

    <div
      v-if="backupPreview"
      class="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
      role="dialog"
      aria-label="匯入預覽"
    >
      <div class="bg-white w-full max-w-sm rounded-2xl p-4 space-y-3 border border-sand-border">
        <div class="flex items-center justify-between">
          <h3 class="text-sm font-bold text-sand-ink">匯入預覽</h3>
          <button type="button" aria-label="關閉" @click="backupPreview = null">
            <X class="w-4 h-4 text-sand-muted" />
          </button>
        </div>
        <div class="space-y-1.5 text-xs bg-sand-bg rounded-xl p-3 tabular-nums">
          <div class="flex justify-between">
            <span class="text-sand-muted">新增幣別</span>
            <span class="font-bold">{{ backupPreview.addedCurrencies }}</span>
          </div>
          <div class="flex justify-between">
            <span class="text-sand-muted">新增帳戶</span>
            <span class="font-bold">{{ backupPreview.addedAccounts }}</span>
          </div>
          <div class="flex justify-between">
            <span class="text-sand-muted">新增紀錄</span>
            <span class="font-bold">{{ backupPreview.addedTransactions }}</span>
          </div>
          <div class="flex justify-between">
            <span class="text-sand-muted">略過重複</span>
            <span class="font-bold text-sand-muted">{{ backupPreview.skippedTransactions }}</span>
          </div>
        </div>
        <div class="flex gap-2">
          <button
            type="button"
            class="flex-1 py-2 rounded-lg border border-sand-border text-xs font-semibold text-sand-muted"
            @click="backupPreview = null"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="btn-confirm-import"
            class="flex-1 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold"
            @click="handleConfirmImportBackup"
          >
            確認匯入
          </button>
        </div>
      </div>
    </div>

    <BugReportModal
      v-if="showBugReport"
      :is-open="showBugReport"
      @close="showBugReport = false; emit('bugReportHandled')"
    />

    <InvestmentImportWizardModal
      v-if="showImportWizard"
      :is-open="showImportWizard"
      :accounts="legacyAccounts"
      @close="showImportWizard = false"
      @imported="showImportWizard = false; emit('changed')"
    />
  </div>
</template>
