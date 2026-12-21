<script setup lang="ts">

import { computed, onMounted, ref, watch } from 'vue';
import {
  addInvestmentAccount,
  addInvestmentSymbol,
  clearAllInvestmentData,
  deleteInvestmentAccount,
  deleteInvestmentSymbol,
  getAllTrackedAssetsCache,
  getInvestmentAccounts,
  getInvestmentEvents,
  getInvestmentSymbols,
  getMarketSyncMetadata,
  investmentDb,
  updateInvestmentAccount,
} from './owner';
import { replayLedger, validateLedgerMutation } from '@/investment/engine/ledgerEngine';
import {
  exportInvestmentBackupData,
  exportInvestmentEventsCsv,
  exportRealizedPnlCsv,
  importInvestmentBackupData,
  previewInvestmentBackupImport,
  type InvestmentBackupPreviewData,
} from '@/investment/utils/investmentBackup';
import type {
  InvestmentAccount,
  InvestmentAssetType,
  InvestmentSymbolRecord,
  MarketSyncMetadata,
} from '@/types/investment';
import { isFileWithinImportLimit } from '@/investment/importers/utils';
import {
  INVESTMENT_PNL_SCHEME_STORAGE_KEY,
  useInvestmentPreferences,
} from '@/investment/composables/useInvestmentPreferences';
import {
  DEFAULT_TRACKED_MARKET_INDICES,
  generateDefaultStealthAlias,
  MAX_SYMBOL_ALIAS_LENGTH,
} from '@/investment/utils/stealthAlias';
import {
  checkAndSyncMarketBackup,
  fetchTrackedAssets,
  type TrackedAssetItem,
} from '@/investment/utils/marketApi';
import { InvestmentImportWizardModal } from '@/features/investment-import';
import { SymbolSearchInput } from '@/features/investment-market';
import { readLocalStorage } from '@/storage/browserStorage';

const {
  pnlScheme,
  setPnlScheme,
  togglePreferredSymbol,
  isPreferredSymbol,
  setSymbolAlias,
  clearSymbolAlias,
  getCustomSymbolAlias,
  getEffectiveSymbolAlias,
} = useInvestmentPreferences();

const accounts = ref<InvestmentAccount[]>([]);
const managedSymbols = ref<InvestmentSymbolRecord[]>([]);
const newSymbolInput = ref('');
const newPublicAssetName = ref('');
const editingAliasSymbol = ref<string | null>(null);
const editingAliasDraft = ref('');
const trackedSearchQuery = ref('');
const symbolFeedback = ref<{ type: 'success' | 'error'; message: string } | null>(null);

function startEditSymbolAlias(symbol: string): void {
  editingAliasSymbol.value = symbol;
  editingAliasDraft.value = getCustomSymbolAlias(symbol);
}

function saveEditSymbolAlias(symbol: string): void {
  setSymbolAlias(symbol, editingAliasDraft.value);
  editingAliasSymbol.value = null;
  editingAliasDraft.value = '';
}

function resetEditSymbolAlias(symbol: string): void {
  clearSymbolAlias(symbol);
  editingAliasDraft.value = '';
  editingAliasSymbol.value = null;
}

function cancelEditSymbolAlias(): void {
  editingAliasSymbol.value = null;
  editingAliasDraft.value = '';
}

const eventCount = ref(0);
const snapshotCount = ref(0);

const accountFeedback = ref<{ type: 'success' | 'error'; message: string } | null>(null);

const isAddFormOpen = ref(false);
const newAccountForm = ref({
  name: '',
  initialCapitalTwd: '0',
  initialCapitalDate: getTodayIsoDate(),
  note: '',
});

const editingAccountId = ref<number | null>(null);
const editAccountForm = ref({
  name: '',
  initialCapitalTwd: '0',
  initialCapitalDate: getTodayIsoDate(),
  note: '',
});

const isWizardOpen = ref(false);

const backupPreviewDialogRef = ref<HTMLDialogElement | null>(null);
const pendingBackupJson = ref('');
const pendingBackupFileName = ref('');
const backupPreviewData = ref<InvestmentBackupPreviewData | null>(null);
const isBackupImporting = ref(false);
const backupFeedback = ref<{ type: 'success' | 'error'; message: string } | null>(null);
const backupFileInputRef = ref<HTMLInputElement | null>(null);

const cacheFeedback = ref('');
const syncMeta = ref<MarketSyncMetadata | null>(null);
const isSyncingBackup = ref(false);

/** 公開行情追蹤清單（Cloudflare D1 500 檔排程用）狀態 */
const trackedAssets = ref<TrackedAssetItem[]>([]);
const isLoadingTracked = ref(false);
const trackedErrorMessage = ref('');
type TrackedTypeFilter = 'all' | 'index' | 'tw' | 'us_other';
const trackedTypeFilter = ref<TrackedTypeFilter>('all');

const managedMarketIndices = computed<Array<{ symbol: string; assetName: string }>>(() => {
  const activeTrackedIndices = trackedAssets.value.filter(
    (item) => item.isActive && item.assetType === 'index',
  );
  if (activeTrackedIndices.length > 0) {
    return activeTrackedIndices.map((item) => ({
      symbol: item.symbol,
      assetName: item.assetName || item.symbol,
    }));
  }
  return DEFAULT_TRACKED_MARKET_INDICES.map((seed) => ({
    symbol: seed.symbol,
    assetName: seed.name,
  }));
});

const trackedIndexCount = computed(
  () => trackedAssets.value.filter((item) => item.assetType === 'index').length,
);

const filteredTrackedAssets = computed<TrackedAssetItem[]>(() => {
  const q = trackedSearchQuery.value.trim().toLowerCase();
  const filter = trackedTypeFilter.value;

  const filtered = trackedAssets.value.filter((item) => {
    if (filter === 'index' && item.assetType !== 'index') return false;
    if (filter === 'tw' && item.assetType !== 'tw_stock' && item.assetType !== 'tw_etf') {
      return false;
    }
    if (
      filter === 'us_other' &&
      (item.assetType === 'index' || item.assetType === 'tw_stock' || item.assetType === 'tw_etf')
    ) {
      return false;
    }
    if (!q) return true;
    return (
      item.symbol.toLowerCase().includes(q) ||
      (item.assetName || '').toLowerCase().includes(q) ||
      getTrackedAssetTypeLabel(item.assetType).toLowerCase().includes(q)
    );
  });

  return [...filtered].sort((a, b) => {
    const aIdx = a.assetType === 'index' ? 0 : 1;
    const bIdx = b.assetType === 'index' ? 0 : 1;
    if (aIdx !== bIdx) return aIdx - bIdx;
    if (Boolean(a.isPinned) !== Boolean(b.isPinned)) return a.isPinned ? -1 : 1;
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    return a.symbol.localeCompare(b.symbol);
  });
});

const activeTrackedCount = computed(
  () => trackedAssets.value.filter((item) => item.isActive).length,
);

function getTrackedStatusBadge(item: TrackedAssetItem): {
  label: string;
  classes: string;
} {
  if (!item.isActive) {
    return {
      label: '已移除',
      classes: 'border border-slate-200 bg-slate-100 text-slate-500',
    };
  }
  if (item.backfillStatus === 'failed') {
    return {
      label: '失敗',
      classes: 'border border-rose-200 bg-rose-50 text-rose-700',
    };
  }
  if (item.backfillStatus === 'done') {
    return {
      label: '排程中',
      classes: 'border border-emerald-200 bg-emerald-50 text-emerald-700',
    };
  }
  return {
    label: '待補齊',
    classes: 'border border-amber-200 bg-amber-50 text-amber-800',
  };
}

const clearConfirmDialogRef = ref<HTMLDialogElement | null>(null);
const clearConfirmStep = ref<'idle' | 'step1' | 'step2'>('idle');
const isClearingData = ref(false);
const dangerFeedback = ref('');

function getTodayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function triggerTextDownload(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

async function loadInvestmentOverview() {
  const [loadedAccounts, loadedEvents, priceCnt, fxCnt, meta, loadedSymbols] = await Promise.all([
    getInvestmentAccounts(investmentDb),
    getInvestmentEvents(investmentDb),
    investmentDb.priceSnapshots.count(),
    investmentDb.fxSnapshots.count(),
    getMarketSyncMetadata(investmentDb),
    getInvestmentSymbols(investmentDb),
  ]);
  accounts.value = loadedAccounts;
  eventCount.value = loadedEvents.length;
  snapshotCount.value = priceCnt + fxCnt;
  syncMeta.value = meta;

  const symbolMap = new Map<string, InvestmentSymbolRecord>();
  for (const rec of loadedSymbols) {
    symbolMap.set(rec.symbol.trim().toUpperCase(), rec);
  }
  for (const ev of loadedEvents) {
    const cleanSym = ev.symbol?.trim();
    if (!cleanSym) continue;
    const key = cleanSym.toUpperCase();
    if (!symbolMap.has(key)) {
      symbolMap.set(key, {
        symbol: cleanSym,
        assetName: ev.assetName?.trim() || undefined,
        updatedAt: ev.updatedAt ?? ev.createdAt,
      });
    }
  }
  managedSymbols.value = Array.from(symbolMap.values());
}

async function handleAddManagedSymbol(): Promise<void> {
  symbolFeedback.value = null;
  try {
    await addInvestmentSymbol(
      {
        symbol: newSymbolInput.value,
        assetName: newPublicAssetName.value.trim() || undefined,
      },
      investmentDb,
    );
    newSymbolInput.value = '';
    newPublicAssetName.value = '';
    await loadInvestmentOverview();
    symbolFeedback.value = { type: 'success', message: '已新增投資標的' };
  } catch (err) {
    symbolFeedback.value = {
      type: 'error',
      message: err instanceof Error ? err.message : '新增投資標的失敗',
    };
  }
}

async function handleDeleteManagedSymbol(item: InvestmentSymbolRecord): Promise<void> {
  if (item.id === undefined) return;
  symbolFeedback.value = null;
  try {
    await deleteInvestmentSymbol(item.id, investmentDb);
    await loadInvestmentOverview();
    symbolFeedback.value = { type: 'success', message: `已移除標的「${item.symbol}」` };
  } catch (err) {
    symbolFeedback.value = {
      type: 'error',
      message: err instanceof Error ? err.message : '刪除投資標的失敗',
    };
  }
}

function syncLegacyPnlSchemePreference() {
  const saved = readLocalStorage(INVESTMENT_PNL_SCHEME_STORAGE_KEY);
  if (saved === 'tw') {
    setPnlScheme('red_up');
  }
}

function getTrackedAssetTypeLabel(assetType: string): string {
  switch (assetType as InvestmentAssetType) {
    case 'tw_stock':
      return '台股';
    case 'tw_etf':
      return '台股 ETF';
    case 'us_stock':
      return '美股';
    case 'us_etf':
      return '美股 ETF';
    case 'fund':
      return '基金';
    case 'bond':
      return '債券';
    case 'crypto':
      return '加密貨幣';
    case 'index':
      return '大盤指數';
    default:
      return assetType || '投資標的';
  }
}

/**
 * 載入公開行情追蹤清單：
 * 預設優先從本機 IndexedDB 備份讀取（避免每次進入設定頁都打遠端 API）；
 * 若本機尚未快取或使用者主動點擊「重新整理」時才呼叫遠端 API。
 */
async function loadTrackedAssets(forceRemote = false): Promise<void> {
  if (isLoadingTracked.value) return;
  isLoadingTracked.value = true;
  trackedErrorMessage.value = '';
  try {
    if (!forceRemote) {
      const localCached = await getAllTrackedAssetsCache(investmentDb);
      if (localCached.length > 0) {
        trackedAssets.value = localCached;
        return;
      }
    }
    const res = await fetchTrackedAssets();
    if (!res.ok) {
      trackedErrorMessage.value = res.message || '暫時無法取得公開行情追蹤清單';
      return;
    }
    trackedAssets.value = res.items;
  } finally {
    isLoadingTracked.value = false;
  }
}

async function handleManualBackupSync(): Promise<void> {
  if (isSyncingBackup.value) return;
  isSyncingBackup.value = true;
  cacheFeedback.value = '';
  try {
    const res = await checkAndSyncMarketBackup({ dbInstance: investmentDb });
    if (!res.ok) {
      cacheFeedback.value = res.message || '檢查雲端備份狀態失敗';
      return;
    }
    await Promise.all([loadInvestmentOverview(), loadTrackedAssets(false)]);
    if (res.mode === 'up_to_date') {
      cacheFeedback.value = '本機行情備份已是最新狀態（無須額外傳輸資料）';
    } else {
      cacheFeedback.value = `${res.message}（更新 ${res.syncedPricesCount} 筆股價、${res.syncedFxCount} 筆匯率）`;
    }
  } finally {
    isSyncingBackup.value = false;
  }
}

function openAddAccountForm() {
  accountFeedback.value = null;
  editingAccountId.value = null;
  newAccountForm.value = {
    name: '',
    initialCapitalTwd: '0',
    initialCapitalDate: getTodayIsoDate(),
    note: '',
  };
  isAddFormOpen.value = true;
}

async function handleCreateAccount() {
  accountFeedback.value = null;
  const trimmedName = newAccountForm.value.name.trim();
  const capital = Number(newAccountForm.value.initialCapitalTwd);
  const date = newAccountForm.value.initialCapitalDate.trim();

  if (!trimmedName) {
    accountFeedback.value = { type: 'error', message: '請輸入投資帳戶名稱' };
    return;
  }
  if (!Number.isFinite(capital) || capital < 0) {
    accountFeedback.value = { type: 'error', message: '起始資金必須為大於或等於 0 的有效數值' };
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    accountFeedback.value = { type: 'error', message: '請填寫有效的起始基準日（YYYY-MM-DD）' };
    return;
  }

  const now = Date.now();
  await addInvestmentAccount(
    {
      name: trimmedName,
      initialCapitalTwd: capital,
      initialCapitalDate: date,
      ...(newAccountForm.value.note.trim() ? { note: newAccountForm.value.note.trim() } : {}),
      createdAt: now,
      updatedAt: now,
    },
    investmentDb,
  );

  isAddFormOpen.value = false;
  accountFeedback.value = { type: 'success', message: `已新增投資帳戶「${trimmedName}」` };
  await loadInvestmentOverview();
}

function startEditAccount(acc: InvestmentAccount) {
  if (acc.id === undefined) return;
  accountFeedback.value = null;
  isAddFormOpen.value = false;
  editingAccountId.value = acc.id;
  editAccountForm.value = {
    name: acc.name,
    initialCapitalTwd: String(acc.initialCapitalTwd),
    initialCapitalDate: acc.initialCapitalDate,
    note: acc.note ?? '',
  };
}

function cancelEditAccount() {
  editingAccountId.value = null;
}

/** 儲存編輯後之投資帳戶（執行全時間序防呆檢查） */
async function handleSaveEditAccount() {
  if (editingAccountId.value === null) return;
  accountFeedback.value = null;

  const target = accounts.value.find((a) => a.id === editingAccountId.value);
  if (!target) return;

  const trimmedName = editAccountForm.value.name.trim();
  const capital = Number(editAccountForm.value.initialCapitalTwd);
  const date = editAccountForm.value.initialCapitalDate.trim();

  if (!trimmedName) {
    accountFeedback.value = { type: 'error', message: '請輸入投資帳戶名稱' };
    return;
  }
  if (!Number.isFinite(capital) || capital < 0) {
    accountFeedback.value = { type: 'error', message: '起始資金必須為大於或等於 0 的有效數值' };
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    accountFeedback.value = { type: 'error', message: '請填寫有效的起始基準日（YYYY-MM-DD）' };
    return;
  }

  const updatedAccount: InvestmentAccount = {
    ...target,
    name: trimmedName,
    initialCapitalTwd: capital,
    initialCapitalDate: date,
    note: editAccountForm.value.note.trim() || undefined,
    updatedAt: Date.now(),
  };

  const allEvents = await getInvestmentEvents(investmentDb);
  const validation = validateLedgerMutation(accounts.value, allEvents, {
    kind: 'upsert_account',
    account: updatedAccount,
  });

  if (!validation.valid) {
    accountFeedback.value = {
      type: 'error',
      message: validation.issues.map((i) => i.message).join('；') || '帳戶異動造成帳務衝突，無法儲存',
    };
    return;
  }

  await updateInvestmentAccount(
    editingAccountId.value,
    {
      name: updatedAccount.name,
      initialCapitalTwd: updatedAccount.initialCapitalTwd,
      initialCapitalDate: updatedAccount.initialCapitalDate,
      note: updatedAccount.note,
      updatedAt: updatedAccount.updatedAt,
    },
    investmentDb,
  );

  editingAccountId.value = null;
  accountFeedback.value = { type: 'success', message: `已更新帳戶「${trimmedName}」` };
  await loadInvestmentOverview();
}

async function handleDeleteAccount(acc: InvestmentAccount) {
  if (acc.id === undefined) return;
  accountFeedback.value = null;

  const allEvents = await getInvestmentEvents(investmentDb);
  const validation = validateLedgerMutation(accounts.value, allEvents, {
    kind: 'delete_account',
    accountId: acc.id,
  });

  if (!validation.valid) {
    accountFeedback.value = {
      type: 'error',
      message:
        validation.issues[0]?.message ??
        `無法刪除帳戶「${acc.name}」：尚有歷史交易或轉帳關聯`,
    };
    return;
  }

  await deleteInvestmentAccount(acc.id, investmentDb);
  if (editingAccountId.value === acc.id) {
    editingAccountId.value = null;
  }
  accountFeedback.value = { type: 'success', message: `已刪除閒置帳戶「${acc.name}」` };
  await loadInvestmentOverview();
}

async function handleWizardImported() {
  await loadInvestmentOverview();
}

async function handleExportInvestmentBackup() {
  backupFeedback.value = null;
  try {
    const json = await exportInvestmentBackupData(investmentDb);
    triggerTextDownload(
      json,
      `sanddollar-investment-backup-${getTodayIsoDate()}.json`,
      'application/json;charset=utf-8;',
    );
    backupFeedback.value = { type: 'success', message: '已產生並下載獨立投資備份 JSON 檔案' };
  } catch (err) {
    backupFeedback.value = {
      type: 'error',
      message: err instanceof Error ? err.message : '匯出投資備份失敗',
    };
  }
}

/** 選取投資備份 JSON 檔案並進入唯讀合併差異預覽 */
async function handleSelectBackupFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;

  if (!isFileWithinImportLimit(file)) {
    backupFeedback.value = {
      type: 'error',
      message: '備份檔案大小超過 10 MB 上限，請確認檔案是否正確。',
    };
    input.value = '';
    if (backupFileInputRef.value) {
      backupFileInputRef.value.value = '';
    }
    return;
  }

  backupFeedback.value = null;
  try {
    const text = await file.text();
    const previewRes = await previewInvestmentBackupImport(text, investmentDb);
    if (!previewRes.success || !previewRes.preview) {
      backupFeedback.value = {
        type: 'error',
        message: previewRes.error || '備份檔案格式或帳務檢核失敗',
      };
      return;
    }

    pendingBackupJson.value = text;
    pendingBackupFileName.value = file.name;
    backupPreviewData.value = previewRes.preview;
  } catch (err) {
    backupFeedback.value = {
      type: 'error',
      message: err instanceof Error ? err.message : '讀取備份檔案失敗',
    };
  } finally {
    if (backupFileInputRef.value) {
      backupFileInputRef.value.value = '';
    }
  }
}

function handleCancelBackupPreview() {
  if (isBackupImporting.value) return;
  backupPreviewData.value = null;
  pendingBackupJson.value = '';
  pendingBackupFileName.value = '';
}

async function handleConfirmBackupImport() {
  if (isBackupImporting.value || !pendingBackupJson.value) return;
  isBackupImporting.value = true;
  backupFeedback.value = null;

  try {
    const result = await importInvestmentBackupData(pendingBackupJson.value, investmentDb);
    if (!result.success) {
      backupFeedback.value = {
        type: 'error',
        message: result.error || '合併還原投資備份失敗',
      };
      return;
    }

    const totalAdded =
      result.importedCount.accounts +
      result.importedCount.events +
      result.importedCount.priceSnapshots +
      result.importedCount.fxSnapshots;

    backupFeedback.value = {
      type: 'success',
      message: `合併還原完成：共新增 ${totalAdded} 筆資料（帳戶 ${result.importedCount.accounts}、事件 ${result.importedCount.events}）`,
    };
    backupPreviewData.value = null;
    pendingBackupJson.value = '';
    pendingBackupFileName.value = '';
    await loadInvestmentOverview();
  } finally {
    isBackupImporting.value = false;
  }
}

async function handleExportEventsCsv() {
  const [loadedAccounts, loadedEvents] = await Promise.all([
    getInvestmentAccounts(investmentDb),
    getInvestmentEvents(investmentDb),
  ]);
  const csv = exportInvestmentEventsCsv(loadedEvents, loadedAccounts);
  triggerTextDownload(
    csv,
    `sanddollar-investment-events-${getTodayIsoDate()}.csv`,
    'text/csv;charset=utf-8;',
  );
}

async function handleExportRealizedPnlCsv() {
  const [loadedAccounts, loadedEvents] = await Promise.all([
    getInvestmentAccounts(investmentDb),
    getInvestmentEvents(investmentDb),
  ]);
  const replay = replayLedger(loadedAccounts, loadedEvents);
  const csv = exportRealizedPnlCsv(replay.realizedTrades, loadedAccounts);
  triggerTextDownload(
    csv,
    `sanddollar-investment-realized-pnl-${getTodayIsoDate()}.csv`,
    'text/csv;charset=utf-8;',
  );
}

async function handleClearMarketCache() {
  cacheFeedback.value = '';
  const tables = [
    investmentDb.priceSnapshots,
    investmentDb.fxSnapshots,
    investmentDb.trackedAssets,
    investmentDb.syncMetadata,
  ].filter(Boolean);
  await investmentDb.transaction('rw', tables, async () => {
    await investmentDb.priceSnapshots.clear();
    await investmentDb.fxSnapshots.clear();
    if (investmentDb.trackedAssets) await investmentDb.trackedAssets.clear();
    if (investmentDb.syncMetadata) await investmentDb.syncMetadata.clear();
  });
  trackedAssets.value = [];
  cacheFeedback.value = '已清除本機股價與匯率快取（所有投資帳戶與交易紀錄已完整保留）';
  await loadInvestmentOverview();
}

function openClearConfirmStep1() {
  dangerFeedback.value = '';
  clearConfirmStep.value = 'step1';
}

function proceedClearConfirmStep2() {
  clearConfirmStep.value = 'step2';
}

function cancelClearConfirm() {
  if (isClearingData.value) return;
  clearConfirmStep.value = 'idle';
}

/** 通過二次防呆確認後清空投資資料庫四張表 */
async function executeClearAllInvestmentData() {
  if (isClearingData.value) return;
  isClearingData.value = true;
  try {
    await clearAllInvestmentData(investmentDb);
    clearConfirmStep.value = 'idle';
    editingAccountId.value = null;
    isAddFormOpen.value = false;
    dangerFeedback.value = '已清空所有投資資料庫資料（日常收支記帳資料未受影響）';
    await loadInvestmentOverview();
  } finally {
    isClearingData.value = false;
  }
}

function syncDialogElement(el: HTMLDialogElement | null, shouldOpen: boolean) {
  if (!el) return;
  if (shouldOpen) {
    if (typeof el.showModal === 'function') {
      if (!el.open) el.showModal();
    } else {
      el.setAttribute('open', '');
    }
  } else {
    if (typeof el.close === 'function' && el.open) {
      el.close();
    } else {
      el.removeAttribute('open');
    }
  }
}

const isBackupPreviewOpen = computed(() => backupPreviewData.value !== null);
const isClearDialogOpen = computed(() => clearConfirmStep.value !== 'idle');

watch(
  isBackupPreviewOpen,
  (open) => syncDialogElement(backupPreviewDialogRef.value, open),
  { flush: 'post' },
);

watch(
  isClearDialogOpen,
  (open) => syncDialogElement(clearConfirmDialogRef.value, open),
  { flush: 'post' },
);

onMounted(async () => {
  syncLegacyPnlSchemePreference();
  await Promise.all([loadInvestmentOverview(), loadTrackedAssets()]);
});
</script>

<template>
  <article class="space-y-4">
    <!-- 1. 投資帳戶管理區塊 -->
    <section class="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
      <header class="flex items-center justify-between gap-2">
        <hgroup>
          <h2 class="text-sm font-bold text-slate-800">投資帳戶管理</h2>
          <p class="text-[11px] text-slate-500">管理各券商或複委託帳戶之起始資金與基準日</p>
        </hgroup>
        <button
          type="button"
          data-testid="btn-open-add-account"
          class="rounded-xl bg-teal-600 px-3 py-2 text-xs font-bold text-white hover:bg-teal-700"
          @click="openAddAccountForm"
        >
          新增帳戶
        </button>
      </header>

      <!-- 帳戶操作訊息 -->
      <div
        v-if="accountFeedback"
        role="alert"
        class="rounded-xl border p-2.5 text-xs font-medium"
        :class="
          accountFeedback.type === 'error'
            ? 'border-rose-200 bg-rose-50 text-rose-700'
            : 'border-emerald-200 bg-emerald-50 text-emerald-700'
        "
      >
        {{ accountFeedback.message }}
      </div>

      <!-- 新增帳戶表單 -->
      <div
        v-if="isAddFormOpen"
        data-testid="add-account-form"
        class="rounded-xl border border-teal-200 bg-teal-50/50 p-3 space-y-2.5"
      >
        <div class="text-xs font-bold text-teal-900">建立新投資帳戶</div>
        <div class="grid grid-cols-1 gap-2">
          <div>
            <label for="inv-account-name" class="block text-[11px] font-semibold text-slate-600 mb-1">
              帳戶名稱
            </label>
            <input
              id="inv-account-name"
              v-model="newAccountForm.name"
              type="text"
              data-testid="input-account-name"
              placeholder="請輸入帳戶名稱（例如：永豐台股）"
              class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
            />
          </div>
          <div class="grid grid-cols-2 gap-2">
            <div>
              <label for="inv-account-capital" class="block text-[11px] font-semibold text-slate-600 mb-1">
                起始資金 (TWD)
              </label>
              <input
                id="inv-account-capital"
                v-model="newAccountForm.initialCapitalTwd"
                type="number"
                min="0"
                step="1"
                data-testid="input-account-capital"
                class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
              />
            </div>
            <div>
              <label for="inv-account-date" class="block text-[11px] font-semibold text-slate-600 mb-1">
                起始基準日
              </label>
              <input
                id="inv-account-date"
                v-model="newAccountForm.initialCapitalDate"
                type="date"
                data-testid="input-account-date"
                class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
              />
            </div>
          </div>
          <div>
            <label for="inv-account-note" class="block text-[11px] font-semibold text-slate-600 mb-1">
              備註（選填）
            </label>
            <input
              id="inv-account-note"
              v-model="newAccountForm.note"
              type="text"
              placeholder="選填備註"
              class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
            />
          </div>
        </div>
        <div class="flex justify-end gap-2 pt-1">
          <button
            type="button"
            class="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50"
            @click="isAddFormOpen = false"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="btn-submit-account"
            class="rounded-lg bg-teal-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-teal-700"
            @click="handleCreateAccount"
          >
            新增
          </button>
        </div>
      </div>

      <!-- 帳戶列表 -->
      <div v-if="accounts.length === 0" class="rounded-xl bg-slate-50 p-4 text-center text-xs text-slate-500">
        目前尚未建立任何投資帳戶，請點擊上方「新增帳戶」建立。
      </div>
      <ul v-else class="divide-y divide-slate-100 rounded-xl border border-slate-200">
        <li
          v-for="acc in accounts"
          :key="acc.id"
          :data-testid="`account-item-${acc.id}`"
          class="p-3 space-y-2"
        >
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="text-xs font-bold text-slate-800 truncate">{{ acc.name }}</div>
              <div class="text-[11px] text-slate-500">
                起始資金 NT$ {{ acc.initialCapitalTwd.toLocaleString('zh-TW') }} · 基準日 {{ acc.initialCapitalDate }}
              </div>
              <div v-if="acc.note" class="text-[11px] text-slate-400 truncate">{{ acc.note }}</div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                class="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                @click="startEditAccount(acc)"
              >
                編輯
              </button>
              <button
                type="button"
                class="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100"
                @click="handleDeleteAccount(acc)"
              >
                刪除
              </button>
            </div>
          </div>

          <!-- 內建行內編輯表單 -->
          <div
            v-if="editingAccountId === acc.id"
            class="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2"
          >
            <div class="grid grid-cols-1 gap-2">
              <div>
                <label
                  :for="`edit-account-name-${acc.id}`"
                  class="block text-[11px] font-semibold text-slate-600 mb-1"
                >
                  帳戶名稱
                </label>
                <input
                  :id="`edit-account-name-${acc.id}`"
                  v-model="editAccountForm.name"
                  type="text"
                  data-testid="input-edit-account-name"
                  placeholder="帳戶名稱"
                  class="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-800"
                />
              </div>
              <div class="grid grid-cols-2 gap-2">
                <div>
                  <label
                    :for="`edit-account-capital-${acc.id}`"
                    class="block text-[11px] font-semibold text-slate-600 mb-1"
                  >
                    起始資金 (TWD)
                  </label>
                  <input
                    :id="`edit-account-capital-${acc.id}`"
                    v-model="editAccountForm.initialCapitalTwd"
                    type="number"
                    min="0"
                    step="1"
                    data-testid="input-edit-account-capital"
                    class="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-800"
                  />
                </div>
                <div>
                  <label
                    :for="`edit-account-date-${acc.id}`"
                    class="block text-[11px] font-semibold text-slate-600 mb-1"
                  >
                    起始基準日
                  </label>
                  <input
                    :id="`edit-account-date-${acc.id}`"
                    v-model="editAccountForm.initialCapitalDate"
                    type="date"
                    data-testid="input-edit-account-date"
                    class="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-800"
                  />
                </div>
              </div>
              <div>
                <label
                  :for="`edit-account-note-${acc.id}`"
                  class="block text-[11px] font-semibold text-slate-600 mb-1"
                >
                  備註（選填）
                </label>
                <input
                  :id="`edit-account-note-${acc.id}`"
                  v-model="editAccountForm.note"
                  type="text"
                  placeholder="備註（選填）"
                  class="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-800"
                />
              </div>
            </div>
            <div class="flex justify-end gap-2">
              <button
                type="button"
                class="rounded-lg border border-slate-200 bg-white px-3 py-1 text-[11px] font-semibold text-slate-600"
                @click="cancelEditAccount"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="btn-save-account"
                class="rounded-lg bg-teal-600 px-3 py-1 text-[11px] font-bold text-white hover:bg-teal-700"
                @click="handleSaveEditAccount"
              >
                儲存
              </button>
            </div>
          </div>
        </li>
      </ul>
    </section>

    <!-- 2. 盈虧顯示設定 -->
    <section class="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-2.5">
      <div>
        <h2 class="text-sm font-bold text-slate-800">盈虧顯示</h2>
      </div>
      <div class="grid grid-cols-2 gap-2">
        <button
          type="button"
          data-testid="pnl-scheme-green-up"
          :aria-pressed="pnlScheme === 'green_up'"
          class="rounded-xl border px-3 py-2.5 text-xs font-bold transition-colors"
          :class="
            pnlScheme === 'green_up'
              ? 'border-teal-600 bg-teal-50 text-teal-800'
              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
          "
          @click="setPnlScheme('green_up')"
        >
          綠賺紅賠
        </button>
        <button
          type="button"
          data-testid="pnl-scheme-red-up"
          :aria-pressed="pnlScheme === 'red_up'"
          class="rounded-xl border px-3 py-2.5 text-xs font-bold transition-colors"
          :class="
            pnlScheme === 'red_up'
              ? 'border-teal-600 bg-teal-50 text-teal-800'
              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
          "
          @click="setPnlScheme('red_up')"
        >
          紅賺綠賠
        </button>
      </div>
    </section>

    <!-- 3. 投資標的管理（代號統一由 KV 對照表或行情回補提供名稱，不開放手動改名） -->
    <section
      data-testid="investment-symbols-section"
      class="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3"
    >
      <div>
        <h2 class="text-sm font-bold text-slate-800">投資標的管理</h2>
        <p class="text-[11px] text-slate-500">
          以代號或名稱檢索新增常用標的（公開名稱自動對照 Cloudflare KV）；刪除不影響既有歷史紀錄
        </p>
      </div>

      <div
        v-if="symbolFeedback"
        role="alert"
        class="rounded-xl border p-2.5 text-xs font-medium"
        :class="
          symbolFeedback.type === 'error'
            ? 'border-rose-200 bg-rose-50 text-rose-700'
            : 'border-emerald-200 bg-emerald-50 text-emerald-700'
        "
      >
        {{ symbolFeedback.message }}
      </div>

      <!-- 新增標的輸入列（代號或名稱即時檢索） -->
      <div class="flex flex-col sm:flex-row sm:items-start gap-2">
        <div class="flex-1 min-w-0">
          <SymbolSearchInput
            v-model="newSymbolInput"
            v-model:asset-name="newPublicAssetName"
            input-name="newManagedSymbol"
            input-test-id="input-new-symbol-code"
            placeholder="輸入代號或名稱檢索（如 0050、台積電、VOO）"
            :local-symbols="managedSymbols"
          />
        </div>
        <button
          type="button"
          data-testid="btn-add-managed-symbol"
          class="rounded-lg bg-teal-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-teal-700 shrink-0"
          @click="handleAddManagedSymbol"
        >
          新增
        </button>
      </div>

      <div
        v-if="managedSymbols.length === 0"
        class="rounded-xl bg-slate-50 p-4 text-center text-xs text-slate-500"
      >
        尚無已管理的投資標的（記帳時也會自動記錄）。
      </div>

      <ul v-else class="divide-y divide-slate-100 rounded-xl border border-slate-200 max-h-72 overflow-y-auto">
        <li
          v-for="sym in managedSymbols"
          :key="sym.id ?? sym.symbol"
          :data-testid="`managed-symbol-${sym.symbol}`"
          class="p-2.5 space-y-2"
        >
          <div class="flex items-center justify-between gap-2 text-xs">
            <div class="min-w-0 flex items-center gap-2">
              <button
                type="button"
                :data-testid="`btn-prefer-symbol-${sym.symbol}`"
                :aria-pressed="isPreferredSymbol(sym.symbol)"
                :title="isPreferredSymbol(sym.symbol) ? '目前常用' : '設為常用'"
                :aria-label="isPreferredSymbol(sym.symbol) ? '目前常用' : '設為常用'"
                class="px-1.5 py-1 rounded-lg transition-colors text-sm leading-none shrink-0"
                :class="
                  isPreferredSymbol(sym.symbol)
                    ? 'text-amber-500 bg-amber-50/70'
                    : 'text-slate-300 hover:text-amber-500 hover:bg-amber-50'
                "
                @click="togglePreferredSymbol(sym.symbol)"
              >
                {{ isPreferredSymbol(sym.symbol) ? '★' : '☆' }}
              </button>
              <span class="font-bold text-slate-900">{{ sym.symbol }}</span>
              <span v-if="sym.assetName" class="text-slate-500 truncate">{{ sym.assetName }}</span>
              <span
                :data-testid="`managed-symbol-alias-${sym.symbol}`"
                class="hidden sm:inline-block rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 truncate max-w-[120px]"
                title="文件檢視顯示代稱"
              >
                {{ getEffectiveSymbolAlias(sym.symbol) }}
              </span>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button
                type="button"
                :data-testid="`btn-edit-alias-${sym.symbol}`"
                class="rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                @click="
                  editingAliasSymbol === sym.symbol
                    ? cancelEditSymbolAlias()
                    : startEditSymbolAlias(sym.symbol)
                "
              >
                假名
              </button>
              <button
                v-if="sym.id !== undefined"
                type="button"
                :data-testid="`btn-delete-symbol-${sym.symbol}`"
                class="rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                @click="handleDeleteManagedSymbol(sym)"
              >
                刪除
              </button>
            </div>
          </div>

          <div
            v-if="editingAliasSymbol === sym.symbol"
            :data-testid="`alias-editor-${sym.symbol}`"
            class="flex flex-wrap items-center gap-1.5 rounded-lg bg-slate-50 border border-slate-200 p-2 text-xs"
          >
            <input
              v-model="editingAliasDraft"
              type="text"
              :data-testid="`input-alias-${sym.symbol}`"
              :maxlength="MAX_SYMBOL_ALIAS_LENGTH"
              :placeholder="`預設：${generateDefaultStealthAlias(sym.symbol)}`"
              aria-label="自訂文件假名"
              class="flex-1 min-w-[140px] rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-mono text-slate-800 focus:border-teal-500 focus:outline-none"
              @keyup.enter="saveEditSymbolAlias(sym.symbol)"
              @keyup.esc="cancelEditSymbolAlias"
            />
            <button
              type="button"
              :data-testid="`btn-save-alias-${sym.symbol}`"
              class="rounded-md bg-teal-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-teal-700"
              @click="saveEditSymbolAlias(sym.symbol)"
            >
              儲存
            </button>
            <button
              type="button"
              :data-testid="`btn-reset-alias-${sym.symbol}`"
              class="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
              @click="resetEditSymbolAlias(sym.symbol)"
            >
              重設
            </button>
          </div>
        </li>
      </ul>
      <div class="pt-2 border-t border-slate-100 space-y-2" data-testid="managed-market-indices-section">
        <div class="flex items-center justify-between">
          <h3 class="text-xs font-bold text-slate-700">系統追蹤各國指數</h3>
          <span class="text-[11px] text-slate-400">固定顯示於文件檢視（可自訂假名）</span>
        </div>
        <ul class="divide-y divide-slate-100 rounded-xl border border-slate-200 max-h-56 overflow-y-auto">
          <li
            v-for="idx in managedMarketIndices"
            :key="`managed-idx-${idx.symbol}`"
            :data-testid="`managed-index-${idx.symbol}`"
            class="p-2.5 space-y-2"
          >
            <div class="flex items-center justify-between gap-2 text-xs">
              <div class="min-w-0 flex items-center gap-2">
                <span class="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 shrink-0">
                  指數
                </span>
                <span class="font-bold text-slate-900">{{ idx.symbol }}</span>
                <span class="text-slate-500 truncate">{{ idx.assetName }}</span>
                <span
                  :data-testid="`managed-symbol-alias-${idx.symbol}`"
                  class="hidden sm:inline-block rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 truncate max-w-[120px]"
                  title="文件檢視顯示代稱"
                >
                  {{ getEffectiveSymbolAlias(idx.symbol) }}
                </span>
              </div>
              <button
                type="button"
                :data-testid="`btn-edit-alias-${idx.symbol}`"
                class="rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-800 shrink-0"
                @click="
                  editingAliasSymbol === idx.symbol
                    ? cancelEditSymbolAlias()
                    : startEditSymbolAlias(idx.symbol)
                "
              >
                假名
              </button>
            </div>

            <div
              v-if="editingAliasSymbol === idx.symbol"
              :data-testid="`alias-editor-${idx.symbol}`"
              class="flex flex-wrap items-center gap-1.5 rounded-lg bg-slate-50 border border-slate-200 p-2 text-xs"
            >
              <input
                v-model="editingAliasDraft"
                type="text"
                :data-testid="`input-alias-${idx.symbol}`"
                :maxlength="MAX_SYMBOL_ALIAS_LENGTH"
                :placeholder="`預設：${generateDefaultStealthAlias(idx.symbol)}`"
                aria-label="自訂文件假名"
                class="flex-1 min-w-[140px] rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-mono text-slate-800 focus:border-teal-500 focus:outline-none"
                @keyup.enter="saveEditSymbolAlias(idx.symbol)"
                @keyup.esc="cancelEditSymbolAlias"
              />
              <button
                type="button"
                :data-testid="`btn-save-alias-${idx.symbol}`"
                class="rounded-md bg-teal-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-teal-700"
                @click="saveEditSymbolAlias(idx.symbol)"
              >
                儲存
              </button>
              <button
                type="button"
                :data-testid="`btn-reset-alias-${idx.symbol}`"
                class="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
                @click="resetEditSymbolAlias(idx.symbol)"
              >
                重設
              </button>
            </div>
          </li>
        </ul>
      </div>
    </section>

    <!-- 4. 公開行情追蹤清單（Cloudflare D1 500 檔排程用） -->
    <section
      data-testid="tracked-assets-section"
      class="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3"
    >
      <header class="flex items-center justify-between gap-2">
        <div>
          <h2 class="text-sm font-bold text-slate-800">公開行情追蹤清單（Cloudflare D1 500 檔排程用）</h2>
          <p class="text-[11px] text-slate-500">
            固定追蹤 0050 及成分股、主要大盤指數，結合使用者持倉採 LRU 總上限 500 檔（目前啟用 {{ activeTrackedCount }} / 500 檔）
          </p>
        </div>
        <button
          type="button"
          data-testid="btn-refresh-tracked-assets"
          :disabled="isLoadingTracked"
          class="shrink-0 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          @click="loadTrackedAssets(true)"
        >
          {{ isLoadingTracked ? '載入中...' : '重新整理' }}
        </button>
      </header>

      <div v-if="trackedAssets.length > 0" class="space-y-2">
        <input
          v-model="trackedSearchQuery"
          type="search"
          data-testid="input-search-tracked-assets"
          placeholder="依代號、名稱或類型（如 指數）篩選追蹤清單..."
          class="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-800 focus:border-teal-500 focus:bg-white focus:outline-none"
        />
        <div class="flex flex-wrap items-center gap-1.5 text-[11px]">
          <button
            type="button"
            data-testid="tracked-filter-all"
            class="rounded-lg border px-2.5 py-1 font-semibold transition-colors"
            :class="
              trackedTypeFilter === 'all'
                ? 'border-teal-600 bg-teal-50 text-teal-800'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            "
            @click="trackedTypeFilter = 'all'"
          >
            全部 ({{ trackedAssets.length }})
          </button>
          <button
            type="button"
            data-testid="tracked-filter-index"
            class="rounded-lg border px-2.5 py-1 font-semibold transition-colors"
            :class="
              trackedTypeFilter === 'index'
                ? 'border-teal-600 bg-teal-50 text-teal-800'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            "
            @click="trackedTypeFilter = 'index'"
          >
            大盤指數 ({{ trackedIndexCount }})
          </button>
          <button
            type="button"
            data-testid="tracked-filter-tw"
            class="rounded-lg border px-2.5 py-1 font-semibold transition-colors"
            :class="
              trackedTypeFilter === 'tw'
                ? 'border-teal-600 bg-teal-50 text-teal-800'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            "
            @click="trackedTypeFilter = 'tw'"
          >
            台股
          </button>
          <button
            type="button"
            data-testid="tracked-filter-us-other"
            class="rounded-lg border px-2.5 py-1 font-semibold transition-colors"
            :class="
              trackedTypeFilter === 'us_other'
                ? 'border-teal-600 bg-teal-50 text-teal-800'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            "
            @click="trackedTypeFilter = 'us_other'"
          >
            美股與其他
          </button>
        </div>
      </div>

      <div
        v-if="trackedErrorMessage"
        role="alert"
        class="rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-xs font-medium text-amber-800"
      >
        {{ trackedErrorMessage }}
      </div>

      <div
        v-if="isLoadingTracked && trackedAssets.length === 0"
        class="rounded-xl bg-slate-50 p-4 text-center text-xs text-slate-500"
      >
        正在讀取公開行情追蹤清單...
      </div>

      <div
        v-else-if="trackedAssets.length === 0"
        class="rounded-xl bg-slate-50 p-4 text-center text-xs text-slate-500"
      >
        目前尚無已登記之追蹤標的（於持倉頁同步最新報價後將自動納入排程）。
      </div>

      <div
        v-else-if="filteredTrackedAssets.length === 0"
        class="rounded-xl bg-slate-50 p-4 text-center text-xs text-slate-500"
      >
        查無符合搜尋條件之追蹤標的。
      </div>

      <ul v-else class="divide-y divide-slate-100 rounded-xl border border-slate-200 max-h-96 overflow-y-auto">
        <li
          v-for="item in filteredTrackedAssets"
          :key="item.symbol"
          :data-testid="`tracked-asset-${item.symbol}`"
          class="p-3 space-y-1"
        >
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 space-y-0.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-xs font-extrabold text-slate-900">{{ item.symbol }}</span>
                <span v-if="item.assetName" class="text-xs font-medium text-slate-600 truncate">
                  {{ item.assetName }}
                </span>
                <span class="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                  {{ getTrackedAssetTypeLabel(item.assetType) }}
                </span>
              </div>
              <div class="text-[11px] text-slate-500 space-x-2">
                <span>報價來源：{{ item.lastSource || '尚未同步' }}</span>
                <span>·</span>
                <span class="tabular-nums">
                  上次更新：{{ item.lastFetchedDate || '尚無紀錄' }}
                </span>
              </div>
              <p v-if="item.lastError" class="text-[11px] font-medium text-rose-600">
                異常訊息：{{ item.lastError }}
              </p>
            </div>

            <span
              class="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold"
              :class="getTrackedStatusBadge(item).classes"
            >
              {{ getTrackedStatusBadge(item).label }}
            </span>
          </div>
        </li>
      </ul>
    </section>

    <!-- 5. 資料維護（匯入、匯出、備份、本機快取與危險操作區） -->
    <section
      data-testid="data-maintenance-section"
      class="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-4"
    >
      <div>
        <h2 class="text-sm font-bold text-slate-800">資料維護</h2>
        <p class="text-[11px] text-slate-500">
          投資資料獨立存放於本機 SandDollarInvestmentDB（目前共 {{ eventCount }} 筆交易事件）
        </p>
      </div>

      <!-- 備份操作回饋 -->
      <div
        v-if="backupFeedback"
        role="alert"
        class="rounded-xl border p-2.5 text-xs font-medium"
        :class="
          backupFeedback.type === 'error'
            ? 'border-rose-200 bg-rose-50 text-rose-700'
            : 'border-emerald-200 bg-emerald-50 text-emerald-700'
        "
      >
        {{ backupFeedback.message }}
      </div>

      <!-- ① 資料匯入 -->
      <div class="space-y-2">
        <div class="text-xs font-bold text-slate-700">資料匯入</div>
        <button
          type="button"
          data-testid="btn-open-import-wizard"
          class="w-full rounded-xl border border-teal-200 bg-teal-50 px-3 py-2.5 text-xs font-bold text-teal-800 hover:bg-teal-100"
          @click="isWizardOpen = true"
        >
          匯入外部交易明細
        </button>
      </div>

      <!-- ② 匯出 -->
      <div class="space-y-2 pt-2 border-t border-slate-100">
        <div class="text-xs font-bold text-slate-700">匯出</div>
        <div class="grid grid-cols-2 gap-2">
          <button
            type="button"
            data-testid="btn-export-events-csv"
            class="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            @click="handleExportEventsCsv"
          >
            匯出交易明細 CSV
          </button>
          <button
            type="button"
            data-testid="btn-export-pnl-csv"
            class="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            @click="handleExportRealizedPnlCsv"
          >
            匯出已實現損益 CSV
          </button>
        </div>
      </div>

      <!-- ③ 備份 -->
      <div class="space-y-2 pt-2 border-t border-slate-100">
        <div class="text-xs font-bold text-slate-700">備份</div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <button
            type="button"
            data-testid="btn-export-inv-backup"
            class="rounded-xl bg-slate-800 px-3 py-2.5 text-xs font-bold text-white hover:bg-slate-900"
            @click="handleExportInvestmentBackup"
          >
            匯出投資備份 (JSON)
          </button>

          <label
            class="cursor-pointer rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-center text-xs font-bold text-slate-700 hover:bg-slate-50"
          >
            <span>匯入投資備份（安全合併）</span>
            <input
              ref="backupFileInputRef"
              type="file"
              accept=".json,application/json"
              data-testid="input-import-inv-backup"
              class="sr-only"
              @change="handleSelectBackupFile"
            />
          </label>
        </div>
      </div>

      <!-- ④ 本機快取與資料維護 -->
      <div class="space-y-3 pt-2 border-t border-slate-100">
        <div>
          <div class="text-xs font-bold text-slate-700">本機快取與資料維護</div>
          <p class="text-[11px] text-slate-500">目前本機暫存 {{ snapshotCount }} 筆市場股價與匯率快照</p>
          <p v-if="syncMeta?.lastSyncedAt" class="text-[11px] text-slate-400">
            最後雲端備份同步：{{ new Date(syncMeta.lastSyncedAt).toLocaleString('zh-TW') }}
          </p>
        </div>

        <button
          type="button"
          data-testid="btn-sync-market-backup"
          :disabled="isSyncingBackup"
          class="w-full rounded-xl border border-cyan-300 bg-cyan-50 px-3 py-2.5 text-xs font-bold text-cyan-900 hover:bg-cyan-100 disabled:opacity-50"
          @click="handleManualBackupSync"
        >
          {{ isSyncingBackup ? '檢查與同步中...' : '立即檢查並同步雲端行情備份' }}
        </button>

        <button
          type="button"
          data-testid="btn-clear-market-cache"
          class="w-full rounded-xl border border-amber-300 bg-amber-50 px-3 py-2.5 text-xs font-bold text-amber-900 hover:bg-amber-100"
          @click="handleClearMarketCache"
        >
          清除本機行情快取（保留帳戶與交易）
        </button>

        <div
          v-if="cacheFeedback"
          class="rounded-xl border border-emerald-200 bg-emerald-50 p-2.5 text-xs font-medium text-emerald-700"
        >
          {{ cacheFeedback }}
        </div>

        <!-- 危險清空區 -->
        <div class="rounded-xl border border-rose-200 bg-rose-50/60 p-3 space-y-2">
          <div class="text-xs font-bold text-rose-800">危險操作區</div>
          <p class="text-[11px] text-rose-700 leading-relaxed">
            清空投資資料庫將永久刪除所有投資帳戶、交易事件與行情快照，絕不會影響您的日常收支記帳資料。
          </p>
          <button
            type="button"
            data-testid="btn-clear-inv-data"
            class="w-full rounded-xl bg-rose-600 px-3 py-2.5 text-xs font-bold text-white hover:bg-rose-700"
            @click="openClearConfirmStep1"
          >
            清空所有投資資料
          </button>
          <div
            v-if="dangerFeedback"
            class="rounded-lg border border-emerald-200 bg-white p-2 text-xs font-medium text-emerald-700"
          >
            {{ dangerFeedback }}
          </div>
        </div>
      </div>
    </section>

    <!-- 券商 CSV 3 步驟匯入精靈 -->
    <InvestmentImportWizardModal
      :is-open="isWizardOpen"
      :accounts="accounts"
      @close="isWizardOpen = false"
      @imported="handleWizardImported"
    />

    <!-- 投資備份安全合併預覽確認原生 <dialog> -->
    <dialog
      ref="backupPreviewDialogRef"
      data-testid="inv-backup-preview-dialog"
      aria-labelledby="inv-backup-preview-title"
      class="inv-settings-dialog m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl border border-slate-200 bg-white p-0 text-slate-800 shadow-xl"
      @close="handleCancelBackupPreview"
    >
      <div v-if="backupPreviewData" class="flex flex-col">
        <header class="bg-teal-700 px-4 py-3.5 text-white">
          <h1 id="inv-backup-preview-title" class="text-base font-bold">
            投資備份合併匯入預覽
          </h1>
        </header>
        <div class="p-4 space-y-3 text-xs">
          <p class="rounded-xl border border-teal-100 bg-teal-50 p-3 font-medium text-teal-900">
            採用安全合併模式：保留本機既有投資資料，僅加入尚未存在的新項目並自動重編內部關聯 ID。
          </p>
          <p v-if="pendingBackupFileName" class="text-slate-500 break-all">
            來源檔案：{{ pendingBackupFileName }}
          </p>
          <div class="grid grid-cols-2 gap-2 text-center">
            <div class="rounded-xl border border-teal-200 bg-teal-50 p-2.5">
              <div class="text-[11px] text-teal-700">預計新增</div>
              <div class="text-lg font-extrabold text-teal-800">{{ backupPreviewData.totalToAdd }} 筆</div>
            </div>
            <div class="rounded-xl border border-slate-200 bg-slate-50 p-2.5">
              <div class="text-[11px] text-slate-500">已存在略過</div>
              <div class="text-lg font-extrabold text-slate-700">{{ backupPreviewData.totalSkipped }} 筆</div>
            </div>
          </div>
          <ul class="space-y-1 rounded-xl border border-slate-200 bg-slate-50 p-3 text-[11px] text-slate-700">
            <li class="flex justify-between">
              <span>投資帳戶</span>
              <span>新增 {{ backupPreviewData.toAddCount.accounts }} / 略過 {{ backupPreviewData.skippedCount.accounts }}</span>
            </li>
            <li class="flex justify-between">
              <span>交易與帳務事件</span>
              <span>新增 {{ backupPreviewData.toAddCount.events }} / 略過 {{ backupPreviewData.skippedCount.events }}</span>
            </li>
            <li class="flex justify-between">
              <span>股價快照</span>
              <span>新增 {{ backupPreviewData.toAddCount.priceSnapshots }} / 略過 {{ backupPreviewData.skippedCount.priceSnapshots }}</span>
            </li>
            <li class="flex justify-between">
              <span>匯率快照</span>
              <span>新增 {{ backupPreviewData.toAddCount.fxSnapshots }} / 略過 {{ backupPreviewData.skippedCount.fxSnapshots }}</span>
            </li>
          </ul>
        </div>
        <footer class="flex gap-2 border-t border-slate-100 bg-slate-50 p-4">
          <button
            type="button"
            data-testid="btn-cancel-inv-backup-import"
            :disabled="isBackupImporting"
            class="flex-1 min-h-[44px] rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
            @click="handleCancelBackupPreview"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="btn-confirm-inv-backup-import"
            :disabled="isBackupImporting || backupPreviewData.totalToAdd === 0"
            class="flex-1 min-h-[44px] rounded-xl bg-teal-600 px-4 py-2 text-xs font-bold text-white hover:bg-teal-700 disabled:opacity-50"
            @click="handleConfirmBackupImport"
          >
            {{ isBackupImporting ? '合併寫入中...' : '確認匯入' }}
          </button>
        </footer>
      </div>
    </dialog>

    <!-- 清空投資資料二次確認原生 <dialog> -->
    <dialog
      ref="clearConfirmDialogRef"
      data-testid="inv-clear-confirm-dialog"
      aria-labelledby="inv-clear-confirm-title"
      class="inv-settings-dialog m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl border border-rose-200 bg-white p-0 text-slate-800 shadow-xl"
      @close="cancelClearConfirm"
    >
      <div v-if="clearConfirmStep !== 'idle'" class="flex flex-col">
        <header class="bg-rose-600 px-4 py-3.5 text-white">
          <h1 id="inv-clear-confirm-title" class="text-base font-bold">
            {{ clearConfirmStep === 'step1' ? '第一次確認：清空投資資料' : '第二次最終確認：永久刪除投資資料' }}
          </h1>
        </header>
        <div class="p-4 space-y-3 text-xs leading-relaxed text-slate-700">
          <template v-if="clearConfirmStep === 'step1'">
            <p class="font-bold text-rose-800">
              您確定要清空本機投資資料庫嗎？
            </p>
            <p>
              此操作將會清除投資帳戶、交易事件、股價快照與匯率快照；您的日常收支記帳資料將完全不受影響。建議先匯出投資備份再繼續。
            </p>
          </template>
          <template v-else>
            <p class="font-bold text-rose-800">
              最終防呆警示：此動作無法復原！
            </p>
            <p>
              按下「確認清空」後將立即刪除 SandDollarInvestmentDB 四張資料表之所有資料，日常記帳資料庫維持不變。
            </p>
          </template>
        </div>
        <footer class="flex gap-2 border-t border-slate-100 bg-slate-50 p-4">
          <template v-if="clearConfirmStep === 'step1'">
            <button
              type="button"
              data-testid="btn-cancel-clear-inv-1"
              class="flex-1 min-h-[44px] rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100"
              @click="cancelClearConfirm"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="btn-confirm-clear-inv-1"
              class="flex-1 min-h-[44px] rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-700"
              @click="proceedClearConfirmStep2"
            >
              確認繼續
            </button>
          </template>
          <template v-else>
            <button
              type="button"
              data-testid="btn-cancel-clear-inv-2"
              :disabled="isClearingData"
              class="flex-1 min-h-[44px] rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              @click="cancelClearConfirm"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="btn-confirm-clear-inv-2"
              :disabled="isClearingData"
              class="flex-1 min-h-[44px] rounded-xl bg-rose-700 px-4 py-2 text-xs font-bold text-white hover:bg-rose-800 disabled:opacity-50"
              @click="executeClearAllInvestmentData"
            >
              {{ isClearingData ? '清空中...' : '確認清空' }}
            </button>
          </template>
        </footer>
      </div>
    </dialog>
  </article>
</template>

<style>
/* 原生 <dialog> 背景捲動隔離：於 modal 與 ::backdrop 同時設定 overscroll-behavior: contain */
.inv-settings-dialog:modal {
  overscroll-behavior: contain;
}

.inv-settings-dialog::backdrop {
  background: rgba(15, 23, 42, 0.55);
  overflow: hidden;
  overscroll-behavior: contain;
}
</style>
