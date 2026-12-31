<script setup lang="ts" generic="T = unknown">

import { ref, computed, watch } from 'vue';
import { X } from 'lucide-vue-next';
import { naturalCompare } from '@/utils/sort';

export interface SelectItem<T = unknown> {
  name: string;
  detail?: string;
  raw?: T;
}

const props = withDefaults(
  defineProps<{
    isOpen: boolean;
    title: string;
    items: SelectItem<T>[];
    placeholder?: string;
  }>(),
  {
    placeholder: '搜尋名稱...',
  }
);

const emit = defineEmits<{
  (e: 'select', item: SelectItem<T>): void;
  (e: 'close'): void;
}>();

const searchQuery = ref('');

watch(
  () => props.isOpen,
  (open) => {
    if (!open) {
      searchQuery.value = '';
    }
  }
);

const sortedFilteredItems = computed(() => {
  const query = searchQuery.value.trim().toLowerCase();
  const list = [...props.items];

  list.sort((a, b) => naturalCompare(a.name || '', b.name || ''));

  if (!query) return list;
  return list.filter(
    (it) =>
      it.name.toLowerCase().includes(query) ||
      (it.detail && it.detail.toLowerCase().includes(query))
  );
});

function handleSelectItem(item: SelectItem<T>) {
  emit('select', item);
  emit('close');
}
</script>

<template>
  <div
    v-if="isOpen"
    class="fixed inset-0 z-50 bg-white flex flex-col font-sans text-sand-ink"
    role="dialog"
    aria-modal="true"
  >
    <header class="border-b border-sand-border bg-white px-4 py-3.5 flex items-center justify-between">
      <h2 class="text-sm font-bold text-sand-ink">{{ title }}</h2>
      <button
        type="button"
        aria-label="關閉"
        class="inline-flex items-center gap-1 text-xs font-semibold text-sand-muted hover:bg-sand-soft hover:text-sand-ink px-2 py-1 rounded-lg transition-colors"
        @click="$emit('close')"
      >
        <X class="w-4 h-4" />
        <span>關閉</span>
      </button>
    </header>

    <div class="p-4 border-b border-sand-border bg-sand-bg">
      <input
        v-model="searchQuery"
        type="text"
        :placeholder="placeholder"
        class="w-full text-sm border border-sand-border rounded-lg px-3 py-2.5 bg-white text-sand-ink placeholder:text-sand-muted/70 focus:border-primary-600 focus:ring-2 focus:ring-primary-500/20 focus:outline-none"
      />
    </div>

    <div class="flex-1 overflow-y-auto p-4 space-y-2">
      <div v-if="sortedFilteredItems.length === 0" class="text-center py-12 text-sand-muted text-sm">
        尚無符合之項目
      </div>

      <button
        v-for="(item, idx) in sortedFilteredItems"
        :key="`${item.name}-${idx}`"
        type="button"
        class="w-full text-left p-3.5 bg-sand-bg hover:bg-primary-50 border border-sand-border rounded-xl transition-colors active:scale-[0.99] flex items-center justify-between"
        @click="handleSelectItem(item)"
      >
        <span class="text-sm font-semibold text-sand-ink">{{ item.name }}</span>
        <span v-if="item.detail" class="text-xs text-sand-muted font-medium tabular-nums">{{ item.detail }}</span>
      </button>
    </div>
  </div>
</template>
