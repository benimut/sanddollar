<script setup lang="ts">
/**
 * @file InvestmentDividendForm.vue
 * @description 投資現金股利／配息記帳表單元件
 *
 * 核心職責：
 * 1. 記錄特定標的或帳戶現金股利（支援原幣配息總額與預扣稅費／手續費扣除，計算實領淨額）。
 * 2. 整合 DailySyncSection，預設關閉，開啟後可將實領淨配息單向同步至日常收入帳本（分類初始為空）。
 * 3. 外幣配息開啟同步或編輯既有已同步外幣配息時，強制填寫並驗證台幣等值（twdEquivalent），確保日常帳本寫入台幣等值。
 * 4. 寫入前執行 validateLedgerMutation 檢核，編輯既有已同步事件時連動更新日常收入紀錄。
 */

import { ref, computed, watch, onMounted, useId } from 'vue';
import { db } from '@/db';
import {
  getInvestmentAccounts,
  getInvestmentEvents,
  getInvestmentSymbols,
  upsertInvestmentSymbol,
  addInvestmentEvent,
  updateInvestmentEvent,
} from '@/db/investmentDb';
import { validateLedgerMutation } from '@/investment/engine/ledgerEngine';
import {
  syncInvestmentEventToDaily,
  updateSyncedDailyRecord,
} from '@/investment/utils/dailySync';
import { getTodayDateString } from '@/utils/date';
import {
  INVESTMENT_CURRENCIES,
  type DailySyncFormState,
  type InvestmentAccount,
  type InvestmentEvent,
  type InvestmentFormPreset,
  type InvestmentIncomeCategory,
  type InvestmentSymbolRecord,
} from '@/types/investment';
import SelectModal, { type SelectItem } from '@/components/SelectModal.vue';
import DailySyncSection from './DailySyncSection.vue';

const props = withDefaults(
  defineProps<{
    /** 預設選取之投資帳戶 ID */
    initialAccountId?: number;
    /** 預設收益事件分類 */
    initialIncomeCategory?: InvestmentIncomeCategory;
    /** 跨頁帶入預填設定 */
    preset?: InvestmentFormPreset;
    /** 編輯既有配息事件 */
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
const managedSymbols = ref<InvestmentSymbolRecord[]>([]);
const isSymbolModalOpen = ref(false);
const isLoading = ref(false);
const isSubmitting = ref(false);
const submitError = ref('');

/** 收益分類切換選項 */
const incomeCategoryOptions: ReadonlyArray<{
  value: InvestmentIncomeCategory;
  label: string;
}> = [
  { value: 'dividend', label: '現金股利／配息' },
  { value: 'securities_lending', label: '借券費' },
  { value: 'interest', label: '存款息' },
];

/** 表單欄位狀態 */
const incomeCategory = ref<InvestmentIncomeCategory>('dividend');
const accountId = ref<number | ''>('');
const date = ref<string>(getTodayDateString());
const currency = ref<string>('TWD');
const symbol = ref<string>('');
const assetName = ref<string>('');
const grossAmount = ref<string>('');
const fee = ref<string>('0');
const twdEquivalent = ref<string>('');
const note = ref<string>('');

/** SelectModal 標的清單選項 */
const symbolModalItems = computed<SelectItem<InvestmentSymbolRecord>[]>(() => {
  const map = new Map<string, InvestmentSymbolRecord>();
  for (const rec of managedSymbols.value) {
    map.set(rec.symbol, rec);
  }
  for (const ev of allEvents.value) {
    const sym = ev.symbol?.trim();
    if (!sym) continue;
    const existing = map.get(sym);
    if (!existing) {
      map.set(sym, { symbol: sym, assetName: ev.assetName?.trim() || undefined, updatedAt: ev.updatedAt });
    } else if (!existing.assetName && ev.assetName?.trim()) {
      map.set(sym, { ...existing, assetName: ev.assetName.trim() });
    }
  }
  return Array.from(map.values()).map((rec) => ({
    name: rec.symbol,
    detail: rec.assetName,
    raw: rec,
  }));
});

function openSymbolModal(): void {
  isSymbolModalOpen.value = true;
}

function handleSelectSymbolItem(item: SelectItem<InvestmentSymbolRecord>): void {
  symbol.value = item.raw?.symbol ?? item.name;
  if (item.raw?.assetName) {
    assetName.value = item.raw.assetName;
  }
  isSymbolModalOpen.value = false;
}

/** 跨帳本同步狀態 */
const dailySyncState = ref<DailySyncFormState>({
  enabled: false,
  category: '',
  incomeSource: '',
});
const isDailySyncValid = ref(true);
const syncedRecordMissing = ref(false);

/** 初始化欄位 */
async function initFromProps(): Promise<void> {
  const ev = props.editEvent;
  if (ev) {
    incomeCategory.value = ev.incomeCategory ?? 'dividend';
    accountId.value = ev.accountId;
    date.value = ev.date || getTodayDateString();
    currency.value = ev.currency || 'TWD';
    symbol.value = ev.symbol ?? '';
    assetName.value = ev.assetName ?? '';
    grossAmount.value = ev.amount !== undefined ? String(ev.amount) : '';
    fee.value = ev.fee !== undefined ? String(ev.fee) : '0';
    twdEquivalent.value = ev.twdEquivalent !== undefined ? String(ev.twdEquivalent) : '';
    note.value = ev.note ?? '';

    if (ev.syncedDailyType === 'income' && ev.syncedDailyRecordId) {
      const inc = await db.incomes.get(ev.syncedDailyRecordId);
      if (inc) {
        dailySyncState.value = {
          enabled: true,
          category: inc.category ?? '',
          incomeSource: inc.source ?? '',
        };
        syncedRecordMissing.value = false;
      } else {
        dailySyncState.value = { enabled: false, category: '', incomeSource: '' };
        syncedRecordMissing.value = true;
      }
    } else {
      dailySyncState.value = { enabled: false, category: '', incomeSource: '' };
      syncedRecordMissing.value = false;
    }
    return;
  }

  const p = props.preset;
  incomeCategory.value = p?.incomeCategory ?? props.initialIncomeCategory ?? 'dividend';
  if (p?.accountId !== undefined) {
    accountId.value = p.accountId;
  } else if (props.initialAccountId !== undefined) {
    accountId.value = props.initialAccountId;
  }
  date.value = getTodayDateString();
  currency.value = p?.currency ?? 'TWD';
  symbol.value = p?.symbol ?? '';
  assetName.value = p?.assetName ?? '';
  grossAmount.value = '';
  fee.value = '0';
  twdEquivalent.value = '';
  note.value = '';
  dailySyncState.value = {
    enabled: false,
    category: '',
    incomeSource: '',
  };
  syncedRecordMissing.value = false;
}

/** 載入帳戶、事件與已管理標的字典資料 */
async function loadLedgerData(): Promise<void> {
  isLoading.value = true;
  try {
    const [accList, evList, symList] = await Promise.all([
      getInvestmentAccounts(),
      getInvestmentEvents(),
      getInvestmentSymbols(),
    ]);
    accounts.value = accList;
    allEvents.value = evList;
    managedSymbols.value = symList;
    if (accountId.value === '' && accList.length > 0 && accList[0].id !== undefined) {
      accountId.value = accList[0].id;
    }
  } finally {
    isLoading.value = false;
  }
}

onMounted(async () => {
  await initFromProps();
  await loadLedgerData();
});

watch(
  () => [props.editEvent, props.preset, props.initialAccountId, props.initialIncomeCategory] as const,
  async () => {
    await initFromProps();
  },
);

const currencyOptions = computed<string[]>(() => {
  const set = new Set<string>(INVESTMENT_CURRENCIES);
  if (currency.value) set.add(currency.value);
  return Array.from(set);
});

const numericGrossAmount = computed(() => {
  const n = Number(grossAmount.value);
  return Number.isFinite(n) && n > 0 ? n : 0;
});

const numericFee = computed(() => {
  const n = Number(fee.value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
});

/** 實領配息淨額 */
const netDividendAmount = computed(() => Math.max(0, numericGrossAmount.value - numericFee.value));

/** 是否為既有已同步之配息事件（即使日常端紀錄已被刪除仍允許檢視與編輯台幣等值） */
const isSyncedEditEvent = computed(
  () => isEditMode.value && Boolean(props.editEvent?.syncedDailyType && props.editEvent?.syncedDailyRecordId),
);

/** 外幣配息開啟同步或編輯既有已同步外幣配息時，強制填寫台幣等值 */
const requiresTwdEquivalent = computed(
  () => currency.value !== 'TWD' && (dailySyncState.value.enabled || isSyncedEditEvent.value),
);

const numericTwdEquivalent = computed(() => {
  const raw = String(twdEquivalent.value ?? '').trim();
  if (raw === '') return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
});

const isTwdEquivalentValid = computed(() => {
  if (!requiresTwdEquivalent.value) return true;
  return Number.isFinite(numericTwdEquivalent.value) && numericTwdEquivalent.value > 0;
});

/** 表單即時檢核錯誤訊息 */
const validationError = computed<string>(() => {
  if (typeof accountId.value !== 'number' || !date.value) {
    return '請確認投資帳戶與配息日期皆已填寫。';
  }
  if (numericGrossAmount.value <= 0) {
    return '請輸入大於 0 的配息金額。';
  }
  if (!isDailySyncValid.value) {
    return '已開啟同步日常帳本，請先完成日常分類與收入來源必填項目。';
  }
  if (!isTwdEquivalentValid.value) {
    return '外幣配息同步日常收入時，必須填寫大於 0 的台幣等值（TWD）。';
  }
  return '';
});

const canSubmit = computed(() => {
  if (isLoading.value || isSubmitting.value) return false;
  return validationError.value === '';
});

function formatMoney(val: number): string {
  if (!Number.isFinite(val)) return '0';
  return val.toLocaleString('zh-TW', { maximumFractionDigits: 4 });
}

/** 儲存配息事件並執行同步寫入／更新 */
async function handleSubmit(): Promise<void> {
  submitError.value = '';
  if (!canSubmit.value) {
    submitError.value = validationError.value || '請確認所有必填欄位皆已正確填寫。';
    return;
  }

  const now = Date.now();
  const resolvedTwdEquivalent = requiresTwdEquivalent.value
    ? numericTwdEquivalent.value
    : undefined;

  const candidate: InvestmentEvent = {
    ...(isEditMode.value && props.editEvent?.id !== undefined ? { id: props.editEvent.id } : {}),
    accountId: Number(accountId.value),
    date: date.value,
    type: 'dividend',
    incomeCategory: incomeCategory.value,
    currency: currency.value,
    symbol: symbol.value.trim() || undefined,
    assetName: assetName.value.trim() || undefined,
    amount: numericGrossAmount.value,
    fee: numericFee.value,
    ...(resolvedTwdEquivalent !== undefined
      ? { twdEquivalent: resolvedTwdEquivalent }
      : isEditMode.value
        ? { twdEquivalent: undefined }
        : {}),
    note: note.value.trim() || undefined,
    syncedDailyType: props.editEvent?.syncedDailyType,
    syncedDailyRecordId: props.editEvent?.syncedDailyRecordId,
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
    const accName = accounts.value.find((a) => a.id === candidate.accountId)?.name ?? '投資帳戶';

    if (isEditMode.value && props.editEvent?.id !== undefined) {
      const { id, ...changes } = candidate;
      await updateInvestmentEvent(id!, changes);

      if (candidate.symbol) {
        await upsertInvestmentSymbol({
          symbol: candidate.symbol,
          assetName: candidate.assetName,
        });
      }

      if (props.editEvent.syncedDailyType && props.editEvent.syncedDailyRecordId) {
        const syncedAmount =
          candidate.currency !== 'TWD'
            ? (candidate.twdEquivalent ?? netDividendAmount.value)
            : netDividendAmount.value;

        await updateSyncedDailyRecord(
          props.editEvent.syncedDailyType,
          props.editEvent.syncedDailyRecordId,
          {
            date: candidate.date,
            amount: syncedAmount,
            category: dailySyncState.value.category || undefined,
            incomeSource: dailySyncState.value.incomeSource || undefined,
            note: candidate.note,
          },
        );
      }

      const savedEvent: InvestmentEvent = { ...candidate, id };
      await loadLedgerData();
      emit('saved', savedEvent);
      return;
    }

    if (dailySyncState.value.enabled) {
      const syncRes = await syncInvestmentEventToDaily(candidate, {
        enabled: true,
        category: dailySyncState.value.category,
        incomeSource: dailySyncState.value.incomeSource,
        accountName: accName,
      });
      if (syncRes) {
        candidate.syncedDailyType = syncRes.syncedDailyType;
        candidate.syncedDailyRecordId = syncRes.syncedDailyRecordId;
      }
    }

    const { id: _unused, ...payload } = candidate;
    const savedId = await addInvestmentEvent(payload);
    if (candidate.symbol) {
      await upsertInvestmentSymbol({
        symbol: candidate.symbol,
        assetName: candidate.assetName,
      });
    }
    const savedEvent: InvestmentEvent = { ...candidate, id: savedId };
    await loadLedgerData();
    emit('saved', savedEvent);
  } catch (err) {
    submitError.value = err instanceof Error ? err.message : '儲存配息紀錄時發生錯誤';
  } finally {
    isSubmitting.value = false;
  }
}
</script>

<template>
  <form class="space-y-4" @submit.prevent="handleSubmit">
    <!-- 收益分類三段切換 -->
    <div class="grid grid-cols-3 gap-1.5 rounded-xl bg-slate-100 p-1">
      <button
        v-for="opt in incomeCategoryOptions"
        :key="opt.value"
        type="button"
        :aria-pressed="incomeCategory === opt.value"
        class="rounded-lg py-2 px-1 text-xs sm:text-sm font-bold transition-colors"
        :class="
          incomeCategory === opt.value
            ? 'bg-teal-600 text-white shadow-xs'
            : 'text-slate-600 hover:text-slate-900'
        "
        @click="incomeCategory = opt.value"
      >
        {{ opt.label }}
      </button>
    </div>

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="space-y-1">
        <label :for="`div-account-${uid}`" class="block text-xs font-semibold text-slate-700">
          投資帳戶
        </label>
        <select
          :id="`div-account-${uid}`"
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
        <label :for="`div-date-${uid}`" class="block text-xs font-semibold text-slate-700">
          配息日期
        </label>
        <input
          :id="`div-date-${uid}`"
          v-model="date"
          type="date"
          name="date"
          required
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
      </div>
    </div>

    <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
      <div class="space-y-1">
        <label :for="`div-currency-${uid}`" class="block text-xs font-semibold text-slate-700">
          配息幣別
        </label>
        <select
          :id="`div-currency-${uid}`"
          v-model="currency"
          name="currency"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        >
          <option v-for="cur in currencyOptions" :key="cur" :value="cur">
            {{ cur }}
          </option>
        </select>
      </div>

      <div class="space-y-1">
        <label :for="`div-symbol-${uid}`" class="block text-xs font-semibold text-slate-700">
          標的代號（選填）
        </label>
        <div class="flex gap-1.5">
          <input
            :id="`div-symbol-${uid}`"
            v-model="symbol"
            type="text"
            name="symbol"
            placeholder="例如：0050、AAPL"
            class="flex-1 min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
          <button
            type="button"
            data-testid="btn-open-dividend-symbol-modal"
            class="shrink-0 rounded-lg border border-teal-200 bg-teal-50 px-2.5 py-2 text-xs font-semibold text-teal-800 hover:bg-teal-100 transition-colors"
            @click="openSymbolModal"
          >
            選擇
          </button>
        </div>
      </div>

      <div class="space-y-1">
        <label :for="`div-asset-name-${uid}`" class="block text-xs font-semibold text-slate-700">
          標的名稱（選填）
        </label>
        <input
          :id="`div-asset-name-${uid}`"
          v-model="assetName"
          type="text"
          name="assetName"
          placeholder="例如：元大台灣50"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
      </div>
    </div>

    <SelectModal
      :is-open="isSymbolModalOpen"
      title="選擇投資標的"
      placeholder="搜尋標的代號或名稱..."
      :items="symbolModalItems"
      @select="handleSelectSymbolItem"
      @close="isSymbolModalOpen = false"
    />

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="space-y-1">
        <label :for="`div-amount-${uid}`" class="block text-xs font-semibold text-slate-700">
          配息金額（稅前總額）
        </label>
        <input
          :id="`div-amount-${uid}`"
          v-model="grossAmount"
          type="number"
          step="any"
          min="0"
          name="amount"
          required
          placeholder="輸入配息總額"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
      </div>

      <div class="space-y-1">
        <label :for="`div-fee-${uid}`" class="block text-xs font-semibold text-slate-700">
          預扣稅費／匯費手續費
        </label>
        <input
          :id="`div-fee-${uid}`"
          v-model="fee"
          type="number"
          step="any"
          min="0"
          name="fee"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
      </div>
    </div>

    <div class="rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs flex items-center justify-between">
      <span class="font-semibold text-emerald-900">實領配息淨額：</span>
      <span class="font-extrabold text-emerald-700">
        {{ currency }} {{ formatMoney(netDividendAmount) }}
      </span>
    </div>

    <!-- 跨帳本同步日常收入 -->
    <DailySyncSection
      v-model="dailySyncState"
      sync-type="income"
      :is-edit-mode="isEditMode"
      :synced-record-missing="syncedRecordMissing"
      @validation-change="isDailySyncValid = $event"
    />

    <!-- 外幣配息同步日常收入時填寫台幣等值 -->
    <div v-if="requiresTwdEquivalent" class="space-y-1">
      <label :for="`div-twd-eq-${uid}`" class="block text-xs font-semibold text-slate-700">
        台幣等值（TWD） <span class="text-rose-600" aria-hidden="true">*</span>
      </label>
      <input
        :id="`div-twd-eq-${uid}`"
        v-model="twdEquivalent"
        type="number"
        step="any"
        min="0"
        name="twdEquivalent"
        required
        placeholder="輸入實際入帳折算新台幣金額"
        class="w-full rounded-lg border bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        :class="!isTwdEquivalentValid ? 'border-rose-400' : 'border-slate-300'"
      />
      <p v-if="!isTwdEquivalentValid" class="text-xs font-medium text-rose-600">
        請填寫大於 0 的台幣等值金額（將以此金額同步寫入日常收入帳本）
      </p>
    </div>

    <div class="space-y-1">
      <label :for="`div-note-${uid}`" class="block text-xs font-semibold text-slate-700">
        備註（選填）
      </label>
      <input
        :id="`div-note-${uid}`"
        v-model="note"
        type="text"
        name="note"
        placeholder="輸入配息備註"
        class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
      />
    </div>

    <p
      v-if="submitError || (requiresTwdEquivalent && !isTwdEquivalentValid)"
      role="alert"
      class="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700"
    >
      {{ submitError || validationError }}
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
        {{ isEditMode ? '儲存更新' : '確認新增配息' }}
      </button>
    </div>
  </form>
</template>
