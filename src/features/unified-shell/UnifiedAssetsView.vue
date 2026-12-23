<script setup lang="ts">
import { ref, watch } from 'vue';
import { Plus, MoreVertical, RefreshCw, X, ChevronDown, ChevronUp } from 'lucide-vue-next';
import { getTodayDateString } from '@/utils/date';
import { checkAndSyncMarketBackup } from '@/investment/utils/marketApi';
import {
  CURRENCY_OPTIONS,
  getCurrencyLabel,
  getCurrencySymbol,
  type FxValuationResult,
  type UnifiedAccount,
  type UnifiedAccountKind,
  type UnifiedHolding,
  type UnifiedRepository,
} from './types';

const props = defineProps<{
  accounts: UnifiedAccount[];
  holdings: UnifiedHolding[];
  repository: UnifiedRepository;
}>();

const emit = defineEmits<{
  (e: 'changed'): void;
  (e: 'sellHolding', payload: { accountId: string; symbol: string }): void;
}>();

const valuation = ref<FxValuationResult>({ ok: true, totalTwd: 0 });
const isSyncing = ref(false);
const expandedHoldingIds = ref<Record<string, boolean>>({});

const showNewAccount = ref(false);
const newAccName = ref('');
const newAccKind = ref<UnifiedAccountKind>('daily');
const newAccCurrency = ref('JPY');
const newAccBalance = ref('0');
const newAccDate = ref(getTodayDateString());
const newAccError = ref('');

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
const priceError = ref('');

watch(
  () => props.accounts,
  async (list) => {
    valuation.value = await props.repository.getTotalAssetsTwd(list);
  },
  { immediate: true, deep: true },
);

function formatNum(val: number): string {
  return Number(val).toLocaleString('zh-TW', { maximumFractionDigits: 2 });
}

function toggleLots(id: string): void {
  expandedHoldingIds.value[id] = !expandedHoldingIds.value[id];
}

async function handleSyncQuotes(): Promise<void> {
  isSyncing.value = true;
  try {
    await checkAndSyncMarketBackup();
    emit('changed');
  } catch {
    // 離線或未授權時安全忽略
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
  });
  newAccName.value = '';
  newAccBalance.value = '0';
  showNewAccount.value = false;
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
  priceError.value = '';
}

async function confirmManualPrice(): Promise<void> {
  if (!priceHolding.value) return;
  const val = Number(manualPriceInput.value);
  if (!Number.isFinite(val) || val <= 0) {
    priceError.value = '請輸入有效市價';
    return;
  }
  await props.repository.updateManualPrice(priceHolding.value.symbol, val);
  priceHolding.value = null;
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
    <div class="pb-4 border-b border-sand-border flex items-start justify-between gap-3">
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
            <span class="text-xs text-sand-muted shrink-0">{{ getCurrencyLabel(acc.currency) }}</span>
          </div>
          <div class="text-sm font-bold tabular-nums text-primary-600">
            {{ getCurrencySymbol(acc.currency)
            }}{{ formatNum(acc.balance + (acc.marketValue ?? 0)) }}
          </div>
          <div v-if="acc.kind === 'investment'" class="text-xs text-sand-muted tabular-nums">
            現金 {{ getCurrencySymbol(acc.currency) }}{{ formatNum(acc.balance) }}・市值 {{ getCurrencySymbol(acc.currency) }}{{ formatNum(acc.marketValue ?? 0) }}
          </div>
          <div v-else class="text-xs text-sand-muted">日常</div>
        </div>
      </div>
    </section>

    <section class="space-y-2.5">
      <h2 class="text-xs font-bold text-sand-muted">投資持倉</h2>

      <div v-if="holdings.length === 0" class="py-8 text-center text-xs text-sand-muted border-y border-sand-border">
        尚無持倉
      </div>

      <div v-else class="divide-y divide-sand-border border-y border-sand-border">
        <div v-for="h in holdings" :key="h.id" class="py-3 space-y-2">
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
              <div class="text-xs text-sand-muted mt-0.5">
                {{ h.accountName }}・{{ formatNum(h.quantity) }}股
              </div>
            </button>

            <div class="flex items-center gap-2 shrink-0">
              <div class="text-right">
                <div class="text-sm font-bold tabular-nums text-sand-ink">
                  {{ getCurrencySymbol(h.currency) }}{{ formatNum(h.marketValue ?? 0) }}
                </div>
                <div
                  v-if="h.unrealizedPnl !== undefined"
                  class="text-xs font-semibold tabular-nums"
                  :class="h.unrealizedPnl >= 0 ? 'text-emerald-700' : 'text-rose-600'"
                >
                  {{ h.unrealizedPnl >= 0 ? '+' : '' }}{{ formatNum(h.unrealizedPnl) }}
                </div>
              </div>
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
              <option v-for="c in CURRENCY_OPTIONS" :key="c.code" :value="c.code">{{ c.label }}</option>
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
