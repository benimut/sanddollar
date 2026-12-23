import {
  getCategories,
  addCategory,
  deleteCategory,
  getPaymentMethodRecords,
  addPaymentMethod,
  deletePaymentMethod,
} from '@/db';
import {
  getAllTrackedAssetsCache,
  getInvestmentSymbols,
  deleteInvestmentSymbol,
} from '@/db/investmentDb';
import type { CategoryRecord, CategoryType, PaymentMethodRecord } from '@/types';
import type { InvestmentSymbolRecord, TrackedAssetCacheRecord } from '@/types/investment';

export async function loadSettingsCategories(type: CategoryType): Promise<CategoryRecord[]> {
  try {
    return await getCategories(type);
  } catch {
    return [];
  }
}

export async function createSettingsCategory(name: string, type: CategoryType): Promise<void> {
  await addCategory({ name, type, isDefault: false });
}

export async function removeSettingsCategory(id: number): Promise<void> {
  await deleteCategory(id);
}

export async function loadSettingsPaymentMethods(): Promise<PaymentMethodRecord[]> {
  try {
    return await getPaymentMethodRecords();
  } catch {
    return [];
  }
}

export async function createSettingsPaymentMethod(name: string): Promise<void> {
  await addPaymentMethod(name);
}

export async function removeSettingsPaymentMethod(id: number): Promise<void> {
  await deletePaymentMethod(id);
}

export async function loadSettingsSymbols(): Promise<{
  symbols: InvestmentSymbolRecord[];
  tracked: TrackedAssetCacheRecord[];
}> {
  try {
    const [symbols, tracked] = await Promise.all([
      getInvestmentSymbols(),
      getAllTrackedAssetsCache(),
    ]);
    return { symbols, tracked };
  } catch {
    return { symbols: [], tracked: [] };
  }
}

export async function removeSettingsSymbol(id: number): Promise<void> {
  await deleteInvestmentSymbol(id);
}
