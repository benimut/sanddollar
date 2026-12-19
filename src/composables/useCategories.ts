
import { ref, type Ref } from 'vue';
import type { CategoryType } from '@/types';
import { getCategories, addCategory } from '@/db';
import { sortStringsNaturally } from '@/utils/sort';

export interface UseCategoriesOptions {
  onCreated?: (categoryName: string) => void;

  initialCategories?: string[];
}

export interface UseCategoriesReturn {
  categories: Ref<string[]>;

  defaultCategory: Ref<string>;

  showAddCategory: Ref<boolean>;

  newCategoryName: Ref<string>;

  categoryError: Ref<string>;

  /**
   * 從本機 IndexedDB 載入並增量去重合併分類清單
   * 具備錯誤降級保護機制，若讀取失敗則保留既有清單不拋出錯誤
   *
   * @returns 非同步 Promise，載入完成後解析
   */
  loadCategories: () => Promise<void>;

  /**
   * 處理新增自訂分類
   * 具備前後空白修剪、空白防呆、同名重複錯誤攔截與狀態重設
   *
   * @param nameOrEvent - 可選傳入分類名稱字串；若為 Vue 點擊事件 (Event) 或未傳入，則採用 newCategoryName.value
   * @returns 新增成功回傳分類名稱字串，驗證失敗或寫入異常則回傳 null
   */
  handleCreateCategory: (nameOrEvent?: unknown) => Promise<string | null>;

  resetCategoryState: () => void;
}

export function useCategories(
  type: CategoryType,
  options: UseCategoriesOptions = {}
): UseCategoriesReturn {
  const defaultList = options.initialCategories
    ? sortStringsNaturally(options.initialCategories)
    : [];

  const categories = ref<string[]>([...defaultList]);
  const defaultCategory = ref<string>(defaultList[0] || '');
  const showAddCategory = ref(false);
  const newCategoryName = ref('');
  const categoryError = ref('');

  function resetCategoryState(): void {
    newCategoryName.value = '';
    showAddCategory.value = false;
    categoryError.value = '';
  }

  async function loadCategories(): Promise<void> {
    try {
      const records = await getCategories(type);
      if (records && records.length > 0) {
        const merged = new Set([
          ...categories.value,
          ...records.map((r) => r.name),
        ]);
        categories.value = sortStringsNaturally(Array.from(merged));
        const preferred = records.find((r) => r.isPreferred === true);
        defaultCategory.value = preferred?.name ?? categories.value[0] ?? '';
      } else {
        defaultCategory.value = categories.value[0] ?? '';
      }
    } catch {
      // 讀取異常時靜默降級，維持現有分類
    }
  }

  async function handleCreateCategory(nameOrEvent?: unknown): Promise<string | null> {
    const rawName = typeof nameOrEvent === 'string' ? nameOrEvent : newCategoryName.value;
    const cleanName = (rawName ?? '').replace(/^[\s\u3000]+|[\s\u3000]+$/g, '').trim();

    if (!cleanName) {
      categoryError.value = '分類名稱不可為空';
      return null;
    }

    try {
      await addCategory({
        name: cleanName,
        type,
        isDefault: false,
      });

      await loadCategories();

      if (!categories.value.includes(cleanName)) {
        categories.value = sortStringsNaturally([...categories.value, cleanName]);
      }

      if (options.onCreated) {
        options.onCreated(cleanName);
      }

      resetCategoryState();
      return cleanName;
    } catch (err: unknown) {
      categoryError.value = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  return {
    categories,
    defaultCategory,
    showAddCategory,
    newCategoryName,
    categoryError,
    loadCategories,
    handleCreateCategory,
    resetCategoryState,
  };
}
