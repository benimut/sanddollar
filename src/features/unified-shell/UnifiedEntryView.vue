<script setup lang="ts">
import { ref, computed, watch, defineAsyncComponent } from 'vue';
import { Camera, ArrowLeftRight, Plus, Trash2, Globe } from 'lucide-vue-next';
import { getTodayDateString } from '@/utils/date';
import {
  CURRENCY_OPTIONS,
  DAILY_EXPENSE_CATEGORIES,
  DAILY_INCOME_CATEGORIES,
  DEFAULT_DAILY_ACCOUNT_ID,
  EXTERNAL_FUND_ACCOUNT_ID,
  INVESTMENT_EXPENSE_CATEGORIES,
  INVESTMENT_INCOME_CATEGORIES,
  getCurrencyLabel,
  getCurrencySymbol,
  type UnifiedAccount,
  type UnifiedExpenseLine,
  type UnifiedHolding,
  type UnifiedHoldingLot,
  type UnifiedRepository,
  type UnifiedTransaction,
  type UnifiedTransactionType,
} from './types';

const InvoiceScannerModal = defineAsyncComponent(() =>
  import('@/features/invoice-scanner').then((m) => m.InvoiceScannerModal)
);

const props = defineProps<{
  accounts: UnifiedAccount[];
  holdings: UnifiedHolding[];
  selectedAccountId: string;
  editTarget?: UnifiedTransaction | null;
  presetSymbol?: string;
  presetType?: UnifiedTransactionType;
  presetCategory?: string;
  repository: UnifiedRepository;
}>();

const emit = defineEmits<{
  (e: 'update:selectedAccountId', id: string): void;
  (e: 'saved'): void;
  (e: 'cancel'): void;
}>();

const entryType = ref<UnifiedTransactionType>('expense');
const accountId = ref<string>(
  props.selectedAccountId !== 'all' ? props.selectedAccountId : DEFAULT_DAILY_ACCOUNT_ID
);
const date = ref<string>(getTodayDateString());
const category = ref<string>('餐飲');
const merchant = ref<string>('');
const paymentMethod = ref<string>('行動支付');
const source = ref<string>('');
const amount = ref<string>('');
const note = ref<string>('');

const items = ref<UnifiedExpenseLine[]>([{ id: '1', name: '', amount: 0 }]);
const isForeignCard = ref(false);
const foreignCurrency = ref('JPY');
const pendingTwdAmount = ref('');
const foreignFee = ref('0');

const symbol = ref('');
const quantity = ref('');
const unitPrice = ref('');
const fee = ref('0');
const tax = ref('0');
const allocationMode = ref<'fifo' | 'manual'>('fifo');
const manualLotQty = ref<Record<string, number>>({});

const fromAccountId = ref<string>(DEFAULT_DAILY_ACCOUNT_ID);
const toAccountId = ref<string>(EXTERNAL_FUND_ACCOUNT_ID);
const externalFromCurrency = ref<string>('TWD');
const externalToCurrency = ref<string>('TWD');
const fromAmount = ref<string>('');
const toAmount = ref<string>('');
const transferFee = ref<string>('0');
const transferToFee = ref<string>('0');

const formError = ref('');
const showScanner = ref(false);

const activeAccount = computed<UnifiedAccount | undefined>(() =>
  props.accounts.find((a) => a.id === accountId.value) ?? props.accounts[0]
);

const isInvestment = computed(() => activeAccount.value?.kind === 'investment');
const isTwdDailyExpense = computed(
  () => !isInvestment.value && entryType.value === 'expense' && activeAccount.value?.currency === 'TWD'
);

const categories = computed<readonly string[]>(() => {
  if (isInvestment.value) {
    return entryType.value === 'expense'
      ? INVESTMENT_EXPENSE_CATEGORIES
      : INVESTMENT_INCOME_CATEGORIES;
  }
  return entryType.value === 'expense' ? DAILY_EXPENSE_CATEGORIES : DAILY_INCOME_CATEGORIES;
});

const isStockTrade = computed(
  () =>
    isInvestment.value &&
    (category.value === '買入證券' || category.value === '新股申購' || category.value === '賣出證券')
);

const isSellTrade = computed(() => isInvestment.value && category.value === '賣出證券');

const availableSellLots = computed<UnifiedHoldingLot[]>(() => {
  if (!isSellTrade.value || !symbol.value.trim()) return [];
  const sym = symbol.value.trim().toUpperCase();
  const holding = props.holdings.find(
    (h) => h.accountId === accountId.value && h.symbol.toUpperCase() === sym
  );
  return holding?.lots ?? [];
});

const transferAccountOptions = computed(() => [
  ...props.accounts.map((a) => ({ id: a.id, name: `${a.name}（${getCurrencyLabel(a.currency)}）` })),
  { id: EXTERNAL_FUND_ACCOUNT_ID, name: '外部資金' },
]);

const fromCurrency = computed(() => {
  if (fromAccountId.value === EXTERNAL_FUND_ACCOUNT_ID) return externalFromCurrency.value;
  return props.accounts.find((a) => a.id === fromAccountId.value)?.currency ?? 'TWD';
});

const toCurrency = computed(() => {
  if (toAccountId.value === EXTERNAL_FUND_ACCOUNT_ID) return externalToCurrency.value;
  return props.accounts.find((a) => a.id === toAccountId.value)?.currency ?? 'TWD';
});

const isCrossCurrencyTransfer = computed(() => fromCurrency.value !== toCurrency.value);

const computedExchangeRate = computed<number | null>(() => {
  if (!isCrossCurrencyTransfer.value) return null;
  const from = Number(fromAmount.value);
  const to = Number(toAmount.value);
  if (from > 0 && to > 0) return from / to;
  return null;
});

const dailyItemsTotal = computed(() =>
  items.value.reduce((sum, it) => sum + (Number(it.amount) || 0), 0)
);

const tradeTotalAmount = computed(() => {
  const q = Number(quantity.value) || 0;
  const p = Number(unitPrice.value) || 0;
  const f = Number(fee.value) || 0;
  const t = isSellTrade.value ? Number(tax.value) || 0 : 0;
  const raw = entryType.value === 'expense' ? q * p + f : q * p - f - t;
  return Math.max(0, raw);
});

watch(
  () => props.selectedAccountId,
  (val) => {
    if (val && val !== 'all' && !props.editTarget) {
      accountId.value = val;
    }
  },
);

watch([isInvestment, entryType], () => {
  if (entryType.value === 'transfer') return;
  if (!categories.value.includes(category.value)) {
    category.value = categories.value[0];
  }
  if (!isTwdDailyExpense.value) {
    isForeignCard.value = false;
  }
});

watch(category, (val) => {
  if (val === '新股申購' && (!fee.value || fee.value === '0')) {
    fee.value = '70';
  }
});

watch(
  () => [props.editTarget, props.presetSymbol, props.presetType, props.presetCategory] as const,
  ([target, pSym, pType, pCat]) => {
    formError.value = '';
    if (target) {
      entryType.value = target.type;
      accountId.value = target.accountId;
      date.value = target.date;
      category.value = target.category;
      merchant.value = target.merchant ?? '';
      paymentMethod.value = target.paymentMethod ?? '行動支付';
      source.value = target.source ?? '';
      amount.value = target.amount !== null ? String(target.amount) : '';
      note.value = target.note ?? '';
      items.value =
        target.items && target.items.length > 0
          ? target.items.map((it) => ({
              ...it,
              amount: target.foreignCurrency ? (it.foreignAmount ?? it.amount) : it.amount,
            }))
          : [{ id: '1', name: '', amount: target.foreignAmount ?? target.amount ?? 0 }];
      isForeignCard.value = Boolean(target.foreignCurrency);
      foreignCurrency.value = target.foreignCurrency ?? 'JPY';
      foreignFee.value = target.fee !== undefined ? String(target.fee) : '0';
      pendingTwdAmount.value =
        target.settlementStatus === 'settled' && target.foreignCurrency && target.amount !== null
          ? String(Math.max(0, target.amount - (target.fee ?? 0)))
          : '';
      symbol.value = target.symbol ?? '';
      quantity.value = target.quantity !== undefined ? String(target.quantity) : '';
      unitPrice.value = target.unitPrice !== undefined ? String(target.unitPrice) : '';
      fee.value = target.fee !== undefined ? String(target.fee) : '0';
      tax.value = target.tax !== undefined ? String(target.tax) : '0';
      allocationMode.value = target.allocationMode ?? 'fifo';
      manualLotQty.value = {};
      if (target.lotAllocations) {
        for (const al of target.lotAllocations) {
          manualLotQty.value[al.lotId] = al.quantity;
        }
      }
      fromAccountId.value = target.accountId;
      toAccountId.value = target.toAccountId ?? EXTERNAL_FUND_ACCOUNT_ID;
      externalFromCurrency.value = target.fromCurrency ?? 'TWD';
      externalToCurrency.value = target.toCurrency ?? 'TWD';
      fromAmount.value = target.amount !== null ? String(target.amount) : '';
      toAmount.value = target.toAmount !== undefined ? String(target.toAmount) : '';
      transferFee.value = target.fee !== undefined ? String(target.fee) : '0';
      transferToFee.value = target.toFee !== undefined ? String(target.toFee) : '0';
      return;
    }
    if (pType) entryType.value = pType;
    if (pCat) category.value = pCat;
    if (pSym) symbol.value = pSym;
  },
  { immediate: true },
);

function selectAccount(id: string): void {
  accountId.value = id;
  emit('update:selectedAccountId', id);
}

function addExpenseLine(): void {
  items.value.push({ id: String(Date.now()), name: '', amount: 0 });
}

function removeExpenseLine(idx: number): void {
  if (items.value.length <= 1) return;
  items.value.splice(idx, 1);
}

function swapTransferAccounts(): void {
  const tmp = fromAccountId.value;
  fromAccountId.value = toAccountId.value;
  toAccountId.value = tmp;
  const tmpCur = externalFromCurrency.value;
  externalFromCurrency.value = externalToCurrency.value;
  externalToCurrency.value = tmpCur;
}

function handleInvoiceApplied(payload: {
  merchant?: string;
  date?: string;
  items?: Array<{ name: string; subtotal?: number; unitPrice?: number; quantity?: number }>;
}): void {
  if (payload.merchant) merchant.value = payload.merchant;
  if (payload.date) date.value = payload.date;
  if (payload.items && payload.items.length > 0) {
    items.value = payload.items.map((it, idx) => ({
      id: `${Date.now()}-${idx}`,
      name: it.name,
      amount: it.subtotal ?? (it.unitPrice ?? 0) * (it.quantity ?? 1),
    }));
  }
  showScanner.value = false;
}

async function handleSubmit(): Promise<void> {
  formError.value = '';

  if (entryType.value === 'transfer') {
    if (fromAccountId.value === toAccountId.value) {
      formError.value = '轉出與轉入帳戶不可相同';
      return;
    }
    const fAmt = Number(fromAmount.value);
    if (!Number.isFinite(fAmt) || fAmt <= 0) {
      formError.value = '請輸入有效轉出金額';
      return;
    }
    let tAmt = fAmt;
    if (isCrossCurrencyTransfer.value) {
      tAmt = Number(toAmount.value);
      if (!Number.isFinite(tAmt) || tAmt <= 0) {
        formError.value = '請輸入有效轉入金額';
        return;
      }
    }
    await props.repository.saveTransaction({
      id: props.editTarget?.id,
      accountId: fromAccountId.value,
      toAccountId: toAccountId.value,
      fromCurrency: fromCurrency.value,
      toCurrency: toCurrency.value,
      type: 'transfer',
      category: isCrossCurrencyTransfer.value ? '換匯轉帳' : '帳戶轉帳',
      date: date.value,
      amount: fAmt,
      toAmount: tAmt,
      exchangeRate: computedExchangeRate.value ?? undefined,
      fee: Number(transferFee.value) || 0,
      toFee: Number(transferToFee.value) || 0,
      settlementStatus: 'settled',
      note: note.value.trim() || undefined,
    });
    emit('saved');
    return;
  }

  if (isInvestment.value) {
    if (isStockTrade.value) {
      const sym = symbol.value.trim().toUpperCase();
      const q = Number(quantity.value);
      const p = Number(unitPrice.value);
      if (!sym || !Number.isFinite(q) || q <= 0 || !Number.isFinite(p) || p <= 0) {
        formError.value = '請填寫標的、股數與單價';
        return;
      }
      const lotAllocations =
        isSellTrade.value && allocationMode.value === 'manual'
          ? availableSellLots.value
              .map((l) => ({ lotId: l.id, quantity: Number(manualLotQty.value[l.id]) || 0 }))
              .filter((a) => a.quantity > 0)
          : undefined;
      await props.repository.saveTransaction({
        id: props.editTarget?.id,
        accountId: accountId.value,
        type: entryType.value,
        category: category.value,
        date: date.value,
        amount: tradeTotalAmount.value,
        symbol: sym,
        assetName: sym,
        quantity: q,
        unitPrice: p,
        fee: Number(fee.value) || 0,
        tax: isSellTrade.value ? Number(tax.value) || 0 : 0,
        allocationMode: isSellTrade.value ? allocationMode.value : undefined,
        lotAllocations,
        settlementStatus: 'settled',
        note: note.value.trim() || undefined,
      });
      emit('saved');
      return;
    }

    const amt = Number(amount.value);
    if (!Number.isFinite(amt) || amt <= 0) {
      formError.value = '請輸入有效金額';
      return;
    }
    await props.repository.saveTransaction({
      id: props.editTarget?.id,
      accountId: accountId.value,
      type: entryType.value,
      category: category.value,
      date: date.value,
      amount: amt,
      symbol: symbol.value.trim().toUpperCase() || undefined,
      fee: Number(fee.value) || 0,
      settlementStatus: 'settled',
      note: note.value.trim() || undefined,
    });
    emit('saved');
    return;
  }

  if (entryType.value === 'expense') {
    const total = dailyItemsTotal.value;
    if (!Number.isFinite(total) || total <= 0) {
      formError.value = '請輸入有效品項金額';
      return;
    }
    if (isForeignCard.value) {
      const settledBase = pendingTwdAmount.value.trim() === '' ? null : Number(pendingTwdAmount.value);
      const cardFee = Number(foreignFee.value) || 0;
      const isPending = settledBase === null || !Number.isFinite(settledBase) || settledBase <= 0;
      const settledTotal = isPending ? null : Math.round(settledBase + cardFee);

      const validItems = items.value.filter((it) => Number(it.amount) > 0);
      let mappedItems: UnifiedExpenseLine[];
      if (!isPending && settledTotal !== null && total > 0) {
        let rem = settledTotal;
        mappedItems = validItems.map((it, i) => {
          const orig = Number(it.amount);
          if (i === validItems.length - 1) {
            return { ...it, foreignAmount: orig, amount: Math.max(0, rem) };
          }
          const share = Math.round((orig / total) * settledTotal);
          rem -= share;
          return { ...it, foreignAmount: orig, amount: share };
        });
      } else {
        mappedItems = validItems.map((it) => ({ ...it, foreignAmount: Number(it.amount) }));
      }

      await props.repository.saveTransaction({
        id: props.editTarget?.id,
        accountId: accountId.value,
        type: 'expense',
        category: category.value,
        date: date.value,
        amount: settledTotal,
        fee: isPending ? 0 : cardFee,
        merchant: merchant.value.trim() || undefined,
        paymentMethod: paymentMethod.value,
        items: mappedItems,
        foreignCurrency: foreignCurrency.value,
        foreignAmount: total,
        exchangeRate: settledTotal !== null && total > 0 ? settledTotal / total : undefined,
        settlementStatus: isPending ? 'pending_settlement' : 'settled',
        note: note.value.trim() || undefined,
      });
      emit('saved');
      return;
    }

    await props.repository.saveTransaction({
      id: props.editTarget?.id,
      accountId: accountId.value,
      type: 'expense',
      category: category.value,
      date: date.value,
      amount: total,
      merchant: merchant.value.trim() || undefined,
      paymentMethod: paymentMethod.value,
      items: items.value.filter((it) => Number(it.amount) > 0),
      settlementStatus: 'settled',
      note: note.value.trim() || undefined,
    });
    emit('saved');
    return;
  }

  const incAmt = Number(amount.value);
  if (!Number.isFinite(incAmt) || incAmt <= 0) {
    formError.value = '請輸入有效金額';
    return;
  }
  await props.repository.saveTransaction({
    id: props.editTarget?.id,
    accountId: accountId.value,
    type: 'income',
    category: category.value,
    date: date.value,
    amount: incAmt,
    source: source.value.trim() || undefined,
    settlementStatus: 'settled',
    note: note.value.trim() || undefined,
  });
  emit('saved');
}
</script>

<template>
  <form class="space-y-4" @submit.prevent="handleSubmit">
    <div class="flex items-center gap-2">
      <div class="flex-1 grid grid-cols-3 rounded-lg bg-sand-soft p-1" role="tablist" aria-label="記帳類型">
        <button
          v-for="tab in [
            { k: 'expense', l: '支出' },
            { k: 'income', l: '收入' },
            { k: 'transfer', l: '轉帳' },
          ]"
          :key="tab.k"
          :id="`tab-${tab.k}`"
          type="button"
          role="tab"
          :aria-selected="entryType === tab.k"
          class="py-1.5 text-sm font-bold rounded-md transition-colors"
          :class="entryType === tab.k ? 'bg-white text-primary-600' : 'text-sand-muted hover:text-sand-ink'"
          @click="entryType = tab.k as UnifiedTransactionType"
        >
          {{ tab.l }}
        </button>
      </div>

      <button
        v-if="entryType === 'expense' && !isInvestment"
        type="button"
        aria-label="掃描發票"
        class="p-2.5 rounded-lg bg-white border border-sand-border text-primary-600"
        @click="showScanner = true"
      >
        <Camera class="w-4 h-4" />
      </button>
    </div>

    <div v-if="entryType === 'transfer'" class="bg-white border border-sand-border rounded-xl p-4 space-y-3">
      <div class="flex items-end gap-2">
        <div class="flex-1">
          <label for="transfer-from" class="block text-xs font-semibold text-sand-muted mb-1">轉出帳戶</label>
          <select
            id="transfer-from"
            v-model="fromAccountId"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
          >
            <option v-for="a in transferAccountOptions" :key="a.id" :value="a.id">{{ a.name }}</option>
          </select>
        </div>
        <button
          type="button"
          aria-label="互換帳戶"
          class="p-2 rounded-lg bg-sand-soft text-sand-muted hover:text-primary-600"
          @click="swapTransferAccounts"
        >
          <ArrowLeftRight class="w-4 h-4" />
        </button>
        <div class="flex-1">
          <label for="transfer-to" class="block text-xs font-semibold text-sand-muted mb-1">轉入帳戶</label>
          <select
            id="transfer-to"
            v-model="toAccountId"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
          >
            <option v-for="a in transferAccountOptions" :key="a.id" :value="a.id">{{ a.name }}</option>
          </select>
        </div>
      </div>

      <div
        v-if="fromAccountId === EXTERNAL_FUND_ACCOUNT_ID || toAccountId === EXTERNAL_FUND_ACCOUNT_ID"
        class="grid grid-cols-2 gap-3"
      >
        <div v-if="fromAccountId === EXTERNAL_FUND_ACCOUNT_ID">
          <label for="ext-from-cur" class="block text-xs font-semibold text-sand-muted mb-1">轉出幣別</label>
          <select
            id="ext-from-cur"
            v-model="externalFromCurrency"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
          >
            <option v-for="c in CURRENCY_OPTIONS" :key="c.code" :value="c.code">{{ c.label }}</option>
          </select>
        </div>
        <div v-if="toAccountId === EXTERNAL_FUND_ACCOUNT_ID">
          <label for="ext-to-cur" class="block text-xs font-semibold text-sand-muted mb-1">轉入幣別</label>
          <select
            id="ext-to-cur"
            v-model="externalToCurrency"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
          >
            <option v-for="c in CURRENCY_OPTIONS" :key="c.code" :value="c.code">{{ c.label }}</option>
          </select>
        </div>
      </div>

      <div>
        <label for="transfer-date" class="block text-xs font-semibold text-sand-muted mb-1">日期</label>
        <input
          id="transfer-date"
          v-model="date"
          type="date"
          class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
        />
      </div>

      <div class="grid gap-3" :class="isCrossCurrencyTransfer ? 'grid-cols-2' : 'grid-cols-1'">
        <div>
          <label for="transfer-from-amount" class="block text-xs font-semibold text-sand-muted mb-1">
            轉出金額（{{ getCurrencyLabel(fromCurrency) }}）
          </label>
          <input
            id="transfer-from-amount"
            v-model="fromAmount"
            type="number"
            inputmode="decimal"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-sm font-bold tabular-nums"
          />
        </div>
        <div v-if="isCrossCurrencyTransfer">
          <label for="transfer-to-amount" class="block text-xs font-semibold text-primary-600 mb-1">
            轉入金額（{{ getCurrencyLabel(toCurrency) }}）
          </label>
          <input
            id="transfer-to-amount"
            v-model="toAmount"
            type="number"
            inputmode="decimal"
            class="w-full rounded-lg bg-primary-50 border border-primary-200 px-2.5 py-2 text-sm font-bold text-primary-700 tabular-nums"
          />
        </div>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label for="transfer-fee" class="block text-xs font-semibold text-sand-muted mb-1">轉出手續費</label>
          <input
            id="transfer-fee"
            v-model="transferFee"
            type="number"
            inputmode="decimal"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold tabular-nums"
          />
        </div>
        <div>
          <label for="transfer-to-fee" class="block text-xs font-semibold text-sand-muted mb-1">轉入手續費</label>
          <input
            id="transfer-to-fee"
            v-model="transferToFee"
            type="number"
            inputmode="decimal"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold tabular-nums"
          />
        </div>
      </div>

      <div
        v-if="isCrossCurrencyTransfer"
        data-testid="transfer-fx-rate"
        class="rounded-lg bg-primary-50 px-3 py-2 flex items-center justify-between text-xs font-semibold text-primary-700"
      >
        <span>實質匯率</span>
        <span class="tabular-nums">
          {{
            computedExchangeRate
              ? `1 ${getCurrencyLabel(toCurrency)} = ${computedExchangeRate.toFixed(4)} ${getCurrencyLabel(fromCurrency)}`
              : '-'
          }}
        </span>
      </div>

      <div>
        <label for="transfer-note" class="block text-xs font-semibold text-sand-muted mb-1">備註</label>
        <input
          id="transfer-note"
          v-model="note"
          type="text"
          class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs"
        />
      </div>
    </div>

    <div v-else class="bg-white border border-sand-border rounded-xl p-4 space-y-3">
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label for="entry-account" class="block text-xs font-semibold text-sand-muted mb-1">帳戶</label>
          <select
            id="entry-account"
            :value="accountId"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            @change="selectAccount(($event.target as HTMLSelectElement).value)"
          >
            <option v-for="a in accounts" :key="a.id" :value="a.id">
              {{ a.name }}（{{ getCurrencyLabel(a.currency) }}）
            </option>
          </select>
        </div>
        <div>
          <label for="entry-date" class="block text-xs font-semibold text-sand-muted mb-1">日期</label>
          <input
            id="entry-date"
            v-model="date"
            type="date"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
          />
        </div>
      </div>

      <div>
        <div class="text-xs font-semibold text-sand-muted mb-1.5">分類</div>
        <div class="flex flex-wrap gap-1.5" aria-label="分類選擇">
          <button
            v-for="cat in categories"
            :key="cat"
            type="button"
            class="px-3 py-1 rounded-md text-xs font-semibold transition-colors"
            :class="
              category === cat
                ? 'bg-primary-600 text-white'
                : 'bg-sand-soft text-sand-muted hover:text-sand-ink'
            "
            @click="category = cat"
          >
            {{ cat }}
          </button>
        </div>
      </div>

      <template v-if="!isInvestment && entryType === 'expense'">
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="entry-merchant" class="block text-xs font-semibold text-sand-muted mb-1">店家</label>
            <input
              id="entry-merchant"
              v-model="merchant"
              type="text"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
          </div>
          <div>
            <label for="entry-payment" class="block text-xs font-semibold text-sand-muted mb-1">支付方式</label>
            <select
              id="entry-payment"
              v-model="paymentMethod"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            >
              <option value="行動支付">行動支付</option>
              <option value="信用卡">信用卡</option>
              <option value="現金">現金</option>
              <option value="轉帳">轉帳</option>
            </select>
          </div>
        </div>

        <div class="space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-xs font-semibold text-sand-muted">
              品項（{{ isForeignCard ? getCurrencyLabel(foreignCurrency) : getCurrencyLabel(activeAccount?.currency || 'TWD') }}）
            </span>
            <button
              type="button"
              aria-label="新增品項"
              class="inline-flex items-center gap-0.5 text-xs font-bold text-primary-600"
              @click="addExpenseLine"
            >
              <Plus class="w-3.5 h-3.5" /> 新增
            </button>
          </div>
          <div v-for="(line, idx) in items" :key="line.id" class="flex items-center gap-2">
            <input
              v-model="line.name"
              type="text"
              placeholder="品名"
              class="flex-1 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
            <input
              v-model.number="line.amount"
              type="number"
              inputmode="decimal"
              placeholder="金額"
              class="w-28 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-bold tabular-nums"
            />
            <button
              v-if="items.length > 1"
              type="button"
              aria-label="移除品項"
              class="p-1.5 text-sand-muted hover:text-rose-600"
              @click="removeExpenseLine(idx)"
            >
              <Trash2 class="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <div
          v-if="isTwdDailyExpense"
          class="rounded-lg border p-2.5 space-y-2"
          :class="isForeignCard ? 'border-gold/50 bg-gold-soft/70' : 'border-sand-border bg-sand-bg'"
        >
          <div class="flex items-center justify-between">
            <span class="inline-flex items-center gap-1.5 text-xs font-semibold text-sand-ink">
              <Globe class="w-3.5 h-3.5 text-gold" /> 外幣刷卡
            </span>
            <input
              id="toggle-foreign-card"
              v-model="isForeignCard"
              type="checkbox"
              aria-label="外幣刷卡"
              class="h-4 w-4 accent-primary-600"
            />
          </div>
          <div v-if="isForeignCard" class="grid grid-cols-3 gap-2 pt-1">
            <div>
              <label for="foreign-currency" class="block text-xs font-semibold text-sand-muted mb-1">外幣幣別</label>
              <select
                id="foreign-currency"
                v-model="foreignCurrency"
                class="w-full rounded-lg bg-white border border-sand-border px-2 py-1.5 text-xs font-semibold"
              >
                <option
                  v-for="cur in CURRENCY_OPTIONS.filter((c) => c.code !== 'TWD')"
                  :key="cur.code"
                  :value="cur.code"
                >
                  {{ cur.label }}
                </option>
              </select>
            </div>
            <div>
              <label for="foreign-twd-amount" class="block text-xs font-semibold text-sand-muted mb-1">台幣請款</label>
              <input
                id="foreign-twd-amount"
                v-model="pendingTwdAmount"
                type="number"
                inputmode="decimal"
                placeholder="待補"
                class="w-full rounded-lg bg-white border border-sand-border px-2 py-1.5 text-xs font-semibold tabular-nums"
              />
            </div>
            <div>
              <label for="foreign-fee" class="block text-xs font-semibold text-sand-muted mb-1">手續費</label>
              <input
                id="foreign-fee"
                v-model="foreignFee"
                type="number"
                inputmode="decimal"
                class="w-full rounded-lg bg-white border border-sand-border px-2 py-1.5 text-xs font-semibold tabular-nums"
              />
            </div>
          </div>
        </div>
      </template>

      <template v-else-if="!isInvestment && entryType === 'income'">
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="entry-source" class="block text-xs font-semibold text-sand-muted mb-1">來源</label>
            <input
              id="entry-source"
              v-model="source"
              type="text"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
          </div>
          <div>
            <label for="entry-amount" class="block text-xs font-semibold text-sand-muted mb-1">
              金額（{{ getCurrencyLabel(activeAccount?.currency || 'TWD') }}）
            </label>
            <input
              id="entry-amount"
              v-model="amount"
              type="number"
              inputmode="decimal"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-sm font-bold tabular-nums"
            />
          </div>
        </div>
      </template>

      <template v-else-if="isStockTrade">
        <div>
          <label for="inv-symbol" class="block text-xs font-semibold text-sand-muted mb-1">交易標的</label>
          <input
            id="inv-symbol"
            v-model="symbol"
            type="text"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold uppercase"
          />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="inv-qty" class="block text-xs font-semibold text-sand-muted mb-1">成交股數</label>
            <input
              id="inv-qty"
              v-model="quantity"
              type="number"
              inputmode="decimal"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-sm font-bold tabular-nums"
            />
          </div>
          <div>
            <label for="inv-price" class="block text-xs font-semibold text-sand-muted mb-1">成交單價</label>
            <input
              id="inv-price"
              v-model="unitPrice"
              type="number"
              inputmode="decimal"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-sm font-bold tabular-nums"
            />
          </div>
        </div>
        <div class="grid gap-3" :class="isSellTrade ? 'grid-cols-2' : 'grid-cols-1'">
          <div>
            <label for="inv-fee" class="block text-xs font-semibold text-sand-muted mb-1">手續費</label>
            <input
              id="inv-fee"
              v-model="fee"
              type="number"
              inputmode="decimal"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold tabular-nums"
            />
          </div>
          <div v-if="isSellTrade">
            <label for="inv-tax" class="block text-xs font-semibold text-sand-muted mb-1">交易稅</label>
            <input
              id="inv-tax"
              v-model="tax"
              type="number"
              inputmode="decimal"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold tabular-nums"
            />
          </div>
        </div>

        <div v-if="isSellTrade" class="space-y-2">
          <div class="flex items-center justify-between rounded-lg bg-sand-bg px-3 py-2 text-xs">
            <span class="font-semibold text-sand-muted">沖銷方式</span>
            <select
              v-model="allocationMode"
              aria-label="沖銷方式"
              class="bg-transparent font-bold text-primary-600 focus:outline-none"
            >
              <option value="fifo">先進先出</option>
              <option value="manual">指定批次</option>
            </select>
          </div>
          <div
            v-if="allocationMode === 'manual'"
            data-testid="manual-lot-panel"
            class="rounded-lg border border-sand-border bg-sand-bg p-2.5 space-y-2 text-xs"
          >
            <div v-if="availableSellLots.length === 0" class="text-sand-muted">尚無可沖銷批次</div>
            <div
              v-for="lot in availableSellLots"
              :key="lot.id"
              class="flex items-center justify-between gap-2"
            >
              <span class="tabular-nums">{{ lot.buyDate }}・剩 {{ lot.remainingQuantity }}股</span>
              <input
                v-model.number="manualLotQty[lot.id]"
                type="number"
                :max="lot.remainingQuantity"
                min="0"
                placeholder="沖銷股數"
                class="w-24 rounded-md bg-white border border-sand-border px-2 py-1 text-xs font-bold tabular-nums"
              />
            </div>
          </div>
        </div>

        <div class="flex items-center justify-between pt-2 border-t border-sand-border text-sm font-bold">
          <span class="text-sand-muted text-xs">總金額</span>
          <span class="tabular-nums">
            {{ getCurrencySymbol(activeAccount?.currency || 'TWD')
            }}{{ tradeTotalAmount.toLocaleString('zh-TW', { maximumFractionDigits: 2 }) }}
          </span>
        </div>
      </template>

      <template v-else>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="inv-div-symbol" class="block text-xs font-semibold text-sand-muted mb-1">交易標的</label>
            <input
              id="inv-div-symbol"
              v-model="symbol"
              type="text"
              placeholder="選填"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold uppercase"
            />
          </div>
          <div>
            <label for="inv-div-amount" class="block text-xs font-semibold text-sand-muted mb-1">實領金額</label>
            <input
              id="inv-div-amount"
              v-model="amount"
              type="number"
              inputmode="decimal"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-sm font-bold tabular-nums"
            />
          </div>
        </div>
      </template>

      <div>
        <label for="entry-note" class="block text-xs font-semibold text-sand-muted mb-1">備註</label>
        <input
          id="entry-note"
          v-model="note"
          type="text"
          class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs"
        />
      </div>
    </div>

    <p v-if="formError" class="text-xs font-semibold text-rose-600">{{ formError }}</p>

    <div class="flex gap-2">
      <button
        v-if="editTarget"
        type="button"
        class="px-4 py-2.5 rounded-lg border border-sand-border bg-white text-sm font-semibold text-sand-muted"
        @click="emit('cancel')"
      >
        取消
      </button>
      <button
        type="submit"
        data-testid="btn-save-entry"
        class="flex-1 py-2.5 rounded-lg bg-primary-600 text-white text-sm font-bold hover:bg-primary-700 transition-colors"
      >
        {{ editTarget ? '儲存變更' : entryType === 'transfer' ? '儲存轉帳' : entryType === 'expense' ? '儲存支出' : '儲存收入' }}
      </button>
    </div>

    <InvoiceScannerModal
      v-if="showScanner"
      :is-open="showScanner"
      @close="showScanner = false"
      @apply="handleInvoiceApplied"
    />
  </form>
</template>
