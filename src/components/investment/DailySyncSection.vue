<script setup lang="ts">
/**
 * @file DailySyncSection.vue
 * @description 跨帳本單向同步至日常帳本之設定區塊元件
 *
 * 核心規範：
 * 1. 預設為關閉（enabled: false），由使用者手動切換開啟。
 * 2. 開啟後動態從日常 IndexedDB 載入分類、支付方式（支出）或收入來源（收入）。
 * 3. 分類下拉選單初始值必為空字串 ''，絕不自動預選預設分類或「其他」。
 * 4. 啟用同步但尚未選擇日常分類時，顯示明確必填提示並透過 validationChange 發出 false。
 */

import { ref, computed, watch, onMounted, useId } from 'vue';
import { getCategories, getPaymentMethods, getDistinctIncomeSources } from '@/db';
import type { DailySyncFormState } from '@/types/investment';

const props = withDefaults(
  defineProps<{
    /** 同步對應之日常紀錄類型（'expense' 支出 或 'income' 收入） */
    syncType: 'expense' | 'income';
    /** 雙向綁定之同步設定狀態 */
    modelValue: DailySyncFormState;
    /** 是否為編輯既有已同步事件模式 */
    isEditMode?: boolean;
    /** 編輯模式下日常端對應紀錄是否已不存在 */
    syncedRecordMissing?: boolean;
  }>(),
  {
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
const errorId = `daily-sync-error-${instanceId}`;

/** 本地同步狀態鏡像（確保單向監聽 update:modelValue 時仍能正確展開與維持互動狀態） */
const localState = ref<DailySyncFormState>({
  enabled: Boolean(props.modelValue?.enabled),
  category: props.modelValue?.category ?? '',
  paymentMethod: props.modelValue?.paymentMethod ?? '',
  incomeSource: props.modelValue?.incomeSource ?? '',
});

/** 日常分類名稱清單 */
const categoryOptions = ref<string[]>([]);
/** 日常支付方式名稱清單（支出模式使用） */
const paymentOptions = ref<string[]>([]);
/** 日常收入來源名稱清單（收入模式使用） */
const incomeSourceOptions = ref<string[]>([]);
/** 是否正在載入選項 */
const isLoadingOptions = ref(false);

/** 驗證是否通過（未啟用同步必為 true；啟用時必須選擇非空分類） */
const isValid = computed(() => {
  if (!localState.value.enabled) return true;
  return (localState.value.category ?? '').trim().length > 0;
});

/**
 * 載入日常資料庫對應之分類與支付方式／收入來源選項
 */
async function loadDailyOptions(): Promise<void> {
  isLoadingOptions.value = true;
  try {
    const categories = await getCategories(props.syncType);
    const catNames = categories.map((c) => c.name);
    // 編輯模式時，若原有分類已被更名或不在設定表，保留原分類選項避免原生 required 驗證阻塞
    if (localState.value.category && !catNames.includes(localState.value.category)) {
      catNames.unshift(localState.value.category);
    }
    categoryOptions.value = catNames;

    if (props.syncType === 'expense') {
      paymentOptions.value = await getPaymentMethods();
      incomeSourceOptions.value = [];
    } else {
      incomeSourceOptions.value = await getDistinctIncomeSources();
      paymentOptions.value = [];
    }
  } finally {
    isLoadingOptions.value = false;
  }
}

/** 發出更新事件 */
function emitModelUpdate(): void {
  emit('update:modelValue', { ...localState.value });
}

/**
 * 切換同步開關
 * 開啟時保留既有或重置為空字串 ''，絕不自動選擇預設分類或「其他」
 */
async function handleToggleChange(event: Event): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked;
  localState.value = {
    ...localState.value,
    enabled: checked,
    category: checked ? localState.value.category ?? '' : '',
  };
  emitModelUpdate();
  if (checked) {
    await loadDailyOptions();
  }
}

/**
 * 更新選擇的日常分類
 */
function handleCategoryChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  localState.value = {
    ...localState.value,
    category: value,
  };
  emitModelUpdate();
}

/**
 * 更新選擇的支付方式
 */
function handlePaymentChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  localState.value = {
    ...localState.value,
    paymentMethod: value,
  };
  emitModelUpdate();
}

/**
 * 更新選擇的收入來源
 */
function handleSourceChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  localState.value = {
    ...localState.value,
    incomeSource: value,
  };
  emitModelUpdate();
}

watch(
  () => props.modelValue,
  async (val) => {
    const nextEnabled = Boolean(val?.enabled);
    const wasEnabled = localState.value.enabled;
    localState.value = {
      enabled: nextEnabled,
      category: val?.category ?? '',
      paymentMethod: val?.paymentMethod ?? '',
      incomeSource: val?.incomeSource ?? '',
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
        {{ syncType === 'expense' ? '入金記為支出' : '入帳記為收入' }}
      </span>
    </div>

    <p v-if="isEditMode && syncedRecordMissing" class="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
      原同步之日常帳本紀錄已被手動移除，本次儲存僅更新投資紀錄，不會影響日常帳本。
    </p>

    <div v-if="localState.enabled" class="space-y-3 pt-1 border-t border-slate-200/80">
      <div v-if="isLoadingOptions" class="text-xs text-slate-500">
        正在載入日常帳本選項...
      </div>

      <!-- 日常分類（必為人工手動選擇，初始值固定為空字串） -->
      <div class="space-y-1">
        <label :for="categoryId" class="block text-xs font-semibold text-slate-700">
          日常分類 <span class="text-rose-600" aria-hidden="true">*</span>
        </label>
        <select
          :id="categoryId"
          name="dailyCategory"
          :value="localState.category"
          required
          :aria-invalid="!isValid"
          :aria-describedby="!isValid ? errorId : undefined"
          class="w-full rounded-lg border bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          :class="!isValid ? 'border-rose-400' : 'border-slate-300'"
          @change="handleCategoryChange"
        >
          <option value="">-- 請選擇日常分類 --</option>
          <option v-for="cat in categoryOptions" :key="cat" :value="cat">
            {{ cat }}
          </option>
        </select>
        <p
          v-if="!isValid"
          :id="errorId"
          role="alert"
          aria-live="polite"
          class="text-xs font-medium text-rose-600"
        >
          請選擇日常分類（分類為必填）
        </p>
      </div>

      <!-- 支出模式：支付方式 -->
      <div v-if="syncType === 'expense'" class="space-y-1">
        <label :for="paymentId" class="block text-xs font-semibold text-slate-700">
          支付方式
        </label>
        <select
          :id="paymentId"
          name="dailyPaymentMethod"
          :value="localState.paymentMethod ?? ''"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          @change="handlePaymentChange"
        >
          <option value="">-- 不指定支付方式 --</option>
          <option v-for="pm in paymentOptions" :key="pm" :value="pm">
            {{ pm }}
          </option>
        </select>
      </div>

      <!-- 收入模式：收入來源 -->
      <div v-else class="space-y-1">
        <label :for="sourceId" class="block text-xs font-semibold text-slate-700">
          收入來源
        </label>
        <select
          :id="sourceId"
          name="dailyIncomeSource"
          :value="localState.incomeSource ?? ''"
          class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
          @change="handleSourceChange"
        >
          <option value="">-- 預設依帳戶／標的名稱 --</option>
          <option v-for="src in incomeSourceOptions" :key="src" :value="src">
            {{ src }}
          </option>
        </select>
      </div>
    </div>
  </section>
</template>
