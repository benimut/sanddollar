<script setup lang="ts">

import { ref, computed, watch, onMounted, onBeforeUnmount, useId } from 'vue';
import { getAllTrackedAssetsCache } from './owner';
import { fetchSymbolDirectory } from '@/investment/utils/marketApi';
import { DEFAULT_TRACKED_MARKET_INDICES } from '@/investment/utils/stealthAlias';
import type { InvestmentAssetType, SymbolDirectoryItem } from '@/types/investment';

export interface SymbolSearchSelectPayload {
  symbol: string;
  assetName: string;
  assetType?: InvestmentAssetType;
  matchedFromDirectory: boolean;
}

const props = withDefaults(
  defineProps<{
    modelValue: string;
    /** 雙向綁定之唯讀公開名稱 */
    assetName?: string;
    id?: string;
    inputName?: string;
    inputTestId?: string;
    placeholder?: string;
    required?: boolean;
    disabled?: boolean;
    quickChips?: ReadonlyArray<{ symbol: string; isPreferred?: boolean }>;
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

const mergedDirectory = computed<SymbolDirectoryItem[]>(() => {
  const map = new Map<string, SymbolDirectoryItem>();

  for (const seed of DEFAULT_TRACKED_MARKET_INDICES) {
    map.set(seed.symbol.toUpperCase(), {
      symbol: seed.symbol,
      name: seed.name,
      assetType: 'index',
    });
  }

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

const directoryByUpperSymbol = computed(() => {
  const map = new Map<string, SymbolDirectoryItem>();
  for (const item of mergedDirectory.value) {
    map.set(item.symbol.toUpperCase(), item);
  }
  return map;
});

const preferredSet = computed(() => {
  const set = new Set<string>();
  for (const chip of props.quickChips) {
    if (chip.isPreferred && chip.symbol?.trim()) {
      set.add(chip.symbol.trim().toUpperCase());
    }
  }
  return set;
});

function inferFallbackAssetType(rawSymbol: string): InvestmentAssetType {
  const cleaned = rawSymbol.trim().toUpperCase();
  if (/^00\d{2,}[A-Z]?$/.test(cleaned)) return 'tw_etf';
  if (/^\d{4,6}[A-Z]?$/.test(cleaned)) return 'tw_stock';
  return 'us_stock';
}

const filteredSuggestions = computed<SymbolDirectoryItem[]>(() => {
  const query = props.modelValue.trim();
  const qLower = query.toLowerCase();
  const qUpper = query.toUpperCase();

  const matches = qLower
    ? mergedDirectory.value.filter(
        (item) =>
          item.symbol.toLowerCase().includes(qLower) ||
          item.name.toLowerCase().includes(qLower) ||
          (ASSET_TYPE_BADGE_LABELS[item.assetType] ?? '').toLowerCase().includes(qLower),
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

const showUnlistedHint = computed(() => {
  const trimmed = props.modelValue.trim();
  if (!trimmed) return false;
  if (exactDirectoryMatch.value && exactDirectoryMatch.value.name) return false;
  if (resolvedDisplayName.value) return false;
  return /^[A-Za-z0-9][A-Za-z0-9.-]{0,14}$/.test(trimmed);
});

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

function handleClear(): void {
  emit('update:modelValue', '');
  emit('update:assetName', '');
  isDropdownOpen.value = false;
  activeIndex.value = -1;
}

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
        class="w-full rounded-lg border border-sand-border bg-sand-bg px-3 py-2 pr-8 text-sm text-sand-ink placeholder:text-sand-muted/70 focus:border-primary-600 focus:bg-white focus:outline-none focus:ring-2 focus:ring-primary-500/20 disabled:bg-sand-soft"
        @focus="isDropdownOpen = true"
        @input="handleInput"
        @keydown="handleKeydown"
      />
      <button
        v-if="modelValue && !disabled"
        type="button"
        data-testid="btn-clear-symbol-search"
        aria-label="清除代號"
        class="absolute right-2 rounded px-1 text-xs font-bold text-sand-muted hover:text-sand-ink"
        @click="handleClear"
      >
        ✕
      </button>
    </div>

    <div
      v-if="resolvedDisplayName"
      data-testid="resolved-asset-name"
      class="inline-flex items-center gap-1.5 rounded-lg bg-primary-50 border border-primary-200 px-2.5 py-1 text-xs text-primary-700"
    >
      <span class="text-[11px] font-semibold text-primary-600">公開名稱</span>
      <span class="font-bold">{{ resolvedDisplayName }}</span>
    </div>
    <p
      v-else-if="showUnlistedHint"
      data-testid="unlisted-symbol-hint"
      class="text-[11px] text-sand-muted"
    >
      未收錄於公開對照表，送出後將以代碼查詢並由系統自動補齊公開名稱。
    </p>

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
            ? 'bg-gold-soft border border-gold/30 text-gold-text hover:opacity-90'
            : 'bg-sand-soft text-sand-ink hover:bg-primary-50 hover:text-primary-700'
        "
        @click="handleSelectQuickChip(chip.symbol)"
      >
        {{ chip.isPreferred ? `★ ${chip.symbol}` : chip.symbol }}
      </button>
    </div>

    <ul
      v-if="isDropdownOpen && filteredSuggestions.length > 0"
      role="listbox"
      data-testid="symbol-search-dropdown"
      class="absolute z-30 left-0 right-0 mt-1 max-h-60 overflow-y-auto rounded-xl border border-sand-border bg-white shadow-lg divide-y divide-sand-border"
    >
      <li
        v-for="(item, idx) in filteredSuggestions"
        :key="item.symbol"
        role="option"
        :aria-selected="idx === activeIndex"
        :data-testid="`symbol-option-${item.symbol}`"
        class="flex items-center justify-between gap-2 px-3 py-2 text-xs cursor-pointer transition-colors"
        :class="idx === activeIndex ? 'bg-primary-50 text-primary-700' : 'hover:bg-sand-bg text-sand-ink'"
        @mousedown.prevent="selectItem(item)"
      >
        <div class="min-w-0 flex items-center gap-2">
          <span class="font-bold text-sand-ink shrink-0">{{ item.symbol }}</span>
          <span v-if="item.name" class="text-sand-muted truncate">{{ item.name }}</span>
        </div>
        <span class="shrink-0 rounded bg-sand-soft px-1.5 py-0.5 text-[10px] font-semibold text-sand-muted">
          {{ ASSET_TYPE_BADGE_LABELS[item.assetType] || item.assetType }}
        </span>
      </li>
    </ul>
  </div>
</template>
