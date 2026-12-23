<script setup lang="ts">
import { ref, computed, watch, defineAsyncComponent } from 'vue';
import { FileText, ChevronLeft, ChevronRight } from 'lucide-vue-next';
import { getCurrentMonthString, shiftMonth } from '@/utils/date';
import {
  getCurrencySymbol,
  type CategoryBreakdownResult,
  type FxValuationResult,
  type HoldingsAllocationResult,
  type ReportSubTab,
  type UnifiedAccount,
  type UnifiedHolding,
  type UnifiedRepository,
  type UnifiedTransaction,
} from './types';

const MarketPriceExplorer = defineAsyncComponent(() =>
  import('@/features/investment-market').then((m) => m.MarketPriceExplorer)
);

const props = defineProps<{
  subTab: ReportSubTab;
  accounts: UnifiedAccount[];
  transactions: UnifiedTransaction[];
  holdings: UnifiedHolding[];
  repository: UnifiedRepository;
}>();

const emit = defineEmits<{
  (e: 'update:subTab', tab: ReportSubTab): void;
  (e: 'openStealthReport'): void;
}>();

const selectedMonth = ref<string>(getCurrentMonthString());
const reportDirection = ref<'expense' | 'income'>('expense');

const monthSummary = ref<{ ok: true; expense: number; income: number } | { ok: false; error: string }>({
  ok: true,
  expense: 0,
  income: 0,
});

const categoryBreakdown = ref<CategoryBreakdownResult>({ ok: true, items: [] });
const invValuation = ref<FxValuationResult>({ ok: true, totalTwd: 0 });
const holdingsAllocation = ref<HoldingsAllocationResult>({ ok: true, ratios: {} });

const monthTransactions = computed(() =>
  props.transactions.filter((tx) => tx.date.startsWith(selectedMonth.value)),
);

const pendingCount = computed(
  () => monthTransactions.value.filter((tx) => tx.settlementStatus === 'pending_settlement').length,
);

const investmentAccounts = computed(() =>
  props.accounts.filter((a) => a.kind === 'investment'),
);

watch(
  [monthTransactions, () => props.accounts, reportDirection],
  async () => {
    const [summary, breakdown] = await Promise.all([
      props.repository.getSummaryTwd(monthTransactions.value, props.accounts),
      props.repository.getCategoryBreakdownTwd(
        monthTransactions.value,
        props.accounts,
        reportDirection.value,
      ),
    ]);
    monthSummary.value = summary;
    categoryBreakdown.value = breakdown;
  },
  { immediate: true },
);

watch(
  [investmentAccounts, () => props.holdings],
  async () => {
    const [val, alloc] = await Promise.all([
      props.repository.getTotalAssetsTwd(investmentAccounts.value),
      props.repository.getHoldingsAllocationTwd(props.holdings),
    ]);
    invValuation.value = val;
    holdingsAllocation.value = alloc;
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
</script>

<template>
  <div>
    <div class="flex items-center justify-between border-b border-sand-border mb-4">
      <div class="flex items-center gap-5" aria-label="報表切換">
        <button
          v-for="tab in [
            { k: 'daily', l: '收支' },
            { k: 'investment', l: '投資' },
            { k: 'market', l: '行情' },
          ]"
          :key="tab.k"
          type="button"
          :aria-pressed="subTab === tab.k"
          class="pb-2.5 text-sm transition-colors border-b-2 -mb-px"
          :class="
            subTab === tab.k
              ? 'border-primary-600 text-primary-600 font-bold'
              : 'border-transparent text-sand-muted hover:text-sand-ink font-medium'
          "
          @click="emit('update:subTab', tab.k as ReportSubTab)"
        >
          {{ tab.l }}
        </button>
      </div>

      <button
        type="button"
        aria-label="文件檢視"
        class="pb-2 text-sand-muted hover:text-primary-600"
        @click="emit('openStealthReport')"
      >
        <FileText class="w-4 h-4" />
      </button>
    </div>

    <div v-if="subTab === 'daily'" class="space-y-4">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="上月"
            class="p-1.5 text-sand-muted hover:text-sand-ink"
            @click="selectedMonth = shiftMonth(selectedMonth, -1)"
          >
            <ChevronLeft class="w-4 h-4" />
          </button>
          <span class="text-sm font-bold tabular-nums">{{ monthDisplay }}</span>
          <button
            type="button"
            aria-label="下月"
            class="p-1.5 text-sand-muted hover:text-sand-ink"
            @click="selectedMonth = shiftMonth(selectedMonth, 1)"
          >
            <ChevronRight class="w-4 h-4" />
          </button>
        </div>

        <span
          v-if="pendingCount > 0"
          data-testid="report-pending-badge"
          class="px-2 py-0.5 rounded-md bg-gold-soft text-gold-text text-xs font-bold"
        >
          {{ pendingCount }} 筆待補
        </span>
      </div>

      <div v-if="monthSummary.ok" class="grid grid-cols-3 gap-3 py-3 border-y border-sand-border">
        <div>
          <div class="text-xs text-sand-muted">總流出</div>
          <div class="text-base font-bold tabular-nums text-rose-600 mt-0.5" data-testid="report-expense">
            ${{ formatNum(monthSummary.expense) }}
          </div>
        </div>
        <div>
          <div class="text-xs text-sand-muted">總流入</div>
          <div class="text-base font-bold tabular-nums text-emerald-700 mt-0.5" data-testid="report-income">
            ${{ formatNum(monthSummary.income) }}
          </div>
        </div>
        <div>
          <div class="text-xs text-sand-muted">淨額</div>
          <div class="text-base font-bold tabular-nums text-sand-ink mt-0.5">
            ${{ formatNum(monthSummary.income - monthSummary.expense) }}
          </div>
        </div>
      </div>
      <div
        v-else
        data-testid="report-fx-error"
        class="rounded-lg bg-gold-soft px-3 py-2 text-xs font-semibold text-gold-text"
      >
        {{ monthSummary.error }}
      </div>

      <div class="space-y-3">
        <div class="flex items-center justify-between">
          <h2 class="text-xs font-bold text-sand-muted">分類佔比</h2>
          <div class="inline-flex rounded-md bg-sand-soft p-0.5 text-xs font-semibold">
            <button
              type="button"
              class="px-2.5 py-1 rounded"
              :class="reportDirection === 'expense' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="reportDirection = 'expense'"
            >
              支出
            </button>
            <button
              type="button"
              class="px-2.5 py-1 rounded"
              :class="reportDirection === 'income' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="reportDirection = 'income'"
            >
              收入
            </button>
          </div>
        </div>

        <div
          v-if="!categoryBreakdown.ok"
          data-testid="report-category-fx-error"
          class="rounded-lg bg-gold-soft px-3 py-2 text-xs font-semibold text-gold-text"
        >
          {{ categoryBreakdown.error }}
        </div>
        <div v-else-if="categoryBreakdown.items.length === 0" class="py-8 text-center text-xs text-sand-muted">
          尚無資料
        </div>
        <div v-else class="space-y-2.5">
          <div v-for="row in categoryBreakdown.items" :key="row.name" class="space-y-1">
            <div class="flex items-center justify-between text-xs">
              <span class="font-semibold text-sand-ink">{{ row.name }}</span>
              <span class="tabular-nums text-sand-muted">
                ${{ formatNum(row.amountTwd) }}・{{ row.ratio }}%
              </span>
            </div>
            <div class="h-1.5 rounded-full bg-sand-soft overflow-hidden">
              <div class="h-full rounded-full bg-primary-600" :style="{ width: `${row.ratio}%` }"></div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div v-else-if="subTab === 'investment'" class="space-y-4">
      <div class="py-3 border-b border-sand-border">
        <div class="text-xs text-sand-muted">投資總資產</div>
        <div
          v-if="invValuation.ok"
          data-testid="report-inv-total"
          class="text-2xl font-bold tabular-nums text-sand-ink mt-1"
        >
          ${{ formatNum(invValuation.totalTwd) }}
        </div>
        <div
          v-else
          data-testid="report-inv-fx-error"
          class="mt-1 text-xs font-semibold text-gold-text bg-gold-soft px-2.5 py-1 rounded-md inline-block"
        >
          {{ invValuation.error }}
        </div>
      </div>

      <div class="space-y-2.5">
        <h2 class="text-xs font-bold text-sand-muted">標的佔比</h2>
        <div
          v-if="!holdingsAllocation.ok"
          data-testid="report-holdings-fx-error"
          class="rounded-lg bg-gold-soft px-3 py-2 text-xs font-semibold text-gold-text"
        >
          {{ holdingsAllocation.error }}
        </div>
        <div v-if="holdings.length === 0" class="py-8 text-center text-xs text-sand-muted">
          尚無持倉
        </div>
        <div v-else class="divide-y divide-sand-border border-y border-sand-border">
          <div
            v-for="h in holdings"
            :key="h.id"
            class="py-3 flex items-center justify-between text-xs"
          >
            <div>
              <div class="font-bold text-sand-ink">{{ h.symbol }}</div>
              <div class="text-sand-muted">{{ h.accountName }}・{{ formatNum(h.quantity) }}股</div>
            </div>
            <div class="text-right tabular-nums">
              <div class="font-bold text-sand-ink">
                {{ getCurrencySymbol(h.currency) }}{{ formatNum(h.marketValue ?? 0) }}
              </div>
              <div v-if="holdingsAllocation.ok" class="text-sand-muted">
                {{ holdingsAllocation.ratios[h.id] ?? 0 }}%
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <MarketPriceExplorer v-else />
  </div>
</template>
