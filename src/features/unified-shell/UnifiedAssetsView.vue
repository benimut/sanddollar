<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import {
  Plus,
  MoreVertical,
  RefreshCw,
  X,
  ChevronDown,
  ChevronUp,
  Pencil,
  LineChart,
  ArrowLeftRight,
} from 'lucide-vue-next';
import { getTodayDateString } from '@/utils/date';
import { checkAndSyncMarketBackup, syncHeldMarketQuotes } from '@/investment/utils/marketApi';
import { getPnlTextClass } from '@/investment/utils/pnlStyle';
import { useInvestmentPreferences } from './settingsOwner';
import {
  BASE_CURRENCY_CODE,
  getCurrencyLabelFromList,
  getCurrencySymbolFromList,
  type FxValuationResult,
  type UnifiedAccount,
  type UnifiedAccountKind,
  type UnifiedCurrency,
  type UnifiedHolding,
  type UnifiedRepository,
} from './types';

const props = defineProps<{
  accounts: UnifiedAccount[];
  currencies: UnifiedCurrency[];
  holdings: UnifiedHolding[];
  repository: UnifiedRepository;
}>();

const emit = defineEmits<{
  (e: 'changed'): void;
  (e: 'sellHolding', payload: { accountId: string; symbol: string }): void;
  (e: 'openMarketChart', symbol: string): void;
}>();

const { pnlScheme } = useInvestmentPreferences();

const valuation = ref<FxValuationResult>({ ok: true, totalTwd: 0 });
const isSyncing = ref(false);
const syncNotice = ref('');
const expandedHoldingIds = ref<Record<string, boolean>>({});
const assetFilter = ref<'all' | 'tw' | 'us' | 'other'>('all');
const sortOption = ref<'value_desc' | 'pnl_desc' | 'rate_desc' | 'symbol_asc'>('value_desc');

const showNewAccount = ref(false);
const newAccName = ref('');
const newAccKind = ref<UnifiedAccountKind>('daily');
const newAccCurrency = ref(BASE_CURRENCY_CODE);
const newAccBalance = ref('0');
const newAccDate = ref(getTodayDateString());
const newAccNote = ref('');
const newAccError = ref('');

const editingAccount = ref<UnifiedAccount | null>(null);
const editAccName = ref('');
const editAccBalance = ref('0');
const editAccDate = ref('');
const editAccNote = ref('');

const menuHolding = ref<UnifiedHolding | null>(null);
const splitHolding = ref<UnifiedHolding | null>(null);
const splitDate = ref(getTodayDateString());
const splitKind = ref<'split' | 'reverse_split'>('split');
const splitNum = ref('2');
const splitDen = ref('1');
const splitRefund = ref('0');
const splitError = ref('');

const priceHolding = ref<UnifiedHolding | null>(null);
const manualPriceInput = ref('');
const manualPriceDate = ref(getTodayDateString());
const priceError = ref('');

const showManualFx = ref(false);
const fxBaseCurrency = ref('');
const fxRateInput = ref('');
const fxDateInput = ref(getTodayDateString());
const fxError = ref('');

const foreignCurrencies = computed(() =>
  props.currencies.filter((c) => c.code !== BASE_CURRENCY_CODE),
);

const holdingsValuation = ref<
  { ok: true; totalCostTwd: number; totalUnrealizedPnlTwd: number } | { ok: false; error: string }
>({ ok: true, totalCostTwd: 0, totalUnrealizedPnlTwd: 0 });

const totalUnrealizedRate = computed(() =>
  holdingsValuation.value.ok && holdingsValuation.value.totalCostTwd > 0
    ? (holdingsValuation.value.totalUnrealizedPnlTwd / holdingsValuation.value.totalCostTwd) * 100
    : null,
);

const filteredHoldings = computed(() => {
  const list = props.holdings.filter((h) => {
    if (assetFilter.value === 'all') return true;
    if (assetFilter.value === 'tw') return h.currency === 'TWD';
    if (assetFilter.value === 'us') return h.currency === 'USD';
    return h.currency !== 'TWD' && h.currency !== 'USD';
  });
  return [...list].sort((a, b) => {
    if (sortOption.value === 'pnl_desc') return (b.unrealizedPnl ?? 0) - (a.unrealizedPnl ?? 0);
    if (sortOption.value === 'rate_desc') return (b.unrealizedPnlRate ?? 0) - (a.unrealizedPnlRate ?? 0);
    if (sortOption.value === 'symbol_asc') return a.symbol.localeCompare(b.symbol);
    return (b.marketValue ?? 0) - (a.marketValue ?? 0);
  });
});

watch(
  () => props.accounts,
  async (list) => {
    valuation.value = await props.repository.getTotalAssetsTwd(list);
  },
  { immediate: true, deep: true },
);

watch(
  () => props.holdings,
  async (list) => {
    holdingsValuation.value = await props.repository.getHoldingsValuationTwd(list);
  },
  { immediate: true, deep: true },
);

watch(
  () => props.currencies,
  (list) => {
    if (!list.some((c) => c.code === newAccCurrency.value)) {
      newAccCurrency.value = list[0]?.code ?? BASE_CURRENCY_CODE;
    }
    const firstForeign = list.find((c) => c.code !== BASE_CURRENCY_CODE);
    if (firstForeign && !fxBaseCurrency.value) {
      fxBaseCurrency.value = firstForeign.code;
    }
  },
  { immediate: true },
);

function formatNum(val: number): string {
  return Number(val).toLocaleString('zh-TW', { maximumFractionDigits: 2 });
}

function toggleLots(id: string): void {
  expandedHoldingIds.value[id] = !expandedHoldingIds.value[id];
}

async function handleSyncQuotes(): Promise<void> {
  isSyncing.value = true;
  syncNotice.value = '';
  try {
    await checkAndSyncMarketBackup();
    const symbols = Array.from(new Set(props.holdings.map((h) => h.symbol)));
    const currencies = Array.from(new Set(props.accounts.map((a) => a.currency))).filter(
      (c) => c !== BASE_CURRENCY_CODE,
    );
    if (symbols.length > 0 || currencies.length > 0) {
      await syncHeldMarketQuotes({
        assets: props.holdings.map((h) => ({
          symbol: h.symbol,
          assetName: h.assetName,
          assetType: (h.assetType as 'tw_stock' | 'tw_etf' | 'us_stock' | 'us_etf' | 'other') ?? 'tw_stock',
          currency: h.currency,
        })),
        currencies,
      }).catch(() => undefined);
    }
    syncNotice.value = '報價已同步';
    emit('changed');
  } catch {
    syncNotice.value = '同步失敗';
  } finally {
    isSyncing.value = false;
  }
}

async function handleCreateAccount(): Promise<void> {
  newAccError.value = '';
  if (!newAccName.value.trim()) {
    newAccError.value = '請輸入帳戶名稱';
    return;
  }
  await props.repository.createAccount({
    name: newAccName.value.trim(),
    kind: newAccKind.value,
    currency: newAccCurrency.value,
    initialBalance: Number(newAccBalance.value) || 0,
    initialDate: newAccDate.value || getTodayDateString(),
    note: newAccNote.value.trim() || undefined,
  });
  newAccName.value = '';
  newAccBalance.value = '0';
  newAccNote.value = '';
  showNewAccount.value = false;
  emit('changed');
}

function openEditAccount(acc: UnifiedAccount): void {
  editingAccount.value = acc;
  editAccName.value = acc.name;
  editAccBalance.value = String(acc.initialBalance);
  editAccDate.value = acc.initialDate;
  editAccNote.value = acc.note ?? '';
  editAccError.value = '';
}

const editAccError = ref('');

async function handleSaveEditAccount(): Promise<void> {
  if (!editingAccount.value || !editAccName.value.trim()) return;
  editAccError.value = '';
  await props.repository.updateAccount({
    id: editingAccount.value.id,
    name: editAccName.value.trim(),
    initialBalance: Number(editAccBalance.value) || 0,
    initialDate: editAccDate.value || editingAccount.value.initialDate,
    note: editAccNote.value.trim() || undefined,
  });
  editingAccount.value = null;
  emit('changed');
}

async function handleDeleteEditingAccount(): Promise<void> {
  if (!editingAccount.value) return;
  editAccError.value = '';
  const res = await props.repository.deleteAccount(editingAccount.value.id);
  if (!res.ok) {
    editAccError.value = res.error ?? '無法刪除帳戶';
    return;
  }
  editingAccount.value = null;
  emit('changed');
}

function openSplit(holding: UnifiedHolding): void {
  menuHolding.value = null;
  splitHolding.value = holding;
  splitDate.value = getTodayDateString();
  splitKind.value = 'split';
  splitNum.value = '2';
  splitDen.value = '1';
  splitRefund.value = '0';
  splitError.value = '';
}

function openManualPrice(holding: UnifiedHolding): void {
  menuHolding.value = null;
  priceHolding.value = holding;
  manualPriceInput.value = holding.currentPrice !== undefined ? String(holding.currentPrice) : '';
  manualPriceDate.value = holding.priceDate || getTodayDateString();
  priceError.value = '';
}

async function confirmManualPrice(): Promise<void> {
  if (!priceHolding.value) return;
  const val = Number(manualPriceInput.value);
  if (!Number.isFinite(val) || val <= 0) {
    priceError.value = '請輸入有效市價';
    return;
  }
  await props.repository.updateManualPrice(
    priceHolding.value.symbol,
    val,
    manualPriceDate.value || getTodayDateString(),
    priceHolding.value.currency,
  );
  priceHolding.value = null;
  emit('changed');
}

async function confirmManualFx(): Promise<void> {
  fxError.value = '';
  const rate = Number(fxRateInput.value);
  if (!fxBaseCurrency.value || !Number.isFinite(rate) || rate <= 0) {
    fxError.value = '請輸入有效匯率';
    return;
  }
  await props.repository.updateManualFx(fxBaseCurrency.value, rate, fxDateInput.value || getTodayDateString());
  showManualFx.value = false;
  fxRateInput.value = '';
  emit('changed');
}

async function confirmSplit(): Promise<void> {
  if (!splitHolding.value) return;
  const num = Number(splitNum.value);
  const den = Number(splitDen.value);
  if (!Number.isFinite(num) || num <= 0 || !Number.isFinite(den) || den <= 0) {
    splitError.value = '請輸入有效比例';
    return;
  }
  await props.repository.applyStockSplit({
    accountId: splitHolding.value.accountId,
    symbol: splitHolding.value.symbol,
    date: splitDate.value,
    actionKind: splitKind.value,
    numerator: num,
    denominator: den,
    cashRefund: splitKind.value === 'reverse_split' ? Number(splitRefund.value) || 0 : undefined,
  });
  splitHolding.value = null;
  emit('changed');
}
</script>

<template>
  <div class="space-y-5">
    <div class="pb-4 border-b border-sand-border space-y-2">
      <div class="flex items-start justify-between gap-3">
        <div>
          <div class="text-xs text-sand-muted">約當台幣總資產</div>
          <div
            v-if="valuation.ok"
            data-testid="total-assets-twd"
            class="text-2xl font-bold tabular-nums text-sand-ink mt-1"
          >
            ${{ formatNum(valuation.totalTwd) }}
          </div>
          <div
            v-else
            data-testid="total-assets-error"
            class="mt-1 text-xs font-semibold text-gold-text bg-gold-soft px-2.5 py-1 rounded-md inline-block"
          >
            {{ valuation.error }}
          </div>
        </div>
        <div class="flex items-center gap-1.5">
          <button
            v-if="foreignCurrencies.length > 0"
            type="button"
            aria-label="更新匯率"
            data-testid="btn-open-manual-fx"
            class="p-2 rounded-lg border border-sand-border bg-white text-sand-muted hover:text-primary-600"
            @click="showManualFx = true"
          >
            <ArrowLeftRight class="w-4 h-4" />
          </button>
          <button
            type="button"
            aria-label="同步報價"
            class="p-2 rounded-lg border border-sand-border bg-white text-primary-600"
            :disabled="isSyncing"
            @click="handleSyncQuotes"
          >
            <RefreshCw class="w-4 h-4" :class="isSyncing ? 'animate-spin' : ''" />
          </button>
        </div>
      </div>

      <div v-if="holdings.length > 0" class="flex items-center gap-4 text-xs tabular-nums">
        <div v-if="holdingsValuation.ok">
          <span class="text-sand-muted">未實現</span>
          <span
            class="ml-1 font-bold"
            :class="getPnlTextClass(holdingsValuation.totalUnrealizedPnlTwd, pnlScheme)"
          >
            {{ holdingsValuation.totalUnrealizedPnlTwd >= 0 ? '+' : '' }}{{ formatNum(holdingsValuation.totalUnrealizedPnlTwd) }}
            <template v-if="totalUnrealizedRate !== null">
              ({{ totalUnrealizedRate >= 0 ? '+' : '' }}{{ totalUnrealizedRate.toFixed(1) }}%)
            </template>
          </span>
        </div>
        <div v-else data-testid="unrealized-fx-error" class="text-gold-text font-semibold">
          未實現：{{ holdingsValuation.error }}
        </div>
        <span v-if="syncNotice" class="text-primary-600 font-semibold">{{ syncNotice }}</span>
      </div>
    </div>

    <section class="space-y-2.5">
      <div class="flex items-center justify-between">
        <h2 class="text-xs font-bold text-sand-muted">所有帳戶</h2>
        <button
          type="button"
          data-testid="btn-add-account"
          class="inline-flex items-center gap-1 text-xs font-bold text-primary-600"
          @click="showNewAccount = true"
        >
          <Plus class="w-3.5 h-3.5" /> 新增帳戶
        </button>
      </div>

      <div class="grid grid-cols-2 gap-2.5">
        <div
          v-for="acc in accounts"
          :key="acc.id"
          class="bg-white border border-sand-border rounded-xl p-3 space-y-1"
        >
          <div class="flex items-center justify-between gap-1">
            <span class="text-xs font-bold text-sand-ink truncate">{{ acc.name }}</span>
            <button
              v-if="!acc.isDefault"
              type="button"
              aria-label="編輯帳戶"
              data-testid="btn-edit-account"
              class="p-0.5 text-sand-muted hover:text-primary-600 shrink-0"
              @click="openEditAccount(acc)"
            >
              <Pencil class="w-3 h-3" />
            </button>
          </div>
          <div class="text-sm font-bold tabular-nums text-primary-600">
            {{ getCurrencySymbolFromList(acc.currency, currencies)
            }}{{ formatNum(acc.balance + (acc.marketValue ?? 0)) }}
          </div>
          <div v-if="acc.kind === 'investment'" class="text-xs text-sand-muted tabular-nums">
            現金 {{ getCurrencySymbolFromList(acc.currency, currencies) }}{{ formatNum(acc.balance) }}・市值 {{ getCurrencySymbolFromList(acc.currency, currencies) }}{{ formatNum(acc.marketValue ?? 0) }}
          </div>
          <div v-else class="text-xs text-sand-muted">
            日常・{{ getCurrencyLabelFromList(acc.currency, currencies) }}
          </div>
        </div>
      </div>
    </section>

    <section class="space-y-2.5">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-xs font-bold text-sand-muted">投資持倉</h2>
        <div v-if="holdings.length > 0" class="flex items-center gap-1.5">
          <select
            v-model="assetFilter"
            aria-label="持倉篩選"
            class="rounded-md bg-white border border-sand-border px-2 py-0.5 text-xs font-semibold"
          >
            <option value="all">全部</option>
            <option value="tw">台股</option>
            <option value="us">美股</option>
            <option value="other">其他</option>
          </select>
          <select
            v-model="sortOption"
            aria-label="持倉排序"
            class="rounded-md bg-white border border-sand-border px-2 py-0.5 text-xs font-semibold"
          >
            <option value="value_desc">市值</option>
            <option value="pnl_desc">損益</option>
            <option value="rate_desc">報酬率</option>
            <option value="symbol_asc">代號</option>
          </select>
        </div>
      </div>

      <div v-if="filteredHoldings.length === 0" class="py-8 text-center text-xs text-sand-muted border-y border-sand-border">
        尚無持倉
      </div>

      <div v-else class="divide-y divide-sand-border border-y border-sand-border">
        <div v-for="h in filteredHoldings" :key="h.id" class="py-3 space-y-2">
          <div class="flex items-center justify-between gap-2">
            <button
              type="button"
              class="min-w-0 text-left flex-1"
              data-testid="btn-toggle-lots"
              @click="toggleLots(h.id)"
            >
              <div class="text-sm font-bold text-sand-ink truncate inline-flex items-center gap-1">
                <span>{{ h.symbol }}</span>
                <span v-if="h.assetName && h.assetName !== h.symbol" class="font-normal text-sand-muted">
                  {{ h.assetName }}
                </span>
                <ChevronUp v-if="expandedHoldingIds[h.id]" class="w-3.5 h-3.5 text-sand-muted" />
                <ChevronDown v-else class="w-3.5 h-3.5 text-sand-muted" />
              </div>
              <div class="text-xs text-sand-muted mt-0.5 tabular-nums">
                {{ h.accountName }}・{{ formatNum(h.quantity) }}股・均價 {{ formatNum(h.avgCost) }}
              </div>
            </button>

            <div class="flex items-center gap-1.5 shrink-0">
              <div class="text-right">
                <div class="text-sm font-bold tabular-nums text-sand-ink">
                  {{ getCurrencySymbolFromList(h.currency, currencies) }}{{ formatNum(h.marketValue ?? 0) }}
                </div>
                <div
                  v-if="h.unrealizedPnl !== undefined"
                  class="text-xs font-semibold tabular-nums"
                  :class="getPnlTextClass(h.unrealizedPnl, pnlScheme)"
                >
                  {{ h.unrealizedPnl >= 0 ? '+' : '' }}{{ formatNum(h.unrealizedPnl) }}
                  <template v-if="h.unrealizedPnlRate !== undefined">
                    ({{ h.unrealizedPnlRate >= 0 ? '+' : '' }}{{ (h.unrealizedPnlRate * 100).toFixed(1) }}%)
                  </template>
                </div>
              </div>
              <button
                type="button"
                aria-label="標的走勢"
                class="p-1.5 rounded-lg text-sand-muted hover:text-primary-600"
                @click="emit('openMarketChart', h.symbol)"
              >
                <LineChart class="w-4 h-4" />
              </button>
              <button
                type="button"
                aria-label="標的動作"
                data-testid="btn-holding-menu"
                class="p-1.5 rounded-lg text-sand-muted hover:text-sand-ink"
                @click="menuHolding = h"
              >
                <MoreVertical class="w-4 h-4" />
              </button>
            </div>
          </div>

          <div
            v-if="expandedHoldingIds[h.id]"
            data-testid="holding-lots-list"
            class="rounded-lg bg-white border border-sand-border px-3 py-2 space-y-1 text-xs"
          >
            <div v-if="h.lots.length === 0" class="text-sand-muted">無批次明細</div>
            <div
              v-for="lot in h.lots"
              :key="lot.id"
              class="flex items-center justify-between tabular-nums"
            >
              <span class="text-sand-muted">{{ lot.buyDate }}</span>
              <span class="font-semibold">
                {{ formatNum(lot.remainingQuantity) }}股・均價 {{ formatNum(lot.unitCost) }}
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>

    <div
      v-if="showNewAccount"
      class="fixed inset-0 bg-black/40 z-50 flex items-end justify-center"
      @click.self="showNewAccount = false"
    >
      <div class="w-full max-w-md bg-white rounded-t-2xl p-4 space-y-3">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-bold">新增帳戶</h2>
          <button type="button" aria-label="關閉" class="p-1 text-sand-muted" @click="showNewAccount = false">
            <X class="w-4 h-4" />
          </button>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="new-acc-kind" class="block text-xs font-semibold text-sand-muted mb-1">類型</label>
            <select
              id="new-acc-kind"
              v-model="newAccKind"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            >
              <option value="daily">日常</option>
              <option value="investment">投資</option>
            </select>
          </div>
          <div>
            <label for="new-acc-currency" class="block text-xs font-semibold text-sand-muted mb-1">幣別</label>
            <select
              id="new-acc-currency"
              v-model="newAccCurrency"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            >
              <option v-for="c in currencies" :key="c.code" :value="c.code">{{ c.label }}</option>
            </select>
          </div>
        </div>

        <div>
          <label for="new-acc-name" class="block text-xs font-semibold text-sand-muted mb-1">帳戶名稱</label>
          <input
            id="new-acc-name"
            v-model="newAccName"
            type="text"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
          />
        </div>

        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="new-acc-balance" class="block text-xs font-semibold text-sand-muted mb-1">起始餘額</label>
            <input
              id="new-acc-balance"
              v-model="newAccBalance"
              type="number"
              inputmode="decimal"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-bold tabular-nums"
            />
          </div>
          <div>
            <label for="new-acc-date" class="block text-xs font-semibold text-sand-muted mb-1">起始日期</label>
            <input
              id="new-acc-date"
              v-model="newAccDate"
              type="date"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
          </div>
        </div>

        <div>
          <label for="new-acc-note" class="block text-xs font-semibold text-sand-muted mb-1">備註</label>
          <input
            id="new-acc-note"
            v-model="newAccNote"
            type="text"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs"
          />
        </div>

        <p v-if="newAccError" class="text-xs text-rose-600 font-semibold">{{ newAccError }}</p>

        <button
          type="button"
          data-testid="btn-confirm-add-account"
          class="w-full py-2.5 rounded-lg bg-primary-600 text-white text-sm font-bold"
          @click="handleCreateAccount"
        >
          建立帳戶
        </button>
      </div>
    </div>

    <div
      v-if="editingAccount"
      class="fixed inset-0 bg-black/40 z-50 flex items-end justify-center"
      @click.self="editingAccount = null"
    >
      <div class="w-full max-w-md bg-white rounded-t-2xl p-4 space-y-3">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-bold">編輯帳戶</h2>
          <button type="button" aria-label="關閉" class="p-1 text-sand-muted" @click="editingAccount = null">
            <X class="w-4 h-4" />
          </button>
        </div>
        <div>
          <label for="edit-acc-name" class="block text-xs font-semibold text-sand-muted mb-1">帳戶名稱</label>
          <input
            id="edit-acc-name"
            v-model="editAccName"
            type="text"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
          />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="edit-acc-balance" class="block text-xs font-semibold text-sand-muted mb-1">起始餘額</label>
            <input
              id="edit-acc-balance"
              v-model="editAccBalance"
              type="number"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-bold tabular-nums"
            />
          </div>
          <div>
            <label for="edit-acc-date" class="block text-xs font-semibold text-sand-muted mb-1">起始日期</label>
            <input
              id="edit-acc-date"
              v-model="editAccDate"
              type="date"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
          </div>
        </div>
        <div>
          <label for="edit-acc-note" class="block text-xs font-semibold text-sand-muted mb-1">備註</label>
          <input
            id="edit-acc-note"
            v-model="editAccNote"
            type="text"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs"
          />
        </div>
        <div v-if="editAccError" class="rounded-lg bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700">
          {{ editAccError }}
        </div>
        <div class="flex gap-2">
          <button
            v-if="editingAccount.canDelete"
            type="button"
            data-testid="btn-delete-edit-account"
            class="px-4 py-2.5 rounded-lg border border-rose-200 text-rose-600 text-sm font-bold"
            @click="handleDeleteEditingAccount"
          >
            刪除
          </button>
          <button
            type="button"
            data-testid="btn-save-edit-account"
            class="flex-1 py-2.5 rounded-lg bg-primary-600 text-white text-sm font-bold"
            @click="handleSaveEditAccount"
          >
            儲存帳戶
          </button>
        </div>
      </div>
    </div>

    <div
      v-if="showManualFx"
      class="fixed inset-0 bg-black/40 z-50 flex items-end justify-center"
      @click.self="showManualFx = false"
    >
      <div class="w-full max-w-md bg-white rounded-t-2xl p-4 space-y-3">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-bold">更新匯率</h2>
          <button type="button" aria-label="關閉" class="p-1 text-sand-muted" @click="showManualFx = false">
            <X class="w-4 h-4" />
          </button>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="fx-cur" class="block text-xs font-semibold text-sand-muted mb-1">外幣</label>
            <select
              id="fx-cur"
              v-model="fxBaseCurrency"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            >
              <option v-for="c in foreignCurrencies" :key="c.code" :value="c.code">{{ c.label }}</option>
            </select>
          </div>
          <div>
            <label for="fx-date" class="block text-xs font-semibold text-sand-muted mb-1">日期</label>
            <input
              id="fx-date"
              v-model="fxDateInput"
              type="date"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
          </div>
        </div>
        <div>
          <label for="fx-rate" class="block text-xs font-semibold text-sand-muted mb-1">對台幣匯率</label>
          <input
            id="fx-rate"
            v-model="fxRateInput"
            type="number"
            step="0.0001"
            inputmode="decimal"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-3 py-2 text-sm font-bold tabular-nums"
          />
        </div>
        <p v-if="fxError" class="text-xs text-rose-600 font-semibold">{{ fxError }}</p>
        <button
          type="button"
          data-testid="btn-confirm-manual-fx"
          class="w-full py-2.5 rounded-lg bg-primary-600 text-white text-sm font-bold"
          @click="confirmManualFx"
        >
          儲存匯率
        </button>
      </div>
    </div>

    <div
      v-if="menuHolding"
      class="fixed inset-0 bg-black/40 z-50 flex items-end justify-center"
      @click.self="menuHolding = null"
    >
      <div class="w-full max-w-md bg-white rounded-t-2xl p-4 space-y-2">
        <div class="flex items-center justify-between pb-1">
          <h2 class="text-sm font-bold">{{ menuHolding.symbol }}</h2>
          <button type="button" aria-label="關閉" class="p-1 text-sand-muted" @click="menuHolding = null">
            <X class="w-4 h-4" />
          </button>
        </div>
        <button
          type="button"
          class="w-full text-left px-3 py-2.5 rounded-lg bg-sand-bg text-sm font-semibold text-sand-ink"
          @click="
            emit('sellHolding', { accountId: menuHolding.accountId, symbol: menuHolding.symbol });
            menuHolding = null;
          "
        >
          賣出標的
        </button>
        <button
          type="button"
          data-testid="btn-open-manual-price"
          class="w-full text-left px-3 py-2.5 rounded-lg bg-sand-bg text-sm font-semibold text-sand-ink"
          @click="openManualPrice(menuHolding)"
        >
          手動改價
        </button>
        <button
          type="button"
          data-testid="btn-open-split"
          class="w-full text-left px-3 py-2.5 rounded-lg bg-primary-50 text-sm font-bold text-primary-700"
          @click="openSplit(menuHolding)"
        >
          股票分割
        </button>
      </div>
    </div>

    <div
      v-if="priceHolding"
      class="fixed inset-0 bg-black/40 z-50 flex items-end justify-center"
      @click.self="priceHolding = null"
    >
      <div class="w-full max-w-md bg-white rounded-t-2xl p-4 space-y-3">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-bold">手動改價</h2>
          <button type="button" aria-label="關閉" class="p-1 text-sand-muted" @click="priceHolding = null">
            <X class="w-4 h-4" />
          </button>
        </div>
        <div class="text-xs font-bold text-sand-ink">{{ priceHolding.symbol }}</div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="manual-price-val" class="block text-xs font-semibold text-sand-muted mb-1">最新市價</label>
            <input
              id="manual-price-val"
              v-model="manualPriceInput"
              type="number"
              inputmode="decimal"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-3 py-2 text-sm font-bold tabular-nums"
            />
          </div>
          <div>
            <label for="manual-price-date" class="block text-xs font-semibold text-sand-muted mb-1">報價日期</label>
            <input
              id="manual-price-date"
              v-model="manualPriceDate"
              type="date"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
          </div>
        </div>
        <p v-if="priceError" class="text-xs text-rose-600 font-semibold">{{ priceError }}</p>
        <button
          type="button"
          data-testid="btn-confirm-manual-price"
          class="w-full py-2.5 rounded-lg bg-primary-600 text-white text-sm font-bold"
          @click="confirmManualPrice"
        >
          儲存市價
        </button>
      </div>
    </div>

    <div
      v-if="splitHolding"
      class="fixed inset-0 bg-black/40 z-50 flex items-end justify-center"
      @click.self="splitHolding = null"
    >
      <div class="w-full max-w-md bg-white rounded-t-2xl p-4 space-y-3">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-bold">股票分割</h2>
          <button type="button" aria-label="關閉" class="p-1 text-sand-muted" @click="splitHolding = null">
            <X class="w-4 h-4" />
          </button>
        </div>

        <div class="flex justify-between text-xs py-2 border-y border-sand-border">
          <span class="font-bold">{{ splitHolding.symbol }}</span>
          <span class="text-sand-muted">{{ formatNum(splitHolding.quantity) }}股</span>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="split-date" class="block text-xs font-semibold text-sand-muted mb-1">生效日期</label>
            <input
              id="split-date"
              v-model="splitDate"
              type="date"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
          </div>
          <div>
            <label for="split-kind" class="block text-xs font-semibold text-sand-muted mb-1">類型</label>
            <select
              id="split-kind"
              v-model="splitKind"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            >
              <option value="split">股票分割</option>
              <option value="reverse_split">反分割</option>
            </select>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="split-num" class="block text-xs font-semibold text-sand-muted mb-1">新股分子</label>
            <input
              id="split-num"
              v-model="splitNum"
              type="number"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-sm font-bold tabular-nums"
            />
          </div>
          <div>
            <label for="split-den" class="block text-xs font-semibold text-sand-muted mb-1">舊股分母</label>
            <input
              id="split-den"
              v-model="splitDen"
              type="number"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-sm font-bold tabular-nums"
            />
          </div>
        </div>

        <div v-if="splitKind === 'reverse_split'">
          <label for="split-refund" class="block text-xs font-semibold text-sand-muted mb-1">畸零退現</label>
          <input
            id="split-refund"
            v-model="splitRefund"
            type="number"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-bold tabular-nums"
          />
        </div>

        <p v-if="splitError" class="text-xs text-rose-600 font-semibold">{{ splitError }}</p>

        <button
          type="button"
          data-testid="btn-confirm-split"
          class="w-full py-2.5 rounded-lg bg-primary-600 text-white text-sm font-bold"
          @click="confirmSplit"
        >
          確認分割
        </button>
      </div>
    </div>
  </div>
</template>
