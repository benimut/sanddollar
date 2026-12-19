<script setup lang="ts">

import { ref, computed, watch, onMounted, useId } from 'vue';
import {
  addCategory,
  addIncomeSource,
  addPaymentMethod,
  getCategories,
  getDistinctIncomeSources,
  getPaymentMethods,
  getPreferredIncomeSource,
  getPreferredPaymentMethod,
} from './owner';
import { sortStringsNaturally } from '@/utils/sort';
import type { DailySyncFormState } from '@/types/investment';

const props = withDefaults(
  defineProps<{
    syncType: 'expense' | 'income';
    modelValue: DailySyncFormState;
    syncHintText?: string;
    allowMerchantInput?: boolean;
    isEditMode?: boolean;
    syncedRecordMissing?: boolean;
  }>(),
  {
    syncHintText: undefined,
    allowMerchantInput: false,
    isEditMode: false,
    syncedRecordMissing: false,
  },
);

const emit = defineEmits<{
  (e: 'update:modelValue', value: DailySyncFormState): void;
  (e: 'validationChange', isValid: boolean): void;
}>();

const instanceId = useId();
const toggleId = `daily-sync-toggle-${instanceId}`;
const categoryId = `daily-sync-category-${instanceId}`;
const paymentId = `daily-sync-payment-${instanceId}`;
const sourceId = `daily-sync-source-${instanceId}`;
const merchantId = `daily-sync-merchant-${instanceId}`;
const categoryErrorId = `daily-sync-cat-error-${instanceId}`;
const paymentErrorId = `daily-sync-pm-error-${instanceId}`;
const sourceErrorId = `daily-sync-src-error-${instanceId}`;

const localState = ref<DailySyncFormState>({
  enabled: Boolean(props.modelValue?.enabled),
  targetDailyType: props.modelValue?.targetDailyType,
  category: props.modelValue?.category ?? '',
  paymentMethod: props.modelValue?.paymentMethod ?? '',
  incomeSource: props.modelValue?.incomeSource ?? '',
  merchant: props.modelValue?.merchant ?? '',
});

const categoryOptions = ref<string[]>([]);
const paymentOptions = ref<string[]>([]);
const incomeSourceOptions = ref<string[]>([]);
const isLoadingOptions = ref(false);

const showAddCategory = ref(false);
const newCategoryName = ref('');
const addCategoryError = ref('');

const showAddPayment = ref(false);
const newPaymentName = ref('');
const addPaymentError = ref('');

const showAddSource = ref(false);
const newSourceName = ref('');
const addSourceError = ref('');

const isCategoryValid = computed(() => {
  if (!localState.value.enabled) return true;
  const val = (localState.value.category ?? '').trim();
  return val.length > 0 && val !== '__add_new__';
});

const isPaymentValid = computed(() => {
  if (!localState.value.enabled || props.syncType !== 'expense') return true;
  const val = (localState.value.paymentMethod ?? '').trim();
  return val.length > 0 && val !== '__add_new__';
});

const isSourceValid = computed(() => {
  if (!localState.value.enabled || props.syncType !== 'income') return true;
  const val = (localState.value.incomeSource ?? '').trim();
  return val.length > 0 && val !== '__add_new__';
});

const isValid = computed(() => {
  if (!localState.value.enabled) return true;
  return isCategoryValid.value && isPaymentValid.value && isSourceValid.value;
});

function emitModelUpdate(): void {
  emit('update:modelValue', { ...localState.value });
}

function resetInlineAddStates(): void {
  showAddCategory.value = false;
  newCategoryName.value = '';
  addCategoryError.value = '';
  showAddPayment.value = false;
  newPaymentName.value = '';
  addPaymentError.value = '';
  showAddSource.value = false;
  newSourceName.value = '';
  addSourceError.value = '';
}

/** 載入選項請求序號，避免快速切換 syncType 時舊回應覆蓋新選項 */
let loadOptionsSeq = 0;

async function loadDailyOptions(): Promise<void> {
  const seq = ++loadOptionsSeq;
  const activeSyncType = props.syncType;
  isLoadingOptions.value = true;
  let stateChanged = false;
  try {
    const categories = await getCategories(activeSyncType);
    if (seq !== loadOptionsSeq) return;
    const catNames = sortStringsNaturally(categories.map((c) => c.name));
    const preferredCat = categories.find((c) => c.isPreferred === true)?.name;
    const defaultCat = preferredCat && catNames.includes(preferredCat) ? preferredCat : catNames[0] || '';

    // 僅於編輯模式保留不在選單內的原分類，避免切換同步類型時殘留舊類型分類
    if (props.isEditMode && localState.value.category && !catNames.includes(localState.value.category)) {
      catNames.unshift(localState.value.category);
    }
    categoryOptions.value = catNames;

    if (!props.isEditMode) {
      if (!localState.value.category || !catNames.includes(localState.value.category)) {
        if (defaultCat) {
          localState.value.category = defaultCat;
          showAddCategory.value = false;
          stateChanged = true;
        } else {
          localState.value.category = '';
          showAddCategory.value = true;
        }
      }
    }

    if (activeSyncType === 'expense') {
      const [methods, preferredPm] = await Promise.all([
        getPaymentMethods(),
        getPreferredPaymentMethod(),
      ]);
      if (seq !== loadOptionsSeq) return;
      const sortedPm = sortStringsNaturally(Array.isArray(methods) ? methods : []);
      const defaultPm = preferredPm && sortedPm.includes(preferredPm) ? preferredPm : sortedPm[0] || '';
      if (props.isEditMode && localState.value.paymentMethod && !sortedPm.includes(localState.value.paymentMethod)) {
        sortedPm.unshift(localState.value.paymentMethod);
      }
      paymentOptions.value = sortedPm;
      incomeSourceOptions.value = [];

      if (!props.isEditMode) {
        if (!localState.value.paymentMethod || !sortedPm.includes(localState.value.paymentMethod)) {
          if (defaultPm) {
            localState.value.paymentMethod = defaultPm;
            showAddPayment.value = false;
            stateChanged = true;
          } else {
            localState.value.paymentMethod = '';
            showAddPayment.value = true;
          }
        }
      }
    } else {
      const [sources, preferredSrc] = await Promise.all([
        getDistinctIncomeSources(),
        getPreferredIncomeSource(),
      ]);
      if (seq !== loadOptionsSeq) return;
      const sortedSrc = sortStringsNaturally(Array.isArray(sources) ? sources : []);
      const defaultSrc =
        preferredSrc && sortedSrc.includes(preferredSrc) ? preferredSrc : sortedSrc[0] || '';
      if (props.isEditMode && localState.value.incomeSource && !sortedSrc.includes(localState.value.incomeSource)) {
        sortedSrc.unshift(localState.value.incomeSource);
      }
      incomeSourceOptions.value = sortedSrc;
      paymentOptions.value = [];

      if (!props.isEditMode) {
        if (!localState.value.incomeSource || !sortedSrc.includes(localState.value.incomeSource)) {
          if (defaultSrc) {
            localState.value.incomeSource = defaultSrc;
            showAddSource.value = false;
            stateChanged = true;
          } else {
            localState.value.incomeSource = '';
            showAddSource.value = true;
          }
        }
      }
    }
  } finally {
    if (seq === loadOptionsSeq) {
      isLoadingOptions.value = false;
      if (stateChanged) {
        emitModelUpdate();
      }
    }
  }
}

async function handleToggleChange(event: Event): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked;
  if (!checked) {
    resetInlineAddStates();
  }
  localState.value = {
    ...localState.value,
    enabled: checked,
    ...(checked ? {} : { category: '', paymentMethod: '', incomeSource: '', merchant: '' }),
  };
  emitModelUpdate();
  if (checked) {
    await loadDailyOptions();
  }
}

function handleMerchantInput(event: Event): void {
  const value = (event.target as HTMLInputElement).value;
  localState.value = { ...localState.value, merchant: value };
  emitModelUpdate();
}

function handleCategoryChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  if (value === '__add_new__') {
    showAddCategory.value = true;
    addCategoryError.value = '';
    localState.value = { ...localState.value, category: '' };
    emitModelUpdate();
    return;
  }
  showAddCategory.value = false;
  addCategoryError.value = '';
  localState.value = { ...localState.value, category: value };
  emitModelUpdate();
}

async function handleConfirmAddCategory(): Promise<void> {
  const cleanName = newCategoryName.value.replace(/^[\s\u3000]+|[\s\u3000]+$/g, '').trim();
  if (!cleanName) {
    addCategoryError.value = '分類名稱不可為空';
    return;
  }
  addCategoryError.value = '';
  try {
    await addCategory({ name: cleanName, type: props.syncType, isDefault: false });
    if (!categoryOptions.value.includes(cleanName)) {
      categoryOptions.value = sortStringsNaturally([...categoryOptions.value, cleanName]);
    }
    localState.value = { ...localState.value, category: cleanName };
    showAddCategory.value = false;
    newCategoryName.value = '';
    emitModelUpdate();
  } catch (err) {
    addCategoryError.value = err instanceof Error ? err.message : '新增分類失敗';
  }
}

function handlePaymentChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  if (value === '__add_new__') {
    showAddPayment.value = true;
    addPaymentError.value = '';
    localState.value = { ...localState.value, paymentMethod: '' };
    emitModelUpdate();
    return;
  }
  showAddPayment.value = false;
  addPaymentError.value = '';
  localState.value = { ...localState.value, paymentMethod: value };
  emitModelUpdate();
}

async function handleConfirmAddPayment(): Promise<void> {
  const cleanName = newPaymentName.value.replace(/^[\s\u3000]+|[\s\u3000]+$/g, '').trim();
  if (!cleanName) {
    addPaymentError.value = '支付方式名稱不可為空';
    return;
  }
  addPaymentError.value = '';
  try {
    await addPaymentMethod(cleanName);
    if (!paymentOptions.value.includes(cleanName)) {
      paymentOptions.value = sortStringsNaturally([...paymentOptions.value, cleanName]);
    }
    localState.value = { ...localState.value, paymentMethod: cleanName };
    showAddPayment.value = false;
    newPaymentName.value = '';
    emitModelUpdate();
  } catch (err) {
    addPaymentError.value = err instanceof Error ? err.message : '新增支付方式失敗';
  }
}

function handleSourceChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  if (value === '__add_new__') {
    showAddSource.value = true;
    addSourceError.value = '';
    localState.value = { ...localState.value, incomeSource: '' };
    emitModelUpdate();
    return;
  }
  showAddSource.value = false;
  addSourceError.value = '';
  localState.value = { ...localState.value, incomeSource: value };
  emitModelUpdate();
}

async function handleConfirmAddSource(): Promise<void> {
  const cleanName = newSourceName.value.replace(/^[\s\u3000]+|[\s\u3000]+$/g, '').trim();
  if (!cleanName) {
    addSourceError.value = '收入來源名稱不可為空';
    return;
  }
  addSourceError.value = '';
  try {
    await addIncomeSource(cleanName);
    if (!incomeSourceOptions.value.includes(cleanName)) {
      incomeSourceOptions.value = sortStringsNaturally([...incomeSourceOptions.value, cleanName]);
    }
    localState.value = { ...localState.value, incomeSource: cleanName };
    showAddSource.value = false;
    newSourceName.value = '';
    emitModelUpdate();
  } catch (err) {
    addSourceError.value = err instanceof Error ? err.message : '新增收入來源失敗';
  }
}

watch(
  () => props.modelValue,
  async (val) => {
    const nextEnabled = Boolean(val?.enabled);
    const wasEnabled = localState.value.enabled;
    localState.value = {
      enabled: nextEnabled,
      targetDailyType: val?.targetDailyType,
      category: val?.category ?? '',
      paymentMethod: val?.paymentMethod ?? '',
      incomeSource: val?.incomeSource ?? '',
      merchant: val?.merchant ?? '',
    };
    if (nextEnabled && (!wasEnabled || categoryOptions.value.length === 0)) {
      await loadDailyOptions();
    }
  },
  { deep: true },
);

watch(
  isValid,
  (valid) => {
    emit('validationChange', valid);
  },
  { immediate: true },
);

watch(
  () => props.syncType,
  async () => {
    resetInlineAddStates();
    if (!props.isEditMode) {
      localState.value = {
        ...localState.value,
        category: '',
        paymentMethod: '',
        incomeSource: '',
      };
    }
    if (localState.value.enabled) {
      await loadDailyOptions();
    }
  },
);

onMounted(async () => {
  if (localState.value.enabled) {
    await loadDailyOptions();
  }
});
</script>

<template>
  <section class="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-3">
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <input
          :id="toggleId"
          type="checkbox"
          :checked="localState.enabled"
          :disabled="isEditMode"
          class="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
          @change="handleToggleChange"
        />
        <label :for="toggleId" class="text-sm font-semibold text-slate-800 cursor-pointer select-none">
          {{ syncType === 'expense' ? '同步寫入日常支出帳本' : '同步寫入日常收入帳本' }}
        </label>
      </div>
      <span class="text-xs text-slate-500">
        {{ syncHintText ?? (syncType === 'expense' ? '入金記為支出' : '入帳記為收入') }}
      </span>
    </div>

    <p v-if="isEditMode && syncedRecordMissing" class="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
      原同步之日常帳本紀錄已被手動移除，本次儲存僅更新投資紀錄，不會影響日常帳本。
    </p>

    <div v-if="localState.enabled" class="space-y-3 pt-1 border-t border-slate-200/80">
      <div v-if="isLoadingOptions" class="text-xs text-slate-500">
        正在載入日常帳本選項...
      </div>

      <!-- 日常分類（必填，支援自動帶入預設與 + 新增分類...） -->
      <div class="space-y-1">
        <label :for="categoryId" class="block text-xs font-semibold text-slate-700">
          日常分類 <span class="text-rose-600" aria-hidden="true">*</span>
        </label>
        <select
          :id="categoryId"
          name="dailyCategory"
          :value="showAddCategory ? '__add_new__' : localState.category"
          required
          :aria-invalid="!isCategoryValid"
          :aria-describedby="!isCategoryValid ? categoryErrorId : undefined"
          class="w-full rounded-lg border bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          :class="!isCategoryValid ? 'border-rose-400' : 'border-slate-300'"
          @change="handleCategoryChange"
        >
          <option v-if="categoryOptions.length === 0 && !showAddCategory" value="">-- 請選擇分類 --</option>
          <option v-for="cat in categoryOptions" :key="cat" :value="cat">
            {{ cat }}
          </option>
          <option value="__add_new__">+ 新增分類...</option>
        </select>

        <!-- 內嵌新增分類區 -->
        <div
          v-if="showAddCategory"
          class="p-2.5 bg-teal-50/70 rounded-lg border border-teal-200 space-y-2"
        >
          <div class="flex flex-wrap sm:flex-nowrap items-center gap-1.5">
            <input
              v-model="newCategoryName"
              type="text"
              data-testid="input-daily-sync-new-category"
              :placeholder="syncType === 'expense' ? '輸入新支出分類名稱' : '輸入新收入分類名稱'"
              class="min-w-0 flex-1 text-xs border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white focus:ring-2 focus:ring-teal-500 focus:outline-none"
              @keyup.enter.prevent="handleConfirmAddCategory"
            />
            <button
              type="button"
              data-testid="btn-daily-sync-confirm-category"
              class="text-xs bg-teal-600 hover:bg-teal-700 text-white font-semibold px-2.5 py-1.5 rounded-lg shrink-0"
              @click="handleConfirmAddCategory"
            >
              確認新增
            </button>
            <button
              type="button"
              class="text-xs text-slate-500 hover:text-slate-700 px-1.5 py-1.5 shrink-0"
              @click="showAddCategory = false; newCategoryName = ''; addCategoryError = ''"
            >
              取消
            </button>
          </div>
          <p v-if="addCategoryError" class="text-xs text-rose-600 font-medium">
            {{ addCategoryError }}
          </p>
        </div>

        <p
          v-if="!isCategoryValid"
          :id="categoryErrorId"
          role="alert"
          aria-live="polite"
          class="text-xs font-medium text-rose-600"
        >
          請選擇或新增日常分類（分類為必填）
        </p>
      </div>

      <!-- 支出模式：支付方式（必填，支援自動帶入預設與 + 新增支付方式...） -->
      <div v-if="syncType === 'expense'" class="space-y-1">
        <label :for="paymentId" class="block text-xs font-semibold text-slate-700">
          支付方式 <span class="text-rose-600" aria-hidden="true">*</span>
        </label>
        <select
          :id="paymentId"
          name="dailyPaymentMethod"
          :value="showAddPayment ? '__add_new__' : (localState.paymentMethod ?? '')"
          required
          :aria-invalid="!isPaymentValid"
          :aria-describedby="!isPaymentValid ? paymentErrorId : undefined"
          class="w-full rounded-lg border bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          :class="!isPaymentValid ? 'border-rose-400' : 'border-slate-300'"
          @change="handlePaymentChange"
        >
          <option v-if="paymentOptions.length === 0 && !showAddPayment" value="">-- 請選擇支付方式 --</option>
          <option v-for="pm in paymentOptions" :key="pm" :value="pm">
            {{ pm }}
          </option>
          <option value="__add_new__">+ 新增支付方式...</option>
        </select>

        <!-- 內嵌新增支付方式區 -->
        <div
          v-if="showAddPayment"
          class="p-2.5 bg-teal-50/70 rounded-lg border border-teal-200 space-y-2"
        >
          <div class="flex flex-wrap sm:flex-nowrap items-center gap-1.5">
            <input
              v-model="newPaymentName"
              type="text"
              data-testid="input-daily-sync-new-payment"
              placeholder="輸入新支付方式名稱"
              class="min-w-0 flex-1 text-xs border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white focus:ring-2 focus:ring-teal-500 focus:outline-none"
              @keyup.enter.prevent="handleConfirmAddPayment"
            />
            <button
              type="button"
              data-testid="btn-daily-sync-confirm-payment"
              class="text-xs bg-teal-600 hover:bg-teal-700 text-white font-semibold px-2.5 py-1.5 rounded-lg shrink-0"
              @click="handleConfirmAddPayment"
            >
              確認新增
            </button>
            <button
              type="button"
              class="text-xs text-slate-500 hover:text-slate-700 px-1.5 py-1.5 shrink-0"
              @click="showAddPayment = false; newPaymentName = ''; addPaymentError = ''"
            >
              取消
            </button>
          </div>
          <p v-if="addPaymentError" class="text-xs text-rose-600 font-medium">
            {{ addPaymentError }}
          </p>
        </div>

        <p
          v-if="!isPaymentValid"
          :id="paymentErrorId"
          role="alert"
          aria-live="polite"
          class="text-xs font-medium text-rose-600"
        >
          請選擇或新增支付方式（支付方式為必填）
        </p>

        <!-- 出金同步日常消費支出時，選填消費店家 -->
        <div v-if="allowMerchantInput" class="space-y-1 pt-2">
          <label :for="merchantId" class="block text-xs font-semibold text-slate-700">
            消費店家（選填）
          </label>
          <input
            :id="merchantId"
            name="dailyMerchant"
            type="text"
            :value="localState.merchant ?? ''"
            placeholder="輸入消費店家名稱（未填預設使用投資帳戶名稱）"
            class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
            @input="handleMerchantInput"
          />
        </div>
      </div>

      <!-- 收入模式：收入來源（必填，支援自動帶入預設與 + 新增收入來源...） -->
      <div v-else class="space-y-1">
        <label :for="sourceId" class="block text-xs font-semibold text-slate-700">
          收入來源 <span class="text-rose-600" aria-hidden="true">*</span>
        </label>
        <select
          :id="sourceId"
          name="dailyIncomeSource"
          :value="showAddSource ? '__add_new__' : (localState.incomeSource ?? '')"
          required
          :aria-invalid="!isSourceValid"
          :aria-describedby="!isSourceValid ? sourceErrorId : undefined"
          class="w-full rounded-lg border bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          :class="!isSourceValid ? 'border-rose-400' : 'border-slate-300'"
          @change="handleSourceChange"
        >
          <option v-if="incomeSourceOptions.length === 0 && !showAddSource" value="">-- 請選擇收入來源 --</option>
          <option v-for="src in incomeSourceOptions" :key="src" :value="src">
            {{ src }}
          </option>
          <option value="__add_new__">+ 新增收入來源...</option>
        </select>

        <!-- 內嵌新增收入來源區 -->
        <div
          v-if="showAddSource"
          class="p-2.5 bg-teal-50/70 rounded-lg border border-teal-200 space-y-2"
        >
          <div class="flex flex-wrap sm:flex-nowrap items-center gap-1.5">
            <input
              v-model="newSourceName"
              type="text"
              data-testid="input-daily-sync-new-source"
              placeholder="輸入新收入來源名稱"
              class="min-w-0 flex-1 text-xs border border-slate-300 rounded-lg px-2.5 py-1.5 bg-white focus:ring-2 focus:ring-teal-500 focus:outline-none"
              @keyup.enter.prevent="handleConfirmAddSource"
            />
            <button
              type="button"
              data-testid="btn-daily-sync-confirm-source"
              class="text-xs bg-teal-600 hover:bg-teal-700 text-white font-semibold px-2.5 py-1.5 rounded-lg shrink-0"
              @click="handleConfirmAddSource"
            >
              確認新增
            </button>
            <button
              type="button"
              class="text-xs text-slate-500 hover:text-slate-700 px-1.5 py-1.5 shrink-0"
              @click="showAddSource = false; newSourceName = ''; addSourceError = ''"
            >
              取消
            </button>
          </div>
          <p v-if="addSourceError" class="text-xs text-rose-600 font-medium">
            {{ addSourceError }}
          </p>
        </div>

        <p
          v-if="!isSourceValid"
          :id="sourceErrorId"
          role="alert"
          aria-live="polite"
          class="text-xs font-medium text-rose-600"
        >
          請選擇或新增收入來源（收入來源為必填）
        </p>
      </div>
    </div>
  </section>
</template>
