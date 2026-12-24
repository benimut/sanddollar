<script setup lang="ts">
import { ref, computed, watch, onMounted, defineAsyncComponent } from 'vue';
import { Camera, ArrowLeftRight, Plus, Trash2, Globe, ListFilter } from 'lucide-vue-next';
import SelectModal, { type SelectItem } from '@/shared/ui/SelectModal.vue';
import { SymbolSearchInput, type SymbolSearchSelectPayload } from '@/features/investment-market';
import { getTodayDateString } from '@/utils/date';
import type { ParsedInvoiceResult } from '@/utils/invoiceParser';
import type { CategoryRecord, IncomeSourceRecord, PaymentMethodRecord } from '@/types';
import {
  loadSettingsCategories,
  createSettingsCategory,
  loadSettingsPaymentMethods,
  loadPreferredPaymentMethod,
  createSettingsPaymentMethod,
  loadSettingsIncomeSources,
  loadPreferredIncomeSource,
  createSettingsIncomeSource,
  loadMerchantHelpers,
  loadMerchantHistoryItems,
  loadLastPaymentForMerchant,
  loadSettingsSymbols,
} from './settingsOwner';
import {
  BASE_CURRENCY_CODE,
  DEFAULT_DAILY_ACCOUNT_ID,
  EXTERNAL_FUND_ACCOUNT_ID,
  INVESTMENT_EXPENSE_CATEGORIES,
  INVESTMENT_INCOME_CATEGORIES,
  getCurrencyLabelFromList,
  getCurrencySymbolFromList,
  type UnifiedAccount,
  type UnifiedCurrency,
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
  currencies: UnifiedCurrency[];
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
const category = ref<string>('');
const merchant = ref<string>('');
const paymentMethod = ref<string>('');
const source = ref<string>('');
const amount = ref<string>('');
const note = ref<string>('');

const expenseCategories = ref<CategoryRecord[]>([]);
const incomeCategories = ref<CategoryRecord[]>([]);
const paymentMethods = ref<PaymentMethodRecord[]>([]);
const incomeSources = ref<IncomeSourceRecord[]>([]);
const merchantHistory = ref<string[]>([]);
const preferredMerchants = ref<string[]>([]);
const merchantItems = ref<Array<{ name: string; unitPrice: number; category: string }>>([]);
const savedSymbols = ref<Array<{ symbol: string; assetName?: string }>>([]);

const addingCategory = ref(false);
const addingCategoryForLineIdx = ref<number | null>(null);
const newCategoryName = ref('');
const addingPayment = ref(false);
const newPaymentName = ref('');
const addingSource = ref(false);
const newSourceName = ref('');

const showMerchantPicker = ref(false);
const itemPickerLineIdx = ref<number | null>(null);

const items = ref<UnifiedExpenseLine[]>([
  { id: '1', type: 'item', name: '', category: '', quantity: 1, unitPrice: 0, amount: 0 },
]);
const isForeignCard = ref(false);
const foreignCurrency = ref('');
const pendingTwdAmount = ref('');
const foreignFee = ref('0');

const symbol = ref('');
const assetName = ref('');
const quantity = ref('');
const quantityUnit = ref<'share' | 'lot'>('share');
const unitPrice = ref('');
const fee = ref('0');
const tax = ref('0');
const allocationMode = ref<'fifo' | 'manual'>('fifo');
const manualLotQty = ref<Record<string, number>>({});

const fromAccountId = ref<string>(DEFAULT_DAILY_ACCOUNT_ID);
const toAccountId = ref<string>(EXTERNAL_FUND_ACCOUNT_ID);
const externalFromCurrency = ref<string>(BASE_CURRENCY_CODE);
const externalToCurrency = ref<string>(BASE_CURRENCY_CODE);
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
  () => !isInvestment.value && entryType.value === 'expense' && activeAccount.value?.currency === BASE_CURRENCY_CODE
);
const isTwStockAccount = computed(
  () => isInvestment.value && activeAccount.value?.currency === BASE_CURRENCY_CODE
);

const foreignCurrencyOptions = computed(() =>
  props.currencies.filter((c) => c.code !== BASE_CURRENCY_CODE)
);

const dailyCategoryList = computed<CategoryRecord[]>(() =>
  entryType.value === 'expense' ? expenseCategories.value : incomeCategories.value
);

const investmentCategories = computed<readonly string[]>(() =>
  entryType.value === 'expense' ? INVESTMENT_EXPENSE_CATEGORIES : INVESTMENT_INCOME_CATEGORIES
);

const isStockTrade = computed(
  () =>
    isInvestment.value &&
    (category.value === '買入證券' || category.value === '新股申購' || category.value === '賣出證券')
);

const isSellTrade = computed(() => isInvestment.value && category.value === '賣出證券');

const effectiveShares = computed(() => {
  const q = Number(quantity.value) || 0;
  return isTwStockAccount.value && quantityUnit.value === 'lot' ? q * 1000 : q;
});

function normalizeSymbolKey(raw: string): string {
  return raw.trim().toUpperCase().replace(/\.(TW|TWO)$/, '');
}

const availableSellLots = computed<UnifiedHoldingLot[]>(() => {
  if (!isSellTrade.value || !symbol.value.trim()) return [];
  const sym = normalizeSymbolKey(symbol.value);
  const holding = props.holdings.find(
    (h) => h.accountId === accountId.value && normalizeSymbolKey(h.symbol) === sym
  );
  return holding?.lots ?? [];
});

const totalAvailableShares = computed(() =>
  availableSellLots.value.reduce((s, l) => s + l.remainingQuantity, 0)
);

const quickSymbolChips = computed(() => {
  if (isSellTrade.value) {
    return props.holdings
      .filter((h) => h.accountId === accountId.value)
      .map((h) => ({ symbol: h.symbol, isPreferred: true }));
  }
  return savedSymbols.value.slice(0, 8).map((s) => ({ symbol: s.symbol }));
});

const sellPreview = computed<{ netProceeds: number; costBasis: number; pnl: number } | null>(() => {
  if (!isSellTrade.value || effectiveShares.value <= 0 || Number(unitPrice.value) <= 0) return null;
  const gross = effectiveShares.value * (Number(unitPrice.value) || 0);
  const netProceeds = gross - (Number(fee.value) || 0) - (Number(tax.value) || 0);
  let costBasis = 0;
  if (allocationMode.value === 'manual') {
    for (const lot of availableSellLots.value) {
      const alloc = Number(manualLotQty.value[lot.id]) || 0;
      costBasis += alloc * lot.unitCost;
    }
  } else {
    let rem = effectiveShares.value;
    for (const lot of availableSellLots.value) {
      if (rem <= 0) break;
      const take = Math.min(lot.remainingQuantity, rem);
      costBasis += take * lot.unitCost;
      rem -= take;
    }
  }
  return { netProceeds, costBasis, pnl: netProceeds - costBasis };
});

const transferAccountOptions = computed(() => [
  ...props.accounts.map((a) => ({
    id: a.id,
    name: `${a.name}（${getCurrencyLabelFromList(a.currency, props.currencies)}）`,
  })),
  { id: EXTERNAL_FUND_ACCOUNT_ID, name: '外部資金' },
]);

const fromCurrency = computed(() => {
  if (fromAccountId.value === EXTERNAL_FUND_ACCOUNT_ID) return externalFromCurrency.value;
  return props.accounts.find((a) => a.id === fromAccountId.value)?.currency ?? BASE_CURRENCY_CODE;
});

const toCurrency = computed(() => {
  if (toAccountId.value === EXTERNAL_FUND_ACCOUNT_ID) return externalToCurrency.value;
  return props.accounts.find((a) => a.id === toAccountId.value)?.currency ?? BASE_CURRENCY_CODE;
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
  items.value.reduce((sum, it) => {
    const qty = Math.max(1, Number(it.quantity) || 1);
    const price = Number(it.unitPrice) || 0;
    return sum + qty * price;
  }, 0),
);

const tradeTotalAmount = computed(() => {
  const q = effectiveShares.value;
  const p = Number(unitPrice.value) || 0;
  const f = Number(fee.value) || 0;
  const t = isSellTrade.value ? Number(tax.value) || 0 : 0;
  const raw = entryType.value === 'expense' ? q * p + f : q * p - f - t;
  return Math.max(0, raw);
});

const dividendNetAmount = computed(() =>
  Math.max(0, (Number(amount.value) || 0) - (Number(fee.value) || 0)),
);

const merchantSelectItems = computed<SelectItem<string>[]>(() =>
  merchantHistory.value.map((m) => ({ name: m, raw: m })),
);

const productSelectItems = computed<SelectItem<{ name: string; unitPrice: number; category: string }>[]>(() =>
  merchantItems.value.map((it) => ({
    name: it.name,
    detail: `$${it.unitPrice}${it.category ? `・${it.category}` : ''}`,
    raw: it,
  })),
);

function resolvePreferredCategory(list: CategoryRecord[]): string {
  const pref = list.find((c) => c.isPreferred);
  return pref?.name ?? list[0]?.name ?? '';
}

async function loadOptions(): Promise<void> {
  const [expCats, incCats, pms, prefPm, srcs, prefSrc, mHelpers, symData] = await Promise.all([
    loadSettingsCategories('expense'),
    loadSettingsCategories('income'),
    loadSettingsPaymentMethods(),
    loadPreferredPaymentMethod(),
    loadSettingsIncomeSources(),
    loadPreferredIncomeSource(),
    loadMerchantHelpers(),
    loadSettingsSymbols(),
  ]);
  expenseCategories.value = expCats;
  incomeCategories.value = incCats;
  paymentMethods.value = pms;
  incomeSources.value = srcs;
  merchantHistory.value = mHelpers.merchants;
  preferredMerchants.value = mHelpers.preferredMerchants;
  savedSymbols.value = symData.symbols;

  if (!props.editTarget) {
    if (!paymentMethod.value || !pms.some((p) => p.name === paymentMethod.value)) {
      paymentMethod.value = prefPm || pms[0]?.name || '';
    }
    if (!source.value || !srcs.some((s) => s.name === source.value)) {
      source.value = prefSrc || srcs[0]?.name || '';
    }
    const defaultExpCat = resolvePreferredCategory(expCats);
    if (defaultExpCat) {
      for (const line of items.value) {
        if (!line.category) line.category = defaultExpCat;
      }
    }
    if (!isInvestment.value && entryType.value === 'income') {
      if (!category.value || !incCats.some((c) => c.name === category.value)) {
        category.value = resolvePreferredCategory(incCats);
      }
    }
  }
}

onMounted(() => {
  void loadOptions();
});

watch(
  () => foreignCurrencyOptions.value,
  (opts) => {
    if (opts.length > 0 && !opts.some((o) => o.code === foreignCurrency.value)) {
      foreignCurrency.value = opts[0].code;
    }
  },
  { immediate: true },
);

watch(
  () => props.selectedAccountId,
  (val) => {
    if (val && val !== 'all' && !props.editTarget) {
      accountId.value = val;
    }
  },
);

function ensureValidCategory(): void {
  if (entryType.value === 'transfer') return;
  if (isInvestment.value) {
    if (!investmentCategories.value.includes(category.value)) {
      category.value = investmentCategories.value[0];
    }
    isForeignCard.value = false;
  } else if (entryType.value === 'income') {
    const missing = !incomeCategories.value.some((c) => c.name === category.value);
    if (!category.value || (missing && !props.editTarget)) {
      category.value = resolvePreferredCategory(incomeCategories.value);
    }
  }
  if (!isTwdDailyExpense.value) {
    isForeignCard.value = false;
  }
}

watch([isInvestment, entryType, accountId, category, investmentCategories], ensureValidCategory, {
  immediate: true,
});

watch(category, (_val, oldVal) => {
  if (oldVal && !props.editTarget) {
    fee.value = '0';
    tax.value = '0';
  }
});

watch(merchant, async (val) => {
  if (!val.trim()) {
    merchantItems.value = [];
    return;
  }
  const [histItems, lastPm] = await Promise.all([
    loadMerchantHistoryItems(val),
    loadLastPaymentForMerchant(val),
  ]);
  merchantItems.value = histItems;
  if (lastPm && !props.editTarget && paymentMethods.value.some((p) => p.name === lastPm)) {
    paymentMethod.value = lastPm;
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
      paymentMethod.value = target.paymentMethod ?? '';
      source.value = target.source ?? '';
      amount.value = target.amount !== null ? String(target.amount) : '';
      note.value = target.note ?? '';
      items.value =
        target.items && target.items.length > 0
          ? target.items.map((it) => {
              const qty = Math.max(1, it.quantity || 1);
              const rawAmt = target.foreignCurrency ? (it.foreignAmount ?? it.amount) : it.amount;
              const signedUnit =
                target.foreignCurrency
                  ? rawAmt / qty
                  : it.type === 'discount' || rawAmt < 0
                    ? -Math.abs(it.unitPrice || rawAmt / qty)
                    : it.unitPrice || rawAmt / qty;
              return {
                ...it,
                type: 'item',
                quantity: qty,
                unitPrice: signedUnit,
              };
            })
          : [
              {
                id: '1',
                type: 'item',
                name: '',
                category: target.category,
                quantity: 1,
                unitPrice: target.foreignAmount ?? target.amount ?? 0,
                amount: target.foreignAmount ?? target.amount ?? 0,
              },
            ];
      isForeignCard.value = Boolean(target.foreignCurrency);
      foreignCurrency.value = target.foreignCurrency ?? foreignCurrencyOptions.value[0]?.code ?? '';
      foreignFee.value = target.fee !== undefined ? String(target.fee) : '0';
      pendingTwdAmount.value =
        target.settlementStatus === 'settled' && target.foreignCurrency && target.amount !== null
          ? String(Math.max(0, target.amount - (target.fee ?? 0)))
          : '';
      symbol.value = target.symbol ?? '';
      assetName.value = target.assetName ?? '';
      quantity.value = target.quantity !== undefined ? String(target.quantity) : '';
      quantityUnit.value = 'share';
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
      externalFromCurrency.value = target.fromCurrency ?? BASE_CURRENCY_CODE;
      externalToCurrency.value = target.toCurrency ?? BASE_CURRENCY_CODE;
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
  const defaultCat = resolvePreferredCategory(expenseCategories.value);
  items.value.push({
    id: `${Date.now()}-${items.value.length}`,
    type: 'item',
    name: '',
    category: defaultCat,
    quantity: 1,
    unitPrice: 0,
    amount: 0,
  });
}

function removeExpenseLine(idx: number): void {
  if (items.value.length <= 1) return;
  items.value.splice(idx, 1);
}

async function handleConfirmNewCategory(): Promise<void> {
  const name = newCategoryName.value.trim();
  if (!name) return;
  const targetType = entryType.value === 'income' ? 'income' : 'expense';
  await createSettingsCategory(name, targetType);
  await loadOptions();
  if (entryType.value === 'expense') {
    if (addingCategoryForLineIdx.value !== null && items.value[addingCategoryForLineIdx.value]) {
      items.value[addingCategoryForLineIdx.value].category = name;
    } else {
      for (const line of items.value) {
        if (!line.category) line.category = name;
      }
    }
  } else {
    category.value = name;
  }
  newCategoryName.value = '';
  addingCategory.value = false;
  addingCategoryForLineIdx.value = null;
}

function handleCancelNewCategory(): void {
  newCategoryName.value = '';
  addingCategory.value = false;
  addingCategoryForLineIdx.value = null;
}

async function handleConfirmNewPayment(): Promise<void> {
  const name = newPaymentName.value.trim();
  if (!name) return;
  await createSettingsPaymentMethod(name);
  await loadOptions();
  paymentMethod.value = name;
  newPaymentName.value = '';
  addingPayment.value = false;
}

function handleCancelNewPayment(): void {
  newPaymentName.value = '';
  addingPayment.value = false;
}

async function handleConfirmNewSource(): Promise<void> {
  const name = newSourceName.value.trim();
  if (!name) return;
  await createSettingsIncomeSource(name);
  await loadOptions();
  source.value = name;
  newSourceName.value = '';
  addingSource.value = false;
}

function handleCancelNewSource(): void {
  newSourceName.value = '';
  addingSource.value = false;
}

function handleSelectMerchant(item: SelectItem<string>): void {
  merchant.value = item.name;
  showMerchantPicker.value = false;
}

function handleSelectProduct(item: SelectItem<{ name: string; unitPrice: number; category: string }>): void {
  if (itemPickerLineIdx.value === null) return;
  const line = items.value[itemPickerLineIdx.value];
  if (line && item.raw) {
    line.name = item.raw.name;
    line.unitPrice = item.raw.unitPrice;
    if (item.raw.category && expenseCategories.value.some((c) => c.name === item.raw!.category)) {
      line.category = item.raw.category;
    }
  }
  itemPickerLineIdx.value = null;
}

function handleSymbolSelect(payload: SymbolSearchSelectPayload): void {
  symbol.value = payload.symbol;
  assetName.value = payload.assetName;
}

function swapTransferAccounts(): void {
  const tmp = fromAccountId.value;
  fromAccountId.value = toAccountId.value;
  toAccountId.value = tmp;
  const tmpCur = externalFromCurrency.value;
  externalFromCurrency.value = externalToCurrency.value;
  externalToCurrency.value = tmpCur;
}

function handleInvoiceParsed(payload: ParsedInvoiceResult): void {
  if (payload.merchant) merchant.value = payload.merchant;
  if (payload.date) date.value = payload.date;
  const defaultCat = resolvePreferredCategory(expenseCategories.value);
  const validExpSet = new Set(expenseCategories.value.map((c) => c.name));
  const parsedLines: UnifiedExpenseLine[] = [];
  for (let i = 0; i < (payload.items?.length ?? 0); i++) {
    const it = payload.items[i];
    const qty = Math.max(1, Number(it.quantity) || 1);
    const up = Number(it.unitPrice) || 0;
    const signedUnit = (Number(it.subtotal) || 0) < 0 ? -Math.abs(up) : up;
    parsedLines.push({
      id: `${Date.now()}-${i}`,
      type: 'item',
      name: it.name,
      category: it.category && validExpSet.has(it.category) ? it.category : defaultCat,
      quantity: qty,
      unitPrice: signedUnit,
      amount: qty * signedUnit,
    });
  }
  for (let j = 0; j < (payload.discounts?.length ?? 0); j++) {
    const d = payload.discounts![j];
    const amt = Math.abs(Number(d.amount) || 0);
    if (amt <= 0) continue;
    parsedLines.push({
      id: `${Date.now()}-d-${j}`,
      type: 'item',
      name: d.name || '折扣',
      category: d.category && validExpSet.has(d.category) ? d.category : defaultCat,
      quantity: 1,
      unitPrice: -amt,
      amount: -amt,
    });
  }
  if (parsedLines.length > 0) items.value = parsedLines;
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
      const q = effectiveShares.value;
      const p = Number(unitPrice.value);
      if (!sym || !Number.isFinite(q) || q <= 0 || !Number.isFinite(p) || p <= 0) {
        formError.value = '請填寫標的、股數與單價';
        return;
      }
      if (isSellTrade.value && q > totalAvailableShares.value) {
        formError.value = `賣出股數超過持倉（剩 ${totalAvailableShares.value} 股）`;
        return;
      }
      let lotAllocations: Array<{ lotId: string; quantity: number }> | undefined;
      if (isSellTrade.value && allocationMode.value === 'manual') {
        lotAllocations = availableSellLots.value
          .map((l) => ({ lotId: l.id, quantity: Number(manualLotQty.value[l.id]) || 0 }))
          .filter((a) => a.quantity > 0);
        const allocSum = lotAllocations.reduce((s, a) => s + a.quantity, 0);
        if (Math.abs(allocSum - q) > 1e-6) {
          formError.value = `指定批次合計 ${allocSum} 股，需等於 ${q} 股`;
          return;
        }
      }
      await props.repository.saveTransaction({
        id: props.editTarget?.id,
        accountId: accountId.value,
        type: entryType.value,
        category: category.value,
        date: date.value,
        amount: tradeTotalAmount.value,
        symbol: sym,
        assetName: assetName.value.trim() || sym,
        quantity: q,
        unitPrice: p,
        fee: Number(fee.value) || 0,
        tax: isSellTrade.value ? Number(tax.value) || 0 : 0,
        realizedPnl: isSellTrade.value ? sellPreview.value?.pnl : undefined,
        allocationMode: isSellTrade.value ? allocationMode.value : undefined,
        lotAllocations,
        settlementStatus: 'settled',
        note: note.value.trim() || undefined,
      });
      emit('saved');
      return;
    }

    const gross = Number(amount.value);
    if (!Number.isFinite(gross) || gross <= 0) {
      formError.value = '請輸入有效金額';
      return;
    }
    await props.repository.saveTransaction({
      id: props.editTarget?.id,
      accountId: accountId.value,
      type: entryType.value,
      category: category.value,
      date: date.value,
      amount: dividendNetAmount.value,
      symbol: symbol.value.trim().toUpperCase() || undefined,
      assetName: assetName.value.trim() || undefined,
      fee: Number(fee.value) || 0,
      settlementStatus: 'settled',
      note: note.value.trim() || undefined,
    });
    emit('saved');
    return;
  }

  if (entryType.value === 'expense') {
    const normalizedLines: UnifiedExpenseLine[] = items.value
      .filter(
        (it) =>
          String(it.unitPrice) !== '' &&
          Number.isFinite(Number(it.unitPrice)) &&
          (it.name.trim() !== '' || it.category !== '' || Number(it.unitPrice) !== 0),
      )
      .map((it) => {
        const qty = Math.max(1, Number(it.quantity) || 1);
        const up = Number(it.unitPrice) || 0;
        return { ...it, type: 'item', quantity: qty, unitPrice: up, amount: qty * up };
      });
    const total = normalizedLines.reduce((s, it) => s + it.amount, 0);
    if (normalizedLines.length === 0 || !Number.isFinite(total)) {
      formError.value = '請輸入有效品項單價';
      return;
    }
    if (!merchant.value.trim()) {
      formError.value = '請輸入店家';
      return;
    }

    const validExpCats = new Set(expenseCategories.value.map((c) => c.name));
    if (validExpCats.size === 0) {
      formError.value = '請先新增支出分類';
      return;
    }
    for (const line of normalizedLines) {
      if (!line.category || !validExpCats.has(line.category)) {
        formError.value = line.category
          ? `分類「${line.category}」不存在於資料庫`
          : '請為品項選擇分類';
        return;
      }
    }

    const validPms = new Set(paymentMethods.value.map((p) => p.name));
    if (validPms.size === 0) {
      formError.value = '請先新增支付方式';
      return;
    }
    if (!paymentMethod.value || !validPms.has(paymentMethod.value)) {
      formError.value = paymentMethod.value
        ? `支付方式「${paymentMethod.value}」不存在於資料庫`
        : '請選擇支付方式';
      return;
    }

    const primaryCat = normalizedLines[0]?.category || '';

    if (isForeignCard.value) {
      if (!foreignCurrency.value) {
        formError.value = '請先於設定新增外幣';
        return;
      }
      const settledBase = pendingTwdAmount.value.trim() === '' ? null : Number(pendingTwdAmount.value);
      const cardFee = Number(foreignFee.value) || 0;
      const isPending = settledBase === null || !Number.isFinite(settledBase) || settledBase <= 0;
      const settledTotal = isPending ? null : Math.round(settledBase + cardFee);

      let mappedItems: UnifiedExpenseLine[];
      if (!isPending && settledTotal !== null && total !== 0) {
        let rem = settledTotal;
        mappedItems = normalizedLines.map((it, i) => {
          const orig = it.amount;
          if (i === normalizedLines.length - 1) {
            return { ...it, foreignAmount: orig, amount: rem };
          }
          const share = Math.round((orig / total) * settledTotal);
          rem -= share;
          return { ...it, foreignAmount: orig, amount: share };
        });
      } else {
        mappedItems = normalizedLines.map((it) => ({ ...it, foreignAmount: it.amount }));
      }

      await props.repository.saveTransaction({
        id: props.editTarget?.id,
        accountId: accountId.value,
        type: 'expense',
        category: primaryCat,
        date: date.value,
        amount: settledTotal,
        fee: isPending ? 0 : cardFee,
        merchant: merchant.value.trim() || undefined,
        paymentMethod: paymentMethod.value,
        items: mappedItems,
        foreignCurrency: foreignCurrency.value,
        foreignAmount: total,
        exchangeRate: settledTotal !== null && total !== 0 ? settledTotal / total : undefined,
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
      category: primaryCat,
      date: date.value,
      amount: total,
      merchant: merchant.value.trim() || undefined,
      paymentMethod: paymentMethod.value,
      items: normalizedLines,
      settlementStatus: 'settled',
      note: note.value.trim() || undefined,
    });
    emit('saved');
    return;
  }

  const validIncCats = new Set(incomeCategories.value.map((c) => c.name));
  if (validIncCats.size === 0) {
    formError.value = '請先新增收入分類';
    return;
  }
  if (!category.value || !validIncCats.has(category.value)) {
    formError.value = category.value
      ? `分類「${category.value}」不存在於資料庫`
      : '請選擇收入分類';
    return;
  }
  const validSources = new Set(incomeSources.value.map((s) => s.name));
  if (validSources.size === 0) {
    formError.value = '請先新增收入來源';
    return;
  }
  if (!source.value || !validSources.has(source.value)) {
    formError.value = source.value
      ? `收入來源「${source.value}」不存在於資料庫`
      : '請選擇收入來源';
    return;
  }

  const incAmt = Number(amount.value);
  if (!Number.isFinite(incAmt)) {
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
    source: source.value.trim(),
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
            <option v-for="c in currencies" :key="c.code" :value="c.code">{{ c.label }}</option>
          </select>
        </div>
        <div v-if="toAccountId === EXTERNAL_FUND_ACCOUNT_ID">
          <label for="ext-to-cur" class="block text-xs font-semibold text-sand-muted mb-1">轉入幣別</label>
          <select
            id="ext-to-cur"
            v-model="externalToCurrency"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
          >
            <option v-for="c in currencies" :key="c.code" :value="c.code">{{ c.label }}</option>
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
            轉出金額（{{ getCurrencyLabelFromList(fromCurrency, currencies) }}）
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
            轉入金額（{{ getCurrencyLabelFromList(toCurrency, currencies) }}）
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
              ? `1 ${getCurrencyLabelFromList(toCurrency, currencies)} = ${computedExchangeRate.toFixed(4)} ${getCurrencyLabelFromList(fromCurrency, currencies)}`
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
              {{ a.name }}（{{ getCurrencyLabelFromList(a.currency, currencies) }}）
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

      <div v-if="isInvestment">
        <div class="text-xs font-semibold text-sand-muted mb-1.5">分類</div>
        <div class="flex flex-wrap gap-1.5" aria-label="分類選擇">
          <button
            v-for="cat in investmentCategories"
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
        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <label for="entry-merchant" class="text-xs font-semibold text-sand-muted">店家</label>
            <button
              v-if="merchantHistory.length > 0"
              type="button"
              data-testid="btn-pick-merchant"
              class="inline-flex items-center gap-0.5 text-xs font-bold text-primary-600"
              @click="showMerchantPicker = true"
            >
              <ListFilter class="w-3.5 h-3.5" /> 選擇
            </button>
          </div>
          <input
            id="entry-merchant"
            v-model="merchant"
            type="text"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
          />
          <div v-if="preferredMerchants.length > 0" class="flex flex-wrap gap-1 pt-0.5">
            <button
              v-for="m in preferredMerchants"
              :key="m"
              type="button"
              class="px-2 py-0.5 rounded-md bg-sand-soft text-xs font-medium text-sand-ink hover:bg-primary-50"
              @click="merchant = m"
            >
              ★ {{ m }}
            </button>
          </div>
        </div>

        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <label for="entry-payment" class="text-xs font-semibold text-sand-muted">支付方式</label>
            <button
              v-if="paymentMethods.length > 0 && !addingPayment"
              type="button"
              data-testid="btn-inline-add-payment"
              class="inline-flex items-center gap-0.5 text-xs font-bold text-primary-600"
              @click="addingPayment = true"
            >
              <Plus class="w-3.5 h-3.5" /> 新增
            </button>
          </div>
          <div v-if="addingPayment || paymentMethods.length === 0" class="flex gap-2">
            <input
              v-model="newPaymentName"
              type="text"
              placeholder="輸入支付方式"
              class="flex-1 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
            <button
              type="button"
              data-testid="btn-confirm-inline-payment"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold shrink-0"
              @click="handleConfirmNewPayment"
            >
              加入
            </button>
            <button
              v-if="paymentMethods.length > 0"
              type="button"
              data-testid="btn-cancel-inline-payment"
              class="px-2.5 py-2 rounded-lg border border-sand-border text-sand-muted text-xs font-semibold shrink-0"
              @click="handleCancelNewPayment"
            >
              取消
            </button>
          </div>
          <select
            v-else
            id="entry-payment"
            v-model="paymentMethod"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
          >
            <option v-for="pm in paymentMethods" :key="pm.id" :value="pm.name">{{ pm.name }}</option>
          </select>
        </div>

        <div class="space-y-2.5 pt-1 border-t border-sand-border">
          <div class="flex items-center justify-between">
            <span class="text-xs font-semibold text-sand-muted">
              品項（{{
                isForeignCard && foreignCurrency
                  ? getCurrencyLabelFromList(foreignCurrency, currencies)
                  : getCurrencyLabelFromList(activeAccount?.currency || BASE_CURRENCY_CODE, currencies)
              }}）
            </span>
            <div class="flex items-center gap-3">
              <button
                v-if="expenseCategories.length > 0 && !addingCategory"
                type="button"
                data-testid="btn-inline-add-category"
                class="inline-flex items-center gap-0.5 text-xs font-bold text-sand-muted hover:text-primary-600"
                @click="addingCategory = true; addingCategoryForLineIdx = null;"
              >
                <Plus class="w-3.5 h-3.5" /> 新增分類
              </button>
              <button
                type="button"
                data-testid="btn-add-expense-line"
                class="inline-flex items-center gap-0.5 text-xs font-bold text-primary-600"
                @click="addExpenseLine()"
              >
                <Plus class="w-3.5 h-3.5" /> 新增品項
              </button>
            </div>
          </div>

          <div v-if="addingCategory || expenseCategories.length === 0" class="flex gap-2">
            <input
              v-model="newCategoryName"
              type="text"
              placeholder="輸入支出分類"
              class="flex-1 rounded-lg bg-sand-bg border border-primary-200 px-2.5 py-2 text-xs font-semibold"
            />
            <button
              type="button"
              data-testid="btn-confirm-inline-category"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold shrink-0"
              @click="handleConfirmNewCategory"
            >
              加入
            </button>
            <button
              v-if="expenseCategories.length > 0"
              type="button"
              data-testid="btn-cancel-inline-category"
              class="px-2.5 py-2 rounded-lg border border-sand-border text-sand-muted text-xs font-semibold shrink-0"
              @click="handleCancelNewCategory"
            >
              取消
            </button>
          </div>

          <div
            v-for="(line, idx) in items"
            :key="line.id"
            class="rounded-lg border border-sand-border bg-sand-bg p-2.5 space-y-2"
          >
            <div class="space-y-1">
              <div class="flex items-center justify-between">
                <span class="text-[11px] font-semibold text-sand-muted">品名</span>
                <div class="flex items-center gap-2">
                  <button
                    v-if="merchantItems.length > 0"
                    type="button"
                    data-testid="btn-pick-product"
                    class="inline-flex items-center gap-0.5 text-xs font-bold text-primary-600"
                    @click="itemPickerLineIdx = idx"
                  >
                    <ListFilter class="w-3.5 h-3.5" /> 選擇
                  </button>
                  <button
                    v-if="items.length > 1"
                    type="button"
                    aria-label="移除品項"
                    class="p-0.5 text-sand-muted hover:text-rose-600"
                    @click="removeExpenseLine(idx)"
                  >
                    <Trash2 class="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              <input
                v-model="line.name"
                type="text"
                placeholder="品名"
                class="w-full rounded-md bg-white border border-sand-border px-2 py-1.5 text-xs font-semibold"
              />
            </div>

            <div class="grid grid-cols-3 gap-2">
              <div class="space-y-1">
                <span class="block text-[11px] font-semibold text-sand-muted">分類</span>
                <select
                  v-if="expenseCategories.length > 0"
                  v-model="line.category"
                  aria-label="品項分類"
                  class="w-full rounded-md bg-white border border-sand-border px-1.5 py-1.5 text-xs font-semibold"
                >
                  <option v-for="c in expenseCategories" :key="c.id" :value="c.name">{{ c.name }}</option>
                </select>
                <div
                  v-else
                  class="rounded-md bg-white/70 border border-dashed border-sand-border px-2 py-1.5 text-xs text-sand-muted"
                >
                  請先新增
                </div>
              </div>
              <div class="space-y-1">
                <span class="block text-[11px] font-semibold text-sand-muted">數量</span>
                <input
                  v-model.number="line.quantity"
                  type="number"
                  min="1"
                  inputmode="decimal"
                  aria-label="數量"
                  placeholder="數量"
                  class="w-full rounded-md bg-white border border-sand-border px-2 py-1.5 text-xs font-semibold tabular-nums"
                />
              </div>
              <div class="space-y-1">
                <span class="block text-[11px] font-semibold text-sand-muted">單價</span>
                <input
                  v-model.number="line.unitPrice"
                  type="number"
                  step="any"
                  inputmode="decimal"
                  aria-label="單價"
                  placeholder="單價"
                  class="w-full rounded-md bg-white border border-sand-border px-2 py-1.5 text-xs font-bold tabular-nums"
                />
              </div>
            </div>
          </div>

          <div class="flex justify-between text-xs font-bold pt-1">
            <span class="text-sand-muted">合計</span>
            <span class="tabular-nums">
              {{
                getCurrencySymbolFromList(
                  isForeignCard && foreignCurrency ? foreignCurrency : (activeAccount?.currency || BASE_CURRENCY_CODE),
                  currencies,
                )
              }}{{ dailyItemsTotal.toLocaleString('zh-TW', { maximumFractionDigits: 2 }) }}
            </span>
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
          <div v-if="isForeignCard">
            <div v-if="foreignCurrencyOptions.length === 0" class="text-xs font-semibold text-gold-text">
              請先於設定新增外幣
            </div>
            <div v-else class="grid grid-cols-3 gap-2 pt-1">
              <div>
                <label for="foreign-currency" class="block text-xs font-semibold text-sand-muted mb-1">外幣幣別</label>
                <select
                  id="foreign-currency"
                  v-model="foreignCurrency"
                  class="w-full rounded-lg bg-white border border-sand-border px-2 py-1.5 text-xs font-semibold"
                >
                  <option v-for="cur in foreignCurrencyOptions" :key="cur.code" :value="cur.code">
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
        </div>
      </template>

      <template v-else-if="!isInvestment && entryType === 'income'">
        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <span class="text-xs font-semibold text-sand-muted">分類</span>
            <button
              v-if="dailyCategoryList.length > 0 && !addingCategory"
              type="button"
              data-testid="btn-inline-add-income-category"
              class="inline-flex items-center gap-0.5 text-xs font-bold text-primary-600"
              @click="addingCategory = true; addingCategoryForLineIdx = null;"
            >
              <Plus class="w-3.5 h-3.5" /> 新增
            </button>
          </div>
          <div v-if="addingCategory || dailyCategoryList.length === 0" class="flex gap-2">
            <input
              v-model="newCategoryName"
              type="text"
              placeholder="輸入收入分類"
              class="flex-1 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
            <button
              type="button"
              data-testid="btn-confirm-inline-income-category"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold shrink-0"
              @click="handleConfirmNewCategory"
            >
              加入
            </button>
            <button
              v-if="dailyCategoryList.length > 0"
              type="button"
              data-testid="btn-cancel-inline-income-category"
              class="px-2.5 py-2 rounded-lg border border-sand-border text-sand-muted text-xs font-semibold shrink-0"
              @click="handleCancelNewCategory"
            >
              取消
            </button>
          </div>
          <div v-else class="flex flex-wrap gap-1.5">
            <button
              v-for="cat in dailyCategoryList"
              :key="cat.id"
              type="button"
              class="px-3 py-1 rounded-md text-xs font-semibold"
              :class="category === cat.name ? 'bg-primary-600 text-white' : 'bg-sand-soft text-sand-muted'"
              @click="category = cat.name"
            >
              {{ cat.name }}
            </button>
          </div>
        </div>

        <div class="space-y-1.5">
          <div class="flex items-center justify-between">
            <label for="entry-source" class="text-xs font-semibold text-sand-muted">來源</label>
            <button
              v-if="incomeSources.length > 0 && !addingSource"
              type="button"
              data-testid="btn-inline-add-source"
              class="inline-flex items-center gap-0.5 text-xs font-bold text-primary-600"
              @click="addingSource = true"
            >
              <Plus class="w-3.5 h-3.5" /> 新增
            </button>
          </div>
          <div v-if="addingSource || incomeSources.length === 0" class="flex gap-2">
            <input
              v-model="newSourceName"
              type="text"
              placeholder="輸入收入來源"
              class="flex-1 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
            <button
              type="button"
              data-testid="btn-confirm-inline-source"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold shrink-0"
              @click="handleConfirmNewSource"
            >
              加入
            </button>
            <button
              v-if="incomeSources.length > 0"
              type="button"
              data-testid="btn-cancel-inline-source"
              class="px-2.5 py-2 rounded-lg border border-sand-border text-sand-muted text-xs font-semibold shrink-0"
              @click="handleCancelNewSource"
            >
              取消
            </button>
          </div>
          <select
            v-else
            id="entry-source"
            v-model="source"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
          >
            <option v-for="s in incomeSources" :key="s.id" :value="s.name">{{ s.name }}</option>
          </select>
        </div>

        <div>
          <label for="entry-amount" class="block text-xs font-semibold text-sand-muted mb-1">
            金額（{{ getCurrencyLabelFromList(activeAccount?.currency || BASE_CURRENCY_CODE, currencies) }}）
          </label>
          <input
            id="entry-amount"
            v-model="amount"
            type="number"
            inputmode="decimal"
            class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-sm font-bold tabular-nums"
          />
        </div>
      </template>

      <template v-else-if="isStockTrade">
        <div>
          <label for="inv-symbol" class="block text-xs font-semibold text-sand-muted mb-1">交易標的</label>
          <SymbolSearchInput
            id="inv-symbol"
            v-model="symbol"
            v-model:asset-name="assetName"
            :quick-chips="quickSymbolChips"
            :local-symbols="savedSymbols"
            placeholder="輸入代號或名稱"
            @select="handleSymbolSelect"
          />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <div class="flex items-center justify-between mb-1">
              <label for="inv-qty" class="text-xs font-semibold text-sand-muted">成交數量</label>
              <div v-if="isTwStockAccount" class="inline-flex rounded bg-sand-soft p-0.5 text-xs font-semibold">
                <button
                  type="button"
                  class="px-1.5 rounded"
                  :class="quantityUnit === 'share' ? 'bg-white text-primary-600' : 'text-sand-muted'"
                  @click="quantityUnit = 'share'"
                >
                  股
                </button>
                <button
                  type="button"
                  class="px-1.5 rounded"
                  :class="quantityUnit === 'lot' ? 'bg-white text-primary-600' : 'text-sand-muted'"
                  @click="quantityUnit = 'lot'"
                >
                  張
                </button>
              </div>
            </div>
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
                placeholder="股數"
                class="w-24 rounded-md bg-white border border-sand-border px-2 py-1 text-xs font-bold tabular-nums"
              />
            </div>
          </div>

          <div
            v-if="sellPreview"
            data-testid="sell-pnl-preview"
            class="rounded-lg bg-primary-50 px-3 py-2 flex items-center justify-between text-xs font-semibold"
          >
            <span class="text-primary-700">預估損益</span>
            <span class="tabular-nums font-bold" :class="sellPreview.pnl >= 0 ? 'text-emerald-700' : 'text-rose-600'">
              {{ sellPreview.pnl >= 0 ? '+' : '' }}{{ sellPreview.pnl.toLocaleString('zh-TW', { maximumFractionDigits: 2 }) }}
            </span>
          </div>
        </div>

        <div class="flex items-center justify-between pt-2 border-t border-sand-border text-sm font-bold">
          <span class="text-sand-muted text-xs">總金額</span>
          <span class="tabular-nums">
            {{ getCurrencySymbolFromList(activeAccount?.currency || BASE_CURRENCY_CODE, currencies)
            }}{{ tradeTotalAmount.toLocaleString('zh-TW', { maximumFractionDigits: 2 }) }}
          </span>
        </div>
      </template>

      <template v-else>
        <div>
          <label for="inv-div-symbol" class="block text-xs font-semibold text-sand-muted mb-1">交易標的</label>
          <SymbolSearchInput
            id="inv-div-symbol"
            v-model="symbol"
            v-model:asset-name="assetName"
            :quick-chips="quickSymbolChips"
            :local-symbols="savedSymbols"
            placeholder="選填代號或名稱"
            @select="handleSymbolSelect"
          />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="inv-div-amount" class="block text-xs font-semibold text-sand-muted mb-1">配息總額</label>
            <input
              id="inv-div-amount"
              v-model="amount"
              type="number"
              inputmode="decimal"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-sm font-bold tabular-nums"
            />
          </div>
          <div>
            <label for="inv-div-fee" class="block text-xs font-semibold text-sand-muted mb-1">預扣稅費</label>
            <input
              id="inv-div-fee"
              v-model="fee"
              type="number"
              inputmode="decimal"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-sm font-semibold tabular-nums"
            />
          </div>
        </div>
        <div class="flex justify-between text-xs font-bold pt-1 border-t border-sand-border">
          <span class="text-sand-muted">實領淨額</span>
          <span class="tabular-nums">
            {{ getCurrencySymbolFromList(activeAccount?.currency || BASE_CURRENCY_CODE, currencies)
            }}{{ dividendNetAmount.toLocaleString('zh-TW', { maximumFractionDigits: 2 }) }}
          </span>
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
      :categories="expenseCategories.map((c) => c.name)"
      @close="showScanner = false"
      @parsed="handleInvoiceParsed"
    />

    <SelectModal
      :is-open="showMerchantPicker"
      title="選擇店家"
      :items="merchantSelectItems"
      @select="handleSelectMerchant"
      @close="showMerchantPicker = false"
    />

    <SelectModal
      :is-open="itemPickerLineIdx !== null"
      title="歷史品項"
      :items="productSelectItems"
      @select="handleSelectProduct"
      @close="itemPickerLineIdx = null"
    />
  </form>
</template>
