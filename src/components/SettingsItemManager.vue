<script setup lang="ts">

import { ref, computed } from 'vue';
import { sortByNameNaturally } from '@/utils/sort';

interface ItemRecord {
  id?: number;
  name: string;
  isPreferred?: boolean;
}

interface Props {
  title: string;
  icon?: string;
  placeholder?: string;
  idPrefix: string;
  items: ItemRecord[];
  emptyText?: string;
  multiDefault?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  icon: '',
  placeholder: '',
  emptyText: '尚無任何記錄',
  multiDefault: false,
});

const emit = defineEmits<{
  (e: 'add', name: string): void;
  (e: 'update', payload: { id: number; name: string }): void;
  (e: 'delete', id: number): void;
  (e: 'set-default', id: number): void;
}>();

const sortedItems = computed(() => sortByNameNaturally(props.items));

const effectiveDefaultId = computed<number | undefined>(() => {
  const preferred = sortedItems.value.find((item) => item.isPreferred === true);
  if (preferred?.id !== undefined) return preferred.id;
  return sortedItems.value[0]?.id;
});

const newItemName = ref('');
const editingId = ref<number | null>(null);
const editingName = ref('');

function handleAdd() {
  const name = newItemName.value.trim();
  if (!name) return;
  emit('add', name);
  newItemName.value = '';
}

function startEdit(item: ItemRecord) {
  if (item.id !== undefined) {
    editingId.value = item.id;
    editingName.value = item.name;
  }
}

function cancelEdit() {
  editingId.value = null;
}

function handleSave(id: number) {
  const name = editingName.value.trim();
  if (!name) return;
  emit('update', { id, name });
  editingId.value = null;
}

function handleDelete(id: number) {
  emit('delete', id);
  if (editingId.value === id) {
    editingId.value = null;
  }
}

function isItemDefault(item: ItemRecord): boolean {
  if (props.multiDefault) {
    return item.isPreferred === true;
  }
  return effectiveDefaultId.value === item.id;
}

function handleSetDefault(id: number) {
  if (!props.multiDefault && effectiveDefaultId.value === id) return;
  emit('set-default', id);
}
</script>

<template>
  <section class="bg-white rounded-2xl p-4 shadow-sm border border-slate-100 space-y-4">
    <!-- 區塊標題 -->
    <div class="flex items-center justify-between">
      <h3 class="text-sm font-bold text-slate-700 flex items-center gap-1.5">
        <span v-if="icon">{{ icon }}</span>
        <span>{{ title }}</span>
      </h3>
    </div>

    <!-- 新增輸入區 -->
    <div class="flex gap-2">
      <input
        :id="`input-${idPrefix}-name`"
        v-model="newItemName"
        type="text"
        :placeholder="placeholder || `輸入新${title}...`"
        class="flex-1 px-3 py-2 text-xs border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-teal-500/20 focus:border-teal-600 bg-slate-50/50"
        @keyup.enter="handleAdd"
      />
      <button
        :id="`btn-add-${idPrefix}`"
        type="button"
        class="px-3.5 py-2 bg-teal-600 hover:bg-teal-700 text-white font-bold text-xs rounded-xl shadow-xs transition-colors shrink-0"
        @click="handleAdd"
      >
        新增
      </button>
    </div>

    <!-- 項目清單列表 -->
    <div class="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
      <div
        v-for="item in sortedItems"
        :key="item.id"
        class="flex items-center justify-between p-2 rounded-xl bg-slate-50 border border-slate-100 hover:bg-slate-100/70 transition-colors text-xs"
      >
        <!-- 行內編輯狀態 -->
        <template v-if="editingId === item.id">
          <input
            v-model="editingName"
            type="text"
            :class="`input-edit-${idPrefix}`"
            class="flex-1 px-2 py-1 text-xs border border-teal-500 rounded-lg mr-2 bg-white"
            @keyup.enter="handleSave(item.id!)"
          />
          <div class="flex gap-1">
            <button
              type="button"
              :class="`btn-save-${idPrefix}`"
              class="px-2 py-1 bg-teal-600 text-white rounded-lg font-medium text-xs hover:bg-teal-700"
              @click="handleSave(item.id!)"
            >
              儲存
            </button>
            <button
              type="button"
              class="px-2 py-1 bg-slate-200 text-slate-600 rounded-lg text-xs hover:bg-slate-300"
              @click="cancelEdit"
            >
              取消
            </button>
          </div>
        </template>

        <!-- 正常瀏覽狀態 -->
        <template v-else>
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              :class="[
                `btn-default-${idPrefix}`,
                isItemDefault(item)
                  ? 'text-amber-500 bg-amber-50/70'
                  : 'text-slate-300 hover:text-amber-500 hover:bg-amber-50',
              ]"
              class="px-1.5 py-1 rounded-lg transition-colors text-sm leading-none"
              :title="isItemDefault(item) ? '目前偏好' : '設為偏好'"
              :aria-label="isItemDefault(item) ? '目前偏好' : '設為偏好'"
              :data-is-default="isItemDefault(item) ? 'true' : 'false'"
              @click="handleSetDefault(item.id!)"
            >
              {{ isItemDefault(item) ? '★' : '☆' }}
            </button>
            <span class="font-medium text-slate-700">{{ item.name }}</span>
          </div>
          <div class="flex items-center gap-1">
            <button
              type="button"
              :class="`btn-edit-${idPrefix}`"
              class="px-2 py-1 text-slate-500 hover:text-teal-700 hover:bg-teal-50 rounded-lg transition-colors"
              @click="startEdit(item)"
            >
              編輯
            </button>
            <button
              type="button"
              :class="`btn-delete-${idPrefix}`"
              class="px-2 py-1 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors"
              @click="handleDelete(item.id!)"
            >
              刪除
            </button>
          </div>
        </template>
      </div>

      <!-- 無資料空提示 -->
      <div v-if="items.length === 0" class="text-center py-4 text-xs text-slate-400">
        {{ emptyText }}
      </div>
    </div>
  </section>
</template>
