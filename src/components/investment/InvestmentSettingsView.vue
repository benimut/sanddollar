<script setup lang="ts">
/**
 * @file InvestmentSettingsView.vue
 * @description 投資模組設定、帳戶管理、CSV 匯入／匯出、獨立備份還原與危險清空管理視圖元件
 *
 * 核心職責：
 * 1. 投資帳戶管理：內建新增、編輯與刪除帳戶表單（受 ledgerEngine 全時間序與 ACCOUNT_IN_USE 保護）。
 * 2. 券商／標準 CSV 交易匯入：開啟 3 步驟匯入精靈視窗。
 * 3. 獨立投資 JSON 備份與合併預覽還原：僅支援安全合併確認視窗，不提供直接覆寫選項；另支援交易明細與已實現損益 CSV 匯出。
 * 4. 盈虧配色偏好：直接讀寫 localStorage（鍵：sanddollar_inv_pnl_scheme）切換綠賺紅賠（預設 'green_up'）／紅賺綠賠（'red_up'），並相容舊值 'intl'／'tw'。
 * 5. 快取與危險操作區：清除本機行情快取（保留帳戶與事件）及二次防呆確認清空投資資料庫（絕不觸碰日常記帳庫）。
 */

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
  updateInvestmentSymbol,
} from '@/db/investmentDb';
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
import {
  INVESTMENT_PNL_SCHEME_STORAGE_KEY,
  useInvestmentPreferences,
} from '@/investment/composables/useInvestmentPreferences';
import {
  checkAndSyncMarketBackup,
  fetchTrackedAssets,
  updateTrackedAsset,
  type TrackedAssetItem,
} from '@/investment/utils/marketApi';
import InvestmentImportWizardModal from './InvestmentImportWizardModal.vue';

/** 匯入備份 JSON 檔案大小上限（10 MB） */
const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024;

/** 共用投資模組盈虧色系與 Prefer 追蹤標的偏好 */
const {
  pnlScheme,
  setPnlScheme,
  preferredSymbols,
  togglePreferredSymbol,
  isPreferredSymbol,
} = useInvestmentPreferences();

/** 投資帳戶清單 */
const accounts = ref<InvestmentAccount[]>([]);
/** 已管理之投資標的清單 */
const managedSymbols = ref<InvestmentSymbolRecord[]>([]);
/** 投資標的管理表單與回饋狀態 */
const newSymbolInput = ref('');
const newAssetNameInput = ref('');
const editingSymbolId = ref<number | null>(null);
const editSymbolInput = ref('');
const editAssetNameInput = ref('');
const symbolFeedback = ref<{ type: 'success' | 'error'; message: string } | null>(null);

/** 投資事件總筆數摘要 */
const eventCount = ref(0);
/** 行情與匯率快取總筆數摘要 */
const snapshotCount = ref(0);

/** 帳戶管理回饋與錯誤訊息 */
const accountFeedback = ref<{ type: 'success' | 'error'; message: string } | null>(null);

/** 是否顯示新增帳戶表單 */
const isAddFormOpen = ref(false);
/** 新增帳戶表單欄位 */
const newAccountForm = ref({
  name: '',
  initialCapitalTwd: '0',
  initialCapitalDate: getTodayIsoDate(),
  note: '',
});

/** 正在編輯中之帳戶 ID */
const editingAccountId = ref<number | null>(null);
/** 編輯帳戶表單欄位 */
const editAccountForm = ref({
  name: '',
  initialCapitalTwd: '0',
  initialCapitalDate: getTodayIsoDate(),
  note: '',
});

/** 是否開啟 CSV 匯入精靈 */
const isWizardOpen = ref(false);

/** 投資備份合併預覽狀態 */
const backupPreviewDialogRef = ref<HTMLDialogElement | null>(null);
const pendingBackupJson = ref('');
const pendingBackupFileName = ref('');
const backupPreviewData = ref<InvestmentBackupPreviewData | null>(null);
const isBackupImporting = ref(false);
const backupFeedback = ref<{ type: 'success' | 'error'; message: string } | null>(null);
const backupFileInputRef = ref<HTMLInputElement | null>(null);

/** 行情快取清除與手動同步回饋 */
const cacheFeedback = ref('');
const syncMeta = ref<MarketSyncMetadata | null>(null);
const isSyncingBackup = ref(false);

/** 公開行情追蹤清單（Supabase 排程用）狀態 */
const trackedAssets = ref<TrackedAssetItem[]>([]);
const isLoadingTracked = ref(false);
const trackedErrorMessage = ref('');
const trackedUpdatingSymbol = ref<string | null>(null);

/** 二次確認清空投資資料庫步驟 */
const clearConfirmDialogRef = ref<HTMLDialogElement | null>(null);
const clearConfirmStep = ref<'idle' | 'step1' | 'step2'>('idle');
const isClearingData = ref(false);
const dangerFeedback = ref('');

/** 取得今日 YYYY-MM-DD 字串 */
function getTodayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 觸發文字檔下載 */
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

/** 載入帳戶、標的字典、事件統計與行情快取統計 */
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

/** 新增投資標的至字典資料庫 */
async function handleAddManagedSymbol(): Promise<void> {
  symbolFeedback.value = null;
  try {
    await addInvestmentSymbol(
      {
        symbol: newSymbolInput.value,
        assetName: newAssetNameInput.value,
      },
      investmentDb,
    );
    newSymbolInput.value = '';
    newAssetNameInput.value = '';
    await loadInvestmentOverview();
    symbolFeedback.value = { type: 'success', message: '已新增投資標的' };
  } catch (err) {
    symbolFeedback.value = {
      type: 'error',
      message: err instanceof Error ? err.message : '新增投資標的失敗',
    };
  }
}

/** 進入編輯指定投資標的模式 */
function startEditManagedSymbol(item: InvestmentSymbolRecord): void {
  if (item.id === undefined) return;
  editingSymbolId.value = item.id;
  editSymbolInput.value = item.symbol;
  editAssetNameInput.value = item.assetName ?? '';
  symbolFeedback.value = null;
}

/** 取消編輯投資標的 */
function cancelEditManagedSymbol(): void {
  editingSymbolId.value = null;
  editSymbolInput.value = '';
  editAssetNameInput.value = '';
}

/** 儲存投資標的修改並同步更新歷史交易事件 */
async function handleSaveManagedSymbol(id: number): Promise<void> {
  symbolFeedback.value = null;
  try {
    await updateInvestmentSymbol(
      id,
      {
        symbol: editSymbolInput.value,
        assetName: editAssetNameInput.value,
      },
      investmentDb,
    );
    editingSymbolId.value = null;
    await loadInvestmentOverview();
    symbolFeedback.value = { type: 'success', message: '已更新投資標的並同步歷史紀錄' };
  } catch (err) {
    symbolFeedback.value = {
      type: 'error',
      message: err instanceof Error ? err.message : '更新投資標的失敗',
    };
  }
}

/** 刪除指定投資標的（保留既有歷史交易事件） */
async function handleDeleteManagedSymbol(item: InvestmentSymbolRecord): Promise<void> {
  if (item.id === undefined) return;
  symbolFeedback.value = null;
  try {
    await deleteInvestmentSymbol(item.id, investmentDb);
    if (editingSymbolId.value === item.id) {
      cancelEditManagedSymbol();
    }
    await loadInvestmentOverview();
    symbolFeedback.value = { type: 'success', message: `已移除標的「${item.symbol}」` };
  } catch (err) {
    symbolFeedback.value = {
      type: 'error',
      message: err instanceof Error ? err.message : '刪除投資標的失敗',
    };
  }
}

/**
 * 同步檢查舊版 localStorage 盈虧偏好鍵值（相容舊值 'tw' -> 'red_up'）
 */
function syncLegacyPnlSchemePreference() {
  try {
    const saved = window.localStorage.getItem(INVESTMENT_PNL_SCHEME_STORAGE_KEY);
    if (saved === 'tw') {
      setPnlScheme('red_up');
    }
  } catch {
    // 受限環境忽略讀取異常
  }
}

/** 取得公開行情追蹤標的之資產類別繁體中文顯示標籤 */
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

/** 手動檢查並同步 Supabase 完整行情備份 */
async function handleManualBackupSync(): Promise<void> {
  if (isSyncingBackup.value) return;
  isSyncingBackup.value = true;
  cacheFeedback.value = '';
  try {
    const res = await checkAndSyncMarketBackup({ dbInstance: investmentDb });
    if (!res.ok) {
      cacheFeedback.value = res.message || '檢查 Supabase 備份狀態失敗';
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

/** 共用更新追蹤清單設定 helper（切換 isActive 或 providerHint） */
async function patchTrackedItem(
  symbol: string,
  patch: { isActive?: boolean; providerHint?: 'auto' | 'manual_only' },
): Promise<void> {
  if (trackedUpdatingSymbol.value) return;
  trackedUpdatingSymbol.value = symbol;
  trackedErrorMessage.value = '';
  try {
    const res = await updateTrackedAsset(symbol, patch);
    if (!res.ok || !res.item) {
      trackedErrorMessage.value = res.message || `更新追蹤標的「${symbol}」設定失敗`;
      return;
    }
    trackedAssets.value = trackedAssets.value.map((entry) =>
      entry.symbol === symbol ? res.item! : entry,
    );
  } finally {
    trackedUpdatingSymbol.value = null;
  }
}

/** 切換單一標的自動排程啟用／停用狀態 */
function handleToggleTrackedActive(item: TrackedAssetItem): void {
  void patchTrackedItem(item.symbol, { isActive: !item.isActive });
}

/** 切換單一標的抓取模式（auto ↔ manual_only） */
function handleToggleTrackedProvider(item: TrackedAssetItem): void {
  const nextHint = item.providerHint === 'manual_only' ? 'auto' : 'manual_only';
  void patchTrackedItem(item.symbol, { providerHint: nextHint });
}

/** 開啟或收合新增帳戶表單 */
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

/** 送出新增投資帳戶 */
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

/** 進入編輯帳戶模式 */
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

/** 取消編輯帳戶 */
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

/** 嘗試刪除投資帳戶（先執行 ACCOUNT_IN_USE 保護檢核） */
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

/** 匯入精靈完成寫入後刷新資料 */
async function handleWizardImported() {
  await loadInvestmentOverview();
}

/** 匯出獨立投資備份 JSON */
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

  if (file.size > MAX_IMPORT_FILE_BYTES) {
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

/** 取消合併預覽對話框 */
function handleCancelBackupPreview() {
  if (isBackupImporting.value) return;
  backupPreviewData.value = null;
  pendingBackupJson.value = '';
  pendingBackupFileName.value = '';
}

/** 確認執行合併還原寫入 */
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

/** 匯出所有投資交易明細 CSV */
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

/** 匯出已實現損益 CSV */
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

/** 清除本機行情與匯率快取（保留所有帳戶與交易事件） */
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

/** 啟動清空投資資料第一步確認 */
function openClearConfirmStep1() {
  dangerFeedback.value = '';
  clearConfirmStep.value = 'step1';
}

/** 進入清空投資資料第二步最終確認 */
function proceedClearConfirmStep2() {
  clearConfirmStep.value = 'step2';
}

/** 取消清空投資資料確認流程 */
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

/** 同步原生 <dialog> 開關狀態（相容無 showModal 之測試環境） */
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

    <!-- 3. 投資標的管理（代號與選填名稱，修改同步歷史事件、刪除不影響歷史） -->
    <section
      data-testid="investment-symbols-section"
      class="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3"
    >
      <div>
        <h2 class="text-sm font-bold text-slate-800">投資標的管理</h2>
        <p class="text-[11px] text-slate-500">
          統一管理代號與名稱（選填）；修改標的將同步更新歷史交易紀錄，刪除不影響既有紀錄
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

      <!-- 新增標的輸入列 -->
      <div class="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-2">
        <input
          v-model="newSymbolInput"
          type="text"
          data-testid="input-new-symbol-code"
          placeholder="代號（如 0050、2330）"
          class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-800"
          @keyup.enter="handleAddManagedSymbol"
        />
        <input
          v-model="newAssetNameInput"
          type="text"
          data-testid="input-new-symbol-name"
          placeholder="名稱（選填，如 元大台灣50）"
          class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-800"
          @keyup.enter="handleAddManagedSymbol"
        />
        <button
          type="button"
          data-testid="btn-add-managed-symbol"
          class="rounded-lg bg-teal-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-teal-700 shrink-0"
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

      <ul v-else class="divide-y divide-slate-100 rounded-xl border border-slate-200 max-h-60 overflow-y-auto">
        <li
          v-for="sym in managedSymbols"
          :key="sym.id ?? sym.symbol"
          :data-testid="`managed-symbol-${sym.symbol}`"
          class="p-2.5"
        >
          <div v-if="editingSymbolId === sym.id" class="space-y-2">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                v-model="editSymbolInput"
                type="text"
                data-testid="input-edit-symbol-code"
                placeholder="代號"
                class="rounded-lg border border-teal-500 bg-white px-2.5 py-1 text-xs text-slate-800"
                @keyup.enter="handleSaveManagedSymbol(sym.id!)"
              />
              <input
                v-model="editAssetNameInput"
                type="text"
                data-testid="input-edit-symbol-name"
                placeholder="名稱（選填）"
                class="rounded-lg border border-teal-500 bg-white px-2.5 py-1 text-xs text-slate-800"
                @keyup.enter="handleSaveManagedSymbol(sym.id!)"
              />
            </div>
            <div class="flex justify-end gap-1.5">
              <button
                type="button"
                class="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-600"
                @click="cancelEditManagedSymbol"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="btn-save-managed-symbol"
                class="rounded-lg bg-teal-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-teal-700"
                @click="handleSaveManagedSymbol(sym.id!)"
              >
                儲存
              </button>
            </div>
          </div>

          <div v-else class="flex items-center justify-between gap-2 text-xs">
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
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button
                v-if="sym.id !== undefined"
                type="button"
                :data-testid="`btn-edit-symbol-${sym.symbol}`"
                class="rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-500 hover:bg-teal-50 hover:text-teal-700"
                @click="startEditManagedSymbol(sym)"
              >
                編輯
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
        </li>
      </ul>
    </section>

    <!-- 4. 公開行情追蹤清單（Supabase 排程用） -->
    <section
      data-testid="tracked-assets-section"
      class="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3"
    >
      <header class="flex items-center justify-between gap-2">
        <div>
          <h2 class="text-sm font-bold text-slate-800">公開行情追蹤清單（Supabase 排程用）</h2>
          <p class="text-[11px] text-slate-500">
            管理自動抓取報價之排程追蹤標的與啟用狀態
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

      <ul v-else class="divide-y divide-slate-100 rounded-xl border border-slate-200">
        <li
          v-for="item in trackedAssets"
          :key="item.symbol"
          :data-testid="`tracked-asset-${item.symbol}`"
          class="p-3 space-y-2"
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

            <div class="flex flex-col items-end gap-1 shrink-0">
              <span
                class="rounded-full px-2 py-0.5 text-[10px] font-bold"
                :class="
                  item.isActive
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'bg-slate-100 text-slate-500 border border-slate-200'
                "
              >
                {{ item.isActive ? '排程啟用中' : '已暫停' }}
              </span>
              <span class="text-[10px] text-slate-400">
                {{ item.providerHint === 'manual_only' ? '僅手動模式' : '自動來源' }}
              </span>
            </div>
          </div>

          <div class="flex flex-wrap justify-end gap-1.5 pt-1">
            <button
              type="button"
              :disabled="trackedUpdatingSymbol === item.symbol"
              class="rounded-lg border px-2.5 py-1 text-[11px] font-bold transition-colors disabled:opacity-50"
              :class="
                item.isActive
                  ? 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
              "
              @click="handleToggleTrackedActive(item)"
            >
              {{ item.isActive ? '停用追蹤' : '啟用追蹤' }}
            </button>

            <button
              type="button"
              :disabled="trackedUpdatingSymbol === item.symbol"
              class="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              @click="handleToggleTrackedProvider(item)"
            >
              {{ item.providerHint === 'manual_only' ? '切換為自動' : '切換為手動' }}
            </button>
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
          {{ isSyncingBackup ? '檢查與同步中...' : '立即檢查並同步 Supabase 行情備份' }}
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
