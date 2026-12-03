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
import {
  addCategory,
  addIncomeSource,
  addPaymentMethod,
  db,
  getCategories,
  getIncomeSourceRecords,
  getPaymentMethods,
} from '@/db';
import {
  getAllTrackedAssetsCache,
  getInvestmentAccounts,
  getInvestmentEvents,
  getInvestmentSymbols,
  investmentDb,
} from '@/db/investmentDb';
import { CATHAY_SEC_TW_CSV_PLUGIN_ID } from '@/investment/importers/plugins/cathaySecTwCsvPlugin';
import { getBrokerImportPluginById, getBrokerImportPlugins } from '@/investment/importers/registry';
import { commitBrokerImport, previewBrokerImport } from '@/investment/importers/pipeline';
import { normalizeAssetNameForLookup } from '@/investment/importers/utils';
import type {
  BrokerImportPreviewResult,
  ImportRowDailySyncMeta,
  SymbolResolutionEntry,
  UnresolvedSymbolItem,
} from '@/investment/importers/types';
import {
  fetchMarketSplits,
  fetchTwSymbolDirectory,
  type SplitLookupAssetInput,
} from '@/investment/utils/marketApi';
import { classifyCloudflareJsonResponse, isBrowserOffline } from '@/utils/cloudflareApi';
import { sortStringsNaturally } from '@/utils/sort';
import {
  getInvestmentEventDisplayLabel,
  INVESTMENT_ASSET_TYPE_OPTIONS,
  type InvestmentAccount,
  type InvestmentAssetType,
  type InvestmentEvent,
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
/** 檔案上傳 <input type="file"> 元素參照（供寫入成功或關閉時強制清空） */
const fileInputRef = ref<HTMLInputElement | null>(null);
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

/** 預覽清單篩選模式：全部或僅錯誤與重複 */
const previewFilterMode = ref<'all' | 'issues'>('all');

/** 國泰台股名冊／本機字典股名基礎查表（未含手動覆寫） */
const baseSymbolLookupMap = ref<Map<string, SymbolResolutionEntry>>(new Map());
/** 依標的代號儲存之資產類型與市場別中繼資料（供去識別化分割查詢使用） */
const symbolMetaByCode = ref<
  Map<string, { assetType?: InvestmentAssetType; market?: 'TWSE' | 'TPEx'; assetName?: string }>
>(new Map());
/** 台股名冊離線或連線提醒（非阻斷） */
const symbolDirectoryNotice = ref('');
/** 是否已於目前開啟期間載入過三層股名來源 */
const hasLoadedSymbolDirectory = ref(false);
/** 使用者手動補填覆寫（key 為 normalizedName，優先序最高） */
const manualSymbolOverrides = ref<Record<string, SymbolResolutionEntry>>({});
/** 未對應標的補填面板輸入草稿（key 為 normalizedName） */
const manualDraftInputs = ref<Record<string, { symbol: string; assetType: InvestmentAssetType }>>({});

/** 歷史股票分割建議項目結構 */
interface SplitSuggestionItem {
  key: string;
  symbol: string;
  assetName?: string;
  date: string;
  actionKind: 'split' | 'reverse_split';
  ratioNumerator: number;
  ratioDenominator: number;
  selected: boolean;
  nearExistingWarning?: string;
}

/** 歷史股票分割建議清單 */
const splitSuggestions = ref<SplitSuggestionItem[]>([]);
/** 分割查詢非阻斷提醒訊息 */
const splitLookupMessage = ref('');
/** 前次已完成查詢的去重標的簽章（避免重複查詢覆蓋使用者微調） */
const lastSplitLookupKey = ref('');

/** 日常帳本選項清單（供預覽列逐筆設定與即時新增） */
const dailyExpenseCategories = ref<string[]>([]);
const dailyIncomeCategories = ref<string[]>([]);
const dailyPaymentMethods = ref<string[]>([]);
const dailyIncomeSources = ref<string[]>([]);

/** 逐筆日常同步覆寫設定（key 為 rowIndex） */
const rowDailySyncOverrides = ref<Record<number, Partial<ImportRowDailySyncMeta>>>({});
/** 停用同步至日常帳本之資料列 rowIndex 清單（不同步至日常） */
const disabledDailySyncRowIndices = ref<number[]>([]);
/** 保留曾具日常同步設定之列原始／最新中繼資料，避免取消勾選後遺失該列卡片 */
const syncableRowSnapshots = ref<Record<number, ImportRowDailySyncMeta>>({});

/** 逐筆內嵌新增日常選項狀態（key 為 rowIndex） */
const rowAddFieldState = ref<
  Record<
    number,
    { mode: 'category' | 'payment' | 'source' | null; inputValue: string; error: string }
  >
>({});

/** 步驟三 Cloudflare Access 授權狀態（僅於國泰 CSV 步驟三顯示提示） */
const accessAuthState = ref<'unknown' | 'checking' | 'authenticated' | 'required'>('unknown');

/** 預覽請求序號，確保快速變更設定時不會以舊預覽結果覆蓋新狀態 */
let previewRequestSeq = 0;
/** 歷史分割查詢遞增序號，防止非同步競態覆蓋 */
let splitLookupSeq = 0;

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

/** 是否為國泰證券台股 CSV 外掛 */
const isCathayPluginSelected = computed(
  () => selectedPluginId.value === CATHAY_SEC_TW_CSV_PLUGIN_ID,
);

/** 依篩選模式過濾後之預覽交易列 */
const filteredPreviewRows = computed(() => {
  const rows = previewResult.value?.rows ?? [];
  if (previewFilterMode.value === 'issues') {
    return rows.filter((row) => row.errors.length > 0 || row.isDuplicate);
  }
  return rows;
});

/** 獨立日常同步面板應顯示之交易列清單（包含已取消勾選但可重新勾回的列） */
const dailySyncPanelRows = computed(() => {
  const rows = previewResult.value?.rows ?? [];
  const disabledSet = new Set(disabledDailySyncRowIndices.value);
  return rows
    .map((row) => {
      const meta = row.dailySyncMeta ?? syncableRowSnapshots.value[row.rowIndex];
      if (!meta) return null;
      return {
        row,
        meta,
        enabled: !disabledSet.has(row.rowIndex),
      };
    })
    .filter(
      (item): item is { row: (typeof rows)[number]; meta: ImportRowDailySyncMeta; enabled: boolean } =>
        item !== null,
    );
});

/** 是否允許執行原子寫入 */
const canCommit = computed(() => {
  if (isProcessing.value || commitSummary.value !== null) return false;
  if (!previewResult.value) return false;
  return previewResult.value.valid && previewResult.value.eventsToCommit.length > 0;
});

/** 載入日常帳本之分類、支付方式與收入來源選項 */
async function loadDailySyncOptions() {
  const [expenseCats, incomeCats, methods, sources] = await Promise.all([
    getCategories('expense'),
    getCategories('income'),
    getPaymentMethods(),
    getIncomeSourceRecords(),
  ]);
  dailyExpenseCategories.value = sortStringsNaturally(expenseCats.map((c) => c.name));
  dailyIncomeCategories.value = sortStringsNaturally(incomeCats.map((c) => c.name));
  dailyPaymentMethods.value = sortStringsNaturally(Array.isArray(methods) ? methods : []);
  dailyIncomeSources.value = sortStringsNaturally(sources.map((s) => s.name));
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

/** 清除敏感檔案位元組、預覽明細、分割建議與手動對應暫存 */
function clearSensitiveImportState() {
  rawFileBytes.value = null;
  selectedFileName.value = '';
  if (fileInputRef.value) {
    fileInputRef.value.value = '';
  }
  forceDuplicateIndices.value = [];
  if (previewResult.value) {
    previewResult.value = {
      ...previewResult.value,
      rows: [],
      eventsToCommit: [],
      commitDailySyncMetas: undefined,
      commitTempIds: undefined,
    };
  }
  previewResult.value = null;
  previewFilterMode.value = 'all';
  splitSuggestions.value = [];
  splitLookupMessage.value = '';
  lastSplitLookupKey.value = '';
  manualSymbolOverrides.value = {};
  manualDraftInputs.value = {};
  rowDailySyncOverrides.value = {};
  disabledDailySyncRowIndices.value = [];
  syncableRowSnapshots.value = {};
  rowAddFieldState.value = {};
  symbolDirectoryNotice.value = '';
  splitLookupSeq += 1;
}

/** 重置精靈狀態（重新開啟時呼叫） */
function resetWizardState() {
  currentStep.value = 1;
  selectedPluginId.value = plugins[0]?.id ?? 'sand_dollar_csv';
  clearSensitiveImportState();
  baseSymbolLookupMap.value = new Map();
  symbolMetaByCode.value = new Map();
  hasLoadedSymbolDirectory.value = false;
  accessAuthState.value = 'unknown';
  commitSummary.value = null;
  actionError.value = '';
  isProcessing.value = false;
}

/**
 * 平行載入三層股名對應來源：
 * 1. Worker 台股名稱對照表
 * 2. 本機 symbols、trackedAssets、events
 * （手動補填覆寫於查表時以最高優先序套用）
 */
async function loadSymbolDirectorySources(force = false) {
  if (!isCathayPluginSelected.value) return;
  if (hasLoadedSymbolDirectory.value && !force) return;

  symbolDirectoryNotice.value = '';
  const map = new Map<string, SymbolResolutionEntry>();
  const metaMap = new Map<
    string,
    { assetType?: InvestmentAssetType; market?: 'TWSE' | 'TPEx'; assetName?: string }
  >();

  try {
    const [dirRes, localSymbols, localTracked, localEvents] = await Promise.all([
      fetchTwSymbolDirectory().catch(() => ({
        ok: false as const,
        statusKind: 'network_error' as const,
        message: '無法連線取得台股名稱對照表',
        items: [],
        errors: [],
      })),
      getInvestmentSymbols(investmentDb).catch(() => []),
      getAllTrackedAssetsCache(investmentDb).catch(() => []),
      getInvestmentEvents(investmentDb).catch(() => []),
    ]);

    const registerLookupSource = (
      rawSym: string | undefined,
      rawName: string | undefined,
      assetType?: InvestmentAssetType,
      market?: 'TWSE' | 'TPEx',
    ) => {
      const sym = rawSym?.trim();
      if (!sym) return;
      const name = rawName?.trim();
      const upperSym = sym.toUpperCase();
      const prevMeta = metaMap.get(upperSym);
      const mergedAssetType = assetType || prevMeta?.assetType;
      const mergedMarket = market || prevMeta?.market;
      const mergedName = name || prevMeta?.assetName;

      metaMap.set(upperSym, {
        assetType: mergedAssetType,
        market: mergedMarket,
        assetName: mergedName,
      });

      if (name) {
        const key = normalizeAssetNameForLookup(name);
        if (key) {
          map.set(key, {
            symbol: sym,
            assetName: name,
            ...(mergedAssetType ? { assetType: mergedAssetType } : {}),
            ...(mergedMarket ? { market: mergedMarket } : {}),
          });
        }
      }
    };

    // 1. Worker 名冊（最低優先序）
    if (dirRes.ok) {
      accessAuthState.value = 'authenticated';
      hasLoadedSymbolDirectory.value = true;
      for (const item of dirRes.items) {
        registerLookupSource(item.symbol, item.name, item.assetType, item.market);
      }
    } else {
      if (dirRes.statusKind === 'auth_required') {
        accessAuthState.value = 'required';
      }
      symbolDirectoryNotice.value =
        dirRes.message || '目前無法取得遠端台股名稱對照表，可於下方手動補填股票代號。';
    }

    // 2. 本機資料層（歷史事件 -> 追蹤快取 -> 本機字典，依序覆蓋）
    for (const ev of localEvents) {
      registerLookupSource(ev.symbol, ev.assetName, ev.assetType);
    }
    for (const ta of localTracked) {
      registerLookupSource(ta.symbol, ta.assetName, (ta.assetType as InvestmentAssetType) || undefined);
    }
    for (const symRec of localSymbols) {
      registerLookupSource(symRec.symbol, symRec.assetName);
    }

    baseSymbolLookupMap.value = map;
    symbolMetaByCode.value = metaMap;
  } catch {
    symbolDirectoryNotice.value =
      '載入股名對照表時發生異常，可於下方手動補填股票代號繼續匯入。';
  }
}

/** 合併三層股名對應來源（手動補填 > 本機資料 > Worker 名冊） */
function buildEffectiveSymbolByNameMap(): Map<string, SymbolResolutionEntry> {
  const merged = new Map<string, SymbolResolutionEntry>(baseSymbolLookupMap.value);
  for (const [normKey, entry] of Object.entries(manualSymbolOverrides.value)) {
    merged.set(normKey, entry);
  }
  return merged;
}

/** 組裝應隨本次匯入寫入／補齊本機字典的項目清單 */
function buildManualSymbolsToUpsert(): Array<{ symbol: string; assetName?: string }> {
  return Object.values(manualSymbolOverrides.value)
    .filter((entry) => Boolean(entry.symbol?.trim()))
    .map((entry) => ({
      symbol: entry.symbol.trim(),
      ...(entry.assetName?.trim() ? { assetName: entry.assetName.trim() } : {}),
    }));
}

/** 計算兩個 YYYY-MM-DD 日期之間的天數絕對差 */
function calcDateDiffDays(dateA: string, dateB: string): number {
  const msA = Date.parse(`${dateA.trim()}T00:00:00Z`);
  const msB = Date.parse(`${dateB.trim()}T00:00:00Z`);
  if (Number.isNaN(msA) || Number.isNaN(msB)) return Number.POSITIVE_INFINITY;
  return Math.abs(msA - msB) / 86_400_000;
}

/** 依目前已勾選的分割建議組裝 extraEvents（同日同標的同 actionKind 不重複） */
function buildExtraEventsFromSplitSuggestions(
  existingEvents: InvestmentEvent[] = [],
): Array<Omit<InvestmentEvent, 'id'>> {
  if (selectedAccountId.value === undefined) return [];
  const accId = selectedAccountId.value;
  const now = Date.now();
  const seenKeys = new Set<string>();

  for (const ev of existingEvents) {
    if (ev.accountId === accId && ev.type === 'corporate_action' && ev.symbol) {
      seenKeys.add(
        `${ev.date.trim()}__${ev.symbol.trim().toUpperCase()}__${ev.actionKind ?? ''}`,
      );
    }
  }

  const extras: Array<Omit<InvestmentEvent, 'id'>> = [];
  for (let i = 0; i < splitSuggestions.value.length; i += 1) {
    const item = splitSuggestions.value[i];
    if (!item.selected) continue;
    if (
      !Number.isFinite(item.ratioNumerator) ||
      item.ratioNumerator <= 0 ||
      !Number.isFinite(item.ratioDenominator) ||
      item.ratioDenominator <= 0
    ) {
      continue;
    }

    const dedupKey = `${item.date.trim()}__${item.symbol.trim().toUpperCase()}__${item.actionKind}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    extras.push({
      accountId: accId,
      date: item.date,
      type: 'corporate_action',
      actionKind: item.actionKind,
      symbol: item.symbol,
      ...(item.assetName ? { assetName: item.assetName } : {}),
      ratioNumerator: Number(item.ratioNumerator),
      ratioDenominator: Number(item.ratioDenominator),
      currency: 'TWD',
      createdAt: now + i,
      updatedAt: now + i,
    });
  }
  return extras;
}

/** 同步未對應股名輸入草稿狀態 */
function syncUnresolvedDraftInputs(unresolved: UnresolvedSymbolItem[] | undefined) {
  if (!unresolved || unresolved.length === 0) return;
  const nextDrafts = { ...manualDraftInputs.value };
  for (const item of unresolved) {
    if (!nextDrafts[item.normalizedName]) {
      nextDrafts[item.normalizedName] = {
        symbol: '',
        assetType: 'tw_stock',
      };
    }
  }
  manualDraftInputs.value = nextDrafts;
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

/** 檢查步驟三國泰 CSV 線上查詢所需的 Cloudflare Access 授權狀態 */
async function checkCathayAccessAuth(): Promise<void> {
  if (!isCathayPluginSelected.value || isBrowserOffline()) return;
  if (accessAuthState.value === 'checking') return;

  accessAuthState.value = 'checking';
  try {
    const response = await fetch('/api/auth?check=1', {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'manual',
      cache: 'no-store',
    });
    const classified = await classifyCloudflareJsonResponse(response);
    if (classified.kind === 'ok') {
      accessAuthState.value = 'authenticated';
    } else if (classified.kind === 'auth_required') {
      accessAuthState.value = 'required';
    } else {
      accessAuthState.value = 'unknown';
    }
  } catch {
    accessAuthState.value = isBrowserOffline() ? 'unknown' : 'required';
  }
}

/** 導向同源 /api/auth 進行 Cloudflare Access 認證並自動導回原頁面 */
function handleStartAccessAuth() {
  const returnTo = `${window.location.pathname}${window.location.search}`;
  window.location.assign(`/api/auth?returnTo=${encodeURIComponent(returnTo)}`);
}

/** 重新載入遠端台股名冊並重算預覽 */
async function handleRetrySymbolDirectory() {
  await loadSymbolDirectorySources(true);
  if (rawFileBytes.value) {
    lastSplitLookupKey.value = '';
    await runPreview();
  }
}

/** 切換外掛格式時於背景預載股名來源 */
function handlePluginSelectionChange() {
  if (isCathayPluginSelected.value) {
    void loadSymbolDirectorySources();
  }
}

/** 前往下一步 */
function goToNextStep() {
  if (currentStep.value === 1) {
    currentStep.value = 2;
  } else if (currentStep.value === 2 && selectedAccountId.value !== undefined) {
    currentStep.value = 3;
    if (isCathayPluginSelected.value) {
      void checkCathayAccessAuth();
      void loadSymbolDirectorySources();
    }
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

/**
 * 針對已完成股名對應的標的執行去識別化歷史股票分割查詢，並套用本機首次買入日過濾與 ±14 天防重檢核
 */
async function lookupSplitsIfEligible(
  result: BrokerImportPreviewResult,
  latestEvents: InvestmentEvent[],
): Promise<boolean> {
  if (!isCathayPluginSelected.value || selectedAccountId.value === undefined) {
    return false;
  }
  if (result.fileErrors.length > 0) {
    return false;
  }

  const accId = selectedAccountId.value;
  const firstBuyBySymbol = new Map<string, string>();
  const assetInputsBySymbol = new Map<string, SplitLookupAssetInput>();
  const assetNameBySymbol = new Map<string, string>();

  // 1. 收集本機既有買進事件最早買入日期
  for (const ev of latestEvents) {
    if (ev.accountId !== accId || ev.type !== 'buy' || !ev.symbol) continue;
    const upperSym = ev.symbol.trim().toUpperCase();
    const prevDate = firstBuyBySymbol.get(upperSym);
    if (!prevDate || ev.date < prevDate) {
      firstBuyBySymbol.set(upperSym, ev.date);
    }
    if (ev.assetName?.trim() && !assetNameBySymbol.has(upperSym)) {
      assetNameBySymbol.set(upperSym, ev.assetName.trim());
    }
  }

  // 2. 收集本次 CSV 解析出之去重標的與買進最早日期
  for (const row of result.rows) {
    const ev = row.event;
    if (!ev || !ev.symbol) continue;
    const rawSym = ev.symbol.trim();
    const upperSym = rawSym.toUpperCase();

    if (ev.type === 'buy') {
      const prevDate = firstBuyBySymbol.get(upperSym);
      if (!prevDate || ev.date < prevDate) {
        firstBuyBySymbol.set(upperSym, ev.date);
      }
    }

    if (ev.assetName?.trim() && !assetNameBySymbol.has(upperSym)) {
      assetNameBySymbol.set(upperSym, ev.assetName.trim());
    }

    if (!assetInputsBySymbol.has(upperSym)) {
      const dirMeta = symbolMetaByCode.value.get(upperSym);
      const assetType = ev.assetType ?? dirMeta?.assetType;
      const market = dirMeta?.market;
      // 嚴格僅建立白名單欄位 { symbol, assetType?, market? }，絕不傳送任何日期或股數
      const lookupAsset: SplitLookupAssetInput = {
        symbol: rawSym,
        ...(assetType ? { assetType } : {}),
        ...(market ? { market } : {}),
      };
      assetInputsBySymbol.set(upperSym, lookupAsset);
    }
  }

  // 僅針對有本次買入或本機已持有買入紀錄之標的進行查詢
  const eligibleAssets = Array.from(assetInputsBySymbol.entries())
    .filter(([upperSym]) => firstBuyBySymbol.has(upperSym))
    .map(([, item]) => item);

  if (eligibleAssets.length === 0) {
    return false;
  }

  // 僅於本機簽章納入首次買入日期（絕不傳送至 API），以確保後續補填更早買進日時可重算篩選
  const signature = eligibleAssets
    .map((a) => {
      const upperSym = a.symbol.toUpperCase();
      return `${upperSym}:${a.assetType ?? ''}:${a.market ?? ''}:${firstBuyBySymbol.get(upperSym) ?? ''}`;
    })
    .sort()
    .join('|');
  if (signature === lastSplitLookupKey.value) {
    return false;
  }

  lastSplitLookupKey.value = signature;
  const seq = ++splitLookupSeq;
  splitLookupMessage.value = '';

  const splitRes = await fetchMarketSplits({ assets: eligibleAssets }).catch(() => ({
    ok: false as const,
    statusKind: 'network_error' as const,
    message: '無法連線查詢市場歷史股票分割資料',
    splits: [],
    errors: [],
  }));

  if (seq !== splitLookupSeq) {
    return false;
  }

  if (!splitRes.ok) {
    lastSplitLookupKey.value = '';
    if (splitRes.statusKind === 'auth_required') {
      accessAuthState.value = 'required';
    }
    splitLookupMessage.value =
      splitRes.message || '目前無法取得歷史股票分割參考資料（不影響手動匯入）。';
    return false;
  }

  if (splitRes.errors.length > 0) {
    // 部分標的查詢失敗時不鎖死重試，並顯示友善非阻斷提醒
    lastSplitLookupKey.value = '';
    const failedSymbols = splitRes.errors.map((e) => e.symbol).filter(Boolean).join('、');
    splitLookupMessage.value = failedSymbols
      ? `部分標的無法取得歷史股票分割參考資料（${failedSymbols}），若曾發生分割請確認或手動補登。`
      : '部分標的無法取得歷史股票分割參考資料，若曾發生分割請確認或手動補登。';
  }

  // 本機篩選：僅保留 split.date > firstBuyDate，並進行 ±14 天同帳戶同標的防重比對
  const existingCorpActions = latestEvents.filter(
    (ev) => ev.accountId === accId && ev.type === 'corporate_action' && Boolean(ev.symbol),
  );
  const previousSuggestionMap = new Map(splitSuggestions.value.map((item) => [item.key, item]));

  const suggestions: SplitSuggestionItem[] = [];
  const seenKeys = new Set<string>();

  for (const sp of splitRes.splits) {
    const upperSym = sp.symbol.trim().toUpperCase();
    const firstBuyDate = firstBuyBySymbol.get(upperSym);
    if (!firstBuyDate || sp.date <= firstBuyDate) {
      continue;
    }

    const itemKey = `${upperSym}__${sp.date}__${sp.actionKind}`;
    if (seenKeys.has(itemKey)) continue;
    seenKeys.add(itemKey);

    // ±14 天防重檢查（含同日 0 天）
    const nearestExisting = existingCorpActions.find(
      (ev) =>
        ev.symbol?.trim().toUpperCase() === upperSym &&
        calcDateDiffDays(ev.date, sp.date) <= 14,
    );

    const nearExistingWarning = nearestExisting
      ? `±14 天內已存在同標的或鄰近日期（${nearestExisting.date}）分割紀錄，已預設取消勾選以防重複`
      : undefined;

    const prevItem = previousSuggestionMap.get(itemKey);

    suggestions.push({
      key: itemKey,
      symbol: sp.symbol.trim(),
      assetName: assetNameBySymbol.get(upperSym) ?? prevItem?.assetName,
      date: sp.date,
      actionKind: sp.actionKind,
      ratioNumerator: prevItem ? prevItem.ratioNumerator : sp.ratioNumerator,
      ratioDenominator: prevItem ? prevItem.ratioDenominator : sp.ratioDenominator,
      selected: prevItem ? prevItem.selected : !nearestExisting,
      ...(nearExistingWarning ? { nearExistingWarning } : {}),
    });
  }

  splitSuggestions.value = suggestions;
  return suggestions.some((item) => item.selected);
}

/** 執行或重新執行預覽管線 */
async function runPreview(options: { skipSplitLookup?: boolean } = {}) {
  if (!rawFileBytes.value || selectedAccountId.value === undefined) return;
  const seq = ++previewRequestSeq;
  isProcessing.value = true;
  actionError.value = '';
  try {
    if (isCathayPluginSelected.value) {
      await loadSymbolDirectorySources();
    }

    const [latestAccounts, latestEvents] = await Promise.all([
      availableAccounts.value.length > 0
        ? Promise.resolve(availableAccounts.value)
        : getInvestmentAccounts(investmentDb),
      getInvestmentEvents(investmentDb),
    ]);

    const extraEvents = isCathayPluginSelected.value
      ? buildExtraEventsFromSplitSuggestions(latestEvents)
      : undefined;

    const result = await previewBrokerImport({
      pluginId: selectedPluginId.value,
      rawData: rawFileBytes.value,
      accountId: selectedAccountId.value,
      existingAccounts: latestAccounts,
      existingEvents: latestEvents,
      forceIncludeDuplicateIndices: forceDuplicateIndices.value,
      dailySyncOverridesByRowIndex: rowDailySyncOverrides.value,
      disabledDailySyncRowIndices: disabledDailySyncRowIndices.value,
      ...(isCathayPluginSelected.value
        ? {
            symbolByNameMap: buildEffectiveSymbolByNameMap(),
            symbolsToUpsert: buildManualSymbolsToUpsert(),
            ...(extraEvents && extraEvents.length > 0 ? { extraEvents } : {}),
          }
        : {}),
    });
    if (seq !== previewRequestSeq) return;
    previewResult.value = result;
    syncUnresolvedDraftInputs(result.unresolvedSymbols);

    const nextSnapshots = { ...syncableRowSnapshots.value };
    for (const row of result.rows) {
      if (row.dailySyncMeta) {
        nextSnapshots[row.rowIndex] = row.dailySyncMeta;
      }
    }
    syncableRowSnapshots.value = nextSnapshots;

    if (Object.keys(nextSnapshots).length > 0) {
      await loadDailySyncOptions();
    }

    // 所有未對應標的補齊後，自動查詢市場分割建議並在有預設勾選項目時重算一次預覽
    if (!options.skipSplitLookup && isCathayPluginSelected.value) {
      const hasSelectedNewSplits = await lookupSplitsIfEligible(result, latestEvents);
      if (seq === previewRequestSeq && hasSelectedNewSplits) {
        const refreshedExtraEvents = buildExtraEventsFromSplitSuggestions(latestEvents);
        if (refreshedExtraEvents.length > 0) {
          const refreshedResult = await previewBrokerImport({
            pluginId: selectedPluginId.value,
            rawData: rawFileBytes.value,
            accountId: selectedAccountId.value,
            existingAccounts: latestAccounts,
            existingEvents: latestEvents,
            forceIncludeDuplicateIndices: forceDuplicateIndices.value,
            dailySyncOverridesByRowIndex: rowDailySyncOverrides.value,
            disabledDailySyncRowIndices: disabledDailySyncRowIndices.value,
            symbolByNameMap: buildEffectiveSymbolByNameMap(),
            symbolsToUpsert: buildManualSymbolsToUpsert(),
            extraEvents: refreshedExtraEvents,
          });
          if (seq === previewRequestSeq) {
            previewResult.value = refreshedResult;
          }
        }
      }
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

/** 套用使用者手動補填之未對應股票代號並重算預覽 */
async function applyManualSymbolOverride(item: UnresolvedSymbolItem) {
  const draft = manualDraftInputs.value[item.normalizedName];
  const cleanSym = (draft?.symbol ?? '').trim().toUpperCase();
  if (!cleanSym) return;

  manualSymbolOverrides.value = {
    ...manualSymbolOverrides.value,
    [item.normalizedName]: {
      symbol: cleanSym,
      assetName: item.rawName,
      assetType: draft?.assetType || 'tw_stock',
    },
  };
  lastSplitLookupKey.value = '';
  await runPreview();
}

/** 切換分割建議勾選狀態並立即重算預覽 */
async function handleSplitToggle(key: string, event: Event) {
  const checked = (event.target as HTMLInputElement).checked;
  splitSuggestions.value = splitSuggestions.value.map((item) =>
    item.key === key ? { ...item, selected: checked } : item,
  );
  await runPreview({ skipSplitLookup: true });
}

/** 調整分割建議分子或分母數值並立即重算預覽 */
async function handleSplitRatioChange(
  key: string,
  field: 'ratioNumerator' | 'ratioDenominator',
  event: Event,
) {
  const rawVal = Number((event.target as HTMLInputElement).value);
  splitSuggestions.value = splitSuggestions.value.map((item) => {
    if (item.key !== key) return item;
    return {
      ...item,
      [field]: Number.isFinite(rawVal) ? rawVal : 0,
    };
  });
  await runPreview({ skipSplitLookup: true });
}

/** 切換單列是否同步至日常帳本並重算預覽 */
async function toggleRowDailySync(rowIndex: number, event: Event) {
  const checked = (event.target as HTMLInputElement).checked;
  if (checked) {
    disabledDailySyncRowIndices.value = disabledDailySyncRowIndices.value.filter(
      (idx) => idx !== rowIndex,
    );
  } else if (!disabledDailySyncRowIndices.value.includes(rowIndex)) {
    disabledDailySyncRowIndices.value = [...disabledDailySyncRowIndices.value, rowIndex];
    setRowAddFieldMode(rowIndex, null);
  }
  await runPreview({ skipSplitLookup: true });
}

/** 全選所有具日常同步設定之交易列 */
async function selectAllDailySyncRows() {
  if (disabledDailySyncRowIndices.value.length === 0) return;
  disabledDailySyncRowIndices.value = [];
  await runPreview({ skipSplitLookup: true });
}

/** 全不選（全部不同步至日常帳本） */
async function deselectAllDailySyncRows() {
  const allIndices = dailySyncPanelRows.value.map((item) => item.row.rowIndex);
  if (allIndices.length === 0) return;
  disabledDailySyncRowIndices.value = allIndices;
  rowAddFieldState.value = {};
  await runPreview({ skipSplitLookup: true });
}

/** 設定單列日常同步欄位覆寫並重算預覽 */
async function updateRowDailySyncField(
  rowIndex: number,
  patch: Partial<ImportRowDailySyncMeta>,
) {
  const prev = rowDailySyncOverrides.value[rowIndex] ?? {};
  rowDailySyncOverrides.value = {
    ...rowDailySyncOverrides.value,
    [rowIndex]: {
      ...prev,
      ...patch,
    },
  };
  await runPreview({ skipSplitLookup: true });
}

/** 展開或關閉單列內嵌新增日常選項輸入框 */
function setRowAddFieldMode(
  rowIndex: number,
  mode: 'category' | 'payment' | 'source' | null,
) {
  if (mode === null) {
    const next = { ...rowAddFieldState.value };
    delete next[rowIndex];
    rowAddFieldState.value = next;
    return;
  }
  rowAddFieldState.value = {
    ...rowAddFieldState.value,
    [rowIndex]: {
      mode,
      inputValue: '',
      error: '',
    },
  };
}

/** 更新單列內嵌新增輸入框文字 */
function updateRowAddInput(rowIndex: number, value: string) {
  const curr = rowAddFieldState.value[rowIndex];
  if (!curr) return;
  rowAddFieldState.value = {
    ...rowAddFieldState.value,
    [rowIndex]: {
      ...curr,
      inputValue: value,
      error: '',
    },
  };
}

/** 單列選擇日常分類（選取 __add_new__ 時展開內嵌新增區） */
async function handleRowDailyCategoryChange(rowIndex: number, event: Event) {
  const value = (event.target as HTMLSelectElement).value;
  if (value === '__add_new__') {
    setRowAddFieldMode(rowIndex, 'category');
    return;
  }
  setRowAddFieldMode(rowIndex, null);
  await updateRowDailySyncField(rowIndex, { category: value });
}

/** 單列選擇支付方式（選取 __add_new__ 時展開內嵌新增區） */
async function handleRowDailyPaymentChange(rowIndex: number, event: Event) {
  const value = (event.target as HTMLSelectElement).value;
  if (value === '__add_new__') {
    setRowAddFieldMode(rowIndex, 'payment');
    return;
  }
  setRowAddFieldMode(rowIndex, null);
  await updateRowDailySyncField(rowIndex, { paymentMethod: value });
}

/** 單列選擇收入來源（選取 __add_new__ 時展開內嵌新增區） */
async function handleRowDailySourceChange(rowIndex: number, event: Event) {
  const value = (event.target as HTMLSelectElement).value;
  if (value === '__add_new__') {
    setRowAddFieldMode(rowIndex, 'source');
    return;
  }
  setRowAddFieldMode(rowIndex, null);
  await updateRowDailySyncField(rowIndex, { incomeSource: value });
}

/** 單列變更消費店家名稱並即時更新覆寫與重算預覽 */
async function handleRowDailyMerchantChange(rowIndex: number, event: Event) {
  const value = (event.target as HTMLInputElement).value;
  await updateRowDailySyncField(rowIndex, { merchant: value });
}

/** 確認新增單列之自訂分類／支付方式／收入來源至日常帳本並套用 */
async function handleConfirmRowAddDailyItem(
  rowIndex: number,
  targetDailyType: 'expense' | 'income',
) {
  const state = rowAddFieldState.value[rowIndex];
  if (!state || !state.mode) return;
  const cleanName = state.inputValue.replace(/^[\s\u3000]+|[\s\u3000]+$/g, '').trim();
  if (!cleanName) {
    const labelMap = {
      category: '分類名稱',
      payment: '支付方式名稱',
      source: '收入來源名稱',
    };
    rowAddFieldState.value = {
      ...rowAddFieldState.value,
      [rowIndex]: {
        ...state,
        error: `${labelMap[state.mode]}不可為空`,
      },
    };
    return;
  }

  try {
    if (state.mode === 'category') {
      await addCategory({ name: cleanName, type: targetDailyType, isDefault: false });
      if (targetDailyType === 'expense') {
        if (!dailyExpenseCategories.value.includes(cleanName)) {
          dailyExpenseCategories.value = sortStringsNaturally([
            ...dailyExpenseCategories.value,
            cleanName,
          ]);
        }
      } else if (!dailyIncomeCategories.value.includes(cleanName)) {
        dailyIncomeCategories.value = sortStringsNaturally([
          ...dailyIncomeCategories.value,
          cleanName,
        ]);
      }
      setRowAddFieldMode(rowIndex, null);
      await updateRowDailySyncField(rowIndex, { category: cleanName });
    } else if (state.mode === 'payment') {
      await addPaymentMethod(cleanName);
      if (!dailyPaymentMethods.value.includes(cleanName)) {
        dailyPaymentMethods.value = sortStringsNaturally([
          ...dailyPaymentMethods.value,
          cleanName,
        ]);
      }
      setRowAddFieldMode(rowIndex, null);
      await updateRowDailySyncField(rowIndex, { paymentMethod: cleanName });
    } else {
      await addIncomeSource(cleanName);
      if (!dailyIncomeSources.value.includes(cleanName)) {
        dailyIncomeSources.value = sortStringsNaturally([
          ...dailyIncomeSources.value,
          cleanName,
        ]);
      }
      setRowAddFieldMode(rowIndex, null);
      await updateRowDailySyncField(rowIndex, { incomeSource: cleanName });
    }
  } catch (err) {
    rowAddFieldState.value = {
      ...rowAddFieldState.value,
      [rowIndex]: {
        ...state,
        error: err instanceof Error ? err.message : '新增失敗',
      },
    };
  }
}

/** 處理 CSV 檔案上傳 */
async function handleFileSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;

  selectedFileName.value = file.name;
  forceDuplicateIndices.value = [];
  splitSuggestions.value = [];
  splitLookupMessage.value = '';
  lastSplitLookupKey.value = '';
  manualSymbolOverrides.value = {};
  manualDraftInputs.value = {};
  rowDailySyncOverrides.value = {};
  disabledDailySyncRowIndices.value = [];
  syncableRowSnapshots.value = {};
  rowAddFieldState.value = {};
  previewFilterMode.value = 'all';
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
  await runPreview({ skipSplitLookup: true });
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

    // 寫入完成後立即清理敏感上傳位元組、檔案輸入值與預覽明細暫存
    clearSensitiveImportState();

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
  clearSensitiveImportState();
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
  clearSensitiveImportState();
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
      clearSensitiveImportState();
      commitSummary.value = null;
      actionError.value = '';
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
              @change="handlePluginSelectionChange"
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
            <!-- 步驟三：國泰 CSV 線上查詢 Cloudflare Access 認證引導（僅在尚未通過認證時顯示） -->
            <div
              v-if="isCathayPluginSelected && accessAuthState === 'required'"
              data-testid="import-access-auth-prompt"
              role="status"
              class="rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-2.5"
            >
              <div class="space-y-0.5">
                <div class="font-bold">需要登入 Cloudflare Access 以啟用自動查代號與歷史分割</div>
                <p class="text-[11px] text-amber-800">
                  目前尚未通過 Cloudflare Access 登入或授權已過期，完成登入後即可自動對應台股代號並查詢歷史分割（亦可略過並於下方手動補填）。
                </p>
              </div>
              <button
                type="button"
                data-testid="btn-import-access-login"
                class="shrink-0 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-700"
                @click="handleStartAccessAuth"
              >
                前往 Cloudflare Access 登入
              </button>
            </div>

            <!-- 檔案上傳區塊 -->
            <div class="rounded-xl border border-dashed border-slate-300 bg-slate-50 p-4 space-y-2">
              <label for="import-csv-file-input" class="block text-xs font-bold text-slate-700">
                選取 CSV 交易檔案（自動支援 UTF-8 / Big5 編碼與民國／西元日期）
              </label>
              <input
                ref="fileInputRef"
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
              <div v-if="symbolDirectoryNotice" class="flex flex-wrap items-center gap-2 text-[11px] text-amber-700">
                <span>{{ symbolDirectoryNotice }}</span>
                <button
                  v-if="isCathayPluginSelected && accessAuthState !== 'required'"
                  type="button"
                  data-testid="btn-retry-symbol-directory"
                  class="rounded border border-amber-300 bg-white px-2 py-0.5 font-semibold text-amber-800 hover:bg-amber-50"
                  @click="handleRetrySymbolDirectory"
                >
                  重新載入名冊
                </button>
              </div>
            </div>

            <!-- 預覽結果區 -->
            <div v-if="previewResult" class="space-y-3">
              <!-- 非阻斷性警告橫幅（如國泰 50 筆上限截斷提示） -->
              <div
                v-if="previewResult.warnings && previewResult.warnings.length > 0"
                data-testid="import-warnings-banner"
                role="status"
                class="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 space-y-1"
              >
                <div class="font-bold">匯入提醒</div>
                <ul class="list-disc pl-4 space-y-0.5">
                  <li v-for="(warn, idx) in previewResult.warnings" :key="idx">{{ warn }}</li>
                </ul>
              </div>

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

              <!-- 獨立逐筆日常同步設定區塊（比照未自動對應面板設計，支援全選／全不選／個別選擇是否同步至日常） -->
              <div
                v-if="dailySyncPanelRows.length > 0"
                data-testid="daily-sync-rows-panel"
                class="rounded-xl border border-teal-200 bg-teal-50/70 p-3.5 space-y-2.5"
              >
                <div class="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h2 class="text-xs font-bold text-teal-900">
                      同步日常消費／收入設定
                    </h2>
                    <p class="text-[11px] text-teal-700 mt-0.5">
                      勾選欲同步至日常帳本的交易列並補齊分類／支付方式（取消勾選則僅寫入投資帳本）。
                    </p>
                  </div>
                  <div class="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      data-testid="btn-daily-sync-select-all"
                      class="rounded-lg border border-teal-300 bg-white px-2.5 py-1 text-[11px] font-bold text-teal-700 hover:bg-teal-50"
                      @click="selectAllDailySyncRows"
                    >
                      全選
                    </button>
                    <button
                      type="button"
                      data-testid="btn-daily-sync-deselect-all"
                      class="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-bold text-slate-600 hover:bg-slate-50"
                      @click="deselectAllDailySyncRows"
                    >
                      全不選
                    </button>
                  </div>
                </div>

                <div class="space-y-2 max-h-72 overflow-y-auto">
                  <div
                    v-for="item in dailySyncPanelRows"
                    :key="item.row.rowIndex"
                    :data-testid="`row-daily-sync-${item.row.rowIndex}`"
                    class="rounded-lg border bg-white p-2.5 text-xs space-y-2"
                    :class="item.enabled ? 'border-teal-200' : 'border-slate-200 bg-slate-50/70'"
                  >
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <label class="inline-flex items-center gap-2 font-semibold text-slate-800 cursor-pointer">
                        <input
                          type="checkbox"
                          :data-testid="`row-daily-sync-toggle-${item.row.rowIndex}`"
                          :checked="item.enabled"
                          class="rounded border-teal-400 text-teal-600 focus:ring-teal-500"
                          @change="toggleRowDailySync(item.row.rowIndex, $event)"
                        />
                        <span class="text-slate-400">#{{ item.row.lineNumber }}</span>
                        <template v-if="item.row.event">
                          <span>{{ item.row.event.date }}</span>
                          <span class="text-slate-400">·</span>
                          <span>{{ getInvestmentEventDisplayLabel(item.row.event, EVENT_TYPE_LABELS) }}</span>
                          <span v-if="item.row.event.amount !== undefined" class="text-teal-700 font-bold">
                            {{ item.row.event.amount }} {{ item.row.event.currency }}
                          </span>
                        </template>
                      </label>
                      <span
                        class="rounded-full px-2 py-0.5 text-[10px] font-bold"
                        :class="
                          item.enabled
                            ? 'bg-teal-100 text-teal-800'
                            : 'bg-slate-200 text-slate-600'
                        "
                      >
                        {{
                          item.enabled
                            ? (item.meta.targetDailyType === 'expense' ? '同步至日常支出' : '同步至日常收入')
                            : '不同步至日常'
                        }}
                      </span>
                    </div>

                    <div v-if="item.enabled" class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <!-- 逐筆日常分類（無請選擇，支援 + 新增分類...） -->
                      <div class="space-y-1">
                        <label
                          :for="`row-daily-category-${item.row.rowIndex}`"
                          class="block text-[11px] font-semibold text-slate-700"
                        >
                          {{ item.meta.targetDailyType === 'expense' ? '日常支出分類' : '日常收入分類' }}
                          <span class="text-rose-600">*</span>
                        </label>
                        <select
                          :id="`row-daily-category-${item.row.rowIndex}`"
                          :data-testid="`row-daily-category-${item.row.rowIndex}`"
                          :value="
                            rowAddFieldState[item.row.rowIndex]?.mode === 'category'
                              ? '__add_new__'
                              : (item.meta.category ?? '')
                          "
                          class="w-full rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
                          @change="handleRowDailyCategoryChange(item.row.rowIndex, $event)"
                        >
                          <option
                            v-if="
                              item.meta.category &&
                              !(item.meta.targetDailyType === 'expense'
                                ? dailyExpenseCategories
                                : dailyIncomeCategories
                              ).includes(item.meta.category)
                            "
                            :value="item.meta.category"
                          >
                            {{ item.meta.category }}
                          </option>
                          <option
                            v-for="cat in (item.meta.targetDailyType === 'expense'
                              ? dailyExpenseCategories
                              : dailyIncomeCategories)"
                            :key="cat"
                            :value="cat"
                          >
                            {{ cat }}
                          </option>
                          <option value="__add_new__">+ 新增分類...</option>
                        </select>
                      </div>

                      <!-- 支出模式：逐筆支付方式（無請選擇，支援 + 新增支付方式...） -->
                      <div v-if="item.meta.targetDailyType === 'expense'" class="space-y-1">
                        <label
                          :for="`row-daily-payment-method-${item.row.rowIndex}`"
                          class="block text-[11px] font-semibold text-slate-700"
                        >
                          支付方式 <span class="text-rose-600">*</span>
                        </label>
                        <select
                          :id="`row-daily-payment-method-${item.row.rowIndex}`"
                          :data-testid="`row-daily-payment-method-${item.row.rowIndex}`"
                          :value="
                            rowAddFieldState[item.row.rowIndex]?.mode === 'payment'
                              ? '__add_new__'
                              : (item.meta.paymentMethod ?? '')
                          "
                          class="w-full rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
                          @change="handleRowDailyPaymentChange(item.row.rowIndex, $event)"
                        >
                          <option
                            v-if="
                              item.meta.paymentMethod &&
                              !dailyPaymentMethods.includes(item.meta.paymentMethod)
                            "
                            :value="item.meta.paymentMethod"
                          >
                            {{ item.meta.paymentMethod }}
                          </option>
                          <option v-for="pm in dailyPaymentMethods" :key="pm" :value="pm">
                            {{ pm }}
                          </option>
                          <option value="__add_new__">+ 新增支付方式...</option>
                        </select>
                      </div>

                      <!-- 收入模式：逐筆收入來源（無請選擇，支援 + 新增收入來源...） -->
                      <div v-else class="space-y-1">
                        <label
                          :for="`row-daily-income-source-${item.row.rowIndex}`"
                          class="block text-[11px] font-semibold text-slate-700"
                        >
                          收入來源 <span class="text-rose-600">*</span>
                        </label>
                        <select
                          :id="`row-daily-income-source-${item.row.rowIndex}`"
                          :data-testid="`row-daily-income-source-${item.row.rowIndex}`"
                          :value="
                            rowAddFieldState[item.row.rowIndex]?.mode === 'source'
                              ? '__add_new__'
                              : (item.meta.incomeSource ?? '')
                          "
                          class="w-full rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
                          @change="handleRowDailySourceChange(item.row.rowIndex, $event)"
                        >
                          <option
                            v-if="
                              item.meta.incomeSource &&
                              !dailyIncomeSources.includes(item.meta.incomeSource)
                            "
                            :value="item.meta.incomeSource"
                          >
                            {{ item.meta.incomeSource }}
                          </option>
                          <option v-for="src in dailyIncomeSources" :key="src" :value="src">
                            {{ src }}
                          </option>
                          <option value="__add_new__">+ 新增收入來源...</option>
                        </select>
                      </div>

                      <!-- 支出模式：逐筆消費店家（自動帶入 CSV dailyMerchant） -->
                      <div v-if="item.meta.targetDailyType === 'expense'" class="space-y-1">
                        <label
                          :for="`row-daily-merchant-${item.row.rowIndex}`"
                          class="block text-[11px] font-semibold text-slate-700"
                        >
                          消費店家（選填）
                        </label>
                        <input
                          :id="`row-daily-merchant-${item.row.rowIndex}`"
                          :data-testid="`row-daily-merchant-${item.row.rowIndex}`"
                          type="text"
                          :value="item.meta.merchant ?? ''"
                          placeholder="未填預設投資帳戶名稱"
                          class="w-full rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
                          @change="handleRowDailyMerchantChange(item.row.rowIndex, $event)"
                        />
                      </div>
                    </div>

                    <!-- 單列內嵌新增分類／支付方式／收入來源區 -->
                    <div
                      v-if="item.enabled && rowAddFieldState[item.row.rowIndex]?.mode"
                      :data-testid="`row-daily-add-panel-${item.row.rowIndex}`"
                      class="rounded-lg border border-teal-200 bg-teal-50/40 p-2 space-y-1.5"
                    >
                      <div class="flex items-center gap-1.5">
                        <input
                          type="text"
                          :data-testid="`row-daily-add-input-${item.row.rowIndex}`"
                          :value="rowAddFieldState[item.row.rowIndex]?.inputValue ?? ''"
                          :placeholder="
                            rowAddFieldState[item.row.rowIndex]?.mode === 'category'
                              ? '輸入新分類名稱'
                              : rowAddFieldState[item.row.rowIndex]?.mode === 'payment'
                                ? '輸入新支付方式名稱'
                                : '輸入新收入來源名稱'
                          "
                          class="flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
                          @input="updateRowAddInput(item.row.rowIndex, ($event.target as HTMLInputElement).value)"
                          @keyup.enter.prevent="handleConfirmRowAddDailyItem(item.row.rowIndex, item.meta.targetDailyType)"
                        />
                        <button
                          type="button"
                          :data-testid="`row-daily-add-confirm-${item.row.rowIndex}`"
                          class="shrink-0 rounded-lg bg-teal-600 px-2.5 py-1 text-xs font-bold text-white hover:bg-teal-700"
                          @click="handleConfirmRowAddDailyItem(item.row.rowIndex, item.meta.targetDailyType)"
                        >
                          確認新增
                        </button>
                        <button
                          type="button"
                          class="shrink-0 px-1.5 py-1 text-xs text-slate-500 hover:text-slate-700"
                          @click="setRowAddFieldMode(item.row.rowIndex, null)"
                        >
                          取消
                        </button>
                      </div>
                      <p v-if="rowAddFieldState[item.row.rowIndex]?.error" class="text-[11px] font-medium text-rose-600">
                        {{ rowAddFieldState[item.row.rowIndex]?.error }}
                      </p>
                    </div>
                  </div>
                </div>
              </div>

              <!-- 未對應股名手動補填代號區塊 -->
              <div
                v-if="previewResult.unresolvedSymbols && previewResult.unresolvedSymbols.length > 0"
                data-testid="unresolved-symbols-panel"
                class="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 space-y-2.5"
              >
                <div>
                  <h2 class="text-xs font-bold text-amber-900">
                    未自動對應之股票名稱（請手動補填代號）
                  </h2>
                  <p class="text-[11px] text-amber-700 mt-0.5">
                    系統無法於台股名冊或本機字典找到下列股名，請輸入正確股票代號並套用（寫入後將自動存入本機字典）。
                  </p>
                </div>

                <div class="space-y-2">
                  <div
                    v-for="item in previewResult.unresolvedSymbols"
                    :key="item.normalizedName"
                    class="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-white p-2.5 text-xs"
                  >
                    <div class="min-w-[120px] flex-1">
                      <span class="font-bold text-slate-800">{{ item.rawName }}</span>
                      <span class="ml-1.5 text-[11px] text-slate-500">（{{ item.rowCount }} 筆）</span>
                    </div>
                    <input
                      v-if="manualDraftInputs[item.normalizedName]"
                      v-model="manualDraftInputs[item.normalizedName].symbol"
                      type="text"
                      :data-testid="`unresolved-symbol-input-${item.normalizedName}`"
                      placeholder="輸入代號，例如 2330"
                      class="w-32 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
                    />
                    <select
                      v-if="manualDraftInputs[item.normalizedName]"
                      v-model="manualDraftInputs[item.normalizedName].assetType"
                      :data-testid="`unresolved-symbol-type-${item.normalizedName}`"
                      class="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800 focus:border-teal-500 focus:outline-none"
                    >
                      <option
                        v-for="opt in INVESTMENT_ASSET_TYPE_OPTIONS"
                        :key="opt.value"
                        :value="opt.value"
                      >
                        {{ opt.label }}
                      </option>
                    </select>
                    <button
                      type="button"
                      :data-testid="`unresolved-symbol-apply-${item.normalizedName}`"
                      class="rounded-lg bg-teal-600 px-3 py-1 text-xs font-bold text-white hover:bg-teal-700"
                      @click="applyManualSymbolOverride(item)"
                    >
                      套用
                    </button>
                  </div>
                </div>
              </div>

              <!-- 歷史股票分割建議面板（僅送出標的代號去識別化查詢，不含日期或股數） -->
              <div
                v-if="splitSuggestions.length > 0 || splitLookupMessage"
                data-testid="split-suggestions-panel"
                class="rounded-xl border border-indigo-200 bg-indigo-50/70 p-3.5 space-y-2.5"
              >
                <div>
                  <h2 class="text-xs font-bold text-indigo-900">
                    歷史股票分割／反分割建議
                  </h2>
                  <p class="text-[11px] text-indigo-700 mt-0.5">
                    系統依標的代號查詢持有期間內之市場公開分割事件，勾選並確認比例後可與本次交易一併寫入帳務。
                  </p>
                </div>

                <p v-if="splitLookupMessage" class="text-[11px] text-amber-800">
                  {{ splitLookupMessage }}
                </p>

                <div v-if="splitSuggestions.length > 0" class="space-y-2">
                  <div
                    v-for="item in splitSuggestions"
                    :key="item.key"
                    class="rounded-lg border border-indigo-200 bg-white p-2.5 text-xs space-y-1.5"
                  >
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <label class="inline-flex items-center gap-2 font-semibold text-slate-800 cursor-pointer">
                        <input
                          type="checkbox"
                          :checked="item.selected"
                          class="rounded border-indigo-400 text-teal-600 focus:ring-teal-500"
                          @change="handleSplitToggle(item.key, $event)"
                        />
                        <span class="font-bold text-teal-700">{{ item.symbol }}</span>
                        <span v-if="item.assetName" class="text-slate-600">{{ item.assetName }}</span>
                        <span class="text-slate-400">·</span>
                        <span>{{ item.date }}</span>
                        <span class="rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-bold text-indigo-700">
                          {{ item.actionKind === 'split' ? '股票分割' : '反分割' }}
                        </span>
                      </label>

                      <div class="flex items-center gap-1.5 text-[11px] text-slate-700">
                        <span>比例：分子</span>
                        <input
                          type="number"
                          min="0.0001"
                          step="any"
                          :value="item.ratioNumerator"
                          class="w-16 rounded border border-slate-300 px-2 py-1 text-xs text-slate-800"
                          @input="handleSplitRatioChange(item.key, 'ratioNumerator', $event)"
                          @change="handleSplitRatioChange(item.key, 'ratioNumerator', $event)"
                        />
                        <span>/ 分母</span>
                        <input
                          type="number"
                          min="0.0001"
                          step="any"
                          :value="item.ratioDenominator"
                          class="w-16 rounded border border-slate-300 px-2 py-1 text-xs text-slate-800"
                          @input="handleSplitRatioChange(item.key, 'ratioDenominator', $event)"
                          @change="handleSplitRatioChange(item.key, 'ratioDenominator', $event)"
                        />
                      </div>
                    </div>

                    <p
                      v-if="item.nearExistingWarning"
                      class="text-[11px] font-medium text-amber-800 bg-amber-50 rounded px-2 py-1"
                    >
                      {{ item.nearExistingWarning }}
                    </p>
                  </div>
                </div>
              </div>

              <!-- 逐列預覽明細 -->
              <div class="rounded-xl border border-slate-200 overflow-hidden">
                <div class="bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 border-b border-slate-200 flex items-center justify-between gap-2">
                  <span>交易列預覽明細</span>
                  <div class="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="preview-filter-all"
                      class="rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors"
                      :class="previewFilterMode === 'all' ? 'bg-teal-600 text-white' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'"
                      @click="previewFilterMode = 'all'"
                    >
                      全部
                    </button>
                    <button
                      type="button"
                      data-testid="preview-filter-issues"
                      class="rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors"
                      :class="previewFilterMode === 'issues' ? 'bg-teal-600 text-white' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'"
                      @click="previewFilterMode = 'issues'"
                    >
                      僅錯誤與重複
                    </button>
                  </div>
                </div>
                <ul class="divide-y divide-slate-100 max-h-60 overflow-y-auto">
                  <li
                    v-for="row in filteredPreviewRows"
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
