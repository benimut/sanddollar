<script setup lang="ts">
/**
 * @file InvestmentCorporateActionForm.vue
 * @description 投資公司行動表單元件（僅支援股票分割 split 與股票反分割 reverse_split）
 *
 * 核心規格限制：
 * 1. 本系統公司行動僅支援「股票分割 (split)」與「股票反分割 (reverse_split)」，嚴禁提供任何現金減資選項。
 * 2. 依帳戶、標的代號與生效日期重放持倉，即時預覽調整前股數與調整後理論股數。
 * 3. 反分割（reverse_split）時提供「畸零股退現金額 (amount)」欄位，儲存後由帳務引擎依比例沖減成本並計入現金池。
 */

import { ref, computed, watch, onMounted, useId } from 'vue';
import {
  getInvestmentAccounts,
  getInvestmentEvents,
  addInvestmentEvent,
  updateInvestmentEvent,
} from '@/db/investmentDb';
import {
  replayLedger,
  validateLedgerMutation,
  EVENT_TYPE_PRIORITY,
  LEDGER_EPSILON,
} from '@/investment/engine/ledgerEngine';
import { getTodayDateString } from '@/utils/date';
import type {
  CorporateActionKind,
  InvestmentAccount,
  InvestmentEvent,
  InvestmentFormPreset,
} from '@/types/investment';

const props = withDefaults(
  defineProps<{
    /** 預設選取之投資帳戶 ID */
    initialAccountId?: number;
    /** 跨頁帶入預填設定 */
    preset?: InvestmentFormPreset;
    /** 編輯既有公司行動事件 */
    editEvent?: InvestmentEvent | null;
  }>(),
  {},
);

const emit = defineEmits<{
  (e: 'saved', event: InvestmentEvent): void;
  (e: 'cancel'): void;
}>();

const uid = useId();
const isEditMode = computed(() => Boolean(props.editEvent?.id));

const accounts = ref<InvestmentAccount[]>([]);
const allEvents = ref<InvestmentEvent[]>([]);
const isLoading = ref(false);
const isSubmitting = ref(false);
const submitError = ref('');

/** 表單欄位狀態 */
const accountId = ref<number | ''>('');
const date = ref<string>(getTodayDateString());
const symbol = ref<string>('');
const actionKind = ref<CorporateActionKind>('split');
const ratioNumerator = ref<string>('1');
const ratioDenominator = ref<string>('1');
const cashInLieuAmount = ref<string>('0');
const note = ref<string>('');

/** 初始化欄位 */
function initFromProps(): void {
  const ev = props.editEvent;
  if (ev) {
    accountId.value = ev.accountId;
    date.value = ev.date || getTodayDateString();
    symbol.value = ev.symbol ?? '';
    actionKind.value = ev.actionKind === 'reverse_split' ? 'reverse_split' : 'split';
    ratioNumerator.value = ev.ratioNumerator !== undefined ? String(ev.ratioNumerator) : '1';
    ratioDenominator.value = ev.ratioDenominator !== undefined ? String(ev.ratioDenominator) : '1';
    cashInLieuAmount.value = ev.amount !== undefined ? String(ev.amount) : '0';
    note.value = ev.note ?? '';
    return;
  }

  const p = props.preset;
  if (p?.accountId !== undefined) {
    accountId.value = p.accountId;
  } else if (props.initialAccountId !== undefined) {
    accountId.value = props.initialAccountId;
  }
  date.value = getTodayDateString();
  symbol.value = p?.symbol ?? '';
  actionKind.value = 'split';
  ratioNumerator.value = '4';
  ratioDenominator.value = '1';
  cashInLieuAmount.value = '0';
  note.value = '';
}

/** 載入投資帳戶與所有投資事件 */
async function loadLedgerData(): Promise<void> {
  isLoading.value = true;
  try {
    const [accList, evList] = await Promise.all([
      getInvestmentAccounts(),
      getInvestmentEvents(),
    ]);
    accounts.value = accList;
    allEvents.value = evList;
    if (accountId.value === '' && accList.length > 0 && accList[0].id !== undefined) {
      accountId.value = accList[0].id;
    }
  } finally {
    isLoading.value = false;
  }
}

onMounted(async () => {
  initFromProps();
  await loadLedgerData();
});

watch(
  () => [props.editEvent, props.preset, props.initialAccountId] as const,
  () => {
    initFromProps();
  },
);

/** 查詢截至該生效日前（同日早於公司行動之事件）該帳戶該標的之持倉資訊 */
const holdingBeforeAction = computed<{ quantity: number; currency: string }>(() => {
  const cleanSym = symbol.value.trim();
  if (typeof accountId.value !== 'number' || !cleanSym || !date.value) {
    return { quantity: 0, currency: props.preset?.currency ?? 'TWD' };
  }

  const corpPrio = EVENT_TYPE_PRIORITY.corporate_action;
  const filtered = allEvents.value.filter((ev) => {
    if (isEditMode.value && ev.id === props.editEvent?.id) return false;
    if (ev.date < date.value) return true;
    if (ev.date > date.value) return false;
    return (EVENT_TYPE_PRIORITY[ev.type] ?? 99) < corpPrio;
  });

  const replay = replayLedger(accounts.value, filtered);
  const holding = replay.holdings.find(
    (h) => h.accountId === accountId.value && h.symbol === cleanSym,
  );
  if (holding) {
    return {
      quantity: holding.totalQuantity,
      currency: holding.currency,
    };
  }

  return {
    quantity: 0,
    currency: props.editEvent?.currency ?? props.preset?.currency ?? 'TWD',
  };
});

/** 該帳戶目前持倉代號提示清單 */
const availableSymbolHints = computed<string[]>(() => {
  if (typeof accountId.value !== 'number' || !date.value) return [];
  const filtered = allEvents.value.filter(
    (ev) => ev.date <= date.value && ev.id !== props.editEvent?.id,
  );
  const replay = replayLedger(accounts.value, filtered);
  return replay.holdings
    .filter((h) => h.accountId === accountId.value && h.totalQuantity > LEDGER_EPSILON)
    .map((h) => h.symbol);
});

const numericNumerator = computed(() => {
  const n = Number(ratioNumerator.value);
  return Number.isFinite(n) && n > 0 ? n : 0;
});

const numericDenominator = computed(() => {
  const n = Number(ratioDenominator.value);
  return Number.isFinite(n) && n > 0 ? n : 0;
});

const numericCashInLieu = computed(() => {
  if (actionKind.value !== 'reverse_split') return 0;
  const n = Number(cashInLieuAmount.value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
});

/** 調整後理論股數預覽 */
const previewAdjustedShares = computed<number>(() => {
  if (numericNumerator.value <= 0 || numericDenominator.value <= 0) return 0;
  return holdingBeforeAction.value.quantity * (numericNumerator.value / numericDenominator.value);
});

/** 若反分割且有畸零股退現時之預估整股結果 */
const previewFinalFlooredShares = computed<number>(() => {
  if (actionKind.value === 'reverse_split' && numericCashInLieu.value > 0) {
    return Math.floor(previewAdjustedShares.value + 1e-10);
  }
  return previewAdjustedShares.value;
});

const canSubmit = computed(() => {
  if (isLoading.value || isSubmitting.value) return false;
  if (typeof accountId.value !== 'number' || !date.value || !symbol.value.trim()) return false;
  if (numericNumerator.value <= 0 || numericDenominator.value <= 0) return false;
  if (actionKind.value === 'reverse_split' && Number(cashInLieuAmount.value) < 0) return false;
  return true;
});

function formatShares(val: number): string {
  if (!Number.isFinite(val)) return '0';
  return Number(val.toFixed(6)).toString();
}

/** 儲存公司行動事件 */
async function handleSubmit(): Promise<void> {
  submitError.value = '';
  if (!canSubmit.value) {
    submitError.value = '請確認帳戶、生效日期、標的代號與有效比例皆填寫正確。';
    return;
  }

  const now = Date.now();
  const candidate: InvestmentEvent = {
    ...(isEditMode.value && props.editEvent?.id !== undefined ? { id: props.editEvent.id } : {}),
    accountId: Number(accountId.value),
    date: date.value,
    type: 'corporate_action',
    currency: holdingBeforeAction.value.currency || 'TWD',
    symbol: symbol.value.trim(),
    actionKind: actionKind.value,
    ratioNumerator: numericNumerator.value,
    ratioDenominator: numericDenominator.value,
    ...(actionKind.value === 'reverse_split' && numericCashInLieu.value > 0
      ? { amount: numericCashInLieu.value }
      : {}),
    note: note.value.trim() || undefined,
    createdAt: isEditMode.value && props.editEvent ? props.editEvent.createdAt : now,
    updatedAt: now,
  };

  const validation = validateLedgerMutation(accounts.value, allEvents.value, {
    kind: 'upsert_event',
    event: candidate,
  });

  if (!validation.valid) {
    submitError.value = validation.issues.map((i) => i.message).join('；');
    return;
  }

  isSubmitting.value = true;
  try {
    let savedId: number;
    if (isEditMode.value && props.editEvent?.id !== undefined) {
      const { id, ...changes } = candidate;
      await updateInvestmentEvent(id!, changes);
      savedId = id!;
    } else {
      const { id: _unused, ...payload } = candidate;
      savedId = await addInvestmentEvent(payload);
    }

    const savedEvent: InvestmentEvent = { ...candidate, id: savedId };
    await loadLedgerData();
    emit('saved', savedEvent);
  } catch (err) {
    submitError.value = err instanceof Error ? err.message : '儲存公司行動時發生錯誤';
  } finally {
    isSubmitting.value = false;
  }
}
</script>

<template>
  <form class="space-y-4" @submit.prevent="handleSubmit">
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="space-y-1">
        <label :for="`corp-account-${uid}`" class="block text-xs font-semibold text-slate-700">
          投資帳戶
        </label>
        <select
          :id="`corp-account-${uid}`"
          v-model="accountId"
          name="accountId"
          required
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        >
          <option v-if="accounts.length === 0" value="" disabled>請先建立投資帳戶</option>
          <option v-for="acc in accounts" :key="acc.id" :value="acc.id">
            {{ acc.name }}
          </option>
        </select>
      </div>

      <div class="space-y-1">
        <label :for="`corp-date-${uid}`" class="block text-xs font-semibold text-slate-700">
          生效日期
        </label>
        <input
          :id="`corp-date-${uid}`"
          v-model="date"
          type="date"
          name="date"
          required
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
      </div>
    </div>

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="space-y-1">
        <label :for="`corp-kind-${uid}`" class="block text-xs font-semibold text-slate-700">
          行動類型
        </label>
        <select
          :id="`corp-kind-${uid}`"
          v-model="actionKind"
          name="actionKind"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        >
          <option value="split">股票分割 (Split)</option>
          <option value="reverse_split">股票反分割 (Reverse Split)</option>
        </select>
      </div>

      <div class="space-y-1">
        <label :for="`corp-symbol-${uid}`" class="block text-xs font-semibold text-slate-700">
          標的代號
        </label>
        <input
          :id="`corp-symbol-${uid}`"
          v-model="symbol"
          type="text"
          name="symbol"
          required
          placeholder="例如：2330、AAPL"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
        <div v-if="availableSymbolHints.length > 0" class="flex flex-wrap gap-1 pt-0.5">
          <button
            v-for="sym in availableSymbolHints"
            :key="sym"
            type="button"
            class="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-teal-100 hover:text-teal-800"
            @click="symbol = sym"
          >
            {{ sym }}
          </button>
        </div>
      </div>
    </div>

    <!-- 股數換算比例（新股分子 / 舊股分母） -->
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="space-y-1">
        <label :for="`corp-num-${uid}`" class="block text-xs font-semibold text-slate-700">
          新股比例（分子）
        </label>
        <input
          :id="`corp-num-${uid}`"
          v-model="ratioNumerator"
          type="number"
          step="any"
          min="0"
          name="ratioNumerator"
          required
          placeholder="例如 1 拆 4 填 4"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
      </div>

      <div class="space-y-1">
        <label :for="`corp-den-${uid}`" class="block text-xs font-semibold text-slate-700">
          舊股比例（分母）
        </label>
        <input
          :id="`corp-den-${uid}`"
          v-model="ratioDenominator"
          type="number"
          step="any"
          min="0"
          name="ratioDenominator"
          required
          placeholder="例如 10 合 1 填 10"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
      </div>
    </div>

    <!-- 反分割畸零股退現欄位 -->
    <div v-if="actionKind === 'reverse_split'" class="space-y-1">
      <label :for="`corp-cash-back-${uid}`" class="block text-xs font-semibold text-slate-700">
        畸零股退現金額（{{ holdingBeforeAction.currency }}，無退現填 0）
      </label>
      <input
        :id="`corp-cash-back-${uid}`"
        v-model="cashInLieuAmount"
        type="number"
        step="any"
        min="0"
        name="amount"
        placeholder="輸入畸零股退現金額"
        class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
      />
    </div>

    <!-- 股數調整預覽 -->
    <div class="rounded-xl border border-teal-200 bg-teal-50/70 p-3 text-xs space-y-1">
      <div class="flex items-center justify-between">
        <span class="text-slate-600">調整前持有股數：</span>
        <span class="font-bold text-slate-800">{{ formatShares(holdingBeforeAction.quantity) }} 股</span>
      </div>
      <div class="flex items-center justify-between">
        <span class="text-slate-600">依比例換算理論股數：</span>
        <span class="font-bold text-teal-800">{{ formatShares(previewAdjustedShares) }} 股</span>
      </div>
      <div
        v-if="actionKind === 'reverse_split' && numericCashInLieu > 0"
        class="flex items-center justify-between pt-1 border-t border-teal-200"
      >
        <span class="font-semibold text-slate-700">退現後實際整股股數：</span>
        <span class="font-extrabold text-teal-900">{{ formatShares(previewFinalFlooredShares) }} 股</span>
      </div>
    </div>

    <div class="space-y-1">
      <label :for="`corp-note-${uid}`" class="block text-xs font-semibold text-slate-700">
        備註（選填）
      </label>
      <input
        :id="`corp-note-${uid}`"
        v-model="note"
        type="text"
        name="note"
        placeholder="輸入公司行動備註"
        class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
      />
    </div>

    <p
      v-if="submitError"
      role="alert"
      class="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700"
    >
      {{ submitError }}
    </p>

    <div class="flex gap-2 pt-1">
      <button
        v-if="isEditMode"
        type="button"
        class="flex-1 rounded-xl border border-slate-300 bg-white py-2.5 text-sm font-bold text-slate-700 hover:bg-slate-50"
        @click="emit('cancel')"
      >
        取消
      </button>
      <button
        type="submit"
        :disabled="!canSubmit"
        class="flex-1 rounded-xl bg-teal-600 py-2.5 text-sm font-bold text-white shadow-xs transition-colors hover:bg-teal-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {{ isEditMode ? '儲存更新' : '確認新增公司行動' }}
      </button>
    </div>
  </form>
</template>
