<script setup lang="ts">
/**
 * @file InvestmentAccountModal.vue
 * @description 投資帳戶新增與編輯原生對話框元件
 *
 * 核心職責：
 * 1. 支援新增投資帳戶與編輯既有帳戶（僅支援新台幣 TWD 起始資金）。
 * 2. 送出前呼叫帳務引擎 `validateLedgerMutation` 執行全時間序防呆檢核，
 *    若起始資金調降導致歷史負現金或起始日期晚於既有事件，立即阻擋並顯示具體衝突訊息。
 * 3. 採用原生 `<dialog>` 搭配 happy-dom 相容開啟／關閉退回機制與背景捲動隔離樣式。
 */

import { ref, computed, watch, onMounted } from 'vue';
import type { InvestmentAccount, InvestmentEvent } from '@/types/investment';
import { addInvestmentAccount, updateInvestmentAccount } from '@/db/investmentDb';
import { validateLedgerMutation } from '@/investment/engine/ledgerEngine';
import { getTodayDateString } from '@/utils/date';

const props = withDefaults(
  defineProps<{
    /** 是否顯示對話框 */
    isOpen: boolean;
    /** 欲編輯之既有帳戶（null 表示新增模式） */
    editingAccount?: InvestmentAccount | null;
    /** 現有全部投資帳戶清單（供全時間序模擬檢核使用） */
    existingAccounts?: InvestmentAccount[];
    /** 現有全部投資事件清單（供全時間序模擬檢核使用） */
    existingEvents?: InvestmentEvent[];
  }>(),
  {
    editingAccount: null,
    existingAccounts: () => [],
    existingEvents: () => [],
  },
);

const emit = defineEmits<{
  (e: 'saved', accountId: number): void;
  (e: 'cancel'): void;
}>();

/** 原生 <dialog> DOM 參照 */
const dialogRef = ref<HTMLDialogElement | null>(null);

/** 表單輸入狀態（v-model 於 type="number" 時可能為 number 或 string） */
const accountName = ref('');
const initialCapitalInput = ref<string | number>('');
const initialCapitalDate = ref(getTodayDateString());
const noteInput = ref('');

/** 驗證與寫入狀態 */
const errorMessage = ref('');
const isSaving = ref(false);

/** 是否處於編輯既有帳戶模式 */
const isEditing = computed(() => Boolean(props.editingAccount?.id));

/**
 * 依目前 props 重置表單預設值與錯誤狀態
 */
function resetFormFromProps(): void {
  errorMessage.value = '';
  isSaving.value = false;
  if (props.editingAccount) {
    accountName.value = props.editingAccount.name;
    initialCapitalInput.value = String(props.editingAccount.initialCapitalTwd);
    initialCapitalDate.value = props.editingAccount.initialCapitalDate || getTodayDateString();
    noteInput.value = props.editingAccount.note ?? '';
  } else {
    accountName.value = '';
    initialCapitalInput.value = '0';
    initialCapitalDate.value = getTodayDateString();
    noteInput.value = '';
  }
}

/**
 * 開啟原生 <dialog>（相容測試環境無 showModal 時退回 open 屬性）
 */
function openNativeDialog(): void {
  const el = dialogRef.value;
  if (!el) return;
  if (typeof el.showModal === 'function') {
    if (!el.open) {
      el.showModal();
    }
  } else {
    el.setAttribute('open', '');
  }
}

/**
 * 關閉原生 <dialog> 元素，並依是否會觸發 native close 事件決定是否由呼叫端補發 cancel
 *
 * @returns 若已透過 native `el.close()` 關閉（會由 `@close` 觸發 emit）則回傳 `true`
 */
function closeNativeDialogElement(): boolean {
  const el = dialogRef.value;
  if (!el) return false;
  if (typeof el.close === 'function') {
    if (el.open) {
      el.close();
      return true;
    }
    return false;
  }
  el.removeAttribute('open');
  return false;
}

/**
 * 處理使用者點擊取消或關閉按鈕
 */
function handleRequestCancel(): void {
  if (isSaving.value) return;
  const closedByNative = closeNativeDialogElement();
  if (!closedByNative) {
    emit('cancel');
  }
}

/**
 * 處理原生 <dialog> 的 close 事件（例如 Esc 關閉）
 */
function handleDialogClose(): void {
  const el = dialogRef.value;
  if (el) {
    el.returnValue = '';
  }
  if (props.isOpen) {
    emit('cancel');
  }
}

/**
 * 儲存中攔截 Esc 關閉事件，避免寫入中斷
 */
function handleDialogCancel(event: Event): void {
  if (isSaving.value) {
    event.preventDefault();
  }
}

/**
 * 驗證欄位、執行全時間序防呆試算並寫入 IndexedDB
 */
async function handleSubmit(): Promise<void> {
  if (isSaving.value) return;
  errorMessage.value = '';

  const trimmedName = String(accountName.value ?? '').trim();
  if (!trimmedName) {
    errorMessage.value = '請輸入投資帳戶名稱。';
    return;
  }

  const rawCapital = String(initialCapitalInput.value ?? '').trim();
  const parsedCapital = rawCapital === '' ? Number.NaN : Number(rawCapital);
  if (!Number.isFinite(parsedCapital) || parsedCapital < 0) {
    errorMessage.value = '起始資金必須為大於或等於 0 的新台幣金額。';
    return;
  }

  const trimmedDate = initialCapitalDate.value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
    errorMessage.value = '請選擇有效的起始資金基準日期。';
    return;
  }

  const now = Date.now();
  const trimmedNote = noteInput.value.trim();
  const basePayload: Omit<InvestmentAccount, 'id'> = {
    name: trimmedName,
    initialCapitalTwd: parsedCapital,
    initialCapitalDate: trimmedDate,
    ...(trimmedNote ? { note: trimmedNote } : {}),
    createdAt: props.editingAccount?.createdAt ?? now,
    updatedAt: now,
  };

  // 建立模擬檢核用帳戶物件（新增模式給定暫時 ID -1 以參與時間序模擬）
  const candidateAccount: InvestmentAccount = {
    ...basePayload,
    id: props.editingAccount?.id ?? -1,
  };

  const validation = validateLedgerMutation(
    props.existingAccounts,
    props.existingEvents,
    { kind: 'upsert_account', account: candidateAccount },
  );

  if (!validation.valid) {
    errorMessage.value =
      validation.issues[0]?.message || '帳戶起始設定與既有交易時間序衝突，無法儲存。';
    return;
  }

  isSaving.value = true;
  try {
    let savedId: number;
    if (isEditing.value && props.editingAccount?.id !== undefined) {
      await updateInvestmentAccount(props.editingAccount.id, basePayload);
      savedId = props.editingAccount.id;
    } else {
      savedId = await addInvestmentAccount(basePayload);
    }

    closeNativeDialogElement();
    emit('saved', savedId);
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '儲存投資帳戶時發生錯誤，請稍後再試。';
  } finally {
    isSaving.value = false;
  }
}

watch(
  () => [props.isOpen, props.editingAccount] as const,
  ([open]) => {
    if (open) {
      resetFormFromProps();
      openNativeDialog();
    } else {
      closeNativeDialogElement();
    }
  },
  { flush: 'post' },
);

onMounted(() => {
  if (props.isOpen) {
    resetFormFromProps();
    openNativeDialog();
  }
});
</script>

<template>
  <dialog
    ref="dialogRef"
    data-testid="investment-account-dialog"
    aria-labelledby="investment-account-dialog-title"
    class="inv-modal-dialog m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl border border-slate-200 bg-white p-0 text-slate-800 shadow-xl"
    @close="handleDialogClose"
    @cancel="handleDialogCancel"
  >
    <div v-if="isOpen" class="flex max-h-[88dvh] flex-col">
      <!-- 頂部標題列 -->
      <header class="flex items-center justify-between bg-cyan-900 px-4 py-3.5 text-white shrink-0">
        <h1 id="investment-account-dialog-title" class="text-base font-bold">
          {{ isEditing ? '編輯投資帳戶' : '建立投資帳戶' }}
        </h1>
        <button
          type="button"
          :disabled="isSaving"
          class="rounded-lg bg-cyan-800 px-3 py-1 text-xs font-medium text-cyan-100 hover:bg-cyan-700 disabled:opacity-50"
          @click="handleRequestCancel"
        >
          取消
        </button>
      </header>

      <!-- 表單主內容區 -->
      <form class="flex-1 overflow-y-auto p-4 space-y-4" @submit.prevent="handleSubmit">
        <div class="rounded-xl border border-cyan-100 bg-cyan-50/70 px-3 py-2 text-xs text-cyan-900">
          投資帳戶起始資金僅支援新台幣（TWD）；外幣資產請於建立帳戶後透過「帳戶內換匯」取得。
        </div>

        <!-- 帳戶名稱 -->
        <div class="space-y-1.5">
          <label for="inv-account-name" class="block text-xs font-bold text-slate-700">
            帳戶名稱 <span class="text-rose-500">*</span>
          </label>
          <input
            id="inv-account-name"
            v-model="accountName"
            type="text"
            autofocus
            placeholder="例如：台股主帳戶、永豐複委託"
            class="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 focus:border-cyan-700 focus:outline-none focus:ring-2 focus:ring-cyan-700/20"
          />
        </div>

        <!-- 起始資金 (TWD) -->
        <div class="space-y-1.5">
          <label for="inv-account-capital" class="block text-xs font-bold text-slate-700">
            起始資金（新台幣 TWD） <span class="text-rose-500">*</span>
          </label>
          <input
            id="inv-account-capital"
            v-model="initialCapitalInput"
            type="number"
            min="0"
            step="any"
            inputmode="decimal"
            placeholder="0"
            class="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 tabular-nums focus:border-cyan-700 focus:outline-none focus:ring-2 focus:ring-cyan-700/20"
          />
        </div>

        <!-- 起始日期 -->
        <div class="space-y-1.5">
          <label for="inv-account-date" class="block text-xs font-bold text-slate-700">
            起始日期 <span class="text-rose-500">*</span>
          </label>
          <input
            id="inv-account-date"
            v-model="initialCapitalDate"
            type="date"
            class="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 tabular-nums focus:border-cyan-700 focus:outline-none focus:ring-2 focus:ring-cyan-700/20"
          />
        </div>

        <!-- 備註 -->
        <div class="space-y-1.5">
          <label for="inv-account-note" class="block text-xs font-bold text-slate-700">
            備註（選填）
          </label>
          <input
            id="inv-account-note"
            v-model="noteInput"
            type="text"
            placeholder="可填寫券商名稱或帳戶用途"
            class="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-800 focus:border-cyan-700 focus:outline-none focus:ring-2 focus:ring-cyan-700/20"
          />
        </div>

        <!-- 錯誤提示訊息 -->
        <div
          v-if="errorMessage"
          role="alert"
          data-testid="investment-account-error"
          class="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-700 leading-relaxed"
        >
          {{ errorMessage }}
        </div>
      </form>

      <!-- 底部操作按鈕列 -->
      <footer class="flex gap-2.5 border-t border-slate-100 bg-slate-50/70 p-4 shrink-0">
        <button
          type="button"
          :disabled="isSaving"
          class="flex-1 min-h-[44px] rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50"
          @click="handleRequestCancel"
        >
          取消
        </button>
        <button
          type="button"
          :disabled="isSaving"
          class="flex-1 min-h-[44px] rounded-xl bg-cyan-800 px-4 py-2 text-xs font-bold text-white shadow-xs transition-colors hover:bg-cyan-900 disabled:opacity-50"
          @click="handleSubmit"
        >
          {{ isSaving ? '儲存中...' : '儲存' }}
        </button>
      </footer>
    </div>
  </dialog>
</template>

<style>
/* 原生 <dialog> 背景捲動隔離：於 modal 與 ::backdrop 同時設定 overscroll-behavior: contain */
.inv-modal-dialog:modal {
  overscroll-behavior: contain;
}

.inv-modal-dialog::backdrop {
  background: rgba(15, 23, 42, 0.55);
  overflow: hidden;
  overscroll-behavior: contain;
}
</style>
