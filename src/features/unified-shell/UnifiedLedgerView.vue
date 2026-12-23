<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { ChevronLeft, ChevronRight, Search, Pencil, Trash2, X } from 'lucide-vue-next';
import { shiftMonth, getCurrentMonthString } from '@/utils/date';
import {
  EXTERNAL_FUND_ACCOUNT_ID,
  getCurrencyLabel,
  getCurrencySymbol,
  type UnifiedAccount,
  type UnifiedRepository,
  type UnifiedTransaction,
} from './types';

const props = defineProps<{
  accounts: UnifiedAccount[];
  transactions: UnifiedTransaction[];
  selectedAccountId: string;
  repository: UnifiedRepository;
}>();

const emit = defineEmits<{
  (e: 'update:selectedAccountId', id: string): void;
  (e: 'edit', tx: UnifiedTransaction): void;
  (e: 'changed'): void;
}>();

const selectedMonth = ref<string>(getCurrentMonthString());
const filterType = ref<'all' | 'expense' | 'income' | 'transfer' | 'pending'>('all');
const showSearch = ref(false);
const searchKeyword = ref('');

const settleTarget = ref<UnifiedTransaction | null>(null);
const settleTwdAmount = ref<string>('');
const settleFee = ref<string>('0');
const settleError = ref('');

const summaryState = ref<{ ok: true; expense: number; income: number } | { ok: false; error: string }>({
  ok: true,
  expense: 0,
  income: 0,
});

const accountMap = computed(() => new Map(props.accounts.map((a) => [a.id, a])));

function resolveAccountName(id?: string): string {
  if (!id) return '';
  if (id === EXTERNAL_FUND_ACCOUNT_ID) return '外部資金';
  return accountMap.value.get(id)?.name ?? '帳戶';
}

function resolveAccountCurrency(id: string): string {
  if (id === EXTERNAL_FUND_ACCOUNT_ID) return 'TWD';
  return accountMap.value.get(id)?.currency ?? 'TWD';
}

const monthScopedTransactions = computed(() =>
  props.transactions.filter((tx) => {
    if (!tx.date.startsWith(selectedMonth.value)) return false;
    if (
      props.selectedAccountId !== 'all' &&
      tx.accountId !== props.selectedAccountId &&
      tx.toAccountId !== props.selectedAccountId
    ) {
      return false;
    }
    return true;
  }),
);

const pendingCount = computed(
  () => monthScopedTransactions.value.filter((t) => t.settlementStatus === 'pending_settlement').length,
);

const filteredTransactions = computed(() => {
  const kw = searchKeyword.value.trim().toLowerCase();
  return monthScopedTransactions.value.filter((tx) => {
    if (filterType.value === 'pending' && tx.settlementStatus !== 'pending_settlement') return false;
    if (
      filterType.value !== 'all' &&
      filterType.value !== 'pending' &&
      tx.type !== filterType.value
    ) {
      return false;
    }
    if (kw) {
      const hay = [
        tx.category,
        tx.merchant ?? '',
        tx.source ?? '',
        tx.symbol ?? '',
        tx.assetName ?? '',
        tx.note ?? '',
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

const monthDisplay = computed(() => {
  const [y, m] = selectedMonth.value.split('-');
  return `${y}年${Number(m)}月`;
});

function formatNum(val: number): string {
  return Number(val).toLocaleString('zh-TW', { maximumFractionDigits: 2 });
}

function buildTitle(tx: UnifiedTransaction): string {
  if (tx.type === 'transfer') {
    return `${resolveAccountName(tx.accountId)} → ${resolveAccountName(tx.toAccountId)}`;
  }
  if (tx.symbol) return tx.assetName && tx.assetName !== tx.symbol ? `${tx.symbol} ${tx.assetName}` : tx.symbol;
  if (tx.merchant) return tx.merchant;
  if (tx.source) return tx.source;
  return tx.category;
}

function buildSubtitle(tx: UnifiedTransaction): string {
  const parts: string[] = [tx.date.slice(5).replace('-', '/'), resolveAccountName(tx.accountId)];
  if (tx.settlementStatus === 'pending_settlement') {
    parts.push('待補台幣');
  } else if (tx.quantity && tx.unitPrice) {
    parts.push(`${tx.quantity}股 × ${tx.unitPrice}`);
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

async function handleDelete(tx: UnifiedTransaction): Promise<void> {
  await props.repository.deleteTransaction(tx.id);
  emit('changed');
}

const activeCurrencySymbol = computed(() => {
  if (props.selectedAccountId === 'all') return '$';
  return getCurrencySymbol(resolveAccountCurrency(props.selectedAccountId));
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
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="上月"
            class="p-1.5 rounded-lg text-sand-muted hover:text-sand-ink"
            @click="selectedMonth = shiftMonth(selectedMonth, -1)"
          >
            <ChevronLeft class="w-4 h-4" />
          </button>
          <span class="text-sm font-bold tabular-nums">{{ monthDisplay }}</span>
          <button
            type="button"
            aria-label="下月"
            class="p-1.5 rounded-lg text-sand-muted hover:text-sand-ink"
            @click="selectedMonth = shiftMonth(selectedMonth, 1)"
          >
            <ChevronRight class="w-4 h-4" />
          </button>
        </div>

        <div class="flex items-center gap-2">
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
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5">
            <span class="text-sm font-semibold text-sand-ink truncate">{{ buildTitle(tx) }}</span>
            <span class="text-xs text-sand-muted shrink-0">{{ tx.category }}</span>
          </div>
          <div class="text-xs text-sand-muted mt-0.5 truncate">{{ buildSubtitle(tx) }}</div>
        </div>

        <div class="flex items-center gap-2 shrink-0">
          <div class="text-right">
            <template v-if="tx.settlementStatus === 'pending_settlement'">
              <div class="text-sm font-bold tabular-nums text-gold-text">
                {{ getCurrencySymbol(tx.foreignCurrency || '') }}{{ formatNum(tx.foreignAmount || 0) }}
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
                }}{{ getCurrencySymbol(tx.fromCurrency ?? resolveAccountCurrency(tx.accountId)) }}{{ formatNum(tx.amount || 0) }}
              </div>
              <div
                v-if="tx.type === 'transfer' && tx.toAmount && tx.toAccountId"
                class="text-xs text-sand-muted tabular-nums"
              >
                → {{ getCurrencySymbol(tx.toCurrency ?? resolveAccountCurrency(tx.toAccountId)) }}{{ formatNum(tx.toAmount) }}
              </div>
            </template>
          </div>

          <button
            v-if="tx.legacySource === 'unified'"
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
            @click="handleDelete(tx)"
          >
            <Trash2 class="w-3.5 h-3.5" />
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
            {{ getCurrencyLabel(settleTarget.foreignCurrency || '') }}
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
  </div>
</template>
