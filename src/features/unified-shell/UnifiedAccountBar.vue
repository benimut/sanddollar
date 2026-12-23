<script setup lang="ts">
import type { UnifiedAccountOption } from './types';

defineProps<{
  accounts: UnifiedAccountOption[];
  modelValue: string;
  disabled?: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', id: string): void;
}>();
</script>

<template>
  <div
    class="flex items-center gap-4 overflow-x-auto no-scrollbar border-b border-sand-border mb-4"
    aria-label="帳戶切換"
  >
    <button
      v-for="acc in accounts"
      :key="acc.id"
      type="button"
      :aria-pressed="modelValue === acc.id"
      :disabled="disabled && modelValue !== acc.id"
      class="pb-2.5 text-sm whitespace-nowrap transition-colors border-b-2 -mb-px disabled:opacity-40"
      :class="
        modelValue === acc.id
          ? 'border-primary-600 text-primary-600 font-bold'
          : 'border-transparent text-sand-muted hover:text-sand-ink font-medium'
      "
      @click="emit('update:modelValue', acc.id)"
    >
      {{ acc.name }}
    </button>
  </div>
</template>
