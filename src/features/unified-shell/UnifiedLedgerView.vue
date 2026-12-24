<script setup lang="ts">
import { ref, computed, watch, onMounted, defineAsyncComponent } from 'vue';
import { ChevronLeft, ChevronRight, Search, Pencil, Trash2, X, TrendingUp } from 'lucide-vue-next';
import { shiftMonth, getCurrentMonthString, shiftDateByMonths, getTodayDateString } from '@/utils/date';
import type { ExpenseRecord } from '@/types';
import {
  loadSettingsCategories,
  loadSettingsPaymentMethods,
} from './settingsOwner';
import {
  BASE_CURRENCY_CODE,
  EXTERNAL_FUND_ACCOUNT_ID,
  INVESTMENT_EXPENSE_CATEGORIES,
  INVESTMENT_INCOME_CATEGORIES,
  getCurrencyLabelFromList,
  getCurrencySymbolFromList,
  type UnifiedAccount,
  type UnifiedCurrency,
  type UnifiedRepository,
  type UnifiedTransaction,
} from './types';

const PriceHistoryModal = defineAsyncComponent(() =>
  import('@/features/daily-ledger').then((m) => m.PriceHistoryModal),
);

type DateRangeMode = 'month' | '3m' | 'ytd' | 'all';

const props = defineProps<{
  accounts: UnifiedAccount[];
  currencies: UnifiedCurrency[];
  transactions: UnifiedTransaction[];
  selectedAccountId: string;
  repository: UnifiedRepository;
}>();

const emit = defineEmits<{
  (e: 'update:selectedAccountId', id: string): void;
  (e: 'edit', tx: UnifiedTransaction): void;
  (e: 'changed'): void;
}>();

const dateRangeMode = ref<DateRangeMode>('month');
const selectedMonth = ref<string>(getCurrentMonthString());
const filterType = ref<'all' | 'expense' | 'income' | 'transfer' | 'pending'>('all');
const filterCategory = ref<string>('');
const filterPayment = ref<string>('');
const showSearch = ref(false);
const searchKeyword = ref('');

const detailTarget = ref<UnifiedTransaction | null>(null);
const priceHistoryOpen = ref(false);
const priceHistoryMerchant = ref('');
const priceHistoryProduct = ref('');

const settleTarget = ref<UnifiedTransaction | null>(null);
const settleTwdAmount = ref<string>('');
const settleFee = ref<string>('0');
const settleError = ref('');

const pendingDelete = ref<UnifiedTransaction | null>(null);
const deleteError = ref('');

const summaryState = ref<{ ok: true; expense: number; income: number } | { ok: false; error: string }>({
  ok: true,
  expense: 0,
  income: 0,
});

const dbExpenseCategories = ref<string[]>([]);
const dbIncomeCategories = ref<string[]>([]);
const dbPaymentMethods = ref<string[]>([]);
const dbMetaLoaded = ref(false);

const SYSTEM_CATEGORIES: ReadonlySet<string> = new Set([
  ...INVESTMENT_EXPENSE_CATEGORIES,
  ...INVESTMENT_INCOME_CATEGORIES,
  '外部轉入',
  '帳戶轉出',
  '帳戶轉帳',
  '換匯轉帳',
  '股票分割',
  '刷卡回饋',
  '回饋',
]);

async function loadDbMeta(): Promise<void> {
  const [expCats, incCats, pms] = await Promise.all([
    loadSettingsCategories('expense'),
    loadSettingsCategories('income'),
    loadSettingsPaymentMethods(),
  ]);
  dbExpenseCategories.value = expCats.map((c) => c.name);
  dbIncomeCategories.value = incCats.map((c) => c.name);
  dbPaymentMethods.value = pms.map((p) => p.name);
  dbMetaLoaded.value = true;
}

onMounted(() => {
  void loadDbMeta();
});

watch(
  () => props.transactions,
  () => {
    void loadDbMeta();
  },
);

const accountMap = computed(() => new Map(props.accounts.map((a) => [a.id, a])));

function resolveAccountName(id?: string): string {
  if (!id) return '';
  if (id === EXTERNAL_FUND_ACCOUNT_ID) return '外部資金';
  return accountMap.value.get(id)?.name ?? '帳戶';
}

function resolveAccountCurrency(id: string): string {
  if (id === EXTERNAL_FUND_ACCOUNT_ID) return BASE_CURRENCY_CODE;
  return accountMap.value.get(id)?.currency ?? BASE_CURRENCY_CODE;
}

const availableCategories = computed(() => {
  const set = new Set<string>([...dbExpenseCategories.value, ...dbIncomeCategories.value]);
  for (const tx of props.transactions) {
    if (tx.category && SYSTEM_CATEGORIES.has(tx.category)) {
      set.add(tx.category);
    }
  }
  return Array.from(set).sort();
});

const availablePayments = computed(() => [...dbPaymentMethods.value].sort());

const invalidCategoryList = computed(() => {
  if (!dbMetaLoaded.value) return [];
  const validExp = new Set(dbExpenseCategories.value);
  const validInc = new Set(dbIncomeCategories.value);
  const missing = new Set<string>();

  for (const tx of props.transactions) {
    if (tx.type === 'transfer') continue;
    const acc = accountMap.value.get(tx.accountId);
    if (acc?.kind === 'investment') continue;
    if (tx.legacySource === 'daily_reward') continue;

    if (tx.type === 'expense') {
      if (tx.items && tx.items.length > 0) {
        for (const it of tx.items) {
          if (it.category && !validExp.has(it.category)) {
            missing.add(it.category);
          }
        }
      } else if (tx.category && !validExp.has(tx.category)) {
        missing.add(tx.category);
      }
    } else if (tx.type === 'income') {
      if (tx.category && !validInc.has(tx.category)) {
        missing.add(tx.category);
      }
    }
  }
  return Array.from(missing);
});

const rangeScopedTransactions = computed(() => {
  const today = getTodayDateString();
  const minDate3m = shiftDateByMonths(today, -3);
  const ytdStart = `${today.slice(0, 4)}-01-01`;

  return props.transactions.filter((tx) => {
    if (dateRangeMode.value === 'month' && !tx.date.startsWith(selectedMonth.value)) return false;
    if (dateRangeMode.value === '3m' && tx.date < minDate3m) return false;
    if (dateRangeMode.value === 'ytd' && tx.date < ytdStart) return false;
    if (
      props.selectedAccountId !== 'all' &&
      tx.accountId !== props.selectedAccountId &&
      tx.toAccountId !== props.selectedAccountId
    ) {
      return false;
    }
    return true;
  });
});

const pendingCount = computed(
  () => rangeScopedTransactions.value.filter((t) => t.settlementStatus === 'pending_settlement').length,
);

const filteredTransactions = computed(() => {
  const kw = searchKeyword.value.trim().toLowerCase();
  return rangeScopedTransactions.value.filter((tx) => {
    if (filterType.value === 'pending' && tx.settlementStatus !== 'pending_settlement') return false;
    if (
      filterType.value !== 'all' &&
      filterType.value !== 'pending' &&
      tx.type !== filterType.value
    ) {
      return false;
    }
    if (filterCategory.value) {
      const matchMain = tx.category === filterCategory.value;
      const matchItem = (tx.items ?? []).some((it) => it.category === filterCategory.value);
      if (!matchMain && !matchItem) return false;
    }
    if (filterPayment.value && tx.paymentMethod !== filterPayment.value) return false;
    if (kw) {
      const hay = [
        tx.category,
        tx.merchant ?? '',
        tx.source ?? '',
        tx.symbol ?? '',
        tx.assetName ?? '',
        tx.note ?? '',
        ...(tx.items ?? []).map((i) => i.name),
        resolveAccountName(tx.accountId),
        resolveAccountName(tx.toAccountId),
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });
});

watch(
  [filteredTransactions, () => props.accounts, () => props.selectedAccountId],
  async () => {
    if (props.selectedAccountId !== 'all') {
      let expense = 0;
      let income = 0;
      for (const tx of filteredTransactions.value) {
        if (tx.settlementStatus === 'pending_settlement' || tx.amount === null) continue;
        if (tx.category === '股票分割') continue;
        if (tx.type === 'expense' && tx.accountId === props.selectedAccountId) {
          expense += tx.amount;
        } else if (tx.type === 'income' && tx.accountId === props.selectedAccountId) {
          income += tx.amount;
        } else if (tx.type === 'transfer') {
          if (tx.accountId === props.selectedAccountId) {
            expense += tx.amount + (tx.fee ?? 0);
          }
          if (tx.toAccountId === props.selectedAccountId) {
            income += Math.max(0, (tx.toAmount ?? tx.amount) - (tx.toFee ?? 0));
          }
        }
      }
      summaryState.value = { ok: true, expense, income };
      return;
    }

    summaryState.value = await props.repository.getSummaryTwd(
      filteredTransactions.value,
      props.accounts,
    );
  },
  { immediate: true },
);

const expensesForPriceHistory = computed<ExpenseRecord[]>(() =>
  props.transactions
    .filter((tx) => tx.type === 'expense' && tx.merchant && tx.items && tx.items.length > 0)
    .map((tx) => ({
      date: tx.date,
      merchant: tx.merchant!,
      paymentMethod: tx.paymentMethod ?? '',
      totalAmount: tx.amount ?? 0,
      isForeign: Boolean(tx.foreignCurrency),
      currency: tx.foreignCurrency,
      items: tx.items!.map((it) => ({
        id: it.id,
        type: it.type,
        name: it.name,
        quantity: it.quantity,
        unitPrice: it.unitPrice,
        subtotal: it.amount,
        category: it.category,
      })),
      createdAt: tx.createdAt,
      updatedAt: tx.createdAt,
    })),
);

function formatNum(val: number): string {
  return Number(val).toLocaleString('zh-TW', { maximumFractionDigits: 2 });
}

function buildTitle(tx: UnifiedTransaction): string {
  if (tx.splitSummary) return `${tx.symbol ?? ''} ${tx.splitSummary}`.trim();
  if (tx.type === 'transfer') {
    return `${resolveAccountName(tx.accountId)} → ${resolveAccountName(tx.toAccountId)}`;
  }
  if (tx.symbol) return tx.assetName && tx.assetName !== tx.symbol ? `${tx.symbol} ${tx.assetName}` : tx.symbol;
  if (tx.merchant) return tx.merchant;
  if (tx.source) return tx.source;
  return tx.category || '未分類';
}

function buildSubtitle(tx: UnifiedTransaction): string {
  const parts: string[] = [tx.date.slice(5).replace('-', '/'), resolveAccountName(tx.accountId)];
  if (tx.settlementStatus === 'pending_settlement') {
    parts.push('待補台幣');
  } else if (tx.quantity && tx.unitPrice) {
    parts.push(`${tx.quantity}股 × ${tx.unitPrice}`);
    if (tx.remainingQuantity !== undefined) parts.push(`剩 ${tx.remainingQuantity}股`);
    if (tx.allocationMode) parts.push(tx.allocationMode === 'manual' ? '指定批次' : '先進先出');
  } else if (tx.exchangeRate && tx.type === 'transfer') {
    parts.push(`匯率 ${tx.exchangeRate.toFixed(3)}`);
  } else if (tx.paymentMethod) {
    parts.push(tx.paymentMethod);
  }
  return parts.join('・');
}

function openSettle(tx: UnifiedTransaction): void {
  settleTarget.value = tx;
  settleTwdAmount.value = '';
  settleFee.value = '0';
  settleError.value = '';
}

async function confirmSettle(): Promise<void> {
  if (!settleTarget.value) return;
  const twd = Number(settleTwdAmount.value);
  const fee = Number(settleFee.value) || 0;
  if (!Number.isFinite(twd) || twd <= 0) {
    settleError.value = '請輸入有效金額';
    return;
  }
  await props.repository.settleForeignTransaction(settleTarget.value.id, twd, fee);
  settleTarget.value = null;
  if (filterType.value === 'pending') filterType.value = 'all';
  emit('changed');
}

function requestDelete(tx: UnifiedTransaction): void {
  pendingDelete.value = tx;
  deleteError.value = '';
}

async function confirmDelete(): Promise<void> {
  if (!pendingDelete.value) return;
  const res = await props.repository.deleteTransaction(pendingDelete.value.id);
  if (!res.ok) {
    deleteError.value = res.error || '無法刪除此筆紀錄';
    return;
  }
  pendingDelete.value = null;
  emit('changed');
}

function openProductHistory(merchant: string, productName: string): void {
  priceHistoryMerchant.value = merchant;
  priceHistoryProduct.value = productName;
  priceHistoryOpen.value = true;
}

const activeCurrencySymbol = computed(() => {
  if (props.selectedAccountId === 'all') return '$';
  return getCurrencySymbolFromList(resolveAccountCurrency(props.selectedAccountId), props.currencies);
});
</script>

<template>
  <div class="space-y-4">
    <div
      class="flex items-center gap-4 overflow-x-auto no-scrollbar border-b border-sand-border"
      aria-label="帳戶切換"
    >
      <button
        type="button"
        :aria-pressed="selectedAccountId === 'all'"
        class="pb-2.5 text-sm whitespace-nowrap border-b-2 -mb-px transition-colors"
        :class="
          selectedAccountId === 'all'
            ? 'border-primary-600 text-primary-600 font-bold'
            : 'border-transparent text-sand-muted hover:text-sand-ink font-medium'
        "
        @click="emit('update:selectedAccountId', 'all')"
      >
        全部
      </button>
      <button
        v-for="acc in accounts"
        :key="acc.id"
        type="button"
        :aria-pressed="selectedAccountId === acc.id"
        class="pb-2.5 text-sm whitespace-nowrap border-b-2 -mb-px transition-colors"
        :class="
          selectedAccountId === acc.id
            ? 'border-primary-600 text-primary-600 font-bold'
            : 'border-transparent text-sand-muted hover:text-sand-ink font-medium'
        "
        @click="emit('update:selectedAccountId', acc.id)"
      >
        {{ acc.name }}
      </button>
    </div>

    <div class="space-y-3 pb-3 border-b border-sand-border">
      <div class="flex items-center justify-between gap-2">
        <div v-if="dateRangeMode === 'month'" class="flex items-center gap-1">
          <button
            type="button"
            aria-label="上月"
            class="p-1.5 rounded-lg text-sand-muted hover:text-sand-ink"
            @click="selectedMonth = shiftMonth(selectedMonth, -1)"
          >
            <ChevronLeft class="w-4 h-4" />
          </button>
          <input
            v-model="selectedMonth"
            type="month"
            aria-label="選擇月份"
            class="bg-transparent text-sm font-bold tabular-nums focus:outline-none"
          />
          <button
            type="button"
            aria-label="下月"
            class="p-1.5 rounded-lg text-sand-muted hover:text-sand-ink"
            @click="selectedMonth = shiftMonth(selectedMonth, 1)"
          >
            <ChevronRight class="w-4 h-4" />
          </button>
        </div>
        <div v-else class="text-sm font-bold text-sand-ink">
          {{ dateRangeMode === '3m' ? '近 3 月' : dateRangeMode === 'ytd' ? '今年' : '全部期間' }}
        </div>

        <div class="flex items-center gap-1.5">
          <button
            v-if="pendingCount > 0"
            type="button"
            data-testid="badge-pending-count"
            class="px-2 py-0.5 rounded-md bg-gold-soft text-gold-text text-xs font-bold"
            @click="filterType = filterType === 'pending' ? 'all' : 'pending'"
          >
            {{ pendingCount }} 筆待補
          </button>
          <button
            type="button"
            aria-label="搜尋"
            class="p-1.5 rounded-lg transition-colors"
            :class="showSearch ? 'bg-primary-50 text-primary-600' : 'text-sand-muted hover:text-sand-ink'"
            @click="showSearch = !showSearch; if (!showSearch) searchKeyword = '';"
          >
            <Search class="w-4 h-4" />
          </button>
        </div>
      </div>

      <div class="flex items-center gap-1.5 overflow-x-auto no-scrollbar" aria-label="區間快選">
        <button
          v-for="r in [
            { k: 'month', l: '按月' },
            { k: '3m', l: '近3月' },
            { k: 'ytd', l: '今年' },
            { k: 'all', l: '全部' },
          ]"
          :key="r.k"
          type="button"
          class="px-2 py-0.5 rounded text-xs font-semibold"
          :class="dateRangeMode === r.k ? 'bg-primary-50 text-primary-700' : 'text-sand-muted'"
          @click="dateRangeMode = r.k as DateRangeMode"
        >
          {{ r.l }}
        </button>
      </div>

      <input
        v-if="showSearch"
        v-model="searchKeyword"
        type="text"
        placeholder="搜尋"
        class="w-full rounded-lg bg-white border border-sand-border px-3 py-2 text-xs focus:outline-none focus:border-primary-600"
      />

      <div v-if="summaryState.ok" class="grid grid-cols-2 gap-4 pt-1">
        <div>
          <div class="text-xs text-sand-muted">流出</div>
          <div class="text-lg font-bold tabular-nums text-rose-600 mt-0.5" data-testid="summary-expense">
            {{ activeCurrencySymbol }}{{ formatNum(summaryState.expense) }}
          </div>
        </div>
        <div>
          <div class="text-xs text-sand-muted">流入</div>
          <div class="text-lg font-bold tabular-nums text-emerald-700 mt-0.5" data-testid="summary-income">
            {{ activeCurrencySymbol }}{{ formatNum(summaryState.income) }}
          </div>
        </div>
      </div>
      <div
        v-else
        data-testid="summary-fx-error"
        class="rounded-lg bg-gold-soft px-3 py-2 text-xs font-semibold text-gold-text"
      >
        {{ summaryState.error }}
      </div>

      <div
        v-if="invalidCategoryList.length > 0"
        data-testid="ledger-invalid-category-error"
        class="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs font-semibold text-rose-700"
      >
        資料異常：紀錄包含資料庫不存在的分類（{{ invalidCategoryList.join('、') }}）
      </div>

      <div class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-1" aria-label="類型篩選">
        <button
          v-for="item in [
            { k: 'all', l: '全部' },
            { k: 'expense', l: '支出' },
            { k: 'income', l: '收入' },
            { k: 'transfer', l: '轉帳' },
          ]"
          :key="item.k"
          type="button"
          class="px-2.5 py-1 rounded-md text-xs font-semibold whitespace-nowrap transition-colors"
          :class="
            filterType === item.k
              ? 'bg-primary-600 text-white'
              : 'bg-sand-soft text-sand-muted hover:text-sand-ink'
          "
          @click="filterType = item.k as typeof filterType"
        >
          {{ item.l }}
        </button>

        <select
          v-if="availableCategories.length > 0"
          v-model="filterCategory"
          aria-label="分類篩選"
          class="rounded-md bg-white border border-sand-border px-2 py-1 text-xs font-semibold text-sand-ink"
        >
          <option value="">全分類</option>
          <option v-for="c in availableCategories" :key="c" :value="c">{{ c }}</option>
        </select>

        <select
          v-if="availablePayments.length > 0"
          v-model="filterPayment"
          aria-label="支付篩選"
          class="rounded-md bg-white border border-sand-border px-2 py-1 text-xs font-semibold text-sand-ink"
        >
          <option value="">全支付</option>
          <option v-for="p in availablePayments" :key="p" :value="p">{{ p }}</option>
        </select>
      </div>
    </div>

    <div v-if="filteredTransactions.length === 0" class="py-12 text-center text-xs text-sand-muted">
      尚無紀錄
    </div>

    <div v-else class="divide-y divide-sand-border border-b border-sand-border">
      <div
        v-for="tx in filteredTransactions"
        :key="tx.id"
        class="py-3 flex items-center justify-between gap-2"
      >
        <button
          type="button"
          class="min-w-0 flex-1 text-left"
          data-testid="btn-open-detail"
          @click="detailTarget = tx"
        >
          <div class="flex items-center gap-1.5">
            <span class="text-sm font-semibold text-sand-ink truncate">{{ buildTitle(tx) }}</span>
            <span v-if="tx.category" class="text-xs text-sand-muted shrink-0">{{ tx.category }}</span>
          </div>
          <div class="text-xs text-sand-muted mt-0.5 truncate">{{ buildSubtitle(tx) }}</div>
          <div
            v-if="tx.items && tx.items.length > 0"
            class="text-xs text-sand-muted mt-0.5 truncate"
          >
            {{ tx.items.slice(0, 3).map((i) => i.name || i.category).filter(Boolean).join('、') }}
          </div>
        </button>

        <div class="flex items-center gap-2 shrink-0">
          <div class="text-right">
            <template v-if="tx.settlementStatus === 'pending_settlement'">
              <div class="text-sm font-bold tabular-nums text-gold-text">
                {{ getCurrencySymbolFromList(tx.foreignCurrency || '', currencies) }}{{ formatNum(tx.foreignAmount || 0) }}
              </div>
              <button
                type="button"
                data-testid="btn-open-settle"
                class="mt-0.5 text-xs font-bold text-primary-600 underline"
                @click="openSettle(tx)"
              >
                補台幣
              </button>
            </template>
            <template v-else>
              <div
                class="text-sm font-bold tabular-nums"
                :class="
                  tx.type === 'expense'
                    ? 'text-rose-600'
                    : tx.type === 'income'
                      ? 'text-emerald-700'
                      : 'text-primary-600'
                "
              >
                {{ tx.type === 'expense' ? '-' : tx.type === 'income' ? '+' : ''
                }}{{ getCurrencySymbolFromList(tx.fromCurrency ?? resolveAccountCurrency(tx.accountId), currencies)
                }}{{ formatNum(tx.amount || 0) }}
              </div>
              <div
                v-if="tx.type === 'transfer' && tx.toAmount && tx.toAccountId"
                class="text-xs text-sand-muted tabular-nums"
              >
                → {{ getCurrencySymbolFromList(tx.toCurrency ?? resolveAccountCurrency(tx.toAccountId), currencies)
                }}{{ formatNum(tx.toAmount) }}
              </div>
              <div
                v-if="tx.realizedPnl !== undefined"
                class="text-xs font-semibold tabular-nums"
                :class="tx.realizedPnl >= 0 ? 'text-emerald-700' : 'text-rose-600'"
              >
                損益 {{ tx.realizedPnl >= 0 ? '+' : '' }}{{ formatNum(tx.realizedPnl) }}
              </div>
            </template>
          </div>

          <button
            v-if="tx.category !== '股票分割'"
            type="button"
            aria-label="編輯"
            class="p-1 text-sand-muted hover:text-primary-600"
            @click="emit('edit', tx)"
          >
            <Pencil class="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            aria-label="刪除"
            class="p-1 text-sand-muted hover:text-rose-600"
            @click="requestDelete(tx)"
          >
            <Trash2 class="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>

    <div
      v-if="detailTarget"
      role="dialog"
      aria-label="明細詳情"
      class="fixed inset-0 bg-black/40 z-50 flex items-end justify-center"
      @click.self="detailTarget = null"
    >
      <div class="w-full max-w-md bg-white rounded-t-2xl p-4 space-y-3 text-xs">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-bold">{{ buildTitle(detailTarget) }}</h2>
          <button type="button" aria-label="關閉" class="p-1 text-sand-muted" @click="detailTarget = null">
            <X class="w-4 h-4" />
          </button>
        </div>
        <div class="grid grid-cols-2 gap-2 py-2 border-y border-sand-border">
          <div><span class="text-sand-muted">日期</span><div class="font-semibold mt-0.5">{{ detailTarget.date }}</div></div>
          <div><span class="text-sand-muted">帳戶</span><div class="font-semibold mt-0.5">{{ resolveAccountName(detailTarget.accountId) }}</div></div>
          <div v-if="detailTarget.paymentMethod"><span class="text-sand-muted">支付</span><div class="font-semibold mt-0.5">{{ detailTarget.paymentMethod }}</div></div>
          <div v-if="detailTarget.note"><span class="text-sand-muted">備註</span><div class="font-semibold mt-0.5">{{ detailTarget.note }}</div></div>
        </div>
        <div v-if="detailTarget.items && detailTarget.items.length > 0" class="space-y-1.5">
          <div class="font-bold text-sand-muted">品項明細</div>
          <div
            v-for="it in detailTarget.items"
            :key="it.id"
            class="flex items-center justify-between py-1.5 border-b border-sand-border/60"
          >
            <div>
              <span class="font-semibold">{{ it.name || it.category }}</span>
              <span class="text-sand-muted ml-1">×{{ it.quantity }}</span>
            </div>
            <div class="flex items-center gap-2">
              <span class="font-bold tabular-nums">{{ formatNum(it.amount) }}</span>
              <button
                v-if="detailTarget.merchant && it.type === 'item' && it.name"
                type="button"
                aria-label="價格趨勢"
                data-testid="btn-price-history"
                class="p-1 text-primary-600"
                @click="openProductHistory(detailTarget.merchant, it.name)"
              >
                <TrendingUp class="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div
      v-if="pendingDelete"
      class="fixed inset-0 bg-black/40 z-50 flex items-end justify-center"
      @click.self="pendingDelete = null"
    >
      <div class="w-full max-w-md bg-white rounded-t-2xl p-4 space-y-3 text-xs">
        <div class="text-sm font-bold">確認刪除</div>
        <div class="text-sand-muted">{{ buildTitle(pendingDelete) }}（{{ pendingDelete.date }}）</div>
        <p v-if="deleteError" class="text-rose-600 font-semibold">{{ deleteError }}</p>
        <div class="flex gap-2">
          <button
            type="button"
            class="flex-1 py-2 rounded-lg border border-sand-border font-semibold text-sand-muted"
            @click="pendingDelete = null"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="btn-confirm-delete"
            class="flex-1 py-2 rounded-lg bg-rose-600 text-white font-bold"
            @click="confirmDelete"
          >
            刪除
          </button>
        </div>
      </div>
    </div>

    <div
      v-if="settleTarget"
      class="fixed inset-0 bg-black/40 z-50 flex items-end justify-center"
      @click.self="settleTarget = null"
    >
      <div class="w-full max-w-md bg-white rounded-t-2xl p-4 space-y-3">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-bold">補填台幣</h2>
          <button type="button" aria-label="關閉" class="p-1 text-sand-muted" @click="settleTarget = null">
            <X class="w-4 h-4" />
          </button>
        </div>

        <div class="flex justify-between text-xs py-2 border-y border-sand-border">
          <span class="font-semibold">{{ buildTitle(settleTarget) }}</span>
          <span class="font-bold tabular-nums text-gold-text">
            {{ getCurrencyLabelFromList(settleTarget.foreignCurrency || '', currencies) }}
            {{ formatNum(settleTarget.foreignAmount || 0) }}
          </span>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="settle-twd" class="block text-xs font-semibold text-sand-muted mb-1">台幣金額</label>
            <input
              id="settle-twd"
              v-model="settleTwdAmount"
              type="number"
              inputmode="decimal"
              class="w-full rounded-lg border border-sand-border px-3 py-2 text-sm font-bold tabular-nums focus:outline-none focus:border-primary-600"
            />
          </div>
          <div>
            <label for="settle-fee" class="block text-xs font-semibold text-sand-muted mb-1">手續費</label>
            <input
              id="settle-fee"
              v-model="settleFee"
              type="number"
              inputmode="decimal"
              class="w-full rounded-lg border border-sand-border px-3 py-2 text-sm tabular-nums focus:outline-none focus:border-primary-600"
            />
          </div>
        </div>

        <p v-if="settleError" class="text-xs text-rose-600 font-semibold">{{ settleError }}</p>

        <button
          type="button"
          data-testid="btn-confirm-settle"
          class="w-full py-2.5 rounded-lg bg-primary-600 text-white text-sm font-bold"
          @click="confirmSettle"
        >
          確認入帳
        </button>
      </div>
    </div>

    <PriceHistoryModal
      v-if="priceHistoryOpen"
      :is-open="priceHistoryOpen"
      :expenses="expensesForPriceHistory"
      :initial-merchant="priceHistoryMerchant"
      :initial-product-name="priceHistoryProduct"
      @close="priceHistoryOpen = false"
    />
  </div>
</template>
