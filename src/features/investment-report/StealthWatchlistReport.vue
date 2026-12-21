<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import {
  BookOpen,
  RefreshCw,
  SlidersHorizontal,
  ArrowLeft,
  Search,
  Copy,
  Check,
  X,
  RotateCcw,
} from 'lucide-vue-next';
import {
  investmentDb,
  getInvestmentSymbols,
  getAllTrackedAssetsCache,
  getAllPriceSnapshots,
} from './owner';
import { useInvestmentPreferences } from '@/investment/composables/useInvestmentPreferences';
import {
  DEFAULT_TRACKED_MARKET_INDICES,
  generateDefaultStealthAlias,
  normalizeAliasSymbolKey,
  resolveUniqueStealthAliasMap,
  MAX_SYMBOL_ALIAS_LENGTH,
} from '@/investment/utils/stealthAlias';
import { fetchMarketRealtimeBatch } from '@/investment/utils/marketApi';
import type {
  InvestmentAssetType,
  InvestmentSymbolRecord,
  MarketPriceSnapshot,
  MarketRealtimeQuoteItem,
  TrackedAssetCacheRecord,
} from '@/types/investment';

const STEALTH_DOC_TITLE = '服務節點效能基準 — Engineering Docs';
const AUTO_REFRESH_INTERVAL_MS = 60_000;

const props = withDefaults(
  defineProps<{
    autoRefreshMs?: number;
    fetcher?: typeof fetch;
  }>(),
  {
    autoRefreshMs: AUTO_REFRESH_INTERVAL_MS,
    fetcher: undefined,
  },
);

const emit = defineEmits<{
  (e: 'exit'): void;
  (e: 'go-to-settings'): void;
}>();

const {
  preferredSymbols,
  symbolAliases,
  togglePreferredSymbol,
  isPreferredSymbol,
  setSymbolAlias,
  clearSymbolAlias,
} = useInvestmentPreferences();

const trackedAssets = ref<TrackedAssetCacheRecord[]>([]);
const managedSymbols = ref<InvestmentSymbolRecord[]>([]);
const localLatestPriceMap = ref<Map<string, MarketPriceSnapshot>>(new Map());

const quoteMap = ref<Map<string, MarketRealtimeQuoteItem>>(new Map());
const errorBySymbol = ref<Map<string, string>>(new Map());
const isLoading = ref(false);
const globalStatusMessage = ref('');
const lastSyncedTimeLabel = ref('');
const autoRefreshEnabled = ref(true);

const searchQuery = ref('');
type SortKey = 'alias' | 'previousClose' | 'openPrice' | 'amplitudePercent' | 'latestPrice' | 'changePercent';
const indexSortKey = ref<SortKey>('alias');
const indexSortAsc = ref(true);
const sortKey = ref<SortKey>('alias');
const sortAsc = ref(true);
const activeSection = ref<'overview' | 'indices' | 'matrix' | 'formula' | 'notes'>('indices');

const isMappingModalOpen = ref(false);
const aliasDrafts = ref<Record<string, string>>({});
const copiedBookmark = ref(false);

let originalTitle = '';
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let fetchSeq = 0;
let isUnmounted = false;

const assetTypeBySymbol = computed(() => {
  const map = new Map<string, InvestmentAssetType>();
  for (const seed of DEFAULT_TRACKED_MARKET_INDICES) {
    map.set(normalizeAliasSymbolKey(seed.symbol), 'index');
  }
  for (const row of trackedAssets.value) {
    const key = normalizeAliasSymbolKey(row.symbol);
    if (key && row.assetType) {
      map.set(key, row.assetType);
    }
  }
  return map;
});

const publicNameBySymbol = computed(() => {
  const map = new Map<string, string>();
  for (const seed of DEFAULT_TRACKED_MARKET_INDICES) {
    map.set(normalizeAliasSymbolKey(seed.symbol), seed.name);
  }
  for (const row of trackedAssets.value) {
    const key = normalizeAliasSymbolKey(row.symbol);
    if (key && row.assetName?.trim()) {
      map.set(key, row.assetName.trim());
    }
  }
  for (const sym of managedSymbols.value) {
    const key = normalizeAliasSymbolKey(sym.symbol);
    if (key && sym.assetName?.trim() && !map.has(key)) {
      map.set(key, sym.assetName.trim());
    }
  }
  return map;
});

const trackedIndexTargets = computed<Array<{ symbol: string; symbolKey: string; publicName: string }>>(() => {
  const seen = new Set<string>();
  const list: Array<{ symbol: string; symbolKey: string; publicName: string }> = [];

  const activeTrackedIndices = trackedAssets.value.filter(
    (row) => row.isActive && row.assetType === 'index',
  );

  if (activeTrackedIndices.length > 0) {
    for (const row of activeTrackedIndices) {
      const clean = row.symbol.trim();
      const key = normalizeAliasSymbolKey(clean);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      list.push({
        symbol: clean,
        symbolKey: key,
        publicName: row.assetName?.trim() || publicNameBySymbol.value.get(key) || '',
      });
    }
  } else {
    for (const seed of DEFAULT_TRACKED_MARKET_INDICES) {
      const key = normalizeAliasSymbolKey(seed.symbol);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      list.push({
        symbol: seed.symbol,
        symbolKey: key,
        publicName: seed.name,
      });
    }
  }

  return list;
});

const uniqueAliasMap = computed(() =>
  resolveUniqueStealthAliasMap(
    [...trackedIndexTargets.value.map((t) => t.symbol), ...preferredSymbols.value],
    symbolAliases.value,
  ),
);

interface WatchlistDisplayRow {
  symbolKey: string;
  alias: string;
  previousClose: number | null;
  openPrice: number | null;
  highPrice: number | null;
  lowPrice: number | null;
  amplitudePercent: number | null;
  latestPrice: number | null;
  changePercent: number | null;
  asOfLabel: string;
  isFallbackCache: boolean;
  hasError: boolean;
}

function buildDisplayRowForSymbol(rawSym: string): WatchlistDisplayRow | null {
  const key = normalizeAliasSymbolKey(rawSym);
  if (!key) return null;

  const alias = uniqueAliasMap.value.get(key) ?? generateDefaultStealthAlias(key);
  const live = quoteMap.value.get(key);
  const cached = localLatestPriceMap.value.get(key);
  const hasError = errorBySymbol.value.has(key);

  if (live) {
    return {
      symbolKey: key,
      alias,
      previousClose: live.previousClose,
      openPrice: live.openPrice,
      highPrice: live.highPrice,
      lowPrice: live.lowPrice,
      amplitudePercent: live.amplitudePercent,
      latestPrice: live.latestPrice,
      changePercent: live.changePercent,
      asOfLabel: live.asOfTime || live.asOfDate || '—',
      isFallbackCache: false,
      hasError: false,
    };
  }
  if (cached) {
    return {
      symbolKey: key,
      alias,
      previousClose: null,
      openPrice: null,
      highPrice: null,
      lowPrice: null,
      amplitudePercent: null,
      latestPrice: cached.price,
      changePercent: null,
      asOfLabel: cached.date || '—',
      isFallbackCache: true,
      hasError,
    };
  }
  return {
    symbolKey: key,
    alias,
    previousClose: null,
    openPrice: null,
    highPrice: null,
    lowPrice: null,
    amplitudePercent: null,
    latestPrice: null,
    changePercent: null,
    asOfLabel: '—',
    isFallbackCache: false,
    hasError,
  };
}

function filterAndSortRows(
  rows: WatchlistDisplayRow[],
  query: string,
  key: SortKey,
  asc: boolean,
): WatchlistDisplayRow[] {
  const q = query.trim().toLowerCase();
  const list = q ? rows.filter((row) => row.alias.toLowerCase().includes(q)) : [...rows];
  const dir = asc ? 1 : -1;

  return list.sort((a, b) => {
    if (key === 'alias') {
      return a.alias.localeCompare(b.alias) * dir;
    }
    const va = a[key];
    const vb = b[key];
    if (va === null && vb === null) return a.alias.localeCompare(b.alias);
    if (va === null) return 1;
    if (vb === null) return -1;
    if (va === vb) return a.alias.localeCompare(b.alias);
    return (va - vb) * dir;
  });
}

const indexDisplayRows = computed<WatchlistDisplayRow[]>(() => {
  const rows: WatchlistDisplayRow[] = [];
  for (const item of trackedIndexTargets.value) {
    const row = buildDisplayRowForSymbol(item.symbol);
    if (row) rows.push(row);
  }
  return rows;
});

const filteredSortedIndexRows = computed<WatchlistDisplayRow[]>(() =>
  filterAndSortRows(indexDisplayRows.value, searchQuery.value, indexSortKey.value, indexSortAsc.value),
);

const displayRows = computed<WatchlistDisplayRow[]>(() => {
  const rows: WatchlistDisplayRow[] = [];
  for (const rawSym of preferredSymbols.value) {
    const row = buildDisplayRowForSymbol(rawSym);
    if (row) rows.push(row);
  }
  return rows;
});

const filteredSortedRows = computed<WatchlistDisplayRow[]>(() =>
  filterAndSortRows(displayRows.value, searchQuery.value, sortKey.value, sortAsc.value),
);

const indexMappingCandidates = computed<
  Array<{ symbol: string; symbolKey: string; publicName: string; defaultAlias: string }>
>(() =>
  trackedIndexTargets.value.map((item) => ({
    symbol: item.symbol,
    symbolKey: item.symbolKey,
    publicName: item.publicName,
    defaultAlias: generateDefaultStealthAlias(item.symbolKey),
  })),
);

const mappingCandidates = computed<
  Array<{ symbol: string; symbolKey: string; publicName: string; defaultAlias: string; isPreferred: boolean }>
>(() => {
  const seen = new Set<string>();
  const list: Array<{
    symbol: string;
    symbolKey: string;
    publicName: string;
    defaultAlias: string;
    isPreferred: boolean;
  }> = [];

  for (const rawSym of preferredSymbols.value) {
    const clean = rawSym.trim();
    const key = normalizeAliasSymbolKey(clean);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    list.push({
      symbol: clean,
      symbolKey: key,
      publicName: publicNameBySymbol.value.get(key) ?? '',
      defaultAlias: generateDefaultStealthAlias(key),
      isPreferred: true,
    });
  }

  for (const sym of managedSymbols.value) {
    const clean = sym.symbol.trim();
    const key = normalizeAliasSymbolKey(clean);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    list.push({
      symbol: clean,
      symbolKey: key,
      publicName: sym.assetName?.trim() || publicNameBySymbol.value.get(key) || '',
      defaultAlias: generateDefaultStealthAlias(key),
      isPreferred: isPreferredSymbol(clean),
    });
  }

  return list;
});

const todayIsoDate = computed(() => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
});

const summaryStats = computed(() => {
  const deduped = new Map<string, WatchlistDisplayRow>();
  for (const row of indexDisplayRows.value) {
    deduped.set(row.symbolKey, row);
  }
  for (const row of displayRows.value) {
    deduped.set(row.symbolKey, row);
  }
  const combined = Array.from(deduped.values());
  const total = combined.length;
  const liveCount = combined.filter((r) => !r.isFallbackCache && r.latestPrice !== null).length;
  const ampValues = combined
    .map((r) => r.amplitudePercent)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const avgAmplitude =
    ampValues.length > 0
      ? Number((ampValues.reduce((sum, v) => sum + v, 0) / ampValues.length).toFixed(2))
      : null;
  return {
    total,
    indexCount: indexDisplayRows.value.length,
    watchlistCount: displayRows.value.length,
    liveCount,
    avgAmplitude,
  };
});

function toggleIndexSort(key: SortKey): void {
  if (indexSortKey.value === key) {
    indexSortAsc.value = !indexSortAsc.value;
  } else {
    indexSortKey.value = key;
    indexSortAsc.value = key === 'alias';
  }
}

function getIndexSortIndicator(key: SortKey): string {
  if (indexSortKey.value !== key) return '';
  return indexSortAsc.value ? ' ↑' : ' ↓';
}

function toggleSort(key: SortKey): void {
  if (sortKey.value === key) {
    sortAsc.value = !sortAsc.value;
  } else {
    sortKey.value = key;
    sortAsc.value = key === 'alias';
  }
}

function getSortIndicator(key: SortKey): string {
  if (sortKey.value !== key) return '';
  return sortAsc.value ? ' ↑' : ' ↓';
}

function formatNumeric(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  return val.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatAmplitude(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  return `${val.toFixed(2)}%`;
}

function formatDeltaPercent(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(2)}%`;
}

function buildRangeHint(row: WatchlistDisplayRow): string | undefined {
  if (row.lowPrice === null || row.highPrice === null) return undefined;
  return `區間 ${formatNumeric(row.lowPrice)} 至 ${formatNumeric(row.highPrice)}`;
}

function formatNowTime(): string {
  return new Date().toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

async function loadLocalMetadata(): Promise<void> {
  try {
    const [tracked, symbols, snapshots] = await Promise.all([
      getAllTrackedAssetsCache(investmentDb),
      getInvestmentSymbols(investmentDb),
      getAllPriceSnapshots(investmentDb),
    ]);
    if (isUnmounted) return;
    trackedAssets.value = tracked;
    managedSymbols.value = symbols;

    const latestMap = new Map<string, MarketPriceSnapshot>();
    for (const snap of snapshots) {
      const key = normalizeAliasSymbolKey(snap.symbol);
      if (!key) continue;
      const prev = latestMap.get(key);
      if (!prev || snap.date > prev.date) {
        latestMap.set(key, snap);
      }
    }
    localLatestPriceMap.value = latestMap;
  } catch {
    // 本機快取讀取異常時仍可透過即時 API 查詢
  }
}

async function refreshRealtimeQuotes(): Promise<void> {
  const assetInputs: Array<{ symbol: string; assetType?: InvestmentAssetType }> = [];
  const seen = new Set<string>();

  for (const idx of trackedIndexTargets.value) {
    if (seen.has(idx.symbolKey)) continue;
    seen.add(idx.symbolKey);
    assetInputs.push({ symbol: idx.symbol, assetType: 'index' });
  }

  for (const rawSym of preferredSymbols.value) {
    const symbol = rawSym.trim();
    const key = normalizeAliasSymbolKey(symbol);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const assetType = assetTypeBySymbol.value.get(key);
    assetInputs.push({
      symbol,
      ...(assetType ? { assetType } : {}),
    });
  }

  if (assetInputs.length === 0) {
    quoteMap.value = new Map();
    errorBySymbol.value = new Map();
    globalStatusMessage.value = '';
    return;
  }

  const currentSeq = ++fetchSeq;
  isLoading.value = true;
  globalStatusMessage.value = '';

  try {
    const res = await fetchMarketRealtimeBatch({
      assets: assetInputs,
      fetcher: props.fetcher,
    });

    if (isUnmounted || currentSeq !== fetchSeq) return;

    if (!res.ok) {
      globalStatusMessage.value = res.message || '暫時無法同步遠端指標，顯示最近一次基準快取。';
      return;
    }

    const nextQuotes = new Map<string, MarketRealtimeQuoteItem>(quoteMap.value);
    for (const item of res.quotes) {
      const key = normalizeAliasSymbolKey(item.symbol);
      if (key) {
        nextQuotes.set(key, item);
      }
    }
    quoteMap.value = nextQuotes;

    const nextErrors = new Map<string, string>();
    for (const err of res.errors) {
      const key = normalizeAliasSymbolKey(err.symbol);
      if (key) {
        nextErrors.set(key, err.error);
      }
    }
    errorBySymbol.value = nextErrors;
    lastSyncedTimeLabel.value = formatNowTime();

    if (res.errors.length > 0 && res.quotes.length === 0) {
      globalStatusMessage.value = '遠端端點回傳空白資料，請確認追蹤項目或稍後再試。';
    } else if (res.errors.length > 0) {
      globalStatusMessage.value = `部分項目（${res.errors.length} 筆）未取得最新觀測值，已維持快取基準。`;
    }
  } finally {
    if (!isUnmounted && currentSeq === fetchSeq) {
      isLoading.value = false;
    }
  }
}

function stopAutoRefreshTimer(): void {
  if (refreshTimer !== null) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

function startAutoRefreshTimer(): void {
  stopAutoRefreshTimer();
  if (!autoRefreshEnabled.value || props.autoRefreshMs <= 0) return;
  refreshTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!isLoading.value && (trackedIndexTargets.value.length > 0 || preferredSymbols.value.length > 0)) {
      void refreshRealtimeQuotes();
    }
  }, props.autoRefreshMs);
}

function toggleAutoRefresh(): void {
  autoRefreshEnabled.value = !autoRefreshEnabled.value;
}

function openMappingModal(): void {
  const drafts: Record<string, string> = {};
  for (const item of indexMappingCandidates.value) {
    drafts[item.symbolKey] = symbolAliases.value[item.symbolKey] ?? '';
  }
  for (const item of mappingCandidates.value) {
    drafts[item.symbolKey] = symbolAliases.value[item.symbolKey] ?? '';
  }
  aliasDrafts.value = drafts;
  isMappingModalOpen.value = true;
}

function closeMappingModal(): void {
  isMappingModalOpen.value = false;
}

function handleAliasInput(symbol: string, symbolKey: string, value: string): void {
  aliasDrafts.value = {
    ...aliasDrafts.value,
    [symbolKey]: value,
  };
  setSymbolAlias(symbol, value);
}

function handleResetAlias(symbol: string, symbolKey: string): void {
  aliasDrafts.value = {
    ...aliasDrafts.value,
    [symbolKey]: '',
  };
  clearSymbolAlias(symbol);
}

function scrollToSection(section: 'overview' | 'indices' | 'matrix' | 'formula' | 'notes'): void {
  activeSection.value = section;
  if (typeof document === 'undefined') return;
  const el = document.getElementById(`docs-section-${section}`);
  if (el && typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

async function copyDirectUrl(): Promise<void> {
  if (typeof window === 'undefined') return;
  const directUrl = `${window.location.origin}${window.location.pathname}?view=docs`;
  try {
    await navigator.clipboard?.writeText(directUrl);
    copiedBookmark.value = true;
    setTimeout(() => {
      copiedBookmark.value = false;
    }, 2000);
  } catch {
    copiedBookmark.value = false;
  }
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  if (isMappingModalOpen.value) {
    closeMappingModal();
    return;
  }
  const target = event.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  ) {
    return;
  }
  emit('exit');
}

watch(autoRefreshEnabled, () => {
  startAutoRefreshTimer();
});

watch(
  () => preferredSymbols.value.join(','),
  () => {
    if (!isUnmounted) {
      void refreshRealtimeQuotes();
    }
  },
);

onMounted(async () => {
  isUnmounted = false;
  if (typeof document !== 'undefined') {
    originalTitle = document.title;
    document.title = STEALTH_DOC_TITLE;
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', handleKeydown);
  }
  await loadLocalMetadata();
  await refreshRealtimeQuotes();
  startAutoRefreshTimer();
});

onUnmounted(() => {
  isUnmounted = true;
  stopAutoRefreshTimer();
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleKeydown);
  }
  if (typeof document !== 'undefined' && originalTitle) {
    document.title = originalTitle;
  }
});
</script>

<template>
  <div
    data-testid="stealth-docs-view"
    class="min-h-screen bg-white text-slate-800 flex flex-col font-sans"
  >
    <header class="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-xs">
      <div class="max-w-7xl mx-auto h-14 px-4 sm:px-6 flex items-center justify-between gap-3">
        <div class="flex items-center gap-2.5 min-w-0">
          <BookOpen class="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
          <span class="text-sm font-semibold text-slate-900 tracking-tight truncate">
            Engineering Docs
          </span>
          <span class="hidden sm:inline text-slate-300">/</span>
          <span class="hidden sm:inline text-xs text-slate-500 truncate">
            Architecture / Performance Baselines
          </span>
          <span
            class="hidden md:inline-block rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] font-mono text-slate-500"
          >
            v2.4
          </span>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          <div class="relative hidden sm:block">
            <Search
              class="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              v-model="searchQuery"
              type="search"
              data-testid="stealth-search-input"
              aria-label="篩選模組代稱"
              placeholder="篩選模組..."
              class="w-40 lg:w-48 rounded-md border border-slate-200 bg-slate-50 pl-8 pr-2.5 py-1 text-xs text-slate-700 placeholder:text-slate-400 focus:bg-white focus:border-slate-400 focus:outline-none"
            />
          </div>

          <button
            type="button"
            data-testid="btn-stealth-refresh"
            :disabled="isLoading"
            class="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            @click="refreshRealtimeQuotes"
          >
            <RefreshCw class="w-3.5 h-3.5" :class="{ 'animate-spin': isLoading }" aria-hidden="true" />
            <span>{{ isLoading ? '同步中' : '同步' }}</span>
          </button>

          <button
            type="button"
            data-testid="btn-stealth-auto-toggle"
            :aria-pressed="autoRefreshEnabled"
            class="hidden md:inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors"
            :class="
              autoRefreshEnabled
                ? 'border-slate-300 bg-slate-100 text-slate-800'
                : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
            "
            @click="toggleAutoRefresh"
          >
            <span>{{ autoRefreshEnabled ? '自動 60s：開' : '自動 60s：關' }}</span>
          </button>

          <button
            type="button"
            data-testid="btn-stealth-open-mapping"
            class="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
            @click="openMappingModal"
          >
            <SlidersHorizontal class="w-3.5 h-3.5" aria-hidden="true" />
            <span class="hidden sm:inline">名詞對照</span>
          </button>

          <button
            type="button"
            data-testid="btn-stealth-exit"
            title="返回原本介面（Esc）"
            class="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800"
            @click="emit('exit')"
          >
            <ArrowLeft class="w-3.5 h-3.5" aria-hidden="true" />
            <span>返回</span>
          </button>
        </div>
      </div>
    </header>

    <div class="flex-1 max-w-7xl w-full mx-auto flex">
      <aside
        aria-label="文件目錄"
        class="hidden lg:flex lg:flex-col w-60 shrink-0 border-r border-slate-200 bg-slate-50/50 px-4 py-6 justify-between"
      >
        <nav class="space-y-6 text-xs">
          <div>
            <p class="px-2 mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Overview
            </p>
            <ul class="space-y-0.5">
              <li>
                <button
                  type="button"
                  class="w-full text-left px-2.5 py-1.5 rounded-md transition-colors"
                  :class="
                    activeSection === 'overview'
                      ? 'bg-slate-200/70 text-slate-900 font-semibold'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  "
                  @click="scrollToSection('overview')"
                >
                  1. 系統執行環境
                </button>
              </li>
              <li>
                <button
                  type="button"
                  class="w-full text-left px-2.5 py-1.5 rounded-md transition-colors"
                  :class="
                    activeSection === 'indices'
                      ? 'bg-slate-200/70 text-slate-900 font-semibold'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  "
                  @click="scrollToSection('indices')"
                >
                  2. 區域叢集基準
                </button>
              </li>
              <li>
                <button
                  type="button"
                  class="w-full text-left px-2.5 py-1.5 rounded-md transition-colors"
                  :class="
                    activeSection === 'matrix'
                      ? 'bg-slate-200/70 text-slate-900 font-semibold'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  "
                  @click="scrollToSection('matrix')"
                >
                  3. 常駐模組指標
                </button>
              </li>
            </ul>
          </div>

          <div>
            <p class="px-2 mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Specification
            </p>
            <ul class="space-y-0.5">
              <li>
                <button
                  type="button"
                  class="w-full text-left px-2.5 py-1.5 rounded-md transition-colors"
                  :class="
                    activeSection === 'formula'
                      ? 'bg-slate-200/70 text-slate-900 font-semibold'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  "
                  @click="scrollToSection('formula')"
                >
                  4. 指標計算定義
                </button>
              </li>
              <li>
                <button
                  type="button"
                  class="w-full text-left px-2.5 py-1.5 rounded-md transition-colors"
                  :class="
                    activeSection === 'notes'
                      ? 'bg-slate-200/70 text-slate-900 font-semibold'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  "
                  @click="scrollToSection('notes')"
                >
                  5. 同步紀錄與附錄
                </button>
              </li>
            </ul>
          </div>
        </nav>

        <div class="pt-4 border-t border-slate-200 text-[11px] text-slate-400 space-y-2">
          <div class="flex items-center justify-between">
            <span>快捷返回</span>
            <kbd class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
              Esc
            </kbd>
          </div>
          <button
            type="button"
            class="text-slate-500 hover:text-slate-800 underline underline-offset-2"
            @click="emit('exit')"
          >
            ← 返回主控台
          </button>
        </div>
      </aside>

      <main class="flex-1 min-w-0 px-4 sm:px-8 lg:px-12 py-8 space-y-10">
        <section id="docs-section-overview" class="space-y-3 border-b border-slate-200 pb-6">
          <div class="flex flex-wrap items-center gap-2 text-[11px] font-mono text-slate-500">
            <span>TECHNICAL REFERENCE</span>
            <span>·</span>
            <span>DATE {{ todayIsoDate }}</span>
            <template v-if="lastSyncedTimeLabel">
              <span>·</span>
              <span data-testid="stealth-last-synced">LAST SYNC {{ lastSyncedTimeLabel }}</span>
            </template>
          </div>
          <h1 class="text-2xl font-bold tracking-tight text-slate-900">
            服務節點效能基準與即時指標表
          </h1>
          <p class="text-sm leading-relaxed text-slate-600 max-w-3xl">
            本頁彙整各區域叢集與系統常駐模組於現行週期之基準參考值、初始載入值、區間波動度與即時觀測值，並與前一日結算基準進行偏差比對，供日常維運與資源評估檢視。
          </p>

          <div class="grid grid-cols-2 sm:grid-cols-3 gap-3 pt-2 max-w-2xl">
            <div class="rounded-md border border-slate-200 bg-slate-50/60 px-3.5 py-2.5">
              <span class="block text-[11px] text-slate-500">監控項目數</span>
              <span class="text-base font-semibold text-slate-900 tabular-nums">
                {{ summaryStats.total }}
              </span>
            </div>
            <div class="rounded-md border border-slate-200 bg-slate-50/60 px-3.5 py-2.5">
              <span class="block text-[11px] text-slate-500">即時連線節點</span>
              <span class="text-base font-semibold text-slate-900 tabular-nums">
                {{ summaryStats.liveCount }} / {{ summaryStats.total }}
              </span>
            </div>
            <div class="rounded-md border border-slate-200 bg-slate-50/60 px-3.5 py-2.5 col-span-2 sm:col-span-1">
              <span class="block text-[11px] text-slate-500">平均區間波動度</span>
              <span class="text-base font-semibold text-slate-900 tabular-nums">
                {{ formatAmplitude(summaryStats.avgAmplitude) }}
              </span>
            </div>
          </div>

          <div
            v-if="globalStatusMessage"
            data-testid="stealth-status-notice"
            class="rounded-md border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs text-slate-600"
          >
            {{ globalStatusMessage }}
          </div>

          <div class="flex items-center gap-2 sm:hidden pt-1">
            <input
              v-model="searchQuery"
              type="search"
              aria-label="篩選模組代稱"
              placeholder="篩選模組代稱..."
              class="flex-1 rounded-md border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-700 focus:bg-white focus:border-slate-400 focus:outline-none"
            />
            <button
              type="button"
              class="rounded-md border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600"
              @click="toggleAutoRefresh"
            >
              {{ autoRefreshEnabled ? '60s 開' : '60s 關' }}
            </button>
          </div>
        </section>

        <section id="docs-section-indices" class="space-y-4">
          <div>
            <h2 class="text-lg font-semibold text-slate-900">2. 區域叢集基準指標表</h2>
            <p class="text-xs text-slate-500 mt-0.5">
              對應系統排程持續追蹤之主要區域基準群組，全部以內部代稱顯示，滑鼠停留於波動度數值可檢視區間上下界。
            </p>
          </div>

          <div class="overflow-x-auto rounded-lg border border-slate-200">
            <table
              data-testid="stealth-indices-table"
              class="w-full border-collapse text-left text-sm"
            >
              <thead>
                <tr class="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th class="px-4 py-2.5">
                    <button
                      type="button"
                      class="hover:text-slate-900"
                      title="指數假名"
                      @click="toggleIndexSort('alias')"
                    >
                      叢集代稱{{ getIndexSortIndicator('alias') }}
                    </button>
                  </th>
                  <th class="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      class="hover:text-slate-900"
                      title="前一日收盤價"
                      @click="toggleIndexSort('previousClose')"
                    >
                      基準值{{ getIndexSortIndicator('previousClose') }}
                    </button>
                  </th>
                  <th class="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      class="hover:text-slate-900"
                      title="開盤價"
                      @click="toggleIndexSort('openPrice')"
                    >
                      初始值{{ getIndexSortIndicator('openPrice') }}
                    </button>
                  </th>
                  <th class="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      class="hover:text-slate-900"
                      title="當日震幅 (最高 - 最低) / 前一日收盤價"
                      @click="toggleIndexSort('amplitudePercent')"
                    >
                      波動度{{ getIndexSortIndicator('amplitudePercent') }}
                    </button>
                  </th>
                  <th class="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      class="hover:text-slate-900"
                      title="即時報價"
                      @click="toggleIndexSort('latestPrice')"
                    >
                      當前值{{ getIndexSortIndicator('latestPrice') }}
                    </button>
                  </th>
                  <th class="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      class="hover:text-slate-900"
                      title="漲跌幅 (即時報價 - 前一日收盤價) / 前一日收盤價"
                      @click="toggleIndexSort('changePercent')"
                    >
                      偏差率{{ getIndexSortIndicator('changePercent') }}
                    </button>
                  </th>
                  <th class="px-4 py-2.5 text-right text-slate-500">同步時間</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-200 bg-white">
                <tr v-if="filteredSortedIndexRows.length === 0">
                  <td colspan="7" class="px-4 py-6 text-center text-xs text-slate-400">
                    找不到符合篩選條件的區域叢集項目
                  </td>
                </tr>
                <tr
                  v-for="row in filteredSortedIndexRows"
                  :key="`idx-${row.symbolKey}`"
                  :data-testid="`stealth-index-row-${row.symbolKey}`"
                  class="hover:bg-slate-50/80 transition-colors"
                >
                  <td class="px-4 py-2.5 font-mono text-xs font-medium text-slate-900 whitespace-nowrap">
                    {{ row.alias }}
                  </td>
                  <td class="px-4 py-2.5 text-right font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap">
                    {{ formatNumeric(row.previousClose) }}
                  </td>
                  <td class="px-4 py-2.5 text-right font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap">
                    {{ formatNumeric(row.openPrice) }}
                  </td>
                  <td
                    class="px-4 py-2.5 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap"
                    :title="buildRangeHint(row)"
                  >
                    {{ formatAmplitude(row.amplitudePercent) }}
                  </td>
                  <td class="px-4 py-2.5 text-right font-mono text-xs font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                    {{ formatNumeric(row.latestPrice) }}
                    <span
                      v-if="row.isFallbackCache"
                      class="ml-1 text-[10px] font-normal text-slate-400"
                      title="本機快取基準"
                    >
                      (cached)
                    </span>
                  </td>
                  <td class="px-4 py-2.5 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                    {{ formatDeltaPercent(row.changePercent) }}
                  </td>
                  <td class="px-4 py-2.5 text-right font-mono text-[11px] text-slate-400 tabular-nums whitespace-nowrap">
                    {{ row.asOfLabel }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section id="docs-section-matrix" class="space-y-4 border-t border-slate-200 pt-6">
          <div>
            <h2 class="text-lg font-semibold text-slate-900">3. 常駐模組效能指標表</h2>
            <p class="text-xs text-slate-500 mt-0.5">
              點擊表頭可排序；所有項目皆以內部代稱顯示，滑鼠停留於波動度數值可檢視區間上下界。
            </p>
          </div>

          <div
            v-if="preferredSymbols.length === 0"
            data-testid="stealth-empty-state"
            class="rounded-lg border border-slate-200 bg-slate-50/50 p-8 text-center space-y-3"
          >
            <p class="text-sm font-medium text-slate-700">尚未設定常用監控模組</p>
            <p class="text-xs text-slate-500 max-w-md mx-auto">
              請先於「名詞對照」勾選常用項目，或返回投資設定頁標記常用標的（★），系統將自動產生中性代稱並載入即時指標。
            </p>
            <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
              <button
                type="button"
                class="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                @click="openMappingModal"
              >
                開啟名詞對照設定
              </button>
              <button
                type="button"
                class="rounded-md border border-slate-200 bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/70"
                @click="emit('go-to-settings')"
              >
                前往管理清單
              </button>
            </div>
          </div>

          <div v-else class="overflow-x-auto rounded-lg border border-slate-200">
            <table
              data-testid="stealth-metrics-table"
              class="w-full border-collapse text-left text-sm"
            >
              <thead>
                <tr class="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th class="px-4 py-2.5">
                    <button
                      type="button"
                      class="hover:text-slate-900"
                      title="標的假名"
                      @click="toggleSort('alias')"
                    >
                      模組代稱{{ getSortIndicator('alias') }}
                    </button>
                  </th>
                  <th class="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      class="hover:text-slate-900"
                      title="前一日收盤價"
                      @click="toggleSort('previousClose')"
                    >
                      基準值{{ getSortIndicator('previousClose') }}
                    </button>
                  </th>
                  <th class="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      class="hover:text-slate-900"
                      title="開盤價"
                      @click="toggleSort('openPrice')"
                    >
                      初始值{{ getSortIndicator('openPrice') }}
                    </button>
                  </th>
                  <th class="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      class="hover:text-slate-900"
                      title="當日震幅 (最高 - 最低) / 前一日收盤價"
                      @click="toggleSort('amplitudePercent')"
                    >
                      波動度{{ getSortIndicator('amplitudePercent') }}
                    </button>
                  </th>
                  <th class="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      class="hover:text-slate-900"
                      title="即時報價"
                      @click="toggleSort('latestPrice')"
                    >
                      當前值{{ getSortIndicator('latestPrice') }}
                    </button>
                  </th>
                  <th class="px-4 py-2.5 text-right">
                    <button
                      type="button"
                      class="hover:text-slate-900"
                      title="漲跌幅 (即時報價 - 前一日收盤價) / 前一日收盤價"
                      @click="toggleSort('changePercent')"
                    >
                      偏差率{{ getSortIndicator('changePercent') }}
                    </button>
                  </th>
                  <th class="px-4 py-2.5 text-right text-slate-500">同步時間</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-200 bg-white">
                <tr v-if="filteredSortedRows.length === 0">
                  <td colspan="7" class="px-4 py-6 text-center text-xs text-slate-400">
                    找不到符合篩選條件的模組項目
                  </td>
                </tr>
                <tr
                  v-for="row in filteredSortedRows"
                  :key="row.symbolKey"
                  :data-testid="`stealth-row-${row.symbolKey}`"
                  class="hover:bg-slate-50/80 transition-colors"
                >
                  <td class="px-4 py-2.5 font-mono text-xs font-medium text-slate-900 whitespace-nowrap">
                    {{ row.alias }}
                  </td>
                  <td class="px-4 py-2.5 text-right font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap">
                    {{ formatNumeric(row.previousClose) }}
                  </td>
                  <td class="px-4 py-2.5 text-right font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap">
                    {{ formatNumeric(row.openPrice) }}
                  </td>
                  <td
                    class="px-4 py-2.5 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap"
                    :title="buildRangeHint(row)"
                  >
                    {{ formatAmplitude(row.amplitudePercent) }}
                  </td>
                  <td class="px-4 py-2.5 text-right font-mono text-xs font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                    {{ formatNumeric(row.latestPrice) }}
                    <span
                      v-if="row.isFallbackCache"
                      class="ml-1 text-[10px] font-normal text-slate-400"
                      title="本機快取基準"
                    >
                      (cached)
                    </span>
                  </td>
                  <td class="px-4 py-2.5 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                    {{ formatDeltaPercent(row.changePercent) }}
                  </td>
                  <td class="px-4 py-2.5 text-right font-mono text-[11px] text-slate-400 tabular-nums whitespace-nowrap">
                    {{ row.asOfLabel }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section id="docs-section-formula" class="space-y-3 border-t border-slate-200 pt-6">
          <h2 class="text-base font-semibold text-slate-900">4. 指標計算定義</h2>
          <div class="rounded-md border border-slate-200 bg-slate-50/70 p-4 text-xs text-slate-600 space-y-2 leading-relaxed">
            <p>
              <code class="font-mono text-slate-800">基準值 (Ref)</code>：前一工作週期最終收斂數值，作為當日偏差與波動分母基準。
            </p>
            <p>
              <code class="font-mono text-slate-800">初始值 (Init)</code>：當日週期啟動時首次觀測數值。
            </p>
            <p>
              <code class="font-mono text-slate-800">波動度 (Amplitude)</code>：
              <code class="font-mono bg-white border border-slate-200 rounded px-1.5 py-0.5 text-slate-800">
                (P_max - P_min) / P_ref × 100%
              </code>
            </p>
            <p>
              <code class="font-mono text-slate-800">偏差率 (Delta)</code>：
              <code class="font-mono bg-white border border-slate-200 rounded px-1.5 py-0.5 text-slate-800">
                (P_curr - P_ref) / P_ref × 100%
              </code>
            </p>
          </div>
        </section>

        <section id="docs-section-notes" class="space-y-3 border-t border-slate-200 pt-6 pb-8">
          <h2 class="text-base font-semibold text-slate-900">5. 同步紀錄與附錄</h2>
          <div class="flex flex-wrap items-center justify-between gap-3 rounded-md border border-slate-200 bg-white px-4 py-3 text-xs text-slate-600">
            <div class="space-y-0.5">
              <p>
                輪詢排程：{{ autoRefreshEnabled ? '已啟用（每 60 秒背景檢查）' : '已暫停（僅手動觸發）' }}
              </p>
              <p class="text-[11px] text-slate-400">
                可將 <code class="font-mono text-slate-600">?view=docs</code> 加入書籤，直接開啟本文件檢視。
              </p>
            </div>
            <button
              type="button"
              data-testid="btn-stealth-copy-url"
              class="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
              @click="copyDirectUrl"
            >
              <Check v-if="copiedBookmark" class="w-3.5 h-3.5 text-slate-700" aria-hidden="true" />
              <Copy v-else class="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
              <span>{{ copiedBookmark ? '已複製連結' : '複製直達網址' }}</span>
            </button>
          </div>
        </section>
      </main>
    </div>

    <div
      v-if="isMappingModalOpen"
      data-testid="stealth-mapping-modal"
      role="dialog"
      aria-modal="true"
      aria-label="名詞對照設定"
      class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4"
      @click.self="closeMappingModal"
    >
      <div class="w-full max-w-xl rounded-lg border border-slate-200 bg-white shadow-xl overflow-hidden">
        <div class="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div>
            <h3 class="text-sm font-semibold text-slate-900">名詞對照與常用清單設定</h3>
            <p class="text-[11px] text-slate-500 mt-0.5">
              此設定僅存於本機瀏覽器；留空則自動使用系統產生的中性代稱。
            </p>
          </div>
          <button
            type="button"
            aria-label="關閉設定視窗"
            class="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            @click="closeMappingModal"
          >
            <X class="w-4 h-4" />
          </button>
        </div>

        <div class="max-h-[60vh] overflow-y-auto px-5 py-3 space-y-5">
          <div class="space-y-1.5">
            <h4 class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              各國指數代稱（系統追蹤）
            </h4>
            <div class="divide-y divide-slate-100 border-t border-slate-100">
              <div
                v-for="item in indexMappingCandidates"
                :key="`map-idx-${item.symbolKey}`"
                class="py-2.5 flex flex-col sm:flex-row sm:items-center gap-2.5"
              >
                <div class="min-w-0 sm:w-44 shrink-0">
                  <span class="block font-mono text-xs font-semibold text-slate-900 truncate">
                    {{ item.symbol }}
                  </span>
                  <span v-if="item.publicName" class="block text-[11px] text-slate-500 truncate">
                    {{ item.publicName }}
                  </span>
                </div>

                <div class="flex items-center gap-2 flex-1 min-w-0">
                  <input
                    type="text"
                    :data-testid="`stealth-alias-input-${item.symbolKey}`"
                    :value="aliasDrafts[item.symbolKey] ?? ''"
                    :maxlength="MAX_SYMBOL_ALIAS_LENGTH"
                    :placeholder="`預設：${item.defaultAlias}`"
                    :aria-label="`${item.symbol} 顯示代稱`"
                    class="flex-1 min-w-0 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-mono text-slate-800 placeholder:text-slate-400 focus:border-slate-400 focus:outline-none"
                    @input="
                      handleAliasInput(
                        item.symbol,
                        item.symbolKey,
                        ($event.target as HTMLInputElement).value,
                      )
                    "
                  />
                  <button
                    type="button"
                    :data-testid="`stealth-alias-reset-${item.symbolKey}`"
                    :disabled="!aliasDrafts[item.symbolKey]"
                    title="恢復系統預設假名"
                    class="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1.5 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-40 shrink-0"
                    @click="handleResetAlias(item.symbol, item.symbolKey)"
                  >
                    <RotateCcw class="w-3 h-3" aria-hidden="true" />
                    <span>重設</span>
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div class="space-y-1.5">
            <h4 class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              常用標的代稱
            </h4>
            <div
              v-if="mappingCandidates.length === 0"
              class="py-6 text-center text-xs text-slate-500 space-y-2 border-t border-slate-100"
            >
              <p>目前尚無已管理的標的項目。</p>
              <button
                type="button"
                class="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                @click="
                  closeMappingModal();
                  emit('go-to-settings');
                "
              >
                前往投資設定新增標的
              </button>
            </div>

            <div v-else class="divide-y divide-slate-100 border-t border-slate-100">
              <div
                v-for="item in mappingCandidates"
                :key="item.symbolKey"
                class="py-2.5 flex flex-col sm:flex-row sm:items-center gap-2.5"
              >
                <div class="flex items-center gap-2 min-w-0 sm:w-44 shrink-0">
                  <button
                    type="button"
                    :data-testid="`stealth-modal-prefer-${item.symbolKey}`"
                    :aria-pressed="item.isPreferred"
                    :title="item.isPreferred ? '取消常用' : '加入常用'"
                    class="px-1.5 py-0.5 rounded border text-xs leading-none"
                    :class="
                      item.isPreferred
                        ? 'border-slate-400 bg-slate-800 text-white'
                        : 'border-slate-200 bg-white text-slate-400 hover:text-slate-700'
                    "
                    @click="togglePreferredSymbol(item.symbol)"
                  >
                    {{ item.isPreferred ? '★' : '☆' }}
                  </button>
                  <div class="min-w-0">
                    <span class="block font-mono text-xs font-semibold text-slate-900 truncate">
                      {{ item.symbol }}
                    </span>
                    <span v-if="item.publicName" class="block text-[11px] text-slate-500 truncate">
                      {{ item.publicName }}
                    </span>
                  </div>
                </div>

                <div class="flex items-center gap-2 flex-1 min-w-0">
                  <input
                    type="text"
                    :data-testid="`stealth-alias-input-${item.symbolKey}`"
                    :value="aliasDrafts[item.symbolKey] ?? ''"
                    :maxlength="MAX_SYMBOL_ALIAS_LENGTH"
                    :placeholder="`預設：${item.defaultAlias}`"
                    :aria-label="`${item.symbol} 顯示代稱`"
                    class="flex-1 min-w-0 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-mono text-slate-800 placeholder:text-slate-400 focus:border-slate-400 focus:outline-none"
                    @input="
                      handleAliasInput(
                        item.symbol,
                        item.symbolKey,
                        ($event.target as HTMLInputElement).value,
                      )
                    "
                  />
                  <button
                    type="button"
                    :data-testid="`stealth-alias-reset-${item.symbolKey}`"
                    :disabled="!aliasDrafts[item.symbolKey]"
                    title="恢復系統預設假名"
                    class="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1.5 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-40 shrink-0"
                    @click="handleResetAlias(item.symbol, item.symbolKey)"
                  >
                    <RotateCcw class="w-3 h-3" aria-hidden="true" />
                    <span>重設</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-5 py-3">
          <button
            type="button"
            class="text-xs text-slate-500 hover:text-slate-800 underline underline-offset-2"
            @click="
              closeMappingModal();
              emit('go-to-settings');
            "
          >
            前往完整標的管理
          </button>
          <button
            type="button"
            data-testid="btn-stealth-mapping-done"
            class="rounded-md bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
            @click="closeMappingModal"
          >
            完成
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
