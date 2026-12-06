<script setup lang="ts">
/**
 * @file InvestmentTransactionList.vue
 * @description 投資明細管理列表元件
 *
 * 核心職責：
 * 1. 提供多維度篩選：投資帳戶下拉、區間快選（近 1 月／近 3 月／近 6 月／近 1 年／今年／全部）與自訂起訖日期、事件類別膠囊與關鍵字搜尋。
 * 2. 結合帳務引擎重放結果呈現：
 *    - 買入紀錄顯示「未賣出股數」。
 *    - 賣出紀錄顯示「已實現損益」、配對標籤（「FIFO 預設」或「指定批次」）。
 * 3. 刪除前執行 validateLedgerMutation 檢核，若會導致後續現金為負或庫存超賣則阻擋刪除並提示衝突日期與缺口。
 * 4. 刪除已同步日常帳本之投資事件時，開啟原生 <dialog> 連動確認視窗（預設勾選一併刪除日常紀錄），確認後安全執行同步刪除。
 */

import { ref, computed, watch, onMounted, useId } from 'vue';
import {
  getInvestmentAccounts,
  getInvestmentEvents,
  deleteInvestmentEvent,
} from '@/db/investmentDb';
import {
  replayLedger,
  validateLedgerMutation,
  LEDGER_EPSILON,
} from '@/investment/engine/ledgerEngine';
import { deleteSyncedDailyRecord } from '@/investment/utils/dailySync';
import {
  getTodayDateString,
  shiftDateByMonths,
  shiftDateByYears,
} from '@/utils/date';
import {
  getInvestmentEventDisplayLabel,
  type InvestmentAccount,
  type InvestmentEvent,
  type InvestmentEventType,
  type LedgerReplayResult,
  type OpenLot,
  type RealizedTrade,
} from '@/types/investment';

const props = withDefaults(
  defineProps<{
    /** 預設顯示月份（保留向下相容 prop，改版後由區間快選控制） */
    initialMonth?: string;
    /** 預設是否顯示全部時間 */
    initialShowAllTime?: boolean;
  }>(),
  {
    initialMonth: '',
    initialShowAllTime: false,
  },
);

const emit = defineEmits<{
  (e: 'edit', event: InvestmentEvent): void;
}>();

const uid = useId();
const deleteDialogTitleId = `inv-delete-dialog-title-${uid}`;
const deleteDialogRef = ref<HTMLDialogElement | null>(null);

/** 資料與重放結果 */
const accounts = ref<InvestmentAccount[]>([]);
const events = ref<InvestmentEvent[]>([]);
const replayResult = ref<LedgerReplayResult | null>(null);
const isLoading = ref(false);

/** 篩選條件狀態 */
type TransactionFilterType = 'all' | InvestmentEventType | 'ipo' | 'securities_lending' | 'interest';
type QuickRangeKey = 'month' | '3m' | '6m' | '1y' | 'ytd' | 'all';

const QUICK_RANGE_OPTIONS: ReadonlyArray<{ key: QuickRangeKey; label: string }> = [
  { key: 'month', label: '近 1 月' },
  { key: '3m', label: '近 3 月' },
  { key: '6m', label: '近 6 月' },
  { key: '1y', label: '近 1 年' },
  { key: 'ytd', label: '今年' },
  { key: 'all', label: '全部' },
];

const today = getTodayDateString();
const activeQuickRange = ref<QuickRangeKey | 'custom'>(props.initialShowAllTime ? 'all' : 'month');
const startDate = ref<string>(props.initialShowAllTime ? '' : shiftDateByMonths(today, -1));
const endDate = ref<string>(props.initialShowAllTime ? '' : today);
const selectedAccountId = ref<string>('');
const selectedType = ref<TransactionFilterType>('all');
const searchKeyword = ref<string>('');

/** 刪除保護與連動確認彈窗狀態 */
const deleteBlockedError = ref<string>('');
const pendingDeleteEvent = ref<InvestmentEvent | null>(null);
const alsoDeleteSyncedDaily = ref<boolean>(true);
const isDeleting = ref<boolean>(false);

/** 類別膠囊按鈕清單（支援買入／IPO 申購／配息／借券費／存款息篩選） */
const typeCapsules: ReadonlyArray<{ value: TransactionFilterType; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'buy', label: '買入' },
  { value: 'ipo', label: 'IPO 申購' },
  { value: 'sell', label: '賣出' },
  { value: 'deposit', label: '入金' },
  { value: 'withdraw', label: '出金' },
  { value: 'fx_exchange', label: '換匯' },
  { value: 'transfer', label: '轉帳' },
  { value: 'dividend', label: '配息' },
  { value: 'securities_lending', label: '借券費' },
  { value: 'interest', label: '存款息' },
  { value: 'corporate_action', label: '股票分割' },
];

/**
 * 取得所有帳戶與事件之最早與最晚日期邊界
 */
function resolveAllTimeBounds(): { minDate: string; maxDate: string } {
  const nowStr = getTodayDateString();
  const candidates: string[] = [];
  for (const acc of accounts.value) {
    if (acc.initialCapitalDate) candidates.push(acc.initialCapitalDate);
  }
  for (const ev of events.value) {
    if (ev.date) candidates.push(ev.date);
  }
  if (candidates.length === 0) {
    return { minDate: `${nowStr.slice(0, 4)}-01-01`, maxDate: nowStr };
  }
  candidates.sort();
  let maxDate = nowStr;
  for (const ev of events.value) {
    if (ev.date > maxDate) maxDate = ev.date;
  }
  return { minDate: candidates[0], maxDate };
}

/**
 * 套用區間快選（近 1 月 / 近 3 月 / 近 6 月 / 近 1 年 / 今年 / 全部）
 */
function applyQuickRange(range: QuickRangeKey): void {
  activeQuickRange.value = range;
  const nowStr = getTodayDateString();
  if (range === 'month') {
    startDate.value = shiftDateByMonths(nowStr, -1);
    endDate.value = nowStr;
  } else if (range === '3m') {
    startDate.value = shiftDateByMonths(nowStr, -3);
    endDate.value = nowStr;
  } else if (range === '6m') {
    startDate.value = shiftDateByMonths(nowStr, -6);
    endDate.value = nowStr;
  } else if (range === '1y') {
    startDate.value = shiftDateByYears(nowStr, -1);
    endDate.value = nowStr;
  } else if (range === 'ytd') {
    startDate.value = `${nowStr.slice(0, 4)}-01-01`;
    endDate.value = nowStr;
  } else {
    const bounds = resolveAllTimeBounds();
    startDate.value = bounds.minDate;
    endDate.value = bounds.maxDate;
  }
}

/**
 * 處理自訂起訖日期輸入變更
 */
function handleCustomDateChange(): void {
  activeQuickRange.value = 'custom';
}

/** 載入帳戶、事件並執行全時間軸重放 */
async function loadData(): Promise<void> {
  isLoading.value = true;
  try {
    const [accList, evList] = await Promise.all([
      getInvestmentAccounts(),
      getInvestmentEvents(),
    ]);
    accounts.value = accList;
    events.value = evList;
    replayResult.value = replayLedger(accList, evList);
    if (activeQuickRange.value === 'all') {
      const bounds = resolveAllTimeBounds();
      startDate.value = bounds.minDate;
      endDate.value = bounds.maxDate;
    }
  } finally {
    isLoading.value = false;
  }
}

defineExpose({ loadData });

onMounted(async () => {
  await loadData();
});

watch(
  () => props.initialShowAllTime,
  (val) => {
    applyQuickRange(val ? 'all' : 'month');
  },
);

/** 帳戶名稱對照表 */
const accountNameMap = computed<Map<number, string>>(() => {
  const map = new Map<number, string>();
  for (const acc of accounts.value) {
    if (acc.id !== undefined) {
      map.set(acc.id, acc.name);
    }
  }
  return map;
});

/** 各買進批次剩餘未沖銷股數映射（buyEventId -> OpenLot） */
const openLotByBuyId = computed<Map<number, OpenLot>>(() => {
  const map = new Map<number, OpenLot>();
  if (!replayResult.value) return map;
  for (const lot of replayResult.value.openLots) {
    map.set(lot.buyEventId, lot);
  }
  return map;
});

/** 各賣出事件已實現損益映射（sellEventId -> RealizedTrade） */
const realizedTradeBySellId = computed<Map<number, RealizedTrade>>(() => {
  const map = new Map<number, RealizedTrade>();
  if (!replayResult.value) return map;
  for (const trade of replayResult.value.realizedTrades) {
    map.set(trade.sellEventId, trade);
  }
  return map;
});

/** 篩選後的投資事件清單（依日期降冪、ID 降冪呈現） */
const filteredEvents = computed<InvestmentEvent[]>(() => {
  const kw = searchKeyword.value.trim().toLowerCase();
  const targetAccId = selectedAccountId.value ? Number(selectedAccountId.value) : null;

  return events.value
    .filter((ev) => {
      if (activeQuickRange.value !== 'all') {
        if (startDate.value && ev.date < startDate.value) return false;
        if (endDate.value && ev.date > endDate.value) return false;
      }
      if (targetAccId !== null && ev.accountId !== targetAccId && ev.targetAccountId !== targetAccId) {
        return false;
      }
      if (selectedType.value !== 'all') {
        if (selectedType.value === 'ipo') {
          if (!(ev.type === 'buy' && ev.tradeKind === 'ipo')) return false;
        } else if (selectedType.value === 'securities_lending') {
          if (!(ev.type === 'dividend' && ev.incomeCategory === 'securities_lending')) return false;
        } else if (selectedType.value === 'interest') {
          if (!(ev.type === 'dividend' && ev.incomeCategory === 'interest')) return false;
        } else if (ev.type !== selectedType.value) {
          return false;
        }
      }
      if (kw) {
        const accName = accountNameMap.value.get(ev.accountId) ?? '';
        const targetName = ev.targetAccountId ? (accountNameMap.value.get(ev.targetAccountId) ?? '') : '';
        const typeLabel = getInvestmentEventDisplayLabel(ev);
        const haystack = [
          ev.symbol ?? '',
          ev.assetName ?? '',
          ev.note ?? '',
          accName,
          targetName,
          typeLabel,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(kw)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const dateCmp = b.date.localeCompare(a.date);
      if (dateCmp !== 0) return dateCmp;
      return (b.id ?? 0) - (a.id ?? 0);
    });
});

function formatNumber(val: number | undefined, maxDecimals = 4): string {
  if (val === undefined || !Number.isFinite(val)) return '0';
  return val.toLocaleString('zh-TW', { maximumFractionDigits: maxDecimals });
}

/** 取得事件主要金額摘要 */
function getEventSummaryAmount(ev: InvestmentEvent): string {
  if (ev.type === 'buy' || ev.type === 'sell') {
    const gross = (ev.quantity ?? 0) * (ev.unitPrice ?? 0);
    return `${ev.currency} ${formatNumber(gross)}`;
  }
  if (ev.type === 'fx_exchange') {
    return `${ev.fromCurrency} ${formatNumber(ev.fromAmount)} → ${ev.toCurrency} ${formatNumber(ev.toAmount)}`;
  }
  if (ev.type === 'corporate_action') {
    const kindText = ev.actionKind === 'reverse_split' ? '反分割' : '分割';
    return `${kindText} ${ev.ratioNumerator}:${ev.ratioDenominator}`;
  }
  return `${ev.currency} ${formatNumber(ev.amount)}`;
}

/** 開啟原生刪除確認視窗（相容測試環境） */
function openDeleteDialog(): void {
  const el = deleteDialogRef.value;
  if (!el) return;
  if (typeof el.showModal === 'function') {
    if (!el.open) el.showModal();
  } else {
    el.setAttribute('open', '');
  }
}

function closeDeleteDialog(): void {
  const el = deleteDialogRef.value;
  if (!el) return;
  if (typeof el.close === 'function') {
    if (el.open) el.close();
  } else {
    el.removeAttribute('open');
  }
}

/**
 * 點擊刪除按鈕：先以 validateLedgerMutation 驗證刪除後全時間序完整性
 * 若會破壞歷史資金或持股完整性則立即阻擋並提示衝突日期與缺口
 */
function handleRequestDelete(ev: InvestmentEvent): void {
  deleteBlockedError.value = '';
  if (ev.id === undefined) return;

  const validation = validateLedgerMutation(accounts.value, events.value, {
    kind: 'delete_event',
    eventId: ev.id,
  });

  if (!validation.valid) {
    const details = validation.issues
      .map((issue) => {
        const parts = [issue.message];
        if (issue.date && !issue.message.includes(issue.date)) {
          parts.push(`衝突日期：${issue.date}`);
        }
        if (issue.shortage !== undefined) {
          parts.push(`缺口：${formatNumber(issue.shortage)}`);
        }
        return parts.join(' ');
      })
      .join('；');

    deleteBlockedError.value = `無法刪除此紀錄：${details}`;
    return;
  }

  pendingDeleteEvent.value = ev;
  alsoDeleteSyncedDaily.value = true;
  openDeleteDialog();
}

function handleCancelDelete(): void {
  if (isDeleting.value) return;
  closeDeleteDialog();
  pendingDeleteEvent.value = null;
}

function handleDeleteDialogClose(): void {
  const el = deleteDialogRef.value;
  if (el) el.returnValue = '';
  pendingDeleteEvent.value = null;
}

/** 確認刪除投資事件，並依使用者勾選決定是否一併刪除已同步之日常帳本紀錄 */
async function handleConfirmDelete(): Promise<void> {
  const target = pendingDeleteEvent.value;
  if (!target || target.id === undefined || isDeleting.value) return;

  isDeleting.value = true;
  try {
    await deleteInvestmentEvent(target.id);

    if (
      alsoDeleteSyncedDaily.value &&
      target.syncedDailyType &&
      target.syncedDailyRecordId !== undefined
    ) {
      await deleteSyncedDailyRecord(target.syncedDailyType, target.syncedDailyRecordId);
    }

    closeDeleteDialog();
    pendingDeleteEvent.value = null;
    await loadData();
  } finally {
    isDeleting.value = false;
  }
}
</script>

<template>
  <section class="space-y-4">
    <!-- 刪除與跨帳本連動確認彈窗（置於清單前方，使確認按鈕在 DOM 優先被輔助操作匹配） -->
    <dialog
      ref="deleteDialogRef"
      :aria-labelledby="deleteDialogTitleId"
      data-testid="delete-confirm-dialog"
      class="inv-delete-dialog m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl border border-slate-200 bg-white p-0 text-slate-800 shadow-xl"
      @close="handleDeleteDialogClose"
    >
      <div v-if="pendingDeleteEvent" class="p-4 space-y-4">
        <h1 :id="deleteDialogTitleId" class="text-base font-bold text-slate-900">
          確認刪除此筆投資紀錄？
        </h1>
        <p class="text-xs text-slate-600 leading-relaxed">
          即將刪除 {{ pendingDeleteEvent.date }} 的「{{ getInvestmentEventDisplayLabel(pendingDeleteEvent) }}」紀錄，此操作無法復原。
        </p>

        <div
          v-if="pendingDeleteEvent.syncedDailyType && pendingDeleteEvent.syncedDailyRecordId"
          class="rounded-xl border border-amber-200 bg-amber-50 p-3 space-y-2"
        >
          <div class="flex items-start gap-2">
            <input
              :id="`sync-delete-daily-${uid}`"
              v-model="alsoDeleteSyncedDaily"
              type="checkbox"
              data-testid="sync-delete-daily-checkbox"
              class="mt-0.5 h-4 w-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
            />
            <label :for="`sync-delete-daily-${uid}`" class="text-xs font-semibold text-amber-900 cursor-pointer">
              一併刪除已同步的日常帳本{{ pendingDeleteEvent.syncedDailyType === 'expense' ? '支出' : '收入' }}紀錄
            </label>
          </div>
          <p class="text-[11px] text-amber-700">
            若該筆日常紀錄早已手動刪除，系統將安全略過不會阻擋。
          </p>
        </div>

        <div class="flex gap-2">
          <button
            type="button"
            :disabled="isDeleting"
            class="flex-1 rounded-xl border border-slate-300 bg-white py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
            @click="handleCancelDelete"
          >
            取消
          </button>
          <button
            type="button"
            :disabled="isDeleting"
            class="flex-1 rounded-xl bg-rose-600 py-2 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-50"
            @click="handleConfirmDelete"
          >
            {{ isDeleting ? '刪除中...' : '確認刪除' }}
          </button>
        </div>
      </div>
    </dialog>

    <!-- 篩選控制列 -->
    <div class="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs space-y-3">
      <!-- 區間快選按鈕與自訂起訖日期 -->
      <div class="space-y-2">
        <div role="group" aria-label="時間區間快選" class="flex flex-wrap items-center gap-1.5 text-xs">
          <button
            v-for="opt in QUICK_RANGE_OPTIONS"
            :key="opt.key"
            type="button"
            class="px-2.5 py-1 rounded-lg border font-medium transition-colors"
            :class="
              activeQuickRange === opt.key
                ? 'bg-teal-600 text-white border-teal-600'
                : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
            "
            @click="applyQuickRange(opt.key)"
          >
            {{ opt.label }}
          </button>
        </div>

        <div class="flex flex-wrap items-center gap-2 rounded-xl border border-slate-100 bg-slate-50 p-2 text-xs">
          <span class="text-slate-500 font-medium">區間：</span>
          <input
            v-model="startDate"
            type="date"
            aria-label="明細開始日期"
            class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-700 tabular-nums"
            @input="handleCustomDateChange"
            @change="handleCustomDateChange"
          />
          <span class="text-slate-400">至</span>
          <input
            v-model="endDate"
            type="date"
            aria-label="明細結束日期"
            class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-700 tabular-nums"
            @input="handleCustomDateChange"
            @change="handleCustomDateChange"
          />
        </div>
      </div>

      <!-- 帳戶與關鍵字搜尋 -->
      <div role="search" class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div class="space-y-1">
          <label :for="`list-account-${uid}`" class="block text-xs font-semibold text-slate-700">
            帳戶
          </label>
          <select
            :id="`list-account-${uid}`"
            v-model="selectedAccountId"
            name="accountFilter"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          >
            <option value="">全部帳戶</option>
            <option v-for="acc in accounts" :key="acc.id" :value="String(acc.id)">
              {{ acc.name }}
            </option>
          </select>
        </div>

        <div class="space-y-1">
          <label :for="`list-search-${uid}`" class="block text-xs font-semibold text-slate-700">
            搜尋關鍵字
          </label>
          <input
            :id="`list-search-${uid}`"
            v-model="searchKeyword"
            type="search"
            name="searchKeyword"
            placeholder="搜尋代號、名稱、帳戶或備註..."
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
        </div>
      </div>

      <!-- 事件類別膠囊 -->
      <div role="group" aria-label="事件類別篩選" class="flex flex-wrap gap-1.5">
        <button
          v-for="cap in typeCapsules"
          :key="cap.value"
          type="button"
          class="rounded-full px-3 py-1 text-xs font-bold transition-colors"
          :class="
            selectedType === cap.value
              ? 'bg-teal-600 text-white'
              : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
          "
          @click="selectedType = cap.value"
        >
          {{ cap.label }}
        </button>
      </div>
    </div>

    <!-- 刪除保護阻擋提示 -->
    <div
      v-if="deleteBlockedError"
      role="alert"
      data-testid="delete-blocked-alert"
      class="rounded-xl border border-rose-300 bg-rose-50 p-3 text-xs font-semibold text-rose-800 flex items-start justify-between gap-2"
    >
      <span>{{ deleteBlockedError }}</span>
      <button
        type="button"
        class="shrink-0 rounded px-2 py-0.5 text-[11px] bg-rose-100 text-rose-900 hover:bg-rose-200"
        @click="deleteBlockedError = ''"
      >
        關閉
      </button>
    </div>

    <!-- 投資事件明細清單 -->
    <div v-if="isLoading" class="py-8 text-center text-xs text-slate-500">
      正在載入投資明細...
    </div>

    <div
      v-else-if="filteredEvents.length === 0"
      class="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-500"
    >
      目前篩選條件下沒有投資事件紀錄。
    </div>

    <ul v-else class="space-y-2.5">
      <li
        v-for="ev in filteredEvents"
        :key="ev.id"
        :data-event-id="ev.id"
        :data-event-type="ev.type"
        class="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs space-y-2"
      >
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="rounded-md bg-teal-50 border border-teal-200 px-2 py-0.5 text-[11px] font-bold text-teal-800">
                {{ getInvestmentEventDisplayLabel(ev) }}
              </span>
              <span class="text-xs font-semibold text-slate-500">{{ ev.date }}</span>
              <span class="text-xs font-medium text-slate-600">
                {{ accountNameMap.get(ev.accountId) ?? `#${ev.accountId}` }}
              </span>
              <span
                v-if="ev.syncedDailyRecordId"
                class="rounded-full bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-[10px] font-semibold text-indigo-700"
              >
                已同步日常
              </span>
            </div>

            <div class="text-sm font-bold text-slate-900">
              <template v-if="ev.symbol">
                {{ ev.symbol }}
                <span v-if="ev.assetName" class="font-medium text-slate-600">{{ ev.assetName }}</span>
              </template>
              <template v-else-if="ev.type === 'transfer' && ev.targetAccountId">
                轉入至 {{ accountNameMap.get(ev.targetAccountId) ?? `#${ev.targetAccountId}` }}
              </template>
              <template v-else>
                {{ getInvestmentEventDisplayLabel(ev) }}
              </template>
            </div>

            <!-- 買入未賣出股數 -->
            <div v-if="ev.type === 'buy' && ev.id !== undefined" class="text-xs text-slate-600">
              <span>{{ formatNumber(ev.quantity) }} 股 @ {{ ev.currency }} {{ formatNumber(ev.unitPrice) }}</span>
              <span class="mx-1.5">·</span>
              <span class="font-semibold text-teal-700">
                未賣出 {{ formatNumber(openLotByBuyId.get(ev.id)?.remainingQuantity ?? 0, 6) }} 股
              </span>
            </div>

            <!-- 賣出已實現損益與配對標籤 -->
            <div v-else-if="ev.type === 'sell' && ev.id !== undefined" class="flex flex-wrap items-center gap-2 text-xs">
              <span class="text-slate-600">
                {{ formatNumber(ev.quantity) }} 股 @ {{ ev.currency }} {{ formatNumber(ev.unitPrice) }}
              </span>
              <span
                class="rounded-full px-2 py-0.5 text-[11px] font-bold"
                :class="
                  ev.allocationMode === 'manual'
                    ? 'bg-indigo-100 text-indigo-800'
                    : 'bg-slate-100 text-slate-700'
                "
              >
                {{ ev.allocationMode === 'manual' ? '指定批次' : 'FIFO 預設' }}
              </span>
              <span
                v-if="realizedTradeBySellId.get(ev.id)"
                class="font-extrabold"
                :class="
                  realizedTradeBySellId.get(ev.id)!.realizedPnl >= -LEDGER_EPSILON
                    ? 'text-emerald-700'
                    : 'text-rose-600'
                "
              >
                已實現損益：{{ realizedTradeBySellId.get(ev.id)!.realizedPnl >= 0 ? '+' : '' }}{{ ev.currency }}
                {{ formatNumber(realizedTradeBySellId.get(ev.id)!.realizedPnl) }}
              </span>
            </div>

            <p v-if="ev.note" class="text-xs text-slate-500">
              {{ ev.note }}
            </p>
          </div>

          <div class="text-right shrink-0 space-y-2">
            <div class="text-sm font-extrabold text-slate-800">
              {{ getEventSummaryAmount(ev) }}
            </div>
            <div class="flex flex-wrap justify-end gap-1.5">
              <button
                type="button"
                class="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-bold text-slate-700 hover:bg-slate-50"
                @click="emit('edit', ev)"
              >
                編輯
              </button>
              <button
                type="button"
                class="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-bold text-rose-700 hover:bg-rose-100"
                @click="handleRequestDelete(ev)"
              >
                刪除
              </button>
            </div>
          </div>
        </div>
      </li>
    </ul>
  </section>
</template>

<style>
.inv-delete-dialog:modal {
  overscroll-behavior: contain;
}

.inv-delete-dialog::backdrop {
  background: rgba(15, 23, 42, 0.55);
  overflow: hidden;
  overscroll-behavior: contain;
}
</style>
