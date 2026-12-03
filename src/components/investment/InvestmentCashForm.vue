<script setup lang="ts">
/**
 * @file InvestmentCashForm.vue
 * @description 投資資金異動表單元件（入金、出金、帳戶內換匯、跨帳戶同幣別轉帳）
 *
 * 核心職責：
 * 1. 入金（deposit）：鎖定僅支援 TWD 新台幣，整合 DailySyncSection 同步建立日常支出。
 * 2. 出金（withdraw）：支援 TWD 與外幣出金，外幣出金強制填寫台幣等值並即時計算預估餘額與預覽匯兌損益，整合 DailySyncSection 同步建立日常收入；餘額不足時僅作友善提醒不阻擋寫入。
 * 3. 換匯（fx_exchange）：支援 TWD↔外幣與外幣A↔外幣B，支援任意手續費幣別（feeCurrency），外幣換回台幣時即時預覽已實現匯兌損益。
 * 4. 跨帳戶轉帳（transfer）：鎖定同幣別且目標帳戶不可為來源帳戶，手續費計入轉出帳戶扣款；餘額不足時僅顯示負餘額提醒不阻擋寫入。
 * 5. 編輯既有已同步入金／出金事件時，連動呼叫 updateSyncedDailyRecord 更新日常帳本紀錄。
 */

import { ref, computed, watch, onMounted, useId } from 'vue';
import { db } from '@/db';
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
} from '@/types/investment';
import DailySyncSection from './DailySyncSection.vue';

type CashMode = 'deposit' | 'withdraw' | 'fx_exchange' | 'transfer';

const props = withDefaults(
  defineProps<{
    /** 預設選取之投資帳戶 ID */
    initialAccountId?: number;
    /** 預設資金異動模式 */
    initialMode?: CashMode;
    /** 編輯既有事件（有值時進入編輯模式） */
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

/** 表單模式與欄位狀態 */
const mode = ref<CashMode>('deposit');
const accountId = ref<number | ''>('');
const targetAccountId = ref<number | ''>('');
const date = ref<string>(getTodayDateString());
const currency = ref<string>('TWD');
const amount = ref<string>('');
const twdEquivalent = ref<string>('');
const fromCurrency = ref<string>('TWD');
const toCurrency = ref<string>('USD');
const fromAmount = ref<string>('');
const toAmount = ref<string>('');
const fee = ref<string>('0');
const feeCurrency = ref<string>('TWD');
const note = ref<string>('');

/** 跨帳本同步狀態（預設關閉，分類必為空字串） */
const dailySyncState = ref<DailySyncFormState>({
  enabled: false,
  targetDailyType: 'income',
  category: '',
  paymentMethod: '',
  incomeSource: '',
  merchant: '',
});
const isDailySyncValid = ref(true);
const syncedRecordMissing = ref(false);

/** 出金模式下目前實際採用之日常同步目標類型（入金固定為支出，出金預設為收入，可切換為日常支出） */
const effectiveWithdrawSyncType = computed<'income' | 'expense'>(() =>
  dailySyncState.value.targetDailyType === 'expense' ? 'expense' : 'income',
);

/** 依 props 初始化表單 */
async function initFromProps(): Promise<void> {
  const ev = props.editEvent;
  if (ev) {
    if (
      ev.type === 'deposit' ||
      ev.type === 'withdraw' ||
      ev.type === 'fx_exchange' ||
      ev.type === 'transfer'
    ) {
      mode.value = ev.type;
    }
    accountId.value = ev.accountId;
    targetAccountId.value = ev.targetAccountId ?? '';
    date.value = ev.date || getTodayDateString();
    currency.value = ev.type === 'deposit' ? 'TWD' : ev.currency || 'TWD';
    amount.value = ev.amount !== undefined ? String(ev.amount) : '';
    twdEquivalent.value = ev.twdEquivalent !== undefined ? String(ev.twdEquivalent) : '';
    fromCurrency.value = ev.fromCurrency ?? 'TWD';
    toCurrency.value = ev.toCurrency ?? 'USD';
    fromAmount.value = ev.fromAmount !== undefined ? String(ev.fromAmount) : '';
    toAmount.value = ev.toAmount !== undefined ? String(ev.toAmount) : '';
    fee.value = ev.fee !== undefined ? String(ev.fee) : '0';
    // 出金與跨帳戶轉帳手續費幣別一律對齊交易幣別，僅換匯保留獨立手續費幣別
    feeCurrency.value =
      ev.type === 'fx_exchange' ? (ev.feeCurrency ?? (ev.fromCurrency ?? 'TWD')) : currency.value;
    note.value = ev.note ?? '';

    // 若原本已同步至日常帳本，讀取既有關聯資料供編輯連動更新
    if (ev.syncedDailyType && ev.syncedDailyRecordId) {
      if (ev.syncedDailyType === 'expense') {
        const exp = await db.expenses.get(ev.syncedDailyRecordId);
        if (exp) {
          dailySyncState.value = {
            enabled: true,
            targetDailyType: 'expense',
            category: exp.items?.[0]?.category ?? '',
            paymentMethod: exp.paymentMethod ?? '',
            incomeSource: '',
            merchant: exp.merchant ?? '',
          };
          syncedRecordMissing.value = false;
        } else {
          dailySyncState.value = {
            enabled: false,
            targetDailyType: 'expense',
            category: '',
            paymentMethod: '',
            incomeSource: '',
            merchant: '',
          };
          syncedRecordMissing.value = true;
        }
      } else {
        const inc = await db.incomes.get(ev.syncedDailyRecordId);
        if (inc) {
          dailySyncState.value = {
            enabled: true,
            targetDailyType: 'income',
            category: inc.category ?? '',
            paymentMethod: '',
            incomeSource: inc.source ?? '',
            merchant: '',
          };
          syncedRecordMissing.value = false;
        } else {
          dailySyncState.value = {
            enabled: false,
            targetDailyType: 'income',
            category: '',
            paymentMethod: '',
            incomeSource: '',
            merchant: '',
          };
          syncedRecordMissing.value = true;
        }
      }
    } else {
      dailySyncState.value = {
        enabled: false,
        targetDailyType: 'income',
        category: '',
        paymentMethod: '',
        incomeSource: '',
        merchant: '',
      };
      syncedRecordMissing.value = false;
    }
    return;
  }

  mode.value = props.initialMode ?? 'deposit';
  if (props.initialAccountId !== undefined) {
    accountId.value = props.initialAccountId;
  }
  targetAccountId.value = '';
  date.value = getTodayDateString();
  currency.value = 'TWD';
  amount.value = '';
  twdEquivalent.value = '';
  fromCurrency.value = 'TWD';
  toCurrency.value = 'USD';
  fromAmount.value = '';
  toAmount.value = '';
  fee.value = '0';
  feeCurrency.value = mode.value === 'fx_exchange' ? fromCurrency.value : currency.value;
  note.value = '';
  dailySyncState.value = {
    enabled: false,
    targetDailyType: 'income',
    category: '',
    paymentMethod: '',
    incomeSource: '',
    merchant: '',
  };
  syncedRecordMissing.value = false;
}

/** 載入帳戶與事件資料 */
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
  await initFromProps();
  await loadLedgerData();
});

watch(
  () => [props.editEvent, props.initialAccountId, props.initialMode] as const,
  async () => {
    await initFromProps();
  },
);

/** 切換子模式時重置同步與幣別鎖定狀態 */
function switchMode(nextMode: CashMode): void {
  if (isEditMode.value) return;
  mode.value = nextMode;
  submitError.value = '';
  if (nextMode === 'deposit') {
    currency.value = 'TWD';
  }
  if (nextMode === 'fx_exchange') {
    feeCurrency.value = fromCurrency.value;
  } else {
    feeCurrency.value = currency.value;
  }
  dailySyncState.value = {
    enabled: false,
    targetDailyType: 'income',
    category: '',
    paymentMethod: '',
    incomeSource: '',
    merchant: '',
  };
}

/** 切換出金同步至日常帳本之目標類型（日常收入／日常支出），編輯模式下鎖定不可切換 */
function switchWithdrawDailyType(nextType: 'income' | 'expense'): void {
  if (isEditMode.value || effectiveWithdrawSyncType.value === nextType) return;
  dailySyncState.value = {
    ...dailySyncState.value,
    targetDailyType: nextType,
    category: '',
    paymentMethod: '',
    incomeSource: '',
  };
}

/** 支援之多幣別選項清單 */
const availableCurrencies = computed<string[]>(() => {
  const set = new Set<string>(INVESTMENT_CURRENCIES);
  for (const ev of allEvents.value) {
    if (ev.currency) set.add(ev.currency);
    if (ev.fromCurrency) set.add(ev.fromCurrency);
    if (ev.toCurrency) set.add(ev.toCurrency);
  }
  return Array.from(set);
});

/** 跨帳戶轉帳可選目標帳戶（嚴格排除來源帳戶本身） */
const transferableTargetAccounts = computed<InvestmentAccount[]>(() =>
  accounts.value.filter((acc) => acc.id !== undefined && acc.id !== accountId.value),
);

/** 切換來源帳戶時若目標帳戶與其衝突則清空 */
watch(accountId, (newId) => {
  if (targetAccountId.value === newId) {
    targetAccountId.value = '';
  }
});

/** 切換交易幣別時，於入金、出金與轉帳模式下同步更新手續費幣別與交易幣別相同 */
watch(currency, (next) => {
  if (mode.value === 'deposit' || mode.value === 'withdraw' || mode.value === 'transfer') {
    feeCurrency.value = next;
  }
});

/** 切換換匯來源幣別時預設將手續費幣別對齊（使用者仍可手動修改） */
watch(fromCurrency, (newCur) => {
  if (!isEditMode.value && mode.value === 'fx_exchange') {
    feeCurrency.value = newCur;
  }
});

/** 計算目標日期下來源帳戶各幣別現金池狀態 */
const cashPoolsAsOfDate = computed(() => {
  if (typeof accountId.value !== 'number' || !date.value) return {};
  const targetPrio = EVENT_TYPE_PRIORITY[mode.value];
  const filtered = allEvents.value.filter((ev) => {
    if (isEditMode.value && ev.id === props.editEvent?.id) return false;
    if (ev.date < date.value) return true;
    if (ev.date > date.value) return false;
    return (EVENT_TYPE_PRIORITY[ev.type] ?? 99) < targetPrio;
  });

  const replay = replayLedger(accounts.value, filtered);
  return replay.accountStates[accountId.value]?.cashPools ?? {};
});

/** 取得指定幣別目前可用餘額 */
function getPoolBalance(cur: string): number {
  return cashPoolsAsOfDate.value[cur]?.balance ?? 0;
}

/** 取得指定幣別目前有效均匯 */
function getPoolEffectiveRate(cur: string): number {
  if (cur === 'TWD') return 1;
  const pool = cashPoolsAsOfDate.value[cur];
  if (!pool) return 0;
  return pool.balance > LEDGER_EPSILON && pool.avgRate > 0 ? pool.avgRate : pool.lastKnownAvgRate;
}

const numericAmount = computed(() => {
  const n = Number(amount.value);
  return Number.isFinite(n) && n > 0 ? n : 0;
});

const numericTwdEquivalent = computed(() => {
  const n = Number(twdEquivalent.value);
  return Number.isFinite(n) ? n : NaN;
});

const numericFromAmount = computed(() => {
  const n = Number(fromAmount.value);
  return Number.isFinite(n) && n > 0 ? n : 0;
});

const numericToAmount = computed(() => {
  const n = Number(toAmount.value);
  return Number.isFinite(n) && n > 0 ? n : 0;
});

const numericFee = computed(() => {
  const n = Number(fee.value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
});

/** 即時預估已實現匯兌損益（外幣換回台幣或外幣出金時顯示） */
const fxPreviewInfo = computed<{
  show: boolean;
  costBasisTwd: number;
  proceedsTwd: number;
  realizedPnl: number;
} | null>(() => {
  if (mode.value === 'fx_exchange' && fromCurrency.value !== 'TWD' && toCurrency.value === 'TWD') {
    if (numericFromAmount.value <= 0 || numericToAmount.value <= 0) return null;
    const avgRate = getPoolEffectiveRate(fromCurrency.value);
    const deductQty =
      feeCurrency.value === fromCurrency.value
        ? numericFromAmount.value + numericFee.value
        : numericFromAmount.value;
    const costBasisTwd = deductQty * avgRate;
    const proceedsTwd =
      feeCurrency.value === 'TWD' ? numericToAmount.value - numericFee.value : numericToAmount.value;
    return {
      show: true,
      costBasisTwd,
      proceedsTwd,
      realizedPnl: proceedsTwd - costBasisTwd,
    };
  }

  if (mode.value === 'withdraw' && currency.value !== 'TWD') {
    if (numericAmount.value <= 0 || !Number.isFinite(numericTwdEquivalent.value)) return null;
    const avgRate = getPoolEffectiveRate(currency.value);
    const costBasisTwd = numericAmount.value * avgRate;
    const proceedsTwd = numericTwdEquivalent.value;
    return {
      show: true,
      costBasisTwd,
      proceedsTwd,
      realizedPnl: proceedsTwd - costBasisTwd,
    };
  }

  return null;
});

/** 欄位格式與必要條件檢核錯誤訊息（允許現金池產生負餘額，不因餘額不足阻擋送出） */
const validationError = computed<string>(() => {
  if (typeof accountId.value !== 'number') return '請選擇投資帳戶';
  if (!date.value) return '請選擇交易日期';

  if (mode.value === 'deposit') {
    if (numericAmount.value <= 0) return '請輸入大於 0 的入金金額';
  } else if (mode.value === 'withdraw') {
    if (numericAmount.value <= 0) return '請輸入大於 0 的出金金額';
    if (currency.value !== 'TWD') {
      if (
        String(twdEquivalent.value ?? '').trim() === '' ||
        !Number.isFinite(numericTwdEquivalent.value) ||
        numericTwdEquivalent.value <= 0
      ) {
        return '外幣出金必須填寫大於 0 的台幣等值金額';
      }
    }
  } else if (mode.value === 'fx_exchange') {
    if (fromCurrency.value === toCurrency.value) {
      return '來源幣別與目標幣別不可相同';
    }
    if (numericFromAmount.value <= 0 || numericToAmount.value <= 0) {
      return '來源金額與目標金額皆必須大於 0';
    }
  } else if (mode.value === 'transfer') {
    if (typeof targetAccountId.value !== 'number' || targetAccountId.value === accountId.value) {
      return '請選擇不同於來源帳戶的目標帳戶';
    }
    if (numericAmount.value <= 0) return '請輸入大於 0 的轉帳金額';
  }

  if ((mode.value === 'deposit' || mode.value === 'withdraw') && !isDailySyncValid.value) {
    return '已開啟同步日常帳本，請先完成日常分類與支付方式／收入來源必填項目';
  }

  return '';
});

/**
 * 格式化單一幣別負餘額非阻斷提醒訊息
 */
function formatNegativePoolWarning(
  cur: string,
  actionLabel: string,
  avail: number,
  need: number,
): string {
  const estimated = avail - need;
  const shortage = need - Math.max(0, avail);
  return `提醒：本次${actionLabel}後 ${cur} 預估餘額為 ${formatMoney(estimated)}（負餘額，缺口 ${formatMoney(shortage)}），仍可直接儲存記帳。`;
}

/** 非阻斷負餘額提醒訊息（僅提示，不鎖定儲存／送出按鈕） */
const cashNegativeWarning = computed<string>(() => {
  if (typeof accountId.value !== 'number' || !date.value) return '';

  if (mode.value === 'withdraw') {
    if (numericAmount.value <= 0) return '';
    const need = numericAmount.value + numericFee.value;
    const avail = getPoolBalance(currency.value);
    if (avail - need < -LEDGER_EPSILON) {
      return formatNegativePoolWarning(currency.value, '出金', avail, need);
    }
    return '';
  }

  if (mode.value === 'fx_exchange') {
    if (numericFromAmount.value <= 0) return '';
    const effectiveFeeCur = feeCurrency.value || fromCurrency.value;
    const availFrom = getPoolBalance(fromCurrency.value);
    const needFrom =
      effectiveFeeCur === fromCurrency.value
        ? numericFromAmount.value + numericFee.value
        : numericFromAmount.value;
    if (availFrom - needFrom < -LEDGER_EPSILON) {
      return formatNegativePoolWarning(fromCurrency.value, '換匯', availFrom, needFrom);
    }
    if (
      numericFee.value > 0 &&
      effectiveFeeCur !== fromCurrency.value &&
      effectiveFeeCur !== toCurrency.value
    ) {
      const availFee = getPoolBalance(effectiveFeeCur);
      if (availFee - numericFee.value < -LEDGER_EPSILON) {
        return formatNegativePoolWarning(effectiveFeeCur, '換匯手續費扣款', availFee, numericFee.value);
      }
    }
    if (
      numericFee.value > 0 &&
      effectiveFeeCur === toCurrency.value &&
      numericToAmount.value < numericFee.value
    ) {
      const availTo = getPoolBalance(toCurrency.value);
      const netNeed = numericFee.value - numericToAmount.value;
      if (availTo - netNeed < -LEDGER_EPSILON) {
        return formatNegativePoolWarning(toCurrency.value, '換匯手續費扣款', availTo, netNeed);
      }
    }
    return '';
  }

  if (mode.value === 'transfer') {
    if (numericAmount.value <= 0) return '';
    const avail = getPoolBalance(currency.value);
    const need = numericAmount.value + numericFee.value;
    if (avail - need < -LEDGER_EPSILON) {
      return formatNegativePoolWarning(currency.value, '轉帳', avail, need);
    }
  }

  return '';
});

/** 是否允許點選儲存（僅在載入中、送出中或欄位格式未完整時鎖定，不再因現金負餘額鎖定） */
const isFormBlocked = computed<boolean>(() => {
  if (isLoading.value || isSubmitting.value) return true;
  return validationError.value !== '';
});

/** 取得帳戶名稱 */
function resolveAccountName(id: number): string {
  return accounts.value.find((a) => a.id === id)?.name ?? '投資帳戶';
}

/** 組合試算與寫入用投資事件 */
function buildCandidateEvent(now: number): InvestmentEvent {
  const baseCommon = {
    ...(isEditMode.value && props.editEvent?.id !== undefined ? { id: props.editEvent.id } : {}),
    accountId: Number(accountId.value),
    date: date.value,
    note: note.value.trim() || undefined,
    syncedDailyType: props.editEvent?.syncedDailyType,
    syncedDailyRecordId: props.editEvent?.syncedDailyRecordId,
    createdAt: isEditMode.value && props.editEvent ? props.editEvent.createdAt : now,
    updatedAt: now,
  };

  if (mode.value === 'deposit') {
    return {
      ...baseCommon,
      type: 'deposit',
      currency: 'TWD',
      amount: numericAmount.value,
    };
  }

  if (mode.value === 'withdraw') {
    return {
      ...baseCommon,
      type: 'withdraw',
      currency: currency.value,
      amount: numericAmount.value,
      ...(currency.value !== 'TWD' ? { twdEquivalent: numericTwdEquivalent.value } : {}),
      fee: numericFee.value,
      feeCurrency: currency.value,
    };
  }

  if (mode.value === 'fx_exchange') {
    return {
      ...baseCommon,
      type: 'fx_exchange',
      currency: toCurrency.value === 'TWD' ? fromCurrency.value : toCurrency.value,
      fromCurrency: fromCurrency.value,
      fromAmount: numericFromAmount.value,
      toCurrency: toCurrency.value,
      toAmount: numericToAmount.value,
      fee: numericFee.value,
      feeCurrency: feeCurrency.value || fromCurrency.value,
    };
  }

  return {
    ...baseCommon,
    type: 'transfer',
    currency: currency.value,
    targetAccountId: Number(targetAccountId.value),
    amount: numericAmount.value,
    fee: numericFee.value,
    feeCurrency: currency.value,
  };
}

/** 格式化金額 */
function formatMoney(val: number): string {
  if (!Number.isFinite(val)) return '0';
  return val.toLocaleString('zh-TW', { maximumFractionDigits: 4 });
}

/** 儲存資金異動事件（含跨帳本同步與全時間軸防呆） */
async function handleSubmit(): Promise<void> {
  submitError.value = '';
  if (isFormBlocked.value) {
    submitError.value = validationError.value;
    return;
  }

  const now = Date.now();
  const candidate = buildCandidateEvent(now);

  // 寫入前先執行全時間序防呆試算檢核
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
    const accName = resolveAccountName(candidate.accountId);

    if (isEditMode.value && props.editEvent?.id !== undefined) {
      // 編輯模式：先更新投資事件，若原本有同步日常紀錄則一併更新
      const { id, ...changes } = candidate;
      await updateInvestmentEvent(id!, changes);

      if (props.editEvent.syncedDailyType && props.editEvent.syncedDailyRecordId) {
        const syncedAmount =
          candidate.type === 'withdraw' && candidate.currency !== 'TWD'
            ? (candidate.twdEquivalent ?? candidate.amount ?? 0)
            : (candidate.amount ?? 0);
        const editWithdrawMerchant =
          props.editEvent.syncedDailyType === 'expense' && candidate.type === 'withdraw'
            ? (dailySyncState.value.merchant?.trim() || accName)
            : undefined;

        await updateSyncedDailyRecord(
          props.editEvent.syncedDailyType,
          props.editEvent.syncedDailyRecordId,
          {
            date: candidate.date,
            amount: syncedAmount,
            category: dailySyncState.value.category || undefined,
            paymentMethod: dailySyncState.value.paymentMethod,
            incomeSource: dailySyncState.value.incomeSource,
            ...(editWithdrawMerchant !== undefined ? { merchant: editWithdrawMerchant } : {}),
            accountName: accName,
            note: candidate.note,
          },
        );
      }

      const savedEvent: InvestmentEvent = { ...candidate, id };
      await loadLedgerData();
      emit('saved', savedEvent);
      return;
    }

    // 新增模式：若有開啟同步日常帳本，先寫入日常帳本取得關聯 ID 再寫入投資事件
    if ((mode.value === 'deposit' || mode.value === 'withdraw') && dailySyncState.value.enabled) {
      const targetDailyType = mode.value === 'withdraw' ? effectiveWithdrawSyncType.value : 'expense';
      const syncRes = await syncInvestmentEventToDaily(candidate, {
        enabled: true,
        targetDailyType,
        category: dailySyncState.value.category,
        paymentMethod: dailySyncState.value.paymentMethod,
        incomeSource: dailySyncState.value.incomeSource,
        merchant: dailySyncState.value.merchant,
        accountName: accName,
      });

      if (syncRes) {
        candidate.syncedDailyType = syncRes.syncedDailyType;
        candidate.syncedDailyRecordId = syncRes.syncedDailyRecordId;
      }
    }

    const { id: _unused, ...payload } = candidate;
    const savedId = await addInvestmentEvent(payload);
    const savedEvent: InvestmentEvent = { ...candidate, id: savedId };
    await loadLedgerData();
    emit('saved', savedEvent);
  } catch (err) {
    submitError.value = err instanceof Error ? err.message : '儲存資金異動時發生錯誤';
  } finally {
    isSubmitting.value = false;
  }
}
</script>

<template>
  <form class="space-y-4" @submit.prevent="handleSubmit">
    <!-- 四種資金異動子模式切換 -->
    <div class="grid grid-cols-4 gap-1.5 rounded-xl bg-slate-100 p-1">
      <button
        type="button"
        :disabled="isEditMode && mode !== 'deposit'"
        class="rounded-lg py-1.5 text-xs font-bold transition-colors disabled:opacity-40"
        :class="mode === 'deposit' ? 'bg-teal-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'"
        @click="switchMode('deposit')"
      >
        入金
      </button>
      <button
        type="button"
        :disabled="isEditMode && mode !== 'withdraw'"
        class="rounded-lg py-1.5 text-xs font-bold transition-colors disabled:opacity-40"
        :class="mode === 'withdraw' ? 'bg-teal-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'"
        @click="switchMode('withdraw')"
      >
        出金
      </button>
      <button
        type="button"
        :disabled="isEditMode && mode !== 'fx_exchange'"
        class="rounded-lg py-1.5 text-xs font-bold transition-colors disabled:opacity-40"
        :class="mode === 'fx_exchange' ? 'bg-teal-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'"
        @click="switchMode('fx_exchange')"
      >
        換匯
      </button>
      <button
        type="button"
        :disabled="isEditMode && mode !== 'transfer'"
        class="rounded-lg py-1.5 text-xs font-bold transition-colors disabled:opacity-40"
        :class="mode === 'transfer' ? 'bg-teal-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'"
        @click="switchMode('transfer')"
      >
        轉帳
      </button>
    </div>

    <!-- 帳戶與日期 -->
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="space-y-1">
        <label :for="`cash-account-${uid}`" class="block text-xs font-semibold text-slate-700">
          {{ mode === 'transfer' ? '來源帳戶' : '投資帳戶' }}
        </label>
        <select
          :id="`cash-account-${uid}`"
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
        <label :for="`cash-date-${uid}`" class="block text-xs font-semibold text-slate-700">
          異動日期
        </label>
        <input
          :id="`cash-date-${uid}`"
          v-model="date"
          type="date"
          name="date"
          required
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
      </div>
    </div>

    <!-- 模式 1 & 2：入金 / 出金 -->
    <template v-if="mode === 'deposit' || mode === 'withdraw'">
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="space-y-1">
          <label :for="`cash-currency-${uid}`" class="block text-xs font-semibold text-slate-700">
            幣別
          </label>
          <select
            v-if="mode === 'deposit'"
            :id="`cash-currency-${uid}`"
            v-model="currency"
            name="currency"
            class="w-full rounded-lg border border-slate-300 bg-slate-100 px-3 py-2 text-sm font-semibold text-slate-800"
          >
            <option value="TWD">TWD</option>
          </select>
          <select
            v-else
            :id="`cash-currency-${uid}`"
            v-model="currency"
            name="currency"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          >
            <option v-for="cur in availableCurrencies" :key="cur" :value="cur">
              {{ cur }}
            </option>
          </select>
          <p v-if="mode === 'deposit'" class="text-[11px] text-slate-500">
            入金僅支援新台幣 (TWD)，外幣資金請由帳戶內換匯取得。
          </p>
          <p v-else class="text-[11px] text-slate-500">
            可用餘額：{{ currency }} {{ formatMoney(getPoolBalance(currency)) }}
          </p>
        </div>

        <div class="space-y-1">
          <label :for="`cash-amount-${uid}`" class="block text-xs font-semibold text-slate-700">
            {{ mode === 'deposit' ? '入金金額' : '出金金額' }}（{{ currency }}）
          </label>
          <input
            :id="`cash-amount-${uid}`"
            v-model="amount"
            type="number"
            step="any"
            min="0"
            name="amount"
            required
            placeholder="輸入金額"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
        </div>
      </div>

      <!-- 出金外幣台幣等值與手續費 -->
      <div v-if="mode === 'withdraw'" class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div v-if="currency !== 'TWD'" class="space-y-1">
          <label :for="`cash-twd-eq-${uid}`" class="block text-xs font-semibold text-slate-700">
            台幣等值金額 (TWD) <span class="text-rose-600">*</span>
          </label>
          <input
            :id="`cash-twd-eq-${uid}`"
            v-model="twdEquivalent"
            type="number"
            step="any"
            min="0"
            name="twdEquivalent"
            required
            placeholder="輸入實際折算新台幣金額"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
        </div>

        <div class="space-y-1">
          <label :for="`cash-withdraw-fee-${uid}`" class="block text-xs font-semibold text-slate-700">
            手續費（{{ currency }}）
          </label>
          <input
            :id="`cash-withdraw-fee-${uid}`"
            v-model="fee"
            type="number"
            step="any"
            min="0"
            name="fee"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
        </div>
      </div>

      <!-- 出金同步目標切換（日常收入 vs 日常支出，編輯模式鎖定不可切換） -->
      <div
        v-if="mode === 'withdraw' && dailySyncState.enabled"
        class="rounded-xl border border-slate-200 bg-white p-2.5 space-y-1.5"
      >
        <div class="text-xs font-semibold text-slate-700">
          同步日常帳本類型
        </div>
        <div class="grid grid-cols-2 gap-1.5 rounded-lg bg-slate-100 p-1">
          <label
            class="flex items-center justify-center gap-1.5 rounded-md py-1.5 px-2 text-xs font-bold transition-colors cursor-pointer select-none"
            :class="[
              effectiveWithdrawSyncType === 'income'
                ? 'bg-teal-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900',
              isEditMode ? 'opacity-60 cursor-not-allowed' : '',
            ]"
          >
            <input
              type="radio"
              :name="`withdraw-daily-type-${uid}`"
              value="income"
              :checked="effectiveWithdrawSyncType === 'income'"
              :disabled="isEditMode"
              class="sr-only"
              @change="switchWithdrawDailyType('income')"
            />
            <span>日常收入</span>
          </label>
          <label
            class="flex items-center justify-center gap-1.5 rounded-md py-1.5 px-2 text-xs font-bold transition-colors cursor-pointer select-none"
            :class="[
              effectiveWithdrawSyncType === 'expense'
                ? 'bg-teal-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900',
              isEditMode ? 'opacity-60 cursor-not-allowed' : '',
            ]"
          >
            <input
              type="radio"
              :name="`withdraw-daily-type-${uid}`"
              value="expense"
              :checked="effectiveWithdrawSyncType === 'expense'"
              :disabled="isEditMode"
              class="sr-only"
              @change="switchWithdrawDailyType('expense')"
            />
            <span>日常支出（消費）</span>
          </label>
        </div>
      </div>

      <!-- 跨帳本單向同步設定 -->
      <DailySyncSection
        v-model="dailySyncState"
        :sync-type="mode === 'deposit' ? 'expense' : effectiveWithdrawSyncType"
        :sync-hint-text="mode === 'withdraw' ? (effectiveWithdrawSyncType === 'expense' ? '出金記為消費' : '入帳記為收入') : '入金記為支出'"
        :allow-merchant-input="mode === 'withdraw' && effectiveWithdrawSyncType === 'expense'"
        :is-edit-mode="isEditMode"
        :synced-record-missing="syncedRecordMissing"
        @validation-change="isDailySyncValid = $event"
      />
    </template>

    <!-- 模式 3：帳戶內換匯 -->
    <template v-else-if="mode === 'fx_exchange'">
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="space-y-1">
          <label :for="`fx-from-cur-${uid}`" class="block text-xs font-semibold text-slate-700">
            來源幣別（賣出）
          </label>
          <select
            :id="`fx-from-cur-${uid}`"
            v-model="fromCurrency"
            name="fromCurrency"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          >
            <option v-for="cur in availableCurrencies" :key="cur" :value="cur">
              {{ cur }}
            </option>
          </select>
          <p class="text-[11px] text-slate-500">
            可用餘額：{{ fromCurrency }} {{ formatMoney(getPoolBalance(fromCurrency)) }}
          </p>
        </div>

        <div class="space-y-1">
          <label :for="`fx-to-cur-${uid}`" class="block text-xs font-semibold text-slate-700">
            目標幣別（買入）
          </label>
          <select
            :id="`fx-to-cur-${uid}`"
            v-model="toCurrency"
            name="toCurrency"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          >
            <option v-for="cur in availableCurrencies" :key="cur" :value="cur">
              {{ cur }}
            </option>
          </select>
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="space-y-1">
          <label :for="`fx-from-amt-${uid}`" class="block text-xs font-semibold text-slate-700">
            來源金額（{{ fromCurrency }}）
          </label>
          <input
            :id="`fx-from-amt-${uid}`"
            v-model="fromAmount"
            type="number"
            step="any"
            min="0"
            name="fromAmount"
            required
            placeholder="輸入換出金額"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
        </div>

        <div class="space-y-1">
          <label :for="`fx-to-amt-${uid}`" class="block text-xs font-semibold text-slate-700">
            目標金額（{{ toCurrency }}）
          </label>
          <input
            :id="`fx-to-amt-${uid}`"
            v-model="toAmount"
            type="number"
            step="any"
            min="0"
            name="toAmount"
            required
            placeholder="輸入換入金額"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="space-y-1">
          <label :for="`fx-fee-${uid}`" class="block text-xs font-semibold text-slate-700">
            手續費
          </label>
          <input
            :id="`fx-fee-${uid}`"
            v-model="fee"
            type="number"
            step="any"
            min="0"
            name="fee"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
        </div>

        <div class="space-y-1">
          <label :for="`fx-fee-cur-${uid}`" class="block text-xs font-semibold text-slate-700">
            手續費幣別
          </label>
          <select
            :id="`fx-fee-cur-${uid}`"
            v-model="feeCurrency"
            name="feeCurrency"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          >
            <option v-for="cur in availableCurrencies" :key="cur" :value="cur">
              {{ cur }}
            </option>
          </select>
        </div>
      </div>
    </template>

    <!-- 模式 4：跨帳戶同幣別轉帳 -->
    <template v-else>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="space-y-1">
          <label :for="`transfer-target-${uid}`" class="block text-xs font-semibold text-slate-700">
            目標帳戶（不可與來源相同）
          </label>
          <select
            :id="`transfer-target-${uid}`"
            v-model="targetAccountId"
            name="targetAccountId"
            required
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          >
            <option value="" disabled>-- 請選擇轉入目標帳戶 --</option>
            <option
              v-for="acc in transferableTargetAccounts"
              :key="acc.id"
              :value="acc.id"
            >
              {{ acc.name }}
            </option>
          </select>
        </div>

        <div class="space-y-1">
          <label :for="`transfer-currency-${uid}`" class="block text-xs font-semibold text-slate-700">
            轉帳幣別（鎖定同幣別）
          </label>
          <select
            :id="`transfer-currency-${uid}`"
            v-model="currency"
            name="currency"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          >
            <option v-for="cur in availableCurrencies" :key="cur" :value="cur">
              {{ cur }}
            </option>
          </select>
          <p class="text-[11px] text-slate-500">
            轉出帳戶可用：{{ currency }} {{ formatMoney(getPoolBalance(currency)) }}
          </p>
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="space-y-1">
          <label :for="`transfer-amt-${uid}`" class="block text-xs font-semibold text-slate-700">
            轉帳金額（{{ currency }}）
          </label>
          <input
            :id="`transfer-amt-${uid}`"
            v-model="amount"
            type="number"
            step="any"
            min="0"
            name="amount"
            required
            placeholder="輸入轉帳金額"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
        </div>

        <div class="space-y-1">
          <label :for="`transfer-fee-${uid}`" class="block text-xs font-semibold text-slate-700">
            手續費（由轉出帳戶扣款）
          </label>
          <input
            :id="`transfer-fee-${uid}`"
            v-model="fee"
            type="number"
            step="any"
            min="0"
            name="fee"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
        </div>
      </div>
    </template>

    <!-- 即時預覽已實現匯兌損益 -->
    <div
      v-if="fxPreviewInfo"
      class="rounded-xl border border-teal-200 bg-teal-50/70 p-3 text-xs space-y-1"
    >
      <div class="flex items-center justify-between">
        <span class="text-slate-600">原台幣帳面成本（依均匯）：</span>
        <span class="font-semibold text-slate-800">NT$ {{ formatMoney(fxPreviewInfo.costBasisTwd) }}</span>
      </div>
      <div class="flex items-center justify-between">
        <span class="text-slate-600">實際換算新台幣金額：</span>
        <span class="font-semibold text-slate-800">NT$ {{ formatMoney(fxPreviewInfo.proceedsTwd) }}</span>
      </div>
      <div class="flex items-center justify-between pt-1 border-t border-teal-200">
        <span class="font-bold text-slate-800">預估已實現匯兌損益：</span>
        <span
          class="font-extrabold"
          :class="fxPreviewInfo.realizedPnl >= 0 ? 'text-emerald-700' : 'text-rose-600'"
        >
          {{ fxPreviewInfo.realizedPnl >= 0 ? '+' : '' }}NT$ {{ formatMoney(fxPreviewInfo.realizedPnl) }}
        </span>
      </div>
    </div>

    <!-- 備註 -->
    <div class="space-y-1">
      <label :for="`cash-note-${uid}`" class="block text-xs font-semibold text-slate-700">
        備註（選填）
      </label>
      <input
        :id="`cash-note-${uid}`"
        v-model="note"
        type="text"
        name="note"
        placeholder="輸入資金異動備註"
        class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
      />
    </div>

    <!-- 負餘額非阻斷提醒 -->
    <p
      v-if="cashNegativeWarning"
      role="status"
      class="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800"
    >
      {{ cashNegativeWarning }}
    </p>

    <!-- 即時檢核錯誤或送出錯誤訊息 -->
    <p
      v-if="submitError || (validationError && (String(amount ?? '') !== '' || String(fromAmount ?? '') !== ''))"
      role="alert"
      class="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700"
    >
      {{ submitError || validationError }}
    </p>

    <!-- 操作按鈕列 -->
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
        :disabled="isFormBlocked"
        class="flex-1 rounded-xl bg-teal-600 py-2.5 text-sm font-bold text-white shadow-xs transition-colors hover:bg-teal-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {{ isEditMode ? '儲存更新' : '確認儲存' }}
      </button>
    </div>
  </form>
</template>
