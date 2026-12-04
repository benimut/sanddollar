<script setup lang="ts">
/**
 * @file InvestmentTradeForm.vue
 * @description 投資買入／賣出交易表單元件
 *
 * 核心職責：
 * 1. 支援買入／賣出切換，以及台股「張／股」切換（1 張 = 1000 股）與美股高精度小數股數（如 0.125 股）。
 * 2. 買入時即時計算指定日期之帳戶幣別可用餘額與預估餘額；若將產生負餘額（含手續費與交易稅），顯示非阻斷提醒與缺口並提供引導至資金異動（goToCash），同時仍允許直接送出記帳。
 * 3. 賣出時整合 LotAllocationPicker，支援 FIFO 自動填滿與手動個別辨認批次，並即時預覽結轉成本與預估已實現損益。
 * 4. 儲存前執行 validateLedgerMutation 全時間軸防呆檢核，確保絕不破壞庫存完整性（允許負現金餘額）。
 */

import { ref, computed, watch, onMounted, useId } from 'vue';
import {
  investmentDb,
  getInvestmentAccounts,
  getInvestmentEvents,
  getInvestmentSymbols,
  upsertInvestmentSymbol,
  addInvestmentEvent,
  updateInvestmentEvent,
} from '@/db/investmentDb';
import { useInvestmentPreferences } from '@/investment/composables/useInvestmentPreferences';
import {
  replayLedger,
  validateLedgerMutation,
  getAvailableLotsForSell,
  computeFifoAllocations,
  EVENT_TYPE_PRIORITY,
  LEDGER_EPSILON,
} from '@/investment/engine/ledgerEngine';
import { getTodayDateString } from '@/utils/date';
import {
  INVESTMENT_CURRENCIES,
  INVESTMENT_ASSET_TYPE_OPTIONS,
  type InvestmentAccount,
  type InvestmentAssetType,
  type InvestmentEvent,
  type InvestmentFormPreset,
  type InvestmentSymbolRecord,
  type InvestmentTradeKind,
  type LotAllocationItem,
  type LotAllocationMode,
  type OpenLot,
} from '@/types/investment';
import SelectModal, { type SelectItem } from '@/components/SelectModal.vue';
import LotAllocationPicker from './LotAllocationPicker.vue';

type TradeFormMode = 'buy' | 'sell' | 'ipo';

const props = withDefaults(
  defineProps<{
    /** 預設選取之投資帳戶 ID */
    initialAccountId?: number;
    /** 預設買賣方向（'buy' 或 'sell'） */
    initialSide?: 'buy' | 'sell';
    /** 預設買入交易種類（'market' 或 'ipo'） */
    initialTradeKind?: InvestmentTradeKind;
    /** 跨頁帶入預填設定 */
    preset?: InvestmentFormPreset;
    /** 編輯既有事件資料（有值即進入編輯模式） */
    editEvent?: InvestmentEvent | null;
  }>(),
  {},
);

const emit = defineEmits<{
  (e: 'saved', event: InvestmentEvent): void;
  (e: 'cancel'): void;
  (e: 'goToCash', payload: { accountId: number; currency: string; shortage: number }): void;
}>();

const uid = useId();
const { preferredSymbols } = useInvestmentPreferences();

/** 是否處於編輯模式 */
const isEditMode = computed(() => Boolean(props.editEvent?.id));

/** 資料庫中所有投資帳戶、事件與已管理標的字典 */
const accounts = ref<InvestmentAccount[]>([]);
const allEvents = ref<InvestmentEvent[]>([]);
const managedSymbols = ref<InvestmentSymbolRecord[]>([]);
const isSymbolModalOpen = ref(false);
const isLoading = ref(false);
const isSubmitting = ref(false);
const submitError = ref('');

/** 表單欄位狀態 */
const tradeMode = ref<TradeFormMode>('buy');
const tradeSide = computed<'buy' | 'sell'>(() => (tradeMode.value === 'sell' ? 'sell' : 'buy'));
const accountId = ref<number | string>('');
const numericAccountId = computed<number | null>(() => {
  if (typeof accountId.value === 'number') {
    return Number.isFinite(accountId.value) ? accountId.value : null;
  }
  if (typeof accountId.value === 'string' && accountId.value.trim() !== '') {
    const parsed = Number(accountId.value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
});
const assetType = ref<InvestmentAssetType>('tw_stock');
const currency = ref<string>('TWD');
const currencyManuallyChanged = ref(false);
const date = ref<string>(getTodayDateString());
const symbol = ref<string>('');
const assetName = ref<string>('');
const lastAutoFilledName = ref<string>('');
const isInitializingFromProps = ref(false);
const unitMode = ref<'share' | 'lot'>('share');
const rawQuantity = ref<string>('');
const unitPrice = ref<string>('');
const fee = ref<string>('0');
const tax = ref<string>('0');
const note = ref<string>('');

/** IPO 申購外部資金選項（僅新增 IPO 模式使用） */
const useExternalFunding = ref<boolean>(false);
const externalFundingTwd = ref<string>('');

/** 賣出批次配對狀態 */
const allocationMode = ref<LotAllocationMode>('fifo');
const lotAllocations = ref<LotAllocationItem[]>([]);

/** SelectModal 標的清單選項（整合資料庫標的字典與歷史事件既有標的） */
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

/**
 * 依標的代號大小寫無關比對資料庫與歷史事件，解析對應標的名稱
 */
function resolveAssetNameForSymbol(sym: string): string {
  const normalized = sym.trim().toUpperCase();
  if (!normalized) return '';
  const matched = symbolModalItems.value.find(
    (it) => it.name.trim().toUpperCase() === normalized,
  );
  return matched?.detail?.trim() ?? '';
}

/** 開啟全螢幕標的挑選彈窗 */
function openSymbolModal(): void {
  isSymbolModalOpen.value = true;
}

/** 處理全螢幕彈窗選定標的（同步帶入代號與對應名稱） */
function handleSelectSymbolItem(item: SelectItem<InvestmentSymbolRecord>): void {
  const nextSymbol = item.raw?.symbol ?? item.name;
  symbol.value = nextSymbol;
  const resolved = item.raw?.assetName?.trim() || resolveAssetNameForSymbol(nextSymbol);
  if (resolved) {
    assetName.value = resolved;
    lastAutoFilledName.value = resolved;
  }
  isSymbolModalOpen.value = false;
}

/** 點擊快捷或偏好標的代號時同步嘗試帶入資料庫標的名稱 */
function applyQuickSymbol(sym: string): void {
  symbol.value = sym;
  const resolved = resolveAssetNameForSymbol(sym);
  if (resolved) {
    assetName.value = resolved;
    lastAutoFilledName.value = resolved;
  }
}

/** 切換交易模式（買入 / 賣出 / IPO 申購）並套用模式預設費用規則 */
function selectTradeMode(mode: TradeFormMode): void {
  tradeMode.value = mode;
  if (mode !== 'ipo') {
    useExternalFunding.value = false;
    externalFundingTwd.value = '';
  }
  if (mode === 'ipo') {
    tax.value = '0';
    if (!isEditMode.value) {
      fee.value = '0';
    }
  } else if (mode === 'buy') {
    tax.value = '0';
  }
}

/** 依據既有事件或預設參數初始化表單欄位 */
function initFromProps(): void {
  isInitializingFromProps.value = true;
  try {
    useExternalFunding.value = false;
    externalFundingTwd.value = '';
    const ev = props.editEvent;
    if (ev) {
      tradeMode.value = ev.type === 'sell' ? 'sell' : ev.tradeKind === 'ipo' ? 'ipo' : 'buy';
      accountId.value = ev.accountId;
      assetType.value = ev.assetType ?? 'tw_stock';
      currency.value = ev.currency || 'TWD';
      currencyManuallyChanged.value = true;
      date.value = ev.date || getTodayDateString();
      symbol.value = ev.symbol ?? '';
      assetName.value = ev.assetName ?? '';
      lastAutoFilledName.value = ev.assetName ?? '';
      unitMode.value = 'share';
      rawQuantity.value = ev.quantity !== undefined ? String(ev.quantity) : '';
      unitPrice.value = ev.unitPrice !== undefined ? String(ev.unitPrice) : '';
      fee.value = ev.fee !== undefined ? String(ev.fee) : '0';
      tax.value = tradeMode.value === 'ipo' ? '0' : (ev.tax !== undefined ? String(ev.tax) : '0');
      note.value = ev.note ?? '';
      allocationMode.value = ev.allocationMode ?? 'fifo';
      lotAllocations.value = ev.lotAllocations ? ev.lotAllocations.map((a) => ({ ...a })) : [];
      return;
    }

    const p = props.preset;
    const resolvedTradeKind = p?.tradeKind ?? props.initialTradeKind;
    if (resolvedTradeKind === 'ipo' && (p?.tradeSide ?? props.initialSide ?? 'buy') !== 'sell') {
      tradeMode.value = 'ipo';
    } else {
      tradeMode.value = p?.tradeSide ?? props.initialSide ?? 'buy';
    }
    if (p?.accountId !== undefined) {
      accountId.value = p.accountId;
    } else if (props.initialAccountId !== undefined) {
      accountId.value = props.initialAccountId;
    }
    assetType.value = p?.assetType ?? 'tw_stock';
    if (p?.currency) {
      currency.value = p.currency;
      currencyManuallyChanged.value = true;
    } else {
      currency.value = assetType.value === 'us_stock' || assetType.value === 'us_etf' ? 'USD' : 'TWD';
      currencyManuallyChanged.value = false;
    }
    date.value = getTodayDateString();
    symbol.value = p?.symbol ?? '';
    assetName.value = p?.assetName ?? '';
    lastAutoFilledName.value = p?.assetName ?? '';
    unitMode.value = 'share';
    rawQuantity.value = '';
    unitPrice.value = '';
    fee.value = '0';
    tax.value = '0';
    note.value = '';
    allocationMode.value = 'fifo';
    lotAllocations.value = [];
  } finally {
    isInitializingFromProps.value = false;
  }
}

/** 載入投資帳戶、所有投資事件與已管理標的字典 */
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

    if (numericAccountId.value === null && accList.length > 0 && accList[0].id !== undefined) {
      accountId.value = accList[0].id;
    }
    if (symbol.value.trim() && !assetName.value.trim()) {
      const resolved = resolveAssetNameForSymbol(symbol.value);
      if (resolved) {
        assetName.value = resolved;
        lastAutoFilledName.value = resolved;
      }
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
  () => [props.editEvent, props.preset, props.initialAccountId, props.initialSide, props.initialTradeKind] as const,
  () => {
    initFromProps();
  },
);

/** 當輸入已知標的代號時自動帶入／切換對應名稱（不覆蓋使用者手動輸入的自訂名稱） */
watch(symbol, (nextSym) => {
  if (isInitializingFromProps.value) return;
  const resolved = resolveAssetNameForSymbol(nextSym);
  const currentName = assetName.value.trim();
  if (resolved) {
    if (!currentName || currentName === lastAutoFilledName.value) {
      assetName.value = resolved;
      lastAutoFilledName.value = resolved;
    }
  } else if (currentName === lastAutoFilledName.value && lastAutoFilledName.value !== '') {
    assetName.value = '';
    lastAutoFilledName.value = '';
  }
});

/** 帳戶、標的代號、日期或買賣方向變動時，重設賣出批次配對狀態以即時刷新可用庫存 */
watch(
  () => [numericAccountId.value, symbol.value.trim().toUpperCase(), date.value, tradeSide.value] as const,
  () => {
    if (isInitializingFromProps.value) return;
    lotAllocations.value = [];
    allocationMode.value = 'fifo';
  },
);

/** 是否支援「張／股」切換（台股及台幣標的預設顯示） */
const supportsLotUnit = computed(
  () =>
    assetType.value === 'tw_stock' ||
    assetType.value === 'tw_etf' ||
    currency.value === 'TWD',
);

/** 切換資產類型時若使用者未手動修改幣別，自動帶入對應常用幣別 */
function handleAssetTypeChange(event: Event): void {
  const nextType = (event.target as HTMLSelectElement).value as InvestmentAssetType;
  assetType.value = nextType;
  if (!currencyManuallyChanged.value && !isEditMode.value) {
    if (nextType === 'us_stock' || nextType === 'us_etf') {
      currency.value = 'USD';
    } else if (nextType === 'tw_stock' || nextType === 'tw_etf') {
      currency.value = 'TWD';
    }
  }
  if (nextType !== 'tw_stock' && nextType !== 'tw_etf' && unitMode.value === 'lot') {
    unitMode.value = 'share';
  }
}

function handleCurrencyChange(event: Event): void {
  currency.value = (event.target as HTMLSelectElement).value;
  currencyManuallyChanged.value = true;
}

/** 換算後的實際交易股數 */
const actualQuantity = computed<number>(() => {
  const parsed = Number(rawQuantity.value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return unitMode.value === 'lot' ? parsed * 1000 : parsed;
});

const numericUnitPrice = computed<number>(() => {
  const parsed = Number(unitPrice.value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
});

const numericFee = computed<number>(() => {
  const parsed = Number(fee.value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
});

const numericTax = computed<number>(() => {
  const parsed = Number(tax.value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
});

/** 成交總金額（股數 * 單價） */
const principalAmount = computed(() => actualQuantity.value * numericUnitPrice.value);

/** 買入總扣款（含手續費與交易稅）或賣出實收淨額 */
const netCashImpact = computed(() => {
  if (tradeSide.value === 'buy') {
    return principalAmount.value + numericFee.value + numericTax.value;
  }
  return principalAmount.value - numericFee.value - numericTax.value;
});

/** 可選幣別清單（包含預設常用幣別與該帳戶既有外幣池幣別） */
const currencyOptions = computed<string[]>(() => {
  const set = new Set<string>(INVESTMENT_CURRENCIES);
  for (const ev of allEvents.value) {
    if (ev.currency) set.add(ev.currency);
    if (ev.toCurrency) set.add(ev.toCurrency);
  }
  if (currency.value) set.add(currency.value);
  return Array.from(set);
});

/** 計算截至選取交易日期（依同日確定性優先序排除晚於該交易類型）的帳戶現金可用餘額 */
const availableCashAsOfDate = computed<number>(() => {
  if (numericAccountId.value === null || !date.value) return 0;
  const targetPrio = EVENT_TYPE_PRIORITY[tradeSide.value];
  const filtered = allEvents.value.filter((ev) => {
    if (isEditMode.value && ev.id === props.editEvent?.id) return false;
    if (ev.date < date.value) return true;
    if (ev.date > date.value) return false;
    return (EVENT_TYPE_PRIORITY[ev.type] ?? 99) < targetPrio;
  });

  const replay = replayLedger(accounts.value, filtered);
  return replay.accountStates[numericAccountId.value]?.cashPools[currency.value]?.balance ?? 0;
});

/** 是否啟用 IPO 申購「來自外部資金」 */
const isIpoExternalFunding = computed<boolean>(
  () => !isEditMode.value && tradeMode.value === 'ipo' && useExternalFunding.value,
);

/** IPO 外部資金對應之等值新台幣金額 */
const externalFundingTwdAmount = computed<number>(() => {
  if (!isIpoExternalFunding.value) return 0;
  if (currency.value === 'TWD') {
    return netCashImpact.value;
  }
  const parsed = Number(externalFundingTwd.value);
  return Number.isFinite(parsed) ? parsed : 0;
});

/** 買入後預估現金餘額（允許負值） */
const estimatedBalanceAfterBuy = computed<number>(
  () => availableCashAsOfDate.value - netCashImpact.value,
);

/** 買入資金不足缺口（大於 0 代表將產生負餘額） */
const buyCashShortage = computed<number>(() => {
  if (tradeSide.value !== 'buy' || isIpoExternalFunding.value) return 0;
  if (netCashImpact.value <= 0) return 0;
  const diff = netCashImpact.value - Math.max(0, availableCashAsOfDate.value);
  return diff > LEDGER_EPSILON ? diff : 0;
});

/** 本次買入是否將使現金池處於負餘額 */
const willBeNegativeCash = computed<boolean>(
  () =>
    tradeSide.value === 'buy' &&
    !isIpoExternalFunding.value &&
    netCashImpact.value > 0 &&
    estimatedBalanceAfterBuy.value < -LEDGER_EPSILON,
);

/** 賣出可用買進批次清單 */
const availableLots = computed<OpenLot[]>(() => {
  if (tradeSide.value !== 'sell') return [];
  const cleanSymbol = symbol.value.trim();
  if (numericAccountId.value === null || !cleanSymbol || !date.value) return [];
  return getAvailableLotsForSell(
    accounts.value,
    allEvents.value,
    numericAccountId.value,
    cleanSymbol,
    date.value,
    props.editEvent?.id,
  );
});

/** 該帳戶在目標日期的所有可用標的清單（供快速點選帶入） */
const holdingSymbolsHint = computed<string[]>(() => {
  if (tradeSide.value !== 'sell' || numericAccountId.value === null || !date.value) return [];
  const filtered = allEvents.value.filter(
    (ev) => ev.date <= date.value && ev.id !== props.editEvent?.id,
  );
  const res = replayLedger(accounts.value, filtered);
  const set = new Set<string>();
  for (const lot of res.openLots) {
    if (lot.accountId === numericAccountId.value && lot.remainingQuantity > LEDGER_EPSILON) {
      set.add(lot.symbol);
    }
  }
  return Array.from(set);
});

/** 偏好標的與持倉快捷標的合併清單（賣出時與持有標的去重並列，偏好標的標示 ★） */
const quickSymbolChips = computed<Array<{ symbol: string; isPreferred: boolean }>>(() => {
  const seen = new Set<string>();
  const chips: Array<{ symbol: string; isPreferred: boolean }> = [];
  for (const sym of preferredSymbols.value) {
    const clean = sym.trim();
    if (!clean) continue;
    const key = clean.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    chips.push({ symbol: clean, isPreferred: true });
  }
  if (tradeSide.value === 'sell') {
    for (const sym of holdingSymbolsHint.value) {
      const clean = sym.trim();
      if (!clean) continue;
      const key = clean.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      chips.push({ symbol: clean, isPreferred: false });
    }
  }
  return chips;
});

/** 賣出實際生效的沖銷批次（若尚未手動指定且模式為 fifo，使用 FIFO 試算） */
const effectiveSellAllocations = computed<LotAllocationItem[]>(() => {
  if (tradeSide.value !== 'sell') return [];
  if (allocationMode.value === 'manual' || lotAllocations.value.length > 0) {
    return lotAllocations.value;
  }
  return computeFifoAllocations(availableLots.value, actualQuantity.value);
});

/** 賣出預估結轉原幣成本 */
const estimatedCostBasis = computed<number>(() => {
  if (tradeSide.value !== 'sell') return 0;
  const lotMap = new Map(availableLots.value.map((l) => [l.buyEventId, l]));
  let total = 0;
  for (const alloc of effectiveSellAllocations.value) {
    const lot = lotMap.get(alloc.buyEventId);
    if (!lot || alloc.quantity <= 0) continue;
    if (lot.remainingQuantity - alloc.quantity <= LEDGER_EPSILON) {
      total += lot.remainingCost;
    } else {
      total += lot.remainingCost * (alloc.quantity / lot.remainingQuantity);
    }
  }
  return total;
});

/** 賣出預估原幣已實現損益 */
const estimatedRealizedPnl = computed<number>(() => {
  if (tradeSide.value !== 'sell') return 0;
  return netCashImpact.value - estimatedCostBasis.value;
});

/** 賣出總可用庫存 */
const totalSellableQty = computed<number>(() =>
  availableLots.value.reduce((sum, lot) => sum + lot.remainingQuantity, 0),
);

/** 賣出分配是否有效 */
const sellAllocationValidationError = computed<string>(() => {
  if (tradeSide.value !== 'sell') return '';
  if (actualQuantity.value <= 0) return '';
  if (actualQuantity.value - totalSellableQty.value > LEDGER_EPSILON) {
    return `賣出股數 (${actualQuantity.value}) 超過目前可用庫存 (${totalSellableQty.value})`;
  }
  if (allocationMode.value === 'manual') {
    const sum = lotAllocations.value.reduce((acc, a) => acc + a.quantity, 0);
    if (Math.abs(sum - actualQuantity.value) > LEDGER_EPSILON) {
      return `手動指定批次總股數 (${sum}) 必須等於賣出總股數 (${actualQuantity.value})`;
    }
    const lotMap = new Map(availableLots.value.map((l) => [l.buyEventId, l]));
    for (const item of lotAllocations.value) {
      const lot = lotMap.get(item.buyEventId);
      if (item.quantity < 0 || !lot || item.quantity - lot.remainingQuantity > LEDGER_EPSILON) {
        return `批次 #${item.buyEventId} 指定股數超過可用餘額`;
      }
    }
  }
  return '';
});

/** 組合試算用事件物件 */
function buildCandidateEvent(now: number): InvestmentEvent {
  const cleanSymbol = symbol.value.trim();
  const eventType: 'buy' | 'sell' = tradeSide.value;
  const base: InvestmentEvent = {
    ...(isEditMode.value && props.editEvent?.id !== undefined ? { id: props.editEvent.id } : {}),
    accountId: numericAccountId.value ?? 0,
    date: date.value,
    type: eventType,
    ...(eventType === 'buy'
      ? { tradeKind: tradeMode.value === 'ipo' ? 'ipo' : 'market' }
      : {}),
    currency: currency.value,
    symbol: cleanSymbol,
    assetName: assetName.value.trim() || undefined,
    assetType: assetType.value,
    quantity: actualQuantity.value,
    unitPrice: numericUnitPrice.value,
    fee: numericFee.value,
    tax: eventType === 'sell' ? numericTax.value : 0,
    note: note.value.trim() || undefined,
    createdAt: isEditMode.value && props.editEvent ? props.editEvent.createdAt : now,
    updatedAt: now,
  };

  if (eventType === 'sell') {
    base.allocationMode = allocationMode.value;
    if (allocationMode.value === 'manual') {
      base.lotAllocations = lotAllocations.value
        .filter((a) => a.quantity > 0)
        .map((a) => ({ buyEventId: a.buyEventId, quantity: a.quantity }));
    }
  }

  return base;
}

/** 基本輸入格式是否完整且無阻擋性錯誤（允許現金成為負餘額） */
const canSubmit = computed<boolean>(() => {
  if (isLoading.value || isSubmitting.value) return false;
  if (numericAccountId.value === null) return false;
  if (!date.value || !symbol.value.trim()) return false;
  if (actualQuantity.value <= 0) return false;
  if (unitPrice.value === '' || !Number.isFinite(Number(unitPrice.value)) || numericUnitPrice.value < 0) {
    return false;
  }
  if (isIpoExternalFunding.value && currency.value !== 'TWD') {
    if (!Number.isFinite(externalFundingTwdAmount.value) || externalFundingTwdAmount.value <= 0) {
      return false;
    }
  }
  if (tradeSide.value === 'sell' && sellAllocationValidationError.value !== '') return false;
  return true;
});

/** 格式化金額顯示 */
function formatMoney(val: number): string {
  if (!Number.isFinite(val)) return '0';
  return val.toLocaleString('zh-TW', { maximumFractionDigits: 4 });
}

/** 引導前往資金異動頁籤入金 */
function handleGoToCash(): void {
  emit('goToCash', {
    accountId: numericAccountId.value ?? 0,
    currency: currency.value,
    shortage: buyCashShortage.value,
  });
}

/** 儲存交易事件（寫入前經過全時間序試算防呆） */
async function handleSubmit(): Promise<void> {
  submitError.value = '';
  if (!canSubmit.value) {
    if (sellAllocationValidationError.value) {
      submitError.value = sellAllocationValidationError.value;
    } else if (isIpoExternalFunding.value && currency.value !== 'TWD' && externalFundingTwdAmount.value <= 0) {
      submitError.value = '請輸入大於 0 的外部資金等值新台幣金額。';
    } else {
      submitError.value = '請確認帳戶、日期、代號、數量與單價皆填寫正確。';
    }
    return;
  }

  const now = Date.now();
  const candidate = buildCandidateEvent(now);

  if (isIpoExternalFunding.value) {
    const cleanSymbol = candidate.symbol ?? '';
    const cleanName = candidate.assetName ?? '';
    const depositCandidate: InvestmentEvent = {
      accountId: candidate.accountId,
      date: candidate.date,
      type: 'deposit',
      currency: 'TWD',
      amount: externalFundingTwdAmount.value,
      note: `IPO 申購外部資金（${cleanSymbol}${cleanName ? ` ${cleanName}` : ''}）`,
      createdAt: now,
      updatedAt: now,
    };

    const batchValidation = validateLedgerMutation(accounts.value, allEvents.value, {
      kind: 'batch_import_events',
      events: [depositCandidate, candidate],
    });
    if (!batchValidation.valid) {
      submitError.value = batchValidation.issues.map((i) => i.message).join('；');
      return;
    }

    isSubmitting.value = true;
    try {
      const { id: _unusedDep, ...depositPayload } = depositCandidate;
      const { id: _unusedIpo, ...ipoPayload } = candidate;
      let savedIpoId = 0;

      await investmentDb.transaction('rw', [investmentDb.events, investmentDb.symbols], async () => {
        await addInvestmentEvent(depositPayload);
        savedIpoId = await addInvestmentEvent(ipoPayload);
        if (candidate.symbol) {
          await upsertInvestmentSymbol({
            symbol: candidate.symbol,
            assetName: candidate.assetName,
          });
        }
      });

      const savedEvent: InvestmentEvent = { ...candidate, id: savedIpoId };
      await loadLedgerData();
      emit('saved', savedEvent);
    } catch (err) {
      submitError.value = err instanceof Error ? err.message : '儲存交易時發生未知錯誤';
    } finally {
      isSubmitting.value = false;
    }
    return;
  }

  // 全時間軸防呆試算檢核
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
    submitError.value = err instanceof Error ? err.message : '儲存交易時發生未知錯誤';
  } finally {
    isSubmitting.value = false;
  }
}
</script>

<template>
  <form class="space-y-4" @submit.prevent="handleSubmit">
    <!-- 買入 / 賣出 / IPO 申購切換 -->
    <div class="grid grid-cols-3 gap-1.5 rounded-xl bg-slate-100 p-1">
      <button
        type="button"
        :aria-pressed="tradeMode === 'buy'"
        class="rounded-lg py-2 text-sm font-bold transition-colors"
        :class="
          tradeMode === 'buy'
            ? 'bg-rose-600 text-white shadow-xs'
            : 'text-slate-600 hover:text-slate-900'
        "
        @click="selectTradeMode('buy')"
      >
        買入
      </button>
      <button
        type="button"
        :aria-pressed="tradeMode === 'sell'"
        class="rounded-lg py-2 text-sm font-bold transition-colors"
        :class="
          tradeMode === 'sell'
            ? 'bg-emerald-600 text-white shadow-xs'
            : 'text-slate-600 hover:text-slate-900'
        "
        @click="selectTradeMode('sell')"
      >
        賣出
      </button>
      <button
        type="button"
        :aria-pressed="tradeMode === 'ipo'"
        class="rounded-lg py-2 text-sm font-bold transition-colors"
        :class="
          tradeMode === 'ipo'
            ? 'bg-amber-600 text-white shadow-xs'
            : 'text-slate-600 hover:text-slate-900'
        "
        @click="selectTradeMode('ipo')"
      >
        IPO 申購
      </button>
    </div>

    <!-- 帳戶與日期 -->
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="space-y-1">
        <label :for="`trade-account-${uid}`" class="block text-xs font-semibold text-slate-700">
          投資帳戶
        </label>
        <select
          :id="`trade-account-${uid}`"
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
        <label :for="`trade-date-${uid}`" class="block text-xs font-semibold text-slate-700">
          交易日期
        </label>
        <input
          :id="`trade-date-${uid}`"
          v-model="date"
          type="date"
          name="date"
          required
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
      </div>
    </div>

    <!-- 資產類型與幣別 -->
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="space-y-1">
        <label :for="`trade-asset-type-${uid}`" class="block text-xs font-semibold text-slate-700">
          資產類型
        </label>
        <select
          :id="`trade-asset-type-${uid}`"
          :value="assetType"
          name="assetType"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          @change="handleAssetTypeChange"
        >
          <option
            v-for="opt in INVESTMENT_ASSET_TYPE_OPTIONS"
            :key="opt.value"
            :value="opt.value"
          >
            {{ opt.label }}
          </option>
        </select>
      </div>

      <div class="space-y-1">
        <label :for="`trade-currency-${uid}`" class="block text-xs font-semibold text-slate-700">
          交易幣別
        </label>
        <select
          :id="`trade-currency-${uid}`"
          :value="currency"
          name="currency"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          @change="handleCurrencyChange"
        >
          <option v-for="cur in currencyOptions" :key="cur" :value="cur">
            {{ cur }}
          </option>
        </select>
      </div>
    </div>

    <!-- 代號與名稱 -->
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="space-y-1">
        <label :for="`trade-symbol-${uid}`" class="block text-xs font-semibold text-slate-700">
          代號
        </label>
        <div class="flex gap-1.5">
          <input
            :id="`trade-symbol-${uid}`"
            v-model="symbol"
            type="text"
            name="symbol"
            required
            placeholder="例如：2330、0050、AAPL"
            class="flex-1 min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
          <button
            type="button"
            data-testid="btn-open-trade-symbol-modal"
            class="shrink-0 rounded-lg border border-teal-200 bg-teal-50 px-2.5 py-2 text-xs font-semibold text-teal-800 hover:bg-teal-100 transition-colors"
            @click="openSymbolModal"
          >
            選擇
          </button>
        </div>
        <div
          v-if="quickSymbolChips.length > 0"
          data-testid="trade-preferred-symbols"
          class="flex flex-wrap gap-1 pt-0.5"
        >
          <button
            v-for="chip in quickSymbolChips"
            :key="chip.symbol"
            type="button"
            class="rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors"
            :class="
              chip.isPreferred
                ? 'bg-amber-50 border border-amber-200 text-amber-800 hover:bg-amber-100'
                : 'bg-slate-100 text-slate-700 hover:bg-teal-100 hover:text-teal-800'
            "
            @click="applyQuickSymbol(chip.symbol)"
          >
            {{ chip.isPreferred ? `★ ${chip.symbol}` : chip.symbol }}
          </button>
        </div>
      </div>

      <div class="space-y-1">
        <label :for="`trade-asset-name-${uid}`" class="block text-xs font-semibold text-slate-700">
          名稱（選填）
        </label>
        <input
          :id="`trade-asset-name-${uid}`"
          v-model="assetName"
          type="text"
          name="assetName"
          placeholder="例如：台積電、Apple"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
      </div>
    </div>

    <SelectModal
      :is-open="isSymbolModalOpen"
      title="選擇投資標的"
      placeholder="搜尋代號或名稱..."
      :items="symbolModalItems"
      @select="handleSelectSymbolItem"
      @close="isSymbolModalOpen = false"
    />

    <!-- 數量（含張／股切換）與成交單價 -->
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="space-y-1">
        <div class="flex items-center justify-between">
          <label :for="`trade-qty-${uid}`" class="block text-xs font-semibold text-slate-700">
            {{ unitMode === 'lot' ? '數量（張，1張=1000股）' : '數量（股）' }}
          </label>
          <div v-if="supportsLotUnit" class="inline-flex rounded-lg border border-slate-300 overflow-hidden text-xs">
            <button
              type="button"
              class="px-2 py-0.5 font-semibold transition-colors"
              :class="unitMode === 'lot' ? 'bg-teal-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'"
              @click="unitMode = 'lot'"
            >
              張
            </button>
            <button
              type="button"
              class="px-2 py-0.5 font-semibold transition-colors"
              :class="unitMode === 'share' ? 'bg-teal-600 text-white' : 'bg-white text-slate-600 hover:bg-slate-50'"
              @click="unitMode = 'share'"
            >
              股
            </button>
          </div>
        </div>
        <input
          :id="`trade-qty-${uid}`"
          v-model="rawQuantity"
          type="number"
          step="any"
          min="0"
          name="quantity"
          required
          placeholder="輸入股數或張數"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
        <p v-if="unitMode === 'lot' && actualQuantity > 0" class="text-[11px] text-slate-500">
          換算總股數：{{ formatMoney(actualQuantity) }} 股
        </p>
      </div>

      <div class="space-y-1">
        <label :for="`trade-price-${uid}`" class="block text-xs font-semibold text-slate-700">
          成交單價（{{ currency }}）
        </label>
        <input
          :id="`trade-price-${uid}`"
          v-model="unitPrice"
          type="number"
          step="any"
          min="0"
          name="unitPrice"
          required
          placeholder="輸入成交單價"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
      </div>
    </div>

    <!-- 手續費與交易稅 -->
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div class="space-y-1">
        <label :for="`trade-fee-${uid}`" class="block text-xs font-semibold text-slate-700">
          手續費（{{ currency }}）
        </label>
        <input
          :id="`trade-fee-${uid}`"
          v-model="fee"
          type="number"
          step="any"
          min="0"
          name="fee"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
        <div v-if="tradeMode === 'ipo'" class="pt-0.5">
          <button
            type="button"
            data-testid="btn-ipo-fee-70"
            class="rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 hover:bg-amber-100 transition-colors"
            @click="fee = '70'"
          >
            新股抽籤 70 元
          </button>
        </div>
      </div>

      <div v-if="tradeMode === 'sell' || tradeMode === 'ipo'" class="space-y-1">
        <label :for="`trade-tax-${uid}`" class="block text-xs font-semibold text-slate-700">
          {{ tradeMode === 'ipo' ? '證交稅／交易稅（IPO 免稅）' : `交易稅（${currency}）` }}
        </label>
        <input
          :id="`trade-tax-${uid}`"
          :value="tradeMode === 'ipo' ? '0' : tax"
          type="number"
          step="any"
          min="0"
          name="tax"
          :disabled="tradeMode === 'ipo'"
          :readonly="tradeMode === 'ipo'"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500 disabled:bg-slate-100 disabled:text-slate-500"
          @input="tax = ($event.target as HTMLInputElement).value"
        />
      </div>
    </div>

    <!-- IPO 申購「來自外部資金」選項（僅新增 IPO 模式顯示） -->
    <div
      v-if="!isEditMode && tradeMode === 'ipo'"
      class="rounded-xl border border-cyan-200 bg-cyan-50/50 p-3 space-y-2.5"
    >
      <label class="flex items-center gap-2 text-xs font-bold text-cyan-950 cursor-pointer">
        <input
          v-model="useExternalFunding"
          type="checkbox"
          data-testid="ipo-external-funding-checkbox"
          class="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
        />
        <span>來自外部資金</span>
      </label>

      <div v-if="useExternalFunding && currency !== 'TWD'" class="space-y-1">
        <label :for="`ipo-external-twd-${uid}`" class="block text-xs font-semibold text-slate-700">
          外部資金金額等值 TWD <span class="text-rose-500">*</span>
        </label>
        <input
          :id="`ipo-external-twd-${uid}`"
          v-model="externalFundingTwd"
          type="number"
          step="any"
          min="0"
          data-testid="ipo-external-twd-input"
          placeholder="請輸入等值新台幣金額"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
        />
      </div>
    </div>

    <!-- 買入可用餘額摘要與負餘額非阻斷提醒 -->
    <div
      v-if="tradeSide === 'buy'"
      class="rounded-xl border p-3 text-xs space-y-2"
      :class="
        willBeNegativeCash
          ? 'border-amber-300 bg-amber-50 text-amber-900'
          : 'border-slate-200 bg-slate-50 text-slate-700'
      "
    >
      <div class="flex items-center justify-between">
        <span>當日 {{ currency }} 可用現金餘額：</span>
        <span class="font-bold">{{ currency }} {{ formatMoney(availableCashAsOfDate) }}</span>
      </div>
      <div class="flex items-center justify-between">
        <span>本次買入總扣款（含手續費）：</span>
        <span class="font-bold">{{ currency }} {{ formatMoney(netCashImpact) }}</span>
      </div>

      <p
        v-if="isIpoExternalFunding"
        class="pt-1.5 border-t border-cyan-200 text-cyan-900 font-semibold"
      >
        已勾選來自外部資金：送出時將同日建立等額 TWD 入金（TWD {{ formatMoney(externalFundingTwdAmount) }}），不影響現有現金餘額，且不寫入日常帳本。
      </p>

      <div v-else-if="willBeNegativeCash" class="pt-1.5 border-t border-amber-200 space-y-2">
        <p class="font-bold text-amber-800">
          提醒：本次買入後預估餘額為 {{ currency }} {{ formatMoney(estimatedBalanceAfterBuy) }}（負餘額，資金缺口 {{ currency }} {{ formatMoney(buyCashShortage) }}），仍可直接記帳或先補資金。
        </p>
        <button
          type="button"
          class="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-700 transition-colors"
          @click="handleGoToCash"
        >
          前往資金異動入金／換匯
        </button>
      </div>
    </div>

    <!-- 賣出批次選擇器與即時損益預覽 -->
    <div v-if="tradeSide === 'sell'" class="space-y-3">
      <LotAllocationPicker
        v-model="lotAllocations"
        v-model:allocation-mode="allocationMode"
        :lots="availableLots"
        :sell-quantity="actualQuantity"
      />

      <div class="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs space-y-1">
        <div class="flex items-center justify-between">
          <span class="text-slate-600">賣出實收淨額：</span>
          <span class="font-bold text-slate-800">{{ currency }} {{ formatMoney(netCashImpact) }}</span>
        </div>
        <div class="flex items-center justify-between">
          <span class="text-slate-600">結轉買進成本：</span>
          <span class="font-bold text-slate-800">{{ currency }} {{ formatMoney(estimatedCostBasis) }}</span>
        </div>
        <div class="flex items-center justify-between pt-1 border-t border-slate-200">
          <span class="font-semibold text-slate-700">預估已實現損益：</span>
          <span
            class="font-extrabold"
            :class="estimatedRealizedPnl >= 0 ? 'text-emerald-700' : 'text-rose-600'"
          >
            {{ estimatedRealizedPnl >= 0 ? '+' : '' }}{{ currency }} {{ formatMoney(estimatedRealizedPnl) }}
          </span>
        </div>
      </div>

      <p v-if="sellAllocationValidationError" class="text-xs font-medium text-rose-600">
        {{ sellAllocationValidationError }}
      </p>
    </div>

    <!-- 備註 -->
    <div class="space-y-1">
      <label :for="`trade-note-${uid}`" class="block text-xs font-semibold text-slate-700">
        備註（選填）
      </label>
      <input
        :id="`trade-note-${uid}`"
        v-model="note"
        type="text"
        name="note"
        placeholder="輸入交易備註"
        class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
      />
    </div>

    <!-- 錯誤提示 -->
    <p
      v-if="submitError"
      role="alert"
      class="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700"
    >
      {{ submitError }}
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
        :disabled="!canSubmit"
        class="flex-1 rounded-xl bg-teal-600 py-2.5 text-sm font-bold text-white shadow-xs transition-colors hover:bg-teal-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {{
          isEditMode
            ? '儲存更新'
            : tradeMode === 'ipo'
              ? '確認 IPO 申購'
              : tradeMode === 'buy'
                ? '確認買入'
                : '確認賣出'
        }}
      </button>
    </div>
  </form>
</template>
