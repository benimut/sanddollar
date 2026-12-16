<script setup lang="ts">
/**
 * @file SymbolSearchInput.vue
 * @description 投資標的「代號或名稱即時檢索（Combobox）」共用元件（取代手動名稱輸入框）。
 *
 * 核心功能：
 * 1. 自動載入 Cloudflare KV 公開「代號-名稱對照表」（GET /api/market/symbols），並融合本機歷史／已追蹤標的作為離線備援。
 * 2. 使用者可輸入標的代號（如 2330、0050、AAPL）或名稱關鍵字（如 台積電、台灣50、Apple）即時檢索並選取。
 * 3. 選取後或精確輸入已知代碼時，自動綁定標準代號、唯讀公開名稱與推斷之資產類型；絕不提供手動名稱輸入欄。
 * 4. 若輸入公開對照表尚未收錄之美股或基金代碼，仍允許直接保留代碼送出，待後端抓取公開報價時自動補名寫回 KV。
 */

import { ref, computed, watch, onMounted, onBeforeUnmount, useId } from 'vue';
import { getAllTrackedAssetsCache } from '@/db/investmentDb';
import { fetchSymbolDirectory } from '@/investment/utils/marketApi';
import type { InvestmentAssetType, SymbolDirectoryItem } from '@/types/investment';

export interface SymbolSearchSelectPayload {
  symbol: string;
  assetName: string;
  assetType?: InvestmentAssetType;
  matchedFromDirectory: boolean;
}

const props = withDefaults(
  defineProps<{
    /** 雙向綁定之標的代號 */
    modelValue: string;
    /** 雙向綁定之唯讀公開名稱 */
    assetName?: string;
    /** 關聯 label 的輸入框 DOM id */
    id?: string;
    /** 輸入框 name 屬性（預設 symbol） */
    inputName?: string;
    /** 測試定位用 data-testid */
    inputTestId?: string;
    /** 提示文字 */
    placeholder?: string;
    /** 是否為必填欄位 */
    required?: boolean;
    /** 是否停用 */
    disabled?: boolean;
    /** 快捷常用標的晶片 */
    quickChips?: ReadonlyArray<{ symbol: string; isPreferred?: boolean }>;
    /** 快捷常用標的區塊 data-testid */
    quickChipsTestId?: string;
    /** 本機已知標的備援清單（例如歷史事件與字典） */
    localSymbols?: ReadonlyArray<{
      symbol: string;
      assetName?: string;
      assetType?: InvestmentAssetType;
    }>;
  }>(),
  {
    assetName: '',
    inputName: 'symbol',
    placeholder: '輸入代號或名稱檢索（如 2330、台積電、AAPL）',
    required: false,
    disabled: false,
    quickChips: () => [],
    quickChipsTestId: 'symbol-quick-chips',
    localSymbols: () => [],
  },
);

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void;
  (e: 'update:assetName', value: string): void;
  (e: 'select', payload: SymbolSearchSelectPayload): void;
}>();

const fallbackId = useId();
const resolvedInputId = computed(() => props.id || `symbol-search-${fallbackId}`);
const rootRef = ref<HTMLElement | null>(null);

const kvDirectoryItems = ref<SymbolDirectoryItem[]>([]);
const localTrackedItems = ref<SymbolDirectoryItem[]>([]);
const isDropdownOpen = ref(false);
const activeIndex = ref(-1);

const ASSET_TYPE_BADGE_LABELS: Record<string, string> = {
  tw_stock: '台股',
  tw_etf: '台股ETF',
  us_stock: '美股',
  us_etf: '美股ETF',
  fund: '基金',
  bond: '債券',
  crypto: '加密貨幣',
  index: '指數',
  other: '其他',
};

/** 合併來自本機、TrackedAssets 與 KV 對照表的完整候選清單（KV 名稱優先） */
const mergedDirectory = computed<SymbolDirectoryItem[]>(() => {
  const map = new Map<string, SymbolDirectoryItem>();

  for (const item of props.localSymbols) {
    const sym = item.symbol?.trim();
    if (!sym) continue;
    const key = sym.toUpperCase();
    const prev = map.get(key);
    map.set(key, {
      symbol: prev?.symbol ?? sym,
      name: item.assetName?.trim() || prev?.name || '',
      assetType: item.assetType ?? prev?.assetType ?? inferFallbackAssetType(sym),
    });
  }

  for (const tracked of localTrackedItems.value) {
    const key = tracked.symbol.toUpperCase();
    const prev = map.get(key);
    map.set(key, {
      symbol: tracked.symbol,
      name: tracked.name || prev?.name || '',
      assetType: tracked.assetType || prev?.assetType || inferFallbackAssetType(tracked.symbol),
      ...(tracked.market ? { market: tracked.market } : {}),
    });
  }

  for (const entry of kvDirectoryItems.value) {
    const sym = entry.symbol?.trim();
    if (!sym) continue;
    const key = sym.toUpperCase();
    const prev = map.get(key);
    map.set(key, {
      symbol: sym,
      name: entry.name?.trim() || prev?.name || '',
      assetType: entry.assetType || prev?.assetType || inferFallbackAssetType(sym),
      ...(entry.market ? { market: entry.market } : {}),
    });
  }

  return Array.from(map.values());
});

/** 快速以大寫代碼反查目錄項目 */
const directoryByUpperSymbol = computed(() => {
  const map = new Map<string, SymbolDirectoryItem>();
  for (const item of mergedDirectory.value) {
    map.set(item.symbol.toUpperCase(), item);
  }
  return map;
});

/** 目前常用偏好代號集合（供候選排序加權） */
const preferredSet = computed(() => {
  const set = new Set<string>();
  for (const chip of props.quickChips) {
    if (chip.isPreferred && chip.symbol?.trim()) {
      set.add(chip.symbol.trim().toUpperCase());
    }
  }
  return set;
});

/** 依代號格式推斷預設資產類型 */
function inferFallbackAssetType(rawSymbol: string): InvestmentAssetType {
  const cleaned = rawSymbol.trim().toUpperCase();
  if (/^00\d{2,}[A-Z]?$/.test(cleaned)) return 'tw_etf';
  if (/^\d{4,6}[A-Z]?$/.test(cleaned)) return 'tw_stock';
  return 'us_stock';
}

/** 即時檢索過濾並排序出最多 20 筆符合之候選標的 */
const filteredSuggestions = computed<SymbolDirectoryItem[]>(() => {
  const query = props.modelValue.trim();
  const qLower = query.toLowerCase();
  const qUpper = query.toUpperCase();

  const matches = qLower
    ? mergedDirectory.value.filter(
        (item) =>
          item.symbol.toLowerCase().includes(qLower) ||
          item.name.toLowerCase().includes(qLower),
      )
    : [...mergedDirectory.value];

  matches.sort((a, b) => {
    if (qUpper) {
      const aExact = a.symbol.toUpperCase() === qUpper;
      const bExact = b.symbol.toUpperCase() === qUpper;
      if (aExact !== bExact) return aExact ? -1 : 1;

      const aStarts = a.symbol.toUpperCase().startsWith(qUpper);
      const bStarts = b.symbol.toUpperCase().startsWith(qUpper);
      if (aStarts !== bStarts) return aStarts ? -1 : 1;
    }

    const aPref = preferredSet.value.has(a.symbol.toUpperCase());
    const bPref = preferredSet.value.has(b.symbol.toUpperCase());
    if (aPref !== bPref) return aPref ? -1 : 1;

    if (qLower) {
      const aNameStarts = a.name.toLowerCase().startsWith(qLower);
      const bNameStarts = b.name.toLowerCase().startsWith(qLower);
      if (aNameStarts !== bNameStarts) return aNameStarts ? -1 : 1;
    }

    return a.symbol.localeCompare(b.symbol);
  });

  return matches.slice(0, 20);
});

/** 精確命中目錄之項目 */
const exactDirectoryMatch = computed<SymbolDirectoryItem | null>(() => {
  const cleanUpper = props.modelValue.trim().toUpperCase();
  if (!cleanUpper) return null;
  return directoryByUpperSymbol.value.get(cleanUpper) ?? null;
});

/** 顯示給使用者的唯讀公開名稱 */
const resolvedDisplayName = computed(() => {
  if (exactDirectoryMatch.value?.name) {
    return exactDirectoryMatch.value.name;
  }
  return props.assetName?.trim() || '';
});

/** 判斷目前輸入是否為「公開對照表尚未收錄的代碼」 */
const showUnlistedHint = computed(() => {
  const trimmed = props.modelValue.trim();
  if (!trimmed) return false;
  if (exactDirectoryMatch.value && exactDirectoryMatch.value.name) return false;
  if (resolvedDisplayName.value) return false;
  return /^[A-Za-z0-9][A-Za-z0-9.-]{0,14}$/.test(trimmed);
});

/** 當目錄或外部輸入代號變動時，若精確命中目錄則自動對齊公開名稱（絕不允許手動改名覆蓋公開對照表） */
watch(
  [() => props.modelValue, directoryByUpperSymbol],
  ([rawSym]) => {
    const cleaned = rawSym.trim();
    if (!cleaned) {
      if (props.assetName) {
        emit('update:assetName', '');
      }
      return;
    }
    const matched = directoryByUpperSymbol.value.get(cleaned.toUpperCase());
    if (matched && matched.name && matched.name !== props.assetName) {
      emit('update:assetName', matched.name);
    }
  },
  { immediate: true },
);

/** 處理輸入框文字變動 */
function handleInput(event: Event): void {
  const nextVal = (event.target as HTMLInputElement).value;
  emit('update:modelValue', nextVal);
  isDropdownOpen.value = true;
  activeIndex.value = nextVal.trim() ? 0 : -1;

  const matched = directoryByUpperSymbol.value.get(nextVal.trim().toUpperCase());
  if (matched) {
    emit('update:assetName', matched.name);
    emit('select', {
      symbol: matched.symbol,
      assetName: matched.name,
      assetType: matched.assetType,
      matchedFromDirectory: true,
    });
  } else {
    emit('update:assetName', '');
  }
}

/** 選取建議清單項目 */
function selectItem(item: SymbolDirectoryItem): void {
  emit('update:modelValue', item.symbol);
  emit('update:assetName', item.name);
  emit('select', {
    symbol: item.symbol,
    assetName: item.name,
    assetType: item.assetType,
    matchedFromDirectory: Boolean(item.name),
  });
  isDropdownOpen.value = false;
  activeIndex.value = -1;
}

/** 點擊快捷常用標的晶片 */
function handleSelectQuickChip(sym: string): void {
  const matched = directoryByUpperSymbol.value.get(sym.trim().toUpperCase());
  if (matched) {
    selectItem(matched);
    return;
  }
  emit('update:modelValue', sym);
  emit('update:assetName', '');
  emit('select', {
    symbol: sym,
    assetName: '',
    matchedFromDirectory: false,
  });
  isDropdownOpen.value = false;
}

/** 清除目前輸入與公開名稱 */
function handleClear(): void {
  emit('update:modelValue', '');
  emit('update:assetName', '');
  isDropdownOpen.value = false;
  activeIndex.value = -1;
}

/** 鍵盤操作支援（上下鍵切換、Enter 確認、Escape 關閉） */
function handleKeydown(event: KeyboardEvent): void {
  if (!isDropdownOpen.value) {
    if (event.key === 'ArrowDown' && filteredSuggestions.value.length > 0) {
      isDropdownOpen.value = true;
      activeIndex.value = 0;
      event.preventDefault();
    }
    return;
  }

  const total = filteredSuggestions.value.length;
  if (event.key === 'ArrowDown') {
    if (total > 0) {
      activeIndex.value = (activeIndex.value + 1) % total;
    }
    event.preventDefault();
  } else if (event.key === 'ArrowUp') {
    if (total > 0) {
      activeIndex.value = activeIndex.value <= 0 ? total - 1 : activeIndex.value - 1;
    }
    event.preventDefault();
  } else if (event.key === 'Enter') {
    if (activeIndex.value >= 0 && activeIndex.value < total) {
      event.preventDefault();
      selectItem(filteredSuggestions.value[activeIndex.value]);
    } else if (total === 1 && props.modelValue.trim()) {
      event.preventDefault();
      selectItem(filteredSuggestions.value[0]);
    }
  } else if (event.key === 'Escape') {
    isDropdownOpen.value = false;
    activeIndex.value = -1;
  }
}

/** 點擊元件外部時自動收合下拉清單 */
function handleDocumentClick(event: MouseEvent): void {
  if (!rootRef.value) return;
  if (!rootRef.value.contains(event.target as Node)) {
    isDropdownOpen.value = false;
  }
}

onMounted(async () => {
  document.addEventListener('click', handleDocumentClick);

  const [dirRes, trackedCache] = await Promise.all([
    fetchSymbolDirectory().catch(() => ({
      ok: false as const,
      items: [] as SymbolDirectoryItem[],
    })),
    getAllTrackedAssetsCache().catch(() => []),
  ]);

  localTrackedItems.value = trackedCache
    .filter((t) => Boolean(t.symbol?.trim()))
    .map((t) => ({
      symbol: t.symbol.trim(),
      name: t.assetName?.trim() || '',
      assetType: (t.assetType as InvestmentAssetType) || inferFallbackAssetType(t.symbol),
    }));

  if (dirRes.ok && dirRes.items.length > 0) {
    kvDirectoryItems.value = dirRes.items;
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('click', handleDocumentClick);
});
</script>

<template>
  <div ref="rootRef" class="space-y-1.5 relative">
    <div class="relative flex items-center gap-1.5">
      <input
        :id="resolvedInputId"
        :name="inputName"
        :value="modelValue"
        :data-testid="inputTestId"
        type="text"
        role="combobox"
        autocomplete="off"
        :aria-expanded="isDropdownOpen"
        aria-autocomplete="list"
        :placeholder="placeholder"
        :required="required"
        :disabled="disabled"
        class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 pr-8 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500 disabled:bg-slate-100"
        @focus="isDropdownOpen = true"
        @input="handleInput"
        @keydown="handleKeydown"
      />
      <button
        v-if="modelValue && !disabled"
        type="button"
        data-testid="btn-clear-symbol-search"
        aria-label="清除代號"
        class="absolute right-2 rounded px-1 text-xs font-bold text-slate-400 hover:text-slate-600"
        @click="handleClear"
      >
        ✕
      </button>
    </div>

    <!-- 唯讀公開名稱標籤或未收錄代碼自動補名提示（不提供手動填寫名稱輸入框） -->
    <div
      v-if="resolvedDisplayName"
      data-testid="resolved-asset-name"
      class="inline-flex items-center gap-1.5 rounded-lg bg-teal-50 border border-teal-200 px-2.5 py-1 text-xs text-teal-900"
    >
      <span class="text-[11px] font-semibold text-teal-700">公開名稱</span>
      <span class="font-bold">{{ resolvedDisplayName }}</span>
    </div>
    <p
      v-else-if="showUnlistedHint"
      data-testid="unlisted-symbol-hint"
      class="text-[11px] text-slate-500"
    >
      未收錄於公開對照表，送出後將以代碼查詢並由系統自動補齊公開名稱。
    </p>

    <!-- 常用／最近標的快捷晶片 -->
    <div
      v-if="quickChips.length > 0"
      :data-testid="quickChipsTestId"
      class="flex flex-wrap gap-1 pt-0.5"
    >
      <button
        v-for="chip in quickChips"
        :key="chip.symbol"
        type="button"
        class="rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors"
        :class="
          chip.isPreferred
            ? 'bg-amber-50 border border-amber-200 text-amber-800 hover:bg-amber-100'
            : 'bg-slate-100 text-slate-700 hover:bg-teal-100 hover:text-teal-800'
        "
        @click="handleSelectQuickChip(chip.symbol)"
      >
        {{ chip.isPreferred ? `★ ${chip.symbol}` : chip.symbol }}
      </button>
    </div>

    <!-- 即時檢索候選清單 -->
    <ul
      v-if="isDropdownOpen && filteredSuggestions.length > 0"
      role="listbox"
      data-testid="symbol-search-dropdown"
      class="absolute z-30 left-0 right-0 mt-1 max-h-60 overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-lg divide-y divide-slate-100"
    >
      <li
        v-for="(item, idx) in filteredSuggestions"
        :key="item.symbol"
        role="option"
        :aria-selected="idx === activeIndex"
        :data-testid="`symbol-option-${item.symbol}`"
        class="flex items-center justify-between gap-2 px-3 py-2 text-xs cursor-pointer transition-colors"
        :class="idx === activeIndex ? 'bg-teal-50 text-teal-900' : 'hover:bg-slate-50 text-slate-800'"
        @mousedown.prevent="selectItem(item)"
      >
        <div class="min-w-0 flex items-center gap-2">
          <span class="font-bold text-slate-900 shrink-0">{{ item.symbol }}</span>
          <span v-if="item.name" class="text-slate-600 truncate">{{ item.name }}</span>
        </div>
        <span class="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
          {{ ASSET_TYPE_BADGE_LABELS[item.assetType] || item.assetType }}
        </span>
      </li>
    </ul>
  </div>
</template>
