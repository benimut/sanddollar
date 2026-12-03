<script setup lang="ts">
/**
 * @file InvestmentHoldingsView.vue
 * @description Sand Dollar 投資模式「💼 持倉總覽」主視圖元件
 *
 * 核心職責：
 * 1. 無帳戶時提供 2 步驟引導空狀態（建立第一個帳戶 → 匯入或記一筆交易）。
 * 2. 透過確定性帳務重放引擎（replayLedger）計算全部帳戶或單一帳戶之總資產、
 *    未實現損益、累積淨投入本金與多幣別現金池（含移動平均換匯成本與即時折算）。
 * 3. 提供資產類別快篩、排序、單檔持倉卡片、手風琴未沖銷買進批次展開、
 *    「賣出此標的」跳轉、手動改價／改匯率彈窗與漲跌配色偏好即時切換。
 */

import { ref, computed, onMounted } from 'vue';
import type {
  InvestmentAccount,
  InvestmentAssetType,
  InvestmentEvent,
  MarketFxSnapshot,
  MarketPriceSnapshot,
  MarketSyncMetadata,
  HoldingSummary,
  OpenLot,
  LedgerReplayResult,
} from '@/types/investment';
import {
  getAllTrackedAssetsCache,
  getInvestmentAccounts,
  getInvestmentEvents,
  getLatestPriceSnapshots,
  getLatestFxSnapshots,
  getMarketSyncMetadata,
} from '@/db/investmentDb';
import { LEDGER_EPSILON, replayLedger } from '@/investment/engine/ledgerEngine';
import {
  formatCurrencyAmount,
  formatPercent,
  formatQuantityWithLots,
  formatSignedCurrency,
  getPnlBadgeClass,
  getPnlTextClass,
} from '@/investment/utils/pnlStyle';
import { useInvestmentPreferences } from '@/investment/composables/useInvestmentPreferences';
import {
  checkAndSyncMarketBackup,
  extractHeldAssetsAndCurrencies,
  syncHeldMarketQuotes,
} from '@/investment/utils/marketApi';
import InvestmentAccountModal from '@/components/investment/InvestmentAccountModal.vue';
import ManualPriceModal, {
  type ManualPriceModalTarget,
} from '@/components/investment/ManualPriceModal.vue';

/** 投資類別快篩類型 */
type AssetFilterCategory = 'all' | 'tw' | 'us' | 'fund';

/** 持倉排序方式 */
type HoldingSortOption = 'value_desc' | 'pnl_desc' | 'rate_desc' | 'symbol_asc';

/** 彙總後的現金池顯示項目 */
interface AggregatedCashPool {
  currency: string;
  balance: number;
  totalTwdCost: number;
  avgRate: number;
  latestFxRate: number;
  fxDate?: string;
  twdEquivalent: number;
}

const emit = defineEmits<{
  (e: 'goToTrade', payload?: { mode: 'buy' | 'sell'; accountId?: number; symbol?: string }): void;
  (e: 'goToImport'): void;
  (e: 'goToMarketChart', payload: { symbol: string }): void;
}>();

const { pnlScheme, togglePnlScheme } = useInvestmentPreferences();

/** 原始資料庫狀態 */
const accounts = ref<InvestmentAccount[]>([]);
const events = ref<InvestmentEvent[]>([]);
const priceSnapshots = ref<MarketPriceSnapshot[]>([]);
const fxSnapshots = ref<MarketFxSnapshot[]>([]);
const syncMeta = ref<MarketSyncMetadata | null>(null);
const isLoading = ref(true);

/** 畫面篩選與展開控制狀態 */
const selectedAccountId = ref<'all' | number>('all');
const selectedAssetFilter = ref<AssetFilterCategory>('all');
const sortOption = ref<HoldingSortOption>('value_desc');
const isCashPoolExpanded = ref(false);
const expandedLotKeys = ref<Record<string, boolean>>({});

/** 行情重整非阻斷提示訊息與狀態等級 */
const isSyncingQuotes = ref(false);
const quoteNoticeMessage = ref('');
const quoteNoticeKind = ref<'info' | 'warning' | 'error'>('info');

/** 格式化本機行情最新資料時間（取遠端資料更新時間，無則退回本機快照最新日期） */
const latestDataTimeLabel = computed<string>(() => {
  const candidates: number[] = [];
  for (const iso of [syncMeta.value?.pricesUpdatedAt, syncMeta.value?.fxUpdatedAt]) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) candidates.push(ms);
  }
  if (candidates.length > 0) {
    const latestMs = Math.max(...candidates);
    const d = new Date(latestMs);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${yyyy}/${mm}/${dd} ${hh}:${min}`;
  }

  let latestDate = '';
  for (const snap of priceSnapshots.value) {
    if (snap.date && snap.date > latestDate) latestDate = snap.date;
  }
  for (const snap of fxSnapshots.value) {
    if (snap.date && snap.date > latestDate) latestDate = snap.date;
  }
  return latestDate;
});

/** 彈窗控制狀態 */
const isAccountModalOpen = ref(false);
const editingAccount = ref<InvestmentAccount | null>(null);
const isPriceModalOpen = ref(false);
const priceModalTarget = ref<ManualPriceModalTarget | null>(null);

/**
 * 自本機 IndexedDB 載入投資帳戶、事件、最新行情／匯率快照與同步中繼狀態
 */
async function loadPortfolioData(): Promise<void> {
  isLoading.value = true;
  try {
    const [loadedAccounts, loadedEvents, loadedPrices, loadedFx, loadedSyncMeta] = await Promise.all([
      getInvestmentAccounts(),
      getInvestmentEvents(),
      getLatestPriceSnapshots(),
      getLatestFxSnapshots(),
      getMarketSyncMetadata(),
    ]);

    accounts.value = loadedAccounts;
    events.value = loadedEvents;
    priceSnapshots.value = loadedPrices;
    fxSnapshots.value = loadedFx;
    syncMeta.value = loadedSyncMeta;

    // 若選取中的帳戶已不存在，安全退回全部帳戶
    if (
      selectedAccountId.value !== 'all' &&
      !loadedAccounts.some((a) => a.id === selectedAccountId.value)
    ) {
      selectedAccountId.value = 'all';
    }
  } finally {
    isLoading.value = false;
  }
}

/** 帳戶 ID 對照名稱映射表 */
const accountNameMap = computed(() => {
  const map = new Map<number, string>();
  for (const acc of accounts.value) {
    if (acc.id !== undefined) {
      map.set(acc.id, acc.name);
    }
  }
  return map;
});

/** 完整帳務重放計算結果 */
const replayResult = computed<LedgerReplayResult>(() =>
  replayLedger(accounts.value, events.value, {
    priceSnapshots: priceSnapshots.value,
    fxSnapshots: fxSnapshots.value,
  }),
);

/** 最新對台幣匯率快照映射表 */
const latestFxToTwdMap = computed(() => {
  const map = new Map<string, MarketFxSnapshot>();
  for (const snap of fxSnapshots.value) {
    if (snap.quoteCurrency !== 'TWD') continue;
    const prev = map.get(snap.baseCurrency);
    if (
      !prev ||
      snap.date > prev.date ||
      (snap.date === prev.date && snap.updatedAt >= prev.updatedAt)
    ) {
      map.set(snap.baseCurrency, snap);
    }
  }
  return map;
});

/** 依帳戶篩選後的帳戶狀態清單 */
const filteredAccountStates = computed(() => {
  const allStates = Object.values(replayResult.value.accountStates);
  if (selectedAccountId.value === 'all') {
    return allStates;
  }
  return allStates.filter((s) => s.accountId === selectedAccountId.value);
});

/** 依帳戶篩選並依幣別合併後的多幣別現金池清單 */
const aggregatedCashPools = computed<AggregatedCashPool[]>(() => {
  const map = new Map<
    string,
    {
      balance: number;
      totalTwdCost: number;
      fallbackRate: number;
    }
  >();

  for (const accState of filteredAccountStates.value) {
    for (const pool of Object.values(accState.cashPools)) {
      // 保留正數與負數外幣現金池（僅略過已歸零之非台幣池）
      if (Math.abs(pool.balance) <= LEDGER_EPSILON && pool.currency !== 'TWD') continue;
      const entry = map.get(pool.currency) ?? {
        balance: 0,
        totalTwdCost: 0,
        fallbackRate: pool.currency === 'TWD' ? 1 : 0,
      };
      entry.balance += pool.balance;
      entry.totalTwdCost += pool.totalTwdCost;
      if (pool.lastKnownAvgRate > 0) {
        entry.fallbackRate = pool.lastKnownAvgRate;
      }
      map.set(pool.currency, entry);
    }
  }

  // 若篩選狀態下尚無 TWD 紀錄（理論上開戶就有），補上 0 以便介面穩定
  if (filteredAccountStates.value.length > 0 && !map.has('TWD')) {
    map.set('TWD', { balance: 0, totalTwdCost: 0, fallbackRate: 1 });
  }

  const list: AggregatedCashPool[] = [];
  for (const [currency, entry] of map.entries()) {
    const isTwd = currency === 'TWD';
    const avgRate = isTwd
      ? 1
      : entry.balance > LEDGER_EPSILON
        ? entry.totalTwdCost / entry.balance
        : entry.fallbackRate;
    const fxSnap = isTwd ? undefined : latestFxToTwdMap.value.get(currency);
    const latestFxRate = isTwd ? 1 : (fxSnap?.rate ?? avgRate);
    const twdEquivalent = entry.balance * latestFxRate;

    list.push({
      currency,
      balance: entry.balance,
      totalTwdCost: entry.totalTwdCost,
      avgRate,
      latestFxRate,
      fxDate: fxSnap?.date,
      twdEquivalent,
    });
  }

  return list.sort((a, b) => {
    if (a.currency === 'TWD') return -1;
    if (b.currency === 'TWD') return 1;
    return a.currency.localeCompare(b.currency);
  });
});

/** 依帳戶篩選後的持有標的清單（尚未套用類別與排序） */
const accountFilteredHoldings = computed<HoldingSummary[]>(() => {
  const list = replayResult.value.holdings;
  if (selectedAccountId.value === 'all') {
    return list;
  }
  return list.filter((h) => h.accountId === selectedAccountId.value);
});

/** 核心統計指標（隨帳戶篩選連動） */
const portfolioMetrics = computed(() => {
  const netCapitalTwd = filteredAccountStates.value.reduce((sum, s) => sum + s.netCapitalTwd, 0);
  const totalCashTwd = aggregatedCashPools.value.reduce((sum, p) => sum + p.twdEquivalent, 0);

  let totalMarketValueTwd = 0;
  let totalHoldingCostTwd = 0;
  let totalUnrealizedPnlTwd = 0;

  for (const h of accountFilteredHoldings.value) {
    totalHoldingCostTwd += h.totalCostTwd;
    if (h.marketValueTwd !== undefined) {
      totalMarketValueTwd += h.marketValueTwd;
      totalUnrealizedPnlTwd += h.unrealizedPnlTwd ?? 0;
    } else {
      // 若尚未設定任何市價，市值暫以成本估計以免總資產低估為僅剩現金
      totalMarketValueTwd += h.totalCostTwd;
    }
  }

  const totalAssetsTwd = totalCashTwd + totalMarketValueTwd;
  const unrealizedPnlRate =
    totalHoldingCostTwd > LEDGER_EPSILON ? totalUnrealizedPnlTwd / totalHoldingCostTwd : 0;

  return {
    netCapitalTwd,
    totalCashTwd,
    totalMarketValueTwd,
    totalHoldingCostTwd,
    totalUnrealizedPnlTwd,
    unrealizedPnlRate,
    totalAssetsTwd,
  };
});

/** 依類別篩選並排序後之持倉卡片清單 */
const displayedHoldings = computed<HoldingSummary[]>(() => {
  const filtered = accountFilteredHoldings.value.filter((h) => {
    if (selectedAssetFilter.value === 'all') return true;
    if (selectedAssetFilter.value === 'tw') {
      return h.assetType === 'tw_stock' || h.assetType === 'tw_etf' || h.currency === 'TWD';
    }
    if (selectedAssetFilter.value === 'us') {
      return h.assetType === 'us_stock' || h.assetType === 'us_etf';
    }
    if (selectedAssetFilter.value === 'fund') {
      return h.assetType === 'fund';
    }
    return true;
  });

  return [...filtered].sort((a, b) => {
    if (sortOption.value === 'symbol_asc') {
      return a.symbol.localeCompare(b.symbol);
    }
    if (sortOption.value === 'pnl_desc') {
      return (b.unrealizedPnlTwd ?? 0) - (a.unrealizedPnlTwd ?? 0);
    }
    if (sortOption.value === 'rate_desc') {
      return (b.unrealizedPnlRate ?? 0) - (a.unrealizedPnlRate ?? 0);
    }
    const valA = a.marketValueTwd ?? a.totalCostTwd;
    const valB = b.marketValueTwd ?? b.totalCostTwd;
    return valB - valA;
  });
});

/** 依 (accountId, symbol) 分組的未沖銷買進批次映射表 */
const openLotsByKey = computed(() => {
  const map = new Map<string, OpenLot[]>();
  for (const lot of replayResult.value.openLots) {
    const key = `${lot.accountId}__${lot.symbol}`;
    const list = map.get(key) ?? [];
    list.push(lot);
    map.set(key, list);
  }
  for (const list of map.values()) {
    list.sort((a, b) => a.buyDate.localeCompare(b.buyDate) || a.buyEventId - b.buyEventId);
  }
  return map;
});

/** 目前選取的單一帳戶物件（若為全部帳戶則回傳 null） */
const currentSelectedAccount = computed(() => {
  if (selectedAccountId.value === 'all') return null;
  return accounts.value.find((a) => a.id === selectedAccountId.value) ?? null;
});

/**
 * 格式化單價或淨值（保留至多 4 位小數）
 */
function formatUnitPrice(price: number | undefined, currency: string): string {
  if (price === undefined || !Number.isFinite(price)) return '—';
  const formatted = price.toLocaleString('zh-TW', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 4,
  });
  return `${currency} ${formatted}`;
}

/**
 * 取得資產類別繁體中文顯示標籤
 */
function getAssetTypeLabel(assetType?: InvestmentAssetType): string {
  switch (assetType) {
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
      return '加密資產';
    default:
      return '投資標的';
  }
}

/**
 * 計算單檔持倉於目前總資產中之佔比百分比字串
 */
function getHoldingWeightText(holding: HoldingSummary): string {
  const totalAssets = portfolioMetrics.value.totalAssetsTwd;
  if (totalAssets <= LEDGER_EPSILON) return '0.0%';
  const mv = holding.marketValueTwd ?? holding.totalCostTwd;
  const pct = (mv / totalAssets) * 100;
  return `${pct.toFixed(1)}%`;
}

/**
 * 取得特定持倉所屬未沖銷批次陣列
 */
function getLotsForHolding(holding: HoldingSummary): OpenLot[] {
  return openLotsByKey.value.get(`${holding.accountId}__${holding.symbol}`) ?? [];
}

/**
 * 檢查持倉卡片之批次手風琴是否展開
 */
function isLotExpanded(holding: HoldingSummary): boolean {
  return Boolean(expandedLotKeys.value[`${holding.accountId}__${holding.symbol}`]);
}

/**
 * 切換持倉卡片之批次手風琴展開狀態
 */
function toggleLotAccordion(holding: HoldingSummary): void {
  const key = `${holding.accountId}__${holding.symbol}`;
  expandedLotKeys.value[key] = !expandedLotKeys.value[key];
}

/**
 * 開啟新增投資帳戶彈窗
 */
function openCreateAccountModal(): void {
  editingAccount.value = null;
  isAccountModalOpen.value = true;
}

/**
 * 開啟編輯目前選取帳戶彈窗
 */
function openEditAccountModal(account: InvestmentAccount): void {
  editingAccount.value = account;
  isAccountModalOpen.value = true;
}

/**
 * 帳戶儲存成功後重新載入資料，並自動切換至新建立的帳戶（若原本處於空狀態）
 */
async function handleAccountSaved(accountId: number): Promise<void> {
  const wasEmpty = accounts.value.length === 0;
  isAccountModalOpen.value = false;
  editingAccount.value = null;
  await loadPortfolioData();
  if (wasEmpty) {
    selectedAccountId.value = accountId;
  }
}

/**
 * 開啟手動改價彈窗（標的市價）
 */
function openManualPriceModal(holding: HoldingSummary): void {
  priceModalTarget.value = {
    mode: 'price',
    symbol: holding.symbol,
    assetName: holding.assetName,
    currency: holding.currency,
    currentPrice: holding.currentPrice,
  };
  isPriceModalOpen.value = true;
}

/**
 * 開啟手動更新匯率彈窗
 */
function openManualFxModal(pool: AggregatedCashPool): void {
  priceModalTarget.value = {
    mode: 'fx',
    baseCurrency: pool.currency,
    quoteCurrency: 'TWD',
    currentRate: pool.latestFxRate > 0 ? pool.latestFxRate : undefined,
  };
  isPriceModalOpen.value = true;
}

/**
 * 手動行情／匯率更新成功後重新載入並即時重算
 */
async function handlePriceSaved(): Promise<void> {
  isPriceModalOpen.value = false;
  priceModalTarget.value = null;
  await loadPortfolioData();
}

/**
 * 同步公開市場最新行情與匯率至本機快照並重算持倉市值（共用開 App 之 sync-status 原則）：
 * 1. 先呼叫 checkAndSyncMarketBackup() 比對遠端與本機資料狀態。
 * 2. 若本機有尚未納入遠端追蹤清單之新持倉標的或尚無快照之外幣，僅針對該批新項目補抓並登記追蹤。
 * 3. 若無新項目且遠端無更新（up_to_date），不重複抓取報價，直接顯示「已同步最新資料」。
 */
async function handleRefreshQuotes(): Promise<void> {
  if (isSyncingQuotes.value) return;
  isSyncingQuotes.value = true;
  try {
    const backupRes = await checkAndSyncMarketBackup();
    if (!backupRes.ok) {
      await loadPortfolioData();
      quoteNoticeKind.value = backupRes.statusKind === 'offline' ? 'warning' : 'error';
      quoteNoticeMessage.value =
        backupRes.message || '同步最新報價失敗，已退回顯示本機快取資料。';
      return;
    }

    // 檢查是否有遠端尚未追蹤的新持倉標的或本機尚無快照之外幣
    const [held, trackedCache, latestFx] = await Promise.all([
      extractHeldAssetsAndCurrencies(),
      getAllTrackedAssetsCache(),
      getLatestFxSnapshots(),
    ]);
    const trackedSymbolSet = new Set(trackedCache.map((t) => t.symbol.trim().toUpperCase()));
    const fxCurrencySet = new Set(latestFx.map((f) => f.baseCurrency.trim().toUpperCase()));

    const untrackedAssets = held.assets.filter(
      (a) => !trackedSymbolSet.has(a.symbol.trim().toUpperCase()),
    );
    const untrackedCurrencies = held.currencies.filter(
      (c) => !fxCurrencySet.has(c.trim().toUpperCase()),
    );

    if (untrackedAssets.length > 0 || untrackedCurrencies.length > 0) {
      const quoteRes = await syncHeldMarketQuotes({
        assets: untrackedAssets,
        currencies: untrackedCurrencies,
      });
      await loadPortfolioData();

      if (!quoteRes.ok) {
        quoteNoticeKind.value = quoteRes.statusKind === 'offline' ? 'warning' : 'error';
        quoteNoticeMessage.value =
          quoteRes.message || '補抓新持倉報價失敗，已退回顯示本機快取資料。';
        return;
      }

      if (quoteRes.errors.length > 0) {
        const errorDetail = quoteRes.errors
          .map((e) => `${e.symbol || e.baseCurrency || '未知標的'}：${e.error}`)
          .join('；');
        quoteNoticeKind.value = 'warning';
        quoteNoticeMessage.value = `已補抓新持倉行情（${quoteRes.prices.length} 檔報價、${quoteRes.fx.length} 筆匯率）；部分項目失敗：${errorDetail}`;
        return;
      }

      quoteNoticeKind.value = 'info';
      quoteNoticeMessage.value = `已同步 ${quoteRes.prices.length + backupRes.syncedPricesCount} 檔標的報價與 ${quoteRes.fx.length + backupRes.syncedFxCount} 筆外幣匯率，持倉市值已重算。`;
      return;
    }

    await loadPortfolioData();

    if (backupRes.mode === 'up_to_date') {
      quoteNoticeKind.value = 'info';
      quoteNoticeMessage.value = '已同步最新資料';
      return;
    }

    quoteNoticeKind.value = 'info';
    quoteNoticeMessage.value = `已同步 ${backupRes.syncedPricesCount} 檔標的報價與 ${backupRes.syncedFxCount} 筆外幣匯率，持倉市值已重算。`;
  } finally {
    isSyncingQuotes.value = false;
  }
}

onMounted(() => {
  void loadPortfolioData();
});
</script>

<template>
  <div class="space-y-4">
    <!-- 載入中提示 -->
    <div
      v-if="isLoading"
      class="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500 shadow-xs"
    >
      載入投資持倉資料中...
    </div>

    <!-- 無帳戶空狀態：2 步驟引導 -->
    <section
      v-else-if="accounts.length === 0"
      data-testid="investment-empty-onboarding"
      class="rounded-2xl border border-cyan-200 bg-white p-5 shadow-xs space-y-4"
    >
      <div class="space-y-1">
        <span class="inline-block rounded-full bg-cyan-100 px-2.5 py-0.5 text-[11px] font-bold text-cyan-900">
          開始使用投資模組
        </span>
        <h2 class="text-lg font-extrabold text-slate-800">
          只需 2 步驟，開始追蹤獨立投資帳本
        </h2>
        <p class="text-xs text-slate-500 leading-relaxed">
          投資紀錄保存於獨立本機資料庫，與日常記帳完全隔離，支援多幣別換匯均價與個別辨認賣出損益。
        </p>
      </div>

      <ol class="space-y-3">
        <li class="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-2.5">
          <div class="flex items-start gap-2.5">
            <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-cyan-900 text-xs font-bold text-white">
              1
            </span>
            <div class="space-y-0.5">
              <div class="text-sm font-bold text-slate-800">建立第一個投資帳戶</div>
              <p class="text-xs text-slate-500">
                設定帳戶名稱（如台股主帳戶、複委託）與新台幣（TWD）起始資金及基準日期。
              </p>
            </div>
          </div>
          <button
            type="button"
            class="w-full min-h-[42px] rounded-xl bg-cyan-800 px-4 py-2 text-xs font-bold text-white shadow-xs transition-colors hover:bg-cyan-900"
            @click="openCreateAccountModal"
          >
            ＋ 新增投資帳戶
          </button>
        </li>

        <li class="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-2.5">
          <div class="flex items-start gap-2.5">
            <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-700 text-xs font-bold text-white">
              2
            </span>
            <div class="space-y-0.5">
              <div class="text-sm font-bold text-slate-800">記一筆交易或匯入明細</div>
              <p class="text-xs text-slate-500">
                建立帳戶後，可手動輸入買賣／換匯，或由標準 CSV 一次匯入歷史成交紀錄。
              </p>
            </div>
          </div>
          <div class="grid grid-cols-2 gap-2">
            <button
              type="button"
              class="min-h-[40px] rounded-xl border border-cyan-200 bg-white px-3 py-2 text-xs font-bold text-cyan-800 hover:bg-cyan-50"
              @click="emit('goToTrade', { mode: 'buy' })"
            >
              ✍️ 記一筆交易
            </button>
            <button
              type="button"
              class="min-h-[40px] rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100"
              @click="emit('goToImport')"
            >
              📥 匯入交易明細
            </button>
          </div>
        </li>
      </ol>
    </section>

    <!-- 已有帳戶：持倉總覽主畫面 -->
    <template v-else>
      <!-- 頂部控制列：帳戶篩選、新增／編輯帳戶、行情更新與配色切換 -->
      <section class="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs space-y-2.5">
        <div class="flex items-center gap-2">
          <select
            v-model="selectedAccountId"
            aria-label="選擇投資帳戶"
            class="flex-1 min-w-0 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-bold text-slate-800 focus:border-cyan-700 focus:outline-none"
          >
            <option value="all">全部帳戶（{{ accounts.length }}）</option>
            <option v-for="acc in accounts" :key="acc.id" :value="acc.id">
              {{ acc.name }}
            </option>
          </select>

          <button
            v-if="currentSelectedAccount"
            type="button"
            class="shrink-0 rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            @click="openEditAccountModal(currentSelectedAccount)"
          >
            ✏️ 編輯帳戶
          </button>

          <button
            type="button"
            class="shrink-0 rounded-xl border border-cyan-200 bg-cyan-50 px-2.5 py-2 text-xs font-bold text-cyan-900 hover:bg-cyan-100"
            @click="openCreateAccountModal"
          >
            ＋ 帳戶
          </button>
        </div>

        <div class="flex items-center justify-between gap-2 text-xs">
          <button
            type="button"
            :disabled="isSyncingQuotes"
            class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
            @click="handleRefreshQuotes"
          >
            {{ isSyncingQuotes ? '🔄 同步最新報價中...' : '🔄 同步最新報價' }}<span v-if="latestDataTimeLabel" class="ml-1 text-slate-400 tabular-nums">({{ latestDataTimeLabel }})</span>
          </button>

          <button
            type="button"
            class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-semibold text-slate-700 hover:bg-slate-100"
            @click="togglePnlScheme"
          >
            {{ pnlScheme === 'green_up' ? '配色：綠漲紅跌' : '配色：紅漲綠跌' }}
          </button>
        </div>

        <p
          v-if="quoteNoticeMessage"
          class="rounded-lg px-2.5 py-1.5 text-[11px]"
          :class="
            quoteNoticeKind === 'error'
              ? 'bg-rose-50 text-rose-700 border border-rose-200'
              : quoteNoticeKind === 'warning'
                ? 'bg-amber-50 text-amber-800 border border-amber-200'
                : 'bg-cyan-50/70 text-cyan-800'
          "
        >
          {{ quoteNoticeMessage }}
        </p>
      </section>

      <!-- 總資產核心卡片 -->
      <section
        data-testid="portfolio-summary-card"
        class="rounded-2xl border border-cyan-900/15 bg-white p-4 shadow-xs space-y-3.5"
      >
        <div class="flex items-start justify-between gap-2">
          <div>
            <div class="text-xs font-medium text-slate-500">約當台幣總資產</div>
            <div class="mt-0.5 text-2xl font-extrabold tracking-tight text-slate-900 tabular-nums">
              {{ formatCurrencyAmount(portfolioMetrics.totalAssetsTwd, 'TWD') }}
            </div>
          </div>

          <div class="text-right">
            <div class="text-[11px] font-medium text-slate-500">未實現損益</div>
            <div
              class="mt-0.5 text-sm font-extrabold tabular-nums"
              :class="getPnlTextClass(portfolioMetrics.totalUnrealizedPnlTwd, pnlScheme)"
            >
              {{ formatSignedCurrency(portfolioMetrics.totalUnrealizedPnlTwd, 'TWD') }}
            </div>
            <span
              class="mt-0.5 inline-block rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums"
              :class="getPnlBadgeClass(portfolioMetrics.totalUnrealizedPnlTwd, pnlScheme)"
            >
              {{ formatPercent(portfolioMetrics.unrealizedPnlRate) }}
            </span>
          </div>
        </div>

        <!-- 次要資產拆解（持倉市值 / 可用現金 / 累積淨投入） -->
        <div class="grid grid-cols-3 gap-2 border-t border-slate-100 pt-3 text-center">
          <div class="rounded-xl bg-slate-50 px-2 py-2">
            <div class="text-[11px] text-slate-500">持倉總現值</div>
            <div class="mt-0.5 text-xs font-bold text-slate-800 tabular-nums">
              {{ formatCurrencyAmount(portfolioMetrics.totalMarketValueTwd, 'TWD') }}
            </div>
          </div>
          <div class="rounded-xl bg-slate-50 px-2 py-2">
            <div class="text-[11px] text-slate-500">可用現金</div>
            <div class="mt-0.5 text-xs font-bold text-slate-800 tabular-nums">
              {{ formatCurrencyAmount(portfolioMetrics.totalCashTwd, 'TWD') }}
            </div>
          </div>
          <div class="rounded-xl bg-slate-50 px-2 py-2">
            <div class="text-[11px] text-slate-500">累積淨投入</div>
            <div class="mt-0.5 text-xs font-bold text-slate-800 tabular-nums">
              {{ formatCurrencyAmount(portfolioMetrics.netCapitalTwd, 'TWD') }}
            </div>
          </div>
        </div>

        <!-- 多幣別現金池展開切換 -->
        <div class="border-t border-slate-100 pt-2.5">
          <button
            type="button"
            class="flex w-full items-center justify-between rounded-xl px-2 py-1.5 text-xs font-bold text-cyan-900 hover:bg-cyan-50/70"
            @click="isCashPoolExpanded = !isCashPoolExpanded"
          >
            <span>💵 多幣別現金池明細（{{ aggregatedCashPools.length }} 種幣別）</span>
            <span>{{ isCashPoolExpanded ? '收合 ▴' : '展開 ▾' }}</span>
          </button>

          <div v-if="isCashPoolExpanded" class="mt-2 space-y-2">
            <div
              v-for="pool in aggregatedCashPools"
              :key="pool.currency"
              class="flex items-center justify-between rounded-xl border border-slate-100 bg-slate-50/80 px-3 py-2 text-xs"
            >
              <div class="space-y-0.5">
                <div class="flex items-center gap-1.5">
                  <span class="font-bold text-slate-800">{{ pool.currency }}</span>
                  <span v-if="pool.currency !== 'TWD'" class="text-[11px] text-slate-500 tabular-nums">
                    成本均匯 {{ pool.avgRate > 0 ? pool.avgRate.toFixed(2) : '—' }}
                    · 現匯 {{ pool.latestFxRate > 0 ? pool.latestFxRate.toFixed(2) : '—' }}
                  </span>
                </div>
                <div v-if="pool.currency !== 'TWD'" class="text-[11px] text-slate-400 tabular-nums">
                  約當 {{ formatCurrencyAmount(pool.twdEquivalent, 'TWD') }}
                </div>
              </div>

              <div class="flex items-center gap-2">
                <span class="font-bold text-slate-800 tabular-nums">
                  {{ formatCurrencyAmount(pool.balance, pool.currency) }}
                </span>
                <button
                  v-if="pool.currency !== 'TWD'"
                  type="button"
                  class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100"
                  @click="openManualFxModal(pool)"
                >
                  ✏️ 改匯率
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 持有標的清單標題與篩選列 -->
      <section class="space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              class="rounded-full px-3 py-1 text-xs font-bold transition-colors"
              :class="
                selectedAssetFilter === 'all'
                  ? 'bg-cyan-900 text-white'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
              "
              @click="selectedAssetFilter = 'all'"
            >
              全部
            </button>
            <button
              type="button"
              class="rounded-full px-3 py-1 text-xs font-bold transition-colors"
              :class="
                selectedAssetFilter === 'tw'
                  ? 'bg-cyan-900 text-white'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
              "
              @click="selectedAssetFilter = 'tw'"
            >
              台股
            </button>
            <button
              type="button"
              class="rounded-full px-3 py-1 text-xs font-bold transition-colors"
              :class="
                selectedAssetFilter === 'us'
                  ? 'bg-cyan-900 text-white'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
              "
              @click="selectedAssetFilter = 'us'"
            >
              美股
            </button>
            <button
              type="button"
              class="rounded-full px-3 py-1 text-xs font-bold transition-colors"
              :class="
                selectedAssetFilter === 'fund'
                  ? 'bg-cyan-900 text-white'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
              "
              @click="selectedAssetFilter = 'fund'"
            >
              基金
            </button>
          </div>

          <select
            v-model="sortOption"
            aria-label="持倉排序方式"
            class="rounded-xl border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 focus:border-cyan-700 focus:outline-none"
          >
            <option value="value_desc">依市值高→低</option>
            <option value="pnl_desc">依損益高→低</option>
            <option value="rate_desc">依報酬率高→低</option>
            <option value="symbol_asc">依代號排序</option>
          </select>
        </div>

        <!-- 無持倉標的提示（已有帳戶但尚未買入任何部位） -->
        <div
          v-if="displayedHoldings.length === 0"
          class="rounded-2xl border border-slate-200 bg-white p-6 text-center space-y-3 shadow-xs"
        >
          <p class="text-sm font-bold text-slate-700">
            {{ accountFilteredHoldings.length === 0 ? '目前尚無持有標的' : '此分類下尚無持有標的' }}
          </p>
          <p class="text-xs text-slate-500">
            可前往「✍️ 紀錄」登錄買進成交，或透過標準 CSV 匯入交易紀錄。
          </p>
          <div v-if="accountFilteredHoldings.length === 0" class="flex justify-center gap-2">
            <button
              type="button"
              class="rounded-xl bg-cyan-800 px-4 py-2 text-xs font-bold text-white hover:bg-cyan-900"
              @click="emit('goToTrade', { mode: 'buy', accountId: selectedAccountId === 'all' ? undefined : selectedAccountId })"
            >
              ✍️ 記一筆買入
            </button>
            <button
              type="button"
              class="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
              @click="emit('goToImport')"
            >
              📥 匯入明細
            </button>
          </div>
        </div>

        <!-- 持有標的卡片清單 -->
        <article
          v-for="holding in displayedHoldings"
          :key="`${holding.accountId}__${holding.symbol}`"
          class="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3"
        >
          <!-- 卡片標頭：代碼、名稱、帳戶標籤與未實現損益 -->
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-base font-extrabold text-slate-900">{{ holding.symbol }}</span>
                <span
                  v-if="holding.assetName"
                  class="text-xs font-semibold text-slate-600 truncate max-w-[140px]"
                >
                  {{ holding.assetName }}
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span class="rounded-md bg-slate-100 px-1.5 py-0.5 font-medium text-slate-600">
                  {{ getAssetTypeLabel(holding.assetType) }}
                </span>
                <span class="rounded-md bg-cyan-50 px-1.5 py-0.5 font-medium text-cyan-800">
                  {{ accountNameMap.get(holding.accountId) || `帳戶 #${holding.accountId}` }}
                </span>
                <span class="text-slate-400 tabular-nums">
                  佔比 {{ getHoldingWeightText(holding) }}
                </span>
              </div>
            </div>

            <!-- 未實現損益區 -->
            <div class="text-right shrink-0">
              <template v-if="holding.unrealizedPnl !== undefined">
                <div
                  class="text-sm font-extrabold tabular-nums"
                  :class="getPnlTextClass(holding.unrealizedPnl, pnlScheme)"
                >
                  {{ formatSignedCurrency(holding.unrealizedPnl, holding.currency, true) }}
                </div>
                <div
                  v-if="holding.currency !== 'TWD' && holding.unrealizedPnlTwd !== undefined"
                  class="text-[11px] font-semibold tabular-nums"
                  :class="getPnlTextClass(holding.unrealizedPnlTwd, pnlScheme)"
                >
                  約 {{ formatSignedCurrency(holding.unrealizedPnlTwd, 'TWD') }}
                </div>
                <span
                  class="mt-0.5 inline-block rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums"
                  :class="getPnlBadgeClass(holding.unrealizedPnl, pnlScheme)"
                >
                  {{ formatPercent(holding.unrealizedPnlRate) }}
                </span>
              </template>
              <span v-else class="text-xs text-slate-400">尚無市價</span>
            </div>
          </div>

          <!-- 核心數值格線 -->
          <div class="grid grid-cols-2 gap-x-3 gap-y-2 rounded-xl bg-slate-50/80 p-3 text-xs">
            <div>
              <div class="text-[11px] text-slate-500">持有數量</div>
              <div class="font-bold text-slate-800 tabular-nums">
                {{ formatQuantityWithLots(holding.totalQuantity, holding.assetType) }}
              </div>
            </div>

            <div class="text-right">
              <div class="text-[11px] text-slate-500">現值</div>
              <div class="font-bold text-slate-800 tabular-nums">
                {{
                  holding.marketValue !== undefined
                    ? formatCurrencyAmount(holding.marketValue, holding.currency)
                    : '—'
                }}
              </div>
              <div
                v-if="holding.currency !== 'TWD' && holding.marketValueTwd !== undefined"
                class="text-[10px] text-slate-400 tabular-nums"
              >
                約 {{ formatCurrencyAmount(holding.marketValueTwd, 'TWD') }}
              </div>
            </div>

            <div>
              <div class="text-[11px] text-slate-500">參考均價（移動平均）</div>
              <div class="font-semibold text-slate-700 tabular-nums">
                {{ formatUnitPrice(holding.avgUnitCost, holding.currency) }}
              </div>
            </div>

            <div class="text-right">
              <div class="text-[11px] text-slate-500">含費總成本</div>
              <div class="font-semibold text-slate-700 tabular-nums">
                {{ formatCurrencyAmount(holding.totalCost, holding.currency) }}
              </div>
              <div v-if="holding.currency !== 'TWD'" class="text-[10px] text-slate-400 tabular-nums">
                帳面 {{ formatCurrencyAmount(holding.totalCostTwd, 'TWD') }}
              </div>
            </div>

            <div class="col-span-2 flex items-center justify-between border-t border-slate-200/70 pt-1.5 text-[11px]">
              <span class="text-slate-500">
                現價：
                <strong class="text-slate-700 tabular-nums">
                  {{ formatUnitPrice(holding.currentPrice, holding.currency) }}
                </strong>
              </span>
              <span v-if="holding.priceDate" class="text-slate-400 tabular-nums">
                {{ holding.priceDate }} · {{ holding.priceSource || '快照' }}
              </span>
              <span v-else class="text-amber-600">尚未設定市價</span>
            </div>
          </div>

          <!-- 卡片操作列：[✏️ 改價]、[📈 走勢] 與 [批次 ▾] -->
          <div class="flex items-center justify-between gap-2 pt-0.5">
            <div class="flex items-center gap-1.5">
              <button
                type="button"
                class="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                @click="openManualPriceModal(holding)"
              >
                ✏️ 改價
              </button>
              <button
                type="button"
                :data-testid="`btn-holding-chart-${holding.symbol}`"
                class="rounded-xl border border-teal-200 bg-teal-50/70 px-3 py-1.5 text-xs font-semibold text-teal-800 hover:bg-teal-100"
                @click="emit('goToMarketChart', { symbol: holding.symbol })"
              >
                📈 走勢
              </button>
            </div>

            <button
              type="button"
              class="rounded-xl border border-cyan-200 bg-cyan-50/70 px-3 py-1.5 text-xs font-bold text-cyan-900 hover:bg-cyan-100"
              @click="toggleLotAccordion(holding)"
            >
              批次 ({{ getLotsForHolding(holding).length }}) {{ isLotExpanded(holding) ? '▴' : '▾' }}
            </button>
          </div>

          <!-- 手風琴展開：該標的未沖銷買進批次明細 -->
          <div
            v-if="isLotExpanded(holding)"
            class="rounded-xl border border-cyan-100 bg-cyan-50/40 p-3 space-y-2.5"
          >
            <div class="flex items-center justify-between">
              <span class="text-xs font-bold text-cyan-950">未沖銷買進批次（個別辨認）</span>
              <button
                type="button"
                class="rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-rose-700"
                @click="
                  emit('goToTrade', {
                    mode: 'sell',
                    accountId: holding.accountId,
                    symbol: holding.symbol,
                  })
                "
              >
                賣出此標的
              </button>
            </div>

            <ul class="space-y-1.5">
              <li
                v-for="lot in getLotsForHolding(holding)"
                :key="lot.buyEventId"
                class="flex items-center justify-between rounded-lg border border-white bg-white px-2.5 py-2 text-xs shadow-2xs"
              >
                <div class="space-y-0.5">
                  <div class="font-bold text-slate-700 tabular-nums">{{ lot.buyDate }}</div>
                  <div class="text-[11px] text-slate-500 tabular-nums">
                    剩餘 {{ formatQuantityWithLots(lot.remainingQuantity, lot.assetType) }}
                  </div>
                </div>
                <div class="text-right space-y-0.5">
                  <div class="font-semibold text-slate-800 tabular-nums">
                    單價 {{ formatUnitPrice(lot.unitCost, lot.currency) }}
                  </div>
                  <div class="text-[11px] text-slate-500 tabular-nums">
                    成本 {{ formatCurrencyAmount(lot.remainingCost, lot.currency) }}
                  </div>
                </div>
              </li>
            </ul>
          </div>
        </article>
      </section>
    </template>

    <!-- 新增／編輯投資帳戶彈窗 -->
    <InvestmentAccountModal
      :is-open="isAccountModalOpen"
      :editing-account="editingAccount"
      :existing-accounts="accounts"
      :existing-events="events"
      @saved="handleAccountSaved"
      @cancel="isAccountModalOpen = false"
    />

    <!-- 手動改價／改匯率彈窗 -->
    <ManualPriceModal
      :is-open="isPriceModalOpen"
      :target="priceModalTarget"
      @saved="handlePriceSaved"
      @cancel="isPriceModalOpen = false"
    />
  </div>
</template>
