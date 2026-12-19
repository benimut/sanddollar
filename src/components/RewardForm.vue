<script setup lang="ts">

import { ref, computed, watch, onMounted } from 'vue';
import {
  addReward,
  updateReward,
  getRewards,
  getRewardSourceRecords,
  addRewardSource,
  getDistinctRewardSources,
  getPreferredRewardSource,
} from '@/db';
import { getCurrentMonthString } from '@/utils/date';
import type { MonthlyReward } from '@/types';

const props = defineProps<{
  editData?: MonthlyReward | null;
}>();

const emit = defineEmits<{
  (e: 'saved', record: MonthlyReward): void;
  (e: 'cancel'): void;
}>();

const isEditMode = computed(() => !!props.editData && !!props.editData.id);

const distinctRewardSources = ref<string[]>([]);
const defaultRewardSource = ref('');
const isAddingSource = ref(false);
const customSourceName = ref('');
const selectedSourceOption = ref('');

const rewardMonth = ref(getCurrentMonthString());
const sourceName = ref('');
const amount = ref<number | ''>('');
const note = ref('');
const errorMessage = ref('');
const errorField = ref('');

function setValidationError(field: string, message: string): false {
  errorField.value = field;
  errorMessage.value = message;
  return false;
}

function clearValidationError() {
  errorField.value = '';
  errorMessage.value = '';
}

function errorBorderClass(field: string): string {
  return errorField.value === field ? 'border-rose-500 ring-2 ring-rose-200' : '';
}

const isListsLoaded = ref(false);

function reconcileEditSelections() {
  if (!isEditMode.value || !isListsLoaded.value) return;
  if (
    selectedSourceOption.value &&
    selectedSourceOption.value !== '__add_new__' &&
    !distinctRewardSources.value.includes(selectedSourceOption.value)
  ) {
    selectedSourceOption.value = '';
    sourceName.value = '';
  }
}

onMounted(async () => {
  await loadDistinctRewardSources();
  isListsLoaded.value = true;
  if (isEditMode.value) {
    reconcileEditSelections();
  } else if (distinctRewardSources.value.length > 0 && !selectedSourceOption.value) {
    const defSource = defaultRewardSource.value || distinctRewardSources.value[0];
    selectedSourceOption.value = defSource;
    sourceName.value = defSource;
  }
});

async function loadDistinctRewardSources() {
  try {
    const [sources, preferred] = await Promise.all([
      getDistinctRewardSources(),
      getPreferredRewardSource(),
    ]);
    distinctRewardSources.value = sources;
    defaultRewardSource.value =
      preferred && sources.includes(preferred) ? preferred : sources[0] || '';
  } catch {
    distinctRewardSources.value = [];
    defaultRewardSource.value = '';
  }
}

watch(
  () => props.editData,
  (data) => {
    clearValidationError();
    if (data) {
      rewardMonth.value = data.yearMonth || '';
      sourceName.value = data.sourceName || '';
      selectedSourceOption.value = data.sourceName || '';
      isAddingSource.value = false;
      customSourceName.value = '';
      amount.value = data.amount ?? '';
      note.value = data.note || '';
      reconcileEditSelections();
    }
  },
  { immediate: true }
);

function handleSourceSelectChange(e: Event) {
  const target = e.target as HTMLSelectElement;
  if (target.value === '__add_new__') {
    isAddingSource.value = true;
    sourceName.value = customSourceName.value;
  } else {
    isAddingSource.value = false;
    sourceName.value = target.value;
  }
}

function handleCustomSourceInput(e: Event) {
  const val = (e.target as HTMLInputElement).value;
  customSourceName.value = val;
  sourceName.value = val;
}

function resetForm() {
  clearValidationError();
  rewardMonth.value = getCurrentMonthString();
  const defSource = defaultRewardSource.value || distinctRewardSources.value[0] || '';
  sourceName.value = defSource;
  selectedSourceOption.value = defSource;
  isAddingSource.value = false;
  customSourceName.value = '';
  amount.value = '';
  note.value = '';
}

function handleCancelEdit() {
  resetForm();
  emit('cancel');
}

async function handleSaveReward() {
  clearValidationError();

  if (!rewardMonth.value || !rewardMonth.value.trim()) {
    setValidationError('month', '請選擇回饋月份');
    return;
  }

  const rawAmt = amount.value;
  const numAmount = Number(rawAmt);
  if (rawAmt === '' || rawAmt === null || rawAmt === undefined || Number.isNaN(numAmount) || numAmount <= 0) {
    setValidationError('amount', '回饋金額必須大於 0');
    return;
  }

  let cleanSource = '';
  const isAddingState = isAddingSource.value || selectedSourceOption.value === '__add_new__';
  if (isAddingState) {
    cleanSource = customSourceName.value.trim();
    if (!cleanSource) {
      setValidationError('custom-source', '請輸入回饋來源');
      return;
    }
  } else {
    cleanSource = selectedSourceOption.value?.trim() || sourceName.value.trim();
    if (!cleanSource || !distinctRewardSources.value.includes(cleanSource)) {
      setValidationError('source', '請輸入回饋來源');
      return;
    }
  }

  if (isAddingState) {
    try {
      await addRewardSource(cleanSource);
    } catch {
      // 忽略已存在或重複錯誤，確保登記流程順暢
    }
  }

  const record: MonthlyReward = {
    yearMonth: rewardMonth.value,
    sourceName: cleanSource,
    amount: numAmount,
    note: note.value.trim() || undefined,
    createdAt: Date.now(),
  };

  if (isEditMode.value && props.editData?.id) {
    await updateReward(props.editData.id, record);
    emit('saved', { ...record, id: props.editData.id });
  } else {
    const newId = await addReward(record);
    resetForm();
    emit('saved', { ...record, id: newId });
  }
}
</script>

<template>
  <div class="bg-white rounded-2xl p-5 shadow-sm border border-slate-100 space-y-4">
    <h2 class="text-base font-bold text-slate-800">
      {{ isEditMode ? '修改回饋記錄' : '每月回饋登記' }}
    </h2>

    <!-- 月份與金額 -->
    <div class="grid grid-cols-2 gap-3">
      <div>
        <label for="reward-month" class="block text-xs font-medium text-slate-500 mb-1">月份</label>
        <input
          id="reward-month"
          v-model="rewardMonth"
          type="month"
          :class="errorBorderClass('month')"
          class="w-full text-sm border border-slate-200 rounded-lg p-2 focus:ring-2 focus:ring-teal-500 focus:outline-none"
        />
      </div>
      <div>
        <label for="reward-amount" class="block text-xs font-medium text-slate-500 mb-1">金額</label>
        <input
          id="reward-amount"
          v-model.number="amount"
          type="number"
          min="1"
          placeholder="回饋金額"
          :class="errorBorderClass('amount')"
          class="w-full text-sm border border-slate-200 rounded-lg p-2 focus:ring-2 focus:ring-teal-500 focus:outline-none"
        />
      </div>
    </div>

    <!-- 回饋來源 (純選單模式) -->
    <div>
      <label for="reward-source-select" class="block text-xs font-medium text-slate-500 mb-1">回饋來源</label>
      <div class="space-y-2">
        <select
          id="reward-source-select"
          v-model="selectedSourceOption"
          :class="errorBorderClass('source')"
          class="w-full text-sm border border-slate-200 rounded-lg p-2 bg-white focus:ring-2 focus:ring-teal-500 focus:outline-none"
          @change="handleSourceSelectChange"
        >
          <option v-for="src in distinctRewardSources" :key="src" :value="src">{{ src }}</option>
          <option value="__add_new__">+ 新增回饋來源...</option>
        </select>

        <!-- 自訂回饋來源輸入框 (選取 + 新增回饋來源... 時展開) -->
        <div v-if="isAddingSource" class="mt-1">
          <input
            id="custom-reward-source-input"
            v-model="customSourceName"
            type="text"
            placeholder="輸入新回饋來源名稱"
            :class="errorBorderClass('custom-source')"
            class="w-full text-xs border border-teal-300 rounded-lg p-2 bg-teal-50/50 focus:ring-2 focus:ring-teal-500 focus:outline-none"
            @input="handleCustomSourceInput"
          />
        </div>

        <!-- 隱藏原生輸入框保持相容 -->
        <input
          id="reward-source"
          v-model="sourceName"
          type="text"
          class="hidden"
        />
      </div>
    </div>

    <!-- 備註說明 -->
    <div>
      <label for="reward-note" class="block text-xs font-medium text-slate-500 mb-1">備註說明</label>
      <input
        id="reward-note"
        v-model="note"
        type="text"
        placeholder="備註說明（選填）"
        class="w-full text-sm border border-slate-200 rounded-lg p-2 focus:ring-2 focus:ring-teal-500 focus:outline-none"
      />
    </div>

    <!-- 錯誤提示 -->
    <p v-if="errorMessage" class="text-xs text-rose-600 font-medium">{{ errorMessage }}</p>

    <!-- 儲存/取消按鈕 -->
    <div class="pt-4 border-t border-slate-100 flex items-center justify-end gap-2">
      <button
        v-if="isEditMode"
        id="btn-cancel-edit"
        type="button"
        class="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold text-sm rounded-xl transition-all active:scale-95"
        @click="handleCancelEdit"
      >
        取消編輯
      </button>
      <button
        id="btn-submit-reward"
        type="button"
        class="px-6 py-2.5 bg-teal-600 hover:bg-teal-700 text-white font-bold text-sm rounded-xl shadow-md transition-all active:scale-95"
        @click="handleSaveReward"
      >
        {{ isEditMode ? '修改回饋記錄' : '儲存' }}
      </button>
    </div>
  </div>
</template>
