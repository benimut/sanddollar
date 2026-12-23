<script setup lang="ts">
import { ref, onMounted, defineAsyncComponent } from 'vue';
import { ChevronRight, ChevronLeft, Trash2, Plus, Download, Upload, Bug } from 'lucide-vue-next';
import {
  AI_INVOICE_MODELS,
  AI_MEDIA_RESOLUTION_OPTIONS,
  getSupportedThinkingLevels,
  loadAiInvoiceSettings,
  saveAiInvoiceSettings,
  type AiInvoiceSettings,
} from '@/utils/aiInvoiceSettings';
import { useInvestmentPreferences } from '@/investment/composables/useInvestmentPreferences';
import type { CategoryRecord, CategoryType, PaymentMethodRecord } from '@/types';
import type { InvestmentSymbolRecord, TrackedAssetCacheRecord } from '@/types/investment';
import {
  loadSettingsCategories,
  createSettingsCategory,
  removeSettingsCategory,
  loadSettingsPaymentMethods,
  createSettingsPaymentMethod,
  removeSettingsPaymentMethod,
  loadSettingsSymbols,
  removeSettingsSymbol,
} from './settingsOwner';
import {
  CURRENCY_OPTIONS,
  getCurrencyLabel,
  type UnifiedAccount,
  type UnifiedAccountKind,
  type UnifiedRepository,
} from './types';

const BugReportModal = defineAsyncComponent(() =>
  import('@/features/daily-settings').then((m) => m.BugReportModal)
);
const InvestmentImportWizardModal = defineAsyncComponent(() =>
  import('@/features/investment-import').then((m) => m.InvestmentImportWizardModal)
);

type SettingsSection =
  | 'menu'
  | 'accounts'
  | 'categories'
  | 'symbols'
  | 'invoice'
  | 'backup'
  | 'clear';

const props = defineProps<{
  accounts: UnifiedAccount[];
  repository: UnifiedRepository;
  autoOpenBugReport: boolean;
}>();

const emit = defineEmits<{
  (e: 'changed'): void;
  (e: 'bugReportHandled'): void;
}>();

const activeSection = ref<SettingsSection>(props.autoOpenBugReport ? 'invoice' : 'menu');
const showBugReport = ref(props.autoOpenBugReport);
const showImportWizard = ref(false);

const { pnlScheme, setPnlScheme } = useInvestmentPreferences();

const newAccName = ref('');
const newAccKind = ref<UnifiedAccountKind>('daily');
const newAccCurrency = ref('JPY');

const categoryType = ref<CategoryType>('expense');
const categories = ref<CategoryRecord[]>([]);
const newCategoryName = ref('');
const paymentMethods = ref<PaymentMethodRecord[]>([]);
const newPaymentName = ref('');

const symbols = ref<InvestmentSymbolRecord[]>([]);
const trackedAssets = ref<TrackedAssetCacheRecord[]>([]);

const aiSettings = ref<AiInvoiceSettings>(loadAiInvoiceSettings());
const statusMsg = ref('');
const clearStep = ref<0 | 1>(0);
const importFileRef = ref<HTMLInputElement | null>(null);

async function loadSubData(): Promise<void> {
  const [cats, pms, symData] = await Promise.all([
    loadSettingsCategories(categoryType.value),
    loadSettingsPaymentMethods(),
    loadSettingsSymbols(),
  ]);
  categories.value = cats;
  paymentMethods.value = pms;
  symbols.value = symData.symbols;
  trackedAssets.value = symData.tracked;
}

onMounted(() => {
  void loadSubData();
});

async function handleCreateAccount(): Promise<void> {
  if (!newAccName.value.trim()) return;
  await props.repository.createAccount({
    name: newAccName.value.trim(),
    kind: newAccKind.value,
    currency: newAccCurrency.value,
    initialBalance: 0,
    initialDate: new Date().toISOString().slice(0, 10),
  });
  newAccName.value = '';
  emit('changed');
}

async function handleDeleteAccount(id: string): Promise<void> {
  const ok = await props.repository.deleteAccount(id);
  if (ok) emit('changed');
}

async function handleSwitchCategoryType(type: CategoryType): Promise<void> {
  categoryType.value = type;
  categories.value = await loadSettingsCategories(type);
}

async function handleAddCategory(): Promise<void> {
  if (!newCategoryName.value.trim()) return;
  await createSettingsCategory(newCategoryName.value.trim(), categoryType.value);
  newCategoryName.value = '';
  categories.value = await loadSettingsCategories(categoryType.value);
}

async function handleRemoveCategory(id?: number): Promise<void> {
  if (id === undefined) return;
  await removeSettingsCategory(id);
  categories.value = await loadSettingsCategories(categoryType.value);
}

async function handleAddPayment(): Promise<void> {
  if (!newPaymentName.value.trim()) return;
  await createSettingsPaymentMethod(newPaymentName.value.trim());
  newPaymentName.value = '';
  paymentMethods.value = await loadSettingsPaymentMethods();
}

async function handleRemovePayment(id?: number): Promise<void> {
  if (id === undefined) return;
  await removeSettingsPaymentMethod(id);
  paymentMethods.value = await loadSettingsPaymentMethods();
}

async function handleRemoveSymbol(id?: number): Promise<void> {
  if (id === undefined) return;
  await removeSettingsSymbol(id);
  const res = await loadSettingsSymbols();
  symbols.value = res.symbols;
}

function handleSaveAi(): void {
  saveAiInvoiceSettings(aiSettings.value);
  statusMsg.value = '已儲存';
}

async function handleExportBackup(): Promise<void> {
  const json = await props.repository.exportUnifiedBackup();
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `sanddollar-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  statusMsg.value = '已匯出備份';
}

async function handleImportFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const res = await props.repository.importUnifiedBackup(text);
    statusMsg.value = `已匯入 ${res.addedAccounts} 帳戶、${res.addedTransactions} 筆紀錄`;
    emit('changed');
  } catch {
    statusMsg.value = '備份格式錯誤';
  } finally {
    input.value = '';
  }
}

async function handleConfirmClear(): Promise<void> {
  await props.repository.clearAllData();
  clearStep.value = 0;
  statusMsg.value = '已清除所有資料';
  await loadSubData();
  emit('changed');
}

const sections: ReadonlyArray<{ key: SettingsSection; label: string; danger?: boolean }> = [
  { key: 'accounts', label: '帳戶管理' },
  { key: 'categories', label: '分類與項目' },
  { key: 'symbols', label: '標的與匯入' },
  { key: 'invoice', label: '發票與回報' },
  { key: 'backup', label: '備份與還原' },
  { key: 'clear', label: '清除資料', danger: true },
];
</script>

<template>
  <div class="space-y-4">
    <div
      v-if="statusMsg"
      class="rounded-lg bg-primary-50 px-3 py-2 text-xs font-semibold text-primary-700"
    >
      {{ statusMsg }}
    </div>

    <div
      v-if="activeSection === 'menu'"
      class="divide-y divide-sand-border border-y border-sand-border bg-white rounded-xl overflow-hidden"
      aria-label="設定選單"
    >
      <button
        v-for="sec in sections"
        :key="sec.key"
        type="button"
        class="w-full px-4 py-3.5 flex items-center justify-between text-left hover:bg-sand-bg"
        @click="activeSection = sec.key; statusMsg = '';"
      >
        <span class="text-sm font-semibold" :class="sec.danger ? 'text-rose-600' : 'text-sand-ink'">
          {{ sec.label }}
        </span>
        <ChevronRight class="w-4 h-4 text-sand-muted" />
      </button>
    </div>

    <template v-else>
      <button
        type="button"
        class="inline-flex items-center gap-1 text-xs font-bold text-primary-600"
        @click="activeSection = 'menu'; clearStep = 0; statusMsg = '';"
      >
        <ChevronLeft class="w-4 h-4" /> 返回設定
      </button>

      <div v-if="activeSection === 'accounts'" class="space-y-3">
        <div class="bg-white border border-sand-border rounded-xl p-3 space-y-2.5">
          <div class="grid grid-cols-2 gap-2">
            <select v-model="newAccKind" aria-label="類型" class="rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold">
              <option value="daily">日常</option>
              <option value="investment">投資</option>
            </select>
            <select v-model="newAccCurrency" aria-label="幣別" class="rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold">
              <option v-for="c in CURRENCY_OPTIONS" :key="c.code" :value="c.code">{{ c.label }}</option>
            </select>
          </div>
          <div class="flex gap-2">
            <input
              v-model="newAccName"
              type="text"
              placeholder="帳戶名稱"
              class="flex-1 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
            <button
              type="button"
              aria-label="新增帳戶"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold inline-flex items-center gap-1"
              @click="handleCreateAccount"
            >
              <Plus class="w-3.5 h-3.5" /> 新增
            </button>
          </div>
        </div>

        <div class="bg-white border border-sand-border rounded-xl divide-y divide-sand-border">
          <div v-for="acc in accounts" :key="acc.id" class="px-4 py-3 flex items-center justify-between">
            <div>
              <div class="text-sm font-semibold text-sand-ink">{{ acc.name }}</div>
              <div class="text-xs text-sand-muted">
                {{ acc.kind === 'investment' ? '投資' : '日常' }}・{{ getCurrencyLabel(acc.currency) }}
              </div>
            </div>
            <button
              v-if="acc.canDelete"
              type="button"
              aria-label="刪除帳戶"
              class="p-1.5 text-sand-muted hover:text-rose-600"
              @click="handleDeleteAccount(acc.id)"
            >
              <Trash2 class="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      <div v-else-if="activeSection === 'categories'" class="space-y-4">
        <div class="bg-white border border-sand-border rounded-xl p-3 space-y-3">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-sand-muted">分類管理</span>
            <div class="inline-flex rounded-md bg-sand-soft p-0.5 text-xs font-semibold">
              <button
                type="button"
                class="px-2.5 py-1 rounded"
                :class="categoryType === 'expense' ? 'bg-white text-primary-600' : 'text-sand-muted'"
                @click="handleSwitchCategoryType('expense')"
              >
                支出
              </button>
              <button
                type="button"
                class="px-2.5 py-1 rounded"
                :class="categoryType === 'income' ? 'bg-white text-primary-600' : 'text-sand-muted'"
                @click="handleSwitchCategoryType('income')"
              >
                收入
              </button>
            </div>
          </div>

          <div class="flex gap-2">
            <input
              v-model="newCategoryName"
              type="text"
              placeholder="新增分類"
              class="flex-1 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
            <button
              type="button"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold"
              @click="handleAddCategory"
            >
              新增
            </button>
          </div>

          <div class="divide-y divide-sand-border max-h-48 overflow-y-auto">
            <div
              v-for="cat in categories"
              :key="cat.id"
              class="py-2 flex items-center justify-between text-xs"
            >
              <span class="font-semibold">{{ cat.name }}</span>
              <button
                type="button"
                aria-label="刪除"
                class="p-1 text-sand-muted hover:text-rose-600"
                @click="handleRemoveCategory(cat.id)"
              >
                <Trash2 class="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        <div class="bg-white border border-sand-border rounded-xl p-3 space-y-3">
          <span class="text-xs font-bold text-sand-muted">支付方式</span>
          <div class="flex gap-2">
            <input
              v-model="newPaymentName"
              type="text"
              placeholder="新增支付"
              class="flex-1 rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 text-xs font-semibold"
            />
            <button
              type="button"
              class="px-3 py-2 rounded-lg bg-primary-600 text-white text-xs font-bold"
              @click="handleAddPayment"
            >
              新增
            </button>
          </div>
          <div class="divide-y divide-sand-border max-h-40 overflow-y-auto">
            <div
              v-for="pm in paymentMethods"
              :key="pm.id"
              class="py-2 flex items-center justify-between text-xs"
            >
              <span class="font-semibold">{{ pm.name }}</span>
              <button
                type="button"
                aria-label="刪除"
                class="p-1 text-sand-muted hover:text-rose-600"
                @click="handleRemovePayment(pm.id)"
              >
                <Trash2 class="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="activeSection === 'symbols'" class="space-y-3">
        <div class="bg-white border border-sand-border rounded-xl p-3 flex items-center justify-between text-xs">
          <span class="font-bold text-sand-ink">盈虧配色</span>
          <div class="inline-flex rounded-md bg-sand-soft p-0.5 font-semibold">
            <button
              type="button"
              class="px-2.5 py-1 rounded"
              :class="pnlScheme === 'green_up' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="setPnlScheme('green_up')"
            >
              綠賺紅賠
            </button>
            <button
              type="button"
              class="px-2.5 py-1 rounded"
              :class="pnlScheme === 'red_up' ? 'bg-white text-primary-600' : 'text-sand-muted'"
              @click="setPnlScheme('red_up')"
            >
              紅賺綠賠
            </button>
          </div>
        </div>

        <button
          type="button"
          class="w-full py-2.5 rounded-xl bg-white border border-sand-border text-sm font-bold text-primary-600"
          @click="showImportWizard = true"
        >
          匯入交易明細
        </button>

        <div class="bg-white border border-sand-border rounded-xl p-3 space-y-2 text-xs">
          <div class="flex justify-between font-bold text-sand-muted">
            <span>常用標的</span>
            <span>追蹤 {{ trackedAssets.length }} 檔</span>
          </div>
          <div v-if="symbols.length === 0" class="py-4 text-center text-sand-muted">尚無標的</div>
          <div v-else class="divide-y divide-sand-border">
            <div v-for="sym in symbols" :key="sym.id" class="py-2 flex items-center justify-between">
              <span class="font-semibold">{{ sym.symbol }} {{ sym.assetName || '' }}</span>
              <button
                type="button"
                aria-label="刪除標的"
                class="p-1 text-sand-muted hover:text-rose-600"
                @click="handleRemoveSymbol(sym.id)"
              >
                <Trash2 class="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      </div>

      <div v-else-if="activeSection === 'invoice'" class="space-y-3">
        <div class="bg-white border border-sand-border rounded-xl p-4 space-y-3 text-xs">
          <div>
            <label for="ai-model" class="block font-semibold text-sand-muted mb-1">辨識模型</label>
            <select
              id="ai-model"
              v-model="aiSettings.model"
              class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 font-semibold"
              @change="handleSaveAi"
            >
              <option v-for="m in AI_INVOICE_MODELS" :key="m.id" :value="m.id">{{ m.label }}</option>
            </select>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label for="ai-thinking" class="block font-semibold text-sand-muted mb-1">思考層級</label>
              <select
                id="ai-thinking"
                v-model="aiSettings.thinkingLevel"
                class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 font-semibold"
                @change="handleSaveAi"
              >
                <option v-for="t in getSupportedThinkingLevels(aiSettings.model)" :key="t" :value="t">
                  {{ t }}
                </option>
              </select>
            </div>
            <div>
              <label for="ai-res" class="block font-semibold text-sand-muted mb-1">圖片解析</label>
              <select
                id="ai-res"
                v-model="aiSettings.mediaResolution"
                class="w-full rounded-lg bg-sand-bg border border-sand-border px-2.5 py-2 font-semibold"
                @change="handleSaveAi"
              >
                <option v-for="r in AI_MEDIA_RESOLUTION_OPTIONS" :key="r.value" :value="r.value">
                  {{ r.label }}
                </option>
              </select>
            </div>
          </div>
        </div>

        <button
          type="button"
          class="w-full py-2.5 rounded-xl bg-white border border-sand-border text-sm font-bold text-sand-ink inline-flex items-center justify-center gap-1.5"
          @click="showBugReport = true"
        >
          <Bug class="w-4 h-4 text-primary-600" /> 問題回報
        </button>
      </div>

      <div v-else-if="activeSection === 'backup'" class="bg-white border border-sand-border rounded-xl p-4 space-y-3">
        <button
          id="btn-export-backup"
          type="button"
          class="w-full py-2.5 rounded-lg bg-primary-600 text-white text-sm font-bold inline-flex items-center justify-center gap-1.5"
          @click="handleExportBackup"
        >
          <Download class="w-4 h-4" /> 匯出備份
        </button>

        <input
          id="backup-file-input"
          ref="importFileRef"
          type="file"
          accept="application/json"
          class="hidden"
          @change="handleImportFile"
        />
        <button
          id="btn-restore-backup"
          type="button"
          class="w-full py-2.5 rounded-lg border border-sand-border bg-sand-bg text-sm font-bold text-sand-ink inline-flex items-center justify-center gap-1.5"
          @click="importFileRef?.click()"
        >
          <Upload class="w-4 h-4" /> 匯入備份
        </button>
      </div>

      <div v-else-if="activeSection === 'clear'" class="bg-white border border-rose-200 rounded-xl p-4 space-y-3">
        <button
          v-if="clearStep === 0"
          type="button"
          data-testid="btn-clear-step1"
          class="w-full py-2.5 rounded-lg bg-rose-600 text-white text-sm font-bold"
          @click="clearStep = 1"
        >
          清除所有資料
        </button>
        <div v-else class="flex gap-2">
          <button
            type="button"
            class="flex-1 py-2.5 rounded-lg border border-sand-border text-sm font-semibold text-sand-muted"
            @click="clearStep = 0"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="btn-clear-confirm"
            class="flex-1 py-2.5 rounded-lg bg-rose-600 text-white text-sm font-bold"
            @click="handleConfirmClear"
          >
            確認清除
          </button>
        </div>
      </div>
    </template>

    <BugReportModal
      v-if="showBugReport"
      :is-open="showBugReport"
      @close="showBugReport = false; emit('bugReportHandled')"
    />

    <InvestmentImportWizardModal
      v-if="showImportWizard"
      :is-open="showImportWizard"
      @close="showImportWizard = false"
      @imported="showImportWizard = false; emit('changed')"
    />
  </div>
</template>
